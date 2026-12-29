import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { useMediaQuery } from '../lib/useMediaQuery';
import type { SessionRecord } from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { Pagination } from '../components/Pagination';
import { useSplitterWidth, VSplitter } from '../components/Splitter';
import {
  AUTO_REFRESH_KEY,
  MessagesDialog,
  PAGE_SIZES,
  RAIL_DEFAULT_WIDTH,
  RAIL_MAX_WIDTH,
  RAIL_MIN_WIDTH,
  RAIL_WIDTH_KEY,
  SessionCardList,
  SessionsChronologyRail,
  SessionsFilterBar,
  SessionsTable,
  TIMELINE_COLLAPSED_KEY,
  TimelineDialog,
  buildSessionForest,
  ancestorChain,
  pageForIndex,
  queryParamsOf,
  readFilterPref,
  useCaptureStatus,
  usePagination,
  useSessionFilters,
  useSessionMutations,
  useSessionsQuery,
  useSessionSummaries,
  writeFilterPref,
  type SessionListProps,
} from './sessions';

export type { SessionsViewMode } from './sessions';

/** Below this width the chronology rail can no longer sit beside the table: it
 *  becomes a left drawer opened by the same toolbar toggle (styles/index.css
 *  `.rail-drawer`). One query drives both the data fetch and the DOM decision. */
const NARROW_RAIL_QUERY = '(max-width: 620px)';

/**
 * Sessions observation page — pure orchestration. Data loading and polling
 * live in `useSessionsQuery`, filter state in `useSessionFilters`,
 * destructive actions in `useSessionMutations`, and the view is composed from
 * `./sessions` (filter bar, table / card list, request-detail dialog and
 * transcript/handoff dialog). This component only owns which dialog is open
 * and the folded subagent branches.
 */
export const SessionsPage: React.FC = () => {
  const { t } = useI18n();
  const navigate = useNavigate();

  const { page, pageSize, setPage, resetPage, changePageSize } = usePagination();
  const filters = useSessionFilters(resetPage);
  const captureOn = useCaptureStatus();
  const [autoRefresh, setAutoRefresh] = useState(() => readFilterPref(AUTO_REFRESH_KEY, true));
  useEffect(() => {
    writeFilterPref(AUTO_REFRESH_KEY, autoRefresh);
  }, [autoRefresh]);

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
    setClientOptions,
  } = filters;

  const query = useSessionsQuery({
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
    onLoaded: setClientOptions,
  });
  const { sessions, total, loading, refresh } = query;

  // Chronology rail: closed by default, remembered across visits. A closed rail
  // fetches nothing (the summaries hook's `enabled` is false) and collapses to
  // a thin bar with an expand button.
  const [railCollapsed, setRailCollapsed] = useState(() => readFilterPref(TIMELINE_COLLAPSED_KEY, true));
  const railSize = useSplitterWidth({
    storageKey: RAIL_WIDTH_KEY,
    initial: RAIL_DEFAULT_WIDTH,
    min: RAIL_MIN_WIDTH,
    max: RAIL_MAX_WIDTH,
  });
  useEffect(() => {
    writeFilterPref(TIMELINE_COLLAPSED_KEY, railCollapsed);
  }, [railCollapsed]);

  // Narrow viewports: the rail is a drawer over the table instead of a column
  // beside it. Its open state is session-only (the persisted `railCollapsed`
  // pref belongs to the wide layout and must not hide the drawer on a phone).
  const narrowRail = useMediaQuery(NARROW_RAIL_QUERY);
  const [railDrawerOpen, setRailDrawerOpen] = useState(false);
  useEffect(() => {
    if (!narrowRail) setRailDrawerOpen(false);
  }, [narrowRail]);
  const railOpen = narrowRail ? railDrawerOpen : !railCollapsed;
  const closeRailDrawer = useCallback(() => setRailDrawerOpen(false), []);
  useEffect(() => {
    if (!narrowRail || !railDrawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      // A dialog opened on top owns Escape; only close the drawer otherwise.
      if (e.key === 'Escape' && !document.querySelector('[data-ocr-dialog]')) setRailDrawerOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [narrowRail, railDrawerOpen]);

  // Summary revision bumps together with the table's refresh after a mutation
  // (delete / clear) so the rail stays consistent with the paged set. Filter
  // changes re-run the summaries hook on their own; only manual/mutation
  // invalidation needs an explicit bump.
  const [summaryRevision, setSummaryRevision] = useState(0);
  const { summaries, total: summaryTotal, loading: summariesLoading } = useSessionSummaries({
    ...queryParamsOf(filters),
    revision: summaryRevision,
    enabled: railOpen,
  });

  // Deleting the last row(s) of a page — or any filter/clear shrinking the
  // result set — can leave `page` past the last valid page. Snap to it instead
  // of showing a misleading empty page.
  useEffect(() => {
    if (loading || total === 0 || sessions.length > 0) return;
    const lastPage = Math.max(1, Math.ceil(total / pageSize));
    if (page > lastPage) setPage(lastPage);
  }, [loading, total, sessions.length, page, pageSize, setPage]);

  /**
   * Request-detail / switch-timeline dialog target. `detailOpen` is the entry
   * intent (switch badge opens the trail, the Detail button opens the request
   * detail) that the dialog seeds its fold states from.
   */
  const [timeline, setTimeline] = useState<{ session: SessionRecord; detailOpen: boolean } | null>(null);
  /**
   * Transcript dialog target. The dialog is its own surface (ADR-0039), not a
   * card inside the request-detail dialog: the two answer different questions
   * and stacking them produced a scroller inside a scroller.
   */
  const [messagesFor, setMessagesFor] = useState<SessionRecord | null>(null);
  // Branches the operator folded in the current page. Keyed by parent id;
  // a parent that scrolls off the page simply leaves a harmless stale entry.
  const [collapsedBranches, setCollapsedBranches] = useState<Set<string>>(new Set());
  // Chronology-rail locate target: the row whose id matches is scrolled into
  // view and flashed. Cleared after a short window so a later re-locate of the
  // same id re-triggers the effect.
  const [highlightSessionId, setHighlightSessionId] = useState<string | null>(null);
  // The session most recently located from the rail. Persists (until another
  // locate) so the rail can mark it active — distinct from the table flash,
  // which is transient. Cleared implicitly only by locating a different node.
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);

  // Refresh both the paged table and the rail's summary set. Used as the
  // mutation hook's changed/cleared callback so a delete or clear keeps the
  // rail in sync without a separate manual refresh.
  const refreshAll = useCallback(() => {
    refresh();
    setSummaryRevision((r) => r + 1);
  }, [refresh]);

  const clearAllSessions = useCallback(() => {
    // Clearing resets to page 1: changing the page triggers a foreground
    // reload, and when already on page 1 we need an explicit refresh instead.
    if (page !== 1) setPage(1);
    else refreshAll();
  }, [page, setPage, refreshAll]);

  const { clearAll, deleteOne, deleteSelected } = useSessionMutations({
    onChanged: refreshAll,
    onCleared: clearAllSessions,
  });

  // Fold the loaded page into a conversation forest (see buildSessionForest).
  const rows = useMemo(() => buildSessionForest(sessions, collapsedBranches), [sessions, collapsedBranches]);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [deletingSelected, setDeletingSelected] = useState(false);
  const selectionBusy = useRef(false);
  const selectionAnchor = useRef<string | null>(null);
  const exitSelection = useCallback(() => {
    setSelectedIds(new Set());
    selectionAnchor.current = null;
  }, []);
  // A different result set must not leave hidden sessions selected for deletion.
  useEffect(() => {
    exitSelection();
  }, [filter, apiKeyFilter, clientFilter, tierFilter, daysFilter, hideInternal, hideOneShot, hideSubagents, hasChildren, exitSelection]);
  const toggleSelection = useCallback((id: string, shift: boolean, order: string[]) => {
    const start = selectionAnchor.current ? order.indexOf(selectionAnchor.current) : -1;
    const end = order.indexOf(id);
    const range = shift && start >= 0 && end >= 0 ? order.slice(Math.min(start, end), Math.max(start, end) + 1) : [id];
    setSelectedIds(previous => {
      const next = new Set(previous);
      if (shift) for (const item of range) next.add(item);
      else if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    selectionAnchor.current = id;
  }, []);
  const removeSelected = useCallback(async () => {
    if (selectionBusy.current || selectedIds.size === 0) return;
    selectionBusy.current = true;
    setDeletingSelected(true);
    try {
      const removed = await deleteSelected([...selectedIds]);
      if (removed.length) setSelectedIds(previous => {
        const next = new Set(previous);
        for (const id of removed) next.delete(id);
        return next;
      });
    } finally {
      selectionBusy.current = false;
      setDeletingSelected(false);
    }
  }, [deleteSelected, selectedIds]);

  // id → parentSessionId over the summary set, for unfolding a locate target's
  // ancestor chain out of collapsed branches so the target row is reachable.
  const parentIndex = useMemo(() => {
    const m = new Map<string, string | null>();
    for (const s of summaries) m.set(s.id, s.parentSessionId ?? null);
    return m;
  }, [summaries]);

  // Clear the flash shortly after it is requested. The row's own highlight
  // effect self-clears the flash class; this only retires the id so a repeat
  // locate of the same session re-triggers the effect (setting the same value
  // would otherwise be a no-op for React's state bail-out). The window is long
  // enough that a page-change foreground fetch lands the row first.
  useEffect(() => {
    if (!highlightSessionId) return;
    const timer = setTimeout(() => setHighlightSessionId(null), 2000);
    return () => clearTimeout(timer);
  }, [highlightSessionId]);

  const toggleBranch = useCallback((id: string) => {
    setCollapsedBranches((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // Chronology-rail locate: compute the target's page from its index in the
  // summary order (which shares the table's lastActiveAt-desc sort and the flat
  // sorted-all page boundaries — forest folding does not move it), jump there,
  // unfold any collapsed ancestor so the row is visible, and arm the flash.
  const onLocate = useCallback(
    (sessionId: string) => {
      const index = summaries.findIndex((s) => s.id === sessionId);
      if (index < 0) return;
      setSelectedIds(new Set());
      selectionAnchor.current = sessionId;
      setPage(pageForIndex(index, pageSize));
      setHighlightSessionId(sessionId);
      setActiveSessionId(sessionId);
      // Walk the ancestor chain (parent → grandparent …) and expand every
      // folded one. A collapsed parent hides its children; the target itself
      // need not be expanded (folding a parent hides its children, not it).
      const ancestors = ancestorChain(sessionId, parentIndex);
      if (ancestors.length === 0) return;
      setCollapsedBranches((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const id of ancestors) next.delete(id);
        return next.size === prev.size ? prev : next;
      });
    },
    [summaries, pageSize, setPage, parentIndex],
  );

  // Sessions on the current page — the rail rings these so the operator sees
  // where they are on the timeline. Built from the loaded rows (forest roots),
  // not the summary set, so a just-loaded page reflects immediately.
  const currentPageIds = useMemo(() => new Set(sessions.map((s) => s.id)), [sessions]);

  const openDetail = useCallback((s: SessionRecord) => setTimeline({ session: s, detailOpen: true }), []);
  const openSwitches = useCallback((s: SessionRecord) => setTimeline({ session: s, detailOpen: false }), []);
  const openUsage = useCallback(
    (s: SessionRecord) => navigate(`/usage?session=${encodeURIComponent(s.id)}`),
    [navigate],
  );
  const jumpCapture = useCallback(
    (s: SessionRecord) => navigate(`/captures?session=${encodeURIComponent(s.id)}`),
    [navigate],
  );
  const openMessages = useCallback((s: SessionRecord) => setMessagesFor(s), []);
  const closeTimeline = useCallback(() => setTimeline(null), []);
  const closeMessages = useCallback(() => setMessagesFor(null), []);

  const empty = filter
    ? t('sessions.filterEmpty')
    : hasChildren
      ? t('sessions.emptyWithChildren')
      : hideSubagents
        ? t('sessions.emptySubagentsHidden')
        : hideOneShot
          ? t('sessions.emptyOneShotHidden')
          : t('sessions.emptySessions');

  const listProps: SessionListProps = {
    rows,
    collapsedBranches,
    onToggleBranch: toggleBranch,
    captureOn,
    empty,
    highlightSessionId,
    onViewDetail: openDetail,
    onViewSwitches: openSwitches,
    onViewUsage: openUsage,
    onJumpCapture: jumpCapture,
    onOpenMessages: openMessages,
    onDelete: deleteOne,
  };

  return (
    <div
      className="card sessions-page"
      style={{ display: 'flex', flexDirection: 'column', height: '100%', minWidth: 0 }}
    >
      {/* Top band: the filter bar spans the full card width. The body below
          splits into the chronology rail (left) and the paged list (right), so
          the filter strip stays a single uninterrupted control row instead of
          being squeezed beside the rail. */}
      <SessionsFilterBar
        filters={filters}
        loading={loading}
        total={total}
        autoRefresh={autoRefresh}
        onAutoRefreshChange={setAutoRefresh}
        onClearAll={clearAll}
        onRefresh={refreshAll}
        railCollapsed={!railOpen}
        railTotal={summaryTotal}
        onToggleRail={narrowRail ? () => setRailDrawerOpen((v) => !v) : () => setRailCollapsed((v) => !v)}
      />
      <div style={{ display: 'flex', flexDirection: 'row', flex: 1, minHeight: 0, minWidth: 0 }}>
        {!narrowRail && railOpen && (
          <>
            <SessionsChronologyRail
              summaries={summaries}
              total={summaryTotal}
              loading={summariesLoading}
              currentPageIds={currentPageIds}
              activeSessionId={activeSessionId}
              onLocate={onLocate}
              selectedIds={selectedIds}
              selectionBusy={deletingSelected}
              onSelect={toggleSelection}
              onClearSelection={exitSelection}
              onDeleteSelected={removeSelected}
              width={railSize.width}
            />
            <VSplitter
              hot={railSize.hot}
              onResizeStart={railSize.onResizeStart}
              onHotChange={railSize.setHot}
              onReset={railSize.reset}
              onNudge={railSize.nudge}
              label={t('sessions.chronologyTitle')}
              width={railSize.width}
              min={RAIL_MIN_WIDTH}
              max={RAIL_MAX_WIDTH}
            />
          </>
        )}
        {/* Narrow layout: the same rail mounted in a left drawer over the table
            (scrim press / Escape / locate / the header chevron all dismiss it). */}
        {narrowRail &&
          railDrawerOpen &&
          createPortal(
            <>
              <button
                type="button"
                className="rail-drawer-scrim"
                aria-label={t('common.close')}
                onClick={closeRailDrawer}
              />
              <div className="rail-drawer" role="dialog" aria-modal="true" aria-label={t('sessions.chronologyTitle')}>
                <SessionsChronologyRail
                  summaries={summaries}
                  total={summaryTotal}
                  loading={summariesLoading}
                  currentPageIds={currentPageIds}
                  activeSessionId={activeSessionId}
                  onLocate={(id) => {
                    onLocate(id);
                    closeRailDrawer();
                  }}
                  selectedIds={selectedIds}
                  selectionBusy={deletingSelected}
                  onSelect={toggleSelection}
                  onClearSelection={exitSelection}
                  onDeleteSelected={removeSelected}
                  onCollapse={closeRailDrawer}
                />
              </div>
            </>,
            document.body,
          )}
        {/* No orphan strip when folded: the toolbar toggle above owns expand.
            The right pane simply takes the full width while the rail is hidden. */}
        {/* Right pane: the paged list + pager. Owns its own scroll so the rail
            and filter bar stay put while the rows scroll. */}
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0 }}>
          {filters.viewMode === 'list' ? <SessionsTable {...listProps} /> : <SessionCardList {...listProps} />}
          <div className="sessions-footer sessions-pagination-footer">
            <Pagination
              page={page}
              pageSize={pageSize}
              total={total}
              onChange={setPage}
              disabled={loading}
              showSummary
              pageSizeOptions={PAGE_SIZES}
              onPageSizeChange={changePageSize}
              style={{ marginTop: 0, width: '100%' }}
            />
          </div>
        </div>
      </div>

      {/* Both dialogs portal to document.body through the shared Dialog shell
          (the page root .card's backdrop-filter would otherwise make itself
          the containing block for fixed descendants). Keyed by session id so
          each open mounts fresh with entry-intent-seeded state. */}
      {timeline && (
        <TimelineDialog
          key={timeline.session.id}
          session={timeline.session}
          initialDetailOpen={timeline.detailOpen}
          onClose={closeTimeline}
        />
      )}
      {messagesFor && (
        <MessagesDialog key={messagesFor.id} session={messagesFor} onClose={closeMessages} />
      )}
    </div>
  );
};
