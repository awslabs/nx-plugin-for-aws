/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  getProjects,
  joinPathFragments,
  type MigrationReturnObject,
  type ProjectConfiguration,
  readJson,
  type Tree,
} from '@nx/devkit';
import { declareDependencies } from '../../../utils/declared-dependencies.js';
import { addDynamoDBEmulatorContributor } from '../../../utils/dynamodb-emulator-contributor.js';
import { formatContent, formatFilesInSubtree } from '../../../utils/format.js';
import {
  PACKAGES_DIR,
  SHARED_SCRIPTS_DIR,
} from '../../../utils/shared-constructs-constants.js';
import {
  SHARED_DYNAMODB_SCRIPTS_DEPENDENCIES,
  sharedDynamoDBScriptsGenerator,
} from '../../../utils/shared-dynamodb-scripts.js';
import { SHARED_EMULATOR_SCRIPTS_DEPENDENCIES } from '../../../utils/shared-emulator-scripts.js';
import { SHIPPED_CREATE_LOCAL_TABLE } from './shipped-create-local-table.js';

/**
 * py#dynamodb projects gained an AWS Emulator contributor: a file under
 * `packages/common/scripts/src/emulator/contributors/` that creates the
 * project's table in the emulator and publishes its name under the `dynamodb`
 * runtime configuration namespace.
 *
 * A DynamoDB project runs no server, so it gets no `emulate` target of its own.
 * Every emulating project in the workspace loads every contributor, so this is
 * what lets a connected API's `emulate` target reach the table.
 *
 * The contributor comes from the same helper the generator calls, so a migrated
 * workspace holds the file today's generator writes. It arrives with the shared
 * emulator scripts it imports its contract from and the shared `table.ts` it
 * creates the table through, both written `KeepExisting` — so a workspace that
 * already has them keeps its own copies, including edits of its own, and this
 * migration is a no-op on a second run.
 *
 * Guardrails: a project whose `config.json` is missing or no longer holds the
 * three values the contributor reads is skipped and reported. The contributor
 * reads that file at run time, so vending one against a config it cannot read
 * would turn every later `emulate` run into a failure instead of failing here,
 * visibly. ts#dynamodb projects are left alone; `add-ts-dynamodb-emulator-contributor`
 * (v1.17.0) owns those.
 *
 * `create-local-table.ts` is brought to the generated form as well, for the
 * same reason that migration does it: v1.17.0 moved its table logic into
 * `table.ts`, so a workspace left on the old self-contained copy would not
 * match one generated today — including the unbounded wait for a table to
 * become ready that the release bounds. It is replaced only when it is still
 * byte-for-byte the copy a release vended; one a user has edited is left alone
 * and reported.
 *
 * That sync is a copy of the v1.17.0 migration's rather than a shared helper
 * because that migration has shipped and is frozen (CONTRIBUTING, Migrations;
 * `git tag --contains` puts it in v1.17.0), and a py-only workspace never
 * reaches it anyway: it skips py#dynamodb projects, so it migrates nothing
 * there and leaves the shared script alone. Where a workspace has both
 * languages the two migrations each run the sync, in whichever order the
 * release gives them, and the second finds the file already converted and
 * returns. The one visible consequence is that a workspace whose
 * `create-local-table.ts` has been edited is reported by both; Nx prints
 * `nextSteps` per migration and nothing can dedupe across them.
 *
 * How to write a migration:
 * - https://nx.dev/docs/kb/migration-generators
 * - What `nextSteps` means: https://nx.dev/docs/reference/devkit/MigrationReturnObject
 */

/**
 * The generator ids a workspace can have recorded for a Python DynamoDB
 * project. The generator has carried this one id since it was added, which is
 * after v0.28.0, when projects began recording their generator id at all.
 * `ts#dynamodb` is deliberately not here.
 */
const PY_DYNAMODB_GENERATOR_IDS = ['py#dynamodb'];

/**
 * What today's `create-local-table.ts` imports and the shipped one does not, so
 * a workspace already on the new shape is recognised without comparing it with
 * anything. Either quote style, since the workspace's Biome config chooses, and
 * with or without the `.js` an ESM workspace carries.
 */
const TABLE_MODULE_IMPORT = /from ['"]\.\/table(\.js)?['"]/;

/**
 * Everything the files this adds need, declared here rather than taken from the
 * generator so a later change to what it owns cannot turn this migration into a
 * silent no-op.
 */
const DEPENDENCIES = declareDependencies()({
  ts: [
    ...SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
    ...SHARED_DYNAMODB_SCRIPTS_DEPENDENCIES,
  ],
});

/** The three values the contributor reads out of a project's `config.json`. */
interface DynamoDBConfigShape {
  runtimeConfigKey?: unknown;
  localDev?: { tableName?: unknown };
  tableConfig?: { globalSecondaryIndexes?: unknown };
}

const isName = (value: unknown): boolean =>
  typeof value === 'string' && value.length > 0;

/**
 * Whether this project's `config.json` still holds what the contributor reads:
 * the runtime configuration key it publishes under, the table name it creates,
 * and the index list it creates the table with. A file that is not valid JSON
 * counts as not matching.
 */
const configMatchesGeneratedShape = (tree: Tree, path: string): boolean => {
  let config: DynamoDBConfigShape;
  try {
    config = readJson<DynamoDBConfigShape>(tree, path);
  } catch {
    return false;
  }
  return (
    isName(config.runtimeConfigKey) &&
    isName(config.localDev?.tableName) &&
    Array.isArray(config.tableConfig?.globalSecondaryIndexes)
  );
};

/**
 * The shared script whose table logic moved into `table.ts`. One per workspace,
 * not one per project.
 */
const CREATE_LOCAL_TABLE = joinPathFragments(
  PACKAGES_DIR,
  SHARED_SCRIPTS_DIR,
  'src',
  'dynamodb',
  'create-local-table.ts',
);

/**
 * Line endings normalised, so a working copy checked out with
 * `core.autocrlf=true` is recognised as the file it is rather than reported as
 * edited.
 *
 * Interpolated rather than used directly so that a `null` read — which the
 * caller's invariant rules out, but only by argument — compares unequal and is
 * reported rather than throwing a TypeError part-way through a migration. A
 * `?? ''` here would do the same at the cost of a branch no test can reach.
 */
const normalised = (content: string): string =>
  `${content}`.replace(/\r\n/g, '\n');

/**
 * Whether this is still the copy a release vended, whatever the workspace's own
 * formatting settings are.
 *
 * The frozen literal is the rendering at the settings the plugin vends
 * (`lineWidth` 80, single quotes, two spaces). A workspace is free to change
 * any of those in its `biome.json`, and `formatFilesInSubtree` renders with the
 * workspace's config — 200 lines at width 80 against 177 at 120, differing from
 * the first wrapped signature on. So the frozen copy is put through the same
 * formatter with the same config before the comparison, or every such workspace
 * would be told it had edited a file it never touched.
 */
const isShippedCreateLocalTable = (tree: Tree, content: string): boolean =>
  normalised(content) ===
  normalised(
    formatContent(tree, CREATE_LOCAL_TABLE, SHIPPED_CREATE_LOCAL_TABLE),
  );

/**
 * Brings `create-local-table.ts` to the form today's generator writes, by
 * deleting the old copy and letting the helper's `KeepExisting` pass vend the
 * new one — which is how the migration gets the current template without
 * holding a second copy of it.
 *
 * Only the untouched vended copy is replaced. Anything else is the user's, and
 * replacing it would discard their work, so it is reported instead.
 *
 * Called only after at least one project has been through
 * `addDynamoDBEmulatorContributor`, which vends the shared DynamoDB scripts, so
 * the file is always there by now: it needs no existence check and `read`
 * cannot be null.
 */
const syncCreateLocalTable = async (
  tree: Tree,
  nextSteps: string[],
): Promise<void> => {
  const content = tree.read(CREATE_LOCAL_TABLE, 'utf-8');
  // Already the new shape, from a re-run, the ts#dynamodb migration having run
  // first, or a workspace generated since v1.17.0.
  if (TABLE_MODULE_IMPORT.test(content)) {
    return;
  }
  if (!isShippedCreateLocalTable(tree, content)) {
    nextSteps.push(
      `${CREATE_LOCAL_TABLE} has changed since it was generated, so it was left as it is. Today's version reads its table shape through ./table.ts, which the AWS Emulator contributor shares with it; reconcile your copy with that file if you want the two to stay in step.`,
    );
    return;
  }
  tree.delete(CREATE_LOCAL_TABLE);
  await sharedDynamoDBScriptsGenerator(tree, DEPENDENCIES);
};

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];
  let migrated = 0;

  for (const [projectName, project] of getProjects(tree)) {
    const generator = (project.metadata as { generator?: string } | undefined)
      ?.generator;
    if (!generator || !PY_DYNAMODB_GENERATOR_IDS.includes(generator)) continue;

    const configPath = joinPathFragments(project.root, 'config.json');
    if (!tree.exists(configPath)) {
      nextSteps.push(
        `${projectName} has no ${configPath}, so the AWS Emulator contributor that creates its table could not be added. Re-run the py#dynamodb generator for it, or add the contributor by hand, if you want to run a connected project against AWS Emulator.`,
      );
      continue;
    }
    if (!configMatchesGeneratedShape(tree, configPath)) {
      nextSteps.push(
        `${configPath} no longer holds the runtimeConfigKey, localDev.tableName and tableConfig.globalSecondaryIndexes the AWS Emulator contributor reads, so the contributor that creates ${projectName}'s table could not be added. Restore those three values and re-run the py#dynamodb generator for it if you want to run a connected project against AWS Emulator.`,
      );
      continue;
    }

    await addDynamoDBEmulatorContributor(
      tree,
      { ...project, name: projectName } as ProjectConfiguration,
      DEPENDENCIES,
    );
    migrated += 1;
  }

  if (migrated > 0) {
    await syncCreateLocalTable(tree, nextSteps);
  }

  await formatFilesInSubtree(tree);

  return { nextSteps };
}
