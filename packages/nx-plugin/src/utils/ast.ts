/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { QueryBuilder } from '@getgrit/gritql';
import type { Tree } from '@nx/devkit';
import * as path from 'path';
import {
  LANGUAGE_COMMENT_SYNTAX,
  readLicenseConfig,
} from '../license/config.js';
import type { CommentSyntax } from '../license/config-types.js';
import { parseFile } from '../license/sync/generator.js';
import { updateGitIgnore } from './git.js';
import { isEsmWorkspace } from './module-format.js';

const GRIT_DIR = '.grit';

/**
 * Normalize a relative module specifier for the workspace's module format.
 * ESM (`nodenext`) requires an explicit `.js` extension on relative imports;
 * CommonJS (`node16`) resolves them extensionless. Callers always pass the ESM
 * form (with `.js`); this strips the extension for CommonJS workspaces.
 */
const normalizeModuleSpecifier = (tree: Tree, from: string): string => {
  if (isEsmWorkspace(tree)) {
    return from;
  }
  const isRelative = from.startsWith('./') || from.startsWith('../');
  return isRelative && from.endsWith('.js')
    ? from.slice(0, -'.js'.length)
    : from;
};

// Pin the gritql native library's "global" stdlib directory to <workspace>/.grit so it doesn't try to write to /usr/local/.grit (or wherever node's grandparent resolves to).
const ensureGritDir = (tree: Tree) => {
  process.env.GRIT_GLOBAL_DIR ??= path.join(tree.root, GRIT_DIR);
  updateGitIgnore(tree, '.', (patterns) => [...patterns, GRIT_DIR]);
};

const assertFilePath = (tree: Tree, filePath: string) => {
  if (!tree.exists(filePath)) {
    throw new Error(`No file located at ${filePath}`);
  }
};

/**
 * Insert `statement` at the top of a file, below any hashbang and leading
 * comment block. Keeps a license header first in the file, so `license#sync`
 * doesn't see it displaced and prepend a second one.
 *
 * The leading comment is skipped whatever it says — a header, a placeholder or a
 * note — so nothing here has to identify a license.
 *
 * Splits the file with the sync generator's own `parseFile`, resolving the
 * comment syntax the way the sync does: the workspace's configured
 * `commentSyntax` for the extension first, then the built-in table. That way an
 * extension only the user's config covers is still recognised. An extension
 * neither covers has no comment syntax to find, so the statement goes at the top.
 */
const insertBelowLeadingComments = async (
  tree: Tree,
  filePath: string,
  contents: string,
  statement: string,
): Promise<string> => {
  const extension = filePath.split('.').pop() ?? '';
  let syntax: CommentSyntax | undefined;
  try {
    syntax = (await readLicenseConfig(tree))?.source?.header?.commentSyntax?.[
      extension
    ];
  } catch {
    // Reading the config evaluates it, which throws on a config that doesn't
    // load — including this file itself while a generator is mid-edit. A config
    // we can't read must not stop an import being added, so fall back to the
    // defaults. (A config that simply doesn't exist reads as undefined.)
  }
  syntax ??= LANGUAGE_COMMENT_SYNTAX[extension];
  if (!syntax) {
    return `${statement}\n${contents}`;
  }

  const { hashbang, header, body } = parseFile(contents, syntax);
  if (!hashbang && !header) {
    return `${statement}\n${contents}`;
  }
  return [
    ...(hashbang ? [hashbang] : []),
    ...(header ? [header] : []),
    statement,
    body,
  ].join('\n');
};

export const addDestructuredImport = async (
  tree: Tree,
  filePath: string,
  variableNames: string[],
  from: string,
) => {
  assertFilePath(tree, filePath);
  from = normalizeModuleSpecifier(tree, from);

  // Check if there's an existing import from this module
  const hasExistingImport = await matchGritQL(
    tree,
    filePath,
    `\`import { $_ } from '${from}'\``,
  );

  if (hasExistingImport) {
    // For each new variable, use GritQL rewrite to add it if not already present
    for (const variableName of variableNames) {
      const localName = variableName.includes(' as ')
        ? variableName.split(' as ')[1]
        : variableName;
      // Use rewrite (=>) which correctly handles comma-separated import specifier lists
      await applyGritQL(
        tree,
        filePath,
        `\`import { $imports } from '${from}'\` => \`import { $imports, ${variableName} } from '${from}'\` where { $imports <: not contains \`${localName}\` }`,
      );
    }
  } else {
    // No existing import — add a new one below any hashbang and leading comment
    const specifiers = variableNames.join(', ');
    const contents = tree.read(filePath)!.toString();
    tree.write(
      filePath,
      await insertBelowLeadingComments(
        tree,
        filePath,
        contents,
        `import { ${specifiers} } from '${from}';`,
      ),
    );
  }
};

/**
 * Ensure a Python `from <module> import <name1>, <name2>, ...` statement
 * exists in the given file. If the module already has a `from <module> import`
 * line, any missing names are appended; otherwise a fresh import statement is
 * prepended to the file (ruff's import sorter will reorder it into place on
 * the next format pass).
 *
 * We try to append first (which only succeeds if an import-from for the
 * module already exists AND the name isn't yet in the list). If nothing
 * was rewritten after trying every requested name, we fall back to checking
 * whether the module is imported at all; if not, we prepend a fresh
 * `from <module> import ...` line.
 */
export const addPythonDestructuredImport = async (
  tree: Tree,
  filePath: string,
  variableNames: string[],
  from: string,
) => {
  assertFilePath(tree, filePath);

  // Determine whether there's any `from <module> import ...` line in the file.
  // We detect this by attempting a no-op transformation — the file is unchanged,
  // but a successful match tells us the line exists.
  const beforeContents = tree.read(filePath)!.toString();
  let moduleAlreadyImported = false;
  for (const variableName of variableNames) {
    // Appends the name if the import-from exists and the name isn't already there.
    const appended = await applyGritQL(
      tree,
      filePath,
      `language python\n\`from ${from} import $names\` where { $names <: not contains \`${variableName}\`, $names += \`, ${variableName}\` }`,
    );
    if (appended) {
      moduleAlreadyImported = true;
    }
  }

  // If the append succeeded for at least one name, we know the module line
  // exists; we're done. If nothing was appended we need to distinguish
  // between "module not imported" (need to add a new line) and "module
  // imported but all names already present" (no-op).
  if (moduleAlreadyImported) {
    return;
  }

  const allAlreadyPresent = await matchGritQL(
    tree,
    filePath,
    `language python\n\`from ${from} import $names\` where { ${variableNames
      .map((n) => `$names <: contains \`${n}\``)
      .join(', ')} }`,
  );
  if (allAlreadyPresent) {
    return;
  }

  // No existing `from <module> import` line — add one below any hashbang and
  // leading comment. Ruff's import sorter will place it in the right group on
  // the next formatter pass.
  const specifiers = variableNames.join(', ');
  tree.write(
    filePath,
    await insertBelowLeadingComments(
      tree,
      filePath,
      beforeContents,
      `from ${from} import ${specifiers}`,
    ),
  );
};

/**
 * Adds an `import <variableName> from '<from>'; statement to the beginning of the file,
 * if it doesn't already exist
 */
export const addSingleImport = async (
  tree: Tree,
  filePath: string,
  variableName: string,
  from: string,
) => {
  assertFilePath(tree, filePath);
  from = normalizeModuleSpecifier(tree, from);

  // Check if default import already exists using GritQL
  const alreadyImported = await matchGritQL(
    tree,
    filePath,
    `\`import ${variableName} from '${from}'\``,
  );
  if (alreadyImported) {
    return;
  }

  // The same identifier bound to a different module would be a duplicate
  // declaration, so refuse rather than emit a file that cannot compile.
  const identifierTaken = await matchGritQL(
    tree,
    filePath,
    `\`import ${variableName} from $module\``,
  );
  if (identifierTaken) {
    throw new Error(
      `Cannot import ${variableName} from '${from}' in ${filePath}: ${variableName} is already imported from a different module. Rename the project so its generated identifier does not collide.`,
    );
  }

  // Add the import below any hashbang and leading comment
  const contents = tree.read(filePath)!.toString();
  tree.write(
    filePath,
    await insertBelowLeadingComments(
      tree,
      filePath,
      contents,
      `import ${variableName} from '${from}';`,
    ),
  );
};

/**
 * Adds an `export * from '<from>'; statement to the given TypeScript file.
 * Note that this will create the file if it does not exist in the tree.
 */
export const addStarExport = async (
  tree: Tree,
  filePath: string,
  from: string,
) => {
  from = normalizeModuleSpecifier(tree, from);
  const contents = tree.read(filePath)?.toString() ?? '';

  // For empty/non-existent files, just write the export
  if (!contents.trim()) {
    tree.write(filePath, `export * from '${from}';\n`);
    return;
  }

  // Check if already exported using GritQL
  const alreadyExported = await matchGritQL(
    tree,
    filePath,
    `\`export * from '${from}'\``,
  );
  if (alreadyExported) {
    return;
  }

  tree.write(
    filePath,
    await insertBelowLeadingComments(
      tree,
      filePath,
      contents,
      `export * from '${from}';`,
    ),
  );
};

/**
 * Adds an `export { <names> } from '<from>';` statement to the given TypeScript
 * file, merging into an existing re-export of the same module when there is one.
 * Note that this will create the file if it does not exist in the tree.
 *
 * Adding to whatever is already there is what lets a barrel the user curates —
 * their own entities, models or components — survive a generator re-run while
 * the generated entry is still registered.
 */
export const addNamedExport = async (
  tree: Tree,
  filePath: string,
  names: string[],
  from: string,
) => {
  from = normalizeModuleSpecifier(tree, from);
  const contents = tree.read(filePath)?.toString() ?? '';

  if (!contents.trim()) {
    tree.write(filePath, `export { ${names.join(', ')} } from '${from}';\n`);
    return;
  }

  const hasExistingExport = await matchGritQL(
    tree,
    filePath,
    `\`export { $_ } from '${from}'\``,
  );

  if (hasExistingExport) {
    for (const name of names) {
      await applyGritQL(
        tree,
        filePath,
        `\`export { $names } from '${from}'\` => \`export { $names, ${name} } from '${from}'\` where { $names <: not contains \`${name}\` }`,
      );
    }
    return;
  }

  const missing: string[] = [];
  for (const name of names) {
    if (!(await matchGritQL(tree, filePath, `\`${name}\``))) {
      missing.push(name);
    }
  }
  if (missing.length === 0) {
    return;
  }

  tree.write(
    filePath,
    await insertBelowLeadingComments(
      tree,
      filePath,
      contents,
      `export { ${missing.join(', ')} } from '${from}';`,
    ),
  );
};

/**
 * Return whether or not the given identifier is exported in the source file.
 * Checks for both `export { Identifier }` and `export type Identifier = ...`.
 */
export const hasExportDeclaration = async (
  tree: Tree,
  source: string,
  identifierName: string,
): Promise<boolean> => {
  ensureGritDir(tree);
  const patterns = [
    `\`export type ${identifierName} = $_\``,
    `\`export { ${identifierName} }\``,
    `\`export type { ${identifierName} } from $_\``,
  ];

  for (const pattern of patterns) {
    try {
      const q = new QueryBuilder(`$p => $p where { $p <: ${pattern} }`);
      const result = await q.applyToFile({
        path: 'check.ts',
        content: source,
      });
      if (result !== null) return true;
    } catch {
      // Pattern didn't match, try next
    }
  }

  return false;
};

/**
 * Apply a GritQL pattern to a file in the Nx tree.
 */
export const applyGritQL = async (
  tree: Tree,
  filePath: string,
  pattern: string,
): Promise<boolean> => {
  if (!tree.exists(filePath)) throw new Error(`No file at ${filePath}`);
  ensureGritDir(tree);
  const source = tree.read(filePath)!.toString();
  const query = new QueryBuilder(pattern);
  const result = await query.applyToFile({ path: filePath, content: source });
  if (result && result.content !== source) {
    tree.write(filePath, result.content);
    return true;
  }
  return false;
};

/**
 * Check whether a GritQL pattern matches anywhere in a file.
 * Returns true if the pattern matches at least once.
 *
 * Accepts raw GritQL, including patterns that start with a `language <name>`
 * header (e.g. `language python\n\`print($_)\``) — the pattern is passed
 * straight through to QueryBuilder without any wrapping rewrite.
 */
export const matchGritQL = async (
  tree: Tree,
  filePath: string,
  pattern: string,
): Promise<boolean> => {
  if (!tree.exists(filePath)) return false;
  ensureGritDir(tree);
  const source = tree.read(filePath)!.toString();
  let matched = false;
  try {
    const query = new QueryBuilder(pattern);
    query.filter(() => {
      matched = true;
      return true;
    });
    await query.applyToFile({ path: filePath, content: source });
  } catch {
    return false;
  }
  return matched;
};

/**
 * Capture the source text of the first match of a GritQL pattern.
 *
 * For example `` `dependencyCheck: $_` `` returns the whole
 * `dependencyCheck: { ... }` property text. Returns undefined if nothing
 * matches. The file is not modified.
 */
export const captureGritQL = async (
  tree: Tree,
  filePath: string,
  pattern: string,
): Promise<string | undefined> => {
  if (!tree.exists(filePath)) return undefined;
  ensureGritDir(tree);
  const source = tree.read(filePath)!.toString();
  let captured: string | undefined;
  try {
    const query = new QueryBuilder(pattern);
    query.filter((node) => {
      captured ??= node.text();
      return true;
    });
    await query.applyToFile({ path: filePath, content: source });
  } catch {
    return undefined;
  }
  return captured;
};

/**
 * Like `captureGritQL`, but returns one metavariable's binding (e.g. `mod`
 * for `$mod`) instead of the whole matched node.
 */
export const captureGritQLVariable = async (
  tree: Tree,
  filePath: string,
  pattern: string,
  variableName: string,
): Promise<string | undefined> => {
  if (!tree.exists(filePath)) return undefined;
  ensureGritDir(tree);
  const source = tree.read(filePath)!.toString();
  // The underlying binding lookup requires the `$` sigil.
  const name = variableName.startsWith('$') ? variableName : `$${variableName}`;
  let captured: string | undefined;
  try {
    const query = new QueryBuilder(pattern);
    query.filter((node) => {
      captured ??= node.var(name) ?? undefined;
      return true;
    });
    await query.applyToFile({ path: filePath, content: source });
  } catch {
    return undefined;
  }
  return captured;
};

/**
 * Like {@link captureAllGritQL}, but returns one metavariable's binding for every
 * match rather than the whole matched node.
 *
 * This is what lets a caller work on the value a pattern isolated — matching
 * `` `runtime: $value` `` and reading `$value` gives `Runtime.NODEJS_24_X` alone,
 * so nothing downstream has to re-derive the assignment around it.
 *
 * A match whose metavariable is unbound contributes nothing, so the result holds
 * only real bindings. Returns undefined if the pattern could not be applied,
 * which an empty array cannot express.
 */
export const captureAllGritQLVariable = async (
  tree: Tree,
  filePath: string,
  pattern: string,
  variableName: string,
): Promise<string[] | undefined> => {
  if (!tree.exists(filePath)) return undefined;
  ensureGritDir(tree);
  const source = tree.read(filePath)!.toString();
  // The underlying binding lookup requires the `$` sigil.
  const name = variableName.startsWith('$') ? variableName : `$${variableName}`;
  const captured: string[] = [];
  try {
    const query = new QueryBuilder(pattern);
    query.filter((node) => {
      const bound = node.var(name);
      if (bound !== null && bound !== undefined) {
        captured.push(bound);
      }
      return true;
    });
    await query.applyToFile({ path: filePath, content: source });
  } catch {
    return undefined;
  }
  return captured;
};

/**
 * Return the text of every node matching the GritQL pattern, in document order.
 */
export const captureAllGritQL = async (
  tree: Tree,
  filePath: string,
  pattern: string,
): Promise<string[]> => {
  if (!tree.exists(filePath)) return [];
  ensureGritDir(tree);
  const source = tree.read(filePath)!.toString();
  const captured: string[] = [];
  try {
    const query = new QueryBuilder(pattern);
    query.filter((node) => {
      captured.push(node.text());
      return true;
    });
    await query.applyToFile({ path: filePath, content: source });
  } catch {
    return [];
  }
  return captured;
};

/**
 * A unique token that is a valid identifier, so it can stand in for an array
 * element or object property inside a GritQL rewrite.
 */
export const GRIT_INSERT_PLACEHOLDER = '__GRIT_INSERT_PLACEHOLDER__';

/**
 * Apply a GritQL rewrite that inserts {@link GRIT_INSERT_PLACEHOLDER}, then
 * replace the placeholder with `text`. Routing user-provided text through a
 * placeholder keeps it out of the GritQL pattern, where quotes, backticks or
 * `${...}` would otherwise break parsing.
 *
 * Any separator (e.g. a leading `, ` when appending to an array) must be part
 * of the GritQL pattern, not `text`. The one adjustment made here: if the
 * placeholder lands after a trailing line comment (`// ...`) — which would
 * comment out the text — the text is moved to its own line.
 *
 * The rewrite puts a placeholder at **every** match, and only one is swapped
 * back, so a pattern that matched twice would leave the sentinel in the file.
 * The sentinel is a valid identifier, so nothing would throw and the user's
 * own build would be the first thing to fail. The file is restored and false
 * returned instead, which a caller that scopes its pattern never sees.
 *
 * The caller formats afterwards. Returns true if the pattern matched and the
 * file changed.
 */
export const insertViaGritQL = async (
  tree: Tree,
  filePath: string,
  pattern: string,
  text: string,
): Promise<boolean> => {
  const original = tree.read(filePath, 'utf-8');
  if (original === null || !(await applyGritQL(tree, filePath, pattern))) {
    return false;
  }
  const content = tree.read(filePath)!.toString();
  const at = content.indexOf(GRIT_INSERT_PLACEHOLDER);
  const lineSoFar = content.slice(content.lastIndexOf('\n', at) + 1, at);
  const replacement = lineSoFar.includes('//') ? `\n${text}` : text;

  // Function replacer so `$` in `text` isn't treated as a replacement pattern.
  const inserted = content.replace(GRIT_INSERT_PLACEHOLDER, () => replacement);
  if (inserted.includes(GRIT_INSERT_PLACEHOLDER)) {
    tree.write(filePath, original);
    return false;
  }
  tree.write(filePath, inserted);
  return true;
};

/**
 * Append `entry` to an array, skipping arrays that already contain it, e.g.
 * `` appendToArrayViaGritQL(tree, file, 'tools:', 'myTool', { scope: 'new Agent($_)' }) ``
 * turns `tools: [a, b]` into `tools: [a, b, myTool]`.
 *
 * `arrayPrefix` is whatever precedes the array literal, including its separator —
 * `'tools:'` for an object property, `'tools='` for a keyword argument or
 * assignment, `'"tools":'` for a quoted key. Which separator applies depends on
 * the construct rather than the language, so the caller states it.
 *
 * Appends after the last *element* rather than rewriting the element list with
 * `=>`. GritQL binds a `[$items]` list to its trailing comma too, so
 * `` `[$items]` => `[$items, entry]` `` emits the sparse array `[a, b, , entry]`
 * once the formatter has wrapped the array — a hole that is `undefined` at
 * runtime. (Accumulating with `$items += ", entry"` is safe by comparison, since
 * it appends within the list rather than re-emitting it; both forms appear in
 * this repo.)
 *
 * `scope` limits the match to an enclosing pattern, so same-named arrays
 * elsewhere in the file are left alone. `skipIfContains` overrides what the
 * append dedupes on, for when the rendered entry is not the identifier to match.
 *
 * The caller formats afterwards. Returns true if the entry was appended.
 */
export const appendToArrayViaGritQL = async (
  tree: Tree,
  filePath: string,
  arrayPrefix: string,
  entry: string,
  options: { scope?: string; skipIfContains?: string; language?: 'py' } = {},
): Promise<boolean> => {
  const { scope, skipIfContains, language } = options;
  const within = (variable: string) =>
    scope ? `${variable} <: within \`${scope}\`, ` : '';
  const pattern =
    `or {` +
    // An empty array has no last element to append after.
    ` \`${arrayPrefix}$arr\` where { $arr <: \`[]\`, ${within('$arr')}` +
    ` $arr => \`[${GRIT_INSERT_PLACEHOLDER}]\` },` +
    // Dedupe on the list, append after its last element.
    ` \`${arrayPrefix}[$items]\` where {` +
    ` $items <: not contains \`${skipIfContains ?? entry}\`, ${within('$items')}` +
    ` $items <: [$..., $last], $last += \`, ${GRIT_INSERT_PLACEHOLDER}\` }` +
    ` }`;

  return insertViaGritQL(
    tree,
    filePath,
    language === 'py' ? `language python\n${pattern}` : pattern,
    entry,
  );
};
