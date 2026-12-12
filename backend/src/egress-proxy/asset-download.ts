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
}

export type AssetDownloadResult =
  | { ok: true; size: number; resumedFrom: number; verified: boolean; source: string }
  | { ok: false; code: AssetDownloadCode; error: string };

export type AssetDownloadFailure = Extract<AssetDownloadResult, { ok: false }>;

export function assetPartPaths(target: string): { partPath: string; metaPath: string } {
  return { partPath: `${target}.part`, metaPath: `${target}.part.json` };
}

export function cleanupAssetPart(partPath: string): void {
  for (const file of [partPath, `${partPath}.json`]) {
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
  if (typeof meta?.url !== 'string' || meta.url !== url) return null;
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
        for (const source of resumeSources) {
          const outcome = await attemptSource(opts, source, resumeFrom, validator, contributors);
          if (outcome.kind === 'success') return outcome.result;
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
      const outcome = await attemptSource(opts, source, 0, undefined, contributors);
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
      const outcome = await attemptSource(opts, raced.source, 0, undefined, contributors);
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
    } else if (resumableIncomplete(lastFailure)) {
      return lastFailure;
    } else {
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
