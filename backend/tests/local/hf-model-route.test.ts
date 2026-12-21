/**
 * `/api/admin/local-models/hf/model` assembles the expanded card payload
 * (tree + grouped shards + compat + quant labels). A browser reload asks for
 * the same repo again; the assembled answer must come from the bounded
 * payload window instead of re-running the ladder. An answer whose optional
 * label fill did not finish is still cached for a short partial window so a
 * reload is immediate, then a background pass retries the labels.
 */
import '../helpers/sandbox-home.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerLocalModelRoutes } from '../../src/routes/local-models.js';
import { HF_MODEL_PAYLOAD_PARTIAL_TTL_MS, HF_MODEL_PAYLOAD_TTL_MS, peekHfModelPayload, resetHfCache } from '../../src/local/hf.js';
import { buildGguf, type GgufKv } from '../helpers/gguf-builder.js';

const realFetch = globalThis.fetch;
const realNow = Date.now;
let app: FastifyInstance;
let fetches: string[] = [];
let tree: Array<Record<string, unknown>> = [];
let probe: () => Response;

const weightsHeader = (): Buffer => {
  const kvs: GgufKv[] = [
    { key: 'general.architecture', type: 'string', value: 'qwen3moe' },
    { key: 'general.file_type', type: 'uint32', value: 28 },
  ];
  return buildGguf(kvs);
};

beforeAll(async () => {
  app = Fastify();
  registerLocalModelRoutes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  resetHfCache();
  fetches = [];
  tree = [{ type: 'file', path: 'Model-Q4_K_M.gguf', size: 100 }];
  probe = () => new Response(new Uint8Array(weightsHeader()), { status: 206 });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    fetches.push(url);
    if (url.includes('/api/models/')) {
      return new Response(JSON.stringify(tree), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return probe();
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

const getModel = (repo: string) => app.inject({
  method: 'GET',
  url: `/api/admin/local-models/hf/model?id=${encodeURIComponent(repo)}`,
});

describe('the /hf/model assembled payload window', () => {
  test('a finished answer is held and a reload reads it without another upstream round trip', async () => {
    const first = await getModel('acme/Model-GGUF');
    expect(first.statusCode).toBe(200);
    const body = JSON.parse(first.body);
    expect(body.files[0]?.quant).toBe('Q4_K_M');
    expect(peekHfModelPayload('acme/Model-GGUF')?.data).toEqual(body);

    const reads = fetches.length;
    const second = await getModel('acme/Model-GGUF');
    expect(second.statusCode).toBe(200);
    expect(JSON.parse(second.body)).toEqual(body);
    expect(fetches.length).toBe(reads);
  });

  test('a header-labeled answer is cached once the label fill finishes', async () => {
    tree = [{ type: 'file', path: 'Qwen4-AD-Quality.gguf', size: 100 }];
    const res = await getModel('acme/Qwen4-GGUF');
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.files[0]?.quant).toBe('IQ2_S');
    expect(peekHfModelPayload('acme/Qwen4-GGUF')?.data).toEqual(body);
  });

  test('a failed header probe is still cached briefly, then a later reload retries it', async () => {
    let now = 1_000_000;
    Date.now = () => now;
    tree = [{ type: 'file', path: 'Qwen4-AD-Quality.gguf', size: 100 }];
    probe = () => new Response('nope', { status: 500 });
    const first = await getModel('acme/Qwen4-GGUF');
    expect(first.statusCode).toBe(200);
    expect(JSON.parse(first.body).files[0]?.quant).toBeUndefined();
    expect(peekHfModelPayload('acme/Qwen4-GGUF')).not.toBeNull();

    const reads = fetches.length;
    const second = await getModel('acme/Qwen4-GGUF');
    expect(second.statusCode).toBe(200);
    expect(JSON.parse(second.body)).toEqual(JSON.parse(first.body));
    expect(fetches.length).toBe(reads);

    now += HF_MODEL_PAYLOAD_PARTIAL_TTL_MS + 1;
    expect(peekHfModelPayload('acme/Qwen4-GGUF')?.stale).toBe(true);
    const third = await getModel('acme/Qwen4-GGUF');
    expect(third.statusCode).toBe(200);
    for (let i = 0; i < 100 && fetches.length === reads; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(fetches.length).toBeGreaterThan(reads);
  });

  test('a stale answer is served immediately while a background revalidation updates it', async () => {
    let now = 1_000_000;
    Date.now = () => now;
    const first = await getModel('acme/Stale-GGUF');
    expect(first.statusCode).toBe(200);
    expect(JSON.parse(first.body).files[0]?.path).toBe('Model-Q4_K_M.gguf');

    now += HF_MODEL_PAYLOAD_TTL_MS + 1;
    tree = [{ type: 'file', path: 'Model-Q8_0.gguf', size: 100 }];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      fetches.push(url);
      await gate;
      if (url.includes('/api/models/')) {
        return new Response(JSON.stringify(tree), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return probe();
    }) as typeof fetch;

    const res = await getModel('acme/Stale-GGUF');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).files[0]?.path).toBe('Model-Q4_K_M.gguf');
    expect(fetches.some((url) => url.includes('/tree/'))).toBe(true);

    release();
    for (let i = 0; i < 100; i += 1) {
      const hit = peekHfModelPayload('acme/Stale-GGUF');
      if ((hit?.data.files as Array<{ path?: string }> | undefined)?.[0]?.path === 'Model-Q8_0.gguf') {
        expect(hit?.stale).toBe(false);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('background revalidation did not replace the stale payload');
  });
});
