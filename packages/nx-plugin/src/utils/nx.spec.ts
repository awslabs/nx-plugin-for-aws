/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type {
  ProjectConfiguration,
  TargetConfiguration,
  Tree,
} from '@nx/devkit';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  addArtifactDependencyToTargets,
  addArtifactProjectToTargets,
  addComponentGeneratorMetadata,
  addComponentTargetToProjectTarget,
  addDependencyToTargetIfNotPresent,
  addGeneratorMetadata,
  mergePluginTargetDefault,
  mergeTarget,
  mergeTargetDefault,
  type NxGeneratorInfo,
  normalizeTargetKeyOrder,
  readProjectConfigurationUnqualified,
} from './nx.js';
import { createTreeUsingTsSolutionSetup } from './test.js';

describe('readProjectConfigurationUnqualified', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();

    // Setup package.json with a scope
    tree.write(
      'package.json',
      JSON.stringify({
        name: '@my-scope/monorepo',
        version: '1.0.0',
      }),
    );
  });

  it('should find project with direct name', () => {
    // Create a project with a direct name
    tree.write(
      'apps/direct-project/project.json',
      JSON.stringify({
        name: 'direct-project',
        root: 'apps/direct-project',
      }),
    );

    const result = readProjectConfigurationUnqualified(tree, 'direct-project');

    expect(result.name).toBe('direct-project');
    expect(result.root).toBe('apps/direct-project');
  });

  it('should find project with TypeScript fully qualified name', () => {
    // Create a project with a TypeScript fully qualified name
    tree.write(
      'apps/ts-project/project.json',
      JSON.stringify({
        name: '@my-scope/ts-project',
        root: 'apps/ts-project',
      }),
    );

    // Should be able to find it with the unqualified name
    const result = readProjectConfigurationUnqualified(tree, 'ts-project');

    expect(result.name).toBe('@my-scope/ts-project');
    expect(result.root).toBe('apps/ts-project');
  });

  it('should find project with Python fully qualified name', () => {
    // Create a project with a Python fully qualified name
    tree.write(
      'apps/py-project/project.json',
      JSON.stringify({
        name: 'my_scope.py-project',
        root: 'apps/py-project',
      }),
    );

    // Should be able to find it with the unqualified name
    const result = readProjectConfigurationUnqualified(tree, 'py-project');

    expect(result.name).toBe('my_scope.py-project');
    expect(result.root).toBe('apps/py-project');
  });

  it('should throw error if project is not found', () => {
    // Should throw an error for a non-existent project
    expect(() =>
      readProjectConfigurationUnqualified(tree, 'non-existent-project'),
    ).toThrow(/Cannot find configuration for 'non-existent-project'/);
  });
});

describe('addGeneratorMetadata', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
    tree.write(
      'package.json',
      JSON.stringify({ name: '@my-scope/monorepo', version: '1.0.0' }),
    );
  });

  it('should add generator metadata to the project', () => {
    tree.write(
      'apps/test-project/project.json',
      JSON.stringify({
        name: 'test-project',
        root: 'apps/test-project',
        targets: { build: { executor: 'nx:noop' } },
      }),
    );

    addGeneratorMetadata(tree, 'test-project', { id: 'ts#foo' });

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    expect(projectConfig.metadata).toEqual({ generator: 'ts#foo' });
  });

  it('should not rewrite project.json when re-run with the same metadata', () => {
    tree.write(
      'apps/test-project/project.json',
      JSON.stringify({
        name: 'test-project',
        root: 'apps/test-project',
        targets: { build: { executor: 'nx:noop' } },
      }),
    );

    addGeneratorMetadata(tree, 'test-project', { id: 'ts#foo' });
    const first = tree.read('apps/test-project/project.json', 'utf-8');

    addGeneratorMetadata(tree, 'test-project', { id: 'ts#foo' });
    const second = tree.read('apps/test-project/project.json', 'utf-8');

    // Re-running must leave the file byte-identical (no key reorder)
    expect(second).toEqual(first);
  });

  it('should update metadata when additional metadata changes', () => {
    tree.write(
      'apps/test-project/project.json',
      JSON.stringify({
        name: 'test-project',
        root: 'apps/test-project',
        targets: {},
      }),
    );

    addGeneratorMetadata(tree, 'test-project', { id: 'ts#foo' });
    addGeneratorMetadata(
      tree,
      'test-project',
      { id: 'ts#foo' },
      { port: 4200 },
    );

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );
    expect(projectConfig.metadata).toEqual({
      generator: 'ts#foo',
      port: 4200,
    });
  });
});

describe('addComponentGeneratorMetadata', () => {
  let tree: Tree;
  const mockGeneratorInfo: NxGeneratorInfo = {
    id: 'test-generator',
    metric: 'test-metric',
    resolvedFactoryPath: '/path/to/factory',
    resolvedSchemaPath: '/path/to/schema',
    description: 'Test generator description',
  };

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();

    // Setup package.json with a scope
    tree.write(
      'package.json',
      JSON.stringify({
        name: '@my-scope/monorepo',
        version: '1.0.0',
      }),
    );
  });

  it('should add component metadata to project without existing components', () => {
    // Create a project without metadata
    tree.write(
      'apps/test-project/project.json',
      JSON.stringify({
        name: 'test-project',
        root: 'apps/test-project',
        targets: {},
      }),
    );

    addComponentGeneratorMetadata(
      tree,
      'test-project',
      mockGeneratorInfo,
      'src/test-component',
      'test-component',
    );

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );

    expect(projectConfig.metadata).toBeDefined();
    expect(projectConfig.metadata.components).toHaveLength(1);
    expect(projectConfig.metadata.components[0]).toEqual({
      generator: 'test-generator',
      path: 'src/test-component',
      name: 'test-component',
    });
  });

  it('should add component metadata with additional metadata', () => {
    tree.write(
      'apps/test-project/project.json',
      JSON.stringify({
        name: 'test-project',
        root: 'apps/test-project',
        targets: {},
      }),
    );

    addComponentGeneratorMetadata(
      tree,
      'test-project',
      mockGeneratorInfo,
      'src/test-component',
      'test-component',
      {
        port: 8080,
        customField: 'value',
      },
    );

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );

    expect(projectConfig.metadata.components[0]).toEqual({
      generator: 'test-generator',
      path: 'src/test-component',
      name: 'test-component',
      port: 8080,
      customField: 'value',
    });
  });

  it('should add component metadata without component name', () => {
    tree.write(
      'apps/test-project/project.json',
      JSON.stringify({
        name: 'test-project',
        root: 'apps/test-project',
        targets: {},
      }),
    );

    addComponentGeneratorMetadata(
      tree,
      'test-project',
      mockGeneratorInfo,
      'src/unnamed-component',
      undefined,
      {
        port: 3000,
      },
    );

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );

    expect(projectConfig.metadata.components[0]).toEqual({
      generator: 'test-generator',
      path: 'src/unnamed-component',
      port: 3000,
    });
    expect(projectConfig.metadata.components[0].name).toBeUndefined();
  });

  it('should append to existing components array', () => {
    tree.write(
      'apps/test-project/project.json',
      JSON.stringify({
        name: 'test-project',
        root: 'apps/test-project',
        targets: {},
        metadata: {
          components: [
            {
              generator: 'existing-generator',
              name: 'existing-component',
            },
          ],
        },
      }),
    );

    addComponentGeneratorMetadata(
      tree,
      'test-project',
      mockGeneratorInfo,
      'src/new-component',
      'new-component',
    );

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );

    expect(projectConfig.metadata.components).toHaveLength(2);
    expect(projectConfig.metadata.components[0]).toEqual({
      generator: 'existing-generator',
      name: 'existing-component',
    });
    expect(projectConfig.metadata.components[1]).toEqual({
      generator: 'test-generator',
      path: 'src/new-component',
      name: 'new-component',
    });
  });

  it('should not add duplicate component metadata', () => {
    tree.write(
      'apps/test-project/project.json',
      JSON.stringify({
        name: 'test-project',
        root: 'apps/test-project',
        targets: {},
        metadata: {
          components: [
            {
              generator: 'test-generator',
              name: 'test-component',
            },
          ],
        },
      }),
    );

    addComponentGeneratorMetadata(
      tree,
      'test-project',
      mockGeneratorInfo,
      'src/test-component',
      'test-component',
    );

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );

    // Should still have only 1 component
    expect(projectConfig.metadata.components).toHaveLength(1);
    expect(projectConfig.metadata.components[0]).toEqual({
      generator: 'test-generator',
      name: 'test-component',
    });
  });

  it('should preserve existing metadata fields', () => {
    tree.write(
      'apps/test-project/project.json',
      JSON.stringify({
        name: 'test-project',
        root: 'apps/test-project',
        targets: {},
        metadata: {
          generator: 'project-generator',
          otherField: 'value',
        },
      }),
    );

    addComponentGeneratorMetadata(
      tree,
      'test-project',
      mockGeneratorInfo,
      'src/test-component',
      'test-component',
    );

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );

    expect(projectConfig.metadata.generator).toBe('project-generator');
    expect(projectConfig.metadata.otherField).toBe('value');
    expect(projectConfig.metadata.components).toHaveLength(1);
  });

  it('should work with fully qualified project names', () => {
    tree.write(
      'apps/test-project/project.json',
      JSON.stringify({
        name: '@my-scope/test-project',
        root: 'apps/test-project',
        targets: {},
      }),
    );

    addComponentGeneratorMetadata(
      tree,
      'test-project',
      mockGeneratorInfo,
      'src/test-component',
      'test-component',
    );

    const projectConfig = JSON.parse(
      tree.read('apps/test-project/project.json', 'utf-8'),
    );

    expect(projectConfig.metadata.components).toHaveLength(1);
    expect(projectConfig.metadata.components[0]).toEqual({
      generator: 'test-generator',
      path: 'src/test-component',
      name: 'test-component',
    });
  });
});

describe('addDependencyToTargetIfNotPresent', () => {
  const makeProject = (): ProjectConfiguration => ({
    name: 'test-project',
    root: 'apps/test-project',
  });

  it('should create the target if it does not exist', () => {
    const project = makeProject();
    addDependencyToTargetIfNotPresent(project, 'build', 'lint');
    expect(project.targets?.build?.dependsOn).toEqual(['lint']);
  });

  it('should add a string dependency to an existing target', () => {
    const project = makeProject();
    project.targets = { build: { dependsOn: ['compile'] } };
    addDependencyToTargetIfNotPresent(project, 'build', 'bundle');
    expect(project.targets.build.dependsOn).toEqual(['compile', 'bundle']);
  });

  it('should not duplicate a string dependency', () => {
    const project = makeProject();
    project.targets = { build: { dependsOn: ['compile', 'bundle'] } };
    addDependencyToTargetIfNotPresent(project, 'build', 'bundle');
    expect(project.targets.build.dependsOn).toEqual(['compile', 'bundle']);
  });

  it('should add an object dependency', () => {
    const project = makeProject();
    addDependencyToTargetIfNotPresent(project, 'dev', {
      projects: ['other-project'],
      target: 'dev',
    });
    expect(project.targets?.['dev']?.dependsOn).toEqual([
      { projects: ['other-project'], target: 'dev' },
    ]);
  });

  it('should not duplicate an object dependency with identical projects/target', () => {
    const project = makeProject();
    project.targets = {
      dev: {
        dependsOn: [{ projects: ['other-project'], target: 'dev' }],
      },
    };
    addDependencyToTargetIfNotPresent(project, 'dev', {
      projects: ['other-project'],
      target: 'dev',
    });
    expect(project.targets['dev'].dependsOn).toEqual([
      { projects: ['other-project'], target: 'dev' },
    ]);
  });

  it('should treat string-projects and single-element-array-projects as equivalent', () => {
    const project = makeProject();
    project.targets = {
      dev: {
        dependsOn: [{ projects: 'other-project', target: 'dev' }],
      },
    };
    addDependencyToTargetIfNotPresent(project, 'dev', {
      projects: ['other-project'],
      target: 'dev',
    });
    expect(project.targets['dev'].dependsOn).toHaveLength(1);
  });

  it('should consider object dependencies with different targets as distinct', () => {
    const project = makeProject();
    project.targets = {
      dev: {
        dependsOn: [{ projects: ['api'], target: 'dev' }],
      },
    };
    addDependencyToTargetIfNotPresent(project, 'dev', {
      projects: ['api'],
      target: 'serve-watch',
    });
    expect(project.targets['dev'].dependsOn).toEqual([
      { projects: ['api'], target: 'dev' },
      { projects: ['api'], target: 'serve-watch' },
    ]);
  });

  it('should be idempotent when called repeatedly with the same inputs', () => {
    const project = makeProject();
    for (let i = 0; i < 5; i++) {
      addDependencyToTargetIfNotPresent(project, 'build', 'compile');
      addDependencyToTargetIfNotPresent(project, 'build', {
        projects: ['other'],
        target: 'build',
      });
    }
    expect(project.targets?.build?.dependsOn).toEqual([
      'compile',
      { projects: ['other'], target: 'build' },
    ]);
  });

  it('should not reorder existing dependencies when re-adding one in the middle', () => {
    const project = makeProject();
    project.targets = {
      build: {
        dependsOn: [
          '@e2e/website:build',
          '@e2e/website-no-router:build',
          '^build',
        ],
      },
    };
    addDependencyToTargetIfNotPresent(project, 'build', '@e2e/website:build');
    addDependencyToTargetIfNotPresent(
      project,
      'build',
      '@e2e/website-no-router:build',
    );
    expect(project.targets.build.dependsOn).toEqual([
      '@e2e/website:build',
      '@e2e/website-no-router:build',
      '^build',
    ]);
  });
});

describe('mergeTarget', () => {
  it('should author the target when it does not exist', () => {
    expect(
      mergeTarget(undefined, { dependsOn: ['lint', 'compile', 'test'] }),
    ).toEqual({ dependsOn: ['lint', 'compile', 'test'] });
  });

  it('should keep dependencies another generator added', () => {
    expect(
      mergeTarget(
        { dependsOn: ['lint', 'compile', 'test', 'bundle'] },
        { dependsOn: ['lint', 'compile', 'test'] },
      ),
    ).toEqual({ dependsOn: ['lint', 'compile', 'test', 'bundle'] });
  });

  it('should add a missing dependency without duplicating the existing ones', () => {
    expect(
      mergeTarget({ dependsOn: ['compile'] }, { dependsOn: ['compile'] }),
    ).toEqual({ dependsOn: ['compile'] });
    expect(
      mergeTarget({ dependsOn: ['bundle'] }, { dependsOn: ['compile'] }),
    ).toEqual({ dependsOn: ['bundle', 'compile'] });
  });

  it('should deduplicate object dependencies', () => {
    expect(
      mergeTarget(
        { dependsOn: [{ projects: 'other', target: 'build' }] },
        { dependsOn: [{ projects: ['other'], target: 'build' }] },
      ).dependsOn,
    ).toEqual([{ projects: 'other', target: 'build' }]);
  });

  it('should let the generator own every key other than dependsOn', () => {
    expect(
      mergeTarget(
        {
          executor: 'nx:noop',
          cache: false,
          options: { command: 'stale' },
        },
        {
          executor: 'nx:run-commands',
          outputs: ['{workspaceRoot}/dist/{projectRoot}/tsc'],
          options: { command: 'tsc --build tsconfig.lib.json' },
        },
      ),
    ).toEqual({
      executor: 'nx:run-commands',
      cache: false,
      outputs: ['{workspaceRoot}/dist/{projectRoot}/tsc'],
      options: { command: 'tsc --build tsconfig.lib.json' },
    });
  });

  it('should serialize in the same key order whether authored or merged', () => {
    const desired = {
      executor: 'nx:run-commands',
      dependsOn: ['compile'],
      options: { command: 'rolldown -c rolldown.config.ts' },
      cache: true,
    };
    expect(Object.keys(mergeTarget(undefined, desired))).toEqual(
      Object.keys(mergeTarget(mergeTarget(undefined, desired), desired)),
    );
  });

  it('should be idempotent when applied repeatedly', () => {
    let target = mergeTarget(
      { dependsOn: ['bundle'] },
      {
        dependsOn: ['compile'],
      },
    );
    for (let i = 0; i < 5; i++) {
      target = mergeTarget(target, { dependsOn: ['compile'] });
    }
    expect(target.dependsOn).toEqual(['bundle', 'compile']);
  });
});

describe('addArtifactDependencyToTargets', () => {
  const makeProject = (): ProjectConfiguration => ({
    name: 'test-project',
    root: 'apps/test-project',
  });

  it('should register the dependency on both build and assemble', () => {
    const project = makeProject();
    addArtifactDependencyToTargets(project, 'bundle');
    expect(project.targets?.build?.dependsOn).toEqual(['bundle']);
    expect(project.targets?.assemble?.dependsOn).toEqual(['bundle']);
  });

  it('should append to the existing dependencies of both targets', () => {
    const project = makeProject();
    project.targets = {
      build: { dependsOn: ['lint', 'compile', 'test'] },
      assemble: { dependsOn: ['compile'] },
    };
    addArtifactDependencyToTargets(project, 'docker');
    expect(project.targets.build.dependsOn).toEqual([
      'lint',
      'compile',
      'test',
      'docker',
    ]);
    expect(project.targets.assemble.dependsOn).toEqual(['compile', 'docker']);
  });

  it('should be idempotent so a re-run does not grow either target', () => {
    const project = makeProject();
    addArtifactDependencyToTargets(project, 'bundle');
    addArtifactDependencyToTargets(project, 'bundle');
    expect(project.targets?.build?.dependsOn).toEqual(['bundle']);
    expect(project.targets?.assemble?.dependsOn).toEqual(['bundle']);
  });
});

describe('addArtifactProjectToTargets', () => {
  const makeProject = (): ProjectConfiguration => ({
    name: 'common-constructs',
    root: 'packages/common/constructs',
  });

  it('should register build against build and assemble against assemble', () => {
    const project = makeProject();
    addArtifactProjectToTargets(project, '@proj/api');
    expect(project.targets?.build?.dependsOn).toEqual(['@proj/api:build']);
    expect(project.targets?.assemble?.dependsOn).toEqual([
      '@proj/api:assemble',
    ]);
  });

  it('should accumulate each consumed project in registration order', () => {
    const project = makeProject();
    addArtifactProjectToTargets(project, '@proj/api');
    addArtifactProjectToTargets(project, '@proj/website');
    expect(project.targets?.build?.dependsOn).toEqual([
      '@proj/api:build',
      '@proj/website:build',
    ]);
    expect(project.targets?.assemble?.dependsOn).toEqual([
      '@proj/api:assemble',
      '@proj/website:assemble',
    ]);
  });

  it('should be idempotent so a re-run does not grow either target', () => {
    const project = makeProject();
    addArtifactProjectToTargets(project, '@proj/api');
    addArtifactProjectToTargets(project, '@proj/api');
    expect(project.targets?.build?.dependsOn).toEqual(['@proj/api:build']);
    expect(project.targets?.assemble?.dependsOn).toEqual([
      '@proj/api:assemble',
    ]);
  });
});

describe('normalizeTargetKeyOrder', () => {
  it('should order keys to match Nx serialization so generators are idempotent', () => {
    const normalized = normalizeTargetKeyOrder({
      options: { command: 'foo' },
      continuous: true,
      executor: 'nx:run-commands',
      dependsOn: ['compile'],
    });
    expect(Object.keys(normalized)).toEqual([
      'executor',
      'dependsOn',
      'continuous',
      'options',
    ]);
  });

  it('should order inputs immediately before outputs', () => {
    const normalized = normalizeTargetKeyOrder({
      outputs: ['{options.outputPath}'],
      options: {},
      inputs: ['default'],
      cache: true,
      executor: 'nx:noop',
    });
    expect(Object.keys(normalized)).toEqual([
      'executor',
      'cache',
      'inputs',
      'outputs',
      'options',
    ]);
  });

  it('should place unknown keys after known keys, preserving value identity', () => {
    const options = { command: 'foo' };
    const normalized = normalizeTargetKeyOrder({
      custom: 'x',
      options,
      executor: 'nx:run-commands',
    });
    expect(Object.keys(normalized)).toEqual(['executor', 'options', 'custom']);
    expect(normalized.options).toBe(options);
  });

  it('should keep multiple unknown keys after known keys in their original order', () => {
    const normalized = normalizeTargetKeyOrder({
      zebra: 1,
      options: {},
      alpha: 2,
      executor: 'nx:run-commands',
      mike: 3,
    });
    // Known keys ordered first; unknown keys retain their authored order.
    expect(Object.keys(normalized)).toEqual([
      'executor',
      'options',
      'zebra',
      'alpha',
      'mike',
    ]);
  });
});

describe('addComponentTargetToProjectTarget', () => {
  it('should create a project-level dev aggregating the component dev target', () => {
    const targets: any = { 'my-mcp-dev': { continuous: true } };
    addComponentTargetToProjectTarget(targets, 'my-mcp-dev');
    expect(targets.dev).toEqual({
      continuous: true,
      dependsOn: ['my-mcp-dev'],
    });
  });

  it('should accumulate each component dev target under the project dev', () => {
    const targets: any = {
      dev: { continuous: true, dependsOn: ['first-dev'] },
      'second-dev': { continuous: true },
    };
    addComponentTargetToProjectTarget(targets, 'second-dev');
    // Project-level dev runs both components
    expect(targets.dev.dependsOn).toEqual(['first-dev', 'second-dev']);
  });

  it('should not duplicate a component dev target on re-run', () => {
    const targets: any = { 'my-mcp-dev': { continuous: true } };
    addComponentTargetToProjectTarget(targets, 'my-mcp-dev');
    addComponentTargetToProjectTarget(targets, 'my-mcp-dev');
    expect(targets.dev.dependsOn).toEqual(['my-mcp-dev']);
  });

  it('should aggregate under the project target the caller names', () => {
    const targets: any = { 'my-mcp-emulate': { continuous: true } };
    addComponentTargetToProjectTarget(targets, 'my-mcp-emulate', 'emulate');
    expect(targets.emulate).toEqual({
      continuous: true,
      dependsOn: ['my-mcp-emulate'],
    });
    // Only the named target is touched.
    expect(targets.dev).toBeUndefined();
  });

  it('should accumulate each component under the project target the caller names', () => {
    const targets: any = {
      emulate: { continuous: true, dependsOn: ['first-emulate'] },
      'second-emulate': { continuous: true },
    };
    addComponentTargetToProjectTarget(targets, 'second-emulate', 'emulate');
    expect(targets.emulate.dependsOn).toEqual([
      'first-emulate',
      'second-emulate',
    ]);
  });

  it('should not duplicate a component under a named project target on re-run', () => {
    const targets: any = { 'my-mcp-emulate': { continuous: true } };
    addComponentTargetToProjectTarget(targets, 'my-mcp-emulate', 'emulate');
    addComponentTargetToProjectTarget(targets, 'my-mcp-emulate', 'emulate');
    expect(targets.emulate.dependsOn).toEqual(['my-mcp-emulate']);
  });
});

describe('mergeTargetDefault', () => {
  const addCache = (base: any) => ({ ...base, cache: true });

  it('should apply to an empty object when the value is unset', () => {
    expect(mergeTargetDefault(undefined, addCache)).toEqual({ cache: true });
  });

  it('should merge onto and preserve the object form', () => {
    expect(mergeTargetDefault({ dependsOn: ['^build'] }, addCache)).toEqual({
      dependsOn: ['^build'],
      cache: true,
    });
  });

  it('should merge into the first unfiltered entry of the array form', () => {
    expect(
      mergeTargetDefault(
        [{ dependsOn: ['^build'] }, { filter: { plugin: '@nx/vite' } }],
        addCache,
      ),
    ).toEqual([
      { dependsOn: ['^build'], cache: true },
      { filter: { plugin: '@nx/vite' } },
    ]);
  });

  it('should prepend a catch-all entry when the array has only filtered entries', () => {
    expect(
      mergeTargetDefault([{ filter: { plugin: '@nx/vite' } }], addCache),
    ).toEqual([{ cache: true }, { filter: { plugin: '@nx/vite' } }]);
  });

  it('should preserve the user filtered entries and their order', () => {
    const filtered = { filter: { projects: ['tag:app'] }, inputs: ['custom'] };
    const [, kept] = mergeTargetDefault([{}, filtered], addCache) as any[];
    expect(kept).toEqual(filtered);
  });

  it('should be idempotent for the object form', () => {
    const once = mergeTargetDefault(undefined, addCache);
    expect(mergeTargetDefault(once, addCache)).toEqual(once);
  });

  it('should be idempotent for the array form', () => {
    const seed = [
      { dependsOn: ['^build'] },
      { filter: { plugin: '@nx/vite' } },
    ];
    const once = mergeTargetDefault(seed, addCache);
    expect(mergeTargetDefault(once, addCache)).toEqual(once);
  });
});

describe('mergePluginTargetDefault', () => {
  const plugin = '@nx/vitest';
  const addCache = (base: Partial<TargetConfiguration>) => ({
    cache: true,
    ...base,
  });

  it('should create a single plugin-filtered entry when the value is unset', () => {
    expect(mergePluginTargetDefault(undefined, plugin, addCache)).toEqual([
      { filter: { plugin }, cache: true },
    ]);
  });

  it('should keep the object form unchanged as the catch-all entry', () => {
    expect(
      mergePluginTargetDefault({ dependsOn: ['^build'] }, plugin, addCache),
    ).toEqual([{ dependsOn: ['^build'] }, { filter: { plugin }, cache: true }]);
  });

  it('should merge into an existing entry filtered to the plugin, keeping the filter first', () => {
    const merged = mergePluginTargetDefault(
      [
        { dependsOn: ['^build'] },
        { filter: { plugin }, inputs: ['default'], cache: false },
      ],
      plugin,
      addCache,
    );
    expect(merged).toEqual([
      { dependsOn: ['^build'] },
      { filter: { plugin }, inputs: ['default'], cache: false },
    ]);
    expect(Object.keys(merged[1])[0]).toBe('filter');
  });

  it('should leave other filtered entries and their order untouched', () => {
    const projects = { filter: { projects: ['tag:app'] }, inputs: ['custom'] };
    const otherPlugin = { filter: { plugin: '@nx/vite' }, cache: false };
    const narrower = { filter: { plugin, projects: ['a'] }, inputs: ['a'] };
    expect(
      mergePluginTargetDefault(
        [projects, otherPlugin, narrower],
        plugin,
        addCache,
      ),
    ).toEqual([
      projects,
      otherPlugin,
      narrower,
      { filter: { plugin }, cache: true },
    ]);
  });

  it('should be idempotent for the object form', () => {
    const once = mergePluginTargetDefault(
      { dependsOn: ['^build'] },
      plugin,
      addCache,
    );
    expect(mergePluginTargetDefault(once, plugin, addCache)).toEqual(once);
  });

  it('should be idempotent for the array form', () => {
    const seed = [
      { dependsOn: ['^build'] },
      { filter: { plugin: '@nx/vite' } },
    ];
    const once = mergePluginTargetDefault(seed, plugin, addCache);
    expect(mergePluginTargetDefault(once, plugin, addCache)).toEqual(once);
  });
});
