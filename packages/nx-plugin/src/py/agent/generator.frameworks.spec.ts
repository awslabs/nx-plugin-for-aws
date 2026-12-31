/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { parse, stringify } from '@iarna/toml';
import { addProjectConfiguration, getProjects, type Tree } from '@nx/devkit';
import { matchGritQL } from '../../utils/ast.js';
import type { UVPyprojectToml } from '../../utils/nxlv-python.js';
import { createTreeUsingTsSolutionSetup } from '../../utils/test.js';
import { pyProjectGenerator } from '../project/generator.js';
import { pyAgentGenerator } from './generator.js';

describe('py#agent generator', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();

    // Create an existing Python project
    addProjectConfiguration(tree, 'test-project', {
      root: 'apps/test-project',
      sourceRoot: 'apps/test-project/proj_test_project',
      targets: {
        build: {
          executor: '@nxlv/python:build',
          options: {
            outputPath: 'dist/apps/test-project',
          },
        },
      },
    });

    // Create pyproject.toml for the project
    tree.write(
      'apps/test-project/pyproject.toml',
      `[project]
name = "proj.test_project"
version = "0.1.0"
dependencies = []

[dependency-groups]
dev = []

[tool.uv]
dev-dependencies = []
`,
    );
  });

  it('should generate AG-UI agent with protocol option', async () => {
    await pyAgentGenerator(tree, {
      project: 'test-project',
      protocol: 'ag-ui',
      infra: 'none',
      iac: 'cdk',
    });

    // Check that AG-UI-specific main.py was generated
    const mainContent = tree.read(
      'apps/test-project/proj_test_project/agent/main.py',
      'utf-8',
    );
    expect(mainContent).toContain('ag_ui_strands');
    expect(mainContent).toContain('StrandsAgent');
    // The agent is built by the first request that needs it (see the dedicated
    // test below), and the `lifespan` handler only closes its context on
    // shutdown.
    expect(mainContent).toContain('async def lifespan(app: FastAPI)');
    expect(mainContent).toContain('_agent_stack.close()');

    // AG-UI builds a fresh Agent per thread_id and copies the template Agent's
    // kwargs, but skips `hooks` (Strands only keeps the built HookRegistry), so
    // the hooks must be handed to the adapter as well or model/tool failures go
    // unreported for every served request.
    const aguiAgentContent = tree.read(
      'apps/test-project/proj_test_project/agent/agent.py',
      'utf-8',
    );
    expect(aguiAgentContent).toContain(
      'AGENT_HOOKS: list[HookProvider | HookCallback] = [log_model_errors, log_tool_errors]',
    );
    expect(aguiAgentContent).toContain('hooks=AGENT_HOOKS,');
    expect(mainContent).toContain('from .agent import AGENT_HOOKS, get_agent');
    expect(mainContent).toContain('hooks=AGENT_HOOKS,');
    // The time comes from a current_time tool on the template Agent, so the
    // adapter needs no plugins.
    expect(aguiAgentContent).toContain('def current_time() -> str:');
    expect(aguiAgentContent).toContain('tools=[subtract, current_time],');
    expect(mainContent).not.toContain('plugins=');

    // AG-UI must bind the inbound AgentCore session ID into the ContextVar
    // so downstream MCP / A2A connection clients forward it on outbound
    // calls. (AG-UI handles its own per-thread conversation isolation, so
    // we don't wrap the agent in `with_session_id` here — only the
    // downstream forwarding path matters.) The binding middleware itself
    // lives in a shared module rather than being defined inline.
    expect(mainContent).toContain('session_id_context');
    expect(mainContent).toContain(
      'from .middleware.session_id_middleware import SESSION_ID_HEADER, SessionIdMiddleware',
    );
    const middlewareContent = tree.read(
      'apps/test-project/proj_test_project/agent/middleware/session_id_middleware.py',
      'utf-8',
    );
    expect(middlewareContent).toContain(
      'x-amzn-bedrock-agentcore-runtime-session-id',
    );

    // AG-UI should not generate init.py (HTTP-only)
    expect(
      tree.exists('apps/test-project/proj_test_project/agent/init.py'),
    ).toBeFalsy();

    // Check serve command uses fastapi dev on port 8081+ (not 9000)
    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    const serveCmd = projectConfig.targets['agent-serve'].options.commands[0];
    expect(serveCmd).toContain('uv run fastapi dev');
    expect(serveCmd).toMatch(/--port 808\d/);
  });

  // Bedrock AgentCore starts the runtime process while it creates the runtime,
  // before the `agentcore` runtime-config namespace holding the runtime ARNs is
  // deployed. `get_agent` reads that namespace through every connected MCP,
  // gateway or A2A client, so building the agent at startup exits the process
  // and fails runtime CREATE.
  it('should build the strands AG-UI agent on the first request, not at startup', async () => {
    await pyAgentGenerator(tree, {
      project: 'test-project',
      protocol: 'ag-ui',
      infra: 'none',
      iac: 'cdk',
    });
    const mainContent =
      tree.read('apps/test-project/proj_test_project/agent/main.py', 'utf-8') ??
      '';

    // The agent's context manager is entered by the first caller of
    // `get_agui_agent` and handed to a process-lifetime ExitStack, so a
    // connected MCP client outlives the request that built it.
    expect(mainContent).toContain('_agent_stack = ExitStack()');
    expect(mainContent).toContain('_agui_agent: StrandsAgent | None = None');
    expect(mainContent).toContain('def get_agui_agent() -> StrandsAgent:');
    expect(mainContent).toContain('agent = stack.enter_context(get_agent())');

    // The context moves to that stack only once the agent is built, so a
    // constructor that raises unwinds it rather than leaking one MCP client
    // connection per retry.
    expect(mainContent).toContain('with ExitStack() as stack:');
    expect(mainContent).toContain('_agent_stack.push(stack.pop_all())');

    // Only a successful build is cached (the assignment follows the build), so
    // a build that raises is retried by the next request.
    expect(mainContent).toContain('if _agui_agent is not None:');
    expect(mainContent).toContain('return _agui_agent');

    // Nothing builds the agent at startup: the lifespan handler only closes
    // the stack on shutdown, and no module-scope statement calls either
    // accessor.
    expect(mainContent).not.toContain('with get_agent() as agent:');
    expect(mainContent).not.toContain('app.state.agui_agent');
    expect(mainContent).toContain(
      'async def lifespan(app: FastAPI):\n    yield\n    _agent_stack.close()',
    );
    expect(mainContent).not.toMatch(/^get_agui_agent\(/m);
    expect(mainContent).not.toMatch(/^\s*app\.state\./m);

    // A build failure is reported as an AG-UI RUN_ERROR event, resolved before
    // the streaming response starts rather than part-way through it, and
    // logged: the except sits outside the handler, so uvicorn never sees the
    // exception and without this the failure reaches only the AG-UI client.
    expect(mainContent).toContain('agui_agent = get_agui_agent()');
    expect(mainContent).toContain('code="AGENT_ERROR"');
    expect(mainContent).toContain(
      'logging.exception("Failed to build the agent")',
    );
    expect(mainContent).toContain('async for event in agui_agent.run(');
  });

  // Text assertions cannot say where a call sits, so a reordering that put the
  // build back on the import path while keeping those strings would pass. This
  // pins reachability through the Python parser instead: each builder has
  // exactly one call site in the file, and that site is inside the function
  // named here.
  it('should reach the strands AG-UI agent build only from the request handler', async () => {
    await pyAgentGenerator(tree, {
      project: 'test-project',
      protocol: 'ag-ui',
      infra: 'none',
      iac: 'cdk',
    });
    const main = 'apps/test-project/proj_test_project/agent/main.py';
    const mainContent = tree.read(main, 'utf-8') ?? '';

    const callsFrom = (enclosing: string, call: string) =>
      matchGritQL(
        tree,
        main,
        `language python\nfunction_definition(name=$pyName, body=$pyBody) where { $pyName <: \`${enclosing}\`, $pyBody <: contains \`${call}\` }`,
      );

    // The two positive cases also prove the pattern matches at all, which a
    // negative assertion on a malformed pattern could not.
    await expect(callsFrom('invocations', 'get_agui_agent()')).resolves.toBe(
      true,
    );
    await expect(callsFrom('get_agui_agent', 'get_agent()')).resolves.toBe(
      true,
    );

    // Neither builder is reached from the lifespan handler, the only function
    // the app runs while it starts.
    await expect(callsFrom('lifespan', 'get_agui_agent()')).resolves.toBe(
      false,
    );
    await expect(callsFrom('lifespan', 'get_agent()')).resolves.toBe(false);

    // One call site each, so those are the only ones: nothing at module scope,
    // in another handler or in a decorator argument builds the agent. The
    // lookbehind excludes each function's own `def` line.
    const callSites = (name: string) =>
      (mainContent.match(new RegExp(`(?<!def )\\b${name}\\(\\)`, 'g')) ?? [])
        .length;
    expect(callSites('get_agui_agent')).toBe(1);
    expect(callSites('get_agent')).toBe(1);
  });

  it('should include protocol in component metadata for AG-UI', async () => {
    await pyAgentGenerator(tree, {
      project: 'test-project',
      protocol: 'ag-ui',
      infra: 'none',
      iac: 'cdk',
    });

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );

    expect(projectConfig.metadata.components[0].protocol).toBe('ag-ui');
  });

  it('should pass HTTP protocol to CDK infrastructure for AG-UI agents', async () => {
    await pyAgentGenerator(tree, {
      project: 'test-project',
      protocol: 'ag-ui',
      infra: 'agentcore',
      iac: 'cdk',
    });

    // AG-UI uses HTTP as the AgentCore protocol type (AG-UI is HTTP-based with SSE)
    const agentConstruct = tree.read(
      'packages/common/constructs/src/app/agents/test-project-agent/test-project-agent.ts',
      'utf-8',
    );
    expect(agentConstruct).toContain('ProtocolType.HTTP');
    expect(agentConstruct).not.toContain('bedrock-agentcore:GetAgentCard');
  });

  it('should add ag-ui dependencies for AG-UI protocol', async () => {
    await pyAgentGenerator(tree, {
      project: 'test-project',
      protocol: 'ag-ui',
      infra: 'none',
      iac: 'cdk',
    });

    const pyProjectToml = tree.read(
      'apps/test-project/pyproject.toml',
      'utf-8',
    );
    expect(pyProjectToml).toContain('ag-ui-protocol');
    expect(pyProjectToml).toContain('ag-ui-strands');
    expect(pyProjectToml).toContain('strands-agents');
  });

  it('should generate HTTP chat CLI with OpenAPI client gen and wire up the chat target', async () => {
    await pyAgentGenerator(tree, {
      project: 'test-project',
      infra: 'none',
      iac: 'cdk',
    });

    // The HTTP chat CLI script uses the generated type-safe client
    const chatScriptPath = 'apps/test-project/scripts/agent/chat.ts';
    expect(tree.exists(chatScriptPath)).toBeTruthy();
    const chatScript = tree.read(chatScriptPath, 'utf-8');
    expect(chatScript).toContain("from 'agent-chat-cli'");
    expect(chatScript).toContain('chatLoop');
    expect(chatScript).toContain('./generated/client.gen');

    // The OpenAPI spec generator script is emitted into the agent project
    expect(
      tree.exists('apps/test-project/scripts/agent_openapi.py'),
    ).toBeTruthy();

    // Chat target chains: generate-client -> openapi, and also waits for dev
    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    expect(projectConfig.targets['agent-openapi']).toBeDefined();
    expect(
      projectConfig.targets['agent-openapi'].options.commands[0],
    ).toContain('scripts/agent_openapi.py');
    // The spec serialises models a dependency may own, and this target has no
    // `dependsOn` for `default`'s transitive `dependentTasksOutputFiles` to
    // resolve against — so `^production` is the only edge to the dependency, and
    // without it a dependency's model change serves a stale spec.
    expect(projectConfig.targets['agent-openapi'].inputs).toEqual([
      'production',
      '^production',
    ]);

    expect(projectConfig.targets['agent-generate-client']).toBeDefined();
    expect(projectConfig.targets['agent-generate-client'].executor).toBe(
      '@aws/nx-plugin:open-api-codegen',
    );
    expect(
      projectConfig.targets['agent-generate-client'].options.generator,
    ).toBe('ts-client');
    expect(projectConfig.targets['agent-generate-client'].dependsOn).toEqual([
      'agent-openapi',
    ]);

    const chatTarget = projectConfig.targets['agent-chat'];
    expect(chatTarget).toBeDefined();
    expect(chatTarget.options.commands[0]).toBe('tsx ./scripts/agent/chat.ts');
    // HTTP chat builds the generated client first, but runs standalone — no
    // dev dependency.
    expect(chatTarget.dependsOn).toEqual(['agent-generate-client']);

    // Generated client dir should be gitignored
    const gitignore = tree.read('apps/test-project/.gitignore', 'utf-8');
    expect(gitignore).toContain('scripts/agent/generated/');

    const rootPackageJson = JSON.parse(tree.read('package.json', 'utf-8'));
    expect(rootPackageJson.devDependencies['tsx']).toBeDefined();
    expect(rootPackageJson.devDependencies['agent-chat-cli']).toBeDefined();
  });

  it('should vend a standalone chat script for A2A', async () => {
    await pyAgentGenerator(tree, {
      project: 'test-project',
      protocol: 'a2a',
      infra: 'none',
      iac: 'cdk',
    });

    const chatScriptPath = 'apps/test-project/scripts/agent/chat.ts';
    expect(tree.exists(chatScriptPath)).toBeTruthy();
    const chatScript = tree.read(chatScriptPath, 'utf-8');
    expect(chatScript).toContain('A2AChatAdapter');
    expect(chatScript).toContain('resolveRemoteAgent');
    // No openapi/generate-client targets for A2A
    expect(
      tree.exists('apps/test-project/scripts/agent_openapi.py'),
    ).toBeFalsy();

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    expect(projectConfig.targets['agent-openapi']).toBeUndefined();
    expect(projectConfig.targets['agent-generate-client']).toBeUndefined();

    const chatTarget = projectConfig.targets['agent-chat'];
    expect(chatTarget).toBeDefined();
    expect(chatTarget.options.commands[0]).toBe('tsx ./scripts/agent/chat.ts');
    expect(chatTarget.options.env.URL).toMatch(/^http:\/\/localhost:\d+$/);
    expect(chatTarget.dependsOn).toBeUndefined();
  });

  it('should vend a standalone chat script for AG-UI', async () => {
    await pyAgentGenerator(tree, {
      project: 'test-project',
      protocol: 'ag-ui',
      infra: 'none',
      iac: 'cdk',
    });

    const chatScriptPath = 'apps/test-project/scripts/agent/chat.ts';
    expect(tree.exists(chatScriptPath)).toBeTruthy();
    const chatScript = tree.read(chatScriptPath, 'utf-8');
    expect(chatScript).toContain('AGUIChatAdapter');
    expect(chatScript).toContain('resolveRemoteAgent');

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    const chatTarget = projectConfig.targets['agent-chat'];
    expect(chatTarget).toBeDefined();
    expect(chatTarget.options.commands[0]).toBe('tsx ./scripts/agent/chat.ts');
    expect(chatTarget.options.env.URL).toMatch(
      /^http:\/\/localhost:\d+\/invocations$/,
    );
    expect(chatTarget.dependsOn).toBeUndefined();
  });

  it('should generate HTTP chat targets with custom agent name', async () => {
    await pyAgentGenerator(tree, {
      project: 'test-project',
      name: 'my-custom-agent',
      infra: 'none',
      iac: 'cdk',
    });

    expect(
      tree.exists('apps/test-project/scripts/my-custom-agent/chat.ts'),
    ).toBeTruthy();
    expect(
      tree.exists('apps/test-project/scripts/my_custom_agent_openapi.py'),
    ).toBeTruthy();

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    expect(projectConfig.targets['my-custom-agent-chat']).toBeDefined();
    expect(projectConfig.targets['my-custom-agent-chat'].dependsOn).toEqual([
      'my-custom-agent-generate-client',
    ]);
  });

  it('should generate with infra=none then upgrade to infra=agentcore', async () => {
    await pyAgentGenerator(tree, {
      project: 'test-project',
      name: 'upgrade-agent',
      infra: 'none',
      iac: 'cdk',
    });

    expect(
      tree.exists(
        'apps/test-project/proj_test_project/upgrade_agent/__init__.py',
      ),
    ).toBeTruthy();
    expect(tree.exists('packages/common/constructs')).toBeFalsy();

    await pyAgentGenerator(tree, {
      project: 'test-project',
      name: 'upgrade-agent',
      infra: 'agentcore',
      iac: 'cdk',
    });

    expect(tree.exists('packages/common/constructs')).toBeTruthy();
  });

  describe.each(['http', 'a2a', 'ag-ui'] as const)(
    'chat scripts for %s protocol',
    (protocol) => {
      it.each(['iam', 'cognito'] as const)(
        'should match snapshot for chat scripts with %s auth',
        async (auth) => {
          await pyAgentGenerator(tree, {
            project: 'test-project',
            protocol,
            auth,
            infra: 'agentcore',
            iac: 'cdk',
          });

          const chat = tree.read(
            'apps/test-project/scripts/agent/chat.ts',
            'utf-8',
          );
          const agentcore = tree.read(
            'apps/test-project/scripts/agent/agentcore.ts',
            'utf-8',
          );
          expect(chat).toMatchSnapshot(`chat.ts (${protocol}, ${auth})`);
          expect(agentcore).toMatchSnapshot(
            `agentcore.ts (${protocol}, ${auth})`,
          );
        },
      );
    },
  );

  describe('langchain framework', () => {
    it('should record framework in component metadata', async () => {
      // The mcp/gateway connection generators dispatch on this field, so it
      // must be persisted for both the default (strands) and langchain agents.
      await pyAgentGenerator(tree, {
        project: 'test-project',
        infra: 'none',
        iac: 'cdk',
      });
      let projectConfig = JSON.parse(
        tree.read('apps/test-project/project.json', 'utf-8'),
      );
      expect(projectConfig.metadata.components[0].framework).toBe('strands');

      await pyAgentGenerator(tree, {
        project: 'test-project',
        name: 'lc-agent',
        framework: 'langchain',
        protocol: 'ag-ui',
        infra: 'none',
        iac: 'cdk',
      });
      projectConfig = JSON.parse(
        tree.read('apps/test-project/project.json', 'utf-8'),
      );
      const lc = projectConfig.metadata.components.find(
        (c: { name: string }) => c.name === 'lc-agent',
      );
      expect(lc.framework).toBe('langchain');
    });

    it('should generate langchain AG-UI agent', async () => {
      await pyAgentGenerator(tree, {
        project: 'test-project',
        framework: 'langchain',
        protocol: 'ag-ui',
        session: 'in-memory',
        infra: 'none',
        iac: 'cdk',
      });

      // The langchain ag-ui main.py uses the LangGraph AG-UI adapter and the
      // hand-rolled FastAPI run-loop (there is no create_strands_app for LangGraph).
      const mainContent = tree.read(
        'apps/test-project/proj_test_project/agent/main.py',
        'utf-8',
      );
      expect(mainContent).toContain('ag_ui_langgraph');
      expect(mainContent).toContain('LangGraphAgent');
      expect(mainContent).not.toContain('create_strands_app');
      expect(mainContent).not.toContain('StrandsAgent');

      // The adapter wraps the graph, so it is built on the first request too.
      expect(mainContent).toContain(
        '@cache\ndef get_agui_agent() -> LangGraphAgent:',
      );
      expect(mainContent).toContain('graph=get_cached_agent(),');
      expect(mainContent).toContain('get_agui_agent().clone().run(input_data)');

      // That build runs inside the handler's blanket `except`, which encodes
      // the failure into a RUN_ERROR event and would otherwise swallow it. The
      // log line is the only place a runtime-config failure reaches the
      // runtime's log group.
      expect(mainContent).toContain(
        'logging.exception("Failed to build or run the agent")',
      );

      // The session ID is still bound for downstream forwarding, via the
      // shared middleware module rather than an inline class.
      expect(mainContent).toContain('session_id_context');
      expect(mainContent).toContain(
        'from .middleware.session_id_middleware import SESSION_ID_HEADER, SessionIdMiddleware',
      );
      const middlewareContent = tree.read(
        'apps/test-project/proj_test_project/agent/middleware/session_id_middleware.py',
        'utf-8',
      );
      expect(middlewareContent).toContain(
        'x-amzn-bedrock-agentcore-runtime-session-id',
      );

      // The langchain agent.py builds a compiled LangGraph graph with a checkpointer.
      const agentContent = tree.read(
        'apps/test-project/proj_test_project/agent/agent.py',
        'utf-8',
      );
      expect(agentContent).toContain('create_agent');
      expect(agentContent).toContain('ChatBedrockConverse');
      expect(agentContent).toContain('get_checkpointer');
      expect(agentContent).toContain('checkpointer');
      expect(agentContent).not.toContain('from strands');

      const checkpointerContent = tree.read(
        'apps/test-project/proj_test_project/agent/session.py',
        'utf-8',
      );
      expect(checkpointerContent).toContain('InMemorySaver');

      // ChatBedrockConverse's init alias is `model`, not `model_id` — `model_id=`
      // passes at runtime but fails `ty` (which blocks build/synth/deploy).
      expect(agentContent).toContain('ChatBedrockConverse(model=MODEL_ID');
      expect(agentContent).not.toContain('model_id=MODEL_ID');
    });

    it('should add langchain dependencies for langchain AG-UI', async () => {
      await pyAgentGenerator(tree, {
        project: 'test-project',
        framework: 'langchain',
        protocol: 'ag-ui',
        infra: 'none',
        iac: 'cdk',
      });

      const pyProjectToml = parse(
        tree.read('apps/test-project/pyproject.toml', 'utf-8'),
      ) as UVPyprojectToml;
      const deps = pyProjectToml.project.dependencies;
      const hasDep = (name: string) =>
        deps.some((dep) => dep.startsWith(`${name}==`));

      expect(hasDep('langchain')).toBe(true);
      expect(hasDep('langchain-aws')).toBe(true);
      expect(hasDep('langgraph')).toBe(true);
      expect(hasDep('ag-ui-langgraph')).toBe(true);
      expect(hasDep('ag-ui-protocol')).toBe(true);

      // None of the Strands dependencies should be present.
      expect(hasDep('strands-agents')).toBe(false);
      expect(hasDep('strands-agents-tools')).toBe(false);
      expect(hasDep('ag-ui-strands')).toBe(false);
    });

    it('should generate langchain HTTP agent reusing the shared FastAPI app', async () => {
      await pyAgentGenerator(tree, {
        project: 'test-project',
        framework: 'langchain',
        protocol: 'http',
        infra: 'none',
        iac: 'cdk',
      });

      // The langchain http main.py drives the compiled LangGraph graph
      // returned by `get_cached_agent()`, built on the first request.
      const mainContent = tree.read(
        'apps/test-project/proj_test_project/agent/main.py',
        'utf-8',
      );
      expect(mainContent).toContain(
        'from .init import JsonStreamingResponse, app',
      );
      expect(mainContent).toContain(
        'handle_invoke(get_cached_agent(), input, session_id)',
      );
      expect(mainContent).toContain('astream');
      // "messages" mode also streams each ToolMessage, so only the model's
      // reply is sent back rather than the raw tool output.
      expect(mainContent).toContain(
        'from langchain_core.messages import AIMessage',
      );
      expect(mainContent).toContain(
        'if not isinstance(message_chunk, AIMessage):',
      );
      expect(mainContent).toContain('/invocations');
      // No Strands streaming shape leaked in.
      expect(mainContent).not.toContain('stream_async');
      expect(mainContent).not.toContain('with_session_id');
      expect(mainContent).not.toContain('from strands');

      // init.py owns the shared FastAPI app. It builds no agent, so starting
      // the process reads no runtime configuration.
      const initContent = tree.read(
        'apps/test-project/proj_test_project/agent/init.py',
        'utf-8',
      );
      expect(initContent).toContain('class JsonStreamingResponse');
      expect(initContent).toContain('app = FastAPI(');
      expect(initContent).not.toContain('lifespan');
      expect(initContent).not.toContain('get_agent');

      // The agent.py builds a compiled LangGraph graph, not a Strands agent.
      const agentContent = tree.read(
        'apps/test-project/proj_test_project/agent/agent.py',
        'utf-8',
      );
      expect(agentContent).toContain('create_agent');
      expect(agentContent).not.toContain('from strands');
    });

    it('should generate langchain A2A agent', async () => {
      await pyAgentGenerator(tree, {
        project: 'test-project',
        framework: 'langchain',
        protocol: 'a2a',
        infra: 'none',
        iac: 'cdk',
      });

      // The langchain a2a main.py exposes the LangGraph graph over the
      // framework-agnostic a2a-sdk, not the Strands A2AServer.
      const mainContent = tree.read(
        'apps/test-project/proj_test_project/agent/main.py',
        'utf-8',
      );
      expect(mainContent).toContain('get_cached_agent');
      expect(mainContent).toContain('/ping');
      // The session-binding middleware itself lives in a shared module (see
      // below), imported rather than defined inline.
      expect(mainContent).toContain(
        'from .middleware.session_id_middleware import SessionIdMiddleware',
      );
      expect(mainContent).toContain('app.add_middleware(SessionIdMiddleware)');
      // The graph reply is published as a task artifact so streaming A2A clients
      // (e.g. the chat CLI) render it.
      expect(mainContent).toContain('add_artifact');
      expect(mainContent).toContain('get_current_session_id');
      // A reply can be a list of content blocks (e.g. thinking followed by
      // text), which TextPart rejects, so only its text is published.
      expect(mainContent).toContain(
        'reply = _text(result["messages"][-1].content)',
      );

      // The agent is resolved before the task is enqueued and started, so a
      // build failure answers the caller with an error instead of leaving a
      // task stuck in `working` in the task store for the life of the process.
      const executeBody = (mainContent ?? '').slice(
        (mainContent ?? '').indexOf('async def execute('),
      );
      expect(executeBody).toMatch(
        /agent = get_cached_agent\(\)[\s\S]*enqueue_event[\s\S]*start_work\(\)/,
      );
      // No Strands A2A server shape leaked in.
      expect(mainContent).not.toContain('strands.multiagent.a2a');
      expect(mainContent).not.toContain('A2AServer');
      expect(mainContent).not.toContain('from strands');

      // The shared middleware module binds the inbound session (or a fresh
      // UUID) to async context for every framework/protocol combination.
      const middlewareContent = tree.read(
        'apps/test-project/proj_test_project/agent/middleware/session_id_middleware.py',
        'utf-8',
      );
      expect(middlewareContent).toContain('session_id_context');
      expect(middlewareContent).toContain(
        'x-amzn-bedrock-agentcore-runtime-session-id',
      );
      expect(middlewareContent).toContain(
        'class SessionIdMiddleware(BaseHTTPMiddleware):',
      );
    });

    // Bedrock AgentCore starts the runtime process while it creates the
    // runtime, before the `agentcore` runtime-config namespace holding the
    // runtime ARNs is deployed. An agent built at import or in a `lifespan`
    // handler reads that namespace (its checkpointer, and any connected MCP /
    // gateway / A2A client), so the process exits and runtime CREATE fails.
    it.each(['http', 'a2a', 'ag-ui'] as const)(
      'should build the langchain %s agent on the first request, not at startup',
      async (protocol) => {
        await pyAgentGenerator(tree, {
          project: 'test-project',
          framework: 'langchain',
          protocol,
          infra: 'none',
          iac: 'cdk',
        });
        const agentDir = 'apps/test-project/proj_test_project/agent';

        // `get_agent` builds the graph; `get_cached_agent` defers that to its
        // first caller and reuses it after that. `functools.cache` stores
        // nothing when the call raises, so a failed build is retried.
        const agentContent = tree.read(`${agentDir}/agent.py`, 'utf-8');
        expect(agentContent).toContain('from functools import cache');
        expect(agentContent).toContain('@cache\ndef get_cached_agent():');
        expect(agentContent).toContain('return get_agent()');

        // Nothing starts the agent: no lifespan handler, and no module-scope
        // call of either accessor.
        for (const file of protocol === 'http'
          ? ['main.py', 'init.py']
          : ['main.py']) {
          const content = tree.read(`${agentDir}/${file}`, 'utf-8');
          expect(content).not.toContain('lifespan');
          expect(content).not.toMatch(/^get_(cached_)?agent\(/m);
        }

        // The request handlers reach the agent through the cached accessor.
        expect(tree.read(`${agentDir}/main.py`, 'utf-8')).toContain(
          'get_cached_agent()',
        );
      },
    );

    it('should add per-protocol langchain dependencies', async () => {
      // Each protocol needs a clean project (deps accumulate in a shared
      // pyproject.toml across generator runs), so build an isolated tree per
      // call and return its langchain agent's resolved dependency list.
      const depsFor = async (protocol: 'http' | 'a2a' | 'ag-ui') => {
        const t = createTreeUsingTsSolutionSetup();
        addProjectConfiguration(t, 'p', {
          root: 'apps/p',
          sourceRoot: 'apps/p/proj_p',
          targets: {},
        });
        t.write(
          'apps/p/pyproject.toml',
          `[project]\nname = "proj.p"\nversion = "0.1.0"\ndependencies = []\n\n[dependency-groups]\ndev = []\n\n[tool.uv]\ndev-dependencies = []\n`,
        );
        await pyAgentGenerator(t, {
          project: 'p',
          framework: 'langchain',
          protocol,
          infra: 'none',
          iac: 'cdk',
        });
        const pyProjectToml = parse(
          t.read('apps/p/pyproject.toml', 'utf-8'),
        ) as UVPyprojectToml;
        const deps = pyProjectToml.project.dependencies;
        return (name: string) => deps.some((d) => d.startsWith(`${name}==`));
      };

      // a2a langchain pulls a2a-sdk (and never the ag-ui adapter or Strands).
      const a2a = await depsFor('a2a');
      expect(a2a('a2a-sdk')).toBe(true);
      expect(a2a('langchain')).toBe(true);
      expect(a2a('ag-ui-langgraph')).toBe(false);
      expect(a2a('strands-agents[a2a]')).toBe(false);

      // http langchain pulls only the base langchain deps (FastAPI is common).
      const http = await depsFor('http');
      expect(http('langchain')).toBe(true);
      expect(http('a2a-sdk')).toBe(false);
      expect(http('ag-ui-langgraph')).toBe(false);
      expect(http('strands-agents')).toBe(false);
    });

    it('should match snapshot for langchain generated files', async () => {
      await pyAgentGenerator(tree, {
        project: 'test-project',
        name: 'snapshot-agent',
        framework: 'langchain',
        protocol: 'ag-ui',
        infra: 'none',
        iac: 'cdk',
      });

      const initContent = tree.read(
        'apps/test-project/proj_test_project/snapshot_agent/__init__.py',
        'utf-8',
      );
      const agentContent = tree.read(
        'apps/test-project/proj_test_project/snapshot_agent/agent.py',
        'utf-8',
      );
      const checkpointerContent = tree.read(
        'apps/test-project/proj_test_project/snapshot_agent/session.py',
        'utf-8',
      );
      const mainContent = tree.read(
        'apps/test-project/proj_test_project/snapshot_agent/main.py',
        'utf-8',
      );

      expect(initContent).toMatchSnapshot('langchain-__init__.py');
      expect(agentContent).toMatchSnapshot('langchain-agent.py');
      expect(checkpointerContent).toMatchSnapshot('langchain-session.py');
      expect(mainContent).toMatchSnapshot('langchain-main.py');

      const pyprojectToml = tree.read(
        'apps/test-project/pyproject.toml',
        'utf-8',
      );
      expect(pyprojectToml).toMatchSnapshot('langchain-pyproject.toml');
    });
  });
});

describe('py#agent generator uv override-dependencies', () => {
  let tree: Tree;
  let project: string;

  const rootText = () => tree.read('pyproject.toml', 'utf-8');
  const readRoot = () => parse(rootText()) as UVPyprojectToml;

  beforeEach(async () => {
    tree = createTreeUsingTsSolutionSetup();
    await pyProjectGenerator(tree, {
      name: 'py_project',
      directory: 'packages',
      type: 'application',
    });
    project = [...getProjects(tree)].find(
      ([, config]) => config.root === 'packages/py_project',
    )[0];
  });

  it('should not add overrides for a strands agent', async () => {
    await pyAgentGenerator(tree, { project, infra: 'none', iac: 'cdk' });

    expect(readRoot().tool.uv['override-dependencies']).toBeUndefined();
  });

  it('should leave an existing user override list alone', async () => {
    // An installed workspace has a uv.lock, so creating the agent-connection
    // project does not regenerate the root pyproject.toml.
    tree.write('uv.lock', '');
    const root = readRoot();
    root.tool.uv['override-dependencies'] = ['urllib3>=2.5.0'];
    tree.write('pyproject.toml', stringify(root as any));

    await pyAgentGenerator(tree, { project, infra: 'none', iac: 'cdk' });

    expect(readRoot().tool.uv['override-dependencies']).toEqual([
      'urllib3>=2.5.0',
    ]);
  });

  it('should not add overrides for a langchain agent', async () => {
    await pyAgentGenerator(tree, {
      project,
      framework: 'langchain',
      infra: 'none',
      iac: 'cdk',
    });

    expect(readRoot().tool.uv['override-dependencies']).toBeUndefined();
  });
});
