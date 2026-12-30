/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import {
  addProjectConfiguration,
  generateFiles,
  readJson,
  type Tree,
  writeJson,
} from '@nx/devkit';
import { pyDynamoDBGenerator } from '../../../py/dynamodb/generator.js';
import { resolveContainers } from '../../../utils/containers.js';
import {
  addDependenciesToPackageJson,
  resetCatalogSupportCache,
} from '../../../utils/dependencies.js';
import { DEFAULT_GLOBAL_SECONDARY_INDEXES } from '../../../utils/dynamodb-config.js';
import { formatContent, formatFilesInSubtree } from '../../../utils/format.js';
import { ensureSharedScriptsProject } from '../../../utils/shared-scripts.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import { importMigration } from '../../../utils/test-migration.js';
import migration from './migration.js';
import { SHIPPED_CREATE_LOCAL_TABLE } from './shipped-create-local-table.js';

vi.mock('../../../utils/containers', () => ({
  resolveContainers: vi.fn(),
}));

/**
 * A Python project's Nx name is `<scope>.<module_name>` and its directory is
 * named after the project, so a table called `MyTable` in workspace `proj` is
 * `proj.my_table` under `packages/my_table`.
 */
const TABLE_ROOT = 'packages/my_table';
const CONFIG = `${TABLE_ROOT}/config.json`;
const CONTRIBUTORS = 'packages/common/scripts/src/emulator/contributors';
const CONTRIBUTOR = `${CONTRIBUTORS}/my-table-dynamodb.ts`;
const TABLE_MODULE = 'packages/common/scripts/src/dynamodb/table.ts';
const CREATE_LOCAL_TABLE =
  'packages/common/scripts/src/dynamodb/create-local-table.ts';
const SCRIPTS_PACKAGE_JSON = 'packages/common/scripts/package.json';

/**
 * `create-local-table.ts` as v1.16.1 vended it — taken from that release, not
 * written by hand, so what this migration leaves alone is the file a user
 * actually holds. `formatFilesInSubtree` runs over it because a workspace holds
 * the formatted rendering of a template, not the template text. Outside `src`,
 * so the compile target's asset glob does not ship a fixture to users; see
 * `packages/nx-plugin/__fixtures__/README.md`. Four directories up is the
 * package root from either `latest/<name>` or the `v<x.y.z>/<nnnn>-<name>` the
 * release backfill moves this migration to.
 */
const OLD_SCRIPTS_DIR = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  '..',
  '__fixtures__',
  'dynamodb-scripts-v1.16.0',
);

/** The range v1.16.1 vended, so the migration's own add is a real upgrade. */
const V1_16_DYNAMODB_CLIENT = '3.1189.0';
/** The `tsx` range that release vended at the workspace root. */
const V1_16_TSX = '4.20.3';

/** The `config.json` the py#dynamodb generator writes for `MyTable`. */
const generatedConfig = (tableName: string) => ({
  runtimeConfigKey: 'MyTable',
  localDev: {
    port: 8000,
    tableName,
    image: 'public.ecr.aws/aws-dynamodb-local/aws-dynamodb-local:latest',
    containerName: 'proj-dynamodb',
    containerEngine: 'docker',
  },
  tableConfig: {
    globalSecondaryIndexes: DEFAULT_GLOBAL_SECONDARY_INDEXES,
  },
});

/**
 * The shared DynamoDB scripts as v1.16.1 left them, with the self-contained
 * `create-local-table.ts` of that release and no emulator scripts, because
 * nothing in such a workspace vended them. One set per workspace, so this is
 * separate from seeding a project.
 */
const seedScripts = async (tree: Tree): Promise<void> => {
  // The real project, so the shared scripts the migration vends land beside the
  // release's own rather than replacing them: `ensureSharedScriptsProject`
  // deletes `src` when it has to create the project itself.
  await ensureSharedScriptsProject(tree);
  generateFiles(
    tree,
    OLD_SCRIPTS_DIR,
    'packages/common/scripts/src/dynamodb',
    {},
  );
  // Through the plugin's own helper, which writes the manifest reference and
  // the workspace catalog entry together. A hand-written `catalog:` with no
  // catalog entry is a state no real workspace is in, and devkit throws
  // resolving it as soon as the migration adds the dependency again.
  addDependenciesToPackageJson(
    tree,
    { '@aws-sdk/client-dynamodb': V1_16_DYNAMODB_CLIENT },
    {},
    SCRIPTS_PACKAGE_JSON,
  );
  // `tsx` runs the scripts from the workspace root, so a release that vended
  // them put it there. The emulator scripts generator reads this to decide
  // whether to write a version over a catalog reference.
  addDependenciesToPackageJson(tree, {}, { tsx: V1_16_TSX });
};

interface TableOptions {
  /** The Nx project name, `<scope>.<module_name>` for a Python project. */
  name?: string;
  root?: string;
  generator?: string | null;
  config?: object | null;
  /**
   * Whether the workspace's package manager has catalogs. A pnpm workspace
   * records the range in `pnpm-workspace.yaml` and writes `catalog:` into the
   * manifest; npm and yarn classic write the range itself.
   */
  catalogs?: boolean;
}

/**
 * A Python DynamoDB project as v1.16.1 left one: the project and its
 * `config.json`, on top of the shared scripts of that release.
 */
const seedTable = async (
  tree: Tree,
  options: TableOptions = {},
): Promise<void> => {
  const {
    name = 'proj.my_table',
    root = `packages/${name.split('.')[1]}`,
    generator = 'py#dynamodb',
    catalogs = true,
    config = generatedConfig('proj-my-table'),
  } = options;

  // The documented opt-out, which is how a workspace that keeps direct ranges
  // is configured — rather than removing a package-manager marker, which the
  // launcher's own user agent overrides anyway.
  if (!catalogs) {
    tree.write(
      'aws-nx-plugin.config.mts',
      [
        "import { AwsNxPluginConfig } from '@aws/nx-plugin';",
        '',
        'export default {',
        '  packageManager: { catalogs: false },',
        '} satisfies AwsNxPluginConfig;',
        '',
      ].join('\n'),
    );
  }

  addProjectConfiguration(tree, name, {
    name,
    root,
    sourceRoot: root,
    ...(generator && { metadata: { generator, ports: [8000] } as never }),
    targets: {
      dev: {
        executor: 'nx:run-commands',
        continuous: true,
        options: {
          commands: [
            'tsx ../common/scripts/src/dynamodb/start-container.ts',
            'tsx ../common/scripts/src/dynamodb/create-local-table.ts',
          ],
          parallel: true,
          cwd: '{projectRoot}',
        },
      },
    },
  });
  if (config) {
    writeJson(tree, `${root}/config.json`, config);
  }
  await seedScripts(tree);
  await formatFilesInSubtree(tree);
};

/**
 * A TypeScript DynamoDB project beside the Python one, for the cases that have
 * to show this migration leaves it to `add-ts-dynamodb-emulator-contributor`.
 */
const seedTsTable = async (tree: Tree): Promise<void> => {
  addProjectConfiguration(tree, '@proj/ts-table', {
    name: '@proj/ts-table',
    root: 'packages/ts-table',
    sourceRoot: 'packages/ts-table/src',
    metadata: { generator: 'ts#dynamodb', ports: [8000] } as never,
    targets: {},
  });
  tree.write(
    'packages/ts-table/package.json',
    JSON.stringify({ name: '@proj/ts-table', type: 'module' }),
  );
  writeJson(
    tree,
    'packages/ts-table/config.json',
    generatedConfig('proj-ts-table'),
  );
  await seedScripts(tree);
  await formatFilesInSubtree(tree);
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

describe('add-py-dynamodb-emulator-contributor migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
    vi.mocked(resolveContainers).mockResolvedValue('docker');
  });

  /**
   * `catalogsEnabled` reads `supportsCatalogs`, which caches per tree root and
   * package manager, so the opt-out below must not leak into the next test.
   */
  afterEach(() => {
    resetCatalogSupportCache();
  });

  it('should add the contributor and what it imports', async () => {
    await seedTable(tree);

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    const contributor = tree.read(CONTRIBUTOR, 'utf-8');
    expect(contributor).toContain(`const PROJECT = 'proj.my_table'`);
    expect(contributor).toContain(
      `const CONFIG_PATH = '../../../../../my_table/config.json'`,
    );
    expect(contributor).toContain(`name: 'my-table-dynamodb'`);
    // The contract it imports its types from, and the module it creates the
    // table through.
    expect(
      tree.exists('packages/common/scripts/src/emulator/contributors.ts'),
    ).toBe(true);
    expect(tree.read(TABLE_MODULE, 'utf-8')).toContain(
      'export const ensureTable',
    );
    expect(readJson(tree, SCRIPTS_PACKAGE_JSON).dependencies).toHaveProperty(
      '@aws-sdk/client-dynamodb',
    );
    expect(readJson(tree, SCRIPTS_PACKAGE_JSON).dependencies).toHaveProperty(
      '@aws-sdk/client-appconfig',
    );
  });

  it('should seed the bytes v1.16.1 vended', async () => {
    await seedTable(tree);

    // What the migration recognises as the untouched vended copy: the frozen
    // template put through this workspace's own formatter, which is what
    // generation did. If the two ever part company the migration silently
    // stops recognising anything, so this pins them together.
    expect(tree.read(CREATE_LOCAL_TABLE, 'utf-8')).toBe(
      formatContent(tree, CREATE_LOCAL_TABLE, SHIPPED_CREATE_LOCAL_TABLE),
    );
  });

  it('should bring the release s create-local-table to the generated form', async () => {
    await seedTable(tree);
    expect(tree.read(CREATE_LOCAL_TABLE, 'utf-8')).toContain(
      'const ensureTable = async',
    );

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    const migrated = tree.read(CREATE_LOCAL_TABLE, 'utf-8');
    // The table logic now lives in the module the contributor shares with it.
    expect(migrated).toContain(
      "import { ensureTable, readDynamoDBConfig } from './table.js'",
    );
    expect(migrated).not.toContain('const ensureTable = async');
    expect(migrated).not.toContain('CreateTableCommand');
  });

  it('should recognise the vended copy under a non-default biome config', async () => {
    // `formatFilesInSubtree` renders with the workspace's own config, so a
    // wider `lineWidth` gives an untouched file different bytes from the frozen
    // literal. Telling this user they had edited it would be false.
    tree.write(
      'biome.json',
      JSON.stringify({
        formatter: { indentStyle: 'space', indentWidth: 4, lineWidth: 120 },
        javascript: { formatter: { quoteStyle: 'double' } },
      }),
    );
    await seedTable(tree);
    const asVended = tree.read(CREATE_LOCAL_TABLE, 'utf-8');
    // The seed really is a different rendering from the vended 80-column one,
    // or this would prove nothing.
    const atDefaults = createTreeUsingTsSolutionSetup();
    expect(asVended).not.toBe(
      formatContent(atDefaults, CREATE_LOCAL_TABLE, SHIPPED_CREATE_LOCAL_TABLE),
    );

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    // Double quotes here, because that is what this workspace's config asks
    // for — which is also why the migration's own check cannot be quoted.
    expect(tree.read(CREATE_LOCAL_TABLE, 'utf-8')).toContain(
      'from "./table.js"',
    );

    // And it stays recognised, so a second run is still a no-op.
    const second = await migration(tree);
    expect(second.nextSteps).toEqual([]);
  });

  it('should leave a create-local-table the user edited and report it', async () => {
    await seedTable(tree);
    const edited = `${tree.read(CREATE_LOCAL_TABLE, 'utf-8')}\n// my own retry tuning\n`;
    tree.write(CREATE_LOCAL_TABLE, edited);

    const { nextSteps } = await migration(tree);

    expect(tree.read(CREATE_LOCAL_TABLE, 'utf-8')).toBe(edited);
    expect(nextSteps).toEqual([
      `${CREATE_LOCAL_TABLE} has changed since it was generated, so it was left as it is. Today's version reads its table shape through ./table.ts, which the AWS Emulator contributor shares with it; reconcile your copy with that file if you want the two to stay in step.`,
    ]);
    // The contributor still arrives: the two are independent.
    expect(tree.exists(CONTRIBUTOR)).toBe(true);
  });

  it('should recognise a copy checked out with CRLF line endings', async () => {
    await seedTable(tree);
    tree.write(
      CREATE_LOCAL_TABLE,
      (tree.read(CREATE_LOCAL_TABLE, 'utf-8') ?? '').replace(/\n/g, '\r\n'),
    );

    const { nextSteps } = await migration(tree);

    // Not "has changed since it was generated": a Windows checkout holds the
    // same file, and reporting it would be a false claim.
    expect(nextSteps).toEqual([]);
    expect(tree.read(CREATE_LOCAL_TABLE, 'utf-8')).toContain(
      "from './table.js'",
    );
  });

  it('should be idempotent', async () => {
    await seedTable(tree);
    await migration(tree);
    const afterFirst = readAll(tree);

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(readAll(tree)).toEqual(afterFirst);
  });

  it('should keep a contributor the user edited', async () => {
    await seedTable(tree);
    await migration(tree);
    tree.write(CONTRIBUTOR, '// my own contributor\n');

    await migration(tree);

    expect(tree.read(CONTRIBUTOR, 'utf-8')).toBe('// my own contributor\n');
  });

  it('should give each table its own contributor', async () => {
    await seedTable(tree);
    await seedTable(tree, { name: 'proj.other_table' });

    await migration(tree);

    expect(tree.children(CONTRIBUTORS).sort()).toEqual([
      'README.md',
      'my-table-dynamodb.ts',
      'other-table-dynamodb.ts',
    ]);
    expect(
      tree.read(`${CONTRIBUTORS}/other-table-dynamodb.ts`, 'utf-8'),
    ).toContain(`const CONFIG_PATH = '../../../../../other_table/config.json'`);
  });

  it('should leave a ts#dynamodb project alone', async () => {
    await seedTsTable(tree);

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(tree.exists(`${CONTRIBUTORS}/ts-table-dynamodb.ts`)).toBe(false);
    expect(tree.exists(CONTRIBUTORS)).toBe(false);
    // Nothing was migrated, so the shared script is left to the migration that
    // owns ts#dynamodb projects.
    expect(tree.read(CREATE_LOCAL_TABLE, 'utf-8')).toBe(
      formatContent(tree, CREATE_LOCAL_TABLE, SHIPPED_CREATE_LOCAL_TABLE),
    );
  });

  it('should work on a workspace whose package manager has no catalogs', async () => {
    // A workspace that has opted out keeps the range in the manifest, so the
    // dependency the migration adds is compared as a plain version rather than
    // resolved through a catalog.
    await seedTable(tree, { catalogs: false });

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(tree.exists(CONTRIBUTOR)).toBe(true);
    const dependencies = readJson(tree, SCRIPTS_PACKAGE_JSON).dependencies;
    expect(dependencies['@aws-sdk/client-dynamodb']).not.toBe('catalog:');
    expect(dependencies['@aws-sdk/client-dynamodb']).toMatch(/^\d/);
  });

  it('should record the version in the catalog on a pnpm workspace', async () => {
    await seedTable(tree);

    await migration(tree);

    // The reference and the catalog entry move together; a reference with no
    // entry is what devkit refuses to resolve.
    expect(
      readJson(tree, SCRIPTS_PACKAGE_JSON).dependencies[
        '@aws-sdk/client-dynamodb'
      ],
    ).toBe('catalog:');
    expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toContain(
      '@aws-sdk/client-dynamodb',
    );
  });

  it('should do nothing in a workspace with no dynamodb project', async () => {
    addProjectConfiguration(tree, 'proj.api', {
      name: 'proj.api',
      root: 'packages/api',
      metadata: { generator: 'py#fast-api' } as never,
      targets: {},
    });
    // The baseline is already formatted, so what the comparison below shows is
    // the migration's own work rather than the seeding's.
    await formatFilesInSubtree(tree);
    const before = readAll(tree);

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(readAll(tree)).toEqual(before);
    expect(tree.exists('packages/common/scripts')).toBe(false);
  });

  it('should leave a project with no generator metadata alone', async () => {
    await seedTable(tree, { generator: null });

    await migration(tree);

    expect(tree.exists(CONTRIBUTOR)).toBe(false);
  });

  it('should report a project whose config.json is gone', async () => {
    await seedTable(tree, { config: null });

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([
      `proj.my_table has no ${CONFIG}, so the AWS Emulator contributor that creates its table could not be added. Re-run the py#dynamodb generator for it, or add the contributor by hand, if you want to run a connected project against AWS Emulator.`,
    ]);
    expect(tree.exists(CONTRIBUTOR)).toBe(false);
  });

  it.each([
    ['runtimeConfigKey is gone', { localDev: { tableName: 'proj-my-table' } }],
    ['the table name is gone', { runtimeConfigKey: 'MyTable' }],
    [
      'the index list is not a list',
      {
        runtimeConfigKey: 'MyTable',
        localDev: { tableName: 'proj-my-table' },
        tableConfig: { globalSecondaryIndexes: 'gsi1' },
      },
    ],
  ])('should report a config.json where %s', async (_what, config) => {
    await seedTable(tree, { config });

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([
      `${CONFIG} no longer holds the runtimeConfigKey, localDev.tableName and tableConfig.globalSecondaryIndexes the AWS Emulator contributor reads, so the contributor that creates proj.my_table's table could not be added. Restore those three values and re-run the py#dynamodb generator for it if you want to run a connected project against AWS Emulator.`,
    ]);
    // Nothing half-written: the contributors directory gains nothing.
    expect(tree.exists(CONTRIBUTOR)).toBe(false);
  });

  it('should report a config.json that is not valid JSON', async () => {
    await seedTable(tree);
    tree.write(CONFIG, '{ "runtimeConfigKey": ');

    const { nextSteps } = await migration(tree);

    // The contributor would parse it at run time, so a file that cannot be
    // parsed is reported here rather than vended against.
    expect(nextSteps).toEqual([
      `${CONFIG} no longer holds the runtimeConfigKey, localDev.tableName and tableConfig.globalSecondaryIndexes the AWS Emulator contributor reads, so the contributor that creates proj.my_table's table could not be added. Restore those three values and re-run the py#dynamodb generator for it if you want to run a connected project against AWS Emulator.`,
    ]);
    expect(tree.exists(CONTRIBUTOR)).toBe(false);
  });

  it('should carry the user s own index list to the emulated table', async () => {
    // The index list is the user's, per the guide's "Adding/Removing Global
    // Secondary Indexes" step, and the contributor reads it at run time rather
    // than baking it in — so a third index needs nothing from this migration.
    await seedTable(tree, {
      config: {
        runtimeConfigKey: 'MyTable',
        localDev: { tableName: 'proj-my-table' },
        tableConfig: {
          globalSecondaryIndexes: [
            { indexName: 'gsi3pk-gsi3sk-index', partitionKey: 'gsi3pk' },
          ],
        },
      },
    });

    await migration(tree);

    expect(tree.read(CONTRIBUTOR, 'utf-8')).toContain(
      'readDynamoDBConfig(configPath)',
    );
    expect(readJson(tree, CONFIG).tableConfig.globalSecondaryIndexes).toEqual([
      { indexName: 'gsi3pk-gsi3sk-index', partitionKey: 'gsi3pk' },
    ]);
  });

  /**
   * A workspace with a table in each language runs both migrations, and the
   * release decides which goes first — so the pair has to land in the same
   * place either way. Both own the shared `create-local-table.ts`, which is the
   * only file either could do differently depending on what the other has
   * already done.
   *
   * The sibling is loaded by name rather than by path: the weekly backfill
   * moves `latest/<name>` to `v<version>/<order>-<name>`, which a path import
   * would not survive.
   */
  describe('order against the ts#dynamodb migration', () => {
    const seedBoth = async (): Promise<Tree> => {
      const seeded = createTreeUsingTsSolutionSetup();
      await seedTable(seeded);
      await seedTsTable(seeded);
      return seeded;
    };

    it('should give the same workspace whichever runs first', async () => {
      const tsMigration = await importMigration(
        'add-ts-dynamodb-emulator-contributor',
      );
      const pyFirst = await seedBoth();
      const tsFirst = await seedBoth();

      await migration(pyFirst);
      await tsMigration(pyFirst);

      await tsMigration(tsFirst);
      await migration(tsFirst);

      expect(readAll(pyFirst)).toEqual(readAll(tsFirst));
      // And each language's table got its own contributor, in both orders.
      expect(tsFirst.children(CONTRIBUTORS).sort()).toEqual([
        'README.md',
        'my-table-dynamodb.ts',
        'ts-table-dynamodb.ts',
      ]);
    });

    it('should leave create-local-table converted once, whichever runs first', async () => {
      const tsMigration = await importMigration(
        'add-ts-dynamodb-emulator-contributor',
      );
      const seeded = await seedBoth();

      await tsMigration(seeded);
      const afterTs = seeded.read(CREATE_LOCAL_TABLE, 'utf-8');
      const { nextSteps } = await migration(seeded);

      // The second migration finds the new shape and says nothing about it,
      // while still doing its own work on the Python project.
      expect(nextSteps).toEqual([]);
      expect(seeded.read(CREATE_LOCAL_TABLE, 'utf-8')).toBe(afterTs);
      expect(afterTs).toContain(
        "import { ensureTable, readDynamoDBConfig } from './table.js'",
      );
      expect(seeded.exists(CONTRIBUTOR)).toBe(true);
    });
  });

  describe('convergence on what the generator writes today', () => {
    /**
     * A DynamoDB project generated by today's generator, to compare a migrated
     * one with. Same name and directory as the workspace `seedTable` builds, so
     * the path the contributor resolves its config through lines up.
     */
    const generateTable = async (): Promise<Tree> => {
      const fresh = createTreeUsingTsSolutionSetup();
      await pyDynamoDBGenerator(fresh, {
        name: 'MyTable',
        directory: 'packages',
        framework: 'pynamodb',
        infra: 'dynamodb',
        iac: 'cdk',
      });
      return fresh;
    };

    it.each([CONTRIBUTOR, TABLE_MODULE, CREATE_LOCAL_TABLE])(
      'should leave %s byte-identical to a generated one',
      async (file) => {
        const fresh = await generateTable();
        await seedTable(tree);

        await migration(tree);

        expect(tree.read(file, 'utf-8')).toBe(fresh.read(file, 'utf-8'));
      },
    );
  });
});
