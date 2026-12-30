/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  getProjects,
  type MigrationReturnObject,
  type ProjectConfiguration,
  type TargetConfiguration,
  type Tree,
  updateProjectConfiguration,
} from '@nx/devkit';
import { declareDependencies } from '../../../utils/declared-dependencies.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import {
  addComponentTargetToProjectTarget,
  type ComponentMetadata,
} from '../../../utils/nx.js';
import {
  addEmulateTarget,
  EMULATE_TARGET,
  emulateTargetBlocker,
  SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
} from '../../../utils/shared-emulator-scripts.js';

/**
 * Python MCP servers gained an `emulate` target: each server's own
 * `<server>-serve` command, run against AWS Emulator on the user's machine
 * rather than a deployed account, plus a project-level `emulate` that starts
 * every server in the project the way `dev` does.
 *
 * A server is a component rather than a project, so several share one project
 * and each is migrated on its own. One whose `<server>-serve` target no longer
 * matches the shape the generator produced is left alone and reported: guessing
 * a command would give the user a target that fails when they run it. The
 * reported sentence does not presuppose a `<server>-serve` target, since one of
 * the things it reports is that there is none — the correction
 * `add-py-api-emulate-target` made for the project-level case.
 *
 * Order against the other migrations in this release, with one exception below,
 * does not matter. The only state shared with them is the vended
 * `packages/common/scripts/src/emulator/` package, which `addEmulateTarget`
 * writes `KeepExisting` from one set of templates, and nothing here reads what
 * another migration wrote.
 *
 * The exception is `add-py-api-emulate-target`, which must run first on a
 * project holding both a Python API and an MCP server, because its
 * already-migrated guard is the presence of the project-level `emulate` target:
 * were this migration to go first it would leave a bare aggregator there and the
 * API's own `serve` command would never be wrapped. It does run first. `nx
 * migrate` sorts by version and then by the rank of the commit that first added
 * each migration's `metadata.json` (`scripts/utils/migration-commit-order.ts`),
 * and that migration's add commit, `02595e366`, is an ancestor of this one's, so
 * its rank is strictly lower whether the two ship in the same release or it
 * ships first.
 *
 * The new targets are appended rather than the project's whole target map being
 * re-sorted, which is what the TypeScript counterpart does. `ts#mcp-server`
 * writes `sortObjectKeys(mcpTargets)` (since `be819bad0`) and `py#mcp-server`
 * never has, so sorting here would reorder every target a Python project has,
 * most of which this release does not touch, and would still not match what the
 * generator writes. Appending does match it: a project with one server comes out
 * key for key as a fresh generate leaves it. With two or more servers the key
 * order differs — a fresh generate interleaves each server's `emulate` with that
 * server's own targets, where this appends them after everything — and that is
 * left alone, since Nx reads `targets` as a map and reproducing the interleaving
 * would mean reconstructing the order the servers were generated in.
 *
 * How to write a migration:
 * - https://nx.dev/docs/kb/migration-generators
 * - What `nextSteps` means: https://nx.dev/docs/reference/devkit/MigrationReturnObject
 */

/**
 * The generator ids a workspace can have recorded for a Python MCP server.
 * Hardcoded rather than imported from the generator: a migration matches the
 * ids workspaces recorded at generation time, which must stay fixed even if the
 * generator's current id changes later. `py#mcp-server` has carried this one id
 * since it was added (`fe3e3d18e`, v0.42.0), so there is no earlier spelling to
 * match.
 *
 * The cohort this reaches begins at v0.57.0. `2d90e57dd` is the single commit
 * that both renamed the HTTP target to `<prefix>-serve` and added the
 * `addComponentGeneratorMetadata` call, recording the prefix as the entry's
 * `name`. Before it the targets were `<prefix>-serve-stdio`,
 * `<prefix>-serve-http` and `<prefix>-inspect` and the generator wrote no
 * component metadata at all, so that cohort has neither an entry to find nor a
 * `<prefix>-serve` target to wrap.
 */
const PY_MCP_SERVER_GENERATOR_IDS = ['py#mcp-server'];

/**
 * The executors a `<server>-serve` target this migration will wrap may run
 * under. The generator writes `nx:run-commands`; `@nxlv/python:run-commands` is
 * accepted too, for a server moved onto it by hand, because that executor
 * activates the project's virtual environment and then delegates to Nx's own
 * `run-commands` implementation with the options untouched. The command shape
 * is what `addEmulateTarget` reads, and both executors read it the same way.
 */
const SERVE_EXECUTORS = ['nx:run-commands', '@nxlv/python:run-commands'];

/**
 * The emulator scripts' own dependencies, declared here rather than taken from
 * the generator so a later change to what the generator owns cannot turn this
 * migration into a silent no-op.
 */
const DEPENDENCIES = declareDependencies()({
  ts: [...SHARED_EMULATOR_SCRIPTS_DEPENDENCIES],
});

/**
 * Why this server's serve target cannot be wrapped, or undefined when it can.
 * The command shape is decided by `emulateTargetBlocker`, the same function the
 * generator throws on, so the two cannot drift: a target this says nothing
 * about is one `addEmulateTarget` will accept.
 *
 * The three cases before that check are reported separately because each sends
 * the user somewhere different: no such target at all, one that records no
 * executor, and one some third executor runs. The middle case gets its own
 * message because Nx infers `nx:run-commands` for a target spelled with
 * `command` alone, so telling that user their target is on the wrong executor
 * would name the very executor Nx uses — the same correction
 * `add-py-api-emulate-target` carries.
 */
const serveBlocker = (
  serve: TargetConfiguration | undefined,
  serveTargetName: string,
): string | undefined => {
  if (!serve) {
    return `it has no '${serveTargetName}' target`;
  }
  if (!serve.executor) {
    return `its '${serveTargetName}' target records no executor, so this migration cannot tell which of ${SERVE_EXECUTORS.join(' or ')} would run the command`;
  }
  if (!SERVE_EXECUTORS.includes(serve.executor)) {
    return `its '${serveTargetName}' target is not run by ${SERVE_EXECUTORS.join(' or ')}`;
  }
  return emulateTargetBlocker(serve, serveTargetName);
};

/** Every MCP server component a project records, in the order it recorded them. */
const mcpServerComponents = (
  project: ProjectConfiguration,
): ComponentMetadata[] =>
  (
    (project.metadata as { components?: ComponentMetadata[] } | undefined)
      ?.components ?? []
  ).filter((component) =>
    PY_MCP_SERVER_GENERATOR_IDS.includes(component.generator),
  );

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];

  for (const [projectName, project] of getProjects(tree)) {
    let migrated = false;

    for (const component of mcpServerComponents(project)) {
      // The component's name is its target prefix, recorded by every version of
      // the generator that has written component metadata.
      const serverName = component.name;
      if (!serverName) {
        nextSteps.push(
          `Add an '${EMULATE_TARGET}' target to the MCP server in ${projectName} by hand if you want to run it against AWS Emulator — its component metadata records no name, so the targets to read and write could not be named.`,
        );
        continue;
      }

      const emulateTargetName = `${serverName}-${EMULATE_TARGET}`;
      // Already migrated, so a re-run changes nothing.
      if (project.targets?.[emulateTargetName]) continue;

      const serveTargetName = `${serverName}-serve`;
      const blocker = serveBlocker(
        project.targets?.[serveTargetName],
        serveTargetName,
      );
      if (blocker) {
        nextSteps.push(
          `Add an '${emulateTargetName}' target to ${projectName} by hand if you want to run ${serverName} against AWS Emulator — the command to wrap could not be read, because ${blocker}.`,
        );
        continue;
      }

      await addEmulateTarget(
        tree,
        {
          project,
          sourceTargetName: serveTargetName,
          targetName: emulateTargetName,
        },
        DEPENDENCIES,
      );
      addComponentTargetToProjectTarget(
        project.targets,
        emulateTargetName,
        EMULATE_TARGET,
      );
      migrated = true;
    }

    if (migrated) {
      updateProjectConfiguration(tree, projectName, project);
    }
  }

  await formatFilesInSubtree(tree);

  return { nextSteps };
}
