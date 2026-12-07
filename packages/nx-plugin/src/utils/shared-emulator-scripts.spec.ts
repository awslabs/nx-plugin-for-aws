/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { spawnSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  addProjectConfiguration,
  generateFiles,
  type ProjectConfiguration,
  readJson,
  readProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { createTree } from '@nx/devkit/testing';
import ts from 'typescript';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import { declareDependencies } from './declared-dependencies.js';
import {
  addEmulateTarget,
  EMULATE_TARGET,
  emulateTargetBlocker,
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

/**
 * The vended scripts, rendered and compiled into a temporary directory so a
 * spec can import and run them. They import each other by relative path, so
 * they go to real files rather than through `importTypeScriptModule`'s `data:`
 * urls, and they sit under this package so `node_modules` resolves as it does
 * for the copy in a user's workspace.
 */
const compileVendedScripts = (): string => {
  const tree = createTree();
  generateFiles(
    tree,
    join(import.meta.dirname, 'files', 'common', 'scripts', 'src', 'emulator'),
    'rendered',
    { esm: true },
  );

  const directory = mkdtempSync(join(import.meta.dirname, '.tmp-emulator-'));
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({ type: 'module' }),
  );
  for (const child of tree.children('rendered')) {
    if (!child.endsWith('.ts')) continue;
    const source = tree.read(`rendered/${child}`, 'utf-8');
    if (source === null) {
      throw new Error(`Template did not produce rendered/${child}`);
    }
    writeFileSync(
      join(directory, child.replace(/\.ts$/, '.js')),
      ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext },
      }).outputText,
    );
  }
  return directory;
};

interface EnvironmentModule {
  readonly CLEARED: readonly string[];
  readonly CLEARED_PREFIXES: readonly string[];
  isCleared(name: string): boolean;
  clearAwsEnvironment(env: NodeJS.ProcessEnv): void;
  resolveNodeExtraCaCerts(
    port: number,
    cacheDir: string,
    baseEnv: NodeJS.ProcessEnv,
  ): string;
  resolveEnvironment(options: {
    port: number;
    cacheDir: string;
    baseEnv: NodeJS.ProcessEnv;
  }): {
    endpoint: string;
    region: string;
    caCertificate: Buffer;
    env: Record<string, string>;
  };
}

interface EmulatorLaunch {
  readonly binary: string;
  readonly logPath: string;
  readonly pid: number | undefined;
  readLog(): string;
  hasExited(): boolean;
  error(): Error | undefined;
}

interface EmulatorModule {
  readonly DEFAULT_EMULATOR_PORT: number;
  readonly DEFAULT_IDLE_TIMEOUT_SECONDS: number;
  readonly DEFAULT_STARTUP_TIMEOUT_SECONDS: number;
  positiveIntegerFromEnv(
    name: string,
    fallback: number,
    env?: NodeJS.ProcessEnv,
  ): number;
  childExitCode(code: number | null, signal: NodeJS.Signals | null): number;
  launchEmulator(options: {
    port: number;
    cacheDir: string;
    idleTimeoutSeconds: number;
  }): EmulatorLaunch;
  emulatorPaths(port: number): {
    directory: string;
    caCertificate: string;
    credentials: string;
    config: string;
  };
  startOrReuseEmulator(options: {
    port: number;
    cacheDir: string;
    startupTimeoutSeconds?: number;
    idleTimeoutSeconds?: number;
    probe?: (port: number) => Promise<boolean>;
    launch?: (options: {
      port: number;
      cacheDir: string;
      idleTimeoutSeconds: number;
    }) => EmulatorLaunch;
  }): Promise<{ started: boolean; logPath?: string }>;
}

/** The number the operating system gives a signal, which an exit code reports. */
const osSignalNumber = (signal: NodeJS.Signals): number => {
  const number = constants.signals[signal];
  if (number === undefined) {
    throw new Error(`${signal} is not a signal on this platform`);
  }
  return number;
};

/** The direct children of a process, read from the operating system. */
const childPids = (pid: number): number[] =>
  (
    spawnSync('ps', ['-o', 'pid=', '--ppid', String(pid)], {
      encoding: 'utf-8',
    }).stdout ?? ''
  )
    .split('\n')
    .map((line) => Number(line.trim()))
    .filter((child) => Number.isInteger(child) && child > 0);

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

    it('should preserve options a connection generator added, including an env entry', async () => {
      const project = addServeProject(tree);
      project.targets.serve.options.env = { PORT: '2022' };
      await addEmulateTarget(tree, { project }, declaration);
      // What a connection generator does to the target it finds.
      project.targets[EMULATE_TARGET].options.env.TABLE_NAME = 'my-table';
      project.targets[EMULATE_TARGET].options.cwd = '{workspaceRoot}';

      await addEmulateTarget(tree, { project }, declaration);

      expect(project.targets[EMULATE_TARGET].options.env).toEqual({
        PORT: '2022',
        TABLE_NAME: 'my-table',
      });
      // `serve` owns the keys it sets, so its own cwd comes back.
      expect(project.targets[EMULATE_TARGET].options.cwd).toBe('{projectRoot}');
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

  describe('emulateTargetBlocker', () => {
    const serve = (command: unknown) => ({
      executor: 'nx:run-commands',
      options: { commands: [command] },
    });

    it('should pass a serve target the wrapper can carry', () => {
      expect(
        emulateTargetBlocker(serve('tsx --watch src/x.ts')),
      ).toBeUndefined();
    });

    it('should block a missing serve target', () => {
      expect(emulateTargetBlocker(undefined)).toContain(
        'must run exactly one command',
      );
    });

    it('should block more than one command', () => {
      expect(
        emulateTargetBlocker({
          executor: 'nx:run-commands',
          options: { commands: ['tsx a.ts', 'tsx b.ts'] },
        }),
      ).toContain('must run exactly one command');
    });

    it('should block a command that needs a shell', () => {
      expect(
        emulateTargetBlocker(
          serve('NODE_OPTIONS=$NODE_OPTIONS tsx --watch src/x.ts'),
        ),
      ).toContain('no shell syntax');
    });

    it('should block a command that is not a string', () => {
      expect(emulateTargetBlocker(serve(42))).toContain('no shell syntax');
    });
  });

  describe('the vended scripts', () => {
    beforeEach(async () => {
      await sharedEmulatorScriptsGenerator(tree, declaration);
    });

    it('should bind the emulator to loopback and turn telemetry off', () => {
      const emulator = tree.read(`${EMULATOR_DIR}/emulator.ts`, 'utf-8');

      expect(emulator).toMatch(/'--bind',\s*'127\.0\.0\.1',/);
      expect(emulator).toMatch(/'--telemetry',\s*'off',/);
      expect(emulator).not.toContain('0.0.0.0');
    });

    it('should probe the health route over the loopback address', () => {
      const emulator = tree.read(`${EMULATOR_DIR}/emulator.ts`, 'utf-8');

      expect(emulator).toContain(`path: '/__admin/health'`);
      expect(emulator).not.toContain('localhost');
    });

    it('should never stop an emulator, whoever started it', () => {
      const emulator = tree.read(`${EMULATOR_DIR}/emulator.ts`, 'utf-8');
      const emulate = tree.read(`${EMULATOR_DIR}/emulate.ts`, 'utf-8');

      // The emulator is shared, so it shuts itself down on its idle timeout
      // rather than being killed under the other targets attached to it. The
      // only signal the script sends it is 0, which asks whether it is alive.
      expect(emulator).toContain(`'--idle-timeout',`);
      expect(emulator).not.toContain('SIGTERM');
      expect(emulator).not.toContain('SIGKILL');
      expect(emulate).not.toContain('emulator.stop');
    });

    it('should point the endpoint at the loopback address, not localhost', () => {
      const environment = tree.read(`${EMULATOR_DIR}/environment.ts`, 'utf-8');

      expect(environment).toContain('`https://127.0.0.1:${port}`');
      expect(environment).not.toContain('localhost');
    });

    it('should clear its own environment before it makes an AWS call', () => {
      const emulate = tree.read(`${EMULATOR_DIR}/emulate.ts`, 'utf-8');

      expect(emulate.indexOf('clearAwsEnvironment(process.env)')).toBeLessThan(
        emulate.indexOf('new AppConfigClient('),
      );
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

/**
 * The vended scripts, imported and run. The emulator's own files are read from
 * `~/.aws/emulator/<port>/`, so `HOME` points at a temporary directory for the
 * length of each case rather than the developer's own.
 */
describe('running the vended scripts', () => {
  let scriptsDir: string;
  let environment: EnvironmentModule;
  let emulator: EmulatorModule;
  let home: string;
  let cacheDir: string;
  let realHome: string | undefined;

  const PORT = 19297;

  beforeAll(async () => {
    scriptsDir = compileVendedScripts();
    environment = (await import(
      pathToFileURL(join(scriptsDir, 'environment.js')).href
    )) as EnvironmentModule;
    emulator = (await import(
      pathToFileURL(join(scriptsDir, 'emulator.js')).href
    )) as EmulatorModule;
  });

  afterAll(() => {
    rmSync(scriptsDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'emulator-home-'));
    cacheDir = join(home, 'cache');
    realHome = process.env.HOME;
    process.env.HOME = home;
    mkdirSync(emulator.emulatorPaths(PORT).directory, { recursive: true });
    writeFileSync(
      emulator.emulatorPaths(PORT).caCertificate,
      '-----EMULATOR CERTIFICATE-----\n',
    );
  });

  afterEach(() => {
    if (realHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = realHome;
    }
    rmSync(home, { recursive: true, force: true });
  });

  describe('resolveEnvironment', () => {
    /** A developer's shell on a machine that has real AWS credentials to hand. */
    const dirtyEnv = (): NodeJS.ProcessEnv => ({
      PATH: '/usr/bin',
      AWS_ACCESS_KEY_ID: 'AKIA-NOT-A-REAL-KEY',
      AWS_SECRET_ACCESS_KEY: 'fake-secret',
      AWS_SESSION_TOKEN: 'fake-token',
      AWS_PROFILE: 'my-dev-account',
      AWS_DEFAULT_PROFILE: 'my-dev-account',
      AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://169.254.170.2/creds',
      AWS_CONTAINER_AUTHORIZATION_TOKEN: 'fake-container-token',
      AWS_ENDPOINT_URL_DYNAMODB: 'https://example.invalid',
      LOCAL_DEV: 'true',
      AWS_REGION: 'eu-west-2',
    });

    it('should drop every variable that would reach a real account', () => {
      const { env } = environment.resolveEnvironment({
        port: PORT,
        cacheDir,
        baseEnv: dirtyEnv(),
      });

      for (const name of [
        'AWS_ACCESS_KEY_ID',
        'AWS_SECRET_ACCESS_KEY',
        'AWS_SESSION_TOKEN',
        'AWS_PROFILE',
        'AWS_DEFAULT_PROFILE',
        'AWS_CONTAINER_CREDENTIALS_FULL_URI',
        'AWS_CONTAINER_AUTHORIZATION_TOKEN',
        'AWS_ENDPOINT_URL_DYNAMODB',
        'LOCAL_DEV',
      ]) {
        expect(env).not.toHaveProperty(name);
      }
      expect(env.PATH).toBe('/usr/bin');
    });

    it('should point the child at the emulator', () => {
      const paths = emulator.emulatorPaths(PORT);

      const { endpoint, region, caCertificate, env } =
        environment.resolveEnvironment({
          port: PORT,
          cacheDir,
          baseEnv: dirtyEnv(),
        });

      expect(endpoint).toBe(`https://127.0.0.1:${PORT}`);
      expect(region).toBe('eu-west-2');
      expect(caCertificate.toString()).toBe('-----EMULATOR CERTIFICATE-----\n');
      expect(env).toMatchObject({
        AWS_ENDPOINT_URL: `https://127.0.0.1:${PORT}`,
        AWS_SHARED_CREDENTIALS_FILE: paths.credentials,
        AWS_CONFIG_FILE: paths.config,
        AWS_CA_BUNDLE: paths.caCertificate,
        NODE_EXTRA_CA_CERTS: paths.caCertificate,
        AWS_EC2_METADATA_DISABLED: 'true',
        AWS_DISABLE_HOST_PREFIX_INJECTION: 'true',
        AWS_REGION: 'eu-west-2',
        AWS_DEFAULT_REGION: 'eu-west-2',
      });
    });

    it('should fall back to us-east-1 when the shell names no Region', () => {
      const { region } = environment.resolveEnvironment({
        port: PORT,
        cacheDir,
        baseEnv: { PATH: '/usr/bin' },
      });

      expect(region).toBe('us-east-1');
    });
  });

  describe('clearAwsEnvironment', () => {
    it('should clear the same variables from this process as from the child', () => {
      const env: NodeJS.ProcessEnv = {
        PATH: '/usr/bin',
        AWS_ACCESS_KEY_ID: 'AKIA-NOT-A-REAL-KEY',
        AWS_PROFILE: 'my-dev-account',
        AWS_ENDPOINT_URL_S3: 'https://example.invalid',
        AWS_REGION: 'eu-west-2',
      };

      environment.clearAwsEnvironment(env);

      expect(env).toEqual({ PATH: '/usr/bin', AWS_REGION: 'eu-west-2' });
    });

    it('should clear every AWS_ENDPOINT_URL_<SERVICE>, which outranks the generic one', () => {
      expect(environment.isCleared('AWS_ENDPOINT_URL_DYNAMODB')).toBe(true);
      expect(environment.isCleared('AWS_ENDPOINT_URL')).toBe(false);
    });
  });

  describe('resolveNodeExtraCaCerts', () => {
    const userCertsPath = (): string => join(home, 'user-certs.pem');
    const bundlePath = (): string => join(cacheDir, `ca-bundle-${PORT}.pem`);

    it("should use the emulator's certificate alone when the user set none", () => {
      expect(environment.resolveNodeExtraCaCerts(PORT, cacheDir, {})).toBe(
        emulator.emulatorPaths(PORT).caCertificate,
      );
    });

    it('should concatenate the certificates the user already trusts', () => {
      writeFileSync(userCertsPath(), '-----USER CERTIFICATE-----');

      const resolved = environment.resolveNodeExtraCaCerts(PORT, cacheDir, {
        NODE_EXTRA_CA_CERTS: userCertsPath(),
      });

      expect(resolved).toBe(bundlePath());
      expect(readFileSync(resolved, 'utf-8')).toBe(
        '-----USER CERTIFICATE-----\n-----EMULATOR CERTIFICATE-----\n',
      );
    });

    it('should write the bundle readable only by its owner', () => {
      writeFileSync(userCertsPath(), '-----USER CERTIFICATE-----\n');

      const resolved = environment.resolveNodeExtraCaCerts(PORT, cacheDir, {
        NODE_EXTRA_CA_CERTS: userCertsPath(),
      });

      expect(statSync(resolved).mode & 0o777).toBe(0o600);
    });

    it('should replace a symlink left at the bundle path rather than follow it', () => {
      writeFileSync(userCertsPath(), '-----USER CERTIFICATE-----\n');
      const target = join(home, 'somebody-elses-file.pem');
      writeFileSync(target, 'UNTOUCHED\n');
      mkdirSync(cacheDir, { recursive: true });
      symlinkSync(target, bundlePath());

      environment.resolveNodeExtraCaCerts(PORT, cacheDir, {
        NODE_EXTRA_CA_CERTS: userCertsPath(),
      });

      expect(lstatSync(bundlePath()).isSymbolicLink()).toBe(false);
      expect(readFileSync(target, 'utf-8')).toBe('UNTOUCHED\n');
    });

    it("should keep the user's certificates when a child re-enters the script", () => {
      writeFileSync(userCertsPath(), '-----USER CERTIFICATE-----\n');
      const first = environment.resolveNodeExtraCaCerts(PORT, cacheDir, {
        NODE_EXTRA_CA_CERTS: userCertsPath(),
      });

      // The child runs with NODE_EXTRA_CA_CERTS pointing at the bundle, so a
      // script it runs in turn has to recover the file the user set.
      const second = environment.resolveNodeExtraCaCerts(PORT, cacheDir, {
        NODE_EXTRA_CA_CERTS: first,
      });

      expect(second).toBe(bundlePath());
      expect(readFileSync(second, 'utf-8')).toBe(
        '-----USER CERTIFICATE-----\n-----EMULATOR CERTIFICATE-----\n',
      );
    });

    it('should ignore a NODE_EXTRA_CA_CERTS pointing at a file that is gone', () => {
      expect(
        environment.resolveNodeExtraCaCerts(PORT, cacheDir, {
          NODE_EXTRA_CA_CERTS: join(home, 'missing.pem'),
        }),
      ).toBe(emulator.emulatorPaths(PORT).caCertificate);
    });
  });

  describe('positiveIntegerFromEnv', () => {
    it('should fall back when the variable is unset', () => {
      expect(
        emulator.positiveIntegerFromEnv('AWS_EMULATOR_PORT', 9297, {}),
      ).toBe(9297);
    });

    it('should read a positive integer', () => {
      expect(
        emulator.positiveIntegerFromEnv('AWS_EMULATOR_PORT', 9297, {
          AWS_EMULATOR_PORT: '19297',
        }),
      ).toBe(19297);
    });

    for (const value of ['nine', '0', '-1', '92.97', '']) {
      it(`should reject '${value}' naming the variable`, () => {
        if (value === '') {
          expect(
            emulator.positiveIntegerFromEnv('AWS_EMULATOR_PORT', 9297, {
              AWS_EMULATOR_PORT: value,
            }),
          ).toBe(9297);
          return;
        }
        expect(() =>
          emulator.positiveIntegerFromEnv('AWS_EMULATOR_PORT', 9297, {
            AWS_EMULATOR_PORT: value,
          }),
        ).toThrow('AWS_EMULATOR_PORT must be a positive integer');
      });
    }
  });

  describe('childExitCode', () => {
    it('should report the code the child exited with', () => {
      expect(emulator.childExitCode(0, null)).toBe(0);
      expect(emulator.childExitCode(3, null)).toBe(3);
    });

    it('should fail the target for a child killed by a signal', () => {
      expect(emulator.childExitCode(null, 'SIGSEGV')).toBe(
        128 + osSignalNumber('SIGSEGV'),
      );
      expect(emulator.childExitCode(null, 'SIGKILL')).toBe(
        128 + osSignalNumber('SIGKILL'),
      );
    });

    it('should fail the target when neither a code nor a signal is given', () => {
      expect(emulator.childExitCode(null, null)).toBe(1);
    });
  });

  describe('launchEmulator', () => {
    let realBinary: string | undefined;

    beforeEach(() => {
      realBinary = process.env.AWS_EMULATOR_BINARY;
    });

    afterEach(() => {
      if (realBinary === undefined) {
        delete process.env.AWS_EMULATOR_BINARY;
      } else {
        process.env.AWS_EMULATOR_BINARY = realBinary;
      }
    });

    /** Waits for the launched process to be gone, so nothing is left running. */
    const waitForExit = async (launch: EmulatorLaunch): Promise<void> => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (launch.hasExited()) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('the launched process did not exit');
    };

    it('should pass the emulator its flags and collect its output', async () => {
      // `echo` stands in for the emulator: it prints the argv it was given,
      // which is what the log file should hold.
      process.env.AWS_EMULATOR_BINARY = '/bin/echo';

      const launch = emulator.launchEmulator({
        port: PORT,
        cacheDir,
        idleTimeoutSeconds: 60,
      });

      expect(launch.error()).toBeUndefined();
      expect(launch.pid).toBeGreaterThan(0);
      await waitForExit(launch);
      expect(launch.readLog()).toBe(
        `--telemetry off --bind 127.0.0.1 --port ${PORT} --idle-timeout 60`,
      );
    });

    it('should start the emulator outside this process tree', async () => {
      process.env.AWS_EMULATOR_BINARY = '/bin/echo';

      const launch = emulator.launchEmulator({
        port: PORT,
        cacheDir,
        idleTimeoutSeconds: 60,
      });

      // `nx run-commands` stops a target by killing its command and every
      // descendant of it, so the emulator must not be one.
      expect(launch.pid).not.toBe(process.pid);
      expect(childPids(process.pid)).not.toContain(launch.pid);
      await waitForExit(launch);
    });

    it('should report a binary that is not there', () => {
      process.env.AWS_EMULATOR_BINARY = join(home, 'no-such-emulator');

      const launch = emulator.launchEmulator({
        port: PORT,
        cacheDir,
        idleTimeoutSeconds: 60,
      });

      expect((launch.error() as NodeJS.ErrnoException | undefined)?.code).toBe(
        'ENOENT',
      );
      expect(launch.hasExited()).toBe(true);
    });
  });

  describe('startOrReuseEmulator', () => {
    /** A launch that never happened, for the cases that must not start one. */
    const refuseLaunch = () => {
      throw new Error('started an emulator when one was already running');
    };

    const fakeLaunch = (
      state: Partial<EmulatorLaunch> & { log?: string } = {},
    ) => {
      const calls: { port: number; idleTimeoutSeconds: number }[] = [];
      const launch = (options: {
        port: number;
        cacheDir: string;
        idleTimeoutSeconds: number;
      }): EmulatorLaunch => {
        calls.push({
          port: options.port,
          idleTimeoutSeconds: options.idleTimeoutSeconds,
        });
        return {
          binary: 'aws-emulator',
          logPath: '/tmp/emulator.log',
          pid: 4242,
          readLog: () => state.log ?? '',
          hasExited: state.hasExited ?? (() => false),
          error: state.error ?? (() => undefined),
        };
      };
      return { launch, calls };
    };

    /** A probe that answers the given sequence, then repeats its last answer. */
    const probeSequence = (answers: boolean[]) => {
      const calls: number[] = [];
      const probe = async (port: number): Promise<boolean> => {
        calls.push(port);
        return answers[Math.min(calls.length - 1, answers.length - 1)];
      };
      return { probe, calls };
    };

    it('should attach to an emulator already answering, and start nothing', async () => {
      const { probe, calls } = probeSequence([true]);

      const running = await emulator.startOrReuseEmulator({
        port: PORT,
        cacheDir,
        probe,
        launch: refuseLaunch as never,
      });

      expect(running).toEqual({ started: false });
      expect(calls).toEqual([PORT]);
    });

    it('should start one with an idle timeout when none answers', async () => {
      const { probe } = probeSequence([false, true]);
      const { launch, calls } = fakeLaunch();

      const running = await emulator.startOrReuseEmulator({
        port: PORT,
        cacheDir,
        idleTimeoutSeconds: 60,
        probe,
        launch,
      });

      expect(running.started).toBe(true);
      expect(calls).toEqual([{ port: PORT, idleTimeoutSeconds: 60 }]);
    });

    it('should reuse the winner of a start race rather than fail', async () => {
      // Two targets probe, both miss, both start one: the loser's emulator
      // exits with the port already in use, and the winner's is healthy.
      const { probe } = probeSequence([false, false, true]);
      const { launch } = fakeLaunch({
        hasExited: () => true,
        log: 'server I/O error: Address already in use',
      });

      const running = await emulator.startOrReuseEmulator({
        port: PORT,
        cacheDir,
        probe,
        launch,
      });

      expect(running).toEqual({ started: false });
    });

    it('should not claim an emulator its own child did not start', async () => {
      // The winner became healthy before this target's next poll, so the
      // emulator answering is not the one this process launched.
      const { probe } = probeSequence([false, true]);
      const { launch } = fakeLaunch({ hasExited: () => true });

      const running = await emulator.startOrReuseEmulator({
        port: PORT,
        cacheDir,
        probe,
        launch,
      });

      expect(running).toEqual({ started: false });
    });

    it("should report the emulator's own output when it exits and nothing is healthy", async () => {
      const { probe } = probeSequence([false]);
      const { launch } = fakeLaunch({
        hasExited: () => true,
        log: 'error: could not read ~/.aws/emulator',
      });

      await expect(
        emulator.startOrReuseEmulator({ port: PORT, cacheDir, probe, launch }),
      ).rejects.toThrow('could not read ~/.aws/emulator');
    });

    it('should explain how to install the emulator when the binary is missing', async () => {
      const { probe } = probeSequence([false]);
      const enoent = Object.assign(new Error('spawn ENOENT'), {
        code: 'ENOENT',
      });
      const { launch } = fakeLaunch({ error: () => enoent });

      await expect(
        emulator.startOrReuseEmulator({ port: PORT, cacheDir, probe, launch }),
      ).rejects.toThrow('aws-emulator was not found on your PATH');
    });

    it('should give up after the startup timeout and leave the emulator alone', async () => {
      const { probe } = probeSequence([false]);
      const { launch } = fakeLaunch();

      await expect(
        emulator.startOrReuseEmulator({
          port: PORT,
          cacheDir,
          startupTimeoutSeconds: 0.001,
          probe,
          launch,
        }),
      ).rejects.toThrow('AWS_EMULATOR_STARTUP_TIMEOUT');
    });
  });
});
