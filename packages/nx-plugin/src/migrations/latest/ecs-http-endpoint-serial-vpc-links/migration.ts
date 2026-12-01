/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  joinPathFragments,
  type MigrationReturnObject,
  type Tree,
} from '@nx/devkit';
import {
  GRIT_INSERT_PLACEHOLDER,
  insertViaGritQL,
  matchGritQL,
} from '../../../utils/ast.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import {
  PACKAGES_DIR,
  SHARED_CONSTRUCTS_DIR,
} from '../../../utils/shared-constructs-constants.js';

/**
 * The shared `EcsHttpEndpoint` construct, vended for every `http-ecs` API,
 * now makes its API Gateway VPC link depend on the VPC links of the endpoints
 * defined before it in the same stack. API Gateway fails a VPC link deletion
 * that overlaps another VPC link operation, so without the ordering a stack
 * holding two `http-ecs` APIs can fail to delete. The file is written
 * `KeepExisting`, so an upgraded workspace keeps the unordered construct even
 * when it adds its second `http-ecs` API, which is the case that triggers the
 * failure.
 *
 * This inserts the ordering loop after the `this.vpcLink = new VpcLink(...)`
 * assignment, through GritQL, so an unrelated change the user made elsewhere in
 * the file is kept. Logical IDs and resource properties do not change: the
 * VPC links only gain `DependsOn` entries naming each other.
 *
 * Guardrails:
 * - Pattern-match before writing. The file must still import `Stack` from
 *   `aws-cdk-lib` and assign `this.vpcLink = new VpcLink(this, 'VpcLink', ...)`
 *   inside the `EcsHttpEndpoint` class, as v1.10.0 and v1.11.0 vended it. A
 *   file that does not is left alone and reported through `nextSteps`.
 * - Idempotent. A file that already calls `this.vpcLink.node.addDependency`
 *   is skipped before anything is matched, so a second run writes nothing.
 * - A file that matches the shipped shape comes out byte-identical to a
 *   freshly generated one. A file the user edited elsewhere keeps the edit,
 *   so it is not byte-identical, by design.
 */

/** Where `addEcsHttpEndpointConstruct` vends the construct. */
export const ECS_HTTP_ENDPOINT = joinPathFragments(
  PACKAGES_DIR,
  SHARED_CONSTRUCTS_DIR,
  'src',
  'core',
  'api',
  'ecs-http-endpoint.ts',
);

/** Present once the ordering is in, whether added here or by hand. */
const ALREADY_ORDERED = 'this.vpcLink.node.addDependency(';

/** The VPC link assignment statement the generator writes. */
const VPC_LINK_STATEMENT =
  "`this.vpcLink = new VpcLink(this, 'VpcLink', $props);` as $assign";

/** Limits the assignment to the vended class. */
const IN_VENDED_CLASS =
  '$assign <: within `class EcsHttpEndpoint extends Construct { $_ }`';

/** What the ordering loop needs to find in the file before it is written. */
const REQUIRED_SHAPES = [
  `${VPC_LINK_STATEMENT} where { ${IN_VENDED_CLASS} }`,
  "`import { $imports } from 'aws-cdk-lib'` where { $imports <: contains `Stack` }",
];

/** The loop the generator writes after the assignment. */
const ORDERING_LOOP = `// API Gateway fails a VPC link deletion that overlaps another VPC link
    // operation, so each link waits on the links defined before it in the same
    // stack.
    for (const other of Stack.of(this).node.findAll()) {
      if (
        other instanceof EcsHttpEndpoint &&
        other !== this &&
        Stack.of(other) === Stack.of(this)
      ) {
        this.vpcLink.node.addDependency(other.vpcLink);
      }
    }`;

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];

  if (!tree.exists(ECS_HTTP_ENDPOINT)) {
    return { nextSteps };
  }
  const content = tree.read(ECS_HTTP_ENDPOINT, 'utf-8') ?? '';
  if (content.includes(ALREADY_ORDERED)) {
    return { nextSteps };
  }

  const shapeChecks = await Promise.all(
    REQUIRED_SHAPES.map((shape) => matchGritQL(tree, ECS_HTTP_ENDPOINT, shape)),
  );
  if (shapeChecks.includes(false)) {
    nextSteps.push(
      `${ECS_HTTP_ENDPOINT} does not match the EcsHttpEndpoint construct this plugin vended, so it was left alone. A stack holding two or more http-ecs APIs can fail to delete until each VPC link depends on the ones defined before it: after \`this.vpcLink\` is assigned, add\n\n${ORDERING_LOOP}\n\nand import \`Stack\` from 'aws-cdk-lib'.`,
    );
    return { nextSteps };
  }

  await insertViaGritQL(
    tree,
    ECS_HTTP_ENDPOINT,
    `${VPC_LINK_STATEMENT} where { ${IN_VENDED_CLASS}, $assign => \`this.vpcLink = new VpcLink(this, 'VpcLink', $props);\n    ${GRIT_INSERT_PLACEHOLDER}\` }`,
    ORDERING_LOOP,
  );

  await formatFilesInSubtree(tree);

  return { nextSteps };
}
