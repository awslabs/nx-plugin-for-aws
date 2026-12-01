/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import {
  readJsonFile,
  type TargetConfiguration,
  writeJsonFile,
} from '@nx/devkit';
import fg from 'fast-glob';

/**
 * Target names the generators give to a container image build: `docker` for a
 * project with a single image (ts#rdb, py#rdb), `<prefix>-docker` for one that
 * can hold several (ts#container, ts#agent, py#mcp-server).
 */
const IMAGE_BUILD_TARGET = /^(.+-)?docker$/;

/**
 * The build command those targets run, for whichever engine the workspace
 * configures. A target that runs one of these under a name
 * {@link IMAGE_BUILD_TARGET} does not match is unexpected, and serialising the
 * targets this module knows about would leave it building concurrently.
 */
const IMAGE_BUILD_COMMAND = /\b(docker|finch|podman|nerdctl)\s+build\b/;

const PROJECT_FILES = '**/project.json';
const NOT_WORKSPACE_SOURCES = [
  '**/node_modules/**',
  '**/dist/**',
  '**/out-tsc/**',
  '**/.nx/**',
  '**/.venv/**',
];

export interface SerialisedImageBuilds {
  /** `project:target` ids of the image builds that now run one at a time. */
  targets: string[];
  /** The `project.json` files rewritten, empty when all were already marked. */
  changedFiles: string[];
}

const projectFiles = (workspaceRoot: string): string[] =>
  fg.sync(PROJECT_FILES, {
    cwd: workspaceRoot,
    absolute: true,
    ignore: NOT_WORKSPACE_SOURCES,
  });

/** The shell commands a `nx:run-commands` target runs, in either spelling. */
const commandsOf = (target: TargetConfiguration): string[] => {
  const { command, commands } = (target.options ?? {}) as {
    command?: unknown;
    commands?: unknown[];
  };
  return [
    ...(typeof command === 'string' ? [command] : []),
    ...(commands ?? []).map((entry) =>
      typeof entry === 'string'
        ? entry
        : ((entry as { command?: string })?.command ?? ''),
    ),
  ];
};

/**
 * Set `parallelism: false` on every image build target in a generated
 * workspace, so Nx runs those tasks one at a time instead of up to `parallel`
 * of them at once.
 *
 * Throws when the workspace has no image build target, or has one whose name
 * doesn't match {@link IMAGE_BUILD_TARGET}: a rename in the generators must
 * fail the lane rather than silently leave its builds concurrent again.
 */
export const markImageBuildsSerial = (
  workspaceRoot: string,
): SerialisedImageBuilds => {
  const targets: string[] = [];
  const changedFiles: string[] = [];
  const unexpected: string[] = [];

  for (const projectFile of projectFiles(workspaceRoot)) {
    const project = readJsonFile<{
      name?: string;
      targets?: Record<string, TargetConfiguration>;
    }>(projectFile);
    let changed = false;
    for (const [name, target] of Object.entries(project.targets ?? {})) {
      // Only the targets that run a container build: the aggregate `docker`
      // target of a multi-image project has no executor, and making a task
      // that runs nothing hold the whole pool would just stall the build.
      if (!IMAGE_BUILD_TARGET.test(name) || !target.executor) {
        if (commandsOf(target).some((c) => IMAGE_BUILD_COMMAND.test(c))) {
          unexpected.push(`${project.name}:${name}`);
        }
        continue;
      }
      targets.push(`${project.name}:${name}`);
      if (target.parallelism !== false) {
        target.parallelism = false;
        changed = true;
      }
    }
    if (changed) {
      writeJsonFile(projectFile, project);
      changedFiles.push(projectFile);
    }
  }

  if (targets.length === 0) {
    throw new Error(
      `Found no image build targets in ${workspaceRoot}: no target matching ${IMAGE_BUILD_TARGET} declares an executor`,
    );
  }
  if (unexpected.length > 0) {
    throw new Error(
      `These targets build a container image under a name ${IMAGE_BUILD_TARGET} does not match, so they would still build concurrently: ${unexpected.join(', ')}`,
    );
  }
  return { targets, changedFiles };
};

/**
 * `writeJsonFile` writes `JSON.stringify(…, 2)`, which Biome's formatter
 * disagrees with (it keeps short arrays on one line). The generated workspace
 * format-checks its own `project.json` as part of `build`, so re-format the
 * rewritten files — and only those — with the workspace's own Biome.
 */
const formatWithWorkspaceBiome = (
  workspaceRoot: string,
  files: string[],
): void => {
  if (files.length === 0) {
    return;
  }
  const biome = createRequire(join(workspaceRoot, 'package.json')).resolve(
    '@biomejs/biome/bin/biome',
  );
  execFileSync(
    process.execPath,
    [
      biome,
      'format',
      '--write',
      ...files.map((file) => relative(workspaceRoot, file)),
    ],
    { cwd: workspaceRoot, stdio: 'inherit' },
  );
};

/**
 * Make a generated workspace build its container images one at a time.
 *
 * Finch's containerd/BuildKit fails the export step with
 * `failed to open writer: ref finch/1/<id> locked for <ms>: unavailable` when
 * two builds export a shared layer at the same moment — an upstream race
 * (moby/moby#52431) that failed `Smoke Tests - finch` on 5 of 11 runs once the
 * matrix grew to twelve image builds.
 *
 * Nx runs a `parallelism: false` task alone: it waits for the running tasks to
 * finish and holds every slot while it runs. So no image build overlaps
 * another, and everything else still runs `parallel` at a time in between —
 * unlike `--parallel=1`, which would serialise all ~350 tasks in the lane.
 */
export const serialiseContainerBuilds = (workspaceRoot: string): void => {
  const { targets, changedFiles } = markImageBuildsSerial(workspaceRoot);
  formatWithWorkspaceBiome(workspaceRoot, changedFiles);
  console.log(
    `[serial-container-builds] ${targets.length} image builds run one at a time: ${targets.join(', ')}`,
  );
};
