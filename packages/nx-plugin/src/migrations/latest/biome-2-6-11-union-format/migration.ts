/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  type MigrationReturnObject,
  type Tree,
  visitNotIgnoredFiles,
} from '@nx/devkit';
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
 * - Files the workspace's Biome config does not format (excluded, or with the
 *   formatter turned off globally or in an `overrides` entry), and files git
 *   ignores, are left alone. If the bundled Biome cannot tell which files those
 *   are, a next step says to run `biome format --write .`.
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

/** The command to run, through the package manager since Biome is a devDependency. */
const FORMAT_COMMAND =
  'run `biome format --write .` (for example `pnpm exec biome format --write .`)';

const SKIPPED_NEXT_STEP =
  'Biome stays below 2.6.11 in this workspace, so type-alias unions were left as they are. ' +
  'Biome 2.6.11 keeps a type alias union on one line when it fits. After you move `@biomejs/biome` to 2.6.11 or later, ' +
  `${FORMAT_COMMAND}, or the \`format\` target fails on unions written one member per line.`;

const UNCHECKED_NEXT_STEP =
  'The bundled Biome could not check which files your Biome config formats, so type-alias unions may be left as they are. ' +
  `Biome 2.6.11 keeps a type alias union on one line when it fits. ${FORMAT_COMMAND}, ` +
  'or the `format` target fails on unions written one member per line.';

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

  if (formatBiomeIncludedFiles(tree, candidates) === undefined) {
    return { nextSteps: [UNCHECKED_NEXT_STEP] };
  }

  return { nextSteps: [] };
}
