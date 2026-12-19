/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { isDeepStrictEqual } from 'node:util';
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
import { kebabCase } from '../../../utils/names.js';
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
 * Three cases, reported separately because each sends the user somewhere
 * different: no `serve` target at all, a `serve` with no executor recorded —
 * which is a target spelled with `command` alone, and Nx infers
 * `nx:run-commands` for it, so saying it is on the wrong executor would name
 * the very executor Nx uses — and a `serve` some third executor runs.
 */
const serveBlocker = (
  serve: TargetConfiguration | undefined,
): string | undefined => {
  if (!serve) {
    return `it has no 'serve' target`;
  }
  if (!serve.executor) {
    return `its 'serve' target records no executor, so this migration cannot tell that ${SERVE_EXECUTORS[0]} would run the command`;
  }
  if (!SERVE_EXECUTORS.includes(serve.executor)) {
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
 * plain target name, or the same projects and `params` with `emulate` in place
 * of `dev`. Projects are compared as a list whichever way each side spells
 * them, so the bare-string form and the one-element array form match, and
 * `params` is compared the way `targetDependencyEquals` compares it — an edge
 * that forwards arguments is not the mirror of one that ignores them.
 */
const mirrors = (emulate: TargetDependency, dev: TargetDependency): boolean => {
  if (typeof emulate === 'string' || typeof dev === 'string') {
    return emulate === dev;
  }
  if (emulate.target !== EMULATE_TARGET || emulate.params !== dev.params) {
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
 * Whether `emulate` already carries this `dev` entry: either its mirror, or the
 * entry itself copied across unchanged. `add-react-website-emulate-target`
 * renames only the entries whose target is `dev`, so anything else on a
 * website's `dev` — a `{ projects: [...], target: 'build' }` a user added —
 * reaches `emulate` as it stands and still counts as carried over.
 */
const carriedOver = (
  emulate: readonly TargetDependency[],
  dev: TargetDependency,
): boolean =>
  emulate.some((entry) => mirrors(entry, dev) || isDeepStrictEqual(entry, dev));

/**
 * Where the mirror of `dev.dependsOn[devIndex]` belongs in `emulate.dependsOn`:
 * after every earlier `dev` entry that `emulate` already carries.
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
    if (carriedOver(emulate, earlier)) {
      index += 1;
    }
  }
  return index;
};

/**
 * The client-generation targets a connection to this API puts on a connected
 * website's `dev`, or undefined when the API records no `apiName` to derive
 * them from.
 *
 * `addOpenApiReactClient` builds both names from the API project's own
 * `metadata.apiName` (`utils/connection/open-api/react.ts:117-118`, and
 * `py/fast-api/react/generator.ts:54` for where the name comes from), so the
 * same derivation finds them here. Nothing is invented from them: a name is
 * carried over only when the project's `dev` target actually has it.
 */
const clientGenTargets = (
  api: ProjectConfiguration | undefined,
): string[] | undefined => {
  const apiName = (api?.metadata as { apiName?: string } | undefined)?.apiName;
  if (!apiName) {
    return undefined;
  }
  const generate = `generate:${kebabCase(apiName)}-client`;
  return [generate, `watch-${generate}`];
};

/**
 * Gives every project connected to one of these APIs the `emulate` edge its
 * `dev` target already has, so running the connected project's `emulate`
 * starts the API's too — the edge `connection` writes when both targets exist
 * at generation time, together with the client-generation targets it writes
 * beside that edge.
 *
 * `add-react-website-emulate-target` is what adds a website's `emulate` target,
 * and it mirrors `dev`'s edges onto it — but it leaves out any edge naming a
 * project that has no `emulate` target yet, silently, so a website it has
 * already run on names no Python API. This pass is what repairs that, and two
 * cohorts need it:
 *
 * - A workspace **already on v1.15.0 or later**, which is where that migration
 *   shipped (`21339bb09` is an ancestor of the v1.15.0, v1.15.1 and v1.16.0
 *   tags). `nx migrate` gates a migration on `installed < version`, so that
 *   workspace never runs it again and this pass is the only thing that will
 *   ever add the edge. That is the larger cohort, not the tie case below. A
 *   website generated there has an `emulate` target with no `dependsOn` at all
 *   (`ts/react-website/app/generator.ts`), and connecting it to a Python API
 *   that had no `emulate` target put *nothing* on `emulate` — neither the edge
 *   nor the client-generation targets (`connection/local-dev.ts`). Both halves
 *   are restored here, or `nx emulate <website>` would start a website whose
 *   generated client was never written, the client directory being gitignored.
 * - A workspace on an **earlier** version, which runs both. The website
 *   migration is stamped 1.15.0 and this one carries the pending release, and
 *   `nx migrate` sorts ascending by version, so the website migration goes
 *   first and this pass finds the edge missing. Were the two ever to share a
 *   version, commit order would decide and the website migration was committed
 *   first, so it still goes first; and in the reverse order it would find the
 *   target this migration added and write the edge itself.
 *
 * Either way each entry lands where `mirrorIndex` puts it, which is its own
 * index in `dev` — so `emulate.dependsOn` ends up `dev.dependsOn` with the edge
 * targets renamed, exactly as a fresh generate leaves it.
 *
 * Only an edge naming projects that *all* now have a continuous `emulate`
 * target is mirrored, matching both the connection generator and the website
 * migration: naming one that cannot run would give the user a broken target.
 */
const mirrorEmulateDependencies = (
  tree: Tree,
  emulating: string[],
  nextSteps: string[],
): void => {
  const projects = getProjects(tree);
  const canEmulate = (name: string): boolean =>
    Boolean(projects.get(name)?.targets?.[EMULATE_TARGET]?.continuous);

  for (const [projectName, project] of projects) {
    if (!project.targets?.[EMULATE_TARGET]) continue;

    const dependsOn = () =>
      JSON.stringify(project.targets[EMULATE_TARGET].dependsOn ?? []);
    const before = dependsOn();
    const dev = project.targets.dev?.dependsOn ?? [];

    // The APIs this run is responsible for whose `dev` edge belongs on
    // `emulate`, and the client-generation targets their connections wrote.
    const mirroredApis = new Set<string>();
    for (const dependency of dev) {
      if (typeof dependency === 'string' || dependency.target !== 'dev') {
        continue;
      }
      const named = dependencyProjects(dependency);
      // Only an edge this run is responsible for, so a `dev` edge to something
      // else that has gained an `emulate` target elsewhere is left to whatever
      // owns it.
      if (!named.some((name) => emulating.includes(name))) continue;
      if (!named.every(canEmulate)) continue;
      for (const name of named) {
        mirroredApis.add(name);
      }
    }
    if (mirroredApis.size === 0) continue;

    const carry = new Set<string>();
    const unnamed: string[] = [];
    for (const name of mirroredApis) {
      const targets = clientGenTargets(projects.get(name));
      if (targets) {
        for (const target of targets) {
          carry.add(target);
        }
      } else {
        unnamed.push(name);
      }
    }

    /** What this `dev` dependency should be on `emulate`, if anything. */
    const counterpart = (
      dependency: TargetDependency,
    ): TargetDependency | undefined => {
      if (typeof dependency === 'string') {
        return carry.has(dependency) ? dependency : undefined;
      }
      if (dependency.target !== 'dev') return undefined;
      const named = dependencyProjects(dependency);
      return named.length > 0 && named.every((name) => mirroredApis.has(name))
        ? { ...dependency, target: EMULATE_TARGET }
        : undefined;
    };

    // Held as an array from here on, so a target that arrived without a
    // `dependsOn` is treated the same as one with an empty one.
    let current = project.targets[EMULATE_TARGET].dependsOn ?? [];
    for (const [devIndex, dependency] of dev.entries()) {
      const wanted = counterpart(dependency);
      if (!wanted) continue;
      if (current.some((entry) => mirrors(entry, dependency))) continue;
      // Replaced rather than mutated, so a target that had no `dependsOn`
      // gains one only when there is something to put in it.
      const next = [...current];
      next.splice(mirrorIndex(current, dev, devIndex), 0, wanted);
      current = next;
      project.targets[EMULATE_TARGET] = normalizeTargetKeyOrder({
        ...project.targets[EMULATE_TARGET],
        dependsOn: next,
      });
    }

    // A connection whose client-generation targets could not be named is
    // reported rather than guessed at, but only when `dev` carries a plain
    // target `emulate` now lacks — otherwise there is nothing missing to tell
    // the user about.
    const missing = dev.filter(
      (dependency) =>
        typeof dependency === 'string' && !current.includes(dependency),
    );
    if (unnamed.length > 0 && missing.length > 0) {
      nextSteps.push(
        `Add ${missing.map((target) => `'${String(target)}'`).join(' and ')} to ${projectName}'s '${EMULATE_TARGET}' target by hand if it needs them before it starts — no 'apiName' is recorded by ${unnamed.join(' or ')}, so the targets its connection added to 'dev' could not be identified.`,
      );
    }

    // Written only when something was genuinely missing, so a workspace that
    // already has it all keeps its `project.json` byte for byte.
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
    mirrorEmulateDependencies(tree, emulating, nextSteps);
  }

  await formatFilesInSubtree(tree);

  return { nextSteps };
}
