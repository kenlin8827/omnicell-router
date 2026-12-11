/**
 * GGUF header metadata reader (Local Models).
 *
 * A .gguf file opens with a self-describing header — magic, tensor count and
 * a key/value metadata section — long before the first weight byte. Reading
 * it answers the two questions the console asks about a local file without
 * loading anything: WHICH architectures/engines can serve it
 * (`general.architecture`, MoE expert counts) and HOW it should be placed
 * (`<arch>.block_count` layers, context length, attention widths for the KV
 * cache estimate).
 *
 * The parse is sequential and bounded: scalars are collected, arrays are
 * walked element by element (the tokenizer's vocab/merges arrays dominate the
 * section and are skipped without being kept), and the whole read stops at
 * the earlier of the last kv pair, the tokenizer section, or a byte cap — a
 * corrupt or hostile file can never make this read the whole multi-GB file.
 */
import fs from 'node:fs';
import path from 'node:path';

/** The header scan never reads past this many bytes (metadata sections of
 *  real models sit well under it; the cap exists for corrupt files). */
const MAX_HEADER_BYTES = 16 * 1024 * 1024;
/** Read chunk while growing the header buffer. */
const READ_CHUNK = 1024 * 1024;

const GGUF_MAGIC = 0x46554747; // 'GGUF' little-endian

/** GGUF metadata value types (spec order). */
const T_UINT8 = 0;
const T_INT8 = 1;
const T_UINT16 = 2;
const T_INT16 = 3;
const T_UINT32 = 4;
const T_INT32 = 5;
const T_FLOAT32 = 6;
const T_BOOL = 7;
const T_STRING = 8;
const T_ARRAY = 9;
const T_UINT64 = 10;
const T_INT64 = 11;
const T_FLOAT64 = 12;

export interface GgufMeta {
  ok: boolean;
  /** Why the read failed (`not-gguf`, `truncated`, …); absent when ok. */
  reason?: string;
  /** `general.architecture` (`llama`, `qwen3moe`, …). */
  arch?: string;
  /** `general.name` when the author set one. */
  name?: string;
  /** `general.file_type` (GGML quant enum), informational. */
  fileType?: number;
  /** `<arch>.block_count` — transformer layer count. */
  layers?: number;
  /** `<arch>.context_length` — the model's trained context ceiling. */
  maxCtx?: number;
  /** `<arch>.embedding_length`. */
  embedding?: number;
  /** `<arch>.expert_count` — present only on MoE checkpoints. */
  experts?: number;
  /** `<arch>.expert_used_count` — experts active per token. */
  expertsUsed?: number;
  /** Attention head count (`<arch>.attention.head_count`). */
  heads?: number;
  /** KV head count (`<arch>.attention.head_count_kv`; GQA narrows the cache). */
  kvHeads?: number;
  /** Per-head width (`key_length`, falling back to embedding/heads). */
  headDim?: number;
  /** Token count of `tokenizer.ggml.tokens` (the vocabulary). A drafter must
   *  share the target's tokenizer: llama.cpp refuses a mismatch at load, and
   *  the gateway can refuse it earlier by comparing this number. Absent when
   *  the file carries no tokenizer section (unknown, never a mismatch). */
  vocab?: number;
  /** A metadata key contained `nextn` — the file carries MTP heads. */
  hasNextn?: boolean;
  /** The file carries llama.cpp's merged tensors (`attn_qkv_gate` and friends).
   *  Present only when the read was asked to walk the tensor directory. */
  mergedTensors?: boolean;
}

/** Scalar kv pairs collected during the scan (arrays are skipped). */
type ScalarMap = Map<string, number | string | boolean>;

/** How a header read is asked for. */
export interface GgufReadOptions {
  /** Report `vocab` by walking `tokenizer.ggml.tokens`. Off by default (the
   *  walk is megabytes of strings; only the drafter pairing needs it). */
  vocab?: boolean;
  /** Walk the tensor directory looking for llama.cpp's merged-tensor names.
   *  Off by default: the tensor records sit between the metadata section and
   *  the data section, so the walk costs one more header pass — only a
   *  pack gate needs it. */
  mergedTensors?: boolean;
}

/** The small tokenizer keys a writer emits BEFORE the `tokens` array, so a
 *  vocab read knows it may keep going instead of stopping at the first
 *  `tokenizer.*` key. An unknown ordering stops early and answers "unknown". */
const PRE_TOKENS_KEYS: ReadonlySet<string> = new Set([
  'tokenizer.ggml.model',
  'tokenizer.ggml.pre',
  'tokenizer.ggml.precompiled_charsmap',
]);

/** Cursor over the growing header buffer; `ensure` pulls more source bytes.
 *  The source is either an open file (incremental 1 MiB reads) or an
 *  in-memory window (a remote Range probe that already holds the bytes). */
class HeaderReader {
  private buf = Buffer.alloc(0);
  private pos = 0;
  private eof = false;

  constructor(private source: number | Buffer) {}

  /** Bytes consumed so far (the parse position). */
  get offset(): number {
    return this.pos;
  }

  private ensure(need: number): boolean {
    while (this.buf.length - this.pos < need) {
      if (this.eof || this.buf.length >= MAX_HEADER_BYTES) return false;
      if (Buffer.isBuffer(this.source)) {
        // The window is all we have: anything past its end is EOF.
        const take = Math.min(this.source.length, MAX_HEADER_BYTES);
        this.buf = this.buf.length === 0 ? Buffer.from(this.source.subarray(0, take)) : Buffer.concat([this.buf, this.source.subarray(this.buf.length, take)]);
        if (this.buf.length >= take) this.eof = true;
        return this.buf.length - this.pos >= need;
      }
      const want = Math.min(READ_CHUNK, MAX_HEADER_BYTES - this.buf.length);
      const chunk = Buffer.alloc(want);
      const read = fs.readSync(this.source, chunk, 0, want, this.buf.length);
      if (read <= 0) {
        this.eof = true;
        return this.buf.length - this.pos >= need;
      }
      this.buf = Buffer.concat([this.buf, chunk.subarray(0, read)]);
    }
    return true;
  }

  u8(): number | null {
    if (!this.ensure(1)) return null;
    const v = this.buf.readUInt8(this.pos);
    this.pos += 1;
    return v;
  }

  u16(): number | null {
    if (!this.ensure(2)) return null;
    const v = this.buf.readUInt16LE(this.pos);
    this.pos += 2;
    return v;
  }

  u32(): number | null {
    if (!this.ensure(4)) return null;
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  u64(): number | null {
    if (!this.ensure(8)) return null;
    const v = Number(this.buf.readBigUInt64LE(this.pos));
    this.pos += 8;
    return Number.isSafeInteger(v) ? v : null;
  }

  f64(): number | null {
    if (!this.ensure(8)) return null;
    const v = this.buf.readDoubleLE(this.pos);
    this.pos += 8;
    return v;
  }

  str(): string | null {
    const len = this.u64();
    if (len == null || len > MAX_HEADER_BYTES) return null;
    if (!this.ensure(len)) return null;
    const v = this.buf.subarray(this.pos, this.pos + len).toString('utf8');
    this.pos += len;
    return v;
  }

  /** Skip `count` raw bytes (array payloads of fixed-width scalars). */
  skip(count: number): boolean {
    if (!this.ensure(count)) return false;
    this.pos += count;
    return true;
  }
}

/** Fixed byte width of a scalar element type; null for strings (walked). */
function scalarWidth(type: number): number | null {
  switch (type) {
    case T_UINT8:
    case T_INT8:
    case T_BOOL:
      return 1;
    case T_UINT16:
    case T_INT16:
      return 2;
    case T_UINT32:
    case T_INT32:
    case T_FLOAT32:
      return 4;
    case T_UINT64:
    case T_INT64:
    case T_FLOAT64:
      return 8;
    default:
      return null;
  }
}

/** Read one scalar value; strings recurse. null = malformed/truncated. */
function readScalar(reader: HeaderReader, type: number): number | string | boolean | null {
  switch (type) {
    case T_UINT8:
    case T_BOOL:
      { const v = reader.u8(); return v == null ? null : type === T_BOOL ? v !== 0 : v; }
    case T_INT8:
      { const v = reader.u8(); return v == null ? null : v > 127 ? v - 256 : v; }
    case T_UINT16:
    case T_INT16:
      { const raw = reader.u16(); if (raw == null) return null;
        return type === T_INT16 ? (raw > 32767 ? raw - 65536 : raw) : raw; }
    case T_UINT32:
    case T_INT32:
      { const raw = reader.u32(); if (raw == null) return null;
        return type === T_INT32 ? raw | 0 : raw; }
    case T_UINT64:
    case T_INT64:
      return reader.u64();
    case T_FLOAT32:
      { const v = reader.u32(); if (v == null) return null;
        const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b.readFloatLE(0); }
    case T_FLOAT64:
      return reader.f64();
    case T_STRING:
      return reader.str();
    default:
      return null;
  }
}

/** Walk an array payload without keeping it (vocab/merges can be MBs). */
function skipArray(reader: HeaderReader, onCount?: (count: number) => void): boolean {
  const elemType = reader.u32();
  const count = reader.u64();
  if (elemType == null || count == null) return false;
  // The token array's LENGTH is the vocabulary size; the elements themselves
  // are skipped (they dominate the header and nothing else reads them).
  if (onCount) onCount(count);
  if (elemType === T_STRING) {
    for (let i = 0; i < count; i++) {
      if (reader.str() == null) return false;
    }
    return true;
  }
  const width = scalarWidth(elemType);
  if (width == null) return false;
  return reader.skip(width * count);
}
/** Tensor names llama.cpp merges into single rows (q/k/v + gate, Mamba SSM
 *  parameters, hyper-connections). Their presence means the expert rows a
 *  pack would slice start mid quant super-block. */
const MERGED_TENSOR_RE = /attn_qkv_gate|ssm_beta_alpha|hc_.*_down_inject/;

/**
 * Walk a GGUF's kv section positionally and scan the tensor directory that
 * follows it for merged-tensor names. Streams with positional reads and no
 * buffer cap: the tokenizer arrays sit between the metadata section and the
 * tensor records and run past MAX_HEADER_BYTES, so the buffered header reader
 * cannot reach the directory. Unknown (undefined) on any malformed structure —
 * never a guess.
 */
function probeMergedTensors(filePath: string): boolean | undefined {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return undefined;
  }
  try {
    let pos = 0;
    const fixed = (n: number): Buffer | null => {
      const b = Buffer.alloc(n);
      const read = fs.readSync(fd, b, 0, n, pos);
      if (read < n) return null;
      pos += n;
      return b;
    };
    const u32 = (): number | null => fixed(4)?.readUInt32LE(0) ?? null;
    const u64 = (): number | null => {
      const v = fixed(8)?.readBigUInt64LE(0);
      return v != null && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : null;
    };
    // Length-only skip: payload bytes are never read, so the vocabulary
    // arrays (megabytes) advance as a seek instead of a per-string read.
    const skipStr = (): boolean => {
      const len = u64();
      if (len == null || len > 100_000_000) return false;
      pos += len;
      return true;
    };
    const str = (): string | null => {
      const len = u64();
      if (len == null || len > 1_000_000) return null;
      const b = fixed(len);
      return b ? b.toString('utf8') : null;
    };
    const skipKv = (): boolean => {
      const type = u32();
      if (type == null) return false;
      if (type === T_STRING) return str() != null;
      if (type === T_ARRAY) {
        const elemType = u32();
        const count = u64();
        if (elemType == null || count == null || count > 100_000_000) return false;
        if (elemType === T_STRING) {
          for (let i = 0; i < count; i++) if (skipStr() == null) return false;
          return true;
        }
        const width = scalarWidth(elemType);
        if (width == null) return false;
        pos += width * count;
        return true;
      }
      const width = scalarWidth(type);
      return width != null && fixed(width) != null;
    };

    const magic = fixed(4);
    if (!magic || magic.readUInt32LE(0) !== GGUF_MAGIC) return undefined;
    const version = u32();
    if (version == null || version < 2 || version > 3) return undefined;
    const tensorCount = u64();
    const kvCount = u64();
    if (tensorCount == null || kvCount == null || kvCount > 1_000_000) return undefined;
    for (let i = 0; i < kvCount; i++) {
      if (str() == null || !skipKv()) return undefined;
    }
    // The tensor directory: names only — dims/type/offset are parsed to
    // advance and discarded. A merged tensor ends the walk at the first hit.
    for (let i = 0; i < tensorCount; i++) {
      const name = str();
      if (name == null) return undefined;
      if (MERGED_TENSOR_RE.test(name)) return true;
      const dims = u32();
      if (dims == null || dims > 8 || !fixed(dims * 8 + 4 + 8)) return undefined;
    }
    return false;
  } catch {
    return undefined;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // A close failure changes nothing.
    }
  }
}

/**
 * True when the file opens with the GGUF magic. Used by library importers that
 * resolve content-addressed blobs (Ollama) where the path has no `.gguf`
 * suffix — a four-byte read, never a full header parse.
 */
export function fileLooksLikeGguf(filePath: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return false;
  }
  try {
    const buf = Buffer.alloc(4);
    const n = fs.readSync(fd, buf, 0, 4, 0);
    if (n < 4) return false;
    return buf.readUInt32LE(0) === GGUF_MAGIC;
  } catch {
    return false;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close failures after a probe.
    }
  }
}

/**
 * A directory entry that is a regular `.gguf` file, or a symlink resolving to
 * one. The HuggingFace hub cache stores snapshot files as symlinks into
 * `blobs/` on POSIX, so `Dirent.isFile()` alone would report every GGUF in
 * that library as absent. Symlinked DIRECTORIES are deliberately not followed:
 * following them costs a whole-tree walk and can loop.
 */
export function isGgufFileEntry(dir: string, entry: fs.Dirent): boolean {
  if (!entry.name.toLowerCase().endsWith('.gguf')) return false;
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return fs.statSync(path.join(dir, entry.name)).isFile();
  } catch {
    return false;
  }
}

/**
 * Parse the metadata section of one GGUF file. Never throws: a truncated or
 * foreign file returns `{ ok: false, reason }`. The returned meta is the
 * parsed prefix view — absent fields mean the header did not declare them.
 *
 * `opts.vocab` walks the tokenizer's `tokens` array to report `vocab`. That
 * walk is megabytes of strings, so it is OFF by default: only a drafter pairing
 * needs the count, and the scan that runs on every import must stay cheap.
 */
export function readGgufMeta(filePath: string, opts?: GgufReadOptions): GgufMeta {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'open failed' };
  }
  try {
    return parseGgufHeader(new HeaderReader(fd), { ...opts, filePath });
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'parse failed' };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // A close failure after a successful read changes nothing.
    }
  }
}

/**
 * One GGUF header's metadata, parsed from a byte WINDOW (a remote Range
 * probe). The window must contain the whole metadata section up to and
 * including `general.architecture` (or the tokenizer stop rule fires first);
 * a short window answers `truncated`, the same verdict a truncated file gets
 * — an unknown arch, never a guess.
 */
export function readGgufMetaFromBytes(buf: Buffer, opts?: GgufReadOptions): GgufMeta {
  try {
    return parseGgufHeader(new HeaderReader(buf), opts);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'parse failed' };
  }
}

/** The shared header walk behind both entry points: file descriptor and
 *  memory window feed the SAME reader, so remote evidence is parsed by the
 *  code the local scan already proved in the field. */
function parseGgufHeader(reader: HeaderReader, opts?: GgufReadOptions & { filePath?: string }): GgufMeta {
  const wantVocab = opts?.vocab === true;
  const magic = reader.u32();
  if (magic == null) return { ok: false, reason: 'unreadable' };
  if (magic !== GGUF_MAGIC) return { ok: false, reason: 'not-gguf' };
  const version = reader.u32();
  if (version == null || version < 2 || version > 3) return { ok: false, reason: `unsupported-gguf-version` };
  reader.u64(); // tensor count — not needed for placement
  const kvCount = reader.u64();
  if (kvCount == null || kvCount > 1_000_000) return { ok: false, reason: 'truncated' };

  const scalars: ScalarMap = new Map();
  let hasNextn = false;
  let vocab: number | undefined;
  for (let i = 0; i < kvCount; i++) {
    const key = reader.str();
    if (key == null) return { ok: false, reason: 'truncated' };
    if (/nextn/i.test(key)) hasNextn = true;
    const type = reader.u32();
    if (type == null) return { ok: false, reason: 'truncated' };
    if (type === T_ARRAY) {
      const isTokens = wantVocab && key === 'tokenizer.ggml.tokens';
      if (!skipArray(reader, isTokens ? (count) => { vocab = count; } : undefined)) return { ok: false, reason: 'truncated' };
    } else {
      const value = readScalar(reader, type);
      if (value == null) return { ok: false, reason: 'truncated' };
      scalars.set(key, value);
    }
    // The tokenizer section is emitted last by every writer in the wild and
    // is the bulk of the section; nothing the console needs lives past it.
    // A vocab read must reach `tokenizer.ggml.tokens` first, so it continues
    // through the few small keys that precede that array.
    if (key.startsWith('tokenizer.') && scalars.has('general.architecture')) {
      if (!(wantVocab && vocab == null && PRE_TOKENS_KEYS.has(key))) break;
    }
  }
  return finishGgufMeta(
    scalars,
    { hasNextn, ...(vocab != null ? { vocab } : {}) },
    opts?.mergedTensors === true && opts?.filePath ? probeMergedTensors(opts.filePath) : undefined,
  );
}

/** Assemble the reported fields from the walked scalars (the tail both entry
 *  points share). */
function finishGgufMeta(
  scalars: ScalarMap,
  extra: { hasNextn: boolean; vocab?: number },
  mergedTensors?: boolean,
): GgufMeta {
  const arch = typeof scalars.get('general.architecture') === 'string'
    ? (scalars.get('general.architecture') as string)
    : undefined;
  const num = (key: string): number | undefined => {
    const v = scalars.get(key);
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  };
  const first = (...keys: string[]): number | undefined => {
    for (const key of keys) {
      const v = num(key);
      if (v != null) return v;
    }
    return undefined;
  };
  const prefix = arch ? `${arch}.` : '';
  const heads = arch ? first(`${prefix}attention.head_count`) : undefined;
  const embedding = arch ? first(`${prefix}embedding_length`) : undefined;
  const meta: GgufMeta = {
    ok: true,
    ...(arch ? { arch } : {}),
    ...(typeof scalars.get('general.name') === 'string' ? { name: scalars.get('general.name') as string } : {}),
    ...(num('general.file_type') != null ? { fileType: num('general.file_type') } : {}),
    ...(arch && first(`${prefix}block_count`) != null ? { layers: first(`${prefix}block_count`) } : {}),
    ...(arch && first(`${prefix}context_length`) != null ? { maxCtx: first(`${prefix}context_length`) } : {}),
    ...(embedding != null ? { embedding } : {}),
    ...(arch && first(`${prefix}expert_count`) != null ? { experts: first(`${prefix}expert_count`) } : {}),
    ...(arch && first(`${prefix}expert_used_count`) != null ? { expertsUsed: first(`${prefix}expert_used_count`) } : {}),
    ...(heads != null ? { heads } : {}),
    ...(arch && first(`${prefix}attention.head_count_kv`) != null ? { kvHeads: first(`${prefix}attention.head_count_kv`) } : {}),
  };
  const keyLen = arch ? first(`${prefix}attention.key_length`) : undefined;
  if (keyLen != null) meta.headDim = keyLen;
  else if (heads != null && embedding != null && heads > 0) meta.headDim = Math.round(embedding / heads);
  if (extra.hasNextn) meta.hasNextn = true;
  if (extra.vocab != null && extra.vocab > 0) meta.vocab = extra.vocab;
  if (mergedTensors !== undefined) meta.mergedTensors = mergedTensors;
  return meta;
}

/** Bounded memo of header reads. A header read is the only expensive part of
 *  planning a launch (the vocab walk can be megabytes), and the console asks
 *  for a plan on every control change. Keyed by path + size + mtime, so a
 *  replaced file is re-read instead of answering a stale header. */
const META_CACHE_MAX = 128;
const metaCache = new Map<string, GgufMeta>();

export function readGgufMetaCached(filePath: string, opts?: GgufReadOptions): GgufMeta {
  const abs = path.resolve(filePath);
  let stamp: string;
  try {
    const st = fs.statSync(abs);
    stamp = `${st.size}:${st.mtimeMs}`;
  } catch {
    return readGgufMeta(filePath, opts);
  }
  const cacheKey = `${abs}|${opts?.vocab === true ? 'v' : '-'}|${stamp}`;
  const hit = metaCache.get(cacheKey);
  if (hit) return hit;
  const meta = readGgufMeta(filePath, opts);
  if (metaCache.size >= META_CACHE_MAX) {
    const oldest = metaCache.keys().next();
    if (!oldest.done) metaCache.delete(oldest.value);
  }
  metaCache.set(cacheKey, meta);
  return meta;
}