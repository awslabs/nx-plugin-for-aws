/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { readJson, type Tree, updateJson, writeJson } from '@nx/devkit';
import yaml from 'js-yaml';
import { beforeEach, describe, expect, it } from 'vitest';
import { orpcReactGenerator } from '../../../orpc/react/generator.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import { TS_VERSIONS } from '../../../utils/versions.js';
import migration from './migration.js';

const QUERY_CORE = '@tanstack/query-core';
const WEBSITE_MANIFEST = 'apps/frontend/package.json';
const CATALOG_FILE = 'pnpm-workspace.yaml';

/** The id the oRPC react connection records against the website it wires. */
const ORPC_REACT_GENERATOR_ID = 'ts#orpc-api#react-connection';

/** The default catalog, which is where the generators record vended versions. */
const readCatalog = (tree: Tree): Record<string, string> =>
  (
    yaml.load(tree.read(CATALOG_FILE, 'utf-8') ?? '') as {
      catalog?: Record<string, string>;
    }
  ).catalog ?? {};

/**
 * A website and an oRPC API, as the generators' own specs set them up, so the
 * connection generator can run against them.
 */
const givenWebsiteAndApi = (tree: Tree) => {
  writeJson(tree, 'apps/frontend/project.json', {
    name: 'frontend',
    root: 'apps/frontend',
    sourceRoot: 'apps/frontend/src',
    targets: { dev: { executor: '@nx/vite:dev-server', options: {} } },
  });
  writeJson(tree, WEBSITE_MANIFEST, {
    name: '@proj/frontend',
    type: 'module',
  });
  writeJson(tree, 'apps/backend/project.json', {
    name: 'backend',
    root: 'apps/backend',
    sourceRoot: 'apps/backend/src',
    metadata: {
      apiName: 'TestApi',
      apiType: 'orpc',
      auth: 'iam',
      port: 2022,
    },
    targets: {
      dev: { executor: 'nx:run-commands', continuous: true, options: {} },
    },
  });
  writeJson(tree, 'apps/backend/package.json', {
    name: '@proj/backend',
    type: 'module',
  });
  tree.write(
    'apps/frontend/src/main.tsx',
    `import { RouterProvider } from '@tanstack/react-router';

const App = () => <RouterProvider router={router} />;

export function Main() {
  return <App />;
}
`,
  );
};

/** A website carrying the connection, with the manifest an older release wrote. */
const givenMigratedFromAnOlderRelease = async (tree: Tree) => {
  givenWebsiteAndApi(tree);
  await orpcReactGenerator(tree, {
    frontendProjectName: 'frontend',
    backendProjectName: 'backend',
  });
  // v1.16.0 generated everything today's generator does bar this dependency.
  updateJson(tree, WEBSITE_MANIFEST, (json) => {
    delete json.dependencies[QUERY_CORE];
    return json;
  });
  const catalogFile = yaml.load(tree.read(CATALOG_FILE, 'utf-8') ?? '') as {
    catalog?: Record<string, string>;
  };
  delete catalogFile.catalog?.[QUERY_CORE];
  tree.write(CATALOG_FILE, yaml.dump(catalogFile, { quotingType: "'" }));
};

/** A project with no oRPC react connection recorded against it. */
const givenUnrelatedWebsite = (tree: Tree) => {
  writeJson(tree, 'apps/other/project.json', {
    name: 'other',
    root: 'apps/other',
    sourceRoot: 'apps/other/src',
    metadata: { generator: 'ts#react-website' },
  });
  writeJson(tree, 'apps/other/package.json', {
    name: '@proj/other',
    type: 'module',
    dependencies: { '@tanstack/react-query': 'catalog:' },
  });
};

describe('orpc-react-declare-query-core migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
  });

  it('declares @tanstack/query-core on a website carrying the connection', async () => {
    await givenMigratedFromAnOlderRelease(tree);

    const { nextSteps } = await migration(tree);

    expect(readJson(tree, WEBSITE_MANIFEST).dependencies[QUERY_CORE]).toBe(
      'catalog:',
    );
    const catalog = readCatalog(tree);
    expect(catalog?.[QUERY_CORE]).toBe(TS_VERSIONS[QUERY_CORE]);
    // `nx migrate` installs only when the root manifest changes, so the lock
    // file is the user's to refresh.
    expect(nextSteps).toEqual([
      expect.stringContaining('to update the lock file'),
    ]);
  });

  it('converges on what the generator writes today', async () => {
    const generated = createTreeUsingTsSolutionSetup();
    givenWebsiteAndApi(generated);
    await orpcReactGenerator(generated, {
      frontendProjectName: 'frontend',
      backendProjectName: 'backend',
    });

    await givenMigratedFromAnOlderRelease(tree);
    await migration(tree);

    expect(tree.read(WEBSITE_MANIFEST, 'utf-8')).toBe(
      generated.read(WEBSITE_MANIFEST, 'utf-8'),
    );
    // The catalog is a map pnpm reads by key, and the migration appends to the
    // user's rather than reordering it, so the entries are compared and not the
    // bytes.
    expect(readCatalog(tree)).toEqual(readCatalog(generated));
  });

  it('is idempotent', async () => {
    await givenMigratedFromAnOlderRelease(tree);
    await migration(tree);
    const afterFirst = tree.read(WEBSITE_MANIFEST, 'utf-8');
    const catalogAfterFirst = tree.read(CATALOG_FILE, 'utf-8');

    const { nextSteps } = await migration(tree);

    expect(tree.read(WEBSITE_MANIFEST, 'utf-8')).toBe(afterFirst);
    expect(tree.read(CATALOG_FILE, 'utf-8')).toBe(catalogAfterFirst);
    expect(nextSteps).toEqual([]);
  });

  it('leaves a project without the connection alone', async () => {
    givenUnrelatedWebsite(tree);
    const before = tree.read('apps/other/package.json', 'utf-8');

    const { nextSteps } = await migration(tree);

    expect(tree.read('apps/other/package.json', 'utf-8')).toBe(before);
    expect(nextSteps).toEqual([]);
  });

  it('keeps a version the user chose', async () => {
    await givenMigratedFromAnOlderRelease(tree);
    updateJson(tree, WEBSITE_MANIFEST, (json) => ({
      ...json,
      dependencies: { ...json.dependencies, [QUERY_CORE]: '^5.108.0' },
    }));

    const { nextSteps } = await migration(tree);

    expect(readJson(tree, WEBSITE_MANIFEST).dependencies[QUERY_CORE]).toBe(
      '^5.108.0',
    );
    expect(nextSteps).toEqual([]);
  });

  it('keeps a declaration the user put in devDependencies', async () => {
    await givenMigratedFromAnOlderRelease(tree);
    updateJson(tree, WEBSITE_MANIFEST, (json) => ({
      ...json,
      devDependencies: { ...json.devDependencies, [QUERY_CORE]: '5.108.9' },
    }));

    const { nextSteps } = await migration(tree);

    const manifest = readJson(tree, WEBSITE_MANIFEST);
    expect(manifest.devDependencies[QUERY_CORE]).toBe('5.108.9');
    // Not added a second time alongside it, which would leave the project
    // declaring the package twice at two versions.
    expect(manifest.dependencies[QUERY_CORE]).toBeUndefined();
    expect(nextSteps).toEqual([]);
  });

  it('skips a connected project that has no package.json', async () => {
    writeJson(tree, 'apps/manifestless/project.json', {
      name: 'manifestless',
      root: 'apps/manifestless',
      sourceRoot: 'apps/manifestless/src',
      metadata: {
        generator: 'ts#react-website',
        components: [
          { generator: ORPC_REACT_GENERATOR_ID, name: 'TestApi', path: 'x' },
        ],
      },
    });

    const { nextSteps } = await migration(tree);

    // A project with no manifest is left as it is rather than given one.
    expect(tree.exists('apps/manifestless/package.json')).toBe(false);
    expect(nextSteps).toEqual([]);
  });

  it('is a no-op in a workspace with no projects', async () => {
    const before = tree.read('package.json', 'utf-8');

    const { nextSteps } = await migration(tree);

    expect(tree.read('package.json', 'utf-8')).toBe(before);
    expect(nextSteps).toEqual([]);
  });

  it('declares it against every website carrying the connection', async () => {
    await givenMigratedFromAnOlderRelease(tree);
    writeJson(tree, 'apps/second/project.json', {
      name: 'second',
      root: 'apps/second',
      sourceRoot: 'apps/second/src',
      metadata: {
        generator: 'ts#react-website',
        components: [
          { generator: ORPC_REACT_GENERATOR_ID, name: 'TestApi', path: 'x' },
        ],
      },
    });
    writeJson(tree, 'apps/second/package.json', {
      name: '@proj/second',
      type: 'module',
      dependencies: { '@orpc/tanstack-query': 'catalog:' },
    });

    await migration(tree);

    expect(
      readJson(tree, 'apps/second/package.json').dependencies[QUERY_CORE],
    ).toBe('catalog:');
  });
});
