import { afterAll, describe, expect, test } from 'bun:test';
import { serve } from 'bun';
import { bootServer, makeConfig } from '../helpers/systemone-seam.js';
import { loadConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import type { RouterConfig } from '../../src/config/types.js';

// A single-model gateway whose upstream answers 503 with `Retry-After: 60`.
// The stated wait exceeds the in-place budget (`retry.inplace.maxRateLimitWaitMs`
// = 30 s), so the attempt is recorded and there is no successor to fail over to:
// the request ENDS with the upstream's own 503. RFC 9110 §10.2.3 names 503 as
// the original `Retry-After` carrier and §15.6.4 says a server MAY send it, so
// the wait the upstream stated must reach the client on every call surface that
// honours a 5xx status — chat, anthropic and responses alike.

let upstreamStatus = 503;
const upstream = serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: () =>
    new Response(JSON.stringify({ error: { message: 'upstream unavailable' } }), {
      status: upstreamStatus,
      headers: { 'content-type': 'application/json', 'retry-after': '60' },
    }),
});

function fixtureConfig(): RouterConfig {
  const config = makeConfig(
    [
      {
        name: 'up',
        type: 'openai-chat',
        baseUrl: `http://127.0.0.1:${upstream.port}`,
        apiKey: 'sk-test',
        timeoutMs: 5000,
      },
      {
        name: 'up-resp',
        type: 'openai-responses',
        baseUrl: `http://127.0.0.1:${upstream.port}`,
        apiKey: 'sk-test',
        timeoutMs: 5000,
      },
    ],
    [
      {
        id: 'up/only',
        provider: 'up',
        upstreamModel: 'only',
        pricing: { input: 0, output: 0, cacheRead: 0 },
      },
      {
        id: 'up-resp/only',
        provider: 'up-resp',
        upstreamModel: 'only',
        wire: 'openai-responses',
        pricing: { input: 0, output: 0, cacheRead: 0 },
      },
    ]
  );
  const base = loadConfig();
  config.host = '127.0.0.1';
  config.webAuth = { enabled: false };
  // The breaker must not short-circuit the dial: every row has to reach the
  // upstream so the terminal status is the upstream's own.
  config.circuitBreaker = { ...base.circuitBreaker, failureThreshold: 1000 };
  return config;
}

let app: ReturnType<typeof createServer>['app'];
let closeServer: () => Promise<void>;

describe('terminal 503 carries the upstream Retry-After on every call surface', () => {
  test('boot', async () => {
    const booted = bootServer(fixtureConfig());
    app = booted.app;
    closeServer = async () => {
      await app.close();
    };
    expect(app).toBeDefined();
  });

  const ROWS: { wire: string; path: string; body: Record<string, unknown> }[] = [
    {
      wire: 'openai-chat',
      path: '/v1/chat/completions',
      body: { model: 'up/only', messages: [{ role: 'user', content: 'hi' }] },
    },
    {
      wire: 'anthropic-messages',
      path: '/v1/messages',
      body: { model: 'up/only', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    },
    {
      wire: 'openai-responses',
      path: '/v1/responses',
      body: { model: 'up/only', input: 'hi' },
    },
    {
      wire: 'google-gemini',
      path: '/v1beta/models/up%2Fonly:generateContent',
      body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    },
    {
      wire: 'responses-compact',
      path: '/v1/responses/compact',
      body: { model: 'up-resp/only', input: [{ role: 'user', content: 'hi' }] },
    },
  ];

  for (const row of ROWS) {
    test(`${row.wire}: the upstream 503 and its stated wait reach the client`, async () => {
      upstreamStatus = 503;
      const res = await app.inject({
        method: 'POST',
        url: row.path,
        headers: { 'content-type': 'application/json' },
        payload: row.body,
      });
      expect(res.headers['retry-after']).toBe('60');
      expect(res.statusCode).toBe(503);
    });
  }

  test('HTTP 429 and pre-commit streaming 429/503 carry the upstream Retry-After', async () => {
    for (const status of [429, 503] as const) {
      upstreamStatus = status;
      const jsonRes = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        payload: { model: 'up/only', messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(jsonRes.statusCode).toBe(status);
      expect(jsonRes.headers['retry-after']).toBe('60');

      const streamRes = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        payload: { model: 'up/only', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(streamRes.statusCode).toBe(status);
      expect(streamRes.headers['retry-after']).toBe('60');
    }
    upstreamStatus = 503;
  });
});

afterAll(async () => {
  await closeServer?.();
  upstream.stop(true);
});
