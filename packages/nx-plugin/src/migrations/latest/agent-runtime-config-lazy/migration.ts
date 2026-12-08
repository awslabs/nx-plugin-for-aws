/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  getProjects,
  joinPathFragments,
  type MigrationReturnObject,
  type Tree,
} from '@nx/devkit';
import { formatFilesInSubtree } from '../../../utils/format.js';
import type { ComponentMetadata } from '../../../utils/nx.js';
import type { Outcome } from './outcome.js';
import { migratePythonAgent } from './python-agents.js';
import {
  migrateSessionAgentCache,
  migrateTsAgUiAgent,
} from './typescript-agents.js';

/**
 * Build agents on the first request that needs them, so a deployed runtime no
 * longer reads runtime configuration while it starts.
 *
 * Bedrock AgentCore starts a runtime's process while it creates the runtime,
 * and fails CREATE when that process exits. The `agentcore` runtime-config
 * namespace holds the runtime ARNs, so its AppConfig deployment is created
 * after the runtimes themselves and does not exist yet at that point. An agent
 * built while the app starts reads that namespace through its checkpointer, and
 * through every connected MCP, gateway or A2A client, so the process exits and
 * the runtime never comes up.
 *
 * How to write a migration:
 * - https://nx.dev/docs/kb/migration-generators
 * - What `nextSteps` means: https://nx.dev/docs/reference/devkit/MigrationReturnObject
 *
 * Guardrails:
 * - Pattern-match before writing: every file is checked against all of the
 *   shapes its rewrites need before any of them is applied, so a file that has
 *   diverged is left exactly as it was and reported through `nextSteps`.
 * - Idempotent: each file is skipped outright once it holds the lazy accessor
 *   this writes, so a second run reports nothing and changes nothing.
 * - Format what is written: `formatFilesInSubtree` at the end. It also runs
 *   ruff's F401 fix, which is what removes the imports the deleted `lifespan`
 *   handlers were the only users of.
 *
 * `observability#langfuse` reads the same namespace at startup and is not
 * rewritten here: it is an experimental generator, which CONTRIBUTING.md
 * exempts from migrations, and its vended test pins the contract of the
 * `initialize` call being changed. Such a workspace gets a `nextSteps` entry
 * naming the files to delete and regenerate instead.
 */

/**
 * Every id a Python agent has been recorded under. `py#agent` was
 * `py#strands-agent` until v0.117.0, and nothing rewrites the id a project
 * recorded at generation time, so that cohort still carries the old one.
 *
 * For this migration the old id is inert, and kept as the default rather than
 * because it reaches anyone. The rename shipped before generator enum values
 * were kebab-cased, and stored metadata was never rewritten (read sites
 * lowercase instead), so a component recorded under the old id holds
 * `protocol: 'AG-UI'` and neither branch below, which compares against
 * `'ag-ui'`, matches it. Such a workspace is also several template shapes back
 * — its AG-UI entry point built the agent at module import through
 * `create_strands_app` — so none of the anchors here would match its files
 * either. The preceding `py-agent-lifespan-construction` migration filtered on
 * the current id alone, which is why it is still on that shape.
 */
const PY_AGENT_GENERATORS = ['py#agent', 'py#strands-agent'];

/** Every id a TypeScript agent has been recorded under, for the same reasons. */
const TS_AGENT_GENERATORS = ['ts#agent', 'ts#strands-agent'];

const LANGFUSE_GENERATOR = 'observability#langfuse';

const langfuseNote = (
  projectRoot: string,
  dir: string,
  agentFolder: string,
): string =>
  `${dir}/langfuse_telemetry.py reads its Langfuse credentials from the \`agentcore\` runtime configuration while the process starts, and AgentCore publishes that configuration after creating the runtimes it names, so the deployed runtime exits during CREATE. observability#langfuse is experimental, so its generated files are not migrated: delete ${dir}/langfuse_telemetry.py, the matching ${joinPathFragments(projectRoot, 'package', agentFolder, 'langfuse_main.py')} and ${joinPathFragments(projectRoot, 'tests', `test_${agentFolder}_langfuse.py`)}, then re-run \`nx g @aws/nx-plugin:observability#langfuse\` to regenerate them with the startup failure tolerated and retried.`;

const rewrittenSummary = (count: number): string =>
  `${count === 1 ? 'One agent in this workspace now builds' : `${count} agents in this workspace now build`} on the first request that needs them rather than while the process starts. The \`/ping\` health check answers before the agent exists, so a deployed runtime reports healthy before it can serve a request, and the first invocation after a cold start pays for the build.`;

/** A component's directory, from a path recorded on either platform. */
const componentDir = (projectRoot: string, path: string): string =>
  joinPathFragments(projectRoot, ...path.split(/[\\/]/));

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const skipped: string[] = [];
  let rewritten = 0;

  const record = async (outcome: Promise<Outcome>): Promise<void> => {
    const result = await outcome;
    if (result.state === 'skipped') {
      skipped.push(result.note);
    } else if (result.state === 'rewritten') {
      rewritten += 1;
    }
  };

  for (const project of getProjects(tree).values()) {
    const components: ComponentMetadata[] =
      (project.metadata as { components?: ComponentMetadata[] } | undefined)
        ?.components ?? [];

    for (const component of components) {
      if (!component.path) {
        continue;
      }
      const dir = componentDir(project.root, component.path);

      if (PY_AGENT_GENERATORS.includes(component.generator)) {
        await record(
          migratePythonAgent(
            tree,
            dir,
            component.framework ?? 'strands',
            component.protocol,
          ),
        );
      } else if (
        TS_AGENT_GENERATORS.includes(component.generator) &&
        component.protocol === 'ag-ui'
      ) {
        await record(migrateTsAgUiAgent(tree, dir));
      } else if (component.generator === LANGFUSE_GENERATOR) {
        const telemetry = joinPathFragments(dir, 'langfuse_telemetry.py');
        if (
          (tree.read(telemetry, 'utf-8') ?? '').includes(
            'Could not load Langfuse credentials',
          )
        ) {
          skipped.push(
            langfuseNote(
              project.root,
              dir,
              component.path.split(/[\\/]/).pop() ?? 'agent',
            ),
          );
        }
      }
    }
  }

  // Shared by every TypeScript Strands agent, so migrated once per workspace
  // and not counted among the agents above.
  const sessionCache = await migrateSessionAgentCache(tree);
  if (sessionCache.state === 'skipped') {
    skipped.push(sessionCache.note);
  }

  await formatFilesInSubtree(tree);

  return {
    nextSteps:
      rewritten > 0 ? [rewrittenSummary(rewritten), ...skipped] : skipped,
  };
}
