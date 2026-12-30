/**
 * Public surface of the sessions feature. `SessionsPage` composes the page
 * exclusively from this barrel; the internal folder layout (domain / hooks /
 * components / dialogs) is an implementation detail.
 */
export { PAGE_SIZES, RAIL_DEFAULT_WIDTH, RAIL_MIN_WIDTH, RAIL_MAX_WIDTH } from './constants';

export { buildSessionForest, pageForIndex, ancestorChain } from './domain';

export { useSessionFilters, type SessionFilters } from './hooks/useSessionFilters';
export { useSessionsQuery } from './hooks/useSessionsQuery';
export { useSessionSummaries } from './hooks/useSessionSummaries';
export { useSessionMutations } from './hooks/useSessionMutations';
export { useCaptureStatus } from './hooks/useCaptureStatus';
export { usePagination } from './hooks/usePagination';

export { SessionsFilterBar } from './components/SessionsFilterBar';
export { SessionsTable } from './components/SessionsTable';
export { SessionCardList } from './components/SessionCardList';
export { SessionsChronologyRail } from './components/SessionsChronologyRail';
export { SessionActionMenu, type SessionActionMenuItem } from './components/SessionActionMenu';
export { TimelineDialog } from './dialogs/timeline/TimelineDialog';
export { MessagesDialog } from './dialogs/messages/MessagesDialog';
export { HandoffDialog } from './dialogs/handoff/HandoffDialog';
export { ContextDialog } from './dialogs/context/ContextDialog';

export { AUTO_REFRESH_KEY, RAIL_WIDTH_KEY, TIMELINE_COLLAPSED_KEY, readFilterPref, writeFilterPref } from './prefs';
export type { SessionsViewMode } from './prefs';
export { queryParamsOf, sessionQueryOptionsOf } from './types';
export type { SessionListProps, SessionRowActions, SessionRowModel, SessionQueryParams } from './types';
