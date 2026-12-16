/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  generateFiles,
  joinPathFragments,
  OverwriteStrategy,
  type ProjectConfiguration,
  type Tree,
  updateJson,
} from '@nx/devkit';
import { addStarExport } from '../ast.js';
import {
  type DeclaredPyDependency,
  type DeclaredTsDependency,
  type DependencyDeclaration,
  forDependencies,
  type MustDeclare,
} from '../declared-dependencies.js';
import { addDependenciesToPackageJson } from '../dependencies.js';
import type { Iac } from '../iac.js';
import { addLocalProjectDependency } from '../local-project-dependency.js';
import { esmVars } from '../module-format.js';
import { addArtifactProjectToTargets } from '../nx.js';
import {
  generatedInfrastructure,
  generatedTerraform,
  type IacMetadata,
  PACKAGES_DIR,
  SHARED_CONSTRUCTS_DIR,
  SHARED_TERRAFORM_DIR,
} from '../shared-constructs-constants.js';
import {
  cdkLambdaRuntimeVars,
  type IPyDepVersion,
  type ITsDepVersion,
  PY_VERSIONS,
  terraformLambdaRuntimeVars,
  terraformProviderVersions,
  withVersions,
} from '../versions.js';

/**
 * Dependencies a caller must declare to add API Gateway infrastructure.
 *
 * Gated on infrastructure having been generated: `addApiGatewayInfra` only runs
 * on that branch, so a project generated with `infra: 'none'` never receives
 * these.
 */
export const API_CONSTRUCTS_DEPENDENCIES = [
  { name: '@aws-sdk/client-api-gateway', when: generatedInfrastructure },
  { name: '@aws-sdk/client-iam', when: generatedInfrastructure },
  { name: '@trpc/server', when: generatedInfrastructure },
  { name: '@orpc/server', when: generatedInfrastructure },
  { name: '@orpc/client', when: generatedInfrastructure },
  { name: '@orpc/contract', when: generatedInfrastructure },
] as const satisfies readonly DeclaredTsDependency<
  ITsDepVersion,
  IacMetadata
>[];

/**
 * Python version the generated Terraform pins in the account module's inline
 * `uv run --with` script. Nothing installs it, so it is declared for its version
 * alone, and only on the Terraform branch that writes the script.
 */
export const API_CONSTRUCTS_PY_DEPENDENCIES = [
  { name: 'boto3', when: generatedTerraform },
] as const satisfies readonly DeclaredPyDependency<
  IPyDepVersion,
  IacMetadata
>[];

/**
 * Path segments a REST API operation may have in the generated Terraform.
 *
 * API Gateway REST APIs need a resource per path segment, and instances of a
 * Terraform resource cannot reference one another
 * (https://github.com/hashicorp/terraform/issues/26697), so the module declares
 * one resource per level up to this depth. Deeper paths fail the plan with a
 * message pointing at the fix. Empty levels create no resources, so the only
 * cost of the headroom is the generated configuration itself.
 */
const MAX_REST_PATH_DEPTH = 16;

interface BackendOptions {
  type: 'trpc' | 'orpc' | 'fastapi' | 'smithy';
  integrationPattern: 'isolated' | 'shared';
}

export interface TrpcBackendOptions extends BackendOptions {
  type: 'trpc';
  projectAlias: string;
  /**
   * Root of the tRPC project. The generated construct imports its router, so
   * shared constructs declares a dependency and project reference on it.
   */
  projectRoot: string;
  bundleOutputDir: string;
  authorizerBundleOutputDir?: string;
}

export interface OrpcBackendOptions extends BackendOptions {
  type: 'orpc';
  projectAlias: string;
  /**
   * Root of the oRPC project. The generated construct imports its router, so
   * shared constructs declares a dependency and project reference on it.
   */
  projectRoot: string;
  bundleOutputDir: string;
  authorizerBundleOutputDir?: string;
}

export interface FastApiBackendOptions extends BackendOptions {
  type: 'fastapi';
  moduleName: string;
  bundleOutputDir: string;
}

export interface SmithyBackendOptions extends BackendOptions {
  type: 'smithy';
  bundleOutputDir: string;
  authorizerBundleOutputDir?: string;
}

export interface EcsBackendOptions {
  /** Class name of the vended ECS service construct the API routes to. */
  serviceClassName: string;
  /** File name (without extension) of that construct under `app/services`. */
  serviceFileKebabCase: string;
  /** Port the server listens on inside the container. */
  containerPort: number;
  /** Path the ALB target group health check calls. */
  healthCheckPath: string;
}

export interface AddApiGatewayConstructOptions {
  apiProjectName: string;
  apiNameClassName: string;
  apiNameKebabCase: string;
  /**
   * `http` and `rest` put API Gateway in front of Lambda functions. `http-ecs`
   * puts an HTTP API in front of a container service on Amazon ECS, through an
   * internal load balancer, and requires `ecs`.
   */
  constructType: 'http' | 'rest' | 'http-ecs';
  backend:
    | TrpcBackendOptions
    | OrpcBackendOptions
    | FastApiBackendOptions
    | SmithyBackendOptions;
  auth: 'iam' | 'cognito' | 'custom';
  /** The ECS service the API routes to. Required for `http-ecs`. */
  ecs?: EcsBackendOptions;
}

export const addApiGatewayInfra = async <const D extends DependencyDeclaration>(
  tree: Tree,
  options: AddApiGatewayConstructOptions & { iac: Iac },
  declaration: D & MustDeclare<typeof API_CONSTRUCTS_DEPENDENCIES, D>,
) => {
  if (options.constructType === 'http-ecs') {
    if (options.iac !== 'cdk') {
      throw new Error(
        `infra 'http-ecs' is only implemented for the cdk IaC provider. Pass --iac=cdk, or choose rest-lambda or http-lambda for terraform.`,
      );
    }
    if (!options.ecs) {
      throw new Error(`constructType 'http-ecs' requires ecs options`);
    }
  }

  if (options.iac === 'cdk') {
    await addApiGatewayCdkConstructs(tree, options, declaration);
  } else if (options.iac === 'terraform') {
    addApiGatewayTerraformModules(tree, options);
  } else {
    throw new Error(`Unsupported iac ${options.iac}`);
  }

  updateJson(
    tree,
    joinPathFragments(
      PACKAGES_DIR,
      options.iac === 'cdk' ? SHARED_CONSTRUCTS_DIR : SHARED_TERRAFORM_DIR,
      'project.json',
    ),
    (config: ProjectConfiguration) => {
      addArtifactProjectToTargets(config, options.apiProjectName);
      return config;
    },
  );
};

/**
 * Vends the `EcsHttpEndpoint` core construct: API Gateway's VPC link, an
 * internal load balancer with its access log bucket, and a target group
 * holding a private container service's tasks.
 *
 * Exported on its own so a generator that puts an HTTP endpoint in front of a
 * container service without going through API Gateway can vend the same file.
 * `addApiGatewayInfra` calls it for `constructType: 'http-ecs'`.
 *
 * The shared constructs project has to exist first: the file lands in it, and
 * imports the `suppressRules` helper that lives there.
 */
export const addEcsHttpEndpointConstruct = (tree: Tree) => {
  generateFiles(
    tree,
    joinPathFragments(
      import.meta.dirname,
      'files',
      'cdk',
      'core',
      'api',
      'ecs',
    ),
    joinPathFragments(
      PACKAGES_DIR,
      SHARED_CONSTRUCTS_DIR,
      'src',
      'core',
      'api',
    ),
    esmVars(tree),
    {
      overwriteStrategy: OverwriteStrategy.KeepExisting,
    },
  );
};

/**
 * Add an API CDK construct, and update the Runtime Config type to export its url
 */
const addApiGatewayCdkConstructs = async (
  tree: Tree,
  options: AddApiGatewayConstructOptions,
  declaration: DependencyDeclaration,
) => {
  const generateCoreApiFile = (name: string) => {
    generateFiles(
      tree,
      joinPathFragments(
        import.meta.dirname,
        'files',
        'cdk',
        'core',
        'api',
        name,
      ),
      joinPathFragments(
        PACKAGES_DIR,
        SHARED_CONSTRUCTS_DIR,
        'src',
        'core',
        'api',
      ),
      { ...esmVars(tree), ...cdkLambdaRuntimeVars() },
      {
        overwriteStrategy: OverwriteStrategy.KeepExisting,
      },
    );
  };

  // Generate relevant core CDK construct and utilities. `http-ecs` fronts the
  // container service with the same core HTTP API construct as `http`.
  const coreApiType = options.constructType === 'rest' ? 'rest' : 'http';
  generateCoreApiFile(coreApiType);
  generateCoreApiFile('utils');
  if (options.constructType === 'http-ecs') {
    // The load balancer, VPC link and target group every ECS-hosted API
    // shares, so each API's own construct only names its service.
    addEcsHttpEndpointConstruct(tree);
  }
  if (options.backend.type === 'trpc') {
    generateCoreApiFile('trpc');
  } else if (options.backend.type === 'orpc') {
    generateCoreApiFile('orpc');
  }

  // Declare the deps the generated core construct files import.
  const constructDeps: (typeof API_CONSTRUCTS_DEPENDENCIES)[number]['name'][] =
    [];
  if (options.constructType === 'rest') {
    // REST account construct configures the account via the AWS SDK.
    constructDeps.push('@aws-sdk/client-api-gateway', '@aws-sdk/client-iam');
  }
  if (options.backend.type === 'trpc') {
    // trpc-utils.ts types the router with @trpc/server.
    constructDeps.push('@trpc/server');
  } else if (options.backend.type === 'orpc') {
    // orpc-utils.ts traverses the router with @orpc/server, @orpc/contract, @orpc/client.
    constructDeps.push('@orpc/server', '@orpc/client', '@orpc/contract');
  }
  if (constructDeps.length > 0) {
    addDependenciesToPackageJson(
      tree,
      withVersions(
        forDependencies<typeof API_CONSTRUCTS_DEPENDENCIES>(declaration),
        constructDeps,
      ),
      {},
      joinPathFragments(PACKAGES_DIR, SHARED_CONSTRUCTS_DIR, 'package.json'),
    );
  }

  // Generate app specific CDK construct
  generateFiles(
    tree,
    joinPathFragments(
      import.meta.dirname,
      'files',
      'cdk',
      'app',
      'apis',
      options.constructType,
    ),
    joinPathFragments(
      PACKAGES_DIR,
      SHARED_CONSTRUCTS_DIR,
      'src',
      'app',
      'apis',
    ),
    { ...options, ...esmVars(tree), ...cdkLambdaRuntimeVars() },
    {
      overwriteStrategy: OverwriteStrategy.KeepExisting,
    },
  );

  // The generated tRPC/oRPC construct imports the API project's router.
  if (options.backend.type === 'trpc' || options.backend.type === 'orpc') {
    addLocalProjectDependency(tree, {
      consumerRoot: joinPathFragments(PACKAGES_DIR, SHARED_CONSTRUCTS_DIR),
      dependencyRoot: options.backend.projectRoot,
    });
  }

  // Export app specific CDK construct
  await addStarExport(
    tree,
    joinPathFragments(
      PACKAGES_DIR,
      SHARED_CONSTRUCTS_DIR,
      'src',
      'app',
      'apis',
      'index.ts',
    ),
    `./${options.apiNameKebabCase}.js`,
  );
  await addStarExport(
    tree,
    joinPathFragments(
      PACKAGES_DIR,
      SHARED_CONSTRUCTS_DIR,
      'src',
      'app',
      'index.ts',
    ),
    './apis/index.js',
  );
};

/**
 * Add an API terraform module, and update the Runtime Config type to export its url
 */
const addApiGatewayTerraformModules = (
  tree: Tree,
  options: AddApiGatewayConstructOptions,
) => {
  // Generate core terraform module
  generateFiles(
    tree,
    joinPathFragments(
      import.meta.dirname,
      'files',
      'terraform',
      'core',
      'api',
      options.constructType,
    ),
    joinPathFragments(PACKAGES_DIR, SHARED_TERRAFORM_DIR, 'src', 'core', 'api'),
    { boto3Version: PY_VERSIONS.boto3, ...terraformProviderVersions() },
    {
      overwriteStrategy: OverwriteStrategy.KeepExisting,
    },
  );

  // Generate app specific terraform module
  generateFiles(
    tree,
    joinPathFragments(
      import.meta.dirname,
      'files',
      'terraform',
      'app',
      'apis',
      options.constructType,
    ),
    joinPathFragments(PACKAGES_DIR, SHARED_TERRAFORM_DIR, 'src', 'app', 'apis'),
    {
      ...options,
      maxRestPathDepth: MAX_REST_PATH_DEPTH,
      ...terraformProviderVersions(),
      ...terraformLambdaRuntimeVars(),
    },
    {
      overwriteStrategy: OverwriteStrategy.KeepExisting,
    },
  );
};
