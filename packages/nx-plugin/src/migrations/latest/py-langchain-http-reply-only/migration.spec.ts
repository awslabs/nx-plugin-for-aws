/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  addProjectConfiguration,
  readProjectConfiguration,
  type Tree,
  updateProjectConfiguration,
} from '@nx/devkit';
import { beforeEach, describe, expect, it } from 'vitest';
import { pyAgentGenerator } from '../../../py/agent/generator.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import migration from './migration.js';

const PROJECT = 'test-project';
const MAIN_PY = `apps/${PROJECT}/proj_test_project/agent/main.py`;

const IMPORT = 'from langchain_core.messages import AIMessage\n';
const GUARD = `            # "messages" mode also yields the ToolMessage each tool returns. Only
            # the model's own reply is sent back, not the raw tool output.
            if not isinstance(message_chunk, AIMessage):
                continue
`;

const seedPythonProject = (tree: Tree): void => {
  addProjectConfiguration(tree, PROJECT, {
    root: `apps/${PROJECT}`,
    sourceRoot: `apps/${PROJECT}/proj_test_project`,
    targets: {
      build: {
        executor: '@nxlv/python:build',
        options: { outputPath: `dist/apps/${PROJECT}` },
      },
    },
  });
  tree.write(
    `apps/${PROJECT}/pyproject.toml`,
    `[project]
name = "proj.test_project"
version = "0.1.0"
dependencies = []

[dependency-groups]
dev = []

[tool.uv]
dev-dependencies = []
`,
  );
};

/**
 * Generates a LangChain HTTP agent with today's generator, then takes the fix
 * back out, leaving `main.py` as an earlier release vended it.
 */
const generateBeforeFix = async (
  tree: Tree,
  protocol: 'http' | 'a2a' = 'http',
): Promise<{ fixed: string; before: string }> => {
  await pyAgentGenerator(tree, {
    project: PROJECT,
    framework: 'langchain',
    protocol,
    infra: 'none',
    iac: 'cdk',
  });
  const fixed = tree.read(MAIN_PY, 'utf-8')!;
  const before = fixed.replace(IMPORT, '').replace(GUARD, '');
  tree.write(MAIN_PY, before);
  return { fixed, before };
};

describe('py-langchain-http-reply-only migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
    seedPythonProject(tree);
  });

  it('should skip non-AIMessage chunks in the shape the generator wrote', async () => {
    const { fixed, before } = await generateBeforeFix(tree);
    expect(before).not.toContain('AIMessage');

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(tree.read(MAIN_PY, 'utf-8')).toBe(fixed);
  });

  it('should be idempotent', async () => {
    const { fixed } = await generateBeforeFix(tree);

    await migration(tree);
    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(tree.read(MAIN_PY, 'utf-8')).toBe(fixed);
  });

  it('should leave a main.py that already has the fix untouched', async () => {
    await pyAgentGenerator(tree, {
      project: PROJECT,
      framework: 'langchain',
      protocol: 'http',
      infra: 'none',
      iac: 'cdk',
    });
    const fixed = tree.read(MAIN_PY, 'utf-8');

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(tree.read(MAIN_PY, 'utf-8')).toBe(fixed);
  });

  it('should skip and report a main.py whose stream loop has changed', async () => {
    const { before } = await generateBeforeFix(tree);
    const customised = before.replace(
      'text = _text(message_chunk.content)',
      'text = message_chunk.text()',
    );
    tree.write(MAIN_PY, customised);

    const { nextSteps } = await migration(tree);

    expect(tree.read(MAIN_PY, 'utf-8')).toBe(customised);
    expect(nextSteps).toHaveLength(1);
    expect(nextSteps[0]).toContain(MAIN_PY);
  });

  it('should leave agents on other frameworks and protocols alone', async () => {
    await generateBeforeFix(tree, 'a2a');
    const a2a = tree.read(MAIN_PY, 'utf-8');

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(tree.read(MAIN_PY, 'utf-8')).toBe(a2a);
  });

  it('should leave an HTTP agent on another framework alone', async () => {
    // The main.py still has the LangChain loop, so only the framework check
    // keeps the migration away from it.
    const { before } = await generateBeforeFix(tree);
    const config = readProjectConfiguration(tree, PROJECT);
    const metadata = config.metadata as {
      components: { framework?: string }[];
    };
    updateProjectConfiguration(tree, PROJECT, {
      ...config,
      metadata: {
        ...metadata,
        components: metadata.components.map((component) => ({
          ...component,
          framework: 'strands',
        })),
      },
    } as typeof config);

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(tree.read(MAIN_PY, 'utf-8')).toBe(before);
  });

  it('should do nothing when the project has no agent components', async () => {
    const { before } = await generateBeforeFix(tree);
    const config = readProjectConfiguration(tree, PROJECT);
    updateProjectConfiguration(tree, PROJECT, { ...config, metadata: {} });

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(tree.read(MAIN_PY, 'utf-8')).toBe(before);
  });
});
