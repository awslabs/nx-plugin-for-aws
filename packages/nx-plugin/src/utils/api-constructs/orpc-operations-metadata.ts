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

export interface AddOrpcOperationsMetadataTargetOptions {
  apiNameKebabCase: string;
  /** The oRPC backend project the operations are derived from. */
  project: ProjectConfiguration;
  /** Template variables for the vended script (module format). */
  templateOptions: Record<string, unknown>;
}

/**
 * Adds operations metadata generation for an oRPC API deployed with Terraform.
 *
 * The operations are derived by traversing the router: a vended script writes
 * the same JSON shape the OpenAPI-based generator produces, which the
 * Terraform module reads to define one Lambda function and route per procedure.
 */
export const addOrpcOperationsMetadataTarget = (
  tree: Tree,
  {
    apiNameKebabCase,
    project,
    templateOptions,
  }: AddOrpcOperationsMetadataTargetOptions,
) =>
  addRouterOperationsMetadataTarget(tree, {
    apiNameKebabCase,
    project,
    filesOperationsDir: joinPathFragments(
      import.meta.dirname,
      '..',
      '..',
      'orpc',
      'backend',
      'files-operations',
    ),
    templateOptions,
  });
