/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { join } from 'node:path';
import {
  generateFiles,
  joinPathFragments,
  type Tree,
  updateJson,
} from '@nx/devkit';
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

/** The lookup only the shared construct has. */
const SHARED_LOOKUP = 'other.vpc.vpcId === props.vpc.vpcId';

const read = (tree: Tree, path: string): string =>
  tree.read(path, 'utf-8') ?? '';

const withSharedConstructs = async (tree: Tree): Promise<void> => {
  await sharedConstructsGenerator(
    tree,
    { iac: 'cdk' },
    declareDependencies()({ ts: [...SHARED_CONSTRUCTS_DEPENDENCIES] }),
  );
};

describe('ecs-http-endpoint-shared-vpc-link migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
  });

  /**
   * A workspace holding the construct v1.11.0 vended (unchanged since
   * v1.10.0), rendered and formatted the way the generator left it, so the
   * anchors are matched against the file a workspace holds rather than the raw
   * template.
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
  const generatedConstruct = async (
    prepare: (target: Tree) => void = () => undefined,
  ): Promise<string> => {
    const fresh = createTreeUsingTsSolutionSetup();
    prepare(fresh);
    await withSharedConstructs(fresh);
    addEcsHttpEndpointConstruct(fresh);
    await formatFilesInSubtree(fresh);
    return read(fresh, ECS_HTTP_ENDPOINT);
  };

  it('should share one VPC link per VPC across the stack', async () => {
    await givenShippedConstruct();
    const shipped = read(tree, ECS_HTTP_ENDPOINT);
    expect(shipped).not.toContain(SHARED_LOOKUP);
    expect(shipped).toContain(
      "new SecurityGroup(\n      this,\n      'VpcLinkSecurityGroup',",
    );

    const { nextSteps } = await migration(tree);

    const migrated = read(tree, ECS_HTTP_ENDPOINT);
    // The link and its security group now come from the endpoint that built
    // them, and are created only when no endpoint has.
    expect(migrated).toContain(SHARED_LOOKUP);
    expect(migrated).toContain('owner?.vpcLinkSecurityGroup ??');
    expect(migrated).toContain('owner?.vpcLink ??');
    expect(migrated).toContain('private readonly vpc: IVpc;');
    expect(migrated).toContain(
      'private readonly vpcLinkSecurityGroup: SecurityGroup;',
    );
    expect(migrated).toContain('this.vpc = props.vpc;');
    // The lookup has to run before the group it may replace.
    expect(migrated.indexOf('const owner = Stack.of(this)')).toBeLessThan(
      migrated.indexOf('owner?.vpcLinkSecurityGroup ??'),
    );
    // The doc comments say what is shared.
    expect(migrated).toContain(
      ' * The VPC link and its security group are shared by every endpoint in the',
    );
    expect(migrated).toContain(
      "   * API Gateway's path into the VPC, shared across the stack. It is the first",
    );
    expect(migrated).toContain(
      '   * sits in the subnets given to the first endpoint built for this VPC.',
    );
    // The dead egress call goes, and with it the only use of `Port`.
    expect(shipped).toContain('vpcLinkSecurityGroup.connections.allowTo(');
    expect(shipped).toContain('  Port,\n');
    expect(migrated).not.toContain('connections.allowTo(');
    expect(migrated).not.toContain('Port.tcp(');
    expect(migrated).not.toContain('  Port,\n');
    expect(migrated).toContain(
      "// `allowDefaultPortFrom` writes both rules: the load balancer's ingress",
    );
    expect(nextSteps).toEqual([]);
  });

  // The migration's contract: an upgraded workspace ends up with the file a
  // freshly generated one gets, byte for byte. A CommonJS workspace vends the
  // same construct but for its extensionless relative import, so it converges
  // too.
  describe.each<['esm' | 'cjs']>([['esm'], ['cjs']])(
    'in a %s workspace',
    (format) => {
      it('should converge on what the generator writes today', async () => {
        const asCjs = (target: Tree) => {
          if (format === 'cjs') {
            updateJson(target, 'package.json', (pkg) => ({
              ...pkg,
              type: 'commonjs',
            }));
          }
        };
        asCjs(tree);
        await givenShippedConstruct();
        expect(read(tree, ECS_HTTP_ENDPOINT)).toContain(
          format === 'cjs' ? "from '../checkov'" : "from '../checkov.js'",
        );

        await migration(tree);

        expect(read(tree, ECS_HTTP_ENDPOINT)).toEqual(
          await generatedConstruct(asCjs),
        );
      });
    },
  );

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

  describe.each<[string, (shipped: string) => string]>([
    [
      'whose VPC link was renamed',
      (shipped) =>
        shipped.replace(
          "new VpcLink(this, 'VpcLink',",
          "new VpcLink(this, 'Link',",
        ),
    ],
    [
      'whose link security group props were changed',
      (shipped) =>
        shipped.replace('allowAllOutbound: false', 'allowAllOutbound: true'),
    ],
    [
      "whose VPC link's subnets were changed",
      (shipped) =>
        shipped.replace('subnets: vpcSubnets', 'subnets: props.vpcSubnets'),
    ],
    [
      'whose class doc was reworded',
      (shipped) =>
        shipped.replace(
          ' * Exactly two connections are allowed',
          ' * Only two connections are allowed',
        ),
    ],
    [
      'that no longer imports Stack',
      (shipped) =>
        shipped.replace(
          /import \{([^}]*)\bStack,?([^}]*)\} from 'aws-cdk-lib';/,
          "import {$1$2} from 'aws-cdk-lib';",
        ),
    ],
    [
      'whose class was renamed',
      (shipped) =>
        shipped.replace(
          'export class EcsHttpEndpoint extends Construct',
          'export class EcsHttpEndpointV2 extends Construct',
        ),
    ],
  ])('a construct %s', (_name, edit) => {
    it('should be reported and left exactly as it was', async () => {
      await givenShippedConstruct();
      const edited = edit(read(tree, ECS_HTTP_ENDPOINT));
      expect(edited).not.toEqual(read(tree, ECS_HTTP_ENDPOINT));
      tree.write(ECS_HTTP_ENDPOINT, edited);

      const { nextSteps } = await migration(tree);

      // Migrated whole or not at all: no half-applied edit is left behind.
      expect(read(tree, ECS_HTTP_ENDPOINT)).toEqual(edited);
      expect(nextSteps).toHaveLength(1);
      expect(nextSteps[0]).toContain(ECS_HTTP_ENDPOINT);
      expect(nextSteps[0]).toContain('Stack.of(this).node.findAll()');
    });
  });

  it('should do nothing in a workspace without the construct', async () => {
    await withSharedConstructs(tree);

    const { nextSteps } = await migration(tree);

    expect(tree.exists(ECS_HTTP_ENDPOINT)).toBe(false);
    expect(nextSteps).toEqual([]);
  });
});
