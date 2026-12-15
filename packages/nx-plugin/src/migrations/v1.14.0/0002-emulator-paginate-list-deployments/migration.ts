/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  joinPathFragments,
  type MigrationReturnObject,
  type Tree,
} from '@nx/devkit';
import {
  GRIT_INSERT_PLACEHOLDER,
  insertViaGritQL,
  matchGritQL,
} from '../../../utils/ast.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import {
  PACKAGES_DIR,
  SHARED_SCRIPTS_DIR,
} from '../../../utils/shared-constructs-constants.js';

/**
 * Read every page of the two AppConfig lists the emulator's `runtime-config`
 * script reads, and fail rather than spin when a list's pages do not end.
 *
 * `deployedVersion` decides whether a namespace's runtime configuration is
 * already being served, and `newestHostedVersion` decides whether this content
 * is already published. Each asked AppConfig for one page and treated it as the
 * whole list. One emulator serves every namespace of the workspace and both
 * lists gain an entry per content change, so they outgrow a page: past the
 * first page the newest entry is invisible, and the script redeploys
 * configuration that is already deployed, or republishes bytes that are already
 * published. Both now follow `NextToken` through a shared `forEachPage`, which
 * stops with an error naming the API when a token repeats or the pages run past
 * a cap — the counterparty is the emulator on this machine rather than
 * AppConfig, and a hang there would stall the target before it starts anything.
 *
 * The scripts are vended `KeepExisting`, so a workspace that already has them
 * only gets this through here.
 *
 * Each edit replaces one node of the script, matched with GritQL rather than by
 * text (CONTRIBUTING, Migrations), so the wrapping a workspace's own `biome.json`
 * produces makes no difference to the two function declarations. The two doc
 * comments are matched on their text, since a comment has no structure to match
 * — biome does not reflow comments, so that holds for any formatter settings,
 * but not for a comment the user rewrote.
 *
 * - A script whose shape no longer matches is restored and reported through
 *   `nextSteps`, whole rather than half migrated.
 * - A workspace with no emulator scripts is a no-op with nothing to report.
 * - A re-run is a no-op: the paginated form is recognised before any edit.
 * - A working copy checked out with CRLF line endings migrates too, since
 *   GritQL parses it either way.
 *
 * How to write a migration:
 * - https://nx.dev/docs/kb/migration-generators
 * - What `nextSteps` means: https://nx.dev/docs/reference/devkit/MigrationReturnObject
 */

const RUNTIME_CONFIG_PATH = joinPathFragments(
  PACKAGES_DIR,
  SHARED_SCRIPTS_DIR,
  'src',
  'emulator',
  'runtime-config.ts',
);

/** Only the migrated script declares the shared pager. */
const PAGINATED_SHAPE = '`const forEachPage = $_`';

/**
 * What the two edited functions need the script to still declare and import.
 * Neither edit adds an import, so a script missing one of these would be
 * rewritten into one that does not compile.
 */
const REQUIRED_SHAPES = [
  "`import { $imports } from '@aws-sdk/client-appconfig'` where { $imports <: contains `AppConfigClient`, $imports <: contains `ListDeploymentsCommand`, $imports <: contains `ListHostedConfigurationVersionsCommand` }",
  '`const ABANDONED_DEPLOYMENT_STATES = $_`',
];

/** The pager both lists now read through, and the newest-version doc it precedes. */
const PAGER_AND_HOSTED_VERSION_DOC = `/** One page of an AppConfig list. */
interface ListPage<T> {
  readonly Items?: T[];
  readonly NextToken?: string;
}

/** More pages than any emulator holds, so a list that never ends stops here. */
const MAX_LIST_PAGES = 1000;

/**
 * Folds every page of an AppConfig list through \`onPage\`.
 *
 * The emulator on this machine answers these calls rather than AppConfig, so a
 * token it repeats, or never stops sending, would otherwise hang the target
 * before it has started anything. Either one fails the target instead, naming
 * the API and how far it got.
 */
const forEachPage = async <T>(
  api: string,
  listPage: (nextToken: string | undefined) => Promise<ListPage<T>>,
  onPage: (items: T[]) => void,
): Promise<void> => {
  const seenTokens = new Set<string>();
  let nextToken: string | undefined;
  let pages = 0;
  do {
    const page = await listPage(nextToken);
    onPage(page.Items ?? []);
    pages += 1;
    nextToken = page.NextToken;
    if (nextToken !== undefined) {
      if (seenTokens.has(nextToken)) {
        throw new Error(
          \`\${api} returned the page token '\${nextToken}' a second time after \${pages} pages, so its pages never end\`,
        );
      }
      if (pages >= MAX_LIST_PAGES) {
        throw new Error(
          \`\${api} is still paginating after \${pages} pages, which is more than this script reads\`,
        );
      }
      seenTokens.add(nextToken);
    }
  } while (nextToken);
};

/**
 * The newest hosted version of this profile, or undefined when it has none.
 *
 * A profile gains a version per content change for the life of the emulator, so
 * every page is read and the newest is the highest version number across them.
 */`;

/** `newestHostedVersion`, reading every page of the profile's versions. */
const PAGINATED_NEWEST_HOSTED_VERSION = `const newestHostedVersion = async (
  client: AppConfigClient,
  applicationId: string,
  profileId: string,
): Promise<number | undefined> => {
  let newest: number | undefined;
  await forEachPage(
    'ListHostedConfigurationVersions',
    (nextToken: string | undefined) =>
      client.send(
        new ListHostedConfigurationVersionsCommand({
          ApplicationId: applicationId,
          ConfigurationProfileId: profileId,
          NextToken: nextToken,
        }),
      ),
    (items) => {
      newest = items.reduce<number | undefined>(
        (highest, item) =>
          item.VersionNumber !== undefined &&
          (highest === undefined || item.VersionNumber > highest)
            ? item.VersionNumber
            : highest,
        newest,
      );
    },
  );
  return newest;
};`;

/** `deployedVersion`'s doc, which no longer claims one call answers it. */
const PAGINATED_DEPLOYED_VERSION_DOC = `/**
 * The configuration version this environment is serving for the namespace, or
 * undefined when it has never had one.
 *
 * What is *deployed* is the only safe thing to key the skip below on. A version
 * can be published and never deployed — that is exactly what the conflict
 * branch leaves behind — so a decision keyed on the newest hosted version would
 * skip the deployment that conflict asked the user to re-run for, and the
 * emulator would serve the older configuration for the rest of its life. The
 * deployment summary names its profile (\`ConfigurationName\` is the profile's
 * name, which is the namespace), and one page holds the deployments of every
 * namespace, so every page is read.
 */`;

/** `deployedVersion`, folding every page through the same filter and reduce. */
const PAGINATED_DEPLOYED_VERSION = `const deployedVersion = async (
  client: AppConfigClient,
  applicationId: string,
  environmentId: string,
  namespace: string,
): Promise<number | undefined> => {
  let latest: { number: number; version?: string } | undefined;
  await forEachPage(
    'ListDeployments',
    (nextToken: string | undefined) =>
      client.send(
        new ListDeploymentsCommand({
          ApplicationId: applicationId,
          EnvironmentId: environmentId,
          NextToken: nextToken,
        }),
      ),
    (items) => {
      latest = items
        .filter(
          (item) =>
            item.ConfigurationName === namespace &&
            !ABANDONED_DEPLOYMENT_STATES.includes(String(item.State)),
        )
        .reduce<{ number: number; version?: string } | undefined>(
          (newest, item) =>
            item.DeploymentNumber !== undefined &&
            (newest === undefined || item.DeploymentNumber > newest.number)
              ? {
                  number: item.DeploymentNumber,
                  version: item.ConfigurationVersion,
                }
              : newest,
          latest,
        );
    },
  );
  const version = Number(latest?.version);
  return Number.isInteger(version) && version > 0 ? version : undefined;
};`;

/**
 * One node of the script per entry, in the order they appear in it. `match` is
 * the shape v1.13.0 shipped — the one release that vends these scripts — and
 * `text` what replaces it, routed through the insert placeholder so the quotes,
 * backticks and `${...}` in it never reach GritQL.
 *
 * The two code shapes are written as the template declared them, which is not
 * quite how biome renders them on disk; GritQL matches the syntax tree, so the
 * difference does not matter. Exported so the spec can assert each one occurs
 * in the shipped script exactly once.
 */
export const EDITS: { readonly match: string; readonly text: string }[] = [
  // The pager goes in above its first caller, in place of that caller's doc.
  {
    match:
      '`/** The newest hosted version of this profile, or undefined when it has none. */`',
    text: PAGER_AND_HOSTED_VERSION_DOC,
  },
  {
    match: `\`const newestHostedVersion = async (
  client: AppConfigClient,
  applicationId: string,
  profileId: string,
): Promise<number | undefined> => {
  const { Items } = await client.send(
    new ListHostedConfigurationVersionsCommand({
      ApplicationId: applicationId,
      ConfigurationProfileId: profileId,
    }),
  );
  return (Items ?? []).reduce<number | undefined>(
    (highest, item) =>
      item.VersionNumber !== undefined &&
      (highest === undefined || item.VersionNumber > highest)
        ? item.VersionNumber
        : highest,
    undefined,
  );
}\``,
    text: PAGINATED_NEWEST_HOSTED_VERSION,
  },
  // This doc holds backticks, which end a GritQL snippet, so it is matched as
  // a comment node by a phrase only the single-page version of it carries.
  {
    match:
      '`$comment` where { $comment <: comment(), $comment <: includes "which is the namespace), so one call answers it." }',
    text: PAGINATED_DEPLOYED_VERSION_DOC,
  },
  {
    match: `\`const deployedVersion = async (
  client: AppConfigClient,
  applicationId: string,
  environmentId: string,
  namespace: string,
): Promise<number | undefined> => {
  const { Items } = await client.send(
    new ListDeploymentsCommand({
      ApplicationId: applicationId,
      EnvironmentId: environmentId,
    }),
  );
  const latest = (Items ?? [])
    .filter(
      (item) =>
        item.ConfigurationName === namespace &&
        !ABANDONED_DEPLOYMENT_STATES.includes(String(item.State)),
    )
    .reduce<{ number: number; version?: string } | undefined>(
      (newest, item) =>
        item.DeploymentNumber !== undefined &&
        (newest === undefined || item.DeploymentNumber > newest.number)
          ? { number: item.DeploymentNumber, version: item.ConfigurationVersion }
          : newest,
      undefined,
    );
  const version = Number(latest?.version);
  return Number.isInteger(version) && version > 0 ? version : undefined;
}\``,
    text: PAGINATED_DEPLOYED_VERSION,
  },
];

const divergedNextStep = (): string =>
  `${RUNTIME_CONFIG_PATH} no longer matches the script the generator wrote — it may have been edited or reformatted — so it was left unchanged. In it, follow AppConfig's \`NextToken\` through both \`ListDeployments\` and \`ListHostedConfigurationVersions\` until a response carries none, so a namespace's newest deployment and a profile's newest hosted version are still found once those lists fill more than one page, and throw if a token repeats, so an emulator whose pages never end fails the target rather than hanging it.`;

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];

  if (
    !tree.exists(RUNTIME_CONFIG_PATH) ||
    (await matchGritQL(tree, RUNTIME_CONFIG_PATH, PAGINATED_SHAPE))
  ) {
    return { nextSteps };
  }

  const original = tree.read(RUNTIME_CONFIG_PATH, 'utf-8') ?? '';
  let applied = true;
  for (const shape of REQUIRED_SHAPES) {
    applied &&= await matchGritQL(tree, RUNTIME_CONFIG_PATH, shape);
  }
  for (const { match, text } of EDITS) {
    applied &&= await insertViaGritQL(
      tree,
      RUNTIME_CONFIG_PATH,
      `${match} => \`${GRIT_INSERT_PLACEHOLDER}\``,
      text,
    );
  }

  if (!applied) {
    // Left as it was, rather than half migrated.
    tree.write(RUNTIME_CONFIG_PATH, original);
    nextSteps.push(divergedNextStep());
    return { nextSteps };
  }

  await formatFilesInSubtree(tree);

  return { nextSteps };
}
