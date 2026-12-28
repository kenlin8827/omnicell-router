import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type SessionSummary } from '../../../lib/api';
import type { SessionQueryParams } from '../types';

export interface SessionSummariesOptions extends SessionQueryParams {
  /** Bumping this re-runs the fetch with the same parameters (post-mutation /
   *  manual refresh). Page changes do NOT bump it — the rail's set is page-less. */
  revision: number;
  /** Fetch is skipped while the rail is closed (no point hammering the backend
   *  for a surface the operator cannot see). */
  enabled: boolean;
}

export interface SessionSummariesResult {
  summaries: SessionSummary[];
  total: number;
  loading: boolean;
}

/**
 * Full filtered session set (as minimal summaries) for the chronology rail.
 *
 * Unlike {@link useSessionsQuery} this is NOT paged and NOT polled: the rail
 * needs every filtered session to compute a target's page index, but it is a
 * navigation aid rather than a live monitor, so it refreshes only on filter
 * change, manual refresh, or post-mutation (via `revision`). Filtering mirrors
 * the table exactly (same selectors incl. the `activeAfter` days window) so the
 * rail and the table describe the same set.
 *
 * Request ordering is sequence-guarded so a slow response from an older filter
 * can never overwrite a newer one.
 */
export function useSessionSummaries(options: SessionSummariesOptions): SessionSummariesResult {
  const {
    filter,
    apiKeyFilter,
    clientFilter,
    tierFilter,
    daysFilter,
    hideInternal,
    hideOneShot,
    hideSubagents,
    hasChildren,
    revision,
    enabled,
  } = options;

  const [summaries, setSummaries] = useState<SessionSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    // No inFlight guard here, unlike useSessionsQuery: this hook has no silent
    // poll, so there is nothing to throttle. A request superseded mid-flight is
    // simply ignored via the sequence number below; if we early-returned on an
    // in-flight flag, a filter change during the previous fetch would skip the
    // new fetch AND leave `loading` stuck true (the old fetch's finally sees a
    // mismatched seq and never resets it) — the rail would spin forever.
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const res = await api.getSessionSummaries({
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
      setSummaries(res.summaries);
      setTotal(res.total);
    } catch (err) {
      if (seq === seqRef.current) console.error(err);
    } finally {
      if (seq === seqRef.current) {
        setLoading(false);
      }
    }
  }, [filter, apiKeyFilter, clientFilter, tierFilter, daysFilter, hideInternal, hideOneShot, hideSubagents, hasChildren]);

  useEffect(() => {
    if (!enabled) return;
    void load();
    return () => {
      seqRef.current += 1;
    };
  }, [load, revision, enabled]);

  return { summaries, total, loading };
}
