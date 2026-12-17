/**
 * Parallel ranged downloads (ADR-0059). A single-source asset is split into
 * fixed byte chunks fetched concurrently; these tests pin the contract that
 * matters most: the digest still verifies every byte, and interruption never
 * turns into a full re-download — the ledger resumes only missing chunks while
 * a truncated range continues from the bytes it already wrote.
 */
import '../helpers/sandbox-home.js';
import { afterEach, describe, expect, it } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  downloadAssetToFile,
  setParallelDownloadTuningForTests,
} from '../../src/egress-proxy/asset-download.js';

const bytesOf = (length: number): Uint8Array => Uint8Array.from({ length }, (_, i) => i % 251);
const digestOf = (bytes: Uint8Array): string => crypto.createHash('sha256').update(bytes).digest('hex');

interface FakeServerOptions {
  etag?: string;
  /** Range requests answered with a full 200 body instead of 206. */
  ignoreRange?: boolean;
  /** Answer only the probe as 206; every later ranged request gets a 200. */
  dropRangeAfterProbe?: boolean;
  /** For the first range starting at `start`, declare the full slice but
   *  deliver only the first `bytes` of it (a truncated body). */
  truncateFirst?: { start: number; bytes: number };
  /** Fired for every request before the response is produced. */
  onRange?: (range: string | null, signal: AbortSignal | null) => void;
}

function makeServer(bytes: Uint8Array, opts: FakeServerOptions = {}) {
  const etag = opts.etag ?? 'W/"v1"';
  const requests: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let truncatedOnce = false;

  const streamOf = (chunk: Uint8Array): ReadableStream<Uint8Array> => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      inFlight -= 1;
    };
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          await new Promise((resolve) => setTimeout(resolve, 1));
          for (let off = 0; off < chunk.byteLength; off += 128) {
            controller.enqueue(chunk.subarray(off, Math.min(chunk.byteLength, off + 128)));
          }
          controller.close();
        } finally {
          done();
        }
      },
      cancel() {
        done();
      },
    });
  };

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const signal = (init?.signal as AbortSignal | undefined) ?? null;
    const headers = new Headers(init?.headers);
    const range = headers.get('range');
    requests.push(range ?? 'full');
    opts.onRange?.(range, signal);
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');

    const match = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
    const isProbe = range === 'bytes=0-0';
    // The probe is always answered 206; with `dropRangeAfterProbe` every real
    // ranged request is answered with a plain 200 body instead.
    const ignore = opts.ignoreRange || (opts.dropRangeAfterProbe && !isProbe);

    if (match && !ignore) {
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), bytes.byteLength - 1) : bytes.byteLength - 1;
      if (start > end || start >= bytes.byteLength) {
        return new Response(null, {
          status: 416,
          headers: { 'content-range': `bytes */${bytes.byteLength}`, etag },
        });
      }
      let slice = bytes.subarray(start, end + 1);
      if (
        !isProbe &&
        !truncatedOnce &&
        opts.truncateFirst &&
        opts.truncateFirst.start === start
      ) {
        truncatedOnce = true;
        slice = slice.subarray(0, opts.truncateFirst.bytes);
      }
      return new Response(streamOf(slice), {
        status: 206,
        headers: {
          'content-length': String(end - start + 1),
          'content-range': `bytes ${start}-${end}/${bytes.byteLength}`,
          etag,
        },
      });
    }
    return new Response(streamOf(bytes), {
      status: 200,
      headers: { 'content-length': String(bytes.byteLength), etag },
    });
  }) as unknown as typeof fetch;

  return {
    fetchImpl,
    requests,
    maxInFlight: () => maxInFlight,
    rangeRequests: () => requests.filter((r) => r !== 'full' && r !== 'bytes=0-0'),
  };
}

function tempDir(): { dir: string; partPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-parallel-'));
  return { dir, partPath: path.join(dir, 'asset.bin.part') };
}

afterEach(() => {
  setParallelDownloadTuningForTests();
});

describe('downloadAssetToFile — parallel ranges', () => {
  it('splits a large single-source file across connections and verifies the digest', async () => {
    setParallelDownloadTuningForTests({ minBytes: 1024, chunkBytes: 1024 });
    const { dir, partPath } = tempDir();
    try {
      const url = 'https://huggingface.co/o/r/resolve/main/asset.gguf';
      const bytes = bytesOf(5000); // 5 chunks: 4 full + 1 tail
      const digest = digestOf(bytes);
      const server = makeServer(bytes);

      const result = await downloadAssetToFile({
        url,
        partPath,
        fetchImpl: server.fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
        connections: 3,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
      // Probe (bytes=0-0) plus exactly one request per chunk.
      expect(server.rangeRequests().sort()).toEqual([
        'bytes=0-1023',
        'bytes=1024-2047',
        'bytes=2048-3071',
        'bytes=3072-4095',
        'bytes=4096-4999',
      ]);
      expect(server.maxInFlight()).toBeGreaterThanOrEqual(2);
      // The parallel temp pair is gone after the move onto `.part`.
      expect(fs.existsSync(`${partPath}.parallel`)).toBe(false);
      expect(fs.existsSync(`${partPath}.parallel.json`)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resumes only the missing chunks from the ledger', async () => {
    setParallelDownloadTuningForTests({ minBytes: 1024, chunkBytes: 1024 });
    const { dir, partPath } = tempDir();
    try {
      const url = 'https://huggingface.co/o/r/resolve/main/asset.gguf';
      const bytes = bytesOf(5000);
      const digest = digestOf(bytes);
      const dataPath = `${partPath}.parallel`;
      const statePath = `${partPath}.parallel.json`;
      // Chunks 0 and 1 already landed; the temp file is the full size with
      // zeros in the unfinished ranges.
      const seeded = Buffer.alloc(bytes.byteLength);
      seeded.set(bytes.subarray(0, 2048), 0);
      fs.writeFileSync(dataPath, seeded);
      fs.writeFileSync(statePath, JSON.stringify({
        url,
        source: url,
        size: bytes.byteLength,
        etag: 'W/"v1"',
        sha256: digest,
        chunkBytes: 1024,
        done: [0, 1],
        savedAt: Date.now(),
      }));
      const server = makeServer(bytes);

      const result = await downloadAssetToFile({
        url,
        partPath,
        fetchImpl: server.fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
        connections: 2,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.resumedFrom).toBe(2048);
      expect(server.rangeRequests().sort()).toEqual([
        'bytes=2048-3071',
        'bytes=3072-4095',
        'bytes=4096-4999',
      ]);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('continues a truncated range from the bytes that chunk already wrote', async () => {
    setParallelDownloadTuningForTests({ minBytes: 1024, chunkBytes: 1024 });
    const { dir, partPath } = tempDir();
    try {
      const url = 'https://huggingface.co/o/r/resolve/main/asset.gguf';
      const bytes = bytesOf(4096);
      const digest = digestOf(bytes);
      const server = makeServer(bytes, { truncateFirst: { start: 0, bytes: 300 } });

      const result = await downloadAssetToFile({
        url,
        partPath,
        fetchImpl: server.fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
        connections: 2,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(server.requests).toContain('bytes=300-1023');
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to the sequential path when the host ignores Range mid-transfer', async () => {
    setParallelDownloadTuningForTests({ minBytes: 1024, chunkBytes: 1024 });
    const { dir, partPath } = tempDir();
    try {
      const url = 'https://huggingface.co/o/r/resolve/main/asset.gguf';
      const bytes = bytesOf(4096);
      const digest = digestOf(bytes);
      const server = makeServer(bytes, { dropRangeAfterProbe: true });

      const result = await downloadAssetToFile({
        url,
        partPath,
        fetchImpl: server.fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
        connections: 3,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
      // Probe, a refused ranged request, then one full sequential body.
      expect(server.requests[0]).toBe('bytes=0-0');
      expect(server.requests[server.requests.length - 1]).toBe('full');
      expect(fs.existsSync(`${partPath}.parallel`)).toBe(false);
      expect(fs.existsSync(`${partPath}.parallel.json`)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps an existing single-stream prefix on the sequential resume path', async () => {
    setParallelDownloadTuningForTests({ minBytes: 1024, chunkBytes: 1024 });
    const { dir, partPath } = tempDir();
    try {
      const url = 'https://huggingface.co/o/r/resolve/main/asset.gguf';
      const bytes = bytesOf(4096);
      const digest = digestOf(bytes);
      fs.writeFileSync(partPath, bytes.subarray(0, 2048));
      fs.writeFileSync(`${partPath}.json`, JSON.stringify({
        url,
        source: url,
        size: bytes.byteLength,
        etag: 'W/"v1"',
        sha256: digest,
        savedAt: Date.now(),
      }));
      const server = makeServer(bytes);

      const result = await downloadAssetToFile({
        url,
        partPath,
        fetchImpl: server.fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
        connections: 4,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.resumedFrom).toBe(2048);
      // No probe and no chunked requests: the single-stream resume owned it.
      expect(server.requests).toEqual(['bytes=2048-']);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('discardPartial wipes a completed parallel ledger and fetches every chunk again', async () => {
    setParallelDownloadTuningForTests({ minBytes: 1024, chunkBytes: 1024 });
    const { dir, partPath } = tempDir();
    try {
      const url = 'https://huggingface.co/o/r/resolve/main/asset.gguf';
      const bytes = bytesOf(5000);
      const digest = digestOf(bytes);
      const dataPath = `${partPath}.parallel`;
      const statePath = `${partPath}.parallel.json`;
      // Every chunk is already complete: without discardPartial the next call
      // would verify and finish with zero range requests.
      fs.writeFileSync(dataPath, Buffer.from(bytes));
      fs.writeFileSync(statePath, JSON.stringify({
        url,
        source: url,
        size: bytes.byteLength,
        etag: 'W/"v1"',
        sha256: digest,
        chunkBytes: 1024,
        done: [0, 1, 2, 3, 4],
        savedAt: Date.now(),
      }));
      const server = makeServer(bytes);

      const result = await downloadAssetToFile({
        url,
        partPath,
        fetchImpl: server.fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
        connections: 2,
        discardPartial: true,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.resumedFrom).toBe(0);
      // The ledger was discarded, so every chunk had to be requested again.
      expect(server.rangeRequests().sort()).toEqual([
        'bytes=0-1023',
        'bytes=1024-2047',
        'bytes=2048-3071',
        'bytes=3072-4095',
        'bytes=4096-4999',
      ]);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('discardPartial starts a sequential transfer from a full request, not a Range resume', async () => {
    const { dir, partPath } = tempDir();
    try {
      const url = 'https://huggingface.co/o/r/resolve/main/asset.gguf';
      const bytes = bytesOf(2048);
      const digest = digestOf(bytes);
      fs.writeFileSync(partPath, bytes.subarray(0, 1024));
      fs.writeFileSync(`${partPath}.json`, JSON.stringify({
        url,
        source: url,
        size: bytes.byteLength,
        etag: 'W/"v1"',
        sha256: digest,
        savedAt: Date.now(),
      }));
      const server = makeServer(bytes);

      const result = await downloadAssetToFile({
        url,
        partPath,
        fetchImpl: server.fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
        discardPartial: true,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.resumedFrom).toBe(0);
      expect(server.requests).toEqual(['full']);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the temp file and ledger on cancellation, and the next call resumes', async () => {
    setParallelDownloadTuningForTests({ minBytes: 1024, chunkBytes: 1024 });
    const { dir, partPath } = tempDir();
    try {
      const url = 'https://huggingface.co/o/r/resolve/main/asset.gguf';
      const bytes = bytesOf(8192);
      const digest = digestOf(bytes);
      const controller = new AbortController();
      let aborted = false;
      const first = makeServer(bytes, {
        onRange: (range) => {
          // Abort on the first real range fetch (never the probe).
          if (!aborted && range && range !== 'bytes=0-0') {
            aborted = true;
            controller.abort();
          }
        },
      });

      const cancelled = await downloadAssetToFile({
        url,
        partPath,
        fetchImpl: first.fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
        connections: 2,
        signal: controller.signal,
      });

      expect(cancelled.ok).toBe(false);
      if (!cancelled.ok) expect(cancelled.code).toBe('download-aborted');
      expect(fs.existsSync(`${partPath}.parallel`)).toBe(true);
      expect(fs.existsSync(`${partPath}.parallel.json`)).toBe(true);
      expect(fs.existsSync(partPath)).toBe(false);

      const second = makeServer(bytes);
      const resumed = await downloadAssetToFile({
        url,
        partPath,
        fetchImpl: second.fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
        connections: 2,
      });

      expect(resumed.ok, JSON.stringify(resumed)).toBe(true);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
      expect(second.rangeRequests().length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
