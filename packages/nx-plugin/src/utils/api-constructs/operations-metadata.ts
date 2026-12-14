/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  generateFiles,
  joinPathFragments,
  OverwriteStrategy,
  type ProjectConfiguration,
  type Tree,
  updateJson,
} from '@nx/devkit';
import { OPERATIONS_METADATA_FILE_NAME } from '../../open-api/json-metadata/generator.js';
import { updateGitIgnore } from '../git.js';
import { addArtifactDependencyToTargets } from '../nx.js';
import {
  PACKAGES_DIR,
  SHARED_TERRAFORM_DIR,
} from '../shared-constructs-constants.js';
import { terraformOperationsMetadataDir } from './open-api-metadata.js';

export interface AddRouterOperationsMetadataTargetOptions {
  apiNameKebabCase: string;
  /** The backend API project the operations are derived from. */
  project: ProjectConfiguration;
  /** Directory containing the framework's `scripts/generate-operations.ts.template`. */
  filesOperationsDir: string;
  /** Template variables for the vended script (module format). */
  templateOptions: Record<string, unknown>;
}

/**
 * Adds operations metadata generation for an RPC API deployed with Terraform.
 *
 * Neither tRPC nor oRPC uses a static OpenAPI-first model, so the operations
 * are derived by walking the router: a vended script writes the same JSON shape
 * the OpenAPI-based generator produces, which the Terraform module reads to
 * define one Lambda function and route per procedure.
 */
export const addRouterOperationsMetadataTarget = (
  tree: Tree,
  {
    apiNameKebabCase,
    project,
    filesOperationsDir,
    templateOptions,
  }: AddRouterOperationsMetadataTargetOptions,
) => {
  generateFiles(tree, filesOperationsDir, project.root, templateOptions, {
    overwriteStrategy: OverwriteStrategy.Overwrite,
  });

  const generatedDirFromRoot = joinPathFragments(
    PACKAGES_DIR,
    SHARED_TERRAFORM_DIR,
    'src',
    terraformOperationsMetadataDir(apiNameKebabCase),
  );
  const operationsFile = joinPathFragments(
    generatedDirFromRoot,
    OPERATIONS_METADATA_FILE_NAME,
  );

  project.targets ??= {};
  project.targets.operations ??= {
    cache: true,
    // The metadata is derived from this project's own router, so a dependency's
    // project directory (which Nx's implicit inputs would read in full)
    // contributes nothing beyond its build artifacts.
    inputs: ['default'],
    executor: 'nx:run-commands',
    outputs: [joinPathFragments('{workspaceRoot}', generatedDirFromRoot)],
    options: {
      commands: [
        `tsx {projectRoot}/scripts/generate-operations.ts ${operationsFile}`,
      ],
      cwd: '{workspaceRoot}',
    },
    dependsOn: ['compile'],
  };
  addArtifactDependencyToTargets(project, 'operations');

  // The shared Terraform project reads the generated file with `file()`, so it
  // must be written before that project is planned.
  updateJson(
    tree,
    joinPathFragments(PACKAGES_DIR, SHARED_TERRAFORM_DIR, 'project.json'),
    (config: ProjectConfiguration) => {
      addArtifactDependencyToTargets(config, `${project.name}:operations`);
      return config;
    },
  );

  // Ignore the generated metadata by default
  // Users can safely remove the entry from the .gitignore if they prefer to check it in
  updateGitIgnore(
    tree,
    joinPathFragments(PACKAGES_DIR, SHARED_TERRAFORM_DIR),
    (patterns) => [
      ...patterns,
      joinPathFragments(
        'src',
        terraformOperationsMetadataDir(apiNameKebabCase),
      ),
    ],
  );
};
