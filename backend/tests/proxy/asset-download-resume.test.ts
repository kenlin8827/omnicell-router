import '../helpers/sandbox-home.js';
import { describe, it, expect } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { downloadAssetToFile } from '../../src/egress-proxy/asset-download.js';
import {
  configureGitHubMirrors,
  githubSourcesFor,
  resetGitHubSourcesForTests,
} from '../../src/utils/github.js';
/**
 * Mirror failover on a RESUMED part (ADR-0048). The part grows during a failed
 * attempt, so the next source must ask for the CURRENT file size, not the size
 * the sidecar recorded at the start — otherwise its bytes are appended after
 * the prefix a second time and the digest can never match.
 */
describe('downloadAssetToFile — mirror failover keeps the resume offset current', () => {
  it('continues from the bytes the failed source actually wrote', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-asset-resume-'));
    try {
      const url = 'https://github.com/o/r/releases/download/v1/asset.bin';
      const sourceA = 'https://a.example/asset';
      const sourceB = 'https://b.example/asset';
      const bytes = Uint8Array.from({ length: 300 }, (_, i) => i % 251);
      const digest = crypto.createHash('sha256').update(bytes).digest('hex');
      const partPath = path.join(dir, 'asset.part');
      fs.writeFileSync(partPath, bytes.subarray(0, 100));
      fs.writeFileSync(`${partPath}.json`, JSON.stringify({
        url,
        source: sourceA,
        size: bytes.byteLength,
        etag: 'W/"v1"',
        sha256: digest,
        savedAt: Date.now(),
      }));

      const requests: Array<{ source: string; range?: string }> = [];
      const body = (chunk: Uint8Array) => new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk);
          controller.close();
        },
      });
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const source = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        requests.push({ source, ...(headers.get('range') ? { range: headers.get('range')! } : {}) });
        if (source === sourceA) {
          // Declares the whole tail, then delivers 10 bytes: a truncated attempt
          // that leaves a valid 110-byte prefix on disk.
          return new Response(body(bytes.subarray(100, 110)), {
            status: 206,
            headers: {
              'content-length': '200',
              'content-range': 'bytes 100-299/300',
              etag: 'W/"v1"',
            },
          });
        }
        return new Response(body(bytes.subarray(110)), {
          status: 206,
          headers: {
            'content-length': '190',
            'content-range': 'bytes 110-299/300',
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
        sources: [sourceA, sourceB],
      });

      expect(result.ok).toBe(true);
      expect(result.source).toBe(sourceB);
      expect(requests[0]?.range).toBe('bytes=100-');
      expect(requests[1]?.range).toBe('bytes=110-');
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('downloadAssetToFile — source attribution', () => {
  const bodyOf = (bytes: Uint8Array): ReadableStream<Uint8Array> => new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const bytesOf = (length: number): Uint8Array => Uint8Array.from({ length }, (_, i) => i % 251);

  it('never writes past the declared total of a winning race', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-asset-overrun-'));
    try {
      const url = 'https://github.com/o/r/releases/download/v1/asset.bin';
      const sourceA = 'https://a.example/asset';
      const sourceB = 'https://b.example/asset';
      const valid = bytesOf(300);
      const overrun = new Uint8Array(valid.byteLength + 20);
      overrun.set(valid);
      overrun.fill(0xaa, valid.byteLength);
      const digest = crypto.createHash('sha256').update(valid).digest('hex');
      const partPath = path.join(dir, 'asset.part');
      const fake = (async (input: string | URL | Request) => {
        const source = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (source === sourceA) {
          return new Response(bodyOf(overrun), {
            status: 200,
            headers: { 'content-length': String(valid.byteLength), etag: 'W/"v1"' },
          });
        }
        return new Response('missing', { status: 404 });
      }) as unknown as typeof fetch;

      const result = await downloadAssetToFile({
        url,
        partPath,
        fetchImpl: fake,
        maxBytes: 1024 * 1024,
        sha256: digest,
        sources: [sourceA, sourceB],
      });

      expect(result.ok).toBe(true);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(valid));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('demotes a failing mirror before retrying the origin on a checksum mismatch', async () => {
    resetGitHubSourcesForTests();
    const mirror = 'https://bad.example/';
    configureGitHubMirrors([mirror]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-asset-checksum-'));
    try {
      const url = 'https://github.com/o/r/releases/download/v1/asset.bin';
      const valid = bytesOf(300);
      const corrupt = Uint8Array.from(valid);
      corrupt[0] = corrupt[0]! ^ 0xff;
      const digest = crypto.createHash('sha256').update(valid).digest('hex');
      const partPath = path.join(dir, 'asset.part');
      const sources = githubSourcesFor(url, 'direct');
      expect(sources).toHaveLength(2);
      let originCalls = 0;
      const fake = (async (input: string | URL | Request) => {
        const source = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (source.startsWith(mirror)) {
          return new Response(bodyOf(corrupt), {
            status: 200,
            headers: { 'content-length': String(corrupt.byteLength), etag: 'W/"bad"' },
          });
        }
        originCalls += 1;
        if (originCalls === 1) return new Response('missing', { status: 404 });
        return new Response(bodyOf(valid), {
          status: 200,
          headers: { 'content-length': String(valid.byteLength), etag: 'W/"good"' },
        });
      }) as unknown as typeof fetch;

      const result = await downloadAssetToFile({
        url,
        partPath,
        fetchImpl: fake,
        maxBytes: 1024 * 1024,
        sha256: digest,
        sources,
        egressKey: 'direct',
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(valid));
      expect(githubSourcesFor(url, 'direct')).toEqual([url]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      configureGitHubMirrors([]);
      resetGitHubSourcesForTests();
    }
  });

  it('does not cap a raced body at the observed bytes when no length is declared', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-asset-no-length-'));
    try {
      const url = 'https://github.com/o/r/releases/download/v1/asset.bin';
      const sourceA = 'https://a.example/asset';
      const sourceB = 'https://b.example/asset';
      const valid = bytesOf(300_000);
      const digest = crypto.createHash('sha256').update(valid).digest('hex');
      const partPath = path.join(dir, 'asset.part');
      const fake = (async (input: string | URL | Request) => {
        const source = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (source === sourceA) return new Response(bodyOf(valid), { status: 200 });
        return new Response('missing', { status: 404 });
      }) as unknown as typeof fetch;

      const result = await downloadAssetToFile({
        url,
        partPath,
        fetchImpl: fake,
        maxBytes: 1024 * 1024,
        sha256: digest,
        sources: [sourceA, sourceB],
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(valid));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('downloadAssetToFile — switching mirrors resumes a digest-pinned part', () => {
  const bytes = Uint8Array.from({ length: 300 }, (_, i) => i % 251);
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  const bodyOf = (chunk: Uint8Array) => new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(chunk);
      controller.close();
    },
  });

  it('continues the prefix on a different mirror without the old If-Range validator', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-asset-cross-mirror-'));
    try {
      const mirrorA = 'https://hf-mirror.com/o/r/resolve/main/asset.gguf';
      const mirrorB = 'https://huggingface.co/o/r/resolve/main/asset.gguf';
      const partPath = path.join(dir, 'asset.gguf.part');
      fs.writeFileSync(partPath, bytes.subarray(0, 120));
      fs.writeFileSync(`${partPath}.json`, JSON.stringify({
        url: mirrorA,
        source: mirrorA,
        size: bytes.byteLength,
        etag: 'W/"on-mirror-a"',
        sha256: digest,
        savedAt: Date.now(),
      }));
      const requests: Array<{ url: string; range?: string; ifRange?: string }> = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        requests.push({
          url,
          ...(headers.get('range') ? { range: headers.get('range')! } : {}),
          ...(headers.get('if-range') ? { ifRange: headers.get('if-range')! } : {}),
        });
        expect(url).toBe(mirrorB);
        return new Response(bodyOf(bytes.subarray(120)), {
          status: 206,
          headers: {
            'content-length': String(bytes.byteLength - 120),
            'content-range': `bytes 120-299/${bytes.byteLength}`,
            etag: 'W/"on-mirror-b"',
          },
        });
      }) as unknown as typeof fetch;

      const result = await downloadAssetToFile({
        url: mirrorB,
        partPath,
        fetchImpl,
        maxBytes: 1024 * 1024,
        sha256: digest,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.resumedFrom).toBe(120);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.range).toBe('bytes=120-');
      expect(requests[0]?.ifRange).toBeUndefined();
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restarts from zero on another mirror when no digest pins the prefix', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-asset-cross-nodigest-'));
    try {
      const mirrorA = 'https://hf-mirror.com/o/r/resolve/main/asset.gguf';
      const mirrorB = 'https://huggingface.co/o/r/resolve/main/asset.gguf';
      const partPath = path.join(dir, 'asset.gguf.part');
      fs.writeFileSync(partPath, bytes.subarray(0, 120));
      fs.writeFileSync(`${partPath}.json`, JSON.stringify({
        url: mirrorA,
        source: mirrorA,
        size: bytes.byteLength,
        etag: 'W/"on-mirror-a"',
        savedAt: Date.now(),
      }));
      const ranges: Array<string | undefined> = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        ranges.push(headers.get('range') ?? undefined);
        return new Response(bodyOf(bytes), {
          status: 200,
          headers: { 'content-length': String(bytes.byteLength), etag: 'W/"on-mirror-b"' },
        });
      }) as unknown as typeof fetch;

      const result = await downloadAssetToFile({
        url: mirrorB,
        partPath,
        fetchImpl,
        maxBytes: 1024 * 1024,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (result.ok) expect(result.resumedFrom).toBe(0);
      expect(ranges).toEqual([undefined]);
      expect(fs.readFileSync(partPath)).toEqual(Buffer.from(bytes));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
