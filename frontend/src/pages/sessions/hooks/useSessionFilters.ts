import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, type SessionRecord } from '../../../lib/api';
import {
  HIDE_INTERNAL_KEY,
  HIDE_ONE_SHOT_KEY,
  HIDE_SUBAGENTS_KEY,
  HAS_CHILDREN_KEY,
  readFilterPref,
  readViewModePref,
  writeFilterPref,
  writeViewModePref,
  type SessionsViewMode,
} from '../prefs';
import type { SessionQueryParams } from '../types';

export interface SessionFilters extends SessionQueryParams {
  filterInput: string;
  setFilterInput: (v: string) => void;
  apiKeyOptions: { id: string; name: string }[];
  setApiKeyFilter: (v: string) => void;
  clientOptions: { id: string; label: string }[];
  setClientFilter: (v: string) => void;
  setTierFilter: (v: string) => void;
  setDaysFilter: (v: string) => void;
  setHideInternal: (v: boolean) => void;
  setHideOneShot: (v: boolean) => void;
  setHideSubagents: (v: boolean) => void;
  hasChildren: boolean;
  setHasChildren: (v: boolean) => void;
  viewMode: SessionsViewMode;
  setViewMode: (v: SessionsViewMode) => void;
  /** Accumulate client-family options from a loaded page (never pruned). */
  collectClientFamilies: (sessions: SessionRecord[]) => void;
}

/**
 * Filter and layout state of the sessions page: URL-seeded server-side
 * selectors, the debounced free-text query, localStorage-remembered row
 * toggles and the body layout. Settling any selector resets pagination via
 * `resetPage`.
 */
export function useSessionFilters(resetPage: () => void): SessionFilters {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlQuery = searchParams.get('q') || '';
  // Server-side filter (?q=), debounced from the search input; seeded from the
  // URL so a cross-page jump (the playground's session chip) arrives pre-filtered.
  const [filterInput, setFilterInput] = useState(urlQuery);
  const [filter, setFilter] = useState('');
  // Per-application selector (server-side ?apiKey=): '' = all apps, otherwise a
  // client API-key id. Initialized from the URL so /usage row clicks arrive
  // pre-filtered.
  const [apiKeyFilter, setApiKeyFilterState] = useState(searchParams.get('apiKey') || '');
  const [apiKeyOptions, setApiKeyOptions] = useState<{ id: string; name: string }[]>([]);
  // Per-client selector (server-side ?client=, filtered on the derived client
  // FAMILY id, never the raw User-Agent).
  const [clientFilter, setClientFilterState] = useState(searchParams.get('client') || '');
  // Family options are ACCUMULATED from every page load and never pruned: while
  // a filter is active only its families come back, so rebuilding the list from
  // the current page alone would collapse the dropdown to one entry.
  const [clientOptions, setClientOptions] = useState<{ id: string; label: string }[]>([]);
  // Exact-value selector (server-side ?tier=), URL seeded.
  const [tierFilter, setTierFilterState] = useState(searchParams.get('tier') || '');
  // Recency-window selector (server-side ?days=): '' = all sessions, otherwise
  // a quick range in days (1 / 7 / 30) cut on lastActiveAt. NOT remembered in
  // localStorage — only the URL seeds it so a shareable deep link lands
  // pre-filtered.
  const [daysFilter, setDaysFilterState] = useState(searchParams.get('days') || '');
  // Gateway-internal rows — server-side filter, ON by default; an explicit
  // toggle is remembered across visits. A `?q=` deep link starts it OFF so the
  // searched id is never hidden behind a remembered exclusion.
  const [hideInternal, setHideInternalState] = useState(
    () => !urlQuery && readFilterPref(HIDE_INTERNAL_KEY, true),
  );
  // Genuine single-exchange conversations — server-side filter, OFF by default;
  // an explicit toggle is remembered across visits.
  const [hideOneShot, setHideOneShotState] = useState(
    () => !urlQuery && readFilterPref(HIDE_ONE_SHOT_KEY, false),
  );
  // Collapse the subagent tree to root conversations only. Server-side so
  // `total` stays truthful; off by default, remembered across visits. A `?q=`
  // deep link starts it OFF so the searched branch is never hidden.
  const [hideSubagents, setHideSubagentsState] = useState(
    () => !urlQuery && readFilterPref(HIDE_SUBAGENTS_KEY, false),
  );
  // Parent-only filter: keep sessions that own at least one subagent branch.
  // Server-side so `total` stays truthful; off by default, remembered. A `?q=`
  // deep link starts it OFF so a searched child id is not filtered out.
  const [hasChildren, setHasChildrenState] = useState(
    () => !urlQuery && readFilterPref(HAS_CHILDREN_KEY, false),
  );
  // Body layout: the table (`list`) or one full-width card per session
  // (`cards`). Remembered across visits like the row filters.
  const [viewMode, setViewModeState] = useState<SessionsViewMode>(() => readViewModePref());

  // Combobox options: the configured client keys (id + application name).
  // Best-effort — a console session without /api-keys visibility just shows the
  // "all apps" entry.
  useEffect(() => {
    let alive = true;
    api
      .getApiKeys()
      .then((r) => {
        if (alive) setApiKeyOptions((r.keys || []).map((k) => ({ id: k.id, name: k.name })));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      setFilter(filterInput.trim());
      resetPage();
    }, 250);
    return () => clearTimeout(timer);
  }, [filterInput, resetPage]);

  const setApiKeyFilter = useCallback(
    (v: string) => {
      setApiKeyFilterState(v);
      resetPage();
    },
    [resetPage],
  );
  const setClientFilter = useCallback(
    (v: string) => {
      setClientFilterState(v);
      resetPage();
    },
    [resetPage],
  );
  const setTierFilter = useCallback(
    (v: string) => {
      setTierFilterState(v);
      resetPage();
    },
    [resetPage],
  );
  const setDaysFilter = useCallback(
    (value: string) => {
      setDaysFilterState(value);
      resetPage();
      // Keep ?days= in the URL (same convention as ?tier=) so a shareable deep
      // link lands pre-filtered; an empty value drops the key instead of
      // leaving ?days= behind.
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value) next.set('days', value);
          else next.delete('days');
          return next;
        },
        { replace: true },
      );
    },
    [resetPage, setSearchParams],
  );
  const setHideInternal = useCallback(
    (next: boolean) => {
      setHideInternalState(next);
      resetPage();
      writeFilterPref(HIDE_INTERNAL_KEY, next);
    },
    [resetPage],
  );
  const setHideOneShot = useCallback(
    (next: boolean) => {
      setHideOneShotState(next);
      resetPage();
      writeFilterPref(HIDE_ONE_SHOT_KEY, next);
    },
    [resetPage],
  );
  const setHideSubagents = useCallback(
    (next: boolean) => {
      setHideSubagentsState(next);
      resetPage();
      writeFilterPref(HIDE_SUBAGENTS_KEY, next);
    },
    [resetPage],
  );

  const setHasChildren = useCallback(
    (next: boolean) => {
      setHasChildrenState(next);
      resetPage();
      writeFilterPref(HAS_CHILDREN_KEY, next);
    },
    [resetPage],
  );
  const setViewMode = useCallback((mode: SessionsViewMode) => {
    setViewModeState(mode);
    writeViewModePref(mode);
  }, []);

  const collectClientFamilies = useCallback((sessions: SessionRecord[]) => {
    setClientOptions((prev) => {
      const byId = new Map(prev.map((o) => [o.id, o]));
      for (const s of sessions) {
        for (const f of s.clientFamilies ?? []) {
          if (!byId.has(f.id)) byId.set(f.id, f);
        }
      }
      return byId.size === prev.length ? prev : [...byId.values()];
    });
  }, []);

  return {
    filterInput,
    setFilterInput,
    filter,
    apiKeyFilter,
    apiKeyOptions,
    setApiKeyFilter,
    clientFilter,
    clientOptions,
    setClientFilter,
    tierFilter,
    setTierFilter,
    daysFilter,
    setDaysFilter,
    hideInternal,
    setHideInternal,
    hideOneShot,
    setHideOneShot,
    hideSubagents,
    setHideSubagents,
    hasChildren,
    setHasChildren,
    viewMode,
    setViewMode,
    collectClientFamilies,
  };
}
