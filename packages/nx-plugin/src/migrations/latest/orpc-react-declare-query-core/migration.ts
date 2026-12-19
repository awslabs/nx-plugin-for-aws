/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  detectPackageManager,
  getProjects,
  joinPathFragments,
  type MigrationReturnObject,
  readJson,
  type Tree,
} from '@nx/devkit';
import { addTsDependencies } from '../../../utils/add-dependencies.js';
import { buildInstallCommand } from '../../../utils/commands.js';
import { declareDependencies } from '../../../utils/declared-dependencies.js';
import { formatFilesInSubtree } from '../../../utils/format.js';

/**
 * A website wired to an oRPC API imports `createTanstackQueryUtils` from
 * `@orpc/tanstack-query`, which only *peers* `@tanstack/query-core` — nothing in
 * the website's manifest depended on it. An install that ignores peers
 * (`npm install --legacy-peer-deps`, and the second of the two installs a
 * generated workspace is built with) then leaves the hoisted
 * `@orpc/tanstack-query` with no copy to resolve, and the website's build fails
 * on `failed to resolve import "@tanstack/query-core"`.
 *
 * Today's generator declares it, so this adds it to the websites that already
 * carry the connection. The version comes from the vended pins, which hold
 * `@tanstack/query-core` at exactly the version `@tanstack/react-query` depends
 * on, so the workspace keeps a single hoisted copy.
 *
 * A website that already declares the package is left as the user wrote it.
 *
 * How to write a migration:
 * - https://nx.dev/docs/kb/migration-generators
 * - What `nextSteps` means: https://nx.dev/docs/reference/devkit/MigrationReturnObject
 */

/** The id the oRPC react connection records against the website it wires. */
const ORPC_REACT_GENERATOR_ID = 'ts#orpc-api#react-connection';

/**
 * Declared here rather than taken from the generator so a later change to what
 * that generator owns cannot turn this migration into a silent no-op.
 */
const DEPENDENCIES = declareDependencies()({
  ts: [{ name: '@tanstack/query-core' }],
});

/** The package this adds, named once for both the check and the declaration. */
const QUERY_CORE = '@tanstack/query-core';

/**
 * Whether a manifest already declares the package, however the user pinned it.
 *
 * Only called for a manifest the loop below has found, which owns the existence
 * check because a project without one is skipped rather than given one.
 */
const alreadyDeclared = (tree: Tree, manifestPath: string): boolean => {
  const manifest = readJson(tree, manifestPath);
  return (
    manifest.dependencies?.[QUERY_CORE] !== undefined ||
    manifest.devDependencies?.[QUERY_CORE] !== undefined
  );
};

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  let declared = false;

  for (const project of getProjects(tree).values()) {
    const components = (
      project.metadata as { components?: { generator?: string }[] } | undefined
    )?.components;
    const connected = (components ?? []).some(
      (component) => component.generator === ORPC_REACT_GENERATOR_ID,
    );
    if (!connected) continue;

    const manifestPath = joinPathFragments(project.root, 'package.json');
    if (!tree.exists(manifestPath) || alreadyDeclared(tree, manifestPath)) {
      continue;
    }

    addTsDependencies(tree, DEPENDENCIES, { projectRoot: project.root });
    declared = true;
  }

  await formatFilesInSubtree(tree);

  // `nx migrate` installs only when the root manifest changes, and this adds the
  // dependency to a project's. Without an install the lock file still has no
  // `@tanstack/query-core`, so the build fails exactly as it did before.
  return {
    nextSteps: declared
      ? [
          `${QUERY_CORE} was added to the websites connected to an oRPC API. Run \`${buildInstallCommand(
            detectPackageManager(tree.root),
          )}\` to update the lock file.`,
        ]
      : [],
  };
}
