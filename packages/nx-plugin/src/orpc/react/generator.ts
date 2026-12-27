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
    // @orpc/tanstack-query only peers @tanstack/query-core, so the website
    // declares it: an install that ignores peers leaves the hoisted
    // @orpc/tanstack-query with no copy to resolve otherwise.
    { name: '@tanstack/query-core' },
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

export const ORPC_REACT_GENERATOR_INFO: NxGeneratorInfo = getGeneratorInfo(
  import.meta.filename,
);

export async function orpcReactGenerator(
  tree: Tree,
  options: OrpcReactGeneratorSchema,
) {
  const {
    frontendProjectConfig,
    apiNameClassName,
    clientProviderName,
    connectionMetadata,
  } = await connectReactToRpcApi<OrpcReactMetadata>(tree, options, {
    templatesDir: joinPathFragments(import.meta.dirname, 'files'),
    dependencies: DEPENDENCIES,
    buildMetadata: ({ auth }) => ({ auth }),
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
