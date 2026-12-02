import { useEffect } from 'react';
import { api, type QuotaOverview } from './api';
import { useSwr } from './swr-store';

/**
 * ONE shared quota-overview read for every quota surface (the /quota page and
 * the sidebar peek). The key is shared through `swr-store`, so both surfaces
 * always paint the same answer and cost ONE request between them.
 *
 * The backend writes the snapshot on its own probe cadence (per-pair TTL,
 * defaults 5 min for window caps and 2 min for balance/credit), so a 60 s
 * re-read is enough to notice it moved; a page-level 3 s loop would only
 * repeat the same snapshot. The poll pauses while the
 * document is hidden and while a Dialog is open (`data-ocr-dialog`): neither
 * has a reader for the numbers, and re-rendering behind an open form only risks
 * disturbing it.
 */
export const QUOTA_SNAPSHOT_POLL_MS = 60_000;

const QUOTA_OVERVIEW_KEY = 'quota-overview';

let pollTimer: ReturnType<typeof setInterval> | null = null;
let subscribers = 0;
let refreshNow: (() => Promise<void>) | null = null;

function pollingSuspended(): boolean {
  if (typeof document === 'undefined') return true;
  return document.hidden || document.querySelector('[data-ocr-dialog]') !== null;
}

function startPolling(): void {
  if (pollTimer !== null) return;
  pollTimer = setInterval(() => {
    if (pollingSuspended()) return;
    void refreshNow?.();
  }, QUOTA_SNAPSHOT_POLL_MS);
}

function stopPolling(): void {
  if (pollTimer === null) return;
  clearInterval(pollTimer);
  pollTimer = null;
}

export function useQuotaOverview() {
  const feed = useSwr<QuotaOverview>(QUOTA_OVERVIEW_KEY, (signal) => api.getQuotaOverview(signal));
  const { refresh } = feed;
  useEffect(() => {
    // The interval is module-level, not per component: two mounted quota
    // surfaces must not poll on two phases. Every caller registers the same
    // stable `refresh` (one key), so the last writer is also the correct one.
    refreshNow = refresh;
    subscribers += 1;
    startPolling();
    return () => {
      subscribers -= 1;
      if (subscribers === 0) {
        stopPolling();
        refreshNow = null;
      }
    };
  }, [refresh]);
  return feed;
}
