/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Tree } from '@nx/devkit';

/** Copy every file under `dir` in the tree to the same relative path under `dest`. */
export const writeTreeDir = (tree: Tree, dir: string, dest: string) => {
  const visit = (current: string) => {
    for (const child of tree.children(current)) {
      const childPath = `${current}/${child}`;
      if (tree.isFile(childPath)) {
        const target = path.join(dest, path.relative(dir, childPath));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, tree.read(childPath));
      } else {
        visit(childPath);
      }
    }
  };
  visit(dir);
};

/**
 * The environment a worker runs generated Python in: no real AWS credentials,
 * profile or endpoints, only whatever stand-in the worker points it at.
 */
export const isolatedEnv = (): NodeJS.ProcessEnv => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('AWS_')),
  );
  return {
    ...env,
    AWS_ACCESS_KEY_ID: 'dummy',
    AWS_SECRET_ACCESS_KEY: 'dummy',
    AWS_REGION: 'us-east-1',
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
    AWS_CONFIG_FILE: '/dev/null',
    AWS_MAX_ATTEMPTS: '1',
    // The worker scripts are imported from the source tree; keep __pycache__
    // out of it.
    PYTHONDONTWRITEBYTECODE: '1',
  };
};
