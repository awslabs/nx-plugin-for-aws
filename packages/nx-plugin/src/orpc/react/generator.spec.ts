/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { type Tree, updateJson } from '@nx/devkit';
import { beforeEach, describe, expect, it } from 'vitest';
import { connectionGenerator } from '../../connection/generator.js';
import { tsReactWebsiteGenerator } from '../../ts/react-website/app/generator.js';
import { declareDependencies } from '../../utils/declared-dependencies.js';
import { expectHasMetricTags } from '../../utils/metrics-assertions.js';
import {
  SHARED_CONSTRUCTS_DEPENDENCIES,
  sharedConstructsGenerator,
} from '../../utils/shared-constructs.js';
import { createTreeUsingTsSolutionSetup } from '../../utils/test.js';
import { tsOrpcApiGenerator } from '../backend/generator.js';
import { ORPC_REACT_GENERATOR_INFO, orpcReactGenerator } from './generator.js';

const sharedConstructsDeclaration = declareDependencies()({
  ts: [...SHARED_CONSTRUCTS_DEPENDENCIES],
});

describe('orpc react generator', () => {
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
      'apps/backend/project.json',
      JSON.stringify({
        name: 'backend',
        root: 'apps/backend',
        sourceRoot: 'apps/backend/src',
        metadata: {
          apiName: 'TestApi',
          apiType: 'orpc',
          auth: 'custom',
          port: 2022,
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
      'apps/backend/package.json',
      JSON.stringify({ name: '@proj/backend', type: 'module' }),
    );
    tree.write(
      'apps/frontend/src/main.tsx',
      `import { RouterProvider } from '@tanstack/react-router';

const App = () => <RouterProvider router={router} />;

export function Main() {
  return <App />;
}
`,
    );
  });

  it('should generate oRPC React provider, hooks, dependencies, and update main.tsx', async () => {
    await orpcReactGenerator(tree, {
      frontendProjectName: 'frontend',
      backendProjectName: 'backend',
    });

    const provider =
      tree.read(
        'apps/frontend/src/components/TestApiClientProvider.tsx',
        'utf-8',
      ) ?? '';
    expect(provider).toContain("from '@orpc/client'");
    expect(provider).toContain("from '@orpc/client/fetch'");
    expect(provider).toContain("from '@orpc/tanstack-query'");
    expect(provider).toContain('RPCLink');
    expect(provider).toContain('createORPCClient');
    expect(provider).toContain('createTanstackQueryUtils');
    expect(provider).toContain("path: ['TestApi']");
    expect(provider).toContain(
      'TODO: Add headers required by your custom authorizer',
    );

    const hook =
      tree.read('apps/frontend/src/hooks/useTestApi.tsx', 'utf-8') ?? '';
    expect(hook).toContain('export const useTestApi');
    expect(hook).toContain('export const useTestApiClient');

    const mainTsx = tree.read('apps/frontend/src/main.tsx', 'utf-8') ?? '';
    expect(mainTsx).toContain('<QueryClientProvider>');
    expect(mainTsx).toContain('<TestApiClientProvider>');

    const pkg = JSON.parse(
      tree.read('apps/frontend/package.json', 'utf-8') ?? '{}',
    );
    expect(pkg.dependencies['@orpc/client']).toBe('catalog:');
    expect(pkg.dependencies['@orpc/server']).toBe('catalog:');
    expect(pkg.dependencies['@orpc/tanstack-query']).toBe('catalog:');
    expect(pkg.dependencies['@tanstack/react-query']).toBe('catalog:');
    // @orpc/tanstack-query only peers @tanstack/query-core, so the website has
    // to declare it or an npm install with peers ignored leaves the hoisted
    // @orpc/tanstack-query with nothing to resolve.
    expect(pkg.dependencies['@tanstack/query-core']).toBe('catalog:');

    const frontendConfig = JSON.parse(
      tree.read('apps/frontend/project.json', 'utf-8') ?? '{}',
    );
    expect(frontendConfig.targets.dev.dependsOn).toEqual([
      { projects: ['backend'], target: 'dev' },
    ]);
  });

  it('should configure SigV4 signing for IAM auth', async () => {
    updateJson(tree, 'apps/backend/project.json', (cfg) => ({
      ...cfg,
      metadata: { ...cfg.metadata, auth: 'iam' },
    }));

    await orpcReactGenerator(tree, {
      frontendProjectName: 'frontend',
      backendProjectName: 'backend',
    });

    const provider =
      tree.read(
        'apps/frontend/src/components/TestApiClientProvider.tsx',
        'utf-8',
      ) ?? '';
    expect(provider).toContain('useSigV4');
    expect(provider).toContain('sigv4Client.fetch');
    expect(tree.exists('apps/frontend/src/hooks/useSigV4.tsx')).toBe(true);
  });

  it('should configure Bearer token header for Cognito auth', async () => {
    updateJson(tree, 'apps/backend/project.json', (cfg) => ({
      ...cfg,
      metadata: { ...cfg.metadata, auth: 'cognito' },
    }));

    await orpcReactGenerator(tree, {
      frontendProjectName: 'frontend',
      backendProjectName: 'backend',
    });

    const provider =
      tree.read(
        'apps/frontend/src/components/TestApiClientProvider.tsx',
        'utf-8',
      ) ?? '';
    expect(provider).toContain("from 'react-oidc-context'");
    expect(provider).toContain(
      `Authorization: \`Bearer ${'$'}{user?.access_token}\``,
    );
    expect(tree.exists('apps/frontend/src/hooks/useSigV4.tsx')).toBe(false);
  });

  it('should wire TanStack Router context and stay idempotent on re-run', async () => {
    tree.write(
      'apps/frontend/src/main.tsx',
      `import React from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider, createRouter } from '@tanstack/react-router';
import { routeTree } from './routeTree.gen';

export type RouterProviderContext = {};

const router = createRouter({
  routeTree,
  context: {}
});

const App = () => {
  return <RouterProvider router={router} context={{}} />;
};

const root = document.getElementById('root');
root && createRoot(root).render(<App />);
`,
    );

    await orpcReactGenerator(tree, {
      frontendProjectName: 'frontend',
      backendProjectName: 'backend',
    });
    await orpcReactGenerator(tree, {
      frontendProjectName: 'frontend',
      backendProjectName: 'backend',
    });

    const main = tree.read('apps/frontend/src/main.tsx', 'utf-8') ?? '';
    expect(main.match(/const queryClient = useQueryClient\(\)/g)).toHaveLength(
      1,
    );
    expect(main.match(/const testApi = useTestApi\(\)/g)).toHaveLength(1);
    expect(main).toContain('testApi?: ReturnType<typeof useTestApi>');
  });

  it('should record generator metrics when shared constructs exist', async () => {
    await sharedConstructsGenerator(
      tree,
      { iac: 'cdk' },
      sharedConstructsDeclaration,
    );
    await orpcReactGenerator(tree, {
      frontendProjectName: 'frontend',
      backendProjectName: 'backend',
    });

    expectHasMetricTags(tree, ORPC_REACT_GENERATOR_INFO.metric);
  });

  it('should isolate TanStack Query keys when connecting two oRPC APIs to the same website', async () => {
    const freshTree = createTreeUsingTsSolutionSetup();

    await tsOrpcApiGenerator(freshTree, {
      name: 'OrdersApi',
      directory: 'packages',
      infra: 'rest-lambda',
      auth: 'iam',
      iac: 'cdk',
      preferInstallDependencies: false,
    });
    await tsOrpcApiGenerator(freshTree, {
      name: 'BillingApi',
      directory: 'packages',
      infra: 'http-lambda',
      auth: 'custom',
      iac: 'cdk',
      preferInstallDependencies: false,
    });
    await tsReactWebsiteGenerator(freshTree, {
      name: 'web',
      directory: 'packages',
      iac: 'cdk',
      preferInstallDependencies: false,
    });

    await connectionGenerator(freshTree, {
      sourceProject: '@proj/web',
      targetProject: '@proj/orders-api',
      preferInstallDependencies: false,
    });
    await connectionGenerator(freshTree, {
      sourceProject: '@proj/web',
      targetProject: '@proj/billing-api',
      preferInstallDependencies: false,
    });

    const ordersProvider =
      freshTree.read(
        'packages/web/src/components/OrdersApiClientProvider.tsx',
        'utf-8',
      ) ?? '';
    const billingProvider =
      freshTree.read(
        'packages/web/src/components/BillingApiClientProvider.tsx',
        'utf-8',
      ) ?? '';

    expect(ordersProvider).toContain(
      `createTanstackQueryUtils(client, {\n      path: ['OrdersApi'],\n    })`,
    );
    expect(billingProvider).toContain(
      `createTanstackQueryUtils(client, {\n      path: ['BillingApi'],\n    })`,
    );
    expect(freshTree.exists('packages/web/src/hooks/useOrdersApi.tsx')).toBe(
      true,
    );
    expect(freshTree.exists('packages/web/src/hooks/useBillingApi.tsx')).toBe(
      true,
    );

    const mainTsx = freshTree.read('packages/web/src/main.tsx', 'utf-8') ?? '';
    expect(mainTsx).toContain('<OrdersApiClientProvider>');
    expect(mainTsx).toContain('<BillingApiClientProvider>');
    expect(mainTsx).toContain('const ordersApi = useOrdersApi()');
    expect(mainTsx).toContain('const billingApi = useBillingApi()');

    const webPkg = JSON.parse(
      freshTree.read('packages/web/package.json', 'utf-8') ?? '{}',
    );
    expect(webPkg.dependencies['@proj/orders-api']).toBe('workspace:*');
    expect(webPkg.dependencies['@proj/billing-api']).toBe('workspace:*');
  });
});
