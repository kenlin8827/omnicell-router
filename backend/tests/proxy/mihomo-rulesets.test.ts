import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MihomoRuleProvider } from '../../src/config/types.js';
import {
  downloadMihomoRuleSet,
  downloadMihomoRuleSets,
  missingRuleSets,
  referencedRuleSetIds,
  removeMihomoRuleSetFile,
  ruleSetFilePath,
  ruleSetRelativePath,
  ruleSetReport,
} from '../../src/egress-proxy/mihomo-rulesets.js';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-mihomo-rulesets-'));
}

function zstdCompress(raw: Buffer): Buffer {
  const bunRuntime = (globalThis as { Bun?: { zstdCompressSync?: (input: Uint8Array) => Uint8Array } }).Bun;
  if (!bunRuntime?.zstdCompressSync) throw new Error('Bun.zstdCompressSync required for synthetic MRS test');
  return Buffer.from(bunRuntime.zstdCompressSync(raw));
}

function buildMinimalDomainMrs(domains: string[]): Buffer {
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
    for (const key of [...node.children.keys()].sort((a, b) => a - b)) {
      labels.push(key);
      labelBits.push(0);
      nodes.push(node.children.get(key)!);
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
  const buf = Buffer.alloc(21 + 1 + 8 + leavesWords.length * 8 + 8 + lbWords.length * 8 + 8 + labels.length);
  buf.write('MRS\x01', 0, 'ascii');
  buf[4] = 0;
  buf.writeBigInt64BE(BigInt(domains.length), 5);
  buf.writeBigInt64BE(0n, 13);
  let pos = 21;
  buf[pos++] = 1;
  buf.writeBigInt64BE(BigInt(leavesWords.length), pos); pos += 8;
  for (const w of leavesWords) { buf.writeBigUInt64BE(w, pos); pos += 8; }
  buf.writeBigInt64BE(BigInt(lbWords.length), pos); pos += 8;
  for (const w of lbWords) { buf.writeBigUInt64BE(w, pos); pos += 8; }
  buf.writeBigInt64BE(BigInt(labels.length), pos); pos += 8;
  for (const b of labels) buf[pos++] = b;
  return zstdCompress(buf);
}

describe('mihomo offline rule-sets', () => {
  const cnProvider: MihomoRuleProvider = {
    id: 'geosite-cn',
    name: 'CN Domains',
    behavior: 'domain',
    format: 'mrs',
    url: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/cn.mrs',
    enabled: true,
  };

  test('computes relative paths and tracks missing/disabled/downloaded providers', () => {
    const dir = tmpDir();
    try {
      expect(ruleSetRelativePath(cnProvider)).toBe('./rulesets/geosite-cn.mrs');
      expect(ruleSetRelativePath({ id: 'ads', format: 'text' })).toBe('./rulesets/ads.list');
      expect(ruleSetRelativePath({ id: 'corp', format: 'yaml' })).toBe('./rulesets/corp.yaml');

      const rules = [
        { type: 'RULE-SET' as const, payload: 'geosite-cn', target: 'DIRECT' },
        { type: 'RULE-SET' as const, payload: 'missing-id', target: 'PROXY' },
      ];
      expect(referencedRuleSetIds(rules)).toEqual(['geosite-cn', 'missing-id']);
      expect(missingRuleSets(dir, [cnProvider], rules)).toEqual(['geosite-cn', 'missing-id']);

      const filePath = ruleSetFilePath(dir, cnProvider);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, Buffer.from('mrs-bytes'));

      expect(missingRuleSets(dir, [cnProvider], rules)).toEqual(['missing-id']);
      expect(missingRuleSets(dir, [{ ...cnProvider, enabled: false }], rules)).toEqual(['geosite-cn', 'missing-id']);

      const report = ruleSetReport(dir, [cnProvider]);
      expect(report.present).toBe(true);
      expect(report.providers[0]).toMatchObject({ id: 'geosite-cn', exists: true, file: 'geosite-cn.mrs', stale: false });

      removeMihomoRuleSetFile(dir, cnProvider);
      expect(fs.existsSync(filePath)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('downloads atomically and keeps existing file when refresh fails', async () => {
    const dir = tmpDir();
    try {
      const validMrs = buildMinimalDomainMrs(['example.cn']);
      const okFetch = (async () => new Response(validMrs, { status: 200 })) as unknown as typeof fetch;
      const first = await downloadMihomoRuleSet(dir, cnProvider, { fetchImpl: okFetch });
      expect(first.ok).toBe(true);
      const dest = ruleSetFilePath(dir, cnProvider);
      expect(fs.readFileSync(dest).equals(validMrs)).toBe(true);

      const failFetch = (async () => new Response('boom', { status: 502 })) as unknown as typeof fetch;
      const second = await downloadMihomoRuleSet(dir, cnProvider, { fetchImpl: failFetch, refresh: true });
      expect(second.ok).toBe(false);
      expect(second.code).toBe('ruleset-download-failed');
      expect(second.failedId).toBe('geosite-cn');
      // Existing working copy must survive a failed refresh.
      expect(fs.readFileSync(dest).equals(validMrs)).toBe(true);

      // HTML error page (HTTP 200) must be rejected without replacing existing file.
      const htmlFetch = (async () => new Response('<!DOCTYPE html><html><body>blocked</body></html>', { status: 200 })) as unknown as typeof fetch;
      const htmlRes = await downloadMihomoRuleSet(dir, cnProvider, { fetchImpl: htmlFetch, refresh: true });
      expect(htmlRes.ok).toBe(false);
      expect(htmlRes.code).toBe('ruleset-invalid-content');
      expect(fs.readFileSync(dest).equals(validMrs)).toBe(true);

      // Plain-text error body and non-MRS zstd payload must both be rejected for .mrs.
      const textErrFetch = (async () => new Response('Access Denied', { status: 200 })) as unknown as typeof fetch;
      const textErrRes = await downloadMihomoRuleSet(dir, cnProvider, { fetchImpl: textErrFetch, refresh: true });
      expect(textErrRes.ok).toBe(false);
      expect(textErrRes.code).toBe('ruleset-invalid-content');
      expect(fs.readFileSync(dest).equals(validMrs)).toBe(true);

      const fakeZstdFetch = (async () => new Response(zstdCompress(Buffer.from('not-an-mrs')), { status: 200 })) as unknown as typeof fetch;
      const fakeZstdRes = await downloadMihomoRuleSet(dir, cnProvider, { fetchImpl: fakeZstdFetch, refresh: true });
      expect(fakeZstdRes.ok).toBe(false);
      expect(fakeZstdRes.code).toBe('ruleset-invalid-content');
      expect(fs.readFileSync(dest).equals(validMrs)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('validates YAML and text rule-set downloads before installing', async () => {
    const dir = tmpDir();
    const yamlProvider: MihomoRuleProvider = {
      id: 'corp-yaml',
      name: 'Corp YAML',
      behavior: 'domain',
      format: 'yaml',
      url: 'https://example.com/corp.yaml',
      enabled: true,
    };
    const textProvider: MihomoRuleProvider = {
      id: 'corp-text',
      name: 'Corp Text',
      behavior: 'domain',
      format: 'text',
      url: 'https://example.com/corp.list',
      enabled: true,
    };
    try {
      const badYaml = await downloadMihomoRuleSet(dir, yamlProvider, {
        fetchImpl: (async () => new Response('not_payload: true\n', { status: 200 })) as unknown as typeof fetch,
      });
      expect(badYaml.ok).toBe(false);
      expect(badYaml.code).toBe('ruleset-invalid-content');
      expect(fs.existsSync(ruleSetFilePath(dir, yamlProvider))).toBe(false);

      const goodYaml = await downloadMihomoRuleSet(dir, yamlProvider, {
        fetchImpl: (async () => new Response('payload:\n  - +.corp.internal\n', { status: 200 })) as unknown as typeof fetch,
      });
      expect(goodYaml.ok).toBe(true);

      const badText = await downloadMihomoRuleSet(dir, textProvider, {
        fetchImpl: (async () => new Response('# only comment\n   \n', { status: 200 })) as unknown as typeof fetch,
      });
      expect(badText.ok).toBe(false);
      expect(badText.code).toBe('ruleset-invalid-content');

      const goodText = await downloadMihomoRuleSet(dir, textProvider, {
        fetchImpl: (async () => new Response('+.corp.internal\n', { status: 200 })) as unknown as typeof fetch,
      });
      expect(goodText.ok).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('isolates failures in batch sync and defers old-format cleanup until new format succeeds', async () => {
    const dir = tmpDir();
    const broken: MihomoRuleProvider = {
      id: 'broken-set',
      name: 'Broken',
      behavior: 'domain',
      format: 'text',
      url: 'https://example.com/broken.list',
      enabled: true,
    };
    const healthy: MihomoRuleProvider = {
      id: 'healthy-set',
      name: 'Healthy',
      behavior: 'domain',
      format: 'text',
      url: 'https://example.com/healthy.list',
      enabled: true,
    };
    const switchingYaml: MihomoRuleProvider = {
      id: 'switch-set',
      name: 'Switch',
      behavior: 'domain',
      format: 'yaml',
      url: 'https://example.com/switch.yaml',
      enabled: true,
    };
    const switchingText: MihomoRuleProvider = {
      ...switchingYaml,
      format: 'text',
      url: 'https://example.com/switch.list',
    };
    try {
      const batch = await downloadMihomoRuleSets(dir, [broken, healthy], {
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('broken')) return new Response('down', { status: 503 });
          return new Response('+.healthy.example\n', { status: 200 });
        }) as unknown as typeof fetch,
      });
      expect(batch.ok).toBe(false);
      expect(batch.updatedIds).toEqual(['healthy-set']);
      expect(batch.failures?.map((f) => f.id)).toEqual(['broken-set']);
      expect(fs.existsSync(ruleSetFilePath(dir, healthy))).toBe(true);
      expect(fs.existsSync(ruleSetFilePath(dir, broken))).toBe(false);

      // Seed old YAML format file, fail downloading text format -> old YAML stays intact.
      const oldYamlPath = ruleSetFilePath(dir, switchingYaml);
      fs.writeFileSync(oldYamlPath, 'payload:\n  - +.old.example\n', 'utf8');
      const failedSwitch = await downloadMihomoRuleSet(dir, switchingText, {
        fetchImpl: (async () => new Response('offline', { status: 502 })) as unknown as typeof fetch,
      });
      expect(failedSwitch.ok).toBe(false);
      expect(fs.existsSync(oldYamlPath)).toBe(true);

      // Once the new format downloads cleanly, the old format file is removed.
      const okSwitch = await downloadMihomoRuleSet(dir, switchingText, {
        fetchImpl: (async () => new Response('+.new.example\n', { status: 200 })) as unknown as typeof fetch,
      });
      expect(okSwitch.ok).toBe(true);
      expect(fs.existsSync(oldYamlPath)).toBe(false);
      expect(fs.existsSync(ruleSetFilePath(dir, switchingText))).toBe(true);

      // Path traversal ids must be refused before reaching the filesystem.
      expect(() => ruleSetFilePath(dir, { id: '../escape', format: 'mrs' })).toThrow(/invalid rule-set id/i);
      expect(() => ruleSetRelativePath({ id: '../../config', format: 'yaml' })).toThrow(/invalid rule-set id/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
