/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Tree } from '@nx/devkit';
import { matchGritQL } from '../../../utils/ast.js';

/** A read-only GritQL match against a Python file. */
export const pyMatch = (snippet: string) => `language python\n\`${snippet}\``;

/** A GritQL rewrite deleting a Python snippet entirely. */
export const pyDelete = (snippet: string) => `${pyMatch(snippet)} => .`;

/**
 * A GritQL rewrite of one Python snippet into another.
 *
 * Multi-line replacements go through `raw` so GritQL's own reformatting does
 * not fight the shape being written. GritQL indents each line of a Python
 * replacement after the first by the matched node's own indentation, so write
 * those lines relative to the match rather than to the file.
 */
export const pyRewrite = (from: string, to: string): string =>
  `${pyMatch(from)} => ${to.includes('\n') ? `raw\`${to}\`` : `\`${to}\``}`;

/** A GritQL match for a Python function definition by name. */
export const pyFunction = (name: string) =>
  `language python\nfunction_definition(name=$pyName) where { $pyName <: \`${name}\` }`;

/**
 * A GritQL rewrite of a Python function's parameter list, leaving its body
 * untouched. The `parameters` node carries its own parentheses, so `params`
 * must not include them.
 */
export const pyFunctionParams = (name: string, params: string) =>
  `language python\nfunction_definition(name=$pyName, parameters=$pyParams) where { $pyName <: \`${name}\`, $pyParams => \`${params}\` }`;

/**
 * Whether every pattern matches. Nothing is written for a file until all of
 * them do, so a file that has diverged from the generated shape is left exactly
 * as it was rather than half rewritten.
 */
export const allMatch = async (
  tree: Tree,
  checks: ReadonlyArray<readonly [filePath: string, pattern: string]>,
): Promise<boolean> => {
  for (const [filePath, pattern] of checks) {
    if (!(await matchGritQL(tree, filePath, pattern))) {
      return false;
    }
  }
  return true;
};
