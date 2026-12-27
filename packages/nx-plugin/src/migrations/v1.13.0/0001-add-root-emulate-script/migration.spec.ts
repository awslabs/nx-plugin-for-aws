/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { readJson, type Tree } from '@nx/devkit';
import { beforeEach, describe, expect, it } from 'vitest';
import presetGenerator from '../../../preset/generator.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import migration from './migration.js';

const EMULATE_SCRIPT = 'nx run-many --target emulate';

/** A workspace as it stood before the root `emulate` script existed. */
const withoutEmulateScript = async (tree: Tree): Promise<void> => {
  await presetGenerator(tree, { iac: 'cdk', containers: 'docker' });
  const packageJson = readJson(tree, 'package.json');
  delete packageJson.scripts.emulate;
  tree.write('package.json', `${JSON.stringify(packageJson, null, 2)}\n`);
};

describe('add-root-emulate-script migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
  });

  it('should converge on the script block a fresh workspace holds', async () => {
    const generated = createTreeUsingTsSolutionSetup();
    await presetGenerator(generated, { iac: 'cdk', containers: 'docker' });

    await withoutEmulateScript(tree);
    await migration(tree);

    // Key order as well as content: the generated block has `emulate` directly
    // after `dev`.
    expect(Object.entries(readJson(tree, 'package.json').scripts)).toEqual(
      Object.entries(readJson(generated, 'package.json').scripts),
    );
  });

  it('should put the script directly after dev', async () => {
    await withoutEmulateScript(tree);

    await migration(tree);

    const names = Object.keys(readJson(tree, 'package.json').scripts);
    expect(names[names.indexOf('dev') + 1]).toBe('emulate');
  });

  it('should be a no-op on a freshly generated workspace', async () => {
    await presetGenerator(tree, { iac: 'cdk', containers: 'docker' });
    const before = tree.read('package.json', 'utf-8');

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(tree.read('package.json', 'utf-8')).toBe(before);
  });

  it('should be idempotent when re-run', async () => {
    await withoutEmulateScript(tree);
    await migration(tree);
    const after = tree.read('package.json', 'utf-8');

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(tree.read('package.json', 'utf-8')).toBe(after);
  });

  it('should leave an emulate script of the user’s own alone, and report it', async () => {
    await withoutEmulateScript(tree);
    const packageJson = readJson(tree, 'package.json');
    packageJson.scripts.emulate = 'my-own-emulator';
    tree.write('package.json', `${JSON.stringify(packageJson, null, 2)}\n`);

    const { nextSteps } = await migration(tree);

    expect(readJson(tree, 'package.json').scripts.emulate).toBe(
      'my-own-emulator',
    );
    expect(nextSteps).toHaveLength(1);
    expect(nextSteps[0]).toContain("the root 'emulate' script is yours");
  });

  it('should report a customised dev script rather than guessing where to add it', async () => {
    await withoutEmulateScript(tree);
    const packageJson = readJson(tree, 'package.json');
    packageJson.scripts.dev = 'nx run-many --target dev --parallel=1';
    tree.write('package.json', `${JSON.stringify(packageJson, null, 2)}\n`);

    const { nextSteps } = await migration(tree);

    expect(readJson(tree, 'package.json').scripts.emulate).toBeUndefined();
    expect(readJson(tree, 'package.json').scripts.dev).toBe(
      'nx run-many --target dev --parallel=1',
    );
    expect(nextSteps).toHaveLength(1);
    expect(nextSteps[0]).toContain(EMULATE_SCRIPT);
  });

  it('should report a workspace with no dev script', async () => {
    tree.write(
      'package.json',
      JSON.stringify({ name: '@proj/source', scripts: { build: 'nx build' } }),
    );

    const { nextSteps } = await migration(tree);

    expect(readJson(tree, 'package.json').scripts.emulate).toBeUndefined();
    expect(nextSteps).toHaveLength(1);
  });

  it('should do nothing in a workspace with no root package.json', async () => {
    tree.delete('package.json');

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(tree.exists('package.json')).toBe(false);
  });

  it('should do nothing in a workspace whose package.json has no scripts', async () => {
    tree.write('package.json', JSON.stringify({ name: '@proj/source' }));

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toHaveLength(1);
    expect(readJson(tree, 'package.json').scripts).toBeUndefined();
  });
});
