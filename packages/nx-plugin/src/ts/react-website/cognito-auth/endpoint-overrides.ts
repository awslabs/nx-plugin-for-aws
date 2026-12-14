/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { getProjects, joinPathFragments, type Tree } from '@nx/devkit';
import {
  applyGritQL,
  GRIT_INSERT_PLACEHOLDER,
  insertViaGritQL,
  matchGritQL,
} from '../../../utils/ast.js';

/**
 * The edits that let a React website's vended CognitoAuth and useSigV4 read
 * the two optional `cognitoProps` overrides, `authority` and
 * `identityEndpoint`. Shared by the `website-auth-endpoint-overrides`
 * migration, which owns them, and `add-react-website-emulate-target`, which
 * needs them in place before it can add a target that signs in.
 *
 * Both migrations ship in the same release, and `nx migrate` orders migrations
 * in a release by the commit that added them, falling back to their names
 * when one commit added both. So neither can count on the other having run
 * first; each applies these edits itself. They are idempotent: a file already
 * migrated matches `current` and is skipped.
 *
 * Guardrails: GritQL checks for the shape these files were generated with, and
 * makes each edit. The authority keeps whatever User Pool URL the file holds,
 * so only the `||` in front of it is added, which treats an authority written
 * as an empty string as unset, the way `identityEndpoint` is read. A file that
 * has diverged is reported and left alone. A file holding the client config
 * shape more than once counts as diverged too, since the insert fills only the
 * first match. This is a surgical edit, not a file replacement: an unrelated
 * change elsewhere in the file is kept.
 */

/** The User Pool URL CognitoAuth was generated with */
const USER_POOL_AUTHORITY =
  '`authority: $authority` where { $authority <: includes "cognito-idp.", $authority <: includes "cognitoProps.userPoolId" }';

const GROUPS: {
  /** Where the file sits under a project's source root */
  file: string[];
  /** GritQL matching the file once migrated */
  current: string;
  /** GritQL the file as generated before matches, every one */
  old: string[];
  edits: { rewrite: string; text?: string }[];
  diverged: string;
}[] = [
  {
    file: ['components', 'CognitoAuth', 'index.tsx'],
    current: '`cognitoProps.authority`',
    old: [USER_POOL_AUTHORITY],
    edits: [
      {
        rewrite: `${USER_POOL_AUTHORITY} => \`authority: cognitoProps.authority || $authority\``,
      },
    ],
    diverged:
      'To sign in against an OIDC authority named in runtime config, set the AuthProvider authority to cognitoProps.authority when it is set, and to the User Pool URL otherwise.',
  },
  {
    file: ['hooks', 'useSigV4.tsx'],
    current: '`cognitoProps.identityEndpoint`',
    old: ['`clientConfig: { region: cognitoProps.region }`'],
    edits: [
      {
        rewrite: `\`clientConfig: { region: cognitoProps.region }\` => \`clientConfig: ${GRIT_INSERT_PLACEHOLDER}\``,
        text: `{
  region: cognitoProps.region,
  ...(cognitoProps.identityEndpoint
    ? { endpoint: cognitoProps.identityEndpoint }
    : {}),
}`,
      },
    ],
    diverged:
      "To call a Cognito Identity endpoint named in runtime config, pass cognitoProps.identityEndpoint as the endpoint in fromCognitoIdentityPool's clientConfig when it is set.",
  },
];

/**
 * Apply the endpoint override edits to every project's CognitoAuth and
 * useSigV4. Does not format; the caller does.
 *
 * @returns one next step per file that has diverged and was left alone
 */
export const applyAuthEndpointOverrides = async (
  tree: Tree,
): Promise<string[]> => {
  const sourceRoots = [...getProjects(tree).values()].map(
    (project) => project.sourceRoot ?? joinPathFragments(project.root, 'src'),
  );
  const nextSteps: string[] = [];
  for (const { file, current, old, edits, diverged } of GROUPS) {
    for (const sourceRoot of sourceRoots) {
      const path = joinPathFragments(sourceRoot, ...file);
      if (!tree.exists(path) || (await matchGritQL(tree, path, current))) {
        continue;
      }
      const original = tree.read(path, 'utf-8') ?? '';
      let applied = true;
      for (const pattern of old) {
        applied &&= await matchGritQL(tree, path, pattern);
      }
      for (const { rewrite, text } of edits) {
        applied &&=
          text === undefined
            ? await applyGritQL(tree, path, rewrite)
            : await insertViaGritQL(tree, path, rewrite, text);
        // An edit that matched more than once leaves a placeholder behind.
        // Checked per edit rather than after them all, because a second
        // insert's indexOf would otherwise replace the first edit's leftover
        // placeholder with its own text, leaving nothing to find.
        applied &&= !(tree.read(path, 'utf-8') ?? '').includes(
          GRIT_INSERT_PLACEHOLDER,
        );
      }
      if (!applied) {
        // Left as it was, rather than half migrated
        tree.write(path, original);
        nextSteps.push(
          `${path} has changed since it was generated, so it was left alone. ${diverged}`,
        );
      }
    }
  }
  return nextSteps;
};
