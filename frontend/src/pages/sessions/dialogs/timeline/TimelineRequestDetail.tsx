import React, { useMemo, useState } from 'react';
import { ArrowDownWideNarrow, ArrowUpNarrowWide, ChevronDown, ChevronRight, ChevronsUpDown, ListTree, Rows3 } from 'lucide-react';
import type { TraceRecord } from '../../../../lib/api';
import { formatCost, formatCostCompact, fmtDur } from '../../../../lib/format';
import { FONT_MONO } from '../../../../lib/fonts';
import { useI18n } from '../../../../i18n/I18nContext';
import { Chip } from '../../../../components/Chip';
import { ScrollTable, type ScrollTableColumn } from '../../../../components/ScrollTable';
import { DETAIL_PROTOCOL_WIDTH } from '../../constants';
import { groupByTurn, summarizeTurn, tokenDisplay } from '../../domain';
import { SummarySeries, SummaryStat } from '../../components/cells';
import { TraceRow } from './TraceRow';
import { ICON_SIZE } from '../../../../lib/icon-size';

/** Per-request detail card (tree / flat views + model filter) in the dialog. */
export const TimelineRequestDetail: React.FC<{
  traces: TraceRecord[];
  detailOpen: boolean;
  onToggle: () => void;
  detailDesc: boolean;
  onToggleDesc: () => void;
}> = ({ traces, detailOpen, onToggle, detailDesc, onToggleDesc }) => {
  const { t } = useI18n();
  const [detailView, setDetailView] = useState<'tree' | 'flat'>('tree');
  const [modelFilter, setModelFilter] = useState<string | null>(null);
  const [openTurns, setOpenTurns] = useState<Set<string>>(new Set());

  const detailModelCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const tr of traces) {
      const m = tr.execution.modelUsed;
      counts.set(m, (counts.get(m) ?? 0) + 1);
    }
    return counts;
  }, [traces]);
  // Request count descending (the dominant model leads); ties keep first-seen
  // order (Map insertion = chronological), with the id as the final code-unit
  // tiebreak so the row is stable across renders.
  const detailModels = useMemo(
    () =>
      [...detailModelCounts.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([m]) => m),
    [detailModelCounts]
  );
  // A filter naming a model this session never served reads as "all" instead
  // of hiding every row.
  const modelFiltered = modelFilter !== null && detailModelCounts.has(modelFilter);
  const visibleTraces = useMemo(
    () => (modelFiltered ? traces.filter((tr) => tr.execution.modelUsed === modelFilter) : traces),
    [traces, modelFiltered, modelFilter]
  );

  // Request-detail tree bands (chronological; the render reverses them for
  // the newest-first toggle). `allTurnsOpen` drives the header's bulk toggle.
  // Bands are re-summarized over the VISIBLE subset so their numbers match the
  // rows below them; the band PROMPT always comes from the FULL turn, because
  // a fallback turn's prompt-start exchange may belong to another model.
  const fullTurnGroups = useMemo(() => groupByTurn(traces), [traces]);
  const turnPromptByKey = useMemo(() => {
    const prompts = new Map<string, string>();
    for (const g of fullTurnGroups) {
      const summary = g.traces.find((tr) => (tr.request?.userPromptSummary ?? '').length > 0)?.request
        ?.userPromptSummary;
      if (summary) prompts.set(g.key, summary);
    }
    return prompts;
  }, [fullTurnGroups]);
  const turnGroups = useMemo(() => {
    if (!modelFiltered) return fullTurnGroups;
    return fullTurnGroups.flatMap((g) => {
      const kept = g.traces.filter((tr) => tr.execution.modelUsed === modelFilter);
      return kept.length > 0 ? [{ ...g, traces: kept, ...summarizeTurn(kept) }] : [];
    });
  }, [fullTurnGroups, modelFiltered, modelFilter]);
  const allTurnsOpen = turnGroups.length > 0 && turnGroups.every(g => openTurns.has(g.key));
  const toggleTurn = (key: string) =>
    setOpenTurns(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  // Selecting a model opens every band that has visible rows — a filter whose
  // matches are still folded reads as "no results". "All" leaves folds alone.
  const applyModelFilter = (next: string | null) => {
    setModelFilter(next);
    if (next === null) return;
    setOpenTurns(
      new Set(
        groupByTurn(traces)
          .filter((g) => g.traces.some((tr) => tr.execution.modelUsed === next))
          .map((g) => g.key)
      )
    );
  };

  // Declared once so the band's `colSpan` can never drift from the child rows'
  // column count.
  const detailColumns: ScrollTableColumn[] = [
    { key: 'n', label: '#', width: 34 },
    { key: 'start', label: t('sessions.colStart'), width: 66 },
    { key: 'end', label: t('sessions.colEnd'), width: 66 },
    // Model is ONE full ref per row, so it gets a fixed track wide enough for
    // `provider/model` at 11px mono; the prompt keeps the whole remaining
    // width (the only truly elastic column — it is what operators actually
    // read).
    { key: 'model', label: t('sessions.colModel'), width: 210 },
    { key: 'prompt', label: t('sessions.colPrompt') },
    { key: 'think', label: t('sessions.colThink'), width: 92 },
    { key: 'in', label: t('sessions.colIn'), width: 62 },
    { key: 'out', label: t('sessions.colOut'), width: 58 },
    { key: 'cached', label: t('sessions.colCached'), width: 66 },
    { key: 'cost', label: t('sessions.colCost'), width: 88 },
    { key: 'ttft', label: t('usage.ttft'), width: 64 },
    { key: 'toks', label: t('usage.thToks'), width: 60 },
    { key: 'stallRatio', label: t('sessions.speedStallRatio'), width: 62 },
    { key: 'ms', label: t('sessions.colMs'), width: 52 },
    // Its own declared track, not a badge riding the prompt's right edge: a
    // header makes the mapping self-describing (no hover needed) and puts
    // every turn's transport in one scannable vertical, which is how an
    // accidental buffering shows up. 104px = the widest badge (`JSON → JSON`
    // at `--text-2xs` mono, ~88px) plus the cell padding: a badge wider than
    // its track spills over the next column.
    {
      key: 'stream',
      label: <span title={t('sessions.colStreamTip')}>{t('sessions.colStream')}</span>,
      width: 104,
      align: 'center',
    },
    // Leave room for common canonical protocol pairs on one line. Longer
    // names wrap inside the badge, not into the neighboring column.
    {
      key: 'protocol',
      label: <span title={t('sessions.protocolTip')}>{t('sessions.colProtocol')}</span>,
      width: DETAIL_PROTOCOL_WIDTH,
      align: 'center',
    },
    // Outbound egress (ADR-0018): its own self-describing track, same
    // convention as stream/protocol, so "did this turn leave through the
    // proxy?" is one scannable column. One glyph per cell
    // (components/EgressIcon.tsx), so the track only has to hold an icon,
    // not a word.
    {
      key: 'egress',
      label: <span title={t('sessions.colEgressTip')}>{t('sessions.colEgress')}</span>,
      width: 56,
      align: 'center',
    },
  ];

  return (
    <div style={{
      border: '1px solid var(--divider)',
      background: 'color-mix(in srgb, var(--card-bg), var(--bg))',
      overflow: 'hidden',
      // detailOpen: this card flex-fills the Dialog body's FIXED
      // height (both modes are fixed-height now) so the request
      // table scrolls internally — ScrollTable keeps its head
      // OUTSIDE that scroller. No pager in either view: the tree bounds the
      // paint by folding exchanges under their turn bands, and the
      // flat view is the whole recorded list on this one scrolling
      // grid. Collapsed: content-sized.
      display: 'flex',
      flexDirection: 'column',
      flex: detailOpen ? '1 1 0' : '0 0 auto',
      minHeight: 0,
    }}>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={detailOpen}
        onClick={onToggle}
        onKeyDown={e => {
          // Only the header itself handles Enter/Space — keys pressed on a
          // nested button (view/sort/bulk toggles) bubble here and must not
          // fold the section as a side effect.
          if (e.target !== e.currentTarget) return;
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          onToggle();
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          padding: '9px 12px',
          fontSize: 'var(--text-2xs)',
          fontWeight: 'var(--font-medium)',
          textTransform: 'uppercase',
          letterSpacing: 'var(--tracking-label)',
          color: 'var(--text-dim)',
          cursor: 'pointer',
          userSelect: 'none',
        }}
      >
        {detailOpen ? <ChevronDown size={ICON_SIZE['xs']} /> : <ChevronRight size={ICON_SIZE['xs']} />}
        <span>
          {t('sessions.requestsTitle', {
            count: modelFiltered ? `${visibleTraces.length}/${traces.length}` : traces.length,
          })}
        </span>
        {/* View toggle: `tree` folds every exchange under its turn
            band, `flat` lays the whole recorded list out as one
            grid. Icon + title name the mode a click switches TO
            (same convention as the sort toggle); stopPropagation
            keeps the section fold. */}
        <button
          onClick={e => {
            e.stopPropagation();
            setDetailView(v => (v === 'tree' ? 'flat' : 'tree'));
          }}
          title={detailView === 'tree' ? t('sessions.viewFlat') : t('sessions.viewTree')}
          aria-label={detailView === 'tree' ? t('sessions.viewFlat') : t('sessions.viewTree')}
          style={{
            marginLeft: 'auto',
            background: 'none',
            border: 'none',
            color: 'var(--text-dim)',
            cursor: 'pointer',
            padding: 2,
            display: 'flex',
            alignItems: 'center',
            flexShrink: 0,
          }}
        >
          {detailView === 'tree' ? <Rows3 size={ICON_SIZE['xs']} /> : <ListTree size={ICON_SIZE['xs']} />}
        </button>
        {/* Sort toggle: icon-only ghost button (same language as
            RoundCard's header icons — a boxed btn read too heavy
            on the 11px fold row). Reorders the turn BANDS in tree
            view and the ROWS in flat view; the exchanges inside a
            band always keep their recorded order. Title = what a
            click switches to; stopPropagation keeps the section
            fold. */}
        <button
          onClick={e => {
            e.stopPropagation();
            onToggleDesc();
          }}
          title={detailDesc ? t('sessions.requestsSortAsc') : t('sessions.requestsSortDesc')}
          style={{
            background: 'none',
            border: 'none',
            color: 'var(--text-dim)',
            cursor: 'pointer',
            padding: 2,
            display: 'flex',
            alignItems: 'center',
            flexShrink: 0,
          }}
        >
          {detailDesc ? <ArrowDownWideNarrow size={ICON_SIZE['xs']} /> : <ArrowUpNarrowWide size={ICON_SIZE['xs']} />}
        </button>
        {/* Bulk fold for the turn bands — one click opens (or folds)
            every group, so the old "everything on one grid" reading
            stays one click away (or switch to the flat view). Tree
            only: in flat view there is nothing folded. Same ghost
            language as the sort toggle. */}
        {detailView === 'tree' && (
        <button
          onClick={e => {
            e.stopPropagation();
            setOpenTurns(allTurnsOpen ? new Set() : new Set(turnGroups.map(g => g.key)));
          }}
          title={allTurnsOpen ? t('sessions.collapseAllTurns') : t('sessions.expandAllTurns')}
          aria-label={allTurnsOpen ? t('sessions.collapseAllTurns') : t('sessions.expandAllTurns')}
          style={{
            background: 'none',
            border: 'none',
            color: 'var(--text-dim)',
            cursor: 'pointer',
            padding: 2,
            display: 'flex',
            alignItems: 'center',
            flexShrink: 0,
          }}
        >
          <ChevronsUpDown size={ICON_SIZE['xs']} />
        </button>
        )}
      </div>
      {/* Model filter for the detail rows — the app-wide chip
          control, shown only when the session actually mixed
          models. Single-select; re-clicking the active chip returns
          to all. It filters ONLY this panel: the summary card and
          the switch trail always describe the whole session. */}
      {detailOpen && detailModels.length > 1 && (
        <div className="chip-row" style={{ padding: '0 12px 8px' }}>
          <Chip
            label={t('sessions.allModels')}
            pressed={!modelFiltered}
            onToggle={() => applyModelFilter(null)}
          />
          {detailModels.map((m) => (
            <Chip
              key={m}
              label={m}
              title={m}
              pressed={modelFiltered && modelFilter === m}
              onToggle={() => applyModelFilter(modelFilter === m ? null : m)}
            />
          ))}
        </div>
      )}
      {detailOpen && (
      <ScrollTable
        // Open: the body is this card's flex-fill scroll region —
        // the ONE scroller in the dialog (vertical AND horizontal).
        // ScrollTable keeps the head OUTSIDE it, so rows never slide
        // under a floating header — the hand-rolled grid this
        // replaced put the header inside its own scroller and lost
        // it as soon as the list scrolled.
        fill={detailOpen}
        columns={detailColumns}
        // Floor = the declared tracks plus a readable minimum for the
        // one elastic (prompt) column; below it the body scrolls
        // sideways instead of crushing every column into an ellipsis.
        // The fixed tracks other than the protocol column total
        // 1160px; reserve another 220px for the prompt.
        minWidth={1160 + DETAIL_PROTOCOL_WIDTH + 220}
        headCellStyle={{ padding: '6px 8px', textAlign: 'center' }}
        // The card already draws the frame: the table drops its own
        // border/radius and insets to the card padding instead, so
        // there is one rectangle per section, not a box in a box.
        style={{ border: 'none', borderRadius: 0, margin: '0 12px 12px' }}
      >
        {detailView === 'flat'
          ? (detailDesc ? [...visibleTraces].reverse() : visibleTraces).map((tr) => <TraceRow key={tr.requestId} tr={tr} />)
          : (detailDesc ? [...turnGroups].reverse() : turnGroups).map(g => {
          const open = openTurns.has(g.key);
          // The band's prompt comes from the prompt-start exchange of
          // the FULL turn (a filtered subset may have dropped it when
          // a fallback served it on another model); continuation-only
          // groups fall back to an empty line.
          const summary = turnPromptByKey.get(g.key) ?? '';
          return (
            <React.Fragment key={g.key}>
              {/* Turn band — the tree's parent line. Full-width by
                  design: the band is a section header, and every
                  column header above it belongs to the exchanges
                  below. The band repeats the exchange-level facts
                  that survive aggregation (time range, prompt,
                  step count, token sums, cost) so a folded session
                  still reads as a cost/latency overview. */}
              <tr
                onClick={() => toggleTurn(g.key)}
                style={{
                  cursor: 'pointer',
                  borderBottom: '1px solid var(--divider)',
                  background: 'color-mix(in srgb, var(--card-bg), var(--bg))',
                }}
              >
                <td colSpan={detailColumns.length} style={{ padding: '7px 10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, fontSize: 'var(--text-sm)' }}>
                    <span style={{ display: 'inline-flex', flexShrink: 0, color: 'var(--text-muted)' }}>
                      {open ? <ChevronDown size={ICON_SIZE['sm']} /> : <ChevronRight size={ICON_SIZE['sm']} />}
                    </span>
                    <span style={{ fontFamily: FONT_MONO, fontWeight: 'var(--font-semibold)', flexShrink: 0 }}>
                      {g.turnIndex === null
                        ? t('sessions.noTurnGroup')
                        : t('captures.turnOrdinal', { n: g.turnIndex })}
                    </span>
                    <span
                      title={`${new Date(g.start).toLocaleString()} – ${new Date(g.end).toLocaleString()}`}
                      style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', flexShrink: 0, whiteSpace: 'nowrap' }}
                    >
                      {new Date(g.start).toLocaleTimeString()} – {new Date(g.end).toLocaleTimeString()}
                      {g.end > g.start ? ` · ${fmtDur(g.end - g.start, t)}` : ''}
                    </span>
                    {/* The sums sit LEFT of the prompt, not flush right: the band spans
                        every track, so a right-aligned cluster lands past the visible
                        viewport of any horizontally scrolling body and a folded session
                        would hide exactly the facts it exists to show. The prompt is the
                        elastic part and truncates instead. */}
                    <span style={{ display: 'inline-flex', flexShrink: 0 }}>
                      <SummarySeries
                        items={[
                          {
                            key: 'steps',
                            node: (
                              <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
                                {t('captures.turnStepsUnit', { n: g.traces.length })}
                              </span>
                            ),
                          },
                          {
                            key: 'in',
                            node: (
                              <SummaryStat
                                label={t('sessions.tokenIn')}
                                value={tokenDisplay(g.inputTokens)}
                                title={g.inputTokens.toLocaleString()}
                              />
                            ),
                          },
                          {
                            key: 'out',
                            node: (
                              <SummaryStat
                                label={t('sessions.tokenOut')}
                                value={tokenDisplay(g.outputTokens)}
                                title={g.outputTokens.toLocaleString()}
                                color="var(--text-muted)"
                              />
                            ),
                          },
                          {
                            key: 'cached',
                            node: (
                              <SummaryStat
                                label={t('sessions.tokenCached')}
                                value={tokenDisplay(g.cachedTokens)}
                                title={g.cachedTokens.toLocaleString()}
                                color={g.cachedTokens > 0 ? 'var(--accent-emerald)' : 'var(--text-dim)'}
                              />
                            ),
                          },
                          {
                            key: 'cost',
                            node: (
                              <SummaryStat
                                label={t('sessions.thCost')}
                                value={
                                  g.unpriced > 0
                                    ? `≥ ${formatCostCompact(g.costUsd)}`
                                    : formatCostCompact(g.costUsd)
                                }
                                title={
                                  g.unpriced > 0
                                    ? `${formatCost(g.costUsd)} — ${t('sessions.costUnknownTip')}`
                                    : formatCost(g.costUsd)
                                }
                                color={g.unpriced > 0 ? 'var(--text-dim)' : 'var(--accent-amber)'}
                              />
                            ),
                          },
                        ]}
                      />
                    </span>
                    {summary && (
                      <span
                        title={summary}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          fontWeight: 'var(--font-medium)',
                          color: 'var(--text-muted)',
                        }}
                      >
                        {summary}
                      </span>
                    )}
                    </div>
                </td>
              </tr>
              {open && g.traces.map((tr) => <TraceRow key={tr.requestId} tr={tr} />)}
            </React.Fragment>
          );
        })}
      </ScrollTable>
      )}
    </div>
  );
};
