import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { ArrowRightLeft, Eye, Gauge, Trash2 } from 'lucide-react';
import { useMediaQuery } from '../lib/useMediaQuery';
import { api, type SessionRecord } from '../lib/api';
import { formatSessionId } from '../lib/format';
import { useI18n } from '../i18n/I18nContext';
import { Pagination } from '../components/Pagination';
import { useSplitterWidth, VSplitter } from '../components/Splitter';
import { useToast } from '../components/ToastProvider';
import {
  AUTO_REFRESH_KEY,
  ContextDialog,
  HandoffDialog,
  MessagesDialog,
  PAGE_SIZES,
  RAIL_DEFAULT_WIDTH,
  RAIL_MAX_WIDTH,
  RAIL_MIN_WIDTH,
  RAIL_WIDTH_KEY,
  SessionActionMenu,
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
  sessionQueryOptionsOf,
  useCaptureStatus,
  usePagination,
  useSessionFilters,
  useSessionMutations,
  useSessionsQuery,
  useSessionSummaries,
  writeFilterPref,
  type SessionActionMenuItem,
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
  const toast = useToast();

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
      // A dialog or the rail's quick-action menu opened on top owns Escape;
      // only close the drawer otherwise.
      if (e.key === 'Escape' && !document.querySelector('[data-ocr-dialog], [role="menu"]')) setRailDrawerOpen(false);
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
  /** Standalone handoff dialog target: the action-bar entry to the same
   *  handoff pipeline the transcript dialog keeps in its footer. */
  const [handoffFor, setHandoffFor] = useState<SessionRecord | null>(null);
  /** Context breakdown dialog target: the structural sections of the latest stored request. */
  const [contextFor, setContextFor] = useState<SessionRecord | null>(null);
  // The one parent branch the operator EXPANDED in the current page (parents
  // default to collapsed; accordion — at most one open at a time, so the list
  // never grows into a wall of children). Keyed by parent id.
  const [expandedBranches, setExpandedBranches] = useState<Set<string>>(new Set());
  // Chronology-rail locate target: the row whose id matches is scrolled into
  // view and flashed. Cleared after a short window so a later re-locate of the
  // same id re-triggers the effect.
  const [highlightSessionId, setHighlightSessionId] = useState<string | null>(null);
  // Selected session — one id shared by the chronology rail and the paged
  // list, so selection is bidirectional: a rail node selected on the left
  // locates its row/card on the right, and a row/card clicked on the right
  // selects and reveals its node in the rail. `seq` increments on every
  // selection request (including re-clicking the same session) so the rail
  // re-reveals even when the id itself does not change. Distinct from the
  // transient `highlightSessionId` flash.
  const [selection, setSelection] = useState<{ id: string; seq: number } | null>(null);
  const selectedSessionId = selection?.id ?? null;
  const selectionSeq = selection?.seq ?? 0;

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
  const rows = useMemo(() => buildSessionForest(sessions, expandedBranches), [sessions, expandedBranches]);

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

  // id → parentSessionId over the summary set and the loaded page, for
  // unfolding a selected row's ancestor chain out of collapsed branches so the
  // row stays reachable. The page is indexed too: the summary rail is gated on
  // `railOpen` and collapsed by default, so summaries may be empty while a
  // child row of an expanded branch is clicked.
  const parentIndex = useMemo(() => {
    const m = new Map<string, string | null>();
    for (const s of sessions) m.set(s.id, s.parentSessionId ?? null);
    for (const s of summaries) m.set(s.id, s.parentSessionId ?? null);
    return m;
  }, [sessions, summaries]);

  const selectSession = useCallback(
    (sessionId: string) => {
      setSelection((prev) => ({ id: sessionId, seq: (prev?.seq ?? 0) + 1 }));
      // Expansion follows the selection: open the selected row's ancestor path
      // (so a selected child is visible) plus its own branch when it is a
      // parent on this page; every branch outside that path folds, so a stale
      // open branch never sits beside the current row.
      const ancestors = ancestorChain(sessionId, parentIndex);
      // `summaries` covers the whole filtered set, not just the loaded page, so
      // a locate onto another page still opens the target's own branch.
      const hasChildren =
        summaries.some((s) => s.parentSessionId === sessionId) ||
        sessions.some((s) => s.id !== sessionId && s.parentSessionId === sessionId);
      const openPath = hasChildren ? [...ancestors, sessionId] : ancestors;
      setExpandedBranches((prev) => {
        if (prev.size === openPath.length && openPath.every((id) => prev.has(id))) return prev;
        return new Set(openPath);
      });
    },
    [sessions, summaries, parentIndex],
  );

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
    // Accordion: opening a branch folds whichever parent was open before.
    setExpandedBranches((prev) => (prev.has(id) ? new Set() : new Set([id])));
  }, []);

  // Chronology-rail locate: compute the target's page from its index in the
  // summary order (which shares the table's lastActiveAt-desc sort and the flat
  // sorted-all page boundaries — forest folding does not move it), jump there,
  // unfold any collapsed ancestor so the row is visible, select the session on
  // both sides, and arm the flash.
  const onLocate = useCallback(
    (sessionId: string) => {
      const index = summaries.findIndex((s) => s.id === sessionId);
      if (index < 0) return;
      setSelectedIds(new Set());
      selectionAnchor.current = sessionId;
      setPage(pageForIndex(index, pageSize));
      setHighlightSessionId(sessionId);
      selectSession(sessionId);
      // selectSession opens the target's own ancestor path (and its branch
      // when it is a parent on this page), folding any branch outside it.
    },
    [summaries, pageSize, setPage, selectSession],
  );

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
  const openHandoff = useCallback((s: SessionRecord) => setHandoffFor(s), []);
  const openContext = useCallback((s: SessionRecord) => setContextFor(s), []);
  const closeTimeline = useCallback(() => setTimeline(null), []);
  const closeMessages = useCallback(() => setMessagesFor(null), []);
  const closeHandoff = useCallback(() => setHandoffFor(null), []);
  const closeContext = useCallback(() => setContextFor(null), []);

  // Rail quick-action menu (right-click / keyboard menu key on a rail node):
  // only the essentials — detail, context, migrate (handoff) and delete. The
  // rest of the action bar (usage / capture / messages) stays on the located
  // row. Detail, context and handoff need the full SessionRecord and resolve
  // it on demand — from the loaded page when present, else by fetching the
  // page the rail's index→page math assigns the session to; delete is id-only.
  const [railMenu, setRailMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const railMenuTriggerRef = useRef<HTMLElement | null>(null);

  const resolveSession = useCallback(async (id: string): Promise<SessionRecord | null> => {
    const loaded = sessions.find((s) => s.id === id);
    if (loaded) return loaded;
    const index = summaries.findIndex((s) => s.id === id);
    if (index < 0) return null;
    const targetPage = pageForIndex(index, pageSize);
    const res = await api.getSessions({
      limit: pageSize,
      offset: (targetPage - 1) * pageSize,
      ...sessionQueryOptionsOf({
        filter,
        apiKeyFilter,
        clientFilter,
        tierFilter,
        daysFilter,
        hideInternal,
        hideOneShot,
        hideSubagents,
        hasChildren,
      }),
    });
    return res.sessions.find((s) => s.id === id) ?? null;
  }, [sessions, summaries, pageSize, filter, apiKeyFilter, clientFilter, tierFilter, daysFilter, hideInternal, hideOneShot, hideSubagents, hasChildren]);

  const closeRailMenu = useCallback(() => {
    const trigger = railMenuTriggerRef.current;
    railMenuTriggerRef.current = null;
    setRailMenu(null);
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
  }, []);

  const openRailMenu = useCallback((id: string, x: number, y: number, trigger: HTMLElement) => {
    // Right-click must NOT select/locate: locating scrolls the rail (and the
    // table) into view, and the menu dismisses on scroll — the menu would
    // vanish the moment it opened. The node is tinted via `menuTargetId`
    // instead, which marks the target without moving anything.
    railMenuTriggerRef.current = trigger;
    setRailMenu({ id, x, y });
  }, []);

  // A refreshed summary set (mutation / filter) can drop the node the menu
  // points at; close it rather than leaving actions wired to a stale id.
  useEffect(() => {
    closeRailMenu();
  }, [summaries, closeRailMenu]);

  const railMenuItems = useMemo<SessionActionMenuItem[]>(() => {
    if (!railMenu) return [];
    const id = railMenu.id;
    const close = () => {
      railMenuTriggerRef.current = null;
      setRailMenu(null);
    };
    const withRecord = (fn: (s: SessionRecord) => void) => () => {
      close();
      void resolveSession(id).then(
        (s) => {
          if (s) fn(s);
          else toast.error(t('common.failed'));
        },
        (err) => {
          console.error(err);
          toast.error(t('common.failed'));
        },
      );
    };
    return [
      { key: 'detail', label: t('sessions.viewDetail'), icon: Eye, onSelect: withRecord(openDetail) },
      { key: 'context', label: t('sessions.openContext'), icon: Gauge, onSelect: withRecord(openContext) },
      { key: 'handoff', label: t('sessions.handoffTitle'), icon: ArrowRightLeft, onSelect: withRecord(openHandoff) },
      { key: 'delete', label: t('sessions.deleteSession'), icon: Trash2, danger: true, onSelect: () => { close(); void deleteOne({ id }); } },
    ];
  }, [railMenu, resolveSession, openDetail, openContext, openHandoff, deleteOne, t, toast]);

  const railMenuLabel = useMemo(() => {
    if (!railMenu) return '';
    const s = summaries.find((x) => x.id === railMenu.id);
    return s?.firstUserMessage || formatSessionId(railMenu.id);
  }, [railMenu, summaries]);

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
    expandedBranches,
    onToggleBranch: toggleBranch,
    captureOn,
    empty,
    highlightSessionId,
    selectedSessionId,
    onSelectSession: selectSession,
    onViewDetail: openDetail,
    onViewSwitches: openSwitches,
    onViewUsage: openUsage,
    onJumpCapture: jumpCapture,
    onOpenMessages: openMessages,
    onOpenHandoff: openHandoff,
    onOpenContext: openContext,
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
              selectedSessionId={selectedSessionId}
              menuTargetId={railMenu?.id ?? null}
              selectionSeq={selectionSeq}
              onLocate={onLocate}
              selectedIds={selectedIds}
              selectionBusy={deletingSelected}
              onSelect={toggleSelection}
              onClearSelection={exitSelection}
              onDeleteSelected={removeSelected}
              onSessionMenu={openRailMenu}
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
                  selectedSessionId={selectedSessionId}
                  menuTargetId={railMenu?.id ?? null}
                  selectionSeq={selectionSeq}
                  onLocate={(id) => {
                    onLocate(id);
                    closeRailDrawer();
                  }}
                  selectedIds={selectedIds}
                  selectionBusy={deletingSelected}
                  onSelect={toggleSelection}
                  onClearSelection={exitSelection}
                  onDeleteSelected={removeSelected}
                  onSessionMenu={openRailMenu}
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
      {handoffFor && (
        <HandoffDialog key={handoffFor.id} session={handoffFor} onClose={closeHandoff} />
      )}
      {contextFor && (
        <ContextDialog key={contextFor.id} session={contextFor} onClose={closeContext} />
      )}
      {railMenu && (
        <SessionActionMenu
          x={railMenu.x}
          y={railMenu.y}
          label={railMenuLabel}
          items={railMenuItems}
          onClose={closeRailMenu}
        />
      )}
    </div>
  );
};
