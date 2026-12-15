/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  generateFiles,
  joinPathFragments,
  OverwriteStrategy,
  readNxJson,
  type Tree,
  updateJson,
  updateNxJson,
} from '@nx/devkit';
import { initGenerator } from '@nx/js';
import { readFileSync } from 'fs';
import yaml from 'js-yaml';
import { SYNC_GENERATOR_NAME as TS_SYNC_GENERATOR_NAME } from '../ts/sync/generator.js';
import { BASE_TSCONFIG_COMPILER_OPTIONS } from './base-tsconfig.js';
import {
  ensureAwsNxPluginConfig,
  updateAwsNxPluginConfig,
} from './config/utils.js';
import { type Containers, inferContainers } from './containers.js';
import {
  type DependencyDeclaration,
  forDependencies,
  type MustDeclare,
} from './declared-dependencies.js';
import {
  addDependenciesToPackageJson,
  detectWorkspacePackageManager,
} from './dependencies.js';
import { getDefaultBiomeConfig } from './format.js';
import {
  describeGeneratorForCatalogue,
  generatorsJsonEntries,
} from './generators.js';
import { updateGitIgnore } from './git.js';
import type { Iac } from './iac.js';
import { configureMcpServers } from './mcp.js';
import { getNpmScope } from './npm-scope.js';
import {
  mergeTargetDefault,
  nxPluginMcpDependency,
  nxPluginSelfDependency,
} from './nx.js';
import { getPackageManagerDisplayCommands } from './pkg-manager.js';
import { workspaceGlobs } from './project-package-json.js';
import { type ITsDepVersion, withVersions } from './versions.js';

const WORKSPACES = ['packages/*'];
const NX_TYPESCRIPT_SYNC_GENERATOR = '@nx/js:typescript-sync';

export const DEFAULT_PARALLEL = 8;

/** Dependencies a caller must declare to apply the workspace init. */
export const INIT_DEPENDENCIES = [
  { name: 'nx' },
  { name: '@nx/js' },
  { name: '@nx/workspace' },
  { name: 'typescript' },
  { name: '@biomejs/biome' },
] as const satisfies readonly { name: ITsDepVersion }[];

// Built dependencies whose install scripts the generated workspace trusts.
// `onlyBuiltDependencies` is the pnpm 10 key (silently ignored from pnpm 11
// onwards); pnpm 11 and above read `allowBuilds` instead. Any dep NOT in this
// allowlist will have its install scripts skipped with a warning — matching
// pnpm 10's default behaviour. The user can opt-in later via
// `pnpm approve-builds`.
export const PNPM_BUILT_DEPENDENCIES = ['@swc/core', 'esbuild', 'nx', 'sharp'];

/**
 * Options controlling how the workspace is initialised. These mirror the
 * preset schema so a workspace created via the preset and one initialised via
 * the `init` generator end up in the same shape.
 */
export interface ApplyWorkspaceInitOptions {
  /** The IaC provider to record in the plugin config. */
  readonly iac: Iac;
  /**
   * The container engine to record. `undefined`/`'infer'` picks docker when
   * installed, else finch.
   */
  readonly containers?: Containers | 'infer';
  /** Whether to configure MCP servers for coding agents. Defaults to true. */
  readonly mcp?: boolean;
  /**
   * How to treat the generated workspace README. The preset owns the README of
   * a greenfield workspace (`Overwrite`); the `init` generator must not clobber
   * an existing workspace's README (`KeepExisting`, the default).
   */
  readonly readmeOverwriteStrategy?: OverwriteStrategy;
  /**
   * Whether to overwrite root package.json scripts that already exist. The
   * preset owns a greenfield workspace's scripts (`true`); the `init`
   * generator must not clobber an existing workspace's scripts (`false`,
   * the default) — it only adds the convenience scripts that are absent.
   */
  readonly overwriteScripts?: boolean;
  /**
   * Whether generators use the package manager's dependency catalog. On pnpm
   * this also sets `catalogMode: strict` so `pnpm add` records new deps in the
   * catalog. Defaults to true.
   */
  readonly catalogs?: boolean;
}

/**
 * Add or repair the pnpm `allowBuilds` / `onlyBuiltDependencies` allowlist for
 * the workspace's `packages` globs, without clobbering any packages the user
 * has already declared.
 *
 * A workspace not created by the preset commonly has either no
 * `pnpm-workspace.yaml`, one missing the `packages` globs, or one carrying the
 * broken `set this to true or false` placeholder pnpm writes when it skips a
 * build script. This makes the file self-consistent so the first generator's
 * install doesn't fail with `ERR_PNPM_IGNORED_BUILDS`.
 */
const setUpPnpmWorkspace = (tree: Tree, catalogs: boolean) => {
  const existing = tree.exists('pnpm-workspace.yaml')
    ? ((yaml.load(tree.read('pnpm-workspace.yaml', 'utf-8') ?? '') as Record<
        string,
        unknown
      >) ?? {})
    : {};

  // Preserve any packages globs the user already has, ensuring ours are present.
  const packages = Array.from(
    new Set([...((existing.packages as string[]) ?? []), ...WORKSPACES]),
  );

  const allowBuilds = {
    ...(typeof existing.allowBuilds === 'object' && existing.allowBuilds
      ? (existing.allowBuilds as Record<string, unknown>)
      : {}),
    // Overwrite any non-boolean (e.g. the "set this to true or false"
    // placeholder) with an explicit true for the deps we trust.
    ...Object.fromEntries(PNPM_BUILT_DEPENDENCIES.map((dep) => [dep, true])),
  };

  // `strict` makes `pnpm add` record new deps in the catalog; it only gates
  // that flow, so pre-declared direct ranges (e.g. tslib) still install.
  // Preserve an explicit user choice.
  const catalogMode = catalogs
    ? (existing.catalogMode ?? 'strict')
    : existing.catalogMode;

  tree.write(
    'pnpm-workspace.yaml',
    yaml.dump(
      {
        ...existing,
        packages,
        allowBuilds,
        onlyBuiltDependencies: PNPM_BUILT_DEPENDENCIES,
        ...(catalogMode ? { catalogMode } : {}),
      },
      { quotingType: "'" },
    ),
  );
};

/**
 * Configure the workspace's package manager for a monorepo layout.
 *
 * pnpm workspaces are declared in `pnpm-workspace.yaml`; every other package
 * manager reads the `workspaces` field of the root `package.json`.
 */
const setUpWorkspaces = (tree: Tree, catalogs: boolean) => {
  if (detectWorkspacePackageManager(tree) === 'pnpm') {
    setUpPnpmWorkspace(tree, catalogs);
    // pnpm creates these at the workspace root while it materialises packages.
    updateGitIgnore(tree, '.', (patterns) => [...patterns, '_tmp_*']);
  } else {
    updateJson(tree, 'package.json', (json) => {
      // The `workspaces` field may be the object form ({ "packages": [...] })
      // accepted by yarn and bun — extend the globs while preserving the form.
      const globs = Array.from(
        new Set([...workspaceGlobs(json.workspaces), ...WORKSPACES]),
      );
      return {
        ...json,
        workspaces:
          json.workspaces !== undefined && !Array.isArray(json.workspaces)
            ? { ...json.workspaces, packages: globs }
            : globs,
      };
    });
  }
};

/**
 * Ensure the workspace has a `tsconfig.base.json`.
 *
 * `@nx/js` `initGenerator` (with `addTsPlugin`) normally creates this, but it
 * short-circuits when the workspace already has a root `tsconfig.json` — in
 * which case no base file is written and the next project generator fails with
 * `Cannot find tsconfig.base.json`. So we create a compatible one when it's
 * absent. An existing base is left untouched: the user may have tuned it, and
 * rewriting shared compiler options can break other projects (see the
 * "add to an existing workspace" guide).
 */
const ensureBaseTsConfig = (tree: Tree) => {
  if (tree.exists('tsconfig.base.json')) {
    return;
  }
  tree.write(
    'tsconfig.base.json',
    JSON.stringify(
      {
        compilerOptions: {
          ...BASE_TSCONFIG_COMPILER_OPTIONS,
          customConditions: [getNpmScope(tree)],
        },
      },
      null,
      2,
    ),
  );
};

/**
 * Ensure the workspace has a root `tsconfig.json`.
 *
 * Nx's `@nx/js:typescript-sync` generator hard-fails with
 * `Missing root "tsconfig.json"` when it's absent. The plugin's TypeScript
 * projects reference each other via this file, so we guarantee a minimal one
 * exists (sync populates its `references`).
 */
const ensureRootTsConfig = (tree: Tree) => {
  if (tree.exists('tsconfig.json')) {
    return;
  }
  tree.write(
    'tsconfig.json',
    JSON.stringify(
      {
        extends: './tsconfig.base.json',
        files: [],
        references: [],
      },
      null,
      2,
    ),
  );
};

/**
 * Transform an Nx workspace into one ready to run `@aws/nx-plugin` generators.
 *
 * This is the deterministic core shared by the workspace preset and the `init`
 * generator. It is safe to re-run: every step is idempotent (config merges,
 * keyed nx.json / package.json entries, create-if-missing files), so running
 * it against an already-initialised workspace is a no-op.
 *
 * It preserves the workspace's module format: the root package.json `type`
 * field is owned by the preset (written from its `--module` option) and left
 * untouched here. It does NOT rewrite an existing `tsconfig.base.json`'s
 * compiler options, migrate a workspace's package manager, or restructure
 * existing projects — those are decisions for the user (see the "add to an
 * existing workspace" guide).
 */
export const applyWorkspaceInit = async <const D extends DependencyDeclaration>(
  tree: Tree,
  {
    iac,
    containers,
    mcp,
    readmeOverwriteStrategy = OverwriteStrategy.KeepExisting,
    overwriteScripts = false,
    catalogs = true,
  }: ApplyWorkspaceInitOptions,
  declaration: D & MustDeclare<typeof INIT_DEPENDENCIES, D>,
) => {
  const resolvedContainers =
    !containers || containers === 'infer' ? inferContainers() : containers;

  // The catalogs flag is written explicitly (even when true) so the workspace
  // records its dependency-management choice.
  await ensureAwsNxPluginConfig(tree);
  await updateAwsNxPluginConfig(tree, {
    iac: { provider: iac },
    containers: { engine: resolvedContainers },
    packageManager: { catalogs },
  });

  // Set up the TypeScript plugin, base tsconfig, formatter etc. `@nx/js`
  // creates `tsconfig.base.json` when absent, but skips it when a root
  // `tsconfig.json` already exists — so we ensure both explicitly below.
  await initGenerator(tree, {
    formatter: 'none',
    addTsPlugin: true,
  });

  ensureBaseTsConfig(tree);
  ensureRootTsConfig(tree);

  setUpWorkspaces(tree, catalogs);

  const nxJson = readNxJson(tree);
  updateNxJson(tree, {
    ...nxJson,
    // Preserve an explicit analytics choice in an existing workspace.
    analytics: (nxJson as { analytics?: boolean }).analytics ?? false,
    parallel: nxJson.parallel ?? DEFAULT_PARALLEL,
    targetDefaults: {
      ...nxJson.targetDefaults,
      compile: mergeTargetDefault(nxJson.targetDefaults?.compile, (base) => ({
        ...base,
        syncGenerators: [
          ...(base.syncGenerators ?? []).filter(
            (g) =>
              ![TS_SYNC_GENERATOR_NAME, NX_TYPESCRIPT_SYNC_GENERATOR].includes(
                g,
              ),
          ),
          NX_TYPESCRIPT_SYNC_GENERATOR,
          TS_SYNC_GENERATOR_NAME,
        ],
      })),
    },
  });

  const CONVENIENCE_SCRIPTS = {
    dev: 'nx run-many --target dev',
    // Runs every project's `emulate` target, which is `serve` against AWS
    // Emulator on this machine. The first one starts the emulator and the rest
    // attach to it.
    emulate: 'nx run-many --target emulate',
    build: 'nx run-many --target build',
    lint: 'nx run-many --target lint --configuration=fix',
    test: 'nx run-many --target test --all',
    // Trivy container image scanning is not part of `build` (its result
    // depends on the ever-changing vulnerability database); run it explicitly,
    // e.g. in CI.
    trivy: 'nx run-many --target trivy --all',
    'build:skip-lint': 'nx run-many --target build --configuration=skip-lint',
    'build:all': 'nx run-many --target build --all',
    'affected:all': 'nx affected --target build',
  };
  updateJson(tree, 'package.json', (packageJson) => ({
    ...packageJson,
    // The root `type` field is owned by the preset (written explicitly from
    // its `--module` option). `init` preserves an existing workspace's field
    // as-is: an ESM workspace already carries `type: "module"` (that is how
    // the format is inferred), and introducing a `type` into a CommonJS
    // workspace that lacks one changes behaviour for frameworks that parse it
    // (e.g. Next.js starts treating the app's ESM source as CJS).
    scripts: overwriteScripts
      ? { ...packageJson.scripts, ...CONVENIENCE_SCRIPTS }
      : { ...CONVENIENCE_SCRIPTS, ...packageJson.scripts },
  }));

  // Declare the `nx` version the plugin's @nx/* packages are built against. A
  // mismatched workspace nx (even a patch apart) hoists a second nested nx
  // under @nx/js, and the two instances deadlock `nx sync` — but a workspace
  // already on a newer nx keeps it, since devkit never downgrades an existing
  // range. `@nx/js` must be a root dependency for the
  // `@nx/js:typescript-sync` generator registered in nx.json to resolve (npm
  // doesn't hoist the plugin's own copy reliably).
  addDependenciesToPackageJson(
    tree,
    {},
    {
      ...withVersions(forDependencies<typeof INIT_DEPENDENCIES>(declaration), [
        'nx',
        '@nx/js',
        '@nx/workspace',
      ]),
      ...withVersions(forDependencies<typeof INIT_DEPENDENCIES>(declaration), [
        'typescript',
        '@biomejs/biome',
      ]),
      // Declare the plugin the generators are running from, plus the MCP server
      // package the vended config runs, so both are pinned in the workspace's
      // lockfile and upgrading them upgrades what the agents use.
      ...nxPluginSelfDependency(tree),
      ...nxPluginMcpDependency(tree),
    },
  );

  // Write biome.json for formatting and linting
  if (!tree.exists('biome.json')) {
    tree.write(
      'biome.json',
      JSON.stringify(getDefaultBiomeConfig(tree), null, 2),
    );
  }

  generateFiles(
    tree, // the virtual file system
    joinPathFragments(import.meta.dirname, '..', 'preset', 'files'),
    '.',
    {
      projectName: getNpmScope(tree),
      generators: Object.entries(generatorsJsonEntries)
        .filter(([, info]) => !info.hidden)
        .map(([id, info]) => ({
          name: id,
          description: describeGeneratorForCatalogue(info),
        })),
      ...(() => {
        const cmds = getPackageManagerDisplayCommands();
        return {
          pkgMgrCmd: cmds.exec,
          buildCmd: `${cmds.run} build`,
          lintCmd: `${cmds.run} lint`,
        };
      })(),
    },
    {
      overwriteStrategy: readmeOverwriteStrategy,
    },
  );

  if (mcp !== false) {
    configureMcpServers(tree);
  }
};
