/**
 * Market rows whose filenames carry no standard quant tag (`…-IQ2-Quality.gguf`)
 * still declare `general.file_type` in the GGUF header. The label fill reads
 * that header over ONE cached Range probe per shard 1 and never guesses: a
 * failed or typeless read leaves the row unlabeled ("other" in the console).
 */
import '../helpers/sandbox-home.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { groupHfShards, HF_PROBE_CACHE_MAX_ENTRIES, resetHfCache, withHfQuantTags, type HfFileEntry } from '../../src/local/hf.js';
import { buildGguf, type GgufKv } from '../helpers/gguf-builder.js';

const realFetch = globalThis.fetch;
let reads: string[] = [];
let respond: () => Response;

const file = (path: string): HfFileEntry => ({ path, size: 100 });

/** Weights header with the declared type (28 = MOSTLY_IQ2_S). */
const header = (fileType?: number): Buffer => {
  const kvs: GgufKv[] = [{ key: 'general.architecture', type: 'string', value: 'qwen3moe' }];
  if (fileType != null) kvs.push({ key: 'general.file_type', type: 'uint32', value: fileType });
  return buildGguf(kvs);
};

beforeEach(() => {
  resetHfCache();
  reads = [];
  respond = () => new Response(new Uint8Array(header(28)), { status: 206 });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    reads.push(url);
    return respond();
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('withHfQuantTags — the header names what the filename could not', () => {
  test('a filename quant tag is the label — no header read', async () => {
    const groups = groupHfShards([{ path: 'Model-Q4_K_M.gguf', size: 100, quant: 'Q4_K_M' }]);
    const out = await withHfQuantTags('acme/repo', groups);
    expect(reads).toEqual([]);
    expect(out[0]?.primary.quant).toBe('Q4_K_M');
  });

  test('an unlabeled split weight is labeled from shard 1 of its header', async () => {
    const groups = groupHfShards([
      file('Qwen4-35B-A3B-AD-IQ2-Quality-v3-00001-of-00002.gguf'),
      file('Qwen4-35B-A3B-AD-IQ2-Quality-v3-00002-of-00002.gguf'),
    ]);
    const out = await withHfQuantTags('acme/repo', groups);
    expect(out).toHaveLength(1);
    expect(out[0]?.primary.quant).toBe('IQ2_S');
    expect(reads).toHaveLength(1);
    expect(reads[0]).toContain('-00001-of-00002.gguf');
  });

  test('a repeat expand is answered from the probe cache', async () => {
    await withHfQuantTags('acme/repo', groupHfShards([file('Qwen4-AD-Quality.gguf')]));
    await withHfQuantTags('acme/repo', groupHfShards([file('Qwen4-AD-Quality.gguf')]));
    expect(reads).toHaveLength(1);
  });

  test('a header declaring a removed type stays unlabeled', async () => {
    respond = () => new Response(new Uint8Array(header(4)), { status: 206 });
    const out = await withHfQuantTags('acme/repo', groupHfShards([file('Qwen4-AD-Quality.gguf')]));
    expect(out[0]?.primary.quant).toBeUndefined();
    expect(reads).toHaveLength(1);
  });

  test('a refused read leaves the row unlabeled instead of guessing', async () => {
    respond = () => new Response('nope', { status: 500 });
    const out = await withHfQuantTags('acme/repo', groupHfShards([file('Qwen4-AD-Quality.gguf')]));
    expect(out[0]?.primary.quant).toBeUndefined();
  });

  test('a failed probe is not re-read on the very next expand', async () => {
    respond = () => new Response('nope', { status: 500 });
    await withHfQuantTags('acme/repo', groupHfShards([file('Qwen4-AD-Quality.gguf')]));
    await withHfQuantTags('acme/repo', groupHfShards([file('Qwen4-AD-Quality.gguf')]));
    expect(reads).toHaveLength(1);
  });

  test('concurrent probes of the same shard share one Range read', async () => {
    const groups = groupHfShards([file('Qwen4-AD-Quality.gguf')]);
    await Promise.all([
      withHfQuantTags('acme/repo', groups),
      withHfQuantTags('acme/repo', groups),
    ]);
    expect(reads).toHaveLength(1);
  });

  test('a gated repo probe carries the saved Hub token', async () => {
    const real = process.env.HF_TOKEN;
    process.env.HF_TOKEN = 'hf_probe_test_token';
    let auth: string | null = null;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      auth = new Headers(init?.headers).get('authorization');
      return new Response(new Uint8Array(header(28)), { status: 206 });
    }) as typeof fetch;
    try {
      const out = await withHfQuantTags('acme/gated', groupHfShards([file('Qwen4-AD-Quality.gguf')]));
      expect(out[0]?.primary.quant).toBe('IQ2_S');
      expect(auth).toBe('Bearer hf_probe_test_token');
    } finally {
      if (real === undefined) delete process.env.HF_TOKEN;
      else process.env.HF_TOKEN = real;
    }
  });

  test('the probe cache is bounded and evicts the least recently read headers', async () => {
    for (let i = 0; i <= HF_PROBE_CACHE_MAX_ENTRIES; i += 1) {
      await withHfQuantTags('acme/repo', groupHfShards([file(`Qwen4-AD-Quality-${i}.gguf`)]));
    }
    expect(reads).toHaveLength(HF_PROBE_CACHE_MAX_ENTRIES + 1);
    await withHfQuantTags('acme/repo', groupHfShards([file('Qwen4-AD-Quality-0.gguf')]));
    expect(reads).toHaveLength(HF_PROBE_CACHE_MAX_ENTRIES + 2);
    const newest = `Qwen4-AD-Quality-${HF_PROBE_CACHE_MAX_ENTRIES}.gguf`;
    const out = await withHfQuantTags('acme/repo', groupHfShards([file(newest)]));
    expect(reads).toHaveLength(HF_PROBE_CACHE_MAX_ENTRIES + 2);
    expect(out[0]?.primary.quant).toBe('IQ2_S');
  });

  test('the caller budget cuts the label fill instead of holding the response', async () => {
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })) as typeof fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 50);
    const started = Date.now();
    const out = await withHfQuantTags('acme/repo', groupHfShards([file('Qwen4-AD-Quality.gguf')]), controller.signal);
    clearTimeout(timer);
    expect(out[0]?.primary.quant).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
