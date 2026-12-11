/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { joinPathFragments, type Tree } from '@nx/devkit';
import {
  addDestructuredImport,
  appendToArrayViaGritQL,
  GRIT_INSERT_PLACEHOLDER,
  matchGritQL,
} from '../../../utils/ast.js';

/** Where the proxy templates live. */
export const PROXY_TEMPLATE_DIR = joinPathFragments(
  import.meta.dirname,
  'files',
  'emulator',
);

/** What the vite config imports the proxy from. */
export const PROXY_MODULE = './emulator-proxy';

/** The file that module names, in the project. */
export const PROXY_FILE = 'emulator-proxy.ts';

/** The plugin entry the config registers. */
const PROXY_ENTRY = 'emulatorProxy()';

/** A config that already imports the proxy. */
const IMPORTED = `\`import { $imports } from '${PROXY_MODULE}'\` where { $imports <: contains \`emulatorProxy\` }`;

/** A config that already registers the proxy among the plugins it declares. */
const REGISTERED = `\`plugins: [$items]\` where { $items <: within \`defineConfig($_)\`, $items <: contains \`${PROXY_ENTRY}\` }`;

/** What a user whose config could not take the edit has to do by hand. */
export const PROXY_MANUAL_STEP = `Register it by adding ${PROXY_ENTRY} from '${PROXY_MODULE}' to the plugins a newly generated website's vite config declares.`;

/**
 * Registers the dev-server proxy in a website's vite config: the import, and
 * the plugin entry among the ones `defineConfig` declares.
 *
 * Both edits are GritQL, and the file is restored untouched unless both landed
 * and neither left a placeholder behind — so a config a user has reshaped is
 * reported rather than half rewritten. A config holding a second `plugins:`
 * array inside `defineConfig`, which the vended config's commented `worker`
 * block invites, is exactly that case: the append fills one placeholder and
 * would leave the sentinel in the user's own source.
 *
 * Returns whether the proxy is registered once this has run, so a config that
 * already had it counts as registered and a re-run changes nothing.
 *
 * Shared by the generator and the migration that backfills the target, because
 * the two leaving a config in different states is the defect this closes.
 */
export const registerEmulatorProxy = async (
  tree: Tree,
  configPath: string,
): Promise<boolean> => {
  if (await matchGritQL(tree, configPath, REGISTERED)) {
    return true;
  }

  const original = tree.read(configPath, 'utf-8') ?? '';
  await addDestructuredImport(
    tree,
    configPath,
    ['emulatorProxy'],
    PROXY_MODULE,
  );
  // The import helper reports nothing, so the file is asked instead.
  let applied = await matchGritQL(tree, configPath, IMPORTED);
  applied &&= await appendToArrayViaGritQL(
    tree,
    configPath,
    'plugins:',
    PROXY_ENTRY,
    { scope: 'defineConfig($_)' },
  );
  applied &&= !(tree.read(configPath, 'utf-8') ?? '').includes(
    GRIT_INSERT_PLACEHOLDER,
  );
  if (!applied) {
    tree.write(configPath, original);
  }
  return applied;
};
