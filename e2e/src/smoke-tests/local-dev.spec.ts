/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { stripVTControlCharacters } from 'node:util';
import {
  type ChildProcess,
  execFileSync,
  execSync,
  spawn,
} from 'child_process';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { ensureDirSync } from 'fs-extra';
import type { MockServer } from 'llm-mock-server';
import { createConnection } from 'net';
import * as pty from 'node-pty';
import {
  createTestWorkspace,
  killProcess,
  runCLI,
  tmpProjPath,
} from '../utils';
import { startLlmMock } from '../utils/llm-mock';
import {
  type AgentSpec,
  type ApiSpec,
  installChromium,
  runWebsiteIntegrationTest,
  writeIntegrationTestPage,
} from './website-integration';

const STARTUP_TIMEOUT_MS = 120_000;
const HEALTH_CHECK_INTERVAL_MS = 2_000;
const LLM_MOCK_PORT = 19823;

// Exact versions for the OpenAI clients the agents are patched onto below. These
// are pinned because the latest releases are not mutually resolvable: the npm
// `openai` 7.x major is outside the `@strands-agents/sdk` peer range, and the
// PyPI `openai` 3.x major is outside the range `langchain-openai` accepts.
const OPENAI_NPM_VERSION = '6.49.0';
const OPENAI_PY_VERSION = '2.54.0';
const LANGCHAIN_OPENAI_PY_VERSION = '1.4.3';

// The AgentCore session header the generated servers read to bind a request to
// a session. Reusing one value across calls is what makes a server reuse its
// session-cached agent (and that agent's clients) rather than building a fresh
// one per request.
const AGENT_CORE_SESSION_ID_HEADER =
  'x-amzn-bedrock-agentcore-runtime-session-id';

// Prompt that asks an agent to delegate to its connected A2A agent, and the
// marker the scoped mock rule (see `driveA2ADelegations`) echoes the remote's
// reply back under.
const A2A_DELEGATE_PROMPT = 'delegate this question to the remote agent';
const A2A_DELEGATED_MARKER = 'delegated reply:';
// The remote agent answers from the mock's shared fallback, so its presence in
// the delegating agent's response proves the A2A round trip actually completed.
const A2A_REMOTE_REPLY = 'The answer is 42';

// The one field of the A2A agent card the tests below assert on. `json()`
// resolves to `unknown`, so each card fetch names this shape.
type AgentCard = { name?: string };

/**
 * Scope the mock to drive one A2A delegation per `A2A_DELEGATE_PROMPT` turn,
 * then echo the remote's reply back under `A2A_DELEGATED_MARKER`.
 *
 * Whether a turn still owes a tool call is decided by comparing delegate asks
 * against the tool results already in the conversation, rather than by looking
 * at the last message alone: a reused session carries earlier delegations, and
 * a model that answers a later turn from that history never calls the tool
 * again — so the A2A client would be exercised once however many times the
 * agent is invoked, and reuse would go untested.
 *
 * Bounded with `.times()` + `.first()` so it neither hijacks the shared
 * fallback for other tests nor lingers afterwards.
 */
function driveA2ADelegations(mock: MockServer, delegations: number): void {
  type MockReq = {
    messages: { role: string; content: string }[];
    toolNames: readonly string[];
  };
  const counts = (req: MockReq) => ({
    asks: req.messages.filter(
      (m) => m.role === 'user' && m.content.includes(A2A_DELEGATE_PROMPT),
    ).length,
    results: req.messages.filter((m) => m.role === 'tool').length,
  });
  const owesToolCall = (req: MockReq) => {
    const { asks, results } = counts(req);
    return asks > 0 && results < asks;
  };
  const answersToolResult = (req: MockReq) => {
    const { asks, results } = counts(req);
    return asks > 0 && results >= asks;
  };

  const callTool = (req: MockReq) => ({
    tools: [
      {
        name: req.toolNames.find((n) => n.startsWith('ask_')) ?? 'ask_agent',
        args: { prompt: 'ping from e2e' },
      },
    ],
  });
  const echoToolResult = (req: MockReq) => {
    const result = [...req.messages].reverse().find((m) => m.role === 'tool');
    return { text: `${A2A_DELEGATED_MARKER} ${result?.content ?? 'none'}` };
  };

  mock
    .when(owesToolCall as never)
    .reply(callTool as never)
    .first()
    .times(delegations);

  mock
    .when(answersToolResult as never)
    .reply(echoToolResult as never)
    .first()
    .times(delegations);
}

// Prompts proving conversation history survives a full server restart: turn 1
// states a fact under a stable session id, the dev server is stopped and
// restarted (a fresh process — no in-memory carryover, only whatever the
// session manager can reload from disk), then turn 2 asks the agent to recall
// it. Local dev always uses FileSessionManager/AsyncSqliteSaver regardless of
// the generator's `session` option, so this only proves the wiring works —
// it can't distinguish the S3/DynamoDB backends, which only run when deployed.
const SESSION_MEMORY_ESTABLISH_PROMPT =
  'Remember this fact: my favorite color is teal.';
const SESSION_MEMORY_RECALL_PROMPT = 'What is my favorite color?';
const SESSION_MEMORY_MARKER = 'teal';

/**
 * Scripts the mock LLM for the session-persistence check above: acknowledges
 * the establish turn once, then only answers the recall turn with
 * `SESSION_MEMORY_MARKER` if the establish turn's content is present
 * somewhere in the request's message history — i.e. the session was actually
 * reloaded from disk after the restart, not carried over in memory.
 *
 * Bounded with `.times()` + `.first()` so it neither hijacks the shared
 * fallback for other tests nor lingers afterwards.
 */
function driveSessionPersistenceCheck(mock: MockServer): void {
  type MockReq = { messages: { role: string; content: string }[] };

  const isEstablishTurn = (req: MockReq) =>
    (req.messages.at(-1)?.content ?? '').includes(
      SESSION_MEMORY_ESTABLISH_PROMPT,
    );
  const isRecallTurnWithHistory = (req: MockReq) => {
    const last = req.messages.at(-1)?.content ?? '';
    if (!last.includes(SESSION_MEMORY_RECALL_PROMPT)) return false;
    return req.messages.some(
      (m) =>
        m.role === 'user' &&
        m.content.includes(SESSION_MEMORY_ESTABLISH_PROMPT),
    );
  };

  mock
    .when(isEstablishTurn as never)
    .reply({ text: 'Got it, I will remember that.' } as never)
    .first()
    .times(1);

  mock
    .when(isRecallTurnWithHistory as never)
    .reply({
      text: `Your favorite color is ${SESSION_MEMORY_MARKER}.`,
    } as never)
    .first()
    .times(1);
}

/**
 * Assert one delegation actually reached the remote agent and came back.
 *
 * The delegation tool returns its exception AS the tool result, which the mock
 * then echoes under `A2A_DELEGATED_MARKER` — so a hop that failed outright still
 * streams back a 200 carrying the marker. Bodies like
 * `delegated reply: [ERROR] Error: fetch failed` or
 * `delegated reply: Agent execution failed` pass a marker-only check, and
 * `/Error: \w*Error/` only catches a *named* error class. The load-bearing
 * assertion is therefore the remote's own reply (the mock's fallback text)
 * appearing in the body: that can only happen if the A2A round trip succeeded.
 */
function expectDelegationSucceeded(body: string, label: string): void {
  const detail = `${label}: ${body.slice(0, 500)}`;
  expect(body, detail).toContain(A2A_DELEGATED_MARKER);
  expect(body, detail).toContain(A2A_REMOTE_REPLY);
  for (const signature of [
    'Event loop is closed',
    'Agent execution failed',
    'fetch failed',
    '[ERROR]',
    'Traceback',
    'RUN_ERROR',
  ]) {
    expect(body, detail).not.toContain(signature);
  }
}

// The APIs the dev website is connected to, with the class names
// matching their vended `use<ClassName>Client` hooks.
const WEBSITE_APIS: ApiSpec[] = [
  { kind: 'trpc', className: 'MyApi' },
  { kind: 'openapi', className: 'PyApi' },
  { kind: 'openapi', className: 'MySmithyApi' },
];

// The agents the dev website is connected to, with the class names
// under which they appear in the website's runtime-config / vended hooks.
const WEBSITE_AGENTS: AgentSpec[] = [
  { kind: 'ts-http', className: 'MyAgent' },
  { kind: 'ts-agui', className: 'MyAguiAgent' },
  { kind: 'py-http', className: 'MyPyAgent' },
  { kind: 'py-agui', className: 'MyPyAguiAgent' },
  // LangChain agents — the website connects to them via the same
  // framework-agnostic react connections (AG-UI and HTTP/OpenAPI).
  { kind: 'py-agui', className: 'MyPyLangchainAgent' },
  { kind: 'py-http', className: 'MyPyLangchainHttpAgent' },
];

function waitForPort(port: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const attempt = () => {
      if (Date.now() > deadline) {
        reject(new Error(`Port ${port} not ready within ${timeoutMs}ms`));
        return;
      }
      const socket = createConnection({ port, host: '127.0.0.1' }, () => {
        socket.destroy();
        resolve();
      });
      socket.on('error', () => {
        socket.destroy();
        setTimeout(attempt, HEALTH_CHECK_INTERVAL_MS);
      });
    };
    attempt();
  });
}

// Poll a URL until the JSON response satisfies `predicate`. Used to wait out
// the gap between DynamoDB Local's port opening and the local table being
// created (the dev cascade does both, but not atomically).
async function waitForJson(
  url: string,
  predicate: (body: any) => boolean,
  timeoutMs = STARTUP_TIMEOUT_MS,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let last: any;
  for (;;) {
    try {
      last = await fetch(url).then((r) => r.json());
      if (predicate(last)) return last;
    } catch (e) {
      last = e;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for ${url}: ${JSON.stringify(last)?.slice(0, 500)}`,
      );
    }
    await new Promise((resolve) =>
      setTimeout(resolve, HEALTH_CHECK_INTERVAL_MS),
    );
  }
}

// Wait until nothing is listening on the given port. Used between tests that
// reuse the same fixed ports (e.g. the shared MCP servers behind the gateway)
// so a previous dev chain has fully released the port before the next
// chain tries to bind it — otherwise the new server hits EADDRINUSE.
function waitForPortFree(port: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const attempt = () => {
      const socket = createConnection({ port, host: '127.0.0.1' }, () => {
        socket.destroy();
        if (Date.now() > deadline) {
          reject(new Error(`Port ${port} still in use after ${timeoutMs}ms`));
          return;
        }
        setTimeout(attempt, HEALTH_CHECK_INTERVAL_MS);
      });
      socket.on('error', () => {
        socket.destroy();
        resolve();
      });
    };
    attempt();
  });
}

function startServer(
  cwd: string,
  target: string,
  env?: Record<string, string>,
): ChildProcess {
  const child = spawn('pnpm', ['exec', 'nx', 'run', target], {
    cwd,
    detached: true,
    env: {
      ...process.env,
      // Nx keys its recursive-invocation guard on an invocation root pid it
      // passes down to every task. This server is a sibling run, not a nested
      // one, so it starts its own root — otherwise a later `nx run` sharing a
      // dependency with it (`dev` -> `pull-image`) is refused as recursive.
      NX_INVOCATION_ROOT_PID: undefined,
      NX_DAEMON: 'true',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d: Buffer) =>
    process.stdout.write(`[${target}] ${d}`),
  );
  child.stderr?.on('data', (d: Buffer) =>
    process.stderr.write(`[${target}] ${d}`),
  );
  return child;
}

/**
 * Drive a generated `<agent>-chat` target through a PTY (the Clack prompt needs a
 * TTY), send one message once the prompt is up, and resolve when the agent
 * streams `expected` back. Proves the chat CLI boots, connects, submits input and
 * renders the reply end-to-end, through the same `nx run` a user would type.
 *
 * `NX_NATIVE_COMMAND_RUNNER=false` matters: `nx:run-commands` otherwise wraps the
 * command in Nx's own Rust pseudo-terminal whenever stdout is a TTY, so what we
 * type goes to *that* terminal and only reaches the CLI if Nx has finished wiring
 * the two together — a race that silently swallowed the message and left the run
 * waiting out its whole timeout. With the native runner off, Nx spawns the command
 * with `stdio: ['inherit', ...]`, so the CLI inherits this PTY directly and reads
 * the keystrokes itself.
 */
function chatStreamsReply(
  cwd: string,
  target: string,
  expected: string,
  timeoutMs: number,
  message = 'What is 3 times 5?',
): Promise<void> {
  return new Promise((resolve, reject) => {
    const term = pty.spawn(
      'pnpm',
      ['exec', 'nx', 'run', target, '--output-style=stream'],
      {
        cwd,
        env: {
          ...process.env,
          NX_DAEMON: 'true',
          RUNTIME_CONFIG_APP_ID: '',
          NX_NATIVE_COMMAND_RUNNER: 'false',
        },
      },
    );
    let out = '';
    let sent = false;
    let settled = false;
    const clean = () => stripVTControlCharacters(out);
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        term.kill();
      } catch {
        // already dead
      }
      err ? reject(err) : resolve();
    };
    const timer = setTimeout(
      () =>
        finish(
          new Error(
            `Chat target ${target} did not stream "${expected}" within ${timeoutMs}ms. Output:\n${clean()}`,
          ),
        ),
      timeoutMs,
    );
    term.onData((d) => {
      out += d;
      process.stdout.write(`[${target}] ${d}`);
      const text = clean();
      // `Connected to ` is printed before the prompt starts reading stdin, so wait
      // for the prompt's own placeholder before typing.
      if (!sent && text.includes('Type a message')) {
        sent = true;
        setTimeout(() => term.write(`${message}\r`), 1000);
      }
      if (
        sent &&
        text.slice(text.indexOf(message) + message.length).includes(expected)
      ) {
        finish();
      }
    });
    term.onExit(() => finish(new Error(`Chat target ${target} exited early`)));
  });
}

function getPortFromProjectJson(
  projectRoot: string,
  relPath: string,
  targetName: string,
): number {
  const fullPath = `${projectRoot}/${relPath}`;
  const pj = JSON.parse(readFileSync(fullPath, 'utf-8'));
  const target = pj.targets?.[targetName];
  if (!target)
    throw new Error(`Target "${targetName}" not found in ${relPath}`);

  const envPort = target.options?.env?.PORT;
  if (envPort) return Number(envPort);

  const cmd: string =
    target.options?.command ?? target.options?.commands?.[0] ?? '';
  const m = cmd.match(/--port\s+(\d+)/);
  if (m) return Number(m[1]);

  const ports = pj.metadata?.ports;
  if (Array.isArray(ports) && ports.length > 0) return Number(ports[0]);

  throw new Error(`Cannot determine port for "${targetName}" in ${relPath}`);
}

describe('smoke test - local-dev', { timeout: 30 * 60 * 1000 }, () => {
  const pkgMgr = 'pnpm';
  const targetDir = `${tmpProjPath()}/local-dev-${pkgMgr}`;
  const runningProcesses: ChildProcess[] = [];
  let llmMock: MockServer | undefined;
  let projectRoot: string;
  let ports: Record<string, number>;

  // DynamoDB Local persists to a named volume keyed on the workspace scope, so
  // remove the container and its volume to guarantee a fresh table (otherwise a
  // previous run's data leaks into this run's assertions).
  const cleanupDynamoLocal = () => {
    for (const cmd of [
      `docker rm -f local-dev-test-dynamodb`,
      `docker volume rm local-dev-test-dynamodb-data`,
    ]) {
      try {
        execSync(cmd, { stdio: 'ignore' });
      } catch {
        // not present
      }
    }
  };

  async function startAndWait(
    target: string,
    port: number,
    env?: Record<string, string>,
  ) {
    const child = startServer(projectRoot, target, env);
    runningProcesses.push(child);
    await waitForPort(port, STARTUP_TIMEOUT_MS);
    return child;
  }

  async function stopLast() {
    const child = runningProcesses.pop();
    if (child) await killProcess(child);
  }

  beforeAll(
    async () => {
      // Start LLM mock
      llmMock = await startLlmMock(LLM_MOCK_PORT);
      console.log(`LLM mock started on port ${LLM_MOCK_PORT}`);

      // Clean and create workspace
      if (existsSync(targetDir))
        rmSync(targetDir, { force: true, recursive: true });
      ensureDirSync(targetDir);
      cleanupDynamoLocal();

      projectRoot = await createTestWorkspace(
        pkgMgr,
        targetDir,
        'local-dev-test',
        'cdk',
      );
      const opts = {
        cwd: projectRoot,
        env: { NX_DAEMON: 'false', NODE_OPTIONS: '--max-old-space-size=8192' },
      };

      // Generate all projects
      await runCLI(
        `generate @aws/nx-plugin:ts#api --name=my-api --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:py#api --name=py-api --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:ts#api --framework=smithy --name=my-smithy-api --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:ts#website --name=website --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:ts#project --name=ts-project --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:ts#agent --project=ts-project --name=my-agent --infra=none --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:ts#agent --project=ts-project --name=my-a2a-agent --protocol=a2a --infra=none --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:ts#agent --project=ts-project --name=my-agui-agent --protocol=ag-ui --infra=none --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:ts#mcp-server --project=ts-project --name=my-mcp --infra=none --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:py#project --name=py-project --type=application --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:py#agent --project=py_project --name=my-py-agent --infra=none --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:py#agent --project=py_project --name=my-py-a2a-agent --protocol=a2a --infra=none --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:py#agent --project=py_project --name=my-py-agui-agent --protocol=ag-ui --infra=none --no-interactive`,
        opts,
      );
      // Python LangChain agent (AG-UI only). Its dev target exercises the
      // langchain MCP tool loader (which loads tools at agent construction,
      // inside uvicorn's running loop), the A2A delegation tool, and the
      // langchain gateway client — all on the framework-agnostic seam.
      await runCLI(
        `generate @aws/nx-plugin:py#agent --project=py_project --name=my-py-langchain-agent --framework=langchain --protocol=ag-ui --infra=none --no-interactive`,
        opts,
      );
      // LangChain HTTP + A2A agents exercise the other two server templates.
      await runCLI(
        `generate @aws/nx-plugin:py#agent --project=py_project --name=my-py-langchain-http-agent --framework=langchain --protocol=http --infra=none --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:py#agent --project=py_project --name=my-py-langchain-a2a-agent --framework=langchain --protocol=a2a --infra=none --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:py#mcp-server --project=py_project --name=my-py-mcp --infra=none --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:ts#rdb --name=postgres-db --infra=aurora --engine=postgres --framework=prisma --no-interactive`,
        opts,
      );
      // Python relational databases (PostgreSQL + MySQL), connected to the
      // FastAPI below so its dev target boots each local Docker database.
      await runCLI(
        `generate @aws/nx-plugin:py#rdb --name=py-postgres-db --infra=aurora --engine=postgres --framework=sqlmodel --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:py#rdb --name=py-mysql-db --infra=aurora --engine=mysql --framework=sqlmodel --no-interactive`,
        opts,
      );
      // Python DynamoDB table, connected to the FastAPI so its dev target
      // boots DynamoDB Local and the PynamoDB client points at it locally.
      await runCLI(
        `generate @aws/nx-plugin:py#dynamodb --name=py-table --no-interactive`,
        opts,
      );
      // AgentCore Gateway: a dedicated agent fronted only by the gateway,
      // which aggregates the same TS and Python MCP servers used by the
      // direct-connection tests above (Nx dedupes the shared continuous
      // dev targets within a single task graph).
      await runCLI(
        `generate @aws/nx-plugin:ts#agent --project=ts-project --name=gw-agent --infra=none --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:py#agent --project=py_project --name=gw-py-agent --infra=none --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:agentcore-gateway --name=my-gateway --no-interactive`,
        opts,
      );
      // A second gateway fronting my-gateway, to exercise the
      // gateway -> gateway connection (chained local gateways).
      await runCLI(
        `generate @aws/nx-plugin:agentcore-gateway --name=parent-gateway --no-interactive`,
        opts,
      );
      // An http-protocol gateway fronting agent runtime targets — its local
      // gateway is a path-routing proxy (`/<target>/...`) rather than an MCP
      // aggregator, covering every supported protocol permutation (ts ag-ui +
      // a2a, py ag-ui + http + a2a) via the agents generated above.
      await runCLI(
        `generate @aws/nx-plugin:agentcore-gateway --name=agent-gateway --protocol=http --no-interactive`,
        opts,
      );

      // Connections
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=website --targetProject=my-api --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=website --targetProject=py_api --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=website --targetProject=my-smithy-api --no-interactive`,
        opts,
      );
      // Website -> agent connections (TS HTTP, TS AG-UI, Python HTTP, Python
      // AG-UI) so the browser-driven website integration test exercises every
      // agent protocol the website can connect to, locally.
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=website --targetProject=ts-project --targetComponent=my-agent --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=website --targetProject=ts-project --targetComponent=my-agui-agent --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=website --targetProject=py_project --targetComponent=my-py-agent --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=website --targetProject=py_project --targetComponent=my-py-agui-agent --no-interactive`,
        opts,
      );
      // Website -> Python LangChain (AG-UI) agent: wires the CopilotKit runtime
      // route into the website so the frontend can talk to the langchain agent.
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=website --targetProject=py_project --targetComponent=my-py-langchain-agent --no-interactive`,
        opts,
      );
      // Website -> Python LangChain HTTP agent (OpenAPI client).
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=website --targetProject=py_project --targetComponent=my-py-langchain-http-agent --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=my-api --targetProject=postgres-db --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=py_api --targetProject=py_postgres_db --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=py_api --targetProject=py_mysql_db --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=py_api --targetProject=py_table --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=ts-project --sourceComponent=my-agent --targetProject=ts-project --targetComponent=my-mcp --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-py-agent --targetProject=py_project --targetComponent=my-py-mcp --no-interactive`,
        opts,
      );
      // A2A delegation from a Strands agent, which wraps strands' A2AAgent —
      // a different Layer-2 client to the langchain one connected below.
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-py-agent --targetProject=py_project --targetComponent=my-py-a2a-agent --no-interactive`,
        opts,
      );
      // LangChain agent connections: MCP (langchain-mcp-adapters tool loader),
      // A2A (remote agent delegation as a langchain tool), and the AgentCore
      // gateway (langchain gateway client). Exercises every connection kind the
      // langchain framework supports in one dev boot.
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-py-langchain-agent --targetProject=py_project --targetComponent=my-py-mcp --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-py-langchain-agent --targetProject=py_project --targetComponent=my-py-a2a-agent --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-py-langchain-agent --targetProject=my-gateway --no-interactive`,
        opts,
      );
      // Gateway wiring: {gw-agent, gw-py-agent} -> gateway -> {my-mcp,
      // my-py-mcp}. Each agent's dev target boots the local gateway, which
      // aggregates both MCP servers behind one endpoint.
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=ts-project --sourceComponent=gw-agent --targetProject=my-gateway --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=gw-py-agent --targetProject=my-gateway --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=my-gateway --targetProject=ts-project --targetComponent=my-mcp --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=my-gateway --targetProject=py_project --targetComponent=my-py-mcp --no-interactive`,
        opts,
      );
      // parent-gateway -> my-gateway: the parent's local gateway aggregates
      // my-gateway's (already prefixed) tools under a second prefix.
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=parent-gateway --targetProject=my-gateway --no-interactive`,
        opts,
      );
      // agent-gateway -> agents: every supported protocol permutation is
      // proxied by the http local gateway under `/<target>/...`.
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=agent-gateway --targetProject=ts-project --targetComponent=my-agui-agent --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=agent-gateway --targetProject=ts-project --targetComponent=my-a2a-agent --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=agent-gateway --targetProject=py_project --targetComponent=my-py-agui-agent --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=agent-gateway --targetProject=py_project --targetComponent=my-py-agent --no-interactive`,
        opts,
      );
      await runCLI(
        `generate @aws/nx-plugin:connection --sourceProject=agent-gateway --targetProject=py_project --targetComponent=my-py-a2a-agent --no-interactive`,
        opts,
      );

      // Add DynamoDB-backed routes to the FastAPI, exercising the generated
      // PynamoDB ExampleModel (create/get/list-by-category) so the dev target
      // test can drive the Python DynamoDB client end-to-end over HTTP. Imports
      // are prepended so they stay at the top of the module (ruff E402).
      const pyApiMainFile = `${projectRoot}/packages/py_api/local_dev_test_py_api/main.py`;
      writeFileSync(
        pyApiMainFile,
        `from local_dev_test_py_table.entities.example import ExampleModel

${readFileSync(pyApiMainFile, 'utf-8')}

class ExampleItem(BaseModel):
    id: str
    name: str
    category: str


def _to_item(model: ExampleModel) -> ExampleItem:
    return ExampleItem(
        id=model.pk.split("#")[1], name=model.name, category=model.category
    )


@app.post("/examples")
def create_example(body: ExampleItem) -> ExampleItem:
    return _to_item(ExampleModel.create(body.id, body.name, body.category))


@app.get("/examples/{id}")
def get_example(id: str) -> ExampleItem:
    return _to_item(ExampleModel.get_by_id(id))


@app.get("/examples")
def list_examples_by_category(category: str) -> list[ExampleItem]:
    return [_to_item(m) for m in ExampleModel.list_by_category(category)]
`,
      );

      // Add the browser-driven integration-test page to the website. It uses
      // the website's vended hooks to invoke every connected API and agent, so
      // it must be written before the build so its imports resolve.
      await writeIntegrationTestPage(
        `${projectRoot}/packages/website`,
        WEBSITE_APIS,
        WEBSITE_AGENTS,
      );

      // Ensure the Playwright browser is available for the integration test.
      await installChromium();

      // Lint fix + build. Use `--configuration=fix` (the vended convenience
      // script's flag) rather than the `--fix` passthrough: the fix
      // configuration propagates through the lint -> format dependency so the
      // format target writes its changes too, matching how users run it.
      await runCLI(`sync --verbose`, opts);
      await runCLI(
        `run-many --target lint --all --configuration=fix --output-style=stream`,
        opts,
      );
      await runCLI(
        `run-many --target build --all --output-style=stream --verbose`,
        opts,
      );

      // Patch TS agents to use OpenAI mock
      for (const { project, dir } of [
        { project: 'ts-project', dir: 'my-agent' },
        { project: 'ts-project', dir: 'my-a2a-agent' },
        { project: 'ts-project', dir: 'my-agui-agent' },
        { project: 'ts-project', dir: 'gw-agent' },
      ]) {
        const file = `${projectRoot}/packages/${project}/src/${dir}/agent.ts`;
        let content = readFileSync(file, 'utf-8');
        content = `import { OpenAIModel } from '@strands-agents/sdk/models/openai';\n${content}`;
        content = content.replace(
          /new Agent\(\{/,
          `new Agent({\n    model: new OpenAIModel({ api: 'chat', modelId: 'mock', apiKey: 'test', clientConfig: { baseURL: 'http://127.0.0.1:${LLM_MOCK_PORT}/v1' } }),`,
        );
        writeFileSync(file, content);
      }

      // Patch Python agents to use OpenAI mock
      for (const dir of [
        'my_py_agent',
        'my_py_a2a_agent',
        'my_py_agui_agent',
        'gw_py_agent',
      ]) {
        const file = `${projectRoot}/packages/py_project/local_dev_test_py_project/${dir}/agent.py`;
        let content = readFileSync(file, 'utf-8');
        content = `from strands.models.openai import OpenAIModel\n${content}`;
        content = content.replace(
          /Agent\(\s*\n/,
          `Agent(\n        model=OpenAIModel(model_id="mock", client_args={"api_key": "test", "base_url": "http://127.0.0.1:${LLM_MOCK_PORT}/v1"}),\n`,
        );
        writeFileSync(file, content);
      }

      // Patch the Python LangChain agents to use the OpenAI mock. LangChain builds
      // a ChatBedrockConverse model (not a strands Agent), so swap it for a
      // langchain ChatOpenAI pointed at the mock's OpenAI-compatible endpoint.
      for (const dir of [
        'my_py_langchain_agent',
        'my_py_langchain_http_agent',
        'my_py_langchain_a2a_agent',
      ]) {
        const file = `${projectRoot}/packages/py_project/local_dev_test_py_project/${dir}/agent.py`;
        let content = readFileSync(file, 'utf-8');
        content = `from langchain_openai import ChatOpenAI\n${content}`;
        content = content.replace(
          /model = ChatBedrockConverse\([^)]*\)/,
          `model = ChatOpenAI(model="mock", api_key="test", base_url="http://127.0.0.1:${LLM_MOCK_PORT}/v1")`,
        );
        writeFileSync(file, content);
      }

      // Install openai dep for agents. TS projects declare their dependencies
      // at the workspace root, so install it there.
      await runCLI(`pnpm add openai@${OPENAI_NPM_VERSION} -w`, {
        cwd: projectRoot,
        prefixWithPackageManagerCmd: false,
      });
      await runCLI(
        `run local_dev_test.py_project:add -- openai==${OPENAI_PY_VERSION}`,
        opts,
      );
      await runCLI(
        `run local_dev_test.py_project:add -- langchain-openai==${LANGCHAIN_OPENAI_PY_VERSION}`,
        opts,
      );

      // Discover ports
      ports = {
        trpc: getPortFromProjectJson(
          projectRoot,
          'packages/my-api/project.json',
          'dev',
        ),
        fastApi: getPortFromProjectJson(
          projectRoot,
          'packages/py_api/project.json',
          'dev',
        ),
        smithy: getPortFromProjectJson(
          projectRoot,
          'packages/my-smithy-api/backend/project.json',
          'dev',
        ),
        tsAgent: getPortFromProjectJson(
          projectRoot,
          'packages/ts-project/project.json',
          'my-agent-dev',
        ),
        tsA2a: getPortFromProjectJson(
          projectRoot,
          'packages/ts-project/project.json',
          'my-a2a-agent-dev',
        ),
        tsAgui: getPortFromProjectJson(
          projectRoot,
          'packages/ts-project/project.json',
          'my-agui-agent-dev',
        ),
        tsMcp: getPortFromProjectJson(
          projectRoot,
          'packages/ts-project/project.json',
          'my-mcp-dev',
        ),
        pyAgent: getPortFromProjectJson(
          projectRoot,
          'packages/py_project/project.json',
          'my-py-agent-dev',
        ),
        pyA2a: getPortFromProjectJson(
          projectRoot,
          'packages/py_project/project.json',
          'my-py-a2a-agent-dev',
        ),
        pyAgui: getPortFromProjectJson(
          projectRoot,
          'packages/py_project/project.json',
          'my-py-agui-agent-dev',
        ),
        pyLangchainAgui: getPortFromProjectJson(
          projectRoot,
          'packages/py_project/project.json',
          'my-py-langchain-agent-dev',
        ),
        pyLangchainHttp: getPortFromProjectJson(
          projectRoot,
          'packages/py_project/project.json',
          'my-py-langchain-http-agent-dev',
        ),
        pyLangchainA2a: getPortFromProjectJson(
          projectRoot,
          'packages/py_project/project.json',
          'my-py-langchain-a2a-agent-dev',
        ),
        pyMcp: getPortFromProjectJson(
          projectRoot,
          'packages/py_project/project.json',
          'my-py-mcp-dev',
        ),
        rdb: getPortFromProjectJson(
          projectRoot,
          'packages/postgres-db/project.json',
          'dev',
        ),
        pyPostgresRdb: getPortFromProjectJson(
          projectRoot,
          'packages/py_postgres_db/project.json',
          'dev',
        ),
        pyMysqlRdb: getPortFromProjectJson(
          projectRoot,
          'packages/py_mysql_db/project.json',
          'dev',
        ),
        pyTable: getPortFromProjectJson(
          projectRoot,
          'packages/py_table/project.json',
          'dev',
        ),
        gwAgent: getPortFromProjectJson(
          projectRoot,
          'packages/ts-project/project.json',
          'gw-agent-dev',
        ),
        gwPyAgent: getPortFromProjectJson(
          projectRoot,
          'packages/py_project/project.json',
          'gw-py-agent-dev',
        ),
        gateway: getPortFromProjectJson(
          projectRoot,
          'packages/my-gateway/project.json',
          'dev',
        ),
        agentGateway: getPortFromProjectJson(
          projectRoot,
          'packages/agent-gateway/project.json',
          'dev',
        ),
        parentGateway: getPortFromProjectJson(
          projectRoot,
          'packages/parent-gateway/project.json',
          'dev',
        ),
      };
      console.log('Ports discovered:', ports);
    },
    // Scaffolds ~24 projects, installs (npm + uv), pulls the Playwright browser
    // and its apt system libraries, then lints and builds everything. On a slow
    // runner or apt mirror this legitimately approaches 20 minutes, so budget
    // generously to avoid tipping over the hook timeout mid-setup.
    30 * 60 * 1000,
  );

  afterAll(async () => {
    await Promise.all(runningProcesses.map(killProcess));
    runningProcesses.length = 0;
    if (llmMock) await llmMock.stop();
    cleanupDynamoLocal();
  });

  afterEach(async () => {
    await Promise.all(runningProcesses.map(killProcess));
    runningProcesses.length = 0;
  });

  it('tRPC API - echo', async () => {
    await startAndWait('@local-dev-test/my-api:dev', ports.trpc);
    const input = encodeURIComponent(JSON.stringify({ message: 'hello' }));
    const res = await fetch(
      `http://127.0.0.1:${ports.trpc}/echo?input=${input}`,
    );
    // `json()` resolves to `unknown`, so name the tRPC envelope asserted below.
    const body = (await res.json()) as {
      result: { data: { message: string } };
    };
    console.log('tRPC echo response:', JSON.stringify(body));
    expect(body.result.data.message).toBe('hello');
    await stopLast();
  });

  it('FastAPI - echo + DynamoDB persists via PynamoDB client', async () => {
    // py_api:dev cascades DynamoDB Local (the FastAPI is connected to
    // the py#dynamodb table) and sets LOCAL_DEV=true, so the generated
    // PynamoDB client points at the local table. Drive the echo route plus the
    // DynamoDB-backed routes over the one server lifecycle: a separate test
    // can't restart py_api:dev because uvicorn's dev reloader holds the
    // port briefly after stop (EADDRINUSE).
    await startAndWait('local_dev_test.py_api:dev', ports.fastApi);
    await waitForPort(ports.pyTable, STARTUP_TIMEOUT_MS);

    const base = `http://127.0.0.1:${ports.fastApi}`;

    const res = await fetch(`${base}/echo?message=hello`);
    // `json()` resolves to `unknown`, so name the echo body asserted below.
    const body = (await res.json()) as { message: string };
    console.log('FastAPI echo response:', JSON.stringify(body));
    expect(body.message).toBe('hello');

    // Wait out the gap between DynamoDB Local's port opening and the local
    // table being created, then assert the (empty) category query succeeds.
    const empty = await waitForJson(`${base}/examples?category=tools`, (b) =>
      Array.isArray(b),
    );
    console.log('examples (empty):', JSON.stringify(empty));
    expect(empty).toEqual([]);

    // Create persists through the PynamoDB client to DynamoDB Local
    const created = (await fetch(`${base}/examples`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: '1', name: 'Widget', category: 'tools' }),
      // `json()` resolves to `unknown`, so name the item asserted below.
    }).then((r) => r.json())) as { name: string };
    console.log('create example:', JSON.stringify(created));
    expect(created.name).toBe('Widget');

    await fetch(`${base}/examples`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: '2', name: 'Gadget', category: 'tools' }),
    }).then((r) => r.json());

    // Get reads the persisted item back via the primary key
    const fetched = await fetch(`${base}/examples/1`).then((r) => r.json());
    console.log('get example:', JSON.stringify(fetched));
    expect(fetched).toEqual({ id: '1', name: 'Widget', category: 'tools' });

    // List exercises a GSI query (gsi1 by category)
    // `json()` resolves to `unknown`, so name the item list asserted below.
    const byCategory = (await fetch(`${base}/examples?category=tools`).then(
      (r) => r.json(),
    )) as { id: string }[];
    console.log('examples by category:', JSON.stringify(byCategory));
    expect(byCategory).toHaveLength(2);
    expect(byCategory.map((i) => i.id).sort()).toEqual(['1', '2']);

    await stopLast();
  });

  it('Smithy API - echo', async () => {
    await startAndWait('@local-dev-test/my-smithy-api:dev', ports.smithy);
    const res = await fetch(
      `http://127.0.0.1:${ports.smithy}/echo?message=hello`,
    );
    // `json()` resolves to `unknown`, so name the echo body asserted below.
    const body = (await res.json()) as { message: string };
    console.log('Smithy echo response:', JSON.stringify(body));
    expect(body.message).toBe('hello');
    await stopLast();
  });

  it('TS HTTP Agent - WebSocket streaming invoke', async () => {
    await startAndWait(
      '@local-dev-test/ts-project:my-agent-dev',
      ports.tsAgent,
    );
    await waitForPort(ports.tsMcp, STARTUP_TIMEOUT_MS);

    const pingRes = await fetch(`http://127.0.0.1:${ports.tsAgent}/ping`);
    console.log('TS Agent /ping:', pingRes.status);
    expect(pingRes.status).toBe(200);

    const chunks = await new Promise<string[]>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('WS timed out')),
        30_000,
      );
      const ws = new WebSocket(`ws://127.0.0.1:${ports.tsAgent}/ws`);
      const data: string[] = [];
      ws.onopen = () =>
        ws.send(
          JSON.stringify({
            id: 1,
            method: 'subscription',
            params: {
              path: 'invoke',
              input: { prompt: 'What is 3 times 5?' },
            },
          }),
        );
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.result?.type === 'data')
          data.push(String(msg.result.data ?? ''));
        if (msg.result?.type === 'stopped') {
          clearTimeout(timeout);
          ws.close();
          resolve(data);
        }
        if (msg.error) {
          clearTimeout(timeout);
          ws.close();
          reject(new Error(JSON.stringify(msg.error)));
        }
      };
      ws.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('WS error'));
      };
    });
    console.log(`TS Agent streamed ${chunks.length} chunks:`, chunks.join(''));
    expect(chunks.length).toBeGreaterThan(0);

    // The standalone chat CLI connects to the running dev server and
    // streams the mock LLM's reply back through the interactive prompt.
    await chatStreamsReply(
      projectRoot,
      '@local-dev-test/ts-project:my-agent-chat',
      'The answer is 42',
      STARTUP_TIMEOUT_MS,
    );
    await stopLast();
  });

  it('TS HTTP Agent - AgentCore Gateway local gateway across multiple MCP servers', async () => {
    // The gateway fronts the TypeScript `my-mcp` and Python `my-py-mcp`
    // servers. Drive the LLM mock to call a gateway-prefixed tool
    // (`<target>___<tool>`) from each, and echo the tool result. A successful
    // round-trip for both proves the local gateway booted under LOCAL_DEV,
    // aggregated tools from every attached MCP server, and routed each call
    // to the right upstream server. This exercises the gateway's core job:
    // aggregating multiple (heterogeneous) MCP servers behind one endpoint.
    type MockReq = {
      lastMessage: string;
      messages: { role: string; content: string }[];
    };
    // The mock issues whichever gateway-prefixed tool the user message names,
    // then echoes the tool result back on the follow-up turn. Scoped to the
    // `call <tool>` prompts (and their tool-result follow-ups) and bounded with
    // `.times(4)` (2 invocations x 2 turns each) + `.first()` so it neither
    // hijacks the shared fallback for other tests nor lingers afterwards.
    const resolver = (req: MockReq) => {
      const toolMsg = [...req.messages]
        .reverse()
        .find((m) => m.role === 'tool');
      if (toolMsg) return { text: `gateway tool returned ${toolMsg.content}` };
      const tool = req.lastMessage.replace('call ', '').trim();
      return { tools: [{ name: tool, args: { a: 6, b: 2 } }] };
    };
    const isGatewayTurn = (req: MockReq) =>
      req.lastMessage.startsWith('call my-') ||
      req.messages.some((m) => m.role === 'tool');
    llmMock!
      .when(isGatewayTurn as never)
      .reply(resolver as never)
      .first()
      .times(4);

    // gw-agent-dev chains the gateway's dev target, which starts
    // both attached MCP servers (deduped with any other dev chains
    // in the same task graph).
    await startAndWait(
      '@local-dev-test/ts-project:gw-agent-dev',
      ports.gwAgent,
    );
    await waitForPort(ports.gateway, STARTUP_TIMEOUT_MS);
    await waitForPort(ports.tsMcp, STARTUP_TIMEOUT_MS);
    await waitForPort(ports.pyMcp, STARTUP_TIMEOUT_MS);

    const invokeGatewayTool = (tool: string) =>
      new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('WS timed out')),
          60_000,
        );
        const ws = new WebSocket(`ws://127.0.0.1:${ports.gwAgent}/ws`);
        const data: string[] = [];
        ws.onopen = () =>
          ws.send(
            JSON.stringify({
              id: 1,
              method: 'subscription',
              params: { path: 'invoke', input: { prompt: `call ${tool}` } },
            }),
          );
        ws.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data));
          if (msg.result?.type === 'data')
            data.push(String(msg.result.data ?? ''));
          if (msg.result?.type === 'stopped') {
            clearTimeout(timeout);
            ws.close();
            resolve(data.join(''));
          }
          if (msg.error) {
            clearTimeout(timeout);
            ws.close();
            reject(new Error(JSON.stringify(msg.error)));
          }
        };
        ws.onerror = () => {
          clearTimeout(timeout);
          reject(new Error('WS error'));
        };
      });

    // TypeScript MCP server: divide(6, 2) = 3
    const tsResult = await invokeGatewayTool('my-mcp___divide');
    console.log('Gateway -> TS MCP (divide) stream:', tsResult);
    expect(tsResult).toContain('3');

    // Python MCP server: add(6, 2) = 8
    const pyResult = await invokeGatewayTool('my-py-mcp___add');
    console.log('Gateway -> Py MCP (add) stream:', pyResult);
    expect(pyResult).toContain('8');

    await stopLast();
    // The Python gateway test below reuses the same shared MCP servers; wait
    // for their ports to be released so the next chain doesn't hit EADDRINUSE.
    await waitForPortFree(ports.tsMcp, STARTUP_TIMEOUT_MS);
    await waitForPortFree(ports.pyMcp, STARTUP_TIMEOUT_MS);
  });

  it('Python HTTP Agent - AgentCore Gateway local gateway across multiple MCP servers', async () => {
    // Mirror of the TypeScript gateway test for a Python agent: the
    // `gw-py-agent` fronts the gateway, which aggregates the TypeScript
    // `my-mcp` and Python `my-py-mcp` servers. Drive the LLM mock to call a
    // gateway-prefixed tool (`<target>___<tool>`) from each and echo the
    // result. A successful round-trip for both proves the Python agent booted
    // the local gateway under LOCAL_DEV, aggregated tools from every
    // attached MCP server, and routed each call to the right upstream server.
    type MockReq = {
      lastMessage: string;
      messages: { role: string; content: string }[];
    };
    const resolver = (req: MockReq) => {
      const toolMsg = [...req.messages]
        .reverse()
        .find((m) => m.role === 'tool');
      if (toolMsg) return { text: `gateway tool returned ${toolMsg.content}` };
      const tool = req.lastMessage.replace('call ', '').trim();
      return { tools: [{ name: tool, args: { a: 6, b: 2 } }] };
    };
    const isGatewayTurn = (req: MockReq) =>
      req.lastMessage.startsWith('call my-') ||
      req.messages.some((m) => m.role === 'tool');
    llmMock!
      .when(isGatewayTurn as never)
      .reply(resolver as never)
      .first()
      .times(4);

    // gw-py-agent-dev chains the gateway's dev target, which starts
    // both attached MCP servers (deduped with any other dev chains in
    // the same task graph).
    await startAndWait(
      'local_dev_test.py_project:gw-py-agent-dev',
      ports.gwPyAgent,
    );

    const invokeGatewayTool = async (tool: string): Promise<string> => {
      const res = await fetch(
        `http://127.0.0.1:${ports.gwPyAgent}/invocations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: `call ${tool}` }),
        },
      );
      const body = await res.text();
      const chunks = body
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      return chunks.map((c) => c.content ?? '').join('');
    };

    // TypeScript MCP server: divide(6, 2) = 3
    const tsResult = await invokeGatewayTool('my-mcp___divide');
    console.log('Py Agent Gateway -> TS MCP (divide) stream:', tsResult);
    expect(tsResult).toContain('3');

    // Python MCP server: add(6, 2) = 8
    const pyResult = await invokeGatewayTool('my-py-mcp___add');
    console.log('Py Agent Gateway -> Py MCP (add) stream:', pyResult);
    expect(pyResult).toContain('8');

    await stopLast();
    // Later tests reuse the same shared MCP servers; wait for their ports to be
    // released so the next chain doesn't hit EADDRINUSE.
    await waitForPortFree(ports.tsMcp, STARTUP_TIMEOUT_MS);
    await waitForPortFree(ports.pyMcp, STARTUP_TIMEOUT_MS);
  });

  it('AgentCore Gateway - chained local gateways (gateway -> gateway -> MCP servers)', async () => {
    // parent-gateway fronts my-gateway, which fronts the TypeScript `my-mcp`
    // and Python `my-py-mcp` servers. Starting the parent's dev target boots
    // the whole chain. Listing tools on the parent must surface my-gateway's
    // (already prefixed) tools under a second prefix
    // (`my-gateway___<target>___<tool>`), and calling one must route
    // parent -> my-gateway -> the right upstream MCP server.
    const { Client } = await import(
      '@modelcontextprotocol/sdk/client/index.js'
    );
    const { StreamableHTTPClientTransport } = await import(
      '@modelcontextprotocol/sdk/client/streamableHttp.js'
    );

    await startAndWait(
      '@local-dev-test/parent-gateway:dev',
      ports.parentGateway,
    );
    // The chain is started in dependency order; wait for the inner gateway
    // and MCP servers too so list/call below cannot race their startup.
    await waitForPort(ports.gateway, STARTUP_TIMEOUT_MS);
    await waitForPort(ports.tsMcp, STARTUP_TIMEOUT_MS);
    await waitForPort(ports.pyMcp, STARTUP_TIMEOUT_MS);

    const client = new Client({ name: 'e2e-test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${ports.parentGateway}/mcp`),
      ),
    );
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      console.log('Parent gateway aggregated tools:', names);
      expect(names).toContain('my-gateway___my-mcp___divide');
      expect(names).toContain('my-gateway___my-py-mcp___add');

      // TypeScript MCP server through both gateways: divide(6, 2) = 3
      const divide = await client.callTool({
        name: 'my-gateway___my-mcp___divide',
        arguments: { a: 6, b: 2 },
      });
      console.log('Chained gateway divide result:', JSON.stringify(divide));
      expect(JSON.stringify(divide)).toContain('3');

      // Python MCP server through both gateways: add(6, 2) = 8
      const add = await client.callTool({
        name: 'my-gateway___my-py-mcp___add',
        arguments: { a: 6, b: 2 },
      });
      console.log('Chained gateway add result:', JSON.stringify(add));
      expect(JSON.stringify(add)).toContain('8');
    } finally {
      await client.close();
    }
    await stopLast();
  });

  it('AgentCore Gateway (http) - local gateway proxies agent runtime targets', async () => {
    // The http gateway's local gateway is a path-routing proxy
    // (`/<target>/...`) rather than an MCP aggregator, mirroring the deployed
    // Gateway's AgentCore Runtime target routing. Its dev target boots every
    // attached agent, so one boot covers all five supported protocol
    // permutations: ts ag-ui + a2a, py ag-ui + http + a2a.
    await startAndWait('@local-dev-test/agent-gateway:dev', ports.agentGateway);
    // The local gateway binds before its attached agents finish booting —
    // wait for each agent's own port so the proxy has live upstreams.
    for (const port of [
      ports.tsAgui,
      ports.pyAgui,
      ports.pyAgent,
      ports.tsA2a,
      ports.pyA2a,
    ]) {
      await waitForPort(port, STARTUP_TIMEOUT_MS);
    }
    const gatewayUrl = `http://127.0.0.1:${ports.agentGateway}`;

    // AG-UI targets (ts + py): SSE stream from POST /<target>/invocations.
    for (const target of ['my-agui-agent', 'my-py-agui-agent']) {
      const res = await fetch(`${gatewayUrl}/${target}/invocations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          threadId: 'test-thread',
          runId: 'test-run',
          messages: [
            { id: 'msg-1', role: 'user', content: 'What is 3 times 5?' },
          ],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        }),
      });
      const body = await res.text();
      console.log(
        `Gateway -> ${target} (AG-UI) response (${res.status}):`,
        body.slice(0, 200),
      );
      expect(res.status).toBe(200);
      expect(body).toContain('data:');
    }

    // Python HTTP target: the agent serves /ping alongside /invocations, so
    // GET /<target>/ping proves the proxy routes to the right upstream and
    // passes the response through, without depending on the LLM mock's
    // stream contents (the deployed e2e covers content end-to-end).
    const pingRes = await fetch(`${gatewayUrl}/my-py-agent/ping`);
    const ping = await pingRes.text();
    console.log(`Gateway -> my-py-agent (HTTP) /ping:`, ping);
    expect(pingRes.status).toBe(200);
    expect(ping).toContain('Healthy');

    // The invocation body passes through the proxy: a 200 means FastAPI
    // parsed the proxied JSON body (a mangled body would 422).
    const httpRes = await fetch(`${gatewayUrl}/my-py-agent/invocations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'What is 3 times 5?' }),
    });
    await httpRes.text();
    console.log(`Gateway -> my-py-agent (HTTP) invoke:`, httpRes.status);
    expect(httpRes.status).toBe(200);

    // A2A targets (ts + py): the deployed gateway maps `/invocations/...`
    // onto the agent container's root, so the card is served under
    // `/<target>/invocations/.well-known/agent-card.json`.
    for (const target of ['my-a2a-agent', 'my-py-a2a-agent']) {
      const cardRes = await fetch(
        `${gatewayUrl}/${target}/invocations/.well-known/agent-card.json`,
      );
      const card = (await cardRes.json()) as AgentCard;
      console.log(`Gateway -> ${target} (A2A) card:`, card.name);
      expect(card.name).toBeDefined();

      const streamRes = await fetch(`${gatewayUrl}/${target}/invocations/`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: '1',
          method: 'message/stream',
          params: {
            message: {
              messageId: 'msg-1',
              role: 'user',
              parts: [{ kind: 'text', text: 'What is 3 times 5?' }],
            },
          },
        }),
      });
      const streamBody = await streamRes.text();
      console.log(
        `Gateway -> ${target} (A2A) stream (${streamRes.status}):`,
        streamBody.slice(0, 200),
      );
      expect(streamRes.status).toBe(200);
      expect(streamBody).toContain('data:');
    }

    // Unknown targets are rejected with a 404 rather than proxied.
    const unknownRes = await fetch(`${gatewayUrl}/not-a-target/invocations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(unknownRes.status).toBe(404);

    await stopLast();
    // Later tests boot these same agents individually; wait for their ports
    // to be released so the next chain doesn't hit EADDRINUSE.
    for (const port of [
      ports.tsAgui,
      ports.pyAgui,
      ports.pyAgent,
      ports.tsA2a,
      ports.pyA2a,
    ]) {
      await waitForPortFree(port, STARTUP_TIMEOUT_MS);
    }
  });

  it('TS A2A Agent - card + streaming message', async () => {
    await startAndWait(
      '@local-dev-test/ts-project:my-a2a-agent-dev',
      ports.tsA2a,
    );

    const cardRes = await fetch(
      `http://127.0.0.1:${ports.tsA2a}/.well-known/agent-card.json`,
    );
    const card = (await cardRes.json()) as AgentCard;
    console.log('TS A2A agent card:', card.name);
    expect(card.name).toBeDefined();

    const streamRes = await fetch(`http://127.0.0.1:${ports.tsA2a}/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: '1',
        method: 'message/stream',
        params: {
          message: {
            messageId: 'msg-1',
            role: 'user',
            parts: [{ kind: 'text', text: 'What is 3 times 5?' }],
          },
        },
      }),
    });
    const streamBody = await streamRes.text();
    console.log(
      `TS A2A stream response (${streamRes.status}, ${streamBody.length} bytes):`,
      streamBody.slice(0, 200),
    );
    expect(streamRes.status).toBe(200);
    expect(streamBody).toContain('data:');

    await chatStreamsReply(
      projectRoot,
      '@local-dev-test/ts-project:my-a2a-agent-chat',
      'The answer is 42',
      STARTUP_TIMEOUT_MS,
    );
    await stopLast();
  });

  it('TS AG-UI Agent - streaming invocation', async () => {
    await startAndWait(
      '@local-dev-test/ts-project:my-agui-agent-dev',
      ports.tsAgui,
    );

    const res = await fetch(`http://127.0.0.1:${ports.tsAgui}/invocations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        threadId: 'test-thread',
        runId: 'test-run',
        messages: [
          { id: 'msg-1', role: 'user', content: 'What is 3 times 5?' },
        ],
        state: {},
        tools: [],
        context: [],
        forwardedProps: {},
      }),
    });
    const body = await res.text();
    console.log(
      `TS AG-UI response (${res.status}, ${body.length} bytes):`,
      body.slice(0, 200),
    );
    expect(res.status).toBe(200);
    expect(body).toContain('data:');

    await chatStreamsReply(
      projectRoot,
      '@local-dev-test/ts-project:my-agui-agent-chat',
      'The answer is 42',
      STARTUP_TIMEOUT_MS,
    );
    await stopLast();
  });

  it('Python HTTP Agent - JSONL streaming invoke', async () => {
    await startAndWait(
      'local_dev_test.py_project:my-py-agent-dev',
      ports.pyAgent,
    );

    const pingRes = await fetch(`http://127.0.0.1:${ports.pyAgent}/ping`);
    console.log('Python Agent /ping:', pingRes.status);
    expect(pingRes.status).toBe(200);

    const res = await fetch(`http://127.0.0.1:${ports.pyAgent}/invocations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'What is 3 times 5?' }),
    });
    const body = await res.text();
    const lines = body.trim().split('\n').filter(Boolean);
    const chunks = lines.map((l) => JSON.parse(l));
    console.log(
      `Python Agent streamed ${chunks.length} JSONL chunks:`,
      chunks.map((c) => c.content).join(''),
    );
    expect(res.status).toBe(200);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0]).toHaveProperty('content');

    // Delegate to the remote A2A agent twice on ONE session id. The A2A client
    // is built once per session-cached agent, so the second delegation is the
    // first to reuse it — the case where a client bound to a previous (closed)
    // event loop surfaces as `RuntimeError: Event loop is closed`.
    //
    // The delegation tool returns its exception as the tool result, so a failed
    // call still streams back a 200: assert on the body, not just the status.
    driveA2ADelegations(llmMock!, 2);
    const sessionId = `py-agent-a2a-reuse-${'0'.repeat(20)}`;
    for (const attempt of [1, 2]) {
      const delegateRes = await fetch(
        `http://127.0.0.1:${ports.pyAgent}/invocations`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [AGENT_CORE_SESSION_ID_HEADER]: sessionId,
          },
          body: JSON.stringify({ prompt: A2A_DELEGATE_PROMPT }),
        },
      );
      const delegateBody = await delegateRes.text();
      console.log(
        `Python Agent A2A delegation ${attempt} (${delegateRes.status}):`,
        delegateBody.slice(0, 300),
      );
      expect(delegateRes.status).toBe(200);
      expectDelegationSucceeded(
        delegateBody,
        `Python Agent A2A delegation ${attempt}`,
      );
    }

    // Session persistence: establish a fact under a stable session id, fully
    // restart the dev server (a fresh process — no in-memory carryover, only
    // whatever the session manager can reload from disk), then ask the agent
    // to recall it on the same session id. The recall reply only fires if the
    // establish turn's content is still present in the request's message
    // history, so this can only pass if the session was genuinely reloaded
    // from disk rather than surviving in a live Python object.
    driveSessionPersistenceCheck(llmMock!);
    const memorySessionId = `py-agent-session-memory-${'0'.repeat(15)}`;
    const establishRes = await fetch(
      `http://127.0.0.1:${ports.pyAgent}/invocations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [AGENT_CORE_SESSION_ID_HEADER]: memorySessionId,
        },
        body: JSON.stringify({ prompt: SESSION_MEMORY_ESTABLISH_PROMPT }),
      },
    );
    expect(establishRes.status).toBe(200);
    await establishRes.text();

    await stopLast();
    // This agent's dev chain also starts the A2A agent it delegates to (see
    // the comment at the end of this test), so both ports must be free before
    // the restart tries to bind them again.
    await waitForPortFree(ports.pyAgent, STARTUP_TIMEOUT_MS);
    await waitForPortFree(ports.pyA2a, STARTUP_TIMEOUT_MS);
    await startAndWait(
      'local_dev_test.py_project:my-py-agent-dev',
      ports.pyAgent,
    );

    const recallRes = await fetch(
      `http://127.0.0.1:${ports.pyAgent}/invocations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [AGENT_CORE_SESSION_ID_HEADER]: memorySessionId,
        },
        body: JSON.stringify({ prompt: SESSION_MEMORY_RECALL_PROMPT }),
      },
    );
    const recallBody = await recallRes.text();
    console.log(
      `Python Agent session-persistence recall (${recallRes.status}):`,
      recallBody.slice(0, 300),
    );
    expect(recallRes.status).toBe(200);
    expect(recallBody).toContain(SESSION_MEMORY_MARKER);

    // HTTP chat builds the generated client first, then connects.
    await chatStreamsReply(
      projectRoot,
      'local_dev_test.py_project:my-py-agent-chat',
      'The answer is 42',
      STARTUP_TIMEOUT_MS,
    );
    await stopLast();
    // This agent's dev chain also starts the A2A agent it delegates to, so wait
    // for that port to be released before the next chain tries to bind it.
    await waitForPortFree(ports.pyA2a, STARTUP_TIMEOUT_MS);
  });

  it('Python A2A Agent - card + streaming message', async () => {
    await startAndWait(
      'local_dev_test.py_project:my-py-a2a-agent-dev',
      ports.pyA2a,
    );

    const cardRes = await fetch(
      `http://127.0.0.1:${ports.pyA2a}/.well-known/agent-card.json`,
    );
    const card = (await cardRes.json()) as AgentCard;
    console.log('Python A2A agent card:', card.name);
    expect(card.name).toBeDefined();

    const streamRes = await fetch(`http://127.0.0.1:${ports.pyA2a}/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: '1',
        method: 'message/stream',
        params: {
          message: {
            messageId: 'msg-1',
            role: 'user',
            parts: [{ kind: 'text', text: 'What is 3 times 5?' }],
          },
        },
      }),
    });
    const streamBody = await streamRes.text();
    console.log(
      `Python A2A stream (${streamRes.status}, ${streamBody.length} bytes):`,
      streamBody.slice(0, 200),
    );
    expect(streamRes.status).toBe(200);
    expect(streamBody).toContain('data:');

    await chatStreamsReply(
      projectRoot,
      'local_dev_test.py_project:my-py-a2a-agent-chat',
      'The answer is 42',
      STARTUP_TIMEOUT_MS,
    );
    await stopLast();
  });

  it('Python AG-UI Agent - streaming invocation', async () => {
    await startAndWait(
      'local_dev_test.py_project:my-py-agui-agent-dev',
      ports.pyAgui,
    );

    const res = await fetch(`http://127.0.0.1:${ports.pyAgui}/invocations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        threadId: 'test-thread',
        runId: 'test-run',
        messages: [
          { id: 'msg-1', role: 'user', content: 'What is 3 times 5?' },
        ],
        state: {},
        tools: [],
        context: [],
        forwardedProps: {},
      }),
    });
    const body = await res.text();
    console.log(
      `Python AG-UI response (${res.status}, ${body.length} bytes):`,
      body.slice(0, 200),
    );
    expect(res.status).toBe(200);
    expect(body).toContain('data:');

    await chatStreamsReply(
      projectRoot,
      'local_dev_test.py_project:my-py-agui-agent-chat',
      'The answer is 42',
      STARTUP_TIMEOUT_MS,
    );
    await stopLast();
  });

  it('Python LangChain AG-UI Agent - streaming invocation with MCP + A2A + gateway connections', async () => {
    // Starting this agent's dev target boots the langchain MCP tool loader,
    // the A2A delegation tool and the langchain gateway client (and, via the
    // dev dependency chain, the MCP server, A2A agent and local
    // gateway). A bare asyncio.run() in the MCP loader would crash under
    // uvicorn's running loop, so a successful 200 + SSE stream proves the
    // whole langchain connection surface loads and the agent runs.
    await startAndWait(
      'local_dev_test.py_project:my-py-langchain-agent-dev',
      ports.pyLangchainAgui,
    );

    const res = await fetch(
      `http://127.0.0.1:${ports.pyLangchainAgui}/invocations`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          threadId: 'test-thread',
          runId: 'test-run',
          messages: [
            { id: 'msg-1', role: 'user', content: 'What is 3 times 5?' },
          ],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        }),
      },
    );
    const body = await res.text();
    console.log(
      `Python LangChain AG-UI response (${res.status}, ${body.length} bytes):`,
      body.slice(0, 200),
    );
    expect(res.status).toBe(200);
    expect(body).toContain('data:');
    // The mock model must actually drive the run, not error out (the server
    // emits RUN_ERROR as a 'data:' event, so assert it is absent).
    expect(body).not.toContain('RUN_ERROR');

    // Delegate twice on one session id, so the second delegation reuses the A2A
    // client the first built — see the Strands equivalent in the Python HTTP
    // Agent test above for why the second call is the one that matters.
    driveA2ADelegations(llmMock!, 2);
    const aguiSessionId = `py-langchain-a2a-reuse-${'0'.repeat(20)}`;
    for (const attempt of [1, 2]) {
      const delegateRes = await fetch(
        `http://127.0.0.1:${ports.pyLangchainAgui}/invocations`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [AGENT_CORE_SESSION_ID_HEADER]: aguiSessionId,
          },
          body: JSON.stringify({
            threadId: 'delegate-thread',
            runId: `delegate-run-${attempt}`,
            messages: [
              {
                id: `msg-${attempt}`,
                role: 'user',
                content: A2A_DELEGATE_PROMPT,
              },
            ],
            state: {},
            tools: [],
            context: [],
            forwardedProps: {},
          }),
        },
      );
      const delegateBody = await delegateRes.text();
      console.log(
        `Python LangChain A2A delegation ${attempt} (${delegateRes.status}):`,
        delegateBody.slice(0, 300),
      );
      expect(delegateRes.status).toBe(200);
      expectDelegationSucceeded(
        delegateBody,
        `Python LangChain A2A delegation ${attempt}`,
      );
    }

    await chatStreamsReply(
      projectRoot,
      'local_dev_test.py_project:my-py-langchain-agent-chat',
      'The answer is 42',
      STARTUP_TIMEOUT_MS,
    );
    await stopLast();
  });

  it('Python LangChain HTTP Agent - JSONL streaming invoke', async () => {
    await startAndWait(
      'local_dev_test.py_project:my-py-langchain-http-agent-dev',
      ports.pyLangchainHttp,
    );

    const pingRes = await fetch(
      `http://127.0.0.1:${ports.pyLangchainHttp}/ping`,
    );
    expect(pingRes.status).toBe(200);

    const res = await fetch(
      `http://127.0.0.1:${ports.pyLangchainHttp}/invocations`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'What is 3 times 5?' }),
      },
    );
    const body = await res.text();
    const chunks = body
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    console.log(
      `Python LangChain HTTP streamed ${chunks.length} JSONL chunks:`,
      chunks.map((c) => c.content).join(''),
    );
    expect(res.status).toBe(200);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0]).toHaveProperty('content');

    // Session persistence, same reasoning as the Strands HTTP agent above, but
    // exercising the LangChain framework's own path: get_checkpointer()'s
    // AsyncSqliteSaver rather than Strands' FileSessionManager. Establish a
    // fact under a stable session id, fully restart the dev server, then ask
    // the agent to recall it on the same session id — the recall reply only
    // fires if the establish turn's content is still present in the request's
    // message history, so this can only pass if the checkpointer genuinely
    // reloaded state from disk rather than surviving in a live Python object.
    driveSessionPersistenceCheck(llmMock!);
    const langchainMemorySessionId = `py-langchain-session-memory-${'0'.repeat(10)}`;
    const langchainEstablishRes = await fetch(
      `http://127.0.0.1:${ports.pyLangchainHttp}/invocations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [AGENT_CORE_SESSION_ID_HEADER]: langchainMemorySessionId,
        },
        body: JSON.stringify({ prompt: SESSION_MEMORY_ESTABLISH_PROMPT }),
      },
    );
    expect(langchainEstablishRes.status).toBe(200);
    await langchainEstablishRes.text();

    await stopLast();
    await waitForPortFree(ports.pyLangchainHttp, STARTUP_TIMEOUT_MS);
    await startAndWait(
      'local_dev_test.py_project:my-py-langchain-http-agent-dev',
      ports.pyLangchainHttp,
    );

    const langchainRecallRes = await fetch(
      `http://127.0.0.1:${ports.pyLangchainHttp}/invocations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [AGENT_CORE_SESSION_ID_HEADER]: langchainMemorySessionId,
        },
        body: JSON.stringify({ prompt: SESSION_MEMORY_RECALL_PROMPT }),
      },
    );
    const langchainRecallBody = await langchainRecallRes.text();
    console.log(
      `Python LangChain HTTP session-persistence recall (${langchainRecallRes.status}):`,
      langchainRecallBody.slice(0, 300),
    );
    expect(langchainRecallRes.status).toBe(200);
    expect(langchainRecallBody).toContain(SESSION_MEMORY_MARKER);

    await chatStreamsReply(
      projectRoot,
      'local_dev_test.py_project:my-py-langchain-http-agent-chat',
      'The answer is 42',
      STARTUP_TIMEOUT_MS,
    );
    await stopLast();
  });

  it('Python LangChain A2A Agent - card + streaming message', async () => {
    await startAndWait(
      'local_dev_test.py_project:my-py-langchain-a2a-agent-dev',
      ports.pyLangchainA2a,
    );

    const cardRes = await fetch(
      `http://127.0.0.1:${ports.pyLangchainA2a}/.well-known/agent-card.json`,
    );
    const card = (await cardRes.json()) as AgentCard;
    expect(card.name).toBeDefined();

    const streamRes = await fetch(`http://127.0.0.1:${ports.pyLangchainA2a}/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: '1',
        method: 'message/stream',
        params: {
          message: {
            messageId: 'msg-1',
            role: 'user',
            parts: [{ kind: 'text', text: 'What is 3 times 5?' }],
          },
        },
      }),
    });
    const streamBody = await streamRes.text();
    console.log(
      `Python LangChain A2A stream (${streamRes.status}, ${streamBody.length} bytes):`,
      streamBody.slice(0, 200),
    );
    expect(streamRes.status).toBe(200);
    expect(streamBody).toContain('data:');

    await chatStreamsReply(
      projectRoot,
      'local_dev_test.py_project:my-py-langchain-a2a-agent-chat',
      'The answer is 42',
      STARTUP_TIMEOUT_MS,
    );
    await stopLast();
  });

  it('TS MCP Server - initialize handshake', async () => {
    await startAndWait('@local-dev-test/ts-project:my-mcp-dev', ports.tsMcp);

    const res = await fetch(`http://127.0.0.1:${ports.tsMcp}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'initialize',
        id: 1,
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    });
    const body = await res.text();
    console.log(`TS MCP initialize (${res.status}):`, body.slice(0, 200));
    expect(res.status).toBe(200);
    await stopLast();
  });

  it('Python MCP Server - initialize handshake', async () => {
    await startAndWait('local_dev_test.py_project:my-py-mcp-dev', ports.pyMcp);

    const res = await fetch(`http://127.0.0.1:${ports.pyMcp}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'initialize',
        id: 1,
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    });
    const body = await res.text();
    console.log(`Python MCP initialize (${res.status}):`, body.slice(0, 200));
    expect(res.status).toBe(200);
    await stopLast();
  });

  it('PostgreSQL RDB - Docker start + ready', async () => {
    await startAndWait('@local-dev-test/postgres-db:dev', ports.rdb);
    console.log(`Postgres listening on port ${ports.rdb}`);

    await runCLI(`run @local-dev-test/postgres-db:wait-for-db`, {
      cwd: projectRoot,
      env: { NX_DAEMON: 'true' },
    });
    console.log('Postgres ready for queries');
    await stopLast();
  });

  it('Python PostgreSQL RDB - Docker start + ready', async () => {
    await startAndWait(
      'local_dev_test.py_postgres_db:dev',
      ports.pyPostgresRdb,
    );
    console.log(`Python Postgres listening on port ${ports.pyPostgresRdb}`);

    await runCLI(`run local_dev_test.py_postgres_db:wait-for-db`, {
      cwd: projectRoot,
      env: { NX_DAEMON: 'true' },
    });
    console.log('Python Postgres ready for queries');
    await stopLast();
  });

  it('Python MySQL RDB - Docker start + ready', async () => {
    await startAndWait('local_dev_test.py_mysql_db:dev', ports.pyMysqlRdb);
    console.log(`Python MySQL listening on port ${ports.pyMysqlRdb}`);

    await runCLI(`run local_dev_test.py_mysql_db:wait-for-db`, {
      cwd: projectRoot,
      env: { NX_DAEMON: 'true' },
    });
    console.log('Python MySQL ready for queries');
    await stopLast();
  });

  it('Website integration - browser drives connected APIs + agents', async () => {
    // Starting the website's dev target cascades every connected backend (the
    // 3 APIs and the connected agents). Drive the website in a real browser
    // through the integration-test page, which invokes each one via the
    // website's vended clients — proving the full
    // runtime-config → client → backend path works.
    await startAndWait('@local-dev-test/website:dev', 4200);

    // Wait for the cascaded backends the page will reach.
    await waitForPort(ports.trpc, STARTUP_TIMEOUT_MS);
    await waitForPort(ports.fastApi, STARTUP_TIMEOUT_MS);
    await waitForPort(ports.smithy, STARTUP_TIMEOUT_MS);
    await waitForPort(ports.tsAgent, STARTUP_TIMEOUT_MS);
    await waitForPort(ports.tsAgui, STARTUP_TIMEOUT_MS);
    await waitForPort(ports.pyAgent, STARTUP_TIMEOUT_MS);
    await waitForPort(ports.pyAgui, STARTUP_TIMEOUT_MS);
    await waitForPort(ports.pyLangchainAgui, STARTUP_TIMEOUT_MS);
    await waitForPort(ports.pyLangchainHttp, STARTUP_TIMEOUT_MS);

    await runWebsiteIntegrationTest({
      baseUrl: 'http://127.0.0.1:4200',
      expectedApis: WEBSITE_APIS,
      expectedAgents: WEBSITE_AGENTS,
    });

    await stopLast();
  });
});

/**
 * The React website `emulate` target, driven end to end against AWS Emulator:
 * generate a website with Cognito authentication and a connected tRPC API, run
 * the target, and complete the sign-in the browser does — through the website's
 * own origin only, with the headers a browser sends.
 *
 * Nothing here touches AWS, which is the point of the target, so no deploy lane
 * can cover it instead. What it covers that a unit test cannot: that the
 * emulator still serves the OIDC and Cognito Identity operations the flow needs,
 * that the vended dev-server proxy brings them onto the website's own origin,
 * and that the pool the contributor seeds accepts the password it printed.
 *
 * It runs on **Linux only**: the emulator installs as a native package there and
 * runs in a container everywhere else, which this does not set up.
 *
 * The emulator version **floats** on `LTS/latest`. AWS republishes it several
 * times a day and serves no older build, so a pin went stale within hours. This
 * suite's own sign-in flow is what catches a release that breaks the target.
 */
const EMULATOR_MAJOR_VERSION = '1.';

/**
 * The key AWS signs emulator packages with, and its fingerprint as the AWS
 * Emulator user guide states it ("To verify the package before you install
 * it"). The key comes from the same host as the package, so the fingerprint is
 * what makes the check worth anything. If AWS rotates the key, this fails until
 * the fingerprint is updated from the guide.
 */
const EMULATOR_SIGNING_KEY_URL =
  'https://downloads.aws.com/keys/gpg/current.asc';
const EMULATOR_SIGNING_KEY_FINGERPRINT =
  '98BCF336A3BE53B734E967C52E5BF49BD940F624';

// Not the emulator's default 9297, so a developer's own emulator is neither
// used by this suite nor disturbed by it.
const EMULATOR_PORT = 9397;
const EMULATE_WEBSITE_PORT = 4200;
const EMULATE_API_PORT = 2022;

/** The sign-in line the website's emulator contributor prints. */
const SEEDED_SIGN_IN = /sign in at (\S+) as (\S+) with password (.+)$/m;

/** Every such line, one per process that ran the contributor. */
const SEEDED_SIGN_IN_ALL = /sign in at (\S+) as (\S+) with password (.+)$/gm;

/** The runtime config the contributor writes for the browser to read. */
interface EmulatedCognitoProps {
  region: string;
  userPoolId: string;
  userPoolWebClientId: string;
  identityPoolId: string;
  authority: string;
  identityEndpoint: string;
}

/**
 * Downloads, verifies and unpacks the current `LTS/latest` emulator RPM.
 * `rpm2cpio` needs no root, where installing the package would — and a CI
 * runner should not be left with it installed.
 *
 * Only `LTS/latest` can be downloaded: every versioned path under it answers
 * 403 (checked for both architectures on 2026-12-11). It is fetched fresh on
 * every run so the suite always tests the build a developer would get, and its
 * version and sha256 are logged on one line so a failing run names the build.
 * Nothing in it runs before its AWS signature checks out. The major-version
 * check only catches a signed download that is not the emulator.
 */
async function installEmulator(): Promise<string> {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  // Beside the test workspace rather than inside it, which `beforeAll` deletes.
  const dir = `${tmpProjPath()}/.aws-emulator`;
  const binary = `${dir}/opt/aws-emulator/bin/aws-emulator`;

  for (const [tool, install] of [
    ['curl', 'curl'],
    ['rpm2cpio', 'rpm'],
    ['cpio', 'cpio'],
    ['gpg', 'gnupg'],
  ]) {
    try {
      execSync(`command -v ${tool}`, { stdio: 'ignore' });
    } catch {
      throw new Error(
        `The website-emulate suite unpacks the AWS Emulator RPM, which needs ${tool}. Install the ${install} package on the runner, or run this suite on a host that has it.`,
      );
    }
  }

  rmSync(dir, { force: true, recursive: true });
  ensureDirSync(dir);
  const url = `https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/latest/aws-emulator-${arch}.rpm`;
  const rpm = `${dir}/aws-emulator.rpm`;
  const signer = downloadSignedEmulator(dir, rpm, url);

  const digest = createHash('sha256');
  await pipeline(createReadStream(rpm), digest);
  const sha256 = digest.digest('hex');

  execSync('rpm2cpio aws-emulator.rpm | cpio -idm', {
    cwd: dir,
    stdio: 'inherit',
  });
  rmSync(rpm, { force: true });
  if (!existsSync(binary)) {
    throw new Error(`The emulator RPM unpacked without ${binary}`);
  }
  // `--version` prints `Version: 1.0.1234`, then the release date and commit.
  const reported = execSync(`'${binary}' --version`, {
    encoding: 'utf-8',
  });
  const version = /^Version: (\S+)$/m.exec(reported)?.[1] ?? 'unknown';
  console.log(
    `AWS Emulator ${version} ${arch} sha256 ${sha256} signed by ${signer} from ${url}`,
  );
  if (!version.startsWith(EMULATOR_MAJOR_VERSION)) {
    throw new Error(
      `${url} installed "${reported.trim()}", not an AWS Emulator ${EMULATOR_MAJOR_VERSION}x release.`,
    );
  }
  return binary;
}

/**
 * Downloads `url` to `rpm` and checks its signature, fetching both a second
 * time before failing: `LTS/latest` can be republished between the RPM and
 * `.sig` downloads, which reads exactly like a bad signature. Returns the
 * fingerprint of the key that signed it.
 */
function downloadSignedEmulator(dir: string, rpm: string, url: string): string {
  try {
    download(url, rpm, 'the AWS Emulator RPM');
    return verifyEmulatorSignature(dir, rpm, url);
  } catch (first) {
    console.warn(
      `Downloading the AWS Emulator and its signature again, once: ${(first as Error).message}`,
    );
  }
  try {
    download(url, rpm, 'the AWS Emulator RPM');
    return verifyEmulatorSignature(dir, rpm, url);
  } catch (e) {
    throw new Error(
      `${(e as Error).message}\nThis failed on two fresh downloads of both the RPM and its signature, so it is not ${url} being republished between them.`,
    );
  }
}

function download(from: string, to: string, what: string): void {
  try {
    execFileSync('curl', ['-fsSLo', to, from], { stdio: 'inherit' });
  } catch {
    throw new Error(
      `Could not download ${what} from ${from} (curl's reason is above).`,
    );
  }
}

/** gpg's per-signature status lines that mean "do not trust this file". */
const REJECTED_SIGNATURE =
  /^\[GNUPG:\] (EXPKEYSIG|REVKEYSIG|EXPSIG|BADSIG|ERRSIG) /m;

/**
 * Checks `rpm` against the detached signature AWS publishes beside it
 * (`<url>.sig`), the way the AWS Emulator user guide does, and returns the
 * signer's fingerprint. It throws unless gpg reports a good signature by the
 * key with the documented fingerprint. A signature by that key after it expired
 * or was revoked fails too, though gpg itself exits 0 for those. The key goes
 * into a keyring of its own, so the runner's keyring is not touched.
 */
function verifyEmulatorSignature(
  dir: string,
  rpm: string,
  url: string,
): string {
  const sig = `${rpm}.sig`;
  const key = `${dir}/aws-publishing.asc`;
  const gnupgHome = `${dir}/gnupg`;
  const env = { ...process.env, GNUPGHOME: gnupgHome };
  const output = (e: unknown) => {
    const { stdout, stderr } = e as { stdout?: string; stderr?: string };
    return `${stdout ?? ''}${stderr ?? ''}`;
  };
  try {
    download(`${url}.sig`, sig, 'its signature');
    download(EMULATOR_SIGNING_KEY_URL, key, 'the AWS signing key');
    mkdirSync(gnupgHome, { recursive: true, mode: 0o700 });
    try {
      execFileSync('gpg', ['--batch', '--quiet', '--import', key], {
        env,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      throw new Error(
        `Could not import the AWS signing key from ${EMULATOR_SIGNING_KEY_URL}:\n${output(e)}`,
      );
    }

    let status: string;
    try {
      status = execFileSync(
        'gpg',
        ['--batch', '--status-fd', '1', '--verify', sig, rpm],
        { env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (e) {
      throw new Error(
        `${url} failed its signature check against ${url}.sig:\n${output(e)}`,
      );
    }
    const rejected = REJECTED_SIGNATURE.exec(status)?.[1];
    if (rejected || !/^\[GNUPG:\] GOODSIG /m.test(status)) {
      throw new Error(
        `${url} has no good signature in ${url}.sig (${rejected ?? 'no GOODSIG'}; EXPKEYSIG and REVKEYSIG mean the key expired or was revoked):\n${status}`,
      );
    }
    // `VALIDSIG <signing key> ... <primary key>`, one per signature. The
    // primary key is the one the guide names, which also covers a signature
    // made by one of its subkeys.
    const signers = [
      ...status.matchAll(/^\[GNUPG:\] VALIDSIG \S+ .* (\S+)$/gm),
    ].map((m) => m[1]);
    const signer = signers.find((s) => s === EMULATOR_SIGNING_KEY_FINGERPRINT);
    if (!signer) {
      throw new Error(
        `${url} is signed by ${signers.join(', ') || 'no valid key'}, not the AWS key ${EMULATOR_SIGNING_KEY_FINGERPRINT}:\n${status}`,
      );
    }
    return signer;
  } finally {
    try {
      // `gpg --import` starts an agent on this keyring. Stop it before the
      // keyring goes.
      execFileSync('gpgconf', ['--kill', 'all'], { env, stdio: 'ignore' });
    } catch {
      // No agent was started, or gpgconf is not installed.
    }
    rmSync(sig, { force: true });
    rmSync(key, { force: true });
    rmSync(gnupgHome, { force: true, recursive: true });
  }
}

/** A PKCE verifier and its S256 challenge, as oidc-client-ts generates them. */
function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return {
    verifier,
    challenge: createHash('sha256').update(verifier).digest('base64url'),
  };
}

/**
 * Fetch without following redirects, carrying the cookie jar and the headers a
 * browser sends from the website's own page. The emulator refuses a request
 * that looks cross-site, so these headers are what the proxy has to strip for
 * the flow to work at all — sending them here is the test.
 */
function browserFetch(
  url: string,
  jar: string[],
  init: RequestInit & { crossSite?: boolean } = {},
): Promise<Response> {
  const origin = `http://127.0.0.1:${EMULATE_WEBSITE_PORT}`;
  const { crossSite, headers, ...rest } = init;
  return fetch(url, {
    ...rest,
    redirect: 'manual',
    headers: {
      Origin: origin,
      Referer: `${origin}/`,
      'Sec-Fetch-Site': crossSite ? 'cross-site' : 'same-origin',
      ...(jar.length > 0 ? { Cookie: jar.join('; ') } : {}),
      ...(headers as Record<string, string>),
    },
  });
}

/** Remembers the session cookie the emulator's sign-in sets. */
function collectCookies(response: Response, jar: string[]): void {
  for (const cookie of response.headers.getSetCookie?.() ?? []) {
    const pair = cookie.split(';')[0];
    if (pair.includes('=')) jar.push(pair);
  }
}

describe('smoke test - website-emulate', { timeout: 30 * 60 * 1000 }, () => {
  const pkgMgr = 'pnpm';
  const targetDir = `${tmpProjPath()}/website-emulate-${pkgMgr}`;
  const runningProcesses: ChildProcess[] = [];
  let emulator: ChildProcess | undefined;
  let projectRoot: string;

  // The emulator is a native Linux package; everywhere else it runs in a
  // container, which this suite does not set up.
  const itOnLinux = process.platform === 'linux' ? it : it.skip;

  beforeAll(async () => {
    if (process.platform !== 'linux') return;

    // Before the workspace, so a runner without the unpacking tools or a
    // download that is not the emulator fails here with something to act on.
    const binary = await installEmulator();

    if (existsSync(targetDir))
      rmSync(targetDir, { force: true, recursive: true });
    ensureDirSync(targetDir);

    emulator = spawn(
      binary,
      [
        '--telemetry',
        'off',
        '--bind',
        '127.0.0.1',
        '--port',
        String(EMULATOR_PORT),
        '--idle-timeout',
        '1800',
      ],
      { detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    emulator.stdout?.on('data', (d: Buffer) =>
      process.stdout.write(`[emulator] ${d}`),
    );
    emulator.stderr?.on('data', (d: Buffer) =>
      process.stderr.write(`[emulator] ${d}`),
    );
    await waitForPort(EMULATOR_PORT, STARTUP_TIMEOUT_MS);

    projectRoot = await createTestWorkspace(
      pkgMgr,
      targetDir,
      'website-emulate-test',
      'cdk',
    );
    const opts = {
      cwd: projectRoot,
      env: { NX_DAEMON: 'false', NODE_OPTIONS: '--max-old-space-size=8192' },
    };

    await runCLI(
      `generate @aws/nx-plugin:ts#api --name=my-api --auth=iam --no-interactive`,
      opts,
    );
    await runCLI(
      `generate @aws/nx-plugin:ts#website --name=website --no-interactive`,
      opts,
    );
    // The contributor that seeds the pool comes with auth, so without this the
    // target runs the dev server against the emulator and seeds nothing.
    await runCLI(
      `generate @aws/nx-plugin:ts#website#auth --project=website --cognitoDomain=website-emulate --no-interactive`,
      opts,
    );
    await runCLI(
      `generate @aws/nx-plugin:connection --sourceProject=website --targetProject=my-api --no-interactive`,
      opts,
    );
  });

  afterAll(async () => {
    await Promise.all(runningProcesses.map(killProcess));
    runningProcesses.length = 0;
    // Nothing else is attached to this emulator, and it holds no state worth
    // keeping, so unlike the `emulate` target this suite does stop it.
    if (emulator) await killProcess(emulator);
  });

  itOnLinux(
    'React website - sign in against the emulated pool and take identity-pool credentials',
    async () => {
      // One target starts both: the website's `emulate` depends on the API's.
      const child = startServer(
        projectRoot,
        '@website-emulate-test/website:emulate',
        {
          AWS_EMULATOR_PORT: String(EMULATOR_PORT),
        },
      );
      runningProcesses.push(child);

      let output = '';
      child.stdout?.on('data', (d: Buffer) => {
        output += stripVTControlCharacters(d.toString());
      });

      await waitForPort(EMULATE_API_PORT, STARTUP_TIMEOUT_MS);
      await waitForPort(EMULATE_WEBSITE_PORT, STARTUP_TIMEOUT_MS);

      const origin = `http://127.0.0.1:${EMULATE_WEBSITE_PORT}`;

      // 0. The contributor wrote the website's runtime config, because the
      //    browser cannot read AppConfig where every other namespace goes.
      const config = (await waitForJson(
        `${origin}/runtime-config.json`,
        (body) => !!body?.cognitoProps?.authority,
      )) as { cognitoProps: EmulatedCognitoProps };
      const cognito = config.cognitoProps;
      expect(cognito.authority).toBe(`${origin}/__emu/${cognito.userPoolId}`);
      expect(cognito.identityEndpoint).toBe(`${origin}/__emu`);

      // The password is printed and written nowhere, so this is also how a
      // developer gets it.
      const printed = SEEDED_SIGN_IN.exec(output);
      expect(
        printed,
        `no seeded sign-in line in:\n${output.slice(-3000)}`,
      ).toBeTruthy();
      const [, printedOrigin, username, password] = printed!;
      expect(printedOrigin).toBe(origin);

      // The contributor runs in both processes — the website's target and the
      // API's — and each prints what it settled on. One pool and one password
      // across the two is what the lock they take exists for; two of either
      // means they raced, and the call for credentials below would fail.
      const seededPools = new Set(
        [...output.matchAll(/seeded User Pool (\S+),/g)].map(([, id]) => id),
      );
      const seededPasswords = new Set(
        [...output.matchAll(SEEDED_SIGN_IN_ALL)].map(
          ([, , , secret]) => secret,
        ),
      );
      expect([...seededPools]).toEqual([cognito.userPoolId]);
      expect([...seededPasswords]).toEqual([password]);

      const jar: string[] = [];

      // 1. Discovery, which the proxy rewrites onto this origin. Up to 1.0.1241
      //    the emulator's issuer named the AWS host, which the proxy leaves
      //    alone; from 1.0.1245 it names the address the emulator is served
      //    at, which the proxy rewrites like every other mention of it.
      //    oidc-client-ts does not compare the issuer with the id_token's
      //    `iss`, so sign-in works either way; step 5 pins that `iss`
      //    separately, because the two do not always name the same host.
      const awsIssuer = `https://cognito-idp.${cognito.region}.amazonaws.com/${cognito.userPoolId}`;
      const emulatorIssuer = `https://127.0.0.1:${EMULATOR_PORT}/${cognito.userPoolId}`;
      const discovery = (await (
        await browserFetch(
          `${cognito.authority}/.well-known/openid-configuration`,
          jar,
        )
      ).json()) as Record<string, string>;
      expect(discovery.authorization_endpoint).toBe(
        `${origin}/__emu/oauth2/authorize`,
      );
      expect(discovery.token_endpoint).toBe(`${origin}/__emu/oauth2/token`);
      expect([awsIssuer, cognito.authority]).toContain(discovery.issuer);

      // 2. The signing keys, through the proxy too.
      const jwks = (await (
        await browserFetch(discovery.jwks_uri, jar)
      ).json()) as {
        keys: { alg: string }[];
      };
      expect(jwks.keys.length).toBeGreaterThan(0);

      // 3. The sign-in redirect, as a top-level navigation. A browser sends
      //    `Sec-Fetch-Site: cross-site` on it and the emulator refuses that,
      //    so this step failing means the proxy stopped stripping it.
      const { verifier, challenge } = pkce();
      const authorize = new URL(discovery.authorization_endpoint);
      authorize.search = new URLSearchParams({
        client_id: cognito.userPoolWebClientId,
        response_type: 'code',
        scope: 'email openid profile',
        redirect_uri: origin,
        state: 'e2e',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString();
      const redirect = await browserFetch(authorize.href, jar, {
        crossSite: true,
      });
      expect(redirect.status).toBe(302);
      const loginUrl = redirect.headers.get('location')!;
      expect(loginUrl.startsWith(`${origin}/__emu/`)).toBe(true);
      collectCookies(redirect, jar);

      // 4. The sign-in page, and the form post the emulator's own HTML would
      //    have aimed at its own origin had the proxy not rewritten it.
      const loginPage = await browserFetch(loginUrl, jar);
      const form = await loginPage.text();
      collectCookies(loginPage, jar);
      expect(form).toContain('id="username"');
      const formElement = /<form\b[\s\S]*?<\/form>/.exec(form)?.[0] ?? '';
      expect(formElement, 'the sign-in page served no form').toBeTruthy();
      const action = /action="([^"]+)"/.exec(formElement)?.[1];
      expect(action?.startsWith(`${origin}/__emu/`)).toBe(true);

      // What a browser submits: every named `<input>` inside the form, with
      // the credentials typed into the two it leaves empty. The page carries
      // no script, so this is the whole of it. From 1.0.1358 one of them is a
      // hidden single-use `_csrf` token, and a post without it answers 200 and
      // re-renders the form reading "This sign-in form has expired"; pages
      // before it carried no hidden control, so taking them from the page
      // rather than naming them keeps either working.
      const fields = new URLSearchParams();
      for (const [input] of formElement.matchAll(/<input\b[^>]*>/g)) {
        const name = /\bname="([^"]*)"/.exec(input)?.[1];
        const type = /\btype="([^"]*)"/.exec(input)?.[1];
        // A browser posts a checkbox or a radio only when it is checked.
        const unchecked =
          (type === 'checkbox' || type === 'radio') &&
          !/\schecked(?=[\s=>/])/.test(input);
        if (name && !unchecked) {
          const value = /\bvalue="([^"]*)"/.exec(input)?.[1] ?? '';
          fields.set(name, value.replaceAll('&amp;', '&'));
        }
      }
      // Catches a parse that found neither credential control. One that missed
      // only a hidden control gets past this and fails on the status below,
      // whose message names the fields that were posted.
      expect([...fields.keys()]).toEqual(
        expect.arrayContaining(['username', 'password']),
      );
      fields.set('username', username);
      fields.set('password', password);

      const submitted = await browserFetch(
        action!.replaceAll('&amp;', '&'),
        jar,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: fields.toString(),
        },
      );
      // Anything but a redirect re-renders the page with the reason in it, so
      // say what was posted and quote that reason: a control this missed reads
      // "This sign-in form has expired", a credential the pool rejected
      // "Incorrect username or password".
      const rejection = (await submitted.text())
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);
      expect(
        submitted.status,
        `posting ${[...fields.keys()].join(', ')} answered: ${rejection}`,
      ).toBe(302);
      collectCookies(submitted, jar);
      const code = new URL(
        submitted.headers.get('location')!,
        origin,
      ).searchParams.get('code');
      expect(code, 'sign-in returned no authorization code').toBeTruthy();

      // 5. The code exchange, with PKCE, as the OIDC client does it.
      const tokenResponse = await browserFetch(discovery.token_endpoint, jar, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: cognito.userPoolWebClientId,
          code: code!,
          redirect_uri: origin,
          code_verifier: verifier,
        }).toString(),
      });
      expect(tokenResponse.status).toBe(200);
      const tokens = (await tokenResponse.json()) as { id_token: string };
      expect(tokens.id_token).toBeTruthy();
      const claims = JSON.parse(
        Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString(
          'utf-8',
        ),
      ) as { iss: string };
      // The id_token is signed, so the proxy cannot rewrite its `iss`: it names
      // the issuer as the emulator announced it, either the AWS host or the
      // emulator's own address. It need not agree with the discovery document's
      // `issuer`, which step 1 pins on its own — 1.0.1332 serves the AWS host
      // here and the emulator's address there, where 1.0.1245 to 1.0.1325
      // served the emulator's address in both. oidc-client-ts 3.5.0 compares
      // neither, so sign-in works whichever pairing a release serves; both
      // assertions name this pool, so a wrong pool still fails.
      expect([awsIssuer, emulatorIssuer]).toContain(claims.iss);

      // 6. The two calls useSigV4 makes for credentials, through the proxy.
      //    An identity pool with no roles attached refuses the second, so
      //    reaching credentials proves the contributor wired the role up to
      //    the pool it chose.
      const identity = (operation: string, payload: unknown) =>
        browserFetch(`${cognito.identityEndpoint}/`, jar, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-amz-json-1.1',
            'X-Amz-Target': `AWSCognitoIdentityService.${operation}`,
          },
          body: JSON.stringify(payload),
        });
      const logins = {
        [`cognito-idp.${cognito.region}.amazonaws.com/${cognito.userPoolId}`]:
          tokens.id_token,
      };
      const getId = await identity('GetId', {
        IdentityPoolId: cognito.identityPoolId,
        Logins: logins,
      });
      expect(getId.status).toBe(200);
      const { IdentityId } = (await getId.json()) as { IdentityId: string };
      expect(IdentityId).toBeTruthy();

      const forCredentials = await identity('GetCredentialsForIdentity', {
        IdentityId,
        Logins: logins,
      });
      expect(forCredentials.status).toBe(200);
      const credentials = (await forCredentials.json()) as {
        Credentials: {
          AccessKeyId: string;
          SecretKey: string;
          SessionToken: string;
        };
      };
      expect(credentials.Credentials.AccessKeyId).toBeTruthy();
      expect(credentials.Credentials.SessionToken).toBeTruthy();

      // The local tRPC server verifies no signature, so signing the call
      // would prove nothing the credentials above do not. That it answers is
      // what matters: the API's own emulate target started with the website's.
      const input = encodeURIComponent(JSON.stringify({ message: 'hello' }));
      const api = await fetch(
        `http://127.0.0.1:${EMULATE_API_PORT}/echo?input=${input}`,
      );
      const body = (await api.json()) as {
        result: { data: { message: string } };
      };
      expect(body.result.data.message).toBe('hello');

      // 7. Sign-out, which the proxy answers itself because the emulator's own
      //    /logout returns 500, and which must not send the browser off this
      //    origin.
      const signedOut = await browserFetch(
        `${discovery.end_session_endpoint}?client_id=${cognito.userPoolWebClientId}&logout_uri=${encodeURIComponent(origin)}`,
        jar,
      );
      expect(signedOut.status).toBe(302);
      // A path, so the browser stays on the loopback spelling it opened.
      expect(signedOut.headers.get('location')).toBe('/');

      const offOrigin = await browserFetch(
        `${discovery.end_session_endpoint}?logout_uri=${encodeURIComponent('https://example.com/')}`,
        jar,
      );
      expect(offOrigin.headers.get('location')).toBe('/');
    },
  );
});
