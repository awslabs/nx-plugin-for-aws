/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  readProjectConfiguration,
  type Tree,
  updateProjectConfiguration,
} from '@nx/devkit';
import { beforeEach, describe, expect, it } from 'vitest';
import { pyAgentGenerator } from '../../../py/agent/generator.js';
import { pyProjectGenerator } from '../../../py/project/generator.js';
import type { ComponentMetadata } from '../../../utils/nx.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import migration from './migration.js';

const PROJECT = 'proj.agents';
const MAIN = 'packages/agents/proj_agents/agent/main.py';
const CLONED = 'get_agui_agent().clone().run(input_data)';
const SHARED = 'get_agui_agent().run(input_data)';
const LIFESPAN = 'request.app.state.agui_agent.run(input_data)';

describe('py-langchain-ag-ui-clone-per-run migration', () => {
  let tree: Tree;

  const generateAgent = async (
    framework: 'langchain' | 'strands' = 'langchain',
    protocol: 'ag-ui' | 'http' | 'a2a' = 'ag-ui',
  ): Promise<string> => {
    await pyAgentGenerator(tree, {
      project: PROJECT,
      framework,
      protocol,
      infra: 'none',
      iac: 'cdk',
      preferInstallDependencies: false,
    });
    return tree.read(MAIN, 'utf-8');
  };

  const seed = (current: string, replacement: string): string => {
    const contents = tree.read(MAIN, 'utf-8');
    expect(contents).toContain(current);
    const seeded = contents.replace(current, replacement);
    tree.write(MAIN, seeded);
    return seeded;
  };

  beforeEach(async () => {
    tree = createTreeUsingTsSolutionSetup();
    await pyProjectGenerator(tree, {
      name: 'agents',
      directory: 'packages',
      type: 'application',
    });
  });

  it('should bring an untouched agent to what the generator writes', async () => {
    const generated = await generateAgent();
    seed(CLONED, SHARED);

    const result = await migration(tree);

    expect(tree.read(MAIN, 'utf-8')).toBe(generated);
    expect(result.nextSteps).toEqual([]);
  });

  it('should clone the agent an app builds at startup', async () => {
    await generateAgent();
    seed(CLONED, LIFESPAN);

    const result = await migration(tree);

    expect(tree.read(MAIN, 'utf-8')).toContain(
      'request.app.state.agui_agent.clone().run(input_data)',
    );
    expect(result.nextSteps).toEqual([]);
  });

  it('should keep edits around the run call', async () => {
    await generateAgent();
    seed('allow_origins=["*"]', 'allow_origins=["https://example.com"]');
    const expected = tree.read(MAIN, 'utf-8');
    seed(CLONED, SHARED);

    await migration(tree);

    expect(tree.read(MAIN, 'utf-8')).toBe(expected);
  });

  it.each([{ protocol: 'AG-UI' }, { generator: 'py#strands-agent' }])(
    'should match an agent recorded with %o',
    async (recorded) => {
      const generated = await generateAgent();
      seed(CLONED, SHARED);
      const project = readProjectConfiguration(tree, PROJECT);
      const { components } = project.metadata as {
        components: ComponentMetadata[];
      };
      for (const component of components) Object.assign(component, recorded);
      updateProjectConfiguration(tree, PROJECT, project);

      await migration(tree);

      expect(tree.read(MAIN, 'utf-8')).toBe(generated);
    },
  );

  it('should change nothing on a second run', async () => {
    await generateAgent();
    seed(CLONED, SHARED);
    await migration(tree);
    const migrated = tree.read(MAIN, 'utf-8');

    const result = await migration(tree);

    expect(tree.read(MAIN, 'utf-8')).toBe(migrated);
    expect(result.nextSteps).toEqual([]);
  });

  it.each([
    ['the run call', CLONED, 'run_agent(get_agui_agent(), input_data)'],
    ['the adapter class', 'return LangGraphAgent(', 'return CustomAgent('],
  ])(
    'should report an agent that changed %s and leave it alone',
    async (_label, current, replacement) => {
      await generateAgent();
      if (current !== CLONED) seed(CLONED, SHARED);
      const seeded = seed(current, replacement);

      const result = await migration(tree);

      expect(tree.read(MAIN, 'utf-8')).toBe(seeded);
      expect(result.nextSteps).toEqual([expect.stringContaining(MAIN)]);
    },
  );

  it.each([
    ['langchain', 'http'],
    ['langchain', 'a2a'],
    ['strands', 'ag-ui'],
  ] as const)(
    'should leave a %s %s agent alone',
    async (framework, protocol) => {
      const generated = await generateAgent(framework, protocol);

      const result = await migration(tree);

      expect(tree.read(MAIN, 'utf-8')).toBe(generated);
      expect(result.nextSteps).toEqual([]);
    },
  );
});
