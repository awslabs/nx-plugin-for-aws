/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateFiles } from '@nx/devkit';
import { createTree } from '@nx/devkit/testing';
import ts from 'typescript';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

/**
 * Drives the generated AG-UI entry point as a running server.
 *
 * Text assertions cannot show that `/ping` answers with no agent built, that a
 * rejected build is retried, that two concurrent first requests share one
 * build, or — the invariant a wider registration would break silently — that
 * the agent is reached only through the method and path pairs its sub-app
 * owns. Replacing the two registrations with `app.use(serveFromAgent)`, the
 * obvious simplification, keeps every `toContain` in `generator.spec.ts` green
 * and fails the four cases here that require an unowned method or path to
 * answer without building an agent.
 *
 * `express`, `cors` and `@ag-ui/aws-strands` are not dependencies of this repo,
 * so the rendered module imports stand-ins written into a temporary
 * `node_modules`. The express stand-in models the four behaviours the entry
 * point relies on, each of them checked against express 5.2.1: layers run in
 * registration order, a layer that answers the request ends the chain, a
 * handler registered through `get`/`post` matches its exact method and path
 * without rewriting `req.url`, and `use` without a path matches every request.
 */
const EXPRESS_STUB = `export const listening = [];

export const reset = () => {
  listening.length = 0;
};

const createApp = () => {
  const layers = [];
  const app = (req, res, done) => {
    let index = 0;
    const next = (error) => {
      if (error !== undefined) {
        done(error);
        return;
      }
      while (index < layers.length) {
        const layer = layers[index++];
        if (!layer.matches(req)) continue;
        layer.handle(req, res, next);
        return;
      }
      done();
    };
    next();
  };
  const route = (method, path, handle) => {
    layers.push({
      matches: (req) => req.path === path && req.method === method,
      handle,
    });
    return app;
  };
  app.use = (handle) => {
    layers.push({ matches: () => true, handle });
    return app;
  };
  app.get = (path, handle) => route('GET', path, handle);
  app.post = (path, handle) => route('POST', path, handle);
  app.listen = (port, host, callback) => {
    listening.push({ app, port, host });
    callback?.();
    return { close: () => {} };
  };
  return app;
};

const express = () => createApp();
express.json = () => (_req, _res, next) => next();
export default express;
`;

const CORS_STUB = `export default () => (_req, _res, next) => next();\n`;

const STRANDS_AGENT_STUB = `export class StrandsAgent {
  constructor(options) {
    this.name = options.name;
    this.agent = options.agent;
    this.config = options.config;
  }
}
`;

/**
 * The server helpers the entry point mounts. `addPing` answers a health check
 * without touching an agent, as the published one does; the other two register
 * the routes the agent sub-app owns.
 */
const STRANDS_SERVER_STUB = `export const addPing = (app, path) =>
  app.get(path, (_req, res) => res.status(200).json({ status: 'healthy' }));
export const addCapabilities = (app, path, { agent }) =>
  app.get(path, (_req, res) =>
    res.status(200).json({ capabilities: agent.name }),
  );
export const addStrandsExpressEndpoint = (app, agent, { path }) =>
  app.post(path, (_req, res) => res.status(200).json({ ran: agent.name }));
`;

const AGENT_CONNECTION_STUB = `export class ModelErrorLoggingPlugin {}
export class ToolErrorLoggingPlugin {}
`;

/** Counts builds and lets a test choose what each one does. */
const AGENT_STUB = `const working = async () => ({ initialize: async () => {} });

export const builds = [];
let factory = working;

export const setAgent = (next) => {
  factory = next;
};

export const reset = () => {
  builds.length = 0;
  factory = working;
};

export const getAgent = () => {
  const attempt = builds.length;
  builds.push(attempt);
  return factory(attempt);
};
`;

const SESSION_STUB = `export const getSessionManager = () => ({});\n`;

const SESSION_MIDDLEWARE_STUB = `export const sessionIdMiddleware = (_req, _res, next) => next();\n`;

const AGENT_CONNECTION_IMPORT = '@proj/agent-connection';

/** Renders the AG-UI entry point for the ESM flavour and transpiles it. */
const renderEntry = (): string => {
  const tree = createTree();
  generateFiles(tree, join(import.meta.dirname, 'files', 'ag-ui'), 'rendered', {
    esm: true,
    agentNameClassName: 'MyAgent',
    agentConnectionImport: AGENT_CONNECTION_IMPORT,
  });
  const rendered = tree.read(join('rendered', 'index.ts'), 'utf-8');
  if (rendered === null) {
    throw new Error('The ag-ui template did not produce index.ts');
  }
  return ts.transpileModule(rendered, {
    compilerOptions: { module: ts.ModuleKind.ESNext },
  }).outputText;
};

const writePackage = (dir: string, name: string, files: [string, string][]) => {
  const packageDir = join(dir, 'node_modules', ...name.split('/'));
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    join(packageDir, 'package.json'),
    `${JSON.stringify(
      {
        name,
        version: '0.0.0',
        type: 'module',
        exports: Object.fromEntries(
          files.map(([file]) => [
            file === 'index.mjs' ? '.' : `./${file.replace(/\.mjs$/, '')}`,
            `./${file}`,
          ]),
        ),
      },
      null,
      2,
    )}\n`,
  );
  for (const [file, content] of files) {
    writeFileSync(join(packageDir, file), content);
  }
};

type Next = (error?: unknown) => void;
type Handler = (req: unknown, res: unknown, next: Next) => void;

interface ExpressStub {
  listening: { app: Handler; port: number; host: string }[];
  reset: () => void;
}

interface AgentStub {
  builds: number[];
  setAgent: (factory: (attempt: number) => Promise<unknown>) => void;
  reset: () => void;
}

interface Answer {
  status?: number;
  body?: unknown;
  error?: unknown;
  unhandled?: boolean;
}

/** Sends one request through the entry point's express app. */
const request = (app: Handler, method: string, path: string): Promise<Answer> =>
  new Promise<Answer>((resolve) => {
    const res = {
      statusCode: undefined as number | undefined,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(body: unknown) {
        resolve({ status: this.statusCode, body });
        return this;
      },
    };
    app({ method, path, url: path, headers: {} }, res, (error?: unknown) =>
      resolve(error === undefined ? { unhandled: true } : { error }),
    );
  });

describe('ts#agent ag-ui entry point', () => {
  let moduleDir: string;
  let express: ExpressStub;
  let agent: AgentStub;
  let imported = 0;

  beforeAll(async () => {
    moduleDir = mkdtempSync(join(import.meta.dirname, '.tmp-ag-ui-entry-'));
    writeFileSync(join(moduleDir, 'package.json'), '{ "type": "module" }\n');
    writePackage(moduleDir, 'express', [['index.mjs', EXPRESS_STUB]]);
    writePackage(moduleDir, 'cors', [['index.mjs', CORS_STUB]]);
    writePackage(moduleDir, '@ag-ui/aws-strands', [
      ['index.mjs', STRANDS_AGENT_STUB],
      ['server.mjs', STRANDS_SERVER_STUB],
    ]);
    writePackage(moduleDir, AGENT_CONNECTION_IMPORT, [
      ['index.mjs', AGENT_CONNECTION_STUB],
    ]);
    writeFileSync(join(moduleDir, 'agent.js'), AGENT_STUB);
    writeFileSync(join(moduleDir, 'session.js'), SESSION_STUB);
    mkdirSync(join(moduleDir, 'middleware'), { recursive: true });
    writeFileSync(
      join(moduleDir, 'middleware', 'session-id-middleware.js'),
      SESSION_MIDDLEWARE_STUB,
    );
    writeFileSync(join(moduleDir, 'index.js'), renderEntry());

    express = (await import(
      pathToFileURL(join(moduleDir, 'node_modules', 'express', 'index.mjs'))
        .href
    )) as ExpressStub;
    agent = (await import(
      pathToFileURL(join(moduleDir, 'agent.js')).href
    )) as AgentStub;
  });

  afterAll(() => {
    rmSync(moduleDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    express.reset();
    agent.reset();
  });

  /**
   * A fresh copy of the entry point, so each test starts with nothing cached.
   * The query makes a new module; the stubs it imports by relative path and by
   * name are shared, which is how the test sees its builds.
   */
  const startServer = async (): Promise<Handler> => {
    imported += 1;
    await import(
      `${pathToFileURL(join(moduleDir, 'index.js')).href}?case=${imported}`
    );
    expect(express.listening).toHaveLength(1);
    return express.listening[0].app;
  };

  // AgentCore starts the runtime process while it creates the runtime, and only
  // the `/ping` health check has to answer during CREATE. Building the agent
  // reads runtime configuration that is not deployed yet, so the health check
  // must answer without it.
  it('should answer the health check with no agent built', async () => {
    const app = await startServer();
    expect(agent.builds).toHaveLength(0);

    const answer = await request(app, 'GET', '/ping');

    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ status: 'healthy' });
    expect(agent.builds).toHaveLength(0);
  });

  it('should serve an invocation from the agent the first one builds', async () => {
    const app = await startServer();

    const first = await request(app, 'POST', '/invocations');
    const second = await request(app, 'POST', '/invocations');

    expect(first.body).toEqual({ ran: 'MyAgent' });
    expect(second.body).toEqual({ ran: 'MyAgent' });
    // One build, reused: the agent is cached once it is built.
    expect(agent.builds).toHaveLength(1);
  });

  it('should serve capabilities from the same lazily built agent', async () => {
    const app = await startServer();

    const answer = await request(app, 'GET', '/capabilities');

    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ capabilities: 'MyAgent' });
    expect(agent.builds).toHaveLength(1);
  });

  // A request the agent sub-app cannot serve cannot be served whatever the
  // agent is, so building one for it spends an AppConfig read and an MCP
  // handshake on traffic that ends in a 404 — anything a scanner tries.
  it.each([
    ['GET', '/favicon.ico'],
    ['GET', '/invocations'],
    ['DELETE', '/invocations'],
    ['POST', '/capabilities'],
  ])('should not build the agent for %s %s', async (method, path) => {
    const app = await startServer();

    const answer = await request(app, method, path);

    expect(answer.unhandled).toBe(true);
    expect(agent.builds).toHaveLength(0);
  });

  // Building reads runtime configuration, which AgentCore publishes after
  // creating the runtime that reads it. Caching the first rejection would fail
  // every later invocation for the life of the process, even once the
  // configuration is live.
  it('should build again after a failed build instead of caching it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      agent.setAgent(async (attempt) => {
        if (attempt === 0) {
          throw new Error('runtime config not deployed');
        }
        return { initialize: async () => {} };
      });
      const app = await startServer();

      const failed = await request(app, 'POST', '/invocations');
      const retried = await request(app, 'POST', '/invocations');

      // Handed to express, which answers the request, and logged, since its
      // default handler omits the stack when NODE_ENV=production.
      expect((failed.error as Error).message).toBe(
        'runtime config not deployed',
      );
      expect(logged).toHaveBeenCalledWith(
        'Failed to build the agent',
        expect.objectContaining({ message: 'runtime config not deployed' }),
      );
      expect(retried.body).toEqual({ ran: 'MyAgent' });
      expect(agent.builds).toHaveLength(2);
    } finally {
      logged.mockRestore();
    }
  });

  // The pending build is cached, not the built agent, so requests that arrive
  // while the first build is in flight wait for it rather than starting their
  // own.
  it('should share one build between concurrent first requests', async () => {
    let release: () => void = () => {};
    agent.setAgent(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ initialize: async () => {} });
        }),
    );
    const app = await startServer();

    const answers = Promise.all([
      request(app, 'POST', '/invocations'),
      request(app, 'POST', '/invocations'),
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(agent.builds).toHaveLength(1);
    release();

    for (const answer of await answers) {
      expect(answer.body).toEqual({ ran: 'MyAgent' });
    }
    expect(agent.builds).toHaveLength(1);
  });
});
