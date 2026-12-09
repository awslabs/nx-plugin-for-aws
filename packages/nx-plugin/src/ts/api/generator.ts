/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Tree } from '@nx/devkit';
import { tsOrpcApiGenerator } from '../../orpc/backend/generator.js';
import { tsSmithyApiGenerator } from '../../smithy/ts/api/generator.js';
import { tsTrpcApiGenerator } from '../../trpc/backend/generator.js';
import { getGeneratorInfo, type NxGeneratorInfo } from '../../utils/nx.js';
import { assertSupportedNxVersion } from '../../utils/nx-version.js';
import type { TsApiGeneratorSchema } from './schema';

export const TS_API_GENERATOR_INFO: NxGeneratorInfo = getGeneratorInfo(
  import.meta.filename,
);

export async function tsApiGenerator(
  tree: Tree,
  options: TsApiGeneratorSchema,
) {
  assertSupportedNxVersion(tree);
  const framework = options.framework ?? 'trpc';

  switch (framework) {
    case 'trpc':
      return tsTrpcApiGenerator(tree, {
        name: options.name,
        infra: options.infra,
        integrationPattern: options.integrationPattern,
        auth: options.auth,
        directory: options.directory,
        subDirectory: options.subDirectory,
        iac: options.iac,
        architecture: options.architecture,
        preferInstallDependencies: options.preferInstallDependencies,
      });
    case 'orpc':
      if (options.infra === 'http-ecs') {
        throw new Error(
          `infra 'http-ecs' is not implemented for the orpc framework. Use the trpc framework, or choose rest-lambda, http-lambda or none.`,
        );
      }
      return tsOrpcApiGenerator(tree, {
        name: options.name,
        infra: options.infra,
        integrationPattern: options.integrationPattern,
        auth: options.auth,
        directory: options.directory,
        subDirectory: options.subDirectory,
        iac: options.iac,
        preferInstallDependencies: options.preferInstallDependencies,
      });
    case 'smithy':
      if (options.infra === 'http-ecs') {
        throw new Error(
          `infra 'http-ecs' is not implemented for the smithy framework. Use the trpc framework, or choose rest-lambda.`,
        );
      }
      return tsSmithyApiGenerator(tree, {
        name: options.name,
        namespace: options.namespace,
        infra:
          options.infra === 'none'
            ? 'none'
            : ((options.infra ?? 'rest-lambda') as 'rest-lambda'),
        integrationPattern: options.integrationPattern,
        auth: options.auth,
        directory: options.directory,
        subDirectory: options.subDirectory,
        iac: options.iac,
        preferInstallDependencies: options.preferInstallDependencies,
      });
  }
}

export default tsApiGenerator;
