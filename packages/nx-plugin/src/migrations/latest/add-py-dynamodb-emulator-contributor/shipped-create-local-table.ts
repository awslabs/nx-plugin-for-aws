/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The `create-local-table.ts` template exactly as v1.16.1 shipped it, the last
 * release to vend the self-contained copy and the shape every release since
 * v1.0.0-rc.24 shipped. Earlier workspaces hold a copy naming `serveLocal`
 * rather than `localDev` (renamed in #806, first released in v1.0.0-rc.24, with
 * no migration behind it); those take the `nextSteps` path.
 *
 * The **template**, not its formatted rendering, because generation formats with
 * the workspace's own Biome config and Biome keeps an object expanded once a
 * newline follows its brace — so re-formatting an 80-column rendering at another
 * width does not reproduce what that workspace's generation produced. Putting
 * this through the workspace's formatter does.
 *
 * Held as a literal rather than read from the template directory, because the
 * template there is now the fifteen-line version that calls the shared
 * `table.ts`: a migration has to recognise the file a user actually holds, and
 * that file is frozen at whatever the release shipped (see CONTRIBUTING,
 * Migrations). The spec asserts its formatted form equals what a seeded
 * workspace holds, so it cannot drift from those bytes.
 *
 * A second copy of the bytes `add-ts-dynamodb-emulator-contributor` holds, and
 * deliberately so: that migration shipped in v1.17.0, so it is frozen and
 * cannot be refactored to share this (CONTRIBUTING, Migrations). Both are
 * snapshots of one released file, so neither will ever change — and if a third
 * migration ever needs them, that is the point to lift them into one module.
 */
export const SHIPPED_CREATE_LOCAL_TABLE = `import {
  BillingMode,
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
  GlobalSecondaryIndexDescription,
  IndexStatus,
  KeyType,
  ProjectionType,
  ResourceInUseException,
  ScalarAttributeType,
  TableStatus,
  UpdateTableCommand,
} from "@aws-sdk/client-dynamodb";
import { readFileSync } from "fs";

const {
  localDev: { port, tableName },
  tableConfig: { globalSecondaryIndexes },
} = JSON.parse(readFileSync("config.json", "utf-8")) as {
  localDev: { port: number; tableName: string };
  tableConfig: {
    globalSecondaryIndexes: {
      indexName: string;
      partitionKey: string;
      sortKey?: string;
    }[];
  };
};

const timeoutSignal = () => AbortSignal.timeout(10000);

const client = new DynamoDBClient({
  endpoint: \`http://localhost:\${port}\`,
  region: 'us-east-1',
  credentials: { accessKeyId: 'UNUSED', secretAccessKey: 'UNUSED' },
});

const waitForTableActive = async (
  waitClient: DynamoDBClient,
  waitTableName: string,
): Promise<void> => {
  for (;;) {
    const { Table } = await waitClient.send(
      new DescribeTableCommand({ TableName: waitTableName }),
      { abortSignal: timeoutSignal() },
    );
    const allActive =
      Table?.TableStatus === TableStatus.ACTIVE &&
      (Table?.GlobalSecondaryIndexes ?? []).every(
        (g: GlobalSecondaryIndexDescription) => g.IndexStatus === IndexStatus.ACTIVE,
      );
    if (allActive) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
};

const ensureTable = async (
  tblClient: DynamoDBClient,
  tblName: string,
  gsIs: { indexName: string; partitionKey: string; sortKey?: string }[],
): Promise<void> => {
  const gsiAttributeDefinitions = gsIs.flatMap((gsi) => [
    { AttributeName: gsi.partitionKey, AttributeType: ScalarAttributeType.S },
    ...(gsi.sortKey
      ? [{ AttributeName: gsi.sortKey, AttributeType: ScalarAttributeType.S }]
      : []),
  ]);
  const attributeDefinitions = [
    { AttributeName: "pk", AttributeType: ScalarAttributeType.S },
    { AttributeName: "sk", AttributeType: ScalarAttributeType.S },
    ...gsiAttributeDefinitions.filter(
      (a, i, arr) =>
        arr.findIndex((b) => b.AttributeName === a.AttributeName) === i,
    ),
  ];
  const globalSecondaryIndexes = gsIs.map((gsi) => ({
    IndexName: gsi.indexName,
    KeySchema: [
      { AttributeName: gsi.partitionKey, KeyType: KeyType.HASH },
      ...(gsi.sortKey
        ? [{ AttributeName: gsi.sortKey, KeyType: KeyType.RANGE }]
        : []),
    ],
    Projection: { ProjectionType: ProjectionType.ALL },
  }));

  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      // New table: create with all GSIs in one shot.
      await tblClient.send(
        new CreateTableCommand({
          TableName: tblName,
          AttributeDefinitions: attributeDefinitions,
          KeySchema: [
            { AttributeName: "pk", KeyType: KeyType.HASH },
            { AttributeName: "sk", KeyType: KeyType.RANGE },
          ],
          BillingMode: BillingMode.PAY_PER_REQUEST,
          ...(globalSecondaryIndexes.length > 0 && {
            GlobalSecondaryIndexes: globalSecondaryIndexes,
          }),
        }),
        { abortSignal: timeoutSignal() },
      );
      console.log(\`Created table: \${tblName}\`);
      for (const gsi of globalSecondaryIndexes) {
        console.log(\`Created GSI: \${gsi.IndexName}\`);
      }
      return;
    } catch (e) {
      // Table already exists: sync GSIs to match desired state.
      if (e instanceof ResourceInUseException) {
        const { Table } = await tblClient.send(
          new DescribeTableCommand({ TableName: tblName }),
          { abortSignal: timeoutSignal() },
        );
        const existingGSIs = Table?.GlobalSecondaryIndexes ?? [];
        const existingNames = new Set(
          existingGSIs.map(
            (g: GlobalSecondaryIndexDescription) => g.IndexName ?? "",
          ),
        );
        const desiredNames = new Set(gsIs.map((g) => g.indexName));

        // DynamoDB Local only allows one GSI to be created or deleted at a time.
        for (const existing of existingGSIs) {
          if (!existing.IndexName || desiredNames.has(existing.IndexName))
            continue;
          await tblClient.send(
            new UpdateTableCommand({
              TableName: tblName,
              GlobalSecondaryIndexUpdates: [
                { Delete: { IndexName: existing.IndexName } },
              ],
            }),
            { abortSignal: timeoutSignal() },
          );
          console.log(\`Deleted GSI: \${existing.IndexName}\`);
          await waitForTableActive(tblClient, tblName);
        }

        for (const gsi of gsIs) {
          if (existingNames.has(gsi.indexName)) continue;
          await tblClient.send(
            new UpdateTableCommand({
              TableName: tblName,
              AttributeDefinitions: [
                { AttributeName: gsi.partitionKey, AttributeType: ScalarAttributeType.S },
                ...(gsi.sortKey
                  ? [
                      {
                        AttributeName: gsi.sortKey,
                        AttributeType: ScalarAttributeType.S,
                      },
                    ]
                  : []),
              ],
              GlobalSecondaryIndexUpdates: [
                {
                  Create: {
                    IndexName: gsi.indexName,
                    KeySchema: [
                      {
                        AttributeName: gsi.partitionKey,
                        KeyType: KeyType.HASH,
                      },
                      ...(gsi.sortKey
                        ? [
                            {
                              AttributeName: gsi.sortKey,
                              KeyType: KeyType.RANGE,
                            },
                          ]
                        : []),
                    ],
                    Projection: { ProjectionType: ProjectionType.ALL },
                  },
                },
              ],
            }),
            { abortSignal: timeoutSignal() },
          );
          console.log(\`Created GSI: \${gsi.indexName}\`);
          await waitForTableActive(tblClient, tblName);
        }
        return;
      }
      if (attempt === 29) throw e;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
};

await ensureTable(client, tableName, globalSecondaryIndexes);
`;
