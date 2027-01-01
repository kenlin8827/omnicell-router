import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, GitBranch, Trash2 } from 'lucide-react';
import { useI18n } from '../../../i18n/I18nContext';
import { FONT_MONO } from '../../../lib/fonts';
import { ICON_SIZE } from '../../../lib/icon-size';
import { formatSessionId } from '../../../lib/format';
import type { SessionSummary } from '../../../lib/api';
import { RAIL_DEFAULT_WIDTH } from '../constants';
import { orderSessionSummaryForest } from '../domain';
import { ClientFamilyIcon } from './ClientFamilyIcon';

/**
 * Left sidebar for the sessions page: a timeline of every session in the
 * current filter set, grouped by active-day. Inline it carries NO header — the
 * toolbar toggle already names it and shows the total; the header (title, total,
 * collapse chevron) renders only when `onCollapse` is given, i.e. inside the
 * narrow-viewport drawer, where the panel needs its own title and close control. Clicking a node locates that
 * session (the page computes the target's page index from the rail's order and
 * navigates). The selected session has a persistent selection, mirrored by the
 * paged list on the right. Selecting from either side reveals the node here —
 * unfolding its day bucket and raising the progressive render cap when needed.
 * A subagent node carries a branch marker naming its parent session: the rail
 * mirrors the table's filter set, so `hideSubagents` hides children on both
 * sides; without the marker a child would read as an independent conversation.
 *
 * The rail is a navigation aid, not a live monitor: its data is fetched once
 * per filter/mutation (see {@link useSessionSummaries}), not polled. Bucket
 * folding is purely cosmetic — it does not affect the index→page math, which
 * relies on the flat summary order, not the rendered tree.
 *
 * Rendering is progressive: the full summary set is fetched (the locate math
 * needs the complete sorted array) but only the first `renderCap` expanded
 * nodes are mounted; a "Load more" control at the foot reveals the next batch,
 * and "Reached the bottom" marks the end. This keeps the DOM light on large
 * sets without weakening cross-page locate.
 */
export interface SessionsChronologyRailProps {
  summaries: SessionSummary[];
  total: number;
  loading: boolean;
  /** Session selected in either pane. Persistently styled until another
   *  session is selected, so both sides agree on the target. */
  selectedSessionId?: string | null;
  /** Node whose quick-action menu is open: tinted so the menu's target is
   *  unmistakable, without becoming the selection (no page jump or scroll). */
  menuTargetId?: string | null;
  /** Increments on every selection request, including re-selecting the same
   *  session, so the rail re-reveals a node hidden by a folded bucket or the
   *  render cap. */
  selectionSeq?: number;
  onLocate: (sessionId: string) => void;
  selectedIds?: Set<string>;
  selectionBusy?: boolean;
  onSelect?: (sessionId: string, shift: boolean, visibleIds: string[]) => void;
  onClearSelection?: () => void;
  onDeleteSelected?: () => void;
  /** Context-menu request on a node (right-click or the keyboard menu key):
   *  the page anchors its quick-action menu at the cursor. */
  onSessionMenu?: (sessionId: string, x: number, y: number, trigger: HTMLElement) => void;
  /** Collapse the rail back to a thin bar. */
  onCollapse?: () => void;
  /** Width of the inline rail; the drawer uses its default. */
  width?: number;
}

/** Local-date bucket key (YYYY-MM-DD in the viewer's zone). */
const dayKey = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const sameCalendarDay = (ms: number, ref: Date): boolean => {
  const d = new Date(ms);
  return d.getFullYear() === ref.getFullYear() && d.getMonth() === ref.getMonth() && d.getDate() === ref.getDate();
};

/** How many expanded nodes to mount initially, and how many each "Load more"
 *  reveals. Tuned so first paint is cheap even on a multi-thousand-session set
 *  while a typical day's activity shows without an extra click. */
const INITIAL_CAP = 60;
const LOAD_STEP = 60;

export const SessionsChronologyRail: React.FC<SessionsChronologyRailProps> = ({
  summaries,
  total,
  loading,
  selectedSessionId,
  menuTargetId,
  selectionSeq = 0,
  onLocate,
  selectedIds,
  selectionBusy,
  onSelect,
  onClearSelection,
  onDeleteSelected,
  onSessionMenu,
  onCollapse,
  width = RAIL_DEFAULT_WIDTH,
}) => {
  const { t } = useI18n();
  const today = useMemo(() => new Date(), []);
  // Display order is the forest order (parent before its descendants, siblings
  // by lastActiveAt desc) — a subagent's last request can land after its
  // parent's last turn, so raw time order would put the child above the parent.
  // Day buckets stay in the viewer's local time, newest day first.
  const buckets = useMemo(() => {
    const groups = new Map<string, SessionSummary[]>();
    for (const s of orderSessionSummaryForest(summaries)) {
      const key = dayKey(s.lastActiveAt);
      const arr = groups.get(key);
      if (arr) arr.push(s);
      else groups.set(key, [s]);
    }
    return Array.from(groups.entries()).sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0));
  }, [summaries]);

  const [collapsedBuckets, setCollapsedBuckets] = useState<Set<string>>(new Set());

  // Progressive render cap: the number of expanded nodes actually mounted.
  // Reset to the initial batch whenever the summary set changes (filter / mutation)
  // so a stale "load more" count never carries over to a new result set. This is
  // the React-recommended "adjust state during render when a prop changes" pattern.
  const [renderCap, setRenderCap] = useState(INITIAL_CAP);
  const [prevSummaries, setPrevSummaries] = useState(summaries);
  if (prevSummaries !== summaries) {
    setPrevSummaries(summaries);
    setRenderCap(INITIAL_CAP);
  }

  // Range selection follows only the currently rendered, expanded rows.
  const visibleIds = buckets.flatMap(([key, items]) =>
    collapsedBuckets.has(key) ? [] : items.map(item => item.id),
  ).slice(0, renderCap);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const pendingScrollIdRef = useRef<string | null>(null);

  // Reveal the selected node: the rail is the left half of the bidirectional
  // selection, so a row/card selected on the right must unfold its day bucket
  // and raise the progressive render cap when the node sits past the mounted
  // batch. `selectionSeq` makes a repeat click on the same session re-reveal.
  useEffect(() => {
    if (!selectedSessionId) {
      pendingScrollIdRef.current = null;
      return;
    }
    // Position in the fully-expanded bucket order: counting folded buckets too
    // overestimates, which is harmless — folded buckets consume no cap.
    let target: SessionSummary | undefined;
    let position = 0;
    for (const [, items] of buckets) {
      const idx = items.findIndex((s) => s.id === selectedSessionId);
      if (idx >= 0) {
        target = items[idx];
        position += idx;
        break;
      }
      position += items.length;
    }
    if (!target) return;
    pendingScrollIdRef.current = selectedSessionId;
    const key = dayKey(target.lastActiveAt);
    setCollapsedBuckets((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setRenderCap((prev) => (prev >= position + 1 ? prev : position + 1));
  }, [selectedSessionId, selectionSeq, buckets]);

  // Scroll the rail viewport to the selected node once the reveal effect has
  // mounted it. Only runs for an explicit selection request (pending id), so
  // manually folding a bucket afterwards does not drag the viewport back.
  useEffect(() => {
    const id = pendingScrollIdRef.current;
    const scroller = scrollerRef.current;
    if (!id || !scroller) return;
    const node = Array.from(scroller.querySelectorAll<HTMLElement>('[data-session-node]')).find(
      (el) => el.dataset.sessionNode === id,
    );
    if (!node) return;
    pendingScrollIdRef.current = null;
    node.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [selectedSessionId, selectionSeq, buckets, collapsedBuckets, renderCap]);

  const bucketLabel = (key: string, sampleMs: number): string => {
    if (sameCalendarDay(sampleMs, today)) return t('sessions.chronologyToday');
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    if (sameCalendarDay(sampleMs, yesterday)) return t('sessions.chronologyYesterday');
    return new Date(sampleMs).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  };

  // Walk the buckets in order, mounting only up to `renderCap` expanded nodes.
  // Collapsed buckets render a header only and do not consume cap budget. A
  // partially-rendered bucket is the last one mounted; everything after it is
  // deferred until the operator clicks "Load more".
  let placed = 0;
  const rendered: React.ReactNode[] = [];
  for (const [key, items] of buckets) {
    if (placed >= renderCap) break;
    const collapsed = collapsedBuckets.has(key);
    const sampleMs = items[0].lastActiveAt;
    rendered.push(
      <div key={key} className="sessions-rail-group">
        <button
          type="button"
          className="sessions-rail-day"
          onClick={() =>
            setCollapsedBuckets((prev) => {
              const next = new Set(prev);
              if (next.has(key)) next.delete(key);
              else next.add(key);
              return next;
            })
          }
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '16px 10px 8px',
            border: 'none',
            background: 'var(--card-bg)',
            cursor: 'pointer',
            color: 'var(--text-dim)',
            fontSize: 'var(--text-xs)',
            fontWeight: 'var(--font-medium)',
          }}
          aria-expanded={!collapsed}
        >
          {collapsed ? <ChevronRight size={ICON_SIZE['xs']} /> : <ChevronDown size={ICON_SIZE['xs']} />}
          <span style={{ flex: 'none' }}>{bucketLabel(key, sampleMs)}</span>
          {/* Hairline rule instead of trailing whitespace: the day label and
              its count read as one header line rather than two loose ends. */}
          <span aria-hidden style={{ flex: 1, height: 1, background: 'var(--divider)' }} />
          <span
            style={{
              flex: 'none',
              fontFamily: 'inherit',
              color: 'var(--text-dim)',
              fontSize: 'var(--text-2xs)',
              fontWeight: 'var(--font-regular)',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {t('sessions.chronologyCount', { count: items.length })}
          </span>
        </button>
        {!collapsed &&
          items.slice(0, Math.max(0, renderCap - placed)).map((s) => {
            const inSelection = selectedIds?.has(s.id) ?? false;
            const selected = !!selectedSessionId && s.id === selectedSessionId;
            const active = inSelection || (!selectedIds?.size && selected);
            const menuTarget = !!menuTargetId && s.id === menuTargetId;
            const clients = s.clientFamilies ?? [];
            const clientNames = clients.map((f) => f.id === 'unknown' ? t('sessions.clientOther') : f.label).join(', ');
            const isSubagent = s.agentRole === 'subagent' || Boolean(s.parentSessionId);
            const branchLabel = isSubagent
              ? t('sessions.subagentChip', { id: formatSessionId(s.parentSessionId ?? s.id) })
              : undefined;
            const rowBg = active || menuTarget
              ? 'var(--session-selected-tint)'
              : 'transparent';
            return (
              <button
                key={s.id}
                type="button"
                className="sessions-rail-row"
                data-session-node={s.id}
                data-rail-active={active ? 'true' : undefined}
                data-rail-menu-target={menuTarget ? 'true' : undefined}
                data-rail-subagent={isSubagent ? 'true' : undefined}
                aria-pressed={onSelect ? inSelection : undefined}
                aria-current={!selectedIds?.size && selected ? 'true' : undefined}
                disabled={selectionBusy}
                onClick={(event) => {
                  if (onSelect && (event.ctrlKey || event.metaKey || event.shiftKey)) {
                    onSelect(s.id, event.shiftKey, visibleIds);
                  } else {
                    onLocate(s.id);
                  }
                }}
                onContextMenu={(e) => {
                  if (!onSessionMenu) return;
                  e.preventDefault();
                  // Keyboard-invoked context menus report (0, 0); anchor those
                  // to the row instead of the viewport corner.
                  const rect = e.currentTarget.getBoundingClientRect();
                  const x = e.clientX || rect.left + 12;
                  const y = e.clientY || rect.bottom;
                  onSessionMenu(s.id, x, y, e.currentTarget);
                }}
                title={[[s.firstUserMessage, s.id, clientNames].filter(Boolean).join(' · '), onSelect ? t('sessions.chronologyMultiSelectHint') : ''].filter(Boolean).join('\n')}
                style={{
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '12px 10px',
                  border: 'none',
                  borderRadius: 8,
                  boxShadow: active ? 'inset 0 0 0 1px color-mix(in srgb, var(--accent) 24%, transparent)' : 'none',
                  background: rowBg,
                  cursor: 'pointer',
                  textAlign: 'left',
                }}
              >
                <span
                  aria-label={clientNames || undefined}
                  aria-hidden={clientNames ? undefined : true}
                  style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 2, minWidth: 16, flex: 'none', color: 'var(--text-muted)' }}
                >
                  {clients.length === 0
                    ? <span style={{ opacity: 0.55 }}><ClientFamilyIcon id="" size={16} /></span>
                    : clients.slice(0, 2).map((client) => <ClientFamilyIcon key={client.id} id={client.id} size={16} />)}
                  {clients.length > 2 && <span style={{ fontSize: 'var(--text-2xs)' }}>+{clients.length - 2}</span>}
                </span>
                {/* Branch marker: same glyph the table uses for a subagent leaf
                    row, so the two panels speak the same visual language. */}
                {branchLabel && (
                  <span
                    role="img"
                    title={branchLabel}
                    aria-label={branchLabel}
                    style={{ display: 'inline-flex', flex: 'none', alignItems: 'center', color: 'var(--text-dim)' }}
                  >
                    <GitBranch size={ICON_SIZE['xs']} />
                  </span>
                )}
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    fontSize: 'var(--text-sm)',
                    lineHeight: 'var(--leading-tight)',
                    color: active ? 'var(--text-main)' : 'var(--text-muted)',
                    fontWeight: active ? 'var(--font-medium)' : 'var(--font-regular)',
                  }}
                >
                  {s.firstUserMessage || formatSessionId(s.id)}
                </span>
                <span
                  style={{
                    flex: 'none',
                    fontFamily: FONT_MONO,
                    fontWeight: 'var(--font-regular)',
                    fontSize: 'var(--text-xs)',
                    color: 'var(--text-dim)',
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  {new Date(s.lastActiveAt).toLocaleTimeString(undefined, {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>
              </button>
            );
          })}
      </div>,
    );
    if (!collapsed) placed += Math.min(items.length, Math.max(0, renderCap - placed));
  }
  // Total nodes the operator could see if every expanded bucket were fully
  // mounted. Collapsed buckets contribute nothing. When `placed` reaches this,
  // there is nothing left to load.
  const totalExpanded = buckets.reduce(
    (n, [key, items]) => (collapsedBuckets.has(key) ? n : n + items.length),
    0,
  );
  const more = placed < totalExpanded;

  return (
    <div
      className="sessions-rail"
      style={{
        width,
        maxWidth: onCollapse ? '100%' : 'calc(100% - 160px)',
        flexShrink: 0,
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        overflow: 'hidden',
        borderRight: '1px solid var(--divider)',
      }}
    >
      {/* Header only where the rail must name itself: inline the toolbar toggle
          already says "Session timeline" and carries the total, so repeating it
          here was a second title for one panel. The drawer passes `onCollapse`
          and gets title + total + close chevron. */}
      {onCollapse && (
        <div
          style={{
            padding: '10px 12px',
            borderBottom: '1px solid var(--divider)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)', color: 'var(--text-main)' }}>
            {t('sessions.chronologyTitle')}
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span
              style={{
                fontSize: 'var(--text-2xs)',
                color: 'var(--text-dim)',
                fontFamily: FONT_MONO,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {total.toLocaleString()}
            </span>
            <button
              type="button"
              className="btn btn-icon btn-xs sessions-rail-close"
              onClick={onCollapse}
              title={t('sessions.chronologyCollapse')}
              aria-label={t('sessions.chronologyCollapse')}
            >
              <ChevronLeft size={ICON_SIZE['sm']} />
            </button>
          </span>
        </div>
      )}
      {!!selectedIds?.size && (
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, padding: '8px', borderBottom: '1px solid var(--divider)' }}>
          <span aria-live="polite">{t('combobox.selectedCount', { n: selectedIds.size })}</span>
          <button type="button" className="btn btn-sm btn-danger" disabled={selectionBusy} onClick={onDeleteSelected}>
            <Trash2 size={ICON_SIZE['xs']} />{t('sessions.deleteSelected')}
          </button>
          <button type="button" className="btn btn-sm" disabled={selectionBusy} onClick={onClearSelection}>{t('common.clear')}</button>
        </div>
      )}
      {/* Global scrollbar styling owns the rail; never set inline `scrollbarWidth`,
          which overrides ::-webkit-scrollbar in Chromium and restores the OS bar. */}
      <div ref={scrollerRef} style={{ flex: 1, overflowY: 'auto', padding: '0 8px 8px 0' }}>
        {loading && summaries.length === 0 ? (
          <div style={{ padding: '12px 8px 12px 0', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            {t('common.loading')}
          </div>
        ) : buckets.length === 0 ? (
          <div style={{ padding: '12px 8px 12px 0', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            {t('sessions.chronologyEmpty')}
          </div>
        ) : (
          <>
            {rendered}
            {more ? (
              <button
                type="button"
                onClick={() => setRenderCap((c) => c + LOAD_STEP)}
                style={{
                  width: '100%',
                  padding: '10px 8px 10px 0',
                  border: 'none',
                  borderTop: '1px solid var(--divider)',
                  background: 'none',
                  cursor: 'pointer',
                  color: 'var(--accent)',
                  fontSize: 'var(--text-xs)',
                  fontWeight: 'var(--font-medium)',
                  textAlign: 'center',
                }}
              >
                {t('sessions.chronologyLoadMore')}
              </button>
            ) : totalExpanded > 0 ? (
              <div
                style={{
                  padding: '10px 8px 10px 0',
                  borderTop: '1px solid var(--divider)',
                  color: 'var(--text-dim)',
                  fontSize: 'var(--text-2xs)',
                  textAlign: 'center',
                }}
              >
                {t('sessions.chronologyReachedBottom')}
              </div>
            ) : null}
          </>
        )}
      </div>
      {onSelect && (
        <div className="sessions-footer sessions-rail-footer">
          {t('sessions.chronologyMultiSelectHint')}
        </div>
      )}
    </div>
  );
};
