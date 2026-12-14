/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { type Tree, updateJson } from '@nx/devkit';
import { declareDependencies } from '../../../utils/declared-dependencies.js';
import { expectHasMetricTags } from '../../../utils/metrics-assertions.js';
import {
  SHARED_CONSTRUCTS_DEPENDENCIES,
  sharedConstructsGenerator,
} from '../../../utils/shared-constructs.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import {
  COGNITO_AUTH_GENERATOR_INFO,
  tsReactWebsiteAuthGenerator,
} from './generator.js';
import type { TsReactWebsiteAuthGeneratorSchema } from './schema';

const sharedConstructsDeclaration = declareDependencies()({
  ts: [...SHARED_CONSTRUCTS_DEPENDENCIES],
});

describe('cognito-auth generator', () => {
  let tree: Tree;

  const options: TsReactWebsiteAuthGeneratorSchema = {
    project: 'test-project',
    cognitoDomain: 'test',
    allowSignup: true,
    iac: 'cdk',
  };
  const ux = 'Cloudscape';

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
    // Set up a mock project structure
    tree.write(
      'packages/test-project/project.json',
      JSON.stringify({
        name: 'test-project',
        sourceRoot: 'packages/test-project/src',
        metadata: {
          ux,
        },
      }),
    );
    tree.write(
      'packages/test-project/package.json',
      JSON.stringify({ name: '@proj/test-project', type: 'module' }),
    );
  });

  it('should generate files', async () => {
    // Setup main.tsx with RuntimeConfigProvider
    tree.write(
      'packages/test-project/src/main.tsx',
      `
      import { RuntimeConfigProvider } from './components/RuntimeConfig';
      import { RouterProvider, createRouter } from '@tanstack/react-router';

      export type RouterProviderContext = {}

      const router = createRouter({
        routeTree,
      });

      export function Main() {

      const App = () => <RouterProvider router={router} />;

        return (
          <RuntimeConfigProvider>
            <App/>
          </RuntimeConfigProvider>
        );
      }
    `,
    );

    await tsReactWebsiteAuthGenerator(tree, options);

    // Verify component files are generated
    expect(
      tree.exists('packages/test-project/src/components/CognitoAuth/index.tsx'),
    ).toBeTruthy();

    // Verify shared constructs files are generated
    expect(
      tree.exists('packages/common/constructs/src/core/user-identity.ts'),
    ).toBeTruthy();
    expect(
      tree.exists('packages/common/constructs/src/core/index.ts'),
    ).toBeTruthy();

    // Verify main.tsx imports are added
    const mainTsxContent = tree
      .read('packages/test-project/src/main.tsx')
      .toString();
    expect(mainTsxContent).toContain(
      "import CognitoAuth from './components/CognitoAuth'",
    );
    expect(mainTsxContent).toContain(
      "import { useRuntimeConfig } from './hooks/useRuntimeConfig'",
    );
    expect(mainTsxContent).toContain(
      "import { useAuth } from 'react-oidc-context'",
    );

    // Verify router context is updated
    expect(mainTsxContent).toContain('auth: undefined');
    expect(mainTsxContent).toContain('runtimeConfig: undefined');

    // Verify App component is updated
    expect(mainTsxContent).toContain('const auth = useAuth();');
    expect(mainTsxContent).toContain(
      'const runtimeConfig = useRuntimeConfig();',
    );
    expect(mainTsxContent).toContain(
      '<RouterProvider router={router} context={{ auth, runtimeConfig }} />',
    );

    // Create snapshot of the generated files
    expect(
      tree
        .read('packages/test-project/src/components/CognitoAuth/index.tsx')
        .toString(),
    ).toMatchSnapshot('cognito-auth-component');
    expect(
      tree.read('packages/common/constructs/src/core/index.ts').toString(),
    ).toMatchSnapshot('identity-index');
    expect(
      tree
        .read('packages/common/constructs/src/core/user-identity.ts')
        .toString(),
    ).toMatchSnapshot('user-identity');
  });

  it('should return from sign-in to the app base path, or the bare origin at the root', async () => {
    tree.write(
      'packages/test-project/src/main.tsx',
      `const App = () => <RouterProvider router={router} />;
      export const Main = () => <App/>;`,
    );
    await tsReactWebsiteAuthGenerator(tree, options);

    const component = tree
      .read('packages/test-project/src/components/CognitoAuth/index.tsx')
      .toString();
    const expression =
      component.match(/redirect_uri:([\s\S]+?),\n\s*response_type/)?.[1] ?? '';
    expect(expression).toContain('BASE_URL');
    const redirectUri = (baseUrl: string, pageBase = baseUrl) =>
      new Function(
        'window',
        'meta',
        'document',
        `return (${expression.replaceAll('import.meta', 'meta')});`,
      )(
        { location: { origin: 'https://example.com' } },
        { env: { BASE_URL: baseUrl } },
        { baseURI: `https://example.com${pageBase}` },
      );

    // Matches the callback URLs registered for CloudFront and local dev servers
    expect(redirectUri('/')).toBe('https://example.com');
    expect(redirectUri('/prod/')).toBe('https://example.com/prod/');
    // A relative base resolves against the page's <base href>
    expect(redirectUri('./', '/prod/')).toBe('https://example.com/prod/');
    expect(redirectUri('./', '/')).toBe('https://example.com');
  });

  it('should sign in against the authority in runtime config, or the User Pool issuer URL', async () => {
    tree.write(
      'packages/test-project/src/main.tsx',
      `const App = () => <RouterProvider router={router} />;
      export const Main = () => <App/>;`,
    );
    await tsReactWebsiteAuthGenerator(tree, options);

    const component = tree
      .read('packages/test-project/src/components/CognitoAuth/index.tsx')
      .toString();
    const expression =
      component.match(/authority:([\s\S]+?),\n\s*client_id/)?.[1] ?? '';
    expect(expression).toContain('cognitoProps.authority');
    const authority = (cognitoProps: Record<string, string>) =>
      new Function('cognitoProps', `return (${expression});`)(cognitoProps);

    const userPool = { region: 'us-west-2', userPoolId: 'pool-id' };
    const issuer = 'https://cognito-idp.us-west-2.amazonaws.com/pool-id';
    expect(authority(userPool)).toBe(issuer);
    // An unset override is written as an empty string as readily as omitted
    expect(authority({ ...userPool, authority: '' })).toBe(issuer);
    expect(authority({ ...userPool, authority: 'http://localhost:4566' })).toBe(
      'http://localhost:4566',
    );
  });

  it('should keep the page the user opened through sign-in', async () => {
    tree.write(
      'packages/test-project/src/main.tsx',
      `const App = () => <RouterProvider router={router} />;
      export const Main = () => <App/>;`,
    );
    await tsReactWebsiteAuthGenerator(tree, options);

    const component = tree
      .read('packages/test-project/src/components/CognitoAuth/index.tsx')
      .toString();
    expect(component).toContain('auth.signinRedirect({ state:');

    const callback =
      component.match(
        /onSigninCallback: (\(user\) => \{[\s\S]+?\n {4}\}),/,
      )?.[1] ?? '';
    expect(callback).toContain('replaceState');
    const landOn = (state: unknown, baseUrl = '/', viteBase = baseUrl) => {
      const replaceState = vi.fn();
      new Function(
        'window',
        'meta',
        'document',
        `return (${callback.replaceAll('import.meta', 'meta')});`,
      )(
        {
          history: { replaceState },
          location: { origin: 'https://example.com', pathname: baseUrl },
        },
        { env: { BASE_URL: viteBase } },
        { baseURI: `https://example.com${baseUrl}` },
      )({ state });
      return replaceState.mock.calls[0][2];
    };

    expect(landOn('/settings?tab=2#top')).toBe('/settings?tab=2#top');
    expect(landOn('/prod/guide/a', '/prod/')).toBe('/prod/guide/a');
    // Never another origin, nor a path outside the app
    expect(landOn('//evil.example.com/x')).toBe('/');
    expect(landOn('/other/page', '/prod/')).toBe('/prod/');
    // Resolved before it is checked: '..' cannot climb out, nor '\\' reach a host
    expect(landOn('/prod/../x', '/prod/')).toBe('/prod/');
    expect(landOn('/\\evil.example.com')).toBe('/');
    expect(landOn(undefined, '/prod/')).toBe('/prod/');
    // A relative base resolves against the page's <base href>
    expect(landOn('/prod/guide/a', '/prod/', './')).toBe('/prod/guide/a');
    expect(landOn('/other/page', '/prod/', './')).toBe('/prod/');
  });

  it('should update main.tsx when RuntimeConfigProvider exists', async () => {
    // Setup main.tsx with RuntimeConfigProvider
    tree.write(
      'packages/test-project/src/main.tsx',
      `
      import { RuntimeConfigProvider } from './components/RuntimeConfig';
      import { RouterProvider, createRouter } from '@tanstack/react-router';

      export function Main() {

        const App = () => <RouterProvider router={router} />;

        return (
          <RuntimeConfigProvider>
            <App/>
          </RuntimeConfigProvider>
        );
      }
    `,
    );

    await tsReactWebsiteAuthGenerator(tree, options);

    const mainTsxContent = tree
      .read('packages/test-project/src/main.tsx')
      .toString();
    // Verify CognitoAuth import is added
    expect(mainTsxContent).toContain(
      "import CognitoAuth from './components/CognitoAuth'",
    );

    // Verify CognitoAuth component is wrapped around children
    expect(mainTsxContent).toContain('<CognitoAuth>');
    expect(mainTsxContent).toContain('</CognitoAuth>');

    // Create snapshot of the modified main.tsx
    expect(mainTsxContent).toMatchSnapshot('main-tsx-with-runtime-config');
  });

  it('should update RouterProviderContext interface when it exists', async () => {
    // Setup main.tsx with RouterProviderContext interface and createRouter call
    tree.write(
      'packages/test-project/src/main.tsx',
      `
      import { RuntimeConfigProvider } from './components/RuntimeConfig';
      import { RouterProvider, createRouter } from '@tanstack/react-router';
      import { routeTree } from './routeTree.gen';

      // eslint-disable-next-line @typescript-eslint/no-empty-object-type
      export type RouterProviderContext = {};

      const router = createRouter({
        routeTree,
        context: {}
      });

      export function Main() {
        const App = () => <RouterProvider router={router} />;

        return (
          <RuntimeConfigProvider>
            <App/>
          </RuntimeConfigProvider>
        );
      }
    `,
    );

    await tsReactWebsiteAuthGenerator(tree, options);

    const mainTsxContent = tree
      .read('packages/test-project/src/main.tsx')
      .toString();

    // Verify RouterProviderContext interface is updated with auth and runtimeConfig properties
    expect(mainTsxContent).toContain('auth?: ReturnType<typeof useAuth>');
    expect(mainTsxContent).toContain(
      'runtimeConfig?: ReturnType<typeof useRuntimeConfig>',
    );

    // Verify the interface is no longer empty
    expect(mainTsxContent).not.toContain(
      'export type RouterProviderContext = {};',
    );

    // Verify router context is updated with auth (and runtimeConfig from runtime-config generator)
    expect(mainTsxContent).toContain('auth: undefined');
    expect(mainTsxContent).toContain('runtimeConfig: undefined');

    // Verify App component uses hooks and passes context to RouterProvider
    expect(mainTsxContent).toContain('const auth = useAuth();');
    expect(mainTsxContent).toContain(
      'const runtimeConfig = useRuntimeConfig();',
    );
    expect(mainTsxContent).toContain(
      '<RouterProvider router={router} context={{ auth, runtimeConfig }} />',
    );
  });

  it('should update App component to use hooks and pass context to RouterProvider', async () => {
    // Setup main.tsx with App component and createRouter call
    tree.write(
      'packages/test-project/src/main.tsx',
      `
      import { RuntimeConfigProvider } from './components/RuntimeConfig';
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

      export function Main() {
        return (
          <RuntimeConfigProvider>
            <App/>
          </RuntimeConfigProvider>
        );
      }
    `,
    );

    await tsReactWebsiteAuthGenerator(tree, options);

    const mainTsxContent = tree
      .read('packages/test-project/src/main.tsx')
      .toString();

    // Verify App component uses hooks
    expect(mainTsxContent).toContain('const auth = useAuth();');

    // Verify RouterProvider receives the context values (auth and runtimeConfig)
    expect(mainTsxContent).toContain(
      '<RouterProvider router={router} context={{ auth, runtimeConfig }} />',
    );
  });

  it('should handle main.tsx without RuntimeConfigProvider', async () => {
    // Setup main.tsx without RuntimeConfigProvider
    tree.write(
      'packages/test-project/src/main.tsx',
      `
      export function App() {
        return (
          <div>Hello World</div>
        );
      }
    `,
    );
    await expect(
      async () => await tsReactWebsiteAuthGenerator(tree, options),
    ).rejects.toThrowError();
  });

  it('should handle missing main.tsx', async () => {
    await expect(
      async () => await tsReactWebsiteAuthGenerator(tree, options),
    ).rejects.toThrowError();
  });

  it('should update shared constructs index.ts', async () => {
    // Setup main.tsx with RuntimeConfigProvider
    tree.write(
      'packages/test-project/src/main.tsx',
      `
      import { RuntimeConfigProvider } from './components/RuntimeConfig';
      import { RouterProvider, createRouter } from '@tanstack/react-router';

      export function Main() {

        const App = () => <RouterProvider router={router} />;

        return (
          <RuntimeConfigProvider>
            <App/>
          </RuntimeConfigProvider>
        );
      }
    `,
    );
    // Setup initial shared constructs index
    tree.write(
      'packages/common/constructs/src/index.ts',
      'export const dummy = true;',
    );
    await tsReactWebsiteAuthGenerator(tree, options);
    const indexContent = tree
      .read('packages/common/constructs/src/core/index.ts')
      .toString();
    // Verify identity export is added
    expect(indexContent).toContain("export * from './user-identity.js'");
    // Create snapshot of the modified index
    expect(indexContent).toMatchSnapshot('common/constructs-index');
  });

  it('should add required dependencies', async () => {
    // Setup main.tsx with RuntimeConfigProvider
    tree.write(
      'packages/test-project/src/main.tsx',
      `
      import { RuntimeConfigProvider } from './components/RuntimeConfig';
      import { RouterProvider, createRouter } from '@tanstack/react-router';

      export function App() {
        const App = () => <RouterProvider router={router} />;

        return (
          <RuntimeConfigProvider>
            <App/>
          </RuntimeConfigProvider>
        );
      }
    `,
    );
    await tsReactWebsiteAuthGenerator(tree, options);
    // The website's runtime dependencies live in its own package.json
    const packageJson = JSON.parse(
      tree.read('packages/test-project/package.json').toString(),
    );
    expect(packageJson.dependencies).toMatchObject({
      'oidc-client-ts': expect.any(String),
      'react-oidc-context': expect.any(String),
    });

    // The shared constructs dependencies live in the shared constructs manifest
    const constructsPackageJson = JSON.parse(
      tree.read('packages/common/constructs/package.json').toString(),
    );
    expect(constructsPackageJson.dependencies).toMatchObject({
      constructs: expect.any(String),
      'aws-cdk-lib': expect.any(String),
    });
  });

  it('should be idempotent when re-run with same options', async () => {
    // Setup main.tsx with RuntimeConfigProvider
    tree.write(
      'packages/test-project/src/main.tsx',
      `
      import { RuntimeConfigProvider } from './components/RuntimeConfig';
      import { RouterProvider, createRouter } from '@tanstack/react-router';

      export function App() {

        const App = () => <RouterProvider router={router} />;

        return (
          <RuntimeConfigProvider>
            <App/>
          </RuntimeConfigProvider>
        );
      }
    `,
    );
    // First run to create files
    await tsReactWebsiteAuthGenerator(tree, options);

    const mainTsxAfterFirstRun = tree
      .read('packages/test-project/src/main.tsx')
      .toString();

    // Re-running with the same options must not throw
    await expect(
      tsReactWebsiteAuthGenerator(tree, options),
    ).resolves.toBeDefined();

    const mainTsxAfterSecondRun = tree
      .read('packages/test-project/src/main.tsx')
      .toString();

    // The wiring must be byte-identical after re-run
    expect(mainTsxAfterSecondRun).toEqual(mainTsxAfterFirstRun);

    // The CognitoAuth wrapper must appear exactly once
    const wrapperMatches = mainTsxAfterSecondRun.match(/<CognitoAuth>/g) ?? [];
    expect(wrapperMatches).toHaveLength(1);
  });

  it('should allow an unqualified name to be specified', async () => {
    // Setup main.tsx with RuntimeConfigProvider
    tree.write(
      'packages/test-project/src/main.tsx',
      `
      import { RuntimeConfigProvider } from './components/RuntimeConfig';
      import { RouterProvider, createRouter } from '@tanstack/react-router';

      export function App() {

        const App = () => <RouterProvider router={router} />;

        return (
          <RuntimeConfigProvider>
            <App/>
          </RuntimeConfigProvider>
        );
      }
    `,
    );

    // Use a fully-qualified name
    updateJson(tree, 'package.json', (packageJson) => ({
      ...packageJson,
      name: '@scope/source',
    }));
    tree.write(
      'packages/test-project/project.json',
      JSON.stringify({
        name: '@scope/test-project',
        sourceRoot: 'packages/test-project/src',
        ux,
      }),
    );

    await tsReactWebsiteAuthGenerator(tree, {
      ...options,
      project: 'test-project', // unqualified
    });
  });

  it('should derive a cognito domain from the scope and project name when not provided', async () => {
    // Setup main.tsx with RuntimeConfigProvider
    tree.write(
      'packages/test-project/src/main.tsx',
      `
      import { RuntimeConfigProvider } from './components/RuntimeConfig';
      import { RouterProvider, createRouter } from '@tanstack/react-router';

      export function App() {

        const App = () => <RouterProvider router={router} />;

        return (
          <RuntimeConfigProvider>
            <App/>
          </RuntimeConfigProvider>
        );
      }
    `,
    );

    // Use a scoped workspace and a fully-qualified project name
    updateJson(tree, 'package.json', (packageJson) => ({
      ...packageJson,
      name: '@my-scope/source',
    }));
    tree.write(
      'packages/test-project/project.json',
      JSON.stringify({
        name: '@my-scope/test-project',
        sourceRoot: 'packages/test-project/src',
        metadata: { ux },
      }),
    );

    await tsReactWebsiteAuthGenerator(tree, {
      ...options,
      project: '@my-scope/test-project',
      cognitoDomain: undefined,
    });

    const userIdentity = tree
      .read('packages/common/constructs/src/core/user-identity.ts', 'utf-8')
      ?.toString();
    expect(userIdentity).toContain('my-scope-test-project');
  });

  it('should strip reserved words from a derived cognito domain', async () => {
    // Setup main.tsx with RuntimeConfigProvider
    tree.write(
      'packages/test-project/src/main.tsx',
      `
      import { RuntimeConfigProvider } from './components/RuntimeConfig';
      import { RouterProvider, createRouter } from '@tanstack/react-router';

      export function App() {

        const App = () => <RouterProvider router={router} />;

        return (
          <RuntimeConfigProvider>
            <App/>
          </RuntimeConfigProvider>
        );
      }
    `,
    );

    // Use a scope that contains the reserved word "cognito" and a project name with "aws"
    updateJson(tree, 'package.json', (packageJson) => ({
      ...packageJson,
      name: '@cognito-test/source',
    }));
    tree.write(
      'packages/test-project/project.json',
      JSON.stringify({
        name: '@cognito-test/aws-project',
        sourceRoot: 'packages/test-project/src',
        metadata: { ux },
      }),
    );

    await tsReactWebsiteAuthGenerator(tree, {
      ...options,
      project: '@cognito-test/aws-project',
      cognitoDomain: undefined,
    });

    const userIdentity = tree
      .read('packages/common/constructs/src/core/user-identity.ts', 'utf-8')
      ?.toString();
    // Reserved words "cognito" and "aws" should be stripped, leaving collapsed hyphens
    expect(userIdentity).not.toMatch(/domainPrefix: `[^`]*cognito[^`]*`/i);
    expect(userIdentity).not.toMatch(/domainPrefix: `[^`]*aws[^`]*`/i);
    expect(userIdentity).not.toMatch(/domainPrefix: `[^`]*amazon[^`]*`/i);
    // The remaining derived prefix should still match the Cognito pattern.
    const match = userIdentity?.match(/domainPrefix: `([^`$]+?)-\$\{/);
    expect(match).toBeTruthy();
    expect(match![1]).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
  });

  it('should treat an empty cognito domain as not provided and derive a value', async () => {
    // Setup main.tsx with RuntimeConfigProvider
    tree.write(
      'packages/test-project/src/main.tsx',
      `
      import { RuntimeConfigProvider } from './components/RuntimeConfig';
      import { RouterProvider, createRouter } from '@tanstack/react-router';

      export function App() {

        const App = () => <RouterProvider router={router} />;

        return (
          <RuntimeConfigProvider>
            <App/>
          </RuntimeConfigProvider>
        );
      }
    `,
    );

    await tsReactWebsiteAuthGenerator(tree, {
      ...options,
      cognitoDomain: '',
    });

    const userIdentity = tree
      .read('packages/common/constructs/src/core/user-identity.ts', 'utf-8')
      ?.toString();
    // The default empty workspace uses scope "@proj/source"
    expect(userIdentity).toContain('proj-test-project');
  });

  it('should reject a cognito domain longer than 41 characters', async () => {
    await expect(
      tsReactWebsiteAuthGenerator(tree, {
        ...options,
        cognitoDomain: 'a'.repeat(42),
      }),
    ).rejects.toThrow('must be at most 41 characters');
  });

  it('should add generator metric to app.ts', async () => {
    // Set up test tree with shared constructs
    await sharedConstructsGenerator(
      tree,
      { iac: 'cdk' },
      sharedConstructsDeclaration,
    );

    // Setup main.tsx with RuntimeConfigProvider
    tree.write(
      'packages/test-project/src/main.tsx',
      `
      import { RuntimeConfigProvider } from './components/RuntimeConfig';
      import { RouterProvider, createRouter } from '@tanstack/react-router';

      export function App() {

      const App = () => <RouterProvider router={router} />;

        return (
          <RuntimeConfigProvider>
            <App/>
          </RuntimeConfigProvider>
        );
      }
    `,
    );

    // Call the generator function
    await tsReactWebsiteAuthGenerator(tree, options);

    // Verify the metric was added to app.ts
    expectHasMetricTags(tree, COGNITO_AUTH_GENERATOR_INFO.metric);
  });

  it('should allow-list each websites dev-server and preview ports, without duplicates', async () => {
    const mainTsx = `
      import { RuntimeConfigProvider } from './components/RuntimeConfig';
      import { RouterProvider, createRouter } from '@tanstack/react-router';

      export function App() {
        const App = () => <RouterProvider router={router} />;

        return (
          <RuntimeConfigProvider>
            <App/>
          </RuntimeConfigProvider>
        );
      }
    `;
    tree.write('packages/test-project/src/main.tsx', mainTsx);
    // A second website, assigned a different local dev port by the react-website
    // app generator (simulated here via project metadata).
    tree.write(
      'packages/test-project-2/project.json',
      JSON.stringify({
        name: 'test-project-2',
        sourceRoot: 'packages/test-project-2/src',
        metadata: {
          ux,
          ports: [4201],
        },
      }),
    );
    tree.write(
      'packages/test-project-2/package.json',
      JSON.stringify({ name: '@proj/test-project-2', type: 'module' }),
    );
    tree.write('packages/test-project-2/src/main.tsx', mainTsx);

    await tsReactWebsiteAuthGenerator(tree, options);
    await tsReactWebsiteAuthGenerator(tree, {
      ...options,
      project: 'test-project-2',
      cognitoDomain: 'test-2',
    });
    // Re-running the first website must not duplicate its own entry.
    await tsReactWebsiteAuthGenerator(tree, options);

    const userIdentity = tree
      .read('packages/common/constructs/src/core/user-identity.ts', 'utf-8')
      ?.toString();
    // Dev-server ports
    expect(userIdentity?.match(/'http:\/\/localhost:4200'/g)).toHaveLength(1);
    expect(userIdentity?.match(/'http:\/\/localhost:4201'/g)).toHaveLength(1);
    // Preview ports (dev-server port + 100), also allow-listed and deduped
    expect(userIdentity?.match(/'http:\/\/localhost:4300'/g)).toHaveLength(1);
    expect(userIdentity?.match(/'http:\/\/localhost:4301'/g)).toHaveLength(1);
  });

  it('should allow-list each websites dev-server and preview ports, without duplicates (terraform)', async () => {
    const mainTsx = `
      import { RuntimeConfigProvider } from './components/RuntimeConfig';
      import { RouterProvider, createRouter } from '@tanstack/react-router';

      export function App() {
        const App = () => <RouterProvider router={router} />;

        return (
          <RuntimeConfigProvider>
            <App/>
          </RuntimeConfigProvider>
        );
      }
    `;
    tree.write('packages/test-project/src/main.tsx', mainTsx);
    tree.write(
      'packages/test-project-2/project.json',
      JSON.stringify({
        name: 'test-project-2',
        sourceRoot: 'packages/test-project-2/src',
        metadata: {
          ux,
          ports: [4201],
        },
      }),
    );
    tree.write(
      'packages/test-project-2/package.json',
      JSON.stringify({ name: '@proj/test-project-2', type: 'module' }),
    );
    tree.write('packages/test-project-2/src/main.tsx', mainTsx);

    const terraformOptions = { ...options, iac: 'terraform' } as const;
    await tsReactWebsiteAuthGenerator(tree, terraformOptions);
    await tsReactWebsiteAuthGenerator(tree, {
      ...terraformOptions,
      project: 'test-project-2',
      cognitoDomain: 'test-2',
    });
    // Re-running the first website must not duplicate its own entry.
    await tsReactWebsiteAuthGenerator(tree, terraformOptions);

    const identityTf = tree
      .read(
        'packages/common/terraform/src/core/user-identity/identity/identity.tf',
        'utf-8',
      )
      ?.toString();
    expect(identityTf?.match(/"http:\/\/localhost:4200"/g)).toHaveLength(1);
    expect(identityTf?.match(/"http:\/\/localhost:4201"/g)).toHaveLength(1);
    expect(identityTf?.match(/"http:\/\/localhost:4300"/g)).toHaveLength(1);
    expect(identityTf?.match(/"http:\/\/localhost:4301"/g)).toHaveLength(1);
  });
});
