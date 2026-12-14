/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  type MigrationReturnObject,
  type Tree,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import path from 'path';
import { formatBiomeIncludedFiles } from '../../../utils/format.js';
import { runsBiomeAtLeastAfterMigrate } from '../../../utils/version-upgrade-migration/biome-version.js';

/**
 * Reformat type-alias unions the way Biome 2.6.11 prints them.
 *
 * Biome 2.6.11 keeps a type alias union on one line when it fits after `=`
 * (biomejs/biome#13602). Code formatted by Biome 2.6.10 or earlier writes such
 * unions one member per line, so after the upgrade the vended `format` target
 * fails on them, and `lint` and `build` stop with it.
 *
 * Guardrails:
 * - A workspace without `biome.json` is left alone.
 * - Only TypeScript and JavaScript files holding a line break between `=` and a
 *   leading `|` are formatted, so files without such a union are not touched.
 *   Those files are formatted whole with the bundled Biome and the workspace's
 *   own `biome.json`, as `biome format --write` would.
 * - Files the workspace's Biome config excludes from formatting, and files git
 *   ignores, are left alone.
 * - Biome 2.6.10 prints those unions back on several lines, so files are
 *   formatted only when the workspace runs Biome 2.6.11 or later once
 *   `nx migrate` finishes. Otherwise nothing changes and a next step says what
 *   to run after moving to Biome 2.6.11.
 * - Idempotent: a second run finds nothing left to change.
 */

const BIOME_CONFIG = 'biome.json';

/** First Biome release that prints a type alias union on one line. */
const MIN_BIOME_VERSION = '2.6.11';

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

/** A line break between `=` and a union's leading `|`. */
const MULTILINE_UNION = /=[ \t]*\r?\n[ \t]*\|/;

const SKIPPED_NEXT_STEP =
  'Biome stays below 2.6.11 in this workspace, so type-alias unions were left as they are. ' +
  'Biome 2.6.11 keeps a type alias union on one line when it fits. After you move `@biomejs/biome` to 2.6.11 or later, ' +
  'run `biome format --write .`, or the `format` target fails on unions written one member per line.';

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  if (!tree.exists(BIOME_CONFIG)) {
    return { nextSteps: [] };
  }

  const candidates: string[] = [];
  visitNotIgnoredFiles(tree, '.', (filePath) => {
    if (
      SOURCE_EXTENSIONS.has(path.extname(filePath)) &&
      MULTILINE_UNION.test(tree.read(filePath, 'utf-8') ?? '')
    ) {
      candidates.push(filePath);
    }
  });
  if (candidates.length === 0) {
    return { nextSteps: [] };
  }
  if (!(await runsBiomeAtLeastAfterMigrate(tree, MIN_BIOME_VERSION))) {
    return { nextSteps: [SKIPPED_NEXT_STEP] };
  }

  formatBiomeIncludedFiles(tree, candidates);

  return { nextSteps: [] };
}
