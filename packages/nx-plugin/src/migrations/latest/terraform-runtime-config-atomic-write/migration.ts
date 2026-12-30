/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type { MigrationReturnObject, Tree } from '@nx/devkit';
import { normalizeNewlines, restoreNewlines } from '../../../ts/rdb/utils.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import {
  PACKAGES_DIR,
  SHARED_TERRAFORM_DIR,
} from '../../../utils/shared-constructs-constants.js';

/**
 * Make the vended Terraform runtime-config modules write each namespace file
 * atomically, so a module reading one never sees it empty.
 *
 * `core/runtime-config/read` and `core/runtime-config/appconfig-deployment`
 * each aggregate the leaf entry files into the same
 * `dist/packages/common/terraform/runtime-config/<namespace>.json`, and
 * Terraform runs their `local-exec` provisioners in parallel. `write_text`
 * truncates the file and then writes it, so a reader that opens it in between
 * gets an empty file: `read`'s own `data.local_file` did, and the
 * `jsondecode(...)` in its `config` output failed the apply with an EOF error.
 *
 * Writing to a sibling temp file and `os.replace`-ing it over the destination
 * closes that window — the rename is atomic, so a reader sees either the
 * previous content or the new content, never a partial one.
 *
 * The Python sits inside a shell-quoted Terraform heredoc, so GritQL cannot
 * parse it and the edit is textual, anchored on the whole write statement. A
 * module whose aggregation no longer holds exactly that one line is left
 * untouched and reported via `nextSteps`, as is one whose script has no
 * `import os` for the rename to use. A module from before v0.109.1 has no
 * aggregation script at all, so it writes no namespace file and is skipped
 * without a report.
 *
 * How to write a migration:
 * - https://nx.dev/docs/kb/migration-generators
 * - What `nextSteps` means: https://nx.dev/docs/reference/devkit/MigrationReturnObject
 */

/** Where the vended runtime-config modules live in a workspace. */
export const RUNTIME_CONFIG_DIR = `${PACKAGES_DIR}/${SHARED_TERRAFORM_DIR}/src/core/runtime-config`;

/** The two vended modules that aggregate a namespace file. */
export const AGGREGATING_MODULES = [
  `${RUNTIME_CONFIG_DIR}/read/read.tf`,
  `${RUNTIME_CONFIG_DIR}/appconfig-deployment/appconfig-deployment.tf`,
];

/** The write the modules used to make, which truncates before it writes. */
export const TRUNCATING_WRITE =
  'output_file.write_text(json.dumps(merged, indent=2))';

/** What it becomes: write a sibling temp file, then rename it into place. */
export const ATOMIC_WRITE = [
  "tmp_file = output_file.with_name(f'.{output_file.name}.{os.getpid()}.tmp')",
  'tmp_file.write_text(json.dumps(merged, indent=2))',
  'os.replace(tmp_file, output_file)',
].join('\n');

/** The line that marks a module as already holding the atomic write. */
const ATOMIC_WRITE_MARKER = 'os.replace(tmp_file, output_file)';

/**
 * Either marker means the module aggregates the namespace file. Before
 * v0.109.1 the `read` module held neither: it only read the file, so it has
 * nothing to write atomically.
 */
const AGGREGATION_MARKERS = ['aggregate_namespace', 'write_text('];

/**
 * The import the atomic write needs. The aggregation script only gained it in
 * v1.0.0-rc.19, when the entry paths moved from inline interpolation into a
 * provisioner `environment` block read with `os.environ`.
 */
export const OS_IMPORT = /^import os$/m;

/** Count of non-overlapping occurrences of `needle` in `haystack`. */
const count = (haystack: string, needle: string): number =>
  haystack.split(needle).length - 1;

const divergedNextStep = (filePath: string, hasOsImport: boolean): string =>
  `${filePath}: its namespace aggregation no longer holds exactly one \`${TRUNCATING_WRITE}\`, so it was left unchanged. ${
    hasOsImport ? '' : 'Add `import os` to that script first. '
  }Write the merged JSON to a sibling temp file and \`os.replace\` that over the namespace file — a sibling module aggregates the same file, so a reader can otherwise catch it empty and the apply fails decoding it.`;

const missingOsImportNextStep = (filePath: string): string =>
  `${filePath}: its namespace aggregation has no \`import os\`, which the atomic write needs, so it was left unchanged. Add \`import os\` to that script, then replace \`${TRUNCATING_WRITE}\` with a write to a sibling temp file that \`os.replace\` renames over the namespace file — a sibling module aggregates the same file, so a reader can otherwise catch it empty and the apply fails decoding it.`;

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];
  let migrated = false;

  for (const filePath of AGGREGATING_MODULES) {
    if (!tree.exists(filePath)) {
      continue; // This workspace has no Terraform runtime config.
    }

    const original = tree.read(filePath, 'utf-8') ?? '';
    const contents = normalizeNewlines(original);

    if (contents.includes(ATOMIC_WRITE_MARKER)) {
      continue; // Already migrated, so a re-run is a no-op.
    }

    if (!AGGREGATION_MARKERS.some((marker) => contents.includes(marker))) {
      // Before v0.109.1 this module only read the namespace file, so it never
      // truncates one and there is nothing for the user to do either.
      continue;
    }

    // All or nothing: a second copy of the anchor would leave a truncating
    // write behind, so such a file is reported rather than half-rewritten.
    // This runs before the `import os` check, so a file that no longer holds
    // the shipped write is reported as diverged whatever its imports are, and
    // the message asks for the import when the script has none.
    if (count(contents, TRUNCATING_WRITE) !== 1) {
      nextSteps.push(divergedNextStep(filePath, OS_IMPORT.test(contents)));
      continue;
    }

    // The atomic write calls `os.getpid()` and `os.replace`, so rewriting a
    // script that does not bind `os` — as every aggregation before
    // v1.0.0-rc.19 does not — would raise NameError on every apply.
    if (!OS_IMPORT.test(contents)) {
      nextSteps.push(missingOsImportNextStep(filePath));
      continue;
    }

    tree.write(
      filePath,
      restoreNewlines(
        contents.replace(TRUNCATING_WRITE, ATOMIC_WRITE),
        original,
      ),
    );
    migrated = true;
  }

  if (migrated) {
    await formatFilesInSubtree(tree, RUNTIME_CONFIG_DIR);
  }

  return { nextSteps };
}
