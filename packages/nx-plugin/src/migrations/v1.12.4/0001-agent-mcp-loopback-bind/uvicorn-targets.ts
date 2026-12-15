/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  readProjectConfiguration,
  type Tree,
  updateProjectConfiguration,
} from '@nx/devkit';

const OPEN_HOST = '0.0.0.0';

const withoutOpenHost = (command: string): string => {
  const args = command.split(' ');
  const uvicorn = args.indexOf('uvicorn');
  const flag = args.findIndex(
    (arg, i) =>
      uvicorn !== -1 &&
      i > uvicorn &&
      (arg === `--host=${OPEN_HOST}` ||
        (arg === '--host' && args[i + 1] === OPEN_HOST)),
  );
  if (flag === -1) {
    return command;
  }
  args.splice(flag, args[flag] === '--host' ? 2 : 1);
  return args.join(' ');
};

const withoutOpenHostIn = (command: unknown): unknown => {
  if (typeof command === 'string') {
    return withoutOpenHost(command);
  }
  const nested = (command as { command?: unknown } | null)?.command;
  return typeof nested === 'string'
    ? { ...(command as object), command: withoutOpenHost(nested) }
    : command;
};

export const dropOpenUvicornHost = (
  tree: Tree,
  projectName: string,
  targetNames: readonly string[],
): boolean => {
  const project = readProjectConfiguration(tree, projectName);
  const before = JSON.stringify(project.targets);
  for (const name of targetNames) {
    const options = project.targets?.[name]?.options;
    if (Array.isArray(options?.commands)) {
      options.commands = options.commands.map(withoutOpenHostIn);
    }
    if (typeof options?.command === 'string') {
      options.command = withoutOpenHost(options.command);
    }
  }
  const changed = JSON.stringify(project.targets) !== before;
  if (changed) {
    updateProjectConfiguration(tree, projectName, project);
  }
  return changed;
};
