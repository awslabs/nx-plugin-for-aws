/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  getProjects,
  joinPathFragments,
  type MigrationReturnObject,
  type Tree,
} from '@nx/devkit';
import { PY_AGENT_GENERATOR_INFO } from '../../../py/agent/generator.js';
import {
  addPythonDestructuredImport,
  applyGritQL,
  matchGritQL,
} from '../../../utils/ast.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import type { ComponentMetadata } from '../../../utils/nx.js';

/**
 * The LangChain HTTP `main.py` streams the graph with `stream_mode="messages"`,
 * which yields the `ToolMessage` each tool returns as well as the model's
 * chunks. Both went through `_text()`, so a tool's raw output was streamed to
 * the caller ahead of the model's answer. The fix skips anything that isn't an
 * `AIMessage`.
 *
 * Guardrails:
 * - Anchored on the two lines the generator wrote,
 *   `async for message_chunk, _metadata in stream:` followed by
 *   `text = _text(message_chunk.content)`. Neither holds a string literal, so
 *   the match doesn't depend on the quote style ruff gave the vended file. A
 *   file where the loop was changed is left alone and reported via `nextSteps`.
 * - Idempotent: a file which already checks `isinstance(message_chunk,
 *   AIMessage)` is skipped.
 */

const py = (pattern: string): string => `language python\n${pattern}`;

const LOOP = `\`async for message_chunk, _metadata in stream:
    $body\``;
const READ = '`text = _text(message_chunk.content)`';
const ALREADY_FILTERED = '`isinstance(message_chunk, AIMessage)`';

const GUARD_PATTERN = py(
  `${LOOP} where {
  $body <: not contains ${ALREADY_FILTERED},
  $body <: contains ${READ} as $read => \`# "messages" mode also yields the ToolMessage each tool returns. Only
# the model's own reply is sent back, not the raw tool output.
if not isinstance(message_chunk, AIMessage):
    continue
$read\`
}`,
);

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];

  for (const project of getProjects(tree).values()) {
    const components: ComponentMetadata[] =
      (project.metadata as { components?: ComponentMetadata[] } | undefined)
        ?.components ?? [];

    for (const component of components) {
      if (
        component.generator !== PY_AGENT_GENERATOR_INFO.id ||
        component.framework !== 'langchain' ||
        (component.protocol ?? '').toLowerCase() !== 'http' ||
        !component.path
      ) {
        continue;
      }
      const main = joinPathFragments(
        project.root,
        ...component.path.split(/[\\/]/),
        'main.py',
      );
      if (
        !tree.exists(main) ||
        (await matchGritQL(tree, main, py(ALREADY_FILTERED)))
      ) {
        continue;
      }

      if (
        !(await matchGritQL(
          tree,
          main,
          py(`${LOOP} where { $body <: contains ${READ} }`),
        ))
      ) {
        nextSteps.push(
          `${main} no longer matches the shape the generator wrote, so it was left alone. With \`stream_mode="messages"\` the stream also yields each tool's \`ToolMessage\`: skip chunks that aren't an \`AIMessage\` (from \`langchain_core.messages\`) so raw tool output isn't sent to the caller, as the py#agent generator's langchain/http template now does.`,
        );
        continue;
      }

      await applyGritQL(tree, main, GUARD_PATTERN);
      await addPythonDestructuredImport(
        tree,
        main,
        ['AIMessage'],
        'langchain_core.messages',
      );
    }
  }

  await formatFilesInSubtree(tree);

  return { nextSteps };
}
