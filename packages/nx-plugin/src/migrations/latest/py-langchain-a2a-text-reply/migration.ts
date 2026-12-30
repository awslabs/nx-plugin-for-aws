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
import {
  applyGritQL,
  GRIT_INSERT_PLACEHOLDER,
  insertViaGritQL,
  matchGritQL,
} from '../../../utils/ast.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import type { ComponentMetadata } from '../../../utils/nx.js';

/**
 * The LangChain A2A `main.py` passed the final message's `content` straight to
 * `TextPart`, which only accepts a string. A model that answers with a list of
 * blocks made `message/send` fail.
 *
 * Guardrails:
 * - Only the reply assignment the generator wrote is rewritten. A file where it
 *   was changed, or which already defines its own `_text`, is left alone and
 *   reported via `nextSteps`.
 * - Idempotent: a file which already publishes `_text(...)` is skipped.
 */

const OLD_REPLY = 'reply = result["messages"][-1].content';
const NEW_REPLY = 'reply = _text(result["messages"][-1].content)';

const TEXT_HELPER = `def _text(content) -> str:
    # ChatBedrockConverse returns content as a list of blocks, e.g. thinking then text.
    if isinstance(content, str):
        return content
    return "".join(
        block.get("text", "")
        for block in content
        if isinstance(block, dict) and block.get("type") == "text"
    )`;

const py = (pattern: string): string => `language python\n${pattern}`;

const EXECUTOR = 'class_definition(name=$name) as $class';
const IS_EXECUTOR = '$name <: `_GraphAgentExecutor`';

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
        component.generator !== 'py#agent' ||
        component.framework !== 'langchain' ||
        (component.protocol ?? '').toLowerCase() !== 'a2a' ||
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
        (await matchGritQL(tree, main, py(`\`${NEW_REPLY}\``)))
      ) {
        continue;
      }

      const recognised =
        (await matchGritQL(tree, main, py(`\`${OLD_REPLY}\``))) &&
        (await matchGritQL(
          tree,
          main,
          py(`${EXECUTOR} where { ${IS_EXECUTOR} }`),
        )) &&
        !(await matchGritQL(
          tree,
          main,
          py('function_definition(name=$name) where { $name <: `_text` }'),
        ));
      if (!recognised) {
        nextSteps.push(
          `${main} no longer matches the shape the generator wrote, so it was left alone. \`TextPart\` only accepts a string: if the reply you publish is a message's \`content\`, which can be a list of blocks, publish only its text blocks, as the py#agent generator's langchain/a2a template now does.`,
        );
        continue;
      }

      await insertViaGritQL(
        tree,
        main,
        py(
          `${EXECUTOR} where { ${IS_EXECUTOR}, $class => \`${GRIT_INSERT_PLACEHOLDER}\n\n\n$class\` }`,
        ),
        TEXT_HELPER,
      );
      await applyGritQL(tree, main, py(`\`${OLD_REPLY}\` => \`${NEW_REPLY}\``));
    }
  }

  await formatFilesInSubtree(tree);

  return { nextSteps };
}
