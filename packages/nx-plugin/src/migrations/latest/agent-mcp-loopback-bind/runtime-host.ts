/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Tree } from '@nx/devkit';
import {
  captureAllGritQL,
  captureAllGritQLVariable,
  insertViaGritQL,
} from '../../../utils/ast.js';

export type HostState = 'set' | 'addable' | 'conflict' | 'unrecognised';

export interface HostCarrier {
  readonly state: (tree: Tree, file: string) => Promise<HostState>;
  readonly add: (tree: Tree, file: string) => Promise<boolean>;
}

const OPEN_HOST = '0.0.0.0';
const OPEN_HOST_VALUES = [OPEN_HOST, `'${OPEN_HOST}'`, `"${OPEN_HOST}"`];

const hostsState = (hosts: string[]): HostState => {
  if (hosts.length === 0) {
    return 'addable';
  }
  return hosts.every((host) => OPEN_HOST_VALUES.includes(host))
    ? 'set'
    : 'conflict';
};

const objectHostState = async (
  tree: Tree,
  file: string,
  object: string,
  hostEntry: string,
): Promise<HostState> => {
  if ((await captureAllGritQL(tree, file, object)).length !== 1) {
    return 'unrecognised';
  }
  return hostsState(
    (await captureAllGritQLVariable(
      tree,
      file,
      `${object} where { $entries <: contains ${hostEntry} }`,
      'host',
    )) ?? [],
  );
};

const CDK_ENV = '`environmentVariables: { $entries }`';

export const CDK_RUNTIME: HostCarrier = {
  state: (tree, file) => objectHostState(tree, file, CDK_ENV, '`HOST: $host`'),
  add: (tree, file) =>
    insertViaGritQL(
      tree,
      file,
      `${CDK_ENV} where { $entries <: [$first, $...], $first => \`__GRIT_INSERT_PLACEHOLDER__\n$first\` }`,
      `HOST: '${OPEN_HOST}',`,
    ),
};

const hcl = (pattern: string) => `language hcl\n${pattern}`;
const TF_ENV = hcl('`env = merge({ $entries }, $overrides)`');
const TF_ATTRIBUTE = '`$key = $value`';

export const TERRAFORM_RUNTIME: HostCarrier = {
  state: (tree, file) => objectHostState(tree, file, TF_ENV, '`HOST = $host`'),
  add: async (tree, file) => {
    const keys =
      (await captureAllGritQLVariable(
        tree,
        file,
        hcl(
          `\`env = merge({ $entries }, $overrides)\` where { $entries <: contains ${TF_ATTRIBUTE} }`,
        ),
        'key',
      )) ?? [];
    const width = Math.max('HOST'.length, ...keys.map((key) => key.length));
    return insertViaGritQL(
      tree,
      file,
      hcl(
        `\`env = merge({ $entries }, $overrides)\` where { $entries <: contains ${TF_ATTRIBUTE} as $first, $first => \`__GRIT_INSERT_PLACEHOLDER__\n    $first\` }`,
      ),
      `${'HOST'.padEnd(width)} = "${OPEN_HOST}"`,
    );
  },
};

interface Instruction {
  readonly line: number;
  readonly keyword: string;
  readonly args: string[];
}

export interface DockerfileAnchor {
  readonly matches: (instruction: Instruction) => boolean;
  readonly position: 'before' | 'after';
  readonly lines: readonly string[];
}

const HOST_ENV = `ENV HOST=${OPEN_HOST}`;

const instructions = (lines: string[]): Instruction[] =>
  lines.flatMap((text, line) => {
    const continued = line > 0 && lines[line - 1].trimEnd().endsWith('\\');
    const [keyword, ...args] = text.trim().split(/\s+/);
    return continued || !keyword || keyword.startsWith('#')
      ? []
      : [{ line, keyword: keyword.toUpperCase(), args }];
  });

const envValues = (args: string[], key: string): string[] =>
  args[0]?.includes('=')
    ? args
        .filter((pair) => pair.split('=')[0] === key)
        .map((pair) => pair.slice(key.length + 1))
    : args[0] === key
      ? [args.slice(1).join(' ')]
      : [];

const hostValues = (lines: string[]) =>
  instructions(lines)
    .filter(({ keyword }) => keyword === 'ENV')
    .flatMap(({ args }) => envValues(args, 'HOST'));

export const TS_DOCKERFILE: DockerfileAnchor = {
  matches: ({ keyword }) => keyword === 'EXPOSE',
  position: 'before',
  lines: [HOST_ENV, ''],
};

export const PY_DOCKERFILE: DockerfileAnchor = {
  matches: ({ keyword, args }) =>
    keyword === 'ENV' && envValues(args, 'PYTHONPATH').length > 0,
  position: 'after',
  lines: [
    "# keeps FastMCP's localhost only Host check off, the CMD --host alone does not",
    HOST_ENV,
  ],
};

export const dockerfileHostState = (tree: Tree, file: string): HostState =>
  hostsState(hostValues((tree.read(file, 'utf-8') ?? '').split('\n')));

export const addDockerfileHost = (
  tree: Tree,
  file: string,
  anchor: DockerfileAnchor,
): boolean => {
  const lines = (tree.read(file, 'utf-8') ?? '').split('\n');
  const target = instructions(lines).find(anchor.matches);
  if (!target) {
    return false;
  }
  const ending = lines[target.line].endsWith('\r') ? '\r' : '';
  const at = anchor.position === 'before' ? target.line : target.line + 1;
  lines.splice(at, 0, ...anchor.lines.map((line) => line + ending));
  tree.write(file, lines.join('\n'));
  return true;
};
