/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  addProjectConfiguration,
  type ProjectConfiguration,
  readProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { beforeEach, describe, expect, it } from 'vitest';
import { createTreeUsingTsSolutionSetup } from '../test.js';
import { addOrpcOperationsMetadataTarget } from './orpc-operations-metadata.js';
import { addTrpcOperationsMetadataTarget } from './trpc-operations-metadata.js';

describe('shared router operations metadata helper', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
    addProjectConfiguration(tree, '@proj/common-terraform', {
      name: '@proj/common-terraform',
      root: 'packages/common/terraform',
      targets: {
        build: { executor: 'nx:noop' },
      },
    });
  });

  const setupBackendProject = (dir: string, name: string) => {
    const project: ProjectConfiguration = {
      name,
      root: `packages/${dir}`,
      sourceRoot: `packages/${dir}/src`,
      targets: {
        compile: { executor: 'nx:noop' },
        build: { executor: 'nx:noop' },
      },
    };
    addProjectConfiguration(tree, name, project);
    return project;
  };

  it('generates operations metadata target and tRPC script via shared helper', () => {
    const project = setupBackendProject('trpc-api', '@proj/trpc-api');

    addTrpcOperationsMetadataTarget(tree, {
      apiNameKebabCase: 'trpc-api',
      project,
      templateOptions: { esm: true },
    });

    const script =
      tree.read('packages/trpc-api/scripts/generate-operations.ts', 'utf-8') ??
      '';
    expect(script).toContain('router._def.procedures');
    expect(script).toContain("from '../src/router.js'");

    expect(project.targets?.operations).toEqual({
      cache: true,
      inputs: ['default'],
      executor: 'nx:run-commands',
      outputs: [
        '{workspaceRoot}/packages/common/terraform/src/generated/trpc-api',
      ],
      options: {
        commands: [
          'tsx {projectRoot}/scripts/generate-operations.ts packages/common/terraform/src/generated/trpc-api/operations.json',
        ],
        cwd: '{workspaceRoot}',
      },
      dependsOn: ['compile'],
    });
    expect(project.targets?.build?.dependsOn).toContain('operations');

    const tfProject = readProjectConfiguration(tree, '@proj/common-terraform');
    expect(tfProject.targets?.build?.dependsOn).toContain(
      '@proj/trpc-api:operations',
    );
    expect(
      tree.read('packages/common/terraform/.gitignore', 'utf-8'),
    ).toContain('src/generated/trpc-api');
  });

  it('generates operations metadata target and oRPC script via shared helper', () => {
    const project = setupBackendProject('orpc-api', '@proj/orpc-api');

    addOrpcOperationsMetadataTarget(tree, {
      apiNameKebabCase: 'orpc-api',
      project,
      templateOptions: { esm: true },
    });

    const script =
      tree.read('packages/orpc-api/scripts/generate-operations.ts', 'utf-8') ??
      '';
    expect(script).toContain('traverseContractProcedures');
    expect(script).toContain('toHttpPath');
    expect(script).toContain("from '../src/router.js'");

    expect(project.targets?.operations).toEqual({
      cache: true,
      inputs: ['default'],
      executor: 'nx:run-commands',
      outputs: [
        '{workspaceRoot}/packages/common/terraform/src/generated/orpc-api',
      ],
      options: {
        commands: [
          'tsx {projectRoot}/scripts/generate-operations.ts packages/common/terraform/src/generated/orpc-api/operations.json',
        ],
        cwd: '{workspaceRoot}',
      },
      dependsOn: ['compile'],
    });
    expect(project.targets?.build?.dependsOn).toContain('operations');

    const tfProject = readProjectConfiguration(tree, '@proj/common-terraform');
    expect(tfProject.targets?.build?.dependsOn).toContain(
      '@proj/orpc-api:operations',
    );
    expect(
      tree.read('packages/common/terraform/.gitignore', 'utf-8'),
    ).toContain('src/generated/orpc-api');
  });
});
