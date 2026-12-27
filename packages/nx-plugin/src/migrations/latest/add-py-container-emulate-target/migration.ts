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
import { addContainerEmulateTarget } from '../../../utils/container-constructs/container-emulate.js';
import { declareDependencies } from '../../../utils/declared-dependencies.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import type { ComponentMetadata } from '../../../utils/nx.js';
import { sortObjectKeys } from '../../../utils/object.js';
import {
  EMULATE_TARGET,
  emulateTargetBlocker,
  SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
} from '../../../utils/shared-emulator-scripts.js';

/**
 * Python container services gained an `emulate` target: each service's own
 * `<service>-serve` command, run against AWS Emulator on the user's machine
 * rather than a deployed account, plus a project-level `emulate` that starts
 * every service in the project the way `dev` does.
 *
 * The target carries no `LOCAL_DEV` and none of `<service>-serve`'s
 * dependencies, which is what the generator writes too — both come from the
 * one helper the generator calls, so a migrated workspace and a freshly
 * generated one cannot disagree. `<service>-serve` is a container's local-dev
 * target, and under the emulator the vended clients take the branch they take
 * deployed instead, so neither the variable nor the local data store a
 * connection starts belongs on `emulate`.
 *
 * A service whose `<service>-serve` target no longer matches the shape the
 * generator produced is left alone and reported: guessing a command would give
 * the user a target that fails when they run it. One whose serve target is gone
 * is skipped silently instead — that is what the `py#fast-api --infra=http-ecs`
 * surgery leaves behind, and such a project already has an `emulate` target
 * wrapping the same server, so there is nothing for the user to do.
 *
 * Order against the other migrations in this release does not matter. The only
 * state shared with them is the vended `packages/common/scripts/src/emulator/`
 * package, which `addEmulateTarget` writes `KeepExisting` from one set of
 * templates, and nothing here reads what another migration wrote.
 *
 * One thing that does depend on run order, and is left as it is: a Python
 * project can hold an MCP server beside a container service, and
 * `add-py-mcp-server-emulate-target` backfills that server's target the same
 * way. Each appends to the project-level `emulate`'s `dependsOn`, so on such a
 * project the **set** of entries converges with a freshly generated workspace
 * and their **order** is the order the migrations ran rather than the order the
 * user created the components in. Nothing depends on that order — Nx reads
 * `dependsOn` as a set — and sorting it here would make this migration disagree
 * with the generator, which appends through the same helper.
 *
 * How to write a migration:
 * - https://nx.dev/docs/kb/migration-generators
 * - What `nextSteps` means: https://nx.dev/docs/reference/devkit/MigrationReturnObject
 */

/**
 * The generator ids a workspace can have recorded for a Python container
 * service. Hardcoded rather than imported from the generator: a migration
 * matches the ids workspaces recorded at generation time, which must stay fixed
 * even if the generator's current id changes later. `py#container` has carried
 * this one id since it was added in v1.7.0, so there is no earlier spelling to
 * match.
 */
const PY_CONTAINER_GENERATOR_IDS = ['py#container'];

/**
 * The executors a `<service>-serve` target this migration will wrap may run
 * under. The generator writes `nx:run-commands`; `@nxlv/python:run-commands` is
 * accepted too, for a service moved onto it by hand, because that executor
 * activates the project's virtual environment and then delegates to Nx's own
 * `run-commands` implementation with the options untouched. The command shape
 * is what `addContainerEmulateTarget` reads, and both executors read it the
 * same way.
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
 * Why this service's serve target cannot be wrapped, or undefined when it can.
 * The command shape is decided by `emulateTargetBlocker`, the same function the
 * generator throws on, so the two cannot drift: a target this says nothing
 * about is one `addContainerEmulateTarget` will accept.
 *
 * A target that records no executor gets its own message rather than being
 * called the wrong executor's: Nx infers `nx:run-commands` for a target spelled
 * with `command` alone, so that wording would name the very executor Nx uses.
 */
const serveBlocker = (
  serve: TargetConfiguration,
  serveTargetName: string,
): string | undefined => {
  if (!serve.executor) {
    return `its '${serveTargetName}' target records no executor, so this migration cannot tell which of ${SERVE_EXECUTORS.join(' or ')} would run the command`;
  }
  if (!SERVE_EXECUTORS.includes(serve.executor)) {
    return `its '${serveTargetName}' target is not run by ${SERVE_EXECUTORS.join(' or ')}`;
  }
  return emulateTargetBlocker(serve, serveTargetName);
};

/** Every container service a project records, in the order it recorded them. */
const containerComponents = (
  project: ProjectConfiguration,
): ComponentMetadata[] =>
  (
    (project.metadata as { components?: ComponentMetadata[] } | undefined)
      ?.components ?? []
  ).filter((component) =>
    PY_CONTAINER_GENERATOR_IDS.includes(component.generator),
  );

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];

  for (const [projectName, project] of getProjects(tree)) {
    let migrated = false;

    for (const component of containerComponents(project)) {
      // The component's name is its target prefix, recorded by every version of
      // the generator that has written component metadata.
      const serviceName = component.name;
      if (!serviceName) {
        nextSteps.push(
          `Add an '${EMULATE_TARGET}' target to the container service in ${projectName} by hand if you want to run it against AWS Emulator — its component metadata records no name, so the targets to read and write could not be named.`,
        );
        continue;
      }

      const emulateTargetName = `${serviceName}-${EMULATE_TARGET}`;
      // Already migrated, so a re-run changes nothing.
      if (project.targets?.[emulateTargetName]) continue;

      const serveTargetName = `${serviceName}-serve`;
      const targets = project.targets;
      const serve = targets?.[serveTargetName];
      // An API generator put in front of the service — `py#fast-api` with
      // `--infra=http-ecs` — deletes the service's serve target, because the
      // API project's own serve target runs the same entry point. That project
      // already has the `emulate` target wrapping it, so there is nothing to
      // add and nothing for the user to do.
      if (!targets || !serve) continue;

      const blocker = serveBlocker(serve, serveTargetName);
      if (blocker) {
        nextSteps.push(
          `Add an '${emulateTargetName}' target to ${projectName} by hand if you want to run ${serviceName} against AWS Emulator — the command to wrap could not be read, because ${blocker}.`,
        );
        continue;
      }

      await addContainerEmulateTarget(
        tree,
        { project, targets, targetPrefix: serviceName },
        DEPENDENCIES,
      );
      migrated = true;
    }

    if (migrated) {
      updateProjectConfiguration(tree, projectName, {
        ...project,
        // Sorted because the generator sorts: `py#container` writes
        // `sortObjectKeys(project.targets)` on every run, so a migrated
        // workspace reaches the key order a fresh generate leaves.
        targets: sortObjectKeys(project.targets),
      });
    }
  }

  await formatFilesInSubtree(tree);

  return { nextSteps };
}
