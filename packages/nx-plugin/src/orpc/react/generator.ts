/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  generateFiles,
  joinPathFragments,
  logger,
  OverwriteStrategy,
  type Tree,
} from '@nx/devkit';
import { addTargetToLocalDev } from '../../connection/local-dev.js';
import { runtimeConfigGenerator } from '../../ts/react-website/runtime-config/generator.js';
import { addTsDependencies } from '../../utils/add-dependencies.js';
import { addHookResultToRouterProviderContext } from '../../utils/ast/website.js';
import { addSingleImport, applyGritQL } from '../../utils/ast.js';
import { declareDependencies } from '../../utils/declared-dependencies.js';
import { formatFilesInSubtree } from '../../utils/format.js';
import { installDependencies } from '../../utils/install.js';
import { addLocalProjectDependency } from '../../utils/local-project-dependency.js';
import { addGeneratorMetricsIfApplicable } from '../../utils/metrics.js';
import { camelCase, toClassName } from '../../utils/names.js';
import {
  addComponentGeneratorMetadata,
  getGeneratorInfo,
  type NxGeneratorInfo,
  readProjectConfigurationUnqualified,
} from '../../utils/nx.js';
import { assertSupportedNxVersion } from '../../utils/nx-version.js';
import { toProjectRelativePath } from '../../utils/paths.js';
import type { OrpcReactGeneratorSchema } from './schema';

/** The metadata this generator records, which its predicates read. */
export interface OrpcReactMetadata {
  readonly auth: string;
}

export const DEPENDENCIES = declareDependencies<OrpcReactMetadata>()({
  ts: [
    { name: '@orpc/client' },
    { name: '@orpc/server' },
    { name: '@orpc/tanstack-query' },
    { name: '@tanstack/react-query' },
    { name: '@tanstack/react-query-devtools' },
    { name: 'oidc-client-ts', when: (m) => m.auth === 'iam' },
    { name: 'aws4fetch', when: (m) => m.auth === 'iam' },
    {
      name: '@aws-sdk/credential-provider-cognito-identity',
      when: (m) => m.auth === 'iam',
    },
    {
      name: 'react-oidc-context',
      when: (m) => m.auth === 'iam' || m.auth === 'cognito',
    },
    { name: '@smithy/types', dev: true },
  ],
});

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

export const ORPC_REACT_GENERATOR_INFO: NxGeneratorInfo = getGeneratorInfo(
  import.meta.filename,
);

export async function orpcReactGenerator(
  tree: Tree,
  options: OrpcReactGeneratorSchema,
) {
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
  const metadata = backendProjectConfig.metadata as any;
  const apiName = metadata.apiName;
  const auth = (metadata.auth ?? 'iam').toLowerCase();
  const port = metadata.port ?? metadata.ports?.[0] ?? 2022;
  const apiNameClassName = toClassName(apiName);
  const backendProjectAlias = backendProjectConfig.name;

  const connectionMetadata: OrpcReactMetadata = { auth };

  generateFiles(
    tree,
    joinPathFragments(import.meta.dirname, 'files'),
    frontendProjectConfig.root,
    {
      apiName,
      apiNameClassName,
      ...options,
      auth,
      backendProjectAlias,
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
      '../../utils/files/website/components/tanstack-query',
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
        '../../utils/files/website/hooks/sigv4',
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

  // Wrap <App /> in the oRPC client provider if not already present
  await applyGritQL(
    tree,
    mainTsxPath,
    `\`<App />\` => \`<${clientProviderName}><App /></${clientProviderName}>\` where { $program <: not contains \`<${clientProviderName}>$_</${clientProviderName}>\` }`,
  );

  // Expose queryClient and oRPC options proxy on TanStack Router context when present
  await addHookResultToRouterProviderContext(tree, mainTsxPath, {
    hook: 'useQueryClient',
    module: '@tanstack/react-query',
    contextProp: 'queryClient',
  });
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

  addTsDependencies(tree, DEPENDENCIES, {
    metadata: connectionMetadata,
    projectRoot: frontendProjectConfig.root,
  });

  // The generated client provider imports the API project's router type.
  addLocalProjectDependency(tree, {
    consumerRoot: frontendProjectConfig.root,
    dependencyRoot: backendProjectConfig.root,
  });

  // Recorded so the version sync knows this connection's dependencies are ours.
  addComponentGeneratorMetadata(
    tree,
    frontendProjectConfig.name,
    ORPC_REACT_GENERATOR_INFO,
    toProjectRelativePath(
      frontendProjectConfig,
      joinPathFragments(
        frontendProjectConfig.sourceRoot,
        'components',
        clientProviderName,
      ),
    ),
    apiNameClassName,
    connectionMetadata,
  );

  await addGeneratorMetricsIfApplicable(tree, [ORPC_REACT_GENERATOR_INFO]);

  await formatFilesInSubtree(tree);
  return () =>
    installDependencies(tree, options.preferInstallDependencies, {
      languages: ['typescript'],
    });
}

export default orpcReactGenerator;
