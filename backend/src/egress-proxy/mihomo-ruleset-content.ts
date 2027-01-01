/**
 * Offline content decoder and paginated reader for local mihomo rule-sets (ADR-0022).
 *
 * Supports all three formats OCR downloads into `<workDir>/rulesets/`:
 * - `mrs` (MetaCubeX binary format: Zstandard-compressed `MRS\x01` with LSB-first
 *   LOUDS Trie for `domain` and merged IPv4/IPv6 ranges for `ipcidr`)
 * - `yaml` (`payload:` array)
 * - `text` (one entry per line, `#` comments stripped)
 *
 * Decoding and filtering stay server-side with a small mtime/size-keyed LRU cache
 * so inspecting large sets (e.g. 100k+ entries) never stalls the browser or
 * re-decompresses on every search keystroke. Decoding runs on a worker thread:
 * a 500 KB `.mrs` geosite set takes seconds of inflate + LOUDS decoding, which
 * on the gateway thread would stall every in-flight proxied request.
 */
import fs from 'node:fs';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import { parse as parseYaml } from 'yaml';
import { compiledSnapshotExe } from '../cli/paths.js';
import { MIHOMO_RULESET_MAX_BYTES } from '../config/defaults.js';
import type { MihomoRuleProvider, MihomoRuleProviderFormat } from '../config/types.js';
import { githubFetch } from '../utils/github.js';
import type { RuleSetDecodeRequest, RuleSetDecodeResponse } from './mihomo-ruleset-decode.worker.js';
import { ruleSetFileName, ruleSetFilePath } from './mihomo-rulesets.js';

const MRS_MAGIC = 'MRS\x01';
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
export const MAX_DECODED_ENTRIES = 2_000_000;
const MAX_DOMAIN_LENGTH = 255;
const PREVIEW_TIMEOUT_MS = 15_000;
const USER_AGENT = 'omnicell-router';
const CACHE_MAX_ENTRIES = 4;
const CACHE_IDLE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_PAGE_LIMIT = 200;
const MAX_PAGE_LIMIT = 500;

export type RuleSetContentErrorCode = 'ruleset-missing' | 'ruleset-invalid-content' | 'ruleset-download-failed';

export class RuleSetContentError extends Error {
  readonly code: RuleSetContentErrorCode;

  constructor(code: RuleSetContentErrorCode, message: string) {
    super(message);
    this.name = 'RuleSetContentError';
    this.code = code;
  }
}

export interface DecodedMrsRuleSet {
  behavior: 'domain' | 'ipcidr';
  count: number;
  entries: string[];
}

export interface MihomoRuleSetContentPage {
  id: string;
  name: string;
  behavior: MihomoRuleProvider['behavior'];
  format: MihomoRuleProviderFormat;
  file: string;
  size: number;
  updatedAt: number;
  total: number;
  filtered: number;
  offset: number;
  limit: number;
  entries: string[];
  truncated: boolean;
}

export function hasZstdMagic(buf: Uint8Array): boolean {
  return buf.length >= 4
    && buf[0] === ZSTD_MAGIC[0]
    && buf[1] === ZSTD_MAGIC[1]
    && buf[2] === ZSTD_MAGIC[2]
    && buf[3] === ZSTD_MAGIC[3];
}

/** Read Zstandard Frame_Content_Size from the first frame header if present. */
function readZstdDeclaredContentSize(buf: Uint8Array): bigint | null {
  if (!hasZstdMagic(buf) || buf.length < 5) return null;
  const fhd = buf[4];
  const fcsFlag = (fhd >> 6) & 0x03;
  const singleSegment = ((fhd >> 5) & 0x01) === 1;
  const dictIdFlag = fhd & 0x03;
  const dictIdLen = dictIdFlag === 3 ? 4 : dictIdFlag;
  const fcsLen = fcsFlag === 0 ? (singleSegment ? 1 : 0) : (1 << fcsFlag);
  if (fcsLen === 0) return null;
  const offset = 5 + (singleSegment ? 0 : 1) + dictIdLen;
  if (offset + fcsLen > buf.length) return null;
  if (fcsLen === 1) return BigInt(buf[offset]);
  const view = new DataView(buf.buffer, buf.byteOffset + offset, fcsLen);
  if (fcsLen === 2) return BigInt(view.getUint16(0, true) + 256);
  if (fcsLen === 4) return BigInt(view.getUint32(0, true));
  return view.getBigUint64(0, true);
}

function zstdDecompress(buf: Uint8Array): Buffer {
  const declaredSize = readZstdDeclaredContentSize(buf);
  if (declaredSize !== null && declaredSize > BigInt(MAX_DECOMPRESSED_BYTES)) {
    throw new Error('decompressed .mrs rule-set exceeds 128MB limit');
  }
  const nodeZstd = (zlib as unknown as {
    zstdDecompressSync?: (input: Uint8Array, options?: { maxOutputLength?: number }) => Buffer;
  }).zstdDecompressSync;
  if (typeof nodeZstd === 'function') {
    try {
      const out = nodeZstd(buf, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
      if (out.byteLength > MAX_DECOMPRESSED_BYTES) {
        throw new Error('decompressed .mrs rule-set exceeds 128MB limit');
      }
      return out;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        throw new Error('decompressed .mrs rule-set exceeds 128MB limit');
      }
      throw err;
    }
  }
  const bunRuntime = (globalThis as { Bun?: { zstdDecompressSync?: (input: Uint8Array) => Uint8Array } }).Bun;
  if (typeof bunRuntime?.zstdDecompressSync === 'function') {
    const out = bunRuntime.zstdDecompressSync(buf);
    if (out.byteLength > MAX_DECOMPRESSED_BYTES) {
      throw new Error('decompressed .mrs rule-set exceeds 128MB limit');
    }
    return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
  }
  throw new Error('Zstandard decompression is unavailable in this runtime');
}

function readSafeCount(raw: Buffer, offset: number, label: string): number {
  if (offset + 8 > raw.length) throw new Error(`truncated .mrs ${label}`);
  const value = raw.readBigInt64BE(offset);
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`invalid .mrs ${label}`);
  }
  return Number(value);
}

function formatIpv4(addr: bigint): string {
  return `${(addr >> 24n) & 255n}.${(addr >> 16n) & 255n}.${(addr >> 8n) & 255n}.${addr & 255n}`;
}

/** RFC 5952 lowercase IPv6 formatting with longest zero-run compression. */
function formatIpv6(addr: bigint): string {
  const groups: string[] = [];
  for (let i = 7; i >= 0; i -= 1) {
    groups.push(((addr >> BigInt(i * 16)) & 0xffffn).toString(16));
  }
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i += 1) {
    if (groups[i] === '0') {
      if (curStart === -1) {
        curStart = i;
        curLen = 1;
      } else {
        curLen += 1;
      }
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen >= 2) {
    return `${groups.slice(0, bestStart).join(':')}::${groups.slice(bestStart + bestLen).join(':')}`;
  }
  return groups.join(':');
}

function emitRangeAsCidrs(
  start: bigint,
  end: bigint,
  bits: number,
  fmt: (addr: bigint) => string,
  out: string[],
): void {
  let cur = start;
  while (cur <= end) {
    let shift = 0;
    while (
      shift < bits
      && ((cur >> BigInt(shift)) & 1n) === 0n
      && cur + (1n << BigInt(shift + 1)) - 1n <= end
    ) {
      shift += 1;
    }
    out.push(`${fmt(cur)}/${bits - shift}`);
    if (out.length > MAX_DECODED_ENTRIES) {
      throw new Error(`decoded .mrs rule-set exceeds ${MAX_DECODED_ENTRIES} entries limit`);
    }
    cur += 1n << BigInt(shift);
  }
}

/**
 * Decode a MetaCubeX binary `.mrs` (v1) buffer into sorted Clash entries.
 * For `domain` sets, MetaCubeX stores `+.example.com` as two trie leaves
 * (`example.com` and `+.example.com`); we collapse them back to canonical
 * Clash syntax (`+.example.com` when both exist, `.example.com` when only
 * the subdomain wildcard leaf exists).
 */
export function decodeMrsRuleSet(buf: Uint8Array): DecodedMrsRuleSet {
  const raw = zstdDecompress(buf);
  if (raw.length < 21 || raw.subarray(0, 4).toString('ascii') !== MRS_MAGIC) {
    throw new Error('invalid MRS magic header');
  }
  const behaviorByte = raw[4];
  const count = readSafeCount(raw, 5, 'count');
  const extraLen = readSafeCount(raw, 13, 'extraLen');
  let pos = 21 + extraLen;
  if (pos >= raw.length) throw new Error('truncated .mrs payload');

  if (behaviorByte === 1) {
    const version = raw[pos++];
    if (version !== 1) throw new Error(`unsupported .mrs ipcidr version (${version})`);
    const numRanges = readSafeCount(raw, pos, 'range count');
    pos += 8;
    if (pos + numRanges * 32 > raw.length) throw new Error('truncated .mrs ipcidr ranges');
    const entries: string[] = [];
    for (let i = 0; i < numRanges; i += 1) {
      const from = (raw.readBigUInt64BE(pos) << 64n) | raw.readBigUInt64BE(pos + 8);
      const to = (raw.readBigUInt64BE(pos + 16) << 64n) | raw.readBigUInt64BE(pos + 24);
      pos += 32;
      if (from > to) throw new Error('invalid .mrs ipcidr range');
      const isV4 = (from >> 32n) === 0xffffn && (to >> 32n) === 0xffffn;
      if (isV4) emitRangeAsCidrs(from & 0xffffffffn, to & 0xffffffffn, 32, formatIpv4, entries);
      else emitRangeAsCidrs(from, to, 128, formatIpv6, entries);
    }
    return { behavior: 'ipcidr', count, entries };
  }

  if (behaviorByte === 0) {
    const version = raw[pos++];
    if (version !== 1) throw new Error(`unsupported .mrs domain version (${version})`);

    const leavesLen = readSafeCount(raw, pos, 'leavesLen');
    pos += 8;
    if (pos + leavesLen * 8 > raw.length) throw new Error('truncated .mrs leaves bitmap');
    const leaves = new Array<bigint>(leavesLen);
    for (let i = 0; i < leavesLen; i += 1) {
      leaves[i] = raw.readBigUInt64BE(pos);
      pos += 8;
    }

    const lbLen = readSafeCount(raw, pos, 'labelBitmapLen');
    pos += 8;
    if (pos + lbLen * 8 > raw.length) throw new Error('truncated .mrs label bitmap');
    const labelBitmap = new Array<bigint>(lbLen);
    for (let i = 0; i < lbLen; i += 1) {
      labelBitmap[i] = raw.readBigUInt64BE(pos);
      pos += 8;
    }

    const labelsLen = readSafeCount(raw, pos, 'labelsLen');
    pos += 8;
    if (pos + labelsLen > raw.length) throw new Error('truncated .mrs labels');
    const labels = raw.subarray(pos, pos + labelsLen);

    const getBit = (arr: bigint[], idx: number): boolean => {
      const wordIdx = idx >> 6;
      if (wordIdx >= arr.length) return false;
      return ((arr[wordIdx] >> BigInt(idx & 63)) & 1n) === 1n;
    };

    const nodeCount = labelsLen + 1;
    const parent = new Int32Array(nodeCount);
    parent.fill(-1);
    const edgeChar = new Uint8Array(nodeCount);
    parent[0] = -1;

    let bitIdx = 0;
    let edgeIdx = 0;
    const totalBits = lbLen * 64;
    for (let nodeId = 0; nodeId < nodeCount && bitIdx < totalBits; nodeId += 1) {
      while (bitIdx < totalBits && !getBit(labelBitmap, bitIdx)) {
        const child = edgeIdx + 1;
        // In a valid BFS LOUDS trie every child index strictly exceeds its parent.
        if (child <= nodeId || child >= nodeCount) {
          throw new Error('corrupt .mrs domain trie');
        }
        parent[child] = nodeId;
        edgeChar[child] = labels[edgeIdx];
        edgeIdx += 1;
        bitIdx += 1;
      }
      bitIdx += 1;
    }
    if (edgeIdx !== labelsLen) {
      throw new Error('corrupt .mrs domain trie (edge count mismatch)');
    }

    const rawLeaves: string[] = [];
    for (let nodeId = 1; nodeId < nodeCount; nodeId += 1) {
      if (!getBit(leaves, nodeId)) continue;
      if (rawLeaves.length >= MAX_DECODED_ENTRIES) {
        throw new Error(`decoded .mrs rule-set exceeds ${MAX_DECODED_ENTRIES} entries limit`);
      }
      const bytes: number[] = [];
      let cur = nodeId;
      let steps = 0;
      while (cur > 0) {
        steps += 1;
        if (steps > MAX_DOMAIN_LENGTH || steps > nodeCount) {
          throw new Error('corrupt .mrs domain trie (depth limit)');
        }
        const ch = edgeChar[cur];
        const nextParent = parent[cur];
        if (nextParent === -1 || ch === 0) {
          throw new Error('corrupt .mrs domain trie (invalid edge)');
        }
        bytes.push(ch);
        cur = nextParent;
      }
      rawLeaves.push(Buffer.from(bytes).toString('utf8'));
    }

    const leafSet = new Set(rawLeaves);
    const entries: string[] = [];
    for (const leaf of rawLeaves) {
      if (leaf.startsWith('+.')) {
        const bare = leaf.slice(2);
        entries.push(leafSet.has(bare) ? leaf : `.${bare}`);
        continue;
      }
      if (leafSet.has(`+.${leaf}`)) continue;
      entries.push(leaf);
    }
    entries.sort();
    return { behavior: 'domain', count, entries };
  }

  throw new Error(`unsupported .mrs behavior (${behaviorByte})`);
}

/** Validate the header and structure of a downloaded `.mrs` file without throwing. */
export function validateMrsBuffer(buf: Uint8Array): string | null {
  try {
    decodeMrsRuleSet(buf);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'invalid .mrs content';
  }
}

export function parseRuleSetContent(
  buf: Uint8Array,
  format: MihomoRuleProviderFormat,
): { entries: string[]; declaredCount?: number } {
  if (format === 'mrs') {
    const decoded = decodeMrsRuleSet(buf);
    return { entries: decoded.entries, declaredCount: decoded.count };
  }
  const text = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString('utf8').replace(/^\uFEFF/, '');
  // Every format obeys the same decoded-entry ceiling as `.mrs`: a 32 MB file
  // of minimal lines would otherwise materialize millions of entries that the
  // page reader keeps in its LRU caches and re-filters per request.
  const entries: string[] = [];
  const pushEntry = (raw: string): void => {
    const entry = raw.trim();
    if (!entry) return;
    if (entries.length >= MAX_DECODED_ENTRIES) {
      throw new Error(`decoded rule-set exceeds ${MAX_DECODED_ENTRIES} entries limit`);
    }
    entries.push(entry);
  };
  if (format === 'yaml') {
    const doc = parseYaml(text);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray((doc as Record<string, unknown>).payload)) {
      throw new Error('YAML rule-set must define a payload array');
    }
    for (const item of (doc as Record<string, unknown>).payload as unknown[]) {
      pushEntry(typeof item === 'string' ? item : String(item ?? ''));
    }
    return { entries };
  }
  // Scan lines in place so an oversized text set never builds the full
  // split array before the ceiling rejects it.
  let start = 0;
  while (start <= text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const line = text.slice(start, end).trim();
    if (line && !line.startsWith('#')) pushEntry(line);
    start = end + 1;
  }
  return { entries };
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  lastAccessMs: number;
  entries: string[];
}

interface PreviewCacheEntry {
  size: number;
  updatedAt: number;
  lastAccessMs: number;
  entries: string[];
}

const contentCache = new Map<string, CacheEntry>();
const previewCache = new Map<string, PreviewCacheEntry>();
const previewInflight = new Map<string, Promise<PreviewCacheEntry>>();
let testPreviewFetchImpl: typeof fetch | undefined;

export function setRuleSetPreviewFetchForTests(fn?: typeof fetch): void {
  testPreviewFetchImpl = fn;
}

function evictExpiredCacheEntries(now: number): void {
  for (const [key, entry] of contentCache) {
    if (now - entry.lastAccessMs > CACHE_IDLE_TTL_MS) {
      contentCache.delete(key);
    }
  }
  for (const [key, entry] of previewCache) {
    if (now - entry.lastAccessMs > CACHE_IDLE_TTL_MS) {
      previewCache.delete(key);
    }
  }
}

export function evictExpiredRuleSetContentCacheForTests(now: number): number {
  evictExpiredCacheEntries(now);
  return contentCache.size + previewCache.size;
}

/**
 * Compiled sidecar: a plain path resolved against the compiled ENTRY ROOT — a
 * snapshot cannot resolve a worker through `import.meta.url` (Bun issue
 * #16869), so the worker ships as a SECOND entrypoint
 * (`desktop/scripts/build-sidecar.ts`), and the root is the entries' common
 * directory (`backend/src`). Dev / `node dist`: the URL form, which Bun maps
 * `.js` → `.ts`.
 */
function createRuleSetDecodeWorker(request: RuleSetDecodeRequest): Worker {
  if (compiledSnapshotExe()) {
    return new Worker('./egress-proxy/mihomo-ruleset-decode.worker.ts', { workerData: request });
  }
  return new Worker(new URL('./mihomo-ruleset-decode.worker.js', import.meta.url), { workerData: request });
}

/** Decode a rule-set on a worker thread so a multi-second `.mrs` decode never
 *  blocks the gateway's event loop. The worker also performs the file read. */
function decodeEntriesOffThread(request: RuleSetDecodeRequest): Promise<string[]> {
  return new Promise<string[]>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = createRuleSetDecodeWorker(request);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      worker.removeAllListeners();
      void Promise.resolve(worker.terminate()).catch(() => undefined);
      settle();
    };
    worker.once('message', (message: RuleSetDecodeResponse) => {
      if (message?.ok && Array.isArray(message.entries)) {
        finish(() => resolve(message.entries as string[]));
        return;
      }
      finish(() => reject(new Error(message?.message || 'rule-set decode failed')));
    });
    worker.once('error', (err) => {
      finish(() => reject(err instanceof Error ? err : new Error(String(err))));
    });
    worker.once('exit', (code) => {
      if (!settled) finish(() => reject(new Error(`rule-set decode worker exited without a result (code ${code})`)));
    });
  });
}

async function getCachedEntries(fullPath: string, stat: fs.Stats, format: MihomoRuleProviderFormat): Promise<string[]> {
  const now = Date.now();
  evictExpiredCacheEntries(now);
  const existing = contentCache.get(fullPath);
  if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
    // Refresh LRU recency and idle TTL timestamp.
    existing.lastAccessMs = now;
    contentCache.delete(fullPath);
    contentCache.set(fullPath, existing);
    return existing.entries;
  }
  const entries = await decodeEntriesOffThread({ filePath: fullPath, format });
  while (contentCache.size >= CACHE_MAX_ENTRIES) {
    const oldestKey = contentCache.keys().next().value;
    if (oldestKey === undefined) break;
    contentCache.delete(oldestKey);
  }
  contentCache.set(fullPath, { mtimeMs: stat.mtimeMs, size: stat.size, lastAccessMs: now, entries });
  return entries;
}

export function resetRuleSetContentCacheForTests(): void {
  contentCache.clear();
  previewCache.clear();
  previewInflight.clear();
}

function paginateEntries(
  provider: MihomoRuleProvider,
  meta: { size: number; updatedAt: number },
  allEntries: string[],
  opts: { query?: string; offset?: number; limit?: number },
): MihomoRuleSetContentPage {
  const needle = (opts.query ?? '').trim().toLowerCase();
  const matched = needle
    ? allEntries.filter((entry) => entry.toLowerCase().includes(needle))
    : allEntries;
  const rawOffset = typeof opts.offset === 'number' && Number.isFinite(opts.offset) ? Math.floor(opts.offset) : 0;
  const offset = Math.max(0, rawOffset);
  const rawLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : DEFAULT_PAGE_LIMIT;
  const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, rawLimit));
  const slice = matched.slice(offset, offset + limit);
  return {
    id: provider.id,
    name: provider.name,
    behavior: provider.behavior,
    format: provider.format,
    file: ruleSetFileName(provider),
    size: meta.size,
    updatedAt: meta.updatedAt,
    total: allEntries.length,
    filtered: matched.length,
    offset,
    limit,
    entries: slice,
    truncated: offset + slice.length < matched.length,
  };
}

export async function readMihomoRuleSetPage(
  workDir: string,
  provider: MihomoRuleProvider,
  opts: { query?: string; offset?: number; limit?: number } = {},
): Promise<MihomoRuleSetContentPage> {
  const fullPath = ruleSetFilePath(workDir, provider);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    throw new RuleSetContentError('ruleset-missing', `rule-set file for "${provider.id}" is not downloaded`);
  }
  if (!stat.isFile() || stat.size === 0) {
    throw new RuleSetContentError('ruleset-missing', `rule-set file for "${provider.id}" is empty or missing`);
  }
  if (stat.size > MIHOMO_RULESET_MAX_BYTES) {
    throw new RuleSetContentError('ruleset-invalid-content', `rule-set file for "${provider.id}" exceeds 32MB limit`);
  }
  let allEntries: string[];
  try {
    allEntries = await getCachedEntries(fullPath, stat, provider.format);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'failed to decode rule-set content';
    throw new RuleSetContentError('ruleset-invalid-content', message);
  }
  return paginateEntries(provider, { size: stat.size, updatedAt: stat.mtimeMs }, allEntries, opts);
}

async function readBoundedResponseBody(res: Response, maxBytes: number, id: string): Promise<Buffer | null> {
  const lenHeader = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
    throw new RuleSetContentError('ruleset-download-failed', `rule-set ${id} exceeds 32MB preview limit`);
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new RuleSetContentError('ruleset-download-failed', `rule-set ${id} exceeds 32MB preview limit`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (total === 0) return null;
    return Buffer.concat(chunks, total);
  }
  const ab = await res.arrayBuffer();
  if (ab.byteLength === 0) return null;
  if (ab.byteLength > maxBytes) {
    throw new RuleSetContentError('ruleset-download-failed', `rule-set ${id} exceeds 32MB preview limit`);
  }
  return Buffer.from(ab);
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new RuleSetContentError('ruleset-download-failed', 'preview cancelled'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new RuleSetContentError('ruleset-download-failed', 'preview cancelled'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Preview a catalog rule-set on demand without adding it to config or writing
 * to `<workDir>/rulesets/`. Prefers an existing local copy when present;
 * otherwise fetches once into memory and caches decoded entries under a
 * bounded 5-minute idle-TTL LRU cache.
 */
export async function previewMihomoCatalogRuleSetPage(
  workDir: string,
  entry: MihomoRuleProvider,
  opts: {
    query?: string;
    offset?: number;
    limit?: number;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    routeKey?: 'direct' | 'node';
    configuredProviders?: readonly MihomoRuleProvider[];
  } = {},
): Promise<MihomoRuleSetContentPage> {
  // Only reuse a local file when no custom provider shadows this catalog id
  // with a different URL or format. The file is named after the configured
  // provider id, which may differ from the catalog id only by case.
  const configured = opts.configuredProviders?.find((item) => item.id.toLowerCase() === entry.id.toLowerCase());
  const shadowMatchesEntry = Boolean(configured && configured.url === entry.url && configured.format === entry.format);
  const localMatchesEntry = !configured || shadowMatchesEntry;
  if (localMatchesEntry) {
    const localProvider = shadowMatchesEntry ? configured! : entry;
    const localPath = ruleSetFilePath(workDir, localProvider);
    try {
      const stat = fs.statSync(localPath);
      if (stat.isFile() && stat.size > 0) {
        // `await` keeps the pre-existing fall-through on a local read failure.
        const page = await readMihomoRuleSetPage(workDir, localProvider, opts);
        return localProvider === entry
          ? page
          : { ...page, id: entry.id, name: entry.name, behavior: entry.behavior, format: entry.format, file: ruleSetFileName(entry) };
      }
    } catch {
      // Fall through to remote preview.
    }
  }

  const now = Date.now();
  evictExpiredCacheEntries(now);
  const cacheKey = `${entry.id}\0${entry.format}\0${entry.url}`;
  const cached = previewCache.get(cacheKey);
  if (cached) {
    cached.lastAccessMs = now;
    previewCache.delete(cacheKey);
    previewCache.set(cacheKey, cached);
    return paginateEntries(entry, { size: cached.size, updatedAt: cached.updatedAt }, cached.entries, opts);
  }

  if (opts.signal?.aborted) {
    throw new RuleSetContentError('ruleset-download-failed', 'preview cancelled');
  }

  const routeKey = opts.routeKey ?? 'direct';
  const inflightKey = `${cacheKey}\0${routeKey}`;
  let inflight = previewInflight.get(inflightKey);
  if (!inflight) {
    inflight = (async (): Promise<PreviewCacheEntry> => {
      const fetchImpl = testPreviewFetchImpl ?? opts.fetchImpl ?? fetch;
      const transport = githubFetch(fetchImpl, routeKey);
      let bytes: Buffer;
      try {
        // The GitHub transport turns any error thrown by `accept` into `null`
        // (then retries another mirror), so the oversize refusal travels as a
        // value to keep its own message instead of the generic fetch failure.
        const fetched = await transport.read<{ bytes: Buffer } | { tooLarge: true }>(
          entry.url,
          { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(PREVIEW_TIMEOUT_MS) },
          async (res) => {
            if (!res.ok) return null;
            try {
              const body = await readBoundedResponseBody(res, MIHOMO_RULESET_MAX_BYTES, entry.id);
              return body ? { bytes: body } : null;
            } catch (err) {
              if (err instanceof RuleSetContentError) {
                await res.body?.cancel().catch(() => undefined);
                return { tooLarge: true as const };
              }
              throw err;
            }
          },
        );
        if (!fetched) {
          throw new RuleSetContentError('ruleset-download-failed', `failed to fetch rule-set preview for "${entry.id}"`);
        }
        if ('tooLarge' in fetched) {
          throw new RuleSetContentError('ruleset-download-failed', `rule-set ${entry.id} exceeds 32MB preview limit`);
        }
        bytes = fetched.bytes;
      } catch (err) {
        if (err instanceof RuleSetContentError) throw err;
        const message = err instanceof Error ? err.message : String(err);
        throw new RuleSetContentError('ruleset-download-failed', `failed to fetch rule-set preview (${message})`);
      }

      let entries: string[];
      try {
        entries = await decodeEntriesOffThread({ buffer: bytes, format: entry.format });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'failed to decode rule-set content';
        throw new RuleSetContentError('ruleset-invalid-content', message);
      }

      const storedAt = Date.now();
      const record: PreviewCacheEntry = { size: bytes.byteLength, updatedAt: storedAt, lastAccessMs: storedAt, entries };
      if (previewCache.size >= CACHE_MAX_ENTRIES) {
        const oldestKey = previewCache.keys().next().value;
        if (oldestKey !== undefined) previewCache.delete(oldestKey);
      }
      previewCache.set(cacheKey, record);
      return record;
    })().finally(() => {
      previewInflight.delete(inflightKey);
    });
    previewInflight.set(inflightKey, inflight);
  }

  const record = await raceWithSignal(inflight, opts.signal);
  return paginateEntries(entry, { size: record.size, updatedAt: record.updatedAt }, record.entries, opts);
}
