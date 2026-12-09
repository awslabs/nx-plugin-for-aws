/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PackageManager } from '@nx/devkit';
import { ensureDirSync } from 'fs-extra';
import { afterEach, beforeEach, describe, it } from 'vitest';
import {
  createTestWorkspace,
  pinAwsScopeToLocalRegistry,
  runCLI,
  runInstall,
  tmpProjPath,
} from '../utils';
import { renderIdpPlaceholders, SAMPLE_IDP } from '../utils/idp-placeholders';
import { runGeneratorMatrix } from './generator-matrix';
import { serialiseContainerBuilds } from './serial-container-builds';

export const runSmokeTest = async (
  dir: string,
  pkgMgr: PackageManager,
  onProjectCreate?: (projectRoot: string) => void,
  beforeBuild?: (projectRoot: string) => void | Promise<void>,
  module?: 'esm' | 'cjs',
  serialContainerBuilds?: boolean,
) => {
  const projectRoot = await createTestWorkspace(
    pkgMgr,
    dir,
    'e2e-test',
    'cdk',
    module,
  );
  const opts = {
    cwd: projectRoot,
    env: {
      NX_DAEMON: 'false',
      NODE_OPTIONS: '--max-old-space-size=8192',
    },
  };
  if (onProjectCreate) {
    onProjectCreate(projectRoot);
  }

  // Every generator runs with `--prefer-install-dependencies=false` to avoid a
  // slow install after each one; `runInstall` below installs the full
  // accumulated set once before the build. Generators still self-install when
  // skipping would leave a graph-critical dependency unresolvable.

  // CDK-specific infrastructure projects (not part of the shared matrix).
  await runCLI(
    `generate @aws/nx-plugin:ts#infra --name=infra --no-interactive --prefer-install-dependencies=false`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#infra --name=infra-with-stages --enableStageConfig=true --no-interactive --prefer-install-dependencies=false`,
    opts,
  );

  await runGeneratorMatrix(opts);

  // Extra: generate a terraform project alongside CDK to verify both coexist.
  await runCLI(
    `generate @aws/nx-plugin:terraform#project --name=tf-infra --no-interactive --prefer-install-dependencies=false`,
    opts,
  );

  // Wire up website, cognito and trpc api. The build only synthesises, so the
  // identity provider gets sample values; cdk-deploy re-renders it with real ones.
  writeFileSync(
    `${opts.cwd}/packages/infra/src/stacks/application-stack.ts`,
    renderIdpPlaceholders(
      readFileSync(
        join(__dirname, '../files/application-stack.ts.template'),
        'utf-8',
      ),
      SAMPLE_IDP,
    ),
  );

  // The APIs the matrix generates with `--infra=http-ecs` go in the second CDK
  // app, which every lane builds (synth plus checkov) and no lane deploys. The
  // template says why.
  writeFileSync(
    `${opts.cwd}/packages/infra-with-stages/src/stacks/application-stack.ts`,
    readFileSync(
      join(__dirname, '../files/application-stack-ecs.ts.template'),
      'utf-8',
    ),
  );

  // Since the smoke tests don't run in a git repo, we need to exclude some patterns for the license sync
  writeFileSync(
    `${opts.cwd}/aws-nx-plugin.config.mts`,
    readFileSync(
      join(__dirname, '../files/aws-nx-plugin.config.mts.template'),
      'utf-8',
    ),
  );

  if (beforeBuild) {
    await beforeBuild(projectRoot);
  }

  // Install the full set of dependencies accumulated across all generators.
  await runInstall(opts);

  await runCLI(`sync --verbose`, opts);

  // The sync generators write to project manifests (e.g. ts#sync declares
  // local workspace dependencies), so install again to verify every package
  // manager accepts and resolves what sync wrote.
  await runInstall(opts);

  // Last thing before the build, so nothing the generators, sync or the
  // installs write can undo it.
  if (serialContainerBuilds) {
    serialiseContainerBuilds(projectRoot);
  }

  await runCLI(
    `run-many --target build --all --output-style=stream --skip-nx-cache --verbose`,
    opts,
  );

  return { opts };
};

export interface SmokeTestOptions {
  /**
   * Label used in the describe block (defaults to `pkgMgr`). Allows separate
   * variants of the same package manager — e.g. "yarn" for classic and
   * "yarn-4" for berry — to be targeted individually from the CI matrix.
   */
  variant?: string;
  /**
   * Optional per-variant setup. Runs inside `beforeEach` so each test gets a
   * clean environment (e.g. activating yarn 4 via corepack). Returning a
   * teardown function registers it for `afterEach`.
   */
  setup?: () => undefined | (() => void);
  onProjectCreate?: (projectRoot: string) => void;
  /**
   * Module format to create the workspace with. Defaults to `esm`. Set to `cjs`
   * to exercise the full CommonJS generator matrix.
   */
  module?: 'esm' | 'cjs';
  /**
   * Build the workspace's container images one at a time rather than up to
   * `parallel` of them at once, leaving the rest of the build parallel. Only
   * the finch lane sets this — see `serial-container-builds.ts` for the
   * BuildKit export race it avoids.
   */
  serialContainerBuilds?: boolean;
}

export const smokeTest = (
  pkgMgr: PackageManager,
  options: SmokeTestOptions = {},
) => {
  const variant = options.variant ?? pkgMgr;
  describe(`smoke test - ${variant}`, () => {
    let teardown: (() => void) | undefined;
    beforeEach(() => {
      teardown = options.setup?.();
      const targetDir = `${tmpProjPath()}/${variant}`;
      console.log(`Cleaning target directory ${targetDir}`);
      if (existsSync(targetDir)) {
        rmSync(targetDir, { force: true, recursive: true });
      }
      ensureDirSync(targetDir);
      pinAwsScopeToLocalRegistry(targetDir);
    });
    afterEach(() => {
      teardown?.();
      teardown = undefined;
    });

    it(`Should generate and build - ${variant}`, async () => {
      await runSmokeTest(
        `${tmpProjPath()}/${variant}`,
        pkgMgr,
        options.onProjectCreate,
        undefined,
        options.module,
        options.serialContainerBuilds,
      );
    });
  });
};
