import type http from 'node:http';
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getOcrHomeDir } from '../cli/paths.js';
import { pathnameAndQuery, sanitizePlainHeadersForCapture } from '../observability/http-exchange.js';
import { redactUpstreamBody } from '../observability/upstream-body-redaction.js';
import type { TrafficExchange } from '../plugins/types.js';

const CAPTURE_MAX_BYTES = 64 * 1024 * 1024;
const BODY_RETAIN_DAYS = 7;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const HEADER_VALUE_CAP = 512;

const lastPruneAt = new Map<string, number>();
let exchangeSeq = 0;

function nextExchangeId(): string {
  exchangeSeq = (exchangeSeq + 1) % 1_000_000;
  return `gw-${Date.now().toString(36)}-${exchangeSeq.toString(36)}`;
}

function feedRootFor(pluginId: string): string {
  return join(getOcrHomeDir(), 'plugins', 'traffic', pluginId);
}

function pruneFeed(pluginId: string, dir: string): void {
  const now = Date.now();
  if (now - (lastPruneAt.get(pluginId) ?? 0) < PRUNE_INTERVAL_MS) return;
  lastPruneAt.set(pluginId, now);
  if (!existsSync(dir)) return;
  const cutoffMs = now - BODY_RETAIN_DAYS * 86_400_000;
  const cutoffTag = new Date(cutoffMs).toISOString().slice(0, 10).replace(/-/g, '');
  try {
    for (const entry of readdirSync(dir)) {
      if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry)) continue;
      if (entry.slice(0, 10).replace(/-/g, '') < cutoffTag) {
        try {
          rmSync(join(dir, entry), { force: true });
        } catch {}
      }
    }
    const bodiesDir = join(dir, 'bodies');
    if (existsSync(bodiesDir)) {
      for (const entry of readdirSync(bodiesDir)) {
        if (/^\d{8}$/.test(entry) && entry < cutoffTag) {
          try {
            rmSync(join(bodiesDir, entry), { recursive: true, force: true });
          } catch {}
        }
      }
    }
  } catch {}
}

function sanitizeGatewayHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const filtered: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || k.startsWith(':')) continue;
    filtered[k] = v;
  }
  const sanitized = sanitizePlainHeadersForCapture(filtered);
  for (const [k, v] of Object.entries(sanitized)) {
    if (v.length > HEADER_VALUE_CAP) sanitized[k] = `${v.slice(0, HEADER_VALUE_CAP)}…`;
  }
  return sanitized;
}

function toBuffer(chunk: unknown, encoding?: BufferEncoding): Buffer | null {
  if (chunk === null || chunk === undefined || typeof chunk === 'function') return null;
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (typeof chunk === 'string') return Buffer.from(chunk, encoding ?? 'utf8');
  return null;
}

function headerRecord(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || k.startsWith(':')) continue;
    out[k] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

/** UTF-8 text only: a binary body must stay byte-identical, never rewritten as U+FFFD. */
function redactCapturedBody(buf: Buffer, headers: Record<string, string>): Buffer {
  if (buf.length === 0 || buf.includes(0)) return buf;
  const text = buf.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(buf)) return buf;
  return Buffer.from(
    redactUpstreamBody(text, { headers, maxChars: 0, collapseWhitespace: false }),
    'utf8',
  );
}

/**
 * Lazy sidecar file capture: buffers until close so UTF-8 bodies can be
 * redacted with the request headers, then writes one `.bin`. Bodyless requests
 * produce zero files. Caps at 64 MiB and marks `truncated = true`.
 */
class SidecarCapture {
  readonly ref: string;
  private readonly dir: string;
  private readonly dayTag: string;
  private readonly fileName: string;
  private readonly chunks: Buffer[] = [];
  private closed = false;
  bytes = 0;
  truncated = false;

  constructor(dir: string, day: string, id: string, side: 'req' | 'res') {
    this.dir = dir;
    this.dayTag = day.replace(/-/g, '');
    this.fileName = `${id}-${side}.bin`;
    this.ref = `${this.dayTag}/${this.fileName}`;
  }

  push(chunk: Buffer): void {
    if (this.closed || this.truncated || chunk.length === 0) return;
    if (this.bytes + chunk.length > CAPTURE_MAX_BYTES) {
      const room = CAPTURE_MAX_BYTES - this.bytes;
      if (room > 0) {
        this.chunks.push(chunk.subarray(0, room));
        this.bytes += room;
      }
      this.truncated = true;
      return;
    }
    this.chunks.push(chunk);
    this.bytes += chunk.length;
  }

  close(headers: Record<string, string>): Promise<string | undefined> {
    if (this.closed) return Promise.resolve(this.bytes > 0 ? this.ref : undefined);
    this.closed = true;
    if (this.bytes === 0) return Promise.resolve(undefined);
    try {
      const dayDir = join(this.dir, 'bodies', this.dayTag);
      if (!existsSync(dayDir)) mkdirSync(dayDir, { recursive: true });
      const redacted = redactCapturedBody(Buffer.concat(this.chunks), headers);
      this.bytes = redacted.length;
      writeFileSync(join(dayDir, this.fileName), redacted);
      return Promise.resolve(this.ref);
    } catch {
      this.truncated = true;
      return Promise.resolve(undefined);
    }
  }
}

function appendExchangeRow(dir: string, day: string, row: TrafficExchange & { id: string }): void {
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `${day}.jsonl`), `${JSON.stringify(row)}\n`, 'utf8');
  } catch {}
}

function headerContentType(headers: unknown): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === 'content-type') return String(headers[i + 1]);
    }
    return undefined;
  }
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === 'content-type' && v !== undefined) {
      return Array.isArray(v) ? v.join(', ') : String(v);
    }
  }
  return undefined;
}

/**
 * Outer traffic capture for one decrypted gateway exchange.
 *
 * Non-invasively taps request `data` emissions via `req.emit` (never calling
 * `req.on('data')`, so stream paused/flowing state is untouched) and response
 * writes via `writeHead`/`write`/`end` with an `inEnd` re-entrancy guard so
 * `res.end(chunk)` never double-records. Persists `<YYYY-MM-DD>.jsonl` and
 * lazy `bodies/<YYYYMMDD>/<id>-{req,res}.bin` under `<ocrHome>/plugins/traffic/<pluginId>/`.
 */
export async function captureGatewayExchange(
  pluginId: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  run: () => Promise<void>
): Promise<void> {
  const started = Date.now();
  const id = nextExchangeId();
  const day = new Date().toISOString().slice(0, 10);
  const dir = feedRootFor(pluginId);
  pruneFeed(pluginId, dir);

  const reqCap = new SidecarCapture(dir, day, id, 'req');
  const resCap = new SidecarCapture(dir, day, id, 'res');

  const origEmit = req.emit;
  const origWriteHead = res.writeHead;
  const origWrite = res.write;
  const origEnd = res.end;

  let writtenStatus: number | undefined;
  let writtenResCt: string | undefined;
  let inEnd = false;

  (req as unknown as { emit: (...args: unknown[]) => boolean }).emit = function (
    event: unknown,
    ...args: unknown[]
  ): boolean {
    if (event === 'data') {
      const buf = toBuffer(args[0]);
      if (buf) reqCap.push(buf);
    }
    return (origEmit as (...a: unknown[]) => boolean).apply(this, [event, ...args]);
  };

  (res as unknown as { writeHead: (...args: unknown[]) => unknown }).writeHead = function (
    statusCode: unknown,
    ...rest: unknown[]
  ): unknown {
    if (typeof statusCode === 'number') writtenStatus = statusCode;
    const headersArg = typeof rest[0] === 'string' ? rest[1] : rest[0];
    const ct = headerContentType(headersArg);
    if (ct) writtenResCt = ct;
    return (origWriteHead as (...a: unknown[]) => unknown).apply(this, [statusCode, ...rest]);
  };

  (res as unknown as { write: (...args: unknown[]) => boolean }).write = function (
    chunk: unknown,
    encodingOrCb?: unknown,
    cb?: unknown
  ): boolean {
    if (!inEnd) {
      const enc = typeof encodingOrCb === 'string' ? (encodingOrCb as BufferEncoding) : undefined;
      const buf = toBuffer(chunk, enc);
      if (buf) resCap.push(buf);
    }
    return (origWrite as (...a: unknown[]) => boolean).apply(this, [chunk, encodingOrCb, cb]);
  };

  (res as unknown as { end: (...args: unknown[]) => unknown }).end = function (
    chunk?: unknown,
    encodingOrCb?: unknown,
    cb?: unknown
  ): unknown {
    const enc = typeof encodingOrCb === 'string' ? (encodingOrCb as BufferEncoding) : undefined;
    const buf = toBuffer(chunk, enc);
    if (buf) resCap.push(buf);
    inEnd = true;
    try {
      return (origEnd as (...a: unknown[]) => unknown).apply(this, [chunk, encodingOrCb, cb]);
    } finally {
      inEnd = false;
    }
  };

  try {
    await run();
  } finally {
    req.emit = origEmit;
    res.writeHead = origWriteHead;
    res.write = origWrite;
    res.end = origEnd;

    const captureHeaders = headerRecord(req.headers);
    const [reqFile, resFile] = await Promise.all([reqCap.close(captureHeaders), resCap.close(captureHeaders)]);
    const rawAuthority = String(req.headers[':authority'] ?? req.headers.host ?? '');
    const authority = rawAuthority.split(':')[0].toLowerCase() || undefined;
    const wire: 'h1' | 'h2' = req.httpVersionMajor === 2 || req.headers[':authority'] !== undefined ? 'h2' : 'h1';
    const ctHeader = res.getHeader?.('content-type');
    const resCt =
      writtenResCt ??
      (Array.isArray(ctHeader) ? ctHeader.join(', ') : ctHeader === undefined ? undefined : String(ctHeader));
    const reqCtRaw = req.headers['content-type'];
    const reqCt = reqCtRaw === undefined ? undefined : String(reqCtRaw);

    appendExchangeRow(dir, day, {
      id,
      ts: new Date().toISOString(),
      authority,
      method: req.method,
      path: pathnameAndQuery(req.url || '/'),
      reqContentType: reqCt,
      resContentType: resCt,
      reqHeaders: sanitizeGatewayHeaders(req.headers),
      status: writtenStatus ?? res.statusCode,
      durationMs: Date.now() - started,
      wire,
      ...(reqFile ? { reqBodyFile: reqFile } : {}),
      ...(resFile ? { resBodyFile: resFile } : {}),
      reqBodyBytes: reqCap.bytes,
      resBodyBytes: resCap.bytes,
      ...(reqCap.truncated ? { reqTruncated: true } : {}),
      ...(resCap.truncated ? { resTruncated: true } : {}),
    });
  }
}
