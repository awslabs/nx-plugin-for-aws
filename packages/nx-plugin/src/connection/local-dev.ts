/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  joinPathFragments,
  type Tree,
  updateProjectConfiguration,
} from '@nx/devkit';
import { applyGritQL } from '../utils/ast.js';
import { toClassName } from '../utils/names.js';
import {
  addDependencyToTargetIfNotPresent,
  readProjectConfigurationUnqualified,
} from '../utils/nx.js';
import { EMULATE_TARGET } from '../utils/shared-emulator-scripts.js';

export interface LocalDevOptions {
  apiName: string;
  url: string;
  additionalDependencyTargets?: string[];
}

/**
 * Adds the given target project to the source project's dev target
 * Updates the runtime config provider (if it exists)
 */
export const addTargetToLocalDev = async (
  tree: Tree,
  sourceProjectName: string,
  targetProjectName: string,
  options: LocalDevOptions,
) => {
  const sourceProject = readProjectConfigurationUnqualified(
    tree,
    sourceProjectName,
  );
  const targetProject = readProjectConfigurationUnqualified(
    tree,
    targetProjectName,
  );

  // Target project must have a dev target which is continuous
  if (
    !(
      targetProject.targets?.['dev']?.continuous &&
      sourceProject.targets?.['dev']
    )
  ) {
    return;
  }

  // Add a dependency on the dev target
  addDependencyToTargetIfNotPresent(sourceProject, 'dev', {
    projects: [targetProject.name],
    target: 'dev',
  });
  for (const additional of options.additionalDependencyTargets ?? []) {
    addDependencyToTargetIfNotPresent(sourceProject, 'dev', additional);
  }

  // The same edge for `emulate`, so starting the website against the emulator
  // starts the API against it too. Each target keeps its own array, so neither
  // changes what the other depends on. A target project with no `emulate`
  // target of its own is left out rather than named and then failing to run.
  if (
    sourceProject.targets?.[EMULATE_TARGET] &&
    targetProject.targets?.[EMULATE_TARGET]?.continuous
  ) {
    addDependencyToTargetIfNotPresent(sourceProject, EMULATE_TARGET, {
      projects: [targetProject.name],
      target: EMULATE_TARGET,
    });
    // Code generation the dev server reads is needed just the same.
    for (const additional of options.additionalDependencyTargets ?? []) {
      addDependencyToTargetIfNotPresent(
        sourceProject,
        EMULATE_TARGET,
        additional,
      );
    }
  }

  updateProjectConfiguration(tree, sourceProject.name, sourceProject);

  // Add an override to runtime-config.json for the dev target to use the local url
  const runtimeConfigProvider = joinPathFragments(
    sourceProject.root,
    'src',
    'components',
    'RuntimeConfig',
    'index.tsx',
  );
  if (tree.exists(runtimeConfigProvider)) {
    const className = toClassName(options.apiName);
    await applyGritQL(
      tree,
      runtimeConfigProvider,
      `\`if ($cond) { $stmts }\` => raw\`if ($cond) {\n    $stmts\n    runtimeConfig.apis.${className} = '${options.url}';\n  }\` where { $cond <: contains \`'local-dev'\`, $stmts <: within \`const applyOverrides = $_\`, $stmts <: not contains \`runtimeConfig.apis.${className}\` }`,
    );
  }
};
