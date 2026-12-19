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
  normalizeTargetKeyOrder,
  type TargetDependency,
} from '../../../utils/nx.js';
import { sortObjectKeys } from '../../../utils/object.js';
import {
  addEmulateTarget,
  EMULATE_TARGET,
  emulateTargetBlocker,
  SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
} from '../../../utils/shared-emulator-scripts.js';

/**
 * Python API projects gained an `emulate` target: their own `serve` command,
 * run against AWS Emulator on the user's machine rather than a deployed
 * account. Both infrastructure variants are covered — the Lambda ones, whose
 * `serve` runs `fastapi dev`, and `http-ecs`, whose `serve` runs the
 * container's own entry point with its port in the environment.
 *
 * The target is derived from `serve`, so a project whose `serve` target no
 * longer matches the shape the generator produced is left alone and reported:
 * guessing a command would give the user a target that fails when they run it.
 *
 * Any project already connected to one of these APIs then gains the matching
 * `emulate` dependency, so running its `emulate` starts the API's — the edge
 * `connection` writes when both targets exist at generation time. See
 * `mirrorEmulateDependencies` for why that also settles this migration's order
 * against `add-react-website-emulate-target`.
 *
 * How to write a migration:
 * - https://nx.dev/docs/kb/migration-generators
 * - What `nextSteps` means: https://nx.dev/docs/reference/devkit/MigrationReturnObject
 */

/**
 * The generator ids a workspace can have recorded for a Python API. The
 * factory at `src/py/fast-api/generator` has carried this one id since before
 * v0.28.0, when projects began recording their generator id at all, so there
 * is no legacy-id cohort. The public `py#api` generator delegates to it and
 * records nothing of its own.
 */
const PY_API_GENERATOR_IDS = ['py#fast-api'];

/**
 * The executors a `serve` target this migration will wrap may run under.
 * Python projects serve through `@nxlv/python:run-commands`, which activates
 * the project's virtual environment and then delegates to Nx's own
 * `run-commands` implementation with the options untouched. `nx:run-commands`
 * is accepted too, for a project moved onto it by hand: the command shape is
 * what `addEmulateTarget` reads, and both executors read it the same way.
 */
const SERVE_EXECUTORS = ['@nxlv/python:run-commands', 'nx:run-commands'];

/**
 * The emulator scripts' own dependencies, declared here rather than taken from
 * the generator so a later change to what the generator owns cannot turn this
 * migration into a silent no-op.
 */
const DEPENDENCIES = declareDependencies()({
  ts: [...SHARED_EMULATOR_SCRIPTS_DEPENDENCIES],
});

/**
 * Why this project's `serve` target cannot be wrapped, or undefined when it
 * can, phrased as a clause the `nextSteps` sentence below completes. The
 * command shape is decided by `emulateTargetBlocker`, the same function the
 * generator throws on, so the two cannot drift: a project this says nothing
 * about is one `addEmulateTarget` will accept.
 *
 * A project with no `serve` target at all is reported separately from one whose
 * `serve` another executor runs, since telling a user their `serve` is on the
 * wrong executor when they have no `serve` sends them looking for something
 * that is not there.
 */
const serveBlocker = (
  serve: TargetConfiguration | undefined,
): string | undefined => {
  if (!serve) {
    return `it has no 'serve' target`;
  }
  if (!serve.executor || !SERVE_EXECUTORS.includes(serve.executor)) {
    return `its 'serve' target is not run by ${SERVE_EXECUTORS.join(' or ')}`;
  }
  return emulateTargetBlocker(serve);
};

/**
 * The projects a `dependsOn` entry names, as an array whatever it holds. Nx
 * accepts one project as a bare string and allows the key to be absent, and an
 * entry naming nothing is an entry this migration has nothing to mirror for.
 * The caller has already dropped the plain-target-name entries, so only the
 * object form reaches here.
 */
const dependencyProjects = (
  dependency: Exclude<
    NonNullable<TargetConfiguration['dependsOn']>[number],
    string
  >,
): string[] => {
  const { projects } = dependency;
  return typeof projects === 'string' ? [projects] : (projects ?? []);
};

/**
 * Whether this `emulate` dependency is the mirror of that `dev` one: the same
 * plain target name, or the same projects with `emulate` in place of `dev`.
 * Projects are compared as a list whichever way each side spells them, so the
 * bare-string form and the one-element array form match.
 */
const mirrors = (emulate: TargetDependency, dev: TargetDependency): boolean => {
  if (typeof emulate === 'string' || typeof dev === 'string') {
    return emulate === dev;
  }
  if (emulate.target !== EMULATE_TARGET) {
    return false;
  }
  const named = dependencyProjects(dev);
  const mirrored = dependencyProjects(emulate);
  return (
    mirrored.length === named.length &&
    mirrored.every((name, index) => name === named[index])
  );
};

/**
 * Where the mirror of `dev.dependsOn[devIndex]` belongs in `emulate.dependsOn`:
 * after the mirrors of every earlier `dev` entry that `emulate` already
 * carries.
 *
 * Appending would not do. `add-react-website-emulate-target` carries a
 * website's plain target names over to `emulate` and leaves out the project
 * edge, so appending that edge afterwards puts it *after* the client-generation
 * targets, while a generated workspace — and the same pair of migrations run
 * the other way round — has it before them. Nx reads `dependsOn` as a set, so
 * this changes nothing at run time; it is what makes the migrated workspace
 * match the generated one, which is what a migration is for.
 */
const mirrorIndex = (
  emulate: readonly TargetDependency[],
  dev: readonly TargetDependency[],
  devIndex: number,
): number => {
  let index = 0;
  for (const earlier of dev.slice(0, devIndex)) {
    if (emulate.some((entry) => mirrors(entry, earlier))) {
      index += 1;
    }
  }
  return index;
};

/**
 * Gives every project connected to one of these APIs the `emulate` edge its
 * `dev` target already has, so running the connected project's `emulate`
 * starts the API's too — the edge `connection` writes when both targets exist
 * at generation time.
 *
 * This is what makes the migration safe in any order against
 * `add-react-website-emulate-target`, which adds a website's `emulate` target
 * and mirrors `dev`'s edges onto it. That migration leaves out any project
 * that has no `emulate` target yet, so a website migrated before this one is
 * left with no edge to its Python API. Running it the other way round, the
 * website migration finds the target this one added and writes the edge
 * itself, and this pass then finds it already there. Either way the edge lands
 * where `mirrorIndex` puts it, which is where the connection generator puts it.
 *
 * Only an edge naming projects that *all* now have a continuous `emulate`
 * target is mirrored, matching both the connection generator and the website
 * migration: naming one that cannot run would give the user a broken target.
 */
const mirrorEmulateDependencies = (tree: Tree, emulating: string[]): void => {
  const projects = getProjects(tree);
  const canEmulate = (name: string): boolean =>
    Boolean(projects.get(name)?.targets?.[EMULATE_TARGET]?.continuous);

  for (const [projectName, project] of projects) {
    if (!project.targets?.[EMULATE_TARGET]) continue;

    const dependsOn = () =>
      JSON.stringify(project.targets[EMULATE_TARGET].dependsOn ?? []);
    const before = dependsOn();
    const dev = project.targets.dev?.dependsOn ?? [];
    for (const [devIndex, dependency] of dev.entries()) {
      if (typeof dependency === 'string' || dependency.target !== 'dev') {
        continue;
      }
      const named = dependencyProjects(dependency);
      // Only an edge this run is responsible for, so a `dev` edge to something
      // else that has gained an `emulate` target elsewhere is left to whatever
      // owns it.
      if (!named.some((name) => emulating.includes(name))) continue;
      if (!named.every(canEmulate)) continue;

      const target = project.targets[EMULATE_TARGET];
      const existing = target.dependsOn ?? [];
      if (existing.some((entry) => mirrors(entry, dependency))) continue;
      // Replaced rather than mutated, so a target that had no `dependsOn`
      // gains one only when there is something to put in it.
      const next = [...existing];
      next.splice(mirrorIndex(existing, dev, devIndex), 0, {
        ...dependency,
        target: EMULATE_TARGET,
      });
      project.targets[EMULATE_TARGET] = normalizeTargetKeyOrder({
        ...target,
        dependsOn: next,
      });
    }
    // Written only when the edge was genuinely missing, so a workspace that
    // already has it keeps its `project.json` byte for byte.
    if (dependsOn() !== before) {
      updateProjectConfiguration(tree, projectName, {
        ...project,
        targets: sortObjectKeys(project.targets),
      });
    }
  }
};

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];
  /** Every Python API that has an `emulate` target once this has run. */
  const emulating: string[] = [];

  for (const [projectName, project] of getProjects(tree)) {
    const generator = (project.metadata as { generator?: string } | undefined)
      ?.generator;
    if (!generator || !PY_API_GENERATOR_IDS.includes(generator)) continue;

    // Already migrated, so a re-run changes nothing.
    if (project.targets?.[EMULATE_TARGET]) {
      emulating.push(projectName);
      continue;
    }

    const blocker = serveBlocker(project.targets?.serve);
    if (blocker) {
      nextSteps.push(
        `Add an '${EMULATE_TARGET}' target to ${projectName} by hand if you want to run it against AWS Emulator — the command to wrap could not be read from it, because ${blocker}.`,
      );
      continue;
    }

    await addEmulateTarget(
      tree,
      { project: project as ProjectConfiguration },
      DEPENDENCIES,
    );

    updateProjectConfiguration(tree, projectName, {
      ...project,
      targets: sortObjectKeys(project.targets),
    });
    emulating.push(projectName);
  }

  if (emulating.length > 0) {
    mirrorEmulateDependencies(tree, emulating);
  }

  await formatFilesInSubtree(tree);

  return { nextSteps };
}
