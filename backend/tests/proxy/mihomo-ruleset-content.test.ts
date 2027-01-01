import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MIHOMO_RULESET_MAX_BYTES } from '../../src/config/defaults.js';
import type { MihomoRuleProvider } from '../../src/config/types.js';
import {
  decodeMrsRuleSet,
  evictExpiredRuleSetContentCacheForTests,
  MAX_DECODED_ENTRIES,
  parseRuleSetContent,
  previewMihomoCatalogRuleSetPage,
  readMihomoRuleSetPage,
  resetRuleSetContentCacheForTests,
  RuleSetContentError,
  setRuleSetPreviewFetchForTests,
} from '../../src/egress-proxy/mihomo-ruleset-content.js';
import { ruleSetFilePath } from '../../src/egress-proxy/mihomo-rulesets.js';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-ruleset-content-'));
}

function zstdCompress(raw: Buffer): Buffer {
  const bunRuntime = (globalThis as { Bun?: { zstdCompressSync?: (input: Uint8Array) => Uint8Array } }).Bun;
  if (!bunRuntime?.zstdCompressSync) throw new Error('Bun.zstdCompressSync required for synthetic MRS test');
  return Buffer.from(bunRuntime.zstdCompressSync(raw));
}

function buildIpCidrMrs(ranges: Array<[bigint, bigint]>, count = ranges.length): Buffer {
  const buf = Buffer.alloc(21 + 1 + 8 + ranges.length * 32);
  buf.write('MRS\x01', 0, 'ascii');
  buf[4] = 1; // ipcidr
  buf.writeBigInt64BE(BigInt(count), 5);
  buf.writeBigInt64BE(0n, 13);
  let pos = 21;
  buf[pos++] = 1; // version
  buf.writeBigInt64BE(BigInt(ranges.length), pos);
  pos += 8;
  for (const [from, to] of ranges) {
    buf.writeBigUInt64BE(from >> 64n, pos);
    buf.writeBigUInt64BE(from & 0xffffffffffffffffn, pos + 8);
    buf.writeBigUInt64BE(to >> 64n, pos + 16);
    buf.writeBigUInt64BE(to & 0xffffffffffffffffn, pos + 24);
    pos += 32;
  }
  return zstdCompress(buf);
}

/** Build a valid minimal v1 domain MRS binary from domain entries (using exact+`+.` leaves). */
function buildDomainMrs(domains: string[]): Buffer {
  // Reversed-byte trie
  interface TrieNode { children: Map<number, TrieNode>; isLeaf: boolean }
  const root: TrieNode = { children: new Map(), isLeaf: false };
  for (const d of domains) {
    const rev = Buffer.from(d, 'utf8').reverse();
    let cur = root;
    for (const byte of rev) {
      let next = cur.children.get(byte);
      if (!next) {
        next = { children: new Map(), isLeaf: false };
        cur.children.set(byte, next);
      }
      cur = next;
    }
    cur.isLeaf = true;
  }
  const nodes: TrieNode[] = [root];
  const labels: number[] = [];
  const labelBits: number[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    const keys = [...node.children.keys()].sort((a, b) => a - b);
    for (const k of keys) {
      labels.push(k);
      labelBits.push(0);
      nodes.push(node.children.get(k)!);
    }
    labelBits.push(1);
  }
  const packBits = (bits: number[]): bigint[] => {
    const words = new Array<bigint>(Math.ceil(bits.length / 64) || 1).fill(0n);
    for (let i = 0; i < bits.length; i += 1) {
      if (bits[i]) words[i >> 6] |= 1n << BigInt(i & 63);
    }
    return words;
  };
  const leavesWords = packBits(nodes.map((n) => (n.isLeaf ? 1 : 0)));
  const lbWords = packBits(labelBits);

  const totalLen = 21 + 1 + 8 + leavesWords.length * 8 + 8 + lbWords.length * 8 + 8 + labels.length;
  const buf = Buffer.alloc(totalLen);
  buf.write('MRS\x01', 0, 'ascii');
  buf[4] = 0; // domain
  buf.writeBigInt64BE(BigInt(domains.length), 5);
  buf.writeBigInt64BE(0n, 13);
  let pos = 21;
  buf[pos++] = 1; // version
  buf.writeBigInt64BE(BigInt(leavesWords.length), pos);
  pos += 8;
  for (const w of leavesWords) { buf.writeBigUInt64BE(w, pos); pos += 8; }
  buf.writeBigInt64BE(BigInt(lbWords.length), pos);
  pos += 8;
  for (const w of lbWords) { buf.writeBigUInt64BE(w, pos); pos += 8; }
  buf.writeBigInt64BE(BigInt(labels.length), pos);
  pos += 8;
  for (const b of labels) buf[pos++] = b;
  return zstdCompress(buf);
}

describe('mihomo offline rule-set content viewer', () => {
  test('decodes synthetic MRS domain and ipcidr binaries accurately', () => {
    const domMrs = buildDomainMrs(['example.com', 'anthropic.com', '+.anthropic.com', '+.sub.test', '*.foo.bar']);
    const dom = decodeMrsRuleSet(domMrs);
    expect(dom.behavior).toBe('domain');
    expect(dom.entries).toEqual(['*.foo.bar', '+.anthropic.com', '.sub.test', 'example.com']);

    const v4From = 0xffff01010100n;
    const v4To = 0xffff010101ffn;
    const v6From = 0x20010db8000000000000000000000000n;
    const v6To = 0x20010db8ffffffffffffffffffffffffn;
    const ip = decodeMrsRuleSet(buildIpCidrMrs([[v4From, v4To], [v6From, v6To]]));
    expect(ip.behavior).toBe('ipcidr');
    expect(ip.entries).toEqual(['1.1.1.0/24', '2001:db8::/32']);

    expect(() => decodeMrsRuleSet(zstdCompress(Buffer.from('not-an-mrs-file')))).toThrow('invalid MRS magic');
  });

  test('parses yaml and text rule-sets cleanly', () => {
    const yaml = parseRuleSetContent(Buffer.from('\uFEFFpayload:\n  - +.example.com\n  - "api.test"\n'), 'yaml');
    expect(yaml.entries).toEqual(['+.example.com', 'api.test']);

    const text = parseRuleSetContent(Buffer.from('\uFEFF# comment\n\n+.alpha.dev\nbeta.dev\n'), 'text');
    expect(text.entries).toEqual(['+.alpha.dev', 'beta.dev']);
  });

  test('refuses a text rule-set above the decoded-entry ceiling', () => {
    const text = 'a\n'.repeat(MAX_DECODED_ENTRIES + 1);
    expect(() => parseRuleSetContent(Buffer.from(text), 'text')).toThrow(/decoded rule-set exceeds/);
    // The yaml path shares the same per-entry ceiling (pushEntry).
    expect(parseRuleSetContent(Buffer.from('payload:\n  - a\n'), 'yaml').entries).toEqual(['a']);
  });

  test('searches, paginates, handles missing files, and invalidates LRU cache on rewrite', async () => {
    resetRuleSetContentCacheForTests();
    const dir = tmpDir();
    const provider: MihomoRuleProvider = {
      id: 'viewer-list',
      name: 'Viewer List',
      behavior: 'domain',
      format: 'text',
      url: 'https://example.com/list.txt',
      enabled: true,
    };
    try {
      await expect(readMihomoRuleSetPage(dir, provider)).rejects.toBeInstanceOf(RuleSetContentError);

      const filePath = ruleSetFilePath(dir, provider);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, 'alpha.com\nbeta.com\ngamma.org\nalpha.org\n');

      const page1 = await readMihomoRuleSetPage(dir, provider, { offset: 0, limit: 2 });
      expect(page1.total).toBe(4);
      expect(page1.filtered).toBe(4);
      expect(page1.entries).toEqual(['alpha.com', 'beta.com']);
      expect(page1.truncated).toBe(true);

      const filtered = await readMihomoRuleSetPage(dir, provider, { query: 'ALPHA' });
      expect(filtered.filtered).toBe(2);
      expect(filtered.entries).toEqual(['alpha.com', 'alpha.org']);
      expect(filtered.truncated).toBe(false);

      // Update file with a different size/mtime and confirm cache invalidation.
      fs.writeFileSync(filePath, 'delta.net\nepsilon.net\nzeta.net\n');
      const now = new Date(Date.now() + 2000);
      fs.utimesSync(filePath, now, now);
      const refreshed = await readMihomoRuleSetPage(dir, provider);
      expect(refreshed.total).toBe(3);
      expect(refreshed.entries).toEqual(['delta.net', 'epsilon.net', 'zeta.net']);

      // Idle TTL eviction releases cached entries after 5 minutes of inactivity.
      expect(evictExpiredRuleSetContentCacheForTests(Date.now() + 60_000)).toBe(1);
      expect(evictExpiredRuleSetContentCacheForTests(Date.now() + 6 * 60_000)).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('catalog preview keeps the oversize refusal instead of the generic fetch failure', async () => {
    resetRuleSetContentCacheForTests();
    const dir = tmpDir();
    const entry: MihomoRuleProvider = {
      id: 'oversize-demo',
      name: 'Oversize',
      behavior: 'domain',
      format: 'text',
      url: 'https://example.com/oversize.txt',
      enabled: true,
    };
    try {
      let fetchCalls = 0;
      setRuleSetPreviewFetchForTests((async () => {
        fetchCalls += 1;
        return new Response('x', { status: 200, headers: { 'content-length': String(MIHOMO_RULESET_MAX_BYTES + 1) } });
      }) as unknown as typeof fetch);
      await expect(previewMihomoCatalogRuleSetPage(dir, entry)).rejects.toMatchObject({
        code: 'ruleset-download-failed',
        message: expect.stringContaining('exceeds 32MB preview limit'),
      });
      expect(fetchCalls).toBe(1);
    } finally {
      setRuleSetPreviewFetchForTests(undefined);
      resetRuleSetContentCacheForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('decodes a large rule-set off the gateway thread so timers keep firing', async () => {
    resetRuleSetContentCacheForTests();
    const dir = tmpDir();
    const provider: MihomoRuleProvider = {
      id: 'big-list',
      name: 'Big',
      behavior: 'domain',
      format: 'text',
      url: 'https://example.com/big.txt',
      enabled: true,
    };
    try {
      const filePath = ruleSetFilePath(dir, provider);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const lines: string[] = [];
      for (let i = 0; i < 120_000; i += 1) lines.push(`n${i}.example.com`);
      fs.writeFileSync(filePath, `${lines.join('\n')}\n`);
      let ticked = false;
      const probe = setImmediate(() => { ticked = true; });
      const page = await readMihomoRuleSetPage(dir, provider, { limit: 1 });
      clearImmediate(probe);
      expect(page.total).toBe(120_000);
      expect(page.entries).toEqual(['n0.example.com']);
      // An off-thread decode leaves the event loop free, so the immediate probe
      // runs before the worker replies; a synchronous decode would clear it first.
      expect(ticked).toBe(true);
    } finally {
      resetRuleSetContentCacheForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('previews catalog entries local-first, caches remote fetches, and surfaces decode errors', async () => {
    resetRuleSetContentCacheForTests();
    const dir = tmpDir();
    const entry: MihomoRuleProvider = {
      id: 'geosite-demo',
      name: 'Demo',
      behavior: 'domain',
      format: 'mrs',
      url: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/demo.mrs',
      enabled: true,
    };
    const mrsBytes = buildDomainMrs(['demo.example', '+.demo.example', 'api.other.test']);
    try {
      let fetchCalls = 0;
      setRuleSetPreviewFetchForTests((async () => {
        fetchCalls += 1;
        return new Response(mrsBytes, { status: 200 });
      }) as unknown as typeof fetch);

      // First remote preview fetches once and caches decoded entries.
      const p1 = await previewMihomoCatalogRuleSetPage(dir, entry, { query: 'demo' });
      expect(fetchCalls).toBe(1);
      expect(p1.total).toBe(2);
      expect(p1.filtered).toBe(1);
      expect(p1.entries).toEqual(['+.demo.example']);

      // Subsequent search hits preview LRU cache with zero extra fetches.
      const p2 = await previewMihomoCatalogRuleSetPage(dir, entry, { query: 'other' });
      expect(fetchCalls).toBe(1);
      expect(p2.entries).toEqual(['api.other.test']);

      // When a local file exists, preview reads from disk without fetching.
      resetRuleSetContentCacheForTests();
      const localPath = ruleSetFilePath(dir, entry);
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, buildDomainMrs(['local.only']));
      const localPage = await previewMihomoCatalogRuleSetPage(dir, entry);
      expect(fetchCalls).toBe(1);
      expect(localPage.entries).toEqual(['local.only']);

      // A configured provider whose id differs only by case owns the local file
      // (`<providerId>.<ext>`), and the preview still reports the catalog id.
      fs.rmSync(localPath, { force: true });
      const shadow: MihomoRuleProvider = { ...entry, id: 'GeoSite-Demo', name: 'Shadow' };
      const shadowPath = ruleSetFilePath(dir, shadow);
      fs.writeFileSync(shadowPath, buildDomainMrs(['shadow.only']));
      const shadowPage = await previewMihomoCatalogRuleSetPage(dir, entry, { configuredProviders: [shadow] });
      expect(fetchCalls).toBe(1);
      expect(shadowPage).toMatchObject({ id: entry.id, entries: ['shadow.only'] });
      fs.rmSync(shadowPath, { force: true });

      // Invalid remote payload maps to ruleset-invalid-content.
      fs.rmSync(localPath, { force: true });
      resetRuleSetContentCacheForTests();
      setRuleSetPreviewFetchForTests((async () => new Response('<html>blocked</html>', { status: 200 })) as unknown as typeof fetch);
      await expect(previewMihomoCatalogRuleSetPage(dir, entry)).rejects.toMatchObject({
        code: 'ruleset-invalid-content',
      });
    } finally {
      setRuleSetPreviewFetchForTests(undefined);
      resetRuleSetContentCacheForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects malformed LOUDS domain tries instead of looping infinitely', () => {
    // nodeId 0 ends immediately (bit 0 = 1), nodeId 1 declares a child (bit 1 = 0 -> child = 1 === nodeId).
    const buf = Buffer.alloc(21 + 1 + 8 + 8 + 8 + 8 + 8 + 1);
    buf.write('MRS\x01', 0, 'ascii');
    buf[4] = 0; // domain
    buf.writeBigInt64BE(1n, 5);
    buf.writeBigInt64BE(0n, 13);
    let pos = 21;
    buf[pos++] = 1; // version
    buf.writeBigInt64BE(1n, pos); pos += 8; // leavesLen
    buf.writeBigUInt64BE(0b10n, pos); pos += 8; // node 1 marked as leaf
    buf.writeBigInt64BE(1n, pos); pos += 8; // labelBitmapLen
    buf.writeBigUInt64BE(0b101n, pos); pos += 8; // node 0: stop, node 1: child (self-loop), stop
    buf.writeBigInt64BE(1n, pos); pos += 8; // labelsLen
    buf[pos] = 0x61; // 'a'
    expect(() => decodeMrsRuleSet(zstdCompress(buf))).toThrow('corrupt .mrs domain trie');
  });

  test('coalesces concurrent remote previews and stops reading chunked bodies over 32MB', async () => {
    resetRuleSetContentCacheForTests();
    const dir = tmpDir();
    const entry: MihomoRuleProvider = {
      id: 'geosite-concurrent',
      name: 'Concurrent',
      behavior: 'domain',
      format: 'mrs',
      url: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/concurrent.mrs',
      enabled: true,
    };
    const mrsBytes = buildDomainMrs(['one.example', 'two.example']);
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
    try {
      let fetchCalls = 0;
      setRuleSetPreviewFetchForTests((async () => {
        fetchCalls += 1;
        await fetchGate;
        return new Response(mrsBytes, { status: 200 });
      }) as unknown as typeof fetch);

      const pendingA = previewMihomoCatalogRuleSetPage(dir, entry, { query: 'one' });
      const pendingB = previewMihomoCatalogRuleSetPage(dir, entry, { query: 'two' });
      releaseFetch();
      const [a, b] = await Promise.all([pendingA, pendingB]);
      expect(fetchCalls).toBe(1);
      expect(a.entries).toEqual(['one.example']);
      expect(b.entries).toEqual(['two.example']);

      // Stream exceeding 32MB with no Content-Length must abort early.
      resetRuleSetContentCacheForTests();
      let chunksEmitted = 0;
      const hugeStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksEmitted += 1;
          controller.enqueue(new Uint8Array(8 * 1024 * 1024));
        },
      });
      setRuleSetPreviewFetchForTests((async () => new Response(hugeStream, { status: 200 })) as unknown as typeof fetch);
      await expect(previewMihomoCatalogRuleSetPage(dir, entry)).rejects.toMatchObject({
        code: 'ruleset-download-failed',
      });
      // 5 chunks * 8MB = 40MB > 32MB ceiling; reader cancels immediately on crossing the limit.
      expect(chunksEmitted).toBeLessThanOrEqual(6);
    } finally {
      setRuleSetPreviewFetchForTests(undefined);
      resetRuleSetContentCacheForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('isolates preview inflight buckets by routeKey so a stalled route never blocks another route', async () => {
    resetRuleSetContentCacheForTests();
    const dir = tmpDir();
    const entry: MihomoRuleProvider = {
      id: 'geosite-route-split',
      name: 'Route Split',
      behavior: 'domain',
      format: 'mrs',
      url: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/route-split.mrs',
      enabled: true,
    };
    const mrsBytes = buildDomainMrs(['fast-route.example']);
    let releaseMachine!: () => void;
    const machineGate = new Promise<void>((resolve) => { releaseMachine = resolve; });
    try {
      const machinePromise = previewMihomoCatalogRuleSetPage(dir, entry, {
        routeKey: 'machine',
        fetchImpl: (async () => {
          await machineGate;
          return new Response('stalled', { status: 502 });
        }) as unknown as typeof fetch,
      });

      const nodePage = await previewMihomoCatalogRuleSetPage(dir, entry, {
        routeKey: 'node',
        fetchImpl: (async () => new Response(mrsBytes, { status: 200 })) as unknown as typeof fetch,
      });
      expect(nodePage.entries).toEqual(['fast-route.example']);

      releaseMachine();
      await expect(machinePromise).rejects.toMatchObject({ code: 'ruleset-download-failed' });
    } finally {
      releaseMachine();
      resetRuleSetContentCacheForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects corrupt LOUDS domain trie with unconnected edges', async () => {
    const dir = tmpDir();
    const entry: MihomoRuleProvider = {
      id: 'geosite-corrupt',
      name: 'Corrupt',
      behavior: 'domain',
      format: 'mrs',
      url: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/corrupt.mrs',
      enabled: true,
    };
    const bunRuntime = (globalThis as { Bun?: { zstdCompressSync?: (input: Uint8Array) => Uint8Array } }).Bun;
    // Build a domain MRS whose labelBitmap is all 1s (no edges connected) while labelsLen > 0.
    const raw = Buffer.alloc(21 + 1 + 8 + 8 + 8 + 8 + 8 + 2);
    raw.write('MRS\x01', 0, 'ascii');
    raw[4] = 0;
    raw.writeBigInt64BE(1n, 5);
    raw.writeBigInt64BE(0n, 13);
    let p = 21;
    raw[p++] = 1;
    raw.writeBigInt64BE(1n, p); p += 8;
    raw.writeBigUInt64BE(0b10n, p); p += 8;
    raw.writeBigInt64BE(1n, p); p += 8;
    raw.writeBigUInt64BE(0xffffffffffffffffn, p); p += 8;
    raw.writeBigInt64BE(2n, p); p += 8;
    raw.write('ab', p, 'ascii');
    const badMrs = Buffer.from(bunRuntime!.zstdCompressSync!(raw));
    try {
      await expect(previewMihomoCatalogRuleSetPage(dir, entry, {
        fetchImpl: (async () => new Response(badMrs, { status: 200 })) as unknown as typeof fetch,
      })).rejects.toMatchObject({ code: 'ruleset-invalid-content' });
    } finally {
      resetRuleSetContentCacheForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
