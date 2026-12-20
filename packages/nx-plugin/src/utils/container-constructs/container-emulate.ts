/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type {
  ProjectConfiguration,
  TargetConfiguration,
  Tree,
} from '@nx/devkit';
import {
  type DependencyDeclaration,
  forDependencies,
  type MustDeclare,
} from '../declared-dependencies.js';
import { addComponentTargetToProjectTarget } from '../nx.js';
import {
  addEmulateTarget,
  EMULATE_TARGET,
  type SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
} from '../shared-emulator-scripts.js';

/**
 * The container's `serve` target with its local-dev wiring taken off, which is
 * what the `emulate` target is derived from.
 *
 * `<prefix>-serve` is a container's local-dev target, unlike every other
 * generator's `serve`: it sets `LOCAL_DEV` itself, and a container connection
 * hangs the connected data store's `dev` target off it so that store's local
 * container starts with the service. Under the emulator the vended clients take
 * the branch they take deployed — a connected DynamoDB table is created in the
 * emulator by its own contributor, and the emulator runs no database engine at
 * all — so neither the variable nor those containers belong on `emulate`.
 *
 * Dropping the dependencies is what stops those containers starting. Dropping
 * `LOCAL_DEV` changes nothing at run time, since the emulator scripts clear it
 * from the environment they start the command with anyway; it keeps the target
 * honest about what it runs with.
 */
const serveWithoutLocalDevWiring = (
  serve: TargetConfiguration,
): TargetConfiguration => {
  const { dependsOn: _localDevStores, ...rest } = serve;
  const { LOCAL_DEV: _localDev, ...env } = serve.options?.env ?? {};
  return {
    ...rest,
    ...(serve.options && {
      options: {
        ...serve.options,
        ...(serve.options.env && { env }),
      },
    }),
  };
};

export interface AddContainerEmulateTargetOptions {
  /** The project the container is a component of. */
  readonly project: ProjectConfiguration;
  /**
   * The targets the component generator is assembling, written in place. The
   * project's own targets when the caller writes them directly.
   */
  readonly targets: Record<string, TargetConfiguration>;
  /** The component's target prefix, eg `orders` for `orders-serve`. */
  readonly targetPrefix: string;
}

/**
 * Adds a container component's `<prefix>-emulate` target — its own
 * `<prefix>-serve` command, run against AWS Emulator on this machine rather
 * than a deployed account — and aggregates it under the project-level
 * `emulate`, the way `<prefix>-serve` is aggregated under `dev`.
 *
 * Shared by the `ts#container` and `py#container` generators and the migrations
 * that backfill the target, so a migrated workspace and a freshly generated one
 * cannot disagree about what the target holds.
 *
 * Throws when `<prefix>-serve` is not a command the emulator script can spawn,
 * which is a generator bug; a migration must check `emulateTargetBlocker`
 * itself and report instead, since it cannot abort part-way through a
 * workspace.
 */
export async function addContainerEmulateTarget<
  const D extends DependencyDeclaration,
>(
  tree: Tree,
  { project, targets, targetPrefix }: AddContainerEmulateTargetOptions,
  declaration: D & MustDeclare<typeof SHARED_EMULATOR_SCRIPTS_DEPENDENCIES, D>,
): Promise<void> {
  const serveTargetName = `${targetPrefix}-serve`;
  const emulateTargetName = `${targetPrefix}-${EMULATE_TARGET}`;

  // `addEmulateTarget` reads the source target out of the project it is given
  // and writes the emulate target back into the same record, so the stripped
  // serve target goes in through a copy and the result is read back out of it.
  // The copy holds the emulate target that is already there, if any, which is
  // what lets the call keep whatever a connection generator put on it.
  const derivedFrom = {
    ...targets,
    [serveTargetName]: serveWithoutLocalDevWiring(targets[serveTargetName]),
  };
  await addEmulateTarget(
    tree,
    {
      project: { ...project, targets: derivedFrom },
      sourceTargetName: serveTargetName,
      targetName: emulateTargetName,
    },
    forDependencies<typeof SHARED_EMULATOR_SCRIPTS_DEPENDENCIES>(declaration),
  );
  targets[emulateTargetName] = derivedFrom[emulateTargetName];

  addComponentTargetToProjectTarget(targets, emulateTargetName, EMULATE_TARGET);
}
