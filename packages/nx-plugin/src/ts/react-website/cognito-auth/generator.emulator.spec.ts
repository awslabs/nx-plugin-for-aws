/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { readJson, type Tree } from '@nx/devkit';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import { TS_VERSIONS } from '../../../utils/versions.js';
import { tsReactWebsiteAuthGenerator } from './generator.js';
import type { TsReactWebsiteAuthGeneratorSchema } from './schema';

const CONTRIBUTOR =
  'packages/common/scripts/src/emulator/contributors/test-project-cognito.ts';
const SCRIPTS_PACKAGE_JSON = 'packages/common/scripts/package.json';

/** The AWS clients only the contributor imports. */
const CONTRIBUTOR_CLIENTS = [
  '@aws-sdk/client-cognito-identity-provider',
  '@aws-sdk/client-cognito-identity',
  '@aws-sdk/client-iam',
] as const;

describe('cognito-auth generator emulator contributor', () => {
  let tree: Tree;

  const options: TsReactWebsiteAuthGeneratorSchema = {
    project: 'test-project',
    cognitoDomain: 'test',
    allowSignup: true,
    iac: 'cdk',
  };

  /** A website as the app generator leaves it, with or without `emulate`. */
  const writeWebsite = (emulate: boolean) => {
    tree.write(
      'packages/test-project/project.json',
      JSON.stringify({
        name: 'test-project',
        sourceRoot: 'packages/test-project/src',
        metadata: { ux: 'Cloudscape', ports: [4201] },
        targets: {
          ...(emulate && {
            emulate: {
              executor: 'nx:run-commands',
              continuous: true,
              options: { command: 'tsx ../../x/emulate.ts vite' },
            },
          }),
        },
      }),
    );
    tree.write(
      'packages/test-project/package.json',
      JSON.stringify({ name: '@proj/test-project', type: 'module' }),
    );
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
  };

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
  });

  it('should vend a contributor named after the website', async () => {
    writeWebsite(true);

    await tsReactWebsiteAuthGenerator(tree, options);

    expect(tree.exists(CONTRIBUTOR)).toBe(true);
    // The shared scripts it sits beside come with it.
    expect(tree.exists('packages/common/scripts/src/emulator/emulate.ts')).toBe(
      true,
    );
  });

  it('should name this website s own resources and dev-server port', async () => {
    writeWebsite(true);

    await tsReactWebsiteAuthGenerator(tree, options);

    const contributor = tree.read(CONTRIBUTOR, 'utf-8')!;
    expect(contributor).toContain("const POOL_NAME = 'test-project-local'");
    expect(contributor).toContain(
      "const IDENTITY_POOL_NAME = 'test_project_local_identities'",
    );
    expect(contributor).toContain(
      "const ROLE_NAME = 'test-project-local-authenticated'",
    );
    expect(contributor).toContain("const NAME = 'test-project-cognito'");
    // The port the website was assigned, not vite's default.
    expect(contributor).toContain("const PORT = '4201'");
  });

  it('should point at this website s public directory from its own location', async () => {
    writeWebsite(true);

    await tsReactWebsiteAuthGenerator(tree, options);

    const contributor = tree.read(CONTRIBUTOR, 'utf-8')!;
    // Relative to the contributor's directory, so the working directory —
    // which differs between the website's own target and a root script —
    // cannot change where the file lands.
    expect(contributor).toContain(
      "const PUBLIC_DIR = '../../../../../test-project/public'",
    );
    expect(contributor).toContain(
      "const RUNTIME_CONFIG_PATH = 'packages/test-project/public/runtime-config.json'",
    );
  });

  it('should add the AWS clients it uses to the shared scripts package', async () => {
    writeWebsite(true);

    await tsReactWebsiteAuthGenerator(tree, options);

    const { dependencies } = readJson(tree, SCRIPTS_PACKAGE_JSON);
    const catalog = tree.read('pnpm-workspace.yaml', 'utf-8') ?? '';
    for (const client of CONTRIBUTOR_CLIENTS) {
      // Declared through the catalog, which is where the version lands.
      expect(dependencies).toHaveProperty(client);
      expect(catalog).toContain(`'${client}': ${TS_VERSIONS[client]}`);
    }
  });

  it('should keep the contributor s AWS clients out of the website app', async () => {
    writeWebsite(true);

    await tsReactWebsiteAuthGenerator(tree, options);

    const websitePackageJson = readJson(
      tree,
      'packages/test-project/package.json',
    );
    // The contributor that imports them lives in the shared scripts package,
    // and nothing in the website itself does, so a browser application's
    // manifest must not name them.
    for (const client of CONTRIBUTOR_CLIENTS) {
      expect(websitePackageJson.dependencies ?? {}).not.toHaveProperty(client);
      expect(websitePackageJson.devDependencies ?? {}).not.toHaveProperty(
        client,
      );
    }
  });

  it('should vend nothing for a website that cannot run against the emulator', async () => {
    writeWebsite(false);

    await tsReactWebsiteAuthGenerator(tree, options);

    // Without an `emulate` target there is no dev-server proxy, so writing a
    // runtime config naming one would break the website's own dev server.
    expect(tree.exists(CONTRIBUTOR)).toBe(false);
    expect(tree.exists(SCRIPTS_PACKAGE_JSON)).toBe(false);
  });

  it('should keep a contributor the user has edited', async () => {
    writeWebsite(true);
    await tsReactWebsiteAuthGenerator(tree, options);
    tree.write(CONTRIBUTOR, '// mine\n');

    await tsReactWebsiteAuthGenerator(tree, options);

    expect(tree.read(CONTRIBUTOR, 'utf-8')).toBe('// mine\n');
  });
});
