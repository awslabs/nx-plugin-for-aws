/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { type MigrationReturnObject, type Tree, updateJson } from '@nx/devkit';
import { formatFilesInSubtree } from '../../../utils/format.js';

/**
 * The workspace gained a root `emulate` script beside `dev`, so
 * `<package manager> emulate` starts every project that can run against AWS
 * Emulator, as `dev` does for the local-container targets.
 *
 * The script is written by `init`, which also writes `dev`, so this applies to
 * every workspace rather than only those with a project that has an `emulate`
 * target — that is what a freshly generated workspace holds, and the script is
 * harmless where no project has the target.
 *
 * `emulate` goes directly after `dev` so the script block matches the order
 * `init` writes today.
 *
 * How to write a migration:
 * - https://nx.dev/docs/kb/migration-generators
 * - What `nextSteps` means: https://nx.dev/docs/reference/devkit/MigrationReturnObject
 */

const DEV_SCRIPT = 'nx run-many --target dev';
const EMULATE_SCRIPT = 'nx run-many --target emulate';

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];

  if (!tree.exists('package.json')) {
    return { nextSteps };
  }

  let changed = false;

  updateJson(tree, 'package.json', (packageJson) => {
    const scripts: Record<string, string> = packageJson.scripts ?? {};

    // Already migrated, so a re-run changes nothing.
    if (scripts.emulate === EMULATE_SCRIPT) {
      return packageJson;
    }
    if (scripts.emulate !== undefined) {
      nextSteps.push(
        `package.json: the root 'emulate' script is yours, so it was left as it is. The workspace's generated form is '${EMULATE_SCRIPT}'.`,
      );
      return packageJson;
    }
    if (scripts.dev !== DEV_SCRIPT) {
      nextSteps.push(
        `package.json: add an 'emulate' script of '${EMULATE_SCRIPT}' by hand — the root 'dev' script no longer matches the shape the generators produced, so where to put it beside it could not be read.`,
      );
      return packageJson;
    }

    changed = true;
    // Rebuilt rather than appended, so `emulate` sits where a freshly
    // generated workspace has it.
    const migrated: Record<string, string> = {};
    for (const [name, script] of Object.entries(scripts)) {
      migrated[name] = script;
      if (name === 'dev') {
        migrated.emulate = EMULATE_SCRIPT;
      }
    }

    return { ...packageJson, scripts: migrated };
  });

  if (changed) {
    await formatFilesInSubtree(tree);
  }

  return { nextSteps };
}
