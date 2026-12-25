/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { addProjectConfiguration, type Tree } from '@nx/devkit';
import { beforeEach, describe, expect, it } from 'vitest';
import { pyAgentGenerator } from '../../../py/agent/generator.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import migration from './migration.js';

const MAIN = 'apps/py-project/proj_py_project/agent/main.py';

describe('py-langchain-a2a-text-reply migration', () => {
  let tree: Tree;
  let generated: string;
  let previous: string;

  beforeEach(async () => {
    tree = createTreeUsingTsSolutionSetup();
    tree.write('aws-nx-plugin.config.mts', 'export default {};\n');
    addProjectConfiguration(tree, 'py-project', {
      root: 'apps/py-project',
      sourceRoot: 'apps/py-project/proj_py_project',
      targets: {},
    });
    tree.write(
      'apps/py-project/pyproject.toml',
      '[project]\nname = "proj.py_project"\nversion = "0.1.0"\ndependencies = []\n\n[dependency-groups]\ndev = []\n',
    );
    await pyAgentGenerator(tree, {
      project: 'py-project',
      name: 'agent',
      framework: 'langchain',
      protocol: 'a2a',
      infra: 'none',
      iac: 'cdk',
    });
    await formatFilesInSubtree(tree);
    generated = tree.read(MAIN, 'utf-8')!;

    // The file as the previous version wrote it: no `_text` helper.
    previous = generated
      .replace(/def _text\([\s\S]*?(?=class _GraphAgentExecutor)/, '')
      .replace(
        '_text(result["messages"][-1].content)',
        'result["messages"][-1].content',
      );
    expect(previous).not.toContain('_text(');
  }, 60_000);

  it('should bring an untouched agent to what the generator writes today', async () => {
    tree.write(MAIN, previous);

    const result = await migration(tree);

    expect(tree.read(MAIN, 'utf-8')).toBe(generated);
    expect(result.nextSteps).toEqual([]);
  });

  it('should leave a customised reply alone and report it', async () => {
    const customised = previous.replace(
      'result["messages"][-1].content',
      'str(result["messages"][-1].content)',
    );
    tree.write(MAIN, customised);

    const result = await migration(tree);

    expect(tree.read(MAIN, 'utf-8')).toBe(customised);
    expect(result.nextSteps).toHaveLength(1);
    expect(result.nextSteps?.[0]).toContain(MAIN);
  });

  it('should leave a file with its own _text helper alone', async () => {
    const customised = previous.replace(
      'class _GraphAgentExecutor',
      'def _text(content):\n    return str(content)\n\n\nclass _GraphAgentExecutor',
    );
    tree.write(MAIN, customised);

    const result = await migration(tree);

    expect(tree.read(MAIN, 'utf-8')).toBe(customised);
    expect(result.nextSteps).toHaveLength(1);
  });

  it('should change nothing on a second run', async () => {
    tree.write(MAIN, previous);
    await migration(tree);
    const once = tree.read(MAIN, 'utf-8');

    const result = await migration(tree);

    expect(tree.read(MAIN, 'utf-8')).toBe(once);
    expect(result.nextSteps).toEqual([]);
  });
});
