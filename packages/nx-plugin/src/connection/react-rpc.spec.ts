/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { logger, type Tree } from '@nx/devkit';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { orpcReactGenerator } from '../orpc/react/generator.js';
import { reactGenerator as trpcReactGenerator } from '../trpc/react/generator.js';
import { createTreeUsingTsSolutionSetup } from '../utils/test.js';

describe('connectReactToRpcApi shared helper', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
    tree.write(
      'apps/frontend/project.json',
      JSON.stringify({
        name: 'frontend',
        root: 'apps/frontend',
        sourceRoot: 'apps/frontend/src',
        targets: {
          dev: { executor: '@nx/vite:dev-server', options: {} },
        },
      }),
    );
    tree.write(
      'apps/frontend/package.json',
      JSON.stringify({ name: '@proj/frontend', type: 'module' }),
    );
    tree.write(
      'apps/frontend/src/main.tsx',
      `import { RouterProvider, createRouter } from '@tanstack/react-router';
import { routeTree } from './routeTree.gen';

export type RouterProviderContext = {};

const router = createRouter({
  routeTree,
  context: {},
});

const App = () => <RouterProvider router={router} context={{}} />;

export function Main() {
  return <App />;
}
`,
    );
  });

  const addApi = (
    name: string,
    apiName: string,
    apiType: 'trpc' | 'orpc',
    port: number,
    auth: 'iam' | 'cognito' | 'custom' = 'iam',
  ) => {
    tree.write(
      `apps/${name}/project.json`,
      JSON.stringify({
        name,
        root: `apps/${name}`,
        sourceRoot: `apps/${name}/src`,
        metadata: {
          apiName,
          apiType,
          auth,
          infra: 'http-lambda',
          port,
        },
        targets: {
          dev: {
            executor: 'nx:run-commands',
            continuous: true,
            options: {},
          },
        },
      }),
    );
    tree.write(
      `apps/${name}/package.json`,
      JSON.stringify({ name: `@proj/${name}`, type: 'module' }),
    );
  };

  it('connects both tRPC and oRPC APIs to the same React website cleanly', async () => {
    addApi('trpc-api', 'OrdersApi', 'trpc', 2022, 'iam');
    addApi('orpc-api', 'BillingApi', 'orpc', 2023, 'cognito');

    await trpcReactGenerator(tree, {
      frontendProjectName: 'frontend',
      backendProjectName: 'trpc-api',
    });
    await orpcReactGenerator(tree, {
      frontendProjectName: 'frontend',
      backendProjectName: 'orpc-api',
    });

    const main = tree.read('apps/frontend/src/main.tsx', 'utf-8') ?? '';
    expect(main).toContain('<OrdersApiClientProvider>');
    expect(main).toContain('<BillingApiClientProvider>');
    expect(main.match(/<QueryClientProvider>/g)).toHaveLength(1);
    expect(main).toContain('const queryClient = useQueryClient()');
    expect(main).toContain('const ordersApi = useOrdersApi()');
    expect(main).toContain('const billingApi = useBillingApi()');

    const frontendConfig = JSON.parse(
      tree.read('apps/frontend/project.json', 'utf-8') ?? '{}',
    );
    expect(frontendConfig.targets.dev.dependsOn).toEqual([
      { projects: ['trpc-api'], target: 'dev' },
      { projects: ['orpc-api'], target: 'dev' },
    ]);
    expect(frontendConfig.metadata.components).toEqual([
      expect.objectContaining({
        generator: 'ts#react-website#runtime-config',
      }),
      expect.objectContaining({
        generator: 'ts#trpc-api#react-connection',
        name: 'OrdersApi',
        auth: 'iam',
        isRestApi: false,
      }),
      expect.objectContaining({
        generator: 'ts#orpc-api#react-connection',
        name: 'BillingApi',
        auth: 'cognito',
      }),
    ]);
  });

  it('skips router context and warns for reserved API name "Auth" on both tRPC and oRPC', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      addApi('orpc-auth-api', 'Auth', 'orpc', 2022, 'custom');

      await orpcReactGenerator(tree, {
        frontendProjectName: 'frontend',
        backendProjectName: 'orpc-auth-api',
      });

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('The API name "Auth" clashes with "useAuth"'),
      );
      const main = tree.read('apps/frontend/src/main.tsx', 'utf-8') ?? '';
      expect(main).toContain('<AuthClientProvider>');
      expect(main).not.toContain('const auth = useAuth()');
    } finally {
      warnSpy.mockRestore();
    }
  });
});
