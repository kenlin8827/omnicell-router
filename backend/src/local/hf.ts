/**
 * HuggingFace Hub client for the Local Models marketplace.
 *
 * Three read shapes against the public Hub API (no SDK, fetch only):
 * - search: `GET /api/models?search=&filter=gguf` → the model cards the
 *   marketplace list renders (downloads/likes ordering is done server-side).
 * - files:  `GET /api/models/<repo>/tree/main?recursive=true` → every file
 *   with its real byte size (LFS pointers report `lfs.size`, and `lfs.oid`
 *   is the file's sha256 — that is the download verifier).
 * - download URL: `https://huggingface.co/<repo>/resolve/main/<path>` — the
 *   Hub serves these through its CDN with `Range` support, so the same
 *   resumable downloader the engine installer uses applies unchanged.
 *
 * GGUF filenames carry the metadata the UI shows for free (`Model-Q4_K_M.gguf`,
 * `Qwen3-30B-A3B-UD-Q4_K_XL-00001-of-00002.gguf`): the quant tag and the
 * parameter count are parsed here so every caller sees the same fields.
 * A repo behind a gate needs a token; `HF_TOKEN` (or `OCR_HF_TOKEN`) in the
 * gateway environment is forwarded as a bearer header when present.
 *
 * Both metadata reads pass through a short read-through window (below): the
 * marketplace probes every curated repo on each visit, and the Hub's anonymous
 * quota is the scarce resource, not this process's memory.
 */

import { resolveEngineEnabled, resolveHfEndpoint, resolveHfToken, resolveLocalEgress, resolveModelsDir } from './settings.js';

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readGgufMetaFromBytes, ggufFileTypeTag } from './gguf.js';
import { localTransport } from './transport.js';
import { launchableEngines, engineDeclaresHubCompat, enginePackSuffixesFor, engineServedArches } from './engines.js';
import { catalogVersionFor, effectiveCatalog } from './engine-catalog-store.js';
import { draftKindOf, isControlVectorName, isLoraName, isProjectorName } from './draft-kind.js';
import { renameWithRetry } from '../utils/atomic-write.js';

const USER_AGENT = 'omnicell-router';

/**
 * Hub base URL: console setting first (the local-models settings page), then
 * `HF_ENDPOINT` / `OCR_HF_ENDPOINT` (the huggingface-cli spellings) pointing
 * at a mirror — hf-mirror.com is the common choice where the hub is not
 * directly reachable; the API surface (`/api/models`, `resolve/main`) matches.
 */
export function hfEndpoint(): string {
  return resolveHfEndpoint().url;
}

/** Search + tree responses share this subset of the Hub's model shape. */
export interface HfModelSummary {
  id: string;
  likes: number;
  downloads: number;
  /** Hugging Face's trending score when the listing asked for it; higher is
   *  hotter. Absent on search reads that sort by downloads instead. */
  trendingScore?: number;
  tags: string[];
  pipelineTag?: string;
  lastModified?: string;
  gated?: boolean;
}

export interface HfFileEntry {
  path: string;
  size: number;
  /** sha256 when the file is LFS-backed (every GGUF above the pointer limit is). */
  sha256?: string;
  /** Parsed quant tag (`Q4_K_M`), absent for non-GGUF files. */
  quant?: string;
  /** Parsed parameter count in billions (8 → 8B), absent when unparseable. */
  paramsB?: number;
}

/** Bearer header shared by JSON reads and Range probes: a gated repo needs the
 *  saved token for BOTH, or its tree loads while its header probe 401s. */
function hfToken(): string {
  return hfReadContext.getStore()?.token ?? resolveHfToken().token;
}

export function hfCredentialKey(): string {
  const token = hfToken();
  return token ? createHash('sha256').update(token).digest('hex') : 'anonymous';
}

function hfDataKey(url: string): string {
  const resource = new URL(url);
  return `${hfCredentialKey()}|${resource.pathname}${resource.search}`;
}

function hfAuthHeaders(): Record<string, string> {
  const token = hfToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Optional bearer token for gated repos (console setting, then `HF_TOKEN`). */
function hfHeaders(): Record<string, string> {
  return { 'User-Agent': USER_AGENT, Accept: 'application/json', ...hfAuthHeaders() };
}

/**
 * Hard deadline on ONE Hub metadata request. The marketplace fires a dozen
 * reads on mount (one tree per curated repo + the default search); without a
 * deadline an unreachable hub or a stalled mirror leaves `Promise.all` pending
 * forever and the console spins with no error to render. The read fails at this
 * deadline instead, so the page paints an error row/notice and stays usable.
 * Export for the timeout test only — callers never pass this.
 */
export const HF_READ_TIMEOUT_MS = 15_000;

/** Transient-failure policy for one Hub metadata read: the initial attempt
 *  plus two retries, bounded by the same overall deadline. Mirrors rate-limit
 *  anonymous traffic with 429 (often with Retry-After) and fail over with
 *  502/503/504; a 500 or 404 is not retried — a repeat will not fix it. */
export const HF_READ_ATTEMPTS = 3;
const HF_RETRY_BASE_MS = 250;
const HF_RETRY_MAX_WAIT_MS = 3_000;
const HF_RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

/** Retry-After as milliseconds, capped so one header can never eat the whole
 *  read deadline. Accepts delta-seconds and an HTTP date. */
function parseRetryAfter(raw: string | null, maxMs: number): number | null {
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, maxMs);
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return null;
  return Math.min(Math.max(at - Date.now(), 0), maxMs);
}

function retryAfterMs(res: Response): number | null {
  return parseRetryAfter(res.headers.get('retry-after'), HF_RETRY_MAX_WAIT_MS);
}

/** A 429 puts every Hub metadata read (search, tree, config, GGUF probe) on
 *  one bounded cooldown keyed by egress + mirror. An explicit Retry-After sets
 *  the pause (0 is immediate); an absent/invalid header falls back to the
 *  default cooldown. Background reads always wait it out in the warm queue;
 *  interactive reads wait out a SHORT remaining cooldown inside their request
 *  and fail fast with structured `retryAfterMs` when it is long. */
const HF_RATE_LIMIT_COOLDOWN_MS = 30_000;
const HF_RATE_LIMIT_MAX_COOLDOWN_MS = 5 * 60_000;
/** How much remaining cooldown an interactive request absorbs instead of
 *  returning a structured rate-limit error; longer cooldowns fail fast. */
export const HF_RATE_LIMIT_INLINE_WAIT_MS = 3_000;
const hfRateLimitUntil = new Map<string, number>();

/** All upstream metadata requests share one gate so a page load, a search and
 *  the warm pass cannot multiply into a burst. Starts are spaced and at most
 *  two requests are in flight; interactive reads jump ahead of background
 *  reads and the warm pass additionally runs one repo at a time. */
export const HF_UPSTREAM_MAX_CONCURRENCY = 2;
export const HF_UPSTREAM_MIN_GAP_MS = 100;

export class HfRateLimitError extends Error {
  readonly code = 'rate_limited' as const;
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.name = 'HfRateLimitError';
    this.retryAfterMs = Math.max(0, Math.round(retryAfterMs));
  }
}

/** Structured cooldown details the admin routes return beside `message`. */
export function hfRateLimitDetails(err: unknown): { code: 'rate_limited'; retryAfterMs: number } | null {
  if (!(err instanceof HfRateLimitError)) return null;
  return { code: 'rate_limited', retryAfterMs: Math.max(0, Math.round(err.retryAfterMs)) };
}

type HfReadPriority = 'interactive' | 'background';
const hfReadContext = new AsyncLocalStorage<{ priority: HfReadPriority; token: string; refresh?: boolean }>();

function hfReadPriority(): HfReadPriority {
  return hfReadContext.getStore()?.priority ?? 'interactive';
}

function hfCooldownScope(endpoint = hfEndpoint()): string {
  return `${resolveLocalEgress().egress}|${endpoint}|${hfCredentialKey()}`;
}

function hfCooldownRemaining(scope = hfCooldownScope()): number {
  const until = hfRateLimitUntil.get(scope) ?? 0;
  return Math.max(0, until - Date.now());
}

function hfCooldownError(scope = hfCooldownScope()): HfRateLimitError {
  const remaining = Math.max(1, hfCooldownRemaining(scope));
  return new HfRateLimitError(
    `HuggingFace rate limited this gateway (429); retry in ${Math.ceil(remaining / 1000)} s`,
    remaining,
  );
}

function noteHfRateLimit(retryAfterHeader: string | null, scope = hfCooldownScope()): void {
  const headerMs = parseRetryAfter(retryAfterHeader, HF_RATE_LIMIT_MAX_COOLDOWN_MS);
  const wait = Math.min(headerMs ?? HF_RATE_LIMIT_COOLDOWN_MS, HF_RATE_LIMIT_MAX_COOLDOWN_MS);
  if (wait <= 0) return;
  hfRateLimitUntil.set(scope, Math.max(hfRateLimitUntil.get(scope) ?? 0, Date.now() + wait));
  pumpUpstreamGate();
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface UpstreamWaiter {
  resolve: () => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
  scope: string;
  ignoreCooldown: boolean;
  burst: boolean;
  priority: HfReadPriority;
  onAbort?: () => void;
}

const upstreamWaiters: UpstreamWaiter[] = [];
let upstreamActive = 0;
let upstreamNextStartAt = 0;
let upstreamTimer: ReturnType<typeof setTimeout> | undefined;

function detachWaiter(waiter: UpstreamWaiter): void {
  if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
}

function scheduleUpstreamPump(delayMs: number): void {
  if (upstreamTimer) clearTimeout(upstreamTimer);
  upstreamTimer = setTimeout(() => {
    upstreamTimer = undefined;
    pumpUpstreamGate();
  }, Math.max(1, delayMs));
}

function pumpUpstreamGate(): void {
  if (upstreamTimer) {
    clearTimeout(upstreamTimer);
    upstreamTimer = undefined;
  }
  // A long cooldown fails every non-exempt waiter for THAT route immediately
  // (including background reads already queued behind an in-flight request);
  // only an interactive request inside the inline wait window stays queued.
  // Each waiter carries its own route scope, so one mirror's cooldown never
  // rejects or delays traffic to another mirror.
  for (let i = upstreamWaiters.length - 1; i >= 0; i -= 1) {
    const waiter = upstreamWaiters[i]!;
    if (waiter.ignoreCooldown) continue;
    const remaining = hfCooldownRemaining(waiter.scope);
    if (remaining <= 0) continue;
    const waitsInline = waiter.priority === 'interactive' && remaining <= HF_RATE_LIMIT_INLINE_WAIT_MS;
    if (!waitsInline) {
      upstreamWaiters.splice(i, 1);
      detachWaiter(waiter);
      waiter.reject(hfCooldownError(waiter.scope));
    }
  }
  while (upstreamActive < HF_UPSTREAM_MAX_CONCURRENCY) {
    let readyIndex = -1;
    let earliestCooldown = Infinity;
    for (let i = 0; i < upstreamWaiters.length; i += 1) {
      const waiter = upstreamWaiters[i]!;
      if (waiter.signal?.aborted) {
        upstreamWaiters.splice(i, 1);
        i -= 1;
        detachWaiter(waiter);
        waiter.reject(waiter.signal.reason ?? new DOMException('aborted', 'AbortError'));
        continue;
      }
      const remaining = waiter.ignoreCooldown ? 0 : hfCooldownRemaining(waiter.scope);
      if (remaining <= 0) {
        readyIndex = i;
        break;
      }
      earliestCooldown = Math.min(earliestCooldown, remaining);
    }
    if (readyIndex < 0) {
      if (Number.isFinite(earliestCooldown)) scheduleUpstreamPump(earliestCooldown);
      return;
    }
    const waiter = upstreamWaiters[readyIndex]!;
    const now = performance.now();
    // An isolated sequential read is not a burst; only traffic that arrived
    // while another read was in flight/queued is paced.
    if (waiter.burst && now < upstreamNextStartAt) {
      scheduleUpstreamPump(upstreamNextStartAt - now);
      return;
    }
    upstreamWaiters.splice(readyIndex, 1);
    detachWaiter(waiter);
    upstreamActive += 1;
    upstreamNextStartAt = now + HF_UPSTREAM_MIN_GAP_MS;
    waiter.resolve();
  }
}

function acquireUpstream(scope: string, signal: AbortSignal | undefined, ignoreCooldown: boolean): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('aborted', 'AbortError'));
  const priority = hfReadPriority();
  const remaining = hfCooldownRemaining(scope);
  if (!ignoreCooldown && remaining > 0) {
    const waitsInline = priority === 'interactive' && remaining <= HF_RATE_LIMIT_INLINE_WAIT_MS;
    if (!waitsInline) return Promise.reject(hfCooldownError(scope));
  }
  return new Promise<void>((resolve, reject) => {
    const waiter: UpstreamWaiter = {
      resolve,
      reject,
      signal,
      scope,
      ignoreCooldown,
      priority,
      burst: upstreamActive > 0 || upstreamWaiters.length > 0,
    };
    if (signal) {
      waiter.onAbort = () => {
        const index = upstreamWaiters.indexOf(waiter);
        if (index >= 0) upstreamWaiters.splice(index, 1);
        reject(signal.reason ?? new DOMException('aborted', 'AbortError'));
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    }
    // Interactive reads jump ahead of background reads; each lane stays FIFO.
    const backgroundAt = priority === 'interactive'
      ? upstreamWaiters.findIndex((queued) => queued.priority === 'background')
      : -1;
    if (backgroundAt >= 0) upstreamWaiters.splice(backgroundAt, 0, waiter);
    else upstreamWaiters.push(waiter);
    pumpUpstreamGate();
  });
}

function releaseUpstream(): void {
  upstreamActive -= 1;
  pumpUpstreamGate();
}

async function gatedTransport(
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  scope: string,
  ignoreCooldown = false,
): Promise<Response> {
  await acquireUpstream(scope, signal, ignoreCooldown);
  try {
    if (signal?.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError');
    return await localTransport()(url, init);
  } finally {
    releaseUpstream();
  }
}

function hfStatusError(status: number, scope = hfCooldownScope()): Error {
  if (status === 429) {
    const remaining = hfCooldownRemaining(scope);
    return remaining > 0
      ? hfCooldownError(scope)
      : new HfRateLimitError('HuggingFace rate limited this gateway (429); retry later', 0);
  }
  if (status === 401 || status === 403) return new Error(`HuggingFace refused the request (${status}); a gated repo needs HF_TOKEN`);
  if (status === 404) return new Error('model not found on HuggingFace');
  return new Error(`HuggingFace request failed (${status})`);
}

/** Exported for the deadline test; every production read reaches it via
 *  {@link hfJson}, which applies the cache/in-flight window first. */
export async function fetchHfJson<T>(
  url: string,
  signal?: AbortSignal,
  timeoutMs = HF_READ_TIMEOUT_MS,
  queueSignal?: AbortSignal,
): Promise<T> {
  if (queueSignal?.aborted) throw queueSignal.reason ?? new DOMException('aborted', 'AbortError');
  // Capture the cooldown scope at request start: a mirror/egress switch while
  // this response is in flight must not file its 429 under the new route.
  const scope = hfCooldownScope();
  // The deadline is combined with a caller-supplied abort rather than replacing
  // it: a cancelled download must still cancel immediately.
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('hf read deadline'));
  }, timeoutMs);
  const onCallerAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) onCallerAbort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const onQueueAbort = () => controller.abort(queueSignal?.reason);
  if (queueSignal) {
    if (queueSignal.aborted) onQueueAbort();
    else queueSignal.addEventListener('abort', onQueueAbort, { once: true });
  }
  const headers = hfHeaders();
  let bypassCooldown = false;
  try {
    for (let attempt = 1; ; attempt += 1) {
      let retryDelayMs: number | null = null;
      let res: Response | null = null;
      try {
        // The market's egress, resolved at call time: `direct` or the operator's
        // outbound proxy (a proxy-only setup must never leak a direct Hub read).
        res = await gatedTransport(url, { headers, signal: controller.signal }, controller.signal, scope, bypassCooldown);
      } catch (err) {
        if (err instanceof HfRateLimitError) throw err;
        if (timedOut || controller.signal.aborted || attempt >= HF_READ_ATTEMPTS) throw err;
        // A transport failure (reset, DNS blip, mirror timeout) is worth one
        // more try inside the same deadline.
        retryDelayMs = HF_RETRY_BASE_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * 100);
      }
      if (res) {
        if (res.ok) return (await res.json()) as T;
        const retryAfter = retryAfterMs(res);
        if (res.status === 429) {
          const rawRetryAfter = res.headers.get('retry-after');
          const longWaitMs = parseRetryAfter(rawRetryAfter, HF_RATE_LIMIT_MAX_COOLDOWN_MS);
          noteHfRateLimit(rawRetryAfter, scope);
          const effectiveWaitMs = longWaitMs ?? HF_RATE_LIMIT_COOLDOWN_MS;
          // The upstream asked for (or defaulted to) a pause longer than one read
          // can absorb: stop here instead of retrying early against the cooldown.
          if (effectiveWaitMs > HF_RETRY_MAX_WAIT_MS) {
            await res.body?.cancel().catch(() => undefined);
            throw hfStatusError(429, scope);
          }
        }
        const retryable = HF_RETRYABLE_STATUS.has(res.status);
        await res.body?.cancel().catch(() => undefined);
        if (!retryable || attempt >= HF_READ_ATTEMPTS) throw hfStatusError(res.status, scope);
        retryDelayMs = retryAfter ?? HF_RETRY_BASE_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * 100);
        bypassCooldown = res.status === 429;
      }
      await abortableSleep(retryDelayMs ?? 0, controller.signal);
    }
  } catch (err) {
    if (timedOut) {
      throw new Error(`HuggingFace did not answer within ${Math.round(timeoutMs / 1000)} s (${hfEndpoint()}) — check the endpoint or the market's proxy setting`);
    }
    if (queueSignal?.aborted) throw queueSignal.reason ?? new DOMException('aborted', 'AbortError');
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
    queueSignal?.removeEventListener('abort', onQueueAbort);
  }
}

/**
 * Read-through windows for the Hub, keyed by credential and resource path.
 * The marketplace probes every
 * curated repo on each page visit; without a window that is a burst of Hub
 * requests per navigation and a rate-limit risk on an anonymous quota.
 *
 * - Search ranks by downloads, which moves over hours: 5 min fresh window +
 *   stale-while-revalidate keeps repeated searches instant while staying current.
 * - A repo tree only changes on an upstream re-upload; half a day avoids
 *   repeat Hub reads while expired entries still refresh in the background.
 *
 * Failures are never cached — a 401 fixed by saving a token, or a 429, must
 * be retryable on the next click. Search keeps an extra default-query snapshot
 * on disk so a fresh boot starts warm.
 */
export const HF_SEARCH_TTL_MS = 5 * 60_000;
export const HF_SEARCH_CACHE_MAX_ENTRIES = 100;
export const HF_TREE_TTL_MS = 12 * 60 * 60_000;

/** Exact per-repo metadata moves on a re-upload's cadence, not a search's:
 *  half a day matches the tree window and keeps pinned picks current. */
export const HF_MODEL_TTL_MS = 12 * 60 * 60_000;

/** Bounded so an operator searching all day cannot grow the map forever. */
const HF_CACHE_MAX_ENTRIES = 200;

interface SharedFlight<T> {
  attach: (signal?: AbortSignal) => Promise<T>;
}

/**
 * Reference-counted shared upstream flight: aborting one caller rejects only
 * that caller and cancels the underlying read only when NO callers remain.
 */
function createSharedFlight<T>(
  start: (signal: AbortSignal) => Promise<T>,
  onFinally: () => void,
): SharedFlight<T> {
  const controller = new AbortController();
  const resetSignal = cacheResetController.signal;
  const onReset = () => controller.abort(resetSignal.reason);
  if (resetSignal.aborted) controller.abort(resetSignal.reason);
  else resetSignal.addEventListener('abort', onReset, { once: true });

  let untrackedCount = 0;
  let trackedCount = 0;
  let settled = false;
  const promise = start(controller.signal).finally(() => {
    settled = true;
    resetSignal.removeEventListener('abort', onReset);
    onFinally();
  });
  promise.catch(() => undefined);

  const attach = (signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('aborted', 'AbortError'));
    }
    if (!signal) {
      untrackedCount += 1;
      return promise;
    }
    trackedCount += 1;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const onAbort = () => {
        if (done) return;
        done = true;
        trackedCount -= 1;
        const reason = signal.reason ?? new DOMException('aborted', 'AbortError');
        if (!settled && untrackedCount === 0 && trackedCount === 0) {
          controller.abort(reason);
        }
        reject(reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          if (done) return;
          done = true;
          trackedCount -= 1;
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (err) => {
          if (done) return;
          done = true;
          trackedCount -= 1;
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  };

  return { attach };
}

interface HfSearchCacheEntry {
  at: number;
  order: number;
  models: HfModelSummary[];
  retryAt?: number;
  lastError?: string;
}

const DEFAULT_SEARCH_LIMIT = 24;
let readSequence = 0;
const hfCache = new Map<string, { at: number; order: number; data: unknown }>();
const hfInFlight = new Map<string, SharedFlight<unknown>>();
const hfSearchCache = new Map<string, HfSearchCacheEntry>();
const hfSearchInFlight = new Map<string, SharedFlight<HfModelSummary[]>>();
let defaultSearchSnapshotLoadedFor: string | undefined;
const hfProbeCache = new Map<string, { at: number; order: number; data: HfGgufProbe | null }>();
const hfProbeInFlight = new Map<string, Promise<HfGgufProbe | null>>();
/** Probe results get their own bounded window so a batch of tensor-meta
 *  reads can never evict the tree/config entries or grow without limit. */
export const HF_PROBE_CACHE_MAX_ENTRIES = 500;

/** Assembled `/hf/model` payloads sit beside the read-through windows: a
 *  browser reload re-requests the same repo, and re-running grouping, compat
 *  and label fill on every reload needlessly repeats the whole assembly.
 *  Fresh for half a day; stale answers are served immediately while one
 *  background rebuild replaces them (stale-while-revalidate). */
export const HF_MODEL_PAYLOAD_TTL_MS = HF_TREE_TTL_MS;
/** Answers whose optional label/compat enrichment did not finish are still
 *  cached, but only for this short window before a background rebuild retries
 *  them. A repository with a custom filename can never satisfy the label gate;
 *  leaving it uncached made every reload rebuild the whole payload. */
export const HF_MODEL_PAYLOAD_PARTIAL_TTL_MS = 60_000;
export const HF_MODEL_PAYLOAD_MAX_ENTRIES = 100;
/** How many hot repos one warm pass queues; matches the console's first
 *  screenful so the visible cards are the ones kept warm. */
export const HF_MODEL_WARM_LIMIT = 8;
const HF_MODEL_WARM_CONCURRENCY = 1;
/** A minimum pause between background payload builds, so a warm pass spreads
 *  its Hub reads over time instead of issuing a burst that trips 429. */
export const HF_MODEL_WARM_GAP_MS = 500;
const hfModelPayloads = new Map<string, { at: number; treeAt: number; order: number; data: Record<string, unknown>; partial: boolean; retryAt?: number }>();
const hfModelPayloadInFlight = new Map<string, SharedFlight<Record<string, unknown>>>();
let cacheGeneration = 0;
let cacheResetController = new AbortController();

export interface HfModelPayloadHit {
  data: Record<string, unknown>;
  stale: boolean;
  retryAt?: number;
}

function hfModelPayloadKey(repo: string): string {
  // Compat tiers follow the loaded engines AND their effective catalogs, so
  // toggling, installing or refreshing a catalog invalidates old verdicts.
  const engines = launchableEngines()
    .filter((engine) => engineDeclaresHubCompat(engine) && resolveEngineEnabled(engine.id, engine.enabledByDefault))
    .map((engine) => `${engine.id}@${catalogVersionFor(engine)}`)
    .sort()
    .join(',');
  return `${hfCredentialKey()}|${engines}|${repo}`;
}

export function peekHfModelPayload(repo: string): HfModelPayloadHit | null {
  const key = hfModelPayloadKey(repo);
  const hit = hfModelPayloads.get(key);
  if (!hit) return null;
  // Re-insert so eviction drops the least recently READ repo.
  hfModelPayloads.delete(key);
  hfModelPayloads.set(key, hit);
  const ttl = hit.partial ? HF_MODEL_PAYLOAD_PARTIAL_TTL_MS : HF_MODEL_PAYLOAD_TTL_MS;
  return { data: hit.data, stale: Date.now() >= Math.min(hit.at + ttl, hit.treeAt + HF_TREE_TTL_MS), ...(hit.retryAt ? { retryAt: hit.retryAt } : {}) };
}

function writeHfModelPayloadKey(key: string, data: Record<string, unknown>, partial = false, treeAt = Date.now(), order = ++readSequence): void {
  if ((hfModelPayloads.get(key)?.order ?? 0) > order) return;
  hfModelPayloads.delete(key);
  hfModelPayloads.set(key, { at: Date.now(), treeAt, order, data, partial });
  while (hfModelPayloads.size > HF_MODEL_PAYLOAD_MAX_ENTRIES) {
    const oldest = hfModelPayloads.keys().next().value;
    if (oldest === undefined) break;
    hfModelPayloads.delete(oldest);
  }
}

export function writeHfModelPayload(repo: string, data: Record<string, unknown>): void {
  writeHfModelPayloadKey(hfModelPayloadKey(repo), data);
}

interface WarmTask {
  repo: string;
  resolve: () => void;
  job: Promise<void>;
}
const warmQueue: WarmTask[] = [];
const warmJobs = new Map<string, Promise<void>>();
let warmActive = 0;
let foregroundLoads = 0;
let warmNextStartAt = 0;
let warmWakeTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleWarmWake(delayMs: number): void {
  if (warmWakeTimer) clearTimeout(warmWakeTimer);
  warmWakeTimer = setTimeout(() => {
    warmWakeTimer = undefined;
    pumpWarmQueue();
  }, Math.max(1, delayMs));
}

function pumpWarmQueue(): void {
  if (warmActive >= HF_MODEL_WARM_CONCURRENCY || warmQueue.length === 0) return;
  // Interactive reads come first: keep the background pass parked until every
  // user-triggered payload read has settled, rather than adding parallel Hub
  // traffic on top of it.
  if (foregroundLoads > 0) return;
  const now = Date.now();
  const notBefore = Math.max(warmNextStartAt, now + hfCooldownRemaining());
  if (now < notBefore) {
    scheduleWarmWake(notBefore - now);
    return;
  }
  const task = warmQueue.shift();
  if (!task) return;
  warmActive += 1;
  void loadHfModelPayload(task.repo, { background: true })
    .catch(() => undefined)
    .finally(() => {
      warmActive -= 1;
      if (warmJobs.get(task.repo) === task.job) warmJobs.delete(task.repo);
      task.resolve();
      warmNextStartAt = Date.now() + HF_MODEL_WARM_GAP_MS;
      pumpWarmQueue();
    });
}

function enqueueWarm(repo: string): Promise<void> {
  const existing = warmJobs.get(repo);
  if (existing) return existing;
  let resolveJob!: () => void;
  const job = new Promise<void>((resolve) => { resolveJob = resolve; });
  warmJobs.set(repo, job);
  warmQueue.push({ repo, resolve: resolveJob, job });
  pumpWarmQueue();
  return job;
}

/** Warm the repo-keyed payload cache ahead of a console visit. Fresh hits are
 *  skipped; stale entries revalidate; missing entries load. The warm queue is
 *  deliberately serial and paced (one build at a time, a gap between builds,
 *  paused while user reads are active) and gives way to a 429 cooldown, so a
 *  preload pass never bursts the Hub or a mirror into rate limiting. */
export function warmHfModelPayloads(repos: string[], opts?: { limit?: number }): Promise<void> {
  const limit = Math.max(1, Math.min(opts?.limit ?? HF_MODEL_WARM_LIMIT, HF_MODEL_WARM_LIMIT));
  const targets = [...new Set(repos)].filter(isValidRepoId).slice(0, limit);
  const jobs: Promise<void>[] = [];
  for (const repo of targets) {
    const hit = peekHfModelPayload(repo);
    if (hit && (!hit.stale || (hit.retryAt ?? 0) > Date.now())) continue;
    jobs.push(enqueueWarm(repo));
  }
  return Promise.all(jobs).then(() => undefined);
}

function hfDefaultSearchSnapshotFile(): string {
  return path.join(resolveModelsDir().dir, 'hf-search-default.json');
}

/** ONE writer for the cache map: every insert re-inserts at the tail and then
 *  trims the least-recently-used entries past the bound, so the guarantee
 *  "the map never grows past 200" holds no matter which reader wrote. */
function hfCacheSet(key: string, entry: { at: number; order: number; data: unknown }): void {
  hfCache.delete(key);
  hfCache.set(key, entry);
  while (hfCache.size > HF_CACHE_MAX_ENTRIES) {
    const oldest = hfCache.keys().next().value;
    if (oldest === undefined) break;
    hfCache.delete(oldest);
  }
}

/** Wait signal for one caller: aborting it rejects only this waiter. */
function hfCallerWaitSignal(signal?: AbortSignal, queueSignal?: AbortSignal): AbortSignal | undefined {
  if (signal && queueSignal && signal !== queueSignal) return AbortSignal.any([signal, queueSignal]);
  return queueSignal ?? signal;
}

/** Drop every cached Hub read (tests). */
export function resetHfCache(): void {
  cacheGeneration += 1;
  cacheResetController.abort(new DOMException('cache reset', 'AbortError'));
  cacheResetController = new AbortController();
  hfCache.clear();
  hfInFlight.clear();
  hfSearchCache.clear();
  hfSearchInFlight.clear();
  defaultSearchSnapshotLoadedFor = undefined;
  hfProbeCache.clear();
  hfProbeInFlight.clear();
  hfModelPayloads.clear();
  hfModelPayloadInFlight.clear();
  hfRateLimitUntil.clear();
  warmNextStartAt = 0;
  if (warmWakeTimer) {
    clearTimeout(warmWakeTimer);
    warmWakeTimer = undefined;
  }
  if (upstreamTimer) {
    clearTimeout(upstreamTimer);
    upstreamTimer = undefined;
  }
  upstreamNextStartAt = 0;
  for (const task of warmQueue.splice(0)) task.resolve();
  warmJobs.clear();
  try {
    fs.rmSync(hfDefaultSearchSnapshotFile(), { force: true });
  } catch {
    // Best-effort cleanup for tests.
  }
  pumpUpstreamGate();
}

/** Drop only the in-memory search cache so tests can verify disk hydration. */
export function resetHfSearchMemoryForTests(): void {
  cacheGeneration += 1;
  hfSearchCache.clear();
  hfSearchInFlight.clear();
  defaultSearchSnapshotLoadedFor = undefined;
}

/** Current cache entry count (tests). */
export function hfCacheSizeForTests(): number {
  return hfCache.size;
}

interface HfJsonOptions {
  refresh?: boolean;
  allowStale?: boolean;
}

function hfJson<T>(url: string, ttlMs: number, signal?: AbortSignal, queueSignal?: AbortSignal, opts?: HfJsonOptions): Promise<T> {
  const waitSignal = hfCallerWaitSignal(signal, queueSignal);
  const refresh = opts?.refresh ?? hfReadContext.getStore()?.refresh;
  const key = hfDataKey(url);
  const flightKey = `${hfCooldownScope()}|${key}|${refresh === true}`;
  const generation = cacheGeneration;
  const now = Date.now();
  const hit = hfCache.get(key);
  if (!refresh && hit && now - hit.at < ttlMs) {
    // Re-insert so the LRU bound evicts the least recently READ entry. A
    // fresh cache hit answers even a caller that carries an abort signal:
    // cancelling a UI request is no reason to re-dial the Hub.
    hfCacheSet(key, hit);
    return Promise.resolve(hit.data as T);
  }
  if (waitSignal?.aborted) return Promise.reject(waitSignal.reason ?? new DOMException('aborted', 'AbortError'));
  let flight = hfInFlight.get(flightKey) as SharedFlight<T> | undefined;
  if (!flight) {
    const order = ++readSequence;
    const created = createSharedFlight<T>(
      (flightSignal) =>
        fetchHfJson<T>(url, undefined, HF_READ_TIMEOUT_MS, flightSignal).then((data) => {
          if (generation !== cacheGeneration) return data;
          const newer = hfCache.get(key);
          if (newer && newer.order > order) return newer.data as T;
          hfCacheSet(key, { at: Date.now(), order, data });
          return data;
        }),
      () => {
        if (hfInFlight.get(flightKey) === created) hfInFlight.delete(flightKey);
      },
    );
    flight = created;
    hfInFlight.set(flightKey, created);
  }
  return flight.attach(waitSignal).catch((err) => {
    // Assemblies and explicit refreshes need the upstream result so a
    // failed read cannot extend a payload's lifetime.
    if (hit && !waitSignal?.aborted && !refresh && opts?.allowStale !== false) return hit.data as T;
    throw err;
  });
}

/** One row of the Hub's model shape → the console's summary. Shared by the
 *  search list and the exact per-repo read so both carry the same fields. */
function hfSummaryFromRow(row: Record<string, unknown>): HfModelSummary | null {
  if (typeof row.id !== 'string' || row.id.length === 0) return null;
  return {
    id: row.id,
    likes: typeof row.likes === 'number' ? row.likes : 0,
    downloads: typeof row.downloads === 'number' ? row.downloads : 0,
    ...(typeof row.trendingScore === 'number' ? { trendingScore: row.trendingScore } : {}),
    tags: Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === 'string').slice(0, 8) : [],
    ...(typeof row.pipeline_tag === 'string' ? { pipelineTag: row.pipeline_tag } : {}),
    ...(typeof row.lastModified === 'string' ? { lastModified: row.lastModified } : {}),
    ...(row.gated === true || (typeof row.gated === 'string' && row.gated !== 'false') ? { gated: true } : {}),
  };
}

export interface HfSearchAnswer {
  models: HfModelSummary[];
  stale: boolean;
  fetchedAt: number;
  lastError?: string;
}

export function normalizeHfSearchQuery(query: string): string {
  return query.trim().replace(/\s+/g, ' ');
}

function writeHfSearchEntry(key: string, entry: HfSearchCacheEntry): boolean {
  const existing = hfSearchCache.get(key);
  if (existing && existing.order > entry.order) return false;
  hfSearchCache.delete(key);
  hfSearchCache.set(key, entry);
  while (hfSearchCache.size > HF_SEARCH_CACHE_MAX_ENTRIES) {
    const oldest = hfSearchCache.keys().next().value;
    if (oldest === undefined) break;
    hfSearchCache.delete(oldest);
  }
  return true;
}

function hydrateDefaultSearchSnapshot(cred: string, key: string): void {
  if (defaultSearchSnapshotLoadedFor === cred) return;
  defaultSearchSnapshotLoadedFor = cred;
  try {
    const parsed = JSON.parse(fs.readFileSync(hfDefaultSearchSnapshotFile(), 'utf8')) as {
      version?: unknown;
      credential?: unknown;
      fetchedAt?: unknown;
      models?: unknown;
    };
    if (
      parsed
      && typeof parsed === 'object'
      && parsed.version === 1
      && parsed.credential === cred
      && typeof parsed.fetchedAt === 'number'
      && Number.isFinite(parsed.fetchedAt)
      && Array.isArray(parsed.models)
    ) {
      writeHfSearchEntry(key, {
        at: parsed.fetchedAt,
        order: ++readSequence,
        models: parsed.models as HfModelSummary[],
      });
    }
  } catch {
    // No snapshot or unreadable file: start with a live read.
  }
}

function persistDefaultSearchSnapshot(cred: string, fetchedAt: number, models: HfModelSummary[]): void {
  try {
    const target = hfDefaultSearchSnapshotFile();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify({ version: 1, credential: cred, fetchedAt, models }, null, 2)}\n`, 'utf8');
    renameWithRetry(temp, target);
  } catch {
    // Snapshot is a cache; failure must never affect the search response.
  }
}

function runHfSearchFetch(
  urlStr: string,
  key: string,
  cred: string,
  isDefault: boolean,
  opts?: { background?: boolean; queueSignal?: AbortSignal; refresh?: boolean },
): Promise<{ models: HfModelSummary[]; fetchedAt: number }> {
  const scope = hfCooldownScope();
  const flightKey = `${scope}|${key}|${opts?.refresh === true}`;
  let flight = hfSearchInFlight.get(flightKey);
  const generation = cacheGeneration;
  if (!flight) {
    const order = ++readSequence;
    const priority: HfReadPriority = opts?.background ? 'background' : 'interactive';
    const token = hfToken();
    const created = createSharedFlight<HfModelSummary[]>(
      (flightSignal) =>
        hfReadContext
          .run({ priority, token, refresh: opts?.refresh }, () =>
            fetchHfJson<Array<Record<string, unknown>>>(urlStr, undefined, HF_READ_TIMEOUT_MS, flightSignal),
          )
          .then((raw) => {
            const models = Array.isArray(raw)
              ? raw.map(hfSummaryFromRow).filter((model): model is HfModelSummary => model !== null)
              : [];
            if (generation === cacheGeneration) {
              const fetchedAt = Date.now();
              const wrote = writeHfSearchEntry(key, { at: fetchedAt, order, models });
              if (wrote && isDefault && cred === hfCredentialKey()) {
                persistDefaultSearchSnapshot(cred, fetchedAt, models);
              }
            }
            return models;
          })
          .catch((err) => {
            if (generation === cacheGeneration) {
              const cur = hfSearchCache.get(key);
              if (cur && cur.order <= order) {
                cur.lastError = err instanceof Error ? err.message : String(err);
                cur.retryAt = Date.now() + (hfRateLimitDetails(err)?.retryAfterMs || 60_000);
              }
            }
            throw err;
          }),
      () => {
        if (hfSearchInFlight.get(flightKey) === created) hfSearchInFlight.delete(flightKey);
      },
    );
    flight = created;
    hfSearchInFlight.set(flightKey, created);
  }
  return flight.attach(opts?.queueSignal).then((models) => ({
    models,
    fetchedAt: hfSearchCache.get(key)?.at ?? Date.now(),
  }));
}

/** Search GGUF-serving model cards with SWR cache metadata. */
export async function searchHfModelsWithMeta(
  query: string,
  limit = DEFAULT_SEARCH_LIMIT,
  opts?: { signal?: AbortSignal; queueSignal?: AbortSignal; refresh?: boolean; background?: boolean },
): Promise<HfSearchAnswer> {
  const waitSignal = hfCallerWaitSignal(opts?.signal, opts?.queueSignal);
  const normalized = normalizeHfSearchQuery(query);
  const clampedLimit = Math.min(Math.max(Number.isFinite(limit) ? Math.floor(limit) : DEFAULT_SEARCH_LIMIT, 1), 50);
  const url = new URL(`${hfEndpoint()}/api/models`);
  url.searchParams.set('limit', String(clampedLimit));
  if (normalized) url.searchParams.set('search', normalized);
  // Tag filter: only repos that actually serve GGUF weights. Without it the
  // Hub returns every name match (original safetensors repos included) and the
  // expanded rows dead-end at "no GGUF files".
  url.searchParams.set('filter', 'gguf');
  url.searchParams.set('sort', 'downloads');
  url.searchParams.set('direction', '-1');

  const cred = hfCredentialKey();
  const key = `${cred}|${clampedLimit}|${normalized.toLowerCase()}`;
  const isDefault = normalized === '' && clampedLimit === DEFAULT_SEARCH_LIMIT;
  if (!opts?.refresh) {
    if (!hfSearchCache.has(key) && isDefault) {
      hydrateDefaultSearchSnapshot(cred, key);
    }
    const hit = hfSearchCache.get(key);
    if (hit) {
      hfSearchCache.delete(key);
      hfSearchCache.set(key, hit);
      const now = Date.now();
      const stale = now - hit.at >= HF_SEARCH_TTL_MS;
      if (stale && (hit.retryAt ?? 0) <= now) {
        void runHfSearchFetch(url.toString(), key, cred, isDefault, { background: true, refresh: false }).catch(() => undefined);
      }
      return {
        models: hit.models,
        stale,
        fetchedAt: hit.at,
        ...(hit.lastError ? { lastError: hit.lastError } : {}),
      };
    }
  }
  if (waitSignal?.aborted) {
    return Promise.reject(waitSignal.reason ?? new DOMException('aborted', 'AbortError'));
  }

  const fresh = await runHfSearchFetch(url.toString(), key, cred, isDefault, {
    background: opts?.background,
    queueSignal: waitSignal,
    refresh: opts?.refresh,
  });
  return { models: fresh.models, stale: false, fetchedAt: fresh.fetchedAt };
}

/** Search GGUF-serving model cards, most-downloaded first. */
export async function searchHfModels(
  query: string,
  limit = DEFAULT_SEARCH_LIMIT,
  signal?: AbortSignal,
  queueSignal?: AbortSignal,
  refresh?: boolean,
): Promise<HfModelSummary[]> {
  const answer = await searchHfModelsWithMeta(query, limit, { signal, queueSignal, refresh });
  return answer.models;
}

/** Repo id guard: `owner/name`, nothing else reaches the URL path. */
export function isValidRepoId(repo: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,94}\/[A-Za-z0-9][A-Za-z0-9._-]{0,94}$/.test(repo);
}

/**
 * Exact metadata for one repo (`GET /api/models/<repo>`). The Recommended
 * tab's pinned picks are editorial, so the trending snapshot need not carry
 * them; this read is what gives those cards their downloads/likes.
 */
export async function fetchHfModelSummary(repo: string, signal?: AbortSignal, queueSignal?: AbortSignal, refresh?: boolean): Promise<HfModelSummary> {
  if (!isValidRepoId(repo)) throw new Error('invalid model id');
  const raw = await hfJson<Record<string, unknown>>(
    `${hfEndpoint()}/api/models/${repo.split('/').map(encodeURIComponent).join('/')}`,
    HF_MODEL_TTL_MS,
    signal,
    queueSignal,
    { refresh },
  );
  const summary = raw && typeof raw === 'object' ? hfSummaryFromRow(raw) : null;
  if (!summary) throw new Error('model not found on HuggingFace');
  return summary;
}

const QUANT_RE = /\b(I?Q[2-8]_[A-Z0-9_]+|UD-I?Q[2-8]_[A-Z0-9_]+|BF16|F16|FP16|FP32|F32|IQ[1-4]_[A-Z]+)\b/i;

/** llama.cpp split weights: `…-00001-of-00002.gguf` (exactly 5 digits). */
export const SHARD_RE = /^(.+)-(\d{5})-of-(\d{5})\.gguf$/i;

/** One downloadable unit: a plain file, or a complete split-weight set. */
export interface HfShardGroup {
  /** Shard 1 — the entry the registry row and llama-server anchor at. */
  primary: HfFileEntry;
  /** Every shard, primary first; length 1 for plain single-file models. */
  parts: HfFileEntry[];
  /** Sum of all parts' bytes (what the fit/speed hints should read). */
  totalSize: number;
}

/**
 * Collapse a repo tree's split weights into one unit per group, keyed by
 * directory + base name + shard count. llama-server is handed shard 1 and
 * discovers the siblings itself, so a group downloads and registers as ONE
 * model. Incomplete groups are NOT collapsed: the partial files stay
 * individual entries so the operator sees exactly what the Hub serves.
 *
 * On top of that, the ladder must name each quant ONCE: see `collapseReruns`.
 */
export function groupHfShards(files: HfFileEntry[]): HfShardGroup[] {
  const singles: HfFileEntry[] = [];
  const groups = new Map<string, { total: number; parts: Map<number, HfFileEntry> }>();
  for (const file of files) {
    const base = file.path.slice(file.path.lastIndexOf('/') + 1);
    const match = SHARD_RE.exec(base);
    if (!match) {
      singles.push(file);
      continue;
    }
    const dir = file.path.slice(0, file.path.length - base.length).toLowerCase();
    const key = `${dir}::${match[1].toLowerCase()}::${match[3]}`;
    let group = groups.get(key);
    if (!group) {
      group = { total: Number(match[3]), parts: new Map() };
      groups.set(key, group);
    }
    group.parts.set(Number(match[2]), file);
  }
  const out: HfShardGroup[] = singles.map((file) => ({ primary: file, parts: [file], totalSize: file.size }));
  for (const group of groups.values()) {
    const parts: HfFileEntry[] = [];
    for (let part = 1; part <= group.total; part += 1) {
      const entry = group.parts.get(part);
      if (!entry) {
        // Incomplete: surface every present shard as its own row instead.
        for (const partial of group.parts.values()) out.push({ primary: partial, parts: [partial], totalSize: partial.size });
        parts.length = 0;
        break;
      }
      parts.push(entry);
    }
    if (parts.length === 0) continue;
    out.push({ primary: parts[0], parts, totalSize: parts.reduce((sum, part) => sum + part.size, 0) });
  }
  return collapseReruns(out);
}

/** How far a repo path sits below the root (`gguf/x.gguf` → 1). */
const pathDepth = (path: string): number => path.split('/').length - 1;

/** A row's identity: the file stem without `.gguf` or the `-00001-of-00002`
 *  tail, so a re-upload under another folder maps onto the row the operator
 *  already sees instead of drawing a second one. */
const rowStem = (path: string): string => {
  const base = path.slice(path.lastIndexOf('/') + 1);
  return base.replace(/\.gguf$/i, '').replace(/-\d{5}-of-\d{5}$/i, '').toLowerCase();
};

/**
 * One quant, ONE row. A maintainer re-uploading weights parks them in a dated
 * folder (`recompute-20261205/gguf/…`): the copy differs from the root upload
 * by a few hundred bytes of padding, so a name+size key would still let two
 * rows through — and the deeper copy is almost never the one being clicked.
 * The shallowest path wins, then the shorter path, then the larger set.
 *
 * Incomplete shard sets are exempt: there the shard index IS the identity, so
 * a partial upload stays visible file by file, and never shadows (or is
 * shadowed by) a complete set of the same name.
 */
function collapseReruns(groups: HfShardGroup[]): HfShardGroup[] {
  const baseOf = (group: HfShardGroup): string => group.primary.path.slice(group.primary.path.lastIndexOf('/') + 1);
  const isPartial = (group: HfShardGroup): boolean => group.parts.length === 1 && SHARD_RE.test(baseOf(group));

  const winners = new Map<string, HfShardGroup>();
  for (const group of groups) {
    if (isPartial(group)) continue;
    const stem = rowStem(group.primary.path);
    const current = winners.get(stem);
    if (
      !current
      || pathDepth(group.primary.path) < pathDepth(current.primary.path)
      || (pathDepth(group.primary.path) === pathDepth(current.primary.path)
        && (group.primary.path.length < current.primary.path.length
          || (group.primary.path.length === current.primary.path.length && group.parts.length > current.parts.length)))
    ) {
      winners.set(stem, group);
    }
  }

  const partialSeen = new Set<string>();
  return groups.filter((group) => {
    if (!isPartial(group)) return winners.get(rowStem(group.primary.path)) === group;
    if (winners.has(rowStem(group.primary.path))) return false;
    const base = baseOf(group).toLowerCase();
    if (partialSeen.has(base)) return false;
    partialSeen.add(base);
    return true;
  });
}

export type HfCompanionRole = 'drafter' | 'projector' | 'lora' | 'control';

/** A companion GGUF, grouped like weights when it is split. */
export interface HfCompanionGroup extends HfShardGroup {
  role: HfCompanionRole;
  /** llama.cpp `--spec-type` value, for a drafter. */
  kind?: string;
}

/** A repo that exists to SHIP steering data names itself (`…-control-vectors`,
 *  `cvec-…`). Its files are named for the effect (`character_focus`,
 *  `beta-long:35b-style__debias`), so the per-file rule can never see them and
 *  every one would draw as an empty "(other)" quant row. */
const CONTROL_VECTOR_REPO = /(^|[^a-z0-9])(cvec|cvecs|control[-_ .]?vectors?|steering[-_ .]?vectors?|controlvector)([^a-z0-9]|$)/i;

/** Files that are NOT target weights: a projector, a control vector, a LoRA
 *  adapter, or a drafter (by name). Order matters only for ambiguous names:
 *  a projector prefix wins, then a control-vector marker (a steering file may
 *  also carry `lora` in its name), then the adapter. */
export function hfCompanionRole(path: string, repo?: string): { role: HfCompanionRole; kind?: string } | null {
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (isProjectorName(base)) return { role: 'projector' };
  // A control vector is steering data (`--control-vector`). It is a `.gguf`
  // carrying NO weights: left in the ladder it becomes an "(other)" row that
  // installs as a "model" no engine can serve.
  if (isControlVectorName(base)) return { role: 'control' };
  // Some steering repos name their files for the EFFECT (`character_focus`,
  // `debias`), which no filename rule can read as a control vector — but the
  // REPOSITORY says what it ships. A file that still carries a quant tag is
  // weights (a few repos bundle both) and stays in the ladder.
  if (repo != null && CONTROL_VECTOR_REPO.test(repo) && !QUANT_RE.test(base)) return { role: 'control' };
  // A LoRA is a patch llama.cpp applies with `--lora`: download it WITH the
  // weights, never as a size of its own.
  if (isLoraName(base)) return { role: 'lora' };
  const kind = draftKindOf(base);
  return kind ? { role: 'drafter', kind } : null;
}

/** A quantizer's calibration data (`imatrix`, `calibration …`) is input to a
 *  quantization job, never weights to run: it has no quant tag and no launch
 *  profile, so the ladder could only draw it as an unlabeled "other" row. */
const CALIBRATION_GGUF = /(^|[^a-z0-9])(imatrix|calibrat)/i;

export function isCalibrationGguf(text: string): boolean {
  return CALIBRATION_GGUF.test(text);
}

/** Split a repo tree into launchable weights and companion artifacts. The
 *  download panel used to hide every non-weight GGUF behind the quant picker;
 *  now the operator sees drafters, projectors and LoRA adapters as separate
 *  multi-selects. Calibration dumps (`imatrix …`) belong to neither list: they
 *  are input to a quantization job, and no launcher reads them. */
export function splitHfArtifacts(groups: HfShardGroup[], repo?: string): {
  weights: HfShardGroup[];
  companions: HfCompanionGroup[];
} {
  const weights: HfShardGroup[] = [];
  const companions: HfCompanionGroup[] = [];
  for (const group of groups) {
    // Calibration data serves a quantizer, not a run: dropping it here keeps
    // it out of BOTH lists, so it never becomes a quant-less "other" row.
    if (isCalibrationGguf(group.primary.path)) continue;
    const fact = hfCompanionRole(group.primary.path, repo);
    if (!fact) {
      weights.push(group);
      continue;
    }
    companions.push({
      ...group,
      role: fact.role,
      ...(fact.kind ? { kind: fact.kind } : {}),
    });
  }
  return { weights, companions };
}

/**
 * Tokenizer artifacts a repo may ship beside its weights (HF snapshot layout):
 * chat template files plus tokenizer vocab/config files. Only names on this
 * list are fetched automatically with a model download — never unrelated JSON
 * or large data files that happen to share a repo.
 */
const TOKENIZER_FILE_ORDER = [
  'chat_template.jinja',
  'chat_template.json',
  'tokenizer_config.json',
  'tokenizer.json',
  'special_tokens_map.json',
  'added_tokens.json',
  'tokenizer.model',
  'tokenizer.model.v3',
  'sentencepiece.bpe.model',
  'spiece.model',
  'vocab.json',
  'merges.txt',
  'vocab.txt',
];
const TOKENIZER_PRIORITY = new Map(TOKENIZER_FILE_ORDER.map((name, index) => [name, index]));
const TOKENIZER_FILE_MAX_BYTES = 128 * 1024 * 1024;
const TOKENIZER_TOTAL_MAX_BYTES = 256 * 1024 * 1024;
const TOKENIZER_FILE_MAX_COUNT = 16;

/**
 * Pick the tokenizer files of a repo to download alongside the weights.
 *
 * The tree endpoint lists every file; only known tokenizer basenames qualify,
 * one file per basename (the shallowest path wins when a repo carries copies
 * under subfolders), ordered template-first and bounded in count/size so a
 * stray multi-gigabyte file can never ride along. The result is best-effort
 * at call sites: a repo without tokenizer files returns an empty list.
 */
export function selectTokenizerFiles(files: HfFileEntry[]): HfFileEntry[] {
  const picked = new Map<string, { entry: HfFileEntry; depth: number }>();
  for (const file of files) {
    const normalized = file.path.replace(/\\/g, '/');
    const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
    if (!TOKENIZER_PRIORITY.has(base)) continue;
    if (!Number.isFinite(file.size) || file.size <= 0 || file.size > TOKENIZER_FILE_MAX_BYTES) continue;
    const depth = normalized.split('/').length - 1;
    const current = picked.get(base);
    if (!current || depth < current.depth || (depth === current.depth && normalized < current.entry.path)) {
      picked.set(base, { entry: { ...file, path: normalized }, depth });
    }
  }
  const ordered = [...picked.entries()]
    .sort(([baseA, a], [baseB, b]) => {
      const priority = (TOKENIZER_PRIORITY.get(baseA) ?? 0) - (TOKENIZER_PRIORITY.get(baseB) ?? 0);
      return priority !== 0 ? priority : a.depth - b.depth || a.entry.path.localeCompare(b.entry.path);
    })
    .map(([, value]) => value.entry);
  const out: HfFileEntry[] = [];
  let total = 0;
  for (const entry of ordered) {
    if (out.length >= TOKENIZER_FILE_MAX_COUNT) break;
    if (total + entry.size > TOKENIZER_TOTAL_MAX_BYTES) continue;
    out.push(entry);
    total += entry.size;
  }
  return out;
}

/** The label fill is best-effort enrichment, not a read the page waits on by
 *  design: ONE shared deadline bounds the whole pass so expanding a card never
 *  stacks a network window per unlabeled row. */
const HF_QUANT_FILL_BUDGET_MS = 8_000;
const HF_QUANT_FILL_CONCURRENCY = 4;

async function fillHfQuantTags(
  repo: string,
  groups: HfShardGroup[],
  signal?: AbortSignal,
  opts?: { refresh?: boolean },
): Promise<{ groups: HfShardGroup[]; incomplete: boolean }> {
  const queue = groups.filter((group) => group.primary.quant == null);
  if (queue.length === 0) return { groups, incomplete: false };
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), HF_QUANT_FILL_BUDGET_MS);
  const onCallerAbort = () => deadline.abort();
  if (signal) {
    if (signal.aborted) deadline.abort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const tags = new Map<string, string>();
  let sawNullProbe = false;
  const worker = async (): Promise<void> => {
    for (let group = queue.shift(); group; group = queue.shift()) {
      if (deadline.signal.aborted) break;
      const probe = await probeGgufMeta(hfFileUrl(repo, group.primary.path), deadline.signal, opts);
      if (probe === null) sawNullProbe = true;
      const tag = probe ? ggufFileTypeTag(probe.fileType) : null;
      if (tag) tags.set(group.primary.path, tag);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(HF_QUANT_FILL_CONCURRENCY, queue.length) }, worker));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
  const incomplete = deadline.signal.aborted || queue.length > 0 || sawNullProbe;
  if (tags.size === 0) return { groups, incomplete };
  return {
    groups: groups.map((group) => {
      const tag = tags.get(group.primary.path);
      return tag ? { ...group, primary: { ...group.primary, quant: tag } } : group;
    }),
    incomplete,
  };
}

/**
 * Label the weight rows the filename could not name. Custom spellings
 * (`…-AD-IQ2-Quality-v3.gguf`) miss `QUANT_RE`, but the GGUF header still
 * declares `general.file_type`, and the same cached Range probe the compat
 * read uses answers it — one request per shard 1, shared with the arch read.
 * A failed or typeless header leaves the row unlabeled ("other" in the
 * console), never guessed.
 */
export async function withHfQuantTags(
  repo: string,
  groups: HfShardGroup[],
  signal?: AbortSignal,
  opts?: { refresh?: boolean },
): Promise<HfShardGroup[]> {
  return (await fillHfQuantTags(repo, groups, signal, opts)).groups;
}

/** The quant tag in a GGUF filename (`Model-Q4_K_M.gguf` → `Q4_K_M`). */
export function parseGgufQuant(filename: string): string | undefined {
  const match = QUANT_RE.exec(filename);
  return match ? match[1].toUpperCase() : undefined;
}

/**
 * Parameter count in billions from any name segment (`30B-A3B` → 30,
 * `0.6B` → 0.6, `135M` → 0.135). The B form wins over M when both appear.
 */
export function parseParamsB(name: string): number | undefined {
  for (const match of name.matchAll(/[._-](\d+(?:\.\d+)?)B\b/gi)) {
    const value = Number(match[1]);
    if (value > 0 && value < 2000) return value;
  }
  for (const match of name.matchAll(/[._-](\d+)M\b/g)) {
    const value = Number(match[1]);
    if (value > 0) return value / 1000;
  }
  return undefined;
}

/** The Hub's tree endpoint, flattened: only files, GGUF entries annotated. */
function hfTreeUrl(repo: string): string {
  return `${hfEndpoint()}/api/models/${repo}/tree/main?recursive=true`;
}

export async function fetchHfModelFiles(repo: string, signal?: AbortSignal, queueSignal?: AbortSignal, opts?: HfJsonOptions): Promise<HfFileEntry[]> {
  if (!isValidRepoId(repo)) throw new Error('invalid model id');
  const raw = await hfJson<Array<Record<string, unknown>>>(hfTreeUrl(repo), HF_TREE_TTL_MS, signal, queueSignal, opts);
  if (!Array.isArray(raw)) return [];
  const files: HfFileEntry[] = [];
  for (const row of raw) {
    if (row.type !== 'file' || typeof row.path !== 'string') continue;
    const lfs = (row.lfs ?? null) as { size?: unknown; oid?: unknown } | null;
    const size = typeof lfs?.size === 'number' ? lfs.size : typeof row.size === 'number' ? row.size : 0;
    const oid = typeof lfs?.oid === 'string' && /^[0-9a-f]{64}$/.test(lfs.oid) ? lfs.oid : undefined;
    const isGguf = row.path.toLowerCase().endsWith('.gguf');
    files.push({
      path: row.path,
      size,
      ...(oid ? { sha256: oid } : {}),
      ...(isGguf ? { quant: parseGgufQuant(row.path) } : {}),
      ...(isGguf ? { paramsB: parseParamsB(row.path) ?? parseParamsB(repo) } : {}),
    });
  }
  return files;
}

/**
 * Hub compatibility the LOADED engines can prove for a repo tree BEFORE any
 * download, attributed per engine. The vocabulary is each engine's own
 * DECLARED compat set (`runtime.familyArches` / `archForModelType` /
 * `catalog()` — ADR-0049 §4); this function holds no engine name. Evidence
 * tiers, strongest first:
 *  - `native` — the tree ships the engine's own single-file packs (the
 *    extension a `shape-pack` family anchors on, or its declared
 *    finished-pack marker).
 *  - `inplace` — the tree matches a catalog `gguf-inplace` family's pinned
 *    files: the engine reads those GGUFs directly, no split/pack step, no
 *    merged-tensor risk.
 *  - `verified` — the shard's GGUF header declares an arch inside that
 *    engine's `familyArches` (the engine parses exactly this string), so the
 *    only step left is the pack build; no "maybe" about it running.
 *  - `possible` — the repo's `config.json` `model_type` maps into that
 *    engine's family arches. WEAK evidence: one model_type spelling covers
 *    several engines' arches (qwen3_moe is both the served Qwen3.6 line and
 *    the plain Qwen3-30B arch no compile exists for), so the real arch is
 *    known only when the serve gate reads the header.
 *  - `unsupported` — a readable model_type or header arch maps outside that
 *    engine's set (a decidable NO).
 * A tier is absent for an engine that proved nothing: silence, never a guess.
 */
export type HfEngineCompatTier = 'native' | 'inplace' | 'verified' | 'possible' | 'unsupported';

export interface HfEngineCompat {
  /** The strongest evidence ANY loaded engine proved (native wins, then
   *  inplace, verified, possible, unsupported). */
  tier: HfEngineCompatTier;
  /** Per-engine evidence keyed by engine id — the console filters on ONE
   *  engine's tier instead of a union that silently mixes them. An engine
   *  that proved nothing is absent; engines with no declared Hub-compat
   *  vocabulary (llama.cpp serves any GGUF without declaring arches) never
   *  appear at all. */
  engines: Record<string, HfEngineCompatTier>;
}

/** Which tier wins when one repo is described as a single aggregate. */
const COMPAT_RANK: Record<HfEngineCompatTier, number> = {
  native: 4,
  inplace: 3,
  verified: 2,
  possible: 1,
  unsupported: 0,
};

/** The config read rides the tree's window: one Hub quota, one cache. */
const HF_COMPAT_TTL_MS = HF_TREE_TTL_MS;

/**
 * Remote GGUF header probe. Many quant repos strip `config.json` (the GSQ/
 * RCO community uploads do), so the only pre-download evidence left is the
 * GGUF header itself — `general.architecture` and `general.file_type` sit in
 * the metadata section of shard 1, and the Hub honors Range reads. The bytes
 * are parsed by `readGgufMetaFromBytes` (gguf.ts — the ONE GGUF format
 * implementation, proven against every local model scan), never a second
 * hand-rolled walk. ONE probe answers both questions (compat tier and market
 * label), because they read the same bytes.
 */
const GGUF_PROBE_WINDOWS = [256 * 1024, 2 * 1024 * 1024, 16 * 1024 * 1024];

/** What one cached header read proved: the arch a compat tier reads and the
 *  file type a market row renders. */
interface HfGgufProbe {
  arch?: string;
  fileType?: number;
  /** Definitive non-GGUF / unsupported version parse (cached for full TTL). */
  invalid?: boolean;
}

/** A failed header read is remembered briefly so re-expanding a card does not
 *  pay the whole 15 s probe budget again while the mirror is stalling. */
const HF_PROBE_MISS_TTL_MS = 30_000;

/** Wait for a shared read, but never longer than the caller's budget. The
 *  shared read is not aborted: it may warm the cache for the next expand. */
function withinSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (err instanceof HfRateLimitError) reject(err);
        else resolve(null);
      },
    );
  });
}

function writeHfProbe(key: string, data: HfGgufProbe | null, order: number, generation: number): void {
  if (generation !== cacheGeneration || (hfProbeCache.get(key)?.order ?? 0) > order) return;
  hfProbeCache.delete(key);
  hfProbeCache.set(key, { at: Date.now(), order, data });
  while (hfProbeCache.size > HF_PROBE_CACHE_MAX_ENTRIES) {
    const oldest = hfProbeCache.keys().next().value;
    if (oldest === undefined) break;
    hfProbeCache.delete(oldest);
  }
}

async function readGgufProbe(url: string, key: string, scope: string): Promise<HfGgufProbe | null> {
  // ONE deadline bounds every window of a probe: a slow mirror must not get a
  // fresh timeout per window and stack them into a minute-long expand.
  const deadlineController = new AbortController();
  const deadline = deadlineController.signal;
  const timer = setTimeout(() => deadlineController.abort(new Error('hf probe deadline')), HF_READ_TIMEOUT_MS);
  const resetSignal = cacheResetController.signal;
  const onReset = () => deadlineController.abort(resetSignal.reason);
  if (resetSignal.aborted) deadlineController.abort(resetSignal.reason);
  else resetSignal.addEventListener('abort', onReset, { once: true });
  const auth = hfAuthHeaders();
  const order = ++readSequence;
  const generation = cacheGeneration;
  const miss = (): null => {
    writeHfProbe(key, null, order, generation);
    return null;
  };
  try {
    // The arch key sits near the top of the metadata; the tokenizer arrays that
    // follow it are the bulk. One 16 MB read therefore wasted the whole 15 s
    // deadline on a slow mirror and answered "unknown" for EVERY repo — so the
    // window starts small and only grows when the parser says it was cut off.
    for (const windowSize of GGUF_PROBE_WINDOWS) {
      if (deadline.aborted) return miss();
      let window: Buffer;
      try {
        const res = await gatedTransport(url, {
          headers: { 'User-Agent': USER_AGENT, ...auth, Range: `bytes=0-${windowSize - 1}` },
          signal: deadline,
        }, deadline, scope);
        if (!res.ok && res.status !== 206) {
          if (res.status === 429) {
            noteHfRateLimit(res.headers.get('retry-after'), scope);
            await res.body?.cancel().catch(() => undefined);
            throw hfStatusError(429, scope);
          }
          await res.body?.cancel().catch(() => undefined);
          return miss();
        }
        // Read AT MOST the window, so a mirror that ignores Range cannot pull a
        // multi-GB body while the deadline runs out.
        const chunks: Uint8Array[] = [];
        let received = 0;
        if (res.body) {
          const reader = res.body.getReader();
          while (received < windowSize) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              chunks.push(value);
              received += value.length;
            }
          }
          await reader.cancel().catch(() => undefined);
          window = Buffer.concat(chunks);
        } else {
          window = Buffer.from(await res.arrayBuffer());
        }
      } catch (err) {
        if (err instanceof HfRateLimitError) throw err;
        // A timeout/abort is not evidence about the file; a bigger window would
        // only be slower, so this probe reports "unknown" for this read.
        return miss();
      }
      const meta = readGgufMetaFromBytes(window, { fileType: true });
      if (meta.ok) {
        const probe: HfGgufProbe = {
          ...(typeof meta.arch === 'string' ? { arch: meta.arch } : {}),
          ...(meta.fileType != null ? { fileType: meta.fileType } : {}),
        };
        writeHfProbe(key, probe, order, generation);
        return probe;
      }
      // Only a short window is retryable; `not-gguf` / a bad version is final.
      if (meta.reason !== 'truncated') {
        const invalid: HfGgufProbe = { invalid: true };
        writeHfProbe(key, invalid, order, generation);
        return invalid;
      }
    }
    return miss();
  } finally {
    clearTimeout(timer);
    resetSignal.removeEventListener('abort', onReset);
  }
}

async function probeGgufMeta(url: string, signal?: AbortSignal, opts?: { refresh?: boolean }): Promise<HfGgufProbe | null> {
  if (signal?.aborted) return null;
  const key = `gguf|${hfDataKey(url)}`;
  const now = Date.now();
  const hit = hfProbeCache.get(key);
  const refresh = opts?.refresh ?? hfReadContext.getStore()?.refresh;
  if (hit && !refresh) {
    const ttl = hit.data === null ? HF_PROBE_MISS_TTL_MS : HF_COMPAT_TTL_MS;
    if (now - hit.at < ttl) {
      // Re-insert so eviction drops the least recently READ probe.
      hfProbeCache.delete(key);
      hfProbeCache.set(key, hit);
      return hit.data;
    }
    hfProbeCache.delete(key);
  }
  const flightKey = `${hfCooldownScope()}|${key}|${refresh === true}`;
  const pending = hfProbeInFlight.get(flightKey);
  if (pending) return withinSignal(pending, signal);
  const scope = hfCooldownScope();
  const request = readGgufProbe(url, key, scope)
    .finally(() => {
      if (hfProbeInFlight.get(flightKey) === request) hfProbeInFlight.delete(flightKey);
    });
  hfProbeInFlight.set(flightKey, request);
  return withinSignal(request, signal);
}

async function probeGgufArch(url: string, signal?: AbortSignal, opts?: { refresh?: boolean }): Promise<string | null> {
  return (await probeGgufMeta(url, signal, opts))?.arch ?? null;
}

export async function fetchHfEngineCompat(
  repo: string,
  files: HfFileEntry[],
  signal?: AbortSignal,
  opts?: { refresh?: boolean },
): Promise<HfEngineCompat | null> {
  const lower = (p: string) => p.toLowerCase();
  // Only engines that DECLARE what they serve can answer this question; an
  // engine that accepts every GGUF proves nothing before the file is read,
  // so it contributes no tier and no marketplace filter entry. A DISABLED
  // engine (the per-engine console switch, ADR-0045 §10) is equally out: its
  // rows refuse every install, so evidence for it would be a filter entry
  // whose clicks all fail — the same rule the catalog tabs follow.
  const engines = launchableEngines().filter((engine) =>
    engineDeclaresHubCompat(engine) && resolveEngineEnabled(engine.id, engine.enabledByDefault));
  if (engines.length === 0) return null;
  const tiers: Record<string, HfEngineCompatTier> = {};
  const hasGguf = files.some((file) => lower(file.path).endsWith('.gguf'));
  const lowerPaths = files.map((file) => path.basename(file.path).toLowerCase());

  // Native + inplace evidence is tree-local and strongest. Both shapes are
  // DERIVED from the engine's own declarations — this function names no
  // vendor:
  //  - a single-file native pack, recognized by the extension its
  //    `shape-pack` catalog family anchors on;
  //  - the engine's DECLARED finished-pack marker (its packer publishes it
  //    LAST, so a half-built pack cannot match — the marker is the proof);
  //  - a gguf-inplace family's PINNED file names (the same matcher the serve
  //    gate uses against the catalog's own file lists).
  for (const engine of engines) {
    const suffixes = enginePackSuffixesFor(engine);
    const marker = engine.runtime?.hubNativePackMarker?.toLowerCase();
    if (suffixes.some((suffix) => files.some((file) => lower(file.path).endsWith(suffix))) ||
        (marker !== undefined && files.some((file) => lower(file.path) === marker))) {
      tiers[engine.id] = 'native';
      continue;
    }
    if (!hasGguf) continue;
    const catalog = effectiveCatalog(engine);
    const inplace = catalog?.families.some((family) =>
      family.layout.kind === 'gguf-inplace' &&
      family.models.some((model) => model.files.some((pinned) => lowerPaths.includes(path.basename(pinned.path).toLowerCase())))
    );
    if (inplace) tiers[engine.id] = 'inplace';
  }

  const hasConfig = lowerPaths.includes('config.json');
  const pending = engines.filter((engine) => tiers[engine.id] === undefined && (hasGguf || hasConfig));
  // Both evidence reads are independent and the header outranks a config
  // hint: a config `model_type` means something to an engine declaring the
  // map, the GGUF header to one declaring its arch set. An engine with a map
  // AND an arch set (Strata) used to stop at the weaker `possible` verdict
  // whenever config.json existed, and an engine with arches only (Magnitude)
  // got NO verdict at all then — the header read must not be gated on the
  // config read's absence.
  const usesConfig = hasConfig && pending.some((engine) => typeof engine.runtime?.archForModelType === 'function');
  const usesArches = pending.some((engine) => engineServedArches(engine).length > 0);
  // Shard 1 of the MODEL, not the smallest GGUF — an imatrix or calibration
  // dump is smaller than any weight shard and its header proves nothing
  // about the model. The `-00001-of-` name is the writer's own shard mark.
  const ggufs = files.filter((file) => lower(file.path).endsWith('.gguf'));
  const shard1 = ggufs.find((file) => /-00001-of-\d+\.gguf$/i.test(file.path))
    ?? ggufs.find((file) => !/-\d+-of-\d+\.gguf$/i.test(file.path) && !isCalibrationGguf(file.path))
    ?? ggufs[0];
  // A tree without a root config.json is not asked for one: most GGUF uploads
  // strip it, and an uncached 404 added a whole round trip to every expand.
  // The config read is a cacheable Hub read and stays signal-free; the caller's
  // budget bounds only how long THIS call waits for it.
  const configTask = usesConfig && !signal?.aborted
    ? hfJson<Record<string, unknown>>(`${hfEndpoint()}/${repo}/resolve/main/config.json`, HF_COMPAT_TTL_MS, undefined, undefined, { refresh: opts?.refresh }).catch((err) => {
      if (err instanceof HfRateLimitError) throw err;
      return null;
    })
    : Promise.resolve(null);
  const headerTask = usesArches && shard1 && !signal?.aborted
    ? probeGgufArch(hfFileUrl(repo, shard1.path), signal, opts)
    : Promise.resolve(null);
  const [configRaw, arch] = await Promise.all([
    withinSignal(configTask, signal),
    headerTask,
  ]);
  const config = configRaw as Record<string, unknown> | null;
  if (config) {
    const modelType = config.model_type;
    for (const engine of pending) {
      const mapArch = engine.runtime?.archForModelType;
      if (typeof mapArch !== 'function') continue;
      // The config's model_type is WEAK evidence: several engines' files share
      // one spelling (qwen3_moe covers both the served Qwen3.6 line and the
      // plain Qwen3-30B arch no engine compile exists for), so it says
      // "possible" — the serve gate's own arch read stays the decider. A
      // readable config whose model_type maps outside this engine's set is its
      // decidable no; an unreadable/gated config stays unknown (absent).
      if (typeof modelType !== 'string') continue;
      tiers[engine.id] = mapArch(modelType) ? 'possible' : 'unsupported';
    }
  }
  if (arch) {
    for (const engine of pending) {
      const arches = engineServedArches(engine);
      if (arches.length === 0) continue;
      // The header arch IS the file's own identity: the engine parses
      // exactly this string, so a whitelisted arch here is VERIFIED — the
      // pack build is the only step left, never a "maybe it runs".
      tiers[engine.id] = arches.includes(arch) ? 'verified' : 'unsupported';
    }
  }

  const values = Object.values(tiers);
  if (values.length === 0) return null;
  const tier = values.reduce((best, next) => (COMPAT_RANK[next] > COMPAT_RANK[best] ? next : best));
  return { tier, engines: tiers };
}

/** The route budget the console waits behind; the same budget bounds the
 *  background warmer so no single repo can hold a worker longer than an
 *  interactive expand would. */
export const HF_MODEL_ROUTE_BUDGET_MS = 17_000;
export const HF_MODEL_ENRICH_MAX_MS = 8_000;

interface HfModelPayloadBuild {
  body: Record<string, unknown>;
  treeAt: number;
  complete: boolean;
}

async function assembleHfModelPayload(repo: string, queueSignal?: AbortSignal, refresh?: boolean): Promise<HfModelPayloadBuild> {
  const startedAt = Date.now();
  const treeKey = hfDataKey(hfTreeUrl(repo));
  const files = await fetchHfModelFiles(repo, undefined, queueSignal, { refresh, allowStale: false });
  const treeAt = hfCache.get(treeKey)?.at ?? startedAt;
  const grouped = groupHfShards(files.filter((file) => file.path.toLowerCase().endsWith('.gguf')));
  const { weights, companions } = splitHfArtifacts(grouped, repo);
  // Compat rides the tree response: the expand is the decision moment, and
  // the tier needs exactly the files this route already fetched. Rows whose
  // filename carries no standard quant tag (`…-IQ2-Quality.gguf`) still
  // declare their type in the GGUF header; a cached Range read of the
  // group's shard 1 labels them with the quant the picker renders. Both
  // enrichments share one budget and run in parallel.
  const enrichMs = Math.min(HF_MODEL_ENRICH_MAX_MS, HF_MODEL_ROUTE_BUDGET_MS - (Date.now() - startedAt));
  let engineCompat: HfEngineCompat | null = null;
  let labeled = weights;
  let complete = false;
  if (enrichMs > 0) {
    const budget = AbortSignal.timeout(enrichMs);
    let failed = false;
    const [compat, tagResult] = await Promise.all([
      fetchHfEngineCompat(repo, files, budget, { refresh }).catch((err) => {
        if (err instanceof HfRateLimitError) throw err;
        failed = true;
        return null;
      }),
      fillHfQuantTags(repo, weights, budget, { refresh }).catch((err) => {
        if (err instanceof HfRateLimitError) throw err;
        failed = true;
        return { groups: weights, incomplete: true };
      }),
    ]);
    engineCompat = compat;
    labeled = tagResult.groups;
    complete = !budget.aborted && !failed && !tagResult.incomplete;
  }
  const entry = (group: HfShardGroup) => {
    if (group.parts.length === 1) return group.primary;
    const { sha256: _shardSha, ...primary } = group.primary;
    return {
      ...primary,
      size: group.totalSize,
      shardCount: group.parts.length,
      parts: group.parts.map((part) => ({ path: part.path, size: part.size, ...(part.sha256 ? { sha256: part.sha256 } : {}) })),
    };
  };
  const body = {
    status: 'ok' as const,
    repo,
    files: labeled.map(entry),
    companions: companions.map((group) => ({
      ...entry(group),
      role: group.role,
      ...(group.kind ? { kind: group.kind } : {}),
    })),
    engineCompat,
  };
  return { body, treeAt, complete };
}

/** One flight per repo payload: an interactive expand and a background warm
 *  asking for the same repo share one assembly. The cache key is captured
 *  before the read so an egress/engine flip mid-flight cannot mislabel it. */
export function loadHfModelPayload(
  repo: string,
  opts?: { background?: boolean; queueSignal?: AbortSignal; refresh?: boolean },
): Promise<Record<string, unknown>> {
  const foreground = opts?.background !== true;
  if (opts?.queueSignal?.aborted) {
    return Promise.reject(opts.queueSignal.reason ?? new DOMException('aborted', 'AbortError'));
  }
  const trackForeground = (p: Promise<Record<string, unknown>>): Promise<Record<string, unknown>> => {
    if (!foreground) return p;
    foregroundLoads += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      foregroundLoads -= 1;
      if (foregroundLoads === 0) pumpWarmQueue();
    };
    p.then(release, release);
    return p;
  };
  const key = hfModelPayloadKey(repo);
  const flightKey = `${hfCooldownScope()}|${key}|${opts?.refresh === true}`;
  let flight = hfModelPayloadInFlight.get(flightKey);
  if (!flight) {
    const generation = cacheGeneration;
    const cached = hfModelPayloads.get(key);
    const order = ++readSequence;
    const token = hfToken();
    const created = createSharedFlight<Record<string, unknown>>(
      (flightSignal) =>
        hfReadContext
          .run(
            { priority: foreground ? 'interactive' : 'background', token, refresh: opts?.refresh },
            () => assembleHfModelPayload(repo, flightSignal, opts?.refresh),
          )
          .then(({ body, treeAt, complete }) => {
            if (generation === cacheGeneration) writeHfModelPayloadKey(key, body, !complete, treeAt, order);
            return body;
          })
          .catch((err) => {
            if (cached && generation === cacheGeneration && hfModelPayloads.get(key) === cached) {
              cached.retryAt = Date.now() + (hfRateLimitDetails(err)?.retryAfterMs || 60_000);
            }
            throw err;
          }),
      () => {
        if (hfModelPayloadInFlight.get(flightKey) === created) hfModelPayloadInFlight.delete(flightKey);
      },
    );
    flight = created;
    hfModelPayloadInFlight.set(flightKey, created);
  }
  return trackForeground(flight.attach(opts?.queueSignal));
}

/**
 * Resumable download URL for one repo file (the Hub honors Range). `revision`
 * is a pinned commit: an engine catalog names one so the bytes installed are
 * the bytes it validated, not whatever `main` holds today.
 */
export function hfFileUrl(repo: string, filename: string, revision?: string): string {
  const ref = revision && /^[0-9a-f]{7,40}$/i.test(revision) ? revision : 'main';
  return `${hfEndpoint()}/${repo}/resolve/${ref}/${filename.split('/').map(encodeURIComponent).join('/')}`;
}

/** Format helpers the console and the marketplace rows share. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(1)} GB`;
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(0)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}
