/**
 * Per-run request accounting for a live local engine (ADR-0046).
 *
 * The gateway is the only party that sees a local call — clients dial the
 * gateway, never the engine's loopback port (ADR-0044 §4) — so the numbers here
 * are not an approximation of the traffic, they ARE the traffic. Nothing in
 * this module scrapes an engine: a `/metrics` surface is a llama.cpp fact, and
 * reading it would make the monitor answer "unknown" for every other runtime
 * (the per-engine branching ADR-0045 removed).
 *
 * The seam is the `local` provider decorator (`local-provider.ts`), which
 * already resolves WHICH run answers. `createCompletion` and `createStream`
 * both feed this module, so the streamed and buffered paths are ONE accounting
 * plane — the same discipline the cache-integrity gate demands.
 *
 * Counters are PROCESS-LOCAL and live beside `runs.json`, never inside it: the
 * persisted record is lifecycle state the boot sweep adopts, while a rate is a
 * derived observation. Persisting it would let a four-hour-old TPS read as a
 * live figure after a gateway restart.
 */
import { appendRunLog } from './runner.js';

/** One timing observation — the rolling pair of §3 (aggregate + latest). */
export interface RateSample {
  /** Number of observations folded into this sample. */
  samples: number;
  /** Mean over every observation since the run started. */
  avg: number;
  /** Most recent observation (what "right now" means). */
  last: number;
}

export interface LocalRunStats {
  runId: string;
  /** Requests currently being served by this run (gauge). */
  inFlight: number;
  /** Requests completed successfully since this process started. */
  requests: number;
  /** Requests that threw before answering (breaker/route handled them). */
  errors: number;
  /** Token totals across completed requests. */
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** Request start → first GENERATED delta of any kind (reasoning, refusal,
   *  tool arguments or answer text). Absent until one path reports it. */
  ttftMs: RateSample | null;
  /** Output tokens ÷ decode window (first delta → end). Absent until a streamed
   *  path relayed enough deltas to bound a window (see `markGeneratedDelta`). */
  decodeTps: RateSample | null;
  /** True when every observation came from a buffered (non-streamed) path, so
   *  the TTFT figure is "the whole response" rather than a first-token wait. */
  bufferedOnly: boolean;
  /** Wall-clock of the last completed request (0 = none yet). */
  lastRequestAt: number;
  /** Epoch ms this process began counting (a restart resets the window). */
  since: number;
}

/** An in-flight request's start instant, keyed by run id. */
interface PendingMark {
  startedAt: number;
  /** Wall clock of the FIRST generated delta of any kind — a reasoning token
   *  counts. Before the window opened on TEXT only, a thinking model's whole
   *  reasoning phase was excluded from the decode window while its tokens were
   *  still counted in the numerator, so the rate read several times too high. */
  firstDeltaAt: number | null;
  /** How many generated deltas have been relayed. A rate needs an INTERVAL: one
   *  delta (or a response the upstream coalesced into a single chunk) has no
   *  decode window at all, and dividing by the few milliseconds it took to
   *  relay would report a physically impossible figure. */
  deltas: number;
  /** Set on the first settle — a mark releases its gauge exactly once. */
  released?: boolean;
}
const stats = new Map<string, LocalRunStats>();
/** In-flight marks per run — a run can serve several requests at once. */
const pending = new Map<string, PendingMark[]>();
/** When this process began counting. Every row shares it, so the monitor can
 *  date the window once instead of per run — the fact that tells an operator
 *  WHY a record from an earlier boot has no numbers. */
const COUNTERS_SINCE = Date.now();

function blank(runId: string): LocalRunStats {
  return {
    runId,
    inFlight: 0,
    requests: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    ttftMs: null,
    decodeTps: null,
    bufferedOnly: false,
    lastRequestAt: 0,
    since: COUNTERS_SINCE,
  };
}

function rowFor(runId: string): LocalRunStats {
  let row = stats.get(runId);
  if (!row) {
    row = blank(runId);
    stats.set(runId, row);
  }
  return row;
}

/** Fold one observation into a rolling pair. */
function fold(sample: RateSample | null, value: number): RateSample {
  if (!Number.isFinite(value) || value < 0) return sample ?? { samples: 0, avg: 0, last: 0 };
  if (!sample) return { samples: 1, avg: value, last: value };
  const samples = sample.samples + 1;
  return { samples, avg: (sample.avg * sample.samples + value) / samples, last: value };
}

/**
 * Register a request about to be served by `runId`. Returns the mark that
 * `completeRequest` / `failRequest` must hand back, so two concurrent requests
 * on the same run never overwrite each other's timing.
 */
export function beginRequest(runId: string): PendingMark {
  const row = rowFor(runId);
  row.inFlight += 1;
  const mark: PendingMark = { startedAt: Date.now(), firstDeltaAt: null, deltas: 0 };
  const queue = pending.get(runId) ?? [];
  queue.push(mark);
  pending.set(runId, queue);
  return mark;
}

/**
 * Note one generated delta for `mark` — the instant the first one arrives closes
 * the TTFT window and opens the decode window.
 *
 * EVERY generated carrier counts: answer text, reasoning, a reasoning summary,
 * a refusal and tool-call arguments. A thinking model spends most of its
 * generation inside `response.reasoning.delta`; opening the window only at the
 * first answer token divided reasoning-inclusive output tokens by an answer-only
 * window and reported a rate several times the engine's real one.
 */
export function markGeneratedDelta(mark: PendingMark): void {
  mark.deltas += 1;
  if (mark.firstDeltaAt === null) mark.firstDeltaAt = Date.now();
}

function release(runId: string, mark: PendingMark): void {
  // Only the FIRST release of a mark moves the gauge: a completed request that
  // is later settled again (a `finally` after the loop's own settle) must not
  // decrement a slot another request now holds.
  if (mark.released) return;
  mark.released = true;
  const queue = pending.get(runId);
  if (queue) {
    const idx = queue.indexOf(mark);
    if (idx >= 0) queue.splice(idx, 1);
    if (queue.length === 0) pending.delete(runId);
  }
  const row = stats.get(runId);
  if (row && row.inFlight > 0) row.inFlight -= 1;
}

/**
 * The run answered 503 `local_run_inactive` before any dial: an operator's
 * deliberate stop is NOT a failed request (ADR-0046 §2). The in-flight slot is
 * released without touching `errors`, and the row a never-answering run created
 * is dropped again — otherwise every attempt against a stopped model inflates
 * the monitor's error count and the page blames the engine for a state the
 * operator chose.
 */
export function skipRequest(runId: string, mark: PendingMark): void {
  release(runId, mark);
  const row = stats.get(runId);
  if (row && row.inFlight === 0 && row.requests === 0 && row.errors === 0) stats.delete(runId);
}

/**
 * Record a completed request. `usage` is the canonical usage the provider
 * returned (or the terminal event of a streamed call) — the single source of
 * token facts, so a path that forgets to expose usage is visibly a zero here
 * rather than a plausible-looking estimate.
 */
export function completeRequest(
  runId: string,
  mark: PendingMark,
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
  },
  options: { streamed: boolean }
): void {
  const row = rowFor(runId);
  const endedAt = Date.now();
  row.requests += 1;
  row.lastRequestAt = endedAt;
  row.inputTokens += Math.max(0, usage.inputTokens ?? 0);
  row.outputTokens += Math.max(0, usage.outputTokens ?? 0);
  row.cachedInputTokens += Math.max(0, usage.cachedInputTokens ?? 0);

  // A buffered path has no first-chunk instant, so its "TTFT" is the whole
  // response. That is a different measurement; keep it in the average but tell
  // the page, so the figure is never read as a first-token wait.
  if (!options.streamed) {
    row.bufferedOnly = true;
    row.ttftMs = fold(row.ttftMs, endedAt - mark.startedAt);
  } else if (mark.firstDeltaAt !== null) {
    row.ttftMs = fold(row.ttftMs, mark.firstDeltaAt - mark.startedAt);
  }
  // A streamed path that relayed NO generated delta has no first token at all
  // (an answer the upstream truncated during prefill, an empty completion). Its
  // total duration is not a time-to-first-token, so nothing is folded — folding
  // it made an 18-second empty stream look like an 18-second TTFT.

  const outputTokens = Math.max(0, usage.outputTokens ?? 0);
  const window = endedAt - (mark.firstDeltaAt ?? endedAt);
  // Two generated deltas are the minimum that bound a decode INTERVAL. A
  // single-delta answer (or a response the upstream coalesced into one chunk)
  // has no measurable window, and the few milliseconds it took to relay would
  // divide into a tok/s figure no engine can reach.
  if (options.streamed && mark.deltas >= 2 && outputTokens > 0 && window > 0) {
    row.decodeTps = fold(row.decodeTps, (outputTokens / window) * 1000);
  }

  release(runId, mark);
}

/** Record a request that threw. The gauge is still released — a leaked slot
 *  would make the in-flight number climb forever and the page lie. */
export function failRequest(runId: string, mark: PendingMark, error?: unknown): void {
  // One mark is one request. A streamed path settles inside its wrapper AND may
  // rethrow into a second settle at the caller; `release` is idempotent, but
  // `errors` is not, so a released mark must not count a second failure —
  // otherwise every streaming failure inflates the monitor's error total.
  if (mark.released) return;
  const row = rowFor(runId);
  row.errors += 1;
  row.lastRequestAt = Date.now();
  release(runId, mark);
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (text) appendRunLog(runId, 'gateway', `request failed: ${text}`);
}

/**
 * One run's counters, or null when THIS PROCESS never observed the run.
 *
 * Null is not zero: a run that ended before the current gateway boot (or one
 * that has not served a request yet) has no row here, and answering a blank
 * struct would let the console print "0 requests" over a record that may well
 * have served traffic under a previous process. Callers that want "no traffic"
 * (a live run waiting for its first call) know that from the run's own status;
 * callers that want the window call `countersSince()`.
 */
export function statsFor(runId: string): LocalRunStats | null {
  return stats.get(runId) ?? null;
}

/** Epoch ms this process began counting (ADR-0046 §4 — the window's start). */
export function countersSince(): number {
  return COUNTERS_SINCE;
}

/** Every run's counters (the monitor's merge source). READ ONLY — the map is
 *  the module's own state; a caller that prunes must use `pruneStats`, so a
 *  route never mutates state merely by rendering. */
export function allStats(): Map<string, LocalRunStats> {
  return stats;
}

/** Drop counters whose run the registry no longer knows (called by the monitor
 *  and the prune route). Returns how many rows went. */
export function pruneStats(known: ReadonlySet<string>): number {
  let dropped = 0;
  for (const id of [...stats.keys()]) {
    if (known.has(id)) continue;
    stats.delete(id);
    pending.delete(id);
    dropped += 1;
  }
  return dropped;
}

/** Drop counters for runs that no longer exist (prune follows `runs.json`). */
export function dropStats(runId: string): void {
  stats.delete(runId);
  pending.delete(runId);
}

/**
 * Test seam: wipe every counter. Production never clears the map wholesale —
 * a run's counters die with the run (`dropStats`).
 */
export function resetStatsForTests(): void {
  stats.clear();
  pending.clear();
}