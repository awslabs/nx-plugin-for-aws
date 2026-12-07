/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  addProjectConfiguration,
  type ProjectConfiguration,
  readJson,
  readProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { beforeEach, describe, expect, it } from 'vitest';
import { declareDependencies } from './declared-dependencies.js';
import {
  addEmulateTarget,
  EMULATE_TARGET,
  SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
  sharedEmulatorScriptsGenerator,
} from './shared-emulator-scripts.js';
import { createTreeUsingTsSolutionSetup, snapshotTreeDir } from './test.js';

const declaration = declareDependencies()({
  ts: [...SHARED_EMULATOR_SCRIPTS_DEPENDENCIES],
});

const EMULATOR_DIR = 'packages/common/scripts/src/emulator';

const SCRIPTS = [
  'emulate.ts',
  'emulator.ts',
  'environment.ts',
  'runtime-config.ts',
  'contributors.ts',
  'contributors/README.md',
];

/** A project whose serve target looks like one a service generator writes. */
const addServeProject = (
  tree: Tree,
  overrides: Partial<ProjectConfiguration> = {},
): ProjectConfiguration => {
  const project: ProjectConfiguration = {
    name: '@proj/api',
    root: 'packages/api',
    targets: {
      serve: {
        executor: 'nx:run-commands',
        continuous: true,
        options: {
          commands: ['tsx --watch src/local-server.ts'],
          cwd: '{projectRoot}',
        },
      },
    },
    ...overrides,
  };
  addProjectConfiguration(tree, project.name, project);
  return project;
};

describe('shared emulator scripts', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
    tree.write(
      'package.json',
      JSON.stringify({
        name: '@proj/source',
        version: '0.0.0',
        license: 'MIT',
        type: 'module',
      }),
    );
  });

  describe('sharedEmulatorScriptsGenerator', () => {
    it('should vend the emulator scripts into the shared scripts package', async () => {
      await sharedEmulatorScriptsGenerator(tree, declaration);

      expect(tree.exists('packages/common/scripts/project.json')).toBe(true);
      for (const script of SCRIPTS) {
        expect(tree.exists(`${EMULATOR_DIR}/${script}`)).toBe(true);
      }
    });

    it('should add the AppConfig client to the scripts package and tsx to the root', async () => {
      await sharedEmulatorScriptsGenerator(tree, declaration);

      expect(
        readJson(tree, 'packages/common/scripts/package.json').dependencies,
      ).toHaveProperty('@aws-sdk/client-appconfig');
      expect(readJson(tree, 'package.json').devDependencies).toHaveProperty(
        'tsx',
      );
    });

    it('should resolve relative imports with an extension in an ESM workspace', async () => {
      await sharedEmulatorScriptsGenerator(tree, declaration);

      expect(tree.read(`${EMULATOR_DIR}/environment.ts`, 'utf-8')).toContain(
        `from './emulator.js'`,
      );
    });

    it('should resolve relative imports without an extension in a CommonJS workspace', async () => {
      tree.write(
        'package.json',
        JSON.stringify({ name: '@proj/source', type: 'commonjs' }),
      );

      await sharedEmulatorScriptsGenerator(tree, declaration);

      const environment = tree.read(`${EMULATOR_DIR}/environment.ts`, 'utf-8');
      expect(environment).toContain(`from './emulator'`);
      expect(environment).not.toContain(`from './emulator.js'`);
      expect(tree.read(`${EMULATOR_DIR}/emulate.ts`, 'utf-8')).toContain(
        'const scriptDir = __dirname;',
      );
    });

    it('should leave a customised script alone when re-run', async () => {
      await sharedEmulatorScriptsGenerator(tree, declaration);
      tree.write(`${EMULATOR_DIR}/emulator.ts`, '// MY EMULATOR\n');

      await sharedEmulatorScriptsGenerator(tree, declaration);

      expect(tree.read(`${EMULATOR_DIR}/emulator.ts`, 'utf-8')).toBe(
        '// MY EMULATOR\n',
      );
    });
  });

  describe('addEmulateTarget', () => {
    it("should run the project's serve command through the emulator script", async () => {
      const project = addServeProject(tree);

      await addEmulateTarget(tree, { project }, declaration);

      expect(project.targets[EMULATE_TARGET]).toEqual({
        executor: 'nx:run-commands',
        continuous: true,
        options: {
          commands: [
            'tsx ../common/scripts/src/emulator/emulate.ts tsx --watch src/local-server.ts',
          ],
          cwd: '{projectRoot}',
        },
      });
    });

    it('should keep the env the serve target sets', async () => {
      const project = addServeProject(tree);
      project.targets.serve.options.env = { PORT: '2022' };

      await addEmulateTarget(tree, { project }, declaration);

      expect(project.targets[EMULATE_TARGET].options.env).toEqual({
        PORT: '2022',
      });
    });

    it('should never set LOCAL_DEV, which is what distinguishes it from dev', async () => {
      const project = addServeProject(tree);

      await addEmulateTarget(tree, { project }, declaration);

      expect(
        project.targets[EMULATE_TARGET].options.env ?? {},
      ).not.toHaveProperty('LOCAL_DEV');
    });

    it('should preserve a dependsOn a connection generator added', async () => {
      const project = addServeProject(tree);
      await addEmulateTarget(tree, { project }, declaration);
      project.targets[EMULATE_TARGET].dependsOn = [
        { projects: ['@proj/my-table'], target: EMULATE_TARGET },
      ];

      await addEmulateTarget(tree, { project }, declaration);

      expect(project.targets[EMULATE_TARGET].dependsOn).toEqual([
        { projects: ['@proj/my-table'], target: EMULATE_TARGET },
      ]);
    });

    it('should be idempotent when re-run', async () => {
      const project = addServeProject(tree);

      await addEmulateTarget(tree, { project }, declaration);
      const first = JSON.parse(JSON.stringify(project.targets));
      await addEmulateTarget(tree, { project }, declaration);

      expect(JSON.parse(JSON.stringify(project.targets))).toEqual(first);
    });

    it('should vend the scripts the target runs', async () => {
      const project = addServeProject(tree);

      await addEmulateTarget(tree, { project }, declaration);

      expect(tree.exists(`${EMULATOR_DIR}/emulate.ts`)).toBe(true);
    });

    it('should reach the scripts from a project nested deeper in the tree', async () => {
      const project = addServeProject(tree, {
        name: '@proj/deep',
        root: 'apps/nested/deep',
      });

      await addEmulateTarget(tree, { project }, declaration);

      expect(project.targets[EMULATE_TARGET].options.commands[0]).toBe(
        'tsx ../../../packages/common/scripts/src/emulator/emulate.ts tsx --watch src/local-server.ts',
      );
    });

    it('should refuse a serve target that runs more than one command', async () => {
      const project = addServeProject(tree);
      project.targets.serve.options.commands = ['tsx a.ts', 'tsx b.ts'];

      await expect(
        addEmulateTarget(tree, { project }, declaration),
      ).rejects.toThrow('must run exactly one command');
    });

    it('should refuse a serve command carrying shell syntax', async () => {
      const project = addServeProject(tree);
      project.targets.serve.options.commands = [
        'tsx src/local-server.ts && echo done',
      ];

      await expect(
        addEmulateTarget(tree, { project }, declaration),
      ).rejects.toThrow('no shell syntax');
    });

    it('should refuse a project with no serve target', async () => {
      const project = addServeProject(tree);
      delete project.targets.serve;

      await expect(
        addEmulateTarget(tree, { project }, declaration),
      ).rejects.toThrow("its 'serve' target must run exactly one command");
    });
  });

  describe('the vended scripts', () => {
    beforeEach(async () => {
      await sharedEmulatorScriptsGenerator(tree, declaration);
    });

    it('should bind the emulator to loopback and turn telemetry off', () => {
      const emulator = tree.read(`${EMULATOR_DIR}/emulator.ts`, 'utf-8');

      expect(emulator).toContain(`'--bind',\n        '127.0.0.1',`);
      expect(emulator).toContain(`'--telemetry',\n        'off',`);
      expect(emulator).not.toContain('0.0.0.0');
    });

    it('should probe the health route over the loopback address', () => {
      const emulator = tree.read(`${EMULATOR_DIR}/emulator.ts`, 'utf-8');

      expect(emulator).toContain(`path: '/__admin/health'`);
      expect(emulator).not.toContain('localhost');
    });

    it('should stop only an emulator it started', () => {
      const emulator = tree.read(`${EMULATOR_DIR}/emulator.ts`, 'utf-8');

      expect(emulator).toContain('return { started: false, stop: () => {} }');
      expect(emulator).toContain(
        `return { started: true, stop: () => child.kill('SIGTERM') }`,
      );
    });

    it('should clear LOCAL_DEV and every real-credential variable', () => {
      const environment = tree.read(`${EMULATOR_DIR}/environment.ts`, 'utf-8');

      for (const name of [
        'LOCAL_DEV',
        'AWS_PROFILE',
        'AWS_DEFAULT_PROFILE',
        'AWS_ACCESS_KEY_ID',
        'AWS_SECRET_ACCESS_KEY',
        'AWS_SESSION_TOKEN',
      ]) {
        expect(environment).toContain(`'${name}'`);
      }
    });

    it('should point the endpoint at the loopback address, not localhost', () => {
      const environment = tree.read(`${EMULATOR_DIR}/environment.ts`, 'utf-8');

      expect(environment).toContain('`https://127.0.0.1:${port}`');
      expect(environment).not.toContain('localhost');
    });

    it('should keep a NODE_EXTRA_CA_CERTS the user already set by concatenating', () => {
      const environment = tree.read(`${EMULATOR_DIR}/environment.ts`, 'utf-8');

      expect(environment).toContain(
        'const existing = baseEnv.NODE_EXTRA_CA_CERTS',
      );
      expect(environment).toContain('userCerts');
      expect(environment).toContain('writeFileSync(');
      expect(environment).toContain('env.AWS_EC2_METADATA_DISABLED');
    });

    it('should create the AppConfig resources the generated code reads by name', () => {
      const runtimeConfig = tree.read(
        `${EMULATOR_DIR}/runtime-config.ts`,
        'utf-8',
      );

      expect(runtimeConfig).toContain(`ENVIRONMENT_NAME = 'default'`);
      expect(runtimeConfig).toContain(
        `DEPLOYMENT_STRATEGY_ID = 'AppConfig.AllAtOnce'`,
      );
      expect(runtimeConfig).toContain('CreateApplicationCommand');
      expect(runtimeConfig).toContain('CreateConfigurationProfileCommand');
      expect(runtimeConfig).toContain(
        'CreateHostedConfigurationVersionCommand',
      );
      expect(runtimeConfig).toContain('StartDeploymentCommand');
    });

    it('should hand the application id to the serve command as RUNTIME_CONFIG_APP_ID', () => {
      const emulate = tree.read(`${EMULATOR_DIR}/emulate.ts`, 'utf-8');

      expect(emulate).toContain('RUNTIME_CONFIG_APP_ID: applicationId');
    });

    it('should load the contributor hook before publishing the runtime config', () => {
      const emulate = tree.read(`${EMULATOR_DIR}/emulate.ts`, 'utf-8');

      expect(emulate.indexOf('loadContributors(')).toBeLessThan(
        emulate.indexOf('publishRuntimeConfig({'),
      );
    });

    it('should match the vended scripts', () => {
      snapshotTreeDir(tree, EMULATOR_DIR);
    });
  });

  it('should register the scripts project in the workspace', async () => {
    await sharedEmulatorScriptsGenerator(tree, declaration);

    expect(readProjectConfiguration(tree, '@proj/common-scripts').root).toBe(
      'packages/common/scripts',
    );
  });
});
