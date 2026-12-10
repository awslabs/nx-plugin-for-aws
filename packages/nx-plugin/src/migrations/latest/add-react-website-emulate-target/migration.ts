/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  generateFiles,
  getProjects,
  joinPathFragments,
  type MigrationReturnObject,
  OverwriteStrategy,
  type ProjectConfiguration,
  type TargetConfiguration,
  type Tree,
  updateProjectConfiguration,
} from '@nx/devkit';
import {
  addWebsiteCognitoContributor,
  WEBSITE_COGNITO_CONTRIBUTOR_DEPENDENCIES,
} from '../../../ts/react-website/cognito-auth/emulator-contributor.js';
import {
  addDestructuredImport,
  appendToArrayViaGritQL,
  GRIT_INSERT_PLACEHOLDER,
  matchGritQL,
} from '../../../utils/ast.js';
import { declareDependencies } from '../../../utils/declared-dependencies.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import { sortObjectKeys } from '../../../utils/object.js';
import {
  dedupeDependsOn,
  EMULATE_TARGET,
  emulateTargetForCommand,
  SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
  sharedEmulatorScriptsGenerator,
} from '../../../utils/shared-emulator-scripts.js';

/**
 * React website projects gained an `emulate` target: their own dev server, run
 * against AWS Emulator on the user's machine rather than a deployed account,
 * with a Cognito user pool seeded in the emulator to sign in against.
 *
 * Three things reach the project, and either all of them do or none does:
 *
 * - `emulator-proxy.ts`, a dev-server plugin that puts the emulator's OIDC and
 *   Cognito Identity endpoints on the website's own origin;
 * - `vite.config.mts` importing and registering that plugin;
 * - the `emulate` target itself, mirroring `dev`'s dependencies so a connected
 *   API's own `emulate` starts with it.
 *
 * A website whose auth is configured also gets the contributor that seeds the
 * pool and writes its `public/runtime-config.json`.
 *
 * Guardrails: the vite config is edited through GritQL, and a config that does
 * not take both edits is restored and reported through `nextSteps` rather than
 * half written — a website left with the target but no proxy would fail at
 * sign-in instead of failing now, visibly. A project that already has an
 * `emulate` target is skipped, so a re-run changes nothing.
 *
 * How to write a migration:
 * - https://nx.dev/docs/kb/migration-generators
 * - What `nextSteps` means: https://nx.dev/docs/reference/devkit/MigrationReturnObject
 */

/**
 * The generator ids a workspace can have recorded for a React website.
 * `ts#cloudscape-website` is the name it had until v0.38.0, and projects have
 * recorded their generator id since v0.28.0, so that cohort exists. The later
 * rename of the public generator to `ts#website` (v1.0.0) left the recorded id
 * alone: it delegates to this one, which is what records.
 */
const WEBSITE_GENERATOR_IDS = ['ts#react-website', 'ts#cloudscape-website'];

/** The same two names for the auth component that seeds the pool. */
const WEBSITE_AUTH_GENERATOR_IDS = [
  'ts#react-website#auth',
  'ts#cloudscape-website#auth',
];

/**
 * Everything the files this adds need, declared here rather than taken from
 * the generators so a later change to what they own cannot turn this migration
 * into a silent no-op.
 */
const DEPENDENCIES = declareDependencies()({
  ts: [
    ...SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
    ...WEBSITE_COGNITO_CONTRIBUTOR_DEPENDENCIES,
  ],
});

/** Where the proxy template lives, shared with the generator that vends it. */
const PROXY_TEMPLATE_DIR = joinPathFragments(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'ts',
  'react-website',
  'app',
  'files',
  'emulator',
);

/**
 * What the target runs. The generator holds its own copy, so a change to
 * either fails this migration's convergence spec rather than silently leaving
 * migrated workspaces on the old command.
 */
const WEBSITE_EMULATE_COMMAND = 'vite --mode local-dev --host 127.0.0.1';

/** What the vite config imports the proxy from, as the generator writes it. */
const PROXY_MODULE = './emulator-proxy';

/** The file that module names, in the project. */
const PROXY_FILE = 'emulator-proxy.ts';

/**
 * `emulate`'s own dependencies, read off `dev`. A connection generator put
 * them on `dev`, and today's generators put the matching `emulate` edge on
 * `emulate`, so a migrated workspace has to end up with both.
 *
 * A project named by `dev` that has no continuous `emulate` target of its own
 * is left out, exactly as the connection generator leaves it out: naming it
 * would give the user a target that cannot run. A plain target name — code
 * generation the dev server reads — carries over as it is.
 */
const emulateDependsOn = (
  tree: Tree,
  dev: TargetConfiguration | undefined,
): TargetConfiguration['dependsOn'] | undefined => {
  const projects = getProjects(tree);
  const hasEmulate = (names: readonly string[]): boolean =>
    names.length > 0 &&
    names.every(
      (name) => projects.get(name)?.targets?.[EMULATE_TARGET]?.continuous,
    );

  const dependsOn: NonNullable<TargetConfiguration['dependsOn']> = [];
  for (const dependency of dev?.dependsOn ?? []) {
    if (typeof dependency === 'string' || dependency.target !== 'dev') {
      dependsOn.push(dependency);
    } else if (
      hasEmulate(
        typeof dependency.projects === 'string'
          ? [dependency.projects]
          : (dependency.projects ?? []),
      )
    ) {
      dependsOn.push({ ...dependency, target: EMULATE_TARGET });
    }
  }
  return dedupeDependsOn(dependsOn);
};

/**
 * Registers the proxy in the project's vite config, or reports that it could
 * not. Both edits are GritQL, and the file is restored untouched unless both
 * applied and neither left a placeholder behind, so a config a user has
 * reshaped is reported rather than half rewritten.
 */
const wireProxyIntoViteConfig = async (
  tree: Tree,
  configPath: string,
): Promise<boolean> => {
  const original = tree.read(configPath, 'utf-8') ?? '';
  await addDestructuredImport(
    tree,
    configPath,
    ['emulatorProxy'],
    PROXY_MODULE,
  );
  // The import helper reports nothing, so the file is asked instead.
  let applied = await matchGritQL(
    tree,
    configPath,
    `\`import { $imports } from '${PROXY_MODULE}'\` where { $imports <: contains \`emulatorProxy\` }`,
  );
  applied &&= await appendToArrayViaGritQL(
    tree,
    configPath,
    'plugins:',
    'emulatorProxy()',
    { scope: 'defineConfig($_)' },
  );
  // An append that matched more than once leaves a placeholder behind.
  applied &&= !(tree.read(configPath, 'utf-8') ?? '').includes(
    GRIT_INSERT_PLACEHOLDER,
  );
  if (!applied) {
    tree.write(configPath, original);
  }
  return applied;
};

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];

  for (const [projectName, project] of getProjects(tree)) {
    const metadata = project.metadata as
      | {
          generator?: string;
          components?: { generator?: string }[];
        }
      | undefined;
    if (!WEBSITE_GENERATOR_IDS.includes(metadata?.generator ?? '')) continue;

    // Already migrated, so a re-run changes nothing.
    if (project.targets?.[EMULATE_TARGET]) continue;

    const configPath = joinPathFragments(project.root, 'vite.config.mts');
    if (!tree.exists(configPath)) {
      nextSteps.push(
        `Add an '${EMULATE_TARGET}' target to ${projectName} by hand if you want to run it against AWS Emulator — it has no vite.config.mts, so the dev-server proxy the emulated sign-in goes through could not be registered.`,
      );
      continue;
    }

    // Written before the config is edited, because the import names it. A
    // file already there is left alone, so a user's own copy is never lost.
    const hadProxy = tree.exists(joinPathFragments(project.root, PROXY_FILE));
    generateFiles(
      tree,
      PROXY_TEMPLATE_DIR,
      project.root,
      {},
      { overwriteStrategy: OverwriteStrategy.KeepExisting },
    );

    if (!(await wireProxyIntoViteConfig(tree, configPath))) {
      if (!hadProxy) {
        tree.delete(joinPathFragments(project.root, PROXY_FILE));
      }
      nextSteps.push(
        `Add an '${EMULATE_TARGET}' target to ${projectName} by hand if you want to run it against AWS Emulator — ${configPath} has changed since it was generated, so the dev-server proxy the emulated sign-in goes through could not be registered. Register it by adding emulatorProxy() from '${PROXY_MODULE}' to the plugins a newly generated website's vite config declares.`,
      );
      continue;
    }

    await sharedEmulatorScriptsGenerator(tree, DEPENDENCIES);

    const targets = {
      ...project.targets,
      [EMULATE_TARGET]: emulateTargetForCommand({
        project: project as ProjectConfiguration,
        command: WEBSITE_EMULATE_COMMAND,
        dependsOn: emulateDependsOn(tree, project.targets?.dev),
      }),
    };

    updateProjectConfiguration(tree, projectName, {
      ...project,
      targets: sortObjectKeys(targets),
    });

    // Only a website that signs in needs the pool seeded.
    if (
      (metadata?.components ?? []).some((component) =>
        WEBSITE_AUTH_GENERATOR_IDS.includes(component.generator ?? ''),
      )
    ) {
      await addWebsiteCognitoContributor(
        tree,
        { ...project, name: projectName } as ProjectConfiguration,
        DEPENDENCIES,
      );
    }
  }

  await formatFilesInSubtree(tree);

  return { nextSteps };
}
