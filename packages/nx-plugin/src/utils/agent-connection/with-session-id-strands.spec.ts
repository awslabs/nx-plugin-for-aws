/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateFiles } from '@nx/devkit';
import { createTree } from '@nx/devkit/testing';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Renders a vended agent-connection template, with EJS resolved for the ESM
 * flavour, and transpiles it to JavaScript.
 */
const transpile = (sourceDir: string, fileName: string): string => {
  const tree = createTree();
  generateFiles(
    tree,
    join(import.meta.dirname, 'files', sourceDir),
    'rendered',
    { esm: true },
  );
  const rendered = tree.read(join('rendered', fileName), 'utf-8');
  if (rendered === null) {
    throw new Error(`Template did not produce ${fileName}`);
  }
  return ts.transpileModule(rendered, {
    compilerOptions: { module: ts.ModuleKind.ESNext },
  }).outputText;
};

interface Agent {
  invoke: (prompt: string) => Promise<unknown>;
}

interface WithSessionIdModule {
  withSessionId: (factory: () => Promise<Agent>) => Agent;
}

interface SessionContextModule {
  runWithSessionId: <T>(sessionId: string, callback: () => T) => T;
}

describe('withSessionId', () => {
  let moduleDir: string;
  let withSessionId: WithSessionIdModule['withSessionId'];
  let runWithSessionId: SessionContextModule['runWithSessionId'];

  beforeAll(async () => {
    // The template subclasses `Agent` from `@strands-agents/sdk`, a bare
    // specifier, so the module is written next to this spec rather than
    // imported from a `data:` url, which has no location to resolve
    // `node_modules` against.
    moduleDir = mkdtempSync(
      join(import.meta.dirname, '.tmp-agent-connection-session-'),
    );
    writeFileSync(join(moduleDir, 'package.json'), '{ "type": "module" }\n');
    writeFileSync(
      join(moduleDir, 'session-context.mjs'),
      transpile('core-runtime-config', 'session-context.ts'),
    );
    writeFileSync(
      join(moduleDir, 'with-session-id-strands.mjs'),
      transpile('core-strands/base', 'with-session-id-strands.ts').replaceAll(
        './session-context.js',
        './session-context.mjs',
      ),
    );
    withSessionId = (
      (await import(
        pathToFileURL(join(moduleDir, 'with-session-id-strands.mjs')).href
      )) as WithSessionIdModule
    ).withSessionId;
    runWithSessionId = (
      (await import(
        pathToFileURL(join(moduleDir, 'session-context.mjs')).href
      )) as SessionContextModule
    ).runWithSessionId;
  });

  afterAll(() => {
    rmSync(moduleDir, { recursive: true, force: true });
  });

  it('should build one agent per session and reuse it', async () => {
    const built: string[] = [];
    const agent = withSessionId(async () => {
      built.push('built');
      return { invoke: async () => 'ok' };
    });

    await runWithSessionId('session-a', async () => {
      expect(await agent.invoke('first')).toBe('ok');
      expect(await agent.invoke('second')).toBe('ok');
    });
    await runWithSessionId('session-b', () => agent.invoke('third'));

    expect(built).toHaveLength(2);
  });

  // Building an agent reads runtime configuration, which AgentCore publishes
  // after creating the runtime that reads it. Caching the first rejection would
  // replay that failure for the life of the process, so every later invocation
  // on the session would fail even once the configuration is live.
  it('should build again after a failed build instead of replaying it', async () => {
    let attempts = 0;
    const agent = withSessionId(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('runtime config not deployed');
      }
      return { invoke: async () => `agent ${attempts}` };
    });

    await runWithSessionId('session-c', async () => {
      await expect(agent.invoke('first')).rejects.toThrow(
        'runtime config not deployed',
      );
      expect(await agent.invoke('retry')).toBe('agent 2');
      expect(await agent.invoke('cached')).toBe('agent 2');
    });

    expect(attempts).toBe(2);
  });

  it('should leave another session agent alone when one build fails', async () => {
    const attempts: string[] = [];
    const agent = withSessionId(async () => {
      const index = attempts.length;
      attempts.push('attempt');
      if (index === 1) {
        throw new Error('only the second build fails');
      }
      return { invoke: async () => `agent ${index}` };
    });

    await runWithSessionId('session-d', async () => {
      expect(await agent.invoke('first')).toBe('agent 0');
    });
    await runWithSessionId('session-e', async () => {
      await expect(agent.invoke('second')).rejects.toThrow(
        'only the second build fails',
      );
    });

    // The first session keeps the agent it built; only the failed one rebuilds.
    await runWithSessionId('session-d', async () => {
      expect(await agent.invoke('again')).toBe('agent 0');
    });
    await runWithSessionId('session-e', async () => {
      expect(await agent.invoke('retry')).toBe('agent 2');
    });
    expect(attempts).toHaveLength(3);
  });
});
