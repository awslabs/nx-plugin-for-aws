/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { parse } from '@iarna/toml';
import {
  addProjectConfiguration,
  joinPathFragments,
  readProjectConfiguration,
  type Tree,
  updateProjectConfiguration,
  writeJson,
} from '@nx/devkit';
import yaml from 'js-yaml';
import {
  ensureAwsNxPluginConfig,
  updateAwsNxPluginConfig,
} from '../../utils/config/utils.js';
import { declareDependencies } from '../../utils/declared-dependencies.js';
import { expectHasMetricTags } from '../../utils/metrics-assertions.js';
import type { UVPyprojectToml } from '../../utils/nxlv-python.js';
import {
  SHARED_CONSTRUCTS_DEPENDENCIES,
  sharedConstructsGenerator,
} from '../../utils/shared-constructs.js';
import {
  PACKAGES_DIR,
  SHARED_CONSTRUCTS_DIR,
} from '../../utils/shared-constructs-constants.js';
import { createTreeUsingTsSolutionSetup } from '../../utils/test.js';
import {
  CONTAINER_VERSIONS,
  LAMBDA_RUNTIME_VERSIONS,
} from '../../utils/versions.js';
import {
  PY_MCP_SERVER_GENERATOR_INFO,
  pyMcpServerGenerator,
} from './generator.js';

const sharedConstructsDeclaration = declareDependencies()({
  ts: [...SHARED_CONSTRUCTS_DEPENDENCIES],
});

describe('py#mcp-server generator', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();

    // Create an existing Python project
    addProjectConfiguration(tree, 'test-project', {
      root: 'apps/test-project',
      sourceRoot: 'apps/test-project/proj_test_project',
      targets: {
        build: {
          executor: '@nxlv/python:build',
          options: {
            outputPath: 'dist/apps/test-project',
          },
        },
      },
    });

    // Create pyproject.toml for the project
    tree.write(
      'apps/test-project/pyproject.toml',
      `[project]
name = "proj.test_project"
version = "0.1.0"
dependencies = []

[dependency-groups]
dev = []

[tool.uv]
dev-dependencies = []
`,
    );
  });

  it('should register the MCP inspector as a rejected pnpm build', async () => {
    tree.write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');

    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'none',
      iac: 'cdk',
    });

    const workspace = yaml.load(
      tree.read('pnpm-workspace.yaml', 'utf-8')!,
    ) as Record<string, any>;
    // `false` (not `true`): the postinstall no-ops when the package is
    // installed as a dependency, so pnpm should skip it rather than error.
    expect(workspace.allowBuilds['@modelcontextprotocol/inspector']).toBe(
      false,
    );
    expect(workspace.onlyBuiltDependencies ?? []).not.toContain(
      '@modelcontextprotocol/inspector',
    );
  });

  it('should add MCP server to existing Python project with default name', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'none',
      iac: 'cdk',
    });

    // Check that MCP server files were added to the existing project
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/__init__.py'),
    ).toBeTruthy();
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/server.py'),
    ).toBeTruthy();
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/stdio.py'),
    ).toBeTruthy();
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/http.py'),
    ).toBeTruthy();

    // There should be no Dockerfile since the computeType is None
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/Dockerfile'),
    ).toBeFalsy();

    // Check that pyproject.toml was updated with MCP dependency
    const pyprojectToml = parse(
      tree.read('apps/test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;
    expect(
      pyprojectToml.project.dependencies.some((dep) => dep.startsWith('mcp==')),
    ).toBe(true);

    // Check root package.json dependencies for inspector
    const rootPackageJson = JSON.parse(tree.read('package.json', 'utf-8'));
    expect(
      rootPackageJson.devDependencies['@modelcontextprotocol/inspector'],
    ).toBeDefined();

    // Check that project configuration was updated with serve targets
    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    expect(projectConfig.targets['mcp-server-serve-stdio']).toBeDefined();
    expect(projectConfig.targets['mcp-server-serve-stdio'].executor).toBe(
      'nx:run-commands',
    );
    expect(
      projectConfig.targets['mcp-server-serve-stdio'].options.commands,
    ).toEqual(['uv run -m proj_test_project.mcp_server.stdio']);

    expect(projectConfig.targets['mcp-server-serve']).toBeDefined();
    expect(projectConfig.targets['mcp-server-serve'].executor).toBe(
      'nx:run-commands',
    );
    expect(projectConfig.targets['mcp-server-serve'].options.commands).toEqual([
      'uv run uvicorn --reload proj_test_project.mcp_server.http:app --port 8000',
    ]);

    expect(projectConfig.targets['mcp-server-inspect']).toBeDefined();
    expect(projectConfig.targets['mcp-server-inspect'].executor).toBe(
      'nx:run-commands',
    );
    expect(projectConfig.targets['mcp-server-inspect'].dependsOn).toContain(
      'mcp-server-dev',
    );
    expect(
      projectConfig.targets['mcp-server-inspect'].options.commands[0],
    ).toContain(
      'mcp-inspector --transport http --server-url http://localhost:',
    );
    expect(
      projectConfig.targets['mcp-server-inspect-stdio'].options.commands,
    ).toEqual([
      'mcp-inspector -- uv run -m proj_test_project.mcp_server.stdio',
    ]);
  });

  it('should add MCP server with custom name', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      name: 'custom-server',
      infra: 'none',
      iac: 'cdk',
    });

    // Check that MCP server files were added with custom name
    expect(
      tree.exists(
        'apps/test-project/proj_test_project/custom_server/__init__.py',
      ),
    ).toBeTruthy();
    expect(
      tree.exists(
        'apps/test-project/proj_test_project/custom_server/server.py',
      ),
    ).toBeTruthy();
    expect(
      tree.exists('apps/test-project/proj_test_project/custom_server/stdio.py'),
    ).toBeTruthy();
    expect(
      tree.exists('apps/test-project/proj_test_project/custom_server/http.py'),
    ).toBeTruthy();

    // Check that project configuration was updated with custom serve targets
    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    expect(projectConfig.targets['custom-server-serve-stdio']).toBeDefined();
    expect(projectConfig.targets['custom-server-serve']).toBeDefined();
    expect(projectConfig.targets['custom-server-inspect']).toBeDefined();
    expect(
      projectConfig.targets['custom-server-serve-stdio'].options.commands,
    ).toEqual(['uv run -m proj_test_project.custom_server.stdio']);
    expect(projectConfig.targets['custom-server-inspect'].dependsOn).toContain(
      'custom-server-dev',
    );
    expect(
      projectConfig.targets['custom-server-inspect'].options.commands[0],
    ).toContain(
      'mcp-inspector --transport http --server-url http://localhost:',
    );
    expect(
      projectConfig.targets['custom-server-inspect-stdio'].options.commands,
    ).toEqual([
      'mcp-inspector -- uv run -m proj_test_project.custom_server.stdio',
    ]);
  });

  it('should handle kebab-case conversion for names with special characters', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      name: 'My_Special#Server!',
      infra: 'none',
      iac: 'cdk',
    });

    // Name should be converted to snake_case for Python modules
    expect(
      tree.exists(
        'apps/test-project/proj_test_project/my_special_server/__init__.py',
      ),
    ).toBeTruthy();

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    expect(
      projectConfig.targets['my-special-server-serve-stdio'],
    ).toBeDefined();
  });

  it('should throw error for project without pyproject.toml', async () => {
    // Create project without pyproject.toml
    addProjectConfiguration(tree, 'non-py-project', {
      root: 'apps/non-py-project',
      sourceRoot: 'apps/non-py-project/src',
    });

    await expect(
      pyMcpServerGenerator(tree, {
        project: 'non-py-project',
        infra: 'none',
        iac: 'cdk',
      }),
    ).rejects.toThrow();
  });

  it('should throw error for project without sourceRoot', async () => {
    // Create project without sourceRoot
    addProjectConfiguration(tree, 'no-source-root', {
      root: 'apps/no-source-root',
      targets: {
        build: {
          executor: '@nxlv/python:build',
        },
      },
    });

    // Create pyproject.toml
    tree.write('apps/no-source-root/pyproject.toml', '{}');

    await expect(
      pyMcpServerGenerator(tree, {
        project: 'no-source-root',
        infra: 'none',
        iac: 'cdk',
      }),
    ).rejects.toThrow(
      'This project does not have a source root. Please add a source root to the project configuration before running this generator.',
    );
  });

  it('should handle nested project names correctly', async () => {
    // Create a project with nested name
    addProjectConfiguration(tree, 'proj.nested-project', {
      root: 'libs/nested-project',
      sourceRoot: 'libs/nested-project/proj_nested_project',
    });

    tree.write(
      'libs/nested-project/pyproject.toml',
      `[project]
name = "proj.nested_project"
version = "0.1.0"
dependencies = []

[dependency-groups]
dev = []

[tool.uv]
dev-dependencies = []
`,
    );

    await pyMcpServerGenerator(tree, {
      project: 'proj.nested-project',
      infra: 'none',
      iac: 'cdk',
    });

    // Should use the last part of the project name for default server name
    expect(
      tree.exists(
        'libs/nested-project/proj_nested_project/mcp_server/__init__.py',
      ),
    ).toBeTruthy();

    const projectConfig = JSON.parse(
      tree.read('libs/nested-project/project.json', 'utf-8'),
    );
    expect(projectConfig.targets['mcp-server-serve-stdio']).toBeDefined();
  });

  it('should match snapshot for generated files', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      name: 'snapshot-server',
      infra: 'none',
      iac: 'cdk',
    });

    // Snapshot the generated MCP server files
    const initContent = tree.read(
      'apps/test-project/proj_test_project/snapshot_server/__init__.py',
      'utf-8',
    );
    const serverContent = tree.read(
      'apps/test-project/proj_test_project/snapshot_server/server.py',
      'utf-8',
    );
    const stdioContent = tree.read(
      'apps/test-project/proj_test_project/snapshot_server/stdio.py',
      'utf-8',
    );
    const httpContent = tree.read(
      'apps/test-project/proj_test_project/snapshot_server/http.py',
      'utf-8',
    );

    expect(initContent).toMatchSnapshot('mcp-server-__init__.py');
    expect(serverContent).toMatchSnapshot('mcp-server-server.py');
    expect(stdioContent).toMatchSnapshot('mcp-server-stdio.py');
    expect(httpContent).toMatchSnapshot('mcp-server-http.py');

    // Snapshot the updated pyproject.toml
    const pyprojectToml = tree.read(
      'apps/test-project/pyproject.toml',
      'utf-8',
    );
    expect(pyprojectToml).toMatchSnapshot('updated-pyproject.toml');
  });

  it('should default to code packaging on AgentCore Runtime', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      // No infra specified, should default to code packaging on agentcore
      iac: 'cdk',
    });

    // Code packaging needs no Dockerfile or image build
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/Dockerfile'),
    ).toBeFalsy();

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    expect(projectConfig.targets['bundle-arm']).toBeDefined();
    expect(projectConfig.targets['mcp-server-package']).toBeDefined();
    expect(projectConfig.targets['mcp-server-docker']).toBeUndefined();
    expect(projectConfig.targets['mcp-server-trivy']).toBeUndefined();

    // The entry point sits at the package root, since AgentCore runs it by file
    // path and a relative import would have no parent package there.
    const entryPoint = tree.read(
      'apps/test-project/package/mcp_server/main.py',
      'utf-8',
    );
    expect(entryPoint).toContain(
      'from proj_test_project.mcp_server.http import app',
    );
    expect(entryPoint).toContain('uvicorn.run(app, host="0.0.0.0", port=8000)');

    const construct = tree.read(
      'packages/common/constructs/src/app/mcp-servers/test-project-mcp-server/test-project-mcp-server.ts',
      'utf-8',
    );
    expect(construct).toContain('AgentRuntimeArtifact.fromCodeAsset');
    expect(construct).toContain('AgentCoreRuntime.PYTHON_3_14');
    expect(construct).toContain("entrypoint: ['agentcore_launcher.py']");
  });

  it('uses the managed-interpreter launcher for Terraform code packaging', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'agentcore',
      iac: 'terraform',
    });
    expect(
      tree.read(
        'apps/test-project/package/mcp_server/agentcore_launcher.py',
        'utf-8',
      ),
    ).toContain('sys.executable');
    expect(
      tree.read(
        'packages/common/terraform/src/core/agent-core-code/runtime.tf',
        'utf-8',
      ),
    ).toContain(
      'var.code_entry_point == "agentcore_launcher.py" ? [var.code_entry_point] : ["opentelemetry-instrument", var.code_entry_point]',
    );
    expect(
      tree.read(
        'packages/common/terraform/src/app/mcp-servers/test-project-mcp-server/test-project-mcp-server.tf',
        'utf-8',
      ),
    ).toContain('code_entry_point = "agentcore_launcher.py"');
  });

  it('should generate MCP server with BedrockAgentCoreRuntime and default name', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'agentcore-ecr',
      iac: 'cdk',
    });

    // Check that MCP server files were added to the existing project
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/__init__.py'),
    ).toBeTruthy();
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/server.py'),
    ).toBeTruthy();
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/stdio.py'),
    ).toBeTruthy();
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/http.py'),
    ).toBeTruthy();

    // Dockerfile should be included for BedrockAgentCoreRuntime
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/Dockerfile'),
    ).toBeTruthy();

    // Check that pyproject.toml was updated with MCP dependency
    const pyprojectToml = parse(
      tree.read('apps/test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;
    expect(
      pyprojectToml.project.dependencies.some((dep) => dep.startsWith('mcp==')),
    ).toBe(true);

    // Check that project configuration was updated with serve targets
    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    expect(projectConfig.targets['mcp-server-serve-stdio']).toBeDefined();
    expect(projectConfig.targets['mcp-server-serve']).toBeDefined();

    // Check that bundle target was added
    expect(projectConfig.targets['bundle-arm']).toBeDefined();

    // Check that docker target was added
    expect(projectConfig.targets['mcp-server-docker']).toBeDefined();
    expect(projectConfig.targets['mcp-server-docker'].executor).toBe(
      'nx:run-commands',
    );
    expect(projectConfig.targets['mcp-server-docker'].options.commands).toEqual(
      [
        'shx rm -rf dist/apps/test-project/docker/test-project-mcp-server',
        'shx mkdir -p dist/apps/test-project/docker/test-project-mcp-server',
        'shx cp -R dist/apps/test-project/bundle-arm/. dist/apps/test-project/docker/test-project-mcp-server',
        'shx cp apps/test-project/proj_test_project/mcp_server/Dockerfile dist/apps/test-project/docker/test-project-mcp-server/Dockerfile',
        'docker build --platform linux/arm64 -t proj-test-project-mcp-server:latest dist/apps/test-project/docker/test-project-mcp-server',
      ],
    );
    expect(projectConfig.targets['mcp-server-docker'].options.parallel).toBe(
      false,
    );

    // The built image lives in the container engine rather than under any
    // outputs path, so there is nothing for a cache hit to restore.
    expect(projectConfig.targets['mcp-server-docker'].cache).toBe(false);

    // Check that docker target depends on bundle-arm
    expect(projectConfig.targets['mcp-server-docker'].dependsOn).toContain(
      'bundle-arm',
    );

    // Check that build target depends on docker
    expect(projectConfig.targets.build.dependsOn).toContain('docker');

    // Check that a non-cacheable trivy scan target was added
    expect(projectConfig.targets['mcp-server-trivy']).toEqual({
      cache: false,
      outputs: [
        '{workspaceRoot}/dist/apps/test-project/trivy/proj-test-project-mcp-server-latest',
      ],
      executor: 'nx:run-commands',
      options: {
        commands: [
          'shx rm -rf dist/apps/test-project/trivy/proj-test-project-mcp-server-latest',
          'shx mkdir -p dist/apps/test-project/trivy/proj-test-project-mcp-server-latest',
          'shx cp apps/test-project/.trivyignore dist/apps/test-project/trivy/proj-test-project-mcp-server-latest/.trivyignore',
          'docker save -o dist/apps/test-project/trivy/proj-test-project-mcp-server-latest/image-0.tar proj-test-project-mcp-server:latest',
          `docker run --rm -v "./dist/apps/test-project/trivy/proj-test-project-mcp-server-latest":/scan public.ecr.aws/aquasecurity/trivy:${CONTAINER_VERSIONS.trivy} image --input /scan/image-0.tar --ignorefile /scan/.trivyignore --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 --no-progress -q`,
        ],
        parallel: false,
      },
      dependsOn: ['mcp-server-docker'],
    });
    expect(projectConfig.targets['trivy'].dependsOn).toContain(
      'mcp-server-trivy',
    );
    // Trivy is not wired into build (its result depends on the vulnerability DB).
    expect(projectConfig.targets.build.dependsOn ?? []).not.toContain('trivy');
  });

  it('should generate MCP server with BedrockAgentCoreRuntime and custom name', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      name: 'custom-bedrock-server',
      infra: 'agentcore-ecr',
      iac: 'cdk',
    });

    // Check that MCP server files were added with custom name
    expect(
      tree.exists(
        'apps/test-project/proj_test_project/custom_bedrock_server/__init__.py',
      ),
    ).toBeTruthy();
    expect(
      tree.exists(
        'apps/test-project/proj_test_project/custom_bedrock_server/server.py',
      ),
    ).toBeTruthy();
    expect(
      tree.exists(
        'apps/test-project/proj_test_project/custom_bedrock_server/stdio.py',
      ),
    ).toBeTruthy();
    expect(
      tree.exists(
        'apps/test-project/proj_test_project/custom_bedrock_server/http.py',
      ),
    ).toBeTruthy();

    // Dockerfile should be included for BedrockAgentCoreRuntime
    expect(
      tree.exists(
        'apps/test-project/proj_test_project/custom_bedrock_server/Dockerfile',
      ),
    ).toBeTruthy();

    // Check that project configuration was updated with custom serve targets
    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    expect(
      projectConfig.targets['custom-bedrock-server-serve-stdio'],
    ).toBeDefined();
    expect(projectConfig.targets['custom-bedrock-server-serve']).toBeDefined();

    // Check that docker target was added with custom name
    expect(projectConfig.targets['custom-bedrock-server-docker']).toBeDefined();
  });

  it('should add additional dependencies for BedrockAgentCoreRuntime', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'agentcore',
      iac: 'cdk',
    });

    // Check root package.json dependencies
    const rootPackageJson = JSON.parse(tree.read('package.json', 'utf-8'));
    expect(
      rootPackageJson.devDependencies['@modelcontextprotocol/inspector'],
    ).toBeDefined();

    // Check that pyproject.toml was updated with MCP dependency
    const pyprojectToml = parse(
      tree.read('apps/test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;
    expect(
      pyprojectToml.project.dependencies.some((dep) => dep.startsWith('mcp==')),
    ).toBe(true);
  });

  it('should generate shared constructs for BedrockAgentCoreRuntime', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'agentcore',
      iac: 'cdk',
    });

    // Verify shared constructs setup
    expect(
      tree.exists('packages/common/constructs/src/app/mcp-servers/index.ts'),
    ).toBeTruthy();
    expect(
      tree.exists(
        'packages/common/constructs/src/app/mcp-servers/test-project-mcp-server/test-project-mcp-server.ts',
      ),
    ).toBeTruthy();

    // Check that the MCP server construct exports are added
    expect(
      tree.read(
        'packages/common/constructs/src/app/mcp-servers/index.ts',
        'utf-8',
      ),
    ).toContain(
      "export * from './test-project-mcp-server/test-project-mcp-server.js'",
    );

    // Check that the app index exports MCP servers
    expect(
      tree.read('packages/common/constructs/src/app/index.ts', 'utf-8'),
    ).toContain("export * from './mcp-servers/index.js'");
  });

  it('should update shared constructs build dependencies for BedrockAgentCoreRuntime', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'agentcore',
      iac: 'cdk',
    });

    const sharedConstructsConfig = JSON.parse(
      tree.read(
        joinPathFragments(PACKAGES_DIR, SHARED_CONSTRUCTS_DIR, 'project.json'),
        'utf-8',
      ),
    );

    expect(sharedConstructsConfig.targets.build.dependsOn).toContain(
      'test-project:build',
    );
  });

  it('should generate correct docker image tag for BedrockAgentCoreRuntime', async () => {
    // Update root package.json to have a scope
    const rootPackageJson = JSON.parse(tree.read('package.json', 'utf-8'));
    rootPackageJson.name = '@my-scope/workspace';
    tree.write('package.json', JSON.stringify(rootPackageJson, null, 2));

    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      name: 'my-server',
      infra: 'agentcore',
      iac: 'cdk',
    });

    // Check that the MCP server construct uses findWorkspaceRoot to locate the bundle
    const mcpServerConstruct = tree.read(
      'packages/common/constructs/src/app/mcp-servers/my-server/my-server.ts',
      'utf-8',
    );
    expect(mcpServerConstruct).toContain('findWorkspaceRoot');
  });

  it('should match snapshot for BedrockAgentCoreRuntime generated constructs files', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      name: 'snapshot-bedrock-server',
      infra: 'agentcore-ecr',
      iac: 'cdk',
    });

    // Snapshot the generated MCP server construct
    const mcpServerContent = tree.read(
      'packages/common/constructs/src/app/mcp-servers/snapshot-bedrock-server/snapshot-bedrock-server.ts',
      'utf-8',
    );
    expect(mcpServerContent).toMatchSnapshot('mcp-server-construct.ts');

    // Snapshot the MCP servers index file
    const mcpServersIndexContent = tree.read(
      'packages/common/constructs/src/app/mcp-servers/index.ts',
      'utf-8',
    );
    expect(mcpServersIndexContent).toMatchSnapshot('mcp-servers-index.ts');

    // Snapshot the core index file
    const coreIndexContent = tree.read(
      'packages/common/constructs/src/core/index.ts',
      'utf-8',
    );
    expect(coreIndexContent).toMatchSnapshot('core-index.ts');

    // Snapshot the app index file
    const appIndexContent = tree.read(
      'packages/common/constructs/src/app/index.ts',
      'utf-8',
    );
    expect(appIndexContent).toMatchSnapshot('app-index.ts');
  });

  it('should handle Python bundle target configuration for BedrockAgentCoreRuntime', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'agentcore',
      iac: 'cdk',
    });

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );

    // Check that bundle target was configured with Python-specific options
    expect(projectConfig.targets['bundle-arm']).toBeDefined();
    expect(projectConfig.targets['bundle-arm'].executor).toBe(
      'nx:run-commands',
    );

    // Check the exact commands for the bundle target
    const commands = projectConfig.targets['bundle-arm'].options.commands;
    expect(commands).toEqual([
      'uv export --frozen --no-dev --no-editable --project {projectRoot} --package test-project -o dist/{projectRoot}/bundle-arm/requirements.txt',
      `uv pip install -n --no-deps --no-installer-metadata --no-compile-bytecode --python-platform aarch64-manylinux_2_28 --python-version ${LAMBDA_RUNTIME_VERSIONS.python} --target dist/{projectRoot}/bundle-arm -r dist/{projectRoot}/bundle-arm/requirements.txt`,
    ]);
  });

  it('should handle module name extraction correctly', async () => {
    // Create a project with different source root structure
    addProjectConfiguration(tree, 'complex-project', {
      root: 'apps/complex-project',
      sourceRoot: 'apps/complex-project/src/my_complex_module',
      targets: {
        build: {
          executor: '@nxlv/python:build',
        },
      },
    });

    tree.write(
      'apps/complex-project/pyproject.toml',
      `[project]
name = "proj.complex_project"
version = "0.1.0"
dependencies = []

[dependency-groups]
dev = []

[tool.uv]
dev-dependencies = []
`,
    );

    await pyMcpServerGenerator(tree, {
      project: 'complex-project',
      infra: 'none',
      iac: 'cdk',
    });

    // Check that the module name is extracted correctly from the source root
    const projectConfig = JSON.parse(
      tree.read('apps/complex-project/project.json', 'utf-8'),
    );
    expect(
      projectConfig.targets['mcp-server-serve-stdio'].options.commands,
    ).toEqual(['uv run -m my_complex_module.mcp_server.stdio']);
  });

  it('should add generator metric to app.ts', async () => {
    await sharedConstructsGenerator(
      tree,
      { iac: 'cdk' },
      sharedConstructsDeclaration,
    );

    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'none',
      iac: 'cdk',
    });

    expectHasMetricTags(tree, PY_MCP_SERVER_GENERATOR_INFO.metric);
  });

  it('should handle docker target dependencies correctly for BedrockAgentCoreRuntime', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'agentcore-ecr',
      iac: 'cdk',
    });

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );

    // Check that the specific docker target was created
    const dockerTargetName = 'mcp-server-docker';
    expect(projectConfig.targets[dockerTargetName]).toBeDefined();
    expect(projectConfig.targets[dockerTargetName].dependsOn).toContain(
      'bundle-arm',
    );

    // Check that the general docker target includes the specific docker target
    expect(projectConfig.targets.docker).toBeDefined();
    expect(projectConfig.targets.docker.dependsOn).toContain(dockerTargetName);

    // Check that build target depends on docker
    expect(projectConfig.targets.build.dependsOn).toContain('docker');
  });

  it('should generate MCP server with Terraform provider and default name', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'agentcore-ecr',
      iac: 'terraform',
    });

    // Check that MCP server files were added to the existing project
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/__init__.py'),
    ).toBeTruthy();
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/server.py'),
    ).toBeTruthy();
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/stdio.py'),
    ).toBeTruthy();
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/http.py'),
    ).toBeTruthy();

    // Dockerfile should be included for BedrockAgentCoreRuntime
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/Dockerfile'),
    ).toBeTruthy();

    // Check that Terraform files were generated
    expect(
      tree.exists('packages/common/terraform/src/core/agent-core/runtime.tf'),
    ).toBeTruthy();
    expect(
      tree.exists(
        'packages/common/terraform/src/app/mcp-servers/test-project-mcp-server/test-project-mcp-server.tf',
      ),
    ).toBeTruthy();

    // Check that shared terraform project configuration was updated with build dependency
    const sharedTerraformConfig = JSON.parse(
      tree.read('packages/common/terraform/project.json', 'utf-8'),
    );
    expect(sharedTerraformConfig.targets.build.dependsOn).toContain(
      'test-project:build',
    );
  });

  it('should generate MCP server with Terraform provider and custom name', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      name: 'custom-terraform-server',
      infra: 'agentcore-ecr',
      iac: 'terraform',
    });

    // Check that MCP server files were added with custom name
    expect(
      tree.exists(
        'apps/test-project/proj_test_project/custom_terraform_server/__init__.py',
      ),
    ).toBeTruthy();
    expect(
      tree.exists(
        'apps/test-project/proj_test_project/custom_terraform_server/server.py',
      ),
    ).toBeTruthy();
    expect(
      tree.exists(
        'apps/test-project/proj_test_project/custom_terraform_server/stdio.py',
      ),
    ).toBeTruthy();
    expect(
      tree.exists(
        'apps/test-project/proj_test_project/custom_terraform_server/http.py',
      ),
    ).toBeTruthy();

    // Dockerfile should be included for BedrockAgentCoreRuntime
    expect(
      tree.exists(
        'apps/test-project/proj_test_project/custom_terraform_server/Dockerfile',
      ),
    ).toBeTruthy();

    // Check that Terraform files were generated with custom name
    expect(
      tree.exists('packages/common/terraform/src/core/agent-core/runtime.tf'),
    ).toBeTruthy();
    expect(
      tree.exists(
        'packages/common/terraform/src/app/mcp-servers/custom-terraform-server/custom-terraform-server.tf',
      ),
    ).toBeTruthy();
  });

  it('should match snapshot for Terraform generated files', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      name: 'terraform-snapshot-server',
      infra: 'agentcore-ecr',
      iac: 'terraform',
    });

    // Snapshot the generated Terraform core runtime file
    const terraformRuntimeContent = tree.read(
      'packages/common/terraform/src/core/agent-core/runtime.tf',
      'utf-8',
    );
    expect(terraformRuntimeContent).toMatchSnapshot(
      'terraform-agent-core-runtime.tf',
    );

    // Snapshot the generated MCP server Terraform file
    const mcpServerTerraformContent = tree.read(
      'packages/common/terraform/src/app/mcp-servers/terraform-snapshot-server/terraform-snapshot-server.tf',
      'utf-8',
    );
    expect(mcpServerTerraformContent).toMatchSnapshot(
      'terraform-mcp-server.tf',
    );
  });

  it('should generate correct docker image tag for Terraform provider', async () => {
    // Update root package.json to have a scope
    const rootPackageJson = JSON.parse(tree.read('package.json', 'utf-8'));
    rootPackageJson.name = '@terraform-scope/workspace';
    tree.write('package.json', JSON.stringify(rootPackageJson, null, 2));

    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      name: 'terraform-server',
      infra: 'agentcore-ecr',
      iac: 'terraform',
    });

    // Check that the docker image tag is correctly generated in the Terraform file
    const mcpServerTerraform = tree.read(
      'packages/common/terraform/src/app/mcp-servers/terraform-server/terraform-server.tf',
      'utf-8',
    );
    expect(mcpServerTerraform).toContain(
      'terraform-scope-terraform-server:latest',
    );
  });

  it('should not generate Terraform files when computeType is None', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'none',
      iac: 'terraform',
    });

    // Check that MCP server files were added
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/__init__.py'),
    ).toBeTruthy();

    // There should be no Dockerfile since the computeType is None
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/Dockerfile'),
    ).toBeFalsy();

    // Terraform files should not be generated for None compute type
    expect(
      tree.exists('packages/common/terraform/src/core/agent-core/runtime.tf'),
    ).toBeFalsy();
    expect(
      tree.exists(
        'packages/common/terraform/src/app/mcp-servers/test-project-mcp-server/test-project-mcp-server.tf',
      ),
    ).toBeFalsy();
  });

  it('should handle Python bundle target configuration for Terraform provider', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'agentcore-ecr',
      iac: 'terraform',
    });

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );

    // Check that bundle target was configured with Python-specific options
    expect(projectConfig.targets['bundle-arm']).toBeDefined();
    expect(projectConfig.targets['bundle-arm'].executor).toBe(
      'nx:run-commands',
    );

    // Check the exact commands for the bundle target
    const commands = projectConfig.targets['bundle-arm'].options.commands;
    expect(commands).toEqual([
      'uv export --frozen --no-dev --no-editable --project {projectRoot} --package test-project -o dist/{projectRoot}/bundle-arm/requirements.txt',
      `uv pip install -n --no-deps --no-installer-metadata --no-compile-bytecode --python-platform aarch64-manylinux_2_28 --python-version ${LAMBDA_RUNTIME_VERSIONS.python} --target dist/{projectRoot}/bundle-arm -r dist/{projectRoot}/bundle-arm/requirements.txt`,
    ]);

    // Check that docker target was added
    expect(projectConfig.targets['mcp-server-docker']).toBeDefined();
    expect(projectConfig.targets['mcp-server-docker'].dependsOn).toContain(
      'bundle-arm',
    );
  });

  it('should inherit iac from config when set to Inherit', async () => {
    // Set up config with CDK provider using utility methods
    await ensureAwsNxPluginConfig(tree);
    await updateAwsNxPluginConfig(tree, {
      iac: {
        provider: 'cdk',
      },
    });

    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'agentcore',
      iac: 'inherit',
    });

    // Verify CDK constructs are created (not terraform)
    expect(tree.exists('packages/common/constructs')).toBeTruthy();
    expect(tree.exists('packages/common/terraform')).toBeFalsy();
  });

  it('should be idempotent when re-run with same options', async () => {
    const options = {
      project: 'test-project',
      infra: 'none' as const,
      iac: 'cdk' as const,
    };
    await pyMcpServerGenerator(tree, options);
    const firstProjectJson = tree.read(
      'apps/test-project/project.json',
      'utf-8',
    );

    await pyMcpServerGenerator(tree, options);
    const secondProjectJson = tree.read(
      'apps/test-project/project.json',
      'utf-8',
    );

    const projectConfig = JSON.parse(secondProjectJson);

    // Port metadata should not grow on re-run
    expect(projectConfig.metadata.ports).toHaveLength(1);
    // The MCP server component should not be duplicated
    expect(projectConfig.metadata.components).toHaveLength(1);

    expect(secondProjectJson).toEqual(firstProjectJson);
  });

  it('should add component generator metadata with default name', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'none',
      iac: 'cdk',
    });

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );

    expect(projectConfig.metadata).toBeDefined();
    expect(projectConfig.metadata.components).toBeDefined();
    expect(projectConfig.metadata.components).toHaveLength(1);
    expect(projectConfig.metadata.components[0].generator).toBe(
      PY_MCP_SERVER_GENERATOR_INFO.id,
    );
    expect(projectConfig.metadata.components[0].name).toBe('mcp-server');
    expect(projectConfig.metadata.components[0].port).toBeDefined();
    expect(typeof projectConfig.metadata.components[0].port).toBe('number');
  });

  it('should add component generator metadata with custom name', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      name: 'custom-server',
      infra: 'none',
      iac: 'cdk',
    });

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );

    expect(projectConfig.metadata).toBeDefined();
    expect(projectConfig.metadata.components).toBeDefined();
    expect(projectConfig.metadata.components).toHaveLength(1);
    expect(projectConfig.metadata.components[0].generator).toBe(
      PY_MCP_SERVER_GENERATOR_INFO.id,
    );
    expect(projectConfig.metadata.components[0].name).toBe('custom-server');
    expect(projectConfig.metadata.components[0].port).toBeDefined();
  });

  it('should use default name when empty string is provided', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      name: '',
      infra: 'none',
      iac: 'cdk',
    });

    // Check that MCP server files were added with default name
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/__init__.py'),
    ).toBeTruthy();
    expect(
      tree.exists('apps/test-project/proj_test_project/mcp_server/server.py'),
    ).toBeTruthy();

    // Check that the server.py file contains the default name
    const serverContent = tree.read(
      'apps/test-project/proj_test_project/mcp_server/server.py',
      'utf-8',
    );
    expect(serverContent).toContain('name="TestProjectMcpServer"');

    // Check that project configuration was updated with default serve targets
    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    expect(projectConfig.targets['mcp-server-serve-stdio']).toBeDefined();
    expect(projectConfig.targets['mcp-server-serve']).toBeDefined();
  });

  it('should generate with infra=none then upgrade to infra=agentcore', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      name: 'upgrade-mcp',
      infra: 'none',
      iac: 'cdk',
    });

    expect(
      tree.exists(
        'apps/test-project/proj_test_project/upgrade_mcp/__init__.py',
      ),
    ).toBeTruthy();
    expect(tree.exists('packages/common/constructs')).toBeFalsy();

    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      name: 'upgrade-mcp',
      infra: 'agentcore',
      iac: 'cdk',
    });

    expect(tree.exists('packages/common/constructs')).toBeTruthy();
  });

  it('should serve on loopback locally unless HOST is set', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'none',
    });

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    for (const target of ['mcp-server-serve', 'mcp-server-dev']) {
      expect(projectConfig.targets[target].options.commands).toEqual([
        'uv run uvicorn --reload proj_test_project.mcp_server.http:app --port 8000',
      ]);
    }
    expect(
      tree.read(
        'apps/test-project/proj_test_project/mcp_server/server.py',
        'utf-8',
      ),
    ).toContain('host=os.environ.get("HOST", "127.0.0.1")');
  });

  it('should set HOST=0.0.0.0 in the container image', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'test-project',
      infra: 'agentcore-ecr',
      iac: 'cdk',
    });

    expect(
      tree.read(
        'apps/test-project/proj_test_project/mcp_server/Dockerfile',
        'utf-8',
      ),
    ).toContain('ENV HOST=0.0.0.0');
  });

  it.each([
    [
      'cdk',
      'packages/common/constructs/src/app/mcp-servers/test-project-mcp-server/test-project-mcp-server.ts',
      "HOST: '0.0.0.0'",
    ],
    [
      'terraform',
      'packages/common/terraform/src/app/mcp-servers/test-project-mcp-server/test-project-mcp-server.tf',
      'HOST                  = "0.0.0.0"',
    ],
  ] as const)(
    'should set HOST=0.0.0.0 on the %s code packaged runtime',
    async (iac, infraFile, hostEnv) => {
      await pyMcpServerGenerator(tree, {
        project: 'test-project',
        infra: 'agentcore',
        iac,
      });

      expect(tree.read(infraFile, 'utf-8')).toContain(hostEnv);
    },
  );

  describe('emulate targets', () => {
    /** The project's targets, as the generator wrote them to project.json. */
    const targets = (): Record<string, any> =>
      JSON.parse(tree.read('apps/test-project/project.json', 'utf-8')).targets;

    it("should wrap the server's serve command, leaving LOCAL_DEV unset", async () => {
      await pyMcpServerGenerator(tree, {
        project: 'test-project',
        infra: 'none',
      });

      const emulate = targets()['mcp-server-emulate'];
      expect(emulate.executor).toBe('nx:run-commands');
      expect(emulate.continuous).toBe(true);
      // Written back into `commands`, the option the Python serve target spells
      // its command in, rather than the singular `command`.
      expect(emulate.options.commands).toEqual([
        'tsx ../../packages/common/scripts/src/emulator/emulate.ts uv run uvicorn --reload proj_test_project.mcp_server.http:app --port 8000',
      ]);
      expect(emulate.options.command).toBeUndefined();
      expect(emulate.options.cwd).toBe('{projectRoot}');
      // The emulator stands in for the deployed account, so the vended clients
      // must take their deployed branch rather than the local-container one.
      expect(emulate.options.env).toEqual({ PORT: '8000' });
      expect(emulate.options.env).not.toHaveProperty('LOCAL_DEV');
    });

    it('should aggregate the component emulate target under the project emulate', async () => {
      await pyMcpServerGenerator(tree, {
        project: 'test-project',
        infra: 'none',
      });

      expect(targets().emulate).toEqual({
        continuous: true,
        dependsOn: ['mcp-server-emulate'],
      });
    });

    it('should vend the emulator scripts the target runs', async () => {
      await pyMcpServerGenerator(tree, {
        project: 'test-project',
        infra: 'none',
      });

      expect(
        tree.exists('packages/common/scripts/src/emulator/emulate.ts'),
      ).toBe(true);
    });

    it('should declare the dependencies the emulator scripts need', async () => {
      await pyMcpServerGenerator(tree, {
        project: 'test-project',
        infra: 'none',
      });

      // `tsx` runs the orchestrator from the workspace root, so it belongs to
      // the root manifest; the AppConfig client is imported by the scripts
      // package itself.
      expect(
        JSON.parse(tree.read('package.json', 'utf-8')).devDependencies,
      ).toHaveProperty('tsx');
      expect(
        JSON.parse(tree.read('packages/common/scripts/package.json', 'utf-8'))
          .dependencies,
      ).toHaveProperty('@aws-sdk/client-appconfig');
    });

    it('should append a second server rather than replace the first', async () => {
      for (const name of ['alpha', 'beta']) {
        await pyMcpServerGenerator(tree, {
          project: 'test-project',
          name,
          infra: 'none',
        });
      }

      const projectTargets = targets();
      expect(projectTargets['alpha-emulate'].options.commands).toEqual([
        'tsx ../../packages/common/scripts/src/emulator/emulate.ts uv run uvicorn --reload proj_test_project.alpha.http:app --port 8000',
      ]);
      expect(projectTargets['beta-emulate'].options.commands).toEqual([
        'tsx ../../packages/common/scripts/src/emulator/emulate.ts uv run uvicorn --reload proj_test_project.beta.http:app --port 8001',
      ]);
      expect(projectTargets.emulate.dependsOn).toEqual([
        'alpha-emulate',
        'beta-emulate',
      ]);
      // Each server keeps its own port, so both can run at once.
      expect(projectTargets['alpha-emulate'].options.env.PORT).not.toBe(
        projectTargets['beta-emulate'].options.env.PORT,
      );
    });

    it('should append the new targets, leaving the existing order alone', async () => {
      await pyMcpServerGenerator(tree, {
        project: 'test-project',
        infra: 'none',
      });

      // This generator writes its targets in creation order and has never
      // sorted them, unlike `ts#mcp-server`. The migration appends to match,
      // so the order is worth pinning.
      expect(Object.keys(targets())).toEqual([
        'build',
        'mcp-server-serve-stdio',
        'mcp-server-serve',
        'mcp-server-dev',
        'mcp-server-inspect',
        'mcp-server-inspect-stdio',
        'dev',
        'mcp-server-emulate',
        'emulate',
      ]);
    });

    it('should aggregate under a project emulate target that runs a command of its own', async () => {
      // What a `py#api` project looks like: `py#fast-api` gives the project an
      // `emulate` target that runs its own server, not an aggregator. Adding an
      // MCP server to such a project hangs the server's emulate off it, exactly
      // as it already hangs `<server>-dev` off the project's `dev`.
      const apiEmulate = {
        executor: '@nxlv/python:run-commands',
        continuous: true,
        dependsOn: ['install'],
        options: {
          command:
            'tsx ../../packages/common/scripts/src/emulator/emulate.ts uv run fastapi dev proj_test_project/main.py --port 8000',
          cwd: '{projectRoot}',
        },
      };
      const project = readProjectConfiguration(tree, 'test-project');
      updateProjectConfiguration(tree, 'test-project', {
        ...project,
        targets: { ...project.targets, emulate: apiEmulate },
      });

      await pyMcpServerGenerator(tree, {
        project: 'test-project',
        infra: 'none',
      });

      const emulate = targets().emulate;
      // The API's own command and its dependencies survive.
      expect(emulate.executor).toBe('@nxlv/python:run-commands');
      expect(emulate.options).toEqual(apiEmulate.options);
      // The MCP server joins it, after what was already there.
      expect(emulate.dependsOn).toEqual(['install', 'mcp-server-emulate']);
    });
  });
});
