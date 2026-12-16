/**
 * Market rows whose filenames carry no standard quant tag (`…-IQ2-Quality.gguf`)
 * still declare `general.file_type` in the GGUF header. The label fill reads
 * that header over ONE cached Range probe per shard 1 and never guesses: a
 * failed or typeless read leaves the row unlabeled ("other" in the console).
 */
import '../helpers/sandbox-home.js';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { groupHfShards, resetHfCache, withHfQuantTags, type HfFileEntry } from '../../src/local/hf.js';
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
});
