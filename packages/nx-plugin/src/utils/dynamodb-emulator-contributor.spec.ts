/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateFiles } from '@nx/devkit';
import { createTree } from '@nx/devkit/testing';
import ts from 'typescript';

/**
 * The vended contributor and the `table.ts` it shares with
 * `create-local-table.ts`, run rather than grepped — the same shape
 * `ts/react-website/cognito-auth/emulator-contributor.spec.ts` uses. Both are
 * laid out the way a workspace holds them, so the relative import between them
 * is the one users get, and `@aws-sdk/client-dynamodb` is rewritten to a stub
 * forwarding every command to the in-memory DynamoDB below. What is exercised
 * is the contributor's own logic against a service that behaves like the
 * emulator; nothing about either module changes.
 */

/** The table name `config.json` names, which is also the deployed table's name. */
const TABLE = 'proj-my-table';
const PROJECT = '@proj/my-table';
const RUNTIME_CONFIG_KEY = 'MyTable';

/** A Global Secondary Index as `config.json` declares one. */
interface IndexConfig {
  indexName: string;
  partitionKey: string;
  sortKey?: string;
}

const GSIS: IndexConfig[] = [
  {
    indexName: 'gsi1pk-gsi1sk-index',
    partitionKey: 'gsi1pk',
    sortKey: 'gsi1sk',
  },
  {
    indexName: 'gsi2pk-gsi2sk-index',
    partitionKey: 'gsi2pk',
    sortKey: 'gsi2sk',
  },
];

/**
 * A command class per operation, recognisable by `kind`, the client, the
 * enums the modules read, and `ResourceInUseException` as a real class, since
 * `ensureTable` branches on `instanceof`.
 */
const SDK_STUB = `
const command = (kind) =>
  class {
    constructor(input) {
      this.kind = kind;
      this.input = input ?? {};
    }
  };

export const CreateTableCommand = command('CreateTable');
export const DescribeTableCommand = command('DescribeTable');
export const UpdateTableCommand = command('UpdateTable');

export class ResourceInUseException extends Error {}

export const BillingMode = { PAY_PER_REQUEST: 'PAY_PER_REQUEST' };
export const IndexStatus = {
  ACTIVE: 'ACTIVE',
  CREATING: 'CREATING',
  DELETING: 'DELETING',
};
export const KeyType = { HASH: 'HASH', RANGE: 'RANGE' };
export const ProjectionType = { ALL: 'ALL' };
export const ScalarAttributeType = { S: 'S' };
export const TableStatus = { ACTIVE: 'ACTIVE', CREATING: 'CREATING' };
export const GlobalSecondaryIndexDescription = undefined;

export class DynamoDBClient {
  constructor(config) {
    globalThis.__clientConfigs.push(config);
  }
  async send(c) {
    return await globalThis.__send(c);
  }
}
`;

interface SentCommand {
  kind: string;
  input: Record<string, any>;
}

/** Where the two modules, their stub and the project's config are written. */
let directory: string;
/** The compiled contributor, imported fresh so module state never carries over. */
let load: () => Promise<{
  default: {
    name: string;
    contribute(context: unknown): Promise<void>;
  };
}>;

/** One rendered template, from the directory holding it. */
const render = (templateDir: string, file: string, substitutions: object) => {
  const tree = createTree();
  generateFiles(tree, templateDir, 'rendered', { esm: true, ...substitutions });
  const source = tree.read(`rendered/${file}`, 'utf-8');
  if (source === null) {
    throw new Error(`The template produced no ${file}`);
  }
  return source;
};

const compile = (source: string): string =>
  ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext },
  }).outputText;

/** Writes one compiled module, pointing its SDK import at the stub. */
const writeModule = (path: string, source: string, stub: string): void => {
  writeFileSync(
    path,
    compile(source).replaceAll(`'@aws-sdk/client-dynamodb'`, `'${stub}'`),
  );
};

beforeAll(() => {
  directory = mkdtempSync(join(import.meta.dirname, '.tmp-ddb-contributor-'));
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({ type: 'module' }),
  );
  writeFileSync(join(directory, 'sdk.js'), SDK_STUB);
  mkdirSync(join(directory, 'dynamodb'), { recursive: true });
  mkdirSync(join(directory, 'emulator', 'contributors'), { recursive: true });
  // The contract the contributor imports its types from; types only, so the
  // transpiled module never reaches it, but the file keeps the import honest.
  writeFileSync(join(directory, 'emulator', 'contributors.js'), 'export {};\n');

  writeModule(
    join(directory, 'dynamodb', 'table.js'),
    render(
      join(
        import.meta.dirname,
        'files',
        'common',
        'scripts',
        'src',
        'dynamodb',
      ),
      'table.ts',
      {},
    ),
    '../sdk.js',
  );
  const modulePath = join(
    directory,
    'emulator',
    'contributors',
    'my-table-dynamodb.js',
  );
  writeModule(
    modulePath,
    render(
      join(import.meta.dirname, 'files', 'dynamodb-emulator-contributor'),
      'my-table-dynamodb.ts',
      {
        projectName: PROJECT,
        projectNameKebabCase: 'my-table',
        // Inside the temporary directory, so the spec reads nowhere else.
        configFromContributors: './config.json',
      },
    ),
    '../../sdk.js',
  );

  // A cache-busting query per call, so each test gets module-level state fresh.
  let run = 0;
  load = () => import(`${modulePath}?run=${run++}`);
});

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

/** The project's `config.json`, as both DynamoDB generators write it. */
const writeConfig = (
  globalSecondaryIndexes: IndexConfig[] = GSIS,
  tableName = TABLE,
): void => {
  writeFileSync(
    join(directory, 'emulator', 'contributors', 'config.json'),
    JSON.stringify({
      runtimeConfigKey: RUNTIME_CONFIG_KEY,
      localDev: { port: 8000, tableName },
      tableConfig: { globalSecondaryIndexes },
    }),
  );
};

interface FakeTable {
  TableName: string;
  TableStatus: string;
  /** How many more DescribeTable calls report this table as still UPDATING. */
  updatingFor: number;
  KeySchema: { AttributeName: string; KeyType: string }[];
  AttributeDefinitions: { AttributeName: string; AttributeType: string }[];
  GlobalSecondaryIndexes: {
    IndexName: string;
    IndexStatus: string;
    KeySchema: { AttributeName: string; KeyType: string }[];
  }[];
}

/**
 * An in-memory DynamoDB answering the way the real one does: a second
 * CreateTable of the same name is refused, DescribeTable reports the table
 * whatever state it is in, and UpdateTable adds or drops one index — but only
 * while the table is ACTIVE, because DynamoDB allows one index change at a
 * time and refuses the next with `ResourceInUseException`. A table left
 * UPDATING reports that state for `updatingFor` DescribeTable calls before it
 * settles, so a caller that does not wait for it reaches the refusal.
 *
 * `creatingUntil` leaves a newly created table in CREATING for that many
 * DescribeTable calls, which is what another process's create looks like from
 * here.
 */
const fakeDynamoDB = (
  options: { creatingUntil?: number; failUpdates?: boolean } = {},
) => {
  const tables = new Map<string, FakeTable>();
  const sent: SentCommand[] = [];
  let describes = 0;

  const send = async (command: SentCommand): Promise<any> => {
    sent.push({ kind: command.kind, input: command.input });
    const { kind, input } = command;
    switch (kind) {
      case 'CreateTable': {
        if (tables.has(input.TableName)) {
          throw new (
            await import(join(directory, 'sdk.js'))
          ).ResourceInUseException(`Table already exists: ${input.TableName}`);
        }
        tables.set(input.TableName, {
          TableName: input.TableName,
          TableStatus: options.creatingUntil ? 'CREATING' : 'ACTIVE',
          updatingFor: 0,
          KeySchema: input.KeySchema,
          AttributeDefinitions: input.AttributeDefinitions,
          GlobalSecondaryIndexes: (input.GlobalSecondaryIndexes ?? []).map(
            (gsi: any) => ({ ...gsi, IndexStatus: 'ACTIVE' }),
          ),
        });
        return {};
      }
      case 'DescribeTable': {
        const table = tables.get(input.TableName);
        if (!table) {
          throw new Error(`ResourceNotFoundException: ${input.TableName}`);
        }
        describes += 1;
        if (
          options.creatingUntil !== undefined &&
          describes >= options.creatingUntil
        ) {
          table.TableStatus = 'ACTIVE';
        }
        // An index change settles after however many looks the case asked for,
        // so a wait for the table to be ready ends rather than hanging.
        if (table.TableStatus === 'UPDATING') {
          if (table.updatingFor > 0) {
            table.updatingFor -= 1;
          } else {
            table.TableStatus = 'ACTIVE';
          }
        }
        const reported = {
          Table: {
            ...table,
            GlobalSecondaryIndexes: [...table.GlobalSecondaryIndexes],
          },
        };
        // A delete in flight is reported once and then finishes, so the index
        // is seen DELETING and is gone by the next look.
        table.GlobalSecondaryIndexes = table.GlobalSecondaryIndexes.filter(
          (gsi) => gsi.IndexStatus !== 'DELETING',
        );
        return reported;
      }
      case 'UpdateTable': {
        if (options.failUpdates) {
          throw new Error('UpdateTable refused');
        }
        const table = tables.get(input.TableName)!;
        // One index change at a time: DynamoDB refuses the next while the
        // table is still settling, which is what makes a caller that does not
        // wait fail rather than quietly succeed.
        if (table.TableStatus !== 'ACTIVE') {
          throw new (
            await import(join(directory, 'sdk.js'))
          ).ResourceInUseException(
            `Attempt to change a resource which is still in use: Table is being updated: ${input.TableName}`,
          );
        }
        for (const update of input.GlobalSecondaryIndexUpdates ?? []) {
          if (update.Delete) {
            table.GlobalSecondaryIndexes = table.GlobalSecondaryIndexes.filter(
              (gsi) => gsi.IndexName !== update.Delete.IndexName,
            );
          }
          if (update.Create) {
            table.GlobalSecondaryIndexes.push({
              ...update.Create,
              IndexStatus: 'ACTIVE',
            });
          }
        }
        return {};
      }
      default:
        throw new Error(`Unexpected command ${kind}`);
    }
  };
  return { tables, sent, send };
};

const context = () => ({
  endpoint: 'https://127.0.0.1:9297',
  region: 'us-east-1',
  caCertificate: Buffer.from('a certificate'),
  runtimeConfig: {} as Record<string, Record<string, unknown>>,
});

/** The commands of one kind the contributor sent. */
const of = (sent: SentCommand[], kind: string) =>
  sent.filter((command) => command.kind === kind);

const run = async (
  service: ReturnType<typeof fakeDynamoDB>,
  emulatorContext = context(),
) => {
  (globalThis as any).__send = service.send;
  (globalThis as any).__clientConfigs = [];
  const module = await load();
  await module.default.contribute(emulatorContext);
  return emulatorContext;
};

const indexesOf = (service: ReturnType<typeof fakeDynamoDB>): string[] =>
  (service.tables.get(TABLE)?.GlobalSecondaryIndexes ?? []).map(
    (gsi) => gsi.IndexName,
  );

beforeEach(() => {
  writeConfig();
});

describe('vended dynamodb emulator contributor', () => {
  it('should be named after the project', async () => {
    const module = await load();

    expect(module.default.name).toBe('my-table-dynamodb');
  });

  it('should give the client the emulator certificate and no endpoint', async () => {
    await run(fakeDynamoDB());

    const configs = (globalThis as any).__clientConfigs;
    expect(configs).toHaveLength(1);
    expect(configs[0].requestHandler.httpsAgent.ca.toString()).toBe(
      'a certificate',
    );
    // Endpoint, Region and credentials are already in the environment.
    expect(configs[0]).not.toHaveProperty('endpoint');
  });

  it('should create the table its config names, with pk, sk and its indexes', async () => {
    const service = fakeDynamoDB();

    await run(service);

    const [{ input }] = of(service.sent, 'CreateTable');
    expect(input.TableName).toBe(TABLE);
    expect(input.KeySchema).toEqual([
      { AttributeName: 'pk', KeyType: 'HASH' },
      { AttributeName: 'sk', KeyType: 'RANGE' },
    ]);
    expect(input.BillingMode).toBe('PAY_PER_REQUEST');
    expect(input.AttributeDefinitions).toEqual(
      ['pk', 'sk', 'gsi1pk', 'gsi1sk', 'gsi2pk', 'gsi2sk'].map(
        (AttributeName) => ({ AttributeName, AttributeType: 'S' }),
      ),
    );
    expect(input.GlobalSecondaryIndexes).toEqual(
      GSIS.map((gsi) => ({
        IndexName: gsi.indexName,
        KeySchema: [
          { AttributeName: gsi.partitionKey, KeyType: 'HASH' },
          { AttributeName: gsi.sortKey, KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'ALL' },
      })),
    );
  });

  it('should create a partition-key-only index with no range key', async () => {
    // A GSI without a sort key is a documented option in the guide, and it is
    // the one shape of `config.json` the other cases never produce.
    writeConfig([{ indexName: 'gsi3pk-index', partitionKey: 'gsi3pk' }]);
    const service = fakeDynamoDB();

    await run(service);

    const [{ input }] = of(service.sent, 'CreateTable');
    expect(input.GlobalSecondaryIndexes).toEqual([
      {
        IndexName: 'gsi3pk-index',
        KeySchema: [{ AttributeName: 'gsi3pk', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
      },
    ]);
    // Only the table's own sk is a RANGE key; the index declares none.
    expect(
      input.GlobalSecondaryIndexes[0].KeySchema.some(
        (key: { KeyType: string }) => key.KeyType === 'RANGE',
      ),
    ).toBe(false);
    expect(input.AttributeDefinitions).toEqual(
      ['pk', 'sk', 'gsi3pk'].map((AttributeName) => ({
        AttributeName,
        AttributeType: 'S',
      })),
    );
  });

  it('should add a partition-key-only index to an existing table', async () => {
    // The same shape down the UpdateTable path, which builds its own
    // KeySchema and AttributeDefinitions rather than reusing CreateTable's.
    const service = fakeDynamoDB();
    await run(service);
    writeConfig([
      ...GSIS,
      { indexName: 'gsi3pk-index', partitionKey: 'gsi3pk' },
    ]);

    await run(service);

    const [{ input }] = of(service.sent, 'UpdateTable');
    expect(input.AttributeDefinitions).toEqual([
      { AttributeName: 'gsi3pk', AttributeType: 'S' },
    ]);
    expect(input.GlobalSecondaryIndexUpdates[0].Create.KeySchema).toEqual([
      { AttributeName: 'gsi3pk', KeyType: 'HASH' },
    ]);
    expect(indexesOf(service)).toEqual([
      'gsi1pk-gsi1sk-index',
      'gsi2pk-gsi2sk-index',
      'gsi3pk-index',
    ]);
  });

  it('should create a table with no indexes at all', async () => {
    // A user who edits every GSI out of `config.json` reaches the one shape no
    // other case produces. The key has to be absent rather than an empty
    // array, which DynamoDB rejects.
    writeConfig([]);
    const service = fakeDynamoDB();

    await run(service);

    const [{ input }] = of(service.sent, 'CreateTable');
    expect(input).not.toHaveProperty('GlobalSecondaryIndexes');
    expect(input.AttributeDefinitions).toEqual([
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'sk', AttributeType: 'S' },
    ]);
    expect(indexesOf(service)).toEqual([]);
    expect(service.tables.get(TABLE)?.TableStatus).toBe('ACTIVE');
  });

  it('should publish the table name under the dynamodb namespace', async () => {
    const emulatorContext = await run(fakeDynamoDB());

    expect(emulatorContext.runtimeConfig.dynamodb).toEqual({
      [RUNTIME_CONFIG_KEY]: { tableName: TABLE },
    });
  });

  it('should keep another table s entry in the same namespace', async () => {
    const emulatorContext = context();
    emulatorContext.runtimeConfig.dynamodb = {
      OtherTable: { tableName: 'proj-other-table' },
    };

    await run(fakeDynamoDB(), emulatorContext);

    expect(emulatorContext.runtimeConfig.dynamodb).toEqual({
      OtherTable: { tableName: 'proj-other-table' },
      [RUNTIME_CONFIG_KEY]: { tableName: TABLE },
    });
  });

  it('should create the table once and report it present on the next run', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const service = fakeDynamoDB();

    await run(service);
    await run(service);

    expect(of(service.sent, 'CreateTable')).toHaveLength(2);
    expect(service.tables.size).toBe(1);
    expect(of(service.sent, 'UpdateTable')).toHaveLength(0);
    const printed = log.mock.calls.map(([line]) => String(line));
    expect(printed).toContain(
      `${PROJECT}: table ${TABLE} created in the emulator`,
    );
    expect(printed).toContain(
      `${PROJECT}: table ${TABLE} already present in the emulator`,
    );
    log.mockRestore();
  });

  it('should publish the same name on a run that created nothing', async () => {
    const service = fakeDynamoDB();
    await run(service);

    const emulatorContext = await run(service);

    expect(emulatorContext.runtimeConfig.dynamodb).toEqual({
      [RUNTIME_CONFIG_KEY]: { tableName: TABLE },
    });
  });

  it('should add an index the config gained and drop one it lost', async () => {
    const service = fakeDynamoDB();
    await run(service);

    writeConfig([
      GSIS[0],
      {
        indexName: 'gsi3pk-gsi3sk-index',
        partitionKey: 'gsi3pk',
        sortKey: 'gsi3sk',
      },
    ]);
    await run(service);

    expect(indexesOf(service)).toEqual([
      'gsi1pk-gsi1sk-index',
      'gsi3pk-gsi3sk-index',
    ]);
  });

  it('should wait for the table it created itself to become usable', async () => {
    // This covers the post-create wait: the first run creates the table while
    // the fake reports it CREATING, and the wait is what leaves it ACTIVE, so
    // the second run meets a ready table and has no index change to make. It
    // does NOT reach the already-exists arm's own wait — by the time that arm
    // runs, this run has already settled the table.
    const service = fakeDynamoDB({ creatingUntil: 2 });

    await run(service);
    const describesAfterCreate = of(service.sent, 'DescribeTable').length;
    await run(service);

    expect(describesAfterCreate).toBeGreaterThan(1);
    expect(service.tables.get(TABLE)?.TableStatus).toBe('ACTIVE');
    expect(of(service.sent, 'UpdateTable')).toHaveLength(0);
  });

  it('should wait for a table another process is still creating', async () => {
    // The already-exists arm, which is what the loser of a race between two
    // `emulate` targets takes: the table is there but another process is still
    // creating it, and an index cannot be added to a table that is not active.
    // Without the wait, the UpdateTable for the missing index goes out against
    // a CREATING table, DynamoDB refuses it, and the read-back still does not
    // find the index — so the target fails.
    //
    // `gsi1` is seeded ACTIVE rather than CREATING so the wait can end once the
    // table settles; it is the table's status that gates the index change here.
    const service = fakeDynamoDB({ creatingUntil: 2 });
    service.tables.set(TABLE, {
      TableName: TABLE,
      TableStatus: 'CREATING',
      updatingFor: 0,
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      AttributeDefinitions: [],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi1pk-gsi1sk-index',
          IndexStatus: 'ACTIVE',
          KeySchema: [],
        },
      ],
    });

    await expect(run(service)).resolves.toBeDefined();

    // The second index landed, which it could only do against a settled table.
    expect(indexesOf(service)).toEqual([
      'gsi1pk-gsi1sk-index',
      'gsi2pk-gsi2sk-index',
    ]);
    expect(of(service.sent, 'UpdateTable')).toHaveLength(1);
    expect(service.tables.get(TABLE)?.TableStatus).toBe('ACTIVE');
  });

  it('should fail when a table never becomes active', async () => {
    // Nothing ever flips it to ACTIVE, so the wait has to end rather than hang
    // the `emulate` target waiting on it. Time is made to pass in large steps
    // so the deadline is reached without the spec waiting for it.
    const realNow = Date.now.bind(Date);
    let steps = 0;
    const now = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => realNow() + steps++ * 100000);
    try {
      const service = fakeDynamoDB({ creatingUntil: Number.MAX_SAFE_INTEGER });

      await expect(run(service)).rejects.toThrow(
        'was not ready after 300s: its status is CREATING',
      );
    } finally {
      now.mockRestore();
    }
  });

  it('should accept an index another process created at the same instant', async () => {
    const service = fakeDynamoDB();
    await run(service);
    writeConfig([
      ...GSIS,
      {
        indexName: 'gsi3pk-gsi3sk-index',
        partitionKey: 'gsi3pk',
        sortKey: 'gsi3sk',
      },
    ]);
    // The other process's create lands while this one's UpdateTable is refused.
    const underlying = service.send;
    service.send = (async (command: SentCommand) => {
      if (command.kind === 'UpdateTable') {
        service.sent.push({ kind: command.kind, input: command.input });
        service.tables.get(TABLE)!.GlobalSecondaryIndexes.push({
          IndexName: 'gsi3pk-gsi3sk-index',
          IndexStatus: 'ACTIVE',
          KeySchema: [],
        });
        throw new Error('UpdateTable refused');
      }
      return await underlying(command);
    }) as typeof service.send;

    await expect(run(service)).resolves.toBeDefined();
    expect(indexesOf(service)).toEqual([
      'gsi1pk-gsi1sk-index',
      'gsi2pk-gsi2sk-index',
      'gsi3pk-gsi3sk-index',
    ]);
  });

  it('should add a second index after accepting one another process made', async () => {
    // Two indexes to add, and the first UpdateTable is refused because another
    // process got there first and left the table UPDATING. Without waiting for
    // the table to be ready before taking that outcome, the second change is
    // sent against an UPDATING table, is refused, finds its own index absent
    // and fails the emulate target.
    const service = fakeDynamoDB();
    await run(service);
    writeConfig([
      ...GSIS,
      {
        indexName: 'gsi3pk-gsi3sk-index',
        partitionKey: 'gsi3pk',
        sortKey: 'gsi3sk',
      },
      {
        indexName: 'gsi4pk-gsi4sk-index',
        partitionKey: 'gsi4pk',
        sortKey: 'gsi4sk',
      },
    ]);
    const underlying = service.send;
    let refusedFirst = false;
    service.send = (async (command: SentCommand) => {
      const created =
        command.input?.GlobalSecondaryIndexUpdates?.[0]?.Create?.IndexName;
      if (command.kind === 'UpdateTable' && !refusedFirst) {
        refusedFirst = true;
        service.sent.push({ kind: command.kind, input: command.input });
        const table = service.tables.get(TABLE)!;
        table.GlobalSecondaryIndexes.push({
          IndexName: created,
          IndexStatus: 'ACTIVE',
          KeySchema: [],
        });
        // What the other process leaves behind while its change settles, for
        // longer than the read-back below takes — so a caller that does not
        // wait reaches DynamoDB's refusal on its next index change.
        table.TableStatus = 'UPDATING';
        table.updatingFor = 2;
        throw new Error('UpdateTable refused');
      }
      return await underlying(command);
    }) as typeof service.send;

    await expect(run(service)).resolves.toBeDefined();

    expect(indexesOf(service)).toEqual([
      'gsi1pk-gsi1sk-index',
      'gsi2pk-gsi2sk-index',
      'gsi3pk-gsi3sk-index',
      'gsi4pk-gsi4sk-index',
    ]);
  });

  it('should wait once, not twice, for a table that never becomes active', async () => {
    // The wait used to sit inside the create loop's `try`, so its timeout fell
    // into the generic retry arm: the loop slept, re-sent CreateTable, took the
    // already-exists path and waited another full timeout. That is twice the
    // bound the docblock, the guide and the PR all state. The signal is the
    // number of CreateTable calls — a second one means the first wait was
    // swallowed and retried.
    const realNow = Date.now.bind(Date);
    let steps = 0;
    // A whole timeout per call, so the deadline is reached on the first check
    // and no real sleeping happens.
    const now = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => realNow() + steps++ * 300000);
    try {
      const service = fakeDynamoDB({ creatingUntil: Number.MAX_SAFE_INTEGER });

      await expect(run(service)).rejects.toThrow('was not ready after 300s');

      expect(of(service.sent, 'CreateTable')).toHaveLength(1);
    } finally {
      now.mockRestore();
    }
  });

  it('should name the indexes that are not ready when it gives up', async () => {
    // The commoner timeout: the table is ACTIVE and an index is not, which the
    // old message contradicted by echoing the table status alone.
    const realNow = Date.now.bind(Date);
    let steps = 0;
    const now = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => realNow() + steps++ * 100000);
    try {
      const service = fakeDynamoDB();
      service.tables.set(TABLE, {
        TableName: TABLE,
        TableStatus: 'ACTIVE',
        updatingFor: 0,
        KeySchema: [],
        AttributeDefinitions: [],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi1pk-gsi1sk-index',
            IndexStatus: 'CREATING',
            KeySchema: [],
          },
        ],
      });

      await expect(run(service)).rejects.toThrow(
        'was not ready after 300s: its indexes gsi1pk-gsi1sk-index (CREATING) are not active',
      );
    } finally {
      now.mockRestore();
    }
  });

  it('should name the project and the file when its config cannot be read', async () => {
    rmSync(join(directory, 'emulator', 'contributors', 'config.json'), {
      force: true,
    });

    // Every project's emulate target runs this one, so a raw ENOENT naming
    // neither the project nor the contributor is what a user would otherwise
    // get from all of them at once.
    await expect(run(fakeDynamoDB())).rejects.toThrow(
      `${PROJECT}: could not read`,
    );
    await expect(run(fakeDynamoDB())).rejects.toThrow('config.json');
  });

  it('should name the project when its config is not valid JSON', async () => {
    writeFileSync(
      join(directory, 'emulator', 'contributors', 'config.json'),
      '{ "runtimeConfigKey": ',
    );

    await expect(run(fakeDynamoDB())).rejects.toThrow(
      `${PROJECT}: could not read`,
    );
  });

  it('should accept a delete another process is still carrying out', async () => {
    // The mirror of the case above. While another process's delete is in
    // flight DynamoDB still reports the index, with IndexStatus DELETING — so
    // "gone" is not the test for a refused delete, and treating it as one
    // failed this target for doing nothing wrong.
    const service = fakeDynamoDB();
    await run(service);
    writeConfig([GSIS[0]]);
    const underlying = service.send;
    service.send = (async (command: SentCommand) => {
      if (command.kind === 'UpdateTable') {
        service.sent.push({ kind: command.kind, input: command.input });
        const index = service.tables
          .get(TABLE)!
          .GlobalSecondaryIndexes.find(
            (gsi) =>
              gsi.IndexName ===
              command.input.GlobalSecondaryIndexUpdates[0].Delete.IndexName,
          )!;
        index.IndexStatus = 'DELETING';
        throw new Error('UpdateTable refused');
      }
      return await underlying(command);
    }) as typeof service.send;

    await expect(run(service)).resolves.toBeDefined();
  });

  it('should keep the update error when the read-back fails too', async () => {
    // The read-back only decides whether to swallow the UpdateTable error. If
    // it fails as well, the UpdateTable error is the one that says what went
    // wrong, so it must not be replaced by the DescribeTable error.
    const service = fakeDynamoDB();
    await run(service);
    writeConfig([
      ...GSIS,
      {
        indexName: 'gsi3pk-gsi3sk-index',
        partitionKey: 'gsi3pk',
        sortKey: 'gsi3sk',
      },
    ]);
    const underlying = service.send;
    let refused = false;
    service.send = (async (command: SentCommand) => {
      if (command.kind === 'UpdateTable') {
        refused = true;
        service.sent.push({ kind: command.kind, input: command.input });
        throw new Error('UpdateTable says what went wrong');
      }
      if (command.kind === 'DescribeTable' && refused) {
        throw new Error('DescribeTable also broke');
      }
      return await underlying(command);
    }) as typeof service.send;

    await expect(run(service)).rejects.toThrow(
      'UpdateTable says what went wrong',
    );
  });

  it('should rethrow when a refused create finds its index being deleted', async () => {
    // The mirror of the delete case. An index the read-back reports as
    // DELETING is on its way out, not in, so a refused create has not reached
    // the state it wanted and the target must fail rather than carry on
    // against an index that is about to disappear.
    const service = fakeDynamoDB();
    await run(service);
    writeConfig([
      ...GSIS,
      {
        indexName: 'gsi3pk-gsi3sk-index',
        partitionKey: 'gsi3pk',
        sortKey: 'gsi3sk',
      },
    ]);
    const underlying = service.send;
    service.send = (async (command: SentCommand) => {
      if (command.kind === 'UpdateTable') {
        service.sent.push({ kind: command.kind, input: command.input });
        // Present, but going away — which "has the index" alone cannot tell
        // apart from "has the index".
        service.tables.get(TABLE)!.GlobalSecondaryIndexes.push({
          IndexName: 'gsi3pk-gsi3sk-index',
          IndexStatus: 'DELETING',
          KeySchema: [],
        });
        throw new Error('UpdateTable refused while the index is deleting');
      }
      return await underlying(command);
    }) as typeof service.send;

    await expect(run(service)).rejects.toThrow(
      'UpdateTable refused while the index is deleting',
    );
  });

  it('should fail loudly when an index change is refused and nothing changed', async () => {
    const service = fakeDynamoDB();
    await run(service);
    writeConfig([
      ...GSIS,
      {
        indexName: 'gsi3pk-gsi3sk-index',
        partitionKey: 'gsi3pk',
        sortKey: 'gsi3sk',
      },
    ]);
    const refusing = fakeDynamoDB({ failUpdates: true });
    refusing.tables.set(TABLE, service.tables.get(TABLE)!);

    await expect(run(refusing)).rejects.toThrow('UpdateTable refused');
  });

  describe('when two emulate targets run it at once', () => {
    it('should create exactly one table and publish the same name', async () => {
      const service = fakeDynamoDB();
      (globalThis as any).__send = service.send;
      (globalThis as any).__clientConfigs = [];
      const [first, second] = [await load(), await load()];
      const [a, b] = [context(), context()];

      await Promise.all([
        first.default.contribute(a),
        second.default.contribute(b),
      ]);

      expect(service.tables.size).toBe(1);
      expect(indexesOf(service)).toEqual(GSIS.map((gsi) => gsi.indexName));
      expect(a.runtimeConfig.dynamodb).toEqual(b.runtimeConfig.dynamodb);
    });
  });
});
