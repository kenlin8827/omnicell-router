import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { SessionRecord } from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { Pagination } from '../components/Pagination';
import {
  AUTO_REFRESH_KEY,
  MessagesDialog,
  PAGE_SIZES,
  SessionCardList,
  SessionsFilterBar,
  SessionsTable,
  TimelineDialog,
  buildSessionForest,
  readFilterPref,
  useCaptureStatus,
  usePagination,
  useSessionFilters,
  useSessionMutations,
  useSessionsQuery,
  writeFilterPref,
  type SessionListProps,
} from './sessions';

export type { SessionsViewMode } from './sessions';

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
    collectClientFamilies,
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
    onLoaded: collectClientFamilies,
  });
  const { sessions, total, loading, refresh } = query;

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

  const clearAllSessions = useCallback(() => {
    // Clearing resets to page 1: changing the page triggers a foreground
    // reload, and when already on page 1 we need an explicit refresh instead.
    if (page !== 1) setPage(1);
    else refresh();
  }, [page, setPage, refresh]);

  const { clearAll, deleteOne } = useSessionMutations({
    onChanged: refresh,
    onCleared: clearAllSessions,
  });

  // Fold the loaded page into a conversation forest (see buildSessionForest).
  const rows = useMemo(() => buildSessionForest(sessions, collapsedBranches), [sessions, collapsedBranches]);

  const toggleBranch = useCallback((id: string) => {
    setCollapsedBranches((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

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
    onViewDetail: openDetail,
    onViewSwitches: openSwitches,
    onViewUsage: openUsage,
    onJumpCapture: jumpCapture,
    onOpenMessages: openMessages,
    onDelete: deleteOne,
  };

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <SessionsFilterBar
        filters={filters}
        loading={loading}
        total={total}
        autoRefresh={autoRefresh}
        onAutoRefreshChange={setAutoRefresh}
        onClearAll={clearAll}
        onRefresh={refresh}
      />
      {filters.viewMode === 'list' ? <SessionsTable {...listProps} /> : <SessionCardList {...listProps} />}
      <div style={{ padding: '0 14px' }}>
        <Pagination
          page={page}
          pageSize={pageSize}
          total={total}
          onChange={setPage}
          disabled={loading}
          showSummary
          pageSizeOptions={PAGE_SIZES}
          onPageSizeChange={changePageSize}
        />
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
