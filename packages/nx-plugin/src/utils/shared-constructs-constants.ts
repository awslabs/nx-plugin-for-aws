/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type { DeclaredTsDependency } from './declared-dependencies.js';
import type { ITsDepVersion } from './versions.js';

export const PACKAGES_DIR = 'packages';
export const SHARED_CONSTRUCTS_NAME = 'common-constructs';
export const SHARED_CONSTRUCTS_DIR = 'common/constructs';
export const SHARED_TERRAFORM_NAME = 'terraform';
export const SHARED_TERRAFORM_DIR = 'common/terraform';
export const SHARED_SHADCN_NAME = 'common-shadcn';
export const SHARED_SHADCN_DIR = 'common/shadcn';
export const SHARED_INFRA_CONFIG_NAME = 'common-infra-config';
export const SHARED_INFRA_CONFIG_DIR = 'common/infra-config';
export const SHARED_SCRIPTS_NAME = 'common-scripts';
export const SHARED_SCRIPTS_DIR = 'common/scripts';

/**
 * Where the shared emulator contributors live, from the workspace root. One
 * directory per workspace: every project's `emulate` target loads every file
 * in it, which is what lets a project reach a resource another project owns.
 */
export const CONTRIBUTORS_DIR = `${PACKAGES_DIR}/${SHARED_SCRIPTS_DIR}/src/emulator/contributors`;

export const DYNAMODB_GENERATOR_IDS = ['ts#dynamodb', 'py#dynamodb'];

/**
 * Directory the vended Terraform runtime-config modules aggregate into at apply
 * time, relative to the workspace root. The `entry` module writes leaf files
 * under `entries/<namespace>/`, and the `read` / `appconfig-deployment` modules
 * merge those into one `<namespace>.json` here.
 */
export const TERRAFORM_RUNTIME_CONFIG_DIR = `dist/${PACKAGES_DIR}/${SHARED_TERRAFORM_DIR}/runtime-config`;

/**
 * Runtime-config namespace the static website publishes to and reads back, as
 * passed to the `read` module by the vended static-website Terraform module.
 */
export const WEBSITE_RUNTIME_CONFIG_NAMESPACE = 'connection';

/**
 * File the Terraform aggregation writes the website's runtime config to,
 * relative to the workspace root.
 */
export const TERRAFORM_WEBSITE_RUNTIME_CONFIG_FILE = `${TERRAFORM_RUNTIME_CONFIG_DIR}/${WEBSITE_RUNTIME_CONFIG_NAMESPACE}.json`;

/**
 * What a generator records about the infrastructure it generated.
 *
 * Every generator that creates infrastructure records the `iac` it used, so a
 * predicate can tell a CDK project from a Terraform one at upgrade time. Absent
 * when the generator was run with no infrastructure, so its presence doubles as
 * "infrastructure was generated" — which is what gates the packages an infra
 * helper adds.
 */
export interface IacMetadata {
  readonly iac?: string;
}

/**
 * Whether infrastructure was generated at all, so the packages an infra helper
 * adds are only claimed where that helper ran.
 *
 * Reads `iac` rather than the generator's own `infra` option: every generator
 * resolves `iac` only on the infra branch, so one recorded field answers both
 * questions and no generator needs a second one.
 */
export const generatedInfrastructure = (m: IacMetadata): boolean =>
  m.iac !== undefined;

/**
 * Whether Terraform infrastructure was generated, for the versions only a `.tf`
 * module pins — a Terraform inline script's `uv run --with` pins, which the CDK
 * branch never writes.
 */
export const generatedTerraform = (m: IacMetadata): boolean =>
  m.iac === 'terraform';

/**
 * Whether CDK infrastructure was generated, for the packages only a construct
 * imports.
 */
export const generatedCdk = (m: IacMetadata): boolean => m.iac === 'cdk';

/**
 * Dependencies a caller must declare to use the shared constructs project.
 * Lives here so generators can spread it without importing the generator.
 *
 * `constructs` and `aws-cdk-lib` are gated on CDK because
 * `sharedConstructsGenerator` creates the TypeScript constructs project on that
 * branch alone — a Terraform workspace gets the shared Terraform project and
 * never receives them.
 */
export const SHARED_CONSTRUCTS_DEPENDENCIES = [
  { name: 'constructs', when: (m: IacMetadata) => m.iac === 'cdk' },
  { name: 'aws-cdk-lib', when: (m: IacMetadata) => m.iac === 'cdk' },
  { name: '@types/node' },
] as const satisfies readonly DeclaredTsDependency<
  ITsDepVersion,
  IacMetadata
>[];
