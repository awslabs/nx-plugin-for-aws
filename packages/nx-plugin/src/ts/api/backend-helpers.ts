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
} from '@nx/devkit';
import {
  addTypeScriptBundleTarget,
  type BUNDLE_DEPENDENCIES,
} from '../../utils/bundle/bundle.js';
import type {
  DependencyDeclaration,
  MustDeclare,
} from '../../utils/declared-dependencies.js';
import { kebabCase, toClassName } from '../../utils/names.js';
import { getNpmScopePrefix } from '../../utils/npm-scope.js';
import {
  addArtifactDependencyToTargets,
  readProjectConfigurationUnqualified,
} from '../../utils/nx.js';
import tsProjectGenerator from '../lib/generator.js';

export interface EnsureTsApiBackendProjectOptions {
  name: string;
  directory?: string;
  subDirectory?: string;
}

export interface EnsuredTsApiBackendProject {
  readonly apiNamespace: string;
  readonly apiNameKebabCase: string;
  readonly apiNameClassName: string;
  readonly backendName: string;
  readonly backendProjectName: string;
  readonly projectConfig: ProjectConfiguration;
  readonly backendRoot: string;
  readonly projectExists: boolean;
}

/**
 * Ensures the underlying `ts#project` exists for an API backend, removing
 * `ts#project`'s placeholder `src/index.ts` when freshly created so the API's
 * own barrel file can take its place.
 */
export const ensureTsApiBackendProject = async (
  tree: Tree,
  options: EnsureTsApiBackendProjectOptions,
): Promise<EnsuredTsApiBackendProject> => {
  const apiNamespace = getNpmScopePrefix(tree);
  const apiNameKebabCase = kebabCase(options.name);
  const apiNameClassName = toClassName(options.name);

  const backendName = apiNameKebabCase;
  const backendProjectName = `${apiNamespace}${backendName}`;

  let projectExists: boolean;
  try {
    readProjectConfigurationUnqualified(tree, backendProjectName);
    projectExists = true;
  } catch {
    projectExists = false;
  }

  if (!projectExists) {
    await tsProjectGenerator(tree, {
      name: backendName,
      directory: options.directory,
      subDirectory: options.subDirectory,
      preferInstallDependencies: false,
    });
  }

  const projectConfig = readProjectConfigurationUnqualified(
    tree,
    backendProjectName,
  );
  const backendRoot = projectConfig.root;

  if (!projectExists) {
    // Clear the placeholder barrel from ts#project so the API's own is written.
    tree.delete(joinPathFragments(backendRoot, 'src', 'index.ts'));
  }

  return {
    apiNamespace,
    apiNameKebabCase,
    apiNameClassName,
    backendName,
    backendProjectName,
    projectConfig,
    backendRoot,
    projectExists,
  };
};

export interface ConfigureTsApiServeTargetsOptions {
  /** Override command run by `serve`/`dev` (defaults to `tsx --watch src/local-server.ts`). */
  command?: string;
  /** Optional `PORT` env variable injected for container entry points. */
  portEnv?: number;
}

/**
 * Configures continuous `serve` and `dev` targets for a TypeScript API backend.
 */
export const configureTsApiServeTargets = (
  projectConfig: ProjectConfiguration,
  options: ConfigureTsApiServeTargetsOptions = {},
) => {
  projectConfig.targets ??= {};
  projectConfig.targets.serve = {
    executor: 'nx:run-commands',
    continuous: true,
    options: {
      commands: [options.command ?? 'tsx --watch src/local-server.ts'],
      cwd: '{projectRoot}',
      ...(options.portEnv !== undefined && {
        env: { PORT: `${options.portEnv}` },
      }),
    },
  };

  projectConfig.targets['dev'] = {
    ...projectConfig.targets['dev'],
    ...projectConfig.targets.serve,
    options: {
      ...projectConfig.targets.serve.options,
      env: {
        ...projectConfig.targets.serve.options.env,
        LOCAL_DEV: 'true',
      },
    },
  };
};

/**
 * Registers Rolldown bundle targets for Lambda handler and/or custom
 * authorizer entry points and wires `bundle` as a build artifact dependency.
 */
export const addTsApiLambdaBundleTargets = async <
  const D extends DependencyDeclaration,
>(
  tree: Tree,
  options: {
    projectConfig: ProjectConfiguration;
    infra: string;
    auth: string;
    includeHandler?: boolean;
  },
  declaration: D & MustDeclare<typeof BUNDLE_DEPENDENCIES, D>,
) => {
  if (options.infra === 'none') {
    return;
  }

  if (options.includeHandler !== false) {
    await addTypeScriptBundleTarget<D>(
      tree,
      options.projectConfig,
      {
        targetFilePath: 'src/handler.ts',
        external: [/@aws-sdk\/.*/], // lambda runtime provides aws sdk
      },
      declaration,
    );
  }

  if (options.auth === 'custom') {
    await addTypeScriptBundleTarget<D>(
      tree,
      options.projectConfig,
      {
        targetFilePath: 'src/authorizer.ts',
        bundleOutputDir: 'authorizer',
        external: [/@aws-sdk\/.*/],
      },
      declaration,
    );
  }

  addArtifactDependencyToTargets(options.projectConfig, 'bundle');
};

/**
 * Copies the shared custom Lambda authorizer handler into the API project when
 * infrastructure is generated with `auth: 'custom'`.
 */
export const generateTsApiCustomAuthorizer = (
  tree: Tree,
  options: {
    backendRoot: string;
    infra: string;
    auth: string;
  },
) => {
  if (options.infra === 'none' || options.auth !== 'custom') {
    return;
  }
  // Both HTTP API variants take the HTTP API authorizer event and response.
  const authorizerType = options.infra === 'rest-lambda' ? 'rest' : 'http';
  generateFiles(
    tree,
    joinPathFragments(
      import.meta.dirname,
      '..',
      '..',
      'utils',
      'api-constructs',
      'files',
      'cdk',
      'authorizer',
      authorizerType,
    ),
    joinPathFragments(options.backendRoot, 'src'),
    {},
    {
      // Kept when existing so user edits to the authorizer survive re-runs.
      overwriteStrategy: OverwriteStrategy.KeepExisting,
    },
  );
};
