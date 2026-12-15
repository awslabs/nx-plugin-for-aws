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
  PROXY_FILE,
  PROXY_MANUAL_STEP,
  PROXY_TEMPLATE_DIR,
  registerEmulatorProxy,
} from '../../../ts/react-website/app/emulator-proxy-registration.js';
import {
  addWebsiteCognitoContributor,
  WEBSITE_COGNITO_CONTRIBUTOR_DEPENDENCIES,
} from '../../../ts/react-website/cognito-auth/emulator-contributor.js';
import { applyAuthEndpointOverrides } from '../../../ts/react-website/cognito-auth/endpoint-overrides.js';
import { addTsDependencies } from '../../../utils/add-dependencies.js';
import { matchGritQL } from '../../../utils/ast.js';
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
 * sign-in instead of failing now, visibly. So is a website whose `CognitoAuth`
 * or `useSigV4` the `website-auth-endpoint-overrides` migration could not edit,
 * for the same reason: those files would still name the regional Cognito
 * endpoints rather than the emulated ones. A project that already has an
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

/**
 * What the website project itself gains. The proxy this writes is a plain
 * `.ts` file in the website rather than a config, and the vended biome config
 * only exempts `*.config.*` from `noUndeclaredDependencies`, so the website
 * has to declare the vite type the proxy imports or its own `lint` fails.
 *
 * Separate from the declaration above because that one is installed into the
 * shared scripts package, not the website.
 */
const WEBSITE_DEPENDENCIES = declareDependencies()({
  ts: [{ name: 'vite', dev: true }],
});

/**
 * What the target runs. The generator holds its own copy, so a change to
 * either fails this migration's convergence spec rather than silently leaving
 * migrated workspaces on the old command.
 *
 * `--strictPort` because the port is baked into the seeded app client's
 * callback URLs, so a moved port breaks sign-in rather than saying the port is
 * taken.
 */
const WEBSITE_EMULATE_COMMAND =
  'vite --mode local-dev --host 127.0.0.1 --strictPort';
/**
 * What marks the dev server this target starts as the one allowed to mount the
 * emulator proxy. The generator holds its own copy, for the same reason as the
 * command above.
 */
const WEBSITE_EMULATE_ENV = { AWS_EMULATOR_DEV_PROXY: '1' };

/**
 * The two files `website-auth-endpoint-overrides` edits, with the GritQL that
 * matches the shape it leaves. This migration applies the same edits first
 * (see `migration` below), and a file they could not edit still signs in
 * against the regional Cognito endpoints — so nothing in it would read the
 * emulated ones this target's contributor seeds.
 */
const AUTH_OVERRIDE_FILES = [
  {
    file: ['components', 'CognitoAuth', 'index.tsx'],
    overridden: '`cognitoProps.authority`',
  },
  {
    file: ['hooks', 'useSigV4.tsx'],
    overridden: '`cognitoProps.identityEndpoint`',
  },
] as const;

/**
 * Whether both of those files read the endpoints runtime config can override.
 *
 * A file the website does not have is not a file that has diverged: `useSigV4`
 * reaches a website only through an IAM-authenticated API connection, and the
 * earlier migration skips what is not there in the same way.
 */
const honoursEndpointOverrides = async (
  tree: Tree,
  project: ProjectConfiguration,
): Promise<boolean> => {
  const sourceRoot =
    project.sourceRoot ?? joinPathFragments(project.root, 'src');
  for (const { file, overridden } of AUTH_OVERRIDE_FILES) {
    const path = joinPathFragments(sourceRoot, ...file);
    if (tree.exists(path) && !(await matchGritQL(tree, path, overridden))) {
      return false;
    }
  }
  return true;
};

/** Both of those files, named from the workspace root, for a report. */
const authOverrideFilePaths = (project: ProjectConfiguration): string[] => {
  const sourceRoot =
    project.sourceRoot ?? joinPathFragments(project.root, 'src');
  return AUTH_OVERRIDE_FILES.map(({ file }) =>
    joinPathFragments(sourceRoot, ...file),
  );
};

/**
 * `emulate`'s own dependencies, read off `dev`. A connection generator put
 * them on `dev`, and today's generators put the matching `emulate` edge on
 * `emulate`, so a migrated workspace has to end up with both.
 *
 * A project named by `dev` that has no continuous `emulate` target of its own
 * is left out, exactly as the connection generator leaves it out: naming it
 * would give the user a target that cannot run. A plain target name — code
 * generation the dev server reads — carries over as it is.
 *
 * An entry naming a `dev` target but no project at all is carried nowhere and
 * returned in `dropped` instead, because there is nothing here to say whose
 * `emulate` was meant. No connection generator writes that, but a hand-edited
 * `dev` can.
 */
const emulateDependsOn = (
  tree: Tree,
  dev: TargetConfiguration | undefined,
): {
  dependsOn: TargetConfiguration['dependsOn'] | undefined;
  dropped: NonNullable<TargetConfiguration['dependsOn']>;
} => {
  const projects = getProjects(tree);
  const hasEmulate = (names: readonly string[]): boolean =>
    names.every(
      (name) => projects.get(name)?.targets?.[EMULATE_TARGET]?.continuous,
    );

  const dependsOn: NonNullable<TargetConfiguration['dependsOn']> = [];
  const dropped: NonNullable<TargetConfiguration['dependsOn']> = [];
  for (const dependency of dev?.dependsOn ?? []) {
    if (typeof dependency === 'string' || dependency.target !== 'dev') {
      dependsOn.push(dependency);
      continue;
    }
    const names =
      typeof dependency.projects === 'string'
        ? [dependency.projects]
        : (dependency.projects ?? []);
    if (names.length === 0) {
      dropped.push(dependency);
    } else if (hasEmulate(names)) {
      dependsOn.push({ ...dependency, target: EMULATE_TARGET });
    }
  }
  return { dependsOn: dedupeDependsOn(dependsOn), dropped };
};

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];

  // The same edits `website-auth-endpoint-overrides` makes, applied here
  // too because nothing fixes which of the two runs first: they shipped in
  // one commit, so `nx migrate` orders them by name and runs this one first.
  // Without this, a first run skipped every website with auth and a re-run
  // added the target, so migrating twice changed the workspace. The edits
  // are idempotent, and that migration reports the files they could not
  // reach, so its next steps are not repeated here.
  await applyAuthEndpointOverrides(tree);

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

    // Only a website that signs in needs the pool seeded.
    const signsIn = (metadata?.components ?? []).some((component) =>
      WEBSITE_AUTH_GENERATOR_IDS.includes(component.generator ?? ''),
    );

    // A website whose CognitoAuth or useSigV4 the earlier migration could not
    // edit still names the regional Cognito endpoints, so it would never read
    // the emulated ones the contributor writes. Better no target than one
    // whose sign-in dies at the first discovery fetch.
    if (
      signsIn &&
      !(await honoursEndpointOverrides(tree, project as ProjectConfiguration))
    ) {
      nextSteps.push(
        `Add an '${EMULATE_TARGET}' target to ${projectName} by hand if you want to run it against AWS Emulator — ${authOverrideFilePaths(project as ProjectConfiguration).join(' and ')} still sign in against the regional Cognito endpoints, so nothing would read the emulated ones the target seeds. Make the edits the 'website-auth-endpoint-overrides' next steps name first.`,
      );
      continue;
    }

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

    if (!(await registerEmulatorProxy(tree, configPath))) {
      if (!hadProxy) {
        tree.delete(joinPathFragments(project.root, PROXY_FILE));
      }
      nextSteps.push(
        `Add an '${EMULATE_TARGET}' target to ${projectName} by hand if you want to run it against AWS Emulator — ${configPath} has changed since it was generated, so the dev-server proxy the emulated sign-in goes through could not be registered. ${PROXY_MANUAL_STEP}`,
      );
      continue;
    }

    await sharedEmulatorScriptsGenerator(tree, DEPENDENCIES);
    addTsDependencies(tree, WEBSITE_DEPENDENCIES, {
      projectRoot: project.root,
    });

    const { dependsOn, dropped } = emulateDependsOn(tree, project.targets?.dev);
    const targets = {
      ...project.targets,
      [EMULATE_TARGET]: emulateTargetForCommand({
        project: project as ProjectConfiguration,
        command: WEBSITE_EMULATE_COMMAND,
        env: WEBSITE_EMULATE_ENV,
        dependsOn,
      }),
    };
    if (dropped.length > 0) {
      nextSteps.push(
        `${projectName}'s 'dev' target depends on ${dropped.map((dependency) => JSON.stringify(dependency)).join(', ')}, which names no project, so the matching '${EMULATE_TARGET}' dependency could not be added. Add it to the '${EMULATE_TARGET}' target by hand if the projects it meant have one.`,
      );
    }

    updateProjectConfiguration(tree, projectName, {
      ...project,
      targets: sortObjectKeys(targets),
    });

    if (signsIn) {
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
