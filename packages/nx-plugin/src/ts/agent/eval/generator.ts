/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  type GeneratorCallback,
  generateFiles,
  joinPathFragments,
  OverwriteStrategy,
  type Tree,
  updateProjectConfiguration,
} from '@nx/devkit';
import { addTsDependencies } from '../../../utils/add-dependencies.js';
import { declareDependencies } from '../../../utils/declared-dependencies.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import { installDependencies } from '../../../utils/install.js';
import { addGeneratorMetricsIfApplicable } from '../../../utils/metrics.js';
import { esmVars } from '../../../utils/module-format.js';
import { toClassName } from '../../../utils/names.js';
import { getNpmScope } from '../../../utils/npm-scope.js';
import {
  addComponentGeneratorMetadata,
  type ComponentMetadata,
  getGeneratorInfo,
  type NxGeneratorInfo,
  readProjectConfigurationUnqualified,
} from '../../../utils/nx.js';
import { assertSupportedNxVersion } from '../../../utils/nx-version.js';
import { sortObjectKeys } from '../../../utils/object.js';
import { TS_AGENT_GENERATOR_INFO } from '../generator.js';
import type { TsAgentEvalGeneratorSchema } from './schema';

/** The metadata this generator records, which its predicates read. */
export interface TsAgentEvalMetadata {
  readonly framework: TsAgentEvalGeneratorSchema['framework'];
}

export const DEPENDENCIES = declareDependencies<TsAgentEvalMetadata>()({
  ts: [
    { name: 'promptfoo', when: (m) => m.framework === 'promptfoo', dev: true },
    // Used by promptfoo's Bedrock grader.
    {
      name: '@aws-sdk/client-bedrock-runtime',
      when: (m) => m.framework === 'promptfoo',
      dev: true,
    },
  ],
});

// The latest Claude Sonnet on Bedrock, which grades llm-rubric assertions.
export const GRADER_MODEL_ID = 'global.anthropic.claude-sonnet-5-5';

export const TS_AGENT_EVAL_GENERATOR_INFO: NxGeneratorInfo = getGeneratorInfo(
  import.meta.filename,
);

/**
 * Find the `ts#agent` component to evaluate, by name when given, otherwise the
 * project's only one.
 */
const resolveAgent = (
  projectName: string,
  components: ComponentMetadata[],
  agent?: string,
): ComponentMetadata => {
  const agents = components.filter(
    (c) => c.generator === TS_AGENT_GENERATOR_INFO.id,
  );
  const available = agents.map((c) => c.name).join(', ') || 'none';
  if (agent) {
    const match = agents.find((c) => c.name === agent);
    if (!match) {
      throw new Error(
        `No TypeScript Agent named ${agent} in project ${projectName}. Available agents: ${available}`,
      );
    }
    return match;
  }
  if (agents.length !== 1) {
    throw new Error(
      agents.length === 0
        ? `Project ${projectName} has no TypeScript Agent. Add one with the ts#agent generator first.`
        : `Project ${projectName} has more than one TypeScript Agent. Specify which to evaluate with --agent. Available agents: ${available}`,
    );
  }
  return agents[0];
};

export const tsAgentEvalGenerator = async (
  tree: Tree,
  options: TsAgentEvalGeneratorSchema,
): Promise<GeneratorCallback> => {
  assertSupportedNxVersion(tree);
  const project = readProjectConfigurationUnqualified(tree, options.project);
  const agent = resolveAgent(
    project.name,
    (project.metadata as any)?.components ?? [],
    options.agent,
  );

  const agentTargetPrefix = agent.name ?? 'agent';
  const agentNameClassName = agent.rc ?? toClassName(agentTargetPrefix);
  const evalsDirRelativeToProjectRoot = joinPathFragments(
    'evals',
    agentTargetPrefix,
  );
  const scriptsDirRelativeToProjectRoot = joinPathFragments(
    'scripts',
    agentTargetPrefix,
  );
  const metadata: TsAgentEvalMetadata = {
    framework: options.framework ?? 'promptfoo',
  };
  const templateVars = {
    agentNameClassName,
    relativeAgentImport: `../../${agent.path}`,
    agentConnectionImport: `@${getNpmScope(tree)}/agent-connection`,
    scriptsDirRelativeToEvalsDir: `../../${scriptsDirRelativeToProjectRoot}`,
    graderModelId: GRADER_MODEL_ID,
    ...esmVars(tree),
  };

  generateFiles(
    tree,
    joinPathFragments(import.meta.dirname, 'files', 'scripts'),
    joinPathFragments(project.root, scriptsDirRelativeToProjectRoot),
    templateVars,
    { overwriteStrategy: OverwriteStrategy.KeepExisting },
  );

  // The config and cases are the user's to edit, so a re-run never touches them.
  generateFiles(
    tree,
    joinPathFragments(import.meta.dirname, 'files', 'evals'),
    joinPathFragments(project.root, evalsDirRelativeToProjectRoot),
    templateVars,
    { overwriteStrategy: OverwriteStrategy.KeepExisting },
  );

  const evalTargetName = `${agentTargetPrefix}-eval`;
  if (!project.targets?.[evalTargetName]) {
    // Connected servers resolve to localhost under LOCAL_DEV, so the eval
    // starts whatever the agent's dev target starts.
    const devDependsOn =
      project.targets?.[`${agentTargetPrefix}-dev`]?.dependsOn ?? [];
    updateProjectConfiguration(tree, project.name, {
      ...project,
      targets: sortObjectKeys({
        ...project.targets,
        [evalTargetName]: {
          executor: 'nx:run-commands',
          ...(devDependsOn.length > 0 && { dependsOn: [...devDependsOn] }),
          options: {
            commands: [
              `promptfoo eval -c ${evalsDirRelativeToProjectRoot}/promptfooconfig.yaml`,
            ],
            cwd: '{projectRoot}',
            env: {
              LOCAL_DEV: 'true',
            },
          },
        },
      }),
    });
  }

  addComponentGeneratorMetadata(
    tree,
    project.name,
    TS_AGENT_EVAL_GENERATOR_INFO,
    evalsDirRelativeToProjectRoot,
    agentTargetPrefix,
    metadata,
  );

  addTsDependencies(tree, DEPENDENCIES, {
    metadata,
    projectRoot: project.root,
  });

  await addGeneratorMetricsIfApplicable(tree, [TS_AGENT_EVAL_GENERATOR_INFO]);

  await formatFilesInSubtree(tree);
  return () =>
    installDependencies(tree, options.preferInstallDependencies, {
      languages: ['typescript'],
    });
};

export default tsAgentEvalGenerator;
