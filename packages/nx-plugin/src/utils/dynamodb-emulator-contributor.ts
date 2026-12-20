/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { relative, sep } from 'node:path';
import {
  generateFiles,
  joinPathFragments,
  OverwriteStrategy,
  type ProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import {
  type DependencyDeclaration,
  forDependencies,
  type MustDeclare,
} from './declared-dependencies.js';
import { esmVars } from './module-format.js';
import { kebabCase } from './names.js';
import { CONTRIBUTORS_DIR } from './shared-constructs-constants.js';
import {
  type SHARED_DYNAMODB_SCRIPTS_DEPENDENCIES,
  sharedDynamoDBScriptsGenerator,
} from './shared-dynamodb-scripts.js';
import {
  type SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
  sharedEmulatorScriptsGenerator,
} from './shared-emulator-scripts.js';

/**
 * The project's own name, without the workspace scope every project shares, in
 * the kebab case a file name needs. The scope is stripped first because
 * `kebabCase` would fold it into the name — `@proj/my-table` becomes
 * `proj-my-table` — so every contributor file would carry the scope.
 *
 * Both naming conventions carry that scope: a TypeScript project is
 * `@<scope>/<name>` and a Python one is `<scope>.<module_name>`, so each
 * language's prefix is dropped and the file is named after the table.
 */
const projectNameKebabCase = (project: ProjectConfiguration): string =>
  kebabCase(project.name.replace(/^(@[^/]*\/|[^.]*\.)/, ''));

/**
 * Vends the emulator contributor that creates this DynamoDB project's table in
 * the emulator and publishes its name under the `dynamodb` runtime config
 * namespace.
 *
 * A DynamoDB project has no `emulate` target of its own — nothing to serve —
 * so this is how it takes part: every emulating project in the workspace runs
 * every contributor, which is what lets an API's `emulate` target reach a table
 * this project owns.
 *
 * Language-neutral, so ts#dynamodb and py#dynamodb are each one call: the
 * contributor reads the project's `config.json`, which both generators write in
 * the same shape, and the table itself is created by the shared `ensureTable`
 * the `dev` target already uses.
 *
 * One file per project, named after it, because the table is the project's own.
 * It is written `KeepExisting`, like every other vended script, so a later
 * change to it needs its own migration.
 *
 * Shared by the generators and the migration that backfills it, so the three
 * cannot drift.
 */
export const addDynamoDBEmulatorContributor = async <
  const D extends DependencyDeclaration,
>(
  tree: Tree,
  project: ProjectConfiguration,
  declaration: D &
    MustDeclare<
      readonly [
        ...typeof SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
        ...typeof SHARED_DYNAMODB_SCRIPTS_DEPENDENCIES,
      ],
      D
    >,
): Promise<void> => {
  // The contributors directory is part of the shared emulator scripts, so a
  // DynamoDB project generated before anything else still gets them.
  await sharedEmulatorScriptsGenerator(
    tree,
    forDependencies<typeof SHARED_EMULATOR_SCRIPTS_DEPENDENCIES>(declaration),
  );
  // `table.ts`, which the contributor and `create-local-table.ts` share, and
  // the DynamoDB client both of them build. Called here rather than left to
  // the caller so this helper stands alone — ts#dynamodb's generator calls it
  // too, and the migration calls nothing else — which costs a second,
  // idempotent pass over the same `KeepExisting` files in a generator run.
  await sharedDynamoDBScriptsGenerator(
    tree,
    forDependencies<typeof SHARED_DYNAMODB_SCRIPTS_DEPENDENCIES>(declaration),
  );

  generateFiles(
    tree,
    joinPathFragments(
      import.meta.dirname,
      'files',
      'dynamodb-emulator-contributor',
    ),
    CONTRIBUTORS_DIR,
    {
      ...esmVars(tree),
      projectName: project.name,
      projectNameKebabCase: projectNameKebabCase(project),
      // Resolved against the contributor's own directory rather than the
      // working directory, which is the emulating project's root.
      configFromContributors: relative(
        CONTRIBUTORS_DIR,
        joinPathFragments(project.root, 'config.json'),
      )
        .split(sep)
        .join('/'),
    },
    { overwriteStrategy: OverwriteStrategy.KeepExisting },
  );
};
