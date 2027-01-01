import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildRuleSetCatalogFromTrees,
  getRuleSetCatalogSwr,
  refreshRuleSetCatalog,
  resetRuleSetCatalogStateForTests,
  setRuleSetCatalogFetchForTests,
} from '../../src/egress-proxy/mihomo-ruleset-catalog.js';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-ruleset-catalog-'));
}

function treeResponse(paths: Array<{ path: string; size: number }>): Response {
  return new Response(JSON.stringify({
    truncated: false,
    tree: paths.map((entry) => ({ path: entry.path, type: 'blob', size: entry.size })),
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  setRuleSetCatalogFetchForTests(undefined);
  resetRuleSetCatalogStateForTests();
});

describe('mihomo SWR rule-set catalog', () => {
  test('merges built-in featured items, normalizes special stems and sorts deterministically', () => {
    const items = buildRuleSetCatalogFromTrees(
      [
        { path: 'anthropic.mrs', type: 'blob', size: 356 },
        { path: 'apple@cn.mrs', type: 'blob', size: 1200 },
        { path: 'netflix.mrs', type: 'blob', size: 420 },
        { path: 'README.md', type: 'blob', size: 10 },
        { path: 'nested/ignore.mrs', type: 'blob', size: 10 },
      ],
      [
        { path: 'cn.mrs', type: 'blob', size: 50000 },
        { path: 'jp.mrs', type: 'blob', size: 20000 },
      ],
    );
    const anthropic = items.find((item) => item.id === 'geosite-anthropic');
    expect(anthropic).toMatchObject({ name: 'Anthropic', featured: true, size: 356, behavior: 'domain', format: 'mrs' });
    const appleCn = items.find((item) => item.id === 'geosite-apple-at-cn');
    expect(appleCn).toMatchObject({ name: 'apple@cn', behavior: 'domain', format: 'mrs', size: 1200 });
    const jp = items.find((item) => item.id === 'geoip-jp');
    expect(jp).toMatchObject({ name: 'JP IPs', behavior: 'ipcidr', format: 'mrs', size: 20000 });
    expect(items.some((item) => item.id.includes('README'))).toBe(false);
    expect(items.some((item) => item.id.includes('ignore'))).toBe(false);
  });

  test('returns built-in fallback immediately, revalidates to disk cache, and keeps cache on failure', async () => {
    const dir = tmpDir();
    try {
      setRuleSetCatalogFetchForTests((async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/geosite')) return treeResponse([{ path: 'anthropic.mrs', size: 356 }, { path: 'netflix.mrs', size: 512 }]);
        if (url.endsWith('/geoip')) return treeResponse([{ path: 'cn.mrs', size: 4096 }, { path: 'jp.mrs', size: 2048 }]);
        return new Response('not found', { status: 404 });
      }) as typeof fetch);

      // First SWR read returns builtin immediately while triggering background refresh.
      const initial = getRuleSetCatalogSwr(dir);
      expect(initial.catalogMeta.source).toBe('builtin');
      expect(initial.catalogMeta.refreshing).toBe(true);

      // Explicit refresh awaits the in-flight/fetch work and persists cache.
      const refreshed = await refreshRuleSetCatalog(dir);
      expect(refreshed.ok).toBe(true);
      expect(refreshed.catalogMeta.source).toBe('cache');
      expect(refreshed.catalogMeta.stale).toBe(false);
      expect(refreshed.catalog.some((item) => item.id === 'geosite-netflix')).toBe(true);
      expect(fs.existsSync(path.join(dir, 'ruleset-catalog.json'))).toBe(true);

      // Subsequent read serves fresh disk cache with no background refresh.
      const warm = getRuleSetCatalogSwr(dir);
      expect(warm.catalogMeta.source).toBe('cache');
      expect(warm.catalogMeta.stale).toBe(false);
      expect(warm.catalogMeta.refreshing).toBe(false);

      // Failed refresh keeps the existing disk cache intact.
      setRuleSetCatalogFetchForTests((async () => new Response('boom', { status: 502 })) as typeof fetch);
      const failed = await refreshRuleSetCatalog(dir);
      expect(failed.ok).toBe(false);
      expect(failed.catalogMeta.source).toBe('cache');
      expect(failed.catalog.some((item) => item.id === 'geosite-netflix')).toBe(true);
      expect(failed.error).toBeTruthy();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('persists ETags, renews cache on 304 Not Modified, and reports 403 rate limits', async () => {
    const dir = tmpDir();
    try {
      const seenIfNoneMatch: Array<string | null> = [];
      setRuleSetCatalogFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        seenIfNoneMatch.push(headers.get('if-none-match'));
        if (url.endsWith('/geosite')) {
          return new Response(JSON.stringify({
            truncated: false,
            tree: [{ path: 'anthropic.mrs', type: 'blob', size: 356 }, { path: 'openai.mrs', type: 'blob', size: 512 }],
          }), { status: 200, headers: { 'content-type': 'application/json', etag: '"gs-v1"' } });
        }
        return new Response(JSON.stringify({
          truncated: false,
          tree: [{ path: 'cn.mrs', type: 'blob', size: 4096 }],
        }), { status: 200, headers: { 'content-type': 'application/json', etag: '"gi-v1"' } });
      }) as typeof fetch);

      const first = await refreshRuleSetCatalog(dir);
      expect(first.ok).toBe(true);
      expect(seenIfNoneMatch).toEqual([null, null]);

      const disk = JSON.parse(fs.readFileSync(path.join(dir, 'ruleset-catalog.json'), 'utf8'));
      expect(disk.etags).toEqual({ geosite: '"gs-v1"', geoip: '"gi-v1"' });

      // Next refresh sends stored ETags and accepts 304 without losing cached items.
      const conditionalHeaders: Array<string | null> = [];
      setRuleSetCatalogFetchForTests((async (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        conditionalHeaders.push(headers.get('if-none-match'));
        return new Response(null, { status: 304 });
      }) as typeof fetch);

      const renewed = await refreshRuleSetCatalog(dir);
      expect(renewed.ok).toBe(true);
      expect(conditionalHeaders.sort()).toEqual(['"gi-v1"', '"gs-v1"']);
      expect(renewed.catalog.some((item) => item.id === 'geosite-openai')).toBe(true);

      // 403 rate-limit response surfaces a clear error and preserves cache.
      setRuleSetCatalogFetchForTests((async () => new Response('API rate limit exceeded', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0' },
      })) as typeof fetch);
      const limited = await refreshRuleSetCatalog(dir);
      expect(limited.ok).toBe(false);
      expect(limited.error).toContain('rate limit');
      expect(limited.catalog.some((item) => item.id === 'geosite-openai')).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
