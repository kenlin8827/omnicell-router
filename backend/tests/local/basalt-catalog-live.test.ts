/**
 * The Basalt market is anchored on the vendor's Hub owner (`jesdga/*`): the
 * committed table supplies copy and an offline fallback, but what the console
 * OFFERS is whatever the owner publishes today. A test that pinned the table
 * would pass while a new vendor upload stayed invisible, which is the defect
 * this design exists to remove.
 */
import '../helpers/sandbox-home.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { basaltLiveCatalog, BASALT_CATALOG } from '../../src/local/basalt/index.js';
import { fetchHfRepoInfo, listHfOrgModels, resetHfCache } from '../../src/local/hf.js';

const realFetch = globalThis.fetch;

/** Two packs under one curated repo, one pack under a repo the table has never
 *  heard of, plus a repo with no `.basalt` file at all. */
const ORG = [
  { id: 'jesdga/Qwen3.8-Flash-Next-Basalt', lastModified: '2026-12-01T00:00:00.000Z' },
  { id: 'jesdga/New-Model-Basalt', lastModified: '2026-12-06T00:00:00.000Z' },
  { id: 'jesdga/Not-A-Pack', lastModified: '2026-12-05T00:00:00.000Z' },
];

const SHA = (n: number) => String(n).repeat(64).slice(0, 64);

const REPOS: Record<string, { sha: string; siblings: unknown[]; cardData?: unknown; tags?: string[] }> = {
  'jesdga/Qwen3.8-Flash-Next-Basalt': {
    sha: 'a'.repeat(40),
    siblings: [
      { rfilename: 'Qwen3.8-FN-UD-Q4_K_XL.basalt', size: 500, lfs: { size: 500, sha256: SHA(1) } },
      { rfilename: 'Qwen3.8-FN-UD-IQ1_S.basalt', size: 100, lfs: { size: 100, sha256: SHA(2) } },
      { rfilename: 'README.md', size: 20 },
    ],
    cardData: { license: 'apache-2.0' },
  },
  'jesdga/New-Model-Basalt': {
    sha: 'b'.repeat(40),
    siblings: [
      { rfilename: 'packs/New-Model-NVFP4.basalt', size: 900, lfs: { size: 900, sha256: SHA(3) } },
      // No LFS digest: the bytes cannot be verified, so the file must not
      // become a downloadable row.
      { rfilename: 'New-Model-APPLE.basalt', size: 400 },
    ],
    tags: ['license:mit'],
  },
  'jesdga/Not-A-Pack': {
    sha: 'c'.repeat(40),
    siblings: [{ rfilename: 'model.safetensors', size: 10 }],
  },
};

function stubHub(): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('author=jesdga')) {
      return new Response(JSON.stringify(ORG), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const repo = url.slice(url.indexOf('/api/models/') + '/api/models/'.length).split('?')[0]!;
    const row = REPOS[repo];
    if (!row) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(row), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

beforeEach(() => {
  resetHfCache();
  stubHub();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  resetHfCache();
});

describe('Hub owner reads', () => {
  test('lists an owner without the GGUF filter and answers one read per repo', async () => {
    const models = await listHfOrgModels('jesdga');
    expect(models.map((m) => m.id)).toEqual(ORG.map((row) => row.id));

    const info = await fetchHfRepoInfo('jesdga/Qwen3.8-Flash-Next-Basalt');
    expect(info.sha).toBe('a'.repeat(40));
    expect(info.license).toBe('apache-2.0');
    expect(info.files.find((f) => f.path.endsWith('.basalt'))?.sha256).toBe(SHA(1));
  });

  test('reads the license out of the tag spelling too', async () => {
    const info = await fetchHfRepoInfo('jesdga/New-Model-Basalt');
    expect(info.license).toBe('mit');
  });

  test('a custom license keeps the vendor name, not the "other" slug', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          sha: 'a'.repeat(40),
          siblings: [],
          cardData: { license: 'other', license_name: 'qwen-community-1.0' },
          tags: ['license:other'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    resetHfCache();
    const info = await fetchHfRepoInfo('jesdga/Qwen-Basalt');
    expect(info.license).toBe('qwen-community-1.0');
  });
});

describe('basalt live catalog', () => {
  test('turns the owner listing into the market table', async () => {
    const catalog = await basaltLiveCatalog();
    expect(catalog.version?.startsWith('jesdga/')).toBe(true);
    // The curated family leads, the owner's newer upload follows; the curated
    // families the listing says nothing about are retained after them.
    expect(catalog.families.slice(0, 2).map((f) => f.id)).toEqual(['qwen3.8-flash-next', 'new-model']);
    expect(catalog.families.length).toBe(BASALT_CATALOG.families.length + 1);

    const curated = catalog.families[0]!;
    // The committed table owns the copy, the Hub owns the sizes.
    expect(curated.title).toBe('Qwen3.8-Flash-Next');
    expect(curated.license).toBe('apache-2.0');
    expect(curated.layout.kind).toBe('ready-pack');
    expect(curated.models.map((m) => m.id)).toEqual(['Qwen3.8-FN-UD-Q4_K_XL', 'Qwen3.8-FN-UD-IQ1_S']);

    const size = curated.models[0]!;
    expect(size.revision).toBe('a'.repeat(40));
    expect(size.anchor).toBe('Qwen3.8-FN-UD-Q4_K_XL.basalt');
    expect(size.downloadBytes).toBe(500);
    expect(size.files[0]?.sha256).toBe(SHA(1));
    expect(size.requires).toEqual(['nvidia', 'nvidia-blackwell']);
  });

  test('a repo the committed table never heard of is still a family', async () => {
    const catalog = await basaltLiveCatalog();
    const fresh = catalog.families[1]!;
    expect(fresh.title).toBe('New-Model');
    expect(fresh.by).toBe('New');
    expect(fresh.about).toContain('jesdga');
    // The digest-less file is not offered: an unverifiable download is not a row.
    expect(fresh.models.map((m) => m.id)).toEqual(['New-Model-NVFP4']);
    expect(fresh.models[0]?.anchor).toBe('packs/New-Model-NVFP4.basalt');
  });

  test('a repo with no .basalt file contributes nothing', async () => {
    const catalog = await basaltLiveCatalog();
    expect(catalog.families.some((f) => /not-a-pack/i.test(f.id))).toBe(false);
  });

  test('an unreachable Hub falls back to the committed table', async () => {
    globalThis.fetch = (async () => new Response('down', { status: 500 })) as typeof fetch;
    resetHfCache();
    const catalog = await basaltLiveCatalog();
    expect(catalog.version).toBe(BASALT_CATALOG.version);
    expect(catalog.families.length).toBe(BASALT_CATALOG.families.length);
  });

  test('a caller abort stops the read instead of holding the tab', async () => {
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError')));
    })) as typeof fetch;
    resetHfCache();
    const controller = new AbortController();
    const started = Date.now();
    const pending = basaltLiveCatalog(controller.signal);
    setTimeout(() => controller.abort(new Error('operator left the page')), 10);
    const catalog = await pending;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(catalog.version).toBe(BASALT_CATALOG.version);
  });

  test('one repo failing does not cost the others', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('author=jesdga')) {
        return new Response(JSON.stringify(ORG), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('New-Model')) return new Response('boom', { status: 500 });
      const repo = url.slice(url.indexOf('/api/models/') + '/api/models/'.length).split('?')[0]!;
      return new Response(JSON.stringify(REPOS[repo]), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    resetHfCache();
    const catalog = await basaltLiveCatalog();
    const ids = catalog.families.map((f) => f.id);
    expect(ids).toContain('qwen3.8-flash-next');
    // The one repo that failed is neither a live family nor a curated one.
    expect(ids).not.toContain('new-model');
  });

  test('a card with no pack is the vendor removing that family', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('author=jesdga')) {
        return new Response(
          JSON.stringify([{ id: 'jesdga/Qwen3.8-Flash-Next-Basalt', lastModified: '2026-12-01T00:00:00.000Z' }]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ sha: 'f'.repeat(40), siblings: [{ rfilename: 'README.md', size: 10 }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    resetHfCache();
    const catalog = await basaltLiveCatalog();
    expect(catalog.families.some((f) => f.id === 'qwen3.8-flash-next')).toBe(false);
  });

  test('a curated repo the Hub failed to read keeps its committed rows', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('author=jesdga')) {
        return new Response(
          JSON.stringify([{ id: 'jesdga/Qwen3.8-Flash-Next-Basalt', lastModified: '2026-12-01T00:00:00.000Z' }]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('boom', { status: 500 });
    }) as typeof fetch;
    resetHfCache();
    const catalog = await basaltLiveCatalog();
    const qwen = catalog.families.find((f) => f.id === 'qwen3.8-flash-next');
    // The committed sizes, because the Hub answered nothing about this repo.
    expect(qwen?.models.length).toBe(BASALT_CATALOG.families[0]?.models.length);
    // Curated families the owner's listing says nothing about are retained: the
    // listing cannot report a deletion, and one of them is published from a
    // different account (`florian862-art/…`).
    expect(catalog.families.length).toBe(BASALT_CATALOG.families.length);
  });
});
