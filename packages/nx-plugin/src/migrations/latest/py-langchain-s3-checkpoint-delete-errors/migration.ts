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
import {
  applyGritQL,
  GRIT_INSERT_PLACEHOLDER,
  insertViaGritQL,
  matchGritQL,
} from '../../../utils/ast.js';
import { formatFilesInSubtree } from '../../../utils/format.js';

const py = (pattern: string): string => `language python\n${pattern}`;

const ALREADY_FIXED = py('`response.get("Errors")`');

const RELEASED_DELETE_CALL = py('`self.s3_client.delete_objects($args)`');

const RELEASED_DELETE_COUNT = py('`deleted_count += len(objects_to_delete)`');

const DELETE_THREAD =
  'function_definition(name=$name) as $fn where { $name <: `delete_thread` }';

const DELETE_OBJECTS_HELPER = `def _delete_objects(self, objects_to_delete: builtins.list[dict[str, str]]) -> int:
        response = self.s3_client.delete_objects(Bucket=self.bucket_name, Delete={"Objects": objects_to_delete})
        errors = response.get("Errors") or []
        if errors:
            codes = ", ".join(sorted({str(error.get("Code") or "Unknown") for error in errors}))
            raise RuntimeError(f"Failed to delete {len(errors)} of {len(objects_to_delete)} objects: {codes}")
        deleted = response.get("Deleted")
        return len(deleted) if deleted is not None else len(objects_to_delete)
`;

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

  if (await matchGritQL(tree, path, ALREADY_FIXED)) {
    return { nextSteps: [] };
  }

  const hasReleasedDelete =
    (await matchGritQL(tree, path, RELEASED_DELETE_CALL)) &&
    (await matchGritQL(tree, path, RELEASED_DELETE_COUNT));
  const hasDeleteThread = await matchGritQL(tree, path, py(DELETE_THREAD));
  if (!hasReleasedDelete || !hasDeleteThread) {
    return {
      nextSteps: [
        `${path} has changed since it was generated, so it was left as it is. Its S3CheckpointSaver may treat a DeleteObjects response with per-object Errors as success, so delete_thread can report that a thread was removed while checkpoints or writes remain. Compare it with the file a new LangChain py#agent with S3 sessions generates and carry those changes over.`,
      ],
    };
  }

  await applyGritQL(
    tree,
    path,
    py(
      '`deleted_count += len(objects_to_delete)` => `deleted_count += self._delete_objects(objects_to_delete)`',
    ),
  );
  await applyGritQL(
    tree,
    path,
    py('`self.s3_client.delete_objects($args)` => .'),
  );
  await insertViaGritQL(
    tree,
    path,
    py(
      `${DELETE_THREAD.slice(0, -2)}, $fn => \`${GRIT_INSERT_PLACEHOLDER}\n\n$fn\` }`,
    ),
    DELETE_OBJECTS_HELPER,
  );
  await formatFilesInSubtree(tree);

  return { nextSteps: [] };
}
