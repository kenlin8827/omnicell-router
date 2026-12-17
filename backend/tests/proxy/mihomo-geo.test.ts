/**
 * Geo database lifecycle (ADR-0022): the files GEOIP / GEOSITE rules are
 * evaluated from are an EXPLICIT download, because the core exits fatally when
 * it has to fetch them itself and the fetch fails.
 */
import { beforeEach, afterEach, describe, expect, test } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  downloadMihomoGeoAssets,
  geoAssetsPresent,
  geoReport,
  machineRouteProxy,
  MIHOMO_GEO_ASSETS,
  rulesNeedGeo,
} from '../../src/egress-proxy/mihomo-geo.js';
import { configureGitHubMirrors, resetGitHubSourcesForTests } from '../../src/utils/github.js';

const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-mihomo-geo-'));
  dirs.push(dir);
  return dir;
}

beforeEach(() => {
  resetGitHubSourcesForTests();
  configureGitHubMirrors([]);
});

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('mihomo geo databases', () => {
  test('the asset table names the files mihomo reads and the shared release host', () => {
    expect(MIHOMO_GEO_ASSETS.map((asset) => asset.file)).toEqual(['geoip.metadb', 'GeoSite.dat']);
    for (const asset of MIHOMO_GEO_ASSETS) {
      expect(asset.url.startsWith('https://github.com/MetaCubeX/meta-rules-dat/releases/')).toBe(true);
    }
  });

  test('rulesNeedGeo only fires on GEOIP / GEOSITE rows', () => {
    expect(rulesNeedGeo(undefined)).toBe(false);
    expect(rulesNeedGeo([])).toBe(false);
    expect(rulesNeedGeo([{ type: 'DOMAIN-SUFFIX', payload: 'a.example', target: 'DIRECT' }])).toBe(false);
    expect(rulesNeedGeo([{ type: 'GEOSITE', payload: 'cn', target: 'DIRECT' }])).toBe(true);
    expect(rulesNeedGeo([{ type: 'GEOIP', payload: 'CN', target: 'PROXY' }])).toBe(true);
  });

  test('the report tracks both files and their sizes', () => {
    const dir = tempDir();
    expect(geoReport(dir)).toEqual({
      present: false,
      files: [
        { key: 'geoip', file: 'geoip.metadb', exists: false, size: 0, stale: false },
        { key: 'geosite', file: 'GeoSite.dat', exists: false, size: 0, stale: false },
      ],
    });
    expect(geoAssetsPresent(dir)).toBe(false);

    fs.writeFileSync(path.join(dir, 'geoip.metadb'), 'mmdb');
    // One file is not "present": a half-installed pair still kills the core.
    expect(geoAssetsPresent(dir)).toBe(false);
    expect(geoReport(dir).files.map((file) => [file.key, file.exists, file.size])).toEqual([
      ['geoip', true, 4],
      ['geosite', false, 0],
    ]);

    fs.writeFileSync(path.join(dir, 'GeoSite.dat'), 'dat');
    expect(geoAssetsPresent(dir)).toBe(true);
  });

  test('an installed copy reports its mtime and turns stale past the advisory window', () => {
    const dir = tempDir();
    const file = path.join(dir, 'geoip.metadb');
    fs.writeFileSync(file, 'mmdb');
    const fresh = geoReport(dir).files.find((info) => info.key === 'geoip')!;
    expect(fresh.stale).toBe(false);
    expect(typeof fresh.updatedAt).toBe('number');

    // Older than MIHOMO_GEO_STALE_DAYS must read as stale, never as a reason to
    // block a start — the flag only drives the console's re-sync hint.
    const old = (Date.now() - 31 * 86_400_000) / 1000;
    fs.utimesSync(file, old, old);
    const aged = geoReport(dir).files.find((info) => info.key === 'geoip')!;
    expect(aged.stale).toBe(true);
    expect(aged.exists).toBe(true);
  });

  test('the machine route dials the OS proxy unless the host is bypassed', () => {
    const endpoint = { server: '127.0.0.1:7897', bypass: ['*.internal', 'github.com'] };
    expect(machineRouteProxy(undefined, 'https://github.com/x')).toBeUndefined();
    expect(machineRouteProxy(endpoint, 'https://github.com/x')).toBeUndefined();
    expect(machineRouteProxy(endpoint, 'https://objects.githubusercontent.com/x')).toBe('http://127.0.0.1:7897');
    expect(machineRouteProxy({ server: 'http://proxy.lan:8080', bypass: [] }, 'https://github.com/x'))
      .toBe('http://proxy.lan:8080');
    // An unparseable target is a direct connection, never a proxy guess.
    expect(machineRouteProxy(endpoint, 'not a url')).toBeUndefined();
  });

  test('downloads both assets, reports byte progress and skips existing files', async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'geoip.metadb'), 'already-here');
    const requested: string[] = [];
    const progress: Array<[string, number, number]> = [];
    const fetchImpl = ((url: string) => {
      requested.push(url);
      const body = new Uint8Array([1, 2, 3, 4, 5]);
      return Promise.resolve(new Response(body, { status: 200, headers: { 'content-length': '5' } }));
    }) as unknown as typeof fetch;

    const result = await downloadMihomoGeoAssets(dir, {
      fetchImpl,
      onProgress: (file, downloaded, total) => progress.push([file, downloaded, total]),
    });
    expect(result.ok).toBe(true);
    expect(result.present).toBe(true);
    // Only the missing file was fetched — a retry after a partial failure must
    // not re-download a working copy (the digest probe is the sibling request).
    expect(requested.filter((url) => !url.endsWith('.sha256sum'))).toEqual([MIHOMO_GEO_ASSETS[1].url]);
    expect(fs.readFileSync(path.join(dir, 'geoip.metadb'), 'utf8')).toBe('already-here');
    expect(fs.readFileSync(path.join(dir, 'GeoSite.dat')).length).toBe(5);
    expect(progress).toContainEqual(['geosite', 5, 5]);
    // Neither the staging file nor its sidecar survives the rename.
    expect(fs.existsSync(path.join(dir, 'GeoSite.dat.part'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'GeoSite.dat.part.json'))).toBe(false);
  });

  test('a failed download keeps the files that already exist', async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'geoip.metadb'), 'keep-me');
    const fetchImpl = (() => Promise.resolve(new Response('nope', { status: 503 }))) as unknown as typeof fetch;
    const result = await downloadMihomoGeoAssets(dir, { fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('geo-download-failed');
    expect(result.present).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'geoip.metadb'), 'utf8')).toBe('keep-me');
    expect(fs.existsSync(path.join(dir, 'GeoSite.dat'))).toBe(false);
  });

  test('refresh replaces existing copies, and a failed refresh keeps them', async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'geoip.metadb'), 'old');
    fs.writeFileSync(path.join(dir, 'GeoSite.dat'), 'old');
    const requested: string[] = [];
    const fetchImpl = ((url: string) => {
      requested.push(url);
      return Promise.resolve(new Response('new', { status: 200 }));
    }) as unknown as typeof fetch;

    const result = await downloadMihomoGeoAssets(dir, { fetchImpl, refresh: true });
    expect(result.ok).toBe(true);
    // Both databases re-fetched (the digest probe rides beside each one).
    expect(requested.filter((url) => !url.endsWith('.sha256sum'))).toHaveLength(2);
    expect(fs.readFileSync(path.join(dir, 'geoip.metadb'), 'utf8')).toBe('new');

    // The operator's "sync" must never trade a working copy for a broken one.
    // The sync that fails must still leave the working copies alone.
    const failing = ((url: string) => Promise.resolve(
      String(url).endsWith('.sha256sum')
        ? new Response('nope', { status: 503 })
        : new Response('nope', { status: 503 }),
    )) as unknown as typeof fetch;
    const failed = await downloadMihomoGeoAssets(dir, { fetchImpl: failing, refresh: true });
    expect(failed.ok).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'geoip.metadb'), 'utf8')).toBe('new');
  });

  test('an empty body is a failure, not a zero-byte database', async () => {
    const dir = tempDir();
    const fetchImpl = (() => Promise.resolve(new Response(new Uint8Array(0), { status: 200 }))) as unknown as typeof fetch;
    const result = await downloadMihomoGeoAssets(dir, { fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('geo-download-failed');
    expect(fs.existsSync(path.join(dir, 'geoip.metadb'))).toBe(false);
  });

  test('a body past the 64MB cap is refused instead of buffered', async () => {
    const dir = tempDir();
    const oversize = new Uint8Array(64 * 1024 * 1024 + 1);
    const fetchImpl = ((url: string) => Promise.resolve(
      String(url).endsWith('.sha256sum')
        ? new Response('no digest here', { status: 404 })
        : new Response(oversize, { status: 200 }),
    )) as unknown as typeof fetch;
    const result = await downloadMihomoGeoAssets(dir, { fetchImpl });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('geo-download-too-large');
    expect(fs.existsSync(path.join(dir, 'geoip.metadb'))).toBe(false);
  });
  test('geo bytes are checked against the published digest, and an interrupted transfer resumes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-mihomo-geo-rs-'));
    const asset = MIHOMO_GEO_ASSETS[0];
    const body = new Uint8Array(2500).fill(7);
    const digest = crypto.createHash('sha256').update(body).digest('hex');
    const half = 1000;
    const requested: Array<{ url: string; range: string | null }> = [];
    let assetPasses = 0;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      const range = new Headers(init?.headers).get('range');
      requested.push({ url: u, range });
      if (u.endsWith('.sha256sum')) return new Response(`${digest}  ${asset.file}\n`, { status: 200 });
      if (range) {
        const from = Number(/bytes=(\d+)-/.exec(range)![1]);
        return new Response(body.subarray(from), {
          status: 206,
          headers: {
            'content-range': `bytes ${from}-${body.length - 1}/${body.length}`,
            'content-length': String(body.length - from),
            etag: '"geo-etag"',
          },
        });
      }
      // First pass: the host announces the whole database and stops halfway —
      // the reported 503 / connection-reset shape.
      if (u === asset.url && ++assetPasses === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(body.subarray(0, half));
            c.close();
          },
        }), { status: 200, headers: { 'content-length': String(body.length), etag: '"geo-etag"' } });
      }
      return new Response(body, { status: 200, headers: { etag: '"geo-etag"' } });
    }) as unknown as typeof fetch;

    const firstTicks: number[] = [];
    const secondTicks: number[] = [];
    const first = await downloadMihomoGeoAssets(dir, { fetchImpl, onProgress: (_file, downloaded) => { firstTicks.push(downloaded); } });
    expect(first.ok).toBe(false);
    expect(first.code).toBe('geo-download-failed');
    // The prefix stays, with the validators that make resuming it safe.
    expect(fs.readFileSync(path.join(dir, `${asset.file}.part`)).length).toBe(half);

    const second = await downloadMihomoGeoAssets(dir, { fetchImpl, onProgress: (_file, downloaded) => { secondTicks.push(downloaded); } });
    expect(second.ok).toBe(true);
    expect(second.present).toBe(true);
    // Exactly one range request, opened where the operator stopped reading — and
    // the digest probe ran beside each asset, so the bytes came from the publisher.
    expect(requested.filter((r) => r.range).map((r) => r.range)).toEqual([`bytes=${half}-`]);
    // Resumed bytes are counted as bytes already had: the bar carries on from the
    // prefix instead of starting over at zero.
    expect(firstTicks[firstTicks.length - 1]).toBe(half);
    expect(secondTicks[0]).toBeGreaterThanOrEqual(half);
    expect(secondTicks[secondTicks.length - 1]).toBe(body.length);
    expect(fs.readFileSync(path.join(dir, asset.file)).length).toBe(body.length);
    expect(fs.existsSync(path.join(dir, `${asset.file}.part`))).toBe(false);
    expect(fs.existsSync(path.join(dir, `${asset.file}.part.json`))).toBe(false);

    // The probe result is consumed, not fetched for show: a published digest
    // that does not match is refused, and the good database stays in place.
    const poisoned = (async (url: string, init?: RequestInit) =>
      String(url).endsWith('.sha256sum')
        ? new Response(`${'0'.repeat(64)}  ${asset.file}
`, { status: 200 })
        : fetchImpl(url, init)) as unknown as typeof fetch;
    const third = await downloadMihomoGeoAssets(dir, { fetchImpl: poisoned, refresh: true });
    expect(third.ok).toBe(false);
    expect(third.code).toBe('checksum-failed');
    expect(fs.readFileSync(path.join(dir, asset.file)).length).toBe(body.length);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a mirror HTML digest answer falls back to the origin before the bytes are trusted', async () => {
    configureGitHubMirrors(['https://gh-proxy.com/']);
    const dir = tempDir();
    const bodies = new Map(
      MIHOMO_GEO_ASSETS.map((asset) => [asset.file, new Uint8Array(2048).fill(asset.key === 'geoip' ? 3 : 4)]),
    );
    const requested: string[] = [];
    const fetchImpl = (async (url: string) => {
      const u = String(url);
      requested.push(u);
      if (u.endsWith('.sha256sum')) {
        if (u.startsWith('https://gh-proxy.com/')) {
          return new Response('<html>challenge</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        const asset = MIHOMO_GEO_ASSETS.find(
          (candidate) => u.toLowerCase() === `${candidate.url}.sha256sum`.toLowerCase(),
        );
        if (!asset) return new Response('', { status: 404 });
        const digest = crypto.createHash('sha256').update(bodies.get(asset.file)!).digest('hex');
        return new Response(`${digest}  ${asset.file}\n`, { status: 200 });
      }
      const asset = MIHOMO_GEO_ASSETS.find((candidate) => u.toLowerCase().endsWith(`/${candidate.file.toLowerCase()}`));
      return new Response(asset ? bodies.get(asset.file)! : '', { status: asset ? 200 : 404 });
    }) as unknown as typeof fetch;

    const result = await downloadMihomoGeoAssets(dir, { fetchImpl });
    expect(result.ok).toBe(true);
    // The mirror's HTML answer is not a digest: the wrapper must demote it and
    // ask the origin before the asset download can be verified.
    expect(requested).toContain(`https://gh-proxy.com/${MIHOMO_GEO_ASSETS[0]!.url}.sha256sum`);
    expect(requested).toContain(`${MIHOMO_GEO_ASSETS[0]!.url}.sha256sum`);
    expect(geoAssetsPresent(dir)).toBe(true);
  });
  test('restart discards the staged geo prefix and fetches from byte zero', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-mihomo-geo-restart-'));
    const asset = MIHOMO_GEO_ASSETS[0];
    const body = new Uint8Array(2500).fill(9);
    const digest = crypto.createHash('sha256').update(body).digest('hex');
    const half = 1000;
    const requested: Array<{ url: string; range: string | null }> = [];
    let assetPasses = 0;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('.sha256sum')) return new Response(`${digest}  ${asset.file}\n`, { status: 200 });
      const range = new Headers(init?.headers).get('range');
      requested.push({ url: u, range });
      if (u === asset.url && ++assetPasses === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(body.subarray(0, half));
            c.close();
          },
        }), { status: 200, headers: { 'content-length': String(body.length), etag: '"geo-etag"' } });
      }
      return new Response(body, { status: 200, headers: { 'content-length': String(body.length), etag: '"geo-etag"' } });
    }) as unknown as typeof fetch;

    const first = await downloadMihomoGeoAssets(dir, { fetchImpl });
    expect(first.ok).toBe(false);
    expect(fs.readFileSync(path.join(dir, `${asset.file}.part`)).length).toBe(half);

    const restarted = await downloadMihomoGeoAssets(dir, { fetchImpl, restart: true });
    expect(restarted.ok).toBe(true);
    expect(restarted.present).toBe(true);
    // The second attempt asked for the whole file again, never a Range tail.
    expect(requested.filter((r) => r.url === asset.url).map((r) => r.range)).toEqual([null, null]);
    expect(fs.readFileSync(path.join(dir, asset.file)).length).toBe(body.length);
    expect(fs.existsSync(path.join(dir, `${asset.file}.part`))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
