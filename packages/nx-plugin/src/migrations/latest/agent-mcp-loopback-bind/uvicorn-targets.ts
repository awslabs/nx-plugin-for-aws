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
  if (!args.includes('uvicorn')) {
    return command;
  }
  const flag = args.findIndex(
    (arg, i) =>
      arg === `--host=${OPEN_HOST}` ||
      (arg === '--host' && args[i + 1] === OPEN_HOST),
  );
  if (flag === -1) {
    return command;
  }
  args.splice(flag, args[flag] === '--host' ? 2 : 1);
  return args.join(' ');
};

export const dropOpenUvicornHost = (
  tree: Tree,
  projectName: string,
  targetNames: readonly string[],
): boolean => {
  const project = readProjectConfiguration(tree, projectName);
  let changed = false;
  for (const name of targetNames) {
    const options = project.targets?.[name]?.options;
    if (!options) {
      continue;
    }
    if (Array.isArray(options.commands)) {
      const commands = options.commands.map((c: unknown) =>
        typeof c === 'string' ? withoutOpenHost(c) : c,
      );
      changed ||= commands.some(
        (c: unknown, i: number) => c !== options.commands[i],
      );
      options.commands = commands;
    }
    if (typeof options.command === 'string') {
      const command = withoutOpenHost(options.command);
      changed ||= command !== options.command;
      options.command = command;
    }
  }
  if (changed) {
    updateProjectConfiguration(tree, projectName, project);
  }
  return changed;
};
