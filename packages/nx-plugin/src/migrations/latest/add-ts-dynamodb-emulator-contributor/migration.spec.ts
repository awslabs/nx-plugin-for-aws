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
import { DEFAULT_GLOBAL_SECONDARY_INDEXES } from '../../../utils/dynamodb-config.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import { ensureSharedScriptsProject } from '../../../utils/shared-scripts.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import migration from './migration.js';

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
}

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
  const scriptsPackageJson = readJson(tree, SCRIPTS_PACKAGE_JSON);
  writeJson(tree, SCRIPTS_PACKAGE_JSON, {
    ...scriptsPackageJson,
    dependencies: {
      ...scriptsPackageJson.dependencies,
      '@aws-sdk/client-dynamodb': 'catalog:',
    },
  });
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

  it('should leave the release s own create-local-table alone', async () => {
    await seedTable(tree);
    const asVended = tree.read(CREATE_LOCAL_TABLE, 'utf-8');
    // The file this release vended is self-contained, so it keeps working
    // beside the `table.ts` the migration adds.
    expect(asVended).toContain('const ensureTable = async');

    await migration(tree);

    expect(tree.read(CREATE_LOCAL_TABLE, 'utf-8')).toBe(asVended);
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
    // Nothing half-written: no contributor, and no scripts package created for
    // one that is never added.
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
      'readDynamoDBConfig(join(scriptDir, CONFIG_PATH))',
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

    it.each([CONTRIBUTOR, TABLE_MODULE])(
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
