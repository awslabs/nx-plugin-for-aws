/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readJson, readProjectConfiguration, type Tree } from '@nx/devkit';
import { expectHasMetricTags } from '../utils/metrics-assertions.js';
import { createTreeUsingTsSolutionSetup } from '../utils/test.js';
import {
  AGENTCORE_GATEWAY_GENERATOR_INFO,
  agentcoreGatewayGenerator,
} from './generator.js';

describe('agentcore-gateway generator', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
  });

  describe('common behaviour', () => {
    it.each(['mcp', 'http'] as const)(
      'binds the %s local gateway to loopback unless HOST is set',
      async (protocol) => {
        await agentcoreGatewayGenerator(tree, {
          name: 'my-gateway',
          iac: 'cdk',
          protocol,
        });

        const localDev = tree.read('packages/my-gateway/local-dev.ts', 'utf-8');
        expect(localDev).toContain(
          "const HOST = process.env.HOST || '127.0.0.1'",
        );
        expect(localDev).toContain('app.listen(PORT, HOST,');
      },
    );

    it('scaffolds the project with policies and a dev aggregator', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'cdk',
      });

      expect(tree.exists('packages/my-gateway/project.json')).toBe(true);
      expect(tree.exists('packages/my-gateway/policies/permit-all.cedar')).toBe(
        true,
      );
      expect(tree.exists('packages/my-gateway/policies/README.md')).toBe(true);
      expect(tree.exists('packages/my-gateway/local-dev.ts')).toBe(true);

      const config = readProjectConfiguration(tree, '@proj/my-gateway');
      // A gateway is its own standalone project, so it exposes plain `serve`
      // and `dev` targets. Both are continuous keep-alive aggregators — they
      // chain `dependsOn` onto attached MCP servers' real dev targets and hold
      // them open. They must be continuous (not `nx:noop`) so that when this
      // aggregator is itself a dependency of an agent's continuous `dev`, Nx
      // does not consider it "done" and tear down its continuous MCP-server
      // dependencies.
      for (const target of ['serve', 'dev']) {
        expect(config.targets?.[target]).toBeDefined();
        expect(config.targets?.[target].executor).toBe('nx:run-commands');
        expect(config.targets?.[target].continuous).toBe(true);
        expect(config.targets?.[target].options.command).toBe(
          'tsx local-dev.ts',
        );
      }
    });

    it('adds the quality gate targets and a noEmit tsconfig so local-dev.ts is built', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'cdk',
      });

      const config = readProjectConfiguration(tree, '@proj/my-gateway');
      expect(config.targets?.build.dependsOn).toEqual(['lint', 'typecheck']);
      expect(config.targets?.typecheck.options.command).toBe(
        'tsc --noEmit -p tsconfig.json',
      );
      expect(config.targets?.lint.dependsOn).toEqual(['format']);
      expect(config.targets?.format).toBeDefined();

      // A noEmit project produces no declarations, so it stays out of the
      // workspace's project-reference graph (which would disable typecheck).
      const tsConfig = readJson(tree, 'packages/my-gateway/tsconfig.json');
      expect(tsConfig.compilerOptions.noEmit).toBe(true);
      expect(tsConfig.compilerOptions.composite).toBe(false);
      expect(tsConfig.include).toEqual(['**/*.ts']);
      expect(
        (readJson(tree, 'tsconfig.json').references ?? []).map(
          (reference: { path: string }) => reference.path,
        ),
      ).not.toContain('./packages/my-gateway');
    });

    it('registers project metadata with rc/protocol/auth fields', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'cdk',
      });

      const config = readProjectConfiguration(tree, '@proj/my-gateway');
      expect(config.metadata as any).toMatchObject({
        generator: AGENTCORE_GATEWAY_GENERATOR_INFO.id,
        name: 'my-gateway',
        rc: 'MyGateway',
        protocol: 'mcp',
        auth: 'iam',
      });
    });

    it('adds generator metric tags', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'cdk',
      });
      expectHasMetricTags(tree, AGENTCORE_GATEWAY_GENERATOR_INFO.metric);
    });

    it('accepts a custom project directory and subDirectory', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        directory: 'apps',
        subDirectory: 'gateways/my-gateway',
        iac: 'cdk',
      });

      expect(tree.exists('apps/gateways/my-gateway/project.json')).toBe(true);
      expect(
        tree.exists('apps/gateways/my-gateway/policies/permit-all.cedar'),
      ).toBe(true);
    });

    it('is idempotent: re-running preserves user policies and dev wiring', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'cdk',
      });

      // Simulate user edits + connection wiring between runs.
      tree.write(
        'packages/my-gateway/policies/custom.cedar',
        'permit (principal, action, resource);',
      );
      tree.write(
        'packages/my-gateway/policies/permit-all.cedar',
        '// user-edited',
      );
      tree.write(
        'packages/my-gateway/local-dev.ts',
        '// user-edited local dev server\n',
      );
      tree.write(
        'packages/my-gateway/tsconfig.json',
        JSON.stringify({
          extends: '../../tsconfig.base.json',
          compilerOptions: { noEmit: true, strict: false },
        }),
      );
      const config = readProjectConfiguration(tree, '@proj/my-gateway');
      config.targets!['dev'].dependsOn = [
        { projects: ['@proj/some-mcp'], target: 'some-mcp-dev' },
      ];
      const { updateProjectConfiguration } = await import('@nx/devkit');
      updateProjectConfiguration(tree, '@proj/my-gateway', config);

      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'cdk',
      });

      expect(tree.exists('packages/my-gateway/policies/custom.cedar')).toBe(
        true,
      );
      expect(
        tree.read('packages/my-gateway/policies/permit-all.cedar')!.toString(),
      ).toContain('user-edited');
      expect(
        tree.read('packages/my-gateway/local-dev.ts')!.toString(),
      ).toContain('user-edited local dev server');
      expect(
        readJson(tree, 'packages/my-gateway/tsconfig.json').compilerOptions
          .strict,
      ).toBe(false);
      const rerunConfig = readProjectConfiguration(tree, '@proj/my-gateway');
      expect(rerunConfig.targets?.['dev'].dependsOn).toContainEqual(
        expect.objectContaining({ target: 'some-mcp-dev' }),
      );
      // Project metadata is unchanged on re-run
      expect((rerunConfig.metadata as any).generator).toBe(
        AGENTCORE_GATEWAY_GENERATOR_INFO.id,
      );
    });

    it('supports a gateway named "gateway" — vended class must not clash with CDK imports', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'gateway',
        iac: 'cdk',
      });

      const construct = tree
        .read('packages/common/constructs/src/app/gateways/gateway/gateway.ts')!
        .toString();
      expect(construct).toContain(
        'export class Gateway extends AgentCoreGateway',
      );
      // The shared construct references the CDK Gateway class via a
      // namespace so a vended `Gateway` class does not collide with it.
      const core = tree
        .read(
          'packages/common/constructs/src/core/agentcore-gateway/agentcore-gateway.ts',
        )!
        .toString();
      expect(core).toContain('new agentcore.Gateway(');
      expect(core).not.toMatch(/import \{[^}]*\bGateway\b[^}]*\} from/);
    });

    it('kebab-cases class-style names and pascal-cases runtime config keys', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'ShopFront Gateway',
        iac: 'cdk',
      });

      const config = readProjectConfiguration(tree, '@proj/shop-front-gateway');
      const metadata = config.metadata as any;
      expect(metadata.name).toBe('shop-front-gateway');
      expect(metadata.rc).toBe('ShopFrontGateway');
      expect(config.targets?.['dev']).toBeDefined();
    });
  });

  describe('CDK iac', () => {
    beforeEach(async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'cdk',
      });
    });

    it('emits the CDK construct into shared-constructs', () => {
      expect(
        tree.exists(
          'packages/common/constructs/src/app/gateways/my-gateway/my-gateway.ts',
        ),
      ).toBe(true);
      expect(
        tree.exists('packages/common/constructs/src/app/gateways/index.ts'),
      ).toBe(true);
    });

    it('lets callers pass props (e.g. enableWaf) through to the base construct', () => {
      const app = tree
        .read(
          'packages/common/constructs/src/app/gateways/my-gateway/my-gateway.ts',
        )!
        .toString();
      // The construct accepts optional props and forwards them to `super`, so
      // callers can `new MyGateway(this, 'MyGateway', { enableWaf: false })`
      // without editing the generated construct.
      expect(app).toContain('AgentCoreGatewayProps');
      // cedarPolicyPath and protocol are managed by the generator, so the
      // vended props omit them. Matched with flexible whitespace since the
      // formatter may wrap the type.
      expect(app.replace(/\s+/g, ' ')).toContain(
        "export type MyGatewayProps = Omit< AgentCoreGatewayProps, 'cedarPolicyPath' | 'protocol' >",
      );
      expect(app).toContain(
        'constructor(scope: Construct, id: string, props?: MyGatewayProps)',
      );
      expect(app).toContain('...props,');
    });

    it('wires the MCP-protocol Gateway with IAM inbound auth + ENFORCE policy engine', () => {
      const construct = tree
        .read(
          'packages/common/constructs/src/core/agentcore-gateway/agentcore-gateway.ts',
        )!
        .toString();
      expect(construct).toContain(
        'protocolConfiguration: new agentcore.McpProtocolConfiguration',
      );
      // The core construct defaults to IAM but accepts an `authorizer` prop so
      // per-gateway auth (e.g. Cognito) is chosen by the app-level subclass.
      expect(construct).toContain(
        'props?.authorizer ?? agentcore.GatewayAuthorizer.usingAwsIam()',
      );
      expect(construct).toContain("mode: 'ENFORCE'");
      const app = tree
        .read(
          'packages/common/constructs/src/app/gateways/my-gateway/my-gateway.ts',
        )!
        .toString();
      expect(app).toContain('class MyGateway extends AgentCoreGateway');
      expect(app).toContain('cedarPolicyPath');
    });

    it('uses only stable aws-cdk-lib modules — no alpha imports, no bare-named CDK imports', () => {
      const construct = tree
        .read(
          'packages/common/constructs/src/core/agentcore-gateway/agentcore-gateway.ts',
        )!
        .toString();
      expect(construct).not.toContain('@aws-cdk/aws-bedrock-agentcore-alpha');
      // Namespace imports avoid clashes between the CDK `Gateway` class and a
      // vended gateway class named `Gateway` (a gateway generated as "gateway")
      expect(construct).toContain(
        "import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore'",
      );
      expect(construct).not.toMatch(/import \{[^}]*\bGateway\b[^}]*\} from/);
    });

    it('uses IAM SigV4 outbound (iamCredentialProvider) for MCP server targets', () => {
      const construct = tree
        .read(
          'packages/common/constructs/src/core/agentcore-gateway/agentcore-gateway.ts',
        )!
        .toString();
      expect(construct).toContain('iamCredentialProvider');
      expect(construct).toContain("service: 'bedrock-agentcore'");
    });

    it('grants the gateway role policy evaluation permissions', () => {
      const construct = tree
        .read(
          'packages/common/constructs/src/core/agentcore-gateway/agentcore-gateway.ts',
        )!
        .toString();
      expect(construct).toContain('bedrock-agentcore:AuthorizeAction');
      expect(construct).toContain(
        'bedrock-agentcore:CheckAuthorizePermissions',
      );
    });

    it('registers the gateway URL in runtime config at agentcore.gateways.<ClassName>', () => {
      const construct = tree
        .read(
          'packages/common/constructs/src/app/gateways/my-gateway/my-gateway.ts',
        )!
        .toString();
      expect(construct).toContain("rc.set('agentcore', 'gateways'");
      expect(construct).toContain('MyGateway: this.gatewayUrl');
    });

    it('exposes a non-optional gatewayUrl accessor on the core construct', () => {
      const construct = tree
        .read(
          'packages/common/constructs/src/core/agentcore-gateway/agentcore-gateway.ts',
        )!
        .toString();
      expect(construct).toContain('public get gatewayUrl(): string');
      expect(construct).toContain('.attrGatewayUrl');
    });

    it('exposes grantInvokeAccess + addMcpServerTarget public methods', () => {
      const construct = tree
        .read(
          'packages/common/constructs/src/core/agentcore-gateway/agentcore-gateway.ts',
        )!
        .toString();
      expect(construct).toContain('public grantInvokeAccess');
      expect(construct).toContain('public addMcpServerTarget');
    });

    it('exposes addGateway + addGatewayTarget for gateway-to-gateway composition', () => {
      const construct = tree
        .read(
          'packages/common/constructs/src/core/agentcore-gateway/agentcore-gateway.ts',
        )!
        .toString();
      expect(construct).toContain('public addGateway');
      expect(construct).toContain('public addGatewayTarget');
      // The source gateway's role needs InvokeGateway on the target gateway
      // to fetch tools at target creation time and route calls at runtime.
      expect(construct).toContain('bedrock-agentcore:InvokeGateway');
      // The vended app construct exposes the default gateway target name
      // used by addGateway.
      const app = tree
        .read(
          'packages/common/constructs/src/app/gateways/my-gateway/my-gateway.ts',
        )!
        .toString();
      expect(app).toContain("public readonly gatewayName = 'my-gateway'");
    });

    it('derives the gateway target construct id from the target name as Target-<name>', () => {
      const construct = tree
        .read(
          'packages/common/constructs/src/core/agentcore-gateway/agentcore-gateway.ts',
        )!
        .toString();
      // Construct ids preserve the kebab-case target name (e.g. `ts-mcp` ->
      // `Target-ts-mcp`) so the id changes with the target name.
      expect(construct).toContain('`Target-${gatewayTargetName}`');
      expect(construct).not.toContain('toPascalCase');
    });

    it('caps the gateway name so the service suffix keeps the id within 50 chars', () => {
      const construct = tree
        .read(
          'packages/common/constructs/src/core/agentcore-gateway/agentcore-gateway.ts',
        )!
        .toString();
      // AgentCore appends an 11-char suffix to the name to form the gateway
      // id (max 50). The Gateway L2 otherwise defaults to a 48-char name, so
      // an explicit 39-char-capped name is required (39 + 11 = 50).
      expect(construct).toContain(
        'gatewayName: cdk.Names.uniqueResourceName(this, { maxLength: 39 })',
      );
    });

    it('protects the gateway with a regional WAF web ACL by default', () => {
      const construct = tree
        .read(
          'packages/common/constructs/src/core/agentcore-gateway/agentcore-gateway.ts',
        )!
        .toString();
      // WAF is opt-out (enabled unless enableWaf is explicitly false).
      expect(construct).toContain('enableWaf');
      expect(construct).toContain('props?.enableWaf ?? true');
      // AgentCore Gateway requires a REGIONAL web ACL associated with the
      // gateway's own ARN.
      expect(construct).toContain('new wafv2.CfnWebACL(');
      expect(construct).toContain("scope: 'REGIONAL'");
      expect(construct).toContain('new wafv2.CfnWebACLAssociation(');
      expect(construct).toContain('resourceArn: this.gateway.gatewayArn');
      // Default AWS managed rule groups.
      expect(construct).toContain('AWSManagedRulesCommonRuleSet');
      expect(construct).toContain('AWSManagedRulesKnownBadInputsRuleSet');
      // WAF request logging to a CloudWatch log group named `aws-waf-logs-*`.
      expect(construct).toContain('new wafv2.CfnLoggingConfiguration(');
      expect(construct).toContain('aws-waf-logs-');
    });

    it('URL-encodes the runtime ARN correctly for the MCP target endpoint', () => {
      const construct = tree
        .read(
          'packages/common/constructs/src/core/agentcore-gateway/agentcore-gateway.ts',
        )!
        .toString();
      // Both ':' and '/' must be encoded in the path segment of the
      // AgentCore Runtime invocation URL. We do this with nested
      // Fn.join/Fn.split at synth time because the ARN is a CDK token.
      expect(construct).toContain("'%3A'");
      expect(construct).toContain("'%2F'");
      expect(construct).toContain('Fn.split');
      expect(construct).toContain('Fn.join');
    });
  });

  describe('Terraform iac', () => {
    beforeEach(async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'terraform',
      });
    });

    it('emits the app-level Terraform module', () => {
      expect(
        tree.exists(
          'packages/common/terraform/src/app/gateways/my-gateway/my-gateway.tf',
        ),
      ).toBe(true);
    });

    it('emits the shared core-level agentcore-gateway Terraform module', () => {
      // The exact file name comes from the core template directory we emit.
      const coreFiles = tree.children(
        'packages/common/terraform/src/core/agentcore-gateway',
      );
      expect(coreFiles.length).toBeGreaterThan(0);
    });

    it('caps the gateway name so the service suffix keeps the id within 50 chars', () => {
      const module = tree
        .read(
          'packages/common/terraform/src/app/gateways/my-gateway/my-gateway.tf',
        )!
        .toString();
      // AgentCore appends an 11-char suffix to form the gateway id (max 50).
      // With the "-<8 hex>" suffix, truncate the class-name prefix to 30 so
      // the name stays within 39 chars (39 + 11 = 50).
      expect(module).toContain(
        'name        = "${substr("MyGateway", 0, 30)}-${random_id.unique_suffix.hex}"',
      );
    });

    it('does not emit the CDK construct when iac is terraform', () => {
      expect(
        tree.exists(
          'packages/common/constructs/src/app/gateways/my-gateway/my-gateway.ts',
        ),
      ).toBe(false);
    });

    it('renders Cedar policies via the render script', () => {
      expect(
        tree.exists(
          'packages/common/terraform/src/app/gateways/my-gateway/render-cedar.cjs',
        ),
      ).toBe(true);
      const module = tree
        .read(
          'packages/common/terraform/src/app/gateways/my-gateway/my-gateway.tf',
        )!
        .toString();
      expect(module).toContain('data "external" "rendered_policies"');
      expect(module).toContain('render-cedar.cjs');
    });

    it('waits for the gateway role policy to propagate before creating the gateway', () => {
      const module = tree
        .read(
          'packages/common/terraform/src/app/gateways/my-gateway/my-gateway.tf',
        )!
        .toString();
      // CreateGateway assumes the gateway role to call AuthorizeAction, so the
      // policy must have propagated first or creation fails with AccessDenied.
      expect(module).toContain('source  = "hashicorp/time"');
      expect(module).toContain(
        'resource "time_sleep" "gateway_role_policy_propagation"',
      );
      expect(module).toContain(
        'depends_on = [time_sleep.gateway_role_policy_propagation]',
      );
      // Re-waits when the policy changes, e.g. a connection generator appends
      // statements the check depends on.
      expect(module).toContain(
        'policy = aws_iam_role_policy.gateway_role_policy.policy',
      );
    });

    it('protects the gateway with a regional WAF web ACL by default', () => {
      const module = tree
        .read(
          'packages/common/terraform/src/app/gateways/my-gateway/my-gateway.tf',
        )!
        .toString();
      expect(module).toContain('variable "enable_waf"');
      expect(module).toContain('resource "aws_wafv2_web_acl" "gateway_waf"');
      expect(module).toContain('scope = "REGIONAL"');
      // Associated with the gateway's own ARN.
      expect(module).toContain(
        'resource "aws_wafv2_web_acl_association" "gateway_waf"',
      );
      expect(module).toContain(
        'resource_arn = aws_bedrockagentcore_gateway.this.gateway_arn',
      );
      // Default AWS managed rule groups + `aws-waf-logs-` logging.
      expect(module).toContain('AWSManagedRulesCommonRuleSet');
      expect(module).toContain('AWSManagedRulesKnownBadInputsRuleSet');
      expect(module).toContain(
        'resource "aws_wafv2_web_acl_logging_configuration" "gateway_waf_logging"',
      );
      expect(module).toContain('aws-waf-logs-');
    });

    it('emits a tool_dependencies-gated readiness probe routed through gateway_url', () => {
      const module = tree
        .read(
          'packages/common/terraform/src/app/gateways/my-gateway/my-gateway.tf',
        )!
        .toString();
      // The probe only runs when this gateway is aggregated by another.
      expect(module).toContain('variable "tool_dependencies"');
      expect(module).toContain('resource "null_resource" "gateway_ready"');
      expect(module).toContain(
        'count = length(var.tool_dependencies) > 0 ? 1 : 0',
      );
      // gateway_url flows through the probe so consumers wait for readiness.
      expect(module).toContain(
        'null_resource.gateway_ready[0].triggers.gateway_url',
      );
    });

    // The script runs in the shared terraform project, which has no
    // package.json, so it resolves ejs from the workspace root.
    describe('render-cedar.cjs', () => {
      const GATEWAY_ARN =
        'arn:aws:bedrock-agentcore:us-west-2:123456789012:gateway/MyGateway-1a2b3c4d';

      it('declares ejs at the workspace root, not the gateway project', () => {
        const root = JSON.parse(tree.read('package.json', 'utf-8')!);
        expect({
          ...root.dependencies,
          ...root.devDependencies,
        }).toHaveProperty('ejs');

        const gateway = JSON.parse(
          tree.read('packages/my-gateway/package.json', 'utf-8')!,
        );
        expect({
          ...gateway.dependencies,
          ...gateway.devDependencies,
        }).not.toHaveProperty('ejs');
      });

      // Run as apply does: from the module directory, query on stdin, with ejs
      // reachable only from the root manifest. NODE_PATH is cleared so pnpm's
      // bin shims can't supply a copy from the hoisted virtual store.
      it('resolves ejs from the workspace root and renders the vended policy', () => {
        const root = mkdtempSync(join(tmpdir(), 'render-cedar-'));
        const moduleDir = join(
          root,
          'packages/common/terraform/src/app/gateways/my-gateway',
        );
        mkdirSync(moduleDir, { recursive: true });
        writeFileSync(
          join(root, 'package.json'),
          JSON.stringify({ name: 'root', private: true }),
        );
        // Stand in for the installed root node_modules/ejs.
        const ejsDir = join(root, 'node_modules', 'ejs');
        mkdirSync(ejsDir, { recursive: true });
        writeFileSync(
          join(ejsDir, 'package.json'),
          JSON.stringify({ name: 'ejs', version: '6.0.1', main: 'index.js' }),
        );
        writeFileSync(
          join(ejsDir, 'index.js'),
          // Minimal stand-in for ejs.render covering `<%= name %>`.
          'exports.render = (s, v) => s.replace(/<%=\\s*([A-Za-z_$][\\w$]*)\\s*%>/g, (m, k) => String(v[k]));\n',
        );

        const scriptPath = join(moduleDir, 'render-cedar.cjs');
        const policyPath = join(root, 'permit-all.cedar');
        writeFileSync(
          scriptPath,
          tree
            .read(
              'packages/common/terraform/src/app/gateways/my-gateway/render-cedar.cjs',
            )!
            .toString(),
        );
        writeFileSync(
          policyPath,
          tree
            .read('packages/my-gateway/policies/permit-all.cedar')!
            .toString(),
        );

        const result = spawnSync(process.execPath, [scriptPath], {
          cwd: moduleDir,
          input: JSON.stringify({
            template: policyPath,
            gatewayArn: GATEWAY_ARN,
            accountId: '123456789012',
          }),
          encoding: 'utf-8',
          env: { ...process.env, NODE_PATH: '' },
        });

        expect(result.stderr).not.toContain('Cannot find module');
        expect(result.status).toBe(0);
        const { rendered } = JSON.parse(result.stdout);
        expect(rendered).toContain(`AgentCore::Gateway::"${GATEWAY_ARN}"`);
        expect(rendered).toContain('123456789012');
        expect(rendered).not.toContain('<%=');
      });
    });
  });

  describe('auth: cognito', () => {
    it('records auth=cognito in project metadata', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        auth: 'cognito',
        iac: 'cdk',
      });
      const config = readProjectConfiguration(tree, '@proj/my-gateway');
      expect((config.metadata as any).auth).toBe('cognito');
    });

    it('wires the CDK gateway with a Cognito JWT authorizer and identity prop', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        auth: 'cognito',
        iac: 'cdk',
      });
      const app = tree
        .read(
          'packages/common/constructs/src/app/gateways/my-gateway/my-gateway.ts',
        )!
        .toString();
      // Cognito makes props (and its required `identity`) mandatory.
      expect(app).toContain(
        'constructor(scope: Construct, id: string, props: MyGatewayProps)',
      );
      expect(app).toContain('userPool: IUserPool');
      expect(app).toContain('userPoolClient: IUserPoolClient');
      expect(app).toContain('const { identity, ...restProps } = props;');
      expect(app).toContain('authorizer: GatewayAuthorizer.usingCognito({');
      expect(app).toContain('userPool: identity.userPool');
      expect(app).toContain('allowedClients: [identity.userPoolClient]');
    });

    it('leaves the shared core construct auth-agnostic (IAM default) so gateways can mix auth types', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        auth: 'cognito',
        iac: 'cdk',
      });
      const construct = tree
        .read(
          'packages/common/constructs/src/core/agentcore-gateway/agentcore-gateway.ts',
        )!
        .toString();
      expect(construct).toContain(
        'props?.authorizer ?? agentcore.GatewayAuthorizer.usingAwsIam()',
      );
    });

    it('configures the Terraform gateway with a CUSTOM_JWT authorizer + Cognito discovery URL', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        auth: 'cognito',
        iac: 'terraform',
      });
      const module = tree
        .read(
          'packages/common/terraform/src/app/gateways/my-gateway/my-gateway.tf',
        )!
        .toString();
      expect(module).toContain('authorizer_type = "CUSTOM_JWT"');
      expect(module).toContain('custom_jwt_authorizer {');
      expect(module).toContain('.well-known/openid-configuration');
      expect(module).toContain('allowed_clients = var.user_pool_client_ids');
      expect(module).toContain('variable "user_pool_id"');
      expect(module).toContain('variable "user_pool_client_ids"');
    });

    it('ships an OAuthUser permit-all Cedar policy for cognito gateways', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        auth: 'cognito',
        iac: 'cdk',
      });
      const permitAll = tree
        .read('packages/my-gateway/policies/permit-all.cedar')!
        .toString();
      expect(permitAll).toContain('AgentCore::OAuthUser');
      expect(permitAll).not.toContain('AgentCore::IamEntity');
      expect(permitAll).toContain('<%= gatewayArn %>');
    });
  });

  describe('Cedar policy templates', () => {
    beforeEach(async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'cdk',
      });
    });

    it('ships a permit-all.cedar scoped to the gateway ARN via ejs tokens', () => {
      const permitAll = tree
        .read('packages/my-gateway/policies/permit-all.cedar')!
        .toString();
      expect(permitAll).toMatch(/permit\s*\(/);
      expect(permitAll).toContain('<%= gatewayArn %>');
      expect(permitAll).toContain('AgentCore::Gateway');
      // IAM is the default, so the default policy matches IAM principals.
      expect(permitAll).toContain('AgentCore::IamEntity');
    });

    it('includes a policies README describing conventions and ENFORCE mode', () => {
      const readme = tree
        .read('packages/my-gateway/policies/README.md')!
        .toString();
      expect(readme).toContain('ENFORCE');
      expect(readme.toLowerCase()).toContain('cedar');
    });
  });

  describe('cedarPolicy: false', () => {
    beforeEach(async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'cdk',
        cedarPolicy: false,
      });
    });

    it('omits the policies directory', () => {
      expect(tree.exists('packages/my-gateway/policies')).toBe(false);
      expect(tree.exists('packages/my-gateway/local-dev.ts')).toBe(true);
    });

    it('omits the cedar policy path from the CDK construct', () => {
      const construct = tree
        .read(
          'packages/common/constructs/src/app/gateways/my-gateway/my-gateway.ts',
        )!
        .toString();
      expect(construct).not.toContain('cedarPolicyPath');
      expect(construct).toContain('extends AgentCoreGateway');
    });

    it('exposes the full base props (no cedarPolicyPath to omit)', () => {
      const construct = tree
        .read(
          'packages/common/constructs/src/app/gateways/my-gateway/my-gateway.ts',
        )!
        .toString();
      // Without Cedar there is no internally-managed cedarPolicyPath to omit;
      // protocol stays managed by the generator.
      expect(construct).toContain(
        "export type MyGatewayProps = Omit<AgentCoreGatewayProps, 'protocol'>",
      );
      expect(construct).toContain(
        'constructor(scope: Construct, id: string, props?: MyGatewayProps)',
      );
      expect(construct).toContain('...props,');
    });
  });

  describe('cedarPolicy: false (terraform)', () => {
    it('omits the policy engine and render script from the terraform module', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'terraform',
        cedarPolicy: false,
      });
      const module = tree
        .read(
          'packages/common/terraform/src/app/gateways/my-gateway/my-gateway.tf',
        )!
        .toString();
      expect(module).not.toContain('policy_engine');
      expect(module).not.toContain('render-cedar');
      expect(module).toContain('aws_bedrockagentcore_gateway');
      // policy_dependencies orders Cedar policies against target registration,
      // so it goes with the policy engine; tool_dependencies gates gateway_url
      // on target readiness and applies to any mcp gateway.
      expect(module).not.toContain('policy_dependencies');
      expect(module).toContain('tool_dependencies');
      expect(
        tree.exists(
          'packages/common/terraform/src/app/gateways/my-gateway/render-cedar.cjs',
        ),
      ).toBe(false);
    });
  });

  describe('protocol: http', () => {
    it('scaffolds a proxying local gateway with no Cedar policies', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'cdk',
        protocol: 'http',
      });

      const localDev = tree.read('packages/my-gateway/local-dev.ts', 'utf-8');
      expect(localDev).toContain('ATTACHED_AGENTS');
      expect(localDev).not.toContain('ATTACHED_MCP_SERVERS');
      // Cedar policies authorize MCP tool actions, which an http gateway has
      // none of.
      expect(tree.exists('packages/my-gateway/policies/permit-all.cedar')).toBe(
        false,
      );

      const config = readProjectConfiguration(tree, '@proj/my-gateway');
      expect((config.metadata as any).protocol).toBe('http');
    });

    it('wires the CDK construct with the http protocol', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'cdk',
        protocol: 'http',
      });

      const construct = tree.read(
        'packages/common/constructs/src/app/gateways/my-gateway/my-gateway.ts',
        'utf-8',
      );
      expect(construct).toContain(`protocol: 'http'`);
      expect(construct).toMatchSnapshot('my-gateway.ts');

      const coreConstruct = tree.read(
        'packages/common/constructs/src/core/agentcore-gateway/agentcore-gateway.ts',
        'utf-8',
      );
      expect(coreConstruct).toContain('addAgent(');
      expect(coreConstruct).toContain('addAgentTarget(');
      expect(coreConstruct).toContain(
        `addPropertyDeletionOverride('ProtocolType')`,
      );
    });

    it('omits protocol_type from the Terraform gateway', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'terraform',
        protocol: 'http',
      });

      const module = tree.read(
        'packages/common/terraform/src/app/gateways/my-gateway/my-gateway.tf',
        'utf-8',
      );
      expect(module).not.toContain('protocol_type');
      expect(module).not.toContain('tool_dependencies');
      expect(module).toMatchSnapshot('my-gateway.tf');
    });
  });

  describe('infra: none', () => {
    it('skips all infrastructure, then adds it on re-run with infra=agentcore', async () => {
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'cdk',
        infra: 'none',
      });

      expect(tree.exists('packages/my-gateway/local-dev.ts')).toBe(true);
      expect(
        tree.exists(
          'packages/common/constructs/src/app/gateways/my-gateway/my-gateway.ts',
        ),
      ).toBe(false);

      // Upgrade: re-run with infra=agentcore vends the construct
      await agentcoreGatewayGenerator(tree, {
        name: 'my-gateway',
        iac: 'cdk',
        infra: 'agentcore',
      });
      expect(
        tree.exists(
          'packages/common/constructs/src/app/gateways/my-gateway/my-gateway.ts',
        ),
      ).toBe(true);
      // Project metadata is intact after the upgrade
      const config = readProjectConfiguration(tree, '@proj/my-gateway');
      expect((config.metadata as any).generator).toBe(
        AGENTCORE_GATEWAY_GENERATOR_INFO.id,
      );
    });
  });
});
