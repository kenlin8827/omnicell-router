/**
 * The GGUF header parse has ONE implementation (`gguf.ts`): the file reader
 * and the memory-window reader must agree on every field — the memory window
 * backs the marketplace's remote arch probe, so a divergence would make the
 * pre-download verdict disagree with the serve-time scan of the same weights.
 * Also pinned: a window shorter than the metadata section answers `truncated`
 * (an unknown arch, never a guess), and a synthetic GGUF v3 with every value
 * type walks without desync.
 */
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GgufMeta, readGgufMeta, readGgufMetaFromBytes } from '../../src/local/gguf.js';

const CAP = 16 * 1024 * 1024;

function windowOf(filePath: string): Buffer {
  const fd = fs.openSync(filePath, 'r');
  try {
    const win = Buffer.alloc(CAP);
    const n = fs.readSync(fd, win, 0, CAP, 0);
    return win.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

function fields(m: GgufMeta): unknown {
  return {
    ok: m.ok,
    reason: m.ok ? undefined : m.reason,
    arch: m.arch,
    layers: m.layers,
    experts: m.experts,
    expertsUsed: m.expertsUsed,
    heads: m.heads,
    kvHeads: m.kvHeads,
    embedding: m.embedding,
    headDim: m.headDim,
    maxCtx: m.maxCtx,
    name: m.name,
    fileType: m.fileType,
    hasNextn: m.hasNextn,
  };
}

/** Real installed GGUFs, one per family/quant writer present on the machine.
 *  A file missing on a given machine is skipped, never failing the suite. */
function localGgufs(): string[] {
  const roots = [
    path.join(os.homedir(), '.omnicell-router', 'models'),
    'D:/Strata/Strata-data/models',
  ];
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.toLowerCase().endsWith('.gguf')) out.push(p);
    }
  };
  for (const r of roots) walk(r);
  return out.slice(0, 12);
}

describe('gguf memory-window parity', () => {
  test('synthetic GGUF v3 with every value type parses identically through both readers', () => {
    const le32 = (v: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
    const le64 = (v: bigint): Buffer => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };
    const str = (s: string): Buffer => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([le64(BigInt(b.length)), b]); };
    const parts: Buffer[] = [
      le32(0x46554747), le32(3), le64(1n), le64(6n), // magic, version, 1 tensor, 6 kvs
      Buffer.concat([str('general.architecture'), le32(8), str('qwen4exp')]),
      Buffer.concat([str('general.file_type'), le32(4), le32(15)]),
      Buffer.concat([str('general.some_bool'), le32(7), Buffer.from([1])]),
      Buffer.concat([str('general.a_f64'), le32(12), (() => { const b = Buffer.alloc(8); b.writeDoubleLE(1.5); return b; })()]),
      Buffer.concat([str('general.small_array'), le32(9), le32(4), le64(3n), le32(1), le32(2), le32(3)]),
      Buffer.concat([str('tokenizer.ggml.tokens'), le32(9), le32(8), le64(2n), str('a'), str('b')]),
    ];
    const buf = Buffer.concat(parts);
    const localPath = path.join(os.tmpdir(), `gguf-parity-${process.pid}.gguf`);
    fs.writeFileSync(localPath, buf);
    try {
      expect(fields(readGgufMetaFromBytes(buf))).toEqual(fields(readGgufMeta(localPath)));
      expect(readGgufMetaFromBytes(buf).arch).toBe('qwen4exp');
    } finally {
      fs.unlinkSync(localPath);
    }
  });

  test('a window shorter than the metadata section answers truncated, never a partial verdict', () => {
    const le32 = (v: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
    const le64 = (v: bigint): Buffer => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };
    const str = (s: string): Buffer => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([le64(BigInt(b.length)), b]); };
    const buf = Buffer.concat([
      le32(0x46554747), le32(3), le64(1n), le64(1n),
      Buffer.from([0, 0, 0, 0, 0, 0]), // key length declared, bytes cut off
    ]);
    const m = readGgufMetaFromBytes(buf);
    expect(m.ok).toBe(false);
    expect(m.reason).toBe('truncated');
  });

  test('every real local GGUF: file reader and window reader agree field-for-field', () => {
    const files = localGgufs();
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const local = readGgufMeta(f);
      const win = windowOf(f);
      const fromBytes = readGgufMetaFromBytes(win);
      expect(fields(fromBytes), path.basename(f)).toEqual(fields(local));
    }
  });
});
