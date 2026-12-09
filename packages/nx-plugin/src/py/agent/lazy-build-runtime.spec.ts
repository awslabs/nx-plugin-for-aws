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
import { PY_AGENT_LAZY_BUILD_VERIFIER_DEPENDENCIES } from '../../utils/test/python-dependencies.js';
import { createTreeUsingTsSolutionSetup } from '../../utils/test.js';
import { pyenvPythonVersion } from '../../utils/versions.js';
import { pyProjectGenerator } from '../project/generator.js';
import { pyAgentGenerator } from './generator.js';

/**
 * What the lazy agent builders a py#agent workspace vends do when a build
 * fails, measured by running them.
 *
 * AgentCore starts the runtime's process while it creates the runtime, and the
 * `agentcore` runtime configuration the agents read is published after the
 * runtimes it names — so the first request a deployed agent serves can be one
 * whose build cannot read that configuration yet. These accessors answer that
 * by caching only a successful build. Generator specs assert the text of the
 * accessors; this one calls them, and so is the only thing that shows
 * `functools.cache` keeping nothing after a raise, and the Strands AG-UI
 * accessor handing an entered agent context to the process-lifetime stack
 * without leaking it when a build fails on either side of the hand-off.
 *
 * `run_checks.py` holds the scenarios, and runs each in its own interpreter
 * against the AppConfigData stand-in in `utils/test/fake-aws/fake_aws.py`. No
 * AWS call and no network: the SDK is pointed at that local server, and the
 * environment carries dummy credentials and no profile.
 */
const RUN_CHECKS = path.join(
  import.meta.dirname,
  'lazy-build-check',
  'run_checks.py',
);
const FAKE_AWS = path.join(
  import.meta.dirname,
  '../../utils/test/fake-aws/fake_aws.py',
);

/** The error the stand-in configuration read or connected client raises. */
const BUILD_FAILURE = 'runtime config not deployed';

/** The requests the SDK sent to the stand-in while a scenario ran. */
interface Requests {
  appConfigCalls: number;
  modelCalls: number;
}

/** What the Strands AG-UI accessor did with the agent context it was given. */
interface AgentContext {
  /** Calls to the factory the accessor builds from. */
  entries: number;
  /** Agent contexts entered and not yet exited. */
  open: number;
  /** Agent contexts exited. */
  closes: number;
}

interface Failure {
  type: string;
  message: string;
}

interface LangchainResult {
  firstError: Failure | null;
  secondBuilt: boolean;
  thirdIsSame: boolean;
  afterFirst: Requests;
  afterSecond: Requests;
  afterThird: Requests;
}

interface StrandsResult {
  firstError: Failure | null;
  secondBuilt: boolean;
  thirdIsSame: boolean;
  afterFirst: AgentContext;
  afterSecond: AgentContext;
  afterThird: AgentContext;
  afterShutdown: AgentContext;
  requests: Requests;
}

type Crash = { crashed?: number; stderr?: string; error?: Failure };

interface Results {
  langchain: LangchainResult & Crash;
  'strands-build-failure': StrandsResult & Crash;
  'strands-constructor-failure': StrandsResult & Crash;
}

const LANGCHAIN_AGENT = 'langchain-agent';
const STRANDS_AGENT = 'strands-agent';

describe('py#agent lazy agent builders', { timeout: 600_000 }, () => {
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
    // S3 session storage, so building the agent reads the bucket name from the
    // `agentcore` runtime configuration — the read a deployed runtime cannot
    // satisfy while AgentCore is still creating it.
    await pyAgentGenerator(tree, {
      project: projectName,
      name: LANGCHAIN_AGENT,
      framework: 'langchain',
      protocol: 'http',
      session: 's3',
      infra: 'none',
      iac: 'cdk',
      preferInstallDependencies: false,
    });
    await pyAgentGenerator(tree, {
      project: projectName,
      name: STRANDS_AGENT,
      framework: 'strands',
      protocol: 'ag-ui',
      session: 'in-memory',
      infra: 'none',
      iac: 'cdk',
      preferInstallDependencies: false,
    });

    workDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'py-lazy-build-')),
    );
    const projectRoot = path.join(workDir, 'project');
    const connectionRoot = path.join(workDir, 'connection');
    const moduleName = path.basename(project.sourceRoot);
    const connectionModule = getPythonAgentConnectionModuleName(tree);
    writeTreeDir(tree, project.sourceRoot, path.join(projectRoot, moduleName));
    fs.writeFileSync(
      path.join(projectRoot, 'pyproject.toml'),
      tree.read(`${project.root}/pyproject.toml`),
    );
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
        ...PY_AGENT_LAZY_BUILD_VERIFIER_DEPENDENCIES.flatMap((dep) => [
          '--with',
          dep,
        ]),
        'python',
        RUN_CHECKS,
        projectRoot,
        connectionRoot,
        FAKE_AWS,
        moduleName,
        // The key the LangChain agent's session.py reads its bucket name under.
        'LangchainAgent',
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
      throw new Error(`No results from the lazy builders:\n${output}`);
    }
    results = JSON.parse(line.slice('RESULTS '.length));
  }, 1_200_000);

  afterAll(() => {
    if (workDir) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  const result = <K extends keyof Results>(scenario: K): Results[K] => {
    const r = results[scenario];
    expect(r.crashed, r.stderr).toBeUndefined();
    expect(r.error).toBeUndefined();
    return r;
  };

  describe('langchain get_cached_agent', () => {
    it('should answer with the configuration the call reads, not the one the process started with', () => {
      const r = result('langchain');

      // The first build read a configuration without this agent's session
      // storage, which is what a runtime AgentCore has not finished creating
      // sees, and raised rather than being cached.
      expect(r.firstError?.type).toBe('RuntimeError');
      expect(r.firstError?.message).toContain(
        'No S3 checkpoint bucket configured',
      );
      expect(r.afterFirst.appConfigCalls).toBeGreaterThan(0);

      // The next call read the configuration again, by then complete, and
      // built the agent.
      expect(r.secondBuilt).toBe(true);
      expect(r.afterSecond.appConfigCalls).toBeGreaterThan(
        r.afterFirst.appConfigCalls,
      );
    });

    it('should build once and reuse it after that', () => {
      const r = result('langchain');

      // The same agent, read from the cache: no second build, so no further
      // configuration read.
      expect(r.secondBuilt).toBe(true);
      expect(r.thirdIsSame).toBe(true);
      expect(r.afterThird.appConfigCalls).toBe(r.afterSecond.appConfigCalls);
    });
  });

  describe.each([
    ['entering the agent context', 'strands-build-failure'],
    ['constructing the AG-UI agent', 'strands-constructor-failure'],
  ] as const)(
    'strands get_agui_agent, failing while %s',
    (_label, scenario) => {
      it('should raise and leave nothing of the failed build behind', () => {
        const r = result(scenario);

        expect(r.firstError?.type).toBe('RuntimeError');
        expect(r.firstError?.message).toContain(BUILD_FAILURE);
        // Whatever the failed build had entered was unwound: an agent context
        // left open here would hold an MCP connection for the life of the
        // process, for an agent that was never built.
        expect(r.afterFirst.open).toBe(0);
      });

      it('should build again on the next call and hold the agent context open', () => {
        const r = result(scenario);

        expect(r.secondBuilt).toBe(true);
        // Entered once more than the failed attempt, and still open — the
        // process-lifetime stack holds it, so a connected MCP client stays
        // usable after the request that built the agent has finished.
        expect(r.afterSecond.entries).toBe(r.afterFirst.entries + 1);
        expect(r.afterSecond.open).toBe(1);
      });

      it('should reuse the built agent and release it on shutdown', () => {
        const r = result(scenario);

        // Cached, so no third build and nothing more entered.
        expect(r.thirdIsSame).toBe(true);
        expect(r.afterThird).toEqual(r.afterSecond);
        // Closing the stack, as the vended lifespan handler does, exits it.
        expect(r.afterShutdown.open).toBe(0);
        expect(r.afterShutdown.closes).toBe(r.afterSecond.closes + 1);
      });

      it('should build the agent without calling a model', () => {
        const r = result(scenario);

        expect(r.requests.modelCalls).toBe(0);
      });
    },
  );
});
