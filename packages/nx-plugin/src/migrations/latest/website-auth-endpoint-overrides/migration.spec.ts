/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addProjectConfiguration, type Tree } from '@nx/devkit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GRIT_INSERT_PLACEHOLDER } from '../../../utils/ast.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import { createTreeUsingTsSolutionSetup } from '../../../utils/test.js';
import migration from './migration.js';

const read = (...path: string[]) =>
  readFileSync(join(import.meta.dirname, ...path), 'utf-8');

/**
 * The files as v1.13.0 generated them. Outside `src`, so the compile target's
 * asset glob does not ship a fixture to users — see
 * `packages/nx-plugin/__fixtures__/README.md`. Four directories up is the
 * package root from either `latest/<name>` or the `v<x.y.z>/<nnnn>-<name>` the
 * release backfill moves this migration to.
 */
const FIXTURES = [
  '..',
  '..',
  '..',
  '..',
  '__fixtures__',
  'website-auth-v1.13.0',
];
const OLD_COGNITO_AUTH = read(...FIXTURES, 'CognitoAuth.tsx.fixture');
const OLD_SIGV4 = read(...FIXTURES, 'useSigV4.tsx.fixture');
/** The files as the generator writes them now */
const NEW_COGNITO_AUTH = read(
  '../../../ts/react-website/cognito-auth/files/app/components/CognitoAuth/index.tsx.template',
);
const NEW_SIGV4 = read(
  '../../../utils/files/website/hooks/sigv4/useSigV4.tsx.template',
);

const COGNITO_AUTH = 'apps/website/src/components/CognitoAuth/index.tsx';
const SIGV4 = 'apps/website/src/hooks/useSigV4.tsx';

/** A tree holding `files`, formatted as the generator leaves them */
const formatted = async (files: Record<string, string>): Promise<Tree> => {
  const tree = createTreeUsingTsSolutionSetup();
  addProjectConfiguration(tree, 'website', {
    root: 'apps/website',
    sourceRoot: 'apps/website/src',
  });
  for (const [path, content] of Object.entries(files)) {
    tree.write(path, content);
  }
  await formatFilesInSubtree(tree);
  return tree;
};

/** Insert `block` before `anchor`, which must be there */
const insertBefore = (content: string, anchor: string, block: string) => {
  expect(content).toContain(anchor);
  return content.replace(anchor, `${block}${anchor}`);
};

/**
 * A second AuthProvider config holding the same User Pool authority, as a user
 * who signs in against a second client would have.
 */
const withSecondAuthority = (content: string) =>
  insertBefore(
    content,
    '  return (\n    <AuthProvider {...cognitoAuthConfig}>',
    `  const adminAuthConfig: AuthProviderProps = {
    authority: \`https://cognito-idp.\${cognitoProps.region}.amazonaws.com/\${cognitoProps.userPoolId}\`,
    client_id: cognitoProps.adminUserPoolWebClientId,
    response_type: 'code',
    scope: 'email openid profile',
  };

`,
  );

/**
 * A second Cognito Identity client holding the same `clientConfig` literal, as
 * a user who fetches credentials from a second identity pool would have.
 */
const withSecondIdentityClient = (content: string) =>
  insertBefore(
    content,
    '    const credential = await withCachedCredentials(',
    `    const adminCredentials = fromCognitoIdentityPool({
      clientConfig: { region: cognitoProps.region },
      identityPoolId: cognitoProps.adminIdentityPoolId,
      logins: {
        [\`cognito-idp.\${cognitoProps.region}.amazonaws.com/\${cognitoProps.userPoolId}\`]:
          user.id_token,
      },
    });
`,
  );

const occurrences = (content: string | null, text: string) =>
  content === null ? 0 : content.split(text).length - 1;

describe('website-auth-endpoint-overrides', () => {
  let tree: Tree;

  beforeEach(async () => {
    tree = await formatted({
      [COGNITO_AUTH]: OLD_COGNITO_AUTH,
      [SIGV4]: OLD_SIGV4,
    });
  });

  // A rewrite that matched more than once leaves the placeholder behind, which
  // is an undefined identifier in the user's source, so no case may end with
  // one anywhere in the tree.
  afterEach(() => {
    for (const change of tree.listChanges()) {
      // `?? ''` because a DELETE change carries no content, and `toContain`
      // throws on undefined rather than passing.
      expect(change.content?.toString() ?? '').not.toContain(
        GRIT_INSERT_PLACEHOLDER,
      );
    }
  });

  it('should leave CognitoAuth and useSigV4 as the generator writes them now', async () => {
    const result = await migration(tree);

    const expected = await formatted({
      [COGNITO_AUTH]: NEW_COGNITO_AUTH,
      [SIGV4]: NEW_SIGV4,
    });
    expect(tree.read(COGNITO_AUTH, 'utf-8')).toBe(
      expected.read(COGNITO_AUTH, 'utf-8'),
    );
    expect(tree.read(SIGV4, 'utf-8')).toBe(expected.read(SIGV4, 'utf-8'));
    expect(result.nextSteps).toEqual([]);
  });

  it('should keep the User Pool authority as the fallback', async () => {
    await migration(tree);

    const content = tree.read(COGNITO_AUTH, 'utf-8');
    expect(content).toContain('cognitoProps.authority ||');
    expect(content).toContain(
      'https://cognito-idp.${cognitoProps.region}.amazonaws.com/${cognitoProps.userPoolId}',
    );
  });

  it('should change nothing in files the generator wrote now', async () => {
    tree = await formatted({
      [COGNITO_AUTH]: NEW_COGNITO_AUTH,
      [SIGV4]: NEW_SIGV4,
    });
    const cognitoAuth = tree.read(COGNITO_AUTH, 'utf-8');
    const sigv4 = tree.read(SIGV4, 'utf-8');

    const result = await migration(tree);

    expect(tree.read(COGNITO_AUTH, 'utf-8')).toBe(cognitoAuth);
    expect(tree.read(SIGV4, 'utf-8')).toBe(sigv4);
    expect(result.nextSteps).toEqual([]);
  });

  it('should change nothing when run again', async () => {
    await migration(tree);
    const cognitoAuth = tree.read(COGNITO_AUTH, 'utf-8');
    const sigv4 = tree.read(SIGV4, 'utf-8');

    const result = await migration(tree);

    expect(tree.read(COGNITO_AUTH, 'utf-8')).toBe(cognitoAuth);
    expect(tree.read(SIGV4, 'utf-8')).toBe(sigv4);
    expect(result.nextSteps).toEqual([]);
  });

  it('should keep an unrelated edit elsewhere in the file', async () => {
    tree.write(
      COGNITO_AUTH,
      (tree.read(COGNITO_AUTH, 'utf-8') ?? '').replace(
        "scope: 'email openid profile'",
        "scope: 'email openid profile aws.cognito.signin.user.admin'",
      ),
    );

    const result = await migration(tree);

    const content = tree.read(COGNITO_AUTH, 'utf-8');
    expect(content).toContain('cognitoProps.authority ||');
    expect(content).toContain('aws.cognito.signin.user.admin');
    expect(result.nextSteps).toEqual([]);
  });

  it('should leave a CognitoAuth whose authority the user changed, and say so', async () => {
    const edited = (tree.read(COGNITO_AUTH, 'utf-8') ?? '').replace(
      /authority: `[^`]*`/,
      "authority: 'https://idp.example.com'",
    );
    expect(edited).toContain("authority: 'https://idp.example.com'");
    tree.write(COGNITO_AUTH, edited);

    const result = await migration(tree);

    expect(tree.read(COGNITO_AUTH, 'utf-8')).toBe(edited);
    expect(result.nextSteps).toEqual([expect.stringContaining(COGNITO_AUTH)]);
    // The other file still migrates
    expect(tree.read(SIGV4, 'utf-8')).toContain(
      'cognitoProps.identityEndpoint',
    );
  });

  it('should leave a useSigV4 whose client config the user changed, and say so', async () => {
    const edited = (tree.read(SIGV4, 'utf-8') ?? '').replace(
      'clientConfig: { region: cognitoProps.region }',
      'clientConfig: { region: cognitoProps.region, maxAttempts: 5 }',
    );
    expect(edited).toContain('maxAttempts: 5');
    tree.write(SIGV4, edited);

    const result = await migration(tree);

    expect(tree.read(SIGV4, 'utf-8')).toBe(edited);
    expect(result.nextSteps).toEqual([expect.stringContaining(SIGV4)]);
    expect(tree.read(COGNITO_AUTH, 'utf-8')).toContain(
      'cognitoProps.authority ||',
    );
  });

  it('should leave a useSigV4 with a second Cognito Identity client, and say so', async () => {
    const edited = withSecondIdentityClient(tree.read(SIGV4, 'utf-8') ?? '');
    expect(
      occurrences(edited, 'clientConfig: { region: cognitoProps.region }'),
    ).toBe(2);
    tree.write(SIGV4, edited);

    const result = await migration(tree);

    expect(tree.read(SIGV4, 'utf-8')).toBe(edited);
    expect(result.nextSteps).toEqual([expect.stringContaining(SIGV4)]);
    expect(tree.read(COGNITO_AUTH, 'utf-8')).toContain(
      'cognitoProps.authority ||',
    );
  });

  it('should migrate every authority a CognitoAuth holds', async () => {
    const edited = withSecondAuthority(tree.read(COGNITO_AUTH, 'utf-8') ?? '');
    tree.write(COGNITO_AUTH, edited);

    const result = await migration(tree);

    expect(
      occurrences(
        tree.read(COGNITO_AUTH, 'utf-8'),
        'cognitoProps.authority ||',
      ),
    ).toBe(2);
    expect(result.nextSteps).toEqual([]);
  });

  it('should migrate a website with CognitoAuth but no useSigV4', async () => {
    tree.delete(SIGV4);

    const result = await migration(tree);

    expect(tree.exists(SIGV4)).toBe(false);
    expect(tree.read(COGNITO_AUTH, 'utf-8')).toContain(
      'cognitoProps.authority ||',
    );
    expect(result.nextSteps).toEqual([]);
  });

  it('should migrate every website', async () => {
    addProjectConfiguration(tree, 'admin', {
      root: 'apps/admin',
      sourceRoot: 'apps/admin/src',
    });
    tree.write(
      'apps/admin/src/components/CognitoAuth/index.tsx',
      tree.read(COGNITO_AUTH, 'utf-8') ?? '',
    );

    await migration(tree);

    for (const path of [
      COGNITO_AUTH,
      'apps/admin/src/components/CognitoAuth/index.tsx',
    ]) {
      expect(tree.read(path, 'utf-8')).toContain('cognitoProps.authority ||');
    }
  });

  it('should do nothing in a workspace without a website', async () => {
    tree = createTreeUsingTsSolutionSetup();
    addProjectConfiguration(tree, 'api', {
      root: 'apps/api',
      sourceRoot: 'apps/api/src',
    });

    const result = await migration(tree);

    expect(result.nextSteps).toEqual([]);
  });
});
