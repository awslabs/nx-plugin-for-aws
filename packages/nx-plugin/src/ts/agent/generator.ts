/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  type GeneratorCallback,
  generateFiles,
  joinPathFragments,
  OverwriteStrategy,
  type Tree,
  updateProjectConfiguration,
} from '@nx/devkit';
import { addTsDependencies } from '../../utils/add-dependencies.js';
import { addAgentChatScripts } from '../../utils/agent-chat/agent-chat.js';
import {
  AGENT_CONNECTION_DEPENDENCIES,
  addTypeScriptFrameworkBase,
  ensureTypeScriptAgentConnectionProject,
} from '../../utils/agent-connection/agent-connection.js';
import {
  AGENT_CORE_CONSTRUCTS_PY_DEPENDENCIES,
  type AgentCoreArtifact,
  addAgentInfra,
} from '../../utils/agent-core-constructs/agent-core-constructs.js';
import {
  addTypeScriptCodePackageTarget,
  agentCoreNodeRuntime,
  CODE_PACKAGE_DEPENDENCIES,
  isAgentCoreHosted,
  isContainerHosted,
} from '../../utils/agent-core-packaging.js';
import {
  addTypeScriptBundleTarget,
  BUNDLE_DEPENDENCIES,
} from '../../utils/bundle/bundle.js';
import { resolveContainers } from '../../utils/containers.js';
import {
  declareDependencies,
  ownedElsewhere,
} from '../../utils/declared-dependencies.js';
import {
  ADOT_IMAGE_DEPENDENCIES,
  addDockerScanTarget,
  DOCKER_DEPENDENCIES,
  IMAGE_BUILD_CACHE,
  NODE_IMAGE_DEPENDENCIES,
  nodeImageVersions,
} from '../../utils/docker.js';
import { formatFilesInSubtree } from '../../utils/format.js';
import { FS_DEPENDENCIES, FsCommands } from '../../utils/fs.js';
import { resolveIac } from '../../utils/iac.js';
import { installDependencies } from '../../utils/install.js';
import { addGeneratorMetricsIfApplicable } from '../../utils/metrics.js';
import { esmVars } from '../../utils/module-format.js';
import { kebabCase, toClassName } from '../../utils/names.js';
import { getNpmScope } from '../../utils/npm-scope.js';
import {
  addArtifactDependencyToTargets,
  addComponentGeneratorMetadata,
  addComponentTargetToProjectTarget,
  addDependencyToTargetIfNotPresent,
  getGeneratorInfo,
  type NxGeneratorInfo,
  normalizeTargetKeyOrder,
  readProjectConfigurationUnqualified,
} from '../../utils/nx.js';
import { assertSupportedNxVersion } from '../../utils/nx-version.js';
import { sortObjectKeys } from '../../utils/object.js';
import { getRelativePathToRootByDirectory } from '../../utils/paths.js';
import { assignPort } from '../../utils/port.js';
import {
  SHARED_CONSTRUCTS_DEPENDENCIES,
  sharedConstructsGenerator,
} from '../../utils/shared-constructs.js';
import type { IacMetadata } from '../../utils/shared-constructs-constants.js';
import { BASE_IMAGES, TS_VERSIONS } from '../../utils/versions.js';
import type { TsAgentGeneratorSchema, TsAgentInfra } from './schema';

/** The metadata this generator records, which its predicates read. */
export interface TsAgentMetadata extends IacMetadata {
  readonly port: number;
  readonly rc: string;
  readonly auth: string;
  readonly protocol: string;
  readonly session: string;
  /**
   * How this component is packaged and hosted, so a consumer can tell a
   * code-packaged runtime from a container-packaged one without re-deriving it.
   */
  readonly infra: TsAgentInfra;
}

// Each entry names the branch it belongs to, so the same declaration drives both
// adding and the version sync.
export const DEPENDENCIES = declareDependencies<TsAgentMetadata>()({
  ts: [
    { name: 'zod' },
    { name: '@strands-agents/sdk' },
    { name: '@aws-sdk/credential-providers' },
    { name: '@aws-sdk/client-appconfigdata' },
    { name: '@aws-lambda-powertools/parameters' },
    { name: '@modelcontextprotocol/sdk' },
    // @aws-sdk/client-s3 is one of @strands-agents/sdk's peers in
    // STRANDS_PEER_DEPENDENCY_NAMES, but this project only actually uses S3
    // when session storage is backed by it — an in-memory session installs
    // no S3 client at all (see generator.spec.ts's "should not add the
    // @aws-sdk/client-s3 dependency when session is in-memory"). That is a
    // deliberate, tested exception to the peer rule for this one site; the
    // in-memory branch does not reach pnpm's peer-suffixing bug because no
    // other project in a workspace with only in-memory agents declares
    // client-s3 at a floating version either.
    { name: '@aws-sdk/client-s3', when: (m) => m.session === 's3' },
    // express is strands' optional peer (see STRANDS_PEER_DEPENDENCY_NAMES);
    // pnpm suffixes a package by its resolved peer versions, so leaving it
    // undeclared on a protocol that doesn't use express can resolve a
    // different express than every other importer and split
    // @strands-agents/sdk into two instances. Declared unconditionally,
    // matching @strands-agents/sdk itself.
    { name: 'express' },
    // strands' required peer (see STRANDS_PEER_DEPENDENCY_NAMES), pinned so
    // it doesn't float to its latest.
    { name: '@modelcontextprotocol/client' },
    { name: '@a2a-js/sdk', when: (m) => m.protocol === 'a2a' },
    { name: '@ag-ui/aws-strands', when: (m) => m.protocol === 'ag-ui' },
    // @ag-ui/aws-strands declares these as peer dependencies but statically
    // imports them, so they must be installed for the bundler to inline them.
    { name: '@ag-ui/a2ui-toolkit', when: (m) => m.protocol === 'ag-ui' },
    { name: '@ag-ui/client', when: (m) => m.protocol === 'ag-ui' },
    { name: '@ag-ui/core', when: (m) => m.protocol === 'ag-ui' },
    { name: '@ag-ui/encoder', when: (m) => m.protocol === 'ag-ui' },
    { name: '@trpc/server', when: (m) => m.protocol === 'http' },
    { name: '@trpc/client', when: (m) => m.protocol === 'http' },
    { name: 'ws', when: (m) => m.protocol === 'http' },
    { name: 'cors', when: (m) => m.protocol !== 'a2a' },
    { name: 'aws4fetch', when: (m) => m.protocol === 'http' },
    { name: 'aws4fetch', when: (m) => m.auth === 'iam', dev: true },
    {
      name: '@aws-sdk/credential-providers',
      when: (m) => m.auth === 'iam',
      dev: true,
    },
    { name: '@types/node', dev: true },
    // The chat CLI runs standalone via tsx and resolves the deployed agent from
    // AppConfig when `RUNTIME_CONFIG_APP_ID` is set.
    { name: 'agent-chat-cli', dev: true },
    { name: '@aws-lambda-powertools/parameters', dev: true },
    { name: '@aws-sdk/client-appconfigdata', dev: true },
    // A2A chat builds a signed @a2a-js client factory for the deployed agent.
    { name: '@a2a-js/sdk', when: (m) => m.protocol === 'a2a', dev: true },
    { name: '@types/express', when: (m) => m.protocol !== 'http', dev: true },
    { name: '@types/ws', when: (m) => m.protocol === 'http', dev: true },
    { name: '@types/cors', dev: true },
    { name: 'tsx', dev: true, root: true },
    ...ownedElsewhere(AGENT_CONNECTION_DEPENDENCIES),
    ...ownedElsewhere(BUNDLE_DEPENDENCIES),
    ...ownedElsewhere(FS_DEPENDENCIES),
    ...ownedElsewhere(DOCKER_DEPENDENCIES),
    ...ownedElsewhere(SHARED_CONSTRUCTS_DEPENDENCIES),
    ...ownedElsewhere(NODE_IMAGE_DEPENDENCIES),
    ...ownedElsewhere(ADOT_IMAGE_DEPENDENCIES),
    ...ownedElsewhere(CODE_PACKAGE_DEPENDENCIES),
  ],
  py: ownedElsewhere(AGENT_CORE_CONSTRUCTS_PY_DEPENDENCIES),
});

export const TS_AGENT_GENERATOR_INFO: NxGeneratorInfo = getGeneratorInfo(
  import.meta.filename,
);

export const tsAgentGenerator = async (
  tree: Tree,
  options: TsAgentGeneratorSchema,
): Promise<GeneratorCallback> => {
  assertSupportedNxVersion(tree);
  const project = readProjectConfigurationUnqualified(tree, options.project);

  if (!tree.exists(joinPathFragments(project.root, 'tsconfig.json'))) {
    throw new Error(
      `Unsupported project ${options.project}. Expected a TypeScript project (with a tsconfig.json)`,
    );
  }

  const defaultName = `${kebabCase(project.name.split('/').pop())}-agent`;
  const name = kebabCase(options.name || defaultName);
  const agentNameClassName = toClassName(name);
  const agentTargetPrefix = options.name ? name : 'agent';
  const targetSourceDirRelativeToProjectRoot = joinPathFragments(
    'src',
    agentTargetPrefix,
  );
  const targetSourceDir = joinPathFragments(
    project.root,
    targetSourceDirRelativeToProjectRoot,
  );
  const relativeSourceDir = targetSourceDir.replace(project.root + '/', './');
  const distDir = joinPathFragments('dist', project.root);

  const infra = options.infra ?? 'agentcore';
  const protocol = options.protocol ?? 'http';

  // Recorded in the metadata below so the version sync can tell a CDK
  // project from a Terraform one; undefined when no infrastructure was
  // generated, in which case neither provider's packages were added.
  const iac =
    infra !== 'none' ? await resolveIac(tree, options.iac) : undefined;

  if (infra === 'none' && options.auth && options.auth !== 'iam') {
    console.warn(
      'Warning: auth is ignored when no infrastructure is configured (no infrastructure is generated)',
    );
  }

  const auth = options.auth ?? 'iam';

  const session = options.session ?? 's3';

  if (infra === 'none' && session !== 'in-memory') {
    console.warn(
      'Warning: session is ignored when no infrastructure is configured (no infrastructure is generated)',
    );
  }

  // Local-dev session storage lives at the workspace root
  // (`tmp/agents/strands/<agent-name>`), not inside the project, so each agent
  // gets its own storage directory. The `-dev`/`-serve` targets run with
  // cwd={projectRoot}, so compute that directory relative to the project root
  // here rather than resolving it at runtime (e.g. via import.meta.url),
  // which would need an extra runtime helper.
  const localSessionsDir = joinPathFragments(
    getRelativePathToRootByDirectory(project.root),
    `tmp/agents/strands/${name}`,
  );

  // Ensure the shared agent-connection project exists so the server entry
  // point can import `runWithSessionId` and propagate the AgentCore session
  // ID to any downstream MCP / A2A clients a later connection generator
  // wires into this agent.
  await ensureTypeScriptAgentConnectionProject(tree, DEPENDENCIES);
  // The agent server imports the framework base helpers (session cache + model
  // error logging) regardless of whether a connection client is wired in.
  await addTypeScriptFrameworkBase(tree, DEPENDENCIES);

  const templateContext = {
    name,
    agentNameClassName,
    distDir,
    protocol,
    session,
    localSessionsDir,
    agentConnectionImport: `@${getNpmScope(tree)}/agent-connection`,
    ...esmVars(tree),
  };

  // Generate common files shared by both protocols
  generateFiles(
    tree,
    joinPathFragments(import.meta.dirname, 'files', 'common'),
    targetSourceDir,
    templateContext,
    { overwriteStrategy: OverwriteStrategy.KeepExisting },
  );

  // Generate protocol-specific files
  generateFiles(
    tree,
    joinPathFragments(import.meta.dirname, 'files', protocol.toLowerCase()),
    targetSourceDir,
    templateContext,
    { overwriteStrategy: OverwriteStrategy.KeepExisting },
  );

  // AG-UI and A2A both mount an Express app and share the same session-id
  // middleware; HTTP relies on tRPC's createContext instead and has no
  // Express dependency to support it.
  if (protocol === 'ag-ui' || protocol === 'a2a') {
    generateFiles(
      tree,
      joinPathFragments(import.meta.dirname, 'files', 'common-express'),
      targetSourceDir,
      templateContext,
      { overwriteStrategy: OverwriteStrategy.KeepExisting },
    );
  }

  if (isAgentCoreHosted(infra)) {
    const container = isContainerHosted(infra);
    const containers = await resolveContainers(tree, 'inherit');
    const dockerImageTag = `${getNpmScope(tree)}-${name}:latest`;

    // Add bundle target
    await addTypeScriptBundleTarget(
      tree,
      project,
      {
        targetFilePath: `${targetSourceDirRelativeToProjectRoot}/index.ts`,
        bundleOutputDir: joinPathFragments('agent', name),
      },
      DEPENDENCIES,
    );

    const bundleOutputDir = joinPathFragments(
      'dist',
      project.root,
      'bundle',
      'agent',
      name,
    );

    let artifact: AgentCoreArtifact;

    if (container) {
      // Add the Dockerfile
      generateFiles(
        tree,
        joinPathFragments(import.meta.dirname, 'files', 'deploy'),
        targetSourceDir,
        {
          distDir,
          name,
          protocol,
          adotVersion:
            TS_VERSIONS[
              '@aws/aws-distro-opentelemetry-node-autoinstrumentation'
            ],
          jaegerVersion: TS_VERSIONS['@opentelemetry/propagator-jaeger'],
          nodeBaseImage: BASE_IMAGES.node,
          ...nodeImageVersions(),
          ...esmVars(tree),
        },
        { overwriteStrategy: OverwriteStrategy.KeepExisting },
      );

      const dockerTargetName = `${agentTargetPrefix}-docker`;

      const fs = new FsCommands(tree, DEPENDENCIES);
      project.targets[dockerTargetName] = normalizeTargetKeyOrder({
        cache: IMAGE_BUILD_CACHE,
        executor: 'nx:run-commands',
        options: {
          commands: [
            fs.cpFile(
              `${targetSourceDir}/Dockerfile`,
              `${bundleOutputDir}/Dockerfile`,
            ),
            `${containers} build --platform linux/arm64 -t ${dockerImageTag} ${bundleOutputDir}`,
          ],
          parallel: false,
        },
        dependsOn: ['bundle'],
      });

      addDependencyToTargetIfNotPresent(project, 'docker', dockerTargetName);
      addArtifactDependencyToTargets(project, 'docker');

      addDockerScanTarget(
        tree,
        {
          project,
          containerEngine: containers,
          trivyTargetName: `${agentTargetPrefix}-trivy`,
          dockerTargetName,
          imageTags: [dockerImageTag],
        },
        DEPENDENCIES,
      );

      artifact = {
        type: 'container',
        dockerImageTag,
        outputDir: bundleOutputDir,
      };
    } else {
      const packageOutputDir = joinPathFragments(
        'dist',
        project.root,
        'package',
        'agent',
        name,
      );
      addTypeScriptCodePackageTarget(
        tree,
        {
          project,
          targetName: `${agentTargetPrefix}-package`,
          bundleTargetName: 'bundle',
          bundleOutputDir,
          packageOutputDir,
        },
        DEPENDENCIES,
      );

      artifact = {
        type: 'code',
        outputDir: packageOutputDir,
        runtime: agentCoreNodeRuntime(),
        entryPoint: 'index.js',
      };
    }

    // Add shared constructs
    await sharedConstructsGenerator(tree, { iac }, DEPENDENCIES);

    // AG-UI uses HTTP as the AgentCore protocol type (AG-UI is HTTP-based with SSE over POST).
    const infraProtocol: 'http' | 'a2a' =
      protocol === 'ag-ui' ? 'http' : (protocol as 'http' | 'a2a');

    await addAgentInfra(tree, {
      agentNameKebabCase: name,
      agentNameClassName,
      projectName: project.name,
      artifact,
      iac,
      auth,
      session,
      serverProtocol: infraProtocol,
      containers,
    });
  }

  // A2A servers use port 9000 as per the Strands A2A SDK default and AgentCore A2A contract.
  // HTTP and AG-UI agents use port 8081+ to avoid conflict with VS Code server on 8080.
  const localDevPortStart = protocol === 'a2a' ? 9000 : 8081;
  const localDevPort = assignPort(tree, project, localDevPortStart, {
    component: { info: TS_AGENT_GENERATOR_INFO, name: agentTargetPrefix },
  });

  // Recorded below and read by the declaration's predicates, so the packages
  // added here are exactly the ones the version sync will own.
  const metadata: TsAgentMetadata = {
    infra,
    port: localDevPort,
    rc: agentNameClassName,
    auth,
    protocol,
    session,
    ...(iac ? { iac } : {}),
  };

  addTsDependencies(tree, DEPENDENCIES, {
    metadata,
    projectRoot: project.root,
  });

  // Every protocol gets a standalone `chat.ts`. It connects to the local
  // `dev` server by default, or to the deployed agent (with the
  // appropriate auth) when `RUNTIME_CONFIG_APP_ID` is set.
  const scriptsDir = joinPathFragments(
    project.root,
    'scripts',
    agentTargetPrefix,
  );
  addAgentChatScripts(tree, {
    scriptsDir,
    protocol,
    language: 'ts',
    agentNameClassName,
    auth,
    relativeAgentImport: `../../${targetSourceDirRelativeToProjectRoot}`,
  });

  const chatUrl =
    protocol === 'http'
      ? `ws://localhost:${localDevPort}/ws`
      : protocol === 'ag-ui'
        ? `http://localhost:${localDevPort}/invocations`
        : `http://localhost:${localDevPort}`;
  const chatCommand = `tsx ./scripts/${agentTargetPrefix}/chat.ts`;

  const agentTargets = {
    ...project.targets,
    [`${agentTargetPrefix}-serve`]: {
      executor: 'nx:run-commands',
      continuous: true,
      options: {
        commands: [`tsx --watch ${relativeSourceDir}/index.ts`],
        cwd: '{projectRoot}',
        env: {
          PORT: `${localDevPort}`,
        },
      },
    },
    [`${agentTargetPrefix}-dev`]: {
      executor: 'nx:run-commands',
      continuous: true,
      options: {
        commands: [`tsx --watch ${relativeSourceDir}/index.ts`],
        cwd: '{projectRoot}',
        env: {
          PORT: `${localDevPort}`,
          LOCAL_DEV: 'true',
        },
      },
    },
    [`${agentTargetPrefix}-chat`]: {
      executor: 'nx:run-commands',
      options: {
        commands: [chatCommand],
        cwd: '{projectRoot}',
        env: {
          URL: chatUrl,
        },
      },
    },
  };

  // Aggregate `<agent>-dev` under the project-level `dev` target.
  addComponentTargetToProjectTarget(agentTargets, `${agentTargetPrefix}-dev`);

  updateProjectConfiguration(tree, project.name, {
    ...project,
    // Sort targets so their order is stable regardless of insertion order on
    // first run vs re-run.
    targets: sortObjectKeys(agentTargets),
  });

  addComponentGeneratorMetadata(
    tree,
    project.name,
    TS_AGENT_GENERATOR_INFO,
    targetSourceDirRelativeToProjectRoot,
    agentTargetPrefix,
    metadata,
  );

  await addGeneratorMetricsIfApplicable(tree, [TS_AGENT_GENERATOR_INFO]);

  await formatFilesInSubtree(tree);
  return () =>
    installDependencies(tree, options.preferInstallDependencies, {
      languages: ['typescript'],
    });
};

export default tsAgentGenerator;
