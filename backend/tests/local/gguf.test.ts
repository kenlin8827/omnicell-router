/**
 * readGgufMeta + engineSupportFor: the GGUF header IS the model's identity —
 * arch, layers, context, MoE geometry and the KV widths all come from it, and
 * the engine badges derive from the arch (ADR-0043 §3).
 */
import '../helpers/sandbox-home.js';
import { installStrataForTests, uninstallStrataForTests } from '../../../plugins/strata-engine/test-boot.js';

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { engineSupportFor } from '../../src/local/engines.js';
import { readGgufMeta, type GgufMeta } from '../../src/local/gguf.js';
import { listInstalledModels, META_SCAN_VERSION, modelsRoot } from '../../src/local/model-store.js';
import { setStrataCatalogForTests } from '../../../plugins/strata-engine/src/index.js';
import { buildGguf, type GgufKv } from '../helpers/gguf-builder.js';
import { makeStrataWorkspace } from '../../../plugins/strata-engine/tests/strata-fixture.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-gguf-test-'));
const strataRoots: string[] = [];

afterEach(() => {
  for (const root of strataRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  setStrataCatalogForTests(undefined);
});

function writeGguf(name: string, kvs: GgufKv[]): string {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, buildGguf(kvs));
  return file;
}

const QWEN3MOE_KVS: GgufKv[] = [
  { key: 'general.architecture', type: 'string', value: 'qwen3moe' },
  { key: 'general.name', type: 'string', value: 'Qwen3 30B A3B' },
  { key: 'general.file_type', type: 'uint32', value: 15 },
  { key: 'qwen3moe.block_count', type: 'uint32', value: 48 },
  { key: 'qwen3moe.context_length', type: 'uint32', value: 32768 },
  { key: 'qwen3moe.embedding_length', type: 'uint32', value: 2048 },
  { key: 'qwen3moe.attention.head_count', type: 'uint32', value: 32 },
  { key: 'qwen3moe.attention.head_count_kv', type: 'uint32', value: 4 },
  { key: 'qwen3moe.expert_count', type: 'uint32', value: 128 },
  { key: 'qwen3moe.expert_used_count', type: 'uint32', value: 8 },
];

beforeAll(() => installStrataForTests());
afterAll(() => uninstallStrataForTests());

describe('readGgufMeta', () => {
  test('parses a full MoE header incl. derived headDim', () => {
    const meta = readGgufMeta(writeGguf('moe.gguf', QWEN3MOE_KVS));
    expect(meta.ok).toBe(true);
    expect(meta.arch).toBe('qwen3moe');
    expect(meta.name).toBe('Qwen3 30B A3B');
    expect(meta.fileType).toBe(15);
    expect(meta.layers).toBe(48);
    expect(meta.maxCtx).toBe(32768);
    expect(meta.embedding).toBe(2048);
    expect(meta.heads).toBe(32);
    expect(meta.kvHeads).toBe(4);
    expect(meta.experts).toBe(128);
    expect(meta.expertsUsed).toBe(8);
    // No explicit key_length: embedding / heads.
    expect(meta.headDim).toBe(64);
  });

  test('an explicit attention.key_length wins over the derivation', () => {
    const meta = readGgufMeta(writeGguf('keylen.gguf', [
      ...QWEN3MOE_KVS,
      { key: 'qwen3moe.attention.key_length', type: 'uint32', value: 128 },
    ]));
    expect(meta.ok).toBe(true);
    expect(meta.headDim).toBe(128);
  });

  test('arrays are skipped and the tokenizer section stops the scan early', () => {
    const meta = readGgufMeta(writeGguf('tok.gguf', [
      ...QWEN3MOE_KVS,
      // The vocab array dominates real files; it must be walked, never kept.
      { key: 'tokenizer.ggml.tokens', type: 'array-string', value: ['<s>', 'hello', 'world'] },
      // Emitted after the tokenizer section: never collected (early stop).
      { key: 'general.alignment', type: 'uint32', value: 32 },
    ]));
    expect(meta.ok).toBe(true);
    expect(meta.arch).toBe('qwen3moe');
    expect(meta.layers).toBe(48);
    // The default read stops at the tokenizer section and reports no vocab: the
    // scan runs on every import and must not walk megabytes of strings.
    expect(meta.vocab).toBeUndefined();
  });

  test('a vocab read walks past the small tokenizer keys to the tokens array', () => {
    // Real writers emit `model` and `pre` BEFORE `tokens`; stopping at the first
    // `tokenizer.*` key (the default read) would never reach the array.
    const file = writeGguf('vocab.gguf', [
      ...QWEN3MOE_KVS,
      { key: 'tokenizer.ggml.model', type: 'string', value: 'gpt2' },
      { key: 'tokenizer.ggml.pre', type: 'string', value: 'qwen2' },
      { key: 'tokenizer.ggml.tokens', type: 'array-string', value: ['a', 'b', 'c', 'd'] },
      { key: 'tokenizer.ggml.merges', type: 'array-string', value: ['a b', 'c d'] },
    ]);
    expect(readGgufMeta(file).vocab).toBeUndefined();
    expect(readGgufMeta(file, { vocab: true }).vocab).toBe(4);
  });

  test('a file with no tokenizer section reports no vocab, not zero', () => {
    const meta = readGgufMeta(writeGguf('no-tok.gguf', QWEN3MOE_KVS), { vocab: true });
    expect(meta.ok).toBe(true);
    expect(meta.vocab).toBeUndefined();
  });

  test('a `nextn` metadata key marks the file as carrying MTP heads', () => {
    // The MTP drafter (`--spec-type draft-mtp`) reads heads INSIDE the main
    // file, so the only evidence is a metadata key naming them. Pinned through
    // the real header reader: a hand-built `GgufMeta` would not catch a broken
    // key pattern.
    const withHeads = readGgufMeta(writeGguf('nextn.gguf', [
      ...QWEN3MOE_KVS,
      { key: 'qwen3moe.nextn_predict_layers', type: 'uint32', value: 2 },
    ]));
    expect(withHeads.ok).toBe(true);
    expect(withHeads.hasNextn).toBe(true);
    // A file whose header never names them does not claim a drafter.
    const plain = readGgufMeta(writeGguf('no-nextn.gguf', QWEN3MOE_KVS));
    expect(plain.ok).toBe(true);
    expect(plain.hasNextn).toBeUndefined();
  });

  test('a non-GGUF file is rejected with not-gguf', () => {
    const file = path.join(tmp, 'weights.safetensors');
    fs.writeFileSync(file, Buffer.from('not a gguf at all'));
    const meta = readGgufMeta(file);
    expect(meta.ok).toBe(false);
    expect(meta.reason).toBe('not-gguf');
  });

  test('an array that declares more elements than the file holds is truncated, not allocated', () => {
    // `skipArray` is the guard that keeps a hostile/broken header from making
    // the reader allocate a declared-but-absent payload. A count far past EOF
    // must fail the parse, never throw and never loop.
    const file = path.join(tmp, 'lie.gguf');
    const head = buildGguf([
      ...QWEN3MOE_KVS,
      { key: 'qwen3moe.some_list', type: 'array-uint32', value: [1, 2, 3] },
    ]);
    // Patch the declared element count (right after the type u32) to 4,000,000.
    const marker = Buffer.from('qwen3moe.some_list');
    const at = head.indexOf(marker);
    const countAt = at + marker.length + 4 /* type */ + 4 /* elem type */;
    head.writeBigUInt64LE(4_000_000n, countAt);
    fs.writeFileSync(file, head);
    const meta = readGgufMeta(file);
    expect(meta.ok).toBe(false);
    expect(meta.reason).toBe('truncated');
  });

  test('a truncated header is rejected, never throws', () => {
    const file = path.join(tmp, 'truncated.gguf');
    fs.writeFileSync(file, buildGguf(QWEN3MOE_KVS).subarray(0, 40));
    const meta = readGgufMeta(file);
    expect(meta.ok).toBe(false);
  });

  test('a v2 header parses the same way', () => {
    const file = path.join(tmp, 'v2.gguf');
    fs.writeFileSync(file, buildGguf(QWEN3MOE_KVS, 2));
    const meta = readGgufMeta(file);
    expect(meta.ok).toBe(true);
    expect(meta.layers).toBe(48);
  });
});

describe('engineSupportFor', () => {
  const moeMeta: GgufMeta = { ok: true, arch: 'qwen3moe', layers: 48, experts: 128, expertsUsed: 8 };
  const denseMeta: GgufMeta = { ok: true, arch: 'llama', layers: 32 };

  test('a GGUF file is runnable by llamacpp', () => {
    const support = engineSupportFor('model.gguf', denseMeta);
    expect(support.runnable).toEqual(['llamacpp']);
    expect(support.moe).toBe(false);
    expect(support.engines.strata?.family).toBe(false);
  });

  test('a Strata-family MoE without a profile carries the badge only', () => {
    const support = engineSupportFor('moe.gguf', moeMeta);
    expect(support.runnable).toEqual(['llamacpp']);
    expect(support.moe).toBe(true);
    expect(support.engines.strata?.family).toBe(true);
    // A badge is never a launch path: family alone buys nothing (ADR-0044 §4).
    expect(support.runnable).not.toContain('strata');
  });

  test('a Qwen3.8-Flash-Next MoE (arch qwen4exp) is offered, not hidden', () => {
    // The field case: `Swift-Qwen3.8-Flash-Next-...-00001-of-00002.gguf` reports
    // arch `qwen4exp` with 512 experts and Strata runs it. An arch list that
    // misses it must not make the engine disappear from the console.
    const next: GgufMeta = { ok: true, arch: 'qwen4exp', layers: 48, experts: 512, expertsUsed: 8 };
    const support = engineSupportFor('qwen38.gguf', next);
    expect(support.engines.strata?.family).toBe(true);
    expect(support.runnable).not.toContain('strata');
    // No profile is asked for any more: the verdict names the artefact the disk
    // is missing, because the gateway derives the rest (ADR-0045 §8).
    expect(support.engines.strata?.needsSetup).toBeUndefined();
    expect(support.engines.strata?.reason).toContain('serve/server.py');

    // The same model INSIDE its workspace is a launch target with nothing typed.
    const ws = makeStrataWorkspace({ slug: 'abl-iq2_xs', modelDir: 'abl-IQ2_XS' });
    strataRoots.push(ws.root);
    const ready = engineSupportFor(ws.modelPath, next);
    expect(ready.engines.strata?.serves).toBe(true);
    expect(ready.runnable).toContain('strata');
  });

  test('an undocumented MoE stays OFFERED (never vanishes) and says why it cannot launch yet', () => {
    const exotic: GgufMeta = { ok: true, arch: 'some-new-moe', layers: 40, experts: 64 };
    const support = engineSupportFor('exotic.gguf', exotic);
    // Not in the curated list, so the badge is plain — but the engine is still
    // reported, and the reason is about the missing workspace, not the arch.
    expect(support.engines.strata?.family).toBe(false);
    expect(support.engines.strata?.reason).toContain('serve/server.py');
    expect(support.engines.strata?.reason).not.toContain('some-new-moe');
  });

  test('a dense checkpoint is refused by name, not left unexplained', () => {
    const support = engineSupportFor('dense.gguf', denseMeta);
    expect(support.engines.strata?.family).toBe(false);
    expect(support.engines.strata?.needsSetup).toBeUndefined();
    expect(support.engines.strata?.reason).toContain('dense');
  });

  test('workspace and MoE together make strata runnable; a workspace alone does not', () => {
    const ws = makeStrataWorkspace({ slug: 'abl-iq2_xs', modelDir: 'abl-IQ2_XS' });
    strataRoots.push(ws.root);
    const moe = engineSupportFor(ws.modelPath, moeMeta);
    expect(moe.runnable).toEqual(['strata', 'llamacpp']);
    const dense = engineSupportFor(ws.modelPath, denseMeta);
    expect(dense.runnable).toEqual(['llamacpp']);
    expect(dense.engines.strata?.family).toBe(false);
  });

  test('a non-GGUF file has no runnable engine', () => {
    const support = engineSupportFor('model.safetensors', null);
    expect(support.runnable).toEqual([]);
    expect(support.moe).toBe(false);
  });

  test('a pack\'s dense half is not a model: only the declaring engine may launch it', () => {
    // A ready-made pack anchors on its DENSE GGUF, so llama.cpp's extension
    // check used to claim it — and the console offered a launch that loads half
    // a model (the experts live in `pack/experts.bin`) with no error at all.
    const support = engineSupportFor('qwen-nvfp4-gptq-dense.gguf', moeMeta);
    expect(support.engines.llamacpp?.serves).toBe(false);
    expect(support.engines.llamacpp?.reason).toContain('dense');
    expect(support.engines.llamacpp?.reason).toContain('component');
    expect(support.runnable).not.toContain('llamacpp');

    // The PLE table beside it is a `.gguf` too, and just as unloadable.
    const ple = engineSupportFor('ple-fp8.gguf', moeMeta);
    expect(ple.engines.llamacpp?.serves).toBe(false);
    expect(ple.runnable).not.toContain('llamacpp');
  });

  test('a layout component is refused for a NEW engine too, without naming it anywhere', () => {
    const support = engineSupportFor('ple-fp8.gguf', null);
    for (const [engineId, verdict] of Object.entries(support.engines)) {
      // Strata declares the file, so it answers for itself; every other engine
      // is refused by the declared fact, not by knowing Strata's directory.
      if (engineId === 'strata') continue;
      expect(verdict.serves).toBe(false);
    }
    expect(support.runnable).toEqual([]);
  });

  test('the anchor of every family stays a model: weights roles are not components', () => {
    // `pack` is the anchor by definition — a shape family's `.strata` pack or
    // the GGUF shard a `.gguf` layout reads in place. Refusing those would take
    // legitimate llama.cpp rows away (`Qwen4 … UD-*` are ordinary GGUFs).
    const shapeGguf = engineSupportFor('Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf', moeMeta);
    expect(shapeGguf.engines.llamacpp?.serves).toBe(true);
    expect(shapeGguf.runnable).toContain('llamacpp');
    const packed = engineSupportFor('Qwen3.8-Flash-Next-UD-IQ4_XS-00001-of-00003.gguf', moeMeta);
    expect(packed.runnable).toContain('llamacpp');
  });

  test('the component rule follows the catalog in force, not a baked-in table', () => {
    setStrataCatalogForTests({
      families: [
        {
          id: 'probe',
          title: 'Probe family',
          by: 'vendor',
          about: '',
          layout: { kind: 'ready-pack' as const, roles: ['pack', 'dense'] },
          models: [
            {
              id: 'probe',
              about: '',
              repo: 'vendor/probe',
              downloadBytes: 2,
              files: [
                { path: 'half-dense.gguf', size: 1, sha256: 'a'.repeat(64), role: 'dense' },
                { path: 'pack/dense.bin', size: 1, sha256: 'b'.repeat(64), role: 'pack' },
              ],
            },
          ],
        },
      ],
    });
    expect(engineSupportFor('half-dense.gguf', moeMeta).runnable).not.toContain('llamacpp');
    // An unremarkable GGUF is untouched by the same catalog.
    expect(engineSupportFor('other.gguf', moeMeta).runnable).toContain('llamacpp');
  });

  test('a family refusal cached before the runtime existed is re-derived once the files are there', () => {
    const ws = makeStrataWorkspace({ withPack: false, slug: 'stale-pack', modelDir: 'StalePack' });
    strataRoots.push(ws.root);
    const filePath = writeGguf('stale-moe.gguf', QWEN3MOE_KVS);
    const id = 'local-import/stale-moe.gguf';
    const dir = modelsRoot();
    fs.mkdirSync(dir, { recursive: true });
    const state = {
      [id]: {
        id,
        repo: 'local-import',
        filename: 'stale-moe.gguf',
        filePath,
        size: 1,
        downloadedAt: 1,
        meta: {
          at: 1,
          // The CURRENT generation on purpose: the only thing that can make this
          // row stale is the disk check (`strataDiskStale`), so the test fails if
          // that check is ever dropped.
          scanVersion: META_SCAN_VERSION,
          arch: 'qwen3moe',
          runnable: ['llamacpp'],
          moe: true,
          engines: {
            llamacpp: { serves: true, family: true },
            strata: {
              serves: false,
              family: true,
              reason: "Strata's front-end runtime is missing or incomplete: serve/server.py under somewhere. Install or repair it from the Strata card on the Inference Engines page.",
            },
          },
        },
      },
    };
    fs.writeFileSync(path.join(dir, 'installed.json'), `${JSON.stringify(state, null, 2)}\n`);
    const row = listInstalledModels().find((item) => item.id === id);
    expect(row?.meta?.engines?.strata?.buildable).toBe(true);
    expect(row?.meta?.engines?.strata?.reason).toContain('built pack');
    expect(row?.meta?.engines?.strata?.reason).not.toContain('serve/server.py');
  });
  test('a row cached before an engine was registered is re-derived for the current key set', () => {
    // The registry, not the cache, is the key-set truth: an engine installed
    // after a scan (or an engine id that moved when a package took ownership)
    // leaves the row's `engines` block missing that id. The console resolves
    // verdicts by `engine.id`, so the row must be re-derived instead of
    // reading as "no engine can run this" for every current engine.
    const filePath = writeGguf('late-engine.gguf', QWEN3MOE_KVS);
    const id = 'local-import/late-engine.gguf';
    const dir = modelsRoot();
    fs.mkdirSync(dir, { recursive: true });
    const state = {
      [id]: {
        id,
        repo: 'local-import',
        filename: 'late-engine.gguf',
        filePath,
        size: 1,
        downloadedAt: 1,
        meta: {
          at: 1,
          scanVersion: META_SCAN_VERSION,
          arch: 'qwen3moe',
          runnable: ['llamacpp'],
          moe: true,
          engines: {
            llamacpp: { serves: true, family: true },
          },
        },
      },
    };
    fs.writeFileSync(path.join(dir, 'installed.json'), `${JSON.stringify(state, null, 2)}\n`);
    const row = listInstalledModels().find((item) => item.id === id);
    expect(Object.keys(row?.meta?.engines ?? {}).sort()).toEqual(['llamacpp', 'strata']);
  });

  test('a shape-pack anchor that is not a GGUF still gets a verdict from the registry scan', () => {
    // A `.strata` pack is the shape engine's OWN format: the file is not a
    // GGUF, so a header scan cannot describe it — but the engine resolves the
    // family from the pinned catalog name and serves the layout. Gating the
    // lazy scan on `.gguf` left such a row with NO meta block at all, which the
    // console rendered as "no engine can run this model" for a model Strata
    // actually serves.
    const PACK = 'Shape-Anchor.strata';
    const PLE = 'Shape-PLE.gguf';
    setStrataCatalogForTests({
      families: [
        {
          id: 'shape-family',
          title: 'Shape family',
          by: 'vendor',
          about: '',
          layout: { kind: 'shape-pack' as const, roles: ['pack', 'ple'], component: 'strata-q4-lite' },
          models: [
            {
              id: 'compact',
              about: '',
              repo: 'vendor/shape-family',
              files: [
                { path: PACK, size: 1, sha256: 'e'.repeat(64), role: 'pack' },
                { path: PLE, size: 1, sha256: 'e'.repeat(64), role: 'ple' },
              ],
              downloadBytes: 2,
            },
          ],
        },
      ],
    } as never);
    const dir = path.join(tmp, 'shape-family');
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, PACK);
    fs.writeFileSync(filePath, '');
    fs.writeFileSync(path.join(dir, PLE), '');
    // The gateway-owned front-end exists; only the compiled shape engine is
    // absent, so the verdict is the installable `shape-engine-required`.
    const ws = makeStrataWorkspace({ withPack: false, slug: 'shape-family', modelDir: 'shape-family' });
    strataRoots.push(ws.root);
    const id = 'vendor/shape-family/Shape-Anchor.strata';
    const state = {
      [id]: { id, repo: 'vendor/shape-family', filename: PACK, filePath, size: 1, downloadedAt: 1 },
    };
    const models = modelsRoot();
    fs.mkdirSync(models, { recursive: true });
    fs.writeFileSync(path.join(models, 'installed.json'), `${JSON.stringify(state, null, 2)}\n`);

    const row = listInstalledModels().find((item) => item.id === id);
    // The verdict exists and names the family; the component is absent in the
    // sandbox, so the refusal names that part instead of going silent.
    expect(row?.meta?.engines?.strata?.family).toBe(true);
    expect(row?.meta?.engines?.strata?.serves).toBe(false);
    expect(row?.meta?.engines?.strata?.code).toBe('shape-engine-required');
    expect(row?.meta?.runnable).toEqual([]);
  });
});
