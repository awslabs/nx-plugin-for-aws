/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateFiles, type Tree, updateJson } from '@nx/devkit';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tsTrpcApiGenerator } from '../../trpc/backend/generator.js';
import type { TsTrpcApiGeneratorSchema } from '../../trpc/backend/schema';
import { esmVars } from '../module-format.js';
import { createTreeUsingTsSolutionSetup } from '../test.js';
import { migrationDir } from '../test-migration.js';

const CONSTRUCTS_SRC = 'packages/common/constructs/src';

// Temp files sit next to this spec so `aws-cdk-lib` and `constructs` resolve
// from the workspace root `node_modules`; `_tmp_*` is git-ignored.
const TMP_DIR = join(import.meta.dirname, `_tmp_http-ecs-${process.pid}`);

/** Stands in for the API project the generated construct imports its router from. */
const ROUTER_STUB = `export const appRouter = {
  _def: {
    procedures: {
      echo: { _def: { type: 'query' } },
      save: { _def: { type: 'mutation' } },
    },
  },
};
`;

const generatorOptions = (
  auth: TsTrpcApiGeneratorSchema['auth'],
): TsTrpcApiGeneratorSchema => ({
  name: 'TestApi',
  directory: 'apps',
  infra: 'http-ecs',
  integrationPattern: 'shared',
  auth,
  iac: 'cdk',
});

const readOrThrow = (tree: Tree, path: string): string => {
  const content = tree.read(path, 'utf-8');
  if (content === null) {
    throw new Error(`Not rendered: ${path}`);
  }
  return content;
};

interface ApiModuleShape {
  readonly TestApi: {
    new (
      scope: import('constructs').Construct,
      id: string,
      props: Record<string, unknown>,
    ): unknown;
    defaultIntegrations: (
      scope: import('constructs').Construct,
      props: Record<string, unknown>,
    ) => { build: () => Record<string, unknown> };
  };
}

interface CfnResourceJson {
  readonly Type: string;
  readonly Properties: Record<string, any>;
}

/**
 * Transpiles the constructs the generator vended into ES modules under
 * `moduleDir`, pointing every relative import at its sibling there and the
 * API project's router at a stub. The templates are not real `.ts` files, so
 * they cannot be imported directly.
 */
const transpileConstructs = (
  tree: Tree,
  moduleDir: string,
  paths: string[],
): void => {
  mkdirSync(moduleDir, { recursive: true });
  const modulePath = (name: string) => join(moduleDir, `${name}.mjs`);
  writeFileSync(modulePath('router-stub'), ROUTER_STUB);

  for (const path of paths) {
    const name = path.split('/').pop()!.replace(/\.ts$/, '');
    const transpiled = ts.transpileModule(
      readOrThrow(tree, `${CONSTRUCTS_SRC}/${path}`),
      {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
      },
    ).outputText;
    writeFileSync(
      modulePath(name),
      transpiled
        // Every vended core file has a unique basename, so resolving a
        // relative import by its basename alone is unambiguous.
        .replace(
          /(["'])(?:\.{1,2}\/)+(?:[\w-]+\/)*([\w-]+)\.js\1/g,
          (_match, _quote, mod) =>
            JSON.stringify(pathToFileURL(modulePath(mod)).href),
        )
        .replace(
          /(["'])@proj\/test-api\1/g,
          JSON.stringify(pathToFileURL(modulePath('router-stub')).href),
        )
        // The modules are written side by side rather than at the paths the
        // generator vends, so `import.meta.url` is pinned to the module's own
        // file. Asset paths resolved from it are relative to the fake
        // workspace root `moduleDir` sits six levels below.
        .replace(
          /import\.meta\.url/g,
          JSON.stringify(pathToFileURL(modulePath(name)).href),
        ),
    );
  }
};

describe('vended http-ecs constructs compile', () => {
  const COMPILE_DIR = join(TMP_DIR, 'compile');

  /** Stands in for the API project's types as well as its router. */
  const ROUTER_STUB_TS = `import { initTRPC } from '@trpc/server';

const t = initTRPC.create();
export const appRouter = t.router({
  echo: t.procedure.query(() => ({ result: '' })),
});
export type AppRouter = typeof appRouter;
`;

  /**
   * The call site the api-ecs-deploy e2e lane's stack uses. That stack is a
   * `.template` file, so nothing else type-checks it: it places the whole
   * request path in isolated subnets, and reads the backend the shared pattern
   * built, under `$router`, for the load balancer, cluster, service and
   * security group the lane outputs and then describes.
   */
  const usageStub = (ext: string) => `import { Construct } from 'constructs';
import { IVpc, SubnetType } from 'aws-cdk-lib/aws-ec2';
import { TestApi } from './app/apis/test-api${ext}';

export const readEcsBackend = (scope: Construct, vpc: IVpc) => {
  const integrations = TestApi.defaultIntegrations(scope, {
    vpc,
    vpcSubnets: { subnetType: SubnetType.PRIVATE_ISOLATED },
  }).build();
  const backend = integrations.$router;
  return {
    loadBalancerArn: backend.endpoint.loadBalancer.loadBalancerArn,
    clusterArn: backend.service.cluster.clusterArn,
    serviceName: backend.service.service.serviceName,
    securityGroup: backend.service.securityGroup,
    securityGroupId: backend.service.securityGroup.securityGroupId,
  };
};
`;

  afterAll(() => {
    rmSync(COMPILE_DIR, { recursive: true, force: true });
  });

  const compile = async (
    auth: TsTrpcApiGeneratorSchema['auth'],
    format: 'esm' | 'cjs',
  ): Promise<string[]> => {
    const tree = createTreeUsingTsSolutionSetup();
    if (format === 'cjs') {
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        type: 'commonjs',
      }));
    }
    await tsTrpcApiGenerator(tree, generatorOptions(auth));

    const dir = join(COMPILE_DIR, `${auth}-${format}`);
    const srcDir = join(dir, 'src');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ type: format === 'esm' ? 'module' : 'commonjs' }),
    );
    writeFileSync(join(srcDir, 'router-stub.ts'), ROUTER_STUB_TS);

    const rootNames: string[] = [];
    const walk = (treePath: string): string[] =>
      tree.isFile(treePath)
        ? [treePath]
        : tree.children(treePath).flatMap((c) => walk(`${treePath}/${c}`));
    for (const treePath of walk(CONSTRUCTS_SRC)) {
      const target = join(srcDir, treePath.slice(CONSTRUCTS_SRC.length + 1));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readOrThrow(tree, treePath));
      rootNames.push(target);
    }

    const usagePath = join(srcDir, 'ecs-backend-usage.ts');
    writeFileSync(usagePath, usageStub(format === 'esm' ? '.js' : ''));
    rootNames.push(usagePath);

    const program = ts.createProgram(rootNames, {
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      types: ['node'],
      paths: { '@proj/test-api': [join(srcDir, 'router-stub.ts')] },
    });
    return ts
      .getPreEmitDiagnostics(program)
      .map(
        (d) =>
          `${d.file?.fileName ?? ''}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`,
      );
  };

  it.each<[TsTrpcApiGeneratorSchema['auth'], 'esm' | 'cjs']>([
    ['iam', 'esm'],
    ['cognito', 'esm'],
    ['custom', 'esm'],
    ['iam', 'cjs'],
  ])(
    'should type check with %s auth as %s',
    async (auth, format) => {
      expect(await compile(auth, format)).toEqual([]);
    },
    180_000,
  );
});

describe('http-ecs API construct synth', () => {
  const MODULE_DIR = join(TMP_DIR, 'modules');
  const IMAGE_DIR = join(TMP_DIR, 'image');
  let cdkLib: typeof import('aws-cdk-lib');
  let ec2: typeof import('aws-cdk-lib/aws-ec2');
  let assertions: typeof import('aws-cdk-lib/assertions');
  let appCount = 0;

  const renderTree = async (
    auth: TsTrpcApiGeneratorSchema['auth'],
  ): Promise<Tree> => {
    const tree = createTreeUsingTsSolutionSetup();
    await tsTrpcApiGenerator(tree, generatorOptions(auth));
    return tree;
  };

  const loadApi = async (
    auth: TsTrpcApiGeneratorSchema['auth'],
    variant: 'current' | 'v1.11.0' = 'current',
  ): Promise<ApiModuleShape> => {
    const tree = await renderTree(auth);
    if (variant === 'v1.11.0') {
      // The endpoint construct as v1.11.0 vended it, one VPC link per API, so
      // the stack a released workspace deploys can be compared with today's.
      // The folder is resolved rather than spelled out: `update-versions`
      // moves it out of `latest/` once the release that ships it is known.
      generateFiles(
        tree,
        join(
          migrationDir('ecs-http-endpoint-shared-vpc-link'),
          'files',
          'v1.11.0',
        ),
        `${CONSTRUCTS_SRC}/core/api`,
        esmVars(tree),
      );
    }
    // The same depth below a workspace root as the real construct, so the
    // relative Lambda asset path it resolves lands inside the temp root below.
    const fakeRoot = join(MODULE_DIR, `${auth}-${variant}`);
    const moduleDir = join(fakeRoot, 'packages/common/constructs/src/app/apis');
    mkdirSync(join(fakeRoot, 'dist/apps/test-api/bundle/authorizer'), {
      recursive: true,
    });
    writeFileSync(
      join(fakeRoot, 'dist/apps/test-api/bundle/authorizer/index.js'),
      '',
    );
    transpileConstructs(tree, moduleDir, [
      'core/checkov.ts',
      'core/cloudfront.ts',
      'core/runtime-config.ts',
      'core/workspace.ts',
      'core/api/utils.ts',
      'core/api/http-api.ts',
      'core/api/ecs-http-endpoint.ts',
      'core/api/trpc-utils.ts',
      'core/container/ecs-service.ts',
      'app/services/test-api-container.ts',
      'app/apis/test-api.ts',
    ]);
    return await import(pathToFileURL(join(moduleDir, 'test-api.mjs')).href);
  };

  beforeAll(async () => {
    mkdirSync(IMAGE_DIR, { recursive: true });
    writeFileSync(join(IMAGE_DIR, 'Dockerfile'), 'FROM scratch\n');
    cdkLib = await import('aws-cdk-lib');
    ec2 = await import('aws-cdk-lib/aws-ec2');
    assertions = await import('aws-cdk-lib/assertions');
  }, 120_000);

  afterAll(() => {
    rmSync(TMP_DIR, { recursive: true, force: true });
  });

  /**
   * Deploys the API the way its guide tells users to: one VPC, and the
   * construct building its own backend from the default integrations.
   */
  const synthApi = (
    api: ApiModuleShape,
    props: Record<string, unknown> = {},
  ) => {
    const app = new cdkLib.App({
      outdir: join(TMP_DIR, `cdk.out-${appCount++}`),
    });
    const stack = new cdkLib.Stack(app, 'Test');
    const vpc = new ec2.Vpc(stack, 'Vpc', { maxAzs: 2 });
    const integrations = api.TestApi.defaultIntegrations(stack, {
      vpc,
      service: { image: { directory: IMAGE_DIR } },
    }).build();
    new api.TestApi(stack, 'TestApi', { integrations, ...props });

    const template = assertions.Template.fromStack(stack);
    const resources = template.toJSON().Resources as Record<
      string,
      CfnResourceJson
    >;
    const ofType = (type: string) =>
      Object.entries(resources).filter(([, r]) => r.Type === type);
    return { template, resources, ofType, stack };
  };

  describe('iam auth', () => {
    let out: ReturnType<typeof synthApi>;

    beforeAll(async () => {
      out = synthApi(await loadApi('iam'));
    }, 180_000);

    it('should put the load balancer inside the VPC, not on the internet', () => {
      const [[, loadBalancer]] = out.ofType(
        'AWS::ElasticLoadBalancingV2::LoadBalancer',
      );
      expect(loadBalancer.Properties.Scheme).toBe('internal');
      expect(loadBalancer.Properties.Type ?? 'application').toBe('application');
    });

    it('should let only the VPC link reach the load balancer', () => {
      const [[albSecurityGroupId, albSecurityGroup]] = Object.entries(
        out.resources,
      ).filter(
        ([id, r]) =>
          r.Type === 'AWS::EC2::SecurityGroup' &&
          id.includes('TestApiBackendEndpointLoadBalancer'),
      );
      const vpcLinkSecurityGroupId = Object.keys(out.resources).find(
        (id) =>
          out.resources[id].Type === 'AWS::EC2::SecurityGroup' &&
          id.includes('VpcLinkSecurityGroup'),
      );
      expect(vpcLinkSecurityGroupId).toBeDefined();

      const ingress = [
        ...(albSecurityGroup.Properties.SecurityGroupIngress ?? []),
        ...Object.values(out.resources)
          .filter(
            (r) =>
              r.Type === 'AWS::EC2::SecurityGroupIngress' &&
              r.Properties.GroupId?.['Fn::GetAtt']?.[0] === albSecurityGroupId,
          )
          .map((r) => r.Properties),
      ];
      expect(ingress).toHaveLength(1);
      expect(ingress[0].FromPort).toBe(80);
      expect(ingress[0].ToPort).toBe(80);
      expect(
        ingress[0].SourceSecurityGroupId?.['Fn::GetAtt']?.[0] ??
          ingress[0].SourceSecurityGroupId,
      ).toBe(vpcLinkSecurityGroupId);
      // No address range anywhere on the way in.
      expect(JSON.stringify(ingress)).not.toContain('0.0.0.0/0');
    });

    it('should give the tasks exactly one inbound rule, from the load balancer', () => {
      const serviceSecurityGroupId = Object.keys(out.resources).find(
        (id) =>
          out.resources[id].Type === 'AWS::EC2::SecurityGroup' &&
          id.includes('ServiceServiceSecurityGroup'),
      );
      expect(serviceSecurityGroupId).toBeDefined();

      const serviceSecurityGroup =
        out.resources[serviceSecurityGroupId!].Properties;
      expect(serviceSecurityGroup.SecurityGroupIngress ?? []).toEqual([]);

      const ingress = Object.values(out.resources).filter(
        (r) =>
          r.Type === 'AWS::EC2::SecurityGroupIngress' &&
          r.Properties.GroupId?.['Fn::GetAtt']?.[0] === serviceSecurityGroupId,
      );
      expect(ingress).toHaveLength(1);
      expect(ingress[0].Properties.FromPort).toBe(8080);
      expect(ingress[0].Properties.ToPort).toBe(8080);
      expect(
        ingress[0].Properties.SourceSecurityGroupId['Fn::GetAtt'][0],
      ).toEqual(
        expect.stringContaining(
          'TestApiBackendEndpointLoadBalancerSecurityGroup',
        ),
      );
    });

    it('should define the load balancer in the shared core construct', () => {
      const [[loadBalancerId]] = out.ofType(
        'AWS::ElasticLoadBalancingV2::LoadBalancer',
      );
      // The construct path proves the resource comes from the shared
      // EcsHttpEndpoint, not from the API's own construct.
      expect(loadBalancerId).toContain('TestApiBackendEndpoint');
    });

    it('should drop invalid headers at the load balancer', () => {
      const [[, loadBalancer]] = out.ofType(
        'AWS::ElasticLoadBalancingV2::LoadBalancer',
      );
      expect(loadBalancer.Properties.LoadBalancerAttributes).toEqual(
        expect.arrayContaining([
          {
            Key: 'routing.http.drop_invalid_header_fields.enabled',
            Value: 'true',
          },
        ]),
      );
    });

    it('should explain every checkov rule it skips', () => {
      const skipped = Object.values(out.resources)
        .flatMap(
          (r) =>
            ((r as unknown as { Metadata?: { checkov?: { skip?: unknown[] } } })
              .Metadata?.checkov?.skip ?? []) as {
              id: string;
              comment: string;
            }[],
        )
        // The access log group's skips come from the core HTTP API construct.
        .filter(
          (skip) => skip.id !== 'CKV_AWS_66' && skip.id !== 'CKV_AWS_338',
        );
      // Exactly the rules checkov 3.4.5 raises for this design: HTTPS and TLS
      // 1.2 on a listener that TLS never reaches, and access logging and
      // versioning on the load balancer's own access log bucket. CKV_AWS_91 is
      // no longer among them: the load balancer's access logs are on.
      expect(skipped.map((skip) => skip.id).sort()).toEqual([
        'CKV_AWS_103',
        'CKV_AWS_18',
        'CKV_AWS_2',
        'CKV_AWS_21',
      ]);
      for (const skip of skipped) {
        expect(skip.comment).not.toBe('');
      }
    });

    it('should write the load balancer access logs to its own bucket', () => {
      const [[, loadBalancer]] = out.ofType(
        'AWS::ElasticLoadBalancingV2::LoadBalancer',
      );
      const attributes = loadBalancer.Properties.LoadBalancerAttributes as {
        Key: string;
        Value: unknown;
      }[];
      const attribute = (key: string) =>
        attributes.find((a) => a.Key === key)?.Value;
      expect(attribute('access_logs.s3.enabled')).toBe('true');

      const [[bucketId, bucket]] = Object.entries(out.resources).filter(
        ([id, r]) => r.Type === 'AWS::S3::Bucket' && id.includes('AccessLogs'),
      );
      expect(attribute('access_logs.s3.bucket')).toEqual({ Ref: bucketId });

      // A load balancer can only deliver access logs to an SSE-S3 bucket, and
      // CDK's own `logAccessLogs` refuses a bucket with a KMS key.
      expect(
        bucket.Properties.BucketEncryption.ServerSideEncryptionConfiguration,
      ).toEqual([
        { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
      ]);
      expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      });
      // The destroy path: the e2e leftover check fails on a bucket a destroy
      // leaves behind.
      expect(out.resources[bucketId].DeletionPolicy ?? 'Delete').toBe('Delete');
      // ACLs are off: log delivery writes objects the bucket owner owns.
      expect(bucket.Properties.OwnershipControls).toEqual({
        Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }],
      });
    });

    it('should let only this account and Region deliver logs to the bucket', () => {
      const [[bucketId]] = Object.entries(out.resources).filter(
        ([id, r]) => r.Type === 'AWS::S3::Bucket' && id.includes('AccessLogs'),
      );
      const [[, bucketPolicy]] = Object.entries(out.resources).filter(
        ([, r]) =>
          r.Type === 'AWS::S3::BucketPolicy' &&
          r.Properties.Bucket?.Ref === bucketId,
      );
      const delivery = (
        bucketPolicy.Properties.PolicyDocument.Statement as Record<
          string,
          any
        >[]
      ).filter(
        (statement) =>
          statement.Principal?.Service ===
          'logdelivery.elasticloadbalancing.amazonaws.com',
      );
      // Elastic Load Balancing's documented delivery policy, written by hand
      // because `logAccessLogs` needs a concrete Region. Without it the load
      // balancer is rejected at create time, and no other test would notice.
      expect(delivery).toHaveLength(1);
      expect(delivery[0].Effect).toBe('Allow');
      expect(delivery[0].Action).toBe('s3:PutObject');
      // Objects under this account's log prefix in this bucket, so no other
      // account's load balancer can write here.
      expect(delivery[0].Resource).toEqual({
        'Fn::Join': [
          '',
          [
            { 'Fn::GetAtt': [bucketId, 'Arn'] },
            '/AWSLogs/',
            { Ref: 'AWS::AccountId' },
            '/*',
          ],
        ],
      });
      // And only from a load balancer in this account and Region.
      expect(delivery[0].Condition).toEqual({
        ArnLike: {
          'aws:SourceArn': {
            'Fn::Join': [
              '',
              [
                'arn:',
                { Ref: 'AWS::Partition' },
                ':elasticloadbalancing:',
                { Ref: 'AWS::Region' },
                ':',
                { Ref: 'AWS::AccountId' },
                ':loadbalancer/*',
              ],
            ],
          },
        },
      });
    });

    it('should create the load balancer only once the bucket policy is in place', () => {
      const [[bucketId]] = Object.entries(out.resources).filter(
        ([id, r]) => r.Type === 'AWS::S3::Bucket' && id.includes('AccessLogs'),
      );
      const [[bucketPolicyId]] = Object.entries(out.resources).filter(
        ([, r]) =>
          r.Type === 'AWS::S3::BucketPolicy' &&
          r.Properties.Bucket?.Ref === bucketId,
      );
      const [[loadBalancerId]] = out.ofType(
        'AWS::ElasticLoadBalancingV2::LoadBalancer',
      );
      // Elastic Load Balancing rejects a load balancer whose access log
      // bucket does not yet admit it, so the order is not optional.
      expect(
        (out.resources[loadBalancerId] as unknown as { DependsOn?: string[] })
          .DependsOn,
      ).toContain(bucketPolicyId);
    });

    it('should let the VPC link reach nothing but the load balancer', () => {
      const vpcLinkSecurityGroupId = Object.keys(out.resources).find(
        (id) =>
          out.resources[id].Type === 'AWS::EC2::SecurityGroup' &&
          id.includes('VpcLinkSecurityGroup'),
      )!;
      const albSecurityGroupId = Object.keys(out.resources).find(
        (id) =>
          out.resources[id].Type === 'AWS::EC2::SecurityGroup' &&
          id.includes('TestApiBackendEndpointLoadBalancer'),
      )!;

      const egress = [
        ...(out.resources[vpcLinkSecurityGroupId].Properties
          .SecurityGroupEgress ?? []),
        ...Object.values(out.resources)
          .filter(
            (r) =>
              r.Type === 'AWS::EC2::SecurityGroupEgress' &&
              r.Properties.GroupId?.['Fn::GetAtt']?.[0] ===
                vpcLinkSecurityGroupId,
          )
          .map((r) => r.Properties),
      ];
      // One rule: the load balancer's listener port on the load balancer's own
      // security group. No `allowAllOutbound`, so no address range either.
      expect(egress).toHaveLength(1);
      expect(egress[0].FromPort).toBe(80);
      expect(egress[0].ToPort).toBe(80);
      expect(
        egress[0].DestinationSecurityGroupId?.['Fn::GetAtt']?.[0] ??
          egress[0].DestinationSecurityGroupId,
      ).toBe(albSecurityGroupId);
      expect(JSON.stringify(egress)).not.toContain('0.0.0.0/0');
    });

    it('should never allow an address range inbound', () => {
      const ingressRules = [
        ...Object.values(out.resources)
          .filter((r) => r.Type === 'AWS::EC2::SecurityGroupIngress')
          .map((r) => r.Properties),
        ...out
          .ofType('AWS::EC2::SecurityGroup')
          .flatMap(([, r]) => r.Properties.SecurityGroupIngress ?? []),
      ];
      expect(
        ingressRules.filter((rule) => rule.CidrIp || rule.CidrIpv6),
      ).toEqual([]);
    });

    it('should health check the container over the load balancer', () => {
      const [[, targetGroup]] = out.ofType(
        'AWS::ElasticLoadBalancingV2::TargetGroup',
      );
      expect(targetGroup.Properties.TargetType).toBe('ip');
      expect(targetGroup.Properties.Port).toBe(8080);
      expect(targetGroup.Properties.HealthCheckPath).toBe('/health');
      expect(targetGroup.Properties.Matcher).toEqual({ HttpCode: '200' });
    });

    it('should give the service time to start before health checks count', () => {
      const [[, service]] = out.ofType('AWS::ECS::Service');
      expect(service.Properties.HealthCheckGracePeriodSeconds).toBe(120);
      expect(
        service.Properties.NetworkConfiguration.AwsvpcConfiguration
          .AssignPublicIp,
      ).toBe('DISABLED');
    });

    it('should reach the service through a VPC link integration', () => {
      const [[, vpcLink]] = out.ofType('AWS::ApiGatewayV2::VpcLink');
      expect(vpcLink.Properties.SecurityGroupIds).toHaveLength(1);

      const integrations = out.ofType('AWS::ApiGatewayV2::Integration');
      expect(integrations).toHaveLength(1);
      const [[, integration]] = integrations;
      expect(integration.Properties.IntegrationType).toBe('HTTP_PROXY');
      expect(integration.Properties.ConnectionType).toBe('VPC_LINK');
      expect(integration.Properties.ConnectionId).toBeDefined();
    });

    it('should authorize every route with the API authorizer', () => {
      const routes = out.ofType('AWS::ApiGatewayV2::Route');
      // One route per tRPC procedure in the stub router.
      expect(routes).toHaveLength(2);
      for (const [, route] of routes) {
        expect(route.Properties.AuthorizationType).toBe('AWS_IAM');
      }
      // Every route resolves to the one load-balancer integration.
      const targets = new Set(
        routes.map(([, r]) => JSON.stringify(r.Properties.Target)),
      );
      expect(targets.size).toBe(1);
    });
  });

  describe('one VPC link per VPC in each stack', () => {
    type Resources = Record<string, CfnResourceJson>;

    /** Adds one API, with its own service and endpoint, under its own scope. */
    const addApi = async (
      api: ApiModuleShape,
      scope: import('constructs').Construct,
      id: string,
      vpc: unknown,
    ): Promise<void> => {
      const { Construct } = await import('constructs');
      const apiScope = new Construct(scope, id);
      const integrations = api.TestApi.defaultIntegrations(apiScope, {
        vpc,
        service: { image: { directory: IMAGE_DIR } },
      }).build();
      new api.TestApi(apiScope, 'TestApi', { integrations });
    };

    const newApp = (): import('aws-cdk-lib').App =>
      new cdkLib.App({ outdir: join(TMP_DIR, `cdk.out-${appCount++}`) });

    const newStack = (
      app: import('aws-cdk-lib').App,
      id: string,
    ): import('aws-cdk-lib').Stack => new cdkLib.Stack(app, id);

    const resourcesOf = (stack: import('aws-cdk-lib').Stack): Resources =>
      assertions.Template.fromStack(stack).toJSON().Resources as Resources;

    const idsOfType = (resources: Resources, type: string): string[] =>
      Object.keys(resources).filter((id) => resources[id].Type === type);

    const securityGroupIdsMatching = (
      resources: Resources,
      fragment: string,
    ): string[] =>
      idsOfType(resources, 'AWS::EC2::SecurityGroup').filter((id) =>
        id.includes(fragment),
      );

    /** A reference to another security group, by id or by `Fn::GetAtt`. */
    type GroupRef = string | { readonly 'Fn::GetAtt'?: readonly string[] };

    /** A security-group rule as CloudFormation renders it. */
    interface SecurityGroupRule {
      readonly FromPort?: number;
      readonly ToPort?: number;
      readonly SourceSecurityGroupId?: GroupRef;
      readonly DestinationSecurityGroupId?: GroupRef;
    }

    /** The logical ID a rule names, however the rule refers to it. */
    const peerOf = (ref: GroupRef | undefined): string | undefined =>
      typeof ref === 'string' ? ref : ref?.['Fn::GetAtt']?.[0];

    /**
     * Every rule on a security group in one list, whether CDK inlined it on
     * the group or gave it its own resource.
     */
    const rulesOf = (
      resources: Resources,
      securityGroupId: string,
      direction: 'Ingress' | 'Egress',
    ): SecurityGroupRule[] => [
      ...((resources[securityGroupId].Properties[`SecurityGroup${direction}`] as
        | SecurityGroupRule[]
        | undefined) ?? []),
      ...Object.values(resources)
        .filter(
          (r) =>
            r.Type === `AWS::EC2::SecurityGroup${direction}` &&
            peerOf(r.Properties.GroupId) === securityGroupId,
        )
        .map((r) => r.Properties as SecurityGroupRule),
    ];

    it('should give three APIs in one stack one VPC link and one link security group', async () => {
      const api = await loadApi('iam');
      const app = newApp();
      const stack = newStack(app, 'Test');
      const vpc = new ec2.Vpc(stack, 'Vpc', { maxAzs: 2 });
      for (const id of ['First', 'Second', 'Third']) {
        await addApi(api, stack, id, vpc);
      }
      const resources = resourcesOf(stack);

      const vpcLinkIds = idsOfType(resources, 'AWS::ApiGatewayV2::VpcLink');
      expect(vpcLinkIds).toHaveLength(1);
      // The first endpoint owns the link, so an existing two-API stack keeps
      // its first API's logical IDs and deletes only the second API's link.
      expect(vpcLinkIds[0]).toMatch(/^FirstTestApiBackendEndpointVpcLink/);

      const linkSecurityGroupIds = securityGroupIdsMatching(
        resources,
        'VpcLinkSecurityGroup',
      );
      expect(linkSecurityGroupIds).toHaveLength(1);
      expect(linkSecurityGroupIds[0]).toMatch(
        /^FirstTestApiBackendEndpointVpcLinkSecurityGroup/,
      );

      // Every API's integration reaches the VPC through that one link.
      const integrationIds = idsOfType(
        resources,
        'AWS::ApiGatewayV2::Integration',
      );
      expect(integrationIds).toHaveLength(3);
      const connectionIds = new Set(
        integrationIds.map((id) =>
          JSON.stringify(resources[id].Properties.ConnectionId),
        ),
      );
      expect(connectionIds).toEqual(
        new Set([JSON.stringify({ Ref: vpcLinkIds[0] })]),
      );

      // One egress rule per load balancer, on the listener port, naming the
      // load balancer's own security group. No address range, as the group
      // still refuses `allowAllOutbound`.
      const albSecurityGroupIds = securityGroupIdsMatching(
        resources,
        'LoadBalancerSecurityGroup',
      );
      expect(albSecurityGroupIds).toHaveLength(3);
      const egress = rulesOf(resources, linkSecurityGroupIds[0], 'Egress');
      expect(egress).toHaveLength(3);
      for (const rule of egress) {
        expect(rule.FromPort).toBe(80);
        expect(rule.ToPort).toBe(80);
      }
      expect(
        new Set(egress.map((rule) => peerOf(rule.DestinationSecurityGroupId))),
      ).toEqual(new Set(albSecurityGroupIds));
      expect(JSON.stringify(egress)).not.toContain('0.0.0.0/0');

      // Each load balancer still admits nothing but the link's group.
      for (const albSecurityGroupId of albSecurityGroupIds) {
        const ingress = rulesOf(resources, albSecurityGroupId, 'Ingress');
        expect(ingress).toHaveLength(1);
        expect(ingress[0].FromPort).toBe(80);
        expect(peerOf(ingress[0].SourceSecurityGroupId)).toBe(
          linkSecurityGroupIds[0],
        );
        expect(JSON.stringify(ingress)).not.toContain('0.0.0.0/0');
      }

      // Nothing reaches the link's own network interfaces: the group the link
      // sits behind admits no traffic at all, in any direction.
      expect(rulesOf(resources, linkSecurityGroupIds[0], 'Ingress')).toEqual(
        [],
      );
    }, 180_000);

    it('should give two imports of one VPC a single VPC link', async () => {
      const api = await loadApi('iam');
      const app = newApp();
      const stack = newStack(app, 'Test');
      // `EcsHttpEndpointProps.vpc` takes an `IVpc`, so two APIs in one stack
      // can name the same VPC through two imports. They are different objects,
      // so the link has to be keyed on the VPC id to be shared here.
      const attributes = {
        vpcId: 'vpc-12345678',
        availabilityZones: ['us-west-2a', 'us-west-2b'],
        privateSubnetIds: ['subnet-11111111', 'subnet-22222222'],
      };
      await addApi(
        api,
        stack,
        'First',
        ec2.Vpc.fromVpcAttributes(stack, 'FirstImport', attributes),
      );
      await addApi(
        api,
        stack,
        'Second',
        ec2.Vpc.fromVpcAttributes(stack, 'SecondImport', attributes),
      );
      const resources = resourcesOf(stack);

      expect(idsOfType(resources, 'AWS::ApiGatewayV2::VpcLink')).toHaveLength(
        1,
      );
      expect(
        securityGroupIdsMatching(resources, 'VpcLinkSecurityGroup'),
      ).toHaveLength(1);
    }, 180_000);

    it('should give each VPC in a stack its own VPC link', async () => {
      const api = await loadApi('iam');
      const app = newApp();
      const stack = newStack(app, 'Test');
      const first = new ec2.Vpc(stack, 'FirstVpc', { maxAzs: 2 });
      const second = new ec2.Vpc(stack, 'SecondVpc', { maxAzs: 2 });
      await addApi(api, stack, 'First', first);
      await addApi(api, stack, 'Second', second);
      await addApi(api, stack, 'Third', first);
      const resources = resourcesOf(stack);

      // A VPC link reaches one VPC, so an API in another VPC needs its own.
      expect(idsOfType(resources, 'AWS::ApiGatewayV2::VpcLink')).toHaveLength(
        2,
      );
      expect(
        securityGroupIdsMatching(resources, 'VpcLinkSecurityGroup'),
      ).toHaveLength(2);
    }, 180_000);

    it('should give each stack its own VPC link', async () => {
      const api = await loadApi('iam');
      // One app per stack: the vended runtime config puts its AppConfig
      // application on the app scope, so two stacks in one app reference each
      // other whichever way round they are built.
      const stacks = await Promise.all(
        ['First', 'Second'].map(async (id) => {
          const stack = newStack(newApp(), id);
          const vpc = new ec2.Vpc(stack, 'Vpc', { maxAzs: 2 });
          await addApi(api, stack, 'Api', vpc);
          return stack;
        }),
      );

      // Nothing is shared across a stack boundary, so each stack deletes one
      // link of its own. Two stacks torn down at once can still clash.
      for (const stack of stacks) {
        const resources = resourcesOf(stack);
        expect(idsOfType(resources, 'AWS::ApiGatewayV2::VpcLink')).toHaveLength(
          1,
        );
        expect(
          securityGroupIdsMatching(resources, 'VpcLinkSecurityGroup'),
        ).toHaveLength(1);
      }
    }, 180_000);

    it('should change nothing in a stack with one API', async () => {
      const oneApiInOneStack = async (api: ApiModuleShape) => {
        const stack = newStack(newApp(), 'Test');
        const vpc = new ec2.Vpc(stack, 'Vpc', { maxAzs: 2 });
        await addApi(api, stack, 'Only', vpc);
        return resourcesOf(stack);
      };

      // The only endpoint is still the first one for its VPC, so it builds the
      // same link and group under the same ids with the same properties: a
      // v1.11.0 workspace holding one http-ecs API deploys an unchanged stack
      // and deletes no VPC link.
      expect(await oneApiInOneStack(await loadApi('iam'))).toEqual(
        await oneApiInOneStack(await loadApi('iam', 'v1.11.0')),
      );
    }, 300_000);

    it('should keep the logical IDs the first API already deployed', async () => {
      const twoApisInOneStack = async (api: ApiModuleShape) => {
        const stack = newStack(newApp(), 'Test');
        const vpc = new ec2.Vpc(stack, 'Vpc', { maxAzs: 2 });
        await addApi(api, stack, 'First', vpc);
        await addApi(api, stack, 'Second', vpc);
        return resourcesOf(stack);
      };
      const links = (r: Resources) =>
        idsOfType(r, 'AWS::ApiGatewayV2::VpcLink');
      const linkGroups = (r: Resources) =>
        securityGroupIdsMatching(r, 'VpcLinkSecurityGroup');

      const before = await twoApisInOneStack(await loadApi('iam', 'v1.11.0'));
      const after = await twoApisInOneStack(await loadApi('iam'));

      // v1.11.0 gave each API a link and a link security group of its own.
      expect(links(before)).toHaveLength(2);
      expect(linkGroups(before)).toHaveLength(2);

      // The shared pair keeps the first API's logical IDs, so updating a
      // deployed two-API stack creates no link and deletes exactly one.
      const firstLink = links(before).filter((id) => id.startsWith('First'));
      const firstGroup = linkGroups(before).filter((id) =>
        id.startsWith('First'),
      );
      expect(firstLink).toHaveLength(1);
      expect(firstGroup).toHaveLength(1);
      expect(links(after)).toEqual(firstLink);
      expect(linkGroups(after)).toEqual(firstGroup);

      // The only resources the update removes are the second API's link, its
      // security group, and the two rule resources that named that group. The
      // shared group gains a rule to the second load balancer and that load
      // balancer gains one from the shared group. CloudFormation carries
      // security-group rules as whole resources here, so neither surviving
      // group is edited in place.
      const removed = Object.keys(before).filter((id) => !(id in after));
      const added = Object.keys(after).filter((id) => !(id in before));
      const countByType = (ids: string[], source: Resources) =>
        ids.reduce<Record<string, number>>((counts, id) => {
          counts[source[id].Type] = (counts[source[id].Type] ?? 0) + 1;
          return counts;
        }, {});
      expect(countByType(removed, before)).toEqual({
        'AWS::ApiGatewayV2::VpcLink': 1,
        'AWS::EC2::SecurityGroup': 1,
        'AWS::EC2::SecurityGroupIngress': 1,
        'AWS::EC2::SecurityGroupEgress': 1,
      });
      expect(countByType(added, after)).toEqual({
        'AWS::EC2::SecurityGroupIngress': 1,
        'AWS::EC2::SecurityGroupEgress': 1,
      });
      // The link and the group that go are the second API's.
      expect(
        removed.filter(
          (id) => before[id].Type === 'AWS::ApiGatewayV2::VpcLink',
        ),
      ).toEqual(links(before).filter((id) => id.startsWith('Second')));
      expect(
        removed.filter((id) => before[id].Type === 'AWS::EC2::SecurityGroup'),
      ).toEqual(linkGroups(before).filter((id) => id.startsWith('Second')));
    }, 300_000);

    it('should give a nested stack its own VPC link', async () => {
      const api = await loadApi('iam');
      const stack = newStack(newApp(), 'Test');
      const vpc = new ec2.Vpc(stack, 'Vpc', { maxAzs: 2 });
      // The nested stack's endpoint comes first, so the parent stack's
      // endpoint finds it in the tree `Stack.of(this).node.findAll()` walks
      // and has to reject it on the stack it belongs to.
      const nested = new cdkLib.NestedStack(stack, 'Nested');
      await addApi(api, nested, 'Nested', vpc);
      await addApi(api, stack, 'Parent', vpc);

      // A VPC link cannot be shared across a stack boundary, so the nested
      // stack gets one of its own and each stack deletes its own link.
      expect(
        idsOfType(resourcesOf(nested), 'AWS::ApiGatewayV2::VpcLink'),
      ).toHaveLength(1);
      expect(
        idsOfType(resourcesOf(stack), 'AWS::ApiGatewayV2::VpcLink'),
      ).toHaveLength(1);
    }, 180_000);
  });

  describe.each<[TsTrpcApiGeneratorSchema['auth'], string]>([
    ['cognito', 'JWT'],
    ['custom', 'CUSTOM'],
  ])('%s auth', (auth, authorizationType) => {
    let out: ReturnType<typeof synthApi>;

    beforeAll(async () => {
      const api = await loadApi(auth);
      const app = new cdkLib.App({
        outdir: join(TMP_DIR, `cdk.out-${appCount++}`),
      });
      const stack = new cdkLib.Stack(app, 'Test');
      const vpc = new ec2.Vpc(stack, 'Vpc', { maxAzs: 2 });
      const cognito = await import('aws-cdk-lib/aws-cognito');
      const integrations = api.TestApi.defaultIntegrations(stack, {
        vpc,
        service: { image: { directory: IMAGE_DIR } },
      }).build();
      const identity =
        auth === 'cognito'
          ? (() => {
              const userPool = new cognito.UserPool(stack, 'UserPool');
              return {
                userPool,
                userPoolClient: userPool.addClient('Client'),
              };
            })()
          : undefined;
      new api.TestApi(stack, 'TestApi', {
        integrations,
        ...(identity ? { identity } : {}),
      });
      const template = assertions.Template.fromStack(stack);
      const resources = template.toJSON().Resources as Record<
        string,
        CfnResourceJson
      >;
      out = {
        template,
        resources,
        ofType: (type: string) =>
          Object.entries(resources).filter(([, r]) => r.Type === type),
        stack,
      };
    }, 180_000);

    it('should authorize every route', () => {
      const routes = out.ofType('AWS::ApiGatewayV2::Route');
      expect(routes).toHaveLength(2);
      for (const [, route] of routes) {
        expect(route.Properties.AuthorizationType).toBe(authorizationType);
        expect(route.Properties.AuthorizerId).toBeDefined();
      }
      expect(out.ofType('AWS::ApiGatewayV2::Authorizer')).toHaveLength(1);
    });

    it('should keep the load balancer internal', () => {
      const [[, loadBalancer]] = out.ofType(
        'AWS::ElasticLoadBalancingV2::LoadBalancer',
      );
      expect(loadBalancer.Properties.Scheme).toBe('internal');
    });
  });
});
