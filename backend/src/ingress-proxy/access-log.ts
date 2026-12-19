import type http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { EventRing, nextRingEventId, PROXY_ACCESS_RING_CAPACITY } from '../utils/event-ring.js';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { DEFAULT_PROXY_ACCESS_LOG_BODY_BYTES, DEFAULT_PROXY_ACCESS_LOG_PERSIST_DAYS } from '../config/defaults.js';
import { sanitizePlainHeadersForCapture } from '../observability/http-exchange.js';
import { PROXY_BODY_REF_RE, PROXY_DAY_FILE_RE } from './traffic-files.js';

/**
 * Ingress-proxy access log — the fourth observation ledger. Records EVERY
 * request that transits the inbound ingress proxy, including the traffic the
 * LLM interceptor does NOT claim (non-model requests: metadata fetches,
 * webhooks, plain browsing through the proxy). LLM-protocol traffic keeps its
 * rich http-exchange capture in the /traces archive and is NOT duplicated
 * here; this ledger covers only the transparent-forward path plus the
 * CONNECT tunnels that never decrypt.
 *
 * The ring is the hot view; events are ALSO persisted as daily JSONL files
 * under `<ocrHome>/ingress-proxy/access-log/` (`access-log-YYYYMMDD.jsonl`)
 * and reloaded into the ring on startup, so the console keeps history across
 * restarts. Persistence is BATCHED off the request path: rows queue in
 * memory and land as one append per day file (100 ms tick, bounded queue),
 * body decoding uses the async zlib threadpool, and spilled bodies stream to
 * a raw file instead of blocking the event loop per chunk. Auto-cleanup
 * deletes day files older than `ingressProxy.accessLog.persistDays` at
 * startup and then daily, together with their `bodies/<day>/` sidecars.
 * Bodies are bounded per side by `ingressProxy.accessLog.bodyBytes` (absent =
 * the finite default `DEFAULT_PROXY_ACCESS_LOG_BODY_BYTES`, 0 = headers only):
 * the bytes inside the cap are decoded inline, and a body that outgrows it
 * spills WHOLE to a raw body file (see BodyCapture) so full capture never
 * costs an unbounded heap. Headers
 * pass the shared credential deny-list as the request-capture archive
 * (`sanitizePlainHeadersForCapture`), and the archive's redaction policy
 * (`setCaptureSecretRedaction`) applies here too.
 *
 * Hot switch: `ingressProxy.accessLog.enabled` is re-read per request via the
 * live config ref (same hot-apply seam as ingressProxy.rules).
 */

export interface ProxyAccessEvent {
  id: string;
  ts: number;
  /** `connect` = a CONNECT tunnel (blind tunnel / MITM setup); `http` = one decrypted HTTP exchange. */
  kind: 'connect' | 'http';
  host: string;
  port: number;
  method?: string;
  /** Origin-form path for MITM transports, absolute URL for plain-proxy transports. */
  path?: string;
  status?: number;
  durationMs?: number;
  reqBytes: number;
  respBytes: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  /** bodies-dir ref (`<day>/<name>.bin`) when THAT binary body was persisted as a raw file. */
  reqBodyFile?: string;
  resBodyFile?: string;
  /** Sniffed MIME for the persisted binary body file. */
  reqBodyMime?: string;
  resBodyMime?: string;
  /** Display text of the captured request/response body (decompressed, charset-decoded; binary bodies live in files instead). */
  requestBody?: string;
  responseBody?: string;
  /** 'hex' when THAT side's stored body is a hex dump of binary content, not decoded text. */
  reqBodyFormat?: 'hex';
  resBodyFormat?: 'hex';
  /** true when either side hit the body cap and bytes were dropped. */
  truncated?: boolean;
  /** Wire protocol of the serving transport ('h1' | 'h2' | 'ws') — console protocol column. */
  wire?: string;
  /** CONNECT routing note (free-form, e.g. 'connect (blind tunnel)'). */
  note?: string;
}

/** Image container sniffing from magic bytes; everything else is octet-stream. */
function sniffMime(b: Buffer): string {
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  if (b.length >= 4 && b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00) return 'image/x-icon';
  if (b.length >= 12 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return 'application/octet-stream';
}

interface AccessLogSettings {
  enabled: boolean;
  /** Per-side inline capture cap (absent in config = the finite default); 0 = headers only. */
  bodyBytes?: number;
  persist: boolean;
  persistDays: number;
}

/**
 * Decompression bomb guard: a captured body is already capped on the wire, but
 * `gzip`/`br`/`deflate` inflate by an arbitrary factor — the inflate call needs
 * its own ceiling or a tiny hostile body becomes a multi-GB allocation.
 */
const MAX_INFLATE_BYTES = 32 * 1024 * 1024;

/**
 * Persistence batching: day-file lines are queued and written in one append
 * per batch instead of an open/write/close per exchange. The queue is bounded
 * — a burst that outruns the timer forces an immediate flush rather than
 * growing the heap, so the loss window stays at one timer tick.
 */
const PERSIST_FLUSH_DELAY_MS = 100;
const PERSIST_MAX_QUEUED_LINES = 512;
/**
 * Spill-stream queue bound. Node's WriteStream buffers whatever is written
 * while the disk drains; ignoring that would turn a fast download into an
 * unbounded heap again. Past this ceiling the capture stops and the row is
 * flagged truncated instead.
 */
const MAX_SPILL_PENDING_BYTES = 32 * 1024 * 1024;

/**
 * Body-sidecar sweep trails the day-file cutoff by one day: a sidecar is
 * stamped with the exchange's START day while its JSONL row carries the END
 * day, so a cross-midnight exchange can reference a body one day older than
 * any surviving line. One extra day on disk beats deleting bytes a live row
 * still points at.
 */
const BODY_SWEEP_GRACE_MS = 86_400_000;

const gunzipAsync = promisify(zlib.gunzip);
const brotliDecompressAsync = promisify(zlib.brotliDecompress);
const inflateAsync = promisify(zlib.inflate);
const inflateRawAsync = promisify(zlib.inflateRaw);

let settingsReader: (() => AccessLogSettings | undefined) | undefined;

/** Wired once by ingress-proxy/index.ts; reads the live config ref per event. */
export function setProxyAccessLogSettingsReader(reader: (() => AccessLogSettings | undefined) | undefined): void {
  settingsReader = reader;
}

function settings(): AccessLogSettings {
  const s = settingsReader?.();
  return {
    enabled: s?.enabled ?? false,
    // Absent in config = the finite default cap (never unlimited: this ledger
    // is fed by a full-capture proxy, so "no cap" means "whole downloads in
    // the heap"). An explicit 0 still means headers-only.
    bodyBytes: s?.bodyBytes ?? DEFAULT_PROXY_ACCESS_LOG_BODY_BYTES,
    persist: s?.persist ?? true,
    persistDays: s?.persistDays ?? DEFAULT_PROXY_ACCESS_LOG_PERSIST_DAYS,
  };
}

const ring = new EventRing<ProxyAccessEvent>(undefined, PROXY_ACCESS_RING_CAPACITY);
export function proxyAccessLogSettings(): AccessLogSettings {
  return settings();
}

export function listProxyAccessEvents(): ProxyAccessEvent[] {
  return ring.rows().reverse();
}

export function clearProxyAccessLog(): void {
  // Operator "clear" means wipe: drop the ring, day files AND body files.
  const stale = listProxyAccessEvents();
  ring.clear();
  // Unflushed rows belong to the files being wiped — never resurrect them.
  discardQueuedPersistLines();
  try {
    for (const f of persistedFiles(persistDir)) fs.unlinkSync(f);
    if (persistDir) fs.rmSync(path.join(persistDir, 'bodies'), { recursive: true, force: true });
  } catch {
    // Best effort — the ring is already clear.
  }
  removeBodyFiles(stale.flatMap((e) => [e.reqBodyFile, e.resBodyFile]));
}

/**
 * Drop these rows from the LIVE ring only — the live view's "clear". Day
 * files, body sidecars and the history scope stay intact; the caller records
 * the matching tombstones (observability/traffic-live-hidden.ts) so the rows
 * are not served again by the live read (including after a ring replay).
 */
export function forgetProxyAccessRingEvents(ids: string[]): number {
  let removed = 0;
  for (const id of ids) if (ring.remove(id)) removed++;
  return removed;
}

function append(ev: ProxyAccessEvent): void {
  ring.append(ev);
  persistEvent(ev);
}

// ── disk persistence ────────────────────────────────────────────────────────

let persistDir: string | null = null;

/** Wired once by ingress-proxy/index.ts with `<ocrHome>/ingress-proxy/access-log/`. */
export function setProxyAccessLogPersistDir(dir: string): void {
  persistDir = dir;
  fs.mkdirSync(dir, { recursive: true });
}

/** The live persist root — the history-delete worker receives it via workerData. */
export function proxyAccessLogPersistDir(): string | null {
  return persistDir;
}

// ── raw binary body files ───────────────────────────────────────────────────
// Binary bodies do NOT go inline as hex text: they are written as raw files
// under `<dir>/bodies/<day>/<event>-<side>.bin` and referenced from the
// JSONL / ring row. The console fetches them through readProxyAccessBodyFile.

const dayStamp = (ts: number): string => new Date(ts).toISOString().slice(0, 10).replace(/-/g, '');

/** UTC midnight of a `YYYYMMDD` stamp; NaN when the stamp is not a real date. */
const dayStampTs = (stamp: string): number =>
  Date.parse(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T00:00:00Z`);

/** Absolute path + ring ref (`<day>/<name>.bin`) of one persisted body file. */
function bodyFileTarget(id: string, ts: number, side: 'req' | 'res'): { path: string; ref: string } {
  const day = dayStamp(ts);
  const name = `${id}-${side}.bin`;
  return { path: path.join(persistDir!, 'bodies', day, name), ref: `${day}/${name}` };
}

async function writeBodyFile(id: string, ts: number, side: 'req' | 'res', buf: Buffer): Promise<string> {
  const target = bodyFileTarget(id, ts, side);
  fs.mkdirSync(path.dirname(target.path), { recursive: true });
  await fs.promises.writeFile(target.path, buf);
  return target.ref;
}

/**
 * Absolute path of a persisted body, validated against the ref grammar (a
 * hand-crafted ref cannot walk out of the bodies tree). The console streams
 * this path; nothing else may address the directory.
 */
export function proxyAccessBodyPath(ref: string): string | null {
  if (!persistDir) return null;
  const m = PROXY_BODY_REF_RE.exec(ref);
  if (!m) return null;
  return path.join(persistDir, 'bodies', m[1], `${m[2]}.bin`);
}

/** Console-side fetch of a persisted binary body; null when missing/invalid. */
export function readProxyAccessBodyFile(ref: string): Buffer | null {
  const abs = proxyAccessBodyPath(ref);
  if (!abs) return null;
  try {
    return fs.readFileSync(abs);
  } catch {
    return null;
  }
}

function removeBodyFiles(refs: (string | undefined)[]): void {
  for (const ref of refs) {
    if (!ref) continue;
    const m = PROXY_BODY_REF_RE.exec(ref);
    if (!m) continue;
    try {
      fs.unlinkSync(path.join(persistDir!, 'bodies', m[1], `${m[2]}.bin`));
    } catch {
      // Best effort.
    }
  }
}

const dayFile = (dir: string, ts: number): string =>
  path.join(dir, `access-log-${dayStamp(ts)}.jsonl`);

function persistedFiles(dir: string | null): string[] {
  if (!dir) return [];
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => PROXY_DAY_FILE_RE.test(f))
      .map((f) => path.join(dir, f))
      .sort();
  } catch {
    return [];
  }
}

// ── history queries (persisted day JSONL) ──────────────────────────────────

export interface ProxyAccessHistoryOptions {
  /** Optional server-side filters — each optional, AND-combined. */
  kind?: string;
  method?: string;
  status?: string;
  host?: string;
}

const matchHistoryFilter = (ev: ProxyAccessEvent, o: ProxyAccessHistoryOptions): boolean => {
  if (o.kind && ev.kind !== o.kind) return false;
  if (o.method && ev.method !== o.method) return false;
  if (o.status && String(ev.status ?? '') !== o.status) return false;
  if (o.host && ev.host !== o.host) return false;
  return true;
};

/** Read one day file's lines newest-first; a torn last line is skipped. */
function readDayLines(file: string): ProxyAccessEvent[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: ProxyAccessEvent[] = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      out.push(JSON.parse(s) as ProxyAccessEvent);
    } catch {
      // Torn tail (crash mid-append) — skip.
    }
  }
  return out.reverse();
}

/**
 * The FULL filtered proxy-access history, newest-first — the input of the
 * console's FEDERATED history query, which interleaves these rows with the
 * plugin traffic feeds and pages the merge (exact total = all sources).
 * Retention is thousands of rows at most, so a full materialization per
 * request is cheap; bodies never leave the files here.
 */
export async function readProxyAccessHistory(opts: ProxyAccessHistoryOptions = {}): Promise<ProxyAccessEvent[]> {
  await flushPersistedLines();
  const out: ProxyAccessEvent[] = [];
  for (const file of persistedFiles(persistDir).reverse()) { // newest day first
    for (const ev of readDayLines(file)) {
      if (matchHistoryFilter(ev, opts)) out.push(ev);
    }
  }
  return out;
}

interface QueuedLine {
  file: string;
  line: string;
}

let persistQueue: QueuedLine[] = [];
let persistTimer: ReturnType<typeof setTimeout> | undefined;
/** FIFO chain: batches complete in enqueue order (an append issued later must
 *  never land before one issued earlier — the day file is an audit trail). */
let persistChain: Promise<void> = Promise.resolve();

function schedulePersistFlush(): void {
  if (persistTimer !== undefined) return;
  persistTimer = setTimeout(() => {
    persistTimer = undefined;
    void flushPersistedLines();
  }, PERSIST_FLUSH_DELAY_MS);
  persistTimer.unref?.();
}

function groupByFile(batch: QueuedLine[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const { file, line } of batch) {
    const lines = groups.get(file);
    if (lines) lines.push(line);
    else groups.set(file, [line]);
  }
  return groups;
}

/**
 * Write every queued row, grouped into ONE append per day file, in call
 * order. Resolves once the batch reached disk; failures are swallowed —
 * observability never breaks the proxy path.
 */
function flushPersistedLines(): Promise<void> {
  if (persistTimer !== undefined) {
    clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  if (persistQueue.length > 0) {
    const batch = persistQueue;
    persistQueue = [];
    for (const [file, lines] of groupByFile(batch)) {
      const data = lines.join('');
      persistChain = persistChain
        .then(() => fs.promises.appendFile(file, data, 'utf8'))
        .catch(() => {});
    }
  }
  return persistChain;
}

/** Test seam: resolves when every queued row has reached the disk. */
export function flushProxyAccessLogPersistence(): Promise<void> {
  return flushPersistedLines();
}

/**
 * Last-chance flush for the process 'exit' handler (Node allows only sync
 * code there). A batch already handed to the async chain cannot be awaited
 * here — the honest loss bound at exit is one in-flight batch.
 */
export function flushProxyAccessLogPersistenceSync(): void {
  if (persistTimer !== undefined) {
    clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  if (persistQueue.length === 0) return;
  const batch = persistQueue;
  persistQueue = [];
  for (const [file, lines] of groupByFile(batch)) {
    try {
      fs.appendFileSync(file, lines.join(''));
    } catch {
      // Best effort at exit.
    }
  }
}

function discardQueuedPersistLines(): void {
  if (persistTimer !== undefined) {
    clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  persistQueue = [];
}

function persistEvent(ev: ProxyAccessEvent): void {
  if (!persistDir || !settings().persist) return;
  let line: string;
  try {
    line = JSON.stringify(ev) + '\n';
  } catch {
    return;
  }
  persistQueue.push({ file: dayFile(persistDir, ev.ts), line });
  if (persistQueue.length >= PERSIST_MAX_QUEUED_LINES) void flushPersistedLines();
  else schedulePersistFlush();
}

/**
 * Reload persisted events into the ring and start the daily cleanup that
 * deletes day files (and their body-sidecar directories) older than
 * `persistDays`. Only the NEWEST
 * PROXY_ACCESS_RING_CAPACITY rows are parsed: the ring cannot hold more, so
 * scanning the whole retention window (7 days by default) at boot would pay
 * for history it immediately evicts. Windows replay OLDEST-first in
 * chronological line order (newer days are read backwards from the last
 * line), since EventRing.append trims the EARLIEST-appended rows.
 */
let initializedPersistDir: string | null = null;
let retentionSweepTimer: NodeJS.Timeout | null = null;

export function initProxyAccessLogPersistence(): void {
  if (!persistDir) return;
  // ONE init per directory: a repeated start in the same process (the ingress
  // lifecycle's restart / reconcile re-runs startIngressProxy) must not
  // re-append the persisted history into a ring that already holds it, nor
  // stack another 24h sweeper. A DIFFERENT directory re-inits deliberately —
  // only tests do that, and each expects a fresh sweep of its own root.
  if (initializedPersistDir === persistDir) return;
  initializedPersistDir = persistDir;
  const windows: ProxyAccessEvent[][] = [];
  let need = PROXY_ACCESS_RING_CAPACITY;
  for (const f of persistedFiles(persistDir).reverse()) { // newest day first
    if (need <= 0) break;
    const events = readDayLines(f); // newest first, torn tail skipped
    const take = events.slice(0, need);
    need -= take.length;
    windows.unshift(take.reverse()); // back to chronological order
  }
  for (const ev of windows.flat()) ring.append(ev);
  const cleanup = (): void => {
    const dir = persistDir;
    if (!dir) return;
    const cutoff = Date.now() - settings().persistDays * 86_400_000;
    for (const f of persistedFiles(dir)) {
      const m = /access-log-(\d{8})\.jsonl$/.exec(f);
      if (!m) continue;
      const dayTs = dayStampTs(m[1]);
      if (Number.isFinite(dayTs) && dayTs < cutoff) {
        try {
          fs.unlinkSync(f);
        } catch {
          // Already gone or locked — next sweep retries.
        }
      }
    }
    // A body sidecar is reachable only through JSONL rows (its own day's, or
    // the next day's for a cross-midnight exchange), so it must not outlive
    // them — the grace above covers the one-day stamp skew.
    const bodiesRoot = path.join(dir, 'bodies');
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(bodiesRoot, { withFileTypes: true });
    } catch {
      return;
    }
    const bodyCutoff = cutoff - BODY_SWEEP_GRACE_MS;
    for (const ent of entries) {
      if (!ent.isDirectory() || !/^\d{8}$/.test(ent.name)) continue;
      const dayTs = dayStampTs(ent.name);
      if (!Number.isFinite(dayTs) || dayTs >= bodyCutoff) continue;
      try {
        fs.rmSync(path.join(bodiesRoot, ent.name), { recursive: true, force: true });
      } catch {
        // Best effort — next sweep retries.
      }
    }
  };
  cleanup();
  if (retentionSweepTimer) clearInterval(retentionSweepTimer);
  retentionSweepTimer = setInterval(cleanup, 24 * 3600_000);
  retentionSweepTimer.unref();
}

/** Record one CONNECT tunnel decision (no decrypted content exists). */
export function recordProxyConnect(args: {
  host: string;
  port: number;
  note: string;
}): void {
  if (!settings().enabled) return;
  append({
    id: nextRingEventId('pa-', Date.now()),
    ts: Date.now(),
    kind: 'connect',
    host: args.host,
    port: args.port,
    reqBytes: 0,
    respBytes: 0,
    note: args.note,
  });
}

/**
 * Record one FINISHED blind tunnel — the byte totals a `connect` decision row
 * cannot know yet.
 *
 * A tunnel is opaque on purpose (ADR-0020: TCP is passthrough-only), so the
 * counts and the lifetime are the entire observation. Without them "the tunnel
 * was opened" and "the tunnel carried nothing for six hours" look identical on
 * the console.
 */
export function recordProxyTunnel(args: {
  host: string;
  port: number;
  note: string;
  reqBytes: number;
  respBytes: number;
  durationMs: number;
}): void {
  if (!settings().enabled) return;
  const now = Date.now();
  append({
    id: nextRingEventId('pa-', now),
    ts: now,
    kind: 'connect',
    host: args.host,
    port: args.port,
    reqBytes: args.reqBytes,
    respBytes: args.respBytes,
    durationMs: args.durationMs,
    note: args.note,
  });
}

/**
 * A live tap on one non-intercepted HTTP exchange. The forwarders feed it
 * request/response chunks; `finish` lands the ring row exactly once.
 */
const BINARY_CT_RE = /^(?:image|audio|video|font)\//i;

/** Binary content types beyond the media families (framed / object formats). */
const BINARY_CT_EXTRA_RE = /octet-stream|protobuf|msgpack|cbor|grpc/i;

function isBinaryBody(buf: Buffer, contentType: string | undefined): boolean {
  if (contentType && (BINARY_CT_RE.test(contentType) || BINARY_CT_EXTRA_RE.test(contentType))) return true;
  // NUL byte in the sampled window — text decoders never emit NUL for real text.
  return buf.subarray(0, 4096).includes(0);
}

/** Canonical 16-bytes-per-row hex dump: offset, hex cells, ASCII gutter. */
function toHexDump(buf: Buffer): string {
  const rows: string[] = [];
  for (let off = 0; off < buf.length; off += 16) {
    const slice = buf.subarray(off, off + 16);
    const hex = [...slice].map((b) => b.toString(16).padStart(2, '0'));
    const cells: string[] = [];
    for (let i = 0; i < 16; i += 8) cells.push(hex.slice(i, i + 8).join(' ').padEnd(23, ' '));
    const ascii = [...slice].map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
    rows.push(`${off.toString(16).padStart(8, '0')}  ${cells.join('  ')}  |${ascii}|`);
  }
  return rows.join('\n');
}

/** First value of a header (case-insensitive), or undefined when absent. */
function headerValue(headers: http.IncomingHttpHeaders | undefined, name: string): string | undefined {
  const v = headers?.[name];
  const first = Array.isArray(v) ? v[0] : v;
  return typeof first === 'string' ? first.toLowerCase() : undefined;
}

/** Charset label from a Content-Type header, kept when it looks like a valid decoder label. */
function charsetOf(contentType: string | undefined): string | undefined {
  const m = /charset\s*=\s*"?([a-z0-9_-]+)"?/i.exec(contentType ?? '');
  const label = m?.[1];
  return label && /^[a-z0-9_-]+$/i.test(label) ? label : undefined;
}

/**
 * One captured body, display-ready. `hex` marks binary content: the text is
 * a hex dump of the raw (decompressed) bytes instead of decoded text.
 */
interface DecodedBody {
  text?: string;
  hex?: boolean;
  /** Raw (decompressed) bytes — set for binary bodies so they can hit disk. */
  bytes?: Buffer;
  mime?: string;
}

/**
 * Decode a captured body for display. Compressed bodies (gzip / deflate /
 * br) are decompressed first — raw compressed bytes would land in the log
 * as mojibake. Decompression only applies to a COMPLETE body: a body cut at
 * the capture cap cannot be inflated, so it falls back to the raw bytes.
 * Binary content (media types, framed formats, or anything containing NUL)
 * becomes a hex dump capped only when a bodyBytes cap is configured; text is
 * decoded with the declared charset when Node supports it (utf-8 fallback).
 */
async function decodeCaptureBody(parts: Buffer[], cap: number, encoding: string | undefined, contentType: string | undefined, truncated: boolean): Promise<DecodedBody> {
  if (parts.length === 0) return { text: undefined };
  let buf = Buffer.concat(parts);
  try {
    if (!truncated && buf.length > 0) {
      // Async zlib runs on the libuv threadpool: inflating a compressed body
      // must never block the event loop that is also forwarding the proxy.
      const inflate = { maxOutputLength: MAX_INFLATE_BYTES };
      if (encoding === 'gzip' || encoding === 'x-gzip') buf = await gunzipAsync(buf, inflate);
      else if (encoding === 'br') buf = await brotliDecompressAsync(buf, inflate);
      else if (encoding === 'deflate') {
        try {
          buf = await inflateAsync(buf, inflate);
        } catch {
          buf = await inflateRawAsync(buf, inflate);
        }
      }
    }
  } catch {
    // Truncated or corrupt stream — keep the raw bytes as-is.
  }
  if (isBinaryBody(buf, contentType)) {
    return { hex: true, bytes: buf, mime: sniffMime(buf) };
  }
  if (buf.length > cap) buf = buf.subarray(0, cap);
  try {
    return { text: new TextDecoder(charsetOf(contentType) ?? 'utf-8').decode(buf) };
  } catch {
    return { text: buf.toString('utf8') };
  }
}

/**
 * One side's captured body: decoded inline content, or a raw body-file ref
 * when the capture outgrew the inline cap (see BodyCapture).
 */
interface CapturedSide {
  text?: string;
  hex?: boolean;
  bytes?: Buffer;
  mime?: string;
  fileRef?: string;
  fileMime?: string;
  truncated: boolean;
}

/**
 * Bounded body capture for ONE side of an exchange.
 *
 * `cap` is the INLINE budget (finite by default — DEFAULT_PROXY_ACCESS_LOG_BODY_BYTES):
 * the bytes that fit are buffered for the decoded text/hex rendering the
 * console shows. The moment a body outgrows the cap, the WHOLE body (buffered
 * prefix + the rest) is spilled to a raw body file and every later chunk is
 * appended straight to disk — full capture without an unbounded heap. With no
 * disk sink (persistence off) the tail is dropped and the row is marked
 * truncated.
 */
class BodyCapture {
  private parts: Buffer[] = [];
  private buffered = 0;
  private total = 0;
  private spilled = false;
  private spillStream: fs.WriteStream | undefined;
  private spillRef: string | undefined;
  private spillMime: string | undefined;
  private spillClosed: Promise<void> = Promise.resolve();
  private truncated = false;

  constructor(
    private readonly cap: number,
    private readonly spill?: { id: string; ts: number; side: 'req' | 'res' }
  ) {}

  get byteCount(): number {
    return this.total;
  }

  push(chunk: Buffer): void {
    this.total += chunk.length;
    if (this.cap === 0) return; // headers-only capture
    if (this.spilled) {
      const stream = this.spillStream;
      if (!stream || stream.destroyed) {
        this.truncated = true; // the spill died mid-body — the tail is gone
        return;
      }
      if (stream.writableLength + chunk.length > MAX_SPILL_PENDING_BYTES) {
        // Upstream outran the disk: stop capturing rather than queue the
        // whole body in the heap (the same bound the inline cap promises).
        this.truncated = true;
        this.spillStream = undefined;
        stream.destroy();
        return;
      }
      stream.write(chunk);
      return;
    }
    if (this.buffered + chunk.length <= this.cap) {
      this.parts.push(chunk);
      this.buffered += chunk.length;
      return;
    }
    if (this.openSpill()) {
      this.spillStream!.write(chunk);
      return;
    }
    // No disk sink: keep what fits the cap, drop the tail, flag the row.
    const room = this.cap - this.buffered;
    if (room > 0) {
      this.parts.push(chunk.subarray(0, room));
      this.buffered += room;
    }
    this.truncated = true;
  }

  /** Decode this side: inline text/hex, or a raw body-file ref. Resolves once
   *  a spilled/raw body file is fully on disk, so the JSONL row that
   *  references it can never point at a half-written file. */
  async finish(encoding: string | undefined, contentType: string | undefined): Promise<CapturedSide> {
    if (this.spilled) {
      await this.endSpill();
      return { fileRef: this.spillRef, fileMime: this.spillMime, truncated: this.truncated };
    }
    const body = await decodeCaptureBody(this.parts, this.cap, encoding, contentType, this.truncated);
    if (body.hex && body.bytes) {
      // Binary content: a persisted body lands as a raw file, never inline.
      if (this.spill && persistDir) {
        try {
          const ref = await writeBodyFile(this.spill.id, this.spill.ts, this.spill.side, body.bytes);
          return { fileRef: ref, fileMime: body.mime, truncated: this.truncated };
        } catch {
          // Fall through to the inline hex dump.
        }
      }
      return { hex: true, bytes: body.bytes, mime: body.mime, truncated: this.truncated };
    }
    return { text: body.text, truncated: this.truncated };
  }

  /** Open the spill file and hand the buffered prefix to its stream. */
  private openSpill(): boolean {
    if (!this.spill || !persistDir) return false;
    try {
      const target = bodyFileTarget(this.spill.id, this.spill.ts, this.spill.side);
      fs.mkdirSync(path.dirname(target.path), { recursive: true });
      const stream = fs.createWriteStream(target.path);
      stream.on('error', () => {
        // Disk trouble must never break the proxy path — stop capturing.
        this.truncated = true;
      });
      this.spillClosed = new Promise<void>((resolve) => stream.once('close', resolve));
      this.spillStream = stream;
      this.spillRef = target.ref;
      if (this.buffered > 0) {
        const prefix = Buffer.concat(this.parts);
        stream.write(prefix);
        this.spillMime = sniffMime(prefix);
      }
      this.parts = [];
      this.buffered = 0;
      this.spilled = true;
      return true;
    } catch {
      this.spillStream = undefined;
      return false;
    }
  }

  /** End the spill stream and resolve once its fd is closed. */
  private endSpill(): Promise<void> {
    const stream = this.spillStream;
    if (!stream) return this.spillClosed;
    this.spillStream = undefined;
    try {
      stream.end();
    } catch {
      this.truncated = true;
      stream.destroy();
    }
    return this.spillClosed;
  }
}

export interface AccessTap {
  onReqChunk(chunk: Buffer): void;
  onResChunk(chunk: Buffer): void;
  /** Lands the ledger row. The built-in tap returns a promise that resolves
   *  once the row is in the ring (and, when a body spilled or persisted, once
   *  its file is fully written); it never rejects. Plugin taps may keep a
   *  synchronous `void` implementation — callers that only forward ignore the
   *  value either way. */
  finish(status: number | undefined, responseHeaders: http.IncomingHttpHeaders | undefined, note?: string): void | Promise<void>;
}

/** Create a tap for one decrypted exchange. Returns undefined when disabled. */
export function createAccessTap(args: {
  host: string;
  port: number;
  method: string | undefined;
  path: string;
  requestHeaders: http.IncomingHttpHeaders;
  /** Wire protocol of the serving transport ('h1' | 'h2' | 'ws') — surfaced in the
   *  row so the console's protocol column can classify without re-sniffing. */
  wire?: string;
}): AccessTap | undefined {
  const s = settings();
  if (!s.enabled) return undefined;
  const started = Date.now();
  // Row id up front: a spilled body file is named after it.
  const id = nextRingEventId('pa-', started);
  const sink = (side: 'req' | 'res'): { id: string; ts: number; side: 'req' | 'res' } | undefined =>
    s.persist && persistDir !== null ? { id, ts: started, side } : undefined;
  const cap = s.bodyBytes ?? DEFAULT_PROXY_ACCESS_LOG_BODY_BYTES;
  const reqCap = new BodyCapture(cap, sink('req'));
  const resCap = new BodyCapture(cap, sink('res'));
  return {
    onReqChunk(chunk: Buffer): void {
      reqCap.push(chunk);
    },
    onResChunk(chunk: Buffer): void {
      resCap.push(chunk);
    },
    async finish(status, responseHeaders, note): Promise<void> {
      try {
        const [reqSide, resSide] = await Promise.all([
          reqCap.finish(
            headerValue(args.requestHeaders, 'content-encoding'),
            headerValue(args.requestHeaders, 'content-type')
          ),
          resCap.finish(
            headerValue(responseHeaders, 'content-encoding'),
            headerValue(responseHeaders, 'content-type')
          ),
        ]);
        const ev: ProxyAccessEvent = {
          id,
          ts: started,
          kind: 'http',
          wire: args.wire,
          host: args.host,
          port: args.port,
          method: args.method,
          path: args.path,
          status,
          durationMs: Date.now() - started,
          reqBytes: reqCap.byteCount,
          respBytes: resCap.byteCount,
          requestHeaders: sanitizePlainHeadersForCapture(args.requestHeaders),
          responseHeaders: sanitizePlainHeadersForCapture(responseHeaders as Record<string, string | string[] | undefined>),
          truncated: reqSide.truncated || resSide.truncated,
          note,
        };
        for (const [side, fileKey, mimeKey, textKey, formatKey] of [
          [reqSide, 'reqBodyFile', 'reqBodyMime', 'requestBody', 'reqBodyFormat'],
          [resSide, 'resBodyFile', 'resBodyMime', 'responseBody', 'resBodyFormat'],
        ] as const) {
          if (side.fileRef !== undefined) {
            ev[fileKey] = side.fileRef;
            if (side.fileMime !== undefined) ev[mimeKey] = side.fileMime;
          } else if (side.hex && side.bytes) {
            // Not persisting — keep the hex dump inline in the ring.
            ev[textKey] = toHexDump(side.bytes);
            ev[formatKey] = 'hex';
          } else if (side.text !== undefined) {
            ev[textKey] = side.text;
          }
        }
        append(ev);
      } catch {
        // A broken body pipeline must still leave the exchange observable:
        // the row lands without bodies rather than vanishing.
        append({
          id,
          ts: started,
          kind: 'http',
          wire: args.wire,
          host: args.host,
          port: args.port,
          method: args.method,
          path: args.path,
          status,
          durationMs: Date.now() - started,
          reqBytes: reqCap.byteCount,
          respBytes: resCap.byteCount,
          requestHeaders: sanitizePlainHeadersForCapture(args.requestHeaders),
          responseHeaders: sanitizePlainHeadersForCapture(responseHeaders as Record<string, string | string[] | undefined>),
          truncated: true,
          note,
        });
      }
    },
  };
}
