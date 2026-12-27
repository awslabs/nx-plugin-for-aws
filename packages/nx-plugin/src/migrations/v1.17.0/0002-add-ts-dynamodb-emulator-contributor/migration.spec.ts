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
import { tsDynamoDBGenerator } from '../../../ts/dynamodb/generator.js';
import { resolveContainers } from '../../../utils/containers.js';
import {
  addDependenciesToPackageJson,
  resetCatalogSupportCache,
} from '../../../utils/dependencies.js';
import { DEFAULT_GLOBAL_SECONDARY_INDEXES } from '../../../utils/dynamodb-config.js';
import { formatContent, formatFilesInSubtree } from '../../../utils/format.js';
import { ensureSharedScriptsProject } from '../../../utils/shared-scripts.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import migration from './migration.js';
import { SHIPPED_CREATE_LOCAL_TABLE } from './shipped-create-local-table.js';

vi.mock('../../../utils/containers', () => ({
  resolveContainers: vi.fn(),
}));

const TABLE_ROOT = 'packages/my-table';
const CONFIG = `${TABLE_ROOT}/config.json`;
const CONTRIBUTORS = 'packages/common/scripts/src/emulator/contributors';
const CONTRIBUTOR = `${CONTRIBUTORS}/my-table-dynamodb.ts`;
const TABLE_MODULE = 'packages/common/scripts/src/dynamodb/table.ts';
const CREATE_LOCAL_TABLE =
  'packages/common/scripts/src/dynamodb/create-local-table.ts';
const SCRIPTS_PACKAGE_JSON = 'packages/common/scripts/package.json';

/**
 * `create-local-table.ts` as v1.16.0 vended it — taken from that release, not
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

interface TableOptions {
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

/** The range v1.16.0 vended, so the migration's own add is a real upgrade. */
const V1_16_0_DYNAMODB_CLIENT = '3.1189.0';

/**
 * A DynamoDB project as v1.16.0 left one: the project, its `config.json`, and
 * the shared DynamoDB scripts with the self-contained `create-local-table.ts`
 * of that release. No emulator scripts, because nothing in such a workspace
 * vended them.
 */
const seedTable = async (
  tree: Tree,
  options: TableOptions = {},
): Promise<void> => {
  const {
    name = 'my-table',
    root = `packages/${name}`,
    generator = 'ts#dynamodb',
    catalogs = true,
    config = {
      runtimeConfigKey: 'MyTable',
      localDev: {
        port: 8000,
        tableName: `proj-${name}`,
        image: 'public.ecr.aws/aws-dynamodb-local/aws-dynamodb-local:latest',
        containerName: 'proj-dynamodb',
        containerEngine: 'docker',
      },
      tableConfig: {
        globalSecondaryIndexes: DEFAULT_GLOBAL_SECONDARY_INDEXES,
      },
    },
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

  addProjectConfiguration(tree, `@proj/${name}`, {
    name: `@proj/${name}`,
    root,
    sourceRoot: `${root}/src`,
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
  tree.write(
    `${root}/package.json`,
    JSON.stringify({ name: `@proj/${name}`, type: 'module' }),
  );
  if (config) {
    writeJson(tree, `${root}/config.json`, config);
  }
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
  // resolving it as soon as the migration adds the dependency again — which is
  // what failed `Unit Tests (shard 2/10)` on the first head of this PR.
  addDependenciesToPackageJson(
    tree,
    { '@aws-sdk/client-dynamodb': V1_16_0_DYNAMODB_CLIENT },
    {},
    SCRIPTS_PACKAGE_JSON,
  );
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

describe('add-ts-dynamodb-emulator-contributor migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
    vi.mocked(resolveContainers).mockResolvedValue('docker');
  });

  it('should add the contributor and what it imports', async () => {
    await seedTable(tree);

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    const contributor = tree.read(CONTRIBUTOR, 'utf-8');
    expect(contributor).toContain(`const PROJECT = '@proj/my-table'`);
    expect(contributor).toContain(
      `const CONFIG_PATH = '../../../../../my-table/config.json'`,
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
  });

  it('should seed the bytes v1.16.0 vended', async () => {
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
    // literal — 177 lines against 200, differing from the first wrapped
    // signature on. Telling this user they had edited it would be false.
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
    await seedTable(tree, { name: 'other-table' });

    await migration(tree);

    expect(tree.children(CONTRIBUTORS).sort()).toEqual([
      'README.md',
      'my-table-dynamodb.ts',
      'other-table-dynamodb.ts',
    ]);
    expect(
      tree.read(`${CONTRIBUTORS}/other-table-dynamodb.ts`, 'utf-8'),
    ).toContain(`const CONFIG_PATH = '../../../../../other-table/config.json'`);
  });

  it('should leave a py#dynamodb project alone', async () => {
    await seedTable(tree, { generator: 'py#dynamodb' });

    const { nextSteps } = await migration(tree);

    expect(nextSteps).toEqual([]);
    expect(tree.exists(CONTRIBUTOR)).toBe(false);
    expect(tree.exists(CONTRIBUTORS)).toBe(false);
    // Nothing was migrated, so the shared script is left as it is too.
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

  /**
   * `catalogsEnabled` reads `supportsCatalogs`, which caches per tree root and
   * package manager, so the opt-out above must not leak into the next test.
   */
  afterEach(() => {
    resetCatalogSupportCache();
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
    addProjectConfiguration(tree, '@proj/api', {
      name: '@proj/api',
      root: 'packages/api',
      metadata: { generator: 'ts#trpc-api' } as never,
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
      `@proj/my-table has no ${CONFIG}, so the AWS Emulator contributor that creates its table could not be added. Re-run the ts#dynamodb generator for it, or add the contributor by hand, if you want to run a connected project against AWS Emulator.`,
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
      `${CONFIG} no longer holds the runtimeConfigKey, localDev.tableName and tableConfig.globalSecondaryIndexes the AWS Emulator contributor reads, so the contributor that creates @proj/my-table's table could not be added. Restore those three values and re-run the ts#dynamodb generator for it if you want to run a connected project against AWS Emulator.`,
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
      `${CONFIG} no longer holds the runtimeConfigKey, localDev.tableName and tableConfig.globalSecondaryIndexes the AWS Emulator contributor reads, so the contributor that creates @proj/my-table's table could not be added. Restore those three values and re-run the ts#dynamodb generator for it if you want to run a connected project against AWS Emulator.`,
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

  describe('convergence on what the generator writes today', () => {
    /**
     * A DynamoDB project generated by today's generator, to compare a migrated
     * one with. Same name and directory as the workspace `seedTable` builds, so
     * the path the contributor resolves its config through lines up.
     */
    const generateTable = async (): Promise<Tree> => {
      const fresh = createTreeUsingTsSolutionSetup();
      await tsDynamoDBGenerator(fresh, {
        name: 'MyTable',
        directory: 'packages',
        framework: 'electrodb',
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
