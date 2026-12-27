/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  detectPackageManager,
  generateFiles,
  joinPathFragments,
  logger,
  names,
  OverwriteStrategy,
  readProjectConfiguration,
  removeDependenciesFromPackageJson,
  type Tree,
  updateJson,
  updateProjectConfiguration,
} from '@nx/devkit';
import { applicationGenerator } from '@nx/react';
import { relative, sep } from 'path';
import { addTsDependencies } from '../../../utils/add-dependencies.js';
import {
  addDestructuredImport,
  addSingleImport,
  appendToArrayViaGritQL,
  applyGritQL,
} from '../../../utils/ast.js';
import {
  declareDependencies,
  ownedElsewhere,
} from '../../../utils/declared-dependencies.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import { resolveIac } from '../../../utils/iac.js';
import { installDependencies } from '../../../utils/install.js';
import { addGeneratorMetricsIfApplicable } from '../../../utils/metrics.js';
import { kebabCase, toClassName, toKebabCase } from '../../../utils/names.js';
import { getNpmScopePrefix } from '../../../utils/npm-scope.js';
import {
  addGeneratorMetadata,
  getGeneratorInfo,
  type NxGeneratorInfo,
} from '../../../utils/nx.js';
import { assertSupportedNxVersion } from '../../../utils/nx-version.js';
import { sortObjectKeys } from '../../../utils/object.js';
import { getRelativePathToRoot } from '../../../utils/paths.js';
import { getPackageManagerDisplayCommands } from '../../../utils/pkg-manager.js';
import { assignPort } from '../../../utils/port.js';
import {
  SHARED_CONSTRUCTS_DEPENDENCIES,
  sharedConstructsGenerator,
} from '../../../utils/shared-constructs.js';
import {
  type IacMetadata,
  PACKAGES_DIR,
  SHARED_SHADCN_DIR,
  TERRAFORM_WEBSITE_RUNTIME_CONFIG_FILE,
} from '../../../utils/shared-constructs-constants.js';
import {
  EMULATE_TARGET,
  emulateTargetForCommand,
  SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
  sharedEmulatorScriptsGenerator,
} from '../../../utils/shared-emulator-scripts.js';
import {
  addSharedShadcnDependency,
  SHADCN_DEPENDENCIES,
  sharedShadcnGenerator,
} from '../../../utils/shared-shadcn.js';
import { withVersions } from '../../../utils/versions.js';
import {
  addWebsiteInfra,
  WEBSITE_CONSTRUCTS_PY_DEPENDENCIES,
  type WebsiteHosting,
} from '../../../utils/website-constructs/website-constructs.js';
import {
  configureTsProject,
  mergeTsProjectDirReference,
  TS_PROJECT_DEPENDENCIES,
} from '../../lib/ts-project-utils.js';
import { VITEST_DEPENDENCIES } from '../../lib/vitest.js';
import {
  applyApiGatewayBasePath,
  assertHostingFilesCurrent,
  assertRestApiProject,
} from './api-gateway-hosting.js';
import {
  PROXY_MANUAL_STEP,
  PROXY_TEMPLATE_DIR,
  registerEmulatorProxy,
} from './emulator-proxy-registration.js';
// typescript factory imports removed — now using GritQL for vite config transforms
import type {
  TsReactWebsiteGeneratorSchema,
  WebsiteInfraOption,
} from './schema';

/** The metadata this generator records, which its predicates read. */
export interface TsReactWebsiteMetadata extends IacMetadata {
  readonly ux: UxOption;
  readonly framework: string;
  readonly infra: WebsiteInfraOption;
  readonly tailwind: boolean;
  readonly tanstackRouter: boolean;
  readonly hosting?: WebsiteHosting;
}

// Each entry names the branch it belongs to, so the same declaration drives both
// adding and the version sync.
export const DEPENDENCIES = declareDependencies<TsReactWebsiteMetadata>()({
  ts: [
    { name: 'react' },
    { name: 'react-dom' },
    // Build/test tooling imported only from vite.config.mts stays at the root.
    { name: '@nx/react', dev: true, root: true },
    { name: '@vitest/ui', dev: true, root: true },
    // The exception to the line above: the vended `emulator-proxy.ts` imports
    // vite's `Plugin` type from a plain `.ts` file in the website rather than
    // from a config, and the vended biome config only exempts `*.config.*`
    // from `noUndeclaredDependencies`. So the website declares vite itself,
    // otherwise its own `lint` fails on a file we wrote.
    { name: 'vite', dev: true },
    {
      name: '@cloudscape-design/components',
      when: (m) => m.ux === 'cloudscape',
    },
    {
      name: '@cloudscape-design/board-components',
      when: (m) => m.ux === 'cloudscape',
    },
    {
      name: '@cloudscape-design/global-styles',
      when: (m) => m.ux === 'cloudscape',
    },
    // Shared shadcn components live in the common/shadcn package, but the
    // website's own generated components (e.g. the tanstack-router sidebar)
    // import lucide-react directly, so the website must declare it.
    {
      name: 'lucide-react',
      when: (m) => m.ux === 'shadcn' && m.tanstackRouter,
    },
    { name: 'tailwindcss', when: (m) => m.tailwind },
    {
      name: '@tailwindcss/vite',
      when: (m) => m.tailwind,
      dev: true,
      root: true,
    },
    { name: '@tanstack/react-router', when: (m) => m.tanstackRouter },
    {
      name: '@tanstack/router-plugin',
      when: (m) => m.tanstackRouter,
      dev: true,
      root: true,
    },
    {
      name: '@tanstack/router-generator',
      when: (m) => m.tanstackRouter,
      dev: true,
      root: true,
    },
    {
      name: '@tanstack/virtual-file-routes',
      when: (m) => m.tanstackRouter,
      dev: true,
      root: true,
    },
    {
      name: '@tanstack/router-utils',
      when: (m) => m.tanstackRouter,
      dev: true,
      root: true,
    },
    // Declared for its pinned version, which goes into npm's `overrides` below.
    { name: 'express', versionOnly: true },
    ...ownedElsewhere(TS_PROJECT_DEPENDENCIES),
    ...ownedElsewhere(SHADCN_DEPENDENCIES),
    ...ownedElsewhere(VITEST_DEPENDENCIES),
    ...ownedElsewhere(SHARED_CONSTRUCTS_DEPENDENCIES),
    ...ownedElsewhere(SHARED_EMULATOR_SCRIPTS_DEPENDENCIES),
  ],
  py: ownedElsewhere(WEBSITE_CONSTRUCTS_PY_DEPENDENCIES),
});

export const SUPPORTED_UX_PROVIDERS = ['none', 'cloudscape', 'shadcn'] as const;

export type UxOption = (typeof SUPPORTED_UX_PROVIDERS)[number];

export type Ux = UxOption;

export const REACT_WEBSITE_APP_GENERATOR_INFO: NxGeneratorInfo =
  getGeneratorInfo(import.meta.filename);

/**
 * What the `emulate` target runs, in place of the project's own `serve`.
 *
 * `--host 127.0.0.1` is explicit because the vite config inherits @nx/react's
 * `host: 'localhost'`, and the browser has to reach the dev-server proxy on the
 * same origin the emulated User Pool names. `local-dev` is the mode so a
 * connected API's existing override points the website at its local server;
 * the emulator contributor writes the emulated `cognitoProps`, which switches
 * off that mode's sign-in bypass.
 *
 * `--strictPort` because the port is baked into the seeded app client's
 * callback URLs and the contributor's origin, so vite's default of moving to
 * the next free port would turn "port in use" into a redirect_uri mismatch
 * part way through sign-in.
 *
 * The migration that backfills this target holds its own copy, so changing this
 * fails that migration's convergence test rather than silently leaving migrated
 * workspaces on the old command.
 */
const WEBSITE_EMULATE_COMMAND =
  'vite --mode local-dev --host 127.0.0.1 --strictPort';

/**
 * What marks the dev server this target starts as the one allowed to mount the
 * emulator proxy.
 *
 * The proxy puts the emulator behind an unauthenticated mount on the website's
 * own origin, so a loopback `AWS_ENDPOINT_URL` — which a developer with a
 * LocalStack habit has in their shell — must not be enough to turn it on. Only
 * this target sets this, so `serve`, `dev`, `build` and `preview` leave the
 * proxy unmounted whatever else is in the environment.
 *
 * The migration that backfills this target holds its own copy, as it does for
 * the command above.
 */
const WEBSITE_EMULATE_ENV = { AWS_EMULATOR_DEV_PROXY: '1' };

export async function tsReactWebsiteGenerator(
  tree: Tree,
  schema: TsReactWebsiteGeneratorSchema,
) {
  assertSupportedNxVersion(tree);
  const tailwind = schema.tailwind ?? true;
  const tanstackRouter = schema.tanstackRouter ?? true;
  const ux: Ux = schema.ux ?? 'shadcn';
  if (ux === 'shadcn' && !tailwind) {
    throw new Error('Shadcn requires TailwindCSS to be enabled.');
  }
  const npmScopePrefix = getNpmScopePrefix(tree);
  const scopeAlias = npmScopePrefix;
  const websiteNameClassName = toClassName(schema.name);
  const websiteNameKebabCase = toKebabCase(schema.name);
  const fullyQualifiedName = `${npmScopePrefix}${websiteNameKebabCase}`;
  // NB: interactive nx generator cli can pass empty string
  const websiteContentPath = joinPathFragments(
    schema.directory || '.',
    schema.subDirectory || websiteNameKebabCase,
  );

  const projectAlreadyExists = tree.exists(
    joinPathFragments(websiteContentPath, 'project.json'),
  );

  // TODO: consider exposing and supporting e2e tests
  const e2eTestRunner = 'none';

  if (!projectAlreadyExists) {
    await applicationGenerator(tree, {
      ...schema,
      name: fullyQualifiedName,
      directory: websiteContentPath,
      routing: false,
      e2eTestRunner,
      linter: 'none',
      bundler: 'vite',
      unitTestRunner: 'vitest',
      useProjectJson: true,
      style: 'css',
    });

    // Pin the inferred target names. The vite production build is exposed as
    // `bundle` (which produces the deployable artifact), leaving `build` as an
    // aggregator over lint/compile/test/bundle. vite's own typecheck is dropped
    // in favour of the tsc `compile`.
    updateJson(tree, 'nx.json', (nxJson) => {
      for (const plugin of nxJson.plugins ?? []) {
        if (typeof plugin === 'string') continue;
        if (plugin.plugin === '@nx/vite/plugin') {
          plugin.options = {
            ...plugin.options,
            buildTargetName: 'bundle',
            // Map both of vite's inferred dev-server targets onto `serve` so the
            // plugin doesn't emit a separate `dev`; we author our own `dev`
            // below running the local-dev vite mode.
            serveTargetName: 'serve',
            devTargetName: 'serve',
            previewTargetName: 'preview',
            serveStaticTargetName: 'serve-static',
            typecheckTargetName: 'vite:typecheck',
          };
        } else if (plugin.plugin === '@nx/vitest') {
          plugin.options = {
            ...plugin.options,
            testTargetName: 'test',
          };
        }
      }
      return nxJson;
    });

    // Replace with simpler sample source code
    tree.delete(joinPathFragments(websiteContentPath, 'src'));
  }

  const projectConfiguration = readProjectConfiguration(
    tree,
    fullyQualifiedName,
  );

  const targets = projectConfiguration.targets;

  // Each website gets its own explicit dev-server port. Vite itself already
  // auto-increments past a port already in use, so two websites don't actually
  // collide — but which port each one lands on then depends on start order and
  // can't be known ahead of time. An explicit, per-project port is what lets
  // the Cognito callback URL allow-list (added when auth is configured) be
  // computed deterministically instead.
  const port = assignPort(tree, projectConfiguration, 4200);
  // @nx/react's vite config defaults to 4200 for the dev server and 4300 for
  // preview; keep that +100 relationship so the pair stays predictable.
  const previewPort = port + 100;

  const infra = schema.infra ?? 'cloudfront-s3';

  // Configure load-runtime-config target based on IaC provider (only when infra is not none)
  const iac = infra !== 'none' ? await resolveIac(tree, schema.iac) : undefined;

  const hosting: WebsiteHosting = schema.hosting ?? 'cloudfront';
  if (hosting === 'api-gateway') {
    if (iac !== 'cdk') {
      throw new Error(
        'Hosting a website through API Gateway is only supported with CDK',
      );
    }
    assertRestApiProject(tree, schema.apiProject);
    await assertHostingFilesCurrent(
      tree,
      websiteContentPath,
      schema.apiProject as string,
    );
  }

  if (iac === 'cdk') {
    targets['load-runtime-config'] = {
      executor: 'nx:run-commands',
      metadata: {
        description: `Load runtime config from your deployed stack for dev purposes. You must set your AWS CLI credentials whilst calling '${getPackageManagerDisplayCommands().exec} nx load-runtime-config ${fullyQualifiedName}'`,
      },
      options: {
        command: `aws s3 cp s3://\`aws cloudformation describe-stacks --query "Stacks[?starts_with(StackName, '${kebabCase(npmScopePrefix)}-')][].Outputs[] | [?contains(OutputKey, '${websiteNameClassName}WebsiteBucketName')].OutputValue" --output text\`/runtime-config.json "{projectRoot}/public/runtime-config.json"`,
      },
    };
  } else if (iac === 'terraform') {
    targets['load-runtime-config'] = {
      executor: 'nx:run-commands',
      metadata: {
        description:
          "Load runtime config from most recently applied terraform env for dev purposes. Copies the runtime config from the Terraform dist directory to the website's public directory.",
      },
      options: {
        command:
          'node -e "const fs=require(\'fs\');fs.mkdirSync(process.env.DEST_DIR,{recursive:true});fs.copyFileSync(process.env.SRC_FILE,process.env.DEST_FILE);"',
        env: {
          SRC_FILE: TERRAFORM_WEBSITE_RUNTIME_CONFIG_FILE,
          DEST_DIR: `{projectRoot}/public`,
          DEST_FILE: `{projectRoot}/public/runtime-config.json`,
        },
      },
    };
  }

  if (!projectAlreadyExists) {
    targets['compile'] = {
      // `tsc` needs its dependencies' declarations, which `compile` emits — not
      // their lint or test results.
      dependsOn: ['^compile'],
      executor: 'nx:run-commands',
      outputs: ['{workspaceRoot}/dist/{projectRoot}/tsc'],
      options: {
        command: 'tsc --build tsconfig.app.json',
        cwd: '{projectRoot}',
      },
    };
    // bundle is the @nx/vite/plugin inferred `vite build` (writing to the
    // bundle dir configured in vite.config) — it produces the deployable
    // artifact. build aggregates lint/compile/test/bundle.
    targets['build'] = {
      dependsOn: ['lint', 'compile', 'test', 'bundle'],
    };
    targets['assemble'] = {
      dependsOn: ['compile', 'bundle'],
    };

    // Run the website and its connected dependencies locally. Mirrors the
    // inferred `serve` target but with the local-dev vite mode.
    targets['dev'] = {
      executor: 'nx:run-commands',
      continuous: true,
      options: {
        command: 'vite --mode local-dev',
        cwd: '{projectRoot}',
      },
    };
  }

  // The same local run, against AWS Emulator on this machine rather than local
  // servers alone. `serve` is inferred by @nx/vite and absent from
  // project.json, so there is no command for `addEmulateTarget` to wrap: the
  // command is named here and wrapped by the same helper.
  //
  // Set when absent rather than only on first generation, so a website whose
  // target was removed gets it back, while an edited one is left alone.
  if (!targets[EMULATE_TARGET]) {
    targets[EMULATE_TARGET] = emulateTargetForCommand({
      project: projectConfiguration,
      command: WEBSITE_EMULATE_COMMAND,
      env: WEBSITE_EMULATE_ENV,
    });
  }

  await sharedEmulatorScriptsGenerator(tree, DEPENDENCIES);

  projectConfiguration.targets = sortObjectKeys(targets);

  updateProjectConfiguration(tree, fullyQualifiedName, projectConfiguration);

  // Recorded here and read by the declaration's predicates, so the packages
  // added below are exactly the ones the version sync will own.
  const metadata: TsReactWebsiteMetadata = {
    ux,
    framework: 'react',
    infra,
    tailwind,
    tanstackRouter,
    // Undefined when no infrastructure was generated, so neither provider's
    // packages were added.
    ...(iac ? { iac } : {}),
    ...(hosting === 'api-gateway' ? { hosting } : {}),
  };
  addGeneratorMetadata(
    tree,
    projectConfiguration.name,
    REACT_WEBSITE_APP_GENERATOR_INFO,
    metadata,
  );

  await configureTsProject(
    tree,
    {
      dir: websiteContentPath,
      fullyQualifiedName,
    },
    DEPENDENCIES,
  );

  if (ux === 'shadcn') {
    await sharedShadcnGenerator(tree, DEPENDENCIES);
    addSharedShadcnDependency(tree, websiteContentPath);
  }

  if (iac) {
    await sharedConstructsGenerator(
      tree,
      {
        iac,
      },
      DEPENDENCIES,
    );

    await addWebsiteInfra(tree, {
      iac,
      websiteProjectName: fullyQualifiedName,
      scopeAlias,
      websiteContentPath: joinPathFragments('dist', websiteContentPath),
      websiteNameKebabCase,
      websiteNameClassName,
      hosting,
    });
  }

  const projectConfig = readProjectConfiguration(tree, fullyQualifiedName);
  const libraryRoot = projectConfig.root;
  const sharedShadcnStylesImport = relative(
    joinPathFragments(libraryRoot, 'src'),
    joinPathFragments(
      PACKAGES_DIR,
      SHARED_SHADCN_DIR,
      'src',
      'styles',
      'globals.css',
    ),
  )
    .split(sep)
    .join('/');
  const sharedShadcnProjectRef = relative(
    joinPathFragments(tree.root, websiteContentPath),
    joinPathFragments(tree.root, PACKAGES_DIR, SHARED_SHADCN_DIR),
  )
    .split(sep)
    .join('/');
  const templateOptions = {
    ...schema,
    fullyQualifiedName,
    pkgMgrCmd: getPackageManagerDisplayCommands().exec,
    tailwind,
    tanstackRouter,
    scopeAlias,
    sharedShadcnStylesImport,
  };
  tree.delete(joinPathFragments(libraryRoot, 'src', 'app'));
  const appCommonTemplatePath = joinPathFragments(
    import.meta.dirname,
    './files/app/common',
  );
  const appTemplatePath = joinPathFragments(
    import.meta.dirname,
    `./files/app/${ux.toLowerCase()}`,
  );

  generateFiles(
    tree, // the virtual file system
    appCommonTemplatePath, // path to the file templates
    libraryRoot, // destination path of the files
    templateOptions, // config object to replace variable in file templates
    {
      // User-editable source - preserve any edits on re-run
      overwriteStrategy: OverwriteStrategy.KeepExisting,
    },
  );

  generateFiles(
    tree, // the virtual file system
    appTemplatePath, // path to the file templates
    libraryRoot, // destination path of the files
    templateOptions, // config object to replace variable in file templates
    {
      // User-editable source - preserve any edits on re-run
      overwriteStrategy: OverwriteStrategy.KeepExisting,
    },
  );

  if (tanstackRouter) {
    const routerCommonTemplatePath = joinPathFragments(
      import.meta.dirname,
      './files/tanstack-router/common',
    );
    const routerTemplatePath = joinPathFragments(
      import.meta.dirname,
      `./files/tanstack-router/${ux.toLowerCase()}`,
    );

    generateFiles(
      tree,
      routerCommonTemplatePath,
      libraryRoot,
      templateOptions,
      {
        // User-editable source (and the TanStack-managed route tree) - preserve on re-run
        overwriteStrategy: OverwriteStrategy.KeepExisting,
      },
    );

    generateFiles(
      tree,
      routerTemplatePath,
      libraryRoot,
      templateOptions, // config object to replace variable in file templates
      {
        // User-editable source - preserve any edits on re-run
        overwriteStrategy: OverwriteStrategy.KeepExisting,
      },
    );
    tree.delete(joinPathFragments(websiteContentPath, 'src', 'app.tsx'));
  }

  if (e2eTestRunner !== 'none') {
    const e2eFullyQualifiedName = `${fullyQualifiedName}-e2e`;
    const e2eRoot = readProjectConfiguration(tree, e2eFullyQualifiedName).root;
    generateFiles(
      tree, // the virtual file system
      joinPathFragments(import.meta.dirname, `./files/e2e/${e2eTestRunner}`), // path to the file templates
      e2eRoot, // destination path of the files
      { ...schema, ...names(fullyQualifiedName) },
      {
        overwriteStrategy: OverwriteStrategy.KeepExisting,
      },
    );
    await configureTsProject(
      tree,
      {
        fullyQualifiedName: e2eFullyQualifiedName,
        dir: e2eRoot,
      },
      DEPENDENCIES,
    );
  }
  const viteConfigPath = joinPathFragments(libraryRoot, 'vite.config.mts');

  // The dev-server proxy the `emulate` target's sign-in goes through. It is
  // inactive outside that target, so it changes nothing for `serve` or `dev`.
  generateFiles(tree, PROXY_TEMPLATE_DIR, libraryRoot, templateOptions, {
    overwriteStrategy: OverwriteStrategy.KeepExisting,
  });

  if (tree.exists(viteConfigPath)) {
    // Add Tanstack Router import if enabled
    if (tanstackRouter) {
      await addDestructuredImport(
        tree,
        viteConfigPath,
        ['tanstackRouter'],
        '@tanstack/router-plugin/vite',
      );

      await addDestructuredImport(tree, viteConfigPath, ['resolve'], 'path');
    }

    // Add TailwindCSS import if enabled
    if (tailwind) {
      await addSingleImport(
        tree,
        viteConfigPath,
        'tailwindcss',
        '@tailwindcss/vite',
      );
    }

    // Update build.outDir. The inferred `vite build` target writes here, so
    // point it at the bundle dir the website infrastructure consumes.
    const outDir = joinPathFragments(
      getRelativePathToRoot(tree, fullyQualifiedName),
      'dist',
      websiteContentPath,
      'bundle',
    );
    await applyGritQL(
      tree,
      viteConfigPath,
      `\`build: { $bprops }\` where { $bprops <: contains \`outDir: $_\` => \`outDir: '${outDir}'\` }`,
    );

    // Replace @nx/react's default dev-server port (4200) with the one assigned above.
    await applyGritQL(
      tree,
      viteConfigPath,
      `\`server: { $sprops }\` where { $sprops <: contains \`port: $_\` => \`port: ${port}\` }`,
    );

    // Likewise for the preview port (@nx/react's default is 4300), so `vite preview`
    // doesn't collide across websites either.
    await applyGritQL(
      tree,
      viteConfigPath,
      `\`preview: { $pprops }\` where { $pprops <: contains \`port: $_\` => \`port: ${previewPort}\` }`,
    );

    // Add plugins to the plugins array
    if (tanstackRouter) {
      // Prepend tanstackRouter (must be first plugin) — rewrite works for both single/multi-element
      await applyGritQL(
        tree,
        viteConfigPath,
        "`plugins: [$items]` => `plugins: [tanstackRouter({ routesDirectory: resolve(import.meta.dirname, 'src/routes'), generatedRouteTree: resolve(import.meta.dirname, 'src/routeTree.gen.ts') }), $items]` where { $items <: within `defineConfig($_)`, $items <: not contains `tanstackRouter` }",
      );
    }

    if (tailwind) {
      await appendToArrayViaGritQL(
        tree,
        viteConfigPath,
        'plugins:',
        'tailwindcss()',
        { scope: 'defineConfig($_)' },
      );
    }

    // The emulator proxy, last so it sees the request before vite's own
    // transforms do nothing with it. A config that cannot take both edits is
    // left as it was and the user told what to add, rather than half written:
    // the config is what the nx project graph loads, so a broken one stops
    // every command in the workspace.
    if (!(await registerEmulatorProxy(tree, viteConfigPath))) {
      logger.warn(
        `Could not register the AWS Emulator dev-server proxy in ${viteConfigPath}, because it no longer matches the generated shape. It was left unchanged, so the '${EMULATE_TARGET}' target's sign-in will not work until you do this by hand. ${PROXY_MANUAL_STEP}`,
      );
    }

    // Use Vite's native tsconfig paths resolution (replaces vite-tsconfig-paths).
    // `dedupe` forces a single copy of react/react-dom into the bundle: each
    // project declares its own react dependency, so without this a workspace
    // library's hoisted copy can produce a second React instance and the
    // "Invalid hook call" runtime crash.
    await applyGritQL(
      tree,
      viteConfigPath,
      "or { `defineConfig(() => ({ $props }))` where { $props <: not some `resolve: $_`, $props += `resolve: { tsconfigPaths: true, dedupe: ['react', 'react-dom'] }` }, `defineConfig({ $props })` where { $props <: not some `resolve: $_`, $props += `resolve: { tsconfigPaths: true, dedupe: ['react', 'react-dom'] }` } }",
    );

    // Add define: { global: {} } to the config (handles both callback and direct forms)
    await applyGritQL(
      tree,
      viteConfigPath,
      'or { `defineConfig(() => ({ $props }))` where { $props <: not contains `define`, $props += `define: { global: {} }` }, `defineConfig({ $props })` where { $props <: not contains `define`, $props += `define: { global: {} }` } }',
    );
  }

  if (hosting === 'api-gateway') {
    await applyApiGatewayBasePath(tree, libraryRoot);
  }

  updateJson(
    tree,
    joinPathFragments(websiteContentPath, 'tsconfig.json'),
    (tsconfig) => ({
      ...tsconfig,
      compilerOptions: {
        ...tsconfig.compilerOptions,
        moduleResolution: 'Bundler',
        module: 'Preserve',
      },
    }),
  );
  const outDirToRootRelativePath = relative(
    joinPathFragments(tree.root, websiteContentPath),
    tree.root,
  );
  const distDir = joinPathFragments(
    outDirToRootRelativePath,
    'dist',
    websiteContentPath,
    'tsc',
  );
  updateJson(
    tree,
    joinPathFragments(websiteContentPath, 'tsconfig.app.json'),
    (tsconfig) => ({
      ...tsconfig,
      compilerOptions: {
        ...tsconfig.compilerOptions,
        outDir: distDir,
        tsBuildInfoFile: joinPathFragments(distDir, 'tsconfig.lib.tsbuildinfo'),
        lib: ['DOM'],
      },
      references:
        ux === 'shadcn'
          ? mergeTsProjectDirReference(
              tsconfig.references,
              sharedShadcnProjectRef,
            )
          : tsconfig.references,
    }),
  );

  addTsDependencies(tree, DEPENDENCIES, { metadata, projectRoot: libraryRoot });

  // @nx/react declares an optional `express` peer on the major behind the one
  // vended here, for a module-federation dev-server this never runs. npm alone
  // fails the whole install on an optional peer it cannot satisfy, so it gets a
  // scoped override; the other package managers only warn.
  if (detectPackageManager() === 'npm') {
    updateJson(tree, 'package.json', (packageJson) => {
      packageJson.overrides = {
        ...packageJson.overrides,
        '@nx/react': {
          ...packageJson.overrides?.['@nx/react'],
          ...withVersions(DEPENDENCIES, ['express']),
        },
      };
      return packageJson;
    });
  }

  // @nx/react's applicationGenerator seeds react/react-dom into the root
  // manifest. The website now declares its own pinned versions, so drop the
  // root copies: without catalogs (npm) the root's floating range resolves to
  // a different version than the website's pin, installing a second React and
  // producing the "Invalid hook call" runtime crash.
  removeDependenciesFromPackageJson(tree, ['react', 'react-dom'], []);

  await addGeneratorMetricsIfApplicable(tree, [
    REACT_WEBSITE_APP_GENERATOR_INFO,
  ]);

  // TanStack Router's vite plugin owns this website's route tree and rewrites it
  // in its own (unformatted) shape whenever the config is loaded — including when
  // Nx computes the project graph — so formatting it here would only make
  // generation non-idempotent. The vended biome config excludes `**/*.gen.*`, so
  // the workspace's own `format` target leaves it alone too.
  await formatFilesInSubtree(tree, undefined, {
    ignore: tanstackRouter
      ? [joinPathFragments(libraryRoot, 'src', 'routeTree.gen.ts')]
      : [],
  });

  // The generated vite.config.mts imports these, and Nx's inferred `@nx/vite`
  // plugin loads that config when computing the project graph — so they must be
  // installed even if the caller would otherwise prefer to defer.
  return () =>
    installDependencies(tree, schema.preferInstallDependencies, {
      languages: ['typescript'],
      ensureResolvable: [
        ...(tailwind ? (['@tailwindcss/vite'] as const) : []),
        ...(tanstackRouter ? (['@tanstack/router-plugin'] as const) : []),
      ],
    });
}
export default tsReactWebsiteGenerator;
