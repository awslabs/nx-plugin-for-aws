/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import { parse, stringify } from '@iarna/toml';
import type { Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import {
  type DeclaredPy,
  declareDependencies,
} from './declared-dependencies.js';
import type { UVPyprojectToml } from './nxlv-python.js';
import {
  addDependenciesToPyProjectToml,
  addWorkspaceDependencyToPyProject,
} from './py.js';

const declaration = declareDependencies()({
  py: [
    { name: 'fastapi' },
    { name: 'uvicorn' },
    { name: 'aws-lambda-powertools' },
    { name: 'aws-lambda-powertools[tracer]' },
  ],
});
type SpecPyDep = DeclaredPy<typeof declaration>;

describe('addDependenciesToPyProjectToml', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  it('should add dependencies to an empty pyproject.toml', () => {
    // Setup: Create a basic pyproject.toml
    const initialToml = {
      project: {
        name: 'test-project',
        version: '0.1.0',
        dependencies: [],
      },
    };
    tree.write('test-project/pyproject.toml', stringify(initialToml));

    // Act: Add dependencies
    const deps: SpecPyDep[] = ['fastapi', 'uvicorn'];
    addDependenciesToPyProjectToml(tree, 'test-project', declaration, deps);

    // Assert: Verify dependencies were added
    const updatedToml = parse(
      tree.read('test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('fastapi=='),
      ),
    ).toBe(true);
    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('uvicorn=='),
      ),
    ).toBe(true);
    expect(updatedToml.project.dependencies).toHaveLength(2);
  });

  it('should add dependencies to existing dependencies without duplicates', () => {
    // Setup: Create pyproject.toml with existing dependencies
    const initialToml = {
      project: {
        name: 'test-project',
        version: '0.1.0',
        dependencies: ['requests>=2.25.0', 'pydantic~=2.0.0'],
      },
    };
    tree.write('test-project/pyproject.toml', stringify(initialToml));

    // Act: Add new dependencies
    const deps: SpecPyDep[] = ['fastapi', 'uvicorn'];
    addDependenciesToPyProjectToml(tree, 'test-project', declaration, deps);

    // Assert: Verify all dependencies are present
    const updatedToml = parse(
      tree.read('test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

    expect(updatedToml.project.dependencies).toContain('requests>=2.25.0');
    expect(updatedToml.project.dependencies).toContain('pydantic~=2.0.0');
    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('fastapi=='),
      ),
    ).toBe(true);
    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('uvicorn=='),
      ),
    ).toBe(true);
    expect(updatedToml.project.dependencies).toHaveLength(4);
  });

  it('should replace existing dependencies with same name', () => {
    // Setup: Create pyproject.toml with existing fastapi dependency
    const initialToml = {
      project: {
        name: 'test-project',
        version: '0.1.0',
        dependencies: ['fastapi>=0.100.0', 'requests>=2.25.0'],
      },
    };
    tree.write('test-project/pyproject.toml', stringify(initialToml));

    // Act: Add fastapi dependency (should replace existing)
    const deps: SpecPyDep[] = ['fastapi'];
    addDependenciesToPyProjectToml(tree, 'test-project', declaration, deps);

    // Assert: Verify fastapi was replaced and requests remains
    const updatedToml = parse(
      tree.read('test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('fastapi=='),
      ),
    ).toBe(true);
    expect(updatedToml.project.dependencies).toContain('requests>=2.25.0');
    expect(updatedToml.project.dependencies).toHaveLength(2);

    // Ensure old fastapi version is not present
    expect(updatedToml.project.dependencies).not.toContain('fastapi>=0.100.0');
  });

  it('should not reorder dependencies when re-adding existing ones', () => {
    // First add fastapi and uvicorn, alongside a pre-existing dep.
    tree.write(
      'test-project/pyproject.toml',
      stringify({
        project: {
          name: 'test-project',
          version: '0.1.0',
          dependencies: ['requests>=2.25.0'],
        },
      }),
    );
    addDependenciesToPyProjectToml(tree, 'test-project', declaration, [
      'fastapi',
      'uvicorn',
    ]);

    const afterFirstAdd = (
      parse(
        tree.read('test-project/pyproject.toml', 'utf-8'),
      ) as UVPyprojectToml
    ).project.dependencies;

    // Re-adding the same deps must leave the list byte-identical, not move the
    // entries to the end.
    addDependenciesToPyProjectToml(tree, 'test-project', declaration, [
      'fastapi',
      'uvicorn',
    ]);

    const afterSecondAdd = (
      parse(
        tree.read('test-project/pyproject.toml', 'utf-8'),
      ) as UVPyprojectToml
    ).project.dependencies;

    expect(afterSecondAdd).toEqual(afterFirstAdd);
  });

  it('should handle pyproject.toml without existing dependencies array', () => {
    // Setup: Create pyproject.toml without dependencies array
    const initialToml = {
      project: {
        name: 'test-project',
        version: '0.1.0',
      },
    };
    tree.write('test-project/pyproject.toml', stringify(initialToml));

    // Act: Add dependencies
    const deps: SpecPyDep[] = ['fastapi', 'uvicorn'];
    addDependenciesToPyProjectToml(tree, 'test-project', declaration, deps);

    // Assert: Verify dependencies were added
    const updatedToml = parse(
      tree.read('test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('fastapi=='),
      ),
    ).toBe(true);
    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('uvicorn=='),
      ),
    ).toBe(true);
    expect(updatedToml.project.dependencies).toHaveLength(2);
  });

  it('should treat bare package and the same package with extras as distinct', () => {
    // Setup: Create pyproject.toml with extras-qualified dependencies
    const initialToml = {
      project: {
        name: 'test-project',
        version: '0.1.0',
        dependencies: [
          'fastapi[all]>=0.100.0',
          'requests[security]>=2.25.0',
          'pydantic>=2.0.0,<3.0.0',
        ],
      },
    };
    tree.write('test-project/pyproject.toml', stringify(initialToml));

    // Act: Add bare fastapi — must not wipe the `fastapi[all]` variant
    const deps: SpecPyDep[] = ['fastapi'];
    addDependenciesToPyProjectToml(tree, 'test-project', declaration, deps);

    const updatedToml = parse(
      tree.read('test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('fastapi=='),
      ),
    ).toBe(true);
    expect(updatedToml.project.dependencies).toContain('fastapi[all]>=0.100.0');
    expect(updatedToml.project.dependencies).toContain(
      'requests[security]>=2.25.0',
    );
    expect(updatedToml.project.dependencies).toContain(
      'pydantic>=2.0.0,<3.0.0',
    );
    expect(updatedToml.project.dependencies).toHaveLength(4);
  });

  it('should preserve existing extras entries when a later call adds the bare package', () => {
    const initialToml = {
      project: {
        name: 'test-project',
        version: '0.1.0',
        dependencies: [
          'aws-lambda-powertools==3.27.0',
          'aws-lambda-powertools[tracer]==3.27.0',
          'aws-lambda-powertools[parser]==3.27.0',
        ],
      },
    };
    tree.write('test-project/pyproject.toml', stringify(initialToml));

    addDependenciesToPyProjectToml(tree, 'test-project', declaration, [
      'aws-lambda-powertools',
    ]);

    const updatedToml = parse(
      tree.read('test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

    expect(
      updatedToml.project.dependencies.some((dep) =>
        /^aws-lambda-powertools==/.test(dep),
      ),
    ).toBe(true);
    expect(updatedToml.project.dependencies).toContain(
      'aws-lambda-powertools[tracer]==3.27.0',
    );
    expect(updatedToml.project.dependencies).toContain(
      'aws-lambda-powertools[parser]==3.27.0',
    );
    expect(updatedToml.project.dependencies).toHaveLength(3);
  });

  it('should replace an existing extras entry when the same extras set is re-added', () => {
    const initialToml = {
      project: {
        name: 'test-project',
        version: '0.1.0',
        dependencies: ['aws-lambda-powertools[tracer]>=2.0.0'],
      },
    };
    tree.write('test-project/pyproject.toml', stringify(initialToml));

    addDependenciesToPyProjectToml(tree, 'test-project', declaration, [
      'aws-lambda-powertools[tracer]',
    ]);

    const updatedToml = parse(
      tree.read('test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

    expect(updatedToml.project.dependencies).toHaveLength(1);
    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('aws-lambda-powertools[tracer]=='),
      ),
    ).toBe(true);
    expect(updatedToml.project.dependencies).not.toContain(
      'aws-lambda-powertools[tracer]>=2.0.0',
    );
  });

  it('should replace existing dependencies that differ only by PEP 503 normalization', () => {
    const initialToml = {
      project: {
        name: 'test-project',
        version: '0.1.0',
        dependencies: [
          'FastAPI>=0.100.0',
          'aws_lambda_powertools>=2.0.0',
          'AWS.Lambda.Powertools[Tracer]>=2.0.0',
        ],
      },
    };
    tree.write('test-project/pyproject.toml', stringify(initialToml));

    addDependenciesToPyProjectToml(tree, 'test-project', declaration, [
      'fastapi',
      'aws-lambda-powertools',
      'aws-lambda-powertools[tracer]',
    ]);

    const updatedToml = parse(
      tree.read('test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

    expect(updatedToml.project.dependencies).toHaveLength(3);
    expect(updatedToml.project.dependencies[0]).toMatch(/^fastapi==/);
    expect(updatedToml.project.dependencies[1]).toMatch(
      /^aws-lambda-powertools==/,
    );
    expect(updatedToml.project.dependencies[2]).toMatch(
      /^aws-lambda-powertools\[tracer\]==/,
    );
  });

  it('should handle multiple dependencies with some replacements', () => {
    // Setup: Create pyproject.toml with mixed existing dependencies
    const initialToml = {
      project: {
        name: 'test-project',
        version: '0.1.0',
        dependencies: [
          'fastapi>=0.100.0',
          'requests>=2.25.0',
          'aws-lambda-powertools>=2.0.0',
        ],
      },
    };
    tree.write('test-project/pyproject.toml', stringify(initialToml));

    // Act: Add dependencies (some new, some replacements)
    const deps: SpecPyDep[] = ['fastapi', 'uvicorn', 'aws-lambda-powertools'];
    addDependenciesToPyProjectToml(tree, 'test-project', declaration, deps);

    // Assert: Verify correct dependencies are present
    const updatedToml = parse(
      tree.read('test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('fastapi=='),
      ),
    ).toBe(true);
    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('uvicorn=='),
      ),
    ).toBe(true);
    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('aws-lambda-powertools=='),
      ),
    ).toBe(true);
    expect(updatedToml.project.dependencies).toContain('requests>=2.25.0');
    expect(updatedToml.project.dependencies).toHaveLength(4);

    // Ensure old versions are not present
    expect(updatedToml.project.dependencies).not.toContain('fastapi>=0.100.0');
    expect(updatedToml.project.dependencies).not.toContain(
      'aws-lambda-powertools>=2.0.0',
    );
  });

  it('should handle empty dependencies array', () => {
    // Setup: Create pyproject.toml with existing dependencies
    const initialToml = {
      project: {
        name: 'test-project',
        version: '0.1.0',
        dependencies: ['requests>=2.25.0'],
      },
    };
    tree.write('test-project/pyproject.toml', stringify(initialToml));

    // Act: Add empty dependencies array
    const deps: SpecPyDep[] = [];
    addDependenciesToPyProjectToml(tree, 'test-project', declaration, deps);

    // Assert: Verify existing dependencies remain unchanged
    const updatedToml = parse(
      tree.read('test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

    expect(updatedToml.project.dependencies).toContain('requests>=2.25.0');
    expect(updatedToml.project.dependencies).toHaveLength(1);
  });

  it('should preserve other pyproject.toml sections', () => {
    // Setup: Create comprehensive pyproject.toml
    const initialToml = {
      project: {
        name: 'test-project',
        version: '0.1.0',
        description: 'A test project',
        authors: [{ name: 'Test Author', email: 'test@example.com' }],
        dependencies: ['requests>=2.25.0'],
      },
      'dependency-groups': {
        dev: ['pytest>=7.0.0', 'black>=22.0.0'],
      },
      tool: {
        pytest: {
          testpaths: ['tests'],
        },
      },
    };
    tree.write('test-project/pyproject.toml', stringify(initialToml));

    // Act: Add dependencies
    const deps: SpecPyDep[] = ['fastapi'];
    addDependenciesToPyProjectToml(tree, 'test-project', declaration, deps);

    // Assert: Verify other sections are preserved
    const updatedToml = parse(
      tree.read('test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

    expect(updatedToml.project.name).toBe('test-project');
    expect((updatedToml as any).project.description).toBe('A test project');
    expect((updatedToml as any).project.authors).toEqual([
      { name: 'Test Author', email: 'test@example.com' },
    ]);
    expect(updatedToml['dependency-groups']?.dev).toContain('pytest>=7.0.0');
    expect(updatedToml['dependency-groups']?.dev).toContain('black>=22.0.0');
    expect((updatedToml as any).tool?.pytest?.testpaths).toEqual(['tests']);

    // And verify dependencies were updated
    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('fastapi=='),
      ),
    ).toBe(true);
    expect(updatedToml.project.dependencies).toContain('requests>=2.25.0');
  });

  it('should handle nested project directory paths', () => {
    // Setup: Create pyproject.toml in nested directory
    const initialToml = {
      project: {
        name: 'nested-project',
        version: '0.1.0',
        dependencies: [],
      },
    };
    tree.write('apps/nested/path/pyproject.toml', stringify(initialToml));

    // Act: Add dependencies to nested project
    const deps: SpecPyDep[] = ['fastapi', 'uvicorn'];
    addDependenciesToPyProjectToml(tree, 'apps/nested/path', declaration, deps);

    // Assert: Verify dependencies were added to correct file
    const updatedToml = parse(
      tree.read('apps/nested/path/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('fastapi=='),
      ),
    ).toBe(true);
    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('uvicorn=='),
      ),
    ).toBe(true);
    expect(updatedToml.project.dependencies).toHaveLength(2);
  });

  it('should handle URL dependencies without replacing them', () => {
    // Setup: Create pyproject.toml with URL dependencies
    const initialToml = {
      project: {
        name: 'test-project',
        version: '0.1.0',
        dependencies: [
          'pip@https://github.com/pypa/pip/archive/22.0.2.zip',
          'requests @ git+https://github.com/psf/requests.git@main',
          'fastapi>=0.100.0',
          'pydantic @ https://files.pythonhosted.org/packages/pydantic-2.0.0.tar.gz',
        ],
      },
    };
    tree.write('test-project/pyproject.toml', stringify(initialToml));

    // Act: Add fastapi dependency (should replace only the ProjectName requirement)
    const deps: SpecPyDep[] = ['fastapi'];
    addDependenciesToPyProjectToml(tree, 'test-project', declaration, deps);

    // Assert: Verify URL dependencies are preserved, only ProjectName fastapi is replaced
    const updatedToml = parse(
      tree.read('test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

    // URL dependencies should be preserved
    expect(updatedToml.project.dependencies).toContain(
      'pip@https://github.com/pypa/pip/archive/22.0.2.zip',
    );
    expect(updatedToml.project.dependencies).toContain(
      'requests @ git+https://github.com/psf/requests.git@main',
    );
    expect(updatedToml.project.dependencies).toContain(
      'pydantic @ https://files.pythonhosted.org/packages/pydantic-2.0.0.tar.gz',
    );

    // ProjectName fastapi should be replaced with versioned one
    expect(
      updatedToml.project.dependencies.some((dep) =>
        dep.startsWith('fastapi=='),
      ),
    ).toBe(true);
    expect(updatedToml.project.dependencies).not.toContain('fastapi>=0.100.0');

    expect(updatedToml.project.dependencies).toHaveLength(4);
  });

  it('should preserve unparseable dependency lines without throwing', () => {
    tree.write(
      'test-project/pyproject.toml',
      stringify({
        project: {
          name: 'test-project',
          version: '0.1.0',
          dependencies: ['boto3===1.44.23', 'fastapi>=0.100.0'],
        },
      }),
    );

    addDependenciesToPyProjectToml(tree, 'test-project', declaration, [
      'fastapi',
    ]);

    const updatedToml = parse(
      tree.read('test-project/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

    expect(updatedToml.project.dependencies).toHaveLength(2);
    expect(updatedToml.project.dependencies[0]).toBe('boto3===1.44.23');
    expect(updatedToml.project.dependencies[1]).toMatch(/^fastapi==/);
  });
});

describe('addWorkspaceDependencyToPyProject', () => {
  let tree: Tree;

  const dependent = { name: 'scope.consumer', root: 'packages/consumer' };

  // Helper to register a dependency project with a given [project].name.
  const writeDependency = (
    name: string,
    pyprojectName: string,
    root: string,
  ) => {
    tree.write(
      `${root}/pyproject.toml`,
      stringify({
        project: { name: pyprojectName, version: '0.1.0', dependencies: [] },
      } as UVPyprojectToml),
    );
    return { name, root };
  };

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
    tree.write(
      'packages/consumer/pyproject.toml',
      stringify({
        project: { name: 'scope-consumer', version: '0.1.0', dependencies: [] },
      } as UVPyprojectToml),
    );
  });

  const readToml = () =>
    parse(
      tree.read('packages/consumer/pyproject.toml', 'utf-8'),
    ) as UVPyprojectToml;

  it('should derive the distribution name from the dependency project pyproject', () => {
    // The dependency's [project].name is the authoritative distribution name
    // uv writes to uv.lock; the dependent must reference that exact value so
    // @nxlv/python infers the workspace edge.
    const dependency = writeDependency(
      'scope.my_lib',
      'scope-my-lib',
      'packages/my_lib',
    );

    addWorkspaceDependencyToPyProject(tree, dependent, dependency);

    const toml = readToml();
    expect(toml.project.dependencies).toContain('scope-my-lib');
    expect(toml.project.dependencies).not.toContain('scope.my_lib');
    expect((toml.tool as any).uv.sources['scope-my-lib']).toEqual({
      workspace: true,
    });
    expect((toml.tool as any).uv.sources['scope.my_lib']).toBeUndefined();
  });

  it('should normalise a dotted distribution name from an older dependency project', () => {
    // Defensive: even if a dependency still carries a dotted [project].name,
    // the value written into the dependent is the normalised hyphenated form.
    const dependency = writeDependency(
      'scope.my_lib',
      'scope.my_lib',
      'packages/my_lib',
    );

    addWorkspaceDependencyToPyProject(tree, dependent, dependency);

    const toml = readToml();
    expect(toml.project.dependencies).toEqual(['scope-my-lib']);
    expect((toml.tool as any).uv.sources['scope-my-lib']).toEqual({
      workspace: true,
    });
  });

  it('should fall back to the Nx project id when the dependency has no pyproject', () => {
    addWorkspaceDependencyToPyProject(tree, dependent, {
      name: 'scope.my_lib',
      root: 'packages/missing',
    });

    const toml = readToml();
    expect(toml.project.dependencies).toEqual(['scope-my-lib']);
  });

  it('should not add a duplicate when re-run', () => {
    const dependency = writeDependency(
      'scope.my_lib',
      'scope-my-lib',
      'packages/my_lib',
    );

    addWorkspaceDependencyToPyProject(tree, dependent, dependency);
    addWorkspaceDependencyToPyProject(tree, dependent, dependency);

    const toml = readToml();
    expect(toml.project.dependencies).toEqual(['scope-my-lib']);
  });

  it.each([
    'scope_my_lib',
    'Scope.My.Lib>=0.1.0',
    'scope-my-lib~=0.1',
    'scope-my-lib===0.1.0',
    'scope-my-lib >=0.1.0',
    'scope-my-lib[extra]',
  ])('should not duplicate an existing dependency matching %s', (existing) => {
    const dependency = writeDependency(
      'scope.my_lib',
      'scope-my-lib',
      'packages/my_lib',
    );
    tree.write(
      'packages/consumer/pyproject.toml',
      stringify({
        project: {
          name: 'scope-consumer',
          version: '0.1.0',
          dependencies: [existing],
        },
      } as UVPyprojectToml),
    );

    addWorkspaceDependencyToPyProject(tree, dependent, dependency);

    expect(readToml().project.dependencies).toEqual([existing]);
  });

  it('should preserve an unparseable dependency line without throwing', () => {
    const dependency = writeDependency(
      'scope.my_lib',
      'scope-my-lib',
      'packages/my_lib',
    );
    tree.write(
      'packages/consumer/pyproject.toml',
      stringify({
        project: {
          name: 'scope-consumer',
          version: '0.1.0',
          dependencies: ['boto3===1.44.23'],
        },
      } as UVPyprojectToml),
    );

    addWorkspaceDependencyToPyProject(tree, dependent, dependency);

    expect(readToml().project.dependencies).toEqual([
      'boto3===1.44.23',
      'scope-my-lib',
    ]);
  });

  it('should not treat a non-ProjectName URL dependency as a duplicate match', () => {
    const dependency = writeDependency(
      'scope.my_lib',
      'scope-my-lib',
      'packages/my_lib',
    );
    const urlDep = 'scope-my-lib @ file:///tmp/my_lib';
    tree.write(
      'packages/consumer/pyproject.toml',
      stringify({
        project: {
          name: 'scope-consumer',
          version: '0.1.0',
          dependencies: [urlDep],
        },
      } as UVPyprojectToml),
    );

    addWorkspaceDependencyToPyProject(tree, dependent, dependency);

    expect(readToml().project.dependencies).toEqual([urlDep, 'scope-my-lib']);
  });
});

describe('addDependenciesToPyProjectToml uv override-dependencies', () => {
  let tree: Tree;

  const strandsDeclaration = declareDependencies()({
    py: [{ name: 'strands-agents' }],
  });
  const rootText = () => tree.read('pyproject.toml', 'utf-8');

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
    tree.write(
      'pyproject.toml',
      stringify({
        project: { name: 'proj', version: '0.1.0', dependencies: [] },
        tool: { uv: { workspace: { members: ['packages/p'] } } },
      } as any),
    );
    tree.write(
      'packages/p/pyproject.toml',
      stringify({
        project: { name: 'p', version: '0.1.0', dependencies: [] },
      } as UVPyprojectToml),
    );
  });

  it('should leave the workspace root unchanged when a dependency is added', () => {
    const before = rootText();

    addDependenciesToPyProjectToml(tree, 'packages/p', strandsDeclaration, [
      'strands-agents',
    ]);

    expect(rootText()).toBe(before);
  });
});
