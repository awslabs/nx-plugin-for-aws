/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { runCLI } from '../utils';

interface RunCliOpts {
  cwd: string;
  env: Record<string, string>;
}

/**
 * Runs the generator matrix that both the CDK and Terraform smoke tests
 * must cover. Generators inherit the `iac` selected when the
 * workspace was created, so there's a single place to add a new generator
 * and both the `cdk-deploy` and `terraform-deploy` e2e pipelines exercise it.
 *
 * By default every generator runs with `--prefer-install-dependencies=false`
 * so the dependency install happens once (via `runInstall` after the matrix)
 * rather than after every generator. Generators still install on their own when
 * skipping would leave a graph-critical dependency unresolvable (e.g. a website
 * whose generated `vite.config.mts` imports `@tailwindcss/vite`), so the next
 * generator can still compute the Nx project graph.
 *
 * Pass `{ preferInstallDependencies: true }` to install after every generator
 * instead — the idempotency test needs this so lockfiles (including `uv.lock`)
 * are fully synced before it snapshots the workspace.
 *
 * In the deferred mode the manifests deliberately run ahead of the lockfile
 * between generators. pnpm 11.24.0 through 11.28.2 checks that before every
 * `pnpm exec nx` and, under CI, tries a frozen install that fails with
 * ERR_PNPM_OUTDATED_LOCKFILE; pnpm 11.28.5 and later only warn. Disable that
 * check for this function's own commands until the failing range is no longer
 * supported. The caller's `opts` is copied, never mutated: its later explicit
 * install, sync and build keep pnpm's default verification.
 */
export const runGeneratorMatrix = async (
  callerOpts: RunCliOpts,
  {
    preferInstallDependencies = false,
    iac = 'cdk',
  }: { preferInstallDependencies?: boolean; iac?: 'cdk' | 'terraform' } = {},
) => {
  const deferFlag = preferInstallDependencies
    ? ''
    : ' --prefer-install-dependencies=false';
  const opts: RunCliOpts = preferInstallDependencies
    ? callerOpts
    : {
        ...callerOpts,
        env: { ...callerOpts.env, PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false' },
      };
  // Websites (with and without TanStack Router), plus auth on each.
  await runCLI(
    `generate @aws/nx-plugin:ts#website --name=website --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#website --name=website-no-router --tanstackRouter=false --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#docs --name=docs-site --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#website#auth --project=@e2e-test/website --cognitoDomain=test --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#website#auth --project=@e2e-test/website-no-router --cognitoDomain=test-no-router --federation=oidc --no-interactive${deferFlag}`,
    opts,
  );

  // tRPC APIs — REST + HTTP variants.
  await runCLI(
    `generate @aws/nx-plugin:ts#api --name=my-api --infra=rest-lambda --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#api --name=my-api-http --infra=http-lambda --no-interactive${deferFlag}`,
    opts,
  );

  // tRPC APIs using the shared integration pattern — the APIs above take the
  // default `isolated` pattern, so both are covered.
  await runCLI(
    `generate @aws/nx-plugin:ts#api --name=my-api-shared --infra=rest-lambda --integrationPattern=shared --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#api --name=my-api-shared-http --infra=http-lambda --integrationPattern=shared --no-interactive${deferFlag}`,
    opts,
  );

  // tRPC APIs with Custom auth — REST + HTTP variants.
  await runCLI(
    `generate @aws/nx-plugin:ts#api --name=my-api-custom --infra=rest-lambda --auth=custom --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#api --name=my-api-custom-http --infra=http-lambda --auth=custom --no-interactive${deferFlag}`,
    opts,
  );

  // Website -> tRPC API connections
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/website --targetProject=@e2e-test/my-api --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/website-no-router --targetProject=@e2e-test/my-api --no-interactive${deferFlag}`,
    opts,
  );

  // oRPC APIs — REST + HTTP, shared integration, and Custom auth variants.
  await runCLI(
    `generate @aws/nx-plugin:ts#api --name=my-orpc-api --framework=orpc --infra=rest-lambda --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#api --name=my-orpc-api-http --framework=orpc --infra=http-lambda --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#api --name=my-orpc-api-shared --framework=orpc --infra=rest-lambda --integrationPattern=shared --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#api --name=my-orpc-api-custom --framework=orpc --infra=rest-lambda --auth=custom --no-interactive${deferFlag}`,
    opts,
  );

  // Website -> oRPC API connection
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/website --targetProject=@e2e-test/my-orpc-api --no-interactive${deferFlag}`,
    opts,
  );

  // Python FastAPI — REST + HTTP variants.
  await runCLI(
    `generate @aws/nx-plugin:py#api --name=py-api --infra=rest-lambda --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#api --name=py-api-http --infra=http-lambda --no-interactive${deferFlag}`,
    opts,
  );

  // Python FastAPI with Custom auth — REST + HTTP variants.
  await runCLI(
    `generate @aws/nx-plugin:py#api --name=py-api-custom --infra=rest-lambda --auth=custom --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#api --name=py-api-custom-http --infra=http-lambda --auth=custom --no-interactive${deferFlag}`,
    opts,
  );

  // APIs hosted as container services on Amazon ECS, one per framework. Only
  // the CDK provider implements `http-ecs`. Nothing beyond `--infra` is
  // passed: the integration pattern defaults to `shared` for this infra, and
  // the lane covers that default being resolved by the generator rather than
  // by the caller. `infra-with-stages`, the second CDK app, instantiates both,
  // so the build synthesises their load balancers and checkov scans them
  // without `cdk-deploy` deploying them
  // (`../files/application-stack-ecs.ts.template`).
  if (iac === 'cdk') {
    await runCLI(
      `generate @aws/nx-plugin:ts#api --name=my-api-ecs --infra=http-ecs --no-interactive${deferFlag}`,
      opts,
    );
    await runCLI(
      `generate @aws/nx-plugin:py#api --name=py-api-ecs --infra=http-ecs --no-interactive${deferFlag}`,
      opts,
    );
  }

  // Python project + lambda function.
  await runCLI(
    `generate @aws/nx-plugin:py#project --name=py-project --type=application --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#lambda-function --project=e2e_test.py_project --name=my-function --event=Any --no-interactive${deferFlag}`,
    opts,
  );

  // Python MCP + Strands agent (hosted on AgentCore).
  await runCLI(
    `generate @aws/nx-plugin:py#mcp-server --project=py_project --name=my-mcp-server --infra=agentcore --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#mcp-server --project=py_project --name=ecr-mcp-server --infra=agentcore-ecr --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#agent --project=py_project --name=my-agent --infra=agentcore --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#agent --project=py_project --name=my-py-ecr-agent --infra=agentcore-ecr --no-interactive${deferFlag}`,
    opts,
  );
  // Guard the default Python agent, which has AgentCore infrastructure.
  await runCLI(
    `generate @aws/nx-plugin:py#agent#guardrails --project=py_project --agent=my-agent --no-interactive`,
    opts,
  );

  // TypeScript project + lambda function.
  await runCLI(
    `generate @aws/nx-plugin:ts#project --name=ts-project --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#lambda-function --project=ts-project --name=my-function --event=Any --no-interactive${deferFlag}`,
    opts,
  );

  // TypeScript MCP servers — uninfra'd (None) and hosted on AgentCore.
  await runCLI(
    `generate @aws/nx-plugin:ts#mcp-server --project=ts-project --name=my-mcp-server --infra=none --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#mcp-server --project=ts-project --name=hosted-mcp-server --infra=agentcore --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#mcp-server --project=ts-project --name=ecr-mcp-server --infra=agentcore-ecr --no-interactive${deferFlag}`,
    opts,
  );

  // OAuth DCR proxy for Cognito-authenticated MCP servers — iacProvider inherited.
  await runCLI(
    `generate @aws/nx-plugin:ts#dcr-proxy --name=my-dcr-proxy --no-interactive${deferFlag}`,
    opts,
  );

  // TypeScript Strands agents — uninfra'd (None) and hosted (HTTP + A2A).
  await runCLI(
    `generate @aws/nx-plugin:ts#agent --project=ts-project --name=my-ts-agent --infra=none --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#agent --project=ts-project --infra=agentcore --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#agent --project=ts-project --name=my-ts-ecr-agent --infra=agentcore-ecr --no-interactive${deferFlag}`,
    opts,
  );

  // A2A protocol agents (TypeScript + Python).
  await runCLI(
    `generate @aws/nx-plugin:ts#agent --project=ts-project --name=my-ts-a2a-agent --protocol=a2a --infra=agentcore --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#agent --project=py_project --name=my-py-a2a-agent --protocol=a2a --infra=agentcore --no-interactive${deferFlag}`,
    opts,
  );

  // Cognito-auth variants to cover the A2A + Cognito permutation.
  await runCLI(
    `generate @aws/nx-plugin:ts#agent --project=ts-project --name=my-ts-a2a-agent-cognito --protocol=a2a --auth=cognito --infra=agentcore --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#agent --project=py_project --name=my-py-a2a-agent-cognito --protocol=a2a --auth=cognito --infra=agentcore --no-interactive${deferFlag}`,
    opts,
  );

  // AG-UI protocol agents (TypeScript Strands, Python Strands, Python LangChain).
  await runCLI(
    `generate @aws/nx-plugin:ts#agent --project=ts-project --name=my-ts-agui-agent --protocol=ag-ui --infra=agentcore --no-interactive${deferFlag}`,
    opts,
  );
  // Guard the default agent, which has AgentCore infrastructure.
  await runCLI(
    `generate @aws/nx-plugin:ts#agent#guardrails --project=ts-project --agent=agent --no-interactive`,
    opts,
  );
  // Container services on ECS, one per language. Each is the source of its
  // language's data connections.
  //
  // The TypeScript one pins ARM64 and the Python one takes the default, which
  // is the runner's own architecture: between them one image of each
  // architecture is built, bundled and scanned on every lane that generates
  // this matrix. CI runners are x86_64 and `init-monorepo` registers the QEMU
  // handlers the ARM64 build needs.
  await runCLI(
    `generate @aws/nx-plugin:ts#container --project=ts-project --name=my-ts-container --architecture=ARM64 --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#container --project=py_project --name=my-py-container --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#agent#eval --project=ts-project --agent=my-ts-agent --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#agent --project=py_project --name=my-py-agui-agent --protocol=ag-ui --infra=agentcore --no-interactive${deferFlag}`,
    opts,
  );
  // Python LangChain agents across all three protocols, deployed on AgentCore so
  // the smoke tests cover building, bundling and deploying a langchain runtime.
  // LangChain pulls a large dependency closure (langchain + langgraph), so these
  // live in their own project — co-locating them with the zip-bundled
  // `py-project/my-function` Lambda would push that Lambda past the 250 MB
  // unzipped limit, since the bundle exports the whole package's deps.
  await runCLI(
    `generate @aws/nx-plugin:py#project --name=py-langchain-project --type=application --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#agent --project=py_langchain_project --name=my-py-langchain-agent --framework=langchain --protocol=ag-ui --infra=agentcore --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#agent --project=py_langchain_project --name=my-py-langchain-http-agent --framework=langchain --protocol=http --infra=agentcore --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#agent --project=py_langchain_project --name=my-py-langchain-a2a-agent --framework=langchain --protocol=a2a --infra=agentcore --no-interactive${deferFlag}`,
    opts,
  );

  if (iac === 'cdk') {
    await runCLI(
      `generate @aws/nx-plugin:py#project --name=py-langfuse-project --type=application --no-interactive${deferFlag}`,
      opts,
    );
    await runCLI(
      `generate @aws/nx-plugin:py#agent --project=py_langfuse_project --framework=strands --protocol=http --infra=agentcore --iac=cdk --auth=iam --session=in-memory --no-interactive${deferFlag}`,
      opts,
    );
    await runCLI(
      `generate @aws/nx-plugin:observability#langfuse --project=py_langfuse_project --host=https://langfuse.example.com --secretArn=arn:aws:secretsmanager:us-east-1:123456789012:secret:langfuse-abcdef --no-interactive${deferFlag}`,
      opts,
    );
    // The application stack does not instantiate this build-only agent.
  }

  // Website <-> FastAPI connection
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=website --targetProject=py_api --no-interactive${deferFlag}`,
    opts,
  );

  // Smithy API + connection
  await runCLI(
    `generate @aws/nx-plugin:ts#api --framework=smithy --name=my-smithy-api --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=website --targetProject=my-smithy-api --no-interactive${deferFlag}`,
    opts,
  );

  // Smithy shape library. Depending on one is a documented set of edits to the
  // consuming project rather than a generator, so the matrix covers generating
  // and building a library; `smithy-api` covers consuming one.
  await runCLI(
    `generate @aws/nx-plugin:smithy#project --name=my-shapes --type=shapes --no-interactive${deferFlag}`,
    opts,
  );

  // Agent <-> MCP server connections.
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=ts-project --sourceComponent=agent --targetProject=ts-project --targetComponent=hosted-mcp-server --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=ts-project --sourceComponent=my-ts-agui-agent --targetProject=ts-project --targetComponent=hosted-mcp-server --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=ts-project --sourceComponent=agent --targetProject=py_project --targetComponent=my-mcp-server --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-agent --targetProject=py_project --targetComponent=my-mcp-server --no-interactive${deferFlag}`,
    opts,
  );
  // LangChain agent -> Python MCP server (langchain-mcp-adapters tool loading).
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_langchain_project --sourceComponent=my-py-langchain-agent --targetProject=py_project --targetComponent=my-mcp-server --no-interactive${deferFlag}`,
    opts,
  );

  // HTTP agent <-> A2A agent connections (4 permutations)
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=ts-project --sourceComponent=agent --targetProject=ts-project --targetComponent=my-ts-a2a-agent --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=ts-project --sourceComponent=agent --targetProject=py_project --targetComponent=my-py-a2a-agent --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-agent --targetProject=ts-project --targetComponent=my-ts-a2a-agent --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-agent --targetProject=py_project --targetComponent=my-py-a2a-agent --no-interactive${deferFlag}`,
    opts,
  );
  // LangChain (AG-UI) agent -> Python A2A agent: delegates to a remote agent as
  // a langchain tool (reusing the framework-agnostic A2A transport).
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_langchain_project --sourceComponent=my-py-langchain-agent --targetProject=py_project --targetComponent=my-py-a2a-agent --no-interactive${deferFlag}`,
    opts,
  );

  // AgentCore Gateway + the four connection edges (ts/py agent -> gateway,
  // gateway -> ts/py mcp-server) so each smoke test exercises a deployable
  // gateway with multiple MCP server targets fronting both agent runtimes.
  await runCLI(
    `generate @aws/nx-plugin:agentcore-gateway --name=my-gateway --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=ts-project --sourceComponent=agent --targetProject=@e2e-test/my-gateway --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-agent --targetProject=@e2e-test/my-gateway --no-interactive${deferFlag}`,
    opts,
  );
  // LangChain agent -> gateway (langchain gateway MCP client).
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_langchain_project --sourceComponent=my-py-langchain-agent --targetProject=@e2e-test/my-gateway --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/my-gateway --targetProject=ts-project --targetComponent=hosted-mcp-server --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/my-gateway --targetProject=py_project --targetComponent=my-mcp-server --no-interactive${deferFlag}`,
    opts,
  );

  // A parent gateway fronting my-gateway, exercising the
  // gateway -> gateway connection edge (chained gateways).
  await runCLI(
    `generate @aws/nx-plugin:agentcore-gateway --name=parent-gateway --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/parent-gateway --targetProject=@e2e-test/my-gateway --no-interactive${deferFlag}`,
    opts,
  );

  // AgentCore Harness — standalone invocation project + native Harness
  // infrastructure (inherited IaC provider, so both the CDK and Terraform
  // smoke tests compile/validate the generated output). Harness -> Gateway
  // and Harness -> MCP connections are follow-up generators and intentionally
  // not part of the matrix yet.
  await runCLI(
    `generate @aws/nx-plugin:agentcore-harness --name=my-harness --no-interactive${deferFlag}`,
    opts,
  );

  // An http-protocol gateway fronting agent runtime targets (every supported
  // protocol permutation: ts ag-ui + a2a, py ag-ui + http + a2a), plus the
  // website -> gateway connection so the browser reaches the fronted AG-UI
  // agent through the gateway.
  await runCLI(
    `generate @aws/nx-plugin:agentcore-gateway --name=agent-gateway --protocol=http --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/agent-gateway --targetProject=ts-project --targetComponent=my-ts-agui-agent --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/agent-gateway --targetProject=ts-project --targetComponent=my-ts-a2a-agent --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/agent-gateway --targetProject=py_project --targetComponent=my-py-agui-agent --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/agent-gateway --targetProject=py_project --targetComponent=my-agent --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/agent-gateway --targetProject=py_project --targetComponent=my-py-a2a-agent --no-interactive${deferFlag}`,
    opts,
  );
  // website-no-router rather than website: the latter already connects to the
  // AG-UI agents directly, so its hooks exist and would be kept as-is; a
  // fresh website generates the gateway-routed hooks.
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/website-no-router --targetProject=@e2e-test/agent-gateway --no-interactive${deferFlag}`,
    opts,
  );

  // Website -> agent connections (TypeScript HTTP, TypeScript AG-UI, Python HTTP, Python AG-UI/CopilotKit)
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/website --targetProject=ts-project --targetComponent=agent --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/website --targetProject=ts-project --targetComponent=my-ts-agui-agent --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/website --targetProject=py_project --targetComponent=my-agent --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/website --targetProject=py_project --targetComponent=my-py-agui-agent --no-interactive${deferFlag}`,
    opts,
  );
  // Website -> Python LangChain (AG-UI/CopilotKit) agent.
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/website --targetProject=py_langchain_project --targetComponent=my-py-langchain-agent --no-interactive${deferFlag}`,
    opts,
  );
  // Website -> Python LangChain HTTP agent (OpenAPI client, like the Strands
  // Python HTTP agent — exercises the langchain http protocol from the browser).
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=@e2e-test/website --targetProject=py_langchain_project --targetComponent=my-py-langchain-http-agent --no-interactive${deferFlag}`,
    opts,
  );

  // DynamoDB table — iacProvider inherited.
  await runCLI(
    `generate @aws/nx-plugin:ts#dynamodb --name=my-table --no-interactive${deferFlag}`,
    opts,
  );

  // DynamoDB connections — tRPC, Smithy, TS agent, TS MCP server.
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=my-api --targetProject=@e2e-test/my-table --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=my-smithy-api --targetProject=@e2e-test/my-table --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=ts-project --sourceComponent=my-ts-agent --targetProject=@e2e-test/my-table --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=ts-project --sourceComponent=my-mcp-server --targetProject=@e2e-test/my-table --no-interactive${deferFlag}`,
    opts,
  );

  // Python DynamoDB table — iacProvider inherited.
  await runCLI(
    `generate @aws/nx-plugin:py#dynamodb --name=my-py-table --no-interactive${deferFlag}`,
    opts,
  );

  // Python DynamoDB connections — FastAPI, py agent, py MCP server.
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_api --targetProject=my_py_table --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-agent --targetProject=my_py_table --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-mcp-server --targetProject=my_py_table --no-interactive${deferFlag}`,
    opts,
  );
  // LangChain agent -> DynamoDB table (framework-agnostic workspace + dev wiring).
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_langchain_project --sourceComponent=my-py-langchain-http-agent --targetProject=my_py_table --no-interactive${deferFlag}`,
    opts,
  );

  // Relational databases (Aurora + Prisma) — PostgreSQL and MySQL, iacProvider inherited.
  await runCLI(
    `generate @aws/nx-plugin:ts#rdb --name=postgres-db --infra=aurora --engine=postgres --framework=prisma --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#rdb --name=my-sql-db --infra=aurora --engine=mysql --framework=prisma --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#rdb --name=py-postgres-db --infra=aurora --engine=postgres --framework=sqlmodel --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:py#rdb --name=py-mysql-db --infra=aurora --engine=mysql --framework=sqlmodel --no-interactive${deferFlag}`,
    opts,
  );

  // Python RDB connections — FastAPI, py agent, py MCP server.
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_api --targetProject=py_postgres_db --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-agent --targetProject=py_postgres_db --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-mcp-server --targetProject=py_postgres_db --no-interactive${deferFlag}`,
    opts,
  );

  // Container service connections: each service -> its language's rdb and
  // DynamoDB project.
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=ts-project --sourceComponent=my-ts-container --targetProject=postgres-db --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-py-container --targetProject=py_postgres_db --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=ts-project --sourceComponent=my-ts-container --targetProject=@e2e-test/my-table --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:connection --sourceProject=py_project --sourceComponent=my-py-container --targetProject=my_py_table --no-interactive${deferFlag}`,
    opts,
  );

  await runCLI(
    `generate @aws/nx-plugin:license --no-interactive${deferFlag}`,
    opts,
  );

  // Nx plugin + a custom generator (pure TS, not tied to IaC provider)
  await runCLI(
    `generate @aws/nx-plugin:ts#nx-plugin --name=plugin --directory=tools --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#nx-generator --project=@e2e-test/plugin --name=my#generator --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @e2e-test/plugin:my#generator --exampleOption=test --no-interactive${deferFlag}`,
    opts,
  );
  // A migration of each kind, so the scaffolded codemods compile and the
  // plugin's migrations.json (created by the first run) registers all three.
  await runCLI(
    `generate @aws/nx-plugin:ts#nx-migration --project=@e2e-test/plugin --name=rename-foo-target --description="Rename the foo target to bar" --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#nx-migration --project=@e2e-test/plugin --name=migrate-custom-handlers --description="Update custom handlers for the new API" --kind=agentic --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:ts#nx-migration --project=@e2e-test/plugin --name=upgrade-framework --description="Upgrade the framework and reconcile call sites" --kind=hybrid --no-interactive${deferFlag}`,
    opts,
  );
  // Dedicated Python host for architecture-specific Greengrass artifacts.
  await runCLI(
    `generate @aws/nx-plugin:py#project --name=py-greengrass-project --type=application --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:greengrass#component --project=e2e_test.py_greengrass_project --name=my-greengrass-component --language=python --platform=linux-amd64-arm64 --gdkConfig=true --no-interactive${deferFlag}`,
    opts,
  );
  // A dedicated host keeps device bundles independent from Lambda entrypoints.
  await runCLI(
    `generate @aws/nx-plugin:ts#project --name=ts-greengrass-project --no-interactive${deferFlag}`,
    opts,
  );
  await runCLI(
    `generate @aws/nx-plugin:greengrass#component --project=ts-greengrass-project --name=my-ts-greengrass-component --language=typescript --ipc=true --platform=linux-amd64-arm64 --componentVersion=1.0.0 --no-interactive${deferFlag}`,
    opts,
  );
};
