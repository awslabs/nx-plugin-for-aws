/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { readJson, type Tree } from '@nx/devkit';
import {
  ensureAwsNxPluginConfig,
  updateAwsNxPluginConfig,
} from '../../../utils/config/utils.js';
import { declareDependencies } from '../../../utils/declared-dependencies.js';
import { expectHasMetricTags } from '../../../utils/metrics-assertions.js';
import {
  SHARED_CONSTRUCTS_DEPENDENCIES,
  sharedConstructsGenerator,
} from '../../../utils/shared-constructs.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import { terraformLambdaRuntime } from '../../../utils/versions.js';
import {
  TS_SMITHY_API_GENERATOR_INFO,
  tsSmithyApiGenerator,
} from './generator.js';

const sharedConstructsDeclaration = declareDependencies()({
  ts: [...SHARED_CONSTRUCTS_DEPENDENCIES],
});

describe('tsSmithyApiGenerator', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
  });

  it('should generate smithy ts api with default options', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
    });

    // Verify model project structure
    expect(tree.exists('test-api/model')).toBeTruthy();
    expect(tree.exists('test-api/model/src')).toBeTruthy();
    expect(tree.exists('test-api/model/src/main.smithy')).toBeTruthy();
    expect(
      tree.exists('test-api/model/src/operations/echo.smithy'),
    ).toBeTruthy();
    expect(tree.exists('test-api/model/ssdk.rolldown.config.mjs')).toBeTruthy();
    expect(tree.exists('test-api/model/smithy-build.json')).toBeTruthy();
    expect(tree.exists('test-api/model/project.json')).toBeTruthy();
    // The model builds with the Smithy CLI, not a container image
    expect(tree.exists('test-api/model/build.Dockerfile')).toBeFalsy();

    // Verify backend project structure
    expect(tree.exists('test-api/backend')).toBeTruthy();
    expect(tree.exists('test-api/backend/src')).toBeTruthy();
    expect(tree.exists('test-api/backend/src/handler.ts')).toBeTruthy();
    expect(tree.exists('test-api/backend/src/local-server.ts')).toBeTruthy();
    expect(tree.exists('test-api/backend/src/service.ts')).toBeTruthy();
    expect(tree.exists('test-api/backend/src/context.ts')).toBeTruthy();
    expect(tree.exists('test-api/backend/src/operations')).toBeTruthy();
    expect(tree.exists('test-api/backend/src/operations/echo.ts')).toBeTruthy();
    expect(tree.exists('test-api/backend/project.json')).toBeTruthy();

    // Verify shared constructs added
    expect(tree.exists('packages/common/constructs')).toBeTruthy();

    // Verify model project configuration
    const modelProjectConfig = readJson(tree, 'test-api/model/project.json');
    expect(modelProjectConfig.name).toBe('@proj/test-api-model');
    expect(modelProjectConfig.metadata.backendProject).toBe('@proj/test-api');

    // Verify backend project configuration
    const backendProjectConfig = readJson(
      tree,
      'test-api/backend/project.json',
    );
    expect(backendProjectConfig.name).toBe('@proj/test-api');
    expect(backendProjectConfig.targets.build).toBeDefined();
    expect(backendProjectConfig.targets.compile).toBeDefined();
    expect(backendProjectConfig.targets.serve).toBeDefined();
    expect(backendProjectConfig.targets['copy-ssdk']).toBeDefined();
    expect(backendProjectConfig.targets['watch-copy-ssdk']).toBeDefined();
    expect(backendProjectConfig.metadata.modelProject).toBe(
      '@proj/test-api-model',
    );

    // Create snapshots of generated files
    expect(
      tree.read('test-api/backend/src/handler.ts', 'utf-8'),
    ).toMatchSnapshot('handler.ts');
    expect(
      tree.read('test-api/backend/src/local-server.ts', 'utf-8'),
    ).toMatchSnapshot('local-server.ts');
    expect(
      tree.read('test-api/backend/src/service.ts', 'utf-8'),
    ).toMatchSnapshot('service.ts');
    expect(
      tree.read('test-api/backend/src/context.ts', 'utf-8'),
    ).toMatchSnapshot('context.ts');
    expect(
      tree.read('test-api/backend/src/operations/echo.ts', 'utf-8'),
    ).toMatchSnapshot('echo.ts');
    expect(tree.read('test-api/backend/project.json', 'utf-8')).toMatchSnapshot(
      'backend-project.json',
    );
    expect(tree.read('test-api/model/project.json', 'utf-8')).toMatchSnapshot(
      'model-project.json',
    );
  });

  it('should generate smithy ts api with custom directory', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      directory: 'apis',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
    });

    // Verify directory structure
    expect(tree.exists('apis/test-api/model')).toBeTruthy();
    expect(tree.exists('apis/test-api/backend')).toBeTruthy();
  });

  it('should generate smithy ts api with IAM auth', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'iam',
      iac: 'cdk',
    });

    // Verify infrastructure files for IAM auth
    expect(
      tree.exists('packages/common/constructs/src/app/apis/test-api.ts'),
    ).toBeTruthy();
    expect(
      tree.exists('packages/common/constructs/src/core/api/rest-api.ts'),
    ).toBeTruthy();

    const infraFile = tree.read(
      'packages/common/constructs/src/app/apis/test-api.ts',
      'utf-8',
    );
    expect(infraFile).toContain('IAM');

    // Verify backend project metadata
    const backendProjectConfig = readJson(
      tree,
      'test-api/backend/project.json',
    );
    expect(backendProjectConfig.metadata.auth).toBe('iam');

    expect(
      tree.read('packages/common/constructs/src/app/apis/test-api.ts', 'utf-8'),
    ).toMatchSnapshot('iam-auth-infra.ts');
  });

  it('should generate smithy ts api with Cognito auth', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'cognito',
      iac: 'cdk',
    });

    // Verify infrastructure files for Cognito auth
    expect(
      tree.exists('packages/common/constructs/src/app/apis/test-api.ts'),
    ).toBeTruthy();
    expect(
      tree.exists('packages/common/constructs/src/core/api/rest-api.ts'),
    ).toBeTruthy();

    const infraFile = tree.read(
      'packages/common/constructs/src/app/apis/test-api.ts',
      'utf-8',
    );
    expect(infraFile).toContain('Cognito');

    // Verify backend project metadata
    const backendProjectConfig = readJson(
      tree,
      'test-api/backend/project.json',
    );
    expect(backendProjectConfig.metadata.auth).toBe('cognito');

    expect(
      tree.read('packages/common/constructs/src/app/apis/test-api.ts', 'utf-8'),
    ).toMatchSnapshot('cognito-auth-infra.ts');
  });

  it('should generate a shared router lambda for REST APIs when using the shared integration pattern', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      integrationPattern: 'shared',
      auth: 'iam',
      iac: 'cdk',
    });

    const appApiContent = tree.read(
      'packages/common/constructs/src/app/apis/test-api.ts',
      'utf-8',
    );

    expect(appApiContent).toContain("pattern: 'shared'");
    expect(appApiContent).toContain('scopePermissionToMethod: false');
    expect(appApiContent).not.toContain(
      'responseTransferMode: ResponseTransferMode.STREAM',
    );
  });

  it('should generate smithy ts api with Terraform provider', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'terraform',
    });

    // Verify Terraform infrastructure files
    expect(tree.exists('packages/common/terraform')).toBeTruthy();
    expect(
      tree.exists(
        'packages/common/terraform/src/core/api/rest-api/rest-api.tf',
      ),
    ).toBeTruthy();
    expect(
      tree.exists(
        'packages/common/terraform/src/app/apis/test-api/test-api.tf',
      ),
    ).toBeTruthy();

    expect(
      tree.read(
        'packages/common/terraform/src/core/api/rest-api/rest-api.tf',
        'utf-8',
      ),
    ).toMatchSnapshot('terraform-infra.tf');
  });

  it('should generate smithy ts api with Terraform provider and None auth', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'terraform',
    });

    // Verify Terraform infrastructure files
    expect(tree.exists('packages/common/terraform')).toBeTruthy();
    expect(
      tree.exists(
        'packages/common/terraform/src/core/api/rest-api/rest-api.tf',
      ),
    ).toBeTruthy();
    expect(
      tree.exists(
        'packages/common/terraform/src/app/apis/test-api/test-api.tf',
      ),
    ).toBeTruthy();

    // Verify backend project metadata
    const backendProjectConfig = readJson(
      tree,
      'test-api/backend/project.json',
    );
    expect(backendProjectConfig.metadata.auth).toBe('custom');

    expect(
      tree.read(
        'packages/common/terraform/src/app/apis/test-api/test-api.tf',
        'utf-8',
      ),
    ).toMatchSnapshot('none-auth-terraform.tf');
  });

  it('should generate smithy ts api with custom namespace', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      namespace: 'com.example.custom',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
    });

    const mainSmithy = tree.read('test-api/model/src/main.smithy', 'utf-8');
    expect(mainSmithy).toContain('namespace com.example.custom');
    expect(mainSmithy).toMatchSnapshot('custom-namespace-main.smithy');
  });

  it('should configure proper build dependencies between model and backend', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
    });

    const backendProjectConfig = readJson(
      tree,
      'test-api/backend/project.json',
    );

    // Verify copy-ssdk target depends on model build
    expect(backendProjectConfig.targets['copy-ssdk'].dependsOn).toContain(
      '@proj/test-api-model:build',
    );

    // Verify compile target depends on copy-ssdk
    expect(backendProjectConfig.targets.compile.dependsOn).toContain(
      'copy-ssdk',
    );

    // Verify serve target depends on copy-ssdk and watch-copy-ssdk
    expect(backendProjectConfig.targets.serve.dependsOn).toContain('copy-ssdk');
    expect(backendProjectConfig.targets.serve.dependsOn).toContain(
      'watch-copy-ssdk',
    );

    // Verify copy-ssdk configuration
    const copySsdkTarget = backendProjectConfig.targets['copy-ssdk'];
    expect(copySsdkTarget.executor).toBe('nx:run-commands');
    expect(copySsdkTarget.cache).toBe(true);
    expect(copySsdkTarget.outputs).toContain('{projectRoot}/src/generated');

    // Verify watch-copy-ssdk configuration
    const watchCopySsdkTarget = backendProjectConfig.targets['watch-copy-ssdk'];
    expect(watchCopySsdkTarget.executor).toBe('nx:run-commands');
    expect(watchCopySsdkTarget.continuous).toBe(true);
    expect(watchCopySsdkTarget.options.command).toContain('nx watch');
    expect(watchCopySsdkTarget.options.command).toContain(
      '@proj/test-api-model',
    );
  });

  it('should configure serve target for local development', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
    });

    const backendProjectConfig = readJson(
      tree,
      'test-api/backend/project.json',
    );
    const serveTarget = backendProjectConfig.targets.serve;

    expect(serveTarget.executor).toBe('nx:run-commands');
    expect(serveTarget.continuous).toBe(true);
    expect(serveTarget.options.command).toContain(
      'tsx --watch src/local-server.ts',
    );
    expect(serveTarget.options.cwd).toBe('{projectRoot}');

    const devTarget = backendProjectConfig.targets['dev'];
    expect(devTarget.executor).toBe('nx:run-commands');
    expect(devTarget.continuous).toBe(true);
    expect(devTarget.options.command).toContain(
      'tsx --watch src/local-server.ts',
    );
    expect(devTarget.options.cwd).toBe('{projectRoot}');
    expect(devTarget.options.env).toEqual({ LOCAL_DEV: 'true' });
  });

  it('should configure an emulate target that runs serve against the AWS Emulator', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
    });

    const backendProjectConfig = readJson(
      tree,
      'test-api/backend/project.json',
    );
    const emulateTarget = backendProjectConfig.targets.emulate;

    expect(emulateTarget.executor).toBe('nx:run-commands');
    expect(emulateTarget.continuous).toBe(true);
    // The generated SSDK is copied and watched for the emulated server too.
    expect(emulateTarget.dependsOn).toEqual(['copy-ssdk', 'watch-copy-ssdk']);
    // Written back in the shape `serve` uses, which here is one `command`.
    expect(emulateTarget.options.command).toBe(
      'tsx ../../packages/common/scripts/src/emulator/emulate.ts tsx --watch src/local-server.ts',
    );
    expect(emulateTarget.options.commands).toBeUndefined();
    expect(emulateTarget.options.cwd).toBe('{projectRoot}');
    // What distinguishes it from `dev`: the API takes its deployed code path,
    // reading its runtime configuration from the emulator's AppConfig.
    expect(emulateTarget.options.env ?? {}).not.toHaveProperty('LOCAL_DEV');

    // The scripts the target runs are vended into the shared scripts package.
    expect(
      tree.exists('packages/common/scripts/src/emulator/emulate.ts'),
    ).toBeTruthy();
    expect(
      readJson(tree, 'packages/common/scripts/package.json').dependencies,
    ).toHaveProperty('@aws-sdk/client-appconfig');
    // tsx runs the wrapper from the workspace root.
    expect(readJson(tree, 'package.json').devDependencies).toHaveProperty(
      'tsx',
    );
  });

  it('should bind the local server to loopback unless HOST is set', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'iam',
      iac: 'cdk',
    });

    const localServer = tree.read(
      'test-api/backend/src/local-server.ts',
      'utf-8',
    );
    expect(localServer).toContain(
      "const HOST = process.env.HOST || '127.0.0.1'",
    );
    expect(localServer).toContain('server.listen(PORT, HOST)');
  });

  it('should add dependencies to package.json', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
    });

    // Runtime dependencies and the @types stub live in the backend project's
    // own package.json; tsx (build tooling) stays at the workspace root.
    const packageJson = readJson(tree, 'test-api/backend/package.json');

    // Verify runtime dependencies
    expect(packageJson.dependencies).toHaveProperty(
      '@smithy/server-apigateway',
    );
    expect(packageJson.dependencies).toHaveProperty('@smithy/server-node');
    expect(packageJson.dependencies).toHaveProperty('@middy/core');

    // Powertools
    expect(packageJson.dependencies).toHaveProperty(
      '@aws-lambda-powertools/metrics',
    );
    expect(packageJson.dependencies).toHaveProperty(
      '@aws-lambda-powertools/tracer',
    );
    expect(packageJson.dependencies).toHaveProperty(
      '@aws-lambda-powertools/logger',
    );

    // The @types stub backs the backend's type imports.
    expect(packageJson.devDependencies).toHaveProperty('@types/aws-lambda');
    // tsx is used by the serve and dev targets to run the local server
    expect(readJson(tree, 'package.json').devDependencies).toHaveProperty(
      'tsx',
    );
  });

  it('should configure git ignores for generated code', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
    });

    // Verify .gitignore
    const gitignore = tree.read('test-api/backend/.gitignore', 'utf-8');
    expect(gitignore).toContain('src/generated');

    expect(gitignore).toMatchSnapshot('gitignore');
  });

  it('should configure bundle target', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
    });

    const backendProjectConfig = readJson(
      tree,
      'test-api/backend/project.json',
    );
    expect(backendProjectConfig.targets.bundle).toBeDefined();

    const bundleTarget = backendProjectConfig.targets.bundle;
    expect(bundleTarget.executor).toBe('nx:run-commands');
    expect(bundleTarget.options.command).toEqual(
      'rolldown -c rolldown.config.ts',
    );

    const rolldownConfig = tree.read(
      'test-api/backend/rolldown.config.ts',
      'utf-8',
    );

    expect(rolldownConfig).toContain('defineConfig');
    expect(rolldownConfig).toContain('src/handler.ts');
    expect(rolldownConfig).toContain(
      '../../dist/test-api/backend/bundle/index.js',
    );
    // AWS SDK is provided by lambda runtime
    expect(rolldownConfig).toContain('external: [/@aws-sdk\\/.*/]');
  });

  it('should add generator metadata to backend project configuration', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'iam',
      iac: 'cdk',
    });

    const backendProjectConfig = readJson(
      tree,
      'test-api/backend/project.json',
    );
    expect(backendProjectConfig.metadata).toHaveProperty(
      'generator',
      TS_SMITHY_API_GENERATOR_INFO.id,
    );
    expect(backendProjectConfig.metadata).toHaveProperty('apiName', 'test-api');
    expect(backendProjectConfig.metadata).toHaveProperty('auth', 'iam');
    expect(backendProjectConfig.metadata).toHaveProperty(
      'modelProject',
      '@proj/test-api-model',
    );
  });

  it('should add generator metric to app.ts when shared constructs exist', async () => {
    // Set up test tree with shared constructs
    await sharedConstructsGenerator(
      tree,
      { iac: 'cdk' },
      sharedConstructsDeclaration,
    );

    // Call the generator function
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
    });

    // Verify the metric was added to app.ts
    expectHasMetricTags(tree, TS_SMITHY_API_GENERATOR_INFO.metric);
  });

  it('should assign unique port for local server', async () => {
    // Generate first API
    await tsSmithyApiGenerator(tree, {
      name: 'api-one',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
    });

    // Generate second API
    await tsSmithyApiGenerator(tree, {
      name: 'api-two',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
    });

    // Check metadata ports instead of parsing files
    const apiOneConfig = readJson(tree, 'api-one/backend/project.json');
    const apiTwoConfig = readJson(tree, 'api-two/backend/project.json');

    expect(apiOneConfig.metadata.ports).toBeDefined();
    expect(apiTwoConfig.metadata.ports).toBeDefined();
    expect(apiOneConfig.metadata.ports[0]).not.toBe(
      apiTwoConfig.metadata.ports[0],
    );
  });

  it('should be idempotent when re-run with same options', async () => {
    const options = {
      name: 'test-api',
      infra: 'rest-lambda' as const,
      auth: 'custom' as const,
      iac: 'cdk' as const,
    };
    await tsSmithyApiGenerator(tree, options);
    const firstBackendJson = tree.read(
      'test-api/backend/project.json',
      'utf-8',
    );

    await tsSmithyApiGenerator(tree, options);
    const secondBackendJson = tree.read(
      'test-api/backend/project.json',
      'utf-8',
    );

    const backendConfig = JSON.parse(secondBackendJson);
    expect(backendConfig.metadata.ports).toHaveLength(1);
    expect(secondBackendJson).toEqual(firstBackendJson);
  });

  it('should preserve user-authored implementation files when re-run', async () => {
    const options = {
      name: 'test-api',
      infra: 'rest-lambda' as const,
      auth: 'custom' as const,
      iac: 'cdk' as const,
    };
    await tsSmithyApiGenerator(tree, options);

    // Stand in for what the guide has the reader write: a registered operation,
    // a context carrying the caller's identity, and both entrypoints supplying it.
    const userOwned = {
      'test-api/backend/src/service.ts': `import { ServiceContext } from './context.js';
import { TestApiService } from './generated/ssdk/index.js';
import { Echo } from './operations/echo.js';
import { GetUser } from './operations/get-user.js';

export const Service: TestApiService<ServiceContext> = {
  Echo,
  GetUser,
};
`,
      'test-api/backend/src/context.ts': '// MY CUSTOM CONTEXT\n',
      'test-api/backend/src/operations/echo.ts': '// MY CUSTOM ECHO\n',
      'test-api/backend/src/operations/get-user.ts':
        'export const GetUser = 1;\n',
      'test-api/backend/src/handler.ts': '// MY CUSTOM HANDLER\n',
      'test-api/backend/src/local-server.ts': '// MY CUSTOM LOCAL SERVER\n',
      'test-api/backend/src/index.ts': '// MY CUSTOM BARREL\n',
    };
    Object.entries(userOwned).forEach(([path, contents]) =>
      tree.write(path, contents),
    );

    await tsSmithyApiGenerator(tree, options);

    Object.entries(userOwned).forEach(([path, contents]) =>
      expect(tree.read(path, 'utf-8')).toBe(contents),
    );
  });

  it('should configure OpenAPI metadata generation target', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
    });

    // Verify shared constructs has OpenAPI metadata target
    const sharedConstructsConfig = readJson(
      tree,
      'packages/common/constructs/project.json',
    );
    expect(
      sharedConstructsConfig.targets['generate:test-api-metadata'],
    ).toBeDefined();

    const openApiTarget =
      sharedConstructsConfig.targets['generate:test-api-metadata'];
    expect(openApiTarget.dependsOn).toContain('@proj/test-api-model:build');
    expect(openApiTarget.executor).toBe('@aws/nx-plugin:open-api-codegen');
    expect(openApiTarget.options).toEqual({
      generator: 'ts-metadata',
      openApiSpecPath: 'dist/test-api/model/build/openapi/openapi.json',
      outputPath: 'packages/common/constructs/src/generated/test-api',
    });
  });

  it('should handle kebab-case API names correctly', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'my-test-api',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
    });

    // Verify model project name
    expect(tree.exists('my-test-api/model')).toBeTruthy();

    // Verify backend project name
    expect(tree.exists('my-test-api/backend')).toBeTruthy();

    // Verify service name in Smithy model
    const mainSmithy = tree.read('my-test-api/model/src/main.smithy', 'utf-8');
    expect(mainSmithy).toContain('service MyTestApi');
    expect(mainSmithy).toContain('@title("MyTestApi")');

    // Verify handler uses correct class name
    const handler = tree.read('my-test-api/backend/src/handler.ts', 'utf-8');
    expect(handler).toContain('MyTestApi');

    expect(mainSmithy).toMatchSnapshot('kebab-case-main.smithy');
    expect(handler).toMatchSnapshot('kebab-case-handler.ts');
  });

  describe('terraform iac', () => {
    it('should generate terraform files for REST API with IAM auth and snapshot them', async () => {
      await tsSmithyApiGenerator(tree, {
        name: 'test-api',
        infra: 'rest-lambda',
        auth: 'iam',
        iac: 'terraform',
      });

      // Find all terraform files
      const allFiles = tree.listChanges().map((f) => f.path);
      const terraformFiles = allFiles.filter(
        (f) => f.includes('terraform') && f.endsWith('.tf'),
      );

      // Verify terraform files are created
      expect(terraformFiles.length).toBeGreaterThan(0);

      // Find the specific terraform files
      const coreApiFile = terraformFiles.find((f) => f.includes('rest-api'));
      const appApiFile = terraformFiles.find((f) => f.includes('test-api'));

      expect(coreApiFile).toBeDefined();
      expect(appApiFile).toBeDefined();

      // Read terraform file contents
      const coreApiContent = tree.read(coreApiFile!, 'utf-8');
      const appApiContent = tree.read(appApiFile!, 'utf-8');

      // Verify IAM auth configuration
      expect(appApiContent).toContain('authorization = "AWS_IAM"');
      expect(appApiContent).not.toContain('variable "user_pool_id"');

      // Verify Smithy-specific handler configuration
      expect(appApiContent).toMatch(/handler\s+=\s+"index\.handler"/);
      expect(appApiContent).toMatch(
        new RegExp(`runtime\\s+=\\s+"${terraformLambdaRuntime('node')}"`),
      );

      // Snapshot terraform files
      const terraformFileContents = {
        'rest-api.tf': coreApiContent,
        'test-api.tf': appApiContent,
      };

      expect(terraformFileContents).toMatchSnapshot('terraform-rest-iam-files');
    });

    it('should generate terraform files for REST API with Cognito auth and snapshot them', async () => {
      await tsSmithyApiGenerator(tree, {
        name: 'test-api',
        infra: 'rest-lambda',
        auth: 'cognito',
        iac: 'terraform',
      });

      // Find all terraform files
      const allFiles = tree.listChanges().map((f) => f.path);
      const terraformFiles = allFiles.filter(
        (f) => f.includes('terraform') && f.endsWith('.tf'),
      );

      // Verify terraform files are created
      expect(terraformFiles.length).toBeGreaterThan(0);

      // Find the specific terraform files
      const coreApiFile = terraformFiles.find((f) => f.includes('rest-api'));
      const appApiFile = terraformFiles.find((f) => f.includes('test-api'));

      expect(coreApiFile).toBeDefined();
      expect(appApiFile).toBeDefined();

      // Read terraform file contents
      const coreApiContent = tree.read(coreApiFile!, 'utf-8');
      const appApiContent = tree.read(appApiFile!, 'utf-8');

      // Verify Cognito auth configuration
      expect(appApiContent).toContain('variable "user_pool_id"');
      expect(appApiContent).toContain('variable "user_pool_client_ids"');
      expect(appApiContent).toContain('authorization = "COGNITO_USER_POOLS"');

      // Verify Smithy-specific handler configuration
      expect(appApiContent).toMatch(/handler\s+=\s+"index\.handler"/);
      expect(appApiContent).toMatch(
        new RegExp(`runtime\\s+=\\s+"${terraformLambdaRuntime('node')}"`),
      );

      // Snapshot terraform files
      const terraformFileContents = {
        'rest-api.tf': coreApiContent,
        'test-api.tf': appApiContent,
      };

      expect(terraformFileContents).toMatchSnapshot(
        'terraform-rest-cognito-files',
      );
    });

    it('should configure project targets and dependencies correctly for terraform', async () => {
      await tsSmithyApiGenerator(tree, {
        name: 'test-api',
        infra: 'rest-lambda',
        auth: 'iam',
        iac: 'terraform',
      });

      // Check that shared terraform project has build dependency on the API project
      const sharedTerraformConfig = readJson(
        tree,
        'packages/common/terraform/project.json',
      );

      expect(sharedTerraformConfig.targets.build.dependsOn).toContain(
        '@proj/test-api:build',
      );

      // Verify that CDK-specific metadata generation targets are NOT added for terraform
      expect(
        sharedTerraformConfig.targets['generate:test-api-metadata'],
      ).not.toBeDefined();

      const projectConfig = readJson(tree, 'test-api/backend/project.json');

      // Should still have basic Smithy targets
      expect(projectConfig.targets.bundle).toBeDefined();
      expect(projectConfig.targets.serve).toBeDefined();
      expect(projectConfig.targets['copy-ssdk']).toBeDefined();
      expect(projectConfig.targets.build.dependsOn).toContain('bundle');
    });

    it('should not create CDK constructs when using terraform', async () => {
      await tsSmithyApiGenerator(tree, {
        name: 'test-api',
        infra: 'rest-lambda',
        auth: 'iam',
        iac: 'terraform',
      });

      // Verify CDK files are NOT created
      expect(
        tree.exists('packages/common/constructs/src/app/apis/test-api.ts'),
      ).toBeFalsy();
      expect(
        tree.exists('packages/common/constructs/src/core/api/rest-api.ts'),
      ).toBeFalsy();
    });

    it('should throw error for invalid iac', async () => {
      await expect(
        tsSmithyApiGenerator(tree, {
          name: 'test-api',
          infra: 'rest-lambda',
          auth: 'iam',
          iac: 'InvalidProvider' as any,
        }),
      ).rejects.toThrow('Unsupported iac InvalidProvider');
    });

    it('should inherit iac from config when set to Inherit', async () => {
      // Set up config with CDK provider using utility methods
      await ensureAwsNxPluginConfig(tree);
      await updateAwsNxPluginConfig(tree, {
        iac: {
          provider: 'cdk',
        },
      });

      await tsSmithyApiGenerator(tree, {
        name: 'test-api',
        infra: 'rest-lambda',
        auth: 'iam',
        iac: 'inherit',
      });

      // Verify CDK constructs are created (not terraform)
      expect(tree.exists('packages/common/constructs')).toBeTruthy();
      expect(tree.exists('packages/common/terraform')).toBeFalsy();
      expect(
        tree.exists('packages/common/constructs/src/app/apis/test-api.ts'),
      ).toBeTruthy();
    });

    it('should handle terraform with different directory structures', async () => {
      await tsSmithyApiGenerator(tree, {
        name: 'nested-api',
        directory: 'apps/nested/path',
        infra: 'rest-lambda',
        auth: 'cognito',
        iac: 'terraform',
      });

      // Verify terraform files are created
      const allFiles = tree.listChanges().map((f) => f.path);
      const terraformFiles = allFiles.filter(
        (f) => f.includes('terraform') && f.endsWith('.tf'),
      );

      expect(terraformFiles.length).toBeGreaterThan(0);

      // Find the app-specific terraform file
      const appApiFile = terraformFiles.find((f) => f.includes('nested-api'));
      expect(appApiFile).toBeDefined();

      const terraformContent = tree.read(appApiFile!, 'utf-8');

      // Verify the correct bundle path is used for nested directories
      expect(terraformContent).toContain(
        'dist/apps/nested/path/nested-api/backend/bundle',
      );
      expect(terraformContent).toContain(
        'authorization = "COGNITO_USER_POOLS"',
      );
    });

    it('should generate terraform with custom namespace', async () => {
      await tsSmithyApiGenerator(tree, {
        name: 'custom-api',
        namespace: 'com.example.custom',
        infra: 'rest-lambda',
        auth: 'custom',
        iac: 'terraform',
      });

      // Verify terraform files are created
      const allFiles = tree.listChanges().map((f) => f.path);
      const terraformFiles = allFiles.filter(
        (f) => f.includes('terraform') && f.endsWith('.tf'),
      );

      expect(terraformFiles.length).toBeGreaterThan(0);

      // Verify the Smithy model has the custom namespace
      const mainSmithy = tree.read('custom-api/model/src/main.smithy', 'utf-8');
      expect(mainSmithy).toContain('namespace com.example.custom');

      // Snapshot the terraform file for custom namespace
      const appApiFile = terraformFiles.find((f) => f.includes('custom-api'));
      expect(appApiFile).toBeDefined();

      const terraformContent = tree.read(appApiFile!, 'utf-8');
      expect(terraformContent).toMatchSnapshot('terraform-custom-namespace.tf');
    });
  });

  it('should place project in subDirectory when provided', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'test-api',
      infra: 'rest-lambda',
      auth: 'custom',
      iac: 'cdk',
      directory: 'packages',
      subDirectory: 'apis',
    });
    expect(tree.exists('packages/apis/model')).toBeTruthy();
    expect(tree.exists('packages/apis/backend')).toBeTruthy();
    expect(tree.exists('packages/apis/backend/src')).toBeTruthy();
  });

  it('should generate with infra=none then upgrade to infra=rest-lambda', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'upgrade-api',
      infra: 'none',
      auth: 'iam',
      iac: 'cdk',
    });

    expect(tree.exists('upgrade-api/backend/src')).toBeTruthy();
    expect(tree.exists('packages/common/constructs')).toBeFalsy();

    await tsSmithyApiGenerator(tree, {
      name: 'upgrade-api',
      infra: 'rest-lambda',
      auth: 'iam',
      iac: 'cdk',
    });

    expect(tree.exists('packages/common/constructs')).toBeTruthy();
  });
});
