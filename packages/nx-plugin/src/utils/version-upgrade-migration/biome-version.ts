/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  getDependencyVersionFromPackageJson,
  readJson,
  type Tree,
} from '@nx/devkit';
import { gte, minVersion, validRange } from 'semver';
import { ownedDependencies } from './owned-dependencies.js';
import { syncedTsVersion } from './sync-vended-versions.js';

const BIOME = '@biomejs/biome';

/** Whether every version a semver range allows is `min` or later. */
const allowsOnlyAtLeast = (specifier: unknown, min: string): boolean => {
  if (typeof specifier !== 'string' || validRange(specifier) === null) {
    return false;
  }
  const lowest = minVersion(specifier);
  return lowest !== null && gte(lowest, min);
};

/**
 * Whether the workspace runs Biome `min` or later once `nx migrate` finishes.
 *
 * The version sync runs after every other migration in the same `nx migrate`,
 * so the root `package.json` still holds the old Biome when a migration runs.
 * The check takes the lowest version the declared range (or the catalog entry
 * it references) allows, then the version the sync will move Biome to. A tag,
 * alias or missing declaration counts only when the sync moves it.
 *
 * Shared by released migrations (`v1.3.1`) as well as `latest/` ones: a change
 * here changes what a shipped migration does, so keep both specs passing.
 */
export const runsBiomeAtLeastAfterMigrate = async (
  tree: Tree,
  min: string,
): Promise<boolean> => {
  if (!tree.exists('package.json')) {
    return false;
  }
  const { dependencies, devDependencies } = readJson(tree, 'package.json');
  const declared: unknown = devDependencies?.[BIOME] ?? dependencies?.[BIOME];
  if (declared === undefined) {
    return false;
  }
  const resolved = getDependencyVersionFromPackageJson(
    tree,
    BIOME,
    'package.json',
    ['devDependencies', 'dependencies'],
  );
  if (allowsOnlyAtLeast(resolved, min)) {
    return true;
  }
  return allowsOnlyAtLeast(
    syncedTsVersion(tree, await ownedDependencies(tree), BIOME, declared),
    min,
  );
};
