/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  joinPathFragments,
  type ProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { addRouterOperationsMetadataTarget } from './operations-metadata.js';

export interface AddTrpcOperationsMetadataTargetOptions {
  apiNameKebabCase: string;
  /** The tRPC backend project the operations are derived from. */
  project: ProjectConfiguration;
  /** Template variables for the vended script (module format). */
  templateOptions: Record<string, unknown>;
}

/**
 * Adds operations metadata generation for a tRPC API deployed with Terraform.
 *
 * tRPC has no OpenAPI specification, so the operations are derived by walking
 * the router: a vended script writes the same JSON shape the OpenAPI-based
 * generator produces, which the Terraform module reads to define one Lambda
 * function and route per procedure.
 */
export const addTrpcOperationsMetadataTarget = (
  tree: Tree,
  {
    apiNameKebabCase,
    project,
    templateOptions,
  }: AddTrpcOperationsMetadataTargetOptions,
) =>
  addRouterOperationsMetadataTarget(tree, {
    apiNameKebabCase,
    project,
    filesOperationsDir: joinPathFragments(
      import.meta.dirname,
      '..',
      '..',
      'trpc',
      'backend',
      'files-operations',
    ),
    templateOptions,
  });
