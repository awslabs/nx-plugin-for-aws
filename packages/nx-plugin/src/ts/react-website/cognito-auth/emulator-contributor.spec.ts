/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { generateFiles } from '@nx/devkit';
import { createTree } from '@nx/devkit/testing';
import ts from 'typescript';

/**
 * The vended contributor, run rather than grepped. Its three AWS SDK packages
 * are vended to a user's workspace and only one of them is a dependency of this
 * repo, so each import is rewritten to a stub beside it, the way
 * `utils/shared-emulator-scripts.spec.ts` does for the AppConfig client. The
 * stub forwards every command to the in-memory Cognito and IAM below, so what
 * is exercised is the contributor's own logic against a service that behaves
 * like the emulator: nothing about the module itself changes.
 */

/** A command class per operation, recognisable by `kind`, plus the client. */
const sdkStub = (commands: string[]): string => `
const command = (kind) =>
  class {
    constructor(input) {
      this.kind = kind;
      this.input = input ?? {};
    }
  };

${commands.map((name) => `export const ${name}Command = command('${name}');`).join('\n')}

class Client {
  constructor(config) {
    globalThis.__clientConfigs.push(config);
  }
  async send(c) {
    return await globalThis.__send(c);
  }
}
${['CognitoIdentityProviderClient', 'CognitoIdentityClient', 'IAMClient']
  .map((name) => `export const ${name} = Client;`)
  .join('\n')}
`;

const STUBS: Record<string, string> = {
  '@aws-sdk/client-cognito-identity-provider': sdkStub([
    'AdminCreateUser',
    'AdminSetUserPassword',
    'CreateUserPool',
    'CreateUserPoolClient',
    'CreateUserPoolDomain',
    'DescribeUserPool',
    'ListUserPoolClients',
    'ListUserPools',
  ]),
  '@aws-sdk/client-cognito-identity': sdkStub([
    'CreateIdentityPool',
    'ListIdentityPools',
    'SetIdentityPoolRoles',
  ]),
  '@aws-sdk/client-iam': sdkStub([
    'CreateRole',
    'GetRole',
    'PutRolePolicy',
    'UpdateAssumeRolePolicy',
  ]),
};

interface SentCommand {
  kind: string;
  input: Record<string, any>;
}

/** Where the contributor's module and its stubs are written. */
let directory: string;
/** The compiled contributor, imported fresh so module state never carries over. */
let load: () => Promise<{
  default: {
    name: string;
    contribute(context: unknown): Promise<void>;
  };
}>;

const WEBSITE_PORT = '4201';

/**
 * The credentials file the emulator writes for a run, which the contributor
 * reads so every process derives the same seeded password.
 */
let credentialsPath: string;
const EMULATOR_SECRET = 'emulatorRunSecretAAAAAAAAAAAAAAAAAAAAAAA';

const render = (): string => {
  const tree = createTree();
  generateFiles(
    tree,
    join(import.meta.dirname, 'files', 'emulator', 'contributors'),
    'rendered',
    {
      esm: true,
      websiteProjectName: '@proj/site',
      websiteNameKebabCase: 'site',
      websiteNameSnakeCase: 'site',
      websitePort: WEBSITE_PORT,
      // Inside the temporary directory, so the spec writes nowhere else.
      publicDirFromContributors: './public',
      runtimeConfigWorkspacePath: 'packages/site/public/runtime-config.json',
    },
  );
  const source = tree.read('rendered/site-cognito.ts', 'utf-8');
  if (source === null) {
    throw new Error('The contributor template produced no file');
  }
  return source;
};

beforeAll(() => {
  directory = mkdtempSync(join(import.meta.dirname, '.tmp-contributor-'));
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({ type: 'module' }),
  );
  credentialsPath = join(directory, 'emulator_credentials');
  writeFileSync(
    credentialsPath,
    `[default]\naws_access_key_id = EMULATORKEY\naws_secret_access_key = ${EMULATOR_SECRET}\n`,
  );
  // The contract the contributor imports its types from; types only, so the
  // transpiled module never reaches it, but the file keeps the import honest.
  writeFileSync(join(directory, 'contributors.js'), 'export {};\n');
  for (const [name, stub] of Object.entries(STUBS)) {
    writeFileSync(join(directory, `${name.split('/').pop()}.js`), stub);
  }
  let compiled = ts.transpileModule(render(), {
    compilerOptions: { module: ts.ModuleKind.ESNext },
  }).outputText;
  for (const name of Object.keys(STUBS)) {
    compiled = compiled.replaceAll(
      `'${name}'`,
      `'./${name.split('/').pop()}.js'`,
    );
  }
  const modulePath = join(directory, 'site-cognito.js');
  writeFileSync(modulePath, compiled);
  // A cache-busting query per call, so each test gets module-level state fresh.
  let run = 0;
  load = () => import(`${modulePath}?run=${run++}`);
});

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

/**
 * An in-memory Cognito and IAM that answers the way the emulator does, so the
 * contributor is exercised against behaviour rather than against assertions
 * about its text. `pageSize` forces the list calls to paginate.
 */
const fakeService = (
  options: { pageSize?: number; failCreates?: string[] } = {},
) => {
  const pageSize = options.pageSize ?? 60;
  const failCreates = new Set(options.failCreates ?? []);
  const state = {
    pools: [] as { Id: string; Name: string; Domain?: string }[],
    clients: [] as { ClientId: string; ClientName: string; poolId: string }[],
    identityPools: [] as { IdentityPoolId: string; IdentityPoolName: string }[],
    roles: [] as { RoleName: string; Arn: string }[],
    users: [] as { Username: string; poolId: string }[],
  };
  const sent: SentCommand[] = [];
  /** One page of a list, keyed by the opaque token the caller sends back. */
  const page = <T>(items: T[], token: string | undefined, key: string) => {
    const from = token ? Number(token.slice(key.length + 1)) : 0;
    const slice = items.slice(from, from + pageSize);
    const next = from + pageSize;
    return {
      items: slice,
      nextToken: next < items.length ? `${key}-${next}` : undefined,
    };
  };

  const send = async (command: SentCommand): Promise<any> => {
    sent.push({ kind: command.kind, input: command.input });
    const { kind, input } = command;
    if (failCreates.has(kind)) {
      throw new Error(`${kind} refused`);
    }
    switch (kind) {
      case 'ListUserPools': {
        const { items, nextToken } = page(
          state.pools,
          input.NextToken,
          'pools',
        );
        return { UserPools: items, NextToken: nextToken };
      }
      case 'CreateUserPool': {
        const pool = {
          Id: `us-east-1_${state.pools.length}abc`,
          Name: input.PoolName,
        };
        state.pools.push(pool);
        return { UserPool: pool };
      }
      case 'DescribeUserPool':
        return {
          UserPool: state.pools.find((pool) => pool.Id === input.UserPoolId),
        };
      case 'CreateUserPoolDomain': {
        const pool = state.pools.find((p) => p.Id === input.UserPoolId)!;
        if (pool.Domain) {
          throw new Error('domain already exists');
        }
        pool.Domain = input.Domain;
        return { ManagedLoginVersion: 1 };
      }
      case 'ListUserPoolClients': {
        const { items, nextToken } = page(
          state.clients.filter((c) => c.poolId === input.UserPoolId),
          input.NextToken,
          'clients',
        );
        return { UserPoolClients: items, NextToken: nextToken };
      }
      case 'CreateUserPoolClient': {
        const client = {
          ClientId: `client${state.clients.length}`,
          ClientName: input.ClientName,
          poolId: input.UserPoolId,
        };
        state.clients.push(client);
        return { UserPoolClient: client };
      }
      case 'ListIdentityPools': {
        const { items, nextToken } = page(
          state.identityPools,
          input.NextToken,
          'identities',
        );
        return { IdentityPools: items, NextToken: nextToken };
      }
      case 'CreateIdentityPool': {
        const pool = {
          IdentityPoolId: `us-east-1:pool-${state.identityPools.length}`,
          IdentityPoolName: input.IdentityPoolName,
        };
        state.identityPools.push(pool);
        return pool;
      }
      case 'SetIdentityPoolRoles':
        return {};
      case 'GetRole': {
        const role = state.roles.find((r) => r.RoleName === input.RoleName);
        if (!role) {
          // What IAM answers, and what the emulator answers.
          throw new Error('NoSuchEntity');
        }
        return { Role: role };
      }
      case 'CreateRole': {
        const role = {
          RoleName: input.RoleName,
          Arn: `arn:aws:iam::000000000000:role/${input.RoleName}`,
        };
        state.roles.push(role);
        return { Role: role };
      }
      case 'PutRolePolicy':
      case 'UpdateAssumeRolePolicy':
        return {};
      case 'AdminCreateUser': {
        if (
          state.users.some(
            (user) =>
              user.Username === input.Username &&
              user.poolId === input.UserPoolId,
          )
        ) {
          throw new Error('UsernameExistsException');
        }
        state.users.push({
          Username: input.Username,
          poolId: input.UserPoolId,
        });
        return {};
      }
      case 'AdminSetUserPassword':
        return {};
      default:
        throw new Error(`Unexpected command ${kind}`);
    }
  };
  return { state, sent, send };
};

const context = () => ({
  endpoint: 'https://127.0.0.1:9297',
  region: 'us-east-1',
  caCertificate: Buffer.from('a certificate'),
  runtimeConfig: {} as Record<string, Record<string, unknown>>,
});

/** The commands of one kind the contributor sent. */
const of = (sent: SentCommand[], kind: string) =>
  sent.filter((command) => command.kind === kind);

/** The password out of the line the contributor prints. */
const SIGN_IN = /as emuuser with password (.+)$/;

const run = async (
  service: ReturnType<typeof fakeService>,
  emulatorContext = context(),
) => {
  (globalThis as any).__send = service.send;
  (globalThis as any).__clientConfigs = [];
  process.env.AWS_SHARED_CREDENTIALS_FILE = credentialsPath;
  const module = await load();
  await module.default.contribute(emulatorContext);
  return emulatorContext;
};

const runtimeConfigFile = () =>
  JSON.parse(
    readFileSync(join(directory, 'public', 'runtime-config.json'), 'utf-8'),
  );

/**
 * The lock one copy of this contributor holds while it converges, beside the
 * credentials file the emulator wrote for this run — so it is per emulator and
 * goes away with it.
 */
const lockPath = () => join(directory, 'contributor-locks', 'site-cognito');

afterEach(() => {
  rmSync(join(directory, 'public'), { recursive: true, force: true });
  rmSync(join(directory, 'contributor-locks'), {
    recursive: true,
    force: true,
  });
});

describe('vended website cognito contributor', () => {
  it('should give every client the emulator certificate and no endpoint', async () => {
    await run(fakeService());

    const configs = (globalThis as any).__clientConfigs;
    expect(configs).toHaveLength(3);
    for (const config of configs) {
      expect(config.requestHandler.httpsAgent.ca.toString()).toBe(
        'a certificate',
      );
      // Endpoint, Region and credentials are already in the environment.
      expect(config).not.toHaveProperty('endpoint');
    }
  });

  it('should seed the pool, domain, client, identity pool, role and user', async () => {
    const service = fakeService();

    await run(service);

    expect(service.state.pools).toEqual([
      { Id: 'us-east-1_0abc', Name: 'site-local', Domain: 'emu-0abc' },
    ]);
    expect(service.state.clients[0].ClientName).toBe('site-local-client');
    expect(service.state.identityPools[0].IdentityPoolName).toBe(
      'site_local_identities',
    );
    expect(service.state.roles[0].RoleName).toBe('site-local-authenticated');
    expect(service.state.users[0].Username).toBe('emuuser');
  });

  it('should create a public client with the code flow and this website s callbacks', async () => {
    const service = fakeService();

    await run(service);

    const [{ input }] = of(service.sent, 'CreateUserPoolClient');
    expect(input.GenerateSecret).toBe(false);
    expect(input.AllowedOAuthFlows).toEqual(['code']);
    expect(input.AllowedOAuthFlowsUserPoolClient).toBe(true);
    expect(input.AllowedOAuthScopes).toEqual(['openid', 'email', 'profile']);
    // The vended redirect_uri is the origin the developer opened plus the base
    // path, so both loopback spellings have to be accepted.
    expect(input.CallbackURLs).toEqual([
      `http://127.0.0.1:${WEBSITE_PORT}`,
      `http://127.0.0.1:${WEBSITE_PORT}/`,
      `http://localhost:${WEBSITE_PORT}`,
      `http://localhost:${WEBSITE_PORT}/`,
    ]);
    expect(input.LogoutURLs).toEqual(input.CallbackURLs);
  });

  it('should attach the authenticated role to the identity pool', async () => {
    const service = fakeService();

    await run(service);

    // GetCredentialsForIdentity refuses a pool with no roles, as AWS does.
    const [{ input }] = of(service.sent, 'SetIdentityPoolRoles');
    expect(input.Roles).toEqual({
      authenticated: 'arn:aws:iam::000000000000:role/site-local-authenticated',
    });
    expect(input.IdentityPoolId).toBe(
      service.state.identityPools[0].IdentityPoolId,
    );

    const trust = JSON.parse(
      of(service.sent, 'CreateRole')[0].input.AssumeRolePolicyDocument,
    );
    expect(trust.Statement[0].Condition.StringEquals).toEqual({
      'cognito-identity.amazonaws.com:aud':
        service.state.identityPools[0].IdentityPoolId,
    });
  });

  it('should set a password meeting the deployed pool s policy', async () => {
    const service = fakeService();

    await run(service);
    await run(service);

    const passwords = of(service.sent, 'AdminSetUserPassword').map(
      ({ input }) => input.Password as string,
    );
    expect(passwords).toHaveLength(2);
    // The same in every process and on every run of the same emulator, so the
    // line each one prints is a password that actually works.
    expect(passwords[0]).toBe(passwords[1]);
    for (const password of passwords) {
      expect(password.length).toBeGreaterThanOrEqual(8);
      expect(password).toMatch(/[a-z]/);
      expect(password).toMatch(/[A-Z]/);
      expect(password).toMatch(/[0-9]/);
      expect(password).toMatch(/[^A-Za-z0-9]/);
    }
    expect(
      of(service.sent, 'AdminSetUserPassword').every(
        ({ input }) => input.Permanent === true,
      ),
    ).toBe(true);
    expect(
      of(service.sent, 'CreateUserPool')[0].input.Policies.PasswordPolicy,
    ).toEqual({
      MinimumLength: 8,
      RequireUppercase: true,
      RequireLowercase: true,
      RequireNumbers: true,
      RequireSymbols: true,
    });
  });

  it('should derive a different password once the emulator restarts', async () => {
    const service = fakeService();
    await run(service);

    // A new emulator run writes a new key beside its new certificate.
    writeFileSync(
      credentialsPath,
      '[default]\naws_access_key_id = EMULATORKEY\naws_secret_access_key = aDifferentRunSecretBBBBBBBBBBBBBBBBBBBBBB\n',
    );
    await run(fakeService());

    const [first, second] = of(service.sent, 'AdminSetUserPassword').map(
      ({ input }) => input.Password as string,
    );
    expect(second ?? '').not.toBe(first);
  });

  it('should refuse to run outside an emulate target', async () => {
    const service = fakeService();
    (globalThis as any).__send = service.send;
    (globalThis as any).__clientConfigs = [];
    delete process.env.AWS_SHARED_CREDENTIALS_FILE;
    const module = await load();

    await expect(module.default.contribute(context())).rejects.toThrow(
      'Could not read the key the AWS Emulator generated for this run',
    );
  });

  it('should print the username and the password it set', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const service = fakeService();

    await run(service);

    const [password] = of(service.sent, 'AdminSetUserPassword').map(
      ({ input }) => input.Password as string,
    );
    const printed = log.mock.calls.map(([line]) => String(line)).join('\n');
    expect(printed).toContain(`as emuuser with password ${password}`);
    expect(printed).toContain('packages/site/public/runtime-config.json');
    expect(printed).toContain('no MFA');
    log.mockRestore();
  });

  it('should write the website s runtime config naming the proxy', async () => {
    const service = fakeService();

    const emulatorContext = await run(service);

    const expected = {
      region: 'us-east-1',
      identityPoolId: 'us-east-1:pool-0',
      userPoolId: 'us-east-1_0abc',
      userPoolWebClientId: 'client0',
      authority: `http://127.0.0.1:${WEBSITE_PORT}/__emu/us-east-1_0abc`,
      identityEndpoint: `http://127.0.0.1:${WEBSITE_PORT}/__emu`,
    };
    // Empty rather than absent: the website's own local-dev overrides assign
    // into them, and a deployed URL kept here would be called with emulated
    // credentials.
    expect(runtimeConfigFile()).toEqual({
      cognitoProps: expected,
      apis: {},
      agentRuntimes: {},
    });
    // The same values go to AppConfig, for anything reading them server-side.
    expect(emulatorContext.runtimeConfig.connection).toEqual({
      cognitoProps: expected,
    });
  });

  it('should create nothing a second time', async () => {
    const service = fakeService();

    await run(service);
    const afterFirst = { ...service.state };
    await run(service);

    expect(service.state.pools).toEqual(afterFirst.pools);
    expect(service.state.clients).toHaveLength(1);
    expect(service.state.identityPools).toHaveLength(1);
    expect(service.state.roles).toHaveLength(1);
    expect(service.state.users).toHaveLength(1);
    expect(of(service.sent, 'CreateUserPool')).toHaveLength(1);
    expect(of(service.sent, 'CreateUserPoolDomain')).toHaveLength(1);
    expect(of(service.sent, 'CreateRole')).toHaveLength(1);
  });

  it('should find its resources past the first page of a list', async () => {
    const service = fakeService({ pageSize: 1 });
    // Another project's resources, ahead of this website's in every list.
    service.state.pools.push({ Id: 'us-east-1_other', Name: 'other-local' });
    service.state.identityPools.push({
      IdentityPoolId: 'us-east-1:other',
      IdentityPoolName: 'other_local_identities',
    });

    await run(service);
    await run(service);

    // Found on the second page rather than created again.
    expect(of(service.sent, 'CreateUserPool')).toHaveLength(1);
    expect(of(service.sent, 'CreateIdentityPool')).toHaveLength(1);
    expect(of(service.sent, 'CreateUserPoolClient')).toHaveLength(1);
    expect(of(service.sent, 'ListUserPools').length).toBeGreaterThan(2);
  });

  it('should take a resource another emulate target created at the same moment', async () => {
    const racing = fakeService();
    // What a concurrent identical create looks like from here: the find missed
    // it, and the create is refused because the other process got there first.
    racing.send = (() => {
      const underlying = fakeService();
      let poolCreated = false;
      return async (command: SentCommand) => {
        racing.sent.push({ kind: command.kind, input: command.input });
        if (command.kind === 'CreateUserPool' && !poolCreated) {
          poolCreated = true;
          await underlying.send({
            kind: 'CreateUserPool',
            input: command.input,
          });
          throw new Error('ResourceConflict');
        }
        return await underlying.send(command);
      };
    })() as typeof racing.send;

    await run(racing);

    expect(runtimeConfigFile().cognitoProps.userPoolId).toBe('us-east-1_0abc');
    expect(of(racing.sent, 'CreateUserPool')).toHaveLength(1);
  });

  it('should converge when a create that cannot conflict ran twice', async () => {
    // A User Pool name is not unique, so two targets starting at once both
    // miss it on the list and both create one — neither call fails. Whichever
    // process is asking has to end up on the same pool, or the one whose
    // runtime config is written last names a pool the other configured.
    const service = fakeService();
    service.state.pools.push(
      { Id: 'us-east-1_9zzz', Name: 'site-local' },
      { Id: 'us-east-1_0abc', Name: 'site-local' },
    );
    service.state.identityPools.push(
      {
        IdentityPoolId: 'us-east-1:pool-9',
        IdentityPoolName: 'site_local_identities',
      },
      {
        IdentityPoolId: 'us-east-1:pool-0',
        IdentityPoolName: 'site_local_identities',
      },
    );

    await run(service);

    // The first by id, whichever order the list came back in.
    expect(runtimeConfigFile().cognitoProps.userPoolId).toBe('us-east-1_0abc');
    expect(runtimeConfigFile().cognitoProps.identityPoolId).toBe(
      'us-east-1:pool-0',
    );
    expect(of(service.sent, 'CreateUserPool')).toHaveLength(0);
  });

  it('should point the role trust policy at the pool it chose', async () => {
    // The role name IS unique, so a race leaves one role trusting whichever
    // Identity Pool its creator picked. Assuming it from another pool fails
    // the aud condition, which is the InvalidIdentityPoolConfiguration a user
    // sees at the end of sign-in.
    const service = fakeService();
    service.state.roles.push({
      RoleName: 'site-local-authenticated',
      Arn: 'arn:aws:iam::000000000000:role/site-local-authenticated',
    });
    service.state.identityPools.push({
      IdentityPoolId: 'us-east-1:pool-0',
      IdentityPoolName: 'site_local_identities',
    });

    await run(service);

    expect(of(service.sent, 'CreateRole')).toHaveLength(0);
    const [{ input }] = of(service.sent, 'UpdateAssumeRolePolicy');
    expect(input.RoleName).toBe('site-local-authenticated');
    expect(
      JSON.parse(input.PolicyDocument).Statement[0].Condition.StringEquals,
    ).toEqual({ 'cognito-identity.amazonaws.com:aud': 'us-east-1:pool-0' });
    // The grant is reapplied too, so a role created by a process that had not
    // reached it yet is not left without one.
    expect(of(service.sent, 'PutRolePolicy')).toHaveLength(1);
  });

  it('should fail loudly when a resource can be neither found nor created', async () => {
    const service = fakeService({ failCreates: ['CreateUserPool'] });

    await expect(run(service)).rejects.toThrow(
      'Could not create the emulated User Pool for @proj/site',
    );
  });

  describe('when two emulate targets run it at once', () => {
    /**
     * Two copies in flight together, as every project's `emulate` target
     * starting at the same moment produces. They share the emulator, so they
     * share the fake service and the lock directory beside its credentials.
     */
    const bothAtOnce = async (
      service: ReturnType<typeof fakeService>,
    ): Promise<[ReturnType<typeof context>, ReturnType<typeof context>]> => {
      (globalThis as any).__send = service.send;
      (globalThis as any).__clientConfigs = [];
      process.env.AWS_SHARED_CREDENTIALS_FILE = credentialsPath;
      const [first, second] = [await load(), await load()];
      const [a, b] = [context(), context()];
      await Promise.all([
        first.default.contribute(a),
        second.default.contribute(b),
      ]);
      return [a, b];
    };

    // A User Pool name is not unique, so without something ordering the two
    // processes both miss it on the list and both create one. They then differ
    // on everything downstream: the runtime config, the role's trust policy,
    // and the password each prints, which is keyed on the pool id.
    it('should create exactly one of each resource', async () => {
      const service = fakeService();

      const [a, b] = await bothAtOnce(service);

      expect(of(service.sent, 'CreateUserPool')).toHaveLength(1);
      expect(of(service.sent, 'CreateUserPoolClient')).toHaveLength(1);
      expect(of(service.sent, 'CreateIdentityPool')).toHaveLength(1);
      expect(of(service.sent, 'CreateRole')).toHaveLength(1);
      expect(service.state.pools).toHaveLength(1);
      expect(service.state.identityPools).toHaveLength(1);
      expect(a.runtimeConfig.connection).toEqual(b.runtimeConfig.connection);
    });

    it('should print one password that works for both', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const service = fakeService();

      await bothAtOnce(service);

      const printed = log.mock.calls.map(([line]) => String(line));
      const passwords = new Set(
        printed
          .flatMap((line) => line.split('\n'))
          .map((line) => SIGN_IN.exec(line)?.[1])
          .filter((password): password is string => !!password),
      );
      expect(passwords.size).toBe(1);
      const [set] = new Set(
        of(service.sent, 'AdminSetUserPassword').map(
          ({ input }) => input.Password as string,
        ),
      );
      expect([...passwords]).toEqual([set]);
      log.mockRestore();
    });

    it('should release the lock when one of them fails', async () => {
      await expect(
        run(fakeService({ failCreates: ['CreateUserPool'] })),
      ).rejects.toThrow();

      // A lock still held here would hang the next target instead.
      await run(fakeService());

      expect(runtimeConfigFile().cognitoProps.userPoolId).toBe(
        'us-east-1_0abc',
      );
    });

    it('should break a lock whose holder died', async () => {
      mkdirSync(lockPath(), { recursive: true });
      const longAgo = new Date(Date.now() - 60 * 60 * 1000);
      utimesSync(lockPath(), longAgo, longAgo);
      const service = fakeService();

      await run(service);

      expect(of(service.sent, 'CreateUserPool')).toHaveLength(1);
    });
  });
});
