import type { SessionRecord } from '../../lib/api';
import type { SessionRowModel } from './domain';

/**
 * Server-side query selectors the sessions list is filtered by. Both the
 * filter hook (which owns their state) and the query hook (which turns them
 * into a request) speak this interface, so neither needs the other's shape.
 */
export interface SessionQueryParams {
  /** Debounced, trimmed free-text query. */
  filter: string;
  apiKeyFilter: string;
  clientFilter: string;
  tierFilter: string;
  /** Recency window in days ('' = all). */
  daysFilter: string;
  hideInternal: boolean;
  hideOneShot: boolean;
  hideSubagents: boolean;
  hasChildren: boolean;
}

/** Every operator action a session row / card offers. */
export interface SessionRowActions {
  onViewDetail: (s: SessionRecord) => void;
  onViewSwitches: (s: SessionRecord) => void;
  onViewUsage: (s: SessionRecord) => void;
  onJumpCapture: (s: SessionRecord) => void;
  onOpenMessages: (s: SessionRecord) => void;
  onOpenHandoff: (s: SessionRecord) => void;
  onOpenContext: (s: SessionRecord) => void;
  onDelete: (s: SessionRecord) => void;
}

/** Props shared by the table view and the card view. */
export interface SessionListProps extends SessionRowActions {
  rows: SessionRowModel[];
  expandedBranches: Set<string>;
  onToggleBranch: (id: string) => void;
  captureOn: boolean;
  /** Localized empty-state message when `rows` is empty. */
  empty: string;
  /** Session id to scroll into view and briefly highlight (chronology-rail
   *  locate). Applied after the page containing it has loaded; cleared by the
   *  page after a short flash. */
  highlightSessionId?: string | null;
  /** Session selected in either pane; the matching row/card carries the
   *  persistent selection style. */
  selectedSessionId: string | null;
  /** Select a row/card from the paged list (the right-pane half of the
   *  chronology-rail ↔ list selection linkage). */
  onSelectSession: (sessionId: string) => void;
}

/** Nested controls inside a session row/card own their click; selecting the
 *  session would fire as an unwanted side effect of copying, folding or an
 *  action button. */
const SELECTION_IGNORE_SELECTOR =
  'button, a, input, select, textarea, summary, [role="button"], [contenteditable="true"], [data-selection-ignore]';

export const isSelectionIgnoredClick = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest(SELECTION_IGNORE_SELECTOR) !== null;

export type { SessionRowModel };

/**
 * Translate the console filter state into the `/api/admin/sessions` query
 * selectors. Shared by the paged list, the rail summaries and the rail menu's
 * on-demand record lookup so the three requests cannot drift apart.
 */
export const sessionQueryOptionsOf = (src: SessionQueryParams, now = Date.now()) => ({
  q: src.filter || undefined,
  apiKey: src.apiKeyFilter || undefined,
  client: src.clientFilter || undefined,
  tier: src.tierFilter || undefined,
  activeAfter: src.daysFilter ? now - Number(src.daysFilter) * 86_400_000 : undefined,
  hideInternal: src.hideInternal,
  hideOneShot: src.hideOneShot,
  hideSubagents: src.hideSubagents,
  hasChildren: src.hasChildren,
});

/** Select just the query-relevant fields of a filter state object. */
export const queryParamsOf = (src: SessionQueryParams): SessionQueryParams => ({
  filter: src.filter,
  apiKeyFilter: src.apiKeyFilter,
  clientFilter: src.clientFilter,
  tierFilter: src.tierFilter,
  daysFilter: src.daysFilter,
  hideInternal: src.hideInternal,
  hideOneShot: src.hideOneShot,
  hideSubagents: src.hideSubagents,
  hasChildren: src.hasChildren,
});

/** Project the list props onto the row-action contract, so `SessionsTable`
 *  and `SessionCardList` hand the same grouped object to their row/card. */
export const pickRowActions = (src: SessionRowActions): SessionRowActions => ({
  onViewDetail: src.onViewDetail,
  onViewSwitches: src.onViewSwitches,
  onViewUsage: src.onViewUsage,
  onJumpCapture: src.onJumpCapture,
  onOpenMessages: src.onOpenMessages,
  onOpenHandoff: src.onOpenHandoff,
  onOpenContext: src.onOpenContext,
  onDelete: src.onDelete,
});
