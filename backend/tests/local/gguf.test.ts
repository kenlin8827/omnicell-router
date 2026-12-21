/**
 * readGgufMeta + engineSupportFor: the GGUF header IS the model's identity —
 * arch, layers, context, MoE geometry and the KV widths all come from it, and
 * the engine badges derive from the arch (ADR-0043 §3).
 */
import '../helpers/sandbox-home.js';
import { loadStrataTestBoot, strataPluginAvailable } from '../helpers/strata-plugin.js';

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { engineSupportFor } from '../../src/local/engines.js';
import type { EngineCatalog } from '../../src/local/engine-runtime.js';
import { readGgufMeta, readGgufMetaCached, type GgufMeta } from '../../src/local/gguf.js';
import { listInstalledModels, META_SCAN_VERSION, modelsRoot } from '../../src/local/model-store.js';
import { buildGguf, type GgufKv } from '../helpers/gguf-builder.js';

type StrataIndex = typeof import('../../../plugins/strata-engine/src/index.js');
type StrataFixtureMod = typeof import('../../../plugins/strata-engine/tests/strata-fixture.js');
let setStrataCatalogForTests: StrataIndex['setStrataCatalogForTests'] = () => {};
let makeStrataWorkspace: StrataFixtureMod['makeStrataWorkspace'];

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

/**
 * A ready-pack family pinning the fixture's own anchor: the roles a local
 * install of a dedicated-pack family carries. Without the pin the policy gate
 * refuses the fixture file before any layout resolves (ADR-0045, 2026-12
 * amendment — the generic GGUF routes are retired).
 */
function readyCatalogFor(modelPath: string): EngineCatalog {
  const fileName = path.basename(modelPath);
  const files = [
    { path: fileName, size: 1, sha256: 'a'.repeat(64), role: 'dense' },
    { path: 'ple-fp8.gguf', size: 1, sha256: 'a'.repeat(64), role: 'ple' },
    { path: 'pack/index.txt', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
    { path: 'pack/dense.bin', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
    { path: 'pack/native_experts.txt', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
    { path: 'pack/tokenizer/tokenizer.json', size: 1, sha256: 'a'.repeat(64), role: 'pack' },
  ];
  return {
    families: [{
      id: 'fixture-ready',
      title: 'Fixture ready pack',
      by: 'vendor',
      about: '',
      layout: { kind: 'ready-pack', roles: ['pack', 'dense', 'ple'] },
      models: [{
        id: 'fixture',
        about: '',
        repo: 'vendor/fixture',
        revision: 'a'.repeat(40),
        files,
        downloadBytes: files.length,
      }],
    }],
  };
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

beforeAll(async () => {
  const strata = await loadStrataTestBoot();
  strata?.installStrataForTests();
  if (!strataPluginAvailable()) return;
  ({ setStrataCatalogForTests } = await import('../../../plugins/strata-engine/src/index.js'));
  ({ makeStrataWorkspace } = await import('../../../plugins/strata-engine/tests/strata-fixture.js'));
});
afterAll(async () => {
  const strata = await loadStrataTestBoot();
  strata?.uninstallStrataForTests();
});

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

  test('quantization appended after tokenizer and chat template is read on demand and cached separately', () => {
    const file = writeGguf('trailing-filetype.gguf', [
      { key: 'general.architecture', type: 'string', value: 'qwen3' },
      { key: 'qwen3.block_count', type: 'uint32', value: 28 },
      { key: 'tokenizer.ggml.model', type: 'string', value: 'gpt2' },
      { key: 'tokenizer.ggml.tokens', type: 'array-string', value: ['a', 'b'] },
      { key: 'tokenizer.chat_template', type: 'string', value: '{{ messages }}' },
      { key: 'general.quantization_version', type: 'uint32', value: 2 },
      { key: 'general.file_type', type: 'uint32', value: 7 },
    ]);
    expect(readGgufMetaCached(file).fileType).toBeUndefined();
    expect(readGgufMetaCached(file, { chatTemplate: true }).fileType).toBeUndefined();
    const meta = readGgufMetaCached(file, { chatTemplate: true, fileType: true });
    expect(meta.ok).toBe(true);
    expect(meta.fileType).toBe(7);
    expect(meta.chatTemplate).toBe(true);
    expect(meta.vocab).toBeUndefined();
    expect(readGgufMetaCached(file, { fileType: true }).fileType).toBe(7);
    expect(readGgufMetaCached(file).fileType).toBeUndefined();
  });

  test('a requested but undeclared file type remains unknown', () => {
    const file = writeGguf('no-filetype.gguf', [
      { key: 'general.architecture', type: 'string', value: 'qwen3' },
      { key: 'tokenizer.ggml.tokens', type: 'array-string', value: ['a'] },
    ]);
    const meta = readGgufMeta(file, { fileType: true });
    expect(meta.ok).toBe(true);
    expect(meta.fileType).toBeUndefined();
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
    if (strataPluginAvailable()) expect(support.engines.strata?.family).toBe(false);
  });

  test.skipIf(!strataPluginAvailable())('a generic MoE GGUF is refused by name toward the two engines that run it', () => {
    const support = engineSupportFor('moe.gguf', moeMeta);
    expect(support.runnable).toEqual(['llamacpp']);
    expect(support.moe).toBe(true);
    // No catalog family pins the file, so Strata refuses it with the policy
    // code — and names the engines the operator can use instead (ADR-0045,
    // 2026-12 amendment: the generic GGUF routes are retired).
    expect(support.engines.strata?.serves).toBe(false);
    expect(support.engines.strata?.family).toBe(false);
    expect(support.engines.strata?.code).toBe('dedicated-pack-required');
    expect(support.engines.strata?.reason).toContain('PolyStrata');
    expect(support.runnable).not.toContain('strata');
  });

  test('an adapter is not a checkpoint: every engine refuses it by name', () => {
    // A LoRA dump carries `general.type: adapter` and a real arch, so an arch
    // list alone says "llama.cpp can serve this" — then llama-server exits with
    // an arch mismatch on launch. The header fact decides, and the refusal is
    // coded, so the console can say it in the operator's language.
    const support = engineSupportFor('repair-lora.gguf', { ok: true, arch: 'qwen4exp', adapter: 'lora' });
    expect(support.runnable).toEqual([]);
    expect(support.engines.llamacpp?.serves).toBe(false);
    expect(support.engines.llamacpp?.code).toBe('adapter-file');
    expect(support.engines.llamacpp?.reason).toContain('--lora');
  });

  test('a control vector reports the rank of its direction tensors', () => {
    // Verified against llama-server b12751: a 2-D direction tensor is rejected
    // ("invalid (non-1D) direction tensor shape") and the server comes up
    // UNSTEERED — so the rank is a header fact the console must carry.
    const kvs: GgufKv[] = [
      { key: 'general.architecture', type: 'string', value: 'controlvector' },
      { key: 'controlvector.layer_count', type: 'uint32', value: 29 },
      { key: 'controlvector.model_hint', type: 'string', value: 'qwen4exp' },
    ];
    const flat = path.join(tmp, 'cvec-1d.gguf');
    fs.writeFileSync(flat, buildGguf(kvs, 3, [{ name: 'direction.0', dims: [2048] }]));
    expect(readGgufMeta(flat).control?.dims).toBe(1);
    expect(flat.control?.streams).toBeUndefined();

    const twoD = path.join(tmp, 'cvec-2d.gguf');
    fs.writeFileSync(twoD, buildGguf(kvs, 3, [{ name: 'direction.0', dims: [2048, 32] }]));
    const meta = readGgufMeta(twoD);
    expect(meta.control?.dims).toBe(2);
    expect(meta.control?.streams).toBe(32);
  });

  test('a control vector is not a checkpoint either', () => {
    const support = engineSupportFor('cvec-style.gguf', { ok: true, arch: 'controlvector', control: { layers: 29, hint: 'qwen4exp' } });
    expect(support.runnable).toEqual([]);
    expect(support.engines.llamacpp?.code).toBe('control-vector-file');
    expect(support.engines.llamacpp?.reason).toContain('--control-vector');
  });

  test('a non-LoRA adapter is refused the same way', () => {
    const support = engineSupportFor('loha.gguf', { ok: true, arch: 'qwen4exp', adapter: 'other' });
    expect(support.runnable).toEqual([]);
    expect(support.engines.llamacpp?.code).toBe('adapter-file');
  });

  test.skipIf(!strataPluginAvailable())('a Qwen3.8-Flash-Next MoE (arch qwen4exp) stays offered, and a pinned pack is runnable', () => {
    // The field case: `Swift-Qwen3.8-Flash-Next-...-00001-of-00002.gguf`
    // reports arch `qwen4exp`. A generic copy is refused by the policy, never
    // hidden — the engine still answers for the file.
    const next: GgufMeta = { ok: true, arch: 'qwen4exp', layers: 48, experts: 512, expertsUsed: 8 };
    const support = engineSupportFor('qwen38.gguf', next);
    expect(support.engines.strata?.serves).toBe(false);
    expect(support.engines.strata?.code).toBe('dedicated-pack-required');
    expect(support.runnable).not.toContain('strata');

    // The same file inside a pinned ready-pack layout is a launch target: the
    // catalog row (not the arch) is what makes it Strata's.
    const ws = makeStrataWorkspace({ modelDir: 'abl-IQ2_XS' });
    strataRoots.push(ws.root);
    setStrataCatalogForTests(readyCatalogFor(ws.modelPath));
    const ready = engineSupportFor(ws.modelPath, next);
    expect(ready.engines.strata?.serves).toBe(true);
    expect(ready.runnable).toContain('strata');
  });

  test.skipIf(!strataPluginAvailable())('an undocumented MoE stays OFFERED (never vanishes) and says why it cannot launch', () => {
    const exotic: GgufMeta = { ok: true, arch: 'some-new-moe', layers: 40, experts: 64 };
    const support = engineSupportFor('exotic.gguf', exotic);
    // The engine answers for every GGUF — the refusal is the pack policy, not
    // a header verdict the console cannot explain.
    expect(support.engines.strata?.serves).toBe(false);
    expect(support.engines.strata?.family).toBe(false);
    expect(support.engines.strata?.reason).toContain('dedicated packs');
    expect(support.engines.strata?.reason).not.toContain('some-new-moe');
  });

  test.skipIf(!strataPluginAvailable())('a dense checkpoint is refused by the same policy, not left unexplained', () => {
    const support = engineSupportFor('dense.gguf', denseMeta);
    expect(support.engines.strata?.family).toBe(false);
    expect(support.engines.strata?.needsSetup).toBeUndefined();
    expect(support.engines.strata?.code).toBe('dedicated-pack-required');
    expect(support.engines.strata?.reason).toContain('dedicated packs');
  });

  test.skipIf(!strataPluginAvailable())('a catalog pin makes the ready-pack anchor runnable; without one nothing claims it', () => {
    const ws = makeStrataWorkspace({ modelDir: 'abl-IQ2_XS' });
    strataRoots.push(ws.root);
    // Unpinned: a plain GGUF to llama.cpp, refused by Strata.
    const unpinned = engineSupportFor(ws.modelPath, moeMeta);
    expect(unpinned.runnable).toEqual(['llamacpp']);
    expect(unpinned.engines.strata?.code).toBe('dedicated-pack-required');

    // Pinned: Strata owns the file, and llama.cpp steps off the dense half (a
    // layout component of the ready pack — not a standalone checkpoint).
    setStrataCatalogForTests(readyCatalogFor(ws.modelPath));
    const pinned = engineSupportFor(ws.modelPath, moeMeta);
    expect(pinned.runnable).toEqual(['strata']);
    expect(pinned.engines.llamacpp?.serves).toBe(false);
  });

  test('a non-GGUF file has no runnable engine', () => {
    const support = engineSupportFor('model.safetensors', null);
    expect(support.runnable).toEqual([]);
    expect(support.moe).toBe(false);
  });

  test.skipIf(!strataPluginAvailable())('a pack\'s dense half is not a model: only the declaring engine may launch it', () => {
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

  test.skipIf(!strataPluginAvailable())('a layout component is refused for a NEW engine too, without naming it anywhere', () => {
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

  test.skipIf(!strataPluginAvailable())('the component rule follows the catalog in force, not a baked-in table', () => {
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

  test.skipIf(!strataPluginAvailable())('a role file landing behind the gateway\'s back re-derives a refusing row', () => {
    // A ready pack's roles can arrive WITHOUT the gateway finishing (an
    // interrupted download resumed, a copied folder). The refusal is not an
    // installation fact, so the list must re-resolve the layout — otherwise
    // the row keeps saying "serves: false" for a model complete on disk.
    const ws = makeStrataWorkspace({ withPack: false, modelDir: 'StalePack' });
    strataRoots.push(ws.root);
    setStrataCatalogForTests(readyCatalogFor(ws.modelPath));
    const filePath = ws.modelPath;
    const id = `local-import/${path.basename(filePath)}`;
    const dir = modelsRoot();
    fs.mkdirSync(dir, { recursive: true });
    const state = {
      [id]: {
        id,
        repo: 'local-import',
        filename: path.basename(filePath),
        filePath,
        size: 1,
        downloadedAt: 1,
        meta: {
          at: 1,
          // The CURRENT generation on purpose: the only thing that can make this
          // row stale is the disk check, so the test fails if it is ever dropped.
          scanVersion: META_SCAN_VERSION,
          arch: 'qwen3moe',
          runnable: [],
          moe: true,
          engines: {
            llamacpp: { serves: true, family: true },
            strata: {
              serves: false,
              family: true,
              reason: 'the role files are incomplete',
            },
          },
        },
      },
    };
    fs.writeFileSync(path.join(dir, 'installed.json'), `${JSON.stringify(state, null, 2)}\n`);
    // The first list re-resolves the layout: still refused, but with the real
    // artefact list — never a stale "the workspace is missing" sentence.
    const refused = listInstalledModels().find((item) => item.id === id);
    expect(refused?.meta?.engines?.strata?.serves).toBe(false);
    expect(refused?.meta?.engines?.strata?.reason).toContain('role files are incomplete');
    expect(refused?.meta?.engines?.strata?.reason).not.toContain('serve/server.py');

    // The role files land; the next list re-derives the row to serving.
    fs.writeFileSync(path.join(path.dirname(filePath), 'ple-fp8.gguf'), '');
    for (const file of ['index.txt', 'dense.bin', 'native_experts.txt']) {
      fs.mkdirSync(ws.pack, { recursive: true });
      fs.writeFileSync(path.join(ws.pack, file), '');
    }
    fs.mkdirSync(path.join(ws.pack, 'tokenizer'), { recursive: true });
    fs.writeFileSync(path.join(ws.pack, 'tokenizer', 'tokenizer.json'), '');
    const row = listInstalledModels().find((item) => item.id === id);
    expect(row?.meta?.engines?.strata?.serves).toBe(true);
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
    expect(Object.keys(row?.meta?.engines ?? {}).sort()).toEqual(strataPluginAvailable() ? ['llamacpp', 'strata'] : ['llamacpp']);
  });

  test.skipIf(!strataPluginAvailable())('a shape-pack anchor that is not a GGUF still gets a verdict from the registry scan', () => {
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
