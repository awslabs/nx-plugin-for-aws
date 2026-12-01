/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { join } from 'node:path';
import { generateFiles, joinPathFragments, type Tree } from '@nx/devkit';
import { beforeEach, describe, expect, it } from 'vitest';
import { addEcsHttpEndpointConstruct } from '../../../utils/api-constructs/api-constructs.js';
import { declareDependencies } from '../../../utils/declared-dependencies.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import { esmVars } from '../../../utils/module-format.js';
import { sharedConstructsGenerator } from '../../../utils/shared-constructs.js';
import {
  PACKAGES_DIR,
  SHARED_CONSTRUCTS_DEPENDENCIES,
  SHARED_CONSTRUCTS_DIR,
} from '../../../utils/shared-constructs-constants.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import migration, { ECS_HTTP_ENDPOINT } from './migration.js';

const CORE_API = joinPathFragments(
  PACKAGES_DIR,
  SHARED_CONSTRUCTS_DIR,
  'src',
  'core',
  'api',
);

const read = (tree: Tree, path: string): string =>
  tree.read(path, 'utf-8') ?? '';

const withSharedConstructs = async (tree: Tree): Promise<void> => {
  await sharedConstructsGenerator(
    tree,
    { iac: 'cdk' },
    declareDependencies()({ ts: [...SHARED_CONSTRUCTS_DEPENDENCIES] }),
  );
};

describe('ecs-http-endpoint-serial-vpc-links migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
  });

  /**
   * A workspace holding the construct v1.11.0 vended (unchanged since
   * v1.10.0), rendered and formatted the way the generator left it, so the
   * migration is matched against the file a workspace holds rather than the
   * raw template.
   */
  const givenShippedConstruct = async (): Promise<void> => {
    await withSharedConstructs(tree);
    generateFiles(
      tree,
      join(import.meta.dirname, 'files', 'v1.11.0'),
      CORE_API,
      esmVars(tree),
    );
    await formatFilesInSubtree(tree);
  };

  /** The construct a workspace generated today holds. */
  const generatedConstruct = async (): Promise<string> => {
    const fresh = createTreeUsingTsSolutionSetup();
    await withSharedConstructs(fresh);
    addEcsHttpEndpointConstruct(fresh);
    await formatFilesInSubtree(fresh);
    return read(fresh, ECS_HTTP_ENDPOINT);
  };

  it('should order the VPC links of the shipped construct', async () => {
    await givenShippedConstruct();
    expect(read(tree, ECS_HTTP_ENDPOINT)).not.toContain('addDependency');

    const { nextSteps } = await migration(tree);

    const migrated = read(tree, ECS_HTTP_ENDPOINT);
    expect(migrated).toContain(
      'this.vpcLink.node.addDependency(other.vpcLink);',
    );
    // Right after the assignment, before the access log bucket.
    expect(migrated.indexOf('addDependency')).toBeGreaterThan(
      migrated.indexOf("this.vpcLink = new VpcLink(this, 'VpcLink'"),
    );
    expect(migrated.indexOf('addDependency')).toBeLessThan(
      migrated.indexOf("new Bucket(this, 'AccessLogsBucket'"),
    );
    expect(nextSteps).toEqual([]);
  });

  // The migration's contract: an upgraded workspace ends up with the file a
  // freshly generated one gets, byte for byte.
  it('should converge on what the generator writes today', async () => {
    await givenShippedConstruct();
    await migration(tree);

    expect(read(tree, ECS_HTTP_ENDPOINT)).toEqual(await generatedConstruct());
  });

  it('should be idempotent', async () => {
    await givenShippedConstruct();
    await migration(tree);
    const once = read(tree, ECS_HTTP_ENDPOINT);

    const { nextSteps } = await migration(tree);

    expect(read(tree, ECS_HTTP_ENDPOINT)).toEqual(once);
    expect(nextSteps).toEqual([]);
  });

  it('should leave a freshly generated construct alone', async () => {
    await withSharedConstructs(tree);
    addEcsHttpEndpointConstruct(tree);
    await formatFilesInSubtree(tree);
    const before = read(tree, ECS_HTTP_ENDPOINT);

    const { nextSteps } = await migration(tree);

    expect(read(tree, ECS_HTTP_ENDPOINT)).toEqual(before);
    expect(nextSteps).toEqual([]);
  });

  it('should report and leave alone a construct whose VPC link was changed', async () => {
    await givenShippedConstruct();
    const edited = read(tree, ECS_HTTP_ENDPOINT).replace(
      "new VpcLink(this, 'VpcLink',",
      "new VpcLink(this, 'Link',",
    );
    expect(edited).toContain("new VpcLink(this, 'Link',");
    tree.write(ECS_HTTP_ENDPOINT, edited);

    const { nextSteps } = await migration(tree);

    expect(read(tree, ECS_HTTP_ENDPOINT)).toEqual(edited);
    expect(nextSteps).toHaveLength(1);
    expect(nextSteps[0]).toContain(ECS_HTTP_ENDPOINT);
    expect(nextSteps[0]).toContain(
      'this.vpcLink.node.addDependency(other.vpcLink);',
    );
  });

  it('should report and leave alone a construct that no longer imports Stack', async () => {
    await givenShippedConstruct();
    const shipped = read(tree, ECS_HTTP_ENDPOINT);
    const edited = shipped.replace(
      /import \{([^}]*)\bStack,?([^}]*)\} from 'aws-cdk-lib';/,
      "import {$1$2} from 'aws-cdk-lib';",
    );
    expect(edited).not.toEqual(shipped);
    tree.write(ECS_HTTP_ENDPOINT, edited);

    const { nextSteps } = await migration(tree);

    expect(read(tree, ECS_HTTP_ENDPOINT)).toEqual(edited);
    expect(nextSteps).toHaveLength(1);
    expect(nextSteps[0]).toContain(ECS_HTTP_ENDPOINT);
  });

  it('should do nothing in a workspace without the construct', async () => {
    await withSharedConstructs(tree);

    const { nextSteps } = await migration(tree);

    expect(tree.exists(ECS_HTTP_ENDPOINT)).toBe(false);
    expect(nextSteps).toEqual([]);
  });
});
