/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { join } from 'node:path';
import {
  addProjectConfiguration,
  generateFiles,
  OverwriteStrategy,
  type Tree,
} from '@nx/devkit';
import { pyAgentGenerator } from '../../../py/agent/generator.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import deleteErrorsMigration from '../py-langchain-s3-checkpoint-delete-errors/migration.js';
import migration from './migration.js';

const CORE_DIR = 'packages/common/agent_connection/proj_agent_connection/core';
const SAVER = `${CORE_DIR}/s3_checkpoint_saver_langchain.py`;
const RELEASED_SAVER_DIR = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  '..',
  '__fixtures__',
  's3-checkpoint-saver-v1.21.0',
);

const readSaver = (tree: Tree) => tree.read(SAVER, 'utf-8');

const seedReleasedSaver = async (tree: Tree) => {
  generateFiles(
    tree,
    RELEASED_SAVER_DIR,
    CORE_DIR,
    {},
    { overwriteStrategy: OverwriteStrategy.Overwrite },
  );
  await formatFilesInSubtree(tree);
};

describe('py-langchain-s3-checkpoint-parent migration', () => {
  let tree: Tree;
  let generated: string;

  beforeEach(async () => {
    tree = createTreeUsingTsSolutionSetup();
    addProjectConfiguration(tree, 'agents', {
      root: 'apps/agents',
      sourceRoot: 'apps/agents/proj_agents',
      targets: {},
    });
    tree.write(
      'apps/agents/pyproject.toml',
      '[project]\nname = "proj.agents"\nversion = "0.1.0"\ndependencies = []\n',
    );
    await pyAgentGenerator(tree, {
      project: 'agents',
      name: 'agent',
      framework: 'langchain',
      protocol: 'http',
      session: 's3',
      infra: 'none',
      iac: 'cdk',
      preferInstallDependencies: false,
    });
    generated = readSaver(tree);
  });

  it('should bring the released saver to what the generator writes today', async () => {
    await seedReleasedSaver(tree);
    expect(readSaver(tree)).not.toEqual(generated);

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect((await deleteErrorsMigration(tree)).nextSteps).toEqual([]);
    expect(readSaver(tree)).toEqual(generated);
  });

  it('should keep edits made elsewhere in the file', async () => {
    await seedReleasedSaver(tree);
    const edited = (content: string) =>
      content.replace(
        'No checkpoints found for thread_id=%s',
        'Nothing stored for thread_id=%s',
      );
    tree.write(SAVER, edited(readSaver(tree)));

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect((await deleteErrorsMigration(tree)).nextSteps).toEqual([]);
    expect(readSaver(tree)).toEqual(edited(generated));
  });

  it('should leave a changed saver alone and report it', async () => {
    await seedReleasedSaver(tree);
    const customised = readSaver(tree).replace(
      'checkpoints = checkpoints[:limit]',
      'checkpoints = checkpoints[: limit + 1]',
    );
    tree.write(SAVER, customised);

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toHaveLength(1);
    expect(nextSteps[0]).toContain(SAVER);
    expect(readSaver(tree)).toEqual(customised);
  });

  it('should report a rewritten saver that does not save the parent id', async () => {
    const rewritten =
      '# parent_checkpoint_id\nclass S3CheckpointSaver:\n    pass\n';
    tree.write(SAVER, rewritten);

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toHaveLength(1);
    expect(nextSteps[0]).toContain(SAVER);
    expect(readSaver(tree)).toEqual(rewritten);
  });

  it('should leave a newly generated saver alone without reporting it', async () => {
    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(readSaver(tree)).toEqual(generated);
  });

  it('should change nothing on a second run', async () => {
    await seedReleasedSaver(tree);
    await migration(tree);
    const migrated = readSaver(tree);

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(readSaver(tree)).toEqual(migrated);
  });

  it('should do nothing in a workspace without the saver', async () => {
    tree.delete(SAVER);

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(tree.exists(SAVER)).toBe(false);
  });
});
