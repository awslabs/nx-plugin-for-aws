/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addProjectConfiguration,
  generateFiles,
  type ProjectConfiguration,
  readJson,
  readProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { tsReactWebsiteGenerator } from '../../../ts/react-website/app/generator.js';
import { tsReactWebsiteAuthGenerator } from '../../../ts/react-website/cognito-auth/generator.js';
import { GRIT_INSERT_PLACEHOLDER } from '../../../utils/ast.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import { esmVars } from '../../../utils/module-format.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import { importMigration } from '../../../utils/test-migration.js';
import migration from './migration.js';

/**
 * The website's vite config as v1.13.0 generated it — taken from a workspace
 * that release produced, not written by hand, so the migration's anchors are
 * tested against the file a user actually holds. Outside `src`, so the compile
 * target's asset glob does not ship a fixture to users; see
 * `packages/nx-plugin/__fixtures__/README.md`. Four directories up is the
 * package root from either `latest/<name>` or the `v<x.y.z>/<nnnn>-<name>` the
 * release backfill moves this migration to.
 */
const OLD_VITE_CONFIG = readFileSync(
  join(
    import.meta.dirname,
    '..',
    '..',
    '..',
    '..',
    '__fixtures__',
    'website-emulate-v1.13.0',
    'vite.config.mts.fixture',
  ),
  'utf-8',
);

const WEBSITE = 'packages/website';
const VITE_CONFIG = `${WEBSITE}/vite.config.mts`;
const PROXY = `${WEBSITE}/emulator-proxy.ts`;
const CONTRIBUTOR =
  'packages/common/scripts/src/emulator/contributors/website-cognito.ts';
const RUNTIME_CONFIG = 'packages/common/scripts/src/emulator/runtime-config.ts';
const EMULATE_COMMAND =
  'tsx ../common/scripts/src/emulator/emulate.ts vite --mode local-dev --host 127.0.0.1 --strictPort';

interface WebsiteOptions {
  generator?: string;
  authGenerator?: string | null;
  viteConfig?: string | null;
  dev?: ProjectConfiguration['targets'];
  emulate?: boolean;
}

/**
 * A React website as v1.13.0 left it. `formatFilesInSubtree` runs over the
 * seeded config because a workspace holds the formatted rendering of what the
 * generator wrote, not the template text.
 */
const seedWebsite = async (
  tree: Tree,
  options: WebsiteOptions = {},
): Promise<void> => {
  const {
    generator = 'ts#react-website',
    authGenerator = 'ts#react-website#auth',
    viteConfig = OLD_VITE_CONFIG,
    dev,
    emulate = false,
  } = options;

  addProjectConfiguration(tree, '@proj/website', {
    name: '@proj/website',
    root: WEBSITE,
    sourceRoot: `${WEBSITE}/src`,
    metadata: {
      generator,
      ports: [4200],
      ...(authGenerator && {
        components: [
          { generator: 'ts#react-website#runtime-config', path: 'x' },
          { generator: authGenerator, path: 'src/components/CognitoAuth' },
        ],
      }),
    } as never,
    targets: {
      dev: {
        executor: 'nx:run-commands',
        continuous: true,
        options: { command: 'vite --mode local-dev', cwd: '{projectRoot}' },
        ...dev?.dev,
      },
      ...(emulate && {
        emulate: { executor: 'nx:run-commands', options: { command: 'mine' } },
      }),
    },
  });
  tree.write(
    `${WEBSITE}/package.json`,
    JSON.stringify({ name: '@proj/website', type: 'module' }),
  );
  if (viteConfig !== null) {
    tree.write(VITE_CONFIG, viteConfig);
  }
  await formatFilesInSubtree(tree);
};

/** An emulating tRPC API, as #1400 leaves one. */
const seedApi = (tree: Tree, emulate = true): void => {
  addProjectConfiguration(tree, '@proj/api', {
    name: '@proj/api',
    root: 'packages/api',
    targets: {
      dev: { executor: 'nx:run-commands', continuous: true, options: {} },
      ...(emulate && {
        emulate: {
          executor: 'nx:run-commands',
          continuous: true,
          options: { commands: ['tsx x'] },
        },
      }),
    },
  });
};

/** Every file in the tree with its content, to compare two runs by. */
const readAll = (tree: Tree, dir = ''): Record<string, string | null> =>
  tree.isFile(dir)
    ? { [dir]: tree.read(dir, 'utf-8') }
    : Object.assign(
        {},
        ...tree
          .children(dir)
          .map((child) => readAll(tree, dir ? `${dir}/${child}` : child)),
      );

const emulateTarget = (tree: Tree) =>
  readProjectConfiguration(tree, '@proj/website').targets?.emulate;

describe('add-react-website-emulate-target migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
  });

  it('should add the target, the proxy and the vite config entry together', async () => {
    await seedWebsite(tree);

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(emulateTarget(tree)).toEqual({
      executor: 'nx:run-commands',
      continuous: true,
      options: {
        command: EMULATE_COMMAND,
        cwd: '{projectRoot}',
        env: { AWS_EMULATOR_DEV_PROXY: '1' },
      },
    });
    expect(tree.exists(PROXY)).toBe(true);
    const config = tree.read(VITE_CONFIG, 'utf-8')!;
    expect(config).toContain(
      "import { emulatorProxy } from './emulator-proxy'",
    );
    expect(config.split('emulatorProxy()')).toHaveLength(2);
    expect(config).not.toContain(GRIT_INSERT_PLACEHOLDER);
    // The shared scripts the target runs come with it.
    expect(tree.exists('packages/common/scripts/src/emulator/emulate.ts')).toBe(
      true,
    );
  });

  it('should seed the pool for a website whose auth is configured', async () => {
    await seedWebsite(tree);

    await migration(tree);

    const contributor = tree.read(CONTRIBUTOR, 'utf-8')!;
    expect(contributor).toContain("const POOL_NAME = 'website-local'");
    expect(contributor).toContain("const PORT = '4200'");
    expect(
      readJson(tree, 'packages/common/scripts/package.json').dependencies,
    ).toHaveProperty('@aws-sdk/client-cognito-identity');
  });

  // The proxy it writes is a plain `.ts` file in the website, not a config, so
  // the website has to declare what that file imports or its own `lint` fails.
  it('should declare vite on the website it writes the proxy into', async () => {
    await seedWebsite(tree);

    await migration(tree);

    expect(tree.read(PROXY, 'utf-8')!).toContain("from 'vite'");
    const { devDependencies } = readJson(tree, `${WEBSITE}/package.json`);
    expect(devDependencies).toHaveProperty('vite');
  });

  it('should keep the contributor s AWS clients out of the website app', async () => {
    await seedWebsite(tree);

    await migration(tree);

    const scripts = readJson(tree, 'packages/common/scripts/package.json');
    const website = readJson(tree, `${WEBSITE}/package.json`);
    for (const client of [
      '@aws-sdk/client-cognito-identity-provider',
      '@aws-sdk/client-cognito-identity',
      '@aws-sdk/client-iam',
    ] as const) {
      // The contributor that imports them lives in the shared scripts
      // package; the website itself imports none of them.
      expect(scripts.dependencies).toHaveProperty(client);
      expect(website.dependencies ?? {}).not.toHaveProperty(client);
      expect(website.devDependencies ?? {}).not.toHaveProperty(client);
    }
  });

  it('should leave a website with no auth without a contributor', async () => {
    await seedWebsite(tree, { authGenerator: null });

    await migration(tree);

    // Nothing reads cognitoProps, and writing them would replace the runtime
    // config the website's own dev server reads.
    expect(tree.exists(CONTRIBUTOR)).toBe(false);
    expect(tree.exists(PROXY)).toBe(true);
  });

  it('should reach a website recorded under the pre-v0.38.0 generator id', async () => {
    await seedWebsite(tree, {
      generator: 'ts#cloudscape-website',
      authGenerator: 'ts#cloudscape-website#auth',
    });

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(emulateTarget(tree)?.options?.command).toBe(EMULATE_COMMAND);
    expect(tree.exists(CONTRIBUTOR)).toBe(true);
  });

  it('should mirror a connected API onto the emulate target', async () => {
    seedApi(tree);
    await seedWebsite(tree, {
      dev: {
        dev: {
          dependsOn: [
            { projects: ['@proj/api'], target: 'dev' },
            'generate-client',
          ],
        },
      },
    });

    await migration(tree);

    expect(emulateTarget(tree)?.dependsOn).toEqual([
      { projects: ['@proj/api'], target: 'emulate' },
      'generate-client',
    ]);
    // `dev` keeps its own array, so neither target changed the other.
    expect(
      readProjectConfiguration(tree, '@proj/website').targets?.dev?.dependsOn,
    ).toEqual([{ projects: ['@proj/api'], target: 'dev' }, 'generate-client']);
  });

  it('should leave out a dependency that cannot be emulated', async () => {
    seedApi(tree, false);
    await seedWebsite(tree, {
      dev: { dev: { dependsOn: [{ projects: ['@proj/api'], target: 'dev' }] } },
    });

    await migration(tree);

    // Naming it would give the user a target that cannot run.
    expect(emulateTarget(tree)?.dependsOn).toBeUndefined();
  });

  it('should report a dev dependency that names no project to mirror', async () => {
    // No connection generator writes this, but a hand-edited `dev` can, and
    // there is nothing here to say which project's `emulate` was meant.
    await seedWebsite(tree, {
      dev: { dev: { dependsOn: [{ target: 'dev' }] } },
    });

    const { nextSteps } = await migration(tree);

    expect(emulateTarget(tree)?.options?.command).toBe(EMULATE_COMMAND);
    expect(emulateTarget(tree)?.dependsOn).toBeUndefined();
    expect(nextSteps).toHaveLength(1);
    expect(nextSteps[0]).toContain('@proj/website');
    expect(nextSteps[0]).toContain('"target":"dev"');
  });

  it('should report and change nothing when the vite config has diverged', async () => {
    await seedWebsite(tree, {
      viteConfig: `import { defineConfig } from 'vite';\nexport default defineConfig(() => ({ root: '.' }));\n`,
    });
    const before = tree.read(VITE_CONFIG, 'utf-8');

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toHaveLength(1);
    expect(nextSteps[0]).toContain('@proj/website');
    expect(nextSteps[0]).toContain('vite.config.mts has changed');
    // All or nothing: no target without the proxy it needs.
    expect(tree.read(VITE_CONFIG, 'utf-8')).toBe(before);
    expect(emulateTarget(tree)).toBeUndefined();
    expect(tree.exists(PROXY)).toBe(false);
  });

  it('should report a website with no vite config at all', async () => {
    await seedWebsite(tree, { viteConfig: null });

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toHaveLength(1);
    expect(nextSteps[0]).toContain('no vite.config.mts');
    expect(emulateTarget(tree)).toBeUndefined();
  });

  it('should keep a vite config whose plugins the migration cannot place once', async () => {
    // Two `plugins:` arrays inside defineConfig: the append would fill only
    // the first placeholder and leave the sentinel in the user's source.
    await seedWebsite(tree, {
      viteConfig: OLD_VITE_CONFIG.replace(
        '  // Uncomment this if you are using workers.',
        '  worker: { plugins: [react()] },\n',
      ),
    });
    const before = tree.read(VITE_CONFIG, 'utf-8');

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toHaveLength(1);
    expect(tree.read(VITE_CONFIG, 'utf-8')).toBe(before);
    expect(tree.read(VITE_CONFIG, 'utf-8')).not.toContain(
      GRIT_INSERT_PLACEHOLDER,
    );
    expect(emulateTarget(tree)).toBeUndefined();
  });

  it('should be a no-op on a project that is not a React website', async () => {
    addProjectConfiguration(tree, '@proj/api', {
      name: '@proj/api',
      root: 'packages/api',
      metadata: { generator: 'ts#trpc-api' } as never,
      targets: {},
    });

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(
      readProjectConfiguration(tree, '@proj/api').targets?.emulate,
    ).toBeUndefined();
  });

  it('should leave an emulate target the user already has', async () => {
    await seedWebsite(tree, { emulate: true });

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(emulateTarget(tree)).toEqual({
      executor: 'nx:run-commands',
      options: { command: 'mine' },
    });
    expect(tree.exists(PROXY)).toBe(false);
  });

  it('should be idempotent', async () => {
    await seedWebsite(tree);

    await migration(tree);
    const first = {
      config: tree.read(VITE_CONFIG, 'utf-8'),
      proxy: tree.read(PROXY, 'utf-8'),
      target: emulateTarget(tree),
      contributor: tree.read(CONTRIBUTOR, 'utf-8'),
    };
    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(tree.read(VITE_CONFIG, 'utf-8')).toBe(first.config);
    expect(tree.read(PROXY, 'utf-8')).toBe(first.proxy);
    expect(emulateTarget(tree)).toEqual(first.target);
    expect(tree.read(CONTRIBUTOR, 'utf-8')).toBe(first.contributor);
  });

  describe('when the auth endpoint overrides did not reach the website', () => {
    const COGNITO_AUTH = `${WEBSITE}/src/components/CognitoAuth/index.tsx`;
    const USE_SIGV4 = `${WEBSITE}/src/hooks/useSigV4.tsx`;

    /**
     * The two files `website-auth-endpoint-overrides` edits, as v1.13.0
     * generated them: the shapes that migration's anchors match.
     */
    const GENERATED = {
      [COGNITO_AUTH]:
        'const props = {\n  authority: `https://cognito-idp.${cognitoProps.region}.amazonaws.com/${cognitoProps.userPoolId}`,\n};\n',
      [USE_SIGV4]:
        'const credentials = fromCognitoIdentityPool({\n  clientConfig: { region: cognitoProps.region },\n});\n',
    };

    /** The same two files reshaped, so that migration leaves them alone. */
    const RESHAPED = {
      [COGNITO_AUTH]: 'const props = { authority: buildAuthority() };\n',
      [USE_SIGV4]:
        'const credentials = fromCognitoIdentityPool({\n  clientConfig: regionConfig,\n});\n',
    };

    /**
     * The website with its two auth files, run through the migration that owns
     * them — so what this migration meets is what that one really leaves,
     * rather than a shape written here by hand.
     */
    const seedThroughOverrides = async (
      files: Partial<Record<string, string>>,
    ): Promise<string[]> => {
      await seedWebsite(tree);
      for (const [path, content] of Object.entries(files)) {
        tree.write(path, content!);
      }
      const overrides = await importMigration(
        'website-auth-endpoint-overrides',
      );
      const { nextSteps } = await overrides(tree);
      return nextSteps ?? [];
    };

    // `nx migrate` runs the two migrations by name when one commit added
    // both, so this one runs first (#1406 on main, run 49313540511).
    it('should add the target on the first run when it runs before the overrides', async () => {
      await seedWebsite(tree);
      for (const [path, content] of Object.entries(GENERATED)) {
        tree.write(path, content);
      }
      const overrides = await importMigration(
        'website-auth-endpoint-overrides',
      );

      const { nextSteps } = await migration(tree);
      expect(await overrides(tree)).toEqual({ nextSteps: [] });

      expect(nextSteps).toEqual([]);
      expect(emulateTarget(tree)?.options?.command).toBe(EMULATE_COMMAND);
      expect(tree.exists(CONTRIBUTOR)).toBe(true);
      expect(tree.read(COGNITO_AUTH, 'utf-8')).toContain(
        'cognitoProps.authority',
      );
      expect(tree.read(USE_SIGV4, 'utf-8')).toContain(
        'cognitoProps.identityEndpoint',
      );
    });

    it('should change nothing when both migrations run a second time', async () => {
      await seedWebsite(tree);
      for (const [path, content] of Object.entries(GENERATED)) {
        tree.write(path, content);
      }
      const overrides = await importMigration(
        'website-auth-endpoint-overrides',
      );
      await migration(tree);
      await overrides(tree);
      const first = readAll(tree);

      const { nextSteps } = await migration(tree);
      await overrides(tree);

      expect(nextSteps).toEqual([]);
      expect(readAll(tree)).toEqual(first);
    });

    it('should add the target when both files took the edit', async () => {
      const reported = await seedThroughOverrides(GENERATED);
      expect(reported).toEqual([]);

      const { nextSteps } = await migration(tree);

      expect(nextSteps).toEqual([]);
      expect(emulateTarget(tree)?.options?.command).toBe(EMULATE_COMMAND);
      expect(tree.exists(CONTRIBUTOR)).toBe(true);
    });

    it('should skip and report a website neither file reached', async () => {
      const reported = await seedThroughOverrides(RESHAPED);
      expect(reported).toHaveLength(2);

      const { nextSteps } = await migration(tree);

      // A target whose sign-in cannot work is worse than no target: nothing
      // in these files reads the endpoints the contributor seeds.
      expect(emulateTarget(tree)).toBeUndefined();
      expect(tree.exists(PROXY)).toBe(false);
      expect(tree.exists(CONTRIBUTOR)).toBe(false);
      expect(nextSteps).toHaveLength(1);
      expect(nextSteps[0]).toContain(COGNITO_AUTH);
      expect(nextSteps[0]).toContain(USE_SIGV4);
    });

    it('should skip when only one of the two was reached', async () => {
      await seedThroughOverrides({
        [COGNITO_AUTH]: GENERATED[COGNITO_AUTH],
        [USE_SIGV4]: RESHAPED[USE_SIGV4],
      });

      const { nextSteps } = await migration(tree);

      expect(emulateTarget(tree)).toBeUndefined();
      expect(nextSteps).toHaveLength(1);
    });

    // useSigV4 reaches a website only through an IAM-auth API connection, so
    // a website without one has no such file — which is not a file that has
    // diverged.
    it('should add the target to a website that has no useSigV4 at all', async () => {
      await seedThroughOverrides({
        [COGNITO_AUTH]: GENERATED[COGNITO_AUTH],
      });

      const { nextSteps } = await migration(tree);

      expect(nextSteps).toEqual([]);
      expect(emulateTarget(tree)?.options?.command).toBe(EMULATE_COMMAND);
    });

    it('should leave a website with no auth alone whatever those files hold', async () => {
      await seedWebsite(tree, { authGenerator: null });
      for (const [path, content] of Object.entries(RESHAPED)) {
        tree.write(path, content);
      }

      const { nextSteps } = await migration(tree);

      expect(nextSteps).toEqual([]);
      expect(emulateTarget(tree)?.options?.command).toBe(EMULATE_COMMAND);
    });
  });

  describe('convergence on what the generators write today', () => {
    /**
     * A website generated by today's generators, to compare a migrated one
     * with. Same name and directory as the workspace the fixture came from, so
     * every path inside the vite config lines up; only the workspace scope
     * differs, and that is substituted where the fixture is seeded.
     */
    const generateWebsite = async (): Promise<Tree> => {
      const fresh = createTreeUsingTsSolutionSetup();
      await tsReactWebsiteGenerator(fresh, {
        name: 'website',
        directory: 'packages',
        iac: 'cdk',
      });
      return fresh;
    };

    it('should leave the vite config byte-identical to a generated one', async () => {
      const fresh = await generateWebsite();
      await seedWebsite(tree, {
        viteConfig: OLD_VITE_CONFIG.replaceAll('@monorepo/', '@proj/'),
      });

      await migration(tree);

      expect(tree.read(VITE_CONFIG, 'utf-8')).toBe(
        fresh.read(VITE_CONFIG, 'utf-8'),
      );
    });

    it('should leave the emulate target identical to a generated one', async () => {
      const fresh = await generateWebsite();
      await seedWebsite(tree);

      await migration(tree);

      expect(emulateTarget(tree)).toEqual(
        readProjectConfiguration(fresh, '@proj/website').targets?.emulate,
      );
    });

    it('should vend the same proxy and emulator scripts a generated one has', async () => {
      const fresh = await generateWebsite();
      await seedWebsite(tree);

      await migration(tree);

      for (const file of [
        PROXY,
        'packages/common/scripts/src/emulator/emulate.ts',
        'packages/common/scripts/src/emulator/contributors.ts',
      ]) {
        expect(tree.read(file, 'utf-8')).toBe(fresh.read(file, 'utf-8'));
      }
    });

    it('should vend the contributor a generated website with auth has', async () => {
      const fresh = await generateWebsite();
      await tsReactWebsiteAuthGenerator(fresh, {
        project: '@proj/website',
        cognitoDomain: 'test',
        allowSignup: true,
        iac: 'cdk',
      });
      await seedWebsite(tree);

      await migration(tree);

      expect(tree.read(CONTRIBUTOR, 'utf-8')).toBe(
        fresh.read(CONTRIBUTOR, 'utf-8'),
      );
    });
  });

  describe('on a workspace the emulator migrations already ran on', () => {
    /**
     * A workspace that already had the v1.13.0 emulator scripts — one with an
     * emulating API — and has been carried across by the migration that paged
     * their AppConfig list calls. This migration runs after that one in the
     * same release, so it has to leave its edit in place: the scripts are
     * vended `KeepExisting`, and re-vending them must not take the workspace
     * back to the shipped text.
     */
    const seedPagedScripts = async (): Promise<string> => {
      generateFiles(
        tree,
        join(
          import.meta.dirname,
          '..',
          '..',
          '..',
          '..',
          '__fixtures__',
          'emulator-scripts-v1.13.0',
        ),
        'packages/common/scripts/src/emulator',
        esmVars(tree),
      );
      await formatFilesInSubtree(tree);
      const paginate = await importMigration(
        'emulator-paginate-list-deployments',
      );
      await paginate(tree);
      const paged = tree.read(RUNTIME_CONFIG, 'utf-8')!;
      // The edit the earlier migration made, which this one must not undo.
      expect(paged).toContain('NextToken: nextToken');
      return paged;
    };

    it('should keep the paged list call and still add the website target', async () => {
      seedApi(tree);
      await seedWebsite(tree);
      const paged = await seedPagedScripts();

      const { nextSteps } = await migration(tree);

      expect(nextSteps).toEqual([]);
      expect(tree.read(RUNTIME_CONFIG, 'utf-8')).toBe(paged);
      expect(emulateTarget(tree)?.options?.command).toBe(EMULATE_COMMAND);
      expect(tree.exists(PROXY)).toBe(true);
    });
  });
});
