/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type { ProjectConfiguration, Tree } from '@nx/devkit';
import { normalizePath } from '@nx/devkit';
import * as path from 'path';
import { readProjectConfigurationUnqualified } from './nx.js';

export const getRelativePathToRoot = (
  tree: Tree,
  projectName: string,
): string => {
  const projectConfig = readProjectConfigurationUnqualified(tree, projectName);
  const projectRoot = projectConfig.root;
  return getRelativePathToRootByDirectory(projectRoot);
};

export const getRelativePathToRootByDirectory = (directory: string): string => {
  // Count the number of path segments to determine how many '../' we need.
  // '.' segments (Nx's root project has root '.', and a directory may be
  // written as './apps/foo') stay in place, so they don't add a level.
  // '..' segments are not resolved: each one still counts as a level, so
  // callers should pass a normalized path that doesn't climb out of itself.
  const levels = directory
    .split(/[\\/]/)
    .filter((segment) => segment && segment !== '.').length;
  // Create the relative path back to root
  return '../'.repeat(levels);
};

/**
 * Convert an absolute path within a project to a path relative to the project
 * root, with posix separators. The separators matter because callers write the
 * result into a user's workspace — a target's command, a metadata entry — and a
 * workspace generated on Windows should hold the same text as one generated
 * anywhere else.
 */
export const toProjectRelativePath = (
  projectConfiguration: ProjectConfiguration,
  absolutePath: string,
): string => {
  return normalizePath(path.relative(projectConfiguration.root, absolutePath));
};
