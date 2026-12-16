/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type { ProjectConfiguration, Tree } from '@nx/devkit';
import { beforeEach, describe, expect, it } from 'vitest';
import { tsOrpcApiGenerator } from '../../orpc/backend/generator.js';
import { tsTrpcApiGenerator } from '../../trpc/backend/generator.js';
import { createTreeUsingTsSolutionSetup } from '../../utils/test.js';
import {
  configureTsApiServeTargets,
  ensureTsApiBackendProject,
  generateTsApiCustomAuthorizer,
} from './backend-helpers.js';

describe('shared ts#api backend helpers', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
  });

  it('creates underlying ts#project once and clears placeholder index.ts', async () => {
    const first = await ensureTsApiBackendProject(tree, {
      name: 'OrdersApi',
      directory: 'packages',
    });
    expect(first.projectExists).toBe(false);
    expect(first.backendProjectName).toBe('@proj/orders-api');
    expect(tree.exists('packages/orders-api/src/index.ts')).toBe(false);

    tree.write('packages/orders-api/src/index.ts', '// custom');
    const second = await ensureTsApiBackendProject(tree, {
      name: 'OrdersApi',
      directory: 'packages',
    });
    expect(second.projectExists).toBe(true);
    expect(tree.read('packages/orders-api/src/index.ts', 'utf-8')).toBe(
      '// custom',
    );
  });

  it('configures serve and dev targets for both standard and container entry points', () => {
    const project: ProjectConfiguration = {
      name: 'api',
      root: 'packages/api',
      targets: {},
    };
    configureTsApiServeTargets(project);
    expect(project.targets?.serve).toMatchObject({
      continuous: true,
      options: { commands: ['tsx --watch src/local-server.ts'] },
    });
    expect(project.targets?.dev).toMatchObject({
      continuous: true,
      options: { env: { LOCAL_DEV: 'true' } },
    });

    configureTsApiServeTargets(project, {
      command: 'tsx --watch src/api-container/index.ts',
      portEnv: 2022,
    });
    expect(project.targets?.dev?.options?.env).toEqual({
      PORT: '2022',
      LOCAL_DEV: 'true',
    });
  });

  it('copies custom authorizer files consistently across tRPC and oRPC backends', async () => {
    const trpcTree = createTreeUsingTsSolutionSetup();
    await tsTrpcApiGenerator(trpcTree, {
      name: 'TrpcCustom',
      directory: 'packages',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
      preferInstallDependencies: false,
    });

    const orpcTree = createTreeUsingTsSolutionSetup();
    await tsOrpcApiGenerator(orpcTree, {
      name: 'OrpcCustom',
      directory: 'packages',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
      preferInstallDependencies: false,
    });

    expect(
      trpcTree.read('packages/trpc-custom/src/authorizer.ts', 'utf-8'),
    ).toBe(orpcTree.read('packages/orpc-custom/src/authorizer.ts', 'utf-8'));

    // Direct helper skips infra='none' or non-custom auth
    generateTsApiCustomAuthorizer(tree, {
      backendRoot: 'packages/missing',
      infra: 'none',
      auth: 'custom',
    });
    expect(tree.exists('packages/missing/src/authorizer.ts')).toBe(false);
  });
});
