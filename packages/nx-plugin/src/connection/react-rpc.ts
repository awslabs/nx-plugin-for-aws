/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  generateFiles,
  joinPathFragments,
  logger,
  OverwriteStrategy,
  type ProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { runtimeConfigGenerator } from '../ts/react-website/runtime-config/generator.js';
import { addTsDependencies } from '../utils/add-dependencies.js';
import { addHookResultToRouterProviderContext } from '../utils/ast/website.js';
import { addSingleImport, applyGritQL } from '../utils/ast.js';
import type { DependencyDeclaration } from '../utils/declared-dependencies.js';
import { addLocalProjectDependency } from '../utils/local-project-dependency.js';
import { camelCase, toClassName } from '../utils/names.js';
import { readProjectConfigurationUnqualified } from '../utils/nx.js';
import { assertSupportedNxVersion } from '../utils/nx-version.js';
import { addTargetToLocalDev } from './local-dev.js';

/** Router context properties and hooks owned by other generators. */
const RESERVED_ROUTER_CONTEXT_PROPS = new Set([
  'queryClient',
  'auth',
  'runtimeConfig',
]);
const RESERVED_ROUTER_CONTEXT_HOOKS = new Set([
  'useQueryClient',
  'useAuth',
  'useRuntimeConfig',
]);

export interface ReactRpcConnectionOptions {
  frontendProjectName: string;
  backendProjectName: string;
  preferInstallDependencies?: boolean;
}

export interface ReactRpcConnectionConfig<
  TMetadata extends { readonly auth: string } = { readonly auth: string },
> {
  /** Path to framework-specific client provider / hook EJS templates. */
  readonly templatesDir: string;
  /** Framework dependency declaration read by addTsDependencies. */
  readonly dependencies: DependencyDeclaration;
  /** Builds framework-specific component metadata from backend project metadata. */
  readonly buildMetadata: (ctx: {
    auth: string;
    rawMetadata: Record<string, unknown>;
  }) => TMetadata;
  /** Optional extra EJS substitutions derived from the framework metadata. */
  readonly buildTemplateVars?: (ctx: {
    metadata: TMetadata;
  }) => Record<string, unknown>;
}

export interface ReactRpcConnectionResult<
  TMetadata extends { readonly auth: string } = { readonly auth: string },
> {
  readonly frontendProjectConfig: ProjectConfiguration;
  readonly apiNameClassName: string;
  readonly clientProviderName: string;
  readonly connectionMetadata: TMetadata;
}

/**
 * Shared generator helper connecting a React website project to a TypeScript
 * RPC backend (such as tRPC or oRPC). Callers record their own component
 * metadata directly so static ownership audits see each generator's metadata
 * registration call.
 */
export async function connectReactToRpcApi<
  TMetadata extends { readonly auth: string },
>(
  tree: Tree,
  options: ReactRpcConnectionOptions,
  config: ReactRpcConnectionConfig<TMetadata>,
): Promise<ReactRpcConnectionResult<TMetadata>> {
  assertSupportedNxVersion(tree);
  const frontendProjectConfig = readProjectConfigurationUnqualified(
    tree,
    options.frontendProjectName,
  );
  const backendProjectConfig = readProjectConfigurationUnqualified(
    tree,
    options.backendProjectName,
  );
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const rawMetadata = (backendProjectConfig.metadata ?? {}) as any;
  const apiName: string = rawMetadata.apiName;
  const auth = (rawMetadata.auth ?? 'iam').toLowerCase();
  const port = rawMetadata.port ?? rawMetadata.ports?.[0] ?? 2022;
  const apiNameClassName = toClassName(apiName);
  const backendProjectAlias = backendProjectConfig.name;

  // Recorded below and read by the declaration's predicates, so the packages
  // added here are exactly the ones the version sync will own.
  const connectionMetadata = config.buildMetadata({ auth, rawMetadata });

  generateFiles(
    tree,
    config.templatesDir,
    frontendProjectConfig.root,
    {
      apiName,
      apiNameClassName,
      ...options,
      auth,
      backendProjectAlias,
      ...config.buildTemplateVars?.({ metadata: connectionMetadata }),
    },
    {
      overwriteStrategy: OverwriteStrategy.KeepExisting,
    },
  );

  // Generate the tanstack query provider if it does not exist already
  generateFiles(
    tree,
    joinPathFragments(
      import.meta.dirname,
      '../utils/files/website/components/tanstack-query',
    ),
    joinPathFragments(frontendProjectConfig.sourceRoot, 'components'),
    {},
    {
      overwriteStrategy: OverwriteStrategy.KeepExisting,
    },
  );

  if (auth === 'iam') {
    generateFiles(
      tree,
      joinPathFragments(
        import.meta.dirname,
        '../utils/files/website/hooks/sigv4',
      ),
      joinPathFragments(frontendProjectConfig.sourceRoot, 'hooks'),
      {},
      {
        overwriteStrategy: OverwriteStrategy.KeepExisting,
      },
    );
  }

  await runtimeConfigGenerator(tree, {
    project: frontendProjectConfig.name,
    preferInstallDependencies: false,
  });

  // update main.tsx
  const mainTsxPath = joinPathFragments(
    frontendProjectConfig.sourceRoot,
    'main.tsx',
  );
  await addSingleImport(
    tree,
    mainTsxPath,
    'QueryClientProvider',
    './components/QueryClientProvider',
  );

  const clientProviderName = `${apiNameClassName}ClientProvider`;
  await addSingleImport(
    tree,
    mainTsxPath,
    clientProviderName,
    `./components/${clientProviderName}`,
  );

  // Wrap <App /> in QueryClientProvider if not already present
  await applyGritQL(
    tree,
    mainTsxPath,
    '`<App />` => `<QueryClientProvider><App /></QueryClientProvider>` where { $program <: not contains `<QueryClientProvider>$_</QueryClientProvider>` }',
  );

  // Wrap <App /> in the RPC client provider if not already present
  await applyGritQL(
    tree,
    mainTsxPath,
    `\`<App />\` => \`<${clientProviderName}><App /></${clientProviderName}>\` where { $program <: not contains \`<${clientProviderName}>$_</${clientProviderName}>\` }`,
  );

  // When the website uses TanStack Router, expose the query client and the
  // RPC options proxy on the router context (e.g. to prefetch in loaders).
  // This is a no-op for websites that do not use TanStack Router.
  await addHookResultToRouterProviderContext(tree, mainTsxPath, {
    hook: 'useQueryClient',
    module: '@tanstack/react-query',
    contextProp: 'queryClient',
  });
  // Names the router context already uses (query client, Cognito auth, runtime
  // config). An API whose hook or property matches one would produce a duplicate
  // identifier in main.tsx (e.g. an API named Auth: `useAuth` and `auth`), so
  // skip the router context for it and warn instead.
  const apiContextProp = camelCase(apiNameClassName);
  const apiHook = `use${apiNameClassName}`;
  if (
    RESERVED_ROUTER_CONTEXT_PROPS.has(apiContextProp) ||
    RESERVED_ROUTER_CONTEXT_HOOKS.has(apiHook)
  ) {
    logger.warn(
      `The API name "${apiName}" clashes with "${apiHook}" or the "${apiContextProp}" router context property that main.tsx already uses, so it was not added to the TanStack Router context. The API is still usable through ./hooks/${apiHook}. Rename the API to expose it on the router context.`,
    );
  } else {
    await addHookResultToRouterProviderContext(tree, mainTsxPath, {
      hook: apiHook,
      module: `./hooks/${apiHook}`,
      contextProp: apiContextProp,
    });
  }

  await addTargetToLocalDev(
    tree,
    frontendProjectConfig.name,
    backendProjectConfig.name,
    {
      url: `http://localhost:${port}/`,
      apiName,
    },
  );

  addTsDependencies(tree, config.dependencies, {
    metadata: connectionMetadata,
    projectRoot: frontendProjectConfig.root,
  });

  // The generated client provider imports the API project's router type.
  addLocalProjectDependency(tree, {
    consumerRoot: frontendProjectConfig.root,
    dependencyRoot: backendProjectConfig.root,
  });

  return {
    frontendProjectConfig,
    apiNameClassName,
    clientProviderName,
    connectionMetadata,
  };
}
