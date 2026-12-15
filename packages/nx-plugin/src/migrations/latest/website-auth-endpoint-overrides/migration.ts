/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type { MigrationReturnObject, Tree } from '@nx/devkit';
import { applyAuthEndpointOverrides } from '../../../ts/react-website/cognito-auth/endpoint-overrides.js';
import { formatFilesInSubtree } from '../../../utils/format.js';

/**
 * A React website's vended CognitoAuth and useSigV4 always signed in against
 * the regional Cognito User Pool and fetched credentials from the regional
 * Cognito Identity endpoint, so nothing in runtime config could point them
 * anywhere else, such as a local emulator. They now read two optional
 * `cognitoProps` fields:
 *
 * - `authority` replaces the OIDC authority CognitoAuth signs in against.
 * - `identityEndpoint` replaces the endpoint useSigV4's Cognito Identity
 *   client calls.
 *
 * Both are unset in a deployed runtime config, so a deployed website behaves
 * as before.
 *
 * The edits and their guardrails live in `applyAuthEndpointOverrides`, which
 * `add-react-website-emulate-target` also applies, since the two can run in
 * either order. A file that has diverged is reported through `nextSteps` and
 * left alone, and a migrated file no longer matches, so the migration is
 * idempotent.
 */
export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const nextSteps = await applyAuthEndpointOverrides(tree);
  await formatFilesInSubtree(tree);
  return { nextSteps };
}
