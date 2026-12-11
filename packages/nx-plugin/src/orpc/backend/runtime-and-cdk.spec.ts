/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment node
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type { Tree } from '@nx/devkit';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';
import {
  importSharedConstructs,
  typeCheck,
  writeSharedConstructs,
} from '../../utils/test/cdk-constructs.js';
import { createTreeUsingTsSolutionSetup } from '../../utils/test.js';
import { tsOrpcApiGenerator } from './generator.js';

// Inside this package so @orpc/*, zod, aws-cdk-lib, and constructs resolve.
const TMP_DIR = join(import.meta.dirname, `_tmp_orpc_runtime-${process.pid}`);

const listFiles = (tree: Tree, dir: string): string[] =>
  tree.isFile(dir)
    ? [dir]
    : tree.children(dir).flatMap((child) => listFiles(tree, `${dir}/${child}`));

const materializeTsTree = (
  tree: Tree,
  srcRoot: string,
  outDir: string,
): string[] => {
  const tsFiles: string[] = [];
  for (const path of listFiles(tree, srcRoot)) {
    const content = tree.read(path, 'utf-8') ?? '';
    const rel = path.slice(srcRoot.length + 1);
    const tsOut = join(outDir, rel);
    mkdirSync(dirname(tsOut), { recursive: true });
    writeFileSync(tsOut, content);
    if (path.endsWith('.ts')) {
      tsFiles.push(tsOut);
      const jsOut = tsOut.replace(/\.ts$/, '.js');
      writeFileSync(
        jsOut,
        ts.transpileModule(content, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
          },
        }).outputText,
      );
    }
  }
  return tsFiles;
};

describe('orpc generated runtime & CDK synthesis', () => {
  afterAll(() => {
    rmSync(TMP_DIR, { recursive: true, force: true });
  });

  it('should compile generated rest-lambda backend cleanly, produce OpenAPI spec, and handle REST v1 events', async () => {
    const tree = createTreeUsingTsSolutionSetup();
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'rest-lambda',
      auth: 'iam',
      integrationPattern: 'isolated',
      iac: 'cdk',
    });

    const outDir = join(TMP_DIR, 'rest-runtime');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      join(outDir, 'package.json'),
      JSON.stringify({ type: 'module' }),
    );
    const tsFiles = materializeTsTree(tree, 'apps/test-api/src', outDir);

    const diagnostics = typeCheck(tsFiles);
    expect(diagnostics).toEqual([]);

    // OpenAPI generation check
    const openapiMod = await import(
      pathToFileURL(join(outDir, 'openapi.js')).href
    );
    const spec = await openapiMod.generateOpenApiSpec(
      'https://api.example.com',
    );
    expect(spec.openapi).toMatch(/^3\.1/);
    expect(spec.info).toMatchObject({ title: 'TestApi', version: '1.0.0' });
    expect(spec.servers).toEqual([{ url: 'https://api.example.com' }]);
    const echoPost = spec.paths?.['/echo']?.post;
    expect(echoPost).toBeDefined();
    expect(
      echoPost.requestBody?.content?.['application/json']?.schema,
    ).toBeDefined();
    expect(
      echoPost.responses?.['200']?.content?.['application/json']?.schema,
    ).toBeDefined();
    expect(JSON.stringify(spec)).toContain('"maxLength":1024');

    // REST v1 streaming adapter check
    let capturedMeta:
      | { statusCode: number; headers?: Record<string, string> }
      | undefined;
    const chunks: Buffer[] = [];
    const createResponseStream = () => {
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          callback();
        },
      });
      return Object.assign(stream, {
        setContentType: (_type: string) => {},
      });
    };

    (globalThis as Record<string, unknown>).awslambda = {
      streamifyResponse: (fn: unknown) => fn,
      HttpResponseStream: {
        from: (stream: Writable, meta: typeof capturedMeta) => {
          capturedMeta = meta;
          return stream;
        },
      },
    };

    try {
      const handlerMod = await import(
        pathToFileURL(join(outDir, 'handler.js')).href
      );

      const v1Event = {
        httpMethod: 'POST',
        path: '/echo',
        resource: '/{proxy+}',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:4200',
        },
        multiValueHeaders: {},
        queryStringParameters: null,
        multiValueQueryStringParameters: null,
        pathParameters: { proxy: 'echo' },
        stageVariables: null,
        body: JSON.stringify({ json: { message: 'hello rest' } }),
        isBase64Encoded: false,
        requestContext: {
          domainName: 'api.example.com',
          protocol: 'HTTP/1.1',
          accountId: '123456789012',
          apiId: 'test',
          authorizer: null,
          httpMethod: 'POST',
          identity: {} as any,
          path: '/echo',
          stage: 'prod',
          requestId: 'req-1',
          requestTimeEpoch: Date.now(),
          resourceId: 'res-1',
          resourcePath: '/{proxy+}',
        },
      };

      const resStream1 = createResponseStream();
      await handlerMod.handler(v1Event, resStream1, {
        awsRequestId: 'req-1',
        functionName: 'echo',
      });

      expect(capturedMeta?.statusCode).toBe(200);
      expect(Buffer.concat(chunks).toString('utf-8')).toContain('hello rest');

      // Multi-value headers, cookies, query strings, and base64 request body
      chunks.length = 0;
      capturedMeta = undefined;
      const base64Body = Buffer.from(
        JSON.stringify({ json: { message: 'hello b64' } }),
      ).toString('base64');
      await handlerMod.handler(
        {
          ...v1Event,
          multiValueHeaders: {
            Cookie: ['a=1', 'b=2'],
            'X-Custom': ['first', 'second'],
          },
          multiValueQueryStringParameters: { tag: ['alpha', 'beta'] },
          body: base64Body,
          isBase64Encoded: true,
        },
        createResponseStream(),
        { awsRequestId: 'req-b64', functionName: 'echo' },
      );
      expect(capturedMeta?.statusCode).toBe(200);
      expect(Buffer.concat(chunks).toString('utf-8')).toContain('hello b64');

      // Invalid input triggers 400 validation error
      chunks.length = 0;
      capturedMeta = undefined;
      await handlerMod.handler(
        {
          ...v1Event,
          body: JSON.stringify({ json: { message: 123 } }),
        },
        createResponseStream(),
        { awsRequestId: 'req-bad', functionName: 'echo' },
      );
      expect(capturedMeta?.statusCode).toBe(400);

      // Disallowed origin omits Access-Control-Allow-Origin when ALLOWED_ORIGINS is restricted
      chunks.length = 0;
      capturedMeta = undefined;
      process.env.ALLOWED_ORIGINS = 'https://allowed.example.com';
      try {
        await handlerMod.handler(
          {
            ...v1Event,
            headers: {
              'content-type': 'application/json',
              origin: 'https://evil.example.com',
            },
          },
          createResponseStream(),
          { awsRequestId: 'req-cors', functionName: 'echo' },
        );
        expect(capturedMeta?.statusCode).toBe(200);
        expect(
          capturedMeta?.headers?.['access-control-allow-origin'],
        ).toBeUndefined();
      } finally {
        delete process.env.ALLOWED_ORIGINS;
      }

      // Unknown procedure returns 404 from handler fallback
      chunks.length = 0;
      capturedMeta = undefined;
      const resStream2 = createResponseStream();
      await handlerMod.handler({ ...v1Event, path: '/missing' }, resStream2, {
        awsRequestId: 'req-2',
        functionName: 'echo',
      });
      expect(capturedMeta?.statusCode).toBe(404);
      expect(Buffer.concat(chunks).toString('utf-8')).toContain('Not Found');
    } finally {
      delete (globalThis as Record<string, unknown>).awslambda;
    }
  });

  it('should compile generated http-lambda backend cleanly and handle APIGW v2 buffered requests', async () => {
    const tree = createTreeUsingTsSolutionSetup();
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'http-lambda',
      auth: 'iam',
      integrationPattern: 'isolated',
      iac: 'cdk',
    });

    const outDir = join(TMP_DIR, 'http-runtime');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      join(outDir, 'package.json'),
      JSON.stringify({ type: 'module' }),
    );
    const tsFiles = materializeTsTree(tree, 'apps/test-api/src', outDir);

    const diagnostics = typeCheck(tsFiles);
    expect(diagnostics).toEqual([]);

    const handlerMod = await import(
      pathToFileURL(join(outDir, 'handler.js')).href
    );

    const v2Event = {
      version: '2.0',
      routeKey: 'POST /echo',
      rawPath: '/echo',
      rawQueryString: '',
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:4200',
      },
      requestContext: {
        accountId: '123456789012',
        apiId: 'test',
        domainName: 'api.example.com',
        domainPrefix: 'api',
        http: {
          method: 'POST',
          path: '/echo',
          protocol: 'HTTP/1.1',
          sourceIp: '127.0.0.1',
          userAgent: 'vitest',
        },
        requestId: 'req-1',
        routeKey: 'POST /echo',
        stage: '$default',
        time: '',
        timeEpoch: Date.now(),
      },
      body: JSON.stringify({ json: { message: 'hello http' } }),
      isBase64Encoded: false,
    };

    const res = await handlerMod.handler(v2Event, {
      awsRequestId: 'req-1',
      functionName: 'echo',
    });
    expect(res.statusCode).toBe(200);
    expect(res.isBase64Encoded).toBe(false);
    expect(JSON.parse(res.body)).toEqual({ json: { message: 'hello http' } });

    // Without Origin header, http-lambda must not emit spurious empty CORS headers
    const noOriginRes = await handlerMod.handler(
      {
        ...v2Event,
        headers: { 'content-type': 'application/json' },
      },
      { awsRequestId: 'req-no-origin', functionName: 'echo' },
    );
    expect(noOriginRes.statusCode).toBe(200);
    expect(
      noOriginRes.headers?.['access-control-allow-origin'],
    ).toBeUndefined();

    // Non-$default stage prefix is stripped so routes still match appRouter
    const stagedRes = await handlerMod.handler(
      {
        ...v2Event,
        rawPath: '/prod/echo',
        requestContext: { ...v2Event.requestContext, stage: 'prod' },
      },
      { awsRequestId: 'req-stage', functionName: 'echo' },
    );
    expect(stagedRes.statusCode).toBe(200);
    expect(JSON.parse(stagedRes.body)).toEqual({
      json: { message: 'hello http' },
    });

    // Invalid input triggers 400 validation error
    const badRes = await handlerMod.handler(
      {
        ...v2Event,
        body: JSON.stringify({ json: { message: 999 } }),
      },
      { awsRequestId: 'req-bad', functionName: 'echo' },
    );
    expect(badRes.statusCode).toBe(400);

    const notFound = await handlerMod.handler(
      { ...v2Event, rawPath: '/does-not-exist' },
      { awsRequestId: 'req-2', functionName: 'echo' },
    );
    expect(notFound.statusCode).toBe(404);
  });

  it('should typecheck and synthesize CDK constructs for rest-lambda oRPC API', async () => {
    const tree = createTreeUsingTsSolutionSetup();
    await tsOrpcApiGenerator(tree, {
      name: 'TestApi',
      directory: 'apps',
      infra: 'rest-lambda',
      auth: 'iam',
      integrationPattern: 'isolated',
      iac: 'cdk',
    });

    const cdkOutDir = join(TMP_DIR, 'cdk-synth');
    mkdirSync(cdkOutDir, { recursive: true });

    // Materialize @proj/test-api inside node_modules so constructs import works at typecheck & runtime
    const backendPkgDir = join(cdkOutDir, 'node_modules', '@proj', 'test-api');
    mkdirSync(backendPkgDir, { recursive: true });
    writeFileSync(
      join(backendPkgDir, 'package.json'),
      JSON.stringify({
        name: '@proj/test-api',
        type: 'module',
        exports: { '.': './src/index.js' },
        types: './src/index.ts',
      }),
    );
    materializeTsTree(tree, 'apps/test-api/src', join(backendPkgDir, 'src'));

    const sources = writeSharedConstructs(tree, cdkOutDir, {
      'dist/apps/test-api/bundle/index.js': 'export const handler = () => {};',
    });

    expect(typeCheck(sources)).toEqual([]);

    const constructs = await importSharedConstructs<{
      TestApi: {
        new (
          scope: Stack,
          id: string,
          props: { integrations: unknown },
        ): unknown;
        defaultIntegrations: (scope: Stack) => { build: () => unknown };
      };
    }>(cdkOutDir);

    const app = new App();
    const stack = new Stack(app, 'TestStack');
    new constructs.TestApi(stack, 'TestApi', {
      integrations: constructs.TestApi.defaultIntegrations(stack).build(),
    });

    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::ApiGateway::RestApi', 1);
    template.hasResourceProperties('AWS::ApiGateway::Method', {
      HttpMethod: 'POST',
      Integration: {
        ResponseTransferMode: 'STREAM',
      },
    });
  });
});
