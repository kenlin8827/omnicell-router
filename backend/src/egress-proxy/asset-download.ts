/**
 * Resumable release-asset downloads (ADR-0022).
 *
 * The Clash core binary and the two geo databases are tens of megabytes off a
 * GitHub release host, and a transfer that died at 99% used to lose every byte:
 * both callers buffered the whole body in memory and touched the disk only once
 * the stream had ended. This module streams to a `.part` file instead, so an
 * interrupted transfer keeps its progress and the next attempt asks the host for
 * the missing tail.
 *
 * Contract:
 * - ONE writer per asset. `withAssetLock` serialises concurrent calls for the
 *   same destination, so two console tabs cannot interleave writes into one
 *   file and rename a torn binary into place.
 * - Resume needs a validator. The sidecar (`<part>.json`) records the host's
 *   `ETag`/`Last-Modified`, the expected size and the digest, and is written
 *   BEFORE the body streams — so a process killed mid-transfer still leaves
 *   enough provenance to continue. A retry sends `Range` + `If-Range`; only a
 *   `206` appends, a `200` means the host ignored or rejected the validator and
 *   the file restarts from zero, and a `416` whose `Content-Range` confirms the
 *   recorded size means the part is already complete.
 * - A published `sha256` is verified before the caller sees success, and a
 *   mismatch destroys the part. Resume is never a way to install spliced bytes.
 * - A failure KEEPS the part (the next click continues). The exceptions are the
 *   size cap, a checksum mismatch, a stale or mismatched sidecar and an explicit
 *   re-sync — each deletes it, so a bad part can never loop the caller. An
 *   archive that downloads and verifies but will not unpack is destroyed by the
 *   caller for the same reason.
 * - `Accept-Encoding: identity` is forced: a transformed body breaks both the
 *   byte accounting and the digest comparison, and would make any stored prefix
 *   meaningless.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  GITHUB_LOW_THROUGHPUT_BYTES_PER_SEC,
  GITHUB_LOW_THROUGHPUT_WINDOW_MS,
  GITHUB_RACE_BYTES,
  GITHUB_RACE_DEADLINE_MS,
} from '../config/defaults.js';
import {
  classifyGitHubUrl,
  githubSourceIdentity,
  noteGitHubSourceFailure,
  noteGitHubSourceSuccess,
} from '../utils/github.js';

/** A part older than this is discarded, not resumed (an abandoned download is
 *  not a queue, and a stale prefix costs a conditional request to find out). */
const PART_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * A body that STOPS arriving is aborted, not awaited forever. Without this the
 * `reader.read()` promise simply never settled on a stalled CDN socket — a
 * 63 MB control bundle sat at 16 MB / 43 MB across attempts and held the
 * catalog refresh (and every console read queued behind it) until the gateway
 * restarted. The bytes already written are a valid prefix, so the next attempt
 * resumes with a `Range` request and makes progress instead of repeating.
 */
const BODY_IDLE_TIMEOUT_MS = 30_000;
const USER_AGENT = 'omnicell-router';
/** One source attempt is retried this many times (initial try included) on a
 *  TRANSIENT failure — a socket reset mid-body, a 5xx, a stalled stream — before
 *  the next source is tried or the failure is surfaced. The part keeps its
 *  bytes between attempts, so a retry asks for the tail only. */
const SEQUENTIAL_ATTEMPTS = 4;
const SEQUENTIAL_RETRY_BASE_MS = 1_000;
const SEQUENTIAL_RETRY_MAX_MS = 15_000;
let sequentialAttempts = SEQUENTIAL_ATTEMPTS;
let sequentialRetryBaseMs = SEQUENTIAL_RETRY_BASE_MS;
let sequentialRetryMaxMs = SEQUENTIAL_RETRY_MAX_MS;

export type AssetDownloadCode =
  | 'download-failed'
  | 'download-incomplete'
  | 'download-too-large'
  | 'download-aborted'
  | 'checksum-failed'
  | 'write-failed';

export interface AssetSidecar {
  /** The asset URL the bytes were fetched from; a different URL is a different file. */
  url: string;
  /** Whole-asset size in bytes as the host reported it; 0 = unknown. */
  size: number;
  etag?: string;
  lastModified?: string;
  sha256?: string;
  savedAt: number;
  /** Source URL that wrote the part; absent on a sidecar written before ADR-0048. */
  source?: string;
}

export interface AssetDownloadOptions {
  url: string;
  /** Absolute path of the in-progress file. Its sidecar is `<path>.json`. */
  partPath: string;
  fetchImpl: typeof fetch;
  /** Ceiling for the WHOLE asset, resumed prefix included. */
  maxBytes: number;
  /** Lowercase hex sha256 when the host published one (the release API does). */
  sha256?: string;
  /** Extra request headers (the caller's UA/Accept). */
  headers?: Record<string, string>;
  /** Cancels the request and the stream; the part written so far is kept. */
  signal?: AbortSignal;
  /** Byte progress of the WHOLE asset, so a resumed run starts off the origin. */
  onProgress?: (downloaded: number, total: number) => void;
  /** Ignore and delete any existing part (the console's explicit re-sync). */
  discardPartial?: boolean;
  /**
   * Ordered candidate URLs (origin last). The first is the canonical `url` the
   * sidecar records. Omitted = `[url]`. A request carrying credentials must
   * not fan out (see the module contract).
   */
  sources?: string[];
  /** Health-cache key for the resolved egress; omitted = `direct`. */
  egressKey?: string;
  /**
   * Parallel range connections for a SINGLE-source asset (ADR-0059). Absent or
   * 1 keeps the one-stream path; 2..16 splits the file into fixed byte chunks
   * and fetches them concurrently, resuming from `<part>.parallel.json` after a
   * cancellation or crash. Multi-source (mirror-racing) assets ignore this.
   */
  connections?: number;
  /**
   * Size the caller already knows (a catalog entry). When below the parallel
   * threshold the range probe is skipped entirely, so a small file costs no
   * extra request.
   */
  expectedSize?: number;
}

export type AssetDownloadResult =
  | { ok: true; size: number; resumedFrom: number; verified: boolean; source: string }
  | { ok: false; code: AssetDownloadCode; error: string };

export type AssetDownloadFailure = Extract<AssetDownloadResult, { ok: false }>;

export function assetPartPaths(target: string): { partPath: string; metaPath: string } {
  return { partPath: `${target}.part`, metaPath: `${target}.part.json` };
}

export function cleanupAssetPart(partPath: string): void {
  // The `.parallel` pair belongs to the same staged transfer: one cleanup
  // reaches the whole in-progress set so a finished or rejected download
  // never leaves a second temp file behind.
  for (const file of [
    partPath,
    `${partPath}.json`,
    `${partPath}.parallel`,
    `${partPath}.parallel.json`,
  ]) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Nothing to clean: a missing temp file is the finished state.
    }
  }
}

/**
 * Serialise an operation on one asset path. The key is the FINAL destination,
 * so the download, the unpack and the rename are one critical section — a
 * second click waits instead of writing the same temp file underneath it.
 */
const chains = new Map<string, Promise<unknown>>();

export async function withAssetLock<T>(target: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(target) ?? Promise.resolve();
  const settled = prev.then(fn, fn);
  const tail = settled.catch(() => undefined);
  chains.set(target, tail);
  try {
    return await settled;
  } finally {
    if (chains.get(target) === tail) chains.delete(target);
  }
}

/** `sha256:<hex>` (the release API spelling) or a bare hex digest; else absent. */
export function parseAssetDigest(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim().toLowerCase();
  const hex = raw.startsWith('sha256:') ? raw.slice(7) : raw;
  return /^[0-9a-f]{64}$/.test(hex) ? hex : undefined;
}

function isAborted(signal: AbortSignal | undefined, err: unknown): boolean {
  if (signal?.aborted) return true;
  // Node surfaces the same cancellation as an AbortError, Bun/undici as the
  // ABORT_ERR code; a caller-supplied fetch may throw either.
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError' || (err as Error & { code?: string }).code === 'ABORT_ERR';
}

function contentLengthOf(res: Response): number {
  return Number(res.headers.get('content-length') ?? '') || 0;
}

/** The total in a Content-Range header: `bytes 400-999/1000`, and on a 416 the
 * asterisk form `bytes <star>/1000`. */
function contentRangeTotal(res: Response): number {
  const match = /\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '');
  return match ? Number(match[1]) : 0;
}

/** The sidecar of a part that may be resumed, or null when it may not. */
function readableSidecar(metaPath: string, partPath: string, url: string, sha256: string | undefined): AssetSidecar | null {
  let meta: AssetSidecar;
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as AssetSidecar;
  } catch {
    return null;
  }
  if (typeof meta?.url !== 'string') return null;
  // Same URL keeps the original binding. A different mirror / origin may
  // continue the prefix only when BOTH sides pin the same digest: the bytes
  // are content-addressed, so any source serving that digest supplies the
  // identical tail. Without a digest a different URL is a different file.
  if (meta.url !== url && (!sha256 || meta.sha256 !== sha256)) return null;
  // Without a validator the host cannot confirm the prefix belongs to the
  // current representation, so splicing it would be a guess.
  if (!meta.etag && !meta.lastModified) return null;
  if (sha256 && meta.sha256 !== sha256) return null;
  if (typeof meta.savedAt !== 'number' || Date.now() - meta.savedAt > PART_TTL_MS) return null;
  let have: number;
  try {
    const stat = fs.statSync(partPath);
    if (!stat.isFile()) return null;
    have = stat.size;
  } catch {
    return null;
  }
  if (have === 0) return null;
  if (meta.size > 0 && have > meta.size) return null;
  return meta;
}

function sha256File(file: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buf, 0, buf.length, null);
      if (!read) break;
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Pump the response body into the part file with backpressure.
 *
 * `reader`/`initial` let the mirror race hand over the bytes it already took
 * before choosing a winner: they are written first, then the same reader keeps
 * streaming. A mirror (never the origin) that stays below the low-throughput
 * floor long enough reports `slow` so the caller can switch sources; the bytes
 * written are a valid prefix and stay on disk.
 */
async function streamBody(
  res: Response,
  partPath: string,
  append: boolean,
  start: number,
  maxBytes: number,
  opts: AssetDownloadOptions,
  source: string,
  readerOverride?: ReadableStreamDefaultReader<Uint8Array>,
  initial: Uint8Array[] = [],
  onBytes?: () => void,
): Promise<{ ok: true; bytes: number } | { ok: false; code: AssetDownloadCode; error: string; slow?: boolean }> {
  const ws = fs.createWriteStream(partPath, { flags: append ? 'a' : 'w' });
  let written = start;
  let contributed = false;
  const noteContribution = () => {
    if (contributed) return;
    contributed = true;
    onBytes?.();
  };
  let lastReport = 0;
  let flushed: Promise<void> | null = null;
  const canSwitch = (opts.sources?.length ?? 0) > 1 && source !== opts.url;
  /**
   * Let the bytes already taken land, once. They are a valid prefix of the
   * asset, so an interrupted transfer must not throw them away: destroy() here
   * discards everything still buffered (measured on Bun 1.3.14: 160KB queued ->
   * a 0-byte `.part`), which would force the next attempt to restart from zero
   * and make the resume promise false exactly when it matters.
   */
  const settle = (): Promise<void> => {
    if (flushed) return flushed;
    flushed = new Promise<void>((resolve) => {
      ws.once('close', resolve);
      ws.once('error', () => resolve());
      ws.end();
    });
    return flushed;
  };
  const fail = async (
    code: AssetDownloadCode,
    error: string,
    slow = false,
  ): Promise<{ ok: false; code: AssetDownloadCode; error: string; slow?: boolean }> => {
    await settle();
    return { ok: false, code, error, ...(slow ? { slow: true } : {}) };
  };
  const report = (total: number, force = false) => {
    const now = Date.now();
    if (!force && now - lastReport < 100) return;
    lastReport = now;
    opts.onProgress?.(written, total);
  };
  const put = async (chunk: Uint8Array): Promise<{ ok: false; code: AssetDownloadCode; error: string } | null> => {
    try {
      if (ws.write(chunk)) return null;
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => { cleanup(); resolve(); };
        const onError = (err: Error) => { cleanup(); reject(err); };
        const onAbort = () => { cleanup(); reject(new DOMException('aborted', 'AbortError')); };
        const cleanup = () => {
          ws.off('drain', onDrain);
          ws.off('error', onError);
          opts.signal?.removeEventListener('abort', onAbort);
        };
        ws.once('drain', onDrain);
        ws.once('error', onError);
        opts.signal?.addEventListener('abort', onAbort, { once: true });
      });
      return null;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'write failed';
      return isAborted(opts.signal, err)
        ? fail('download-aborted', 'download cancelled')
        : fail('write-failed', `could not write the download file (${message})`);
    }
  };
  const total = append ? start + contentLengthOf(res) : contentLengthOf(res);
  // The declared total is the file. A resumed 206 may answer with a range
  // wider than the suffix (or a host may overrun content-length); writing past
  // it would poison the digest and any later resume, so cut exactly at the end.
  const limit = total > 0 ? total : 0;
  const trimToLimit = (chunk: Uint8Array): Uint8Array | null => {
    if (!limit || written + chunk.byteLength <= limit) return chunk;
    const room = limit - written;
    return room > 0 ? chunk.subarray(0, room) : null;
  };
  try {
    for (const chunk of initial) {
      const piece = trimToLimit(chunk);
      if (!piece) break;
      written += piece.byteLength;
      if (written > maxBytes) return fail('download-too-large', `download exceeded ${Math.floor(maxBytes / 1048576)}MB`);
      const writeFailure = await put(piece);
      if (writeFailure) return writeFailure;
      noteContribution();
      if (limit > 0 && written >= limit) break;
    }
    const reader = readerOverride ?? res.body?.getReader();
    if (!reader) {
      if (initial.length > 0) {
        await new Promise<void>((resolve, reject) => {
          ws.once('error', reject);
          ws.end(() => resolve());
        });
        report(total || written, true);
        return { ok: true, bytes: written };
      }
      const raw = new Uint8Array(await res.arrayBuffer());
      const buf = trimToLimit(raw) ?? raw.subarray(0, 0);
      written += buf.length;
      if (written > maxBytes) return fail('download-too-large', `download exceeded ${Math.floor(maxBytes / 1048576)}MB`);
      const writeFailure = await put(buf);
      if (writeFailure) return writeFailure;
      noteContribution();
      report(total || written, true);
    } else {
      const attemptStart = Date.now();
      const attemptBytes = written;
      opts.onProgress?.(start, total);
      let stalled = false;
      let idle: ReturnType<typeof setTimeout> | undefined;
      const scheduleIdle = (): void => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(() => {
          stalled = true;
          void reader.cancel().catch(() => undefined);
        }, BODY_IDLE_TIMEOUT_MS);
        (idle as unknown as { unref?: () => void }).unref?.();
      };
      const disscheduleIdle = (): void => {
        if (idle) clearTimeout(idle);
        idle = undefined;
      };
      try {
        for (;;) {
          if (opts.signal?.aborted) {
            await reader.cancel().catch(() => undefined);
            await settle();
            return { ok: false, code: 'download-aborted', error: 'download cancelled' };
          }
          if (limit > 0 && written >= limit) {
            await reader.cancel().catch(() => undefined);
            break;
          }
          scheduleIdle();
          const { done, value } = await reader.read();
          disscheduleIdle();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const piece = trimToLimit(value);
          if (!piece) {
            await reader.cancel().catch(() => undefined);
            break;
          }
          written += piece.byteLength;
          if (written > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return fail('download-too-large', `download exceeded ${Math.floor(maxBytes / 1048576)}MB`);
          }
          const writeFailure = await put(piece);
          if (writeFailure) {
            await reader.cancel().catch(() => undefined);
            return writeFailure;
          }
          noteContribution();
          report(total);
          const elapsed = Date.now() - attemptStart;
          if (
            canSwitch &&
            elapsed >= GITHUB_LOW_THROUGHPUT_WINDOW_MS &&
            written - attemptBytes < (GITHUB_LOW_THROUGHPUT_BYTES_PER_SEC * elapsed) / 1000
          ) {
            await reader.cancel().catch(() => undefined);
            return fail(
              'download-incomplete',
              `mirror too slow (${Math.round(((written - attemptBytes) * 1000) / elapsed)} B/s) at ${written} bytes`,
              true,
            );
          }
          if (limit > 0 && written >= limit) {
            await reader.cancel().catch(() => undefined);
            break;
          }
        }
      } finally {
        disscheduleIdle();
      }
      if (stalled) {
        // The suffix is worth keeping: the next attempt asks for the tail.
        return fail(
          'download-incomplete',
          `download stalled — no bytes for ${Math.round(BODY_IDLE_TIMEOUT_MS / 1000)} s at ${written} bytes`,
        );
      }
      report(total || written, true);
    }
    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.end(() => resolve());
    });
    return { ok: true, bytes: written };
  } catch (err) {
    // The read itself threw — a network drop, or the abort signal firing while
    // the body was mid-flight. The bytes already taken are a valid prefix of the
    // asset either way, so flush them instead of dropping the write queue.
    await settle();
    const aborted = isAborted(opts.signal, err);
    const message = err instanceof Error ? err.message : 'network error';
    return aborted
      ? { ok: false, code: 'download-aborted', error: 'download cancelled' }
      : { ok: false, code: 'download-failed', error: `download failed (${message})` };
  } finally {
    if (!ws.writableEnded) ws.destroy();
  }
}

/** One ordered, deduplicated candidate list; the canonical URL is always last. */
function candidateSources(opts: AssetDownloadOptions): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const source of [...(opts.sources ?? []), opts.url]) {
    if (!source || seen.has(source)) continue;
    seen.add(source);
    out.push(source);
  }
  return out;
}

function hasCredentialHeaders(headers: Record<string, string> | undefined): boolean {
  return Object.keys(headers ?? {}).some((name) =>
    /^(authorization|cookie|proxy-authorization|github-token)$/i.test(name),
  );
}

function failureDisposition(status: number): 'transport' | 'rate' | 'resource' {
  if (status === 403 || status === 408 || status === 429) return 'rate';
  if (status >= 500) return 'transport';
  return 'resource';
}

/**
 * Whether trying the same source again can plausibly succeed. Transport-level
 * failures (reset / timeout / socket closed), 408 / 429 / 5xx and a stalled
 * stream are transient; a wrong resource (403/404), an HTML block page, an
 * encoded body or an empty transfer is not, and retrying it only wastes time.
 *
 * A body that ends cleanly short of its declared length is deliberately NOT
 * included: that is the caller-visible `download-incomplete` contract (the part
 * is kept and the next click resumes at its offset).
 */
export function isTransientDownloadFailure(result: AssetDownloadFailure): boolean {
  if (result.code === 'download-failed') {
    const status = /^download failed \((\d{3})\)$/.exec(result.error);
    if (status) {
      const code = Number(status[1]);
      return code === 408 || code === 429 || code >= 500;
    }
    if (/HTML page|encoded the asset|download was empty|unexpected range|ignored range/i.test(result.error)) return false;
    return true;
  }
  if (result.code === 'download-incomplete') {
    return /stalled|mirror too slow/i.test(result.error);
  }
  return false;
}

/** Sleep that wakes immediately on abort (the caller re-checks the signal). */
function waitUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/** Test seam: shrink the retry backoff so transient-failure tests stay fast. */
export function setDownloadRetryTuningForTests(tuning?: { attempts?: number; baseMs?: number; maxMs?: number }): void {
  sequentialAttempts = tuning?.attempts ?? SEQUENTIAL_ATTEMPTS;
  sequentialRetryBaseMs = tuning?.baseMs ?? SEQUENTIAL_RETRY_BASE_MS;
  sequentialRetryMaxMs = tuning?.maxMs ?? SEQUENTIAL_RETRY_MAX_MS;
}

/** A release asset is never an HTML page; a mirror block page is. */
function isHtmlAsset(res: Response): boolean {
  return (res.headers.get('content-type') ?? '').toLowerCase().startsWith('text/html');
}

function downloadHeaders(
  opts: AssetDownloadOptions,
  resumeFrom: number,
  validator: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
    Accept: 'application/octet-stream',
    'Accept-Encoding': 'identity',
    ...opts.headers,
  };
  if (resumeFrom > 0) {
    headers.Range = `bytes=${resumeFrom}-`;
    if (validator) headers['If-Range'] = validator;
  }
  return headers;
}

type AttemptOutcome =
  | { kind: 'success'; result: AssetDownloadResult }
  | { kind: 'restart' }
  /** A different source answered a `Range` request with a full `200` body: it
   *  cannot continue this prefix, but the prefix is still valid for the next
   *  candidate (the caller decides whether to restart from zero as a last). */
  | { kind: 'no-range' }
  | { kind: 'failure'; result: AssetDownloadFailure };

/**
 * One source attempt. Mirrors are tried in order and a failed attempt keeps a
 * valid prefix; the caller decides whether the next source may continue it
 * (only with a published digest) or the transfer must restart.
 */
async function attemptSource(
  opts: AssetDownloadOptions,
  source: string,
  resumeFrom: number,
  validator: string | undefined,
  contributors: Set<string>,
): Promise<AttemptOutcome> {
  const metaPath = `${opts.partPath}.json`;
  const egressKey = opts.egressKey ?? 'direct';
  const kind = classifyGitHubUrl(opts.url);
  const identity = githubSourceIdentity(source, opts.url);
  const noteFailure = (status: number, ttfbMs?: number) => {
    if (kind) noteGitHubSourceFailure(egressKey, kind, identity, failureDisposition(status), ttfbMs);
  };
  const noteTransportFailure = () => {
    if (kind) noteGitHubSourceFailure(egressKey, kind, identity, 'transport');
  };
  const headers = downloadHeaders(opts, resumeFrom, validator);
  const started = Date.now();
  let res: Response;
  try {
    res = await opts.fetchImpl(source, { headers, signal: opts.signal });
  } catch (err) {
    if (isAborted(opts.signal, err)) {
      return { kind: 'failure', result: { ok: false, code: 'download-aborted', error: 'download cancelled' } };
    }
    noteTransportFailure();
    const message = err instanceof Error ? err.message : 'network error';
    return { kind: 'failure', result: { ok: false, code: 'download-failed', error: `download failed (${message})` } };
  }

  if (res.status === 200 && isHtmlAsset(res)) {
    await res.body?.cancel().catch(() => undefined);
    cleanupAssetPart(opts.partPath);
    if (kind && source !== opts.url) noteGitHubSourceFailure(egressKey, kind, identity, 'content');
    return { kind: 'failure', result: { ok: false, code: 'download-failed', error: 'download host returned an HTML page' } };
  }
  if (typeof res.status === 'number' && (res.status === 200 || res.status === 206 || res.status === 416)) {
    if (kind) noteGitHubSourceSuccess(egressKey, kind, identity, Date.now() - started);
  }
  if (res.status === 416 && resumeFrom > 0) {
    const total = contentRangeTotal(res);
    await res.body?.cancel().catch(() => undefined);
    if (total === resumeFrom) {
      // The host says the representation is exactly the bytes we hold. With a
      // digest that is provable; without one the If-Range match above already
      // tied the part to the current representation.
      return { kind: 'success', result: finish(opts, resumeFrom, resumeFrom, source) };
    }
    cleanupAssetPart(opts.partPath);
    return { kind: 'restart' };
  }
  if (res.status !== 200 && res.status !== 206) {
    await res.body?.cancel().catch(() => undefined);
    noteFailure(res.status, Date.now() - started);
    return { kind: 'failure', result: { ok: false, code: 'download-failed', error: `download failed (${res.status})` } };
  }

  // A source that was never given the recorded source's `If-Range` validator
  // answered the tail request with a full body: it ignores Range. The prefix
  // is still pinned by the digest, so hand the decision to the caller instead
  // of destroying it here — another candidate may serve the 206 tail.
  if (res.status === 200 && resumeFrom > 0 && !validator) {
    await res.body?.cancel().catch(() => undefined);
    return { kind: 'no-range' };
  }

  const append = res.status === 206 && resumeFrom > 0;
  if (!append && resumeFrom > 0) cleanupAssetPart(opts.partPath);
  const start = append ? resumeFrom : 0;
  // A 206 reports the REMAINING bytes, so the asset total is the prefix plus
  // what the host just offered; a 200 reports the whole file.
  const total = contentLengthOf(res) + start;
  const encoding = (res.headers.get('content-encoding') ?? 'identity').toLowerCase();
  const rawBody = encoding === 'identity' || encoding === 'none';
  if (!rawBody) {
    // The host encoded a body we asked for raw. Whatever it decoded to is not
    // the release asset, so it is refused rather than installed.
    await res.body?.cancel().catch(() => undefined);
    cleanupAssetPart(opts.partPath);
    return { kind: 'failure', result: { ok: false, code: 'download-failed', error: `download host encoded the asset (${encoding})` } };
  }
  const etag = res.headers.get('etag') ?? undefined;
  const lastModified = res.headers.get('last-modified') ?? undefined;

  // Recorded before the body moves: a kill at any point in the stream leaves
  // the validators and the expected size behind, which is what makes the next
  // attempt a continuation instead of a restart.
  if (etag || lastModified) {
    const sidecar: AssetSidecar = {
      url: opts.url,
      source,
      size: total,
      ...(etag ? { etag } : {}),
      ...(lastModified ? { lastModified } : {}),
      ...(opts.sha256 ? { sha256: opts.sha256 } : {}),
      savedAt: Date.now(),
    };
    try {
      fs.writeFileSync(metaPath, `${JSON.stringify(sidecar)}\n`);
    } catch {
      // Progress continues without resume support: a sidecar is an optimisation.
    }
  } else {
    try {
      fs.rmSync(metaPath, { force: true });
    } catch {
      // Nothing to remove.
    }
  }

  const streamed = await streamBody(
    res,
    opts.partPath,
    append,
    start,
    opts.maxBytes,
    opts,
    source,
    undefined,
    [],
    () => contributors.add(source),
  );
  if (!streamed.ok) {
    if (streamed.slow) noteTransportFailure();
    // A truncated body keeps its prefix; a cap breach cannot ever be resumed.
    if (streamed.code === 'download-too-large' || streamed.code === 'write-failed') cleanupAssetPart(opts.partPath);
    else if (!fs.existsSync(opts.partPath) || fs.statSync(opts.partPath).size === 0) {
      // Nothing usable landed (cancelled before a byte flushed): an orphan
      // sidecar would only make the next attempt look deliberate.
      cleanupAssetPart(opts.partPath);
    }
    return { kind: 'failure', result: streamed };
  }
  if (total > 0 && streamed.bytes < total) {
    return {
      kind: 'failure',
      result: { ok: false, code: 'download-incomplete', error: `download stopped at ${streamed.bytes}/${total} bytes` },
    };
  }
  return { kind: 'success', result: finish(opts, streamed.bytes, start, source) };
}

interface RaceWinner {
  kind: 'winner';
  source: string;
  res: Response;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  chunks: Uint8Array[];
  total: number;
}

type RaceOutcome =
  | RaceWinner
  | { kind: 'retry'; source: string }
  | { kind: 'failure'; result: AssetDownloadFailure };

interface RaceCandidate {
  source: string;
  controller: AbortController;
  response?: Response;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  chunks: Uint8Array[];
  bytes: number;
  total: number;
  /** Per-candidate terminal state; a source that failed cannot win. */
  done: boolean;
}

/**
 * Race the configured sources for the first 256 KiB. The first source to reach
 * the threshold (or finish a smaller file) wins; the rest are aborted. At the
 * 8 s deadline the source with the most bytes is chosen and retried from zero —
 * abandoning a trickle is better than letting one mirror hold the install.
 */
async function raceFreshSources(
  opts: AssetDownloadOptions,
  sources: string[],
): Promise<RaceOutcome> {
  let resolveOutcome!: (value: RaceOutcome) => void;
  const outcome = new Promise<RaceOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  const egressKey = opts.egressKey ?? 'direct';
  const kind = classifyGitHubUrl(opts.url);
  const candidates: RaceCandidate[] = sources.map((source) => ({
    source,
    controller: new AbortController(),
    chunks: [],
    bytes: 0,
    total: 0,
    done: false,
  }));
  let finished = false;
  let remaining = candidates.length;
  let lastFailure: AssetDownloadFailure = { ok: false, code: 'download-failed', error: 'download failed' };
  let deadline: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    if (deadline) clearTimeout(deadline);
    opts.signal?.removeEventListener('abort', onOuterAbort);
  };
  const settle = (value: RaceOutcome, winner?: RaceCandidate) => {
    if (finished) return;
    finished = true;
    cleanup();
    for (const candidate of candidates) {
      if (candidate !== winner) candidate.controller.abort();
    }
    resolveOutcome(value);
  };
  const fail = (candidate: RaceCandidate, result: AssetDownloadFailure) => {
    candidate.done = true;
    lastFailure = result;
    remaining -= 1;
    if (remaining === 0) settle({ kind: 'failure', result: lastFailure });
  };
  const win = (candidate: RaceCandidate) => {
    if (candidate.bytes === 0) {
      fail(candidate, { ok: false, code: 'download-failed', error: 'download was empty' });
      return;
    }
    settle(
      {
        kind: 'winner',
        source: candidate.source,
        res: candidate.response!,
        ...(candidate.reader ? { reader: candidate.reader } : {}),
        chunks: candidate.chunks,
        total: candidate.total,
      },
      candidate,
    );
  };
  const onOuterAbort = () => {
    for (const candidate of candidates) candidate.controller.abort();
    settle({ kind: 'failure', result: { ok: false, code: 'download-aborted', error: 'download cancelled' } });
  };
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true });

  const run = async (candidate: RaceCandidate): Promise<void> => {
    const started = Date.now();
    const identity = githubSourceIdentity(candidate.source, opts.url);
    try {
      const response = await opts.fetchImpl(candidate.source, {
        headers: downloadHeaders(opts, 0, undefined),
        signal: candidate.controller.signal,
      });
      candidate.response = response;
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        if (kind) noteGitHubSourceFailure(
          egressKey,
          kind,
          identity,
          failureDisposition(response.status),
          Date.now() - started,
        );
        fail(candidate, { ok: false, code: 'download-failed', error: `download failed (${response.status})` });
        return;
      }
      if (isHtmlAsset(response)) {
        await response.body?.cancel().catch(() => undefined);
        if (kind && candidate.source !== opts.url) {
          noteGitHubSourceFailure(egressKey, kind, identity, 'content');
        }
        fail(candidate, { ok: false, code: 'download-failed', error: 'download host returned an HTML page' });
        return;
      }
      if (kind) noteGitHubSourceSuccess(egressKey, kind, identity, Date.now() - started);
      candidate.total = contentLengthOf(response);
      const reader = response.body?.getReader();
      if (!reader) {
        const buffer = new Uint8Array(await response.arrayBuffer());
        candidate.chunks = [buffer];
        candidate.bytes = buffer.byteLength;
        win(candidate);
        return;
      }
      candidate.reader = reader;
      for (;;) {
        if (finished || candidate.controller.signal.aborted) return;
        const { done, value } = await reader.read();
        if (finished) return;
        if (done) {
          win(candidate);
          return;
        }
        if (!value) continue;
        candidate.chunks.push(value);
        candidate.bytes += value.byteLength;
        if (candidate.bytes >= GITHUB_RACE_BYTES) {
          win(candidate);
          return;
        }
      }
    } catch (err) {
      if (finished) return;
      if (isAborted(opts.signal, err)) {
        fail(candidate, { ok: false, code: 'download-aborted', error: 'download cancelled' });
        return;
      }
      if (kind) noteGitHubSourceFailure(egressKey, kind, identity, 'transport');
      const message = err instanceof Error ? err.message : 'network error';
      fail(candidate, { ok: false, code: 'download-failed', error: `download failed (${message})` });
    }
  };

  deadline = setTimeout(() => {
    if (finished) return;
    const best = [...candidates].sort((a, b) => b.bytes - a.bytes)[0];
    if (!best || best.bytes === 0) {
      settle({ kind: 'failure', result: lastFailure });
      return;
    }
    // Abort every reader (including the winner) and fetch that source from
    // zero: a partially read body cannot be handed over while its read loop is
    // still pending, and a fresh request is the only safe continuation.
    settle({ kind: 'retry', source: best.source });
  }, GITHUB_RACE_DEADLINE_MS);
  (deadline as unknown as { unref?: () => void }).unref?.();

  for (const candidate of candidates) void run(candidate);
  return outcome;
}

async function streamRaceWinner(
  opts: AssetDownloadOptions,
  winner: RaceWinner,
  contributors: Set<string>,
): Promise<AssetDownloadResult> {
  const metaPath = `${opts.partPath}.json`;
  const declaredTotal = winner.total;
  const etag = winner.res.headers.get('etag') ?? undefined;
  const lastModified = winner.res.headers.get('last-modified') ?? undefined;
  const encoding = (winner.res.headers.get('content-encoding') ?? 'identity').toLowerCase();
  if (encoding !== 'identity' && encoding !== 'none') {
    await winner.reader?.cancel().catch(() => undefined);
    cleanupAssetPart(opts.partPath);
    return { ok: false, code: 'download-failed', error: `download host encoded the asset (${encoding})` };
  }
  if ((etag || lastModified) && declaredTotal > 0) {
    const sidecar: AssetSidecar = {
      url: opts.url,
      source: winner.source,
      size: declaredTotal,
      ...(etag ? { etag } : {}),
      ...(lastModified ? { lastModified } : {}),
      ...(opts.sha256 ? { sha256: opts.sha256 } : {}),
      savedAt: Date.now(),
    };
    try {
      fs.writeFileSync(metaPath, `${JSON.stringify(sidecar)}\n`);
    } catch {
      // Resume is an optimisation.
    }
  }
  const cap = declaredTotal > 0 ? Math.min(opts.maxBytes, declaredTotal) : opts.maxBytes;
  const streamed = await streamBody(
    winner.res,
    opts.partPath,
    false,
    0,
    cap,
    opts,
    winner.source,
    winner.reader,
    winner.chunks,
    () => contributors.add(winner.source),
  );
  if (!streamed.ok) {
    if (streamed.slow) {
      const kind = classifyGitHubUrl(opts.url);
      if (kind && winner.source !== opts.url) {
        noteGitHubSourceFailure(
          opts.egressKey ?? 'direct',
          kind,
          githubSourceIdentity(winner.source, opts.url),
          'transport',
        );
      }
    }
    if (streamed.code === 'download-too-large' || streamed.code === 'write-failed') cleanupAssetPart(opts.partPath);
    else if (!fs.existsSync(opts.partPath) || fs.statSync(opts.partPath).size === 0) cleanupAssetPart(opts.partPath);
    return streamed;
  }
  if (declaredTotal > 0 && streamed.bytes < declaredTotal) {
    return { ok: false, code: 'download-incomplete', error: `download stopped at ${streamed.bytes}/${declaredTotal} bytes` };
  }
  return finish(opts, streamed.bytes, 0, winner.source);
}

/**
 * Parallel ranged downloads for a SINGLE-source asset (ADR-0059).
 *
 * A single CDN connection is often throttled well below the host's link, so a
 * multi-GB file split into fixed byte chunks fetched concurrently finishes in
 * a fraction of the wall time. The resumability contract of the sequential
 * path is kept intact:
 *
 * - The data lands in `<part>.parallel` (preallocated to the final size) and
 *   the chunk ledger lives in `<part>.parallel.json` — the SAME identity
 *   checks as the sequential sidecar (url, sha256, size, ETag/Last-Modified,
 *   24h TTL). A changed representation invalidates the ledger and discards the
 *   temp file; a matching one resumes ONLY the missing chunks.
 * - Completed chunks are recorded in the ledger as they finish (a chunk is at
 *   most `PARALLEL_CHUNK_BYTES` of rework after a crash), and a retry inside
 *   one chunk continues from the bytes that chunk already wrote (a `Range`
 *   from `start + written`).
 * - A part that has an ordinary single-stream sidecar keeps using the
 *   sequential resume path; a server that stops honouring `Range` (200 on a
 *   range request) cleans the parallel temp files and falls back to the
 *   sequential path from zero. Neither fallback discards a valid prefix.
 * - Success moves the temp file onto `<part>` and runs the same `finish`
 *   digest check as every other download; the caller owns the part after that.
 *
 * Eligibility is narrow on purpose: single source, known total size, at or
 * above `PARALLEL_MIN_BYTES`, and a 206 to a `bytes=0-0` probe. Anything else
 * returns null and the untouched sequential/mirror-race path handles it.
 */
export const PARALLEL_MIN_BYTES = 64 * 1024 * 1024;
export const PARALLEL_CHUNK_BYTES = 16 * 1024 * 1024;
export const PARALLEL_MAX_CONNECTIONS = 16;
const PARALLEL_CHUNK_ATTEMPTS = 5;
const PARALLEL_RETRY_BASE_MS = 1_000;
const PARALLEL_RETRY_MAX_MS = 15_000;
let parallelChunkAttempts = PARALLEL_CHUNK_ATTEMPTS;
let parallelRetryBaseMs = PARALLEL_RETRY_BASE_MS;
let parallelRetryMaxMs = PARALLEL_RETRY_MAX_MS;

let parallelMinBytes = PARALLEL_MIN_BYTES;
let parallelChunkBytes = PARALLEL_CHUNK_BYTES;

/** Test seam: shrink the size threshold / chunk / backoff so the range path is
 *  exercised on small fixtures (restore with no arguments). */
export function setParallelDownloadTuningForTests(tuning?: {
  minBytes?: number;
  chunkBytes?: number;
  chunkAttempts?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
}): void {
  parallelMinBytes = tuning?.minBytes ?? PARALLEL_MIN_BYTES;
  parallelChunkBytes = tuning?.chunkBytes ?? PARALLEL_CHUNK_BYTES;
  parallelChunkAttempts = tuning?.chunkAttempts ?? PARALLEL_CHUNK_ATTEMPTS;
  parallelRetryBaseMs = tuning?.retryBaseMs ?? PARALLEL_RETRY_BASE_MS;
  parallelRetryMaxMs = tuning?.retryMaxMs ?? PARALLEL_RETRY_MAX_MS;
}

export interface ParallelDownloadState {
  url: string;
  /** Source URL the ledger's chunks were fetched from. */
  source: string;
  size: number;
  etag?: string;
  lastModified?: string;
  sha256?: string;
  chunkBytes: number;
  /** Indices of COMPLETED chunks; absent ones are re-fetched on resume. */
  done: number[];
  savedAt: number;
}

function parallelStatePaths(partPath: string): { dataPath: string; statePath: string } {
  return { dataPath: `${partPath}.parallel`, statePath: `${partPath}.parallel.json` };
}

interface RangeProbe {
  total: number;
  etag?: string;
  lastModified?: string;
}

/** A `bytes=0-0` GET: tells us the total size plus the validators, or null
 *  when the source does not speak ranges (the sequential path owns it). */
async function probeRangeSource(
  opts: AssetDownloadOptions,
  source: string,
  signal?: AbortSignal,
): Promise<RangeProbe | null> {
  const headers = { ...downloadHeaders(opts, 0, undefined), Range: 'bytes=0-0' };
  let res: Response;
  try {
    res = await opts.fetchImpl(source, { headers, ...(signal ? { signal } : {}) });
  } catch {
    return null;
  }
  const encoding = (res.headers.get('content-encoding') ?? 'identity').toLowerCase();
  if (
    res.status !== 206 ||
    encoding !== 'identity' &&
    encoding !== 'none' ||
    isHtmlAsset(res)
  ) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  const total = contentRangeTotal(res);
  const etag = res.headers.get('etag') ?? undefined;
  const lastModified = res.headers.get('last-modified') ?? undefined;
  await res.body?.cancel().catch(() => undefined);
  if (!(total > 0)) return null;
  return { total, ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}) };
}

function readableParallelState(
  statePath: string,
  dataPath: string,
  opts: AssetDownloadOptions,
  probe: RangeProbe,
  chunkBytes: number,
  crossSource = false,
): ParallelDownloadState | null {
  let state: ParallelDownloadState;
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as ParallelDownloadState;
  } catch {
    return null;
  }
  if (!state || typeof state !== 'object') return null;
  if (state.url !== opts.url) return null;
  if ((state.sha256 ?? '') !== (opts.sha256 ?? '')) return null;
  if (state.size !== probe.total) return null;
  if (state.chunkBytes !== chunkBytes) return null;
  // A digest-pinned ledger is content-addressed: another mirror may continue
  // its finished chunks even when that mirror reports its own validators.
  if (!crossSource || !opts.sha256) {
    // The validators tie every chunk to the representation we started on; a
    // different ETag/Last-Modified (or none at all) means the bytes may have
    // changed upstream, so the partial file is not trustworthy.
    if (!probe.etag && !probe.lastModified) return null;
    if ((state.etag ?? '') !== (probe.etag ?? '')) return null;
    if ((state.lastModified ?? '') !== (probe.lastModified ?? '')) return null;
  }
  if (typeof state.savedAt !== 'number' || Date.now() - state.savedAt > PART_TTL_MS) return null;
  if (!Array.isArray(state.done)) return null;
  const chunkCount = Math.ceil(state.size / chunkBytes);
  state.done = state.done.filter(
    (index) => typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < chunkCount,
  );
  try {
    const stat = fs.statSync(dataPath);
    if (!stat.isFile() || stat.size !== state.size) return null;
  } catch {
    return null;
  }
  return state;
}

/** The source recorded in an existing chunk ledger, if it still points at a
 *  candidate — probing it first keeps the ledger's validators matching. */
function ledgerSourceOf(statePath: string): string | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { source?: unknown };
    return typeof raw?.source === 'string' ? raw.source : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Write the longest contiguous run of COMPLETED chunks into the ordinary
 * `.part` + sidecar so the sequential path can resume it — used when a parallel
 * source dies and another mirror may carry the rest. Removes the parallel pair.
 */
function compactParallelPrefix(
  opts: AssetDownloadOptions,
  state: ParallelDownloadState,
  done: Set<number>,
  total: number,
  dataPath: string,
  statePath: string,
): void {
  let contiguous = 0;
  while (done.has(contiguous)) contiguous += 1;
  const prefixBytes = Math.min(total, contiguous * state.chunkBytes);
  if (prefixBytes <= 0) {
    cleanupAssetPart(opts.partPath);
    return;
  }
  try {
    const src = fs.openSync(dataPath, 'r');
    const dst = fs.openSync(opts.partPath, 'w');
    try {
      const buf = Buffer.alloc(4 * 1024 * 1024);
      let offset = 0;
      while (offset < prefixBytes) {
        const want = Math.min(buf.length, prefixBytes - offset);
        const read = fs.readSync(src, buf, 0, want, offset);
        if (read <= 0) throw new Error('short read while compacting');
        fs.writeSync(dst, buf, 0, read, offset);
        offset += read;
      }
    } finally {
      fs.closeSync(src);
      fs.closeSync(dst);
    }
    const sidecar: AssetSidecar = {
      url: opts.url,
      source: state.source,
      size: total,
      ...(state.etag ? { etag: state.etag } : {}),
      ...(state.lastModified ? { lastModified: state.lastModified } : {}),
      ...(opts.sha256 ? { sha256: opts.sha256 } : {}),
      savedAt: Date.now(),
    };
    fs.writeFileSync(`${opts.partPath}.json`, `${JSON.stringify(sidecar)}\n`);
    fs.rmSync(dataPath, { force: true });
    fs.rmSync(statePath, { force: true });
  } catch {
    cleanupAssetPart(opts.partPath);
  }
}

type ChunkOutcome =
  | { ok: true; written: number }
  | { ok: false; fallback: true }
  | AssetDownloadFailure;

async function downloadInRanges(
  opts: AssetDownloadOptions,
  candidates: string[],
): Promise<AssetDownloadResult | null> {
  // An existing sequential prefix keeps its own resume path — check before
  // the probe so a resumed single-stream download costs no extra request.
  if (readableSidecar(`${opts.partPath}.json`, opts.partPath, opts.url, opts.sha256)) return null;
  const sources = candidates.filter((source, index) => source && candidates.indexOf(source) === index);
  if (sources.length === 0) return null;

  const { dataPath, statePath } = parallelStatePaths(opts.partPath);
  const chunkBytes = Math.max(1, parallelChunkBytes);

  // Pick the first candidate that speaks 206, preferring the one the existing
  // ledger belongs to so its validators still match (a mirror list is ordered
  // by health already, so the configured order is the fallback priority).
  const recorded = opts.discardPartial ? undefined : ledgerSourceOf(statePath);
  const ordered = recorded && sources.includes(recorded)
    ? [recorded, ...sources.filter((source) => source !== recorded)]
    : sources;
  let source: string | undefined;
  let probe: RangeProbe | undefined;
  for (const candidate of ordered) {
    const found = await probeRangeSource(opts, candidate, opts.signal);
    if (!found) continue;
    source = candidate;
    probe = found;
    break;
  }
  if (!source || !probe) return null;
  const total = probe.total;
  // The sequential path owns the cap breach message and the too-small case.
  if (total > opts.maxBytes || total < parallelMinBytes) return null;

  const connections = Math.max(2, Math.min(PARALLEL_MAX_CONNECTIONS, Math.floor(opts.connections ?? 2)));
  const chunkCount = Math.ceil(total / chunkBytes);
  const chunkSize = (index: number): number =>
    Math.min(total, (index + 1) * chunkBytes) - index * chunkBytes;

  let state = opts.discardPartial
    ? null
    : readableParallelState(statePath, dataPath, opts, probe, chunkBytes) ??
      (opts.sha256 ? readableParallelState(statePath, dataPath, opts, probe, chunkBytes, true) : null);
  if (state) {
    // Adopt this source (and its validators) for the chunks still missing.
    state.source = source;
    if (probe.etag) state.etag = probe.etag;
    else delete state.etag;
    if (probe.lastModified) state.lastModified = probe.lastModified;
    else delete state.lastModified;
  }
  if (!state) {
    cleanupAssetPart(opts.partPath);
    try {
      fs.mkdirSync(path.dirname(dataPath), { recursive: true });
      const fd = fs.openSync(dataPath, 'w');
      try {
        fs.ftruncateSync(fd, total);
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'write failed';
      return { ok: false, code: 'write-failed', error: `could not allocate the download file (${message})` };
    }
    state = {
      url: opts.url,
      source,
      size: total,
      ...(probe.etag ? { etag: probe.etag } : {}),
      ...(probe.lastModified ? { lastModified: probe.lastModified } : {}),
      ...(opts.sha256 ? { sha256: opts.sha256 } : {}),
      chunkBytes,
      done: [],
      savedAt: Date.now(),
    };
  }
  const activeState = state;
  const doneSet = new Set<number>(activeState.done);
  const saveState = (): void => {
    activeState.done = [...doneSet].sort((a, b) => a - b);
    activeState.savedAt = Date.now();
    try {
      fs.writeFileSync(statePath, `${JSON.stringify(activeState)}\n`);
    } catch {
      // Resume is an optimisation; the transfer continues without the ledger.
    }
  };
  saveState();

  let resumedFrom = 0;
  for (const index of doneSet) resumedFrom += chunkSize(index);
  let downloaded = resumedFrom;
  let lastReport = 0;
  const report = (force = false): void => {
    const now = Date.now();
    if (!force && now - lastReport < 100) return;
    lastReport = now;
    opts.onProgress?.(Math.min(downloaded, total), total);
  };
  report(true);

  let fh: Awaited<ReturnType<typeof fs.promises.open>>;
  try {
    fh = await fs.promises.open(dataPath, 'r+');
  } catch (err) {
    const message = err instanceof Error ? err.message : 'write failed';
    return { ok: false, code: 'write-failed', error: `could not open the download file (${message})` };
  }

  const runController = new AbortController();
  const onOuterAbort = (): void => runController.abort();
  if (opts.signal?.aborted) runController.abort();
  else opts.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const signal = opts.signal ? AbortSignal.any([opts.signal, runController.signal]) : runController.signal;

  const waitRetry = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (runController.signal.aborted) {
        resolve();
        return;
      }
      const finishWait = (): void => {
        clearTimeout(timer);
        runController.signal.removeEventListener('abort', finishWait);
        resolve();
      };
      const timer = setTimeout(finishWait, ms);
      // Deliberately NOT unref'd: this timer is the only thing keeping the
      // retry's await alive when the caller has no other open handles.
      runController.signal.addEventListener('abort', finishWait, { once: true });
    });

  const fetchChunk = async (chunkIndex: number, pos: number): Promise<ChunkOutcome> => {
    const chunkStart = chunkIndex * activeState.chunkBytes;
    const chunkEnd = Math.min(total, chunkStart + activeState.chunkBytes) - 1;
    const headers = { ...downloadHeaders(opts, 0, undefined), Range: `bytes=${pos}-${chunkEnd}` };
    let res: Response;
    try {
      res = await opts.fetchImpl(source, { headers, signal });
    } catch (err) {
      if (isAborted(opts.signal, err) || signal.aborted) {
        return { ok: false, code: 'download-aborted', error: 'download cancelled' };
      }
      const message = err instanceof Error ? err.message : 'network error';
      return { ok: false, code: 'download-failed', error: `download failed (${message})` };
    }
    if (res.status === 200) {
      // Range ignored mid-transfer (a mirror that only speaks whole bodies):
      // let the sequential path restart from zero rather than splice guesses.
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, fallback: true };
    }
    if (res.status !== 206) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, code: 'download-failed', error: `download failed (${res.status})` };
    }
    const range = /^bytes\s+(\d+)-(\d+)\//.exec(res.headers.get('content-range') ?? '');
    const rangeTotal = contentRangeTotal(res);
    const encoding = (res.headers.get('content-encoding') ?? 'identity').toLowerCase();
    if (
      !range ||
      Number(range[1]) !== pos ||
      (rangeTotal > 0 && rangeTotal !== total) ||
      (encoding !== 'identity' && encoding !== 'none')
    ) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, code: 'download-failed', error: 'download host sent an unexpected range' };
    }
    const reader = res.body?.getReader();
    if (!reader) {
      try {
        const buffer = new Uint8Array(await res.arrayBuffer());
        const room = chunkEnd + 1 - pos;
        const piece = buffer.byteLength > room ? buffer.subarray(0, room) : buffer;
        if (piece.byteLength > 0) {
          await fh.write(piece, 0, piece.byteLength, pos);
          downloaded += piece.byteLength;
          report();
        }
        return { ok: true, written: piece.byteLength };
      } catch (err) {
        if (signal.aborted || isAborted(opts.signal, err)) {
          return { ok: false, code: 'download-aborted', error: 'download cancelled' };
        }
        const message = err instanceof Error ? err.message : 'write failed';
        return { ok: false, code: 'write-failed', error: `could not write the download file (${message})` };
      }
    }
    let written = 0;
    let stalled = false;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const armIdle = (): void => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => {
        stalled = true;
        void reader.cancel().catch(() => undefined);
      }, BODY_IDLE_TIMEOUT_MS);
      (idle as unknown as { unref?: () => void }).unref?.();
    };
    const disarmIdle = (): void => {
      if (idle) clearTimeout(idle);
      idle = undefined;
    };
    try {
      for (;;) {
        if (signal.aborted) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, code: 'download-aborted', error: 'download cancelled' };
        }
        armIdle();
        const { done, value } = await reader.read();
        disarmIdle();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const room = chunkEnd + 1 - (pos + written);
        if (room <= 0) break;
        const piece = value.byteLength > room ? value.subarray(0, room) : value;
        try {
          await fh.write(piece, 0, piece.byteLength, pos + written);
        } catch (err) {
          await reader.cancel().catch(() => undefined);
          if (signal.aborted || isAborted(opts.signal, err)) {
            return { ok: false, code: 'download-aborted', error: 'download cancelled' };
          }
          const message = err instanceof Error ? err.message : 'write failed';
          return { ok: false, code: 'write-failed', error: `could not write the download file (${message})` };
        }
        written += piece.byteLength;
        downloaded += piece.byteLength;
        report();
        if (pos + written > chunkEnd) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
    } catch (err) {
      if (signal.aborted || isAborted(opts.signal, err)) {
        return { ok: false, code: 'download-aborted', error: 'download cancelled' };
      }
      const message = err instanceof Error ? err.message : 'network error';
      return { ok: false, code: 'download-failed', error: `download failed (${message})` };
    } finally {
      disarmIdle();
    }
    if (stalled) {
      return {
        ok: false,
        code: 'download-incomplete',
        error: `download stalled — no bytes for ${Math.round(BODY_IDLE_TIMEOUT_MS / 1000)} s at ${pos + written} bytes`,
      };
    }
    return { ok: true, written };
  };

  const pending: number[] = [];
  for (let index = 0; index < chunkCount; index += 1) {
    if (!doneSet.has(index)) pending.push(index);
  }
  let nextPending = 0;
  let failure: AssetDownloadFailure | null = null;
  let fallbackRequested = false;
  const failureOf = (outcome: Exclude<ChunkOutcome, { ok: true } | { ok: false; fallback: true }>): AssetDownloadFailure =>
    outcome;

  const worker = async (): Promise<void> => {
    for (;;) {
      if (runController.signal.aborted) return;
      const chunkIndex = pending[nextPending];
      nextPending += 1;
      if (chunkIndex === undefined) return;
      const chunkEnd = Math.min(total, (chunkIndex + 1) * activeState.chunkBytes);
      let pos = chunkIndex * activeState.chunkBytes;
      let lastFailure: AssetDownloadFailure = {
        ok: false,
        code: 'download-incomplete',
        error: 'download stopped early',
      };
      for (let attempt = 1; ; attempt += 1) {
        const outcome = await fetchChunk(chunkIndex, pos);
        if (outcome.ok) {
          pos += outcome.written;
          if (pos >= chunkEnd) break;
          lastFailure = {
            ok: false,
            code: 'download-incomplete',
            error: `download stopped at ${pos}/${total} bytes`,
          };
        } else if ('fallback' in outcome) {
          fallbackRequested = true;
          runController.abort();
          return;
        } else {
          if (outcome.code === 'download-aborted') return;
          if (outcome.code === 'write-failed' || outcome.code === 'download-too-large') {
            failure = failureOf(outcome);
            runController.abort();
            return;
          }
          lastFailure = outcome;
        }
        if (attempt >= parallelChunkAttempts) {
          if (!failure) failure = lastFailure;
          runController.abort();
          return;
        }
        await waitRetry(Math.min(parallelRetryBaseMs * 2 ** (attempt - 1), parallelRetryMaxMs));
        if (runController.signal.aborted) return;
      }
      doneSet.add(chunkIndex);
      // One ledger write per chunk: a crash loses at most the chunks in flight.
      saveState();
    }
  };

  const workerCount = Math.min(connections, pending.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  try {
    await fh.close();
  } catch {
    // Already closed — the bytes are on disk either way.
  }
  opts.signal?.removeEventListener('abort', onOuterAbort);

  // The workers assign these inside a closure; an explicit union read keeps
  // the control-flow narrowing honest.
  const failed = failure as AssetDownloadFailure | null;
  if (fallbackRequested) {
    cleanupAssetPart(opts.partPath);
    return null;
  }
  if (failed || doneSet.size < chunkCount) {
    // Keep the ledger and temp file for the next attempt on transient
    // failures; only an unwritable/cap-breaching part is worth destroying.
    if (failed && (failed.code === 'write-failed' || failed.code === 'download-too-large')) {
      cleanupAssetPart(opts.partPath);
      return failed;
    }
    if (opts.signal?.aborted || failed?.code === 'download-aborted') {
      saveState();
      return { ok: false, code: 'download-aborted', error: 'download cancelled' };
    }
    if (sources.length > 1) {
      // One mirror died with other candidates still available: hand the
      // contiguous completed prefix to the sequential path, which retries
      // transient failures and may continue on a different source.
      compactParallelPrefix(opts, activeState, doneSet, total, dataPath, statePath);
      return null;
    }
    saveState();
    return (
      failed ?? {
        ok: false,
        code: 'download-incomplete',
        error: `download stopped with ${chunkCount - doneSet.size} chunks left`,
      }
    );
  }

  try {
    fs.rmSync(opts.partPath, { force: true });
    fs.renameSync(dataPath, opts.partPath);
    fs.rmSync(statePath, { force: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'move failed';
    cleanupAssetPart(opts.partPath);
    return { ok: false, code: 'write-failed', error: `could not move the download into place (${message})` };
  }
  report(true);
  return finish(opts, total, resumedFrom, source);
}

/**
 * Fetch one release asset into `partPath`, continuing an interrupted transfer
 * when the host and the sidecar allow it. On success the verified asset bytes
 * (still compressed/packed) sit at `partPath` and the CALLER owns them: unpack,
 * install, then `cleanupAssetPart`.
 */
export async function downloadAssetToFile(opts: AssetDownloadOptions): Promise<AssetDownloadResult> {
  const metaPath = `${opts.partPath}.json`;
  fs.mkdirSync(path.dirname(opts.partPath), { recursive: true });
  if (opts.discardPartial) cleanupAssetPart(opts.partPath);
  const sources = candidateSources(opts);
  if (sources.length > 1 && hasCredentialHeaders(opts.headers)) {
    throw new Error('asset download sources require an unauthenticated request');
  }

  // Parallel ranges probe each candidate and use the first one that speaks
  // 206 — with mirrors configured there are several candidates, but the
  // transfer still runs on ONE selected source with multiple connections. A
  // caller-known small size skips the probe (no extra request for tiny files).
  if (
    (opts.connections ?? 1) > 1 &&
    (opts.expectedSize === undefined || opts.expectedSize >= parallelMinBytes)
  ) {
    const ranged = await downloadInRanges(opts, sources);
    if (ranged) return ranged;
  }

  const kind = classifyGitHubUrl(opts.url);
  const egressKey = opts.egressKey ?? 'direct';
  const identityOf = (source: string): string => githubSourceIdentity(source, opts.url);
  const noteContentFailure = (source: string): void => {
    if (kind && source !== opts.url) {
      noteGitHubSourceFailure(egressKey, kind, identityOf(source), 'content');
    }
  };
  const fatal = (result: AssetDownloadFailure): boolean =>
    result.code === 'download-aborted' ||
    result.code === 'download-too-large' ||
    result.code === 'write-failed';
  /**
   * An incomplete transfer with a digest and a usable sidecar is a PREFIX, not
   * a failed source: the next round must resume it instead of excluding the
   * only writer and deleting the bytes at the top of the loop.
   */
  const resumableIncomplete = (result: AssetDownloadFailure): boolean =>
    result.code === 'download-incomplete' &&
    opts.sha256 !== undefined &&
    readableSidecar(metaPath, opts.partPath, opts.url, opts.sha256) !== null;
  const failed = new Set<string>();
  const contributors = new Set<string>();
  let lastFailure: AssetDownloadFailure = { ok: false, code: 'download-failed', error: 'download failed' };

  /**
   * Where a retry of `source` continues: the part on disk plus the sidecar's
   * validators, provided this source is the one allowed to continue it (the
   * recorded writer, the canonical origin, or any source with a pinned digest).
   */
  const resumeStateFor = (source: string): { resumeFrom: number; validator?: string } => {
    const meta = readableSidecar(metaPath, opts.partPath, opts.url, opts.sha256);
    if (!meta) return { resumeFrom: 0 };
    if (meta.source && meta.source !== source && source !== opts.url && !opts.sha256) {
      return { resumeFrom: 0 };
    }
    let have = 0;
    try {
      have = fs.statSync(opts.partPath).size;
    } catch {
      have = 0;
    }
    const resumeFrom = meta.size > 0 ? Math.min(have, meta.size) : have;
    if (resumeFrom <= 0) return { resumeFrom: 0 };
    const validator = meta.source === source || meta.url === source ? (meta.etag ?? meta.lastModified) : undefined;
    return { resumeFrom, ...(validator ? { validator } : {}) };
  };

  /**
   * One source with bounded retries on TRANSIENT failures (socket reset, 5xx,
   * stalled stream). Each retry resumes from the bytes the previous attempt
   * actually landed, so a proxy that drops a long connection halfway costs a
   * backoff — not the transfer.
   */
  const attemptWithRetries = async (
    source: string,
    initial: { resumeFrom: number; validator?: string },
  ): Promise<AttemptOutcome> => {
    let resumeFrom = initial.resumeFrom;
    let validator = initial.validator;
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await attemptSource(opts, source, resumeFrom, validator, contributors);
      if (outcome.kind !== 'failure') return outcome;
      if (fatal(outcome.result) || !isTransientDownloadFailure(outcome.result)) return outcome;
      if (attempt >= sequentialAttempts || opts.signal?.aborted) return outcome;
      // Retry only when the attempt actually landed a resumable prefix: a
      // clean failure with nothing on disk is surfaced right away (the caller
      // may switch sources), while a stream that died half-way is picked up
      // from the byte it reached instead of losing the transfer.
      const next = resumeStateFor(source);
      if (next.resumeFrom <= 0) return outcome;
      await waitUnlessAborted(
        Math.min(sequentialRetryBaseMs * 2 ** (attempt - 1), sequentialRetryMaxMs),
        opts.signal,
      );
      if (opts.signal?.aborted) {
        return { kind: 'failure', result: { ok: false, code: 'download-aborted', error: 'download cancelled' } };
      }
      const after = resumeStateFor(source);
      resumeFrom = after.resumeFrom;
      validator = after.validator;
    }
  };

  /**
   * A joined file cannot be attributed to one source. Demote every mirror that
   * wrote bytes in this call, exclude them from the next round, and start from
   * zero; the digest is what makes that restart safe.
   */
  const rejectChecksum = (source: string): void => {
    const bad = contributors.size > 0 ? [...contributors] : [source];
    contributors.clear();
    for (const candidate of bad) {
      noteContentFailure(candidate);
      failed.add(candidate);
    }
    cleanupAssetPart(opts.partPath);
  };

  for (;;) {
    if (opts.signal?.aborted) return { ok: false, code: 'download-aborted', error: 'download cancelled' };

    // Resume first. A no-digest part may only be continued by its writer; a
    // digest proves the joined file, so any remaining source may supply the tail.
    const meta = opts.discardPartial
      ? null
      : readableSidecar(metaPath, opts.partPath, opts.url, opts.sha256);
    let resumeFrom = 0;
    let validator: string | undefined;
    if (meta) {
      try {
        const have = fs.statSync(opts.partPath).size;
        resumeFrom = meta.size > 0 ? Math.min(have, meta.size) : have;
        if (resumeFrom > 0) validator = meta.etag ?? meta.lastModified;
      } catch {
        resumeFrom = 0;
      }
    }
    if (resumeFrom > 0) {
      const recorded = meta?.source ?? opts.url;
      const available = sources.filter((source) => !failed.has(source));
      const resumeSources = (opts.sha256
        ? [recorded, ...available.filter((source) => source !== recorded)]
        : [recorded]
      ).filter((source) => available.includes(source));

      if (!opts.sha256 && !available.includes(recorded)) {
        cleanupAssetPart(opts.partPath);
        resumeFrom = 0;
      } else if (resumeSources.length > 0) {
        let restarted = false;
        let sawNoRange = false;
        for (const source of resumeSources) {
          // `If-Range` is the RECORDED source's validator; a different mirror
          // never saw it, so sending it would merely make that mirror answer
          // 200 and throw the prefix away. With a pinned digest the prefix is
          // already proven, and the final sha256 audit catches any splice.
          const sourceValidator = meta && (source === meta.url || source === meta.source)
            ? validator
            : undefined;
          const outcome = await attemptWithRetries(source, {
            resumeFrom,
            ...(sourceValidator ? { validator: sourceValidator } : {}),
          });
          if (outcome.kind === 'success') return outcome.result;
          if (outcome.kind === 'no-range') {
            sawNoRange = true;
            continue;
          }
          if (outcome.kind === 'restart') {
            cleanupAssetPart(opts.partPath);
            restarted = true;
            break;
          }
          lastFailure = outcome.result;
          if (fatal(lastFailure)) return lastFailure;
          if (lastFailure.code === 'checksum-failed') {
            rejectChecksum(source);
            restarted = true;
            break;
          }
          let current = 0;
          try {
            current = fs.statSync(opts.partPath).size;
          } catch {
            current = 0;
          }
          if (current <= 0) {
            cleanupAssetPart(opts.partPath);
            restarted = true;
            break;
          }
          const sizeCap = meta?.size ?? 0;
          if (current > resumeFrom && (!sizeCap || current <= sizeCap)) resumeFrom = current;
        }
        if (restarted) {
          resumeFrom = 0;
        } else if (sawNoRange) {
          // No candidate could continue the prefix (every surviving one ignores
          // Range, and the ones that could take it failed): restart from zero
          // on a full-body source — the digest still guards the result.
          cleanupAssetPart(opts.partPath);
          resumeFrom = 0;
        } else if (!opts.sha256) {
          // The only source allowed to continue this prefix failed; discard it
          // and let the remaining sources start from zero.
          failed.add(recorded);
          cleanupAssetPart(opts.partPath);
          resumeFrom = 0;
        } else if (resumeFrom > 0) {
          // A digest makes the prefix valid, but no permitted source completed
          // the transfer. Keep it for the next attempt instead of restarting.
          return lastFailure;
        } else {
          cleanupAssetPart(opts.partPath);
        }
      } else {
        cleanupAssetPart(opts.partPath);
        resumeFrom = 0;
      }
    }

    cleanupAssetPart(opts.partPath);
    const available = sources.filter((source) => !failed.has(source));
    if (available.length === 0) return lastFailure;

    if (available.length === 1) {
      const source = available[0]!;
      const outcome = await attemptWithRetries(source, { resumeFrom: 0 });
      if (outcome.kind === 'success') return outcome.result;
      if (outcome.kind === 'failure') {
        lastFailure = outcome.result;
        if (fatal(lastFailure)) return lastFailure;
        if (lastFailure.code === 'checksum-failed') {
          rejectChecksum(source);
        } else if (resumableIncomplete(lastFailure)) {
          // The part is a valid prefix, but this call already spent its attempt:
          // keep it for the caller's retry instead of restarting or looping.
          return lastFailure;
        } else if (
          isTransientDownloadFailure(lastFailure) &&
          readableSidecar(metaPath, opts.partPath, opts.url, opts.sha256) !== null
        ) {
          // Retries are spent, but the bytes that did land are a resumable
          // prefix: keep it for the next call instead of wiping it below.
          return lastFailure;
        } else {
          failed.add(source);
        }
      } else {
        failed.add(source);
      }
      continue;
    }

    const raced = await raceFreshSources(opts, available);
    if (raced.kind === 'failure') {
      lastFailure = raced.result;
      return lastFailure;
    }
    if (raced.kind === 'retry') {
      const outcome = await attemptWithRetries(raced.source, { resumeFrom: 0 });
      if (outcome.kind === 'success') return outcome.result;
      if (outcome.kind === 'failure') {
        lastFailure = outcome.result;
        if (fatal(lastFailure)) return lastFailure;
        if (lastFailure.code === 'checksum-failed') {
          rejectChecksum(raced.source);
        } else if (resumableIncomplete(lastFailure)) {
          return lastFailure;
        } else {
          failed.add(raced.source);
        }
      } else {
        failed.add(raced.source);
      }
      continue;
    }

    const streamed = await streamRaceWinner(opts, raced, contributors);
    if (streamed.ok) return streamed;
    lastFailure = streamed;
    if (fatal(lastFailure)) return lastFailure;
    if (lastFailure.code === 'checksum-failed') {
      rejectChecksum(raced.source);
    } else if (resumableIncomplete(lastFailure) && !isTransientDownloadFailure(lastFailure)) {
      return lastFailure;
    } else if (
      !isTransientDownloadFailure(lastFailure) ||
      readableSidecar(metaPath, opts.partPath, opts.url, opts.sha256) === null
    ) {
      // Not retryable, or nothing usable landed: retire the source. A
      // transient failure that DID leave a resumable prefix leaves the source
      // available so the loop above retries it from that offset.
      failed.add(raced.source);
    }
  }
}

/** Verify and hand the part over; a mismatch or an empty file is destroyed. */
function finish(
  opts: AssetDownloadOptions,
  size: number,
  resumedFrom: number,
  source: string,
): AssetDownloadResult {
  if (size === 0) {
    cleanupAssetPart(opts.partPath);
    return { ok: false, code: 'download-failed', error: 'download was empty' };
  }
  if (opts.sha256) {
    let actual = '';
    try {
      actual = sha256File(opts.partPath);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'read failed';
      cleanupAssetPart(opts.partPath);
      return { ok: false, code: 'write-failed', error: `could not read the download file (${message})` };
    }
    if (actual !== opts.sha256) {
      cleanupAssetPart(opts.partPath);
      return { ok: false, code: 'checksum-failed', error: 'download checksum did not match the published digest' };
    }
    return { ok: true, size, resumedFrom, verified: true, source };
  }
  return { ok: true, size, resumedFrom, verified: false, source };
}
