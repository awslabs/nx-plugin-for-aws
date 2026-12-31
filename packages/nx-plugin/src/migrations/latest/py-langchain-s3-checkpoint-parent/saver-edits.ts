/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
interface SaverEdit {
  released: string;
  rewrite: string;
}

const pySaverEdit = (from: string, to: string, where = ''): SaverEdit => {
  const released = `language python\n\`${from}\``;
  return {
    released: `${released} ${where}`,
    rewrite: `${released} => ${to} ${where}`,
  };
};

const SERIALIZE_SIGNATURE =
  'language python\n`def _serialize_checkpoint_data(checkpoint: Checkpoint, metadata: CheckpointMetadata, $serde) -> str: $_`';

const DESERIALIZE_CHECKPOINT =
  'checkpoint, metadata = _deserialize_checkpoint_data(checkpoint_data, self.serde)';

const GET_TUPLE = `language python
\`def $name(self, $params) -> CheckpointTuple | None: $body\` where { $name <: \`get_tuple\`, $body <: contains \`${DESERIALIZE_CHECKPOINT}\``;

const GET_TUPLE_THEN_FIND_TUPLE = `get_tuple(self, config: RunnableConfig) -> CheckpointTuple | None:
    return self._find_tuple(config, filter=None)

def _find_tuple`;

const FILTER_BEFORE_WRITES = `checkpoint, metadata, parent_checkpoint_id = _deserialize_checkpoint_data(checkpoint_data, self.serde)
if filter and not all(metadata.get(k) == v for k, v in filter.items()):
    return None`;

const LIST_PREFIX = `if config is None:
    prefix = f"{self.prefix}checkpoints/"
else:
    thread_id = str(config["configurable"]["thread_id"])
    checkpoint_ns_safe = _normalize_checkpoint_ns(config["configurable"].get("checkpoint_ns", ""))
    prefix = f"{self.prefix}checkpoints/{thread_id}/{checkpoint_ns_safe}/"`;

const LIST_PREFIX_WITH_CHECKPOINT_ID = `if limit is not None and limit <= 0:
    return

if config is None:
    prefix = f"{self.prefix}checkpoints/"
else:
    thread_id = str(config["configurable"]["thread_id"])
    checkpoint_ns = config["configurable"].get("checkpoint_ns", "")
    if checkpoint_id := get_checkpoint_id(config):
        prefix = _get_checkpoint_key(self.prefix, thread_id, checkpoint_ns, checkpoint_id)
    else:
        prefix = f"{self.prefix}checkpoints/{thread_id}/{_normalize_checkpoint_ns(checkpoint_ns)}/"`;

const YIELD_THEN_COUNT = `if checkpoint_tuple:
    yield checkpoint_tuple
    if limit is not None:
        limit -= 1
        if limit == 0:
            return`;

export const SAVED_PARENT_ID = 'language python\n`"parent_checkpoint_id"`';

export const SAVER_EDITS: SaverEdit[] = [
  {
    released: SERIALIZE_SIGNATURE,
    rewrite: `${SERIALIZE_SIGNATURE} where { $serde => \`parent_checkpoint_id: str | None, serde: SerializerProtocol\` }`,
  },
  pySaverEdit(
    '"metadata": metadata_b64',
    '`"metadata": metadata_b64, "parent_checkpoint_id": parent_checkpoint_id`',
    'where { $program <: not contains `"parent_checkpoint_id"` }',
  ),
  pySaverEdit(
    'tuple[Checkpoint, CheckpointMetadata]',
    '`tuple[Checkpoint, CheckpointMetadata, str | None]`',
  ),
  pySaverEdit(
    'return checkpoint, metadata',
    '`return checkpoint, metadata, parsed.get("parent_checkpoint_id")`',
  ),
  {
    released: `${GET_TUPLE} }`,
    rewrite: `${GET_TUPLE}, $name => raw\`${GET_TUPLE_THEN_FIND_TUPLE}\`, $params => \`config: RunnableConfig, filter: dict[str, Any] | None\` }`,
  },
  pySaverEdit(DESERIALIZE_CHECKPOINT, `raw\`${FILTER_BEFORE_WRITES}\``),
  pySaverEdit(
    'self.list(config, limit=1)',
    '`self.list(config, filter=filter, limit=1)`',
  ),
  pySaverEdit(
    'self.get_tuple(RunnableConfig($candidate))',
    '`self._find_tuple(RunnableConfig($candidate), filter)`',
  ),
  pySaverEdit(
    '"parents" in metadata and checkpoint_ns in metadata["parents"]',
    '`parent_checkpoint_id`',
  ),
  pySaverEdit('metadata["parents"][checkpoint_ns]', '`parent_checkpoint_id`'),
  pySaverEdit(LIST_PREFIX, `raw\`${LIST_PREFIX_WITH_CHECKPOINT_ID}\``),
  pySaverEdit('if limit:\n    checkpoints = checkpoints[:limit]', '.'),
  pySaverEdit(
    'if checkpoint_tuple and (not filter or all(checkpoint_tuple.metadata.get(k) == v for k, v in filter.items())):\n    yield checkpoint_tuple',
    `raw\`${YIELD_THEN_COUNT}\``,
  ),
  pySaverEdit(
    '_serialize_checkpoint_data(checkpoint, full_metadata, self.serde)',
    '`_serialize_checkpoint_data(checkpoint, full_metadata, get_checkpoint_id(config), self.serde)`',
  ),
];
