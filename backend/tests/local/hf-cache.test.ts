/**
 * The marketplace's read-through window: the recommended tab probes every
 * curated repo on each visit, so a repeated navigation inside the window must
 * reach the Hub once, not once per click. Failures stay uncached — a saved
 * token or a cleared 429 has to work on the very next request.
 */
import '../helpers/sandbox-home.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  fetchHfJson,
  fetchHfModelFiles,
  HF_READ_ATTEMPTS,
  HF_SEARCH_TTL_MS,
  HF_TREE_TTL_MS,
  resetHfCache,
  searchHfModels,
  hfCacheSizeForTests,
  withHfQuantTags,
} from '../../src/local/hf.js';
import { buildGguf } from '../helpers/gguf-builder.js';

const realFetch = globalThis.fetch;
const realNow = Date.now;
let fetches = 0;
let failNext = false;

function stubFetch(): void {
  fetches = 0;
  failNext = false;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetches += 1;
    if (failNext) {
      failNext = false;
      return new Response('upstream exploded', { status: 500 });
    }
    const url = String(input instanceof Request ? input.url : input);
    const body = url.includes('/tree/')
      ? [{ type: 'file', path: 'Model-Q4_K_M.gguf', size: 1234 }]
      : [{ id: 'acme/Model-GGUF', likes: 1, downloads: 2, tags: [] }];
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

beforeEach(() => {
  resetHfCache();
  stubFetch();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  delete process.env.HF_ENDPOINT;
});

describe('the HuggingFace read-through window', () => {
  test('a repeated search inside the window reads the Hub once', async () => {
    const first = await searchHfModels('');
    const second = await searchHfModels('');
    expect(fetches).toBe(1);
    expect(second).toEqual(first);
  });

  test('concurrent identical reads share one flight', async () => {
    await Promise.all([searchHfModels('qwen'), searchHfModels('qwen'), searchHfModels('qwen')]);
    expect(fetches).toBe(1);
  });

  test('a search window expires after 60 s', async () => {
    let now = 1_000_000;
    Date.now = () => now;
    await searchHfModels('');
    now += HF_SEARCH_TTL_MS - 1;
    await searchHfModels('');
    expect(fetches).toBe(1);
    now += 2;
    await searchHfModels('');
    expect(fetches).toBe(2);
  });

  test('a repo tree is held for ten minutes', async () => {
    let now = 1_000_000;
    Date.now = () => now;
    const files = await fetchHfModelFiles('acme/Model-GGUF');
    expect(files[0]?.quant).toBe('Q4_K_M');
    now += HF_TREE_TTL_MS - 1;
    await fetchHfModelFiles('acme/Model-GGUF');
    expect(fetches).toBe(1);
    now += 2;
    await fetchHfModelFiles('acme/Model-GGUF');
    expect(fetches).toBe(2);
  });

  test('a failure is never cached', async () => {
    failNext = true;
    await expect(searchHfModels('qwen')).rejects.toThrow();
    const models = await searchHfModels('qwen');
    expect(models.map((m) => m.id)).toEqual(['acme/Model-GGUF']);
    expect(fetches).toBe(2);
  });

  test('the mirror in effect is part of the cache key', async () => {
    await searchHfModels('');
    process.env.HF_ENDPOINT = 'https://hf-mirror.com';
    await searchHfModels('');
    expect(fetches).toBe(2);
  });

  test('a 429 is retried within the same read and succeeds', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } });
      return new Response(JSON.stringify([{ id: 'acme/Model-GGUF', likes: 1, downloads: 2, tags: [] }]), { status: 200 });
    }) as typeof fetch;
    const models = await searchHfModels('');
    expect(models.map((model) => model.id)).toEqual(['acme/Model-GGUF']);
    expect(calls).toBe(2);
  });

  test('a rate limit that outlasts the retries reports the rate-limit error', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } });
    }) as typeof fetch;
    await expect(searchHfModels('')).rejects.toThrow(/rate limited/);
    expect(calls).toBe(HF_READ_ATTEMPTS);
  });

  test('a decidable 404 is not retried', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('missing', { status: 404 });
    }) as typeof fetch;
    await expect(searchHfModels('')).rejects.toThrow(/not found/);
    expect(calls).toBe(1);
  });

  test('an expired entry is served stale when the refresh fails', async () => {
    let now = 1_000_000;
    Date.now = () => now;
    await searchHfModels('');
    now += HF_SEARCH_TTL_MS + 1;
    globalThis.fetch = (async () => new Response('unavailable', { status: 503 })) as typeof fetch;
    const stale = await searchHfModels('');
    expect(stale.map((model) => model.id)).toEqual(['acme/Model-GGUF']);
  });

  test('a caller-supplied abort still reads the fresh cache inside the window', async () => {
    const controller = new AbortController();
    await searchHfModels('qwen', 24, controller.signal);
    await searchHfModels('qwen', 24, controller.signal);
    expect(fetches).toBe(1);
  });

  test('the cache stays bounded no matter which writer fills it', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(new Uint8Array(buildGguf([
        { key: 'general.file_type', type: 'uint32', value: 15 },
      ])), { status: 206 });
    }) as typeof fetch;
    resetHfCache();
    // 210 quant-unlabeled groups drive 210 header probes; the LRU bound of
    // 200 must hold even though the probe writer never rides `hfJson`.
    const groups = Array.from({ length: 210 }, (_, i) => ({
      primary: { path: `quant-${i}/Model-Q4_K_M.gguf`, size: 1 },
      parts: [{ path: `quant-${i}/Model-Q4_K_M.gguf`, size: 1 }],
      totalSize: 1,
    }));
    await withHfQuantTags('acme/many-quant', groups);
    expect(calls).toBe(210);
    expect(hfCacheSizeForTests()).toBeLessThanOrEqual(200);
  });
});

describe('the Hub read deadline', () => {
  test('a stalled read rejects at the deadline instead of hanging the page', async () => {
    let aborted = false;
    let signalSeen: AbortSignal | undefined;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signalSeen = init?.signal ?? undefined;
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new DOMException('aborted', 'AbortError'));
      });
    })) as typeof fetch;
    const started = Date.now();
    await expect(fetchHfJson('https://huggingface.co/api/models', undefined, 25)).rejects.toThrow(/did not answer/);
    expect(signalSeen).toBeDefined();
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('a caller abort keeps its own reason (never reported as a timeout)', async () => {
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError')));
    })) as typeof fetch;
    const controller = new AbortController();
    const pending = fetchHfJson('https://huggingface.co/api/models', controller.signal, 60_000);
    controller.abort(new Error('operator cancelled'));
    await expect(pending).rejects.toThrow(/operator cancelled/);
  });
});
