/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  addProjectConfiguration,
  getProjects,
  readProjectConfiguration,
  type Tree,
  updateProjectConfiguration,
  writeJson,
} from '@nx/devkit';
import { beforeEach, describe, expect, it } from 'vitest';
import { agentcoreGatewayGenerator } from '../../../agentcore-gateway/generator.js';
import { pyMcpServerGenerator } from '../../../py/mcp-server/generator.js';
import { tsSmithyApiGenerator } from '../../../smithy/ts/api/generator.js';
import { tsAgentGenerator } from '../../../ts/agent/generator.js';
import { tsMcpServerGenerator } from '../../../ts/mcp-server/generator.js';
import type { ComponentMetadata } from '../../../utils/nx.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import migration from './migration.js';

type Replacement = readonly [current: string, vended: string];

const TS_HOST = "const HOST = process.env.HOST || '127.0.0.1';\n";
const PY_HOST = 'host=os.environ.get("HOST", "127.0.0.1")';

const LISTEN: Replacement[] = [
  [TS_HOST, ''],
  ['.listen(PORT, HOST', '.listen(PORT'],
  ['on ${HOST}:${PORT}', 'on port ${PORT}'],
];
const OPEN_HOST_CONSTANT: Replacement[] = [
  [TS_HOST, "const HOST = '0.0.0.0';\n"],
];
const CDK_ENV: Replacement[] = [["        HOST: '0.0.0.0',\n", '']];
const TF_ENV: Replacement[] = [['    HOST                  = "0.0.0.0"\n', '']];
const TS_DOCKERFILE: Replacement[] = [['ENV HOST=0.0.0.0\n\n', '']];
const PY_DOCKERFILE: Replacement[] = [
  [
    "# keeps FastMCP's localhost only Host check off, the CMD --host alone does not\nENV HOST=0.0.0.0\n",
    '',
  ],
];
const PY_SERVER: Replacement[] = [[PY_HOST, 'host="0.0.0.0"']];

const CDK_AGENT = 'packages/common/constructs/src/app/agents/agent/agent.ts';
const TF_AGENT = 'packages/common/terraform/src/app/agents/agent/agent.tf';
const CDK_TS_MCP = 'packages/common/constructs/src/app/mcp-servers/mcp/mcp.ts';
const CDK_PY_MCP =
  'packages/common/constructs/src/app/mcp-servers/py-mcp/py-mcp.ts';
const AGENT_ENTRY = 'apps/ts-project/src/agent/index.ts';
const TS_MCP_ENTRY = 'apps/ts-project/src/mcp/http.ts';
const PY_MCP_DIR = 'apps/py-project/proj_py_project/py_mcp';

const regress = (tree: Tree, file: string, replacements: Replacement[]) => {
  let content = tree.read(file, 'utf-8') ?? '';
  for (const [current, vended] of replacements) {
    expect(content, `${file} has ${current}`).toContain(current);
    content = content.replaceAll(current, vended);
  }
  tree.write(file, content);
};

const snapshotOf = (tree: Tree, files: string[]) =>
  Object.fromEntries(files.map((file) => [file, tree.read(file, 'utf-8')]));

const addTsProject = (tree: Tree) => {
  addProjectConfiguration(tree, 'ts-project', {
    root: 'apps/ts-project',
    sourceRoot: 'apps/ts-project/src',
    targets: {},
  });
  writeJson(tree, 'apps/ts-project/tsconfig.json', {});
  writeJson(tree, 'apps/ts-project/package.json', {
    name: 'ts-project',
    version: '1.0.0',
  });
};

const addPyProject = (tree: Tree) => {
  addProjectConfiguration(tree, 'proj.py_project', {
    root: 'apps/py-project',
    sourceRoot: 'apps/py-project/proj_py_project',
    targets: {},
  });
  tree.write(
    'apps/py-project/pyproject.toml',
    '[project]\nname = "proj.py_project"\nversion = "0.1.0"\ndependencies = []\n\n[dependency-groups]\ndev = []\n',
  );
};

const uvicornCommands = (tree: Tree) => {
  const { targets } = readProjectConfiguration(tree, 'proj.py_project');
  return [
    targets?.['py-mcp-serve']?.options.commands,
    targets?.['py-mcp-dev']?.options.commands,
  ];
};

const recordComponent = (
  tree: Tree,
  projectName: string,
  changes: Partial<ComponentMetadata>,
) => {
  const project = readProjectConfiguration(tree, projectName);
  const metadata = project.metadata as { components: ComponentMetadata[] };
  const [component, ...rest] = metadata.components;
  updateProjectConfiguration(tree, projectName, {
    ...project,
    metadata: {
      ...metadata,
      components: [{ ...component, ...changes }, ...rest],
    },
  });
};

const regressUvicorn = (tree: Tree) => {
  const project = readProjectConfiguration(tree, 'proj.py_project');
  for (const name of ['py-mcp-serve', 'py-mcp-dev']) {
    const options = project.targets![name].options;
    options.commands = options.commands.map((c: string) =>
      c.replace(' --port', ' --host 0.0.0.0 --port'),
    );
  }
  writeJson(tree, 'apps/py-project/project.json', project);
};

describe('agent-mcp-loopback-bind', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeUsingTsSolutionSetup();
    tree.write('aws-nx-plugin.config.mts', 'export default {};\n');
    addTsProject(tree);
    addPyProject(tree);
  });

  describe.each(['http', 'a2a', 'ag-ui'] as const)(
    'ts#agent %s',
    (protocol) => {
      const entryReplacements =
        protocol === 'http' ? LISTEN : OPEN_HOST_CONSTANT;

      it('should match a freshly generated agent on CDK', async () => {
        await tsAgentGenerator(tree, {
          project: 'ts-project',
          name: 'agent',
          protocol,
          iac: 'cdk',
        });
        const generated = snapshotOf(tree, [AGENT_ENTRY, CDK_AGENT]);
        regress(tree, AGENT_ENTRY, entryReplacements);
        regress(tree, CDK_AGENT, CDK_ENV);

        await migration(tree);

        expect(snapshotOf(tree, [AGENT_ENTRY, CDK_AGENT])).toEqual(generated);
      });

      it('should match a freshly generated agent container on Terraform', async () => {
        await tsAgentGenerator(tree, {
          project: 'ts-project',
          name: 'agent',
          protocol,
          iac: 'terraform',
          infra: 'agentcore-ecr',
        });
        const dockerfile = 'apps/ts-project/src/agent/Dockerfile';
        const files = [AGENT_ENTRY, TF_AGENT, dockerfile];
        const generated = snapshotOf(tree, files);
        regress(tree, AGENT_ENTRY, entryReplacements);
        regress(tree, TF_AGENT, TF_ENV);
        regress(tree, dockerfile, TS_DOCKERFILE);

        await migration(tree);

        expect(snapshotOf(tree, files)).toEqual(generated);
      });
    },
  );

  it('should match a freshly generated ts#mcp-server container', async () => {
    await tsMcpServerGenerator(tree, {
      project: 'ts-project',
      name: 'mcp',
      iac: 'cdk',
      infra: 'agentcore-ecr',
    });
    const dockerfile = 'apps/ts-project/src/mcp/Dockerfile';
    const files = [TS_MCP_ENTRY, CDK_TS_MCP, dockerfile];
    const generated = snapshotOf(tree, files);
    regress(tree, TS_MCP_ENTRY, LISTEN);
    regress(tree, CDK_TS_MCP, CDK_ENV);
    regress(tree, dockerfile, TS_DOCKERFILE);

    await migration(tree);

    expect(snapshotOf(tree, files)).toEqual(generated);
  });

  it.each(['agentcore', 'agentcore-ecr'] as const)(
    'should match a freshly generated py#mcp-server on %s',
    async (infra) => {
      await pyMcpServerGenerator(tree, {
        project: 'proj.py_project',
        name: 'py-mcp',
        iac: 'cdk',
        infra,
      });
      const server = `${PY_MCP_DIR}/server.py`;
      const dockerfile = `${PY_MCP_DIR}/Dockerfile`;
      const files = [
        server,
        CDK_PY_MCP,
        ...(tree.exists(dockerfile) ? [dockerfile] : []),
      ];
      const generated = snapshotOf(tree, files);
      const commands = uvicornCommands(tree);
      regress(tree, server, PY_SERVER);
      regress(tree, CDK_PY_MCP, CDK_ENV);
      if (tree.exists(dockerfile)) {
        regress(tree, dockerfile, PY_DOCKERFILE);
      }
      regressUvicorn(tree);

      await migration(tree);

      expect(snapshotOf(tree, files)).toEqual(generated);
      expect(uvicornCommands(tree)).toEqual(commands);
    },
  );

  it('should add the os import to a server.py written before it read PORT', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'proj.py_project',
      name: 'py-mcp',
      iac: 'cdk',
    });
    const server = `${PY_MCP_DIR}/server.py`;
    regress(tree, server, [
      [PY_HOST, 'host="0.0.0.0"'],
      ['import os\n\n', ''],
      ['    port=int(os.environ.get("PORT", 8000)),\n', ''],
    ]);
    regress(tree, CDK_PY_MCP, CDK_ENV);

    await migration(tree);

    const migrated = tree.read(server, 'utf-8');
    expect(migrated).toMatch(/^import os\n/);
    expect(migrated).toContain(PY_HOST);
  });

  it('should match a freshly generated Smithy local server and gateway', async () => {
    await tsSmithyApiGenerator(tree, {
      name: 'smithy-api',
      infra: 'rest-lambda',
      auth: 'iam',
      iac: 'cdk',
    });
    await agentcoreGatewayGenerator(tree, {
      name: 'my-gateway',
      iac: 'cdk',
      protocol: 'http',
    });
    const smithy = [...getProjects(tree).values()].find(
      (p) =>
        (p.metadata as { generator?: string })?.generator === 'ts#smithy-api',
    )!;
    const files = [
      `${smithy.sourceRoot}/local-server.ts`,
      'packages/my-gateway/local-dev.ts',
    ];
    const generated = snapshotOf(tree, files);
    for (const file of files) {
      regress(tree, file, LISTEN);
    }

    await migration(tree);

    expect(snapshotOf(tree, files)).toEqual(generated);
  });

  it('should bind an agent with no infrastructure without touching any runtime', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
      infra: 'none',
    });
    const generated = tree.read(AGENT_ENTRY, 'utf-8');
    regress(tree, AGENT_ENTRY, LISTEN);

    await migration(tree);

    expect(tree.read(AGENT_ENTRY, 'utf-8')).toEqual(generated);
  });

  it('should migrate every agent and MCP server across projects', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
    });
    await tsMcpServerGenerator(tree, {
      project: 'ts-project',
      name: 'mcp',
      iac: 'cdk',
    });
    await pyMcpServerGenerator(tree, {
      project: 'proj.py_project',
      name: 'py-mcp',
      iac: 'cdk',
    });
    const files = [
      AGENT_ENTRY,
      TS_MCP_ENTRY,
      `${PY_MCP_DIR}/server.py`,
      CDK_AGENT,
      CDK_TS_MCP,
      CDK_PY_MCP,
    ];
    const generated = snapshotOf(tree, files);
    regress(tree, AGENT_ENTRY, LISTEN);
    regress(tree, TS_MCP_ENTRY, LISTEN);
    regress(tree, `${PY_MCP_DIR}/server.py`, PY_SERVER);
    for (const file of [CDK_AGENT, CDK_TS_MCP, CDK_PY_MCP]) {
      regress(tree, file, CDK_ENV);
    }

    const { nextSteps } = await migration(tree);

    expect(snapshotOf(tree, files)).toEqual(generated);
    expect(nextSteps).toHaveLength(1);
    expect(nextSteps).toMatchSnapshot();
  });

  it.each([
    { recorded: 'its name and rc', changes: {} },
    {
      recorded: 'no name or rc',
      changes: { name: undefined, rc: undefined },
    },
  ])(
    'should find the runtime of an agent generated with the default name and $recorded',
    async ({ changes }) => {
      await tsAgentGenerator(tree, { project: 'ts-project', iac: 'cdk' });
      const construct =
        'packages/common/constructs/src/app/agents/ts-project-agent/ts-project-agent.ts';
      const files = [AGENT_ENTRY, construct];
      const generated = snapshotOf(tree, files);
      regress(tree, AGENT_ENTRY, LISTEN);
      regress(tree, construct, CDK_ENV);
      recordComponent(tree, 'ts-project', changes);

      await migration(tree);

      expect(snapshotOf(tree, files)).toEqual(generated);
    },
  );

  it('should change nothing on a project generated by this version', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
    });
    await pyMcpServerGenerator(tree, {
      project: 'proj.py_project',
      name: 'py-mcp',
      iac: 'cdk',
    });
    const files = [
      AGENT_ENTRY,
      `${PY_MCP_DIR}/server.py`,
      CDK_AGENT,
      CDK_PY_MCP,
    ];
    const generated = snapshotOf(tree, files);

    const { nextSteps } = await migration(tree);

    expect(snapshotOf(tree, files)).toEqual(generated);
    expect(nextSteps).toEqual([]);
  });

  it.each([
    {
      path: 'a CDK ts#agent',
      setup: async (tree: Tree) => {
        await tsAgentGenerator(tree, {
          project: 'ts-project',
          name: 'agent',
          iac: 'cdk',
        });
        regress(tree, AGENT_ENTRY, LISTEN);
        regress(tree, CDK_AGENT, CDK_ENV);
        return [AGENT_ENTRY, CDK_AGENT];
      },
    },
    {
      path: 'a Terraform ts#agent container',
      setup: async (tree: Tree) => {
        await tsAgentGenerator(tree, {
          project: 'ts-project',
          name: 'agent',
          iac: 'terraform',
          infra: 'agentcore-ecr',
        });
        const dockerfile = 'apps/ts-project/src/agent/Dockerfile';
        regress(tree, AGENT_ENTRY, LISTEN);
        regress(tree, TF_AGENT, TF_ENV);
        regress(tree, dockerfile, TS_DOCKERFILE);
        return [AGENT_ENTRY, TF_AGENT, dockerfile];
      },
    },
    {
      path: 'a py#mcp-server container',
      setup: async (tree: Tree) => {
        await pyMcpServerGenerator(tree, {
          project: 'proj.py_project',
          name: 'py-mcp',
          iac: 'cdk',
          infra: 'agentcore-ecr',
        });
        const server = `${PY_MCP_DIR}/server.py`;
        const dockerfile = `${PY_MCP_DIR}/Dockerfile`;
        regress(tree, server, PY_SERVER);
        regress(tree, CDK_PY_MCP, CDK_ENV);
        regress(tree, dockerfile, PY_DOCKERFILE);
        regressUvicorn(tree);
        return [server, CDK_PY_MCP, dockerfile, 'apps/py-project/project.json'];
      },
    },
  ])('should be a no op when run twice on $path', async ({ setup }) => {
    const files = await setup(tree);
    await migration(tree);
    const once = snapshotOf(tree, files);

    const { nextSteps } = await migration(tree);

    expect(snapshotOf(tree, files)).toEqual(once);
    expect(nextSteps).toEqual([]);
  });

  it('should skip an agent whose runtime environment it cannot recognise', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
    });
    regress(tree, AGENT_ENTRY, LISTEN);
    regress(tree, CDK_AGENT, [
      ...CDK_ENV,
      ['environmentVariables: {', 'environmentVariables: withDefaults({'],
      ['      },\n    });', '      }),\n    });'],
    ]);
    const before = snapshotOf(tree, [AGENT_ENTRY, CDK_AGENT]);

    const { nextSteps } = await migration(tree);

    expect(snapshotOf(tree, [AGENT_ENTRY, CDK_AGENT])).toEqual(before);
    expect(nextSteps).toHaveLength(1);
    expect(nextSteps?.[0]).toContain(AGENT_ENTRY);
    expect(nextSteps?.[0]).toContain(CDK_AGENT);
  });

  it('should skip a py#mcp-server whose runtime sets another HOST and explain the Host check', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'proj.py_project',
      name: 'py-mcp',
      iac: 'cdk',
    });
    const server = `${PY_MCP_DIR}/server.py`;
    regress(tree, server, PY_SERVER);
    regress(tree, CDK_PY_MCP, [["HOST: '0.0.0.0'", "HOST: '127.0.0.1'"]]);
    regressUvicorn(tree);
    const before = tree.read(server, 'utf-8');
    const commands = uvicornCommands(tree);

    const { nextSteps } = await migration(tree);

    expect(tree.read(server, 'utf-8')).toEqual(before);
    expect(uvicornCommands(tree)).toEqual(commands);
    expect(nextSteps).toHaveLength(1);
    expect(nextSteps?.[0]).toContain(server);
    expect(nextSteps?.[0]).toContain('Host header check');
  });

  it('should skip an agent whose runtime infrastructure is missing', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
    });
    regress(tree, AGENT_ENTRY, LISTEN);
    tree.delete(CDK_AGENT);
    const before = tree.read(AGENT_ENTRY, 'utf-8');

    const { nextSteps } = await migration(tree);

    expect(tree.read(AGENT_ENTRY, 'utf-8')).toEqual(before);
    expect(nextSteps?.[0]).toContain('no runtime infrastructure');
  });

  it('should leave a custom entry file and its runtime alone', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
    });
    regress(tree, AGENT_ENTRY, [
      [TS_HOST, ''],
      ['server.listen(PORT, HOST)', "server.listen(PORT, '::1')"],
    ]);
    regress(tree, CDK_AGENT, CDK_ENV);
    const before = snapshotOf(tree, [AGENT_ENTRY, CDK_AGENT]);

    const { nextSteps } = await migration(tree);

    expect(snapshotOf(tree, [AGENT_ENTRY, CDK_AGENT])).toEqual(before);
    expect(nextSteps).toHaveLength(1);
    expect(nextSteps?.[0]).toContain('does not match the shape');
  });

  it('should still bind the entry file when only the Dockerfile has diverged', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
      infra: 'agentcore-ecr',
    });
    const dockerfile = 'apps/ts-project/src/agent/Dockerfile';
    regress(tree, AGENT_ENTRY, LISTEN);
    regress(tree, CDK_AGENT, CDK_ENV);
    regress(tree, dockerfile, [...TS_DOCKERFILE, ['EXPOSE 8080\n', '']]);

    const { nextSteps } = await migration(tree);

    expect(tree.read(AGENT_ENTRY, 'utf-8')).toContain(TS_HOST);
    expect(tree.read(CDK_AGENT, 'utf-8')).toContain("HOST: '0.0.0.0'");
    expect(tree.read(dockerfile, 'utf-8')).not.toContain('HOST');
    expect(nextSteps?.join('\n')).toContain(dockerfile);
  });

  it('should give HOST to the runtime of an entry file already bound by hand', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
    });
    const generated = tree.read(CDK_AGENT, 'utf-8');
    regress(tree, CDK_AGENT, CDK_ENV);

    const { nextSteps } = await migration(tree);

    expect(tree.read(CDK_AGENT, 'utf-8')).toEqual(generated);
    expect(nextSteps).toEqual([]);
  });

  it('should ignore a component whose entry file is missing', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
    });
    tree.delete(AGENT_ENTRY);
    regress(tree, CDK_AGENT, CDK_ENV);
    const before = tree.read(CDK_AGENT, 'utf-8');

    const { nextSteps } = await migration(tree);

    expect(tree.read(CDK_AGENT, 'utf-8')).toEqual(before);
    expect(nextSteps).toEqual([]);
  });

  it('should keep a log line the user edited', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
      infra: 'none',
    });
    regress(tree, AGENT_ENTRY, [
      ...LISTEN,
      ['`TRPC server listening on port ${PORT}`', '`up on ${PORT}`'],
    ]);

    await migration(tree);

    const migrated = tree.read(AGENT_ENTRY, 'utf-8');
    expect(migrated).toContain('server.listen(PORT, HOST)');
    expect(migrated).toContain('`up on ${PORT}`');
  });

  it('should migrate an agent recorded under its old ts#strands-agent id', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
    });
    const generated = snapshotOf(tree, [AGENT_ENTRY, CDK_AGENT]);
    regress(tree, AGENT_ENTRY, LISTEN);
    regress(tree, CDK_AGENT, CDK_ENV);
    recordComponent(tree, 'ts-project', { generator: 'ts#strands-agent' });

    await migration(tree);

    expect(snapshotOf(tree, [AGENT_ENTRY, CDK_AGENT])).toEqual(generated);
  });

  it('should leave the entry file alone when HOST cannot be written to its runtime', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
    });
    regress(tree, AGENT_ENTRY, LISTEN);
    tree.write(
      CDK_AGENT,
      (tree.read(CDK_AGENT, 'utf-8') ?? '').replace(
        /environmentVariables: \{[\s\S]*?\n {6}\},/,
        'environmentVariables: {},',
      ),
    );
    const before = snapshotOf(tree, [AGENT_ENTRY, CDK_AGENT]);

    const { nextSteps } = await migration(tree);

    expect(snapshotOf(tree, [AGENT_ENTRY, CDK_AGENT])).toEqual(before);
    expect(nextSteps).toHaveLength(1);
    expect(nextSteps?.[0]).toContain(`${AGENT_ENTRY} was left alone`);
    expect(nextSteps?.[0]).toContain(CDK_AGENT);
  });

  it('should report a runtime it cannot write for an entry file already bound by hand', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'proj.py_project',
      name: 'py-mcp',
      iac: 'cdk',
    });
    const server = `${PY_MCP_DIR}/server.py`;
    regress(tree, CDK_PY_MCP, [["HOST: '0.0.0.0'", "HOST: '::'"]]);
    const before = tree.read(server, 'utf-8');

    const { nextSteps } = await migration(tree);

    expect(tree.read(server, 'utf-8')).toEqual(before);
    expect(nextSteps).toHaveLength(1);
    expect(nextSteps?.[0]).toContain(`${server} reads HOST`);
    expect(nextSteps?.[0]).toContain('Host header check');
  });

  it.each([
    {
      reason: 'has an unrecognised shape',
      change: (tree: Tree, server: string) =>
        regress(tree, server, [[PY_HOST, 'host="::"']]),
    },
    {
      reason: 'is missing',
      change: (tree: Tree, server: string) => tree.delete(server),
    },
  ])(
    'should keep the uvicorn host of a server.py that $reason',
    async ({ change }) => {
      await pyMcpServerGenerator(tree, {
        project: 'proj.py_project',
        name: 'py-mcp',
        iac: 'cdk',
      });
      change(tree, `${PY_MCP_DIR}/server.py`);
      regress(tree, CDK_PY_MCP, CDK_ENV);
      regressUvicorn(tree);
      const commands = uvicornCommands(tree);
      const runtime = tree.read(CDK_PY_MCP, 'utf-8');

      await migration(tree);

      expect(uvicornCommands(tree)).toEqual(commands);
      expect(tree.read(CDK_PY_MCP, 'utf-8')).toEqual(runtime);
    },
  );

  it('should drop the open uvicorn host from every command form', async () => {
    await pyMcpServerGenerator(tree, {
      project: 'proj.py_project',
      name: 'py-mcp',
      iac: 'cdk',
    });
    const uvicorn = 'uv run uvicorn proj_py_project.py_mcp.http:app';
    const project = readProjectConfiguration(tree, 'proj.py_project');
    updateProjectConfiguration(tree, 'proj.py_project', {
      ...project,
      targets: {
        ...project.targets,
        'py-mcp-serve': {
          executor: 'nx:run-commands',
          options: {
            commands: [
              { command: `${uvicorn} --host 0.0.0.0 --port 8000` },
              'echo --host 0.0.0.0',
            ],
          },
        },
        'py-mcp-dev': {
          executor: 'nx:run-commands',
          options: { command: `${uvicorn} --host=0.0.0.0 --port 8000` },
        },
      },
    });

    await migration(tree);

    const { targets } = readProjectConfiguration(tree, 'proj.py_project');
    expect(targets?.['py-mcp-serve'].options.commands).toEqual([
      { command: `${uvicorn} --port 8000` },
      'echo --host 0.0.0.0',
    ]);
    expect(targets?.['py-mcp-dev'].options.command).toEqual(
      `${uvicorn} --port 8000`,
    );
  });

  it('should keep the line endings of a CRLF Dockerfile', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
      infra: 'agentcore-ecr',
    });
    const dockerfile = 'apps/ts-project/src/agent/Dockerfile';
    const generated = tree.read(dockerfile, 'utf-8') ?? '';
    regress(tree, AGENT_ENTRY, LISTEN);
    regress(tree, CDK_AGENT, CDK_ENV);
    regress(tree, dockerfile, TS_DOCKERFILE);
    tree.write(
      dockerfile,
      (tree.read(dockerfile, 'utf-8') ?? '').replaceAll('\n', '\r\n'),
    );

    await migration(tree);

    expect(tree.read(dockerfile, 'utf-8')).toEqual(
      generated.replaceAll('\n', '\r\n'),
    );
  });

  it('should report a Dockerfile that sets another HOST and still bind the entry file', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
      infra: 'agentcore-ecr',
    });
    const dockerfile = 'apps/ts-project/src/agent/Dockerfile';
    regress(tree, AGENT_ENTRY, LISTEN);
    regress(tree, CDK_AGENT, CDK_ENV);
    regress(tree, dockerfile, [['ENV HOST=0.0.0.0', 'ENV HOST=::']]);
    const before = tree.read(dockerfile, 'utf-8');

    const { nextSteps } = await migration(tree);

    expect(tree.read(AGENT_ENTRY, 'utf-8')).toContain(TS_HOST);
    expect(tree.read(dockerfile, 'utf-8')).toEqual(before);
    expect(nextSteps).toHaveLength(2);
    expect(nextSteps?.[1]).toContain(dockerfile);
  });

  it.each([
    { recorded: 'iac', changes: { infra: undefined }, bound: false },
    {
      recorded: 'neither infra nor iac',
      changes: { infra: undefined, iac: undefined },
      bound: true,
    },
  ])(
    'should decide from $recorded whether an agent with no runtime file is deployed',
    async ({ changes, bound }) => {
      await tsAgentGenerator(tree, {
        project: 'ts-project',
        name: 'agent',
        iac: 'cdk',
      });
      regress(tree, AGENT_ENTRY, LISTEN);
      tree.delete(CDK_AGENT);
      recordComponent(tree, 'ts-project', changes);

      const { nextSteps } = await migration(tree);

      expect(tree.read(AGENT_ENTRY, 'utf-8')?.includes(TS_HOST)).toBe(bound);
      expect(nextSteps).toHaveLength(1);
    },
  );

  it.each([
    { recorded: 'another generator', changes: { generator: 'ts#nx-plugin' } },
    { recorded: 'no path', changes: { path: undefined } },
  ])(
    'should ignore a component recorded with $recorded',
    async ({ changes }) => {
      await tsAgentGenerator(tree, {
        project: 'ts-project',
        name: 'agent',
        iac: 'cdk',
      });
      regress(tree, AGENT_ENTRY, LISTEN);
      regress(tree, CDK_AGENT, CDK_ENV);
      recordComponent(tree, 'ts-project', changes);
      const before = snapshotOf(tree, [AGENT_ENTRY, CDK_AGENT]);

      const { nextSteps } = await migration(tree);

      expect(snapshotOf(tree, [AGENT_ENTRY, CDK_AGENT])).toEqual(before);
      expect(nextSteps).toEqual([]);
    },
  );

  it('should read a Dockerfile HOST set in the legacy ENV form', async () => {
    await tsAgentGenerator(tree, {
      project: 'ts-project',
      name: 'agent',
      iac: 'cdk',
      infra: 'agentcore-ecr',
    });
    const dockerfile = 'apps/ts-project/src/agent/Dockerfile';
    regress(tree, AGENT_ENTRY, LISTEN);
    regress(tree, CDK_AGENT, CDK_ENV);
    regress(tree, dockerfile, [
      ['ENV HOST=0.0.0.0', 'ENV NODE_ENV production\nENV HOST 0.0.0.0'],
    ]);
    const before = tree.read(dockerfile, 'utf-8');

    const { nextSteps } = await migration(tree);

    expect(tree.read(AGENT_ENTRY, 'utf-8')).toContain(TS_HOST);
    expect(tree.read(dockerfile, 'utf-8')).toEqual(before);
    expect(nextSteps).toHaveLength(1);
  });
});
