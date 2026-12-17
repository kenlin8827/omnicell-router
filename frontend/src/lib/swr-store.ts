import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';

/**
 * A small stale-while-revalidate store for console reads.
 *
 * WHY NOT `swr` / `react-query`: this console has no query library, and adding
 * one would drag a provider, its own rules for keys and refetching, and a second
 * mental model into a codebase whose data flow is otherwise plain functions over
 * `opencodeApi`. What follows is the subset of their contract this app actually
 * needs, stated exactly.
 *
 * The guarantees, each of which is a silent bug when broken:
 *
 *  1. **A read is SHARED.** Two components asking for one key issue ONE request;
 *     a third mounting mid-flight joins it.
 *  2. **Stale is painted, then revalidated.** A remount shows the last known
 *     answer immediately and refreshes behind it.
 *  3. **A failed revalidate NEVER discards a good answer.** The error is published
 *     BESIDE the data, so a caller says "could not refresh", not "no data".
 *  4. **A superseded read is CANCELLED.** `invalidate`, an `enabled` flip and
 *     unmount abort in-flight work, so a slow response for the old key can never
 *     land on the new one — the classic "switch tabs, stale data wins" bug.
 *  5. **Revalidation has ONE trigger set** — mount-after-`staleTime`, explicit
 *     `refresh`, window focus (per-key throttle) and network reconnect — because
 *     a background refresh on every render is a request storm nobody asked for.
 *  6. **A transient failure is retried with backoff**, because "the network
 *     blinked" is not the same answer as "this is broken", and forcing the
 *     operator to click Refresh to learn that is a support ticket.
 *
 * NOT a replacement for a backend disk cache: this holds an answer in memory for
 * as long as the tab lives, while a backend cache survives restarts and is what
 * actually spares an upstream budget. They sit at different layers on purpose
 * (see ADR-0037 §3b).
 */

/** One cached read. `data` is `undefined` only before the FIRST successful load —
 *  an empty-but-loaded answer is a real value, never "missing". */
export interface SwrSnapshot<T> {
  data: T | undefined;
  /** The last load failed. Kept SEPARATE from `data` so a failed refresh leaves
   *  the rendered answer in place. */
  error: Error | undefined;
  /** A request is in flight (first load OR a revalidation over stale data). */
  loading: boolean;
  /** When `data` was last written, ms epoch. Absent before the first success. */
  updatedAt: number | undefined;
  /** When a load last settled, successful or not. Drives `staleTime` and the
   *  focus throttle, so a FAILED read does not re-fire on every remount. */
  settledAt: number;
  /** True while a retry is queued after a failure. The page can say "retrying"
   *  instead of showing a dead error. */
  retrying: boolean;
}

interface Entry<T> {
  snapshot: SwrSnapshot<T>;
  /** The in-flight request, shared by every caller of this key. */
  inflight: Promise<void> | undefined;
  /** Aborts the in-flight request when the key is superseded or dropped. */
  controller: AbortController | undefined;
  /** Pending retry timer, cleared whenever a newer attempt starts. */
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** How many consecutive failures this key has seen, for backoff. */
  failures: number;
}

export interface SwrOptions<T> {
  /**
   * Milliseconds an answer is treated as FRESH: a mount inside this window
   * revalidates nothing. `0` (the default) revalidates on every mount.
   */
  staleTime?: number;
  /**
   * Whether this key participates in the window-focus revalidation.
   * `'throttled'` (default) at most once per `FOCUS_REVALIDATE_THROTTLE_MS`;
   * `'always'` on every focus (a live list); `false` opts out (static options).
   */
  revalidateOnFocus?: 'throttled' | 'always' | false;
  /** Re-run when the browser reports it is back online. Default true: an answer
   *  fetched while offline is exactly the one worth refreshing. */
  revalidateOnReconnect?: boolean;
  /** When false the hook never fetches. Lets a caller whose request depends on a
   *  value it does not have yet skip a request for `undefined`. */
  enabled?: boolean;
  /** Retries after a failed load, before giving up until the next trigger.
   *  Default 2 (so three attempts total). `0` disables retry. */
  retries?: number;
  /** Called after a successful load — the caller's hook for a toast or for
   *  priming something else, without owning an effect over `data`. */
  onSuccess?: (data: T) => void;
  /** Called after a FINAL failure (retries exhausted). Not called per attempt. */
  onError?: (error: Error) => void;
}

/** How often a window focus may trigger a revalidation for a `'throttled'` key. */
const FOCUS_REVALIDATE_THROTTLE_MS = 30_000;
/** Backoff base: attempt N waits `RETRY_BASE_MS * 2^(N-1)`, capped. */
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 15_000;

/** Every key's options, so the global listeners honour each caller's choice with
 *  no component on screen. */
const options = new Map<string, SwrOptions<unknown>>();
/** The loader registered with the last `useSwr` call for a key, so a focus or
 *  reconnect revalidation knows how to re-read. */
const fetchers = new Map<string, (signal: AbortSignal) => Promise<unknown>>();
const entries = new Map<string, Entry<unknown>>();
const listeners = new Map<string, Set<() => void>>();
const lastFocusAt = new Map<string, number>();
/** One focus listener and one online listener for the WHOLE store: a listener
 *  per hook would run N times per event. */
let globalListenersInstalled = false;

/** The snapshot a key has never loaded answers. ONE frozen object, because
 *  `useSyncExternalStore` compares by identity — returning a fresh literal from
 *  `getSnapshot` is an infinite re-render, not a slow one. */
const EMPTY: SwrSnapshot<never> = Object.freeze({
  data: undefined,
  error: undefined,
  loading: false,
  updatedAt: undefined,
  settledAt: 0,
  retrying: false,
});

function ensureGlobalListeners(): void {
  if (globalListenersInstalled || typeof window === 'undefined') return;
  globalListenersInstalled = true;

  const revalidateLoaded = (predicate: (opts: SwrOptions<unknown>) => boolean): void => {
    for (const [key, opts] of options) {
      if (!predicate(opts)) continue;
      const entry = entries.get(key);
      // Only revalidate what is ALREADY loaded: a key nobody has read has no
      // stale answer to improve, and prefetching it would be speculative.
      if (!entry || entry.snapshot.data === undefined) continue;
      const fetcher = fetchers.get(key);
      if (fetcher) void revalidate(key, fetcher, opts.retries ?? 2);
    }
  };

  window.addEventListener('focus', () => {
    const now = Date.now();
    for (const [key, opts] of options) {
      if (opts.revalidateOnFocus === false) continue;
      const entry = entries.get(key);
      if (!entry || entry.snapshot.data === undefined) continue;
      if (opts.revalidateOnFocus !== 'always' && now - (lastFocusAt.get(key) ?? 0) < FOCUS_REVALIDATE_THROTTLE_MS) {
        continue;
      }
      lastFocusAt.set(key, now);
      const fetcher = fetchers.get(key);
      if (fetcher) void revalidate(key, fetcher, opts.retries ?? 2);
    }
  });

  window.addEventListener('online', () => {
    revalidateLoaded((opts) => opts.revalidateOnReconnect !== false);
  });
}

/** Read-only access: this must NOT create an entry. `getSnapshot` runs on every
 *  render, so allocating here would leak a row per key any component ever asked
 *  about — including keys that were never enabled. */
function snapshotOf<T>(key: string): SwrSnapshot<T> {
  const entry = entries.get(key);
  return entry ? (entry.snapshot as SwrSnapshot<T>) : (EMPTY as SwrSnapshot<T>);
}

function entryFor<T>(key: string): Entry<T> {
  let entry = entries.get(key) as Entry<T> | undefined;
  if (!entry) {
    entry = {
      snapshot: EMPTY as SwrSnapshot<T>,
      inflight: undefined,
      controller: undefined,
      retryTimer: undefined,
      failures: 0,
    };
    entries.set(key, entry as Entry<unknown>);
  }
  return entry;
}

function publish<T>(key: string, next: SwrSnapshot<T>): void {
  entryFor<T>(key).snapshot = next;
  const set = listeners.get(key);
  if (set) for (const listener of set) listener();
}

/** Stop whatever this key has running: an in-flight request AND a queued retry.
 *  Called when the key is superseded (invalidate / disable / unmount-with-no-
 *  listeners), so a late answer cannot land after the caller moved on. */
function cancelEntry(key: string): void {
  const entry = entries.get(key);
  if (!entry) return;
  if (entry.retryTimer !== undefined) {
    clearTimeout(entry.retryTimer);
    entry.retryTimer = undefined;
  }
  entry.controller?.abort();
  entry.controller = undefined;
  entry.inflight = undefined;
}

function backoffFor(attempt: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS);
}

async function revalidate<T>(
  key: string,
  fetcher: (signal: AbortSignal) => Promise<T>,
  /** Retries for THIS attempt. Passed by the caller rather than read back from
   *  the shared `options` map: on the very first mount the map is written by an
   *  effect that may not have run yet, and a stale default there silently
   *  disables (or enables) retries for the first request. */
  maxRetries: number
): Promise<void> {
  const entry = entryFor<T>(key);
  // A request for this key is already running: join it. Two reads of one key
  // must cost ONE round trip — that is the whole point of the shared entry.
  if (entry.inflight) return entry.inflight;

  if (entry.retryTimer !== undefined) {
    clearTimeout(entry.retryTimer);
    entry.retryTimer = undefined;
  }

  // A NEW revalidation starts with a fresh budget. `failures` counts CONSECUTIVE
  // failures WITHIN one revalidation: carrying it across calls meant a second
  // refresh after a spent budget inherited "retries exhausted" and made a single
  // attempt — the caller raised its budget and nothing happened.
  entry.failures = 0;

  // `loading` is only raised for the FIRST load. A revalidation over data is a
  // background concern; flagging it would flash a spinner over a rendered list.
  if (entry.snapshot.data === undefined) publish(key, { ...entry.snapshot, loading: true, retrying: false });

  const controller = new AbortController();
  entry.controller = controller;
  const opts = options.get(key) as SwrOptions<T> | undefined;

  const attempt = async (): Promise<void> => {
    try {
      const data = await fetcher(controller.signal);
      // The caller moved on while this was in flight: the answer belongs to a
      // key nobody watches any more, so it must not be published.
      if (controller.signal.aborted) return;
      const now = Date.now();
      entry.failures = 0;
      entry.controller = undefined;
      publish(key, { data, error: undefined, loading: false, updatedAt: now, settledAt: now, retrying: false });
      opts?.onSuccess?.(data);
    } catch (err) {
      if (controller.signal.aborted) return;
      const error = err instanceof Error ? err : new Error(String(err));
      entry.failures += 1;
      const canRetry = entry.failures <= maxRetries;
      // KEEP the data. A failed revalidate is news about the network, not proof
      // the previous answer was wrong.
      publish(key, {
        ...entry.snapshot,
        error,
        loading: false,
        settledAt: Date.now(),
        retrying: canRetry,
      });
      if (canRetry) {
        // AWAIT the wait, then the next attempt, so this promise settles only
        // when the WHOLE retry chain does. Returning after activating the timer made
        // `refresh()` resolve on the FIRST failure — the caller then believed the
        // read had settled while a retry was still queued, and every test of the
        // budget had to race it.
        const wait = backoffFor(entry.failures);
        await new Promise<void>((resolve) => {
          entry.retryTimer = setTimeout(resolve, wait);
        });
        entry.retryTimer = undefined;
        if (controller.signal.aborted) return;
        await attempt();
        return;
      }
      entry.controller = undefined;
      opts?.onError?.(error);
    }
  };

  // Joinable handle. The FINALLY clears this exact slot and nothing else: a
  // retry keeps the same handle, and a newer revalidate that already replaced it
  // must not be cleared by the stale one.
  const handle: Promise<void> = attempt();
  entry.inflight = handle;
  void handle.finally(() => {
    if (entry.inflight === handle) entry.inflight = undefined;
  });
  await handle;
}

export interface UseSwrResult<T> extends SwrSnapshot<T> {
  /** Force a re-read now, bypassing `staleTime` and the focus throttle (a page's
   *  Refresh). Resolves when the request settles, never rejects — the failure is
   *  published as `error`. */
  refresh: () => Promise<void>;
  /** Publish an answer the caller already holds (an optimistic write or a
   *  mutation response). Returns the previous data so the caller can roll back. */
  mutate: (data: T) => T | undefined;
}

/**
 * Read one key through the shared store.
 *
 * `fetcher` receives an `AbortSignal` and SHOULD pass it to `fetch` — a request
 * that cannot be cancelled still costs the round trip, and its late answer is
 * discarded rather than published.
 */
export function useSwr<T>(
  key: string,
  fetcher: (signal: AbortSignal) => Promise<T>,
  opts: SwrOptions<T> = {}
): UseSwrResult<T> {
  const {
    staleTime = 0,
    revalidateOnFocus = 'throttled',
    revalidateOnReconnect = true,
    enabled = true,
    retries = 2,
    onSuccess,
    onError,
  } = opts;

  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  // Callbacks ride refs so a caller's inline closure does not re-register the
  // key (and re-trigger a mount revalidation) on every render.
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    if (!enabled) {
      // A disabled key registers NOTHING, so neither a focus nor an online event
      // can wake it.
      options.delete(key);
      fetchers.delete(key);
      cancelEntry(key);
      return;
    }
    options.set(key, {
      staleTime,
      revalidateOnFocus,
      revalidateOnReconnect,
      enabled,
      retries,
      onSuccess: (data) => onSuccessRef.current?.(data as T),
      onError: (error) => onErrorRef.current?.(error),
    });
    fetchers.set(key, (signal) => fetcherRef.current(signal));
  }, [key, enabled, staleTime, revalidateOnFocus, revalidateOnReconnect, retries]);

  ensureGlobalListeners();

  const subscribe = useCallback(
    (listener: () => void) => {
      let set = listeners.get(key);
      if (!set) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) {
          listeners.delete(key);
          // Nobody is watching this key any more: an in-flight answer has no
          // consumer, so stop paying for it.
          cancelEntry(key);
        }
      };
    },
    [key]
  );

  const snapshot = useSyncExternalStore(
    subscribe,
    () => snapshotOf<T>(key),
    () => snapshotOf<T>(key)
  );

  useEffect(() => {
    if (!enabled) return;
    // `staleTime` gates the MOUNT revalidation only: a remount inside the fresh
    // window re-reads nothing, which is what keeps a tab switch from paying for
    // a value that cannot have moved.
    const settledAt = snapshotOf<T>(key).settledAt;
    if (staleTime > 0 && settledAt > 0 && Date.now() - settledAt < staleTime) return;
    void revalidate(key, (signal) => fetcherRef.current(signal), retries);
  }, [key, enabled, staleTime]);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    // `retries` MUST be a dependency: without it a caller that raises its budget
    // keeps using the value captured at mount, so the new budget silently does
    // nothing until the component remounts.
    await revalidate(key, (signal) => fetcherRef.current(signal), retries);
  }, [key, enabled, retries]);

  const mutate = useCallback(
    (data: T): T | undefined => {
      const previous = snapshotOf<T>(key).data;
      primeSwr(key, data);
      return previous;
    },
    [key]
  );

  return { ...snapshot, refresh, mutate };
}

/**
 * Write an answer into the store from OUTSIDE a fetcher — the response of a
 * mutation, or an optimistic value (`mutate` in `useSwr` returns the previous
 * data so the caller can roll back).
 */
export function primeSwr<T>(key: string, data: T): void {
  const now = Date.now();
  publish(key, { data, error: undefined, loading: false, updatedAt: now, settledAt: now, retrying: false });
}

/**
 * Drop one key (or the whole store) — for a caller that KNOWS the answer is
 * wrong. CANCELS in-flight work for that key, so a response already on the wire
 * cannot land after the caller decided it is stale.
 *
 * Not called automatically on unmount of the LAST subscriber is handled inside
 * `subscribe`; an entry that survives is what makes "leave the page, come back"
 * instant.
 */
export function invalidateSwr(key?: string): void {
  if (key === undefined) {
    for (const existing of entries.keys()) cancelEntry(existing);
    entries.clear();
    options.clear();
    fetchers.clear();
    lastFocusAt.clear();
    for (const set of listeners.values()) for (const listener of set) listener();
    return;
  }
  cancelEntry(key);
  const entry = entries.get(key);
  if (!entry) return;
  // A caller that invalidates wants the next mount to RE-READ, so the data goes
  // while the registration stays (the component may still be mounted).
  entry.snapshot = { data: undefined, error: undefined, loading: false, updatedAt: undefined, settledAt: 0, retrying: false };
  entry.failures = 0;
  const set = listeners.get(key);
  if (set) for (const listener of set) listener();
}

/**
 * Test/diagnostic probe: how many keys the store currently holds. Exported so a
 * test can prove a snapshot READ does not allocate — `getSnapshot` runs on every
 * render, and an allocation there leaks a row per key any component ever asked
 * about, including keys that were never enabled.
 */
export function swrEntryCount(): number {
  return entries.size;
}
