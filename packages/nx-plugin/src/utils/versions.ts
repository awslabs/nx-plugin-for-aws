/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  type DeclaredPy,
  type DeclaredTs,
  type DependencyDeclaration,
  declaredNames,
} from './declared-dependencies.js';

/**
 * Versons for TypeScript dependencies added by generators
 */
export const TS_VERSIONS = {
  '@a2a-js/sdk': '0.3.14',
  '@aws/aws-distro-opentelemetry-node-autoinstrumentation': '0.15.0',
  // Pinned above the version the ADOT autoinstrumentation package resolves
  // transitively (2.8.0) to clear CVE-2026-59892 (HIGH).
  '@opentelemetry/propagator-jaeger': '2.12.2',
  // Overridden in the vended agent/MCP image builds to clear CVE-2026-14257
  // (HIGH) in brace-expansion: minimatch 10 is the lowest major depending on
  // brace-expansion 5.x, the only line Trivy's `< 5.0.8` advisory range treats
  // as fixed. Overriding brace-expansion directly is not viable — 5.x drops the
  // CommonJS default export that minimatch 9 calls.
  minimatch: '11.0.27',
  // All three overridden in the vended RDB migration image build, which
  // installs the prisma CLI to run migrations: its own dependencies resolve
  // deepmerge-ts below the CVE-2026-40345 fix (HIGH), mysql2 below the
  // GHSA-3f6p-5ww8-9rcr fix (HIGH), and effect below the CVE-2026-121707 fix
  // (HIGH). None is imported by the handler, which drives the schema engine.
  'deepmerge-ts': '8.0.3',
  mysql2: '3.27.0',
  effect: '3.22.6',
  '@aws-sdk/client-dynamodb': '3.1197.0',
  '@aws-sdk/client-api-gateway': '3.1197.0',
  '@aws-sdk/client-iam': '3.1197.0',
  '@aws-sdk/client-bedrock-agentcore': '3.1197.0',
  '@aws-sdk/client-bedrock-runtime': '3.1197.0',
  '@aws-sdk/client-greengrassv2': '3.1197.0',
  '@aws-sdk/client-s3': '3.1197.0',
  '@aws-sdk/client-sts': '3.1197.0',
  '@aws-sdk/client-cognito-identity-provider': '3.1197.0',
  '@aws-sdk/client-cognito-identity': '3.1197.0',
  '@aws-sdk/credential-providers': '3.1197.0',
  '@aws-sdk/credential-provider-cognito-identity': '3.973.2',
  '@aws-sdk/client-secrets-manager': '3.1197.0',
  '@aws-sdk/rds-signer': '3.1197.0',
  '@smithy/server-apigateway': '0.3.6',
  '@smithy/server-node': '0.3.6',
  '@aws-lambda-powertools/logger': '2.38.0',
  '@aws-lambda-powertools/metrics': '2.38.0',
  '@aws-lambda-powertools/parameters': '2.38.0',
  '@aws-lambda-powertools/tracer': '2.38.0',
  '@aws-lambda-powertools/parser': '2.38.0',
  '@aws-sdk/client-appconfig': '3.1197.0',
  '@aws-sdk/client-appconfigdata': '3.1197.0',
  '@middy/core': '7.9.2',
  '@nxlv/python': '23.6.0',
  '@nx-extend/terraform': '10.4.1',
  // These must all hold the same version — see NX_PACKAGES.
  nx: '24.2.1',
  '@nx/devkit': '24.2.1',
  '@nx/js': '24.2.1',
  '@nx/react': '24.2.1',
  '@nx/vite': '24.2.1',
  '@nx/vitest': '24.2.1',
  '@nx/workspace': '24.2.1',
  'create-nx-workspace': '24.2.1',
  '@swc-node/register': '1.12.1',
  '@swc/core': '1.16.32',
  '@modelcontextprotocol/sdk': '1.32.3',
  '@modelcontextprotocol/client': '2.6.0',
  '@modelcontextprotocol/inspector': '2.21.0',
  '@ag-ui/a2ui-toolkit': '0.0.5',
  '@ag-ui/aws-strands': '1.0.3',
  '@ag-ui/client': '1.0.5',
  '@ag-ui/core': '1.0.5',
  '@ag-ui/encoder': '1.0.5',
  'agent-chat-cli': '0.3.0',
  '@copilotkit/react-core': '1.93.2',
  rxjs: '7.8.2',
  '@strands-agents/sdk': '1.30.0',
  '@tanstack/react-router': '1.172.1',
  '@tanstack/router-plugin': '1.170.3',
  '@tanstack/router-generator': '1.169.3',
  '@tanstack/virtual-file-routes': '1.162.1',
  '@tanstack/router-utils': '1.163.1',
  '@cloudscape-design/board-components': '3.0.261',
  '@cloudscape-design/chat-components': '1.0.203',
  '@cloudscape-design/components': '3.0.1442',
  '@cloudscape-design/global-styles': '1.0.73',
  '@tanstack/react-query': '5.108.10',
  '@tanstack/query-core': '5.108.10',
  '@tanstack/react-query-devtools': '5.108.10',
  '@trpc/tanstack-react-query': '11.37.2',
  '@trpc/client': '11.37.2',
  '@trpc/server': '11.37.2',
  '@orpc/client': '1.17.4',
  '@orpc/contract': '1.17.4',
  '@orpc/openapi': '1.17.4',
  '@orpc/server': '1.17.4',
  '@orpc/tanstack-query': '1.17.4',
  '@orpc/zod': '1.17.4',
  '@types/node': '26.6.12',
  '@types/aws-lambda': '8.10.166',
  '@types/cors': '2.8.19',
  '@types/js-yaml': '4.0.9',
  '@types/pg': '8.23.1',
  '@types/ws': '8.18.2',
  '@types/express': '5.0.6',
  '@smithy/config-resolver': '4.7.2',
  '@smithy/node-config-provider': '4.6.2',
  '@smithy/node-http-handler': '4.14.2',
  '@smithy/types': '4.21.0',
  '@vitest/coverage-v8': '5.1.2',
  '@vitest/ui': '5.1.2',
  '@astrojs/react': '6.0.6',
  '@astrojs/starlight': '0.43.4',
  astro: '7.5.3',
  cookie: '2.0.2',
  aws4fetch: '1.0.20',
  'aws-cdk': '2.1152.0',
  'aws-cdk-lib': '2.279.0',
  'aws-iot-device-sdk-v2': '1.28.3',
  'aws-xray-sdk-core': '3.12.0',
  constructs: '10.8.1',
  cors: '2.8.6',
  chalk: '6.0.1',
  'class-variance-authority': '0.7.1',
  cn: '0.5.2',
  commander: '15.1.0',
  electrodb: '3.9.3',
  esbuild: '0.28.2',
  'event-source-polyfill': '1.0.31',
  '@types/event-source-polyfill': '1.0.5',
  '@biomejs/biome': '2.6.12',
  '@prisma/adapter-mariadb': '7.10.1',
  '@prisma/adapter-pg': '7.10.1',
  '@prisma/client': '7.10.1',
  ejs: '6.0.1',
  '@types/ejs': '3.1.5',
  express: '5.3.0',
  'fast-glob': '3.3.3',
  husky: '9.1.7',
  'fs-extra': '11.4.1',
  '@types/fs-extra': '11.0.4',
  'js-yaml': '4.3.3',
  mariadb: '3.5.6',
  mise: '2026.12.19',
  npm: '12.2.3',
  'npm-check-updates': '23.1.1',
  'oidc-client-ts': '3.5.0',
  pg: '8.23.1',
  prisma: '7.10.1',
  promptfoo: '0.128.0',
  'react-oidc-context': '3.3.1',
  react: '19.3.1',
  'react-dom': '19.3.1',
  rolldown: '1.6.0',
  'rolldown-plugin-dts': '0.31.3',
  shx: '0.4.0',
  'simple-git': '4.3.0',
  'source-map-support': '0.5.21',
  'starlight-blog': '0.31.1',
  tailwindcss: '4.3.5',
  '@tailwindcss/vite': '4.3.5',
  tsx: '4.23.16',
  'lucide-react': '1.96.0',
  'radix-ui': '1.10.0',
  shadcn: '4.24.1',
  'tw-animate-css': '1.5.0',
  vite: '8.4.6',
  typescript: '6.0.3',
  vitest: '5.1.2',
  // The `testEnvironment` @nx/vitest writes into every generated config.
  jsdom: '29.1.1',
  zod: '4.6.7',
  ws: '8.23.4',
} as const;
export type ITsDepVersion = keyof typeof TS_VERSIONS;

/**
 * Dependencies that must move as a unit, held at the lowest version proposed
 * across each group by the version update. Members must share a version line.
 *
 * The wasm formatter bindings are dependencies of this repo rather than vended
 * pins, so they are named here but versioned in the manifests.
 */
export const LOCKSTEP_GROUPS = [
  // A duplicate `@ag-ui/client` fails every generated website with TS2322.
  ['@ag-ui/client', '@ag-ui/core', '@ag-ui/encoder'],
  // The wasm bindings format generated files; the CLI checks them.
  ['@biomejs/wasm-nodejs', '@biomejs/biome'],
  ['@astral-sh/ruff-wasm-nodejs', 'ruff'],
  // vitest pins its coverage provider and UI at its own exact version.
  ['vitest', '@vitest/coverage-v8', '@vitest/ui'],
  // All @orpc/* packages release together and share internal symbol contracts.
  [
    '@orpc/client',
    '@orpc/contract',
    '@orpc/openapi',
    '@orpc/server',
    '@orpc/tanstack-query',
    '@orpc/zod',
  ],
] as const satisfies readonly (readonly [string, string, ...string[]])[];

/**
 * Pins the version update sets to the exact `dependencies` of another vended
 * package, as published for the version of it being written. Followers' lockstep
 * group mates move with them. If a peer's published `peerDependencies` reject the
 * result, or a manifest can't be read, all of these pins stay where they are.
 *
 * Use this rather than a lockstep group when the packages don't share a version
 * line.
 */
export const EXACT_DEPENDENCY_PINS = [
  {
    source: '@copilotkit/react-core',
    followers: ['@ag-ui/client', '@ag-ui/core'],
    peers: ['@ag-ui/aws-strands', '@ag-ui/a2ui-toolkit'],
    reason:
      'a second @ag-ui/client copy fails every generated website with TS2322',
  },
  {
    source: '@tanstack/react-query',
    followers: ['@tanstack/query-core'],
    peers: ['@orpc/tanstack-query'],
    reason:
      '@orpc/tanstack-query only peers @tanstack/query-core, so a pin react-query does not depend on installs a second copy that a website install with peers ignored then prunes',
  },
] as const satisfies readonly {
  source: ITsDepVersion;
  followers: readonly [ITsDepVersion, ...ITsDepVersion[]];
  peers: readonly ITsDepVersion[];
  reason: string;
}[];

/**
 * Add versions to the given dependencies, which the declaration must own.
 *
 * @param declaration the calling generator's `DEPENDENCIES`
 */
export const withVersions = <D extends DependencyDeclaration>(
  declaration: D,
  deps: readonly DeclaredTs<D>[],
): Record<string, string> => {
  assertDeclared(declaration.ts, deps, 'ts');
  return Object.fromEntries(
    deps.map((dep) => [dep, TS_VERSIONS[dep as ITsDepVersion]]),
  );
};

/**
 * The `nx` and `@nx/*` packages a generated workspace pins, all of which must
 * hold the same version: a workspace nx even a patch apart hoists a second
 * nested nx, and the two deadlock `nx sync`.
 *
 * Bumping them in a user's workspace requires `packageJsonUpdates` rather than a
 * migration — see `version-upgrade-migration/nx-package-updates.ts`.
 */
export const NX_PACKAGES = [
  'nx',
  '@nx/devkit',
  '@nx/js',
  '@nx/react',
  '@nx/vite',
  '@nx/vitest',
  '@nx/workspace',
] as const satisfies readonly ITsDepVersion[];

/**
 * The nx version the plugin is built against, and the single source of truth
 * for every place a workspace's nx is pinned.
 */
export const NX_VERSION = TS_VERSIONS.nx;

/**
 * Versions for Python dependencies added by generators
 */
export const PY_VERSIONS = {
  'a2a-sdk': '==0.3.26',
  'ag-ui-langgraph': '==0.2.0',
  'ag-ui-protocol': '==0.1.22',
  'ag-ui-strands': '==0.4.1',
  aiosqlite: '==0.22.1',
  'aws-lambda-powertools': '==3.42.2',
  'aws-lambda-powertools[tracer]': '==3.42.2',
  'aws-lambda-powertools[parser]': '==3.42.2',
  'aws-opentelemetry-distro': '==0.24.0',
  awsiotsdk: '==1.31.2',
  'bedrock-agentcore': '==1.30.0',
  boto3: '==1.45.8',
  checkov: '==3.4.18',
  fastapi: '==0.169.1',
  'fastapi[standard]': '==0.169.1',
  httpx: '==0.29.0',
  langchain: '==1.7.1',
  'langchain-aws': '==1.10.4',
  'langchain-mcp-adapters': '==0.3.2',
  langfuse: '==4.18.0',
  langgraph: '==1.3.6',
  'langgraph-checkpoint-aws': '==1.3.2',
  'langgraph-checkpoint-sqlite': '==3.2.0',
  mcp: '==1.30.0',
  'opentelemetry-api': '==1.45.2',
  'opentelemetry-exporter-otlp-proto-http': '==1.45.2',
  'opentelemetry-propagator-aws-xray': '==1.0.2',
  'opentelemetry-sdk': '==1.45.2',
  'opentelemetry-sdk-extension-aws': '==2.1.0',
  'pip-check-updates': '==0.29.0',
  'pip-licenses': '==5.5.5',
  pydantic: '==2.14.4',
  ruff: '==0.17.8',
  'strands-agents': '==1.69.0',
  'strands-agents[a2a]': '==1.69.0',
  ty: '==0.0.89',
  pynamodb: '==6.1.0',
  uvicorn: '==0.58.0',
  sqlmodel: '==0.0.53',
  alembic: '==1.20.1',
  aiomysql: '==0.3.2',
  asyncpg: '==0.32.0',
  // Pinned explicitly: SQLAlchemy's async engine pulls greenlet transitively,
  // and leaving it unpinned lets uv resolve to a just-released version whose
  // platform wheels may not all be published yet (breaking aarch64 installs).
  greenlet: '==3.5.6',
} as const;
export type IPyDepVersion = keyof typeof PY_VERSIONS;

/**
 * Add versions to the given dependencies
 */
export const withPyVersions = <D extends DependencyDeclaration>(
  declaration: D,
  deps: readonly DeclaredPy<D>[],
): string[] => {
  assertDeclared(declaration.py, deps, 'py');
  return deps.map((dep) => `${dep}${PY_VERSIONS[dep as IPyDepVersion]}`);
};

/** Catches undeclared packages that reach here past the type checker. */
const assertDeclared = (
  declared: readonly { readonly name: string }[],
  deps: readonly unknown[],
  kind: 'ts' | 'py',
): void => {
  const names = declaredNames(declared);
  const undeclared = deps.filter((dep) => !names.includes(dep as string));
  if (undeclared.length > 0) {
    throw new Error(
      `Undeclared ${kind} dependencies: ${undeclared.join(', ')}. Add them to the generator's declareDependencies({ ${kind}: [...] }).`,
    );
  }
};

/**
 * Versions for vendored tools
 */
export const VENDORED_VERSIONS = {
  'git-secrets': '1.3.0',
} as const;

/**
 * Versions of Java dependencies added by generators, keyed by Maven coordinate.
 *
 * Every entry is resolved from Maven Central by the version update and named
 * `<group>:<artifact>:<version>` where a generator writes it.
 */
export const JAVA_VERSIONS = {
  'software.amazon.smithy:smithy-model': '1.75.1',
  'software.amazon.smithy:smithy-aws-traits': '1.75.1',
  'software.amazon.smithy:smithy-validation-model': '1.75.1',
  'software.amazon.smithy:smithy-openapi': '1.75.1',
  'software.amazon.smithy.typescript:smithy-aws-typescript-codegen': '0.56.0',
} as const;
export type IJavaVersion = keyof typeof JAVA_VERSIONS;

/** The Maven coordinates the version update resolves, in declaration order. */
export const JAVA_ARTIFACTS = Object.keys(JAVA_VERSIONS) as IJavaVersion[];

/** A Maven coordinate as a dependency names it: `<group>:<artifact>:<version>`. */
export const javaMavenDependency = (artifact: IJavaVersion): string =>
  `${artifact}:${JAVA_VERSIONS[artifact]}`;

/**
 * Versions of tools resolved by mise, keyed by the tool name mise knows.
 *
 * Every entry is checked with `mise latest <tool>` by the version update. Nothing
 * is installed into the workspace: the pin travels in the `project.json` target
 * command, which is what the version sync reaches to move it forward.
 */
export const MISE_VERSIONS = {
  smithy: '1.75.1',
} as const;
export type IMiseVersion = keyof typeof MISE_VERSIONS;

/** The tools the version update resolves through mise, in declaration order. */
export const MISE_TOOLS = Object.keys(MISE_VERSIONS) as IMiseVersion[];

/**
 * Base container images used by generated Dockerfiles. Pinned exactly so
 * generated images are reproducible, and chosen to be free of known
 * HIGH/CRITICAL vulnerabilities at time of generation.
 */
export const BASE_IMAGES = {
  node: 'public.ecr.aws/docker/library/node:lts-slim',
  python: 'public.ecr.aws/docker/library/python:3.14-slim',
} as const;

/**
 * Versions for container tooling used by generated image build/scan targets.
 * Pinned exactly so generated images are reproducible.
 */
export const CONTAINER_VERSIONS = {
  // ECR-hosted Trivy image used to scan built images during the build.
  trivy: '0.72.0',
} as const;

/**
 * Repository each pinned tool image is pulled from, keyed as
 * {@link CONTAINER_VERSIONS}. Kept beside the versions so a tool added here is
 * one entry rather than a reference built somewhere else, which is also what
 * lets the version sync find these pins wherever a target command runs them.
 */
export const CONTAINER_REPOSITORIES = {
  trivy: 'public.ecr.aws/aquasecurity/trivy',
} as const satisfies Record<keyof typeof CONTAINER_VERSIONS, string>;

/** The pinned reference for a tool image, as a target command runs it. */
export const containerImage = (tool: keyof typeof CONTAINER_VERSIONS): string =>
  `${CONTAINER_REPOSITORIES[tool]}:${CONTAINER_VERSIONS[tool]}`;

/**
 * The managed Lambda runtimes generated infrastructure targets, as the single
 * source both IaC providers derive from.
 *
 * CDK and Terraform name the same runtime differently — `Runtime.NODEJS_24_X`
 * against `nodejs24.x` — so deriving both from the version here keeps a bump one
 * edit that moves them together. Resolved by the version update workflow.
 */
export const LAMBDA_RUNTIME_VERSIONS = {
  node: '24',
  python: '3.14',
} as const;
export type ILambdaRuntime = keyof typeof LAMBDA_RUNTIME_VERSIONS;

/**
 * The managed AgentCore Runtime runtimes generated infrastructure targets, for
 * agents and MCP servers packaged as code rather than as a container image.
 *
 * Tracked separately from {@link LAMBDA_RUNTIME_VERSIONS}: AgentCore publishes
 * its own, smaller set, so a Lambda bump would otherwise move these to a runtime
 * AgentCore rejects at create time. Resolved by the version update workflow from
 * the `AgentCoreRuntime` members `aws-cdk-lib` publishes, the same source the
 * Lambda runtimes come from.
 */
export const AGENT_CORE_RUNTIME_VERSIONS = {
  node: '22',
  python: '3.14',
} as const;
export type IAgentCoreRuntime = keyof typeof AGENT_CORE_RUNTIME_VERSIONS;

/**
 * The runtime as AgentCore's `runtime` field names it, e.g. `NODE_22` or
 * `PYTHON_3_14`.
 */
export const agentCoreRuntime = (runtime: IAgentCoreRuntime): string =>
  runtime === 'node'
    ? `NODE_${AGENT_CORE_RUNTIME_VERSIONS.node}`
    : `PYTHON_${AGENT_CORE_RUNTIME_VERSIONS.python.replace('.', '_')}`;

/**
 * The interpreter uv pins for a generated Python project, as the Lambda runtime's
 * `major.minor`.
 *
 * No patch: uv reads this as a request for any patch of that minor, so it resolves
 * whichever one the platform has a build for. Naming an exact patch pins one that
 * may not exist everywhere, and Lambda patches the interpreter itself, so the minor
 * is the whole of what a project needs to agree on.
 */
export const pyenvPythonVersion = (): string => LAMBDA_RUNTIME_VERSIONS.python;

/**
 * The `[project].requires-python` specifier for a generated Python project.
 *
 * A lower bound on the Lambda runtime's `major.minor`: the deployed interpreter
 * is that version, and Ruff derives its `target-version` from this (`py314`), so
 * lint targets the same version the function runs on.
 */
export const pyprojectPythonDependency = (): string =>
  `>=${LAMBDA_RUNTIME_VERSIONS.python}`;

/** The runtime as Terraform's `runtime` attribute names it, e.g. `nodejs24.x`. */
export const terraformLambdaRuntime = (runtime: ILambdaRuntime): string =>
  runtime === 'node'
    ? `nodejs${LAMBDA_RUNTIME_VERSIONS.node}.x`
    : `python${LAMBDA_RUNTIME_VERSIONS.python}`;

/**
 * The runtime as an `aws-cdk-lib` `Runtime` member, e.g. `Runtime.NODEJS_24_X`.
 * Always an explicitly versioned member, never a `_LATEST` alias.
 */
export const cdkLambdaRuntime = (runtime: ILambdaRuntime): string =>
  runtime === 'node'
    ? `Runtime.NODEJS_${LAMBDA_RUNTIME_VERSIONS.node}_X`
    : `Runtime.PYTHON_${LAMBDA_RUNTIME_VERSIONS.python.replace('.', '_')}`;

/**
 * Substitution variables exposing the pinned runtimes to generated CDK
 * templates (e.g. `runtime: <%- nodeRuntime %>`). Paired with
 * {@link terraformLambdaRuntimeVars}, which names the same variables so a
 * template reads alike under either provider.
 */
export const cdkLambdaRuntimeVars = () => ({
  nodeRuntime: cdkLambdaRuntime('node'),
  pythonRuntime: cdkLambdaRuntime('python'),
});

/**
 * Substitution variables exposing the pinned runtimes to generated `.tf`
 * templates (e.g. `runtime = "<%- nodeRuntime %>"`).
 */
export const terraformLambdaRuntimeVars = () => ({
  nodeRuntime: terraformLambdaRuntime('node'),
  pythonRuntime: terraformLambdaRuntime('python'),
});

/**
 * Exact versions for Terraform providers used by generated `.tf` modules.
 * Pinned exactly (no range operator) so generated infrastructure is reproducible.
 */
export const TERRAFORM_VERSIONS = {
  aws: '6.75.0',
  awscc: '1.112.0',
  random: '3.9.1',
  null: '3.3.2',
  archive: '2.8.1',
  external: '2.4.2',
  local: '2.9.1',
  time: '0.14.2',
} as const;
export type ITerraformProviderVersion = keyof typeof TERRAFORM_VERSIONS;

/**
 * Substitution variables exposing Terraform provider version constraints to
 * generated `.tf` templates (e.g. `version = "<%- awsProviderVersion %>"`)
 */
export const terraformProviderVersions = () => ({
  awsProviderVersion: TERRAFORM_VERSIONS.aws,
  awsccProviderVersion: TERRAFORM_VERSIONS.awscc,
  randomProviderVersion: TERRAFORM_VERSIONS.random,
  nullProviderVersion: TERRAFORM_VERSIONS.null,
  archiveProviderVersion: TERRAFORM_VERSIONS.archive,
  externalProviderVersion: TERRAFORM_VERSIONS.external,
  localProviderVersion: TERRAFORM_VERSIONS.local,
  timeProviderVersion: TERRAFORM_VERSIONS.time,
});
