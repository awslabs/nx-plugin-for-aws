/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { relative } from 'node:path';
import {
  type GeneratorCallback,
  generateFiles,
  joinPathFragments,
  OverwriteStrategy,
  readProjectConfiguration,
  type Tree,
  updateProjectConfiguration,
} from '@nx/devkit';
import { addTsDependencies } from '../../utils/add-dependencies.js';
import { addNamedExport, addStarExport } from '../../utils/ast.js';
import { resolveContainers } from '../../utils/containers.js';
import {
  declareDependencies,
  ownedElsewhere,
} from '../../utils/declared-dependencies.js';
import {
  DYNAMODB_LOCAL_IMAGE,
  writeDynamoDBConfig,
} from '../../utils/dynamodb-config.js';
import { addDynamoDBInfra } from '../../utils/dynamodb-constructs/dynamodb-constructs.js';
import { addDynamoDBEmulatorContributor } from '../../utils/dynamodb-emulator-contributor.js';
import { formatFilesInSubtree } from '../../utils/format.js';
import { resolveIac } from '../../utils/iac.js';
import { installDependencies } from '../../utils/install.js';
import { addGeneratorMetricsIfApplicable } from '../../utils/metrics.js';
import { esmVars } from '../../utils/module-format.js';
import { kebabCase, toClassName } from '../../utils/names.js';
import { getNpmScope } from '../../utils/npm-scope.js';
import {
  addGeneratorMetadata,
  getGeneratorInfo,
  type NxGeneratorInfo,
} from '../../utils/nx.js';
import { assertSupportedNxVersion } from '../../utils/nx-version.js';
import { assignSharedPort } from '../../utils/port.js';
import {
  SHARED_CONSTRUCTS_DEPENDENCIES,
  sharedConstructsGenerator,
} from '../../utils/shared-constructs.js';
import {
  DYNAMODB_GENERATOR_IDS,
  PACKAGES_DIR,
  SHARED_SCRIPTS_DIR,
} from '../../utils/shared-constructs-constants.js';
import {
  SHARED_DYNAMODB_SCRIPTS_DEPENDENCIES,
  sharedDynamoDBScriptsGenerator,
} from '../../utils/shared-dynamodb-scripts.js';
import { SHARED_EMULATOR_SCRIPTS_DEPENDENCIES } from '../../utils/shared-emulator-scripts.js';
import tsProjectGenerator, { getTsLibDetails } from '../lib/generator.js';
import type { TsDynamoDBGeneratorSchema } from './schema';

export const DEPENDENCIES = declareDependencies()({
  ts: [
    { name: '@aws-sdk/client-dynamodb' },
    { name: 'electrodb' },
    { name: '@aws-lambda-powertools/parameters' },
    { name: '@aws-sdk/client-appconfigdata' },
    { name: '@types/aws-lambda', dev: true },
    { name: '@types/node', dev: true },
    // tsx runs the local-dev scripts from the workspace root.
    { name: 'tsx', dev: true, root: true },
    ...ownedElsewhere(SHARED_CONSTRUCTS_DEPENDENCIES),
    ...ownedElsewhere(SHARED_DYNAMODB_SCRIPTS_DEPENDENCIES),
    ...ownedElsewhere(SHARED_EMULATOR_SCRIPTS_DEPENDENCIES),
  ],
});

export const TS_DYNAMODB_GENERATOR_INFO: NxGeneratorInfo = getGeneratorInfo(
  import.meta.filename,
);

export const tsDynamoDBGenerator = async (
  tree: Tree,
  options: TsDynamoDBGeneratorSchema,
): Promise<GeneratorCallback> => {
  assertSupportedNxVersion(tree);
  const nameKebabCase = kebabCase(options.name);
  const nameClassName = toClassName(options.name);
  const localTableName = `${getNpmScope(tree)}-${kebabCase(options.tableName ?? options.name)}`;
  const containerEngine = await resolveContainers(tree, 'inherit');
  const { fullyQualifiedName, dir } = getTsLibDetails(tree, {
    name: options.name,
    directory: options.directory,
    subDirectory: options.subDirectory,
  });

  let projectExists: boolean;
  try {
    readProjectConfiguration(tree, fullyQualifiedName);
    projectExists = true;
  } catch {
    projectExists = false;
  }

  if (!projectExists) {
    await tsProjectGenerator(tree, {
      name: options.name,
      directory: options.directory,
      subDirectory: options.subDirectory,
      preferInstallDependencies: false,
    });
  }

  const projectConfig = readProjectConfiguration(tree, fullyQualifiedName);

  const localDynamoDBPort = assignSharedPort(
    tree,
    projectConfig,
    DYNAMODB_GENERATOR_IDS,
    8000,
  );

  const containerName = `${getNpmScope(tree)}-dynamodb`;

  const templateOptions = {
    runtimeConfigKey: nameClassName,
    ...esmVars(tree),
  };

  // The entities and the client are the user's to author — the guide walks
  // through adding entity files under `src/entities` — so a re-run leaves them
  // alone.
  generateFiles(
    tree,
    joinPathFragments(import.meta.dirname, 'files'),
    dir,
    templateOptions,
    { overwriteStrategy: OverwriteStrategy.KeepExisting },
  );

  // The barrels re-export the generated example entity and the client. Adding to
  // whatever is already there registers them without discarding the user's own
  // entity exports on a re-run.
  await addNamedExport(
    tree,
    joinPathFragments(dir, 'src', 'entities', 'index.ts'),
    ['createExampleEntity'],
    './example.js',
  );
  await addStarExport(
    tree,
    joinPathFragments(dir, 'src', 'index.ts'),
    './entities/index.js',
  );
  await addNamedExport(
    tree,
    joinPathFragments(dir, 'src', 'index.ts'),
    ['getDynamoDBClient', 'resolveTableName'],
    './client.js',
  );

  writeDynamoDBConfig(tree, dir, {
    runtimeConfigKey: nameClassName,
    localDev: {
      port: localDynamoDBPort,
      tableName: localTableName,
      image: DYNAMODB_LOCAL_IMAGE,
      containerName,
      containerEngine,
    },
  });

  await sharedDynamoDBScriptsGenerator(tree, DEPENDENCIES);

  // Every emulating project in the workspace runs every contributor, so this
  // is how a table reaches an API's `emulate` target. A DynamoDB project has
  // no server of its own, so it gets no `emulate` target.
  await addDynamoDBEmulatorContributor(tree, projectConfig, DEPENDENCIES);

  const scriptsDir = relative(
    dir,
    joinPathFragments(PACKAGES_DIR, SHARED_SCRIPTS_DIR, 'src', 'dynamodb'),
  );

  projectConfig.targets['pull-image'] = {
    executor: 'nx:run-commands',
    options: {
      command: `tsx ${scriptsDir}/pull-image.ts`,
      cwd: '{projectRoot}',
    },
  };
  projectConfig.targets['dev'] = {
    executor: 'nx:run-commands',
    dependsOn: ['pull-image'],
    continuous: true,
    options: {
      commands: [
        `tsx ${scriptsDir}/start-container.ts`,
        `tsx ${scriptsDir}/create-local-table.ts`,
      ],
      parallel: true,
      cwd: '{projectRoot}',
    },
  };

  updateProjectConfiguration(tree, fullyQualifiedName, projectConfig);
  // Recorded so the version sync can tell a CDK project from a Terraform one;
  // undefined when no infrastructure was generated.
  const iac =
    options.infra !== 'none' ? await resolveIac(tree, options.iac) : undefined;

  addGeneratorMetadata(
    tree,
    fullyQualifiedName,
    TS_DYNAMODB_GENERATOR_INFO,
    iac ? { iac } : {},
  );

  if (options.infra !== 'none') {
    await sharedConstructsGenerator(tree, { iac }, DEPENDENCIES);
    await addDynamoDBInfra(tree, {
      iac,
      projectName: fullyQualifiedName,
      nameClassName,
      nameKebabCase,
      tableName: localTableName,
      projectRoot: dir,
    });
  }

  addTsDependencies(tree, DEPENDENCIES, { projectRoot: dir });

  await addGeneratorMetricsIfApplicable(tree, [TS_DYNAMODB_GENERATOR_INFO]);

  await formatFilesInSubtree(tree);
  return () =>
    installDependencies(tree, options.preferInstallDependencies, {
      languages: ['typescript'],
    });
};

export default tsDynamoDBGenerator;
