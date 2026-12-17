/**
 * Module-level registry of live local-model transfers (GGUF downloads, key
 * `model:<repo>/<path>`; engine installs, key `engine:<id>:<target>`).
 *
 * This deliberately lives OUTSIDE React. The previous wiring kept the download
 * loop and its AbortController inside the page component, and the unmount
 * cleanup treated a route change the same as closing the
 * app: walking away from the marketplace mid-download aborted the stream AND
 * posted the gateway cancel, so coming back showed no progress bar and the
 * operator had to click Download again to resume. A download is measured in
 * gigabytes and minutes — a route switch must not touch it.
 *
 * Ownership after this change:
 * - Route navigation (component unmount): the transfer keeps running at module
 *   scope; the page re-subscribes on mount and the progress bar reappears with
 *   live numbers.
 * - Closing or reloading the app: the browser stream simply goes away. The
 *   gateway owns the download job now (`routes/local-models.ts` + the retry
 *   watchdog in `local/model-store.ts`), so the transfer keeps running and
 *   installs server-side. Reopening the console shows the finished row; a new
 *   Download click revisits the staged `.part`. Only the operator's Cancel
 *   button (or an explicit cancel call) stops a gateway-side transfer.
 * - The operator's Cancel button: `cancelTransfer(transferId)`, same as before.
 * - The operator's Pause / Resume buttons: `pauseTransfer` stops the stream
 *   through the same remote cancel as Cancel but keeps the entry and its
 *   staged bytes; the entry settles to `paused` (no auto-clear) and
 *   `resumeTransfer` re-runs the SAME request plan, so the gateway's
 *   Range/If-Range downloader continues from `.part` instead of starting over.
 *
 * View state is exposed as a plain snapshot for `useSyncExternalStore`; final
 * entries self-clear after a short delay so the Download button comes back.
 */
import { api } from './api';
import type { LocalInstallProgress, LocalTransferDescriptor } from './api';

/** A cancellation is not a failure: it arrives as an AbortError, a DOMException
 *  with `AbortError`, an `ABORT_ERR` code, or the engine's own aborted message. */
export function isAbortError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null) {
    const e = err as { name?: string; message?: string; code?: string };
    if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return true;
    if (typeof e.message === 'string' && e.message.includes('aborted')) return true;
  }
  if (typeof err === 'string') return err.includes('aborted');
  return false;
}

export type TransferStage = NonNullable<LocalInstallProgress['stage']>;

/** Live progress readout for one transfer (same fields the NDJSON stream reports). */
export interface TransferView {
  stage: TransferStage;
  asset: string;
  downloaded: number;
  total: number;
  /** Position in a multi-asset install (1-based); 1/1 for single assets. */
  assetIndex: number;
  assetTotal: number;
  /** Measured over a short moving window; 0 means the bar is alive but bytes
   *  are not currently advancing (e.g. the gateway retry backoff). */
  speedBps?: number;
  /** Waiting on a step with no byte counter (pip install): animate the bar
   *  instead of showing stale bytes/percent from the previous asset. */
  indeterminate?: boolean;
}

export type TransferPhase = 'active' | 'paused' | 'ok' | 'cancelled' | 'error';

export interface TransferEntry {
  phase: TransferPhase;
  run?: TransferView;
  error?: string;
  /** Rebuilt from the gateway's active snapshot after a page reload: the
   *  download keeps running server-side. Pause cancels the gateway job and
   *  Resume re-runs the persisted descriptor, resuming the kept `.part`. */
  reattached?: boolean;
}

/** How long a finished row lingers before the download button returns. */
const FINAL_LINGER_MS = 4000;

/** How long a superseding click waits for the gateway to take the cancel it
 *  replaces (an admin POST on loopback). */
const ACK_WAIT_MS = 1500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** What the operator did, in words the log understands. */
function abortReason(key: string, cause: 'superseded' | 'cancelled' | 'paused' | 'close'): Error {
  const what = cause === 'superseded'
    ? `replaced by a new ${key} download`
    : cause === 'cancelled'
      ? `${key} download cancelled by the operator`
      : cause === 'paused'
        ? `${key} download paused by the operator`
        : `page closed during the ${key} download`;
  return new DOMException(what, 'AbortError');
}

type TransferPlan = {
  request: (
    signal: AbortSignal,
    onEvent: (event: LocalInstallProgress) => void,
    opts?: { restart?: boolean },
  ) => Promise<unknown>;
  cancelRemote?: () => Promise<unknown>;
  onOk?: (result: unknown) => void;
  onCancelled?: () => void;
  onError?: (message: string) => void;
};

const entries = new Map<string, TransferEntry>();
/** Live runs, with the remote-cancel channel each transfer was started with —
 *  local-model transfers post `cancelLocalTransfer`, mihomo transfers their own
 *  endpoint; pagehide, the Cancel button and Pause must use the right one. */
interface LiveRun {
  controller: AbortController;
  settled: Promise<void>;
  cancelRemote: () => Promise<unknown>;
  /** Set by `pauseTransfer` so the aborted request's catch settles as paused
   *  (not cancelled) and skips the operator's `onCancelled` toast. */
  paused?: boolean;
}
const live = new Map<string, LiveRun>();
/** What to re-run when a paused transfer resumes: the SAME request closure
 *  (and callbacks) the original download started with. Kept at module scope so
 *  a pause survives route switches and resumes from any page. */
const plans = new Map<string, TransferPlan>();
/** Pending remote-cancel acknowledgements from a pause. A resume waits for
 *  the ack (bounded) before opening the new stream: the cancel endpoint is
 *  keyed by transferId, so a late cancel could otherwise abort the resumed
 *  request instead of the paused one. */
const pauseAcks = new Map<string, Promise<void>>();
/** Transfers with a resume already in flight (prevents a double click while
 *  the pause ack is being awaited). */
const resuming = new Set<string>();
let snapshot: Record<string, TransferEntry> = {};
const listeners = new Set<() => void>();
/** Transfers whose visible progress comes from polling the gateway rather than
 *  from a local NDJSON stream (after a reload / another tab started them). */
const reattached = new Set<string>();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollInFlight = false;

const DESCRIPTOR_STORAGE_KEY = 'ocr.transfer-resume.v1';
const SPEED_WINDOW_MS = 5000;
const SPEED_STALE_MS = 3500;
type SpeedSample = { at: number; bytes: number };
const speedSamples = new Map<string, SpeedSample[]>();

/** Serializable request recipes survive a reload (and are shared across tabs)
 *  via localStorage so Pause / Resume keeps working after the browser stream
 *  was detached or a download was started in another tab. Older builds kept
 *  them in sessionStorage; that copy is migrated once on load. */
const descriptors = new Map<string, LocalTransferDescriptor>();
if (typeof localStorage !== 'undefined' || typeof sessionStorage !== 'undefined') {
  try {
    const raw = JSON.parse(
      (typeof localStorage !== 'undefined' ? localStorage.getItem(DESCRIPTOR_STORAGE_KEY) : null)
      || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(DESCRIPTOR_STORAGE_KEY) : null)
      || '{}',
    ) as Record<string, LocalTransferDescriptor>;
    for (const [key, value] of Object.entries(raw)) {
      if (value && typeof value === 'object' && typeof (value as { kind?: unknown }).kind === 'string') {
        descriptors.set(key, value);
      }
    }
    if (typeof localStorage !== 'undefined' && descriptors.size > 0) {
      localStorage.setItem(DESCRIPTOR_STORAGE_KEY, JSON.stringify(Object.fromEntries(descriptors)));
    }
  } catch {
    // Corrupt or unavailable storage: Pause simply stays unavailable after reload.
  }
}

function persistDescriptors(): void {
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(DESCRIPTOR_STORAGE_KEY, JSON.stringify(Object.fromEntries(descriptors)));
      return;
    } catch {
      // Quota / privacy mode: fall through to the per-tab mirror.
    }
  }
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.setItem(DESCRIPTOR_STORAGE_KEY, JSON.stringify(Object.fromEntries(descriptors)));
  } catch {
    // Quota / privacy mode: in-memory descriptor still serves this page's life.
  }
}

function rememberDescriptor(transferId: string, descriptor: LocalTransferDescriptor): void {
  descriptors.set(transferId, descriptor);
  persistDescriptors();
}

function forgetDescriptor(transferId: string): void {
  if (!descriptors.delete(transferId)) return;
  persistDescriptors();
}

/** Adopt a descriptor for an already-active reattached transfer (jobs started
 *  before the recipe was persisted): Pause/Resume then works for this job too.
 *  A known recipe is never overwritten. */
export function ensureTransferDescriptor(transferId: string, descriptor: LocalTransferDescriptor): void {
  if (descriptors.has(transferId)) return;
  descriptors.set(transferId, descriptor);
  persistDescriptors();
  commit();
}

/** Whether Pause/Resume has a stored request recipe for this transfer id. */
export function hasTransferDescriptor(transferId: string): boolean {
  return descriptors.has(transferId);
}

/** Whether Restart has a request plan (live closure or persisted recipe). */
export function canRestartTransfer(transferId: string): boolean {
  return plans.has(transferId) || descriptors.has(transferId);
}

/** Record one progress observation and attach a moving-window byte rate. The
 *  animation is intentionally independent of this number: a stalled TCP read
 *  shows 0 B/s while the gateway's retry watchdog is still alive. */
function withSpeed(transferId: string, run: TransferView): TransferView {
  const now = Date.now();
  let samples = speedSamples.get(transferId);
  if (!samples) {
    samples = [];
    speedSamples.set(transferId, samples);
  }
  const last = samples[samples.length - 1];
  if (last && run.downloaded < last.bytes) samples.length = 0;
  const prev = samples[samples.length - 1];
  if (!prev || prev.bytes !== run.downloaded) samples.push({ at: now, bytes: run.downloaded });
  while (samples.length > 2 && now - samples[0].at > SPEED_WINDOW_MS) samples.shift();
  let speedBps: number | undefined;
  if (samples.length >= 2) {
    const first = samples[0];
    const latest = samples[samples.length - 1];
    const elapsed = latest.at - first.at;
    speedBps = now - latest.at > SPEED_STALE_MS || elapsed <= 0
      ? 0
      : Math.max(0, ((latest.bytes - first.bytes) * 1000) / elapsed);
  }
  return { ...run, speedBps };
}

function forgetSpeed(transferId: string): void {
  speedSamples.delete(transferId);
}

function notifySettled(transferId: string, phase: Exclude<TransferPhase, 'active' | 'paused'>, error?: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('ocr:transfer-settled', {
    detail: { transferId, phase, ...(error ? { error } : {}) },
  }));
}

function commit(): void {
  snapshot = Object.fromEntries(entries);
  for (const fn of listeners) fn();
}

function sameRun(a: TransferView | undefined, b: TransferView): boolean {
  return !!a
    && a.stage === b.stage
    && a.asset === b.asset
    && a.downloaded === b.downloaded
    && a.total === b.total
    && a.assetIndex === b.assetIndex
    && a.assetTotal === b.assetTotal
    && !!a.indeterminate === !!b.indeterminate
    && a.speedBps === b.speedBps;
}

/** Pull the gateway's live transfer snapshot and rebuild entries for jobs the
 *  current page does not own a stream for. Local streams always win. */
async function pollActiveTransfers(): Promise<void> {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const answer = await api.activeLocalTransfers();
    const active = Array.isArray(answer.transfers) ? answer.transfers : [];
    const finished = Array.isArray(answer.finished) ? answer.finished : [];
    let changed = false;
    const activeIds = new Set<string>();
    for (const row of active) {
      if (!row || typeof row.transferId !== 'string' || !row.run) continue;
      const id = row.transferId;
      const current = entries.get(id);
      if (live.has(id)) continue;
      if (current && (current.phase !== 'active' || !current.reattached)) continue;
      const baseRun: TransferView = {
        stage: (row.run.stage || current?.run?.stage || 'download') as TransferStage,
        asset: row.run.asset ?? current?.run?.asset ?? '',
        downloaded: Number.isFinite(row.run.downloaded) ? row.run.downloaded : (current?.run?.downloaded ?? 0),
        total: Number.isFinite(row.run.total) ? row.run.total : (current?.run?.total ?? 0),
        assetIndex: Number.isFinite(row.run.assetIndex) ? row.run.assetIndex : (current?.run?.assetIndex ?? 1),
        assetTotal: Number.isFinite(row.run.assetTotal) ? row.run.assetTotal : (current?.run?.assetTotal ?? 1),
        ...(row.run.indeterminate === true ? { indeterminate: true } : {}),
      };
      const run = withSpeed(id, baseRun);
      activeIds.add(id);
      if (!current || !sameRun(current.run, run) || current.phase !== 'active' || !current.reattached) {
        reattached.add(id);
        entries.set(id, { phase: 'active', reattached: true, run });
        changed = true;
      }
    }
    for (const row of finished) {
      if (!row || typeof row.transferId !== 'string') continue;
      const id = row.transferId;
      if (!reattached.has(id)) continue;
      reattached.delete(id);
      const current = entries.get(id);
      const run = row.run
        ? {
            stage: (row.run.stage || current?.run?.stage || 'download') as TransferStage,
            asset: row.run.asset ?? current?.run?.asset ?? '',
            downloaded: Number.isFinite(row.run.downloaded) ? row.run.downloaded : (current?.run?.downloaded ?? 0),
            total: Number.isFinite(row.run.total) ? row.run.total : (current?.run?.total ?? 0),
            assetIndex: Number.isFinite(row.run.assetIndex) ? row.run.assetIndex : (current?.run?.assetIndex ?? 1),
            assetTotal: Number.isFinite(row.run.assetTotal) ? row.run.assetTotal : (current?.run?.assetTotal ?? 1),
            ...(row.run.indeterminate === true ? { indeterminate: true } : {}),
          }
        : current?.run;
      const phase: TransferPhase = row.phase === 'error' ? 'error' : row.phase === 'cancelled' ? 'cancelled' : 'ok';
      forgetSpeed(id);
      // Keep the recipe for a cancelled / failed job: bytes stay staged, and
      // a newer attempt under the same id may already be starting again.
      if (phase === 'ok') forgetDescriptor(id);
      const error = phase === 'error' ? 'download failed' : undefined;
      entries.set(id, {
        phase,
        ...(run ? { run } : {}),
        ...(error ? { error } : {}),
      });
      notifySettled(id, phase, error);
      scheduleClear(id);
      changed = true;
    }
    // A reattached job that vanished without a cached outcome has ended;
    // let the row refresh show the installed state instead of a frozen bar.
    for (const id of [...reattached]) {
      if (activeIds.has(id)) continue;
      reattached.delete(id);
      const current = entries.get(id);
      if (current && current.phase === 'active') {
        forgetSpeed(id);
        forgetDescriptor(id);
        entries.set(id, { phase: 'ok', ...(current.run ? { run: current.run } : {}) });
        notifySettled(id, 'ok');
        scheduleClear(id);
        changed = true;
      }
    }
    if (changed) commit();
  } catch {
    // Gateway not reachable right now; keep the current view and retry.
  } finally {
    pollInFlight = false;
  }
}

function stopPollingIfIdle(): void {
  if (listeners.size === 0 && pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/** Clear a finished entry so the page's action button comes back. */
function scheduleClear(transferId: string): void {
  setTimeout(() => {
    const entry = entries.get(transferId);
    if (entry && entry.phase !== 'active' && entry.phase !== 'paused') {
      entries.delete(transferId);
      plans.delete(transferId);
      reattached.delete(transferId);
      forgetSpeed(transferId);
      if (entry.phase === 'ok') forgetDescriptor(transferId);
      commit();
    }
  }, FINAL_LINGER_MS);
}

export function subscribeTransfers(fn: () => void): () => void {
  listeners.add(fn);
  if (listeners.size === 1) {
    // Reattach progress bars for gateway-side downloads that kept running
    // while the page was reloaded.
    void pollActiveTransfers();
    pollTimer = setInterval(() => { void pollActiveTransfers(); }, 1000);
  }
  return () => {
    listeners.delete(fn);
    stopPollingIfIdle();
  };
}

export function getTransferSnapshot(): Record<string, TransferEntry> {
  return snapshot;
}

/** Abort one transfer because the operator asked; the gateway is told first-class
 *  (aborting only the fetch does not stop its download — see the hook doc).
 *  The `live` entry is NOT removed here: the run's own settle needs it to
 *  recognise itself as the transfer's current owner (see `settleIfCurrent`), and its
 *  `finally` removes it. A second click just aborts an already-aborted signal. */
export function cancelTransfer(transferId: string): void {
  const entry = entries.get(transferId);
  if (entry?.phase === 'paused') {
    // A paused transfer already told the gateway to stop and has no live
    // stream left to settle it (a straggler run may still be unwinding its
    // `finally`): drop the entry and its resume plan now so the button returns
    // immediately, without posting a second cancel that could race a resume.
    // Staged bytes stay on disk exactly as an active cancel leaves them.
    entries.delete(transferId);
    plans.delete(transferId);
    reattached.delete(transferId);
    pauseAcks.delete(transferId);
    resuming.delete(transferId);
    forgetSpeed(transferId);
    forgetDescriptor(transferId);
    commit();
    return;
  }
  let hadLive = false;
  for (const [key, run] of [...live]) {
    if (key !== transferId && !key.startsWith(`${transferId}:`)) continue;
    hadLive = true;
    run.controller.abort(abortReason(key, 'cancelled'));
    run.settled = Promise.resolve(run.cancelRemote()).then(() => undefined, () => undefined);
  }
  if (hadLive) return;
  if (entry && entry.phase === 'active') {
    // Reattached after a reload (or started in another tab): no local stream
    // exists to abort, so stop the gateway-side job directly.
    reattached.delete(transferId);
    entries.delete(transferId);
    plans.delete(transferId);
    forgetSpeed(transferId);
    forgetDescriptor(transferId);
    commit();
    void api.cancelLocalTransfer(transferId).catch(() => undefined);
  }
}

/** Pause one ACTIVE transfer: abort the stream (and tell the gateway so it
 *  stops pulling bytes), keep the last progress snapshot, and hold the entry
 *  in `paused` until the operator resumes or cancels it. A paused entry never
 *  self-clears. */
export function pauseTransfer(transferId: string): void {
  const entry = entries.get(transferId);
  if (!entry || entry.phase !== 'active') return;
  const run = live.get(transferId);
  if (!run) {
    if (!entry.reattached) return;
    // Reattached after reload: no browser stream owns this job. Cancel the
    // gateway-side job (bytes stay staged) and hold the paused row; Resume
    // re-runs the persisted descriptor and continues from `.part`.
    reattached.delete(transferId);
    forgetSpeed(transferId);
    entries.set(transferId, { phase: 'paused', reattached: true, ...(entry.run ? { run: entry.run } : {}) });
    commit();
    const ack = Promise.resolve(api.cancelLocalTransfer(transferId)).then(() => undefined, () => undefined);
    pauseAcks.set(transferId, ack);
    void ack.then(() => {
      if (pauseAcks.get(transferId) === ack) pauseAcks.delete(transferId);
    });
    return;
  }
  run.paused = true;
  forgetSpeed(transferId);
  entries.set(transferId, { phase: 'paused', ...(entry.run ? { run: entry.run } : {}) });
  commit();
  run.controller.abort(abortReason(transferId, 'paused'));
  const ack = Promise.resolve(run.cancelRemote()).then(() => undefined, () => undefined);
  run.settled = ack;
  pauseAcks.set(transferId, ack);
  void ack.then(() => {
    if (pauseAcks.get(transferId) === ack) pauseAcks.delete(transferId);
  });
}

/** Whether Pause is meaningful: a local stream can always pause, and a
 *  reattached gateway job can pause when its resume descriptor survived. */
export function canPauseTransfer(transferId: string): boolean {
  const entry = entries.get(transferId);
  if (!entry || entry.phase !== 'active') return false;
  return live.has(transferId) || reattached.has(transferId) && descriptors.has(transferId);
}

/** The resume plan for a transfer: the live closure, or one rebuilt from the
 *  persisted descriptor so Pause/Resume/Restart survives a page reload. */
function planFor(transferId: string): TransferPlan | undefined {
  const existing = plans.get(transferId);
  if (existing) return existing;
  const descriptor = descriptors.get(transferId);
  if (!descriptor) return undefined;
  const plan: TransferPlan = {
    request: (signal, onEvent, runOpts) => api.runLocalTransferDescriptor(descriptor, {
      signal,
      onEvent,
      ...(runOpts?.restart ? { restart: true } : {}),
    }),
    cancelRemote: () => api.cancelLocalTransfer(transferId),
  };
  plans.set(transferId, plan);
  return plan;
}

/** Shared paused → running transition. `restart` discards the staged prefix
 *  (backend `restart: true`) and resets the visible bar to zero, while resume
 *  keeps both the bytes and the progress snapshot. */
function resumePausedTransfer(transferId: string, restart: boolean): boolean {
  const entry = entries.get(transferId);
  if (!entry || entry.phase !== 'paused') return false;
  const plan = planFor(transferId);
  if (!plan || resuming.has(transferId)) return false;
  const restartOpt = restart ? { restart: true as const } : {};
  const ack = pauseAcks.get(transferId);
  if (ack) {
    pauseAcks.delete(transferId);
    resuming.add(transferId);
    const begin = (): void => {
      resuming.delete(transferId);
      const current = entries.get(transferId);
      const currentPlan = plans.get(transferId) ?? plan;
      if (!current || current.phase !== 'paused') return;
      const initial = restart && current.run ? { ...current.run, downloaded: 0 } : current.run;
      void startTransfer<unknown>(transferId, {
        ...currentPlan,
        ...(initial ? { initial } : {}),
        ...restartOpt,
      });
    };
    void Promise.race([ack, sleep(ACK_WAIT_MS)]).then(begin);
    return true;
  }
  if (live.has(transferId)) return false;
  const initial = restart && entry.run ? { ...entry.run, downloaded: 0 } : entry.run;
  void startTransfer<unknown>(transferId, {
    ...plan,
    ...(initial ? { initial } : {}),
    ...restartOpt,
  });
  return true;
}

/** Resume one PAUSED transfer by re-running the request closure it started
 *  with; the gateway keeps the `.part` and resumes over Range/If-Range. The
 *  paused run's progress is passed as `initial` so the bar never flashes back
 *  to zero while the resumed stream connects. Returns false when the id is not
 *  paused (or its plan is gone). */
export function resumeTransfer(transferId: string): boolean {
  return resumePausedTransfer(transferId, false);
}

/** Restart one transfer FROM ZERO: the staged `.part` / parallel ledger is
 *  discarded (backend `restart` flag) and the same request plan runs again.
 *  An active run is superseded (cancelled at the gateway, then waited for)
 *  before the fresh request opens, so two writers never touch one part. */
export function restartTransfer(transferId: string): boolean {
  const entry = entries.get(transferId);
  if (entry?.phase === 'paused') return resumePausedTransfer(transferId, true);
  const plan = planFor(transferId);
  if (!plan) return false;
  if (entry?.phase === 'active') {
    const initial = entry.run ? { ...entry.run, downloaded: 0 } : undefined;
    void startTransfer<unknown>(transferId, {
      ...plan,
      ...(initial ? { initial } : {}),
      restart: true,
    });
    return true;
  }
  // No live entry (cleared after a failure/cancel, or another tab owns it) or
  // its lingering outcome row: the persisted descriptor is enough to start a
  // fresh transfer from byte zero.
  if (entry && entry.phase !== 'error' && entry.phase !== 'cancelled') return false;
  const initial = entry?.run ? { ...entry.run, downloaded: 0 } : undefined;
  void startTransfer<unknown>(transferId, {
    ...plan,
    ...(initial ? { initial } : {}),
    restart: true,
  });
  return true;
}

type TransferResultOutcome =
  | { kind: 'ok' }
  | { kind: 'failed'; cancelled: boolean; error?: string };

/** Gateway endpoints report some failures as a resolved `{ status: 'error' }`
 *  object instead of throwing. Classify those so the entry settles as a
 *  failure (and keeps its descriptor for Restart) rather than `ok`. */
function classifyTransferResult(result: unknown): TransferResultOutcome {
  if (typeof result !== 'object' || result === null) return { kind: 'ok' };
  const r = result as { ok?: unknown; status?: unknown; code?: unknown; error?: unknown; message?: unknown };
  if (r.ok !== false && r.status !== 'error') return { kind: 'ok' };
  const cancelled = r.code === 'download-aborted';
  const detail = typeof r.error === 'string' && r.error.trim()
    ? r.error.trim()
    : typeof r.message === 'string' && r.message.trim()
      ? r.message.trim()
      : undefined;
  return { kind: 'failed', cancelled, ...(detail ? { error: detail } : {}) };
}

/**
 * Run one transfer to completion at module scope. `request` performs the
 * actual streaming call; the handlers fire from wherever the loop happens to
 * be — including after the page that started it has unmounted (toasts stay
 * alive because the toast provider sits at the app root).
 */
export async function startTransfer<T>(
  transferId: string,
  opts: {
    initial?: TransferView;
    request: (
      signal: AbortSignal,
      onEvent: (event: LocalInstallProgress) => void,
      opts?: { restart?: boolean },
    ) => Promise<T>;
    /** Gateway cancel endpoint for this transfer; defaults to `cancelLocalTransfer`. */
    cancelRemote?: () => Promise<unknown>;
    onOk?: (result: T) => void;
    onCancelled?: () => void;
    onError?: (message: string) => void;
    /** Discard staged partials and fetch this transfer from byte zero. */
    restart?: boolean;
    /** Serializable request recipe kept in sessionStorage for reload-proof
     *  Pause/Resume of model downloads. */
    descriptor?: LocalTransferDescriptor;
  },
): Promise<void> {
  const cancelRemote = opts.cancelRemote ?? (() => api.cancelLocalTransfer(transferId));
  if (opts.descriptor) rememberDescriptor(transferId, opts.descriptor);
  const controller = new AbortController();
  const settled = new Promise<void>((resolve) => {
    if (controller.signal.aborted) resolve();
    else controller.signal.addEventListener('abort', () => resolve(), { once: true });
  });
  // Supersede a live run of the same transfer: abort, tell the gateway, and hand the
  // new signal over only once the old asset lock is released (bounded — a lost
  // ack costs a short overlap, never a dead button).
  //
  // The transfer is claimed by THIS controller BEFORE the wait: the old run settles
  // asynchronously, and while `live` held no owner it would write its own
  // `cancelled` over the new run's `active` — the progress bar would disappear
  // while the replacement streamed on.
  const old = live.get(transferId);
  live.set(transferId, { controller, settled, cancelRemote });
  // Keep the resume plan beside the live run: a paused entry needs the exact
  // request closure later, even after the page that started it unmounts.
  plans.set(transferId, { request: opts.request, cancelRemote: opts.cancelRemote, onOk: opts.onOk, onCancelled: opts.onCancelled, onError: opts.onError } as TransferPlan);
  if (old) {
    old.controller.abort(abortReason(transferId, 'superseded'));
    if (!old.paused) {
      // A paused run already sent its cancel to the gateway and stored the ack
      // in `settled`; posting a second cancel while the resumed stream is
      // about to open risks hitting the new run (the endpoint is keyed only by
      // transferId), so wait for the original ack instead of sending another.
      old.settled = Promise.resolve(old.cancelRemote()).then(() => undefined, () => undefined);
    }
    await Promise.race([old.settled, sleep(ACK_WAIT_MS)]);
  }

  reattached.delete(transferId);
  forgetSpeed(transferId);
  if (opts.initial) {
    speedSamples.set(transferId, [{ at: Date.now(), bytes: opts.initial.downloaded }]);
  }
  entries.set(transferId, { phase: 'active', ...(opts.initial ? { run: { ...opts.initial } } : {}) });
  commit();

  const patch = (event: LocalInstallProgress): void => {
    const entry = entries.get(transferId);
    if (!entry || entry.phase !== 'active') return;
    const prev = entry.run;
    const next: TransferView = {
      stage: event.stage ?? prev?.stage ?? 'download',
      asset: event.asset ?? prev?.asset ?? '',
      downloaded: event.downloaded ?? prev?.downloaded ?? 0,
      total: event.total ?? prev?.total ?? 0,
      assetIndex: event.assetIndex ?? prev?.assetIndex ?? 1,
      assetTotal: event.assetTotal ?? prev?.assetTotal ?? 1,
      indeterminate: event.indeterminate === true
        ? true
        : event.stage !== undefined
          ? false
          : prev?.indeterminate ?? false,
    };
    entry.run = withSpeed(transferId, next);
    commit();
  };

  /**
   * Write this run's terminal phase, but never over a REPLACEMENT for the same
   * transferId. A superseded transfer settles after the new one has already written
   * `active`; an unguarded write there turned a live download into `cancelled`,
   * and `patch()` ignores a non-active entry — the progress bar vanished while
   * gigabytes kept streaming (the invisible-download failure this module exists
   * to prevent). An operator cancel keeps the entry in `live` for exactly this
   * check, so its own settle still lands.
   */
  const settleIfCurrent = (phase: Exclude<TransferPhase, 'active' | 'paused'>, error?: string): void => {
    const owner = live.get(transferId);
    if (owner && owner.controller !== controller) return;
    reattached.delete(transferId);
    forgetSpeed(transferId);
    if (phase !== 'error' && phase !== 'cancelled') forgetDescriptor(transferId);
    entries.set(transferId, { phase, ...(error ? { error } : {}), run: entries.get(transferId)?.run });
    notifySettled(transferId, phase, error);
    commit();
  };

  try {
    const result = await opts.request(
      controller.signal,
      patch,
      opts.restart ? { restart: true } : undefined,
    );
    const failure = classifyTransferResult(result);
    if (failure.kind === 'failed') {
      settleIfCurrent(failure.cancelled ? 'cancelled' : 'error', failure.error);
    } else {
      settleIfCurrent('ok');
    }
    opts.onOk?.(result);
  } catch (err) {
    const owner = live.get(transferId);
    if (isAbortError(err)) {
      if (owner?.controller === controller && owner.paused) {
        // pauseTransfer already wrote the paused entry; keep its last progress
        // and skip onCancelled — pausing is not a cancellation.
      } else {
        const superseded = owner != null && owner.controller !== controller;
        settleIfCurrent('cancelled');
        if (!superseded) opts.onCancelled?.();
      }
    } else {
      const message = err instanceof Error ? err.message : String(err);
      settleIfCurrent('error', message);
      opts.onError?.(message);
    }
  } finally {
    // Identity check: a superseded run's settle must not drop the live one.
    const run = live.get(transferId);
    if (run && run.controller === controller) live.delete(transferId);
    scheduleClear(transferId);
  }
}

// Closing the window deliberately does NOT cancel gateway-side transfers:
// the server owns the job, keeps downloading and registering the installed
// model after the console is gone. An explicit Cancel click is the only stop.
