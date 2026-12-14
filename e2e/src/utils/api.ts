/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type RunCmdOpts, runCLI } from '../utils';

const AUTH_TYPES = ['iam', 'cognito', 'custom'] as const;
const INFRA_TYPES = ['rest-lambda', 'http-lambda'] as const;
const INTEGRATION_PATTERNS = ['isolated', 'shared'] as const;

const SHORT_INFRA: Record<(typeof INFRA_TYPES)[number], string> = {
  'http-lambda': 'http',
  'rest-lambda': 'rest',
};

const toPascalCase = (name: string): string =>
  name
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('');

export const generateApiProjectPermutations = async (
  generator: string,
  namePrefix: string,
  sep = '-',
  opts?: RunCmdOpts,
  framework?: string,
) => {
  const effectiveFramework =
    framework ?? (generator === 'ts#api' ? 'trpc' : undefined);
  const frameworkFlag = effectiveFramework
    ? ` --framework=${effectiveFramework}`
    : '';

  for (const auth of AUTH_TYPES) {
    for (const infra of INFRA_TYPES) {
      for (const integrationPattern of INTEGRATION_PATTERNS) {
        const name = [
          namePrefix,
          auth,
          SHORT_INFRA[infra],
          integrationPattern,
        ].join(sep);
        await runCLI(
          `generate @aws/nx-plugin:${generator} --name=${name}${frameworkFlag} --auth=${auth} --infra=${infra} --integrationPattern=${integrationPattern} --no-interactive`,
          opts,
        );

        if (opts?.cwd && effectiveFramework) {
          const projectJsonPath = join(
            opts.cwd,
            'packages',
            name,
            'project.json',
          );
          if (!existsSync(projectJsonPath)) {
            throw new Error(
              `Expected generated ${effectiveFramework} project at ${projectJsonPath}`,
            );
          }
          const projectJson = JSON.parse(
            readFileSync(projectJsonPath, 'utf-8'),
          );
          const apiType = projectJson.metadata?.apiType;
          if (apiType !== effectiveFramework) {
            throw new Error(
              `Expected project ${name} to have metadata.apiType="${effectiveFramework}", got "${apiType}"`,
            );
          }
          if (effectiveFramework === 'orpc') {
            const openApiPath = join(
              opts.cwd,
              'packages',
              name,
              'src',
              'openapi.ts',
            );
            if (!existsSync(openApiPath)) {
              throw new Error(`Expected oRPC OpenAPI module at ${openApiPath}`);
            }
          }
        }
      }
    }
  }
};

export const connectApiProjectPermutations = async (
  sourceProject: string,
  namePrefix: string,
  sep = '-',
  opts?: RunCmdOpts,
  framework?: string,
) => {
  const effectiveFramework = framework;

  for (const auth of AUTH_TYPES) {
    for (const infra of INFRA_TYPES) {
      for (const integrationPattern of INTEGRATION_PATTERNS) {
        const name = [
          namePrefix,
          auth,
          SHORT_INFRA[infra],
          integrationPattern,
        ].join(sep);
        await runCLI(
          `generate @aws/nx-plugin:connection --sourceProject=${sourceProject} --targetProject=${name} --no-interactive`,
          opts,
        );

        if (opts?.cwd && effectiveFramework === 'orpc') {
          const apiClassName = toPascalCase(name);
          const providerPath = join(
            opts.cwd,
            'packages',
            sourceProject,
            'src',
            'components',
            `${apiClassName}ClientProvider.tsx`,
          );
          const providerSource = existsSync(providerPath)
            ? readFileSync(providerPath, 'utf-8')
            : '';
          if (
            !providerSource.includes('@orpc/tanstack-query') ||
            providerSource.includes('@trpc/client')
          ) {
            throw new Error(
              `Expected oRPC React provider at ${providerPath} to use @orpc/tanstack-query (not tRPC)`,
            );
          }
        }
      }
    }
  }
};
