/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  joinPathFragments,
  readJson,
  type Tree,
  updateJson,
  writeJson,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { expect, vi } from 'vitest';
import { getDefaultBiomeConfig } from './format.js';
import * as hostArchModule from './host-arch.js';

/** Formatter configs Nx discovers and formats generated files with. */
const NX_FORMATTER_CONFIG_FILES = [
  '.oxfmtrc.json',
  '.oxfmtrc.jsonc',
  'oxfmt.config.ts',
  'oxfmt.config.mts',
  '.prettierrc',
];

/**
 * Create a workspace tree configured so that nx's `isUsingTsSolutionSetup`
 * reports `true`, matching the workspaces our preset generates. Rather than
 * mocking nx internals, we set up the real markers it checks for:
 * - package manager workspaces enabled (`pnpm-workspace.yaml` with `packages`)
 * - a root `tsconfig.json` extending `tsconfig.base.json` with empty `include`
 * - `composite: true` in `tsconfig.base.json`
 * - a root `package.json` with `type: module`, matching the ESM default the
 *   preset establishes
 */
export const createTreeUsingTsSolutionSetup = (): Tree => {
  const tree = createTreeWithEmptyWorkspace();

  // `createTreeWithEmptyWorkspace` seeds a formatter config Nx then formats
  // generated files with. Our workspaces select `formatter: 'none'` and format
  // with biome, so remove it to match what the preset produces.
  for (const config of NX_FORMATTER_CONFIG_FILES) {
    if (tree.exists(config)) {
      tree.delete(config);
    }
  }

  tree.write('pnpm-workspace.yaml', `packages:\n  - packages/*`);

  // Write both workspace markers so package-manager detection finds workspaces
  // enabled whether tests run via pnpm or npm/npx.
  updateJson(tree, 'package.json', (json) => ({
    ...json,
    type: 'module',
    workspaces: ['packages/*'],
  }));

  const baseTsConfig = readJson(tree, 'tsconfig.base.json');
  writeJson(tree, 'tsconfig.base.json', {
    ...baseTsConfig,
    compilerOptions: { ...baseTsConfig.compilerOptions, composite: true },
  });
  writeJson(tree, 'tsconfig.json', {
    extends: './tsconfig.base.json',
    files: [],
    include: [],
    references: [],
  });

  // The preset always writes biome.json at the workspace root, so mirror that
  // here for realistic lint-target configuration.
  tree.write(
    'biome.json',
    JSON.stringify(getDefaultBiomeConfig(tree), null, 2),
  );
  return tree;
};

/**
 * Snapshot all files within a directory in the given tree
 */
export const snapshotTreeDir = (tree: Tree, dir: string) => {
  if (tree.isFile(dir)) {
    expect(tree.read(dir, 'utf-8')).toMatchSnapshot(dir);
  } else {
    tree
      .children(dir)
      .forEach((subDir) =>
        snapshotTreeDir(tree, joinPathFragments(dir, subDir)),
      );
  }
};

/**
 * Stands in for the CPU architecture of the machine the generator runs on, and
 * returns a function that puts the real one back.
 *
 * A generator that reads the host architecture to decide what it writes would
 * otherwise produce different files, and different snapshots, on an arm64 and
 * an x86_64 machine. Pin it in a spec that generates such a file.
 *
 * `arch` takes a `process.arch` value, in practice `arm64` or `x64`. Only the
 * architecture the generators read is replaced. `process.arch` itself is left
 * alone, because Nx resolves its native binding package from it and falls back
 * to a WebAssembly build that has no `WorkspaceContext`.
 */
export const stubHostArch = (arch: string): (() => void) => {
  const spy = vi.spyOn(hostArchModule, 'hostArch');
  const outer = spy.getMockImplementation();
  spy.mockImplementation(() => arch);
  return () => {
    if (outer) {
      spy.mockImplementation(outer);
    } else {
      spy.mockRestore();
    }
  };
};

/**
 * Runs `run` as if this machine's CPU architecture were `arch`, and awaits it
 * before putting the real one back. Awaiting matters for a generator, which
 * reads the host architecture after its first `await`.
 *
 * Nests: an inner call restores the architecture the outer one had stubbed.
 */
export const onHostArch = async <T>(
  arch: string,
  run: () => T | Promise<T>,
): Promise<T> => {
  const restore = stubHostArch(arch);
  try {
    return await run();
  } finally {
    restore();
  }
};
