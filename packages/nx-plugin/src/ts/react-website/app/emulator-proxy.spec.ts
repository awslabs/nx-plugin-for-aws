/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { importTypeScriptModule } from '../../../utils/js.js';

/**
 * The vended proxy, run rather than grepped. It carries no EJS expressions and
 * imports only a type from vite, so the template loads as a module directly.
 */
const TEMPLATE = readFileSync(
  join(import.meta.dirname, 'files', 'emulator', 'emulator-proxy.ts.template'),
  'utf-8',
);

const EMULATOR = 'https://127.0.0.1:9297';
const WEBSITE_HOST = '127.0.0.1:4200';
const WEBSITE_ORIGIN = `http://${WEBSITE_HOST}`;

/** What the `emulate` target sets, and nothing else does. */
const EMULATE_ENV = {
  AWS_EMULATOR_DEV_PROXY: '1',
  AWS_ENDPOINT_URL: EMULATOR,
};

interface ProxyModule {
  emulatorTarget: (env: NodeJS.ProcessEnv) => string | undefined;
  emulatorProxy: () => {
    name: string;
    apply?: string;
    configureServer?: (server: unknown) => void;
  };
}

/** What the handler wrote, once it has finished. */
interface Captured {
  statusCode: number;
  headers: Record<string, string | string[]>;
  body: string;
  raw: Buffer;
}

const request = (
  overrides: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    remoteAddress?: string;
    body?: string;
  } = {},
) => {
  const stream = Readable.from([
    Buffer.from(overrides.body ?? ''),
  ]) as Readable & Record<string, unknown>;
  stream.url = overrides.url ?? '/';
  stream.method = overrides.method ?? 'GET';
  stream.headers = { host: WEBSITE_HOST, ...overrides.headers };
  stream.socket = { remoteAddress: overrides.remoteAddress ?? '127.0.0.1' };
  return stream;
};

const response = () => {
  const captured: Captured = {
    statusCode: 0,
    headers: {},
    body: '',
    raw: Buffer.alloc(0),
  };
  const done = Promise.withResolvers<Captured>();
  return {
    captured,
    finished: done.promise,
    res: {
      get statusCode() {
        return captured.statusCode;
      },
      set statusCode(code: number) {
        captured.statusCode = code;
      },
      setHeader(name: string, value: string | string[]) {
        captured.headers[name.toLowerCase()] = value;
      },
      end(chunk?: Buffer | string) {
        captured.raw = chunk ? Buffer.from(chunk) : Buffer.alloc(0);
        captured.body = captured.raw.toString('utf-8');
        done.resolve(captured);
      },
    },
  };
};

describe('vended emulator proxy', () => {
  let proxy: ProxyModule;
  /** The upstream requests the proxy made, and what it was answered with. */
  let upstream: { url: string; init: RequestInit }[];
  let answer: (url: string) => Response;
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    proxy = await importTypeScriptModule<ProxyModule>(TEMPLATE);
  });

  beforeEach(() => {
    upstream = [];
    answer = () => new Response('{}', { status: 200 });
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      upstream.push({ url: String(url), init });
      return answer(String(url));
    }) as unknown as typeof fetch;
    Object.assign(process.env, EMULATE_ENV);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const name of Object.keys(EMULATE_ENV)) {
      if (originalEnv[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = originalEnv[name];
      }
    }
  });

  /** The middleware the plugin mounts, or undefined when it mounts none. */
  const mount = (): ((req: unknown, res: unknown) => void) | undefined => {
    let handler: ((req: unknown, res: unknown) => void) | undefined;
    const server = {
      middlewares: {
        use: (prefix: string, fn: (req: unknown, res: unknown) => void) => {
          expect(prefix).toBe('/__emu');
          handler = fn;
        },
      },
    };
    proxy.emulatorProxy().configureServer?.(server);
    return handler;
  };

  const call = async (
    overrides: Parameters<typeof request>[0] = {},
  ): Promise<Captured> => {
    const handler = mount();
    expect(handler).toBeDefined();
    const { res, finished } = response();
    handler!(request(overrides), res);
    return await finished;
  };

  describe('choosing a target', () => {
    it('should take the loopback endpoint the orchestrator sets', () => {
      expect(
        proxy.emulatorTarget({
          AWS_EMULATOR_DEV_PROXY: '1',
          AWS_ENDPOINT_URL: 'https://127.0.0.1:9297',
        }),
      ).toBe('https://127.0.0.1:9297');
      expect(
        proxy.emulatorTarget({
          AWS_EMULATOR_DEV_PROXY: '1',
          AWS_ENDPOINT_URL: 'https://[::1]:9297',
        }),
      ).toBe('https://[::1]:9297');
    });

    // A developer who keeps a LocalStack endpoint in their shell runs `dev`
    // with it set; that must not mount an unauthenticated proxy at /__emu.
    it('should refuse an endpoint no emulate target pointed it at', () => {
      expect(
        proxy.emulatorTarget({ AWS_ENDPOINT_URL: 'http://127.0.0.1:4566' }),
      ).toBeUndefined();
      expect(
        proxy.emulatorTarget({
          AWS_EMULATOR_DEV_PROXY: '',
          AWS_ENDPOINT_URL: 'http://127.0.0.1:4566',
        }),
      ).toBeUndefined();
      expect(
        proxy.emulatorTarget({ AWS_EMULATOR_DEV_PROXY: '1' }),
      ).toBeUndefined();
    });

    it('should refuse an endpoint that is not on this machine', () => {
      for (const endpoint of [
        'https://cognito-idp.us-east-1.amazonaws.com',
        'https://10.0.0.5:9297',
        'https://localhost:9297',
        'https://evil.example.com',
        'not a url',
        '',
      ]) {
        expect(
          proxy.emulatorTarget({
            AWS_EMULATOR_DEV_PROXY: '1',
            AWS_ENDPOINT_URL: endpoint,
          }),
        ).toBeUndefined();
      }
      expect(proxy.emulatorTarget({})).toBeUndefined();
    });
  });

  describe('when the emulator environment is absent', () => {
    it('should mount no middleware at all', () => {
      delete process.env.AWS_ENDPOINT_URL;
      const used: string[] = [];
      const server = {
        middlewares: { use: (prefix: string) => used.push(prefix) },
      };

      proxy.emulatorProxy().configureServer?.(server);

      expect(used).toEqual([]);
    });

    it('should mount no middleware for a dev server the target did not start', () => {
      delete process.env.AWS_EMULATOR_DEV_PROXY;
      const used: string[] = [];
      const server = {
        middlewares: { use: (prefix: string) => used.push(prefix) },
      };

      proxy.emulatorProxy().configureServer?.(server);

      expect(used).toEqual([]);
    });

    it('should only ever apply to the dev server', () => {
      expect(proxy.emulatorProxy().apply).toBe('serve');
    });
  });

  describe('forwarding', () => {
    it('should forward to the emulator under the mounted path', async () => {
      await call({
        url: '/oauth2/token',
        method: 'POST',
        body: 'grant_type=x',
      });

      expect(upstream).toHaveLength(1);
      expect(upstream[0].url).toBe(`${EMULATOR}/oauth2/token`);
      expect(upstream[0].init.method).toBe('POST');
      expect(Buffer.from(upstream[0].init.body as Buffer).toString()).toBe(
        'grant_type=x',
      );
      expect(upstream[0].init.redirect).toBe('manual');
    });

    it('should drop the headers that make the emulator refuse a browser', async () => {
      await call({
        headers: {
          origin: WEBSITE_ORIGIN,
          referer: `${WEBSITE_ORIGIN}/`,
          'sec-fetch-site': 'cross-site',
          'sec-fetch-mode': 'navigate',
          'sec-ch-ua': '"Chromium"',
          'content-type': 'application/json',
          cookie: 'cognito=session',
        },
      });

      const headers = upstream[0].init.headers as Record<string, string>;
      expect(Object.keys(headers).map((k) => k.toLowerCase())).toEqual(
        expect.not.arrayContaining([
          'origin',
          'referer',
          'sec-fetch-site',
          'sec-fetch-mode',
          'sec-ch-ua',
          'host',
        ]),
      );
      // The session cookie and the content type are what the flow needs.
      expect(headers['content-type']).toBe('application/json');
      expect(headers['cookie']).toBe('cognito=session');
    });

    it('should bring the discovery document back onto this origin', async () => {
      const issuer =
        'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_abc';
      answer = () =>
        new Response(
          JSON.stringify({
            authorization_endpoint: `${EMULATOR}/oauth2/authorize`,
            jwks_uri: `${EMULATOR}/us-east-1_abc/.well-known/jwks.json`,
            end_session_endpoint: `${EMULATOR}/logout`,
            issuer,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );

      const captured = await call({
        url: '/us-east-1_abc/.well-known/openid-configuration',
      });

      const document = JSON.parse(captured.body);
      expect(document.authorization_endpoint).toBe(
        `${WEBSITE_ORIGIN}/__emu/oauth2/authorize`,
      );
      expect(document.jwks_uri).toBe(
        `${WEBSITE_ORIGIN}/__emu/us-east-1_abc/.well-known/jwks.json`,
      );
      expect(document.end_session_endpoint).toBe(
        `${WEBSITE_ORIGIN}/__emu/logout`,
      );
      // An issuer naming the AWS host, as emulator builds up to 1.0.1241
      // announce, is not the emulator's origin, so it is left as it is.
      expect(document.issuer).toBe(issuer);
    });

    it('should bring an issuer on the emulator itself back onto this origin', async () => {
      // AWS Emulator 1.0.1245 and later announce the address they are served
      // at, which the browser cannot reach.
      answer = () =>
        new Response(JSON.stringify({ issuer: `${EMULATOR}/us-east-1_abc` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });

      const captured = await call({
        url: '/us-east-1_abc/.well-known/openid-configuration',
      });

      expect(JSON.parse(captured.body).issuer).toBe(
        `${WEBSITE_ORIGIN}/__emu/us-east-1_abc`,
      );
    });

    it('should bring the sign-in form back onto this origin', async () => {
      // The emulator serves the form with an absolute action on its own
      // origin. A browser submitting that goes straight to the emulator,
      // which the certificate and the cross-site refusal both stop — and an
      // HTTP-level test that posts to the proxied URL itself never notices.
      answer = () =>
        new Response(
          `<form method="post" action="${EMULATOR}/login?client_id=abc"><input id="username"></form>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        );

      const captured = await call({ url: '/login?client_id=abc' });

      expect(captured.body).toContain(
        `action="${WEBSITE_ORIGIN}/__emu/login?client_id=abc"`,
      );
      expect(captured.body).not.toContain(EMULATOR);
    });

    it('should pass a response that is not text through byte for byte', async () => {
      const bytes = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x7f]);
      answer = () =>
        new Response(bytes, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });

      const captured = await call({ url: '/binary' });

      // Decoded as utf-8 these bytes would not survive, so the bytes are what
      // the assertion compares.
      expect(captured.raw.equals(bytes)).toBe(true);
    });

    it('should bring a redirect back through itself', async () => {
      answer = () =>
        new Response('', {
          status: 302,
          headers: { location: `${EMULATOR}/login?client_id=abc` },
        });

      const captured = await call({ url: '/oauth2/authorize?client_id=abc' });

      expect(captured.statusCode).toBe(302);
      expect(captured.headers['location']).toBe(
        `${WEBSITE_ORIGIN}/__emu/login?client_id=abc`,
      );
    });

    it('should keep every cookie the emulator sets', async () => {
      const headers = new Headers();
      headers.append('set-cookie', 'cognito=one; Path=/');
      headers.append('set-cookie', 'other=two; Path=/');
      answer = () => new Response('', { status: 200, headers });

      const captured = await call({ url: '/login', method: 'POST' });

      expect(captured.headers['set-cookie']).toEqual([
        'cognito=one; Path=/',
        'other=two; Path=/',
      ]);
    });

    // Who may read a proxied response is the dev server's decision, not the
    // emulator's, so the emulator's own CORS headers do not come back.
    it('should not forward the emulator s access-control headers', async () => {
      answer = () =>
        new Response('{}', {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'access-control-allow-origin': '*',
            'access-control-allow-credentials': 'true',
            'access-control-expose-headers': 'x-amzn-requestid',
          },
        });

      const captured = await call({ url: '/', headers: { origin: 'null' } });

      for (const name of Object.keys(captured.headers)) {
        expect(name).not.toMatch(/^access-control-/);
      }
    });

    it('should not forward a request that did not come from this machine', async () => {
      const captured = await call({ remoteAddress: '10.1.2.3' });

      expect(captured.statusCode).toBe(403);
      expect(upstream).toEqual([]);
    });
  });

  describe('logout', () => {
    it('should answer it itself, since the emulator returns 500', async () => {
      const captured = await call({
        url: `/logout?client_id=abc&logout_uri=${encodeURIComponent(WEBSITE_ORIGIN)}`,
        headers: { cookie: 'cognito=session' },
      });

      expect(upstream).toEqual([]);
      expect(captured.statusCode).toBe(302);
      // A path, so the browser stays on whichever loopback spelling it opened
      // and the redirect does not depend on the Host header.
      expect(captured.headers['location']).toBe('/');
      expect(captured.headers['set-cookie']).toEqual(
        expect.arrayContaining([expect.stringContaining('cognito=;')]),
      );
    });

    it('should accept redirect_uri as well as logout_uri', async () => {
      const captured = await call({
        url: `/logout?redirect_uri=${encodeURIComponent(`${WEBSITE_ORIGIN}/bye`)}`,
      });

      expect(captured.headers['location']).toBe('/bye');
    });

    // `logout_uri=http://127.0.0.1:4200/signed-out/` names a route whose
    // trailing slash the website's router needs.
    it('should keep the path the website asked for exactly', async () => {
      const captured = await call({
        url: `/logout?logout_uri=${encodeURIComponent(`${WEBSITE_ORIGIN}/signed-out/?from=logout#top`)}`,
      });

      expect(captured.headers['location']).toBe('/signed-out/?from=logout#top');
    });

    it('should refuse to send the browser off this origin', async () => {
      for (const destination of [
        'https://evil.example.com/',
        '//evil.example.com',
        `${WEBSITE_ORIGIN}@evil.example.com`,
      ]) {
        const captured = await call({
          url: `/logout?logout_uri=${encodeURIComponent(destination)}`,
        });

        expect(captured.statusCode).toBe(302);
        expect(captured.headers['location']).toBe('/');
      }
    });

    it('should go to the root when no destination is named', async () => {
      const captured = await call({ url: '/logout' });

      expect(captured.headers['location']).toBe('/');
    });
  });

  describe('preflights', () => {
    it('should answer one from this origin', async () => {
      const captured = await call({
        url: '/',
        method: 'OPTIONS',
        headers: {
          origin: WEBSITE_ORIGIN,
          'access-control-request-headers': 'x-amz-target,content-type',
        },
      });

      expect(upstream).toEqual([]);
      expect(captured.statusCode).toBe(204);
      expect(captured.headers['access-control-allow-origin']).toBe(
        WEBSITE_ORIGIN,
      );
      expect(captured.headers['access-control-allow-headers']).toBe(
        'x-amz-target,content-type',
      );
    });

    it('should answer one from anywhere else without allowing it', async () => {
      const captured = await call({
        url: '/',
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example.com' },
      });

      expect(captured.statusCode).toBe(204);
      expect(captured.headers).not.toHaveProperty(
        'access-control-allow-origin',
      );
    });

    it('should not let a rebound Host header name this origin', async () => {
      // `Host` is attacker-controllable, and this mount does not inherit
      // vite's `allowedHosts`, so a name that matches the Origin header must
      // still get no CORS headers — only a loopback literal is this origin.
      const captured = await call({
        url: '/',
        method: 'OPTIONS',
        headers: {
          host: 'evil.example:4200',
          origin: 'http://evil.example:4200',
        },
      });

      expect(captured.statusCode).toBe(204);
      expect(captured.headers).not.toHaveProperty(
        'access-control-allow-origin',
      );
    });
  });
});
