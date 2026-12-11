/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  generateFiles,
  joinPathFragments,
  OverwriteStrategy,
  type ProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { relative, sep } from 'path';
import {
  type DependencyDeclaration,
  forDependencies,
  type MustDeclare,
} from '../../../utils/declared-dependencies.js';
import { addDependenciesToPackageJson } from '../../../utils/dependencies.js';
import { esmVars } from '../../../utils/module-format.js';
import { kebabCase, snakeCase } from '../../../utils/names.js';
import { getExistingProjectPort } from '../../../utils/port.js';
import {
  PACKAGES_DIR,
  SHARED_SCRIPTS_DIR,
} from '../../../utils/shared-constructs-constants.js';
import {
  type SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
  sharedEmulatorScriptsGenerator,
} from '../../../utils/shared-emulator-scripts.js';
import { type ITsDepVersion, withVersions } from '../../../utils/versions.js';

/**
 * The AWS clients the contributor creates its resources with. A vended script
 * cannot shell out to the AWS CLI, which a workspace is not required to have.
 * They go on the shared scripts package, so only a workspace with a website
 * that has auth installs them.
 */
export const WEBSITE_COGNITO_CONTRIBUTOR_DEPENDENCIES = [
  { name: '@aws-sdk/client-cognito-identity-provider' },
  { name: '@aws-sdk/client-cognito-identity' },
  { name: '@aws-sdk/client-iam' },
] as const satisfies readonly { name: ITsDepVersion }[];

/** Vite's own default, for a website generated before ports were assigned. */
const DEFAULT_DEV_SERVER_PORT = 4200;

/**
 * The website's own name, without the workspace scope every project shares.
 * `toKebabCase` keeps the scope's `/`, which a file name cannot carry.
 */
const websiteName = (project: ProjectConfiguration): string =>
  (project.name ?? '').split('/').pop() ?? '';

/** Where the shared contributors live, from the workspace root. */
export const CONTRIBUTORS_DIR = joinPathFragments(
  PACKAGES_DIR,
  SHARED_SCRIPTS_DIR,
  'src',
  'emulator',
  'contributors',
);

/** The contributor this website's auth owns, from the workspace root. */
export const websiteCognitoContributorPath = (
  project: ProjectConfiguration,
): string =>
  joinPathFragments(
    CONTRIBUTORS_DIR,
    `${kebabCase(websiteName(project))}-cognito.ts`,
  );

/**
 * Vends the emulator contributor that seeds the User Pool, app client,
 * Identity Pool, role and user this website signs in against, and writes its
 * `public/runtime-config.json`.
 *
 * One file per website, named after the project, because the resources are the
 * website's own: a workspace with two websites gets two pools rather than one
 * they fight over. It is written `KeepExisting`, like every other vended
 * script, so a later change to it needs its own migration.
 *
 * Shared by the generator and the migration that backfills it, so the two
 * cannot drift.
 */
export const addWebsiteCognitoContributor = async <
  const D extends DependencyDeclaration,
>(
  tree: Tree,
  project: ProjectConfiguration,
  declaration: D &
    MustDeclare<
      readonly [
        ...typeof WEBSITE_COGNITO_CONTRIBUTOR_DEPENDENCIES,
        ...typeof SHARED_EMULATOR_SCRIPTS_DEPENDENCIES,
      ],
      D
    >,
): Promise<void> => {
  const declared =
    forDependencies<typeof WEBSITE_COGNITO_CONTRIBUTOR_DEPENDENCIES>(
      declaration,
    );

  // The contributors directory is part of the shared emulator scripts, so a
  // website whose auth is added before anything else still gets them.
  await sharedEmulatorScriptsGenerator(
    tree,
    forDependencies<typeof SHARED_EMULATOR_SCRIPTS_DEPENDENCIES>(declaration),
  );

  const publicDir = joinPathFragments(project.root, 'public');
  generateFiles(
    tree,
    joinPathFragments(import.meta.dirname, 'files', 'emulator', 'contributors'),
    CONTRIBUTORS_DIR,
    {
      ...esmVars(tree),
      websiteProjectName: project.name,
      websiteNameKebabCase: kebabCase(websiteName(project)),
      websiteNameSnakeCase: snakeCase(websiteName(project)),
      websitePort: getExistingProjectPort(project) ?? DEFAULT_DEV_SERVER_PORT,
      // Resolved against the contributor's own directory rather than the
      // working directory, which is the website's root for its own `emulate`
      // target and the workspace root for a root script.
      publicDirFromContributors: relative(CONTRIBUTORS_DIR, publicDir)
        .split(sep)
        .join('/'),
      runtimeConfigWorkspacePath: joinPathFragments(
        publicDir,
        'runtime-config.json',
      ),
    },
    { overwriteStrategy: OverwriteStrategy.KeepExisting },
  );

  addDependenciesToPackageJson(
    tree,
    withVersions(declared, [
      '@aws-sdk/client-cognito-identity-provider',
      '@aws-sdk/client-cognito-identity',
      '@aws-sdk/client-iam',
    ]),
    {},
    joinPathFragments(PACKAGES_DIR, SHARED_SCRIPTS_DIR, 'package.json'),
  );
};
