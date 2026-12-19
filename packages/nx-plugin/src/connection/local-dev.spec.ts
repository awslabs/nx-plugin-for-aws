/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Tree } from '@nx/devkit';
import { createTreeUsingTsSolutionSetup } from '../utils/test.js';
import { addTargetToLocalDev, type LocalDevOptions } from './local-dev.js';

describe('dev', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
  });

  it('exports only addTargetToLocalDev', async () => {
    expect(Object.keys(await import('./local-dev.js'))).toEqual([
      'addTargetToLocalDev',
    ]);
  });

  describe('addTargetToLocalDev', () => {
    const options: LocalDevOptions = {
      apiName: 'testApi',
      url: 'http://localhost:3001',
    };

    it('should add target dependency when both projects have required targets', async () => {
      // Setup source project with dev target
      tree.write(
        'apps/frontend/project.json',
        JSON.stringify({
          name: 'frontend',
          root: 'apps/frontend',
          sourceRoot: 'apps/frontend/src',
          targets: {
            dev: {
              executor: '@nx/webpack:dev-server',
              options: {},
            },
          },
        }),
      );

      // Setup target project with continuous dev target
      tree.write(
        'apps/backend/project.json',
        JSON.stringify({
          name: 'backend',
          root: 'apps/backend',
          sourceRoot: 'apps/backend/src',
          targets: {
            dev: {
              executor: '@nx/node:execute',
              continuous: true,
              options: {},
            },
          },
        }),
      );

      await addTargetToLocalDev(tree, 'frontend', 'backend', options);

      const updatedProject = JSON.parse(
        tree.read('apps/frontend/project.json', 'utf-8'),
      );

      expect(updatedProject.targets['dev'].dependsOn).toEqual([
        {
          projects: ['backend'],
          target: 'dev',
        },
      ]);
    });

    it('should mirror the dependency onto emulate when both projects have a continuous emulate target', async () => {
      // What a connected workspace looks like once both ends have the target:
      // a React website whose `emulate` runs its dev server against the
      // emulator, and an API whose own `emulate` wraps its `serve` command.
      tree.write(
        'apps/frontend/project.json',
        JSON.stringify({
          name: 'frontend',
          root: 'apps/frontend',
          sourceRoot: 'apps/frontend/src',
          targets: {
            dev: { executor: 'nx:run-commands', options: {} },
            emulate: {
              executor: 'nx:run-commands',
              continuous: true,
              options: {},
            },
          },
        }),
      );
      tree.write(
        'apps/backend/project.json',
        JSON.stringify({
          name: 'backend',
          root: 'apps/backend',
          sourceRoot: 'apps/backend/src',
          targets: {
            dev: {
              executor: '@nxlv/python:run-commands',
              continuous: true,
              options: {},
            },
            emulate: {
              executor: '@nxlv/python:run-commands',
              continuous: true,
              options: {},
            },
          },
        }),
      );

      await addTargetToLocalDev(tree, 'frontend', 'backend', {
        ...options,
        additionalDependencyTargets: ['generate:test-api-client'],
      });

      const updatedProject = JSON.parse(
        tree.read('apps/frontend/project.json', 'utf-8'),
      );
      // Each target keeps its own array, in the same order, so running
      // `emulate` on the website starts the API's `emulate` rather than its
      // `dev`.
      expect(updatedProject.targets['emulate'].dependsOn).toEqual([
        { projects: ['backend'], target: 'emulate' },
        'generate:test-api-client',
      ]);
      expect(updatedProject.targets['dev'].dependsOn).toEqual([
        { projects: ['backend'], target: 'dev' },
        'generate:test-api-client',
      ]);
    });

    it('should leave emulate alone when the target project has no emulate target', async () => {
      // An API with no `emulate` target of its own — a generator that has not
      // gained one yet. Naming it would give the user a target that cannot
      // run, so only the `dev` edge is written.
      tree.write(
        'apps/frontend/project.json',
        JSON.stringify({
          name: 'frontend',
          root: 'apps/frontend',
          sourceRoot: 'apps/frontend/src',
          targets: {
            dev: { executor: 'nx:run-commands', options: {} },
            emulate: {
              executor: 'nx:run-commands',
              continuous: true,
              options: {},
            },
          },
        }),
      );
      tree.write(
        'apps/backend/project.json',
        JSON.stringify({
          name: 'backend',
          root: 'apps/backend',
          sourceRoot: 'apps/backend/src',
          targets: {
            dev: {
              executor: '@nx/node:execute',
              continuous: true,
              options: {},
            },
          },
        }),
      );

      await addTargetToLocalDev(tree, 'frontend', 'backend', options);

      const updatedProject = JSON.parse(
        tree.read('apps/frontend/project.json', 'utf-8'),
      );
      expect(updatedProject.targets['emulate'].dependsOn).toBeUndefined();
      expect(updatedProject.targets['dev'].dependsOn).toEqual([
        { projects: ['backend'], target: 'dev' },
      ]);
    });

    it('should append to existing dependsOn array', async () => {
      // Setup source project with dev target that already has dependencies
      tree.write(
        'apps/frontend/project.json',
        JSON.stringify({
          name: 'frontend',
          root: 'apps/frontend',
          sourceRoot: 'apps/frontend/src',
          targets: {
            dev: {
              executor: '@nx/webpack:dev-server',
              options: {},
              dependsOn: [
                {
                  projects: ['existing-project'],
                  target: 'build',
                },
              ],
            },
          },
        }),
      );

      // Setup target project with continuous dev target
      tree.write(
        'apps/backend/project.json',
        JSON.stringify({
          name: 'backend',
          root: 'apps/backend',
          sourceRoot: 'apps/backend/src',
          targets: {
            dev: {
              executor: '@nx/node:execute',
              continuous: true,
              options: {},
            },
          },
        }),
      );

      await addTargetToLocalDev(tree, 'frontend', 'backend', options);

      const updatedProject = JSON.parse(
        tree.read('apps/frontend/project.json', 'utf-8'),
      );

      expect(updatedProject.targets['dev'].dependsOn).toEqual([
        {
          projects: ['existing-project'],
          target: 'build',
        },
        {
          projects: ['backend'],
          target: 'dev',
        },
      ]);
    });

    it('should not modify project when target project lacks continuous dev target', async () => {
      // Setup source project with dev target
      tree.write(
        'apps/frontend/project.json',
        JSON.stringify({
          name: 'frontend',
          root: 'apps/frontend',
          sourceRoot: 'apps/frontend/src',
          targets: {
            dev: {
              executor: '@nx/webpack:dev-server',
              options: {},
            },
          },
        }),
      );

      // Setup target project with non-continuous dev target
      tree.write(
        'apps/backend/project.json',
        JSON.stringify({
          name: 'backend',
          root: 'apps/backend',
          sourceRoot: 'apps/backend/src',
          targets: {
            serve: {
              executor: '@nx/node:execute',
              continuous: false,
              options: {},
            },
          },
        }),
      );

      const originalProject = tree.read('apps/frontend/project.json', 'utf-8');

      await addTargetToLocalDev(tree, 'frontend', 'backend', options);

      const updatedProject = tree.read('apps/frontend/project.json', 'utf-8');
      expect(updatedProject).toBe(originalProject);
    });

    it('should not modify project when target project has no dev target', async () => {
      // Setup source project with dev target
      tree.write(
        'apps/frontend/project.json',
        JSON.stringify({
          name: 'frontend',
          root: 'apps/frontend',
          sourceRoot: 'apps/frontend/src',
          targets: {
            dev: {
              executor: '@nx/webpack:dev-server',
              options: {},
            },
          },
        }),
      );

      // Setup target project without dev target
      tree.write(
        'apps/backend/project.json',
        JSON.stringify({
          name: 'backend',
          root: 'apps/backend',
          sourceRoot: 'apps/backend/src',
          targets: {
            build: {
              executor: '@nx/node:build',
              options: {},
            },
          },
        }),
      );

      const originalProject = tree.read('apps/frontend/project.json', 'utf-8');

      await addTargetToLocalDev(tree, 'frontend', 'backend', options);

      const updatedProject = tree.read('apps/frontend/project.json', 'utf-8');
      expect(updatedProject).toBe(originalProject);
    });

    it('should not modify project when source project has no dev target', async () => {
      // Setup source project without dev target
      tree.write(
        'apps/frontend/project.json',
        JSON.stringify({
          name: 'frontend',
          root: 'apps/frontend',
          sourceRoot: 'apps/frontend/src',
          targets: {
            serve: {
              executor: '@nx/webpack:dev-server',
              options: {},
            },
          },
        }),
      );

      // Setup target project with continuous dev target
      tree.write(
        'apps/backend/project.json',
        JSON.stringify({
          name: 'backend',
          root: 'apps/backend',
          sourceRoot: 'apps/backend/src',
          targets: {
            dev: {
              executor: '@nx/node:execute',
              continuous: true,
              options: {},
            },
          },
        }),
      );

      const originalProject = tree.read('apps/frontend/project.json', 'utf-8');

      await addTargetToLocalDev(tree, 'frontend', 'backend', options);

      const updatedProject = tree.read('apps/frontend/project.json', 'utf-8');
      expect(updatedProject).toBe(originalProject);
    });

    it('should modify runtime config when file exists', async () => {
      // Setup source project with dev target
      tree.write(
        'apps/frontend/project.json',
        JSON.stringify({
          name: 'frontend',
          root: 'apps/frontend',
          sourceRoot: 'apps/frontend/src',
          targets: {
            dev: {
              executor: '@nx/webpack:dev-server',
              options: {},
            },
          },
        }),
      );

      // Setup target project with continuous dev target
      tree.write(
        'apps/backend/project.json',
        JSON.stringify({
          name: 'backend',
          root: 'apps/backend',
          sourceRoot: 'apps/backend/src',
          targets: {
            dev: {
              executor: '@nx/node:execute',
              continuous: true,
              options: {},
            },
          },
        }),
      );

      // Setup runtime config file
      tree.write(
        'apps/frontend/src/components/RuntimeConfig/index.tsx',
        `
const applyOverrides = (runtimeConfig: IRuntimeConfig) => {
  if (import.meta.env.MODE === 'local-dev') {
    // Local development overrides will be added here
  }
  return runtimeConfig;
};
`,
      );

      await addTargetToLocalDev(tree, 'frontend', 'backend', options);

      const updatedRuntimeConfig = tree.read(
        'apps/frontend/src/components/RuntimeConfig/index.tsx',
        'utf-8',
      );

      // Verify that the runtime config was modified to include the API override
      expect(updatedRuntimeConfig).toContain(
        "runtimeConfig.apis.TestApi = 'http://localhost:3001'",
      );
    });

    it('should not modify runtime config when file does not exist', async () => {
      // Setup source project with dev target
      tree.write(
        'apps/frontend/project.json',
        JSON.stringify({
          name: 'frontend',
          root: 'apps/frontend',
          sourceRoot: 'apps/frontend/src',
          targets: {
            dev: {
              executor: '@nx/webpack:dev-server',
              options: {},
            },
          },
        }),
      );

      // Setup target project with continuous dev target
      tree.write(
        'apps/backend/project.json',
        JSON.stringify({
          name: 'backend',
          root: 'apps/backend',
          sourceRoot: 'apps/backend/src',
          targets: {
            dev: {
              executor: '@nx/node:execute',
              continuous: true,
              options: {},
            },
          },
        }),
      );

      // Don't create runtime config file
      await expect(
        addTargetToLocalDev(tree, 'frontend', 'backend', options),
      ).resolves.not.toThrow();

      // Verify runtime config file was not created
      expect(
        tree.exists('apps/frontend/src/components/RuntimeConfig/index.tsx'),
      ).toBe(false);
    });

    it('should handle missing targets object gracefully', async () => {
      // Setup source project without targets
      tree.write(
        'apps/frontend/project.json',
        JSON.stringify({
          name: 'frontend',
          root: 'apps/frontend',
          sourceRoot: 'apps/frontend/src',
        }),
      );

      // Setup target project with continuous dev target
      tree.write(
        'apps/backend/project.json',
        JSON.stringify({
          name: 'backend',
          root: 'apps/backend',
          sourceRoot: 'apps/backend/src',
          targets: {
            dev: {
              executor: '@nx/node:execute',
              continuous: true,
              options: {},
            },
          },
        }),
      );

      const originalProject = tree.read('apps/frontend/project.json', 'utf-8');

      await addTargetToLocalDev(tree, 'frontend', 'backend', options);

      const updatedProject = tree.read('apps/frontend/project.json', 'utf-8');
      expect(updatedProject).toBe(originalProject);
    });

    it('should be idempotent when called twice with the same inputs', async () => {
      tree.write(
        'apps/frontend/project.json',
        JSON.stringify({
          name: 'frontend',
          root: 'apps/frontend',
          sourceRoot: 'apps/frontend/src',
          targets: {
            dev: {
              executor: '@nx/webpack:dev-server',
              options: {},
            },
          },
        }),
      );
      tree.write(
        'apps/backend/project.json',
        JSON.stringify({
          name: 'backend',
          root: 'apps/backend',
          sourceRoot: 'apps/backend/src',
          targets: {
            dev: {
              executor: '@nx/node:execute',
              continuous: true,
              options: {},
            },
          },
        }),
      );

      await addTargetToLocalDev(tree, 'frontend', 'backend', options);
      await addTargetToLocalDev(tree, 'frontend', 'backend', options);

      const updatedProject = JSON.parse(
        tree.read('apps/frontend/project.json', 'utf-8'),
      );

      expect(updatedProject.targets['dev'].dependsOn).toEqual([
        {
          projects: ['backend'],
          target: 'dev',
        },
      ]);
    });

    it('should handle target project with missing targets object', async () => {
      // Setup source project with dev target
      tree.write(
        'apps/frontend/project.json',
        JSON.stringify({
          name: 'frontend',
          root: 'apps/frontend',
          sourceRoot: 'apps/frontend/src',
          targets: {
            dev: {
              executor: '@nx/webpack:dev-server',
              options: {},
            },
          },
        }),
      );

      // Setup target project without targets
      tree.write(
        'apps/backend/project.json',
        JSON.stringify({
          name: 'backend',
          root: 'apps/backend',
          sourceRoot: 'apps/backend/src',
        }),
      );

      const originalProject = tree.read('apps/frontend/project.json', 'utf-8');

      await addTargetToLocalDev(tree, 'frontend', 'backend', options);

      const updatedProject = tree.read('apps/frontend/project.json', 'utf-8');
      expect(updatedProject).toBe(originalProject);
    });
  });
});
