import { useEffect, useSyncExternalStore } from 'react';
import { api, type QuotaOverview } from './api';
import { useSwr } from './swr-store';

/**
 * ONE shared quota-overview read for every quota surface (the /quota page and
 * the sidebar peek). The key is shared through `swr-store`, so both surfaces
 * always paint the same answer and cost ONE request between them.
 *
 * The backend writes the snapshot on its own probe cadence (per-credential TTL,
 * defaults 5 min for window caps and 2 min for balance/credit), so a 60 s
 * re-read is enough to notice it moved; a page-level 3 s loop would only
 * repeat the same snapshot. The poll pauses while the
 * document is hidden and while a Dialog is open (`data-ocr-dialog`): neither
 * has a reader for the numbers, and re-rendering behind an open form only risks
 * disturbing it.
 */
export const QUOTA_SNAPSHOT_POLL_MS = 60_000;

const QUOTA_OVERVIEW_KEY = 'quota-overview';
const AUTO_REFRESH_KEY = 'ocr.quota.autoRefresh';
const preferenceListeners = new Set<() => void>();
let autoRefreshFallback = true;

function readAutoRefresh(): boolean {
  try {
    return (localStorage.getItem(AUTO_REFRESH_KEY) ?? (autoRefreshFallback ? '1' : '0')) !== '0';
  } catch {
    return autoRefreshFallback;
  }
}

function setAutoRefresh(enabled: boolean): void {
  autoRefreshFallback = enabled;
  try {
    localStorage.setItem(AUTO_REFRESH_KEY, enabled ? '1' : '0');
  } catch {
    // Keep the preference for the current tab when storage is unavailable.
  }
  for (const listener of preferenceListeners) listener();
}

function subscribePreference(listener: () => void): () => void {
  preferenceListeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === AUTO_REFRESH_KEY || event.key === null) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    preferenceListeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

let pollTimer: ReturnType<typeof setInterval> | null = null;
const subscribers = new Set<() => Promise<void>>();

/**
 * A hidden tab or an open dialog has no reader for the numbers, so a poll tick
 * is skipped there. Only a real hidden DOCUMENT counts as "hidden": jsdom
 * leaves `document.hidden` true with no `visibilitychange` to flip it, which
 * would stall every poll in tests. No polling timer exists outside a DOM, so
 * the gate is not consulted then.
 */
function pollingSuspended(): boolean {
  if (typeof document === 'undefined') return false;
  return document.visibilityState === 'hidden' || document.querySelector('[data-ocr-dialog]') !== null;
}

function startPolling(): void {
  if (pollTimer !== null) return;
  pollTimer = setInterval(() => {
    if (pollingSuspended()) return;
    const refresh = subscribers.values().next().value;
    if (refresh) void refresh();
  }, QUOTA_SNAPSHOT_POLL_MS);
}

function stopPolling(): void {
  if (pollTimer === null) return;
  clearInterval(pollTimer);
  pollTimer = null;
}

export function useQuotaOverview() {
  const autoRefresh = useSyncExternalStore(subscribePreference, readAutoRefresh, () => true);
  const feed = useSwr<QuotaOverview>(QUOTA_OVERVIEW_KEY, (signal) => api.getQuotaOverview(signal));
  const { refresh } = feed;
  useEffect(() => {
    if (!autoRefresh) return;
    subscribers.add(refresh);
    startPolling();
    return () => {
      subscribers.delete(refresh);
      if (subscribers.size === 0) stopPolling();
    };
  }, [autoRefresh, refresh]);
  return { ...feed, autoRefresh, setAutoRefresh };
}
