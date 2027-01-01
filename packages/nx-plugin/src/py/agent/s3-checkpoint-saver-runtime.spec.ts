/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ensureLangchainS3CheckpointSaver,
  getPythonAgentConnectionModuleName,
  getPythonAgentConnectionProjectDir,
} from '../../utils/agent-connection/agent-connection.js';
import { isolatedEnv, writeTreeDir } from '../../utils/test/py-runtime.js';
import { PY_AGENT_S3_CHECKPOINT_SAVER_VERIFIER_DEPENDENCIES } from '../../utils/test/python-dependencies.js';
import { createTreeUsingTsSolutionSetup } from '../../utils/test.js';
import { pyenvPythonVersion } from '../../utils/versions.js';

const RUN_CHECKS = path.join(
  import.meta.dirname,
  's3-checkpoint-saver-check',
  'run_checks.py',
);

interface CheckpointConfig {
  thread_id: string;
  checkpoint_ns: string;
  checkpoint_id: string;
}

interface SavedCheckpoint {
  config: CheckpointConfig;
  parent: CheckpointConfig | null;
  writes: [taskId: string, channel: string, value: string][];
}

interface NamespaceReads {
  latest: SavedCheckpoint;
  byId: Record<string, SavedCheckpoint>;
  missing: SavedCheckpoint | null;
  list: SavedCheckpoint[];
  filter: SavedCheckpoint[];
  filterThenLimit: SavedCheckpoint[];
  filterBeforeAndLimit: SavedCheckpoint[];
  limit: SavedCheckpoint[];
  limitAboveCount: SavedCheckpoint[];
  limitZero: SavedCheckpoint[];
  limitNegative: SavedCheckpoint[];
  checkpointId: SavedCheckpoint[];
  checkpointIdMissing: SavedCheckpoint[];
  checkpointIdFilteredOut: SavedCheckpoint[];
  checkpointIdNotBefore: SavedCheckpoint[];
}

interface SaverResults {
  reads: Record<'root' | 'child:task', NamespaceReads>;
  turns: { seen: string[][]; final: string[] };
}

interface DeleteSuccess {
  stored: number;
  remaining: number;
  logs: string[];
}

interface DeletePartialFailure {
  error: string | null;
  failedRemains: boolean;
  deletedOthers: boolean;
  requested: number;
  logs: string[];
}

interface DeleteRequestFailure {
  error: string | null;
  remaining: number;
}

interface ModeResults {
  reference: SaverResults;
  s3: SaverResults;
  filteredWrites: string[];
  deleteSuccess: DeleteSuccess;
  deletePartialCheckpoints: DeletePartialFailure;
  deletePartialWrites: DeletePartialFailure;
  deletePartialFullBatch: DeletePartialFailure;
  deleteRequestFailure: DeleteRequestFailure;
}

interface Results {
  released: { loaded: SavedCheckpoint; next: SavedCheckpoint };
  sync: ModeResults;
  async: ModeResults;
}

describe('generated S3CheckpointSaver', { timeout: 600_000 }, () => {
  let results: Results;
  let workDir: string;

  beforeAll(() => {
    const tree = createTreeUsingTsSolutionSetup();
    ensureLangchainS3CheckpointSaver(tree);
    workDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'py-s3-checkpoint-saver-')),
    );
    writeTreeDir(tree, getPythonAgentConnectionProjectDir(tree), workDir);

    const output = execFileSync(
      'uv',
      [
        'run',
        '--no-project',
        '--python',
        pyenvPythonVersion(),
        ...PY_AGENT_S3_CHECKPOINT_SAVER_VERIFIER_DEPENDENCIES.flatMap((dep) => [
          '--with',
          dep,
        ]),
        'python',
        RUN_CHECKS,
        workDir,
        getPythonAgentConnectionModuleName(tree),
      ],
      {
        cwd: workDir,
        env: isolatedEnv(),
        encoding: 'utf-8',
        timeout: 540_000,
      },
    );
    const line = output.split('\n').find((l) => l.startsWith('RESULTS '));
    if (!line) {
      throw new Error(`No results from the S3 checkpoint saver:\n${output}`);
    }
    results = JSON.parse(line.slice('RESULTS '.length));
  }, 600_000);

  afterAll(() => {
    if (workDir) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('should load a checkpoint stored without a parent id and link the next one to it', () => {
    const { loaded, next } = results.released;

    expect(loaded.config.checkpoint_id).toBe('checkpoint-1');
    expect(loaded.parent).toBeNull();
    expect(next.parent?.checkpoint_id).toBe('checkpoint-1');
  });

  describe.each(['sync', 'async'] as const)('%s methods', (mode) => {
    it.each(['root', 'child:task'] as const)(
      'should return the previous checkpoint as the parent in the %s namespace',
      (namespace) => {
        const { list } = results[mode].s3.reads[namespace];

        expect(
          list.map(({ config, parent }) => [
            config.checkpoint_id,
            parent?.checkpoint_id ?? null,
          ]),
        ).toEqual([
          ['checkpoint-4', 'checkpoint-1'],
          ['checkpoint-3', 'checkpoint-2'],
          ['checkpoint-2', 'checkpoint-1'],
          ['checkpoint-1', null],
        ]);
      },
    );

    it.each(['root', 'child:task'] as const)(
      'should read and list the %s namespace as InMemorySaver does',
      (namespace) => {
        const { reference, s3 } = results[mode];

        expect(s3.reads[namespace]).toEqual(reference.reads[namespace]);
      },
    );

    it('should fetch pending writes only for checkpoints that match the filter', () => {
      expect(results[mode].filteredWrites).toEqual([
        'checkpoint-3',
        'checkpoint-1',
      ]);
    });

    it('should keep DeltaChannel state between turns as InMemorySaver does', () => {
      const { reference, s3 } = results[mode];

      expect(s3.turns).toEqual(reference.turns);
      expect(s3.turns.final).toEqual([
        'one',
        'reply',
        'two',
        'reply',
        'three',
        'reply',
      ]);
    });

    it('should delete every stored object when S3 reports no errors', () => {
      const { stored, remaining, logs } = results[mode].deleteSuccess;

      expect(stored).toBeGreaterThan(0);
      expect(remaining).toBe(0);
      expect(logs).toContain(`Deleted ${stored} objects for thread_id=thread`);
    });

    it.each([
      ['checkpoints', 'deletePartialCheckpoints'],
      ['writes', 'deletePartialWrites'],
      ['a full DeleteObjects batch', 'deletePartialFullBatch'],
    ] as const)(
      'should raise when S3 reports a per-object error while deleting %s',
      (_case, key) => {
        const result = results[mode][key];

        expect(result.error).toMatch(
          /Failed to delete \d+ of \d+ objects: InternalError/,
        );
        expect(result.failedRemains).toBe(true);
        expect(result.deletedOthers).toBe(true);
        expect(result.logs.some((line) => line.startsWith('Deleted '))).toBe(
          false,
        );
      },
    );

    it('should still raise when DeleteObjects fails at the request level', () => {
      const { error, remaining } = results[mode].deleteRequestFailure;

      expect(error).toMatch(/Failed to delete thread data/);
      expect(remaining).toBeGreaterThan(0);
    });
  });
});
