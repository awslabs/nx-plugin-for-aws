/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  getProjects,
  joinPathFragments,
  type ProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { kebabCase } from '../../../utils/names.js';
import type { ComponentMetadata } from '../../../utils/nx.js';
import {
  PACKAGES_DIR,
  SHARED_CONSTRUCTS_DIR,
  SHARED_TERRAFORM_DIR,
} from '../../../utils/shared-constructs-constants.js';
import {
  type EntryShape,
  FAST_MCP_HOST_SHAPE,
  LISTEN_WITH_CALLBACK_SHAPE,
  LISTEN_WITHOUT_HOST_SHAPE,
  OPEN_HOST_CONSTANT_SHAPE,
} from './entry-files.js';
import {
  CDK_RUNTIME,
  type DockerfileAnchor,
  type HostCarrier,
  PY_DOCKERFILE,
  TERRAFORM_RUNTIME,
  TS_DOCKERFILE,
} from './runtime-host.js';

interface RuntimeComponent {
  readonly generators: readonly string[];
  readonly entry: string;
  readonly shapes: readonly EntryShape[];
  readonly appDirectory: string;
  readonly defaultName: string;
  readonly projectSeparator: string;
  readonly dockerfile: DockerfileAnchor;
  readonly python: boolean;
}

export interface Server {
  readonly entry: string;
  readonly shapes: readonly EntryShape[];
  readonly python: boolean;
  readonly expectsRuntime: boolean;
  readonly runtimes: { file: string; carrier: HostCarrier }[];
  readonly dockerfile?: { file: string; anchor: DockerfileAnchor };
  readonly uvicornTargets?: { project: string; targets: string[] };
}

const RUNTIME_COMPONENTS: readonly RuntimeComponent[] = [
  {
    generators: ['ts#agent', 'ts#strands-agent'],
    entry: 'index.ts',
    shapes: [OPEN_HOST_CONSTANT_SHAPE, LISTEN_WITHOUT_HOST_SHAPE],
    appDirectory: 'agents',
    defaultName: 'agent',
    projectSeparator: '/',
    dockerfile: TS_DOCKERFILE,
    python: false,
  },
  {
    generators: ['ts#mcp-server'],
    entry: 'http.ts',
    shapes: [LISTEN_WITH_CALLBACK_SHAPE],
    appDirectory: 'mcp-servers',
    defaultName: 'mcp-server',
    projectSeparator: '/',
    dockerfile: TS_DOCKERFILE,
    python: false,
  },
  {
    generators: ['py#mcp-server'],
    entry: 'server.py',
    shapes: [FAST_MCP_HOST_SHAPE],
    appDirectory: 'mcp-servers',
    defaultName: 'mcp-server',
    projectSeparator: '.',
    dockerfile: PY_DOCKERFILE,
    python: true,
  },
];

const runtimeName = (
  projectName: string,
  name: string,
  rc: string | undefined,
  spec: RuntimeComponent,
): string => {
  if (name !== spec.defaultName || kebabCase(rc ?? '') === name) {
    return name;
  }
  const base = projectName.slice(
    projectName.lastIndexOf(spec.projectSeparator) + 1,
  );
  return `${kebabCase(base)}-${name}`;
};

const IAC_RUNTIMES = [
  { dir: SHARED_CONSTRUCTS_DIR, extension: 'ts', carrier: CDK_RUNTIME },
  { dir: SHARED_TERRAFORM_DIR, extension: 'tf', carrier: TERRAFORM_RUNTIME },
];

const runtimeFiles = (tree: Tree, appDirectory: string, name: string) =>
  IAC_RUNTIMES.map(({ dir, extension, carrier }) => ({
    file: `${PACKAGES_DIR}/${dir}/src/app/${appDirectory}/${name}/${name}.${extension}`,
    carrier,
  })).filter(({ file }) => tree.exists(file));

const componentServers = (
  tree: Tree,
  projectName: string,
  project: ProjectConfiguration,
): Server[] => {
  const components: ComponentMetadata[] =
    (project.metadata as { components?: ComponentMetadata[] } | undefined)
      ?.components ?? [];
  return components.flatMap((component) => {
    const spec = RUNTIME_COMPONENTS.find((s) =>
      s.generators.includes(component.generator),
    );
    if (!spec || !component.path) {
      return [];
    }
    const dir = joinPathFragments(project.root, component.path);
    const dockerfile = joinPathFragments(dir, 'Dockerfile');
    const hasDockerfile = tree.exists(dockerfile);
    const name = component.name ?? spec.defaultName;
    return [
      {
        entry: joinPathFragments(dir, spec.entry),
        shapes: spec.shapes,
        python: spec.python,
        // safe without infra recorded: no iac and no Dockerfile means no runtime was generated to reach it
        expectsRuntime: component.infra
          ? component.infra !== 'none'
          : Boolean(component.iac) || hasDockerfile,
        runtimes: runtimeFiles(
          tree,
          spec.appDirectory,
          runtimeName(projectName, name, component.rc, spec),
        ),
        dockerfile: hasDockerfile
          ? { file: dockerfile, anchor: spec.dockerfile }
          : undefined,
        uvicornTargets: spec.python
          ? {
              project: projectName,
              targets: [`${name}-serve`, `${name}-dev`],
            }
          : undefined,
      },
    ];
  });
};

const localServers = (project: ProjectConfiguration): Server[] => {
  const generator = (project.metadata as { generator?: string } | undefined)
    ?.generator;
  const local = (entry: string, shape: EntryShape): Server[] => [
    {
      entry,
      shapes: [shape],
      python: false,
      expectsRuntime: false,
      runtimes: [],
    },
  ];
  if (generator === 'ts#smithy-api') {
    return local(
      joinPathFragments(
        project.sourceRoot ?? joinPathFragments(project.root, 'src'),
        'local-server.ts',
      ),
      LISTEN_WITHOUT_HOST_SHAPE,
    );
  }
  if (generator === 'agentcore-gateway') {
    return local(
      joinPathFragments(project.root, 'local-dev.ts'),
      LISTEN_WITH_CALLBACK_SHAPE,
    );
  }
  return [];
};

export const findServers = (tree: Tree): Server[] =>
  [...getProjects(tree)].flatMap(([projectName, project]) => [
    ...componentServers(tree, projectName, project),
    ...localServers(project),
  ]);
