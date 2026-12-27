/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { coerce, gte, major, minVersion } from 'semver';
import { describe, expect, it } from 'vitest';
import ExactDependencySources from '../../exact-dependency-sources.json' with {
  type: 'json',
};
import PluginPackageJson from '../../package.json' with { type: 'json' };
import {
  type DeclaredTs,
  declareDependencies,
} from './declared-dependencies.js';
import type { ExactDependencySources as ExactDependencySourcesType } from './version-lockstep/exact-dependency.js';
import {
  EXACT_DEPENDENCY_PINS,
  type ITsDepVersion,
  LOCKSTEP_GROUPS,
  NX_PACKAGES,
  NX_VERSION,
  PY_VERSIONS,
  TS_VERSIONS,
  withVersions,
} from './versions.js';

const declaration = declareDependencies()({
  ts: [
    { name: 'zod' },
    { name: 'aws-cdk-lib' },
    { name: 'constructs' },
    { name: '@trpc/client' },
    { name: '@tanstack/react-query' },
    { name: '@tanstack/react-query-devtools' },
    { name: '@cloudscape-design/components' },
    { name: '@cloudscape-design/board-components' },
  ],
});
type SpecTsDep = DeclaredTs<typeof declaration>;

const require = createRequire(import.meta.url);
/** The vitest ranges `@nx/vitest`'s generators write into a new workspace. */
const nxVitest = require(
  join(
    dirname(require.resolve('@nx/vitest/package.json')),
    'dist/src/utils/versions.js',
  ),
) as { vitestVersion: string; vitestCoverageV8Version: string };

describe('versions utils', () => {
  describe('withVersions', () => {
    it('should return empty object for empty dependencies array', () => {
      expect(withVersions(declaration, [])).toEqual({});
    });
    it('should map single dependency to its version', () => {
      const deps: SpecTsDep[] = ['zod'];
      expect(withVersions(declaration, deps)).toEqual({
        zod: TS_VERSIONS['zod'],
      });
    });
    it('should map multiple dependencies to their versions', () => {
      const deps: SpecTsDep[] = ['aws-cdk-lib', 'constructs', 'zod'];
      const expected = {
        'aws-cdk-lib': TS_VERSIONS['aws-cdk-lib'],
        constructs: TS_VERSIONS['constructs'],
        zod: TS_VERSIONS['zod'],
      };
      expect(withVersions(declaration, deps)).toEqual(expected);
    });
    it('should handle aws dependencies correctly', () => {
      const deps: SpecTsDep[] = [
        '@trpc/client',
        '@tanstack/react-query',
        '@tanstack/react-query-devtools',
      ];
      const expected = {
        '@trpc/client': TS_VERSIONS['@trpc/client'],
        '@tanstack/react-query': TS_VERSIONS['@tanstack/react-query'],
        '@tanstack/react-query-devtools':
          TS_VERSIONS['@tanstack/react-query-devtools'],
      };
      expect(withVersions(declaration, deps)).toEqual(expected);
    });
    it('should handle cloudscape dependencies correctly', () => {
      const deps: SpecTsDep[] = [
        '@cloudscape-design/components',
        '@cloudscape-design/board-components',
      ];
      const expected = {
        '@cloudscape-design/components':
          TS_VERSIONS['@cloudscape-design/components'],
        '@cloudscape-design/board-components':
          TS_VERSIONS['@cloudscape-design/board-components'],
      };
      expect(withVersions(declaration, deps)).toEqual(expected);
    });
    it('should preserve version strings exactly as defined', () => {
      const deps: SpecTsDep[] = ['aws-cdk-lib'];
      const result = withVersions(declaration, deps);
      expect(result['aws-cdk-lib']).toBe(TS_VERSIONS['aws-cdk-lib']);
      expect(result['aws-cdk-lib']).toMatch(/^\d+\.\d+\.\d+$/); // Should be exact version
    });
  });

  describe('nx versions', () => {
    it('should keep every nx package on the same version', () => {
      // A workspace nx even a patch apart from the plugin's `@nx/*` packages
      // hoists a second nested nx, and the two deadlock `nx sync`.
      for (const nxPackage of NX_PACKAGES) {
        expect(TS_VERSIONS[nxPackage]).toBe(NX_VERSION);
      }
    });

    it('should match the version of the nx packages the plugin depends on', () => {
      // The plugin's own `@nx/*` dependencies are what its generators run
      // against, so a workspace pinned from TS_VERSIONS must agree with them.
      for (const [name, version] of Object.entries<string>({
        ...PluginPackageJson.dependencies,
      })) {
        if (NX_PACKAGES.includes(name as (typeof NX_PACKAGES)[number])) {
          expect(version).toBe(NX_VERSION);
        }
      }
    });
  });

  describe('vitest versions', () => {
    // A vended pin on an older major than the range @nx/vitest writes is
    // dropped from the catalog, leaving the workspace on two vitest majors.
    // Compare major and floor rather than `satisfies` so a later minor bump of
    // the vended pin does not fail this.
    it.each([
      ['vitest', nxVitest.vitestVersion],
      ['@vitest/coverage-v8', nxVitest.vitestCoverageV8Version],
    ] as const)(
      'pins %s on the major @nx/vitest writes (%s)',
      (name, range) => {
        const floor = minVersion(range)?.version;
        expect(floor, `${range} has no minimum version`).toBeDefined();
        const pinned = TS_VERSIONS[name];
        expect(major(pinned)).toBe(major(floor ?? '0.0.0'));
        expect(gte(pinned, floor ?? '0.0.0')).toBe(true);
      },
    );

    it('holds vitest and the packages that peer it exactly in one lockstep group', () => {
      const members = ['vitest', '@vitest/coverage-v8', '@vitest/ui'];
      expect(
        LOCKSTEP_GROUPS.some((group) =>
          members.every((name) => (group as readonly string[]).includes(name)),
        ),
      ).toBe(true);
    });

    it("pins the plugin's own vitest dependency at the vended version", () => {
      // The vended ts#nx-generator spec imports `@aws/nx-plugin/sdk/utils/test`,
      // which imports vitest, so a mismatch installs a second vitest.
      expect(PluginPackageJson.dependencies.vitest).toBe(TS_VERSIONS.vitest);
    });
  });
});

describe('LOCKSTEP_GROUPS', () => {
  // A group's members are only correct at the same version, and the version
  // update holds them together. If one is bumped by hand the group has to move
  // with it, so assert they agree rather than waiting for a generated project to
  // fail to build.
  const manifest = PluginPackageJson as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const bare = (version: string) => version.replace(/^[=~^]+/, '');
  const versionOf = (name: string): string | undefined => {
    const pinned =
      (TS_VERSIONS as Record<string, string>)[name] ??
      (PY_VERSIONS as Record<string, string>)[name] ??
      manifest.dependencies?.[name] ??
      manifest.devDependencies?.[name];
    return pinned === undefined ? undefined : bare(pinned);
  };

  it.each(LOCKSTEP_GROUPS.map((group) => [group.join(', '), group] as const))(
    'pins every member of [%s] at the same version',
    (_label, group) => {
      const versions = group.map((name) => {
        const version = versionOf(name);
        expect(version, `${name} is not pinned anywhere`).toBeDefined();
        return [name, version] as const;
      });
      const [, expected] = versions[0];
      for (const [name, version] of versions) {
        expect(version, `${name} disagrees with ${group[0]}`).toBe(expected);
      }
    },
  );
});

describe('AG-UI compatibility', () => {
  // @copilotkit/react-core 1.76.0 is the first release that depends on @ag-ui 1.x,
  // at an exact version. @ag-ui/aws-strands 1.0.0 is the first release that
  // imports its validators from @ag-ui/core/schemas, the only entry that exports
  // them in @ag-ui/core 1.x.
  const versionOf = (name: ITsDepVersion): string =>
    coerce(TS_VERSIONS[name])?.version ?? TS_VERSIONS[name];

  it('vends the AG-UI 1.x line to the website and the TypeScript AG-UI agent', () => {
    expect(gte(versionOf('@copilotkit/react-core'), '1.76.0')).toBe(true);
    for (const name of [
      '@ag-ui/client',
      '@ag-ui/core',
      '@ag-ui/encoder',
      '@ag-ui/aws-strands',
    ] as const) {
      expect(major(versionOf(name)), name).toBeGreaterThanOrEqual(1);
    }
  });

  it('pins @ag-ui at exactly the versions the vended CopilotKit depends on', () => {
    // A different pin installs a second @ag-ui/client and fails every
    // generated website with TS2322.
    for (const { source, followers } of EXACT_DEPENDENCY_PINS) {
      const record = (ExactDependencySources as ExactDependencySourcesType)[
        source
      ];
      expect(
        record,
        `${source} is not recorded in exact-dependency-sources.json`,
      ).toBeDefined();
      expect(
        TS_VERSIONS[source],
        `exact-dependency-sources.json records what ${source} ${record.version} depends on, and scripts/update-versions.ts rewrites it with the pin`,
      ).toBe(record.version);
      for (const name of followers) {
        expect(TS_VERSIONS[name], name).toBe(record.dependencies[name]);
      }
    }
    expect(TS_VERSIONS['@ag-ui/encoder']).toBe(TS_VERSIONS['@ag-ui/core']);
  });

  it('records the dependencies of exactly the rule sources', () => {
    expect(Object.keys(ExactDependencySources).sort()).toEqual(
      EXACT_DEPENDENCY_PINS.map(({ source }) => source).sort(),
    );
  });

  it('has the version update keep @ag-ui on the exact versions CopilotKit depends on', () => {
    expect(EXACT_DEPENDENCY_PINS).toContainEqual(
      expect.objectContaining({
        source: '@copilotkit/react-core',
        followers: ['@ag-ui/client', '@ag-ui/core'],
      }),
    );
    for (const { source, followers, peers } of EXACT_DEPENDENCY_PINS) {
      for (const name of [source, ...followers, ...peers]) {
        expect(TS_VERSIONS[name], `${name} is not a vended pin`).toBeDefined();
      }
    }
  });
});

describe('TanStack Query compatibility', () => {
  it('has the version update keep @tanstack/query-core on the exact version react-query depends on', () => {
    // @orpc/tanstack-query only peers @tanstack/query-core, so a pin that
    // differs from the one @tanstack/react-query depends on installs a second
    // copy, which the generated website's own npm install then prunes.
    expect(EXACT_DEPENDENCY_PINS).toContainEqual(
      expect.objectContaining({
        source: '@tanstack/react-query',
        followers: ['@tanstack/query-core'],
        peers: ['@orpc/tanstack-query'],
      }),
    );
  });
});
