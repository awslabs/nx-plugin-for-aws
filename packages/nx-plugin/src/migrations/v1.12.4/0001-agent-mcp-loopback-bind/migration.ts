/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type { MigrationReturnObject, Tree } from '@nx/devkit';
import { formatFilesInSubtree } from '../../../utils/format.js';
import { firstVendedShape } from './entry-files.js';
import { addDockerfileHost, dockerfileHostState } from './runtime-host.js';
import { findServers, type Server } from './servers.js';
import { dropOpenUvicornHost } from './uvicorn-targets.js';

/** Binds each vended local server to 127.0.0.1 only after its deployed runtime carries HOST=0.0.0.0, and skips and reports any server whose files or runtime it does not recognise. */

const FAST_MCP_NOTE =
  "FastMCP turns on a localhost only Host header check when its host is 127.0.0.1, so a deployed Python MCP server rejects the runtime's requests unless the runtime sets HOST=0.0.0.0.";

const unrecognisedEntry = (entry: string) =>
  `${entry} does not match the shape this version wrote, so it was left alone. To listen only on this machine, bind it to process.env.HOST (os.environ.get("HOST") in Python) defaulting to '127.0.0.1', and set HOST=0.0.0.0 wherever it runs deployed.`;

const unrecognisedRuntime = (file: string) =>
  `${file} does not match the runtime environment shape this version wrote, so HOST=0.0.0.0 could not be added`;

const skippedEntry = (server: Server, reason: string) =>
  `${server.entry} was left alone because ${reason}. Set HOST=0.0.0.0 in the runtime environment variables first, then bind the server to HOST defaulting to '127.0.0.1'.${server.python ? ` ${FAST_MCP_NOTE}` : ''}`;

const unboundRuntime = (server: Server, reason: string) =>
  `${server.entry} reads HOST, but ${reason}. Make sure the deployed runtime sets HOST=0.0.0.0.${server.python ? ` ${FAST_MCP_NOTE}` : ''}`;

const rewrittenSummary = (servers: Server[]) =>
  `These servers now listen on 127.0.0.1 when run locally, so they accept connections only from this machine: ${servers.map(({ entry }) => entry).join(', ')}.${servers.some(({ runtimes }) => runtimes.length > 0) ? ' Each deployed runtime among them now sets HOST=0.0.0.0.' : ''} If you reach one locally from a virtual machine, a container or another machine, set HOST=0.0.0.0 on its serve and dev targets${servers.some(({ python }) => python) ? ', and for a Python MCP server pass --host 0.0.0.0 to uvicorn' : ''}.`;

const runtimeBlocker = async (
  tree: Tree,
  server: Server,
): Promise<string | undefined> => {
  if (server.expectsRuntime && server.runtimes.length === 0) {
    return 'no runtime infrastructure for it was found to carry HOST=0.0.0.0';
  }
  for (const { file, carrier } of server.runtimes) {
    const state = await carrier.state(tree, file);
    if (state === 'conflict') {
      return `${file} already sets HOST to an address other than 0.0.0.0`;
    }
    if (state === 'unrecognised') {
      return unrecognisedRuntime(file);
    }
  }
  return undefined;
};

const addRuntimeHost = async (
  tree: Tree,
  server: Server,
): Promise<string | undefined> => {
  const originals = server.runtimes.map(
    ({ file }) => [file, tree.read(file)] as const,
  );
  for (const { file, carrier } of server.runtimes) {
    const addable = (await carrier.state(tree, file)) === 'addable';
    if (addable && !(await carrier.add(tree, file))) {
      for (const [original, content] of originals) {
        if (content !== null) {
          tree.write(original, content);
        }
      }
      return unrecognisedRuntime(file);
    }
  }
  return undefined;
};

const addDockerHost = (tree: Tree, server: Server, nextSteps: string[]) => {
  if (!server.dockerfile) {
    return;
  }
  const { file, anchor } = server.dockerfile;
  const state = dockerfileHostState(tree, file);
  if (state === 'set') {
    return;
  }
  if (state === 'conflict' || !addDockerfileHost(tree, file, anchor)) {
    nextSteps.push(
      `${file} could not be given ENV HOST=0.0.0.0. The runtime environment already sets it on AgentCore, but add it to the Dockerfile if you run the image anywhere else.`,
    );
  }
};

const migrateServer = async (
  tree: Tree,
  server: Server,
  nextSteps: string[],
): Promise<boolean> => {
  if (!tree.exists(server.entry)) {
    return false;
  }

  const { state, shape } = await firstVendedShape(
    tree,
    server.entry,
    server.shapes,
  );
  if (state === 'unrecognised') {
    nextSteps.push(unrecognisedEntry(server.entry));
    return false;
  }

  const blocker =
    (await runtimeBlocker(tree, server)) ??
    (await addRuntimeHost(tree, server));
  if (blocker) {
    nextSteps.push(
      state === 'vended'
        ? skippedEntry(server, blocker)
        : unboundRuntime(server, blocker),
    );
    return false;
  }

  addDockerHost(tree, server, nextSteps);
  const targetsChanged = server.uvicornTargets
    ? dropOpenUvicornHost(
        tree,
        server.uvicornTargets.project,
        server.uvicornTargets.targets,
      )
    : false;
  if (shape) {
    await shape.rewrite(tree, server.entry);
  }
  return Boolean(shape) || targetsChanged;
};

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const skipped: string[] = [];
  const rewritten: Server[] = [];

  for (const server of findServers(tree)) {
    if (await migrateServer(tree, server, skipped)) {
      rewritten.push(server);
    }
  }

  await formatFilesInSubtree(tree);

  return {
    nextSteps:
      rewritten.length > 0
        ? [rewrittenSummary(rewritten), ...skipped]
        : skipped,
  };
}
