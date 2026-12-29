import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type SessionRecord } from '../../../lib/api';
import type { SessionQueryParams } from '../types';

/** Background refresh cadence while the page is open. */
const POLL_INTERVAL_MS = 5000;

export interface SessionsQueryOptions extends SessionQueryParams {
  page: number;
  pageSize: number;
  /** Background polling switch; off stops the 5 s silent poll. */
  autoRefresh: boolean;
  /** Called with all observed client families after a successful load. */
  onLoaded?: (families: { id: string; label: string }[]) => void;
}

export interface SessionsQueryResult {
  sessions: SessionRecord[];
  total: number;
  /** True ONLY while a foreground fetch is in flight (query/page change or
   *  manual refresh). The 5 s background poll never flips it, so the pager
   *  and refresh button do not flicker every tick. */
  loading: boolean;
  /** Foreground reload of the current page (post-mutation / manual refresh). */
  refresh: () => void;
}

/**
 * Paged sessions query: fetches one page for the given selectors and keeps it
 * fresh with a 5 s silent poll.
 *
 * Request ordering is guarded by a sequence number — a slow response from an
 * older query can never overwrite a newer one — and a background poll is
 * skipped while any request is still in flight, so a stalled backend cannot
 * build up a queue of overlapping polls.
 */
export function useSessionsQuery(options: SessionsQueryOptions): SessionsQueryResult {
  const {
    page,
    pageSize,
    filter,
    apiKeyFilter,
    clientFilter,
    tierFilter,
    daysFilter,
    hideInternal,
    hideOneShot,
    hideSubagents,
    hasChildren,
    autoRefresh,
    onLoaded,
  } = options;

  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  // Bumping the revision re-runs the query effect with the same parameters.
  const [revision, setRevision] = useState(0);

  const seqRef = useRef(0);
  const inFlightRef = useRef(false);
  const onLoadedRef = useRef(onLoaded);
  useEffect(() => {
    onLoadedRef.current = onLoaded;
  }, [onLoaded]);

  const load = useCallback(
    async (mode: 'foreground' | 'silent') => {
      if (mode === 'silent' && inFlightRef.current) return;
      const seq = ++seqRef.current;
      inFlightRef.current = true;
      if (mode === 'foreground') setLoading(true);
      try {
        const res = await api.getSessions({
          limit: pageSize,
          offset: (page - 1) * pageSize,
          q: filter || undefined,
          apiKey: apiKeyFilter || undefined,
          client: clientFilter || undefined,
          tier: tierFilter || undefined,
          activeAfter: daysFilter ? Date.now() - Number(daysFilter) * 86_400_000 : undefined,
          hideInternal,
          hideOneShot,
          hideSubagents,
          hasChildren,
        });
        if (seq !== seqRef.current) return;
        setSessions(res.sessions);
        setTotal(res.total);
        onLoadedRef.current?.(res.clientFamilies ?? []);
      } catch (err) {
        if (seq === seqRef.current) console.error(err);
      } finally {
        if (seq === seqRef.current) {
          inFlightRef.current = false;
          if (mode === 'foreground') setLoading(false);
        }
      }
    },
    [page, pageSize, filter, apiKeyFilter, clientFilter, tierFilter, daysFilter, hideInternal, hideOneShot, hideSubagents, hasChildren],
  );

  // Foreground load whenever the query, the page or the revision changes.
  // Bumping the sequence on cleanup makes the previous request's response
  // stale, so an unmounted page (or a superseded query) never commits a late
  // response into state.
  useEffect(() => {
    void load('foreground');
    return () => {
      seqRef.current += 1;
    };
  }, [load, revision]);

  // Background poll: reads the latest `load` through a ref so the interval is
  // created once and is not torn down on every filter or page change. Polling
  // stops while the switch is off or the tab is hidden, and catches up as soon
  // as the tab is visible again.
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);
  const [tabVisible, setTabVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const onVisibility = () => {
      const visible = !document.hidden;
      setTabVisible(visible);
      if (visible && autoRefresh) void loadRef.current('silent');
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [autoRefresh]);
  useEffect(() => {
    if (!autoRefresh || !tabVisible) return;
    const timer = setInterval(() => {
      void loadRef.current('silent');
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [autoRefresh, tabVisible]);

  const refresh = useCallback(() => {
    setRevision((r) => r + 1);
  }, []);

  return { sessions, total, loading, refresh };
}
