/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  addProjectConfiguration,
  readJson,
  readProjectConfiguration,
  type Tree,
  updateProjectConfiguration,
  writeJson,
} from '@nx/devkit';
import { declareDependencies } from '../../../utils/declared-dependencies.js';
import { expectHasMetricTags } from '../../../utils/metrics-assertions.js';
import {
  SHARED_CONSTRUCTS_DEPENDENCIES,
  sharedConstructsGenerator,
} from '../../../utils/shared-constructs.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import { tsAgentGenerator } from '../generator.js';
import {
  GRADER_MODEL_ID,
  TS_AGENT_EVAL_GENERATOR_INFO,
  tsAgentEvalGenerator,
} from './generator.js';

describe('ts#agent#eval generator', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();

    addProjectConfiguration(tree, 'test-project', {
      root: 'apps/test-project',
      sourceRoot: 'apps/test-project/src',
      targets: {},
    });
    writeJson(tree, 'apps/test-project/tsconfig.json', {});
    writeJson(tree, 'apps/test-project/package.json', {
      name: 'test-project',
      version: '1.0.0',
    });
    tree.write('aws-nx-plugin.config.mts', 'export default {};\n');
  });

  const addAgent = (name?: string) =>
    tsAgentGenerator(tree, {
      project: 'test-project',
      name,
      infra: 'none',
      session: 'in-memory',
      iac: 'cdk',
    });

  it('should add the promptfoo config, cases, provider and target for the default agent', async () => {
    await addAgent();

    await tsAgentEvalGenerator(tree, { project: 'test-project' });

    expect(
      tree.read('apps/test-project/scripts/agent/eval-provider.ts', 'utf-8'),
    ).toMatchSnapshot('eval-provider.ts');
    expect(
      tree.read('apps/test-project/scripts/agent/eval-assertions.ts', 'utf-8'),
    ).toMatchSnapshot('eval-assertions.ts');
    expect(
      tree.read('apps/test-project/evals/agent/promptfooconfig.yaml', 'utf-8'),
    ).toMatchSnapshot('promptfooconfig.yaml');
    expect(
      tree.read('apps/test-project/evals/agent/cases.yaml', 'utf-8'),
    ).toMatchSnapshot('cases.yaml');

    const project = readProjectConfiguration(tree, 'test-project');
    expect(project.targets['agent-eval']).toEqual({
      executor: 'nx:run-commands',
      options: {
        commands: ['promptfoo eval -c evals/agent/promptfooconfig.yaml'],
        cwd: '{projectRoot}',
        env: { LOCAL_DEV: 'true' },
      },
    });
    expect(project.metadata.components).toContainEqual({
      generator: TS_AGENT_EVAL_GENERATOR_INFO.id,
      path: 'evals/agent',
      name: 'agent',
      framework: 'promptfoo',
    });
  });

  it('should add promptfoo and the Bedrock client as dev dependencies', async () => {
    await addAgent();

    await tsAgentEvalGenerator(tree, { project: 'test-project' });

    const devDependencies = readJson(
      tree,
      'apps/test-project/package.json',
    ).devDependencies;
    expect(devDependencies.promptfoo).toBeDefined();
    expect(devDependencies['@aws-sdk/client-bedrock-runtime']).toBeDefined();
  });

  it('should run one case at a time and grade with the latest Claude Sonnet', async () => {
    await addAgent();

    await tsAgentEvalGenerator(tree, { project: 'test-project' });

    const config = tree.read(
      'apps/test-project/evals/agent/promptfooconfig.yaml',
      'utf-8',
    );
    expect(config).toContain('maxConcurrency: 1');
    expect(config).toContain(`provider: bedrock:converse:${GRADER_MODEL_ID}`);
    expect(config).toContain('file://../../scripts/agent/eval-provider.ts');
  });

  it('should evaluate the named agent when the project has several', async () => {
    await addAgent();
    await addAgent('my-agent');

    await tsAgentEvalGenerator(tree, {
      project: 'test-project',
      agent: 'my-agent',
    });

    const provider = tree.read(
      'apps/test-project/scripts/my-agent/eval-provider.ts',
      'utf-8',
    );
    expect(provider).toContain(
      "import { getAgent } from '../../src/my-agent/agent.js';",
    );
    expect(provider).toContain('class MyAgentProvider');
    expect(
      tree.read('apps/test-project/evals/my-agent/cases.yaml', 'utf-8'),
    ).toContain('file://../../scripts/my-agent/eval-assertions.ts:toolCalled');
    expect(
      tree.exists('apps/test-project/scripts/agent/eval-provider.ts'),
    ).toBeFalsy();

    const project = readProjectConfiguration(tree, 'test-project');
    expect(project.targets['my-agent-eval'].options.commands).toEqual([
      'promptfoo eval -c evals/my-agent/promptfooconfig.yaml',
    ]);
    expect(project.targets['agent-eval']).toBeUndefined();
  });

  it('should leave the first agent eval intact when adding a second', async () => {
    await addAgent();
    await addAgent('my-agent');
    await tsAgentEvalGenerator(tree, {
      project: 'test-project',
      agent: 'agent',
    });

    const firstTarget = readProjectConfiguration(tree, 'test-project').targets[
      'agent-eval'
    ];
    const firstProvider = tree.read(
      'apps/test-project/scripts/agent/eval-provider.ts',
      'utf-8',
    );
    const firstCases = tree.read(
      'apps/test-project/evals/agent/cases.yaml',
      'utf-8',
    );

    await tsAgentEvalGenerator(tree, {
      project: 'test-project',
      agent: 'my-agent',
    });

    const project = readProjectConfiguration(tree, 'test-project');
    expect(project.targets['agent-eval']).toEqual(firstTarget);
    expect(
      tree.read('apps/test-project/scripts/agent/eval-provider.ts', 'utf-8'),
    ).toBe(firstProvider);
    expect(tree.read('apps/test-project/evals/agent/cases.yaml', 'utf-8')).toBe(
      firstCases,
    );
    expect(project.targets['my-agent-eval']).toBeDefined();
    expect(project.metadata.components).toContainEqual({
      generator: TS_AGENT_EVAL_GENERATOR_INFO.id,
      path: 'evals/agent',
      name: 'agent',
      framework: 'promptfoo',
    });
    expect(project.metadata.components).toContainEqual({
      generator: TS_AGENT_EVAL_GENERATOR_INFO.id,
      path: 'evals/my-agent',
      name: 'my-agent',
      framework: 'promptfoo',
    });
  });

  it("should depend on the servers the agent's dev target starts", async () => {
    await addAgent();
    const before = readProjectConfiguration(tree, 'test-project');
    before.targets['agent-dev'].dependsOn = [
      { projects: ['tools'], target: 'mcp-server-dev' },
    ];
    updateProjectConfiguration(tree, 'test-project', before);

    await tsAgentEvalGenerator(tree, { project: 'test-project' });

    expect(
      readProjectConfiguration(tree, 'test-project').targets['agent-eval']
        .dependsOn,
    ).toEqual([{ projects: ['tools'], target: 'mcp-server-dev' }]);
  });

  it('should seed cases using the tool assertions and an llm-rubric', async () => {
    await addAgent();

    await tsAgentEvalGenerator(tree, { project: 'test-project' });

    const cases = tree.read(
      'apps/test-project/evals/agent/cases.yaml',
      'utf-8',
    );
    expect(cases).toContain('eval-assertions.ts:toolCalled');
    expect(cases).toContain('eval-assertions.ts:toolNotCalled');
    expect(cases).toContain('type: llm-rubric');
  });

  it('should import the session scope from the agent-connection package', async () => {
    await addAgent();

    await tsAgentEvalGenerator(tree, { project: 'test-project' });

    expect(
      tree.read('apps/test-project/scripts/agent/eval-provider.ts', 'utf-8'),
    ).toContain("import { runWithSessionId } from '@proj/agent-connection';");
  });

  it('should throw when the project has no TypeScript agent', async () => {
    await expect(
      tsAgentEvalGenerator(tree, { project: 'test-project' }),
    ).rejects.toThrow('Project test-project has no TypeScript Agent');
  });

  it('should throw when the project has several agents and none is named', async () => {
    await addAgent();
    await addAgent('my-agent');

    await expect(
      tsAgentEvalGenerator(tree, { project: 'test-project' }),
    ).rejects.toThrow(
      'Project test-project has more than one TypeScript Agent. Specify which to evaluate with --agent. Available agents: agent, my-agent',
    );
  });

  it('should throw when the named agent does not exist', async () => {
    await addAgent();

    await expect(
      tsAgentEvalGenerator(tree, { project: 'test-project', agent: 'missing' }),
    ).rejects.toThrow(
      'No TypeScript Agent named missing in project test-project. Available agents: agent',
    );
  });

  it('should be idempotent and keep edited cases when re-run', async () => {
    await addAgent();
    await tsAgentEvalGenerator(tree, { project: 'test-project' });

    const editedCases = '[]\n';
    tree.write('apps/test-project/evals/agent/cases.yaml', editedCases);
    const editedConfig = 'tests: file://cases.yaml\n';
    tree.write(
      'apps/test-project/evals/agent/promptfooconfig.yaml',
      editedConfig,
    );
    const projectJson = tree.read('apps/test-project/project.json', 'utf-8');
    const provider = tree.read(
      'apps/test-project/scripts/agent/eval-provider.ts',
      'utf-8',
    );

    await tsAgentEvalGenerator(tree, { project: 'test-project' });

    expect(tree.read('apps/test-project/evals/agent/cases.yaml', 'utf-8')).toBe(
      editedCases,
    );
    expect(
      tree.read('apps/test-project/evals/agent/promptfooconfig.yaml', 'utf-8'),
    ).toBe(editedConfig);
    expect(tree.read('apps/test-project/project.json', 'utf-8')).toBe(
      projectJson,
    );
    expect(
      tree.read('apps/test-project/scripts/agent/eval-provider.ts', 'utf-8'),
    ).toBe(provider);
  });

  it('should add generator metric to app.ts', async () => {
    await sharedConstructsGenerator(
      tree,
      { iac: 'cdk' },
      declareDependencies()({ ts: [...SHARED_CONSTRUCTS_DEPENDENCIES] }),
    );
    await addAgent();

    await tsAgentEvalGenerator(tree, { project: 'test-project' });

    expectHasMetricTags(tree, TS_AGENT_EVAL_GENERATOR_INFO.metric);
  });
});
