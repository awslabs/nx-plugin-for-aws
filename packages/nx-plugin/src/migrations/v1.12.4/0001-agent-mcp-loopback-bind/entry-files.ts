/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Tree } from '@nx/devkit';
import {
  applyGritQL,
  captureAllGritQL,
  captureAllGritQLVariable,
  insertViaGritQL,
  matchGritQL,
} from '../../../utils/ast.js';

export type EntryState = 'current' | 'vended' | 'unrecognised';

export interface EntryShape {
  readonly state: (tree: Tree, file: string) => Promise<EntryState>;
  readonly rewrite: (tree: Tree, file: string) => Promise<void>;
}

const HOST_DECLARATION = "const HOST = process.env.HOST || '127.0.0.1';";
const READS_HOST = 'or { `process.env.HOST`, `process.env["HOST"]` }';
const PORT_DECLARATION = '`const PORT = $value`';
const HOST_DECLARED = '`const HOST = $value`';

const py = (pattern: string) => `language python\n${pattern}`;
const FAST_MCP_ANY_HOST = py(
  '`FastMCP($args)` where { $args <: contains `host=$value` }',
);
const FAST_MCP_OPEN_HOST = py(
  '`FastMCP($args)` where { $args <: contains `host="0.0.0.0"` }',
);
const PY_READS_HOST = py(
  'or { `os.environ.get("HOST", $_)`, `os.getenv("HOST", $_)`, `os.environ["HOST"]` }',
);

const OLD_PORT_LOG = 'on port ${PORT}';
const NEW_PORT_LOG = 'on ${HOST}:${PORT}';

const countOf = async (tree: Tree, file: string, pattern: string) =>
  (await captureAllGritQL(tree, file, pattern)).length;

const listenState =
  (listen: string) =>
  async (tree: Tree, file: string): Promise<EntryState> => {
    if (await matchGritQL(tree, file, READS_HOST)) {
      return 'current';
    }
    const recognised =
      (await countOf(tree, file, listen)) === 1 &&
      (await countOf(tree, file, PORT_DECLARATION)) === 1 &&
      !(await matchGritQL(tree, file, HOST_DECLARED));
    return recognised ? 'vended' : 'unrecognised';
  };

const namePortInLogs = async (tree: Tree, file: string) => {
  const messages =
    (await captureAllGritQLVariable(
      tree,
      file,
      '`console.log($message)` where { $message <: template_string() }',
      'message',
    )) ?? [];
  let content = tree.read(file, 'utf-8') ?? '';
  for (const message of messages.filter((m) => m.includes(OLD_PORT_LOG))) {
    content = content.replace(message, () =>
      message.replace(OLD_PORT_LOG, NEW_PORT_LOG),
    );
  }
  tree.write(file, content);
};

const listenRewrite =
  (rewrite: string) =>
  async (tree: Tree, file: string): Promise<void> => {
    await insertViaGritQL(
      tree,
      file,
      `${PORT_DECLARATION} as $declaration => \`$declaration\n__GRIT_INSERT_PLACEHOLDER__\``,
      HOST_DECLARATION,
    );
    await applyGritQL(tree, file, rewrite);
    await namePortInLogs(tree, file);
  };

const listenShape = (
  call: string,
  condition: string,
  rewritten: string,
): EntryShape => ({
  state: listenState(`${call} where { ${condition} }`),
  rewrite: listenRewrite(`${call} => ${rewritten} where { ${condition} }`),
});

export const LISTEN_WITHOUT_HOST_SHAPE = listenShape(
  '`$server.listen($port)`',
  '$port <: identifier()',
  '`$server.listen($port, HOST)`',
);

export const LISTEN_WITH_CALLBACK_SHAPE = listenShape(
  '`$server.listen($port, $callback)`',
  '$port <: identifier(), $callback <: or { arrow_function(), function() }',
  '`$server.listen($port, HOST, $callback)`',
);

export const OPEN_HOST_CONSTANT_SHAPE: EntryShape = {
  state: async (tree, file) => {
    if (await matchGritQL(tree, file, READS_HOST)) {
      return 'current';
    }
    return (await matchGritQL(tree, file, "`const HOST = '0.0.0.0'`"))
      ? 'vended'
      : 'unrecognised';
  },
  rewrite: async (tree, file) => {
    await applyGritQL(
      tree,
      file,
      "`const HOST = '0.0.0.0'` => `const HOST = process.env.HOST || '127.0.0.1'`",
    );
  },
};

export const firstVendedShape = async (
  tree: Tree,
  file: string,
  shapes: readonly EntryShape[],
): Promise<{ state: EntryState; shape?: EntryShape }> => {
  let state: EntryState = 'unrecognised';
  for (const shape of shapes) {
    const candidate = await shape.state(tree, file);
    if (candidate === 'vended') {
      return { state: candidate, shape };
    }
    if (candidate === 'current') {
      state = candidate;
    }
  }
  return { state };
};

export const FAST_MCP_HOST_SHAPE: EntryShape = {
  state: async (tree, file) => {
    if (await matchGritQL(tree, file, PY_READS_HOST)) {
      return 'current';
    }
    const recognised =
      (await countOf(tree, file, FAST_MCP_ANY_HOST)) === 1 &&
      (await matchGritQL(tree, file, FAST_MCP_OPEN_HOST)) &&
      (await matchGritQL(
        tree,
        file,
        py('`from mcp.server.fastmcp import FastMCP`'),
      ));
    return recognised ? 'vended' : 'unrecognised';
  },
  rewrite: async (tree, file) => {
    await applyGritQL(
      tree,
      file,
      py(
        '`FastMCP($args)` where { $args <: contains `host="0.0.0.0"` => `host=os.environ.get("HOST", "127.0.0.1")` }',
      ),
    );
    if (!(await matchGritQL(tree, file, py('`import os`')))) {
      await applyGritQL(
        tree,
        file,
        py(
          '`from mcp.server.fastmcp import FastMCP` as $import => `import os\n\n$import`',
        ),
      );
    }
  },
};
