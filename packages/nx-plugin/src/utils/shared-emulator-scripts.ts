/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  generateFiles,
  joinPathFragments,
  OverwriteStrategy,
  type ProjectConfiguration,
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
  // tsx runs the scripts from the workspace root.
  addDependenciesToPackageJson(tree, {}, withVersions(declared, ['tsx']));
}

/** Characters that would make a serve command a shell script rather than an argv. */
const SHELL_SYNTAX = /[|&;<>$`(){}[\]*?!~"'\\]/;

/**
 * Why this `serve` target cannot be wrapped, or undefined when it can. One
 * decision for both callers: the generator throws on it, because vending a
 * target that fails at run time is worse than refusing to write one, and the
 * migration reports it through `nextSteps` and leaves the project alone,
 * because a migration must not abort part-way through a workspace.
 */
export const emulateTargetBlocker = (
  serve: TargetConfiguration | undefined,
): string | undefined => {
  const commands = serve?.options?.commands;
  if (!Array.isArray(commands) || commands.length !== 1) {
    return `its 'serve' target must run exactly one command`;
  }
  const [command] = commands;
  if (typeof command !== 'string' || SHELL_SYNTAX.test(command)) {
    return `its 'serve' command must be a plain command with no shell syntax, but is '${String(command)}'`;
  }
  return undefined;
};

/**
 * The project's serve command, as an argv the emulator script can spawn without
 * a second shell. A serve target the wrapper cannot carry is a generator bug
 * rather than something to leave half-working in a user's workspace, so this
 * throws instead of writing a target that would fail at run time.
 */
const serveCommand = (
  projectName: string,
  serve: TargetConfiguration | undefined,
): string => {
  const blocker = emulateTargetBlocker(serve);
  if (blocker) {
    throw new Error(
      `Cannot add an '${EMULATE_TARGET}' target to ${projectName}: ${blocker}.`,
    );
  }
  return serve.options.commands[0] as string;
};

export interface AddEmulateTargetOptions {
  readonly project: ProjectConfiguration;
}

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
 * Call it after any surgery on `serve`, so the command it reads is final.
 *
 * The scripts themselves are written `KeepExisting`, so a later change to one
 * of them does not reach a workspace that already has it: that change needs its
 * own migration, anchored on the text as shipped (see CONTRIBUTING, Migrations).
 */
export async function addEmulateTarget<const D extends DependencyDeclaration>(
  tree: Tree,
  { project }: AddEmulateTargetOptions,
  declaration: D & MustDeclare<typeof SHARED_EMULATOR_SCRIPTS_DEPENDENCIES, D>,
): Promise<void> {
  const serve = project.targets?.serve;
  const command = serveCommand(project.name, serve);

  await sharedEmulatorScriptsGenerator(
    tree,
    forDependencies<typeof SHARED_EMULATOR_SCRIPTS_DEPENDENCIES>(declaration),
  );

  // Posix separators whatever the host, so a workspace generated on Windows
  // commits the same command as one generated on Linux or macOS.
  const emulatorDir = toProjectRelativePath(
    project,
    joinPathFragments(PACKAGES_DIR, SHARED_SCRIPTS_DIR, 'src', 'emulator'),
  );

  const existing = project.targets[EMULATE_TARGET];

  project.targets[EMULATE_TARGET] = {
    // Anything a connection generator added survives a re-run, including an
    // option of its own and an extra env entry. This generator owns `commands`
    // and whatever `serve` itself sets.
    ...existing,
    ...serve,
    options: {
      ...existing?.options,
      ...serve.options,
      ...((existing?.options?.env || serve.options?.env) && {
        env: { ...existing?.options?.env, ...serve.options?.env },
      }),
      commands: [`tsx ${emulatorDir}/emulate.ts ${command}`],
    },
  };
}
