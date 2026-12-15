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

const AUTH_TYPES = ['iam', 'cognito', 'custom'] as const;
const INFRA_SHORT_NAMES = ['rest', 'http'] as const;
const INTEGRATION_PATTERNS = ['isolated', 'shared'] as const;

const toPascalCase = (name: string): string =>
  name
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('');

const ORPC_PROJECT_NAMES = AUTH_TYPES.flatMap((auth) =>
  INFRA_SHORT_NAMES.flatMap((infra) =>
    INTEGRATION_PATTERNS.map((pattern) => `orpc-${auth}-${infra}-${pattern}`),
  ),
);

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

    for (const name of ORPC_PROJECT_NAMES) {
      const apiRoot = join(projectRoot, 'packages', name);
      const projectJson = JSON.parse(
        readFileSync(join(apiRoot, 'project.json'), 'utf-8'),
      );
      expect(projectJson.metadata.apiType).toBe('orpc');
      expect(projectJson.metadata.generator).toBe('ts#orpc-api');
      expect(existsSync(join(apiRoot, 'src', 'openapi.ts'))).toBe(true);

      const pkgJson = JSON.parse(
        readFileSync(join(apiRoot, 'package.json'), 'utf-8'),
      );
      expect(pkgJson.dependencies['@orpc/server']).toBeDefined();
      expect(pkgJson.dependencies['@trpc/server']).toBeUndefined();
    }

    await runCLI(
      `generate @aws/nx-plugin:ts#website --name=website --no-interactive`,
      opts,
    );

    await runCLI(
      `generate @aws/nx-plugin:ts#website#auth --cognitoDomain=website --project=website --no-interactive --allowSignup=false`,
      opts,
    );

    await connectApiProjectPermutations('website', 'orpc', '-', opts, 'orpc');

    for (const name of ORPC_PROJECT_NAMES) {
      const providerPath = join(
        projectRoot,
        'packages',
        'website',
        'src',
        'components',
        `${toPascalCase(name)}ClientProvider.tsx`,
      );
      expect(existsSync(providerPath)).toBe(true);
      const providerSource = readFileSync(providerPath, 'utf-8');
      expect(providerSource).toContain('@orpc/tanstack-query');
      expect(providerSource).not.toContain('@trpc/');
    }

    await runCLI(`sync --verbose`, opts);
    await runCLI(
      `run-many --target build --all --output-style=stream --verbose`,
      opts,
    );
  });
});
