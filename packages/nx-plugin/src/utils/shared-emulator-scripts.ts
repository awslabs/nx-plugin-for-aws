/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';
import {
  generateFiles,
  joinPathFragments,
  OverwriteStrategy,
  type ProjectConfiguration,
  readJson,
  type TargetConfiguration,
  type Tree,
} from '@nx/devkit';
import {
  type DependencyDeclaration,
  forDependencies,
  type MustDeclare,
} from './declared-dependencies.js';
import { addDependenciesToPackageJson } from './dependencies.js';
import { esmVars } from './module-format.js';
import { toProjectRelativePath } from './paths.js';
import {
  PACKAGES_DIR,
  SHARED_SCRIPTS_DIR,
} from './shared-constructs-constants.js';
import { ensureSharedScriptsProject } from './shared-scripts.js';
import { type ITsDepVersion, withVersions } from './versions.js';

/** Dependencies a caller must declare to use the shared emulator scripts. */
export const SHARED_EMULATOR_SCRIPTS_DEPENDENCIES = [
  { name: '@aws-sdk/client-appconfig' },
  { name: 'tsx' },
] as const satisfies readonly { name: ITsDepVersion }[];

/** The target name every generator that can run against the emulator adds. */
export const EMULATE_TARGET = 'emulate';

/** The target an `emulate` target wraps, unless its caller names another. */
const SERVE_TARGET = 'serve';

/**
 * Ensures the shared scripts package exists and adds the emulator scripts to
 * packages/common/scripts/src/emulator/. One set of scripts serves every
 * generator that vends an `emulate` target.
 */
export async function sharedEmulatorScriptsGenerator<
  const D extends DependencyDeclaration,
>(
  tree: Tree,
  declaration: D & MustDeclare<typeof SHARED_EMULATOR_SCRIPTS_DEPENDENCIES, D>,
): Promise<void> {
  const scriptsDir = joinPathFragments(PACKAGES_DIR, SHARED_SCRIPTS_DIR);
  const declared =
    forDependencies<typeof SHARED_EMULATOR_SCRIPTS_DEPENDENCIES>(declaration);

  await ensureSharedScriptsProject(tree);

  generateFiles(
    tree,
    joinPathFragments(
      import.meta.dirname,
      'files',
      SHARED_SCRIPTS_DIR,
      'src',
      'emulator',
    ),
    joinPathFragments(scriptsDir, 'src', 'emulator'),
    esmVars(tree),
    { overwriteStrategy: OverwriteStrategy.KeepExisting },
  );

  addDependenciesToPackageJson(
    tree,
    withVersions(declared, ['@aws-sdk/client-appconfig']),
    {},
    joinPathFragments(scriptsDir, 'package.json'),
  );
  // tsx runs the scripts from the workspace root. A root manifest already
  // pointing at the catalog is left as it is: the catalog entry carries the
  // version there, and this generator does not own it — the caller that
  // declares `tsx` itself wrote it, and the version sync migration keeps it
  // current, which is what `ownedElsewhere` on these entries says.
  //
  // The scripts package above is written on every call either way. A caller
  // that adds a target per component calls in once per component, so that
  // manifest does take a second write, and raising a stale catalog entry there
  // is the only path that does it.
  //
  // Two released migrations reach this too — `v1.13.0/0002-add-trpc-api-emulate-target`
  // and `v1.14.0/0001-add-smithy-api-emulate-target` — so in a catalog
  // workspace they no longer raise a stale `tsx` entry either. That is safe:
  // `sync-vended-versions` writes catalog entries in `pnpm-workspace.yaml` and
  // `.yarnrc.yml`, and as the manifest's `everyMigration` entry it runs after
  // every other migration, so the entry still reaches the vended version in
  // the same `nx migrate`.
  if (!rootDeclaresReference(tree, 'tsx')) {
    addDependenciesToPackageJson(tree, {}, withVersions(declared, ['tsx']));
  }
}

/**
 * Whether the workspace root manifest declares `packageName` as a reference to
 * something other than a version — a `catalog:` entry, or a `workspace:`,
 * `file:` or `npm:` target. The version then lives outside the manifest, so
 * writing one over it changes the wrong place.
 *
 * The root manifest is there whenever this runs: the write it guards is
 * devkit's `addDependenciesToPackageJson`, which reads that manifest before
 * anything else, so this path has always required one.
 */
const rootDeclaresReference = (tree: Tree, packageName: string): boolean => {
  const manifest = readJson<{
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  }>(tree, 'package.json');
  const declaredVersion =
    manifest.dependencies?.[packageName] ??
    manifest.devDependencies?.[packageName];
  return declaredVersion?.includes(':') ?? false;
};

/** Characters that would make a serve command a shell script rather than an argv. */
const SHELL_SYNTAX = /[|&;<>$`(){}[\]*?!~"'\\]/;

/**
 * The option a `serve` target spells its command in, with that command.
 *
 * `nx:run-commands` accepts either, and the generators use both: a singular
 * `command` string, or a `commands` array. The shape matters beyond reading it,
 * because the `emulate` target is written back in the same one — a target
 * carrying both keys is one Nx refuses to run.
 */
interface ServeCommand {
  readonly key: 'command' | 'commands';
  readonly command: unknown;
}

/**
 * The one command a `serve` target runs, or undefined when it does not run
 * exactly one. A target with both `command` and `commands`, with neither, or
 * with a `commands` array of any length but one, has no single command to wrap.
 */
const serveCommand = (
  serve: TargetConfiguration | undefined,
): ServeCommand | undefined => {
  const options = serve?.options;
  const hasCommand = options?.command !== undefined;
  const hasCommands = options?.commands !== undefined;
  if (hasCommand === hasCommands) {
    return undefined;
  }
  if (hasCommand) {
    return { key: 'command', command: options.command };
  }
  const commands: unknown = options.commands;
  return Array.isArray(commands) && commands.length === 1
    ? { key: 'commands', command: commands[0] }
    : undefined;
};

/**
 * Why this `serve` target cannot be wrapped, or undefined when it can. One
 * decision for both callers: the generator throws on it, because vending a
 * target that fails at run time is worse than refusing to write one, and the
 * migration reports it through `nextSteps` and leaves the project alone,
 * because a migration must not abort part-way through a workspace.
 *
 * `sourceTargetName` names the target in the message. A component generator
 * wraps its component's own `<component>-serve`, so the default would name a
 * target the project does not have.
 */
export const emulateTargetBlocker = (
  serve: TargetConfiguration | undefined,
  sourceTargetName: string = SERVE_TARGET,
): string | undefined => {
  const resolved = serveCommand(serve);
  if (!resolved) {
    return `its '${sourceTargetName}' target must run exactly one command`;
  }
  const { command } = resolved;
  if (typeof command !== 'string' || SHELL_SYNTAX.test(command)) {
    return `its '${sourceTargetName}' command must be a plain command with no shell syntax, but is '${String(command)}'`;
  }
  return undefined;
};

/**
 * The project's serve command, as an argv the emulator script can spawn without
 * a second shell, and the option it was spelled in. A serve target the wrapper
 * cannot carry is a generator bug rather than something to leave half-working
 * in a user's workspace, so this throws instead of writing a target that would
 * fail at run time.
 */
const requireServeCommand = (
  projectName: string,
  serve: TargetConfiguration | undefined,
  sourceTargetName: string,
  targetName: string,
): { key: ServeCommand['key']; command: string } => {
  const blocker = emulateTargetBlocker(serve, sourceTargetName);
  if (blocker) {
    throw new Error(
      `Cannot add an '${targetName}' target to ${projectName}: ${blocker}.`,
    );
  }
  // Resolved again rather than returned from the blocker, so the blocker stays
  // the single decision both callers share. It is a plain string by now.
  const { key, command } = serveCommand(serve);
  return { key, command: command as string };
};

export interface AddEmulateTargetOptions {
  readonly project: ProjectConfiguration;
  /**
   * The target whose command is wrapped, `serve` by default. A component
   * generator, which puts several runnable components on one project, names its
   * component's own `<component>-serve`.
   */
  readonly sourceTargetName?: string;
  /**
   * The target written, `emulate` by default. A component generator names its
   * component's own `<component>-emulate` and aggregates those under a
   * project-level `emulate` with `addComponentTargetToProjectTarget`.
   */
  readonly targetName?: string;
}

/**
 * `serve`'s dependencies, in an array of their own, with anything already on
 * `emulate` kept after them. Each target holds its own array, so a connection
 * generator pushing onto `emulate.dependsOn` cannot change what `serve` depends
 * on, and `serve` leads because that is where the command comes from.
 *
 * An entry is a target name or an object naming projects and a target, so
 * duplicates are compared by value rather than by identity.
 */
const mergedDependsOn = (
  existing: TargetConfiguration | undefined,
  serve: TargetConfiguration,
): TargetConfiguration['dependsOn'] | undefined =>
  dedupeDependsOn([...(serve.dependsOn ?? []), ...(existing?.dependsOn ?? [])]);

/**
 * The dependencies with any repeat removed, or undefined when there are none.
 * An entry is a target name or an object naming projects and a target, so
 * duplicates are compared by value rather than by identity.
 */
export const dedupeDependsOn = (
  dependencies: NonNullable<TargetConfiguration['dependsOn']>,
): TargetConfiguration['dependsOn'] | undefined => {
  const kept: NonNullable<TargetConfiguration['dependsOn']> = [];
  for (const dependency of dependencies) {
    if (!kept.some((already) => isDeepStrictEqual(already, dependency))) {
      kept.push(dependency);
    }
  }
  return kept.length > 0 ? kept : undefined;
};

/**
 * The orchestrator call that runs `command` against the emulator, as an
 * `emulate` target's command. Posix separators whatever the host, so a
 * workspace generated on Windows commits the same command as one generated on
 * Linux or macOS.
 *
 * `addEmulateTarget` derives its command from `serve`; this is for a project
 * that cannot. Both go through here, so the relative path to the vended
 * orchestrator and the way it is invoked have one source.
 *
 * The command is spawned without a shell, so shell syntax in it would reach
 * the orchestrator as literal argv entries and fail at run time rather than
 * here.
 */
export const emulateCommand = (
  project: ProjectConfiguration,
  command: string,
): string => {
  if (SHELL_SYNTAX.test(command)) {
    throw new Error(
      `Cannot run '${command}' against the emulator from ${project.name}: an emulate command must be a plain command with no shell syntax, because the orchestrator spawns it without a shell.`,
    );
  }
  const emulatorDir = toProjectRelativePath(
    project,
    joinPathFragments(PACKAGES_DIR, SHARED_SCRIPTS_DIR, 'src', 'emulator'),
  );
  return `tsx ${emulatorDir}/emulate.ts ${command}`;
};

export interface EmulateTargetForCommandOptions {
  readonly project: ProjectConfiguration;
  /** What to run against the emulator, in place of the project's `serve`. */
  readonly command: string;
  readonly dependsOn?: TargetConfiguration['dependsOn'];
  /**
   * Variables the command runs with, for something only this target may do.
   * They reach the orchestrator, which passes its own environment on to the
   * command it starts.
   */
  readonly env?: Record<string, string>;
}

/**
 * An `emulate` target running a command the caller names, for a project whose
 * own `serve` target cannot supply one.
 *
 * A React website is that project: its `serve` is inferred by `@nx/vite/plugin`
 * and absent from `project.json`, so there is nothing for `addEmulateTarget` to
 * read — and its emulate command is not its serve command anyway, because the
 * dev server has to be pinned to a loopback host and run in the mode that
 * points it at local APIs.
 */
export const emulateTargetForCommand = ({
  project,
  command,
  dependsOn,
  env,
}: EmulateTargetForCommandOptions): TargetConfiguration => ({
  executor: 'nx:run-commands',
  continuous: true,
  ...(dependsOn && { dependsOn }),
  options: {
    command: emulateCommand(project, command),
    cwd: '{projectRoot}',
    ...(env && { env }),
  },
});

/**
 * Adds the project's `emulate` target: its own `serve` command, run against the
 * AWS Emulator on this machine rather than a deployed account.
 *
 * `serve` is the single source of how the project starts, so the target is
 * derived from it the same way `dev` is. Everything the emulator needs — the
 * endpoint, the credentials it generates, its certificate, the AppConfig
 * application the generated code reads, and clearing `LOCAL_DEV` so the vended
 * clients take their deployed branch — is the vended script's job, so a
 * generator adding this target carries none of it. The script sets those
 * through the environment, which every AWS SDK reads, so a Python or CLI serve
 * command reaches the emulator through the same path a Node one does.
 *
 * A component generator puts several runnable components on one project, so it
 * names the pair of targets instead of taking the defaults: `sourceTargetName`
 * is its component's `<component>-serve` and `targetName` its
 * `<component>-emulate`. The project-level `emulate` that starts them all is
 * `addComponentTargetToProjectTarget`'s job, as the project-level `dev` is.
 *
 * Call it after any surgery on `serve`, so the command it reads is final.
 *
 * The target is written in the same shape `serve` uses — a singular `command`
 * or a one-element `commands` — rather than one of them always, since a target
 * carrying both keys is one Nx refuses to run.
 *
 * `dependsOn` is `serve`'s own, in a fresh array, with anything already on
 * `emulate` kept after it: a connection generator adding to one target must not
 * change the other.
 *
 * The scripts themselves are written `KeepExisting`, so a later change to one
 * of them does not reach a workspace that already has it: that change needs its
 * own migration, anchored on the text as shipped (see CONTRIBUTING, Migrations).
 */
export async function addEmulateTarget<const D extends DependencyDeclaration>(
  tree: Tree,
  {
    project,
    sourceTargetName = SERVE_TARGET,
    targetName = EMULATE_TARGET,
  }: AddEmulateTargetOptions,
  declaration: D & MustDeclare<typeof SHARED_EMULATOR_SCRIPTS_DEPENDENCIES, D>,
): Promise<void> {
  const serve = project.targets?.[sourceTargetName];
  const { key, command } = requireServeCommand(
    project.name,
    serve,
    sourceTargetName,
    targetName,
  );

  await sharedEmulatorScriptsGenerator(
    tree,
    forDependencies<typeof SHARED_EMULATOR_SCRIPTS_DEPENDENCIES>(declaration),
  );

  // Posix separators whatever the host, so a workspace generated on Windows
  // commits the same command as one generated on Linux or macOS.
  const existing = project.targets[targetName];
  const wrapped = emulateCommand(project, command);

  const options = {
    // Anything a connection generator added survives a re-run, including an
    // option of its own and an extra env entry. This generator owns the command
    // and whatever `serve` itself sets.
    ...existing?.options,
    ...serve.options,
    ...((existing?.options?.env || serve.options?.env) && {
      env: { ...existing?.options?.env, ...serve.options?.env },
    }),
    // Assigned to the key `serve` already put there, so it keeps its place and
    // the serialized target does not move between runs.
    [key]: key === 'command' ? wrapped : [wrapped],
  };
  // A target of the other shape — one `existing` carries from a hand edit —
  // would leave Nx with both keys to choose between.
  delete options[key === 'command' ? 'commands' : 'command'];

  const dependsOn = mergedDependsOn(existing, serve);

  project.targets[targetName] = {
    ...existing,
    ...serve,
    ...(dependsOn && { dependsOn }),
    options,
  };
}
