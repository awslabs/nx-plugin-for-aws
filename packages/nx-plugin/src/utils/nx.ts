/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  getProjects,
  type ProjectConfiguration,
  readJson,
  readProjectConfiguration,
  type TargetConfiguration,
  type TargetDefaultArrayEntry,
  type TargetDefaultValue,
  type Tree,
  updateProjectConfiguration,
} from '@nx/devkit';
import * as path from 'path';
import PackageJson from '../../package.json' with { type: 'json' };
import { NX_PLUGIN_MCP_PACKAGE_NAME } from './mcp.js';
import { toSnakeCase } from './names.js';
import { getNpmScope, getNpmScopePrefix } from './npm-scope.js';

export type { GeneratorInfo, NxGeneratorInfo } from './generators.js';
export { buildGeneratorInfoList } from './generators.js';

import { buildGeneratorInfoList, type GeneratorInfo } from './generators.js';

const GENERATORS = buildGeneratorInfoList(
  path.resolve(import.meta.dirname, '..', '..'),
);

/**
 * List Nx Plugin for AWS generators
 * @param includeHidden include hidden generators (default false)
 */
export const listGenerators = (includeHidden = false) =>
  GENERATORS.filter((g) => includeHidden || !g.hidden);

/**
 * Return generator information. Call this from a generator method with import.meta.filename
 */
export const getGeneratorInfo = (generatorFileName: string): GeneratorInfo => {
  const { dir, name } = path.parse(path.resolve(generatorFileName));
  const resolvedFactoryPath = path.join(dir, name);
  return GENERATORS.find(
    (generatorInfo) =>
      generatorInfo.resolvedFactoryPath === resolvedFactoryPath,
  );
};

export const getPackageVersion = () => {
  return PackageJson.version;
};

/**
 * True inside the plugin's own monorepo, where the plugin is the source rather
 * than a dependency.
 */
export const isNxPluginForAwsWorkspace = (tree: Tree): boolean => {
  const rootPackageJson = tree.exists('package.json')
    ? readJson(tree, 'package.json')
    : undefined;
  return rootPackageJson?.name === '@aws/nx-plugin-source';
};

/**
 * The `@aws/nx-plugin` devDependency entry for a workspace the plugin generates
 * into, keyed to the version the running generators come from. Empty inside the
 * plugin's own monorepo.
 */
export const nxPluginSelfDependency = (tree: Tree): Record<string, string> =>
  isNxPluginForAwsWorkspace(tree)
    ? {}
    : { [PackageJson.name]: `^${PackageJson.version}` };

/**
 * The `@aws/nx-plugin-mcp` devDependency entry, keyed to the running generators'
 * version — the two packages are released in lockstep. Declaring it pins the MCP
 * server the vended config runs in the workspace's lockfile, so upgrading it
 * upgrades the server. Empty inside the plugin's own monorepo.
 */
export const nxPluginMcpDependency = (tree: Tree): Record<string, string> =>
  isNxPluginForAwsWorkspace(tree)
    ? {}
    : { [NX_PLUGIN_MCP_PACKAGE_NAME]: `^${PackageJson.version}` };

/**
 * Read a project configuration where the project name may not be fully qualified (ie may omit the scope prefix)
 */
export const readProjectConfigurationUnqualified = (
  tree: Tree,
  projectName: string,
) => {
  try {
    return readProjectConfiguration(tree, projectName);
  } catch (e) {
    // Attempt to find the project without the scope
    const project = [...getProjects(tree).values()].find(
      (p) =>
        p.name &&
        (p.name === `${getNpmScopePrefix(tree)}${projectName}` || // TypeScript fully-qualified name
          p.name === `${toSnakeCase(getNpmScope(tree))}.${projectName}`), // Python fully-qualified name
    );
    if (project) {
      return project;
    }
    throw e;
  }
};

/**
 * Returns whether a project with the given name already exists in the workspace.
 * The project name may be unqualified (ie may omit the scope prefix).
 */
export const projectExists = (tree: Tree, projectName: string): boolean => {
  try {
    readProjectConfigurationUnqualified(tree, projectName);
    return true;
  } catch {
    return false;
  }
};

/**
 * Add metadata about the generator that generated the project to the project.json
 */
export const addGeneratorMetadata = (
  tree: Tree,
  projectName: string,
  info: { id: string },
  additionalMetadata?: { [key: string]: any },
) => {
  const config = readProjectConfigurationUnqualified(tree, projectName);
  const metadata = {
    ...config?.metadata,
    generator: info.id,
    ...additionalMetadata,
  };
  // Skip the write when nothing changed so re-running doesn't reserialize
  // project.json. metadata is plain JSON built in a fixed key order, so a
  // stringify comparison is exact here.
  if (JSON.stringify(config?.metadata) === JSON.stringify(metadata)) {
    return;
  }
  // Place metadata immediately before targets so the serialized key order is
  // identical whether or not metadata already existed (matching the order Nx
  // normalizes a read config to), keeping the change a pure metadata insert.
  const { targets, ...rest } = config;
  updateProjectConfiguration(tree, config.name, {
    ...rest,
    metadata: metadata as any,
    ...(targets ? { targets } : {}),
  });
};

/**
 * Represents a component entry in project metadata
 */
export interface ComponentMetadata {
  readonly generator: string;
  readonly name?: string;
  /**
   * What this entry wires up. For a connection that is the target — the thing
   * being connected to — paired with `sourcePath` below.
   */
  readonly path?: string;
  /**
   * The component the connection is made *from*, when both ends are components
   * of a project rather than whole projects.
   *
   * A connection records the project it lives on and the target it reaches, which
   * alone can't tell which of several components on that project is wired up.
   * Recorded as a path for the same reason `path` is: it identifies a component
   * within its project without depending on a name that may repeat.
   */
  readonly sourcePath?: string;
  [key: string]: any;
}

/**
 * Add metadata about the generator that generated the component to the project.json
 *
 * A connection between two components passes the source's path as
 * `additionalMetadata.sourcePath`, so the pair is identifiable rather than just
 * the two projects.
 */
export const addComponentGeneratorMetadata = (
  tree: Tree,
  projectName: string,
  info: { id: string },
  componentPath: string,
  componentName?: string,
  additionalMetadata?: { [key: string]: any },
) => {
  const config = readProjectConfigurationUnqualified(tree, projectName);

  const existingComponents = (config?.metadata as any)?.components ?? [];
  const alreadyAdded = existingComponents.filter(
    (c: any) => c.generator === info.id && c.name === componentName,
  );

  if (alreadyAdded.length === 0) {
    const componentMetadata: ComponentMetadata = {
      generator: info.id,
      path: componentPath,
      ...(componentName ? { name: componentName } : {}),
      ...additionalMetadata,
    };
    // Place metadata before targets for a stable serialized key order.
    const { targets, ...rest } = config;
    updateProjectConfiguration(tree, config.name, {
      ...rest,
      metadata: {
        ...config?.metadata,
        components: [...existingComponents, componentMetadata],
      } as any,
      ...(targets ? { targets } : {}),
    });
  }
};

/**
 * Merge `patch` into the component metadata entry matched on generator id and
 * name, leaving every other recorded value alone. A no-op when no entry matches
 * or when the patch changes nothing.
 *
 * `addComponentGeneratorMetadata` leaves an existing entry untouched, so a
 * generator whose options may legitimately change between runs pairs the two:
 * the add records a first run, this converges the values a later run resolved
 * differently.
 */
export const updateComponentGeneratorMetadata = (
  tree: Tree,
  projectName: string,
  info: { id: string },
  componentName: string | undefined,
  patch: { [key: string]: any },
) => {
  const config = readProjectConfigurationUnqualified(tree, projectName);
  const existingComponents: ComponentMetadata[] =
    (config?.metadata as any)?.components ?? [];

  const updated = existingComponents.map((component) =>
    component.generator === info.id && component.name === componentName
      ? { ...component, ...patch }
      : component,
  );
  if (JSON.stringify(updated) === JSON.stringify(existingComponents)) {
    return;
  }

  // Place metadata before targets for a stable serialized key order.
  const { targets, ...rest } = config;
  updateProjectConfiguration(tree, config.name, {
    ...rest,
    metadata: {
      ...config?.metadata,
      components: updated,
    } as any,
    ...(targets ? { targets } : {}),
  });
};

/**
 * Merge a generator's own config into an `nx.json` `targetDefaults` value,
 * preserving whatever the workspace already had. `apply` receives the config to
 * layer onto and returns the merged config (e.g. `(base) => ({ cache: true,
 * ...base })`); it must be idempotent so re-running the generator is a no-op.
 *
 * Nx 23.1 widened each value to either a config object or an ordered array of
 * filtered entries. The plugin only contributes unfiltered (catch-all) config,
 * so the input's shape is preserved: an object (or unset) stays an object;
 * an array keeps the user's filtered entries and `apply` merges into its first
 * unfiltered entry, prepending one as the base if none exists (Nx layers later
 * matches on top, so our catch-all must stay first to not override a filter).
 */
export const mergeTargetDefault = (
  value: TargetDefaultValue | undefined,
  apply: (base: Partial<TargetConfiguration>) => Partial<TargetConfiguration>,
): TargetDefaultValue => {
  if (!Array.isArray(value)) {
    return apply(value ?? {});
  }
  const catchAllIndex = value.findIndex((entry) => entry.filter === undefined);
  if (catchAllIndex === -1) {
    return [apply({}), ...value];
  }
  return value.map((entry, index) =>
    index === catchAllIndex ? apply(entry) : entry,
  );
};

/**
 * Merge a generator's own config into the entry of an `nx.json`
 * `targetDefaults` value that is filtered to the targets `plugin` infers
 * (`{ filter: { plugin } }`), preserving whatever the workspace already had.
 * `apply` receives the entry's config without its filter and returns the merged
 * config; it must be idempotent so re-running the generator is a no-op.
 *
 * The result is always the array form: an object value becomes the catch-all
 * first entry, and an entry filtered to exactly `plugin` is merged in place or
 * appended. Other entries keep their content and order (Nx layers later matches
 * on top, so the catch-all stays before the plugin's entry).
 */
export const mergePluginTargetDefault = (
  value: TargetDefaultValue | undefined,
  plugin: string,
  apply: (base: Partial<TargetConfiguration>) => Partial<TargetConfiguration>,
): TargetDefaultArrayEntry[] => {
  const entries: TargetDefaultArrayEntry[] =
    value === undefined ? [] : Array.isArray(value) ? value : [value];
  const isPluginEntry = ({ filter }: TargetDefaultArrayEntry) =>
    filter !== undefined &&
    Object.keys(filter).length === 1 &&
    filter.plugin === plugin;
  const pluginIndex = entries.findIndex(isPluginEntry);
  if (pluginIndex === -1) {
    return [...entries, { filter: { plugin }, ...apply({}) }];
  }
  return entries.map((entry, index) => {
    if (index !== pluginIndex) {
      return entry;
    }
    const { filter, ...base } = entry;
    return { filter, ...apply(base) };
  });
};

/**
 * A single entry in an Nx `dependsOn` array.
 * Matches the shape accepted by Nx without requiring a devkit type import.
 */
export type TargetDependency =
  | string
  | {
      projects?: string | string[];
      target: string;
      params?: 'ignore' | 'forward';
    };

const targetDependencyEquals = (a: TargetDependency, b: TargetDependency) => {
  if (typeof a === 'string' || typeof b === 'string') {
    return a === b;
  }
  if (a.target !== b.target || a.params !== b.params) {
    return false;
  }
  const aProjects = Array.isArray(a.projects)
    ? a.projects
    : a.projects !== undefined
      ? [a.projects]
      : [];
  const bProjects = Array.isArray(b.projects)
    ? b.projects
    : b.projects !== undefined
      ? [b.projects]
      : [];
  if (aProjects.length !== bProjects.length) {
    return false;
  }
  return aProjects.every((p, i) => p === bProjects[i]);
};

// The order target properties are authored in. Nx preserves a target's
// authored key order when it reads then rewrites an existing project.json,
// except `options` and `configurations`, which it always moves to the end (in
// that order). Keeping `options`/`configurations` last here therefore makes a
// generator's first-run output byte-identical to subsequent runs (idempotency);
// the remaining keys are ordered to read intuitively.
const NX_TARGET_KEY_ORDER = [
  'executor',
  'dependsOn',
  'continuous',
  'cache',
  'inputs',
  'outputs',
  'metadata',
  'defaultConfiguration',
  'options',
  'configurations',
];

/**
 * Reorder a target's keys to match Nx's own serialization order. Nx reorders
 * target properties when it rewrites an existing project.json, so applying the
 * same order when first authoring a target keeps generators idempotent.
 */
export const normalizeTargetKeyOrder = <T extends object>(target: T): T =>
  Object.fromEntries(
    Object.entries(target as Record<string, unknown>).sort(([a], [b]) => {
      const ai = NX_TARGET_KEY_ORDER.indexOf(a);
      const bi = NX_TARGET_KEY_ORDER.indexOf(b);
      return (
        (ai === -1 ? NX_TARGET_KEY_ORDER.length : ai) -
        (bi === -1 ? NX_TARGET_KEY_ORDER.length : bi)
      );
    }),
  ) as T;

/**
 * Merge the configuration a generator owns into a project's existing target, so
 * re-running converges that configuration without discarding what other
 * generators (or the user) contributed to the same target.
 *
 * `dependsOn` is unioned: existing entries keep their order and the desired ones
 * are appended only when absent, so a re-run neither drops an entry (e.g. the
 * `bundle` a lambda function adds to `build`) nor duplicates one. Every other
 * key the caller passes wins, since those are the ones the generator owns.
 *
 * The result carries Nx's own key order, so a target authored on the first run
 * serializes identically to the same target merged into on a re-run.
 */
export const mergeTarget = (
  existing: TargetConfiguration | undefined,
  desired: TargetConfiguration,
): TargetConfiguration => {
  const merged: TargetConfiguration = { ...existing, ...desired };
  const dependsOn = [...(existing?.dependsOn ?? [])];
  for (const dependency of desired.dependsOn ?? []) {
    if (!dependsOn.some((d) => targetDependencyEquals(d, dependency))) {
      dependsOn.push(dependency);
    }
  }
  if (dependsOn.length > 0) {
    merged.dependsOn = dependsOn;
  }
  return normalizeTargetKeyOrder(merged);
};

/**
 * Mutate the project to add the dependency to the target if not already present
 * Adds the target if not present.
 *
 * Accepts either a string target name (e.g. `'build'`) or a dependency config
 * object (e.g. `{ projects: ['foo'], target: 'dev' }`). Deduplicates
 * using deep equality so re-running a generator does not grow `dependsOn`.
 */
export const addDependencyToTargetIfNotPresent = (
  project: ProjectConfiguration,
  target: string,
  dependency: TargetDependency,
) => {
  project.targets ??= {};
  project.targets[target] ??= {};
  project.targets[target].dependsOn ??= [];
  const dependsOn = project.targets[target].dependsOn;
  // Leave existing dependencies in place so re-running does not reorder them;
  // only append when the dependency is genuinely absent.
  if (!dependsOn.some((d) => targetDependencyEquals(d, dependency))) {
    dependsOn.push(dependency);
  }
  // Keep key order aligned with Nx's so first run matches subsequent runs.
  project.targets[target] = normalizeTargetKeyOrder(project.targets[target]);
};

/**
 * Register a dependency that produces a deployable artifact on both `build` and
 * `assemble`.
 *
 * `build` is the everything target: artifacts plus the quality gates (lint,
 * test, typecheck). `assemble` is its artifact-only sibling, which the deploy
 * targets depend on so a deploy builds what it deploys and nothing else.
 */
export const addArtifactDependencyToTargets = (
  project: ProjectConfiguration,
  dependency: TargetDependency,
) => {
  addDependencyToTargetIfNotPresent(project, 'build', dependency);
  addDependencyToTargetIfNotPresent(project, 'assemble', dependency);
};

/**
 * Register another project whose artifacts this one consumes, on both `build`
 * and `assemble`.
 *
 * The shared infrastructure project reads the artifacts of every project it
 * deploys, and those cross-project edges are explicit because Nx's `^` operator
 * only follows package dependencies. `assemble` mirrors the list against the
 * consumed projects' own `assemble`, keeping the artifact-only chain closed.
 */
export const addArtifactProjectToTargets = (
  project: ProjectConfiguration,
  consumedProjectName: string,
) => {
  addDependencyToTargetIfNotPresent(
    project,
    'build',
    `${consumedProjectName}:build`,
  );
  addDependencyToTargetIfNotPresent(
    project,
    'assemble',
    `${consumedProjectName}:assemble`,
  );
};

/**
 * Register a component's own target under a project-level target that depends
 * on it, so `nx run <project>:<projectTargetName>` starts every component in
 * the project with that target. `dev` unless the caller names another;
 * `emulate` is the other one component generators build.
 *
 * Component generators author their own continuous `<name>-dev` and
 * `<name>-emulate` runners and call this to aggregate each one. Every component
 * added to the project accumulates its runners under the project-level targets.
 * Nx keys tasks by `project:target`, so any dependencies shared between
 * components run exactly once.
 *
 * A project-level target aggregates only the components that have the runner it
 * names, so a project holding an agent beside an MCP server has both under
 * `dev` and only the MCP server under `emulate`.
 *
 * The project-level target may itself run a command rather than only aggregate:
 * an API project's `emulate` runs its own server. A component added to such a
 * project is aggregated under it all the same, so the one target starts both,
 * which is what the project's `dev` has always done.
 */
export const addComponentTargetToProjectTarget = (
  targets: Record<string, ProjectConfiguration['targets'][string]>,
  componentTargetName: string,
  projectTargetName = 'dev',
) => {
  targets[projectTargetName] ??= { continuous: true, dependsOn: [] };
  const projectTarget = targets[projectTargetName];
  projectTarget.continuous = true;
  projectTarget.dependsOn ??= [];
  // Append in component-creation order; dedupe keeps re-runs idempotent.
  if (!projectTarget.dependsOn.includes(componentTargetName)) {
    projectTarget.dependsOn.push(componentTargetName);
  }
  targets[projectTargetName] = normalizeTargetKeyOrder(projectTarget);
};
