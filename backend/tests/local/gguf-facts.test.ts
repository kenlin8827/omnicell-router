/**
 * Header facts that decide whether an installed file can actually RUN as what
 * the market called it (ADR-0043 §3, ADR-0045):
 *
 *  - `tokenizer.chat_template` — a GGUF without one still serves, on a guessed
 *    chat format, so the truth has to be readable BEFORE the launch;
 *  - `general.type: adapter` — a LoRA dump is a `.gguf` that no ladder row may
 *    offer as weights (llama.cpp refuses it with an arch mismatch);
 *  - `general.architecture: controlvector` — a steering file is also a `.gguf`,
 *    and llama.cpp silently skips one it cannot apply.
 *
 * The template sits AFTER the token arrays in a real header, so these fixtures
 * put it there too: proving the reader skips a 250k-token array by length
 * instead of decoding it.
 */
import '../helpers/sandbox-home.js';

import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ggufFileTypeTag, readGgufMeta } from '../../src/local/gguf.js';
import { buildGguf, type GgufKv } from '../helpers/gguf-builder.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-gguf-facts-'));

function write(name: string, kvs: GgufKv[]): string {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, buildGguf(kvs));
  return file;
}

const TEMPLATE = '{% for m in messages %}{{ m.role }}: {{ m.content }}{% endfor %}';

/** Weights header with a tokenizer block, template optional and last. */
function weightsKvs(template?: string): GgufKv[] {
  const kvs: GgufKv[] = [
    { key: 'general.architecture', type: 'string', value: 'qwen4exp' },
    { key: 'qwen4exp.block_count', type: 'uint32', value: 24 },
    { key: 'tokenizer.ggml.model', type: 'string', value: 'gpt2' },
    { key: 'tokenizer.ggml.tokens', type: 'array-string', value: ['a', 'b', 'c', 'd'] },
    { key: 'tokenizer.ggml.merges', type: 'array-string', value: ['a b', 'c d'] },
  ];
  if (template != null) kvs.push({ key: 'tokenizer.chat_template', type: 'string', value: template });
  return kvs;
}

describe('GGUF chat-template fact', () => {
  test('template after the token arrays is found when asked for', () => {
    const meta = readGgufMeta(write('tpl.gguf', weightsKvs(TEMPLATE)), { chatTemplate: true });
    expect(meta.chatTemplate).toBe(true);
    // The words are never decoded — the flag is the fact.
    expect((meta as unknown as Record<string, unknown>).chatTemplateText).toBeUndefined();
  });

  test('no template in the header reads false (the launch warning needs this)', () => {
    const meta = readGgufMeta(write('no-tpl.gguf', weightsKvs()), { chatTemplate: true });
    expect(meta.chatTemplate).toBe(false);
  });

  test('blank template counts as absent — llama.cpp cannot use whitespace', () => {
    const meta = readGgufMeta(write('blank-tpl.gguf', weightsKvs('   \n')), { chatTemplate: true });
    expect(meta.chatTemplate).toBe(false);
  });

  test('unasked template stays undefined, so a cheap scan never warns', () => {
    const meta = readGgufMeta(write('unasked.gguf', weightsKvs(TEMPLATE)));
    expect(meta.chatTemplate).toBeUndefined();
    expect(meta.layers).toBe(24);
  });
});

describe('GGUF adapter fact', () => {
  test('general.type=adapter + adapter.type=lora reads as a LoRA adapter', () => {
    const meta = readGgufMeta(write('lora.gguf', [
      { key: 'general.architecture', type: 'string', value: 'qwen4exp' },
      { key: 'general.type', type: 'string', value: 'adapter' },
      { key: 'adapter.type', type: 'string', value: 'lora' },
    ]));
    expect(meta.adapter).toBe('lora');
  });

  test('a non-LoRA adapter is marked other, not lora', () => {
    const meta = readGgufMeta(write('loha.gguf', [
      { key: 'general.architecture', type: 'string', value: 'qwen4exp' },
      { key: 'general.type', type: 'string', value: 'adapter' },
      { key: 'adapter.type', type: 'string', value: 'loha' },
    ]));
    expect(meta.adapter).toBe('other');
  });

  test('weights carry no adapter tag', () => {
    expect(readGgufMeta(write('plain.gguf', weightsKvs())).adapter).toBeUndefined();
  });
});

describe('GGUF control-vector fact', () => {
  test('architecture controlvector reads layer count and model hint', () => {
    const meta = readGgufMeta(write('cvec.gguf', [
      { key: 'general.architecture', type: 'string', value: 'controlvector' },
      { key: 'controlvector.layer_count', type: 'uint32', value: 29 },
      { key: 'controlvector.model_hint', type: 'string', value: 'qwen4exp' },
      { key: 'controlvector.per_stream', type: 'uint32', value: 1 },
    ]));
    expect(meta.control).toEqual({ layers: 29, hint: 'qwen4exp' });
  });

  test('a vector without geometry still reads as a control vector', () => {
    const meta = readGgufMeta(write('cvec-bare.gguf', [
      { key: 'general.architecture', type: 'string', value: 'controlvector' },
    ]));
    expect(meta.control).toEqual({});
  });

  test('weights are not control vectors', () => {
    expect(readGgufMeta(write('plain2.gguf', weightsKvs())).control).toBeUndefined();
  });
});

describe('GGUF file-type fact', () => {
  test('a header file_type names the quant a filename would carry', () => {
    expect(ggufFileTypeTag(15)).toBe('Q4_K_M');
    expect(ggufFileTypeTag(28)).toBe('IQ2_S');
    expect(ggufFileTypeTag(32)).toBe('BF16');
  });

  test('a removed type, GUESSED or an absent one names nothing', () => {
    expect(ggufFileTypeTag(4)).toBeNull();
    expect(ggufFileTypeTag(33)).toBeNull();
    expect(ggufFileTypeTag(1024)).toBeNull();
    expect(ggufFileTypeTag(undefined)).toBeNull();
  });
});
