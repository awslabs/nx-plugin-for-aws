/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  joinPathFragments,
  type MigrationReturnObject,
  type Tree,
} from '@nx/devkit';
import {
  getPythonAgentConnectionModuleName,
  getPythonAgentConnectionProjectDir,
} from '../../../utils/agent-connection/agent-connection.js';
import { applyGritQL, matchGritQL } from '../../../utils/ast.js';
import { formatFilesInSubtree } from '../../../utils/format.js';
import { SAVED_PARENT_ID, SAVER_EDITS } from './saver-edits.js';

export default async function migration(
  tree: Tree,
): Promise<MigrationReturnObject> {
  const path = joinPathFragments(
    getPythonAgentConnectionProjectDir(tree),
    getPythonAgentConnectionModuleName(tree),
    'core',
    's3_checkpoint_saver_langchain.py',
  );
  if (!tree.exists(path)) {
    return { nextSteps: [] };
  }

  let releasedCount = 0;
  for (const { released } of SAVER_EDITS) {
    if (await matchGritQL(tree, path, released)) {
      releasedCount += 1;
    }
  }
  if (releasedCount === 0 && (await matchGritQL(tree, path, SAVED_PARENT_ID))) {
    return { nextSteps: [] };
  }
  if (releasedCount < SAVER_EDITS.length) {
    return {
      nextSteps: [
        `${path} has changed since it was generated, so it was left as it is. Its S3CheckpointSaver may not return parent_config, which makes graphs using LangGraph's DeltaChannel lose earlier turns, and its list method may apply limit before filter, treat limit=0 as no limit and ignore checkpoint_id. Compare it with the file a new LangChain py#agent with S3 sessions generates and carry those changes over.`,
      ],
    };
  }

  for (const { rewrite } of SAVER_EDITS) {
    await applyGritQL(tree, path, rewrite);
  }
  await formatFilesInSubtree(tree);

  return { nextSteps: [] };
}
