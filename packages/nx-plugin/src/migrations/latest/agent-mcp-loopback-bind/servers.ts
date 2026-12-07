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
  readonly generator: string;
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
    generator: 'ts#agent',
    entry: 'index.ts',
    shapes: [OPEN_HOST_CONSTANT_SHAPE, LISTEN_WITHOUT_HOST_SHAPE],
    appDirectory: 'agents',
    defaultName: 'agent',
    projectSeparator: '/',
    dockerfile: TS_DOCKERFILE,
    python: false,
  },
  {
    generator: 'ts#mcp-server',
    entry: 'http.ts',
    shapes: [LISTEN_WITH_CALLBACK_SHAPE],
    appDirectory: 'mcp-servers',
    defaultName: 'mcp-server',
    projectSeparator: '/',
    dockerfile: TS_DOCKERFILE,
    python: false,
  },
  {
    generator: 'py#mcp-server',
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
  project: ProjectConfiguration,
  component: ComponentMetadata,
  spec: RuntimeComponent,
): string => {
  const name = component.name ?? spec.defaultName;
  if (name !== spec.defaultName) {
    return name;
  }
  const named = component.rc && kebabCase(component.rc) === spec.defaultName;
  const base = (project.name ?? '').split(spec.projectSeparator).pop() ?? '';
  return named ? spec.defaultName : `${kebabCase(base)}-${spec.defaultName}`;
};

const IAC_RUNTIMES = [
  { dir: SHARED_CONSTRUCTS_DIR, extension: 'ts', carrier: CDK_RUNTIME },
  { dir: SHARED_TERRAFORM_DIR, extension: 'tf', carrier: TERRAFORM_RUNTIME },
];

const runtimeFiles = (tree: Tree, appDirectory: string, name: string) =>
  IAC_RUNTIMES.map(({ dir, extension, carrier }) => ({
    file: joinPathFragments(
      PACKAGES_DIR,
      dir,
      'src',
      'app',
      appDirectory,
      name,
      `${name}.${extension}`,
    ),
    carrier,
  })).filter(({ file }) => tree.exists(file));

const componentServers = (
  tree: Tree,
  project: ProjectConfiguration,
): Server[] => {
  const components: ComponentMetadata[] =
    (project.metadata as { components?: ComponentMetadata[] } | undefined)
      ?.components ?? [];
  return components.flatMap((component) => {
    const spec = RUNTIME_COMPONENTS.find(
      (s) => s.generator === component.generator,
    );
    if (!spec || !component.path) {
      return [];
    }
    const dir = joinPathFragments(project.root, component.path);
    const dockerfile = joinPathFragments(dir, 'Dockerfile');
    const hasDockerfile = tree.exists(dockerfile);
    const prefix = component.name ?? spec.defaultName;
    return [
      {
        entry: joinPathFragments(dir, spec.entry),
        shapes: spec.shapes,
        python: spec.python,
        expectsRuntime: component.infra
          ? component.infra !== 'none'
          : Boolean(component.iac) || hasDockerfile,
        runtimes: runtimeFiles(
          tree,
          spec.appDirectory,
          runtimeName(project, component, spec),
        ),
        dockerfile: hasDockerfile
          ? { file: dockerfile, anchor: spec.dockerfile }
          : undefined,
        uvicornTargets: spec.python
          ? {
              project: project.name ?? '',
              targets: [`${prefix}-serve`, `${prefix}-dev`],
            }
          : undefined,
      },
    ];
  });
};

const localServer = (project: ProjectConfiguration): Server | undefined => {
  const generator = (project.metadata as { generator?: string } | undefined)
    ?.generator;
  const local = (entry: string, shape: EntryShape): Server => ({
    entry,
    shapes: [shape],
    python: false,
    expectsRuntime: false,
    runtimes: [],
  });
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
  return undefined;
};

export const findServers = (tree: Tree): Server[] =>
  [...getProjects(tree).values()].flatMap((project) => {
    const local = localServer(project);
    return [...componentServers(tree, project), ...(local ? [local] : [])];
  });
