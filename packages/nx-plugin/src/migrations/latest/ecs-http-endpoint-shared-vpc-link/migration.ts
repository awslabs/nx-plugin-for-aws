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
  applyGritQL,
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
 * The shared `EcsHttpEndpoint` construct gave every `http-ecs` API its own API
 * Gateway VPC link. API Gateway accepts one `DeleteVpcLink` every 30 seconds
 * per account, a quota that cannot be raised, so a stack holding two of these
 * APIs failed to delete: CloudFormation deleted both links within seconds of
 * each other and the second one was throttled. Ten VPC links per account per
 * Region is also a low ceiling for a workspace with several APIs.
 *
 * Every endpoint in a stack that uses the same VPC now shares the link and the
 * link security group that the first of them creates, so a stack deletes one
 * link however many of these APIs it holds. The file is written
 * `KeepExisting`, so an upgraded workspace keeps the per-API construct even
 * when it adds the second `http-ecs` API that triggers the failure.
 *
 * The endpoint's explicit `connections.allowTo` call goes at the same time:
 * `allowDefaultPortFrom` already writes the link group's egress rule as well
 * as the listener's ingress, so the call rendered nothing and its comment said
 * otherwise. Dropping it leaves `Port` unused, so that import goes too.
 *
 * Guardrails:
 * - Every edit is anchored on the exact shape v1.10.0 and v1.11.0 vended,
 *   including the doc comments it rewrites, and the file is migrated whole or
 *   not at all: a file that fails any anchor is restored and reported through
 *   `nextSteps`.
 * - Idempotent. A file that already keys its link on the VPC id no longer
 *   matches the current-shape check, so a second run writes nothing.
 * - A file matching the shipped shape comes out byte-identical to a freshly
 *   generated one.
 *
 * On the next deploy the first API's link and link security group keep their
 * logical IDs. A second API's link and security group are removed, its
 * integration's `ConnectionId` is updated in place to the shared link, and the
 * shared group gains an egress rule to that API's load balancer.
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

/** Only the shared shape keys an endpoint's link on its VPC. */
const SHARED_SHAPE = '`other.vpc.vpcId === props.vpc.vpcId`';

/** What the edits below need the file to still declare and import. */
const REQUIRED_SHAPES = [
  '`export class EcsHttpEndpoint extends Construct { $body }`',
  "`import { $imports } from 'aws-cdk-lib'` where { $imports <: contains `Stack` }",
  "`import { $imports } from 'aws-cdk-lib/aws-ec2'` where { $imports <: contains `IVpc`, $imports <: contains `SecurityGroup` }",
];

const CLASS_DOC_HEAD = `/**
 * The path API Gateway reaches a private container service through: a VPC
 * link, an internal load balancer, and a target group holding the service's
 * tasks.
 *
 * Every API that hosts its operations on Amazon ECS uses this construct, so
 * the load balancer, the VPC link and the security-group rules between them
 * are defined in one place.
 *
 * Exactly two connections are allowed: the VPC link to the load balancer's
 * listener, and the load balancer to the tasks' container port. Neither the
 * load balancer nor the tasks are reachable from the internet, and no rule
 * names an address range.
 *`;

const CLASS_DOC_SHARING = ` * The VPC link and its security group are shared by every endpoint in the
 * stack that uses the same VPC, so that stack holds one link however many of
 * these APIs it has. A nested stack counts as its own stack and gets its own
 * link. The link belongs to the first endpoint built for the VPC, so removing
 * or reordering that API replaces the link and its security group: one create
 * and one delete on the next deploy.
 *`;

const CLASS_DOC_TAIL = ` * The load balancer writes its access logs to a bucket this construct creates,
 * so a request can be traced to the task that served it.
 */`;

const SUBNETS_DOC = `/**
   * Subnets for the load balancer and the VPC link. They must be private:
   * nothing here is reachable from the internet.
   *
   * @default { subnetType: SubnetType.PRIVATE_WITH_EGRESS }
   */`;

const SUBNETS_DOC_SHARED = `/**
   * Subnets for the load balancer and the VPC link. They must be private:
   * nothing here is reachable from the internet. The VPC link is shared, so it
   * sits in the subnets given to the first endpoint built for this VPC.
   *
   * @default { subnetType: SubnetType.PRIVATE_WITH_EGRESS }
   */`;

/** The field doc, which now says the link is the owning endpoint's child. */
const VPC_LINK_DOC = `/**
   * API Gateway's path into the VPC, shared across the stack. It is the first
   * endpoint's child, so tags and aspects scoped to a later API do not reach
   * it.
   */`;

/**
 * The fields the lookup reads off an endpoint built earlier. The anchor they
 * follow matches the field declaration without its semicolon, which ends up
 * after the last one here, so this text does not carry its own.
 */
const SHARED_FIELDS = `public readonly accessLogsBucket: Bucket;
  /** The VPC the request path runs in, whose id the shared link is keyed on. */
  private readonly vpc: IVpc;
  /** The shared link's security group, which reaches the load balancers it serves. */
  private readonly vpcLinkSecurityGroup: SecurityGroup`;

/** The endpoint that already owns this VPC's link, if the stack has one. */
const OWNER_LOOKUP = `// One VPC link per VPC in a stack: API Gateway accepts one VPC link
    // deletion every 30 seconds per account, and allows ten links per Region,
    // so an endpoint reuses the link the first endpoint for its VPC created.
    // The key is the VPC id, so two imports of one VPC also share a link.
    const owner = Stack.of(this)
      .node.findAll()
      .find(
        (other): other is EcsHttpEndpoint =>
          other instanceof EcsHttpEndpoint &&
          other !== this &&
          Stack.of(other) === Stack.of(this) &&
          other.vpc.vpcId === props.vpc.vpcId,
      );
    // Named so each load balancer's only inbound rule can reference it.`;

const SHARED_SECURITY_GROUP = `const vpcLinkSecurityGroup =
      owner?.vpcLinkSecurityGroup ??
      new SecurityGroup(this, 'VpcLinkSecurityGroup', {
        vpc: props.vpc,
        description:
          'API Gateway VPC link. Reaches the internal load balancer only.',
        // The listeners it serves are the only things the VPC link talks to,
        // so each endpoint's listener adds the one egress rule it needs.
        allowAllOutbound: false,
      });
    this.vpcLinkSecurityGroup = vpcLinkSecurityGroup;`;

const SHARED_VPC_LINK = `this.vpcLink =
      owner?.vpcLink ??
      new VpcLink(this, 'VpcLink', {
        vpc: props.vpc,
        subnets: vpcSubnets,
        securityGroups: [vpcLinkSecurityGroup],
      });`;

/**
 * What the comment above the dropped egress call becomes, one line per
 * comment node. `allowDefaultPortFrom` adds the listener's ingress and then
 * the peer group's matching egress, so the explicit call rendered nothing.
 */
const EGRESS_COMMENT_HEAD =
  "// `allowDefaultPortFrom` writes both rules: the load balancer's ingress";
const EGRESS_COMMENT_MIDDLE =
  "// from the link's security group, and that group's matching egress to the";
const EGRESS_COMMENT_TAIL = '// load balancer. One rule each per endpoint.';

/**
 * Each entry rewrites one node of the shipped construct. `text` goes through
 * the insert placeholder so quotes and `$` in it never reach GritQL.
 */
const EDITS: { readonly rewrite: string; readonly text?: string }[] = [
  // `Port` was only used by the explicit egress call dropped below.
  {
    rewrite:
      "`import { IVpc, Port, SecurityGroup, SubnetSelection, SubnetType } from 'aws-cdk-lib/aws-ec2'` => `import { IVpc, SecurityGroup, SubnetSelection, SubnetType } from 'aws-cdk-lib/aws-ec2';`",
  },
  // The class doc gains the paragraph saying what is shared.
  {
    rewrite: `\`${CLASS_DOC_HEAD}\n${CLASS_DOC_TAIL}\` => \`${GRIT_INSERT_PLACEHOLDER}\``,
    text: `${CLASS_DOC_HEAD}\n${CLASS_DOC_SHARING}\n${CLASS_DOC_TAIL}`,
  },
  // The subnets prop says which endpoint's subnets the shared link uses.
  {
    rewrite: `\`${SUBNETS_DOC}\` => \`${GRIT_INSERT_PLACEHOLDER}\``,
    text: SUBNETS_DOC_SHARED,
  },
  {
    rewrite: `\`/** API Gateway's path into the VPC. */\` => \`${GRIT_INSERT_PLACEHOLDER}\``,
    text: VPC_LINK_DOC,
  },
  // The two fields the lookup reads, after the last public one.
  {
    rewrite: `\`public readonly accessLogsBucket: Bucket\` => \`${GRIT_INSERT_PLACEHOLDER}\``,
    text: SHARED_FIELDS,
  },
  {
    rewrite: `\`super(scope, id);\` => \`super(scope, id);\n    ${GRIT_INSERT_PLACEHOLDER}\``,
    text: 'this.vpc = props.vpc;',
  },
  // The comment above the security group becomes the lookup and its own
  // comment, so the lookup lands before the group it may replace.
  {
    rewrite: `\`// Named so the load balancer's only inbound rule can reference it.\` => \`${GRIT_INSERT_PLACEHOLDER}\``,
    text: OWNER_LOOKUP,
  },
  {
    rewrite: `\`const vpcLinkSecurityGroup = new SecurityGroup(this, 'VpcLinkSecurityGroup', { vpc: props.vpc, description: 'API Gateway VPC link. Reaches the internal load balancer only.', allowAllOutbound: false });\` => \`${GRIT_INSERT_PLACEHOLDER}\``,
    text: SHARED_SECURITY_GROUP,
  },
  {
    rewrite: `\`this.vpcLink = new VpcLink(this, 'VpcLink', { vpc: props.vpc, subnets: vpcSubnets, securityGroups: [vpcLinkSecurityGroup] });\` => \`${GRIT_INSERT_PLACEHOLDER}\``,
    text: SHARED_VPC_LINK,
  },
  // The three lines of the comment above the egress call, one node each.
  // `allowDefaultPortFrom` already writes both rules, so the comment says so
  // and the call below it goes. The first line holds backticks, which end a
  // GritQL snippet, so it is matched as a comment node by its text instead.
  {
    rewrite: `\`$comment\` where { $comment <: comment(), $comment <: includes "writes the load balancer's inbound rule only" } => \`${GRIT_INSERT_PLACEHOLDER}\``,
    text: EGRESS_COMMENT_HEAD,
  },
  {
    rewrite: `\`// the VPC link's matching egress rule is added here. It is the group's only\` => \`${EGRESS_COMMENT_MIDDLE}\``,
  },
  {
    rewrite: `\`// egress rule.\` => \`${EGRESS_COMMENT_TAIL}\``,
  },
  {
    rewrite:
      "`vpcLinkSecurityGroup.connections.allowTo(this.loadBalancer, Port.tcp(LISTENER_PORT), 'API Gateway VPC link to the load balancer');` => ``",
  },
];

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps: string[] = [];

  if (
    !tree.exists(ECS_HTTP_ENDPOINT) ||
    (await matchGritQL(tree, ECS_HTTP_ENDPOINT, SHARED_SHAPE))
  ) {
    return { nextSteps };
  }

  const original = tree.read(ECS_HTTP_ENDPOINT, 'utf-8') ?? '';
  let applied = true;
  for (const shape of REQUIRED_SHAPES) {
    applied &&= await matchGritQL(tree, ECS_HTTP_ENDPOINT, shape);
  }
  for (const { rewrite, text } of EDITS) {
    applied &&=
      text === undefined
        ? await applyGritQL(tree, ECS_HTTP_ENDPOINT, rewrite)
        : await insertViaGritQL(tree, ECS_HTTP_ENDPOINT, rewrite, text);
  }

  if (!applied) {
    // Left as it was, rather than half migrated.
    tree.write(ECS_HTTP_ENDPOINT, original);
    nextSteps.push(
      `${ECS_HTTP_ENDPOINT} has changed since it was generated, so it was left alone. Each http-ecs API in it creates its own API Gateway VPC link, and API Gateway accepts one VPC link deletion every 30 seconds per account, so a stack holding two or more of these APIs can fail to delete. To share one link per VPC, have the construct reuse the link and the link security group of the first EcsHttpEndpoint built for the same VPC in the same stack, found with Stack.of(this).node.findAll().`,
    );
    return { nextSteps };
  }

  await formatFilesInSubtree(tree);

  return { nextSteps };
}
