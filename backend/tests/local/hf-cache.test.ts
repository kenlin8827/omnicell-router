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
  HF_MODEL_PAYLOAD_MAX_ENTRIES,
  HF_MODEL_PAYLOAD_PARTIAL_TTL_MS,
  HF_MODEL_PAYLOAD_TTL_MS,
  HF_READ_ATTEMPTS,
  HF_SEARCH_CACHE_MAX_ENTRIES,
  HF_SEARCH_TTL_MS,
  HF_TREE_TTL_MS,
  loadHfModelPayload,
  peekHfModelPayload,
  resetHfCache,
  resetHfSearchMemoryForTests,
  searchHfModels,
  hfCacheSizeForTests,
  searchHfModelsWithMeta,
  warmHfModelPayloads,
  withHfQuantTags,
  writeHfModelPayload,
} from '../../src/local/hf.js';
import { registerEngine, unregisterEngine, type EngineDef } from '../../src/local/engines.js';
import { refreshCatalogNow, resetEngineCatalogStore } from '../../src/local/engine-catalog-store.js';
import { buildGguf, type GgufKv } from '../helpers/gguf-builder.js';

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
  delete process.env.HF_TOKEN;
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

  test('a search window is fresh for 5 min and revalidates stale-while-revalidate after expiry', async () => {
    let now = 1_000_000;
    Date.now = () => now;
    const fresh = await searchHfModelsWithMeta('');
    expect(fresh.stale).toBe(false);
    now += HF_SEARCH_TTL_MS - 1;
    const stillFresh = await searchHfModelsWithMeta('');
    expect(stillFresh.stale).toBe(false);
    expect(fetches).toBe(1);

    now += 2;
    globalThis.fetch = (async () => {
      fetches += 1;
      return new Response(JSON.stringify([{ id: 'acme/Refreshed-GGUF', likes: 5, downloads: 10, tags: [] }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const stale = await searchHfModelsWithMeta('');
    expect(stale.stale).toBe(true);
    expect(stale.models.map((m) => m.id)).toEqual(['acme/Model-GGUF']);

    let updated = stale;
    for (let i = 0; i < 100; i += 1) {
      updated = await searchHfModelsWithMeta('');
      if (!updated.stale && updated.models[0]?.id === 'acme/Refreshed-GGUF') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(fetches).toBe(2);
    expect(updated.stale).toBe(false);
    expect(updated.models.map((m) => m.id)).toEqual(['acme/Refreshed-GGUF']);
  });

  test('normalizes search queries so case and extra whitespace share a cache entry', async () => {
    const first = await searchHfModels('  Qwen   3  ');
    const second = await searchHfModels('qwen 3');
    expect(fetches).toBe(1);
    expect(second).toEqual(first);
  });

  test('search cache has its own bounded pool and does not evict cached repo trees', async () => {
    await fetchHfModelFiles('acme/Pinned-GGUF');
    expect(fetches).toBe(1);
    for (let i = 0; i <= HF_SEARCH_CACHE_MAX_ENTRIES + 5; i += 1) {
      await searchHfModels(`query-${i}`);
    }
    const before = fetches;
    await fetchHfModelFiles('acme/Pinned-GGUF');
    expect(fetches).toBe(before);
  });

  test('default empty search persists a disk snapshot and hydrates across memory resets', async () => {
    let now = 1_000_000;
    Date.now = () => now;
    const first = await searchHfModelsWithMeta('');
    expect(first.stale).toBe(false);
    expect(fetches).toBe(1);

    resetHfSearchMemoryForTests();
    const hydrated = await searchHfModelsWithMeta('');
    expect(hydrated.stale).toBe(false);
    expect(hydrated.models).toEqual(first.models);
    expect(fetches).toBe(1);

    now += HF_SEARCH_TTL_MS + 1;
    resetHfSearchMemoryForTests();
    globalThis.fetch = (async () => {
      fetches += 1;
      return new Response(JSON.stringify([{ id: 'acme/DiskRefreshed-GGUF', likes: 3, downloads: 9, tags: [] }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const stale = await searchHfModelsWithMeta('');
    expect(stale.stale).toBe(true);
    expect(stale.models.map((m) => m.id)).toEqual(['acme/Model-GGUF']);

    let updated = stale;
    for (let i = 0; i < 100; i += 1) {
      updated = await searchHfModelsWithMeta('');
      if (!updated.stale && updated.models[0]?.id === 'acme/DiskRefreshed-GGUF') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(fetches).toBe(2);
    expect(updated.stale).toBe(false);
    expect(updated.models.map((m) => m.id)).toEqual(['acme/DiskRefreshed-GGUF']);
  });

  test('a repo tree is held for twelve hours', async () => {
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

  test('mirrors share search results and an explicit refresh dials the selected mirror', async () => {
    await searchHfModels('');
    process.env.HF_ENDPOINT = 'https://hf-mirror.com';
    await searchHfModels('');
    expect(fetches).toBe(1);
    const fetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      expect(String(input)).toStartWith('https://hf-mirror.com/');
      return fetch(input);
    }) as typeof globalThis.fetch;
    await searchHfModels('', 24, undefined, undefined, true);
    expect(fetches).toBe(2);
  });

  test('changing the token isolates search and repository details', async () => {
    const repo = 'acme/Model-GGUF';
    process.env.HF_TOKEN = 'test-first-token';
    await searchHfModels('');
    await loadHfModelPayload(repo);
    process.env.HF_TOKEN = 'test-second-token';
    expect(peekHfModelPayload(repo)).toBeNull();
    await searchHfModels('');
    await loadHfModelPayload(repo);
    expect(fetches).toBe(4);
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
    let failedCalls = 0;
    globalThis.fetch = (async () => {
      failedCalls += 1;
      return new Response('unavailable', { status: 503 });
    }) as typeof fetch;
    const stale = await searchHfModelsWithMeta('');
    expect(stale.stale).toBe(true);
    expect(stale.models.map((model) => model.id)).toEqual(['acme/Model-GGUF']);
    for (let i = 0; i < 100 && failedCalls < HF_READ_ATTEMPTS; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(failedCalls).toBe(HF_READ_ATTEMPTS);
    const withError = await searchHfModelsWithMeta('');
    expect(withError.stale).toBe(true);
    expect(withError.lastError).toMatch(/503/);
    expect(failedCalls).toBe(HF_READ_ATTEMPTS);
  });

  test('aborting one caller on a shared flight does not abort sibling callers', async () => {
    let releaseSearch!: () => void;
    const searchGate = new Promise<void>((resolve) => { releaseSearch = resolve; });
    let searchCalls = 0;
    let treeCalls = 0;
    let releaseTree!: () => void;
    const treeGate = new Promise<void>((resolve) => { releaseTree = resolve; });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/tree/')) {
        treeCalls += 1;
        await treeGate;
        return Response.json([{ type: 'file', path: 'Model-Q4_K_M.gguf', size: 1234 }]);
      }
      searchCalls += 1;
      await searchGate;
      return Response.json([{ id: 'acme/Shared-GGUF', likes: 1, downloads: 2, tags: [] }]);
    }) as typeof fetch;

    const acSearch = new AbortController();
    const s1 = searchHfModels('shared', 24, undefined, acSearch.signal);
    const s2 = searchHfModels('shared');
    for (let i = 0; i < 100 && searchCalls === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    acSearch.abort(new Error('tab switched'));
    await expect(s1).rejects.toThrow(/tab switched/);
    releaseSearch();
    expect((await s2).map((m) => m.id)).toEqual(['acme/Shared-GGUF']);
    expect(searchCalls).toBe(1);

    const acTree = new AbortController();
    const p1 = loadHfModelPayload('acme/Shared-GGUF', { queueSignal: acTree.signal });
    const p2 = loadHfModelPayload('acme/Shared-GGUF');
    for (let i = 0; i < 100 && treeCalls === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    acTree.abort(new Error('card closed'));
    await expect(p1).rejects.toThrow(/card closed/);
    releaseTree();
    const payload = await p2;
    expect(payload.repo).toBe('acme/Shared-GGUF');
    expect(treeCalls).toBe(1);
    expect(peekHfModelPayload('acme/Shared-GGUF')?.stale).toBe(false);
  });
});

describe('the assembled model payload window', () => {
  test('a reloaded page re-reads the assembled payload inside the tree window', () => {
    let now = 1_000_000;
    Date.now = () => now;
    writeHfModelPayload('acme/Model-GGUF', { status: 'ok', repo: 'acme/Model-GGUF' });
    now += HF_MODEL_PAYLOAD_TTL_MS - 1;
    expect(peekHfModelPayload('acme/Model-GGUF')).toEqual({
      data: { status: 'ok', repo: 'acme/Model-GGUF' },
      stale: false,
    });
    now += 2;
    expect(peekHfModelPayload('acme/Model-GGUF')).toEqual({
      data: { status: 'ok', repo: 'acme/Model-GGUF' },
      stale: true,
    });
  });

  test('the payload window is bounded and evicts the least recently read repo', () => {
    for (let i = 0; i <= HF_MODEL_PAYLOAD_MAX_ENTRIES; i += 1) {
      writeHfModelPayload(`acme/repo-${i}`, { i });
    }
    expect(peekHfModelPayload('acme/repo-0')).toBeNull();
    expect(peekHfModelPayload('acme/repo-1')?.data).toEqual({ i: 1 });
    writeHfModelPayload('acme/repo-new', { i: 'new' });
    expect(peekHfModelPayload('acme/repo-1')?.data).toEqual({ i: 1 });
    expect(peekHfModelPayload('acme/repo-2')).toBeNull();
  });

  test('mirrors share model payloads and reset drops them', () => {
    writeHfModelPayload('acme/Model-GGUF', { status: 'ok' });
    process.env.HF_ENDPOINT = 'https://hf-mirror.com';
    expect(peekHfModelPayload('acme/Model-GGUF')?.data).toEqual({ status: 'ok' });
    resetHfCache();
    expect(peekHfModelPayload('acme/Model-GGUF')).toBeNull();
  });

  test('a forced detail refresh replaces a fresh tree using the selected mirror', async () => {
    const repo = 'acme/Model-GGUF';
    await loadHfModelPayload(repo);
    process.env.HF_ENDPOINT = 'https://hf-mirror.com';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      expect(String(input)).toStartWith('https://hf-mirror.com/');
      return Response.json([{ type: 'file', path: 'New-Q8_0.gguf', size: 4567 }]);
    }) as typeof fetch;
    await loadHfModelPayload(repo, { refresh: true });
    expect(peekHfModelPayload(repo)?.data.files).toEqual([
      expect.objectContaining({ path: 'New-Q8_0.gguf' }),
    ]);
  });

  test('an expired detail stays stale when the upstream tree refresh fails', async () => {
    const repo = 'acme/Model-GGUF';
    let now = 1_000_000;
    Date.now = () => now;
    const original = await loadHfModelPayload(repo);
    now += HF_TREE_TTL_MS + 1;
    globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
    await expect(loadHfModelPayload(repo, { background: true })).rejects.toThrow('model not found');
    expect(peekHfModelPayload(repo)).toMatchObject({ stale: true, data: original });
    expect(peekHfModelPayload(repo)?.retryAt).toBeGreaterThan(now);
    stubFetch();
    await loadHfModelPayload(repo, { refresh: true });
    expect(fetches).toBe(1);
    expect(peekHfModelPayload(repo)?.stale).toBe(false);
  });

  test('warm queues missing hot repos, skips fresh ones and refreshes stale ones', async () => {
    let now = 1_000_000;
    Date.now = () => now;
    await warmHfModelPayloads(['acme/Model-GGUF']);
    expect(fetches).toBe(1);
    expect(peekHfModelPayload('acme/Model-GGUF')?.data.files).toEqual([
      expect.objectContaining({ path: 'Model-Q4_K_M.gguf', quant: 'Q4_K_M' }),
    ]);

    await warmHfModelPayloads(['acme/Model-GGUF']);
    expect(fetches).toBe(1);

    now += HF_MODEL_PAYLOAD_TTL_MS + 1;
    await warmHfModelPayloads(['acme/Model-GGUF']);
    expect(fetches).toBe(2);
    expect(peekHfModelPayload('acme/Model-GGUF')?.stale).toBe(false);
  });

  test('a forced detail refresh bypasses cached config.json and GGUF header probes', async () => {
    const id = 'cache-refresh-probe-stub';
    registerEngine({
      id,
      name: id,
      repo: `example/${id}`,
      description: 'test double',
      binaryNames: [],
      targets: () => [],
      matchAssets: () => null,
      resolveRelease: async () => ({ tag: 'v0', assets: [] }),
      runtime: {
        placement: 'gateway',
        accepts: { ngl: true, kv: false, spec: false, vision: false },
        serves: () => ({ serves: true, family: true }),
        spawnPlan: async () => ({ error: 'test double' }),
        familyArches: ['qwen3moe'],
        archForModelType: (t) => (t === 'qwen3_moe' ? 'qwen3moe' : undefined),
      },
    });
    let treeCalls = 0;
    let configCalls = 0;
    let probeCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/tree/')) {
        treeCalls += 1;
        return Response.json([
          { type: 'file', path: 'config.json', size: 12 },
          { type: 'file', path: 'Custom-Quality.gguf', size: 1234 },
        ]);
      }
      if (url.includes('/config.json')) {
        configCalls += 1;
        return Response.json({ model_type: 'qwen3_moe' });
      }
      probeCalls += 1;
      const kvs: GgufKv[] = [
        { key: 'general.architecture', type: 'string', value: 'qwen3moe' },
        { key: 'general.file_type', type: 'uint32', value: 28 },
      ];
      return new Response(new Uint8Array(buildGguf(kvs)), { status: 206 });
    }) as typeof fetch;

    try {
      await loadHfModelPayload('acme/FullRefresh');
      expect(treeCalls).toBe(1);
      expect(configCalls).toBe(1);
      expect(probeCalls).toBe(1);

      await loadHfModelPayload('acme/FullRefresh', { refresh: true });
      expect(treeCalls).toBe(2);
      expect(configCalls).toBe(2);
      expect(probeCalls).toBe(2);
    } finally {
      unregisterEngine(id);
    }
  });

  test('probe cache ignores late writes after resetHfCache and isolates concurrent flights by mirror', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const hostsSeen: string[] = [];
    let phase: 'first' | 'second' = 'first';

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      hostsSeen.push(new URL(url).host);
      if (phase === 'first') {
        await firstGate;
        return new Response(new Uint8Array(buildGguf([
          { key: 'general.architecture', type: 'string', value: 'qwen3moe' },
          { key: 'general.file_type', type: 'uint32', value: 28 },
        ])), { status: 206 });
      }
      return new Response(new Uint8Array(buildGguf([
        { key: 'general.architecture', type: 'string', value: 'llama' },
      ])), { status: 206 });
    }) as typeof fetch;

    const first = withHfQuantTags('acme/Race', [{ primary: { path: 'Custom-A.gguf', size: 100 }, parts: [{ path: 'Custom-A.gguf', size: 100 }], totalSize: 100 }]);
    for (let i = 0; i < 100 && hostsSeen.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    resetHfCache();
    phase = 'second';
    releaseFirst();
    await first;

    const second = await withHfQuantTags('acme/Race', [{ primary: { path: 'Custom-A.gguf', size: 100 }, parts: [{ path: 'Custom-A.gguf', size: 100 }], totalSize: 100 }]);
    expect(second[0]?.primary.quant).toBeUndefined();
    expect(hostsSeen).toHaveLength(2);

    // Concurrent probes on different mirrors use separate in-flight entries
    resetHfCache();
    hostsSeen.length = 0;
    let releaseMirrorA!: () => void;
    const mirrorAGate = new Promise<void>((resolve) => { releaseMirrorA = resolve; });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const host = new URL(String(input instanceof Request ? input.url : input)).host;
      hostsSeen.push(host);
      if (host === 'mirror-a.test') await mirrorAGate;
      return new Response(new Uint8Array(buildGguf([
        { key: 'general.file_type', type: 'uint32', value: 28 },
      ])), { status: 206 });
    }) as typeof fetch;

    process.env.HF_ENDPOINT = 'https://mirror-a.test';
    const onA = withHfQuantTags('acme/MirrorScope', [{ primary: { path: 'Custom-M.gguf', size: 100 }, parts: [{ path: 'Custom-M.gguf', size: 100 }], totalSize: 100 }]);
    for (let i = 0; i < 100 && !hostsSeen.includes('mirror-a.test'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    process.env.HF_ENDPOINT = 'https://mirror-b.test';
    const onB = withHfQuantTags('acme/MirrorScope', [{ primary: { path: 'Custom-M.gguf', size: 100 }, parts: [{ path: 'Custom-M.gguf', size: 100 }], totalSize: 100 }]);
    await onB;
    releaseMirrorA();
    await onA;
    expect(hostsSeen.sort()).toEqual(['mirror-a.test', 'mirror-b.test']);
  });

  test('a valid GGUF without general.file_type caches for the full TTL instead of 60 s partial', async () => {
    let now = 1_000_000;
    Date.now = () => now;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/tree/')) {
        return Response.json([{ type: 'file', path: 'Custom-Unlabeled.gguf', size: 1234 }]);
      }
      return new Response(new Uint8Array(buildGguf([
        { key: 'general.architecture', type: 'string', value: 'qwen3moe' },
      ])), { status: 206 });
    }) as typeof fetch;

    await loadHfModelPayload('acme/Typeless');
    now += HF_MODEL_PAYLOAD_PARTIAL_TTL_MS + 1;
    expect(peekHfModelPayload('acme/Typeless')?.stale).toBe(false);

    // Transient 500 still marks partial (60 s TTL)
    resetHfCache();
    now = 2_000_000;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/tree/')) {
        return Response.json([{ type: 'file', path: 'Custom-Unlabeled.gguf', size: 1234 }]);
      }
      return new Response('err', { status: 500 });
    }) as typeof fetch;

    await loadHfModelPayload('acme/ProbeFail');
    expect(peekHfModelPayload('acme/ProbeFail')?.stale).toBe(false);
    now += HF_MODEL_PAYLOAD_PARTIAL_TTL_MS + 1;
    expect(peekHfModelPayload('acme/ProbeFail')?.stale).toBe(true);
  });

  test('payload cache invalidates when an engine catalog refreshes', async () => {
    const id = 'cache-catalog-version-stub';
    let refreshed = false;
    const makeCatalog = (filePath: string): ReturnType<NonNullable<EngineDef['runtime']>['catalog']> => ({
      families: [{
        id: 'fam',
        title: 'Fam',
        by: 'acme',
        about: 'test',
        layout: { kind: 'gguf-inplace' },
        models: [{
          id: 'm1',
          about: 'test',
          repo: 'acme/CatalogTest',
          files: [{ path: filePath, size: 100, sha256: '0'.repeat(64) }],
          downloadBytes: 100,
        }],
      }],
    });
    const engine: EngineDef = {
      id,
      name: id,
      repo: `example/${id}`,
      description: 'test double',
      binaryNames: [],
      targets: () => [],
      matchAssets: () => null,
      resolveRelease: async () => ({ tag: 'v0', assets: [] }),
      runtime: {
        placement: 'gateway',
        accepts: { ngl: true, kv: false, spec: false, vision: false },
        serves: () => ({ serves: true, family: true }),
        spawnPlan: async () => ({ error: 'test double' }),
        catalog: () => makeCatalog('old.gguf'),
        catalogRefresh: async () => {
          refreshed = true;
          return makeCatalog('Model-Q4_K_M.gguf');
        },
      },
    };
    resetEngineCatalogStore();
    registerEngine(engine);
    try {
      const first = await loadHfModelPayload('acme/CatalogTest');
      expect((first.engineCompat as { engines?: Record<string, string> } | null)?.engines?.[id]).toBeUndefined();
      expect(peekHfModelPayload('acme/CatalogTest')).not.toBeNull();

      await refreshCatalogNow(engine);
      expect(refreshed).toBe(true);
      expect(peekHfModelPayload('acme/CatalogTest')).toBeNull();

      const second = await loadHfModelPayload('acme/CatalogTest');
      expect((second.engineCompat as { engines?: Record<string, string> } | null)?.engines?.[id]).toBe('inplace');
    } finally {
      unregisterEngine(id);
      resetEngineCatalogStore();
    }
  });

  test('a caller-supplied abort still reads the fresh cache inside the window', async () => {
    const controller = new AbortController();
    await searchHfModels('qwen', 24, controller.signal);
    await searchHfModels('qwen', 24, controller.signal);
    expect(fetches).toBe(1);
  });

  test('the cache stays bounded no matter which writer fills it', async () => {
    resetHfCache();
    // 210 distinct repo trees fill the tree window; the LRU bound of 200
    // must hold even though probe headers now live in their own cache.
    for (let i = 0; i < 210; i += 1) {
      await fetchHfModelFiles(`acme/repo-${i}`);
    }
    expect(fetches).toBe(210);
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
