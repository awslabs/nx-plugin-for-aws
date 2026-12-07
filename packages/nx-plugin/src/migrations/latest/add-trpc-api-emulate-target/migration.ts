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
  SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
} from '../../../utils/shared-emulator-scripts.js';

/**
 * tRPC API projects gained an `emulate` target: their own `serve` command, run
 * against AWS Emulator on the user's machine rather than a deployed account.
 *
 * The target is derived from `serve`, so a project whose `serve` target no
 * longer matches the shape the generator produced is left alone and reported:
 * guessing a command would give the user a target that fails when they run it.
 *
 * How to write a migration:
 * - https://nx.dev/docs/kb/migration-generators
 * - What `nextSteps` means: https://nx.dev/docs/reference/devkit/MigrationReturnObject
 */

/**
 * The generator ids a workspace can have recorded for a tRPC API. The generator
 * was renamed from `trpc#api` in v0.10.0, but projects only began recording
 * their generator id in v0.28.0, so no workspace holds the old one.
 */
const TRPC_API_GENERATOR_IDS = ['ts#trpc-api'];

/**
 * The emulator scripts' own dependencies, declared here rather than taken from
 * the generator so a later change to what the generator owns cannot turn this
 * migration into a silent no-op.
 */
const DEPENDENCIES = declareDependencies()({
  ts: [...SHARED_EMULATOR_SCRIPTS_DEPENDENCIES],
});

/** Whether `serve` still looks like the target the generator wrote. */
const isGeneratedServeTarget = (
  serve: TargetConfiguration | undefined,
): boolean =>
  serve?.executor === 'nx:run-commands' &&
  Array.isArray(serve.options?.commands) &&
  serve.options.commands.length === 1 &&
  typeof serve.options.commands[0] === 'string';

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];

  for (const [projectName, project] of getProjects(tree)) {
    const generator = (project.metadata as { generator?: string } | undefined)
      ?.generator;
    if (!generator || !TRPC_API_GENERATOR_IDS.includes(generator)) continue;

    // Already migrated, so a re-run changes nothing.
    if (project.targets?.[EMULATE_TARGET]) continue;

    if (!isGeneratedServeTarget(project.targets?.serve)) {
      nextSteps.push(
        `Add an '${EMULATE_TARGET}' target to ${projectName} by hand if you want to run it against AWS Emulator — its 'serve' target no longer matches the shape the generator produced, so the command to wrap could not be read.`,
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
