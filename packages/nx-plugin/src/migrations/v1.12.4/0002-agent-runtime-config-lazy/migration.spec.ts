/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { join } from 'node:path';
import {
  addProjectConfiguration,
  generateFiles,
  readProjectConfiguration,
  type Tree,
  updateProjectConfiguration,
  writeJson,
} from '@nx/devkit';
import { beforeEach, describe, expect, it } from 'vitest';
import { pyAgentGenerator } from '../../../py/agent/generator.js';
import { tsAgentGenerator } from '../../../ts/agent/generator.js';
import { getPythonAgentConnectionModuleName } from '../../../utils/agent-connection/agent-connection.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import { toClassName } from '../../../utils/names.js';
import type { ComponentMetadata } from '../../../utils/nx.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import { importMigration } from '../../../utils/test-migration.js';
import migration from './migration.js';
import {
  AGUI_BUILDER_OPEN,
  AGUI_LAZY_TAIL,
  AGUI_WRAPPER_OPEN,
  AGUI_WRAPPER_TAIL,
  EXPRESS_IMPORT,
  EXPRESS_TYPE_IMPORT,
  migrateTsAgUiAgent,
  PENDING_RETRY,
} from './typescript-agents.js';

/**
 * One edit undoing part of what this migration applies. The spec turns a
 * freshly generated agent back into the shape the previous version wrote, runs
 * the migration, and requires the result to be byte-identical to what the
 * generator produced — so a template change that moves either side fails here
 * rather than leaving a workspace that migrates to something else.
 */
type Replacement = readonly [current: string, previous: string];

/**
 * How the spec puts one of an agent's files back into the shape the previous
 * version wrote: either a table of edits undoing this migration's own, or a
 * seed written from that version's own template.
 *
 * Reversing today's output can only undo edits the migration already makes, so
 * it cannot catch a line the released file never had and the migration never
 * learned to add. Where the released file is seeded instead, it can.
 */
type Regression = Replacement[] | ((tree: Tree) => Promise<void>);

/**
 * One edit a user could plausibly have made to a generated agent, which the
 * migration has to recognise as divergence and report rather than rewrite.
 * `label` names it in the test title.
 */
interface Divergence {
  readonly label: string;
  readonly file: string;
  readonly from: string;
  readonly to: string;
}

/** The name every agent in this spec is generated under. */
const AGENT_NAME = 'agent';

const PY_DIR = 'apps/py-project/proj_py_project/agent';
const TS_ENTRY = 'apps/ts-project/src/agent/index.ts';
const SESSION_CACHE =
  'packages/common/agent-connection/src/core/with-session-id-strands.ts';

/**
 * Write the LangChain AG-UI `main.py` that v1.12.3 — the last release before
 * this migration — vended, rendered from that release's own frozen template
 * and formatted the way generation leaves it, so the migration runs against
 * the file a published workspace actually holds.
 */
const seedReleasedLangchainAgUiMain = async (tree: Tree): Promise<void> => {
  generateFiles(tree, join(import.meta.dirname, 'files', 'v1.12.3'), PY_DIR, {
    agentConnectionModuleName: getPythonAgentConnectionModuleName(tree),
    agentNameClassName: toClassName(AGENT_NAME),
  });
  await formatFilesInSubtree(tree);
};

const CACHED_AGENT: Replacement[] = [
  ['from functools import cache\n', ''],
  [
    `

@cache
def get_cached_agent():
    """Returns the agent, built on the first call and reused after that. Deferred
    so that runtime configuration is read on the first request rather than at
    startup; a build that raises is not cached, so the next request retries it.
    """
    return get_agent()
`,
    '',
  ],
];

const LANGCHAIN_HTTP_INIT: Replacement[] = [
  [
    'from collections.abc import AsyncIterator\n',
    'from collections.abc import AsyncIterator\nfrom contextlib import asynccontextmanager\n',
  ],
  [
    'from starlette.middleware.exceptions import ExceptionMiddleware\n\n\nclass',
    'from starlette.middleware.exceptions import ExceptionMiddleware\n\nfrom .agent import get_agent\n\n\nclass',
  ],
  [
    '\n\napp = FastAPI(\n',
    '\n\n@asynccontextmanager\nasync def lifespan(app: FastAPI):\n    app.state.graph = get_agent()\n    yield\n\n\napp = FastAPI(\n',
  ],
  [
    '    generate_unique_id_function=lambda route: route.name,\n)',
    '    generate_unique_id_function=lambda route: route.name,\n    lifespan=lifespan,\n)',
  ],
];

const LANGCHAIN_HTTP_MAIN: Replacement[] = [
  ['from .agent import get_cached_agent\n', ''],
  [
    'async def handle_invoke(agent, input: InvokeInput, session_id: str):',
    'async def handle_invoke(input: InvokeInput, session_id: str):',
  ],
  ['stream = agent.astream(', 'stream = app.state.graph.astream('],
  [
    `    # The agent is resolved here, before the response starts streaming, so a
    # failure to build it answers with an error rather than a truncated stream.
    return JsonStreamingResponse(handle_invoke(get_cached_agent(), input, session_id))`,
    '    return JsonStreamingResponse(handle_invoke(input, session_id))',
  ],
];

const LANGCHAIN_A2A_MAIN: Replacement[] = [
  [
    'import os\n\nfrom a2a.server.agent_execution',
    'import os\nfrom contextlib import asynccontextmanager\n\nfrom a2a.server.agent_execution',
  ],
  ['from .agent import get_cached_agent', 'from .agent import get_agent'],
  [
    '\n\nclass _GraphAgentExecutor(AgentExecutor):',
    '\n\n@asynccontextmanager\nasync def lifespan(app: FastAPI):\n    app.state.agent = get_agent()\n    yield\n\n\nclass _GraphAgentExecutor(AgentExecutor):',
  ],
  [
    `        # The agent is resolved before the task is published, so a failure to
        # build it answers with an error rather than leaving a task that never
        # reaches a terminal state.
        agent = get_cached_agent()
`,
    '',
  ],
  ['result = await agent.ainvoke(', 'result = await app.state.agent.ainvoke('],
  [
    'app = FastAPI(title="Agent")',
    'app = FastAPI(title="Agent", lifespan=lifespan)',
  ],
];

const STRANDS_AGUI_MAIN: Replacement[] = [
  [
    'from contextlib import ExitStack, asynccontextmanager',
    'from contextlib import asynccontextmanager',
  ],
  [
    `# Entered once and held for the life of the process, so a connected MCP client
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
        agui_agent = StrandsAgent(`,
    `@asynccontextmanager
async def lifespan(app: FastAPI):
    with get_agent() as agent:
        app.state.agui_agent = StrandsAgent(`,
  ],
  [
    `            hooks=AGENT_HOOKS,
        )
        # The agent's context moves to the process-lifetime stack only once the
        # agent is built, so a constructor that raises unwinds it here instead
        # of leaking it for the life of the process.
        _agent_stack.push(stack.pop_all())
    _agui_agent = agui_agent
    return _agui_agent


@asynccontextmanager
async def lifespan(app: FastAPI):
    yield
    _agent_stack.close()
`,
    `            hooks=AGENT_HOOKS,
        )
        yield
`,
  ],
  [
    `
    try:
        agui_agent = get_agui_agent()
    except Exception as exc:
        logging.exception("Failed to build the agent")
        message = f"Agent unavailable: {str(exc)[:200]}"

        async def _unavailable():
            yield encoder.encode(
                RunErrorEvent(
                    type=EventType.RUN_ERROR, message=message, code="AGENT_ERROR"
                )
            )

        return StreamingResponse(_unavailable(), media_type=encoder.get_content_type())
`,
    '',
  ],
  [
    'async for event in agui_agent.run(input_data):',
    'async for event in request.app.state.agui_agent.run(input_data):',
  ],
];

const TS_AGUI_ENTRY: Replacement[] = [
  [`${EXPRESS_TYPE_IMPORT}\n`, `${EXPRESS_IMPORT};\n`],
  [AGUI_BUILDER_OPEN, AGUI_WRAPPER_OPEN],
  [AGUI_LAZY_TAIL, AGUI_WRAPPER_TAIL],
];

const SESSION_CACHE_RETRY: Replacement[] = [
  [PENDING_RETRY, 'pending = factory();'],
];

/**
 * Apply each replacement, asserting first that the current form is there. An
 * anchor the generator no longer writes fails the spec rather than silently
 * leaving the file as it was.
 */
const regress = (tree: Tree, file: string, replacements: Replacement[]) => {
  let content = tree.read(file, 'utf-8') ?? '';
  for (const [current, previous] of replacements) {
    expect(content, `${file} contains ${current}`).toContain(current);
    content = content.replaceAll(current, previous);
  }
  tree.write(file, content);
};

/** Put each of an agent's files back into the shape the previous version wrote. */
const regressAll = async (
  tree: Tree,
  files: string[],
  edits: Regression[],
): Promise<void> => {
  for (const [index, file] of files.entries()) {
    const edit = edits[index];
    if (typeof edit === 'function') {
      await edit(tree);
    } else {
      regress(tree, file, edit);
    }
  }
};

const snapshotOf = (tree: Tree, files: string[]) =>
  Object.fromEntries(files.map((file) => [file, tree.read(file, 'utf-8')]));

const count = (content: string, text: string) => content.split(text).length - 1;

/** Rewrite a file the way a `core.autocrlf=true` checkout holds it. */
const toCrlf = (tree: Tree, file: string) =>
  tree.write(file, (tree.read(file, 'utf-8') ?? '').replace(/\n/g, '\r\n'));

/**
 * Rewrite the project's first component entry, standing in for the way an
 * earlier release recorded it.
 */
const patchComponent = (
  tree: Tree,
  projectName: string,
  patch: (component: ComponentMetadata) => ComponentMetadata,
) => {
  const project = readProjectConfiguration(tree, projectName);
  const metadata = project.metadata as { components: ComponentMetadata[] };
  const [component, ...rest] = metadata.components;
  updateProjectConfiguration(tree, projectName, {
    ...project,
    metadata: {
      ...metadata,
      components: [patch(component), ...rest],
    },
  });
};

/** Record one more component against a project, keeping the ones already there. */
const addComponent = (
  tree: Tree,
  projectName: string,
  component: ComponentMetadata,
) => {
  const project = readProjectConfiguration(tree, projectName);
  const metadata = (project.metadata ?? {}) as {
    components?: ComponentMetadata[];
  };
  updateProjectConfiguration(tree, projectName, {
    ...project,
    metadata: {
      ...metadata,
      components: [...(metadata.components ?? []), component],
    },
  });
};

describe('agent-runtime-config-lazy', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
    tree.write('aws-nx-plugin.config.mts', 'export default {};\n');
    addProjectConfiguration(tree, 'py-project', {
      root: 'apps/py-project',
      sourceRoot: 'apps/py-project/proj_py_project',
      targets: {},
    });
    tree.write(
      'apps/py-project/pyproject.toml',
      '[project]\nname = "proj.py_project"\nversion = "0.1.0"\ndependencies = []\n\n[dependency-groups]\ndev = []\n',
    );
    addProjectConfiguration(tree, 'ts-project', {
      root: 'apps/ts-project',
      sourceRoot: 'apps/ts-project/src',
      targets: {},
    });
    writeJson(tree, 'apps/ts-project/tsconfig.json', {});
    writeJson(tree, 'apps/ts-project/package.json', {
      name: 'ts-project',
      version: '1.0.0',
    });
  });

  const addPyAgent = (
    framework: 'langchain' | 'strands',
    protocol: 'http' | 'a2a' | 'ag-ui',
  ) =>
    pyAgentGenerator(tree, {
      project: 'py-project',
      name: AGENT_NAME,
      framework,
      protocol,
      infra: 'none',
      iac: 'cdk',
    });

  const addTsAgent = (protocol: 'http' | 'a2a' | 'ag-ui') =>
    tsAgentGenerator(tree, {
      project: 'ts-project',
      name: AGENT_NAME,
      protocol,
      iac: 'cdk',
    });

  const PY_FILES: Record<
    string,
    {
      files: string[];
      edits: Regression[];
      divergences: Divergence[];
      marks: string[];
    }
  > = {
    'langchain-http': {
      files: [`${PY_DIR}/agent.py`, `${PY_DIR}/init.py`, `${PY_DIR}/main.py`],
      edits: [CACHED_AGENT, LANGCHAIN_HTTP_INIT, LANGCHAIN_HTTP_MAIN],
      divergences: [
        {
          label: 'an edited lifespan handler',
          file: `${PY_DIR}/init.py`,
          from: '    app.state.graph = get_agent()\n    yield',
          to: '    app.state.graph = get_agent()\n    logging.info("agent ready")\n    yield',
        },
      ],
      marks: ['get_cached_agent'],
    },
    'langchain-a2a': {
      files: [`${PY_DIR}/agent.py`, `${PY_DIR}/main.py`],
      edits: [CACHED_AGENT, LANGCHAIN_A2A_MAIN],
      divergences: [
        {
          label: 'an edited lifespan handler',
          file: `${PY_DIR}/main.py`,
          from: '    app.state.agent = get_agent()\n    yield',
          to: '    app.state.agent = get_agent()\n    logging.info("agent ready")\n    yield',
        },
      ],
      marks: ['get_cached_agent'],
    },
    'langchain-ag-ui': {
      files: [`${PY_DIR}/agent.py`, `${PY_DIR}/main.py`],
      edits: [CACHED_AGENT, seedReleasedLangchainAgUiMain],
      divergences: [
        {
          label: 'an edited lifespan handler',
          file: `${PY_DIR}/main.py`,
          from: '    graph = get_agent()\n',
          to: '    graph = get_agent()\n    logging.info("agent ready")\n',
        },
        // The failure path the migration adds its log line to. Rewriting it
        // blind would overwrite the user's own error event.
        {
          label: 'an edited run-error event',
          file: `${PY_DIR}/main.py`,
          from: 'message=str(e)[:300],',
          to: 'message=str(e)[:1000],',
        },
      ],
      marks: ['get_cached_agent', 'get_agui_agent'],
    },
    'strands-ag-ui': {
      files: [`${PY_DIR}/main.py`],
      edits: [STRANDS_AGUI_MAIN],
      divergences: [
        {
          label: 'an edited lifespan handler',
          file: `${PY_DIR}/main.py`,
          from: '        )\n        yield',
          to: '        )\n        logging.info("agent ready")\n        yield',
        },
      ],
      marks: ['get_agui_agent'],
    },
  };

  describe.each([
    ['langchain', 'http'],
    ['langchain', 'a2a'],
    ['langchain', 'ag-ui'],
    ['strands', 'ag-ui'],
  ] as const)('py#agent %s %s', (framework, protocol) => {
    const { files, edits, divergences, marks } =
      PY_FILES[`${framework}-${protocol}`];

    it('should match a freshly generated agent', async () => {
      await addPyAgent(framework, protocol);
      const generated = snapshotOf(tree, files);
      await regressAll(tree, files, edits);

      const { nextSteps } = await migration(tree);
      await (await importMigration('py-agent-langchain-ag-ui-clone-per-run'))(
        tree,
      );

      expect(snapshotOf(tree, files)).toEqual(generated);
      // A transform that applied cleanly leaves the user nothing to do, so it
      // reports nothing (CONTRIBUTING.md, "Guardrails for codemods").
      expect(nextSteps).toEqual([]);
    });

    // Only the recorded id changes, on an otherwise current component, so this
    // proves the legacy id list is consulted rather than that a workspace in
    // that shape exists — see the comment on PY_AGENT_GENERATORS.
    it('should match a freshly generated agent recorded under py#strands-agent', async () => {
      await addPyAgent(framework, protocol);
      patchComponent(tree, 'py-project', (component) => ({
        ...component,
        generator: 'py#strands-agent',
      }));
      const generated = snapshotOf(tree, files);
      await regressAll(tree, files, edits);

      await migration(tree);
      await (await importMigration('py-agent-langchain-ag-ui-clone-per-run'))(
        tree,
      );

      expect(snapshotOf(tree, files)).toEqual(generated);
    });

    it('should change nothing on an agent generated by this version', async () => {
      await addPyAgent(framework, protocol);
      const generated = snapshotOf(tree, files);

      const { nextSteps } = await migration(tree);

      expect(snapshotOf(tree, files)).toEqual(generated);
      expect(nextSteps).toEqual([]);
    });

    it('should be idempotent', async () => {
      await addPyAgent(framework, protocol);
      await regressAll(tree, files, edits);

      await migration(tree);
      const once = snapshotOf(tree, files);
      const { nextSteps } = await migration(tree);

      expect(snapshotOf(tree, files)).toEqual(once);
      expect(nextSteps).toEqual([]);
    });

    it.each(divergences)(
      'should report an agent with $label without touching it',
      async ({ file: divergedFile, from, to }) => {
        await addPyAgent(framework, protocol);
        await regressAll(tree, files, edits);
        const content = tree.read(divergedFile, 'utf-8') ?? '';
        expect(content, `${divergedFile} contains ${from}`).toContain(from);
        tree.write(divergedFile, content.replace(from, to));

        const { nextSteps } = await migration(tree);

        // Nothing was rewritten, so nothing carries this migration's marks:
        // every file of the agent is left as the user had it.
        for (const file of files) {
          for (const mark of marks) {
            expect(
              tree.read(file, 'utf-8'),
              `${file} has no ${mark}`,
            ).not.toContain(mark);
          }
        }
        expect(nextSteps).toHaveLength(1);
        expect(nextSteps[0]).toContain(divergedFile);
        expect(nextSteps[0]).toContain('exits during CREATE');
      },
    );

    // A component whose module the user has since deleted or renamed. There is
    // nothing to rewrite, and nothing for them to do by hand either, so this
    // reports nothing rather than claiming the module has diverged.
    it('should leave a component whose files are gone alone', async () => {
      addComponent(tree, 'py-project', {
        generator: 'py#agent',
        name: AGENT_NAME,
        path: 'proj_py_project/removed',
        framework,
        protocol,
      });

      const { nextSteps } = await migration(tree);

      expect(nextSteps).toEqual([]);
    });
  });

  describe('py#agent recorded metadata', () => {
    const { files, edits } = PY_FILES['strands-ag-ui'];

    // The cohort recorded before the generator offered a framework records no
    // `framework` at all, and every agent in it is a Strands agent — so the
    // default has to be Strands rather than skipping the agent for want of a
    // field.
    it('should match an agent recorded without a framework', async () => {
      await addPyAgent('strands', 'ag-ui');
      patchComponent(tree, 'py-project', ({ framework: _, ...rest }) => rest);
      const generated = snapshotOf(tree, files);
      await regressAll(tree, files, edits);

      const { nextSteps } = await migration(tree);

      expect(snapshotOf(tree, files)).toEqual(generated);
      expect(nextSteps).toEqual([]);
    });

    // `protocol` reaches this migration from project.json, which users and
    // older releases write, and stored metadata is never rewritten — so the
    // uppercase form the releases before generator options were kebab-cased
    // recorded has to migrate like any other, rather than matching no branch
    // and leaving the agent silently alone.
    it.each([
      ['HTTP', 'http'],
      ['AG-UI', 'ag-ui'],
    ] as const)(
      'should migrate a langchain agent recorded with protocol %s',
      async (recorded, protocol) => {
        const agent = PY_FILES[`langchain-${protocol}`];
        await addPyAgent('langchain', protocol);
        const generated = snapshotOf(tree, agent.files);
        await regressAll(tree, agent.files, agent.edits);
        patchComponent(tree, 'py-project', (component) => ({
          ...component,
          protocol: recorded,
        }));

        const { nextSteps } = await migration(tree);
        await (await importMigration('py-agent-langchain-ag-ui-clone-per-run'))(
          tree,
        );

        expect(snapshotOf(tree, agent.files)).toEqual(generated);
        expect(nextSteps).toEqual([]);
      },
    );

    // A protocol no release ever wrote: there is no shape to recognise, so the
    // agent is left alone rather than rewritten for one of the protocols the
    // migration does know.
    it('should leave a langchain agent with an unrecognised protocol alone', async () => {
      const aguiAgent = PY_FILES['langchain-ag-ui'];
      await addPyAgent('langchain', 'ag-ui');
      await regressAll(tree, aguiAgent.files, aguiAgent.edits);
      patchComponent(tree, 'py-project', (component) => ({
        ...component,
        protocol: 'grpc',
      }));

      const { nextSteps } = await migration(tree);

      for (const file of aguiAgent.files) {
        for (const mark of aguiAgent.marks) {
          expect(
            tree.read(file, 'utf-8'),
            `${file} has no ${mark}`,
          ).not.toContain(mark);
        }
      }
      expect(nextSteps).toEqual([]);
    });

    // Only `generator` is required on a component entry, so an agent recorded
    // by a release that wrote no `protocol` reaches here without one. It has
    // to be left alone rather than read as a protocol named '' and matched
    // against the branch whose name happens to compare equal.
    it('should leave an agent recorded without a protocol alone', async () => {
      await addPyAgent('strands', 'ag-ui');
      await regressAll(tree, files, edits);
      const released = snapshotOf(tree, files);
      patchComponent(tree, 'py-project', ({ protocol: _, ...rest }) => rest);

      const { nextSteps } = await migration(tree);

      expect(snapshotOf(tree, files)).toEqual(released);
      expect(nextSteps).toEqual([]);
    });

    // `path` is optional on a component entry, and the directory every rewrite
    // is resolved against comes from it, so an entry without one is skipped
    // rather than taking the rest of the migration down with it.
    it('should skip a component recorded without a path', async () => {
      await addPyAgent('strands', 'ag-ui');
      const generated = snapshotOf(tree, files);
      await regressAll(tree, files, edits);
      addComponent(tree, 'py-project', {
        generator: 'py#agent',
        name: 'pathless',
      });

      const { nextSteps } = await migration(tree);

      expect(snapshotOf(tree, files)).toEqual(generated);
      expect(nextSteps).toEqual([]);
    });
  });

  describe('ts#agent ag-ui', () => {
    const files = [TS_ENTRY, SESSION_CACHE];

    it('should match a freshly generated agent', async () => {
      await addTsAgent('ag-ui');
      const generated = snapshotOf(tree, files);
      // The entry point is rewritten by literal anchors, which replace their
      // first match, so each one has to be unique in what the generator wrote.
      for (const [current] of TS_AGUI_ENTRY) {
        expect(
          (tree.read(TS_ENTRY, 'utf-8') ?? '').split(current),
          `${TS_ENTRY} contains one ${current}`,
        ).toHaveLength(2);
      }
      regress(tree, TS_ENTRY, TS_AGUI_ENTRY);
      regress(tree, SESSION_CACHE, SESSION_CACHE_RETRY);

      const { nextSteps } = await migration(tree);

      expect(snapshotOf(tree, files)).toEqual(generated);
      expect(nextSteps).toEqual([]);
    });

    // As for a Python agent: the uppercase protocol the releases before
    // generator options were kebab-cased recorded is still in project.json,
    // and is compared in lower case so the agent migrates rather than being
    // passed over without a word.
    it('should match a freshly generated agent recorded with protocol AG-UI', async () => {
      await addTsAgent('ag-ui');
      patchComponent(tree, 'ts-project', (component) => ({
        ...component,
        protocol: 'AG-UI',
      }));
      const generated = snapshotOf(tree, files);
      regress(tree, TS_ENTRY, TS_AGUI_ENTRY);
      regress(tree, SESSION_CACHE, SESSION_CACHE_RETRY);

      const { nextSteps } = await migration(tree);

      expect(snapshotOf(tree, files)).toEqual(generated);
      expect(nextSteps).toEqual([]);
    });

    it('should match a freshly generated agent recorded under ts#strands-agent', async () => {
      await addTsAgent('ag-ui');
      patchComponent(tree, 'ts-project', (component) => ({
        ...component,
        generator: 'ts#strands-agent',
      }));
      const generated = snapshotOf(tree, files);
      regress(tree, TS_ENTRY, TS_AGUI_ENTRY);
      regress(tree, SESSION_CACHE, SESSION_CACHE_RETRY);

      await migration(tree);

      expect(snapshotOf(tree, files)).toEqual(generated);
    });

    it('should change nothing on an agent generated by this version', async () => {
      await addTsAgent('ag-ui');
      const generated = snapshotOf(tree, files);

      const { nextSteps } = await migration(tree);

      expect(snapshotOf(tree, files)).toEqual(generated);
      expect(nextSteps).toEqual([]);
    });

    it('should be idempotent', async () => {
      await addTsAgent('ag-ui');
      regress(tree, TS_ENTRY, TS_AGUI_ENTRY);
      regress(tree, SESSION_CACHE, SESSION_CACHE_RETRY);

      await migration(tree);
      const once = snapshotOf(tree, files);
      const { nextSteps } = await migration(tree);

      expect(snapshotOf(tree, files)).toEqual(once);
      expect(nextSteps).toEqual([]);
    });

    // A working copy checked out with `core.autocrlf=true` holds the entry
    // point with CRLF line endings, which none of the multi-line anchors can
    // match. Reporting it as diverged would be a false statement about a file
    // that is byte-for-byte what the generator wrote, and would leave the user
    // to rewrite it by hand.
    it('should migrate an entry point with CRLF line endings', async () => {
      await addTsAgent('ag-ui');
      const generated = tree.read(TS_ENTRY, 'utf-8');
      regress(tree, TS_ENTRY, TS_AGUI_ENTRY);
      toCrlf(tree, TS_ENTRY);

      const { nextSteps } = await migration(tree);

      // The format pass that ends the migration normalises line endings, so
      // the result is byte-identical to a freshly generated entry point.
      expect(tree.read(TS_ENTRY, 'utf-8')).toEqual(generated);
      expect(nextSteps).toEqual([]);
    });

    // What the rewrite itself writes, which is what the file keeps if the
    // format pass that follows cannot read it.
    it('should carry CRLF line endings through the rewrite', async () => {
      await addTsAgent('ag-ui');
      regress(tree, TS_ENTRY, TS_AGUI_ENTRY);
      toCrlf(tree, TS_ENTRY);

      const outcome = await migrateTsAgUiAgent(
        tree,
        'apps/ts-project/src/agent',
      );

      expect(outcome.state).toBe('rewritten');
      const content = tree.read(TS_ENTRY, 'utf-8') ?? '';
      expect(content).toContain(AGUI_BUILDER_OPEN.replace(/\n/g, '\r\n'));
      expect(count(content, '\n')).toBe(count(content, '\r\n'));
    });

    it('should report a diverged entry point without touching it', async () => {
      await addTsAgent('ag-ui');
      regress(tree, TS_ENTRY, TS_AGUI_ENTRY);
      // An extra route inside the startup wrapper breaks its tail.
      const diverged = (tree.read(TS_ENTRY, 'utf-8') ?? '').replace(
        "  addPing(app, '/ping');",
        "  app.get('/version', (_req, res) => res.send('1'));\n  addPing(app, '/ping');",
      );
      tree.write(TS_ENTRY, diverged);

      const { nextSteps } = await migration(tree);

      expect(tree.read(TS_ENTRY, 'utf-8')).toEqual(diverged);
      expect(nextSteps).toHaveLength(1);
      expect(nextSteps[0]).toContain(TS_ENTRY);
      expect(nextSteps[0]).toContain('exits during CREATE');
    });

    it('should report a diverged session agent cache without touching it', async () => {
      await addTsAgent('http');
      regress(tree, SESSION_CACHE, SESSION_CACHE_RETRY);
      const diverged = (tree.read(SESSION_CACHE, 'utf-8') ?? '').replace(
        'pending = factory();',
        'pending = factory().then(logBuild);',
      );
      tree.write(SESSION_CACHE, diverged);

      const { nextSteps } = await migration(tree);

      expect(tree.read(SESSION_CACHE, 'utf-8')).toEqual(diverged);
      expect(nextSteps).toHaveLength(1);
      expect(nextSteps[0]).toContain(SESSION_CACHE);
    });

    // The TypeScript counterpart of the Python case above: no `protocol` on
    // the component entry at all.
    it('should leave an entry point recorded without a protocol alone', async () => {
      await addTsAgent('ag-ui');
      regress(tree, TS_ENTRY, TS_AGUI_ENTRY);
      const released = tree.read(TS_ENTRY, 'utf-8');
      patchComponent(tree, 'ts-project', ({ protocol: _, ...rest }) => rest);

      const { nextSteps } = await migration(tree);

      expect(tree.read(TS_ENTRY, 'utf-8')).toEqual(released);
      expect(nextSteps).toEqual([]);
    });

    it('should leave a protocol whose agent was never built at startup alone', async () => {
      await addTsAgent('a2a');
      const entry = 'apps/ts-project/src/agent/index.ts';
      const generated = snapshotOf(tree, [entry, SESSION_CACHE]);
      regress(tree, SESSION_CACHE, SESSION_CACHE_RETRY);

      const { nextSteps } = await migration(tree);

      expect(snapshotOf(tree, [entry, SESSION_CACHE])).toEqual(generated);
      expect(nextSteps).toEqual([]);
    });

    // A component whose entry point the user has since deleted or renamed, as
    // for a Python agent: nothing to rewrite, and nothing to report.
    it('should leave a component whose entry point is gone alone', async () => {
      addComponent(tree, 'ts-project', {
        generator: 'ts#agent',
        name: AGENT_NAME,
        path: 'src/removed',
        protocol: 'ag-ui',
      });

      const { nextSteps } = await migration(tree);

      expect(nextSteps).toEqual([]);
    });
  });

  it('should be a no-op in a workspace with no agents', async () => {
    const { nextSteps } = await migration(tree);
    expect(nextSteps).toEqual([]);
  });

  // `nextSteps` is work left for the user, not a log of what the migration
  // did, so a run that rewrote every agent it found asks for nothing.
  it('should report nothing when it rewrites every agent in the workspace', async () => {
    const httpAgent = PY_FILES['langchain-http'];
    const files = [...httpAgent.files, TS_ENTRY, SESSION_CACHE];
    await addPyAgent('langchain', 'http');
    await addTsAgent('ag-ui');
    const generated = snapshotOf(tree, files);
    await regressAll(tree, httpAgent.files, httpAgent.edits);
    regress(tree, TS_ENTRY, TS_AGUI_ENTRY);
    regress(tree, SESSION_CACHE, SESSION_CACHE_RETRY);

    const { nextSteps } = await migration(tree);

    expect(snapshotOf(tree, files)).toEqual(generated);
    expect(nextSteps).toEqual([]);
  });

  // One agent migrates and another has diverged: the user reads only the entry
  // asking something of them, with nothing about the agent already dealt with.
  it('should report only the agent it could not migrate', async () => {
    const httpAgent = PY_FILES['langchain-http'];
    await addPyAgent('langchain', 'http');
    await addTsAgent('ag-ui');
    const generated = snapshotOf(tree, httpAgent.files);
    await regressAll(tree, httpAgent.files, httpAgent.edits);
    regress(tree, TS_ENTRY, TS_AGUI_ENTRY);
    regress(tree, SESSION_CACHE, SESSION_CACHE_RETRY);
    // An extra route inside the startup wrapper breaks its tail.
    tree.write(
      TS_ENTRY,
      (tree.read(TS_ENTRY, 'utf-8') ?? '').replace(
        "  addPing(app, '/ping');",
        "  app.get('/version', (_req, res) => res.send('1'));\n  addPing(app, '/ping');",
      ),
    );

    const { nextSteps } = await migration(tree);

    expect(snapshotOf(tree, httpAgent.files)).toEqual(generated);
    expect(nextSteps).toHaveLength(1);
    expect(nextSteps[0]).toContain(TS_ENTRY);
  });

  describe('observability#langfuse', () => {
    const recordLangfuse = (tree: Tree) =>
      addComponent(tree, 'py-project', {
        generator: 'observability#langfuse',
        name: 'agent',
        path: 'proj_py_project/agent',
      });

    it('should name the files to regenerate for an experimental langfuse agent', async () => {
      await addPyAgent('strands', 'http');
      recordLangfuse(tree);
      tree.write(
        `${PY_DIR}/langfuse_telemetry.py`,
        'raise RuntimeError("Could not load Langfuse credentials. ...")\n',
      );

      const { nextSteps } = await migration(tree);

      expect(nextSteps).toHaveLength(1);
      expect(nextSteps[0]).toContain(`${PY_DIR}/langfuse_telemetry.py`);
      // All three paths are workspace-root relative, so the user can act on
      // them from one place.
      expect(nextSteps[0]).toContain(
        'apps/py-project/package/agent/langfuse_main.py',
      );
      expect(nextSteps[0]).toContain(
        'apps/py-project/tests/test_agent_langfuse.py',
      );
      expect(nextSteps[0]).toContain('observability#langfuse is experimental');
    });

    // A workspace that has already regenerated these files holds telemetry
    // that tolerates the startup failure, so there is nothing left to ask for.
    it('should say nothing about telemetry that already tolerates the failure', async () => {
      await addPyAgent('strands', 'http');
      recordLangfuse(tree);
      tree.write(
        `${PY_DIR}/langfuse_telemetry.py`,
        'def initialize():\n    pass\n',
      );

      const { nextSteps } = await migration(tree);

      expect(nextSteps).toEqual([]);
    });

    // The component is recorded against the project, not the file, so a
    // workspace that has deleted the telemetry outright still reaches here.
    it('should say nothing about telemetry that is gone', async () => {
      await addPyAgent('strands', 'http');
      recordLangfuse(tree);

      const { nextSteps } = await migration(tree);

      expect(tree.exists(`${PY_DIR}/langfuse_telemetry.py`)).toBe(false);
      expect(nextSteps).toEqual([]);
    });
  });
});
