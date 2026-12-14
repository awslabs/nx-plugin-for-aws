/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ensureDirSync } from 'fs-extra';
import { createTestWorkspace, runCLI, tmpProjPath } from '../utils';
import {
  connectApiProjectPermutations,
  generateApiProjectPermutations,
} from '../utils/api';

describe('smoke test - orpc-api', () => {
  const pkgMgr = 'pnpm';
  const targetDir = `${tmpProjPath()}/orpc-${pkgMgr}`;

  beforeEach(() => {
    console.log(`Cleaning target directory ${targetDir}`);
    if (existsSync(targetDir)) {
      rmSync(targetDir, { force: true, recursive: true });
    }
    ensureDirSync(targetDir);
  });

  it('should generate and build', async () => {
    const projectRoot = await createTestWorkspace(
      pkgMgr,
      targetDir,
      'orpc',
      'cdk',
    );
    const opts = { cwd: projectRoot, env: { NX_DAEMON: 'false' } };

    await generateApiProjectPermutations('ts#api', 'orpc', '-', opts, 'orpc');

    const sampleProjectJson = JSON.parse(
      readFileSync(
        join(projectRoot, 'packages', 'orpc-iam-rest-isolated', 'project.json'),
        'utf-8',
      ),
    );
    expect(sampleProjectJson.metadata.apiType).toBe('orpc');
    expect(sampleProjectJson.metadata.generator).toBe('ts#orpc-api');
    const samplePkgJson = JSON.parse(
      readFileSync(
        join(projectRoot, 'packages', 'orpc-iam-rest-isolated', 'package.json'),
        'utf-8',
      ),
    );
    expect(samplePkgJson.dependencies['@orpc/server']).toBeDefined();
    expect(samplePkgJson.dependencies['@trpc/server']).toBeUndefined();

    await runCLI(
      `generate @aws/nx-plugin:ts#website --name=website --no-interactive`,
      opts,
    );

    await runCLI(
      `generate @aws/nx-plugin:ts#website#auth --cognitoDomain=website --project=website --no-interactive --allowSignup=false`,
      opts,
    );

    await connectApiProjectPermutations('website', 'orpc', '-', opts, 'orpc');

    await runCLI(`sync --verbose`, opts);
    await runCLI(
      `run-many --target build --all --output-style=stream --verbose`,
      opts,
    );
  });
});
