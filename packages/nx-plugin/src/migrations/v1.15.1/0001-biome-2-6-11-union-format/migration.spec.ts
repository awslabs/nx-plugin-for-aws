/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { Biome } from '@biomejs/js-api/nodejs';
import { type Tree, updateJson } from '@nx/devkit';
import { AWS_NX_PLUGIN_CONFIG_FILE_NAME } from '../../../utils/config/utils.js';
import {
  formatFilesInSubtree,
  getDefaultBiomeConfig,
} from '../../../utils/format.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import { syncVendedVersions } from '../../../utils/version-upgrade-migration/sync-vended-versions.js';
import { TS_VERSIONS } from '../../../utils/versions.js';
import migration from './migration.js';

const BIOME = '@biomejs/biome';

/** The Biome version this release vends, which the version sync moves to. */
const VENDED_BIOME = TS_VERSIONS[BIOME];

/** The last Biome release that prints type-alias unions one member per line. */
const BIOME_2_6_10 = '2.6.10';

const SOURCE = 'packages/common/constructs/src/core/api/utils.ts';

/** A union as Biome 2.6.10 formats it, which Biome 2.6.11 rejects. */
const OLD_UNION = `export type HttpMethod =
  | 'ANY'
  | 'DELETE'
  | 'GET'
  | 'HEAD'
  | 'OPTIONS'
  | 'PATCH'
  | 'POST'
  | 'PUT';
`;

/** The same union as Biome 2.6.11 formats it. */
const NEW_UNION = `export type HttpMethod =
  'ANY' | 'DELETE' | 'GET' | 'HEAD' | 'OPTIONS' | 'PATCH' | 'POST' | 'PUT';
`;

/** Declares Biome in the root `package.json`, as the generators do. */
const givenRootBiome = (tree: Tree, specifier: string) =>
  updateJson(tree, 'package.json', (json) => ({
    ...json,
    devDependencies: { ...json.devDependencies, [BIOME]: specifier },
  }));

/**
 * Marks the workspace as created by `init`, which owns Biome, so the version
 * sync moves it.
 */
const givenSyncOwnsBiome = (tree: Tree) =>
  tree.write(AWS_NX_PLUGIN_CONFIG_FILE_NAME, 'export default {};\n');

const read = (tree: Tree, filePath: string): string =>
  tree.read(filePath, 'utf-8') ?? '';

describe('biome-2-6-11-union-format migration', () => {
  let tree: Tree;

  beforeEach(async () => {
    tree = createTreeUsingTsSolutionSetup();
    givenRootBiome(tree, VENDED_BIOME);
    await formatFilesInSubtree(tree);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should put a union that fits after `=` on one line', async () => {
    tree.write(SOURCE, OLD_UNION);

    const result = await migration(tree);

    expect(read(tree, SOURCE)).toBe(NEW_UNION);
    expect(result.nextSteps).toEqual([]);
  });

  it('should keep a union that does not fit on one line per member', async () => {
    const long = `export type Engine =
  | 'aurora-mysql-version-one-long-name'
  | 'aurora-postgresql-version-two-long-name'
  | 'aurora-other-version-three-long-name';
`;
    tree.write(SOURCE, long);

    const result = await migration(tree);

    expect(read(tree, SOURCE)).toBe(long);
    expect(result.nextSteps).toEqual([]);
  });

  it('should be idempotent', async () => {
    tree.write(SOURCE, OLD_UNION);
    await migration(tree);
    const once = read(tree, SOURCE);

    const result = await migration(tree);

    expect(read(tree, SOURCE)).toBe(once);
    expect(result.nextSteps).toEqual([]);
  });

  it('should not touch a file without a multi-line union', async () => {
    const unformatted = 'export const x   =  1\n';
    tree.write('packages/a/src/index.ts', unformatted);

    const result = await migration(tree);

    expect(read(tree, 'packages/a/src/index.ts')).toBe(unformatted);
    expect(result.nextSteps).toEqual([]);
  });

  it('should leave a file the biome config excludes alone', async () => {
    tree.write('packages/a/src/generated/types.ts', OLD_UNION);
    tree.write('packages/a/src/types.gen.ts', OLD_UNION);
    tree.write(SOURCE, OLD_UNION);

    await migration(tree);

    expect(read(tree, 'packages/a/src/generated/types.ts')).toBe(OLD_UNION);
    expect(read(tree, 'packages/a/src/types.gen.ts')).toBe(OLD_UNION);
    expect(read(tree, SOURCE)).toBe(NEW_UNION);
  });

  it("should honour the workspace's own formatter excludes", async () => {
    tree.write(
      'biome.json',
      JSON.stringify({
        ...getDefaultBiomeConfig(tree),
        formatter: {
          ...getDefaultBiomeConfig(tree).formatter,
          includes: ['**', '!**/legacy/**'],
        },
      }),
    );
    tree.write('packages/a/src/legacy/types.ts', OLD_UNION);
    tree.write(SOURCE, OLD_UNION);

    await migration(tree);

    expect(read(tree, 'packages/a/src/legacy/types.ts')).toBe(OLD_UNION);
    expect(read(tree, SOURCE)).toBe(NEW_UNION);
  });

  it('should change nothing when the formatter is turned off', async () => {
    tree.write(
      'biome.json',
      JSON.stringify({
        ...getDefaultBiomeConfig(tree),
        formatter: { ...getDefaultBiomeConfig(tree).formatter, enabled: false },
      }),
    );
    tree.write(SOURCE, OLD_UNION);

    const result = await migration(tree);

    expect(read(tree, SOURCE)).toBe(OLD_UNION);
    expect(result.nextSteps).toEqual([]);
  });

  it('should leave a folder alone whose override turns the formatter off', async () => {
    const config = getDefaultBiomeConfig(tree) as { overrides?: unknown[] };
    tree.write(
      'biome.json',
      JSON.stringify({
        ...config,
        overrides: [
          ...(config.overrides ?? []),
          { includes: ['**/legacy/**'], formatter: { enabled: false } },
        ],
      }),
    );
    tree.write('packages/a/src/legacy/types.ts', OLD_UNION);
    tree.write(SOURCE, OLD_UNION);

    const result = await migration(tree);

    expect(read(tree, 'packages/a/src/legacy/types.ts')).toBe(OLD_UNION);
    expect(read(tree, SOURCE)).toBe(NEW_UNION);
    expect(result.nextSteps).toEqual([]);
  });

  it('should tell the user to format when Biome cannot check its config', async () => {
    // Stands in for a js-api upgrade that moves the private workspace.
    const applyConfiguration = Biome.prototype.applyConfiguration;
    vi.spyOn(Biome.prototype, 'applyConfiguration').mockImplementation(
      function (this: Biome, ...args) {
        applyConfiguration.apply(this, args);
        (this as unknown as { workspace: unknown }).workspace = {};
      },
    );
    tree.write(SOURCE, OLD_UNION);

    const result = await migration(tree);

    expect(read(tree, SOURCE)).toBe(OLD_UNION);
    expect(result.nextSteps).toHaveLength(1);
    expect(result.nextSteps?.[0]).toContain('could not check');
    expect(result.nextSteps?.[0]).toContain('biome format --write');
  });

  it('should leave a workspace without a biome config alone', async () => {
    tree.delete('biome.json');
    tree.write(SOURCE, OLD_UNION);

    const result = await migration(tree);

    expect(read(tree, SOURCE)).toBe(OLD_UNION);
    expect(result.nextSteps).toEqual([]);
  });

  describe('Biome version guard', () => {
    /** Runs the migration on an old union and expects it to skip. */
    const expectSkipped = async () => {
      tree.write(SOURCE, OLD_UNION);

      const result = await migration(tree);

      expect(read(tree, SOURCE)).toBe(OLD_UNION);
      expect(result.nextSteps).toHaveLength(1);
      expect(result.nextSteps?.[0]).toContain('Biome 2.6.11');
      expect(result.nextSteps?.[0]).toContain('biome format --write');
    };

    it('should format when the version sync moves a Biome 2.6.10 pin to the vended version', async () => {
      givenSyncOwnsBiome(tree);
      givenRootBiome(tree, BIOME_2_6_10);
      tree.write(SOURCE, OLD_UNION);

      const result = await migration(tree);

      expect(read(tree, SOURCE)).toBe(NEW_UNION);
      expect(result.nextSteps).toEqual([]);

      // The sync runs after this migration in `nx migrate`.
      await syncVendedVersions(tree);
      expect(
        JSON.parse(read(tree, 'package.json')).devDependencies[BIOME],
      ).toBe(VENDED_BIOME);
    });

    it('should skip when Biome 2.6.10 stays because the version sync does not own it', async () => {
      givenRootBiome(tree, BIOME_2_6_10);

      await expectSkipped();
    });

    it('should skip when a range the version sync leaves alone allows Biome 2.6.10', async () => {
      givenSyncOwnsBiome(tree);
      givenRootBiome(tree, `^${BIOME_2_6_10}`);

      await expectSkipped();
    });

    it('should skip when Biome is not declared', async () => {
      updateJson(tree, 'package.json', (json) => {
        delete json.devDependencies[BIOME];
        return json;
      });
      givenSyncOwnsBiome(tree);

      await expectSkipped();
    });

    it('should not warn when there is no multi-line union', async () => {
      givenRootBiome(tree, BIOME_2_6_10);

      const result = await migration(tree);

      expect(result.nextSteps).toEqual([]);
    });
  });
});
