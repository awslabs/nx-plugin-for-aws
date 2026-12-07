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

const FAST_MCP_NOTE =
  "FastMCP turns on a localhost only Host header check when its host is 127.0.0.1, so a deployed Python MCP server rejects the runtime's requests unless the runtime sets HOST=0.0.0.0.";

const unrecognisedEntry = (entry: string) =>
  `${entry} does not match the shape this version wrote, so it was left alone. To listen only on this machine, bind it to process.env.HOST (os.environ.get("HOST") in Python) defaulting to '127.0.0.1', and set HOST=0.0.0.0 wherever it runs deployed.`;

const skippedEntry = (server: Server, reason: string) =>
  `${server.entry} was left alone because ${reason}. Set HOST=0.0.0.0 in the runtime environment variables first, then bind the server to HOST defaulting to '127.0.0.1'.${server.python ? ` ${FAST_MCP_NOTE}` : ''}`;

const rewrittenEntry = (server: Server) =>
  `${server.entry} now listens on 127.0.0.1 when run locally, so it accepts connections only from this machine.${server.runtimes.length > 0 ? ' Its deployed runtime sets HOST=0.0.0.0.' : ''} If you reach it locally from a virtual machine, a container or another machine, set HOST=0.0.0.0 on its serve and dev targets${server.python ? ' and pass --host 0.0.0.0 to uvicorn' : ''}.`;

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
      return `${file} does not match the runtime environment shape this version wrote, so HOST=0.0.0.0 could not be added`;
    }
  }
  return undefined;
};

const carryHost = async (tree: Tree, server: Server, nextSteps: string[]) => {
  for (const { file, carrier } of server.runtimes) {
    if ((await carrier.state(tree, file)) === 'addable') {
      await carrier.add(tree, file);
    }
  }

  if (!server.dockerfile) {
    return;
  }
  const { file, anchor } = server.dockerfile;
  const state = dockerfileHostState(tree, file, anchor);
  if (state === 'addable') {
    addDockerfileHost(tree, file, anchor);
  } else if (state !== 'set') {
    nextSteps.push(
      `${file} could not be given ENV HOST=0.0.0.0. The runtime environment already sets it on AgentCore, but add it to the Dockerfile if you run the image anywhere else.`,
    );
  }
};

const migrateServer = async (
  tree: Tree,
  server: Server,
  nextSteps: string[],
) => {
  const targetsChanged = server.uvicornTargets
    ? dropOpenUvicornHost(
        tree,
        server.uvicornTargets.project,
        server.uvicornTargets.targets,
      )
    : false;
  if (!tree.exists(server.entry)) {
    return;
  }

  const { state, shape } = await firstVendedShape(
    tree,
    server.entry,
    server.shapes,
  );
  if (state === 'unrecognised') {
    nextSteps.push(unrecognisedEntry(server.entry));
    return;
  }

  const blocker = await runtimeBlocker(tree, server);
  if (blocker && state === 'vended') {
    nextSteps.push(skippedEntry(server, blocker));
    return;
  }
  if (blocker) {
    nextSteps.push(
      `${server.entry} reads HOST, but ${blocker}. Make sure the deployed runtime sets HOST=0.0.0.0.${server.python ? ` ${FAST_MCP_NOTE}` : ''}`,
    );
    return;
  }

  await carryHost(tree, server, nextSteps);
  if (shape) {
    await shape.rewrite(tree, server.entry);
  }
  if (shape || targetsChanged) {
    nextSteps.push(rewrittenEntry(server));
  }
};

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];

  for (const server of findServers(tree)) {
    await migrateServer(tree, server, nextSteps);
  }

  await formatFilesInSubtree(tree);

  return { nextSteps };
}
