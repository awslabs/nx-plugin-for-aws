/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  readProjectConfiguration,
  type Tree,
  updateProjectConfiguration,
} from '@nx/devkit';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import { tsReactWebsiteGenerator } from './generator.js';
import type { TsReactWebsiteGeneratorSchema } from './schema';

/** The orchestrator command the target is expected to run, for a root-level website. */
const EMULATE_COMMAND =
  'tsx ../packages/common/scripts/src/emulator/emulate.ts vite --mode local-dev --host 127.0.0.1';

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

  it('should vend the shared emulator scripts and the website proxy', async () => {
    await tsReactWebsiteGenerator(tree, options);

    expect(tree.exists('packages/common/scripts/src/emulator/emulate.ts')).toBe(
      true,
    );
    expect(tree.exists('test-app/emulator-proxy.ts')).toBe(true);
  });

  it('should wire the proxy into vite.config.mts exactly once', async () => {
    await tsReactWebsiteGenerator(tree, options);
    await tsReactWebsiteGenerator(tree, options);

    const config = tree.read('test-app/vite.config.mts', 'utf-8')!;
    expect(config.split('emulatorProxy()')).toHaveLength(2);
    expect(config.split("from './emulator-proxy'")).toHaveLength(2);
    expect(config).not.toContain('__GRIT_INSERT_PLACEHOLDER__');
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
