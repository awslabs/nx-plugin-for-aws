/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  readProjectConfiguration,
  type Tree,
  updateJson,
  updateProjectConfiguration,
} from '@nx/devkit';
import { expectHasMetricTags } from '../../utils/metrics-assertions.js';
import { createTreeUsingTsSolutionSetup } from '../../utils/test.js';
import {
  ORPC_BACKEND_GENERATOR_INFO,
  tsOrpcApiGenerator,
} from './generator.js';

describe('orpc backend generator', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
  });

  it('should generate rest-lambda isolated CDK project with expected files and metadata', async () => {
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'rest-lambda',
      auth: 'iam',
      integrationPattern: 'isolated',
      iac: 'cdk',
    });

    const projectConfig = readProjectConfiguration(tree, '@proj/test-api');
    expect(projectConfig.metadata).toMatchObject({
      apiName: 'TestApi',
      apiType: 'orpc',
      auth: 'iam',
      infra: 'rest-lambda',
      integrationPattern: 'isolated',
      iac: 'cdk',
    });
    expect(projectConfig.targets?.serve).toBeDefined();
    expect(projectConfig.targets?.dev).toBeDefined();
    expect(projectConfig.targets?.emulate).toBeDefined();
    expect(projectConfig.targets?.bundle).toBeDefined();

    const pkgJson = JSON.parse(
      tree.read('apps/test-api/package.json', 'utf-8') ?? '{}',
    );
    expect(pkgJson.dependencies).toMatchObject({
      '@orpc/server': 'catalog:',
      '@orpc/client': 'catalog:',
      '@orpc/contract': 'catalog:',
      '@orpc/openapi': 'catalog:',
      '@orpc/zod': 'catalog:',
      zod: 'catalog:',
      '@aws-lambda-powertools/logger': 'catalog:',
      '@aws-lambda-powertools/metrics': 'catalog:',
      '@aws-lambda-powertools/tracer': 'catalog:',
      aws4fetch: 'catalog:',
      '@aws-sdk/credential-providers': 'catalog:',
    });
    expect(pkgJson.devDependencies).toMatchObject({
      '@types/aws-lambda': 'catalog:',
    });

    for (const file of [
      'apps/test-api/src/index.ts',
      'apps/test-api/src/init.ts',
      'apps/test-api/src/router.ts',
      'apps/test-api/src/handler.ts',
      'apps/test-api/src/local-server.ts',
      'apps/test-api/src/openapi.ts',
      'apps/test-api/src/client/index.ts',
      'apps/test-api/src/procedures/echo.ts',
      'apps/test-api/src/schema/index.ts',
      'apps/test-api/src/schema/echo.ts',
      'apps/test-api/src/middleware/index.ts',
      'apps/test-api/src/middleware/error.ts',
      'apps/test-api/src/middleware/logger.ts',
      'apps/test-api/src/middleware/metrics.ts',
      'apps/test-api/src/middleware/tracer.ts',
    ]) {
      expect(tree.exists(file), `Missing ${file}`).toBe(true);
    }

    const handler = tree.read('apps/test-api/src/handler.ts', 'utf-8') ?? '';
    expect(handler).toContain("from '@orpc/server/aws-lambda'");
    expect(handler).toContain('awslambda.streamifyResponse');
    expect(handler).toContain('normalizeRestEventToV2');

    const openapi = tree.read('apps/test-api/src/openapi.ts', 'utf-8') ?? '';
    expect(openapi).toContain("from '@orpc/openapi'");
    expect(openapi).toContain("from '@orpc/zod/zod4'");
    expect(openapi).toContain('ZodToJsonSchemaConverter');

    expect(
      tree.exists('packages/common/constructs/src/core/api/orpc-utils.ts'),
    ).toBe(true);
    const construct =
      tree.read(
        'packages/common/constructs/src/app/apis/test-api.ts',
        'utf-8',
      ) ?? '';
    expect(construct).toContain('routerToOperations');
    expect(construct).toContain('RestApi');
  });

  it('should generate http-lambda with buffered Fetch adapter and IAM event typing', async () => {
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'http-lambda',
      auth: 'iam',
      integrationPattern: 'isolated',
      iac: 'cdk',
    });

    const handler = tree.read('apps/test-api/src/handler.ts', 'utf-8') ?? '';
    expect(handler).toContain("from '@orpc/server/fetch'");
    expect(handler).toContain('APIGatewayProxyEventV2WithIAMAuthorizer');
    expect(handler).toContain('APIGatewayProxyStructuredResultV2');
    expect(handler).not.toContain('awslambda.streamifyResponse');

    expect(
      tree.exists('packages/common/constructs/src/core/api/http-api.ts'),
    ).toBe(true);
    expect(
      tree.exists('packages/common/constructs/src/core/api/rest-api.ts'),
    ).toBe(false);
  });

  it('should generate shared integration pattern for CDK', async () => {
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'rest-lambda',
      auth: 'iam',
      integrationPattern: 'shared',
      iac: 'cdk',
    });

    const construct =
      tree.read(
        'packages/common/constructs/src/app/apis/test-api.ts',
        'utf-8',
      ) ?? '';
    expect(construct).toContain('IntegrationBuilder');
    expect(construct).toContain("pattern: 'shared'");
  });

  it('should support cognito auth in client, handler types, and constructs', async () => {
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'http-lambda',
      auth: 'cognito',
      integrationPattern: 'isolated',
      iac: 'cdk',
    });

    const handler = tree.read('apps/test-api/src/handler.ts', 'utf-8') ?? '';
    expect(handler).toContain('APIGatewayProxyEventV2WithJWTAuthorizer');

    const client =
      tree.read('apps/test-api/src/client/index.ts', 'utf-8') ?? '';
    expect(client).toContain(`Authorization: \`Bearer ${'$'}{config.token}\``);
    expect(client).not.toContain('aws4fetch');

    const pkgJson = JSON.parse(
      tree.read('apps/test-api/package.json', 'utf-8') ?? '{}',
    );
    expect(pkgJson.dependencies.aws4fetch).toBeUndefined();
    expect(
      pkgJson.dependencies['@aws-sdk/credential-providers'],
    ).toBeUndefined();

    const construct =
      tree.read(
        'packages/common/constructs/src/app/apis/test-api.ts',
        'utf-8',
      ) ?? '';
    expect(construct).toContain('HttpUserPoolAuthorizer');
  });

  it('should support custom auth authorizer for REST and HTTP APIs', async () => {
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'rest-lambda',
      auth: 'custom',
      integrationPattern: 'isolated',
      iac: 'cdk',
    });

    expect(tree.exists('apps/test-api/src/authorizer.ts')).toBe(true);
    const pkgJson = JSON.parse(
      tree.read('apps/test-api/package.json', 'utf-8') ?? '{}',
    );
    expect(pkgJson.dependencies['@middy/core']).toBe('catalog:');
    expect(pkgJson.dependencies['@aws-lambda-powertools/parser']).toBe(
      'catalog:',
    );
    expect(tree.read('apps/test-api/rolldown.config.ts', 'utf-8')).toContain(
      'src/authorizer.ts',
    );
    expect(
      tree.read('packages/common/constructs/src/app/apis/test-api.ts', 'utf-8'),
    ).toContain('AuthorizationType.CUSTOM');
  });

  it('should generate Terraform modules and isolated operations generator', async () => {
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'rest-lambda',
      auth: 'cognito',
      integrationPattern: 'isolated',
      iac: 'terraform',
    });

    expect(tree.exists('apps/test-api/scripts/generate-operations.ts')).toBe(
      true,
    );
    const script =
      tree.read('apps/test-api/scripts/generate-operations.ts', 'utf-8') ?? '';
    expect(script).toContain('traverseContractProcedures');
    expect(script).toContain('toHttpPath');

    const tf =
      tree.read(
        'packages/common/terraform/src/app/apis/test-api/test-api.tf',
        'utf-8',
      ) ?? '';
    expect(tf).toContain('rest_api');
    expect(tf).toContain('generated/test-api/operations.json');

    const config = readProjectConfiguration(tree, '@proj/test-api');
    expect(config.targets?.operations).toBeDefined();
  });

  it('should skip infrastructure generation when infra is none', async () => {
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'none',
      auth: 'iam',
      iac: 'cdk',
    });

    expect(tree.exists('packages/common/constructs')).toBe(false);
    expect(tree.exists('packages/common/terraform')).toBe(false);
    const config = readProjectConfiguration(tree, '@proj/test-api');
    expect(config.targets?.bundle).toBeUndefined();
    expect(config.targets?.serve).toBeDefined();
    expect(config.targets?.dev).toBeDefined();
  });

  it('should escalate from infra none to rest-lambda while preserving user edits', async () => {
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'none',
      auth: 'iam',
      iac: 'cdk',
    });

    const customEcho =
      '// custom user procedure\nexport const echo = {} as any;\n';
    tree.write('apps/test-api/src/procedures/echo.ts', customEcho);

    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'rest-lambda',
      auth: 'iam',
      iac: 'cdk',
    });

    expect(tree.read('apps/test-api/src/procedures/echo.ts', 'utf-8')).toBe(
      customEcho,
    );
    expect(
      tree.exists('packages/common/constructs/src/app/apis/test-api.ts'),
    ).toBe(true);
    const config = readProjectConfiguration(tree, '@proj/test-api');
    expect(config.targets?.bundle).toBeDefined();
  });

  it('should be idempotent on re-run and preserve existing user source files', async () => {
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'http-lambda',
      auth: 'iam',
      iac: 'cdk',
    });

    const firstProjectJson = tree.read('apps/test-api/project.json', 'utf-8');
    const customRouter = '// custom router\nexport const appRouter = {};\n';
    tree.write('apps/test-api/src/router.ts', customRouter);

    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'http-lambda',
      auth: 'iam',
      iac: 'cdk',
    });

    expect(tree.read('apps/test-api/project.json', 'utf-8')).toBe(
      firstProjectJson,
    );
    expect(tree.read('apps/test-api/src/router.ts', 'utf-8')).toBe(
      customRouter,
    );
  });

  it('should reject CommonJS workspaces before creating any project files', async () => {
    updateJson(tree, 'package.json', (pkg) => ({
      ...pkg,
      type: 'commonjs',
    }));
    const changesBefore = tree.listChanges().length;

    await expect(
      tsOrpcApiGenerator(tree, {
        name: 'TestApi',
        directory: 'apps',
        infra: 'rest-lambda',
        auth: 'iam',
        iac: 'cdk',
      }),
    ).rejects.toThrow(/requires an ESM workspace/i);

    expect(tree.exists('apps/test-api')).toBe(false);
    expect(tree.exists('packages/common')).toBe(false);
    expect(tree.listChanges()).toHaveLength(changesBefore);
  });

  it('should reject workspaces without type: module (default CJS) before creating files', async () => {
    updateJson(tree, 'package.json', (pkg) => {
      const copy = { ...pkg };
      delete copy.type;
      return copy;
    });

    await expect(
      tsOrpcApiGenerator(tree, {
        name: 'TestApi',
        directory: 'apps',
        infra: 'http-lambda',
        auth: 'iam',
        iac: 'cdk',
      }),
    ).rejects.toThrow(/requires an ESM workspace/i);

    expect(tree.exists('apps/test-api')).toBe(false);
    expect(tree.exists('packages/common')).toBe(false);
  });

  it('should add generator metrics if shared constructs app exists', async () => {
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'rest-lambda',
      auth: 'iam',
      iac: 'cdk',
    });

    expectHasMetricTags(tree, ORPC_BACKEND_GENERATOR_INFO.metric);
  });

  it('should assign unique ports when generating multiple oRPC APIs', async () => {
    await tsOrpcApiGenerator(tree, {
      name: 'ApiOne',
      directory: 'apps',
      infra: 'none',
      auth: 'iam',
      iac: 'cdk',
    });
    await tsOrpcApiGenerator(tree, {
      name: 'ApiTwo',
      directory: 'apps',
      infra: 'none',
      auth: 'iam',
      iac: 'cdk',
    });

    const oneServer =
      tree.read('apps/api-one/src/local-server.ts', 'utf-8') ?? '';
    const twoServer =
      tree.read('apps/api-two/src/local-server.ts', 'utf-8') ?? '';
    expect(oneServer).toContain('2022');
    expect(twoServer).toContain('2023');
  });

  it('should add an emulate target that runs serve against the emulator', async () => {
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'http-lambda',
      auth: 'iam',
      integrationPattern: 'isolated',
      iac: 'cdk',
    });

    const projectConfig = readProjectConfiguration(tree, '@proj/test-api');
    expect(projectConfig.targets?.serve).toBeDefined();
    expect(projectConfig.targets?.dev).toBeDefined();
    expect(projectConfig.targets?.emulate?.executor).toBe('nx:run-commands');
    expect(projectConfig.targets?.emulate?.continuous).toBe(true);
    expect(projectConfig.targets?.emulate?.options?.commands).toEqual([
      'tsx ../../packages/common/scripts/src/emulator/emulate.ts tsx --watch src/local-server.ts',
    ]);
    // LOCAL_DEV makes `dev` use a local container, so `emulate` must leave it
    // unset to route vended clients through AWS_ENDPOINT_URL to the emulator.
    expect(
      projectConfig.targets?.emulate?.options?.env ?? {},
    ).not.toHaveProperty('LOCAL_DEV');
    expect(tree.exists('packages/common/scripts/src/emulator/emulate.ts')).toBe(
      true,
    );

    const scriptsPkg = JSON.parse(
      tree.read('packages/common/scripts/package.json', 'utf-8') ?? '{}',
    );
    expect(
      scriptsPkg.dependencies?.['@aws-sdk/client-appconfig'],
    ).toBeDefined();
    const rootPkg = JSON.parse(tree.read('package.json', 'utf-8') ?? '{}');
    expect(rootPkg.devDependencies?.tsx).toBeDefined();
  });

  it('should add an emulate target with no infrastructure', async () => {
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'none',
      auth: 'iam',
      iac: 'cdk',
    });

    const projectConfig = readProjectConfiguration(tree, '@proj/test-api');
    expect(projectConfig.targets?.serve).toBeDefined();
    expect(projectConfig.targets?.dev).toBeDefined();
    expect(projectConfig.targets?.emulate?.options?.commands).toEqual([
      'tsx ../../packages/common/scripts/src/emulator/emulate.ts tsx --watch src/local-server.ts',
    ]);
  });

  it('should preserve emulate dependsOn added by connection generators when re-run', async () => {
    const options = {
      name: 'TestApi',
      directory: 'apps',
      infra: 'http-lambda' as const,
      auth: 'iam' as const,
      integrationPattern: 'isolated' as const,
      iac: 'cdk' as const,
    };

    await tsOrpcApiGenerator(tree, options);

    const projectConfig = readProjectConfiguration(tree, '@proj/test-api');
    if (!projectConfig.targets?.emulate) {
      throw new Error('Expected emulate target to be configured');
    }
    projectConfig.targets.emulate.dependsOn = [
      { projects: ['@proj/my-table'], target: 'emulate' },
    ];
    updateProjectConfiguration(tree, '@proj/test-api', projectConfig);

    await tsOrpcApiGenerator(tree, options);

    const updatedConfig = readProjectConfiguration(tree, '@proj/test-api');
    expect(updatedConfig.targets?.emulate?.dependsOn).toEqual([
      { projects: ['@proj/my-table'], target: 'emulate' },
    ]);
  });
});
