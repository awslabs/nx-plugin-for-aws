/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  logger,
  readJson,
  readProjectConfiguration,
  type Tree,
  updateProjectConfiguration,
} from '@nx/devkit';
import { GRIT_INSERT_PLACEHOLDER } from '../../../utils/ast.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import { tsReactWebsiteGenerator } from './generator.js';
import type { TsReactWebsiteGeneratorSchema } from './schema';

/** The orchestrator command the target is expected to run, for a root-level website. */
const EMULATE_COMMAND =
  'tsx ../packages/common/scripts/src/emulator/emulate.ts vite --mode local-dev --host 127.0.0.1 --strictPort';

/**
 * A website's vite config as v1.13.0 generated it, with its commented `worker`
 * block uncommented — two `plugins:` arrays inside `defineConfig`, which is the
 * shape the vended comment invites and the one a single-placeholder append
 * cannot serve.
 */
const TWO_PLUGINS_ARRAYS = readFileSync(
  join(
    import.meta.dirname,
    '..',
    '..',
    '..',
    '..',
    '__fixtures__',
    'website-emulate-v1.13.0',
    'vite.config.mts.fixture',
  ),
  'utf-8',
).replace(
  '  // Uncomment this if you are using workers.',
  '  worker: { plugins: [react()] },\n',
);

/** Every file the generator wrote or changed, with its content. */
const changedFiles = (tree: Tree): [string, string][] =>
  tree
    .listChanges()
    .filter((change) => change.type !== 'DELETE')
    .map((change) => [change.path, change.content?.toString() ?? '']);

describe('react-website generator emulate target', () => {
  let tree: Tree;

  const options: TsReactWebsiteGeneratorSchema = {
    name: 'test-app',
    iac: 'cdk',
    ux: 'cloudscape',
  };

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
  });

  it('should add an emulate target running vite through the orchestrator', async () => {
    await tsReactWebsiteGenerator(tree, options);

    const project = readProjectConfiguration(tree, '@proj/test-app');
    const emulate = project.targets!.emulate!;
    expect(emulate.executor).toBe('nx:run-commands');
    expect(emulate.continuous).toBe(true);
    expect(emulate.options!.command).toBe(EMULATE_COMMAND);
    expect(emulate.options!.cwd).toBe('{projectRoot}');
    // Nx refuses a target carrying both command keys.
    expect(emulate.options).not.toHaveProperty('commands');
    // `dev` uses local servers directly; `emulate` must not set LOCAL_DEV, so
    // the vended clients take their deployed branch and reach the emulator.
    expect(emulate.options!.env ?? {}).not.toHaveProperty('LOCAL_DEV');
  });

  // The dev-server proxy mounts an unauthenticated reverse proxy at /__emu, so
  // it may only do so for this target — not for `dev` or `serve`, whatever a
  // developer happens to have left in their shell.
  it('should mark the target as the only one the dev-server proxy mounts for', async () => {
    await tsReactWebsiteGenerator(tree, options);

    const project = readProjectConfiguration(tree, '@proj/test-app');
    expect(project.targets!.emulate!.options!.env).toEqual({
      AWS_EMULATOR_DEV_PROXY: '1',
    });
    expect(project.targets!.dev!.options!.env ?? {}).not.toHaveProperty(
      'AWS_EMULATOR_DEV_PROXY',
    );
  });

  it('should vend the shared emulator scripts and the website proxy', async () => {
    await tsReactWebsiteGenerator(tree, options);

    expect(tree.exists('packages/common/scripts/src/emulator/emulate.ts')).toBe(
      true,
    );
    expect(tree.exists('test-app/emulator-proxy.ts')).toBe(true);
  });

  // The vended proxy is a plain `.ts` file in the website, not a config, so the
  // generated workspace's biome does apply `noUndeclaredDependencies` to it —
  // the website itself has to declare what the file imports.
  it('should declare vite on the website that imports it from the proxy', async () => {
    await tsReactWebsiteGenerator(tree, options);

    const proxy = tree.read('test-app/emulator-proxy.ts', 'utf-8')!;
    expect(proxy).toContain("from 'vite'");
    const { devDependencies } = readJson(tree, 'test-app/package.json');
    expect(devDependencies).toHaveProperty('vite');
  });

  it('should wire the proxy into vite.config.mts exactly once', async () => {
    await tsReactWebsiteGenerator(tree, options);
    await tsReactWebsiteGenerator(tree, options);

    const config = tree.read('test-app/vite.config.mts', 'utf-8')!;
    expect(config.split('emulatorProxy()')).toHaveLength(2);
    expect(config.split("from './emulator-proxy'")).toHaveLength(2);
    expect(config).not.toContain('__GRIT_INSERT_PLACEHOLDER__');
  });

  it('should write the placeholder into no file it touched', async () => {
    await tsReactWebsiteGenerator(tree, options);

    for (const [path, content] of changedFiles(tree)) {
      expect(content, path).not.toContain(GRIT_INSERT_PLACEHOLDER);
    }
  });

  describe('when the vite config holds a second plugins array', () => {
    /**
     * A website whose config the user has reshaped, with the proxy not yet
     * registered: what an escalation re-run meets.
     */
    const seedTwoPluginsArrays = async (): Promise<void> => {
      await tsReactWebsiteGenerator(tree, options);
      tree.write('test-app/vite.config.mts', TWO_PLUGINS_ARRAYS);
      // A workspace holds the formatted rendering, not the template text.
      await formatFilesInSubtree(tree);
    };

    it('should leave the config without the placeholder or a half-made edit', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      await seedTwoPluginsArrays();

      await tsReactWebsiteGenerator(tree, options);

      const config = tree.read('test-app/vite.config.mts', 'utf-8')!;
      expect(config).not.toContain(GRIT_INSERT_PLACEHOLDER);
      // Neither half of the registration, rather than the import alone.
      expect(config).not.toContain('emulatorProxy');
      // The array the user added is still theirs.
      expect(config).toContain('worker:');
      expect(
        warn.mock.calls.map(([line]) => String(line)).join('\n'),
      ).toContain('emulatorProxy()');
      warn.mockRestore();
    });

    it('should write the placeholder into no file it touched', async () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => {});
      await seedTwoPluginsArrays();

      await tsReactWebsiteGenerator(tree, options);

      for (const [path, content] of changedFiles(tree)) {
        expect(content, path).not.toContain(GRIT_INSERT_PLACEHOLDER);
      }
      vi.restoreAllMocks();
    });
  });

  it('should leave dev and serve as they were', async () => {
    await tsReactWebsiteGenerator(tree, options);

    const project = readProjectConfiguration(tree, '@proj/test-app');
    expect(project.targets!.dev!.options!.command).toBe(
      'vite --mode local-dev',
    );
    // `serve` stays inferred by @nx/vite, so plain `vite` is unchanged.
    expect(project.targets).not.toHaveProperty('serve');
  });

  it('should preserve an emulate dependsOn a connection generator added', async () => {
    await tsReactWebsiteGenerator(tree, options);

    const project = readProjectConfiguration(tree, '@proj/test-app');
    project.targets!.emulate!.dependsOn = [
      { projects: ['@proj/api'], target: 'emulate' },
    ];
    updateProjectConfiguration(tree, '@proj/test-app', project);

    await tsReactWebsiteGenerator(tree, options);

    expect(
      readProjectConfiguration(tree, '@proj/test-app').targets!.emulate!
        .dependsOn,
    ).toEqual([{ projects: ['@proj/api'], target: 'emulate' }]);
  });

  it('should add the emulate target to a website that has none', async () => {
    await tsReactWebsiteGenerator(tree, options);

    const project = readProjectConfiguration(tree, '@proj/test-app');
    delete project.targets!.emulate;
    updateProjectConfiguration(tree, '@proj/test-app', project);

    await tsReactWebsiteGenerator(tree, options);

    expect(
      readProjectConfiguration(tree, '@proj/test-app').targets!.emulate!
        .options!.command,
    ).toBe(EMULATE_COMMAND);
  });
});
