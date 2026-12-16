/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { joinPathFragments, type Tree } from '@nx/devkit';
import { connectReactToRpcApi } from '../../connection/react-rpc.js';
import { declareDependencies } from '../../utils/declared-dependencies.js';
import { formatFilesInSubtree } from '../../utils/format.js';
import { installDependencies } from '../../utils/install.js';
import { addGeneratorMetricsIfApplicable } from '../../utils/metrics.js';
import {
  addComponentGeneratorMetadata,
  getGeneratorInfo,
  type NxGeneratorInfo,
} from '../../utils/nx.js';
import { toProjectRelativePath } from '../../utils/paths.js';
import type { ReactGeneratorSchema } from './schema';

/** The metadata this generator records, which its predicates read. */
export interface TrpcReactMetadata {
  readonly auth: string;
  /** Whether the backend is a REST API, which needs the SSE polyfill. */
  readonly isRestApi: boolean;
}

// Each entry names the auth and API-type branch it belongs to, so the same
// declaration drives both adding and the version sync.
export const DEPENDENCIES = declareDependencies<TrpcReactMetadata>()({
  ts: [
    { name: '@trpc/client' },
    { name: '@trpc/tanstack-react-query' },
    { name: '@tanstack/react-query' },
    { name: '@tanstack/react-query-devtools' },
    { name: 'event-source-polyfill', when: (m) => m.isRestApi },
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
    {
      name: '@types/event-source-polyfill',
      when: (m) => m.isRestApi,
      dev: true,
    },
  ],
});

export const TRPC_REACT_GENERATOR_INFO: NxGeneratorInfo = getGeneratorInfo(
  import.meta.filename,
);

export async function reactGenerator(
  tree: Tree,
  options: ReactGeneratorSchema,
) {
  const {
    frontendProjectConfig,
    apiNameClassName,
    clientProviderName,
    connectionMetadata,
  } = await connectReactToRpcApi<TrpcReactMetadata>(tree, options, {
    templatesDir: joinPathFragments(import.meta.dirname, 'files'),
    dependencies: DEPENDENCIES,
    buildMetadata: ({ auth, rawMetadata }) => {
      const rawInfra = String(
        rawMetadata.infra ?? rawMetadata.computeType ?? '',
      ).toLowerCase();
      return {
        auth,
        isRestApi:
          rawInfra === 'rest-lambda' ||
          rawInfra === 'serverlessapigatewayrestapi',
      };
    },
    buildTemplateVars: ({ metadata }) => ({
      isRestApi: metadata.isRestApi,
    }),
  });

  // Recorded so the version sync knows this connection's dependencies are ours.
  addComponentGeneratorMetadata(
    tree,
    frontendProjectConfig.name,
    TRPC_REACT_GENERATOR_INFO,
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

  await addGeneratorMetricsIfApplicable(tree, [TRPC_REACT_GENERATOR_INFO]);

  await formatFilesInSubtree(tree);
  return () =>
    installDependencies(tree, options.preferInstallDependencies, {
      languages: ['typescript'],
    });
}
export default reactGenerator;
