/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  getProjects,
  joinPathFragments,
  type MigrationReturnObject,
  type Tree,
} from '@nx/devkit';
import { applyGritQL, matchGritQL } from '../../../utils/ast.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import type { ComponentMetadata } from '../../../utils/nx.js';

const PY_AGENT_GENERATORS = ['py#agent', 'py#strands-agent'];

const SHARED_AGENTS = ['get_agui_agent()', 'request.app.state.agui_agent'];

const python = (pattern: string) => `language python\n${pattern}`;

const isLangchainAgUi = (component: ComponentMetadata): boolean =>
  PY_AGENT_GENERATORS.includes(component.generator) &&
  component.framework === 'langchain' &&
  (component.protocol ?? '').toLowerCase() === 'ag-ui';

const matchesAny = async (
  tree: Tree,
  filePath: string,
  patterns: string[],
): Promise<boolean> => {
  for (const pattern of patterns) {
    if (await matchGritQL(tree, filePath, python(pattern))) return true;
  }
  return false;
};

const cloneAgentPerRun = async (
  tree: Tree,
  mainPath: string,
): Promise<string | undefined> => {
  if (!tree.exists(mainPath)) return undefined;

  // rewrite
  const buildsAdapter = await matchesAny(tree, mainPath, [
    '`LangGraphAgent($args)`',
  ]);
  let rewritten = false;
  if (buildsAdapter) {
    for (const agent of SHARED_AGENTS) {
      const applied = await applyGritQL(
        tree,
        mainPath,
        python(
          `\`$agent.run($args)\` where { $agent <: \`${agent}\`, $agent => \`${agent}.clone()\` }`,
        ),
      );
      rewritten ||= applied;
    }
  }
  if (rewritten) return undefined;

  // cloned
  const runs = SHARED_AGENTS.map((agent) => `\`${agent}.run($args)\``);
  const clones = SHARED_AGENTS.map((agent) => `\`${agent}.clone()\``);
  if (
    !(await matchesAny(tree, mainPath, runs)) &&
    (await matchesAny(tree, mainPath, clones))
  ) {
    return undefined;
  }

  // diverged
  const advice = `${mainPath} no longer matches the shape the py#agent generator wrote, so it was left alone. If its requests share one \`LangGraphAgent\`, call \`.clone()\` on it for each request and run the copy, as in \`get_agui_agent().clone().run(input_data)\`, so that overlapping runs do not overwrite each other's run state.`;
  return buildsAdapter
    ? advice
    : `${advice} If that agent is a subclass that adds constructor arguments, first override \`clone()\` in it to pass them on, since the inherited one only passes those \`LangGraphAgent\` takes.`;
};

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];

  for (const project of getProjects(tree).values()) {
    const components: ComponentMetadata[] =
      (project.metadata as { components?: ComponentMetadata[] } | undefined)
        ?.components ?? [];

    for (const component of components.filter(isLangchainAgUi)) {
      if (!component.path) continue;
      const nextStep = await cloneAgentPerRun(
        tree,
        joinPathFragments(
          project.root,
          ...component.path.split(/[\\/]/),
          'main.py',
        ),
      );
      if (nextStep) nextSteps.push(nextStep);
    }
  }

  await formatFilesInSubtree(tree);

  return { nextSteps };
}
