import { useCallback, useEffect, useState } from 'react';
import { api, type FailureEvent } from './api';
import {
  FAILURE_SEEN_CHANGED_EVENT,
  countUnreadFailures,
  failureSeenStorageKey,
  formatUnreadBadge,
  markFailuresSeen,
  readFailureSeen,
  sameFailureSeen,
  writeFailureSeen,
} from './failure-unread';

/** Same cadence as the Failures page: a new row should badge within one beat. */
const POLL_MS = 3000;

/**
 * Console-wide unread count for the failure ledger.
 *
 * Polls independently of the Failures page so a reminder still appears while
 * the operator is elsewhere. Opening `/failures` is the read receipt: every
 * live row is marked at its current `lastTs`, the badge clears, and it stays
 * clear until a new id or a coalesced advance shows up.
 */
export function useFailureUnread(envName: string | undefined, reading: boolean): {
  unreadCount: number;
  badge: string | undefined;
} {
  const [events, setEvents] = useState<FailureEvent[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [seenTick, setSeenTick] = useState(0);

  const refresh = useCallback(async () => {
    try {
      const payload = await api.getFailureEvents();
      setEvents(payload.events ?? []);
      setLoaded(true);
    } catch {
      // Display-only: a down gateway must not grow an error strip for the badge.
    }
  }, []);

  useEffect(() => {
    void refresh();
    const interval = window.setInterval(() => {
      if (document.hidden) return;
      void refresh();
    }, POLL_MS);
    const onVisible = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  const envScope = (envName ?? '').trim();
  const envReady = envScope.length > 0;

  useEffect(() => {
    if (reading) void refresh();
  }, [reading, refresh]);

  useEffect(() => {
    const sync = () => setSeenTick((n) => n + 1);
    const onStorage = (event: StorageEvent) => {
      if (!envReady) return;
      if (event.key === null || event.key === failureSeenStorageKey(envScope)) sync();
    };
    window.addEventListener(FAILURE_SEEN_CHANGED_EVENT, sync);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(FAILURE_SEEN_CHANGED_EVENT, sync);
      window.removeEventListener('storage', onStorage);
    };
  }, [envReady, envScope]);

  useEffect(() => {
    // Wait for both the active book-set name and the first successful list:
    // marking before env resolves would pollute the `'default'` watermark, and
    // marking against the initial empty array would wipe an earned watermark.
    if (!reading || !loaded || !envReady) return;
    const previous = readFailureSeen(envScope);
    const next = markFailuresSeen(events, previous);
    if (!sameFailureSeen(previous, next)) writeFailureSeen(envScope, next);
  }, [reading, loaded, envReady, events, envScope]);

  const seen = envReady ? readFailureSeen(envScope) : null;
  void seenTick;
  const unreadCount = reading || !seen ? 0 : countUnreadFailures(events, seen);
  return { unreadCount, badge: formatUnreadBadge(unreadCount) };
}
