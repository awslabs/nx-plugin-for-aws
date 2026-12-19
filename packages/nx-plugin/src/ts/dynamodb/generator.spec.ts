/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type { Tree } from '@nx/devkit';
import { resolveContainers } from '../../utils/containers.js';
import { declareDependencies } from '../../utils/declared-dependencies.js';
import { expectHasMetricTags } from '../../utils/metrics-assertions.js';
import { readProjectConfigurationUnqualified } from '../../utils/nx.js';
import {
  SHARED_CONSTRUCTS_DEPENDENCIES,
  sharedConstructsGenerator,
} from '../../utils/shared-constructs.js';
import {
  createTreeUsingTsSolutionSetup,
  snapshotTreeDir,
} from '../../utils/test.js';
import {
  TS_DYNAMODB_GENERATOR_INFO,
  tsDynamoDBGenerator,
} from './generator.js';

const sharedConstructsDeclaration = declareDependencies()({
  ts: [...SHARED_CONSTRUCTS_DEPENDENCIES],
});

vi.mock('../../utils/containers', () => ({
  resolveContainers: vi.fn(),
}));

describe('ts#dynamodb generator', () => {
  let tree: Tree;
  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
    vi.mocked(resolveContainers).mockResolvedValue('docker');
  });

  const defaultOptions = {
    name: 'MyTable',
    directory: 'packages',
    framework: 'electrodb' as const,
    infra: 'dynamodb' as const,
    iac: 'cdk' as const,
  };

  it('should generate the dynamodb project', async () => {
    await tsDynamoDBGenerator(tree, defaultOptions);
    const packageJson = JSON.parse(tree.read('package.json', 'utf-8') ?? '{}');
    const projectConfig = readProjectConfigurationUnqualified(
      tree,
      '@proj/my-table',
    );

    snapshotTreeDir(tree, 'packages/my-table/src');
    snapshotTreeDir(tree, 'packages/common/scripts/src/dynamodb');

    expect(
      tree.read('packages/common/constructs/src/core/dynamodb.ts', 'utf-8'),
    ).toMatchSnapshot();
    expect(
      tree.read(
        'packages/common/constructs/src/app/dynamodb/my-table.ts',
        'utf-8',
      ),
    ).toMatchSnapshot();
    expect(
      tree.read(
        'packages/common/constructs/src/app/dynamodb/index.ts',
        'utf-8',
      ),
    ).toMatchSnapshot();
    expect(
      tree.read('packages/common/constructs/src/app/index.ts', 'utf-8'),
    ).toMatchSnapshot();

    expect(projectConfig.targets['pull-image']).toEqual({
      executor: 'nx:run-commands',
      options: {
        command: 'tsx ../common/scripts/src/dynamodb/pull-image.ts',
        cwd: '{projectRoot}',
      },
    });
    expect(projectConfig.targets['dev']).toEqual({
      executor: 'nx:run-commands',
      dependsOn: ['pull-image'],
      continuous: true,
      options: {
        commands: [
          'tsx ../common/scripts/src/dynamodb/start-container.ts',
          'tsx ../common/scripts/src/dynamodb/create-local-table.ts',
        ],
        parallel: true,
        cwd: '{projectRoot}',
      },
    });

    const sharedConstructsConfig = JSON.parse(
      tree.read('packages/common/constructs/project.json', 'utf-8') ?? '{}',
    );
    expect(sharedConstructsConfig.targets.build.dependsOn).toContain(
      '@proj/my-table:build',
    );

    expect(tree.exists('packages/my-table/config.json')).toBe(true);

    // Runtime dependencies (and the @types/* backing type imports) land in the
    // project's own manifest as catalog references
    const projectPackageJson = JSON.parse(
      tree.read('packages/my-table/package.json', 'utf-8') ?? '{}',
    );
    expect(projectPackageJson.dependencies['@aws-sdk/client-dynamodb']).toBe(
      'catalog:',
    );
    expect(projectPackageJson.dependencies['electrodb']).toBe('catalog:');
    expect(
      projectPackageJson.dependencies['@aws-lambda-powertools/parameters'],
    ).toBe('catalog:');
    expect(
      projectPackageJson.dependencies['@aws-sdk/client-appconfigdata'],
    ).toBe('catalog:');
    expect(projectPackageJson.devDependencies['@types/aws-lambda']).toBe(
      'catalog:',
    );
    expect(projectPackageJson.devDependencies['@types/node']).toBe('catalog:');

    // Pure build/test tooling stays in the workspace root devDependencies
    expect(packageJson.devDependencies['tsx']).toBeDefined();
  });

  it('should generate scripts for finch engine', async () => {
    vi.mocked(resolveContainers).mockResolvedValue('finch');
    await tsDynamoDBGenerator(tree, defaultOptions);
    expect(
      tree.read('packages/my-table/config.json', 'utf-8'),
    ).toMatchSnapshot();
  });

  it('should generate terraform modules when iac is terraform', async () => {
    await tsDynamoDBGenerator(tree, {
      ...defaultOptions,
      iac: 'terraform',
    });
    expect(
      tree.read(
        'packages/common/terraform/src/core/dynamodb/dynamodb.tf',
        'utf-8',
      ),
    ).toMatchSnapshot();
    expect(
      tree.read(
        'packages/common/terraform/src/app/dynamodb/my-table/my-table.tf',
        'utf-8',
      ),
    ).toMatchSnapshot();
    const sharedTerraformConfig = JSON.parse(
      tree.read('packages/common/terraform/project.json', 'utf-8') ?? '{}',
    );
    expect(sharedTerraformConfig.targets.build.dependsOn).toContain(
      '@proj/my-table:build',
    );
  });

  it('should protect the table and its key from destruction in terraform', async () => {
    await tsDynamoDBGenerator(tree, {
      ...defaultOptions,
      iac: 'terraform',
    });

    const dynamodb = tree.read(
      'packages/common/terraform/src/core/dynamodb/dynamodb.tf',
      'utf-8',
    );

    // Terraform-side guard, independent of the DynamoDB-side
    // deletion_protection_enabled flag, so clearing that variable alone cannot
    // destroy the table. It must be a literal — prevent_destroy cannot
    // reference a variable.
    expect(dynamodb).toContain('prevent_destroy = true');

    // The maximum KMS pending window, matching the CDK default, so a
    // point-in-time restore of the table stays possible for as long as
    // possible.
    expect(dynamodb).toContain('deletion_window_in_days = 30');
  });

  it('should keep an existing dynamodb app construct', async () => {
    await sharedConstructsGenerator(
      tree,
      { iac: 'cdk' },
      sharedConstructsDeclaration,
    );
    tree.write(
      'packages/common/constructs/src/app/dynamodb/my-table.ts',
      '// preserve custom construct',
    );

    await tsDynamoDBGenerator(tree, defaultOptions);

    expect(
      tree
        .read(
          'packages/common/constructs/src/app/dynamodb/my-table.ts',
          'utf-8',
        )
        ?.trim(),
    ).toBe('// preserve custom construct');
  });

  it('should add generator metric to app.ts', async () => {
    await sharedConstructsGenerator(
      tree,
      { iac: 'cdk' },
      sharedConstructsDeclaration,
    );

    await tsDynamoDBGenerator(tree, defaultOptions);

    expectHasMetricTags(tree, TS_DYNAMODB_GENERATOR_INFO.metric);
  });

  it('should reuse port from existing ts#dynamodb project', async () => {
    await tsDynamoDBGenerator(tree, defaultOptions);
    await tsDynamoDBGenerator(tree, { ...defaultOptions, name: 'OtherTable' });

    const firstConfig = readProjectConfigurationUnqualified(
      tree,
      '@proj/my-table',
    );
    const secondConfig = readProjectConfigurationUnqualified(
      tree,
      '@proj/other-table',
    );

    const portOf = (cfg: typeof firstConfig) =>
      (cfg.metadata as any)?.ports?.[0] as number | undefined;

    expect(portOf(secondConfig)).toBe(portOf(firstConfig));
    const secondConfigJson = JSON.parse(
      tree.read('packages/other-table/config.json', 'utf-8') ?? '{}',
    );
    expect(secondConfigJson.localDev.port).toBe(portOf(firstConfig));
  });

  it('should generate with infra=none then upgrade to infra=dynamodb', async () => {
    await tsDynamoDBGenerator(tree, { ...defaultOptions, infra: 'none' });

    snapshotTreeDir(tree, 'packages/my-table/src');
    snapshotTreeDir(tree, 'packages/common/scripts/src/dynamodb');
    expect(tree.exists('packages/common/constructs')).toBeFalsy();

    const projectJson = JSON.parse(
      tree.read('packages/my-table/project.json', 'utf-8'),
    );
    expect(projectJson.targets['pull-image']).toBeDefined();
    expect(projectJson.targets['dev']).toBeDefined();

    await tsDynamoDBGenerator(tree, defaultOptions);

    expect(tree.exists('packages/common/constructs')).toBeTruthy();
  });

  it('should be idempotent when re-run with same options', async () => {
    await tsDynamoDBGenerator(tree, defaultOptions);
    await tsDynamoDBGenerator(tree, defaultOptions);

    const projectConfig = readProjectConfigurationUnqualified(
      tree,
      '@proj/my-table',
    );
    expect((projectConfig.metadata as any).ports).toHaveLength(1);

    const sharedConstructsConfig = JSON.parse(
      tree.read('packages/common/constructs/project.json', 'utf-8') ?? '{}',
    );
    const buildDeps = sharedConstructsConfig.targets.build.dependsOn as any[];
    expect(buildDeps.filter((d) => d === '@proj/my-table:build')).toHaveLength(
      1,
    );

    // The barrel keeps exactly one export of the generated entity.
    const entitiesBarrel = tree.read(
      'packages/my-table/src/entities/index.ts',
      'utf-8',
    );
    expect(entitiesBarrel.match(/createExampleEntity/g)).toHaveLength(1);

    const indexBarrel = tree.read('packages/my-table/src/index.ts', 'utf-8');
    expect(indexBarrel.match(/getDynamoDBClient/g)).toHaveLength(1);
    expect(indexBarrel.match(/entities\/index/g)).toHaveLength(1);
  });

  it('should preserve the entities and GSIs the user authored', async () => {
    await tsDynamoDBGenerator(tree, defaultOptions);

    // Follow the guide's Data Modelling step: add an entity and export it.
    const orderEntity = `import { Entity } from 'electrodb';\n\nexport const createOrderEntity = async () => new Entity({});\n`;
    tree.write('packages/my-table/src/entities/order.ts', orderEntity);
    tree.write(
      'packages/my-table/src/entities/index.ts',
      `export { createExampleEntity } from './example.js';\nexport { createOrderEntity } from './order.js';\n`,
    );
    // Customise the example entity the generator vends.
    const editedExample = `export const createExampleEntity = async () => null;\n`;
    tree.write('packages/my-table/src/entities/example.ts', editedExample);
    // Follow the guide's "Adding/Removing Global Secondary Indexes" step.
    const configPath = 'packages/my-table/config.json';
    const config = JSON.parse(tree.read(configPath, 'utf-8'));
    config.tableConfig.globalSecondaryIndexes.push({
      indexName: 'gsi3pk-gsi3sk-index',
      partitionKey: 'gsi3pk',
      sortKey: 'gsi3sk',
    });
    tree.write(configPath, JSON.stringify(config, null, 2));

    await tsDynamoDBGenerator(tree, defaultOptions);

    expect(tree.read('packages/my-table/src/entities/order.ts', 'utf-8')).toBe(
      orderEntity,
    );
    expect(
      tree.read('packages/my-table/src/entities/example.ts', 'utf-8'),
    ).toBe(editedExample);
    const entitiesBarrel = tree.read(
      'packages/my-table/src/entities/index.ts',
      'utf-8',
    );
    expect(entitiesBarrel).toContain('createOrderEntity');
    expect(entitiesBarrel).toContain('createExampleEntity');
    expect(
      JSON.parse(
        tree.read(configPath, 'utf-8'),
      ).tableConfig.globalSecondaryIndexes.map(
        (gsi: { indexName: string }) => gsi.indexName,
      ),
    ).toEqual([
      'gsi1pk-gsi1sk-index',
      'gsi2pk-gsi2sk-index',
      'gsi3pk-gsi3sk-index',
    ]);
  });

  it('should register a removed entity export back into a curated barrel', async () => {
    // The barrel is merged rather than replaced, so the generated entity is
    // re-registered without discarding the user's own exports.
    await tsDynamoDBGenerator(tree, defaultOptions);
    tree.write(
      'packages/my-table/src/entities/index.ts',
      `export { createOrderEntity } from './order.js';\n`,
    );

    await tsDynamoDBGenerator(tree, defaultOptions);

    const entitiesBarrel = tree.read(
      'packages/my-table/src/entities/index.ts',
      'utf-8',
    );
    expect(entitiesBarrel).toContain('createExampleEntity');
    expect(entitiesBarrel).toContain('createOrderEntity');
  });

  it('should converge the framework-owned config values on a re-run', async () => {
    // The localDev block is derived from the generator's options, so changing
    // them takes effect while the user's GSI list is carried through.
    await tsDynamoDBGenerator(tree, defaultOptions);
    const configPath = 'packages/my-table/config.json';
    const config = JSON.parse(tree.read(configPath, 'utf-8'));
    config.tableConfig.globalSecondaryIndexes.push({
      indexName: 'gsi3pk-gsi3sk-index',
      partitionKey: 'gsi3pk',
    });
    tree.write(configPath, JSON.stringify(config, null, 2));

    await tsDynamoDBGenerator(tree, {
      ...defaultOptions,
      tableName: 'RenamedTable',
    });

    const updated = JSON.parse(tree.read(configPath, 'utf-8'));
    expect(updated.localDev.tableName).toBe('proj-renamed-table');
    expect(updated.tableConfig.globalSecondaryIndexes).toHaveLength(3);
  });

  it('should place the project in a subDirectory when provided', async () => {
    await tsDynamoDBGenerator(tree, {
      ...defaultOptions,
      subDirectory: 'nested',
    });

    const projectConfig = readProjectConfigurationUnqualified(
      tree,
      '@proj/my-table',
    );
    expect(projectConfig.root).toBe('packages/nested');
    expect(tree.exists('packages/nested/package.json')).toBe(true);
    expect(tree.exists('packages/my-table/package.json')).toBe(false);
  });

  it('should use custom tableName when provided', async () => {
    await tsDynamoDBGenerator(tree, {
      ...defaultOptions,
      tableName: 'CustomTableName',
    });
    const configJson = JSON.parse(
      tree.read('packages/my-table/config.json', 'utf-8') ?? '{}',
    );
    expect(configJson.localDev.containerName).toBe('proj-dynamodb');
    expect(tree.read('packages/my-table/config.json', 'utf-8')).toContain(
      '"tableName": "proj-custom-table-name"',
    );
  });

  describe('emulator contributor', () => {
    const CONTRIBUTOR =
      'packages/common/scripts/src/emulator/contributors/my-table-dynamodb.ts';
    const TABLE_MODULE = 'packages/common/scripts/src/dynamodb/table.ts';

    it('should vend a contributor naming this project s config', async () => {
      await tsDynamoDBGenerator(tree, defaultOptions);

      const contributor = tree.read(CONTRIBUTOR, 'utf-8');
      expect(contributor).toMatchSnapshot();
      // Resolved against the contributor's own directory, since the working
      // directory is the emulating project's root rather than this one's.
      expect(contributor).toContain(
        `const CONFIG_PATH = '../../../../../my-table/config.json'`,
      );
      expect(contributor).toContain(`const PROJECT = '@proj/my-table'`);
      expect(contributor).toContain(`name: 'my-table-dynamodb'`);
      // The table shape comes from the module `create-local-table.ts` shares,
      // so the emulated table matches the local and deployed ones.
      expect(contributor).toContain(`from '../../dynamodb/table.js'`);
      expect(tree.exists(TABLE_MODULE)).toBe(true);
      expect(tree.read(TABLE_MODULE, 'utf-8')).toContain(
        'export const ensureTable',
      );
    });

    it('should import only what each module format uses', async () => {
      // A CommonJS workspace renders the `__dirname` branch, so a `dirname`
      // import would sit unused — and every generated workspace's
      // `tsconfig.base.json` sets `noUnusedLocals`, which makes that a TS6133
      // in the user's own `common/scripts` compile.
      tree.write(
        'package.json',
        JSON.stringify({ name: '@proj/source', type: 'commonjs' }),
      );

      await tsDynamoDBGenerator(tree, defaultOptions);

      const contributor = tree.read(CONTRIBUTOR, 'utf-8');
      expect(contributor).toContain("import { join } from 'path';");
      // `__dirname` contains the substring, so the import line is what to read.
      expect(contributor).not.toContain('import { join, dirname }');
      expect(contributor).not.toContain('fileURLToPath');
      expect(contributor).toContain('const scriptDir = __dirname;');
      // And the relative imports carry no extension in this format.
      expect(contributor).toContain(`from '../../dynamodb/table'`);
      expect(contributor).not.toContain(`from '../../dynamodb/table.js'`);
    });

    it('should resolve its own directory from the module URL in an ESM workspace', async () => {
      await tsDynamoDBGenerator(tree, defaultOptions);

      const contributor = tree.read(CONTRIBUTOR, 'utf-8');
      expect(contributor).toContain("import { join, dirname } from 'path';");
      expect(contributor).toContain(
        'const scriptDir = dirname(fileURLToPath(import.meta.url));',
      );
      expect(contributor).not.toContain('__dirname');
    });

    it('should vend the emulator contract the contributor imports', async () => {
      await tsDynamoDBGenerator(tree, defaultOptions);

      expect(
        tree.exists('packages/common/scripts/src/emulator/contributors.ts'),
      ).toBe(true);
      // The client the contributor builds, on the package it is vended into.
      const scriptsPackageJson = JSON.parse(
        tree.read('packages/common/scripts/package.json', 'utf-8') ?? '{}',
      );
      expect(scriptsPackageJson.dependencies['@aws-sdk/client-dynamodb']).toBe(
        'catalog:',
      );
    });

    it('should not add an emulate target to the table project', async () => {
      await tsDynamoDBGenerator(tree, defaultOptions);

      // The project has no server to run; it takes part through its
      // contributor, which every emulating project loads.
      const projectConfig = readProjectConfigurationUnqualified(
        tree,
        '@proj/my-table',
      );
      expect(projectConfig.targets['emulate']).toBeUndefined();
    });

    it('should give a second table its own contributor', async () => {
      await tsDynamoDBGenerator(tree, defaultOptions);
      await tsDynamoDBGenerator(tree, {
        ...defaultOptions,
        name: 'OtherTable',
      });

      expect(tree.exists(CONTRIBUTOR)).toBe(true);
      const other = tree.read(
        'packages/common/scripts/src/emulator/contributors/other-table-dynamodb.ts',
        'utf-8',
      );
      expect(other).toContain(
        `const CONFIG_PATH = '../../../../../other-table/config.json'`,
      );
      expect(other).toContain(`name: 'other-table-dynamodb'`);
    });

    it('should keep a contributor the user edited', async () => {
      await tsDynamoDBGenerator(tree, defaultOptions);
      tree.write(CONTRIBUTOR, '// my own contributor\n');

      await tsDynamoDBGenerator(tree, defaultOptions);

      expect(tree.read(CONTRIBUTOR, 'utf-8')).toBe('// my own contributor\n');
    });

    it('should name the config of a project in a subDirectory', async () => {
      await tsDynamoDBGenerator(tree, {
        ...defaultOptions,
        subDirectory: 'nested',
      });

      expect(tree.read(CONTRIBUTOR, 'utf-8')).toContain(
        `const CONFIG_PATH = '../../../../../nested/config.json'`,
      );
    });
  });
});
