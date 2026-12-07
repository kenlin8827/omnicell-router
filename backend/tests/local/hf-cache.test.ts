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
  fetchHfRepoInfo,
  HF_SEARCH_TTL_MS,
  HF_TREE_TTL_MS,
  listHfOrgModels,
  resetHfCache,
  searchHfModels,
} from '../../src/local/hf.js';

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
});

describe('an owner listing and a repo card', () => {
  test('an owner read asks by author and does NOT filter to GGUF', async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    await listHfOrgModels('jesdga');
    expect(urls[0]).toContain('author=jesdga');
    // A `.basalt` pack is not a GGUF, so the shared search default would hide
    // every Basalt row this read exists to find.
    expect(urls[0]).not.toContain('filter=gguf');
  });

  test('a repo card yields digested pack files and a license', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          sha: 'd'.repeat(40),
          siblings: [
            { rfilename: 'Model-Q4.basalt', lfs: { size: 700, oid: 'e'.repeat(64) } },
            { rfilename: 'README.md', size: 12 },
          ],
          cardData: { license: 'apache-2.0' },
          downloads: 3,
          likes: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    const info = await fetchHfRepoInfo('jesdga/Model-Basalt');
    expect(info.sha).toBe('d'.repeat(40));
    expect(info.license).toBe('apache-2.0');
    expect(info.files.map((f) => f.path)).toEqual(['Model-Q4.basalt', 'README.md']);
    expect(info.files[0]).toMatchObject({ size: 700, sha256: 'e'.repeat(64) });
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
