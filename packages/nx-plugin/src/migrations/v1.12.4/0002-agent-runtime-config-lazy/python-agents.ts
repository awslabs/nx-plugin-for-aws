/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { joinPathFragments, type Tree } from '@nx/devkit';
import {
  addPythonDestructuredImport,
  applyGritQL,
} from '../../../utils/ast.js';
import {
  allMatch,
  pyDelete,
  pyFunction,
  pyFunctionParams,
  pyMatch,
  pyRewrite,
} from './grit.js';
import { type Outcome, REWRITTEN, skipped, UNCHANGED } from './outcome.js';

/** What the user has to do by hand for an agent left alone, and why. */
const divergedNote = (files: readonly string[], templates: string): string =>
  `${files.join(' and ')} no longer match the shape this version wrote, so they were left alone. The agent there is still built while the app starts, which reads the \`agentcore\` runtime configuration. AgentCore publishes that configuration after creating the runtimes it names, so the deployed runtime exits during CREATE. Build the agent on the first request that needs it instead, as the py#agent generator's ${templates} templates now do.`;

// --- LangChain: the cached accessor every protocol reaches the agent through --

const CACHED_AGENT = `@cache
def get_cached_agent():
    """Returns the agent, built on the first call and reused after that. Deferred
    so that runtime configuration is read on the first request rather than at
    startup; a build that raises is not cached, so the next request retries it.
    """
    return get_agent()
`;

/**
 * Add `get_cached_agent` next to the untouched `get_agent`. Appended rather
 * than spliced: it is new code at the end of the file, so it cannot disturb
 * anything the user wrote above it, and the import it needs goes through
 * `addPythonDestructuredImport`.
 */
const addCachedAgent = async (tree: Tree, agentPath: string): Promise<void> => {
  await addPythonDestructuredImport(tree, agentPath, ['cache'], 'functools');
  const contents = tree.read(agentPath, 'utf-8') ?? '';
  tree.write(agentPath, `${contents.trimEnd()}\n\n\n${CACHED_AGENT}`);
};

const LANGCHAIN_HTTP_LIFESPAN = `@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.graph = get_agent()
    yield`;

const LANGCHAIN_HTTP_APP =
  'app = FastAPI(title=$title, responses=$responses, generate_unique_id_function=$unique_id, lifespan=lifespan)';

const LANGCHAIN_HTTP_APP_LAZY =
  'app = FastAPI(title=$title, responses=$responses, generate_unique_id_function=$unique_id)';

const LANGCHAIN_HTTP_RESPONSE =
  'return JsonStreamingResponse(handle_invoke(input, session_id))';

const LANGCHAIN_HTTP_RESPONSE_LAZY = `# The agent is resolved here, before the response starts streaming, so a
# failure to build it answers with an error rather than a truncated stream.
return JsonStreamingResponse(handle_invoke(get_cached_agent(), input, session_id))`;

const migrateLangchainHttp = async (
  tree: Tree,
  dir: string,
): Promise<Outcome> => {
  const agentPath = joinPathFragments(dir, 'agent.py');
  const initPath = joinPathFragments(dir, 'init.py');
  const mainPath = joinPathFragments(dir, 'main.py');
  if (
    !tree.exists(agentPath) ||
    !tree.exists(initPath) ||
    !tree.exists(mainPath)
  ) {
    return UNCHANGED;
  }
  if ((tree.read(agentPath, 'utf-8') ?? '').includes('def get_cached_agent')) {
    return UNCHANGED;
  }

  const ready = await allMatch(tree, [
    [agentPath, pyFunction('get_agent')],
    [initPath, pyMatch(LANGCHAIN_HTTP_LIFESPAN)],
    [initPath, pyMatch(LANGCHAIN_HTTP_APP)],
    [mainPath, pyFunction('handle_invoke')],
    [mainPath, pyMatch('app.state.graph.astream')],
    [mainPath, pyMatch(LANGCHAIN_HTTP_RESPONSE)],
  ]);
  if (!ready) {
    return skipped(divergedNote([initPath, mainPath], 'langchain/http'));
  }

  await addCachedAgent(tree, agentPath);
  await applyGritQL(tree, initPath, pyDelete(LANGCHAIN_HTTP_LIFESPAN));
  await applyGritQL(
    tree,
    initPath,
    pyRewrite(LANGCHAIN_HTTP_APP, LANGCHAIN_HTTP_APP_LAZY),
  );
  await addPythonDestructuredImport(
    tree,
    mainPath,
    ['get_cached_agent'],
    '.agent',
  );
  // The parameters node carries its own parentheses, so the replacement must not.
  await applyGritQL(
    tree,
    mainPath,
    pyFunctionParams(
      'handle_invoke',
      'agent, input: InvokeInput, session_id: str',
    ),
  );
  await applyGritQL(
    tree,
    mainPath,
    pyRewrite('app.state.graph.astream', 'agent.astream'),
  );
  await applyGritQL(
    tree,
    mainPath,
    pyRewrite(LANGCHAIN_HTTP_RESPONSE, LANGCHAIN_HTTP_RESPONSE_LAZY),
  );
  return REWRITTEN;
};

// --- LangChain A2A ----------------------------------------------------------

const LANGCHAIN_A2A_LIFESPAN = `@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.agent = get_agent()
    yield`;

const LANGCHAIN_A2A_TASK =
  'task = context.current_task or new_task(context.message)';

const LANGCHAIN_A2A_TASK_LAZY = `task = context.current_task or new_task(context.message)
# The agent is resolved before the task is published, so a failure to
# build it answers with an error rather than leaving a task that never
# reaches a terminal state.
agent = get_cached_agent()`;

const migrateLangchainA2a = async (
  tree: Tree,
  dir: string,
): Promise<Outcome> => {
  const agentPath = joinPathFragments(dir, 'agent.py');
  const mainPath = joinPathFragments(dir, 'main.py');
  if (!tree.exists(agentPath) || !tree.exists(mainPath)) {
    return UNCHANGED;
  }
  if ((tree.read(agentPath, 'utf-8') ?? '').includes('def get_cached_agent')) {
    return UNCHANGED;
  }

  const ready = await allMatch(tree, [
    [agentPath, pyFunction('get_agent')],
    [mainPath, pyMatch(LANGCHAIN_A2A_LIFESPAN)],
    [mainPath, pyMatch('from .agent import get_agent')],
    [mainPath, pyMatch(LANGCHAIN_A2A_TASK)],
    [mainPath, pyMatch('app.state.agent.ainvoke')],
    [mainPath, pyMatch('app = FastAPI(title=$title, lifespan=lifespan)')],
  ]);
  if (!ready) {
    return skipped(divergedNote([mainPath], 'langchain/a2a'));
  }

  await addCachedAgent(tree, agentPath);
  await applyGritQL(tree, mainPath, pyDelete(LANGCHAIN_A2A_LIFESPAN));
  await applyGritQL(
    tree,
    mainPath,
    pyRewrite(
      'from .agent import get_agent',
      'from .agent import get_cached_agent',
    ),
  );
  await applyGritQL(
    tree,
    mainPath,
    pyRewrite(LANGCHAIN_A2A_TASK, LANGCHAIN_A2A_TASK_LAZY),
  );
  await applyGritQL(
    tree,
    mainPath,
    pyRewrite('app.state.agent.ainvoke', 'agent.ainvoke'),
  );
  await applyGritQL(
    tree,
    mainPath,
    pyRewrite(
      'app = FastAPI(title=$title, lifespan=lifespan)',
      'app = FastAPI(title=$title)',
    ),
  );
  return REWRITTEN;
};

// --- LangChain AG-UI --------------------------------------------------------

const LANGCHAIN_AGUI_LIFESPAN = `@asynccontextmanager
async def lifespan(app: FastAPI):
    graph = get_agent()
    app.state.agui_agent = LangGraphAgent(
        name=$name,
        graph=graph,
        description=$description,
    )
    yield`;

const LANGCHAIN_AGUI_ACCESSOR = `@cache
def get_agui_agent() -> LangGraphAgent:
    """Returns the AG-UI agent, built on the first call and reused after that.
    Deferred so that runtime configuration is read on the first request rather
    than at startup; a build that raises is not cached, so the next request
    retries it.
    """
    return LangGraphAgent(
        name=$name,
        graph=get_cached_agent(),
        description=$description,
    )`;

const LANGCHAIN_AGUI_RUN_ERROR =
  'yield encoder.encode(RunErrorEvent(type=EventType.RUN_ERROR, message=str(e)[:300], code="AGENT_ERROR"))';

const LANGCHAIN_AGUI_RUN_ERROR_LOGGED = `logging.exception("Failed to build or run the agent")
yield encoder.encode(RunErrorEvent(type=EventType.RUN_ERROR, message=str(e)[:300], code="AGENT_ERROR"))`;

const migrateLangchainAgUi = async (
  tree: Tree,
  dir: string,
): Promise<Outcome> => {
  const agentPath = joinPathFragments(dir, 'agent.py');
  const mainPath = joinPathFragments(dir, 'main.py');
  if (!tree.exists(agentPath) || !tree.exists(mainPath)) {
    return UNCHANGED;
  }
  if ((tree.read(agentPath, 'utf-8') ?? '').includes('def get_cached_agent')) {
    return UNCHANGED;
  }

  const ready = await allMatch(tree, [
    [agentPath, pyFunction('get_agent')],
    [mainPath, pyMatch(LANGCHAIN_AGUI_LIFESPAN)],
    [mainPath, pyMatch('from .agent import get_agent')],
    [mainPath, pyMatch('request.app.state.agui_agent.run')],
    [mainPath, pyMatch('app = FastAPI(title=$title, lifespan=lifespan)')],
    [mainPath, pyMatch(LANGCHAIN_AGUI_RUN_ERROR)],
    // A call site rather than the import statement, which proves bare
    // `logging` resolves as the inserted `logging.exception` call writes it.
    // The arguments are left open: the level a user logs at says nothing
    // about whether the name resolves.
    [mainPath, pyMatch('logging.basicConfig($args)')],
  ]);
  if (!ready) {
    return skipped(divergedNote([mainPath], 'langchain/ag-ui'));
  }

  await addCachedAgent(tree, agentPath);
  await addPythonDestructuredImport(tree, mainPath, ['cache'], 'functools');
  await applyGritQL(
    tree,
    mainPath,
    pyRewrite(LANGCHAIN_AGUI_LIFESPAN, LANGCHAIN_AGUI_ACCESSOR),
  );
  await applyGritQL(
    tree,
    mainPath,
    pyRewrite(
      'from .agent import get_agent',
      'from .agent import get_cached_agent',
    ),
  );
  await applyGritQL(
    tree,
    mainPath,
    pyRewrite(
      'request.app.state.agui_agent.run',
      'get_agui_agent().clone().run',
    ),
  );
  // Once the build is deferred to the request, this blanket `except` is where
  // a failed build lands, so it logs rather than reporting only through the
  // event stream the client sees.
  await applyGritQL(
    tree,
    mainPath,
    pyRewrite(LANGCHAIN_AGUI_RUN_ERROR, LANGCHAIN_AGUI_RUN_ERROR_LOGGED),
  );
  await applyGritQL(
    tree,
    mainPath,
    pyRewrite(
      'app = FastAPI(title=$title, lifespan=lifespan)',
      'app = FastAPI(title=$title)',
    ),
  );
  return REWRITTEN;
};

// --- Strands AG-UI ----------------------------------------------------------
// The only Strands protocol that built its agent at startup: `http` and `a2a`
// reach theirs through `with_session_id`, which touches the factory on first
// use. An AG-UI agent with no outbound connection reads nothing while it
// starts, but every MCP, gateway and A2A client spliced into `get_agent` does.

const STRANDS_AGUI_LIFESPAN = `@asynccontextmanager
async def lifespan(app: FastAPI):
    with get_agent() as agent:
        app.state.agui_agent = StrandsAgent($args)
        yield`;

const STRANDS_AGUI_ACCESSOR = `# Entered once and held for the life of the process, so a connected MCP client
# stays usable after the request that built the agent has finished.
_agent_stack = ExitStack()
_agui_agent: StrandsAgent | None = None


def get_agui_agent() -> StrandsAgent:
    """Returns the AG-UI agent, built on the first call and reused after that.
    Deferred so that runtime configuration is read on the first request rather
    than at startup; only a successful build is cached, so a build that raises
    is retried on the next request.
    """
    global _agui_agent
    if _agui_agent is not None:
        return _agui_agent
    with ExitStack() as stack:
        agent = stack.enter_context(get_agent())
        agui_agent = StrandsAgent($args)
        # The agent's context moves to the process-lifetime stack only once the
        # agent is built, so a constructor that raises unwinds it here instead
        # of leaking it for the life of the process.
        _agent_stack.push(stack.pop_all())
    _agui_agent = agui_agent
    return _agui_agent


@asynccontextmanager
async def lifespan(app: FastAPI):
    yield
    _agent_stack.close()`;

const STRANDS_AGUI_SESSION =
  'session_id = request.headers.get(SESSION_ID_HEADER) or get_current_session_id()';

const STRANDS_AGUI_SESSION_LAZY = `session_id = request.headers.get(SESSION_ID_HEADER) or get_current_session_id()

try:
    agui_agent = get_agui_agent()
except Exception as exc:
    logging.exception("Failed to build the agent")
    message = f"Agent unavailable: {str(exc)[:200]}"

    async def _unavailable():
        yield encoder.encode(RunErrorEvent(type=EventType.RUN_ERROR, message=message, code="AGENT_ERROR"))

    return StreamingResponse(_unavailable(), media_type=encoder.get_content_type())`;

const migrateStrandsAgUi = async (
  tree: Tree,
  dir: string,
): Promise<Outcome> => {
  const mainPath = joinPathFragments(dir, 'main.py');
  if (!tree.exists(mainPath)) {
    return UNCHANGED;
  }
  if ((tree.read(mainPath, 'utf-8') ?? '').includes('def get_agui_agent')) {
    return UNCHANGED;
  }

  const ready = await allMatch(tree, [
    [mainPath, pyMatch(STRANDS_AGUI_LIFESPAN)],
    [mainPath, pyMatch(STRANDS_AGUI_SESSION)],
    [mainPath, pyMatch('request.app.state.agui_agent.run')],
  ]);
  if (!ready) {
    return skipped(divergedNote([mainPath], 'strands/ag-ui'));
  }

  await addPythonDestructuredImport(
    tree,
    mainPath,
    ['ExitStack'],
    'contextlib',
  );
  await applyGritQL(
    tree,
    mainPath,
    pyRewrite(STRANDS_AGUI_LIFESPAN, STRANDS_AGUI_ACCESSOR),
  );
  await applyGritQL(
    tree,
    mainPath,
    pyRewrite(STRANDS_AGUI_SESSION, STRANDS_AGUI_SESSION_LAZY),
  );
  await applyGritQL(
    tree,
    mainPath,
    pyRewrite('request.app.state.agui_agent.run', 'agui_agent.run'),
  );
  return REWRITTEN;
};

/**
 * Migrate one Python agent. Protocols whose agent was never built while the
 * app started are left alone: the Strands `http` and `a2a` agents reach theirs
 * through `with_session_id`, which touches the factory on first use.
 */
export const migratePythonAgent = async (
  tree: Tree,
  dir: string,
  framework: string,
  recordedProtocol: string | undefined,
): Promise<Outcome> => {
  // Lower-cased here rather than at the call site, so the branches below hold
  // for whatever a project.json records: stored metadata is never rewritten,
  // and the releases before generator enum values were kebab-cased recorded
  // `HTTP`, `A2A` and `AG-UI`. A case that matched no branch would skip the
  // agent without telling the user its runtime still fails CREATE.
  const protocol = (recordedProtocol ?? '').toLowerCase();
  if (framework === 'langchain') {
    if (protocol === 'http') {
      return migrateLangchainHttp(tree, dir);
    }
    if (protocol === 'a2a') {
      return migrateLangchainA2a(tree, dir);
    }
    if (protocol === 'ag-ui') {
      return migrateLangchainAgUi(tree, dir);
    }
    return UNCHANGED;
  }
  return protocol === 'ag-ui' ? migrateStrandsAgUi(tree, dir) : UNCHANGED;
};
