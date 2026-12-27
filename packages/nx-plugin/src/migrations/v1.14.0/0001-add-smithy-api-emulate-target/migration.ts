/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  getProjects,
  type MigrationReturnObject,
  type ProjectConfiguration,
  type TargetConfiguration,
  type Tree,
  updateProjectConfiguration,
} from '@nx/devkit';
import { declareDependencies } from '../../../utils/declared-dependencies.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import { sortObjectKeys } from '../../../utils/object.js';
import {
  addEmulateTarget,
  EMULATE_TARGET,
  emulateTargetBlocker,
  SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
} from '../../../utils/shared-emulator-scripts.js';

/**
 * Smithy TypeScript API projects gained an `emulate` target: their own `serve`
 * command, run against AWS Emulator on the user's machine rather than a
 * deployed account.
 *
 * The target is derived from `serve`, so a project whose `serve` target no
 * longer matches the shape the generator produced is left alone and reported:
 * guessing a command would give the user a target that fails when they run it.
 * `serve` depends on `copy-ssdk` and `watch-copy-ssdk`, so the target it
 * derives inherits both and the emulated server reloads on a model change the
 * way the served one does.
 *
 * The root `emulate` script that runs every such target is not this
 * migration's business: `init` writes it for every workspace, and
 * `add-root-emulate-script` backfilled it.
 *
 * How to write a migration:
 * - https://nx.dev/docs/kb/migration-generators
 * - What `nextSteps` means: https://nx.dev/docs/reference/devkit/MigrationReturnObject
 */

/**
 * The generator ids a workspace can have recorded for a Smithy TypeScript API.
 * The generator has carried this one id since it was added in v0.50.0, which is
 * after v0.28.0, when projects began recording their generator id at all.
 */
const SMITHY_API_GENERATOR_IDS = ['ts#smithy-api'];

/**
 * The emulator scripts' own dependencies, declared here rather than taken from
 * the generator so a later change to what the generator owns cannot turn this
 * migration into a silent no-op.
 */
const DEPENDENCIES = declareDependencies()({
  ts: [...SHARED_EMULATOR_SCRIPTS_DEPENDENCIES],
});

/**
 * Why this project's `serve` target cannot be wrapped, or undefined when it
 * can. The command shape is decided by `emulateTargetBlocker`, the same
 * function the generator throws on, so the two cannot drift: a project this
 * says nothing about is one `addEmulateTarget` will accept.
 */
const serveBlocker = (
  serve: TargetConfiguration | undefined,
): string | undefined =>
  serve?.executor === 'nx:run-commands'
    ? emulateTargetBlocker(serve)
    : `its 'serve' target is not an 'nx:run-commands' target`;

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];

  for (const [projectName, project] of getProjects(tree)) {
    const generator = (project.metadata as { generator?: string } | undefined)
      ?.generator;
    if (!generator || !SMITHY_API_GENERATOR_IDS.includes(generator)) continue;

    // Already migrated, so a re-run changes nothing.
    if (project.targets?.[EMULATE_TARGET]) continue;

    const blocker = serveBlocker(project.targets?.serve);
    if (blocker) {
      nextSteps.push(
        `Add an '${EMULATE_TARGET}' target to ${projectName} by hand if you want to run it against AWS Emulator — its 'serve' target no longer matches the shape the generator produced, so the command to wrap could not be read (${blocker}).`,
      );
      continue;
    }

    await addEmulateTarget(
      tree,
      { project: project as ProjectConfiguration },
      DEPENDENCIES,
    );

    updateProjectConfiguration(tree, projectName, {
      ...project,
      targets: sortObjectKeys(project.targets),
    });
  }

  await formatFilesInSubtree(tree);

  return { nextSteps };
}
