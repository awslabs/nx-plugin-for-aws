/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getProjects } from '@nx/devkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPythonAgentConnectionModuleName } from '../../utils/agent-connection/agent-connection.js';
import { isolatedEnv, writeTreeDir } from '../../utils/test/py-runtime.js';
import { PY_AGENT_OVERLAPPING_RUNS_VERIFIER_DEPENDENCIES } from '../../utils/test/python-dependencies.js';
import { createTreeUsingTsSolutionSetup } from '../../utils/test.js';
import { pyenvPythonVersion } from '../../utils/versions.js';
import { pyProjectGenerator } from '../project/generator.js';
import { pyAgentGenerator } from './generator.js';

const RUN_CHECKS = path.join(
  import.meta.dirname,
  'overlapping-runs-check',
  'run_checks.py',
);

interface Run {
  started: string[];
  ended: [type: string, runIdOrMessage: string][];
  text: string;
}

interface Overlap {
  before: Run;
  first: Run;
  second: Run;
  after: Run;
  conversation: string[];
}

interface Results {
  differentThreads: Overlap;
  sameThread: Overlap;
  reusesAgent: boolean;
}

const finished = (name: string): Run => ({
  started: [`run-${name}`],
  ended: [['RUN_FINISHED', `run-${name}`]],
  text: `reply to ${name}`,
});

describe('langchain AG-UI overlapping runs', { timeout: 600_000 }, () => {
  let results: Results;
  let workDir: string;

  beforeAll(async () => {
    const tree = createTreeUsingTsSolutionSetup();
    await pyProjectGenerator(tree, {
      name: 'agents',
      directory: 'packages',
      type: 'application',
    });
    const [projectName, project] = [...getProjects(tree)].find(
      ([, config]) => config.root === 'packages/agents',
    );
    await pyAgentGenerator(tree, {
      project: projectName,
      framework: 'langchain',
      protocol: 'ag-ui',
      session: 'in-memory',
      infra: 'none',
      iac: 'cdk',
      preferInstallDependencies: false,
    });

    workDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'py-overlapping-runs-')),
    );
    const projectRoot = path.join(workDir, 'project');
    const connectionRoot = path.join(workDir, 'connection');
    const moduleName = path.basename(project.sourceRoot);
    const connectionModule = getPythonAgentConnectionModuleName(tree);
    writeTreeDir(tree, project.sourceRoot, path.join(projectRoot, moduleName));
    writeTreeDir(
      tree,
      `packages/common/agent_connection/${connectionModule}`,
      path.join(connectionRoot, connectionModule),
    );

    const output = execFileSync(
      'uv',
      [
        'run',
        '--no-project',
        '--python',
        pyenvPythonVersion(),
        ...PY_AGENT_OVERLAPPING_RUNS_VERIFIER_DEPENDENCIES.flatMap((dep) => [
          '--with',
          dep,
        ]),
        'python',
        RUN_CHECKS,
        projectRoot,
        connectionRoot,
        moduleName,
      ],
      {
        cwd: workDir,
        env: isolatedEnv(),
        encoding: 'utf-8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: 540_000,
      },
    );
    const line = output.split('\n').find((l) => l.startsWith('RESULTS '));
    if (!line) {
      throw new Error(`No results from the overlapping runs:\n${output}`);
    }
    results = JSON.parse(line.slice('RESULTS '.length));
  }, 1_200_000);

  afterAll(() => {
    if (workDir) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it.each([
    ['different threads', 'differentThreads', 'different'],
    ['the same thread', 'sameThread', 'same'],
  ] as const)(
    'should finish each run with its own id and full text on %s',
    (_label, scenario, prefix) => {
      expect(results[scenario].first).toEqual(finished(`${prefix}-first`));
      expect(results[scenario].second).toEqual(finished(`${prefix}-second`));
    },
  );

  it('should keep the conversation across runs of a thread', () => {
    expect(results.differentThreads.conversation).toEqual(
      ['before', 'first', 'after'].flatMap((name) => [
        `different-${name}`,
        `reply to different-${name}`,
      ]),
    );
    expect(results.sameThread.conversation).toEqual(
      expect.arrayContaining(
        ['before', 'second', 'after'].flatMap((name) => [
          `same-${name}`,
          `reply to same-${name}`,
        ]),
      ),
    );
  });

  it('should build the agent once', () => {
    expect(results.reusesAgent).toBe(true);
  });
});
