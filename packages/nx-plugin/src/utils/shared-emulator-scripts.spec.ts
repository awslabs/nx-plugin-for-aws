/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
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
  updateJson,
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
import { TS_VERSIONS } from './versions.js';

const declaration = declareDependencies()({
  ts: [...SHARED_EMULATOR_SCRIPTS_DEPENDENCIES],
});

const EMULATOR_DIR = 'packages/common/scripts/src/emulator';

const SCRIPTS = [
  'emulate.ts',
  'emulator.ts',
  'emulator-launcher.cjs',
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
 *
 * `runtime-config.ts` is the one that cannot be imported as it stands:
 * `@aws-sdk/client-appconfig` is vended to a user's workspace and is not a
 * dependency of this repo. Its import is rewritten to a stub beside it that
 * records each command, so `publishRuntimeConfig` runs against the fake service
 * below. Nothing else about the module changes.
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
  writeFileSync(join(directory, 'appconfig-stub.js'), APPCONFIG_STUB);
  for (const child of tree.children('rendered')) {
    if (!child.endsWith('.ts') && !child.endsWith('.cjs')) continue;
    const source = tree.read(`rendered/${child}`, 'utf-8');
    if (source === null) {
      throw new Error(`Template did not produce rendered/${child}`);
    }
    // The launcher is vended as JavaScript, so it is copied rather than compiled.
    if (child.endsWith('.cjs')) {
      writeFileSync(join(directory, child), source);
      continue;
    }
    writeFileSync(
      join(directory, child.replace(/\.ts$/, '.js')),
      ts
        .transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext },
        })
        .outputText.replace(
          /from ['"]@aws-sdk\/client-appconfig['"]/g,
          `from './appconfig-stub.js'`,
        ),
    );
  }
  return directory;
};

/** Every AppConfig command the vended script sends, as a recognisable object. */
const APPCONFIG_STUB = `
const command = (kind) =>
  class {
    constructor(input) {
      this.kind = kind;
      this.input = input ?? {};
    }
  };

export const CreateApplicationCommand = command('CreateApplication');
export const CreateConfigurationProfileCommand = command('CreateConfigurationProfile');
export const CreateEnvironmentCommand = command('CreateEnvironment');
export const CreateHostedConfigurationVersionCommand = command('CreateHostedConfigurationVersion');
export const GetHostedConfigurationVersionCommand = command('GetHostedConfigurationVersion');
export const ListApplicationsCommand = command('ListApplications');
export const ListConfigurationProfilesCommand = command('ListConfigurationProfiles');
export const ListDeploymentsCommand = command('ListDeployments');
export const ListEnvironmentsCommand = command('ListEnvironments');
export const ListHostedConfigurationVersionsCommand = command('ListHostedConfigurationVersions');
export const StartDeploymentCommand = command('StartDeployment');
`;

interface EnvironmentModule {
  readonly CLEARED: readonly string[];
  readonly CLEARED_PREFIXES: readonly string[];
  isCleared(name: string): boolean;
  clearAwsEnvironment(env: NodeJS.ProcessEnv): void;
  adoptEmulatorEnvironment(
    resolved: { region: string; env: Record<string, string> },
    env: NodeJS.ProcessEnv,
  ): void;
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

/**
 * The parent of a process, read from the operating system. `ps -o ppid= -p` is
 * the portable spelling — the `--ppid` selector is GNU-only — and a failure is
 * raised rather than returned, so a test cannot pass because `ps` did not run.
 */
const parentPidOf = (pid: number): number => {
  const result = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], {
    encoding: 'utf-8',
  });
  if (result.status !== 0) {
    throw new Error(
      `ps could not read the parent of ${pid}: status ${String(result.status)}, ${(result.stderr ?? '').trim()}`,
    );
  }
  const parent = Number((result.stdout ?? '').trim());
  if (!Number.isInteger(parent)) {
    throw new Error(`ps gave no parent for ${pid}: '${result.stdout}'`);
  }
  return parent;
};

interface ContributorsModule {
  loadContributors(
    directory: string,
  ): Promise<{ name: string; contribute(context: unknown): unknown }[]>;
}

interface RuntimeConfigModule {
  publishRuntimeConfig(options: {
    client: unknown;
    applicationName: string;
    namespaces: Record<string, Record<string, unknown>>;
  }): Promise<string>;
}

interface FakeCommand {
  readonly kind: string;
  readonly input: Record<string, string | number | Uint8Array | undefined>;
}

/**
 * Enough of AppConfig to run `publishRuntimeConfig` against: named resources,
 * hosted versions, and one deployment per profile that refuses a second while
 * it is still in flight, which is the behaviour the skip decision turns on.
 *
 * `ListDeployments` and `ListHostedConfigurationVersions` both page, as the
 * service does, honouring `MaxResults` and `NextToken`. One page of deployments
 * holds every namespace in the environment, so `deploymentsPerPage` is what puts
 * a namespace's newest deployment out of reach of a single call;
 * `hostedVersionsPerPage` does the same for a profile's newest version. Both
 * page oldest first, which is the ordering that hides the newest entry.
 */
const fakeAppConfig = ({
  deploymentsPerPage = 50,
  hostedVersionsPerPage = 50,
} = {}) => {
  const applications = new Map<string, string>();
  const environments = new Map<string, string>();
  const profiles = new Map<string, string>();
  const versions: { profileId: string; number: number; content: string }[] = [];
  const deployments: {
    number: number;
    profileName: string;
    version: string;
    state: string;
  }[] = [];
  const sent: FakeCommand[] = [];
  let nextId = 1;
  const id = (prefix: string) => `${prefix}${nextId++}`;

  const inFlight = (profileName: string) =>
    deployments.find(
      (deployment) =>
        deployment.profileName === profileName &&
        ['DEPLOYING', 'BAKING', 'VALIDATING'].includes(deployment.state),
    );

  const client = {
    send: async (command: FakeCommand) => {
      sent.push(command);
      const input = command.input as Record<string, never>;
      switch (command.kind) {
        case 'ListApplications':
          return {
            Items: [...applications].map(([Name, Id]) => ({ Name, Id })),
          };
        case 'CreateApplication': {
          const name = input.Name as unknown as string;
          if (applications.has(name)) {
            throw Object.assign(new Error('already exists'), {
              name: 'ConflictException',
            });
          }
          const applicationId = id('app-');
          applications.set(name, applicationId);
          return { Id: applicationId };
        }
        case 'ListEnvironments':
          return {
            Items: [...environments].map(([Name, Id]) => ({ Name, Id })),
          };
        case 'CreateEnvironment': {
          const environmentId = id('env-');
          environments.set(input.Name as unknown as string, environmentId);
          return { Id: environmentId };
        }
        case 'ListConfigurationProfiles':
          return { Items: [...profiles].map(([Name, Id]) => ({ Name, Id })) };
        case 'CreateConfigurationProfile': {
          const profileId = id('profile-');
          profiles.set(input.Name as unknown as string, profileId);
          return { Id: profileId };
        }
        case 'ListHostedConfigurationVersions': {
          const all = versions.filter(
            (version) =>
              version.profileId ===
              (input.ConfigurationProfileId as unknown as string),
          );
          const from = Number((input.NextToken as unknown as string) ?? 0);
          const size = Number(
            (input.MaxResults as unknown as number) ?? hostedVersionsPerPage,
          );
          const page = all.slice(from, from + size);
          const next = from + page.length;
          return {
            Items: page.map((version) => ({ VersionNumber: version.number })),
            NextToken: next < all.length ? String(next) : undefined,
          };
        }
        case 'GetHostedConfigurationVersion': {
          const found = versions.find(
            (version) =>
              version.profileId ===
                (input.ConfigurationProfileId as unknown as string) &&
              version.number === (input.VersionNumber as unknown as number),
          );
          return {
            Content: found
              ? new TextEncoder().encode(found.content)
              : undefined,
          };
        }
        case 'CreateHostedConfigurationVersion': {
          const profileId = input.ConfigurationProfileId as unknown as string;
          const number =
            versions.filter((version) => version.profileId === profileId)
              .length + 1;
          versions.push({
            profileId,
            number,
            content: new TextDecoder().decode(
              input.Content as unknown as Uint8Array,
            ),
          });
          return { VersionNumber: number };
        }
        case 'ListDeployments': {
          // AppConfig returns a page at a time, newest deployment last. The
          // token is the index the next page starts at.
          const from = Number((input.NextToken as unknown as string) ?? 0);
          const size = Number(
            (input.MaxResults as unknown as number) ?? deploymentsPerPage,
          );
          const page = deployments.slice(from, from + size);
          const next = from + page.length;
          return {
            Items: page.map((deployment) => ({
              DeploymentNumber: deployment.number,
              ConfigurationName: deployment.profileName,
              ConfigurationVersion: deployment.version,
              State: deployment.state,
            })),
            NextToken: next < deployments.length ? String(next) : undefined,
          };
        }
        case 'StartDeployment': {
          const profileId = input.ConfigurationProfileId as unknown as string;
          const profileName = [...profiles].find(
            ([, value]) => value === profileId,
          )?.[0];
          if (!profileName) {
            throw new Error(`no such profile ${profileId}`);
          }
          if (inFlight(profileName)) {
            throw Object.assign(new Error('deployment already in progress'), {
              name: 'ConflictException',
            });
          }
          deployments.push({
            number: deployments.length + 1,
            profileName,
            version: input.ConfigurationVersion as unknown as string,
            state: 'BAKING',
          });
          return {};
        }
        default:
          throw new Error(`the fake AppConfig has no ${command.kind}`);
      }
    },
  };

  return {
    client,
    sent,
    /** What the emulator would be serving for this namespace. */
    deployedVersion: (namespace: string): string | undefined =>
      [...deployments]
        .reverse()
        .find((deployment) => deployment.profileName === namespace)?.version,
    deploymentCount: (namespace: string): number =>
      deployments.filter((deployment) => deployment.profileName === namespace)
        .length,
    hostedVersionCount: (): number => versions.length,
    /** Every deployment finishes baking, as one does after a minute or so. */
    finishDeployments: (): void => {
      for (const deployment of deployments) {
        deployment.state = 'COMPLETE';
      }
    },
  };
};

/**
 * The fake, with `ListDeployments` answering the way a pager that never ends
 * would: a page and a `NextToken`, for ever. The counterparty is the emulator on
 * this machine rather than AppConfig, so this is the shape a target has to fail
 * on instead of spinning before it starts anything.
 *
 * `token` names the token for each page in turn, so a caller chooses between a
 * token that repeats and an endless run of fresh ones.
 */
const withEndlessDeploymentPages = (
  appConfig: ReturnType<typeof fakeAppConfig>,
  token: (page: number) => string,
) => {
  let pages = 0;
  return {
    send: async (command: FakeCommand) => {
      if (command.kind !== 'ListDeployments') {
        return appConfig.client.send(command);
      }
      appConfig.sent.push(command);
      pages += 1;
      return { Items: [], NextToken: token(pages) };
    },
  };
};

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

/**
 * A project carrying one component's targets, as a component generator writes
 * them: the serve target is the component's own `<component>-serve`, and the
 * project has no `serve` target of its own.
 */
const addComponentServeProject = (
  tree: Tree,
  component = 'mcp-server',
): ProjectConfiguration => {
  const project: ProjectConfiguration = {
    name: '@proj/api',
    root: 'packages/api',
    targets: {
      [`${component}-serve`]: {
        executor: 'nx:run-commands',
        continuous: true,
        options: {
          commands: [`tsx --watch ./src/${component}/http.ts`],
          cwd: '{projectRoot}',
          env: { PORT: '8000' },
        },
      },
    },
  };
  addProjectConfiguration(tree, project.name, project);
  return project;
};

/**
 * A project whose serve target spells its one command the other way
 * `nx:run-commands` allows, as ts#smithy-api's does, with the dependencies
 * that keep its generated client in step.
 */
const addSingularServeProject = (tree: Tree): ProjectConfiguration => {
  const project: ProjectConfiguration = {
    name: '@proj/api',
    root: 'packages/api',
    targets: {
      serve: {
        executor: 'nx:run-commands',
        continuous: true,
        dependsOn: ['copy-ssdk', 'watch-copy-ssdk'],
        options: {
          command: 'tsx --watch src/local-server.ts',
          cwd: '{projectRoot}',
        },
      },
    },
  };
  addProjectConfiguration(tree, project.name, project);
  return project;
};

/** What the wrapper runs, for a project one level down from the scripts. */
const WRAPPED_COMMAND =
  'tsx ../common/scripts/src/emulator/emulate.ts tsx --watch src/local-server.ts';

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
      // `emulator.ts` resolves its own directory too, to find the launcher.
      expect(tree.read(`${EMULATOR_DIR}/emulator.ts`, 'utf-8')).toContain(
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

    it('should leave a root tsx already pointing at the catalog alone', async () => {
      // The state a caller that declares `tsx` itself has already written by
      // the time it asks for the emulator scripts. The catalog entry, not this
      // manifest, carries the version, and this generator does not own it: the
      // caller's own declaration and the version sync migration do.
      tree.write(
        'pnpm-workspace.yaml',
        'packages:\n  - packages/*\ncatalog:\n  tsx: 4.0.0\n',
      );
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        devDependencies: { ...json.devDependencies, tsx: 'catalog:' },
      }));

      await sharedEmulatorScriptsGenerator(tree, declaration);

      expect(readJson(tree, 'package.json').devDependencies.tsx).toBe(
        'catalog:',
      );
      expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toContain('tsx: 4.0.0');
    });

    it('should leave a root tsx the catalog carries alone wherever it is declared', async () => {
      // The same reference, in `dependencies` rather than `devDependencies`.
      // Where the caller put it does not change who owns the version.
      tree.write(
        'pnpm-workspace.yaml',
        'packages:\n  - packages/*\ncatalog:\n  tsx: 4.0.0\n',
      );
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        dependencies: { ...json.dependencies, tsx: 'catalog:' },
      }));

      await sharedEmulatorScriptsGenerator(tree, declaration);

      const manifest = readJson(tree, 'package.json');
      expect(manifest.dependencies.tsx).toBe('catalog:');
      expect(manifest.devDependencies?.tsx).toBeUndefined();
      expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toContain('tsx: 4.0.0');
    });

    it('should update a root tsx pinned to a plain version', async () => {
      // A plain version in the manifest is the version, so this generator does
      // own it: the scripts it vends are written against the one it declares.
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        devDependencies: { ...json.devDependencies, tsx: '4.0.0' },
      }));

      await sharedEmulatorScriptsGenerator(tree, declaration);

      // The catalog conversion moves the version out of the manifest, so the
      // vended version is what the catalog now holds.
      expect(TS_VERSIONS.tsx).not.toBe('4.0.0');
      expect(readJson(tree, 'package.json').devDependencies.tsx).toBe(
        'catalog:',
      );
      expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toContain(
        `tsx: ${TS_VERSIONS.tsx}`,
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

    it('should preserve a dependsOn added to a serve target that has its own', async () => {
      // The same case against a serve target shaped like ts#smithy-api's, which
      // is the first one to bring dependencies of its own.
      const project = addSingularServeProject(tree);
      await addEmulateTarget(tree, { project }, declaration);
      project.targets[EMULATE_TARGET].dependsOn.push({
        projects: ['@proj/my-table'],
        target: EMULATE_TARGET,
      });

      await addEmulateTarget(tree, { project }, declaration);

      expect(project.targets[EMULATE_TARGET].dependsOn).toEqual([
        'copy-ssdk',
        'watch-copy-ssdk',
        { projects: ['@proj/my-table'], target: EMULATE_TARGET },
      ]);
    });

    it("should give emulate its own dependsOn array, not serve's", async () => {
      const project = addSingularServeProject(tree);

      await addEmulateTarget(tree, { project }, declaration);
      project.targets[EMULATE_TARGET].dependsOn.push('build-my-client');

      expect(project.targets.serve.dependsOn).toEqual([
        'copy-ssdk',
        'watch-copy-ssdk',
      ]);
    });

    it('should add no duplicate when emulate already depends on what serve does', async () => {
      const project = addSingularServeProject(tree);
      project.targets[EMULATE_TARGET] = {
        dependsOn: [
          'copy-ssdk',
          'my-own-target',
          { projects: ['@proj/my-table'], target: EMULATE_TARGET },
        ],
      };

      await addEmulateTarget(tree, { project }, declaration);

      // serve's own first, in its order, then whatever else emulate carried.
      expect(project.targets[EMULATE_TARGET].dependsOn).toEqual([
        'copy-ssdk',
        'watch-copy-ssdk',
        'my-own-target',
        { projects: ['@proj/my-table'], target: EMULATE_TARGET },
      ]);
    });

    it('should dedupe a dependsOn entry that is an object rather than a name', async () => {
      const project = addSingularServeProject(tree);
      project.targets.serve.dependsOn = [
        { projects: ['@proj/model'], target: 'build' },
      ];
      project.targets[EMULATE_TARGET] = {
        dependsOn: [{ projects: ['@proj/model'], target: 'build' }],
      };

      await addEmulateTarget(tree, { project }, declaration);

      expect(project.targets[EMULATE_TARGET].dependsOn).toEqual([
        { projects: ['@proj/model'], target: 'build' },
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

    it('should write the target back in the singular shape serve used', async () => {
      const project = addSingularServeProject(tree);

      await addEmulateTarget(tree, { project }, declaration);

      expect(project.targets[EMULATE_TARGET]).toEqual({
        executor: 'nx:run-commands',
        continuous: true,
        dependsOn: ['copy-ssdk', 'watch-copy-ssdk'],
        options: {
          command: WRAPPED_COMMAND,
          cwd: '{projectRoot}',
        },
      });
    });

    it('should be idempotent on a singular serve target', async () => {
      const project = addSingularServeProject(tree);

      await addEmulateTarget(tree, { project }, declaration);
      const first = JSON.parse(JSON.stringify(project.targets));
      await addEmulateTarget(tree, { project }, declaration);

      expect(JSON.parse(JSON.stringify(project.targets))).toEqual(first);
    });

    it('should leave no command key of the shape serve does not use', async () => {
      const project = addSingularServeProject(tree);
      await addEmulateTarget(tree, { project }, declaration);
      // A hand edit, or a target written before `serve` changed shape. Nx
      // refuses a target carrying both keys, so only one may survive.
      project.targets[EMULATE_TARGET].options.commands = [
        'tsx my-own-wrapper.ts',
      ];

      await addEmulateTarget(tree, { project }, declaration);

      expect(project.targets[EMULATE_TARGET].options.commands).toBeUndefined();
      expect(project.targets[EMULATE_TARGET].options.command).toBe(
        WRAPPED_COMMAND,
      );
    });

    it('should leave no singular command key on a target serve spells as an array', async () => {
      // The mirror of the case above, which is the one a tRPC workspace hits.
      const project = addServeProject(tree);
      await addEmulateTarget(tree, { project }, declaration);
      project.targets[EMULATE_TARGET].options.command = 'tsx my-own-wrapper.ts';

      await addEmulateTarget(tree, { project }, declaration);

      expect(project.targets[EMULATE_TARGET].options.command).toBeUndefined();
      expect(project.targets[EMULATE_TARGET].options.commands).toEqual([
        WRAPPED_COMMAND,
      ]);
    });

    it('should refuse a serve target that spells its command both ways', async () => {
      const project = addServeProject(tree);
      project.targets.serve.options.command = 'tsx --watch src/local-server.ts';

      await expect(
        addEmulateTarget(tree, { project }, declaration),
      ).rejects.toThrow('must run exactly one command');
    });

    describe('for a component generator naming its own targets', () => {
      it('should wrap the source target the caller names, into the target it names', async () => {
        const project = addComponentServeProject(tree);

        await addEmulateTarget(
          tree,
          {
            project,
            sourceTargetName: 'mcp-server-serve',
            targetName: 'mcp-server-emulate',
          },
          declaration,
        );

        expect(project.targets['mcp-server-emulate']).toEqual({
          executor: 'nx:run-commands',
          continuous: true,
          options: {
            commands: [
              'tsx ../common/scripts/src/emulator/emulate.ts tsx --watch ./src/mcp-server/http.ts',
            ],
            cwd: '{projectRoot}',
            env: { PORT: '8000' },
          },
        });
        // The default names are not touched when the caller supplies its own.
        expect(project.targets[EMULATE_TARGET]).toBeUndefined();
      });

      it('should leave a second component on the same project alone', async () => {
        const project = addComponentServeProject(tree, 'first');
        project.targets['second-serve'] = {
          executor: 'nx:run-commands',
          continuous: true,
          options: {
            commands: ['tsx --watch ./src/second/http.ts'],
            cwd: '{projectRoot}',
            env: { PORT: '8001' },
          },
        };

        for (const component of ['first', 'second']) {
          await addEmulateTarget(
            tree,
            {
              project,
              sourceTargetName: `${component}-serve`,
              targetName: `${component}-emulate`,
            },
            declaration,
          );
        }

        expect(project.targets['first-emulate'].options.commands).toEqual([
          'tsx ../common/scripts/src/emulator/emulate.ts tsx --watch ./src/first/http.ts',
        ]);
        expect(project.targets['second-emulate'].options.commands).toEqual([
          'tsx ../common/scripts/src/emulator/emulate.ts tsx --watch ./src/second/http.ts',
        ]);
      });

      it('should be idempotent when re-run', async () => {
        const project = addComponentServeProject(tree);
        const options = {
          project,
          sourceTargetName: 'mcp-server-serve',
          targetName: 'mcp-server-emulate',
        };

        await addEmulateTarget(tree, options, declaration);
        const first = JSON.parse(JSON.stringify(project.targets));
        await addEmulateTarget(tree, options, declaration);

        expect(JSON.parse(JSON.stringify(project.targets))).toEqual(first);
      });

      it('should name the source target it could not read, and the target it would have written', async () => {
        const project = addComponentServeProject(tree);
        delete project.targets['mcp-server-serve'];

        await expect(
          addEmulateTarget(
            tree,
            {
              project,
              sourceTargetName: 'mcp-server-serve',
              targetName: 'mcp-server-emulate',
            },
            declaration,
          ),
        ).rejects.toThrow(
          "Cannot add an 'mcp-server-emulate' target to @proj/api: its 'mcp-server-serve' target must run exactly one command.",
        );
      });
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

    it('should name serve when the caller names no source target', () => {
      expect(emulateTargetBlocker(serve(42))).toContain(`its 'serve' command`);
    });

    it('should name the source target the caller gave it', () => {
      expect(emulateTargetBlocker(undefined, 'mcp-server-serve')).toBe(
        `its 'mcp-server-serve' target must run exactly one command`,
      );
      expect(emulateTargetBlocker(serve(42), 'mcp-server-serve')).toContain(
        `its 'mcp-server-serve' command`,
      );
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

    it('should pass a serve target that spells its one command singular', () => {
      expect(
        emulateTargetBlocker({
          executor: 'nx:run-commands',
          options: { command: 'tsx --watch src/x.ts' },
        }),
      ).toBeUndefined();
    });

    it('should block a singular command that needs a shell', () => {
      expect(
        emulateTargetBlocker({
          executor: 'nx:run-commands',
          options: { command: 'tsx --watch src/x.ts && echo done' },
        }),
      ).toContain('no shell syntax');
    });

    it('should block a serve target that spells its command both ways', () => {
      expect(
        emulateTargetBlocker({
          executor: 'nx:run-commands',
          options: {
            command: 'tsx --watch src/x.ts',
            commands: ['tsx --watch src/x.ts'],
          },
        }),
      ).toContain('must run exactly one command');
    });

    it('should block a serve target that names no command at all', () => {
      expect(
        emulateTargetBlocker({
          executor: 'nx:run-commands',
          options: { cwd: '{projectRoot}' },
        }),
      ).toContain('must run exactly one command');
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

    it('should point its own process at the emulator before it makes an AWS call', () => {
      const emulate = tree.read(`${EMULATOR_DIR}/emulate.ts`, 'utf-8');

      // Contributors run in this process too, so this is what decides where
      // their clients go.
      expect(
        emulate.indexOf('adoptEmulatorEnvironment({ region, env }'),
      ).toBeLessThan(emulate.indexOf('new AppConfigClient('));
      expect(emulate.indexOf('adoptEmulatorEnvironment(')).toBeLessThan(
        emulate.indexOf('loadContributors('),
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

  describe('the vended launcher', () => {
    beforeEach(async () => {
      await sharedEmulatorScriptsGenerator(tree, declaration);
    });

    /**
     * No vended tsconfig sets `allowJs` or `checkJs`, so the launcher is in no
     * program a user's `compile` builds: biome lints it and the cases below run
     * it, and this is what type-checks it. It is the one vended script written
     * as JavaScript, because the emulator has to be started by plain `node`.
     */
    it('should type-check under checkJs', () => {
      const launcher = tree.read(
        `${EMULATOR_DIR}/emulator-launcher.cjs`,
        'utf-8',
      );
      const directory = mkdtempSync(
        join(import.meta.dirname, '.tmp-emulator-'),
      );
      const path = join(directory, 'emulator-launcher.cjs');
      expect(launcher).toBeDefined();
      writeFileSync(path, launcher);

      try {
        const program = ts.createProgram([path], {
          allowJs: true,
          checkJs: true,
          noEmit: true,
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          strict: true,
          types: ['node'],
        });
        const diagnostics = ts
          .getPreEmitDiagnostics(program)
          .map((diagnostic) =>
            ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
          );

        expect(diagnostics).toEqual([]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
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
  let contributors: ContributorsModule;
  let runtimeConfig: RuntimeConfigModule;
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
    contributors = (await import(
      pathToFileURL(join(scriptsDir, 'contributors.js')).href
    )) as ContributorsModule;
    runtimeConfig = (await import(
      pathToFileURL(join(scriptsDir, 'runtime-config.js')).href
    )) as RuntimeConfigModule;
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

    it('should clear the variable that turns a configured endpoint off', () => {
      // AWS_IGNORE_CONFIGURED_ENDPOINT_URLS suppresses the AWS_ENDPOINT_URL the
      // target sets, which would send a client in this process to the real one.
      const env: NodeJS.ProcessEnv = {
        AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true',
      };

      environment.clearAwsEnvironment(env);

      expect(env).toEqual({});
    });
  });

  describe('adoptEmulatorEnvironment', () => {
    /** The environment of a process that has just resolved the emulator's. */
    const adopted = (): NodeJS.ProcessEnv => {
      const resolved = environment.resolveEnvironment({
        port: PORT,
        cacheDir,
        baseEnv: {
          PATH: '/usr/bin',
          AWS_ACCESS_KEY_ID: 'AKIA-NOT-A-REAL-KEY',
          AWS_PROFILE: 'my-dev-account',
          AWS_ENDPOINT_URL_DYNAMODB: 'https://example.invalid',
          AWS_REGION: 'eu-west-2',
        },
      });
      const env: NodeJS.ProcessEnv = {
        PATH: '/usr/bin',
        AWS_ACCESS_KEY_ID: 'AKIA-NOT-A-REAL-KEY',
        AWS_PROFILE: 'my-dev-account',
        AWS_ENDPOINT_URL_DYNAMODB: 'https://example.invalid',
        AWS_REGION: 'eu-west-2',
      };
      environment.adoptEmulatorEnvironment(resolved, env);
      return env;
    };

    it('should point an AWS client built in this process at the emulator', () => {
      // A contributor runs in this process and writes `new DynamoDBClient({})`,
      // which reads its endpoint, Region and credentials from the environment.
      const env = adopted();

      expect(env.AWS_ENDPOINT_URL).toBe(`https://127.0.0.1:${PORT}`);
      expect(env.AWS_REGION).toBe('eu-west-2');
      expect(env.AWS_DEFAULT_REGION).toBe('eu-west-2');
      expect(env.AWS_SHARED_CREDENTIALS_FILE).toBe(
        emulator.emulatorPaths(PORT).credentials,
      );
      expect(env.AWS_CONFIG_FILE).toBe(emulator.emulatorPaths(PORT).config);
      expect(env.AWS_EC2_METADATA_DISABLED).toBe('true');
    });

    it('should leave no variable behind that would reach a real account', () => {
      const env = adopted();

      for (const name of [
        'AWS_ACCESS_KEY_ID',
        'AWS_PROFILE',
        'AWS_ENDPOINT_URL_DYNAMODB',
      ]) {
        expect(env).not.toHaveProperty(name);
      }
      expect(env.PATH).toBe('/usr/bin');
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

  describe('loadContributors', () => {
    /** A contributors directory, written where the scripts' own module type applies. */
    const contributorsDir = (files: Record<string, string> = {}): string => {
      const directory = mkdtempSync(join(scriptsDir, 'contributors-'));
      for (const [name, content] of Object.entries(files)) {
        writeFileSync(join(directory, name), content);
      }
      return directory;
    };

    const contributorFile = (name: string) =>
      `export default { name: '${name}', contribute: () => {} };\n`;

    it('should load every contributor in file-name order', async () => {
      const directory = contributorsDir({
        'second.js': contributorFile('second'),
        'first.js': contributorFile('first'),
        'third.js': contributorFile('third'),
      });

      const loaded = await contributors.loadContributors(directory);

      expect(loaded.map((contributor) => contributor.name)).toEqual([
        'first',
        'second',
        'third',
      ]);
    });

    it('should name the file whose default export is not a contributor', async () => {
      const directory = contributorsDir({
        'broken.js': 'export default { nope: true };\n',
      });

      await expect(contributors.loadContributors(directory)).rejects.toThrow(
        'broken.js must default-export an EmulatorContributor',
      );
    });

    it('should return nothing when the directory is not there', async () => {
      expect(
        await contributors.loadContributors(join(home, 'no-contributors')),
      ).toEqual([]);
    });

    it('should ignore the README the generator vends beside them', async () => {
      const directory = contributorsDir({
        'README.md': '# Contributors\n',
        'a-table.js': contributorFile('a-table'),
      });

      const loaded = await contributors.loadContributors(directory);

      expect(loaded.map((contributor) => contributor.name)).toEqual([
        'a-table',
      ]);
    });
  });

  describe('publishRuntimeConfig', () => {
    const APPLICATION = 'local-runtime-config';

    it('should create the application, environment, profile, version and deployment', async () => {
      const appConfig = fakeAppConfig();

      const applicationId = await runtimeConfig.publishRuntimeConfig({
        client: appConfig.client,
        applicationName: APPLICATION,
        namespaces: { dynamodb: { myTable: { tableName: 'my-table' } } },
      });

      expect(applicationId).toMatch(/^app-/);
      expect(appConfig.deployedVersion('dynamodb')).toBe('1');
      expect(appConfig.sent.map((command) => command.kind)).toContain(
        'CreateConfigurationProfile',
      );
    });

    it('should leave a namespace alone when the deployed version already holds it', async () => {
      const appConfig = fakeAppConfig();
      const namespaces = { dynamodb: { myTable: { tableName: 'my-table' } } };
      await runtimeConfig.publishRuntimeConfig({
        client: appConfig.client,
        applicationName: APPLICATION,
        namespaces,
      });
      appConfig.finishDeployments();

      await runtimeConfig.publishRuntimeConfig({
        client: appConfig.client,
        applicationName: APPLICATION,
        namespaces,
      });

      expect(appConfig.deploymentCount('dynamodb')).toBe(1);
      expect(appConfig.hostedVersionCount()).toBe(1);
    });

    it('should deploy the version it published once a conflicting deployment has finished', async () => {
      // The sequence the review called out: a second run cannot deploy while
      // the first is still in flight, and the run after it has to finish the
      // job rather than deciding the newest hosted version is good enough.
      const appConfig = fakeAppConfig();
      const first = { dynamodb: { myTable: { tableName: 'my-table' } } };
      const changed = { dynamodb: { myTable: { tableName: 'renamed' } } };

      await runtimeConfig.publishRuntimeConfig({
        client: appConfig.client,
        applicationName: APPLICATION,
        namespaces: first,
      });
      expect(appConfig.deployedVersion('dynamodb')).toBe('1');

      // Run B: the content changed, so version 2 is published, but version 1
      // is still baking and AppConfig refuses a second deployment.
      await runtimeConfig.publishRuntimeConfig({
        client: appConfig.client,
        applicationName: APPLICATION,
        namespaces: changed,
      });
      expect(appConfig.deployedVersion('dynamodb')).toBe('1');
      expect(appConfig.hostedVersionCount()).toBe(2);

      appConfig.finishDeployments();

      // Run C: the re-run the warning asks for. It must deploy version 2
      // rather than skip because the newest hosted version matches.
      await runtimeConfig.publishRuntimeConfig({
        client: appConfig.client,
        applicationName: APPLICATION,
        namespaces: changed,
      });

      expect(appConfig.deployedVersion('dynamodb')).toBe('2');
      // It deployed what was already published rather than publishing again.
      expect(appConfig.hostedVersionCount()).toBe(2);
    });

    it("should find a namespace's newest deployment beyond the first page", async () => {
      // One emulator serves every namespace of the workspace and keeps one
      // deployment per content change, so the list it pages through is shared:
      // a couple of other namespaces are enough to push this one's deployment
      // off the first page, where a single call cannot see it.
      const appConfig = fakeAppConfig({ deploymentsPerPage: 2 });
      const others = { first: { a: 1 }, second: { b: 2 } };
      const namespaces = { dynamodb: { myTable: { tableName: 'my-table' } } };

      await runtimeConfig.publishRuntimeConfig({
        client: appConfig.client,
        applicationName: APPLICATION,
        namespaces: others,
      });
      appConfig.finishDeployments();
      await runtimeConfig.publishRuntimeConfig({
        client: appConfig.client,
        applicationName: APPLICATION,
        namespaces,
      });
      appConfig.finishDeployments();
      expect(appConfig.deploymentCount('dynamodb')).toBe(1);

      // The re-run has to recognise that deployment, which now sits on the
      // second page, and leave the namespace alone.
      await runtimeConfig.publishRuntimeConfig({
        client: appConfig.client,
        applicationName: APPLICATION,
        namespaces,
      });

      expect(appConfig.deploymentCount('dynamodb')).toBe(1);
      expect(appConfig.hostedVersionCount()).toBe(3);
      expect(
        appConfig.sent.filter((command) => command.kind === 'ListDeployments')
          .length,
      ).toBeGreaterThan(1);
    });

    it('should deploy a hosted version that sits beyond the first page', async () => {
      // The same sequence as above, with the profile's versions paged one at a
      // time: run C has to find version 2 past the first page and deploy it. A
      // single call sees version 1 only, decides the content is not published
      // yet, and publishes the same bytes a third time.
      const appConfig = fakeAppConfig({ hostedVersionsPerPage: 1 });
      const first = { dynamodb: { myTable: { tableName: 'my-table' } } };
      const changed = { dynamodb: { myTable: { tableName: 'renamed' } } };

      await runtimeConfig.publishRuntimeConfig({
        client: appConfig.client,
        applicationName: APPLICATION,
        namespaces: first,
      });
      await runtimeConfig.publishRuntimeConfig({
        client: appConfig.client,
        applicationName: APPLICATION,
        namespaces: changed,
      });
      expect(appConfig.hostedVersionCount()).toBe(2);
      appConfig.finishDeployments();

      await runtimeConfig.publishRuntimeConfig({
        client: appConfig.client,
        applicationName: APPLICATION,
        namespaces: changed,
      });

      expect(appConfig.deployedVersion('dynamodb')).toBe('2');
      expect(appConfig.hostedVersionCount()).toBe(2);
      expect(
        appConfig.sent.filter(
          (command) => command.kind === 'ListHostedConfigurationVersions',
        ).length,
      ).toBeGreaterThan(1);
    });

    it('should fail the target when a page token repeats, rather than spin', async () => {
      const appConfig = fakeAppConfig();

      await expect(
        runtimeConfig.publishRuntimeConfig({
          client: withEndlessDeploymentPages(appConfig, () => 'same-token'),
          applicationName: APPLICATION,
          namespaces: { dynamodb: { myTable: { tableName: 'my-table' } } },
        }),
      ).rejects.toThrow(
        "ListDeployments returned the page token 'same-token' a second time after 2 pages",
      );

      // It stopped at the repeat rather than reading on.
      expect(
        appConfig.sent.filter((command) => command.kind === 'ListDeployments')
          .length,
      ).toBe(2);
    });

    it('should fail the target when the pages never run out', async () => {
      const appConfig = fakeAppConfig();

      await expect(
        runtimeConfig.publishRuntimeConfig({
          client: withEndlessDeploymentPages(
            appConfig,
            (page) => `page-${page}`,
          ),
          applicationName: APPLICATION,
          namespaces: { dynamodb: { myTable: { tableName: 'my-table' } } },
        }),
      ).rejects.toThrow(
        'ListDeployments is still paginating after 1000 pages, which is more than this script reads',
      );

      expect(
        appConfig.sent.filter((command) => command.kind === 'ListDeployments')
          .length,
      ).toBe(1000);
    });

    it('should publish nothing when no contributor added a namespace', async () => {
      const appConfig = fakeAppConfig();

      await runtimeConfig.publishRuntimeConfig({
        client: appConfig.client,
        applicationName: APPLICATION,
        namespaces: {},
      });

      expect(appConfig.hostedVersionCount()).toBe(0);
      expect(appConfig.sent.map((command) => command.kind)).not.toContain(
        'StartDeployment',
      );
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

      expect(launch.fatalError()).toBeUndefined();
      expect(launch.pid).toBeGreaterThan(0);
      await waitForExit(launch);
      expect(launch.readLog()).toBe(
        `--telemetry off --bind 127.0.0.1 --port ${PORT} --idle-timeout 60`,
      );
    });

    it('should start the emulator outside this process tree', async () => {
      // A stand-in that stays alive long enough to be looked up and ignores the
      // emulator's own flags: `nx run-commands` stops a target by killing its
      // command and every descendant of it, so the emulator must not be one.
      const standIn = join(home, 'stays-alive');
      writeFileSync(standIn, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
      process.env.AWS_EMULATOR_BINARY = standIn;

      const launch = emulator.launchEmulator({
        port: PORT,
        cacheDir,
        idleTimeoutSeconds: 60,
      });

      expect(launch.fatalError()).toBeUndefined();
      expect(launch.pid).toBeGreaterThan(0);
      const parent = parentPidOf(launch.pid as number);
      expect(parent).not.toBe(process.pid);
      process.kill(launch.pid as number, 'SIGKILL');
      await waitForExit(launch);
    });

    it('should name this launch its own log file', async () => {
      process.env.AWS_EMULATOR_BINARY = '/bin/echo';

      const first = emulator.launchEmulator({
        port: PORT,
        cacheDir,
        idleTimeoutSeconds: 60,
      });
      await waitForExit(first);
      const second = emulator.launchEmulator({
        port: PORT,
        cacheDir,
        idleTimeoutSeconds: 30,
      });
      await waitForExit(second);

      // Two targets launch at once whenever the root `emulate` script runs, so
      // one file per port would mean the loser's output replacing the winner's
      // under the path the winner prints and follows.
      expect(second.logPath).not.toBe(first.logPath);
      expect(first.logPath).toMatch(
        new RegExp(`emulator-${PORT}-[0-9]+\\.log$`),
      );
      expect(first.readLog()).toContain('--idle-timeout 60');
      expect(second.readLog()).toBe(
        `--telemetry off --bind 127.0.0.1 --port ${PORT} --idle-timeout 30`,
      );
      expect(statSync(second.logPath).mode & 0o777).toBe(0o600);
    });

    it("should prune only this port's day-old logs", async () => {
      process.env.AWS_EMULATOR_BINARY = '/bin/echo';
      const otherPort = PORT + 1;
      mkdirSync(cacheDir, { recursive: true });

      /** A file in the cache that nothing has touched for two days. */
      const stale = (name: string): string => {
        const path = join(cacheDir, name);
        writeFileSync(path, '');
        const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
        utimesSync(path, twoDaysAgo, twoDaysAgo);
        return path;
      };
      const ownLog = stale(`emulator-${PORT}-1.log`);
      const otherPortLog = stale(`emulator-${otherPort}-1.log`);
      const caBundle = stale(`ca-bundle-${PORT}.pem`);

      const launch = emulator.launchEmulator({
        port: PORT,
        cacheDir,
        idleTimeoutSeconds: 60,
      });
      await waitForExit(launch);

      // The cache is not a record of past launches, so this port's own old logs
      // go. Nothing else in it does: an emulator on another port may still be
      // writing to its log, and the certificate bundle beside them is what a
      // target hands its AWS clients for however long that emulator runs.
      expect(existsSync(ownLog)).toBe(false);
      expect(existsSync(otherPortLog)).toBe(true);
      expect(existsSync(caBundle)).toBe(true);
    });

    it('should name the launcher it could not run, and say what node said', () => {
      process.env.AWS_EMULATOR_BINARY = '/bin/echo';
      const launcher = join(scriptsDir, 'emulator-launcher.cjs');
      const saved = readFileSync(launcher);
      rmSync(launcher);

      try {
        const launch = emulator.launchEmulator({
          port: PORT,
          cacheDir,
          idleTimeoutSeconds: 60,
        });

        const message = launch.fatalError()?.message ?? '';
        expect(message).toContain('Could not run the emulator launcher');
        expect(message).toContain('emulator-launcher.cjs');
        // Node's own reason, rather than a startup timeout a minute later.
        expect(message).toContain('Cannot find module');
      } finally {
        writeFileSync(launcher, saved);
      }
    });

    it('should report a binary that is not there', () => {
      process.env.AWS_EMULATOR_BINARY = join(home, 'no-such-emulator');

      const launch = emulator.launchEmulator({
        port: PORT,
        cacheDir,
        idleTimeoutSeconds: 60,
      });

      expect(launch.fatalError()?.message).toContain(
        'aws-emulator was not found on your PATH',
      );
      // An unknown process id on its own is not read as "it exited", because a
      // lost report is not a failure to start. The error is what says that.
      expect(launch.hasExited()).toBe(false);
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
          logPath: '/tmp/emulator-9297-1.log',
          // `'pid' in state` rather than `??`, so a case can say "no id".
          pid: 'pid' in state ? state.pid : 4242,
          readLog: () => state.log ?? '',
          hasExited: state.hasExited ?? (() => false),
          fatalError: state.fatalError ?? (() => undefined),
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
      // What `launchEmulator` builds when the launcher reports ENOENT.
      const { launch } = fakeLaunch({
        fatalError: () =>
          new Error('aws-emulator was not found on your PATH.\nInstall it…'),
      });

      await expect(
        emulator.startOrReuseEmulator({ port: PORT, cacheDir, probe, launch }),
      ).rejects.toThrow('aws-emulator was not found on your PATH');
    });

    it('should fail at once when nothing can come of the launch', async () => {
      // The launcher that could not run at all: waiting out the startup
      // timeout would hide the one message that says why.
      const { probe, calls } = probeSequence([false]);
      const { launch } = fakeLaunch({
        fatalError: () =>
          new Error(
            'Could not run the emulator launcher /ws/emulator-launcher.cjs.',
          ),
      });

      const started = Date.now();
      await expect(
        emulator.startOrReuseEmulator({
          port: PORT,
          cacheDir,
          startupTimeoutSeconds: 60,
          probe,
          launch,
        }),
      ).rejects.toThrow('Could not run the emulator launcher');

      expect(Date.now() - started).toBeLessThan(1000);
      // One probe before the launch, one in the loop, and no waiting.
      expect(calls.length).toBeLessThanOrEqual(2);
    });

    it('should keep waiting when the launcher only lost the process id', async () => {
      // A report lost on the way back is not a failure to start, so the health
      // route is what decides. The emulator answers on the second probe.
      const { probe } = probeSequence([false, true]);
      const { launch } = fakeLaunch({ pid: undefined });

      const running = await emulator.startOrReuseEmulator({
        port: PORT,
        cacheDir,
        probe,
        launch,
      });

      expect(running.started).toBe(true);
      expect(running.pid).toBeUndefined();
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
