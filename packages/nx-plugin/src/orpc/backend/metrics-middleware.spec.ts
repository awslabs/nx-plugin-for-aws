/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';
import { createTreeUsingTsSolutionSetup } from '../../utils/test.js';
import { tsOrpcApiGenerator } from './generator.js';

interface RecordedMetrics {
  dimensions: Record<string, string>;
  metrics: string[];
  coldStartCaptures: number;
  publishes: {
    dimensions: Record<string, string>;
    metrics: string[];
  }[];
}

type Middleware = (opts: {
  path: string[];
  context: Record<string, unknown>;
  next: (opts: {
    context: Record<string, unknown>;
  }) => Promise<{ ok: boolean }>;
}) => Promise<{ ok: boolean }>;

const loadMetricsPlugin = (
  source: string,
): { middleware: Middleware; created: RecordedMetrics[] } => {
  const created: RecordedMetrics[] = [];

  class MetricsStub implements RecordedMetrics {
    dimensions: Record<string, string> = {};
    metrics: string[] = [];
    coldStartCaptures = 0;
    publishes: RecordedMetrics['publishes'] = [];

    constructor() {
      created.push(this);
    }

    addDimensions(dimensions: Record<string, string>) {
      Object.assign(this.dimensions, dimensions);
    }

    addMetric(name: string) {
      this.metrics.push(name);
    }

    captureColdStartMetric() {
      this.coldStartCaptures += 1;
    }

    publishStoredMetrics() {
      this.publishes.push({
        dimensions: { ...this.dimensions },
        metrics: [...this.metrics],
      });
      this.metrics = [];
    }
  }

  const modules: Record<string, unknown> = {
    '@orpc/server': {
      os: {
        $context: () => ({
          middleware: (fn: Middleware) => fn,
        }),
      },
    },
    '@aws-lambda-powertools/metrics': {
      Metrics: MetricsStub,
      MetricUnit: { Count: 'Count' },
    },
  };

  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });

  const exportsObj: Record<string, unknown> = {};
  const moduleObj = { exports: exportsObj };
  const req = (id: string) => {
    if (!(id in modules)) {
      throw new Error(`Unexpected require: ${id}`);
    }
    return modules[id];
  };
  new Function('require', 'module', 'exports', outputText)(
    req,
    moduleObj,
    exportsObj,
  );
  const { createMetricsPlugin } = moduleObj.exports as {
    createMetricsPlugin: () => Middleware;
  };
  return { middleware: createMetricsPlugin(), created };
};

describe('orpc metrics middleware', () => {
  let middlewareSource: string;

  beforeAll(async () => {
    const tree = createTreeUsingTsSolutionSetup();
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'rest-lambda',
      auth: 'iam',
      iac: 'cdk',
    });
    middlewareSource =
      tree.read('apps/test-api/src/middleware/metrics.ts', 'utf-8') ?? '';
  });

  it('should isolate per-request metrics across overlapping calls', async () => {
    const { middleware, created } = loadMetricsPlugin(middlewareSource);

    const slow = middleware({
      path: ['users', 'list'],
      context: {},
      next: async ({ context }) => {
        const metrics = context.metrics as { addMetric: (n: string) => void };
        metrics.addMetric('SlowCustom');
        await new Promise((r) => setTimeout(r, 30));
        return { ok: true };
      },
    });

    const fast = middleware({
      path: ['echo'],
      context: {},
      next: async ({ context }) => {
        const metrics = context.metrics as { addMetric: (n: string) => void };
        metrics.addMetric('FastCustom');
        return { ok: true };
      },
    });

    await Promise.all([slow, fast]);

    // 1 environmentMetrics + 2 per-request Metrics instances
    expect(created).toHaveLength(3);
    const [envMetrics, slowMetrics, fastMetrics] = created;

    expect(envMetrics.coldStartCaptures).toBe(2);
    expect(envMetrics.publishes).toHaveLength(0);

    expect(slowMetrics.publishes).toEqual([
      {
        dimensions: { procedure: 'users.list' },
        metrics: ['RequestCount', 'SlowCustom', 'Success'],
      },
    ]);
    expect(fastMetrics.publishes).toEqual([
      {
        dimensions: { procedure: 'echo' },
        metrics: ['RequestCount', 'FastCustom', 'Success'],
      },
    ]);
  });

  it('should publish Failure metric and rethrow when procedure errors', async () => {
    const { middleware, created } = loadMetricsPlugin(middlewareSource);

    await expect(
      middleware({
        path: ['broken'],
        context: {},
        next: async () => {
          throw new Error('boom');
        },
      }),
    ).rejects.toThrow('boom');

    const [, reqMetrics] = created;
    expect(reqMetrics.publishes).toEqual([
      {
        dimensions: { procedure: 'broken' },
        metrics: ['RequestCount', 'Failure'],
      },
    ]);
  });
});
