/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { markImageBuildsSerial } from './serial-container-builds';

/** A `ts#container` project: image build leaf plus the aggregate `docker`. */
const CONTAINER_PROJECT = {
  name: '@test/ts-container',
  targets: {
    build: { dependsOn: ['bundle', 'docker'] },
    bundle: { executor: 'nx:run-commands', options: { command: 'rolldown' } },
    'container-docker': {
      executor: 'nx:run-commands',
      dependsOn: ['bundle'],
      cache: false,
      options: {
        commands: ['finch build --platform linux/arm64 -t img:latest dist'],
        parallel: false,
      },
    },
    'container-trivy': {
      executor: 'nx:run-commands',
      dependsOn: ['container-docker'],
      options: {
        commands: [
          'finch save -o image-0.tar img:latest',
          'finch run --rm -v "./trivy":/scan public.ecr.aws/aquasecurity/trivy:0.72.0 image --input /scan/image-0.tar',
        ],
      },
    },
    docker: { dependsOn: ['container-docker'] },
  },
};

/** A `ts#rdb` project: the image is built by the `docker` target itself. */
const RDB_PROJECT = {
  name: '@test/postgres-db',
  targets: {
    docker: {
      cache: false,
      executor: 'nx:run-commands',
      options: { command: 'finch build --platform linux/arm64 -t mig:latest' },
      dependsOn: ['bundle'],
    },
  },
};

const writeProject = (
  workspaceRoot: string,
  projectDir: string,
  project: unknown,
): string => {
  const path = join(workspaceRoot, projectDir, 'project.json');
  mkdirSync(join(workspaceRoot, projectDir), { recursive: true });
  writeFileSync(path, `${JSON.stringify(project, null, 2)}\n`);
  return path;
};

const readProject = (path: string) =>
  JSON.parse(readFileSync(path, 'utf-8')) as {
    targets: Record<string, { parallelism?: boolean }>;
  };

const workspace = (): string =>
  mkdtempSync(join(tmpdir(), 'serial-container-builds-'));

describe('markImageBuildsSerial', () => {
  it('should mark the image build target of each container project', () => {
    const root = workspace();
    const container = writeProject(root, 'packages/ts-container', {
      ...CONTAINER_PROJECT,
    });
    const rdb = writeProject(root, 'packages/postgres-db', { ...RDB_PROJECT });

    const { targets, changedFiles } = markImageBuildsSerial(root);

    expect(targets.sort()).toEqual([
      '@test/postgres-db:docker',
      '@test/ts-container:container-docker',
    ]);
    expect(changedFiles.sort()).toEqual([container, rdb].sort());
    expect(readProject(container).targets['container-docker'].parallelism).toBe(
      false,
    );
    expect(readProject(rdb).targets.docker.parallelism).toBe(false);
  });

  it('should leave every other target alone', () => {
    const root = workspace();
    const container = writeProject(root, 'packages/ts-container', {
      ...CONTAINER_PROJECT,
    });

    markImageBuildsSerial(root);

    const { targets } = readProject(container);
    // The aggregate `docker` target has no executor — it runs nothing, so
    // holding the whole task pool for it would only stall the build.
    expect(targets.docker.parallelism).toBeUndefined();
    expect(targets['container-trivy'].parallelism).toBeUndefined();
    expect(targets.bundle.parallelism).toBeUndefined();
    expect(targets.build.parallelism).toBeUndefined();
  });

  it('should preserve the rest of the target configuration', () => {
    const root = workspace();
    const container = writeProject(root, 'packages/ts-container', {
      ...CONTAINER_PROJECT,
    });

    markImageBuildsSerial(root);

    expect(readProject(container).targets['container-docker']).toEqual({
      ...CONTAINER_PROJECT.targets['container-docker'],
      parallelism: false,
    });
  });

  it('should ignore project.json files outside the workspace sources', () => {
    const root = workspace();
    writeProject(root, 'packages/postgres-db', { ...RDB_PROJECT });
    const vendored = writeProject(root, 'node_modules/@vendor/thing', {
      ...RDB_PROJECT,
      name: '@vendor/thing',
    });
    const built = writeProject(root, 'dist/packages/postgres-db', {
      ...RDB_PROJECT,
      name: '@test/postgres-db-dist',
    });
    const before = [vendored, built].map((p) => readFileSync(p, 'utf-8'));

    markImageBuildsSerial(root);

    expect([vendored, built].map((p) => readFileSync(p, 'utf-8'))).toEqual(
      before,
    );
  });

  it('should be idempotent', () => {
    const root = workspace();
    const rdb = writeProject(root, 'packages/postgres-db', { ...RDB_PROJECT });

    markImageBuildsSerial(root);
    const afterFirst = readFileSync(rdb, 'utf-8');
    const { targets, changedFiles } = markImageBuildsSerial(root);

    expect(targets).toEqual(['@test/postgres-db:docker']);
    expect(changedFiles).toEqual([]);
    expect(readFileSync(rdb, 'utf-8')).toEqual(afterFirst);
  });

  it('should fail when the workspace has no image build target', () => {
    const root = workspace();
    writeProject(root, 'packages/lib', {
      name: '@test/lib',
      targets: { build: { executor: '@nx/js:tsc' } },
    });

    expect(() => markImageBuildsSerial(root)).toThrow(
      /no image build targets/i,
    );
  });

  it('should fail when an image is built under an unmatched target name', () => {
    const root = workspace();
    writeProject(root, 'packages/postgres-db', { ...RDB_PROJECT });
    writeProject(root, 'packages/renamed', {
      name: '@test/renamed',
      targets: {
        image: {
          executor: 'nx:run-commands',
          options: { command: 'finch build --platform linux/arm64 -t x dist' },
        },
      },
    });

    expect(() => markImageBuildsSerial(root)).toThrow(/@test\/renamed:image/);
  });

  it('should not mistake an image scan for an image build', () => {
    const root = workspace();
    writeProject(root, 'packages/ts-container', { ...CONTAINER_PROJECT });

    expect(() => markImageBuildsSerial(root)).not.toThrow();
  });
});
