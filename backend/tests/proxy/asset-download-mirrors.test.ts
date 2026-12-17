/**
 * Resuming a GitHub asset across transient failures and mirrors:
 * - a socket reset mid-body is retried on the SAME call from the bytes already
 *   written instead of surfacing an error that needs a manual retry;
 * - with a mirror list configured, large files still use parallel range
 *   connections on a selected source, and when that source dies the contiguous
 *   prefix is handed to the sequential path so another mirror can carry it;
 * - a mirror that ignores Range does not destroy a digest-pinned prefix until
 *   every candidate capable of continuing it has been tried.
 */
import '../helpers/sandbox-home.js';
import { afterEach, describe, expect, it } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  downloadAssetToFile,
  setDownloadRetryTuningForTests,
  setParallelDownloadTuningForTests,
} from '../../src/egress-proxy/asset-download.js';

const bytesOf = (length: number): Uint8Array => Uint8Array.from({ length }, (_, i) => i % 251);
const digestOf = (bytes: Uint8Array): string => crypto.createHash('sha256').update(bytes).digest('hex');

function tempDir(): { dir: string; partPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-mirror-retry-'));
  return { dir, partPath: path.join(dir, 'asset.bin.part') };
}

const streamOf = (chunk: Uint8Array): ReadableStream<Uint8Array> => new ReadableStream({
  start(controller) {
    controller.enqueue(chunk);
    controller.close();
  },
});

afterEach(() => {
  setDownloadRetryTuningForTests();
  setParallelDownloadTuningForTests();
});

describe('downloadAssetToFile — transient failure retry', () => {
  it('retries a socket reset mid-body and resumes from the bytes already written', async () => {
    setDownloadRetryTuningForTests({ attempts: 3, baseMs: 1, maxMs: 2 });
    const { dir, partPath } = tempDir();
    try {
      const url = 'https://github.com/o/r/releases/download/v1/asset.bin';
      const bytes = bytesOf(300);
      const digest = digestOf(bytes);
      const ranges: Array<string | undefined> = [];
      let first = true;
      const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
        const range = new Headers(init?.headers).get('range') ?? undefined;
        ranges.push(range);
        if (first) {
          first = false;
          let pulls = 0;
          return new Response(new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              if (pulls === 1) controller.enqueue(bytes.subarray(0, 100));
              else controller.error(new Error('ECONNRESET: The socket connection was closed unexpectedly'));
            },
          }), {
            status: 200,
            headers: { 'content-length': String(bytes.byteLength), etag: 'W/"v1"' },
          });
        }
        const from = Number(/bytes=(\d+)-/.exec(range ?? '')?.[1] ?? 0);
        return new Response(streamOf(bytes.subarray(from)), {
          status: 206,
          headers: {
            'content-length': String(bytes.byteLength - from),
            'content-range': `bytes ${from}-${bytes.byteLength - 1}/${bytes.byteLength}`,
            etag: 'W/"v1"',
          },
        });
      }) as unknown as typeof fetch;

      const result = await downloadAssetToFile({
        url,
        partPath,
        fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.resumedFrom).toBe(100);
      expect(ranges).toEqual([undefined, 'bytes=100-']);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the resumable prefix when every retry fails', async () => {
    setDownloadRetryTuningForTests({ attempts: 2, baseMs: 1, maxMs: 2 });
    const { dir, partPath } = tempDir();
    try {
      const url = 'https://github.com/o/r/releases/download/v1/asset.bin';
      const bytes = bytesOf(300);
      const digest = digestOf(bytes);
      const ranges: Array<string | undefined> = [];
      const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
        ranges.push(new Headers(init?.headers).get('range') ?? undefined);
        let pulls = 0;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            if (pulls === 1) controller.enqueue(bytes.subarray(0, 100));
            else controller.error(new Error('ECONNRESET'));
          },
        }), {
          status: 200,
          headers: { 'content-length': String(bytes.byteLength), etag: 'W/"v1"' },
        });
      }) as unknown as typeof fetch;

      const result = await downloadAssetToFile({
        url,
        partPath,
        fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
      });

      expect(result.ok).toBe(false);
      expect(ranges).toHaveLength(2);
      expect(fs.statSync(partPath).size).toBe(100);
      expect(fs.existsSync(`${partPath}.json`)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('downloadAssetToFile — parallel ranges with mirror candidates', () => {
  it('selects the first candidate that speaks Range and downloads it in parallel', async () => {
    setDownloadRetryTuningForTests({ attempts: 1, baseMs: 1, maxMs: 1 });
    setParallelDownloadTuningForTests({ minBytes: 1024, chunkBytes: 1024, chunkAttempts: 1, retryBaseMs: 1, retryMaxMs: 1 });
    const { dir, partPath } = tempDir();
    try {
      const origin = 'https://origin.example/asset';
      const dead = 'https://dead.example/asset';
      const mirror = 'https://mirror.example/asset';
      const bytes = bytesOf(4096);
      const digest = digestOf(bytes);
      const ranges: string[] = [];
      let originCalls = 0;
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const source = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (source === dead) throw new Error('connect refused');
        if (source === origin) {
          originCalls += 1;
          return new Response('missing', { status: 404 });
        }
        const range = new Headers(init?.headers).get('range');
        if (!range) return new Response('no range', { status: 400 });
        ranges.push(range);
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (!match) return new Response(null, { status: 416 });
        const start = Number(match[1]);
        const end = Number(match[2]);
        return new Response(streamOf(bytes.subarray(start, end + 1)), {
          status: 206,
          headers: {
            'content-length': String(end - start + 1),
            'content-range': `bytes ${start}-${end}/${bytes.byteLength}`,
            etag: 'W/"v1"',
          },
        });
      }) as unknown as typeof fetch;

      const result = await downloadAssetToFile({
        url: origin,
        sources: [dead, mirror],
        partPath,
        fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
        connections: 4,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.source).toBe(mirror);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
      expect(originCalls).toBe(0);
      expect(ranges).toContain('bytes=0-1023');
      expect(ranges).toContain('bytes=3072-4095');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hands the completed prefix to another mirror when the parallel source dies', async () => {
    setDownloadRetryTuningForTests({ attempts: 1, baseMs: 1, maxMs: 1 });
    setParallelDownloadTuningForTests({ minBytes: 1024, chunkBytes: 1024, chunkAttempts: 1, retryBaseMs: 1, retryMaxMs: 1 });
    const { dir, partPath } = tempDir();
    try {
      const origin = 'https://origin.example/asset';
      const mirrorA = 'https://a.example/asset';
      const mirrorB = 'https://b.example/asset';
      const bytes = bytesOf(4096);
      const digest = digestOf(bytes);
      const requests: Array<{ source: string; range: string }> = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const source = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const range = new Headers(init?.headers).get('range') ?? '';
        requests.push({ source, range });
        if (source === origin) return new Response('missing', { status: 404 });
        if (source === mirrorA) {
          const start = Number(/^bytes=(\d+)-/.exec(range)?.[1] ?? 0);
          if (range === 'bytes=0-0') {
            return new Response(streamOf(bytes.subarray(0, 1)), {
              status: 206,
              headers: { 'content-range': `bytes 0-0/${bytes.byteLength}`, 'content-length': '1', etag: 'W/"a"' },
            });
          }
          if (start >= 2048) {
            await new Promise((resolve) => setTimeout(resolve, 15));
            throw new Error('ECONNRESET');
          }
          const end = Number(/^bytes=(\d+)-(\d+)$/.exec(range)?.[2] ?? bytes.byteLength - 1);
          return new Response(streamOf(bytes.subarray(start, end + 1)), {
            status: 206,
            headers: {
              'content-length': String(end - start + 1),
              'content-range': `bytes ${start}-${end}/${bytes.byteLength}`,
              etag: 'W/"a"',
            },
          });
        }
        // mirrorB: speaks plain open-ended ranges for the sequential tail.
        const from = Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? NaN);
        if (!Number.isNaN(from)) {
          return new Response(streamOf(bytes.subarray(from)), {
            status: 206,
            headers: {
              'content-length': String(bytes.byteLength - from),
              'content-range': `bytes ${from}-${bytes.byteLength - 1}/${bytes.byteLength}`,
              etag: 'W/"b"',
            },
          });
        }
        return new Response(streamOf(bytes), {
          status: 200,
          headers: { 'content-length': String(bytes.byteLength), etag: 'W/"b"' },
        });
      }) as unknown as typeof fetch;

      const result = await downloadAssetToFile({
        url: origin,
        sources: [mirrorA, mirrorB],
        partPath,
        fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
        connections: 2,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.resumedFrom).toBe(2048);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
      // mirrorA fetched chunks 0 and 1, then died; the tail came from mirrorB
      // starting at the compacted prefix — no prefix byte was refetched.
      const bRanges = requests.filter((r) => r.source === mirrorB).map((r) => r.range);
      expect(bRanges).toEqual(['bytes=2048-']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('downloadAssetToFile — range-ignoring mirror does not lose the prefix early', () => {
  it('keeps the prefix until every Range-capable mirror failed, then restarts once', async () => {
    setDownloadRetryTuningForTests({ attempts: 1, baseMs: 1, maxMs: 1 });
    const { dir, partPath } = tempDir();
    try {
      const mirrorA = 'https://a.example/asset';
      const mirrorB = 'https://b.example/asset';
      const bytes = bytesOf(300);
      const digest = digestOf(bytes);
      fs.writeFileSync(partPath, bytes.subarray(0, 120));
      fs.writeFileSync(`${partPath}.json`, JSON.stringify({
        url: mirrorA,
        source: mirrorA,
        size: bytes.byteLength,
        etag: 'W/"a"',
        sha256: digest,
        savedAt: Date.now(),
      }));
      const requests: Array<{ source: string; range?: string }> = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const source = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const range = new Headers(init?.headers).get('range') ?? undefined;
        requests.push({ source, ...(range ? { range } : {}) });
        if (source === mirrorA) throw new Error('ECONNRESET');
        return new Response(streamOf(bytes), {
          status: 200,
          headers: { 'content-length': String(bytes.byteLength), etag: 'W/"b"' },
        });
      }) as unknown as typeof fetch;

      const result = await downloadAssetToFile({
        url: mirrorB,
        sources: [mirrorB, mirrorA],
        partPath,
        fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.resumedFrom).toBe(0);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
      // mirrorA (recorded) was asked for the tail first; mirrorB then got one
      // range request it ignored, and the restart happened exactly once.
      expect(requests[0]).toEqual({ source: mirrorA, range: 'bytes=120-' });
      expect(requests.filter((r) => r.source === mirrorB && r.range === undefined)).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
