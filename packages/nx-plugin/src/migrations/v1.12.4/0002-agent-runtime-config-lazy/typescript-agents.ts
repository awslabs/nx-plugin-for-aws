/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { joinPathFragments, type Tree } from '@nx/devkit';
import { normalizeNewlines, restoreNewlines } from '../../../ts/rdb/utils.js';
import { applyGritQL, matchGritQL } from '../../../utils/ast.js';
import { type Outcome, REWRITTEN, skipped, UNCHANGED } from './outcome.js';

/**
 * The shared per-session agent cache every TypeScript Strands agent in the
 * workspace imports. Hardcoded rather than read from the generator: a
 * migration matches the paths workspaces were generated with, which must stay
 * fixed even if the generator's current layout changes later.
 */
const SESSION_AGENT_CACHE =
  'packages/common/agent-connection/src/core/with-session-id-strands.ts';

/**
 * The AG-UI entry point built its agent before `app.listen`, inside a
 * `void (async () => { ... })()` wrapper.
 *
 * The two anchors below are literal text rather than GritQL patterns. The
 * wrapper's body holds the user's own agent wiring, which has to survive
 * verbatim, and the tail holds a template literal — a GritQL snippet cannot
 * contain `${...}`, which fails to parse rather than failing to match. Both
 * anchors are the exact text this generator wrote, so an entry point the user
 * edited across either of them does not contain it and is left alone.
 */
export const AGUI_WRAPPER_OPEN = `void (async () => {
  const agent = await getAgent();`;

export const AGUI_BUILDER_OPEN = `const buildAgentApp = async (): Promise<Express> => {
  const agent = await getAgent();`;
export const AGUI_WRAPPER_TAIL = `  // Built up manually (mirroring createStrandsApp's defaults) rather than via createStrandsApp
  // https://github.com/ag-ui-protocol/ag-ui/blob/main/integrations/aws-strands/typescript/src/server.ts
  const app = express();
  app.use(cors({ origin: '*', credentials: true }));
  app.use(express.json({ limit: '50mb' }));

  addPing(app, '/ping');
  addCapabilities(app, '/capabilities', { agent: aguiAgent });

  app.use(sessionIdMiddleware);

  addStrandsExpressEndpoint(app, aguiAgent, { path: '/invocations' });

  app.listen(PORT, HOST, () => {
    console.log(\`AG-UI server listening on \${HOST}:\${PORT}\`);
  });
})();`;

export const AGUI_LAZY_TAIL = `  const agentApp = express();
  addCapabilities(agentApp, '/capabilities', { agent: aguiAgent });
  addStrandsExpressEndpoint(agentApp, aguiAgent, { path: '/invocations' });
  return agentApp;
};

let pendingAgentApp: Promise<Express> | undefined;

// The agent is built by the first request that needs it, not at startup:
// building it reads runtime configuration, which is not yet deployed while
// AgentCore creates this runtime. A failed build is discarded rather than
// cached, so the next request builds again.
const getAgentApp = (): Promise<Express> => {
  pendingAgentApp ??= buildAgentApp().catch((error) => {
    pendingAgentApp = undefined;
    throw error;
  });
  return pendingAgentApp;
};

// Hands the request to the agent sub-app, building the agent first if this is
// the request that needs it built.
const serveFromAgent: RequestHandler = (req, res, next) => {
  getAgentApp().then(
    (agentApp) => agentApp(req, res, next),
    (error) => {
      // Logged as well as handed to express: its default handler omits the
      // stack when NODE_ENV=production, so a build failure would otherwise
      // reach no log group.
      console.error('Failed to build the agent', error);
      next(error);
    },
  );
};

// Built up manually (mirroring createStrandsApp's defaults) rather than via createStrandsApp
// https://github.com/ag-ui-protocol/ag-ui/blob/main/integrations/aws-strands/typescript/src/server.ts
const app = express();
app.use(cors({ origin: '*', credentials: true }));
app.use(express.json({ limit: '50mb' }));

addPing(app, '/ping');

app.use(sessionIdMiddleware);

// Registered for each method and path the agent sub-app owns, so every other
// request answers 404 without building an agent. Registered on \`app\` rather
// than mounted with \`app.use(path, ...)\`, which strips the matched path from
// \`req.url\` and so leaves the sub-app nothing of its own to match.
app.post('/invocations', serveFromAgent);
app.get('/capabilities', serveFromAgent);

app.listen(PORT, HOST, () => {
  console.log(\`AG-UI server listening on \${HOST}:\${PORT}\`);
});`;

export const EXPRESS_IMPORT = "import express from 'express'";
export const EXPRESS_TYPE_IMPORT =
  "import express, { type Express, type RequestHandler } from 'express';";

/** What the user has to do by hand for an entry point left alone, and why. */
const divergedEntry = (file: string): string =>
  `${file} no longer matches the shape this version wrote, so it was left alone. The agent there is still built before the server listens, which reads the \`agentcore\` runtime configuration. AgentCore publishes that configuration after creating the runtimes it names, so the deployed runtime exits during CREATE. Build the agent on the first request that needs it instead, as the ts#agent generator's ag-ui template now does.`;

/**
 * Move the AG-UI agent build off the startup path, keeping the agent wiring
 * between the two anchors exactly as the user has it.
 *
 * The anchors are matched against Unix line endings, since a working copy
 * checked out with `core.autocrlf=true` holds the file with CRLF ones and no
 * multi-line anchor could match it there. The file's own line endings go back
 * when it is written, which is what it keeps if the format pass that follows
 * cannot read it; that pass otherwise normalises them, as generation does.
 */
export const migrateTsAgUiAgent = async (
  tree: Tree,
  dir: string,
): Promise<Outcome> => {
  const entry = joinPathFragments(dir, 'index.ts');
  if (!tree.exists(entry)) {
    return UNCHANGED;
  }
  const original = tree.read(entry, 'utf-8') ?? '';
  const contents = normalizeNewlines(original);
  if (contents.includes(AGUI_BUILDER_OPEN)) {
    return UNCHANGED;
  }
  if (
    !contents.includes(AGUI_WRAPPER_OPEN) ||
    !contents.includes(AGUI_WRAPPER_TAIL) ||
    !(await matchGritQL(tree, entry, `\`${EXPRESS_IMPORT}\``))
  ) {
    return skipped(divergedEntry(entry));
  }

  // GritQL rewrites a span of the file it reads, so it reads the normalised
  // content rather than reintroducing CRLF into the replaced import.
  tree.write(entry, contents);
  await applyGritQL(
    tree,
    entry,
    `\`${EXPRESS_IMPORT}\` => \`${EXPRESS_TYPE_IMPORT}\``,
  );
  const rewritten = (tree.read(entry, 'utf-8') ?? '')
    .replace(AGUI_WRAPPER_OPEN, () => AGUI_BUILDER_OPEN)
    .replace(AGUI_WRAPPER_TAIL, () => AGUI_LAZY_TAIL);
  tree.write(entry, restoreNewlines(rewritten, original));
  return REWRITTEN;
};

const PENDING_ASSIGNMENT = '`pending = factory();`';

export const PENDING_RETRY = `// A build that rejects is dropped rather than cached, so the next call
      // for this session builds again. Building reads runtime configuration,
      // which is not yet deployed while AgentCore creates this runtime.
      pending = factory().catch((error) => {
        agents.delete(sid);
        throw error;
      });`;

/** What the user has to do by hand when the session cache is left alone. */
const divergedSessionCache = (file: string): string =>
  `${file} no longer matches the shape this version wrote, so it was left alone. It caches the pending agent before the build settles and never drops a rejected one, so the first build failure on a session id is replayed for the life of the process. Discard a rejected build from the cache instead, as the ts#agent generator's agent-connection template now does.`;

/**
 * Stop the shared per-session agent cache from keeping a rejected build.
 *
 * The file is shared by every TypeScript Strands agent in the workspace, so it
 * is found by its path rather than through a component's metadata.
 */
export const migrateSessionAgentCache = async (
  tree: Tree,
): Promise<Outcome> => {
  const file = SESSION_AGENT_CACHE;
  if (!tree.exists(file)) {
    return UNCHANGED;
  }
  const contents = tree.read(file, 'utf-8') ?? '';
  if (contents.includes('agents.delete(sid)')) {
    return UNCHANGED;
  }
  if (!(await matchGritQL(tree, file, PENDING_ASSIGNMENT))) {
    return skipped(divergedSessionCache(file));
  }
  await applyGritQL(
    tree,
    file,
    `${PENDING_ASSIGNMENT} => raw\`${PENDING_RETRY}\``,
  );
  return REWRITTEN;
};
