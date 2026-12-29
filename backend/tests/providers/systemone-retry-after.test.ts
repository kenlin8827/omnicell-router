import { afterAll, describe, expect, test } from 'bun:test';
import { serve } from 'bun';
import { bootServer, makeConfig } from '../helpers/systemone-seam.js';
import type { RouterConfig } from '../../src/config/types.js';

// The decision surface (systemone) has TWO terminal exits — the exhausted chain
// (503 `no_healthy_model`) and the rethrown single-candidate failure — and both
// must hand the upstream's stated wait to the client when the upstream named one
// (RFC 9110 §10.2.3 names 503 as the field's original carrier; §15.6.4 says a
// server MAY send it). Neither exit was covered before this test.

const REQ = {
  state: { ticket: 'T-1', content: 'Paid twice for one order, please fix.' },
  questions: {
    route: {
      type: 'choice',
      instructions: 'Which queue?',
      criteria: { billing: 'payments/refunds', technical: 'bugs/outages' },
    },
  },
};

function upstream503() {
  return serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () =>
      new Response(JSON.stringify({ error: { message: 'upstream unavailable' } }), {
        status: 503,
        headers: { 'content-type': 'application/json', 'retry-after': '60' },
      }),
  });
}

/** Two plus-tier members behind a combo: `chain/a` is the head, `chain/b` the successor. */
function decisionConfig(port: number): RouterConfig {
  const config = makeConfig(
    [
      {
        name: 'chain-test',
        type: 'openai-chat',
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: 'sk-test',
        timeoutMs: 5000,
      },
    ],
    [
      {
        id: 'chain/a',
        provider: 'chain-test',
        upstreamModel: 'a',
        tier: 'plus',
        pricing: { input: 0, output: 0, cacheRead: 0 },
      },
      {
        id: 'chain/b',
        provider: 'chain-test',
        upstreamModel: 'b',
        tier: 'plus',
        pricing: { input: 0, output: 0, cacheRead: 0 },
      },
    ]
  );
  config.combos = [{ id: 'chainpool', models: ['chain/a', 'chain/b'] }];
  return config;
}

describe('decision surface — a stated wait survives both terminal exits', () => {
  test('exhausted chain: 503 keeps its status and carries the upstream Retry-After', async () => {
    const upstream = upstream503();
    try {
      const { app } = bootServer(decisionConfig(upstream.port));
      const res = await app.inject({
        method: 'POST',
        url: '/v1/systemone',
        payload: { ...REQ, model: 'plus' },
      });
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('60');
      expect(res.json().error.code).toBe('no_healthy_model');
      await app.close();
    } finally {
      upstream.stop(true);
    }
  });

  test('named model: the rethrown upstream failure keeps its status and its wait', async () => {
    const upstream = upstream503();
    try {
      const { app } = bootServer(decisionConfig(upstream.port));
      const res = await app.inject({
        method: 'POST',
        url: '/v1/systemone',
        payload: { ...REQ, model: 'chain/a' },
      });
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('60');
      expect(res.json().error.code).toBe('upstream_error');
      await app.close();
    } finally {
      upstream.stop(true);
    }
  });

  test('native systemone wire carries upstream Retry-After on 503', async () => {
    const upstream = upstream503();
    try {
      const config = makeConfig(
        [
          {
            name: 'sys-native',
            type: 'systemone',
            baseUrl: `http://127.0.0.1:${upstream.port}`,
            apiKey: 'sk-test',
            timeoutMs: 5000,
          },
        ],
        [
          {
            id: 'sys-native/j1',
            provider: 'sys-native',
            upstreamModel: 'j1',
            wire: 'systemone',
            tier: 'plus',
            pricing: { input: 0, output: 0, cacheRead: 0 },
          },
        ]
      );
      const { app } = bootServer(config);
      const res = await app.inject({
        method: 'POST',
        url: '/v1/systemone',
        payload: { ...REQ, model: 'sys-native/j1' },
      });
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('60');
      await app.close();
    } finally {
      upstream.stop(true);
    }
  });

  test('chain-exhausted 503 never leaks Retry-After from non-waitable 400/401/500 responses', async () => {
    for (const status of [400, 401, 500] as const) {
      const upstream = serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: () =>
          new Response(JSON.stringify({ error: { message: `status ${status}` } }), {
            status,
            headers: { 'content-type': 'application/json', 'retry-after': '60' },
          }),
      });
      try {
        const { app } = bootServer(decisionConfig(upstream.port));
        const res = await app.inject({
          method: 'POST',
          url: '/v1/systemone',
          payload: { ...REQ, model: 'plus' },
        });
        expect(res.statusCode).toBe(503);
        expect(res.headers['retry-after']).toBeUndefined();
        await app.close();
      } finally {
        upstream.stop(true);
      }
    }
  });
});

afterAll(() => {
  // Every server and upstream is closed inside its own test.
});
