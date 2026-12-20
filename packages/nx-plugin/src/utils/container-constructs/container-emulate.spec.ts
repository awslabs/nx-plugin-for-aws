/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  addProjectConfiguration,
  type ProjectConfiguration,
  readProjectConfiguration,
  type TargetConfiguration,
  type Tree,
  writeJson,
} from '@nx/devkit';
import { beforeEach, describe, expect, it } from 'vitest';
import { declareDependencies } from '../declared-dependencies.js';
import { SHARED_EMULATOR_SCRIPTS_DEPENDENCIES } from '../shared-emulator-scripts.js';
import { createTreeUsingTsSolutionSetup } from '../test.js';
import { addContainerEmulateTarget } from './container-emulate.js';

const PROJECT = 'test-project';
const PROJECT_ROOT = `apps/${PROJECT}`;
const WRAPPED =
  'tsx ../../packages/common/scripts/src/emulator/emulate.ts tsx --watch ./src/container/index.ts';

const DEPENDENCIES = declareDependencies()({
  ts: [...SHARED_EMULATOR_SCRIPTS_DEPENDENCIES],
});

/** A container's `<prefix>-serve` target as the container generators write it. */
const serveTarget = (): TargetConfiguration => ({
  executor: 'nx:run-commands',
  continuous: true,
  options: {
    commands: ['tsx --watch ./src/container/index.ts'],
    cwd: '{projectRoot}',
    env: { PORT: '8081', LOCAL_DEV: 'true' },
  },
});

describe('addContainerEmulateTarget', () => {
  let tree: Tree;
  let project: ProjectConfiguration;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
    addProjectConfiguration(tree, PROJECT, {
      root: PROJECT_ROOT,
      sourceRoot: `${PROJECT_ROOT}/src`,
      targets: {},
    });
    writeJson(tree, `${PROJECT_ROOT}/tsconfig.json`, {});
    writeJson(tree, `${PROJECT_ROOT}/package.json`, {
      name: `@proj/${PROJECT}`,
      type: 'module',
    });
    project = readProjectConfiguration(tree, PROJECT);
  });

  /**
   * Runs the helper over a copy of the serve target, returning the targets it
   * wrote. `overrides` stands in for whatever a connection generator or a user
   * put on either target first.
   */
  const run = async (
    overrides: Record<string, TargetConfiguration> = {},
  ): Promise<Record<string, TargetConfiguration>> => {
    const targets: Record<string, TargetConfiguration> = {
      'container-serve': serveTarget(),
      ...overrides,
    };
    await addContainerEmulateTarget(
      tree,
      { project, targets, targetPrefix: 'container' },
      DEPENDENCIES,
    );
    return targets;
  };

  it("should wrap the serve command without the serve target's LOCAL_DEV", async () => {
    const targets = await run();

    const emulate = targets['container-emulate'];
    expect(emulate.executor).toBe('nx:run-commands');
    expect(emulate.continuous).toBe(true);
    expect(emulate.options.commands).toEqual([WRAPPED]);
    expect(emulate.options.cwd).toBe('{projectRoot}');
    // The emulator stands in for the deployed account, so the vended clients
    // must take their deployed branch rather than the local-container one.
    expect(emulate.options.env).toEqual({ PORT: '8081' });
  });

  it('should leave the serve target as it found it', async () => {
    const targets = await run();

    expect(targets['container-serve']).toEqual(serveTarget());
  });

  it('should aggregate the emulate target under the project emulate', async () => {
    const targets = await run();

    expect(targets.emulate).toEqual({
      continuous: true,
      dependsOn: ['container-emulate'],
    });
  });

  it('should vend the emulator scripts the target runs', async () => {
    await run();

    expect(tree.exists('packages/common/scripts/src/emulator/emulate.ts')).toBe(
      true,
    );
  });

  it('should not carry the local data store a connection hung off serve', async () => {
    // What ts#dynamodb#container-connection and ts#rdb#container-connection
    // add: the data store's own `dev` target, which starts a local container.
    // Under the emulator the vended clients never look at that container.
    const serve = serveTarget();
    serve.dependsOn = [{ projects: ['@proj/my-table'], target: 'dev' }];

    const targets = await run({ 'container-serve': serve });

    expect(targets['container-emulate'].dependsOn).toBeUndefined();
    // The connection's edge is still on the target that needs it.
    expect(targets['container-serve'].dependsOn).toEqual([
      { projects: ['@proj/my-table'], target: 'dev' },
    ]);
  });

  it('should keep what another generator put on the emulate target', async () => {
    const targets = await run({
      'container-emulate': {
        dependsOn: [{ projects: ['@proj/other'], target: 'emulate' }],
        options: { env: { MY_VAR: 'set-by-a-connection' } },
      },
    });

    const emulate = targets['container-emulate'];
    expect(emulate.dependsOn).toEqual([
      { projects: ['@proj/other'], target: 'emulate' },
    ]);
    expect(emulate.options.env).toEqual({
      MY_VAR: 'set-by-a-connection',
      PORT: '8081',
    });
  });

  it('should aggregate under a project emulate that runs a command of its own', async () => {
    // An API project's `emulate` runs its own server rather than only
    // aggregating. A container added to such a project hangs its own emulate
    // off it, exactly as it already hangs `<c>-serve` off the project's `dev`.
    const apiEmulate: TargetConfiguration = {
      executor: 'nx:run-commands',
      continuous: true,
      dependsOn: ['copy-ssdk'],
      options: {
        commands: [
          'tsx ../../packages/common/scripts/src/emulator/emulate.ts tsx --watch src/local-server.ts',
        ],
        cwd: '{projectRoot}',
      },
    };

    const targets = await run({ emulate: { ...apiEmulate } });

    expect(targets.emulate.options).toEqual(apiEmulate.options);
    expect(targets.emulate.dependsOn).toEqual([
      'copy-ssdk',
      'container-emulate',
    ]);
  });

  it('should change nothing on a second call', async () => {
    const targets = await run();
    const first = structuredClone(targets);

    await addContainerEmulateTarget(
      tree,
      { project, targets, targetPrefix: 'container' },
      DEPENDENCIES,
    );

    expect(targets).toEqual(first);
  });

  it('should refuse a serve target it cannot wrap', async () => {
    const serve = serveTarget();
    serve.options.commands = [
      'NODE_OPTIONS=$NODE_OPTIONS tsx --watch ./src/container/index.ts',
    ];

    await expect(run({ 'container-serve': serve })).rejects.toThrow(
      'no shell syntax',
    );
  });
});
