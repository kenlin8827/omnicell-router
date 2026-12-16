import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowDownWideNarrow, ArrowUpNarrowWide, ChevronsUpDown, Download, LayoutGrid, ListTree, MessagesSquare, Package, Rows3, Scissors, Users, RefreshCw, Archive, BarChart3, Check, ChevronDown, ChevronRight, Copy, Eye, GitBranch, GitFork, Maximize2, Minimize2, Server, SquareTerminal, User, Waypoints, Wrench, Search, Trash2, X } from 'lucide-react';
import { api, type ProjectItem, type SessionRecord, type TraceRecord, type SessionMessageTree, type SessionHandoffTarget, type SessionHandoffMode, type SessionHandoffResult } from '../lib/api';
import { formatReason, type Translate } from '../lib/reason';
import { formatCost, formatCostCompact, formatSessionId, decodeRate, formatSpeed, fmtDur, fmtLatency, lastActiveParts } from '../lib/format';
import { copyToClipboard } from '../lib/clipboard';
import { startDownload } from '../lib/download-manager';
import { isDesktopShell } from '../lib/download';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { useConfirm } from '../components/ConfirmProvider';
import { Combobox, type ComboboxOption } from '../components/Combobox';
import { Chip } from '../components/Chip';
import { DROPDOWN_PANEL_Z, dropdownSurfaceStyle, dropdownOptionStyle, positionDropdown, type DropdownPosition } from '../components/dropdown';
import { modelOption, sortModelOptions } from '../lib/model-options';
import { Dialog } from '../components/Dialog';
import { Pagination } from '../components/Pagination';
import { ScrollTable, stickyBodyCell, type ScrollTableColumn } from '../components/ScrollTable';
import { Descriptions } from '../components/Descriptions';
import { SessionMessageView } from '../components/SessionMessageView';
import { reconcileProjectSelection } from '../components/ProjectPicker';
import { WorkspacePicker } from '../components/WorkspacePicker';
import { EgressIcon } from '../components/EgressIcon';
import { BrandIcon } from '../components/BrandIcons';

import { FONT_MONO } from '../lib/fonts';
import { credentialDisplayName } from '../lib/credential-name';
const PAGE_SIZES = [10, 20, 25, 50, 100, 200];

/**
 * Placeholder for a figure nothing measured: a BLANK line, not `—`.
 *
 * A dash is a glyph, so it reads as a VALUE — and, next to real numbers, as
 * broken data — where the honest answer is "nothing here". An empty line says
 * exactly that and stops competing with the figures around it. The
 * non-breaking space keeps the line's height, so a row/card with nothing
 * measured keeps the same height as one full of numbers (a table row must
 * never collapse, and a blank cell must not look like a layout accident).
 *
 * Both views use it now. Tooltips are untouched: a tooltip is prose, and
 * `—` inside a title still reads correctly there.
 */
const NO_VALUE = '\u00A0';
/** Remembered row-filter choices. An absent key = that row's own default
 *  (internal hidden, one-shot shown, subagents expanded). A `?q=` deep link
 *  still starts `Hide internal` / `Hide one-shot` OFF so the searched id stays
 *  visible; it never overwrites the remembered value. */
const HIDE_INTERNAL_KEY = 'ocr.sessions.hideInternal';
const HIDE_ONE_SHOT_KEY = 'ocr.sessions.hideOneShot';
const HIDE_SUBAGENTS_KEY = 'ocr.sessions.hideSubagents';
/** Remembered body layout: table rows or one full-width card per session. */
const VIEW_MODE_KEY = 'ocr.sessions.viewMode';

/** Read a remembered filter toggle; `fallback` is the row's default. */
const readFilterPref = (key: string, fallback: boolean): boolean => {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw === '1';
  } catch {
    return fallback;
  }
};
/** Persist an explicit operator toggle (best-effort: an unavailable store just
 *  leaves the choice unremembered). */
const writeFilterPref = (key: string, value: boolean): void => {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    /* storage unavailable — the toggle just won't persist */
  }
};

export type SessionsViewMode = 'list' | 'cards';

/** Read the remembered body layout; anything unknown falls back to the table. */
const readViewModePref = (): SessionsViewMode => {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === 'cards' ? 'cards' : 'list';
  } catch {
    return 'list';
  }
};
/** Persist an explicit layout choice (best-effort, same contract as above). */
const writeViewModePref = (value: SessionsViewMode): void => {
  try {
    localStorage.setItem(VIEW_MODE_KEY, value);
  } catch {
    /* storage unavailable — the choice just won't persist */
  }
};

/** Tier display: show the tier's own name (Lite / Plus / Pro / Ultra), not opaque numbers. */
const TIER_LABEL: Record<SessionRecord['maxTier'], string> = {
  lite: 'sessions.tierNameLite',
  plus: 'sessions.tierNamePlus',
  pro: 'sessions.tierNamePro',
  ultra: 'sessions.tierNameUltra',
};
const TIER_BADGE: Record<SessionRecord['maxTier'], string> = {
  lite: 'badge-success',
  plus: 'badge-info',
  pro: 'badge-warning',
  ultra: 'badge-amber',
};
// Hover tooltip restores the descriptor dropped from the compact badge
// (reuses the tier-policy page's own vocabulary — one source per tier name).
const TIER_FULL_LABEL: Record<SessionRecord['maxTier'], string> = {
  lite: 'tierPolicy.tierLite',
  plus: 'tierPolicy.tierPlus',
  pro: 'tierPolicy.tierPro',
  ultra: 'tierPolicy.tierUltra',
};

/** Handoff modes as menu rows (ADR-0039 §8): the migrate button carries its own
 *  mode dropdown — the mode verb is the button label, the hint explains it in
 *  the menu — instead of a separate segmented control. */
const HANDOFF_MODE_ROWS = [
  { value: 'fork', labelKey: 'sessions.handoffRunFork', hintKey: 'sessions.handoffModeForkHint', icon: GitFork },
  { value: 'compact', labelKey: 'sessions.handoffRunCompact', hintKey: 'sessions.handoffModeCompactHint', icon: Package },
  { value: 'trim', labelKey: 'sessions.handoffRunTrim', hintKey: 'sessions.handoffModeTrimHint', icon: Scissors },
] as const;

/**
 * One labeled stat line inside the merged tokens cell. The fixed-width dim
 * label keeps the number columns vertically aligned across the cell's 2×2
 * grid (In/Out stacked left, Cached/Hit stacked right) and across the Speed
 * column's two rows. `title` carries the exact value when the displayed one is
 * compacted or ellipsized.
 *
 * The row NEVER wraps: a two-line row would grow the whole table row and, in
 * the 2×2 grid, break the left/right pairing. A number too wide for its half
 * ellipsizes instead (the full value stays in the tooltip).
 */
const TokenStatRow: React.FC<{ label: string; value: string; color?: string; title?: string }> = ({ label, value, color, title }) => (
  <div
    style={{
      display: 'flex',
      alignItems: 'baseline',
      gap: 5,
      minWidth: 0,
      lineHeight: 'var(--leading-relaxed)',
      whiteSpace: 'nowrap',
    }}
  >
    {/* The NUMBER never clips; the label yields first. Labels are locale-
        dependent (ja "キャッシュ", es "En caché" are far wider than "Cached"),
        and a degraded label is a lesser loss than a truncated figure — the
        figure is the data. A fixed label track would slice the longer locales
        mid-word instead. */}
    <span
      style={{
        fontSize: 'var(--text-2xs)',
        color: 'var(--text-dim)',
        flexShrink: 1,
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      }}
    >
      {label}
    </span>
    <span
      title={title}
      style={{
        fontFamily: FONT_MONO,
        // One step below the table body: the 2×2 halves and the speed pair
        // live in narrow fixed columns, and text-sm mono pushes the widest
        // honest value (a compacted 4.3M, or "123 tok/s") past its share.
        fontSize: 'var(--text-xs)',
        fontWeight: 'var(--font-regular)',
        color: color ?? 'var(--text-main)',
        flexShrink: 0,
      }}
    >
      {value}
    </span>
  </div>
);

/**
 * Bytes per token used to estimate a prompt's token cost from measured BYTES.
 *
 * The gateway never sees the model's tokenizer, so this is an estimate and the
 * UI says so (`≈`). 3.6 is the ratio measured on the production traffic this
 * note was written from — `docs/design/prefix-overhead.md` states the figure and
 * its derivation; change it there first, then here.
 */
const PREFIX_BYTES_PER_TOKEN = 3.6;

/**
 * Share of a session's prompt that its FIXED prefix consumes before the
 * advisory is worth a row. Below this the prefix is not where the money or the
 * context window goes, and a permanent extra line would cost every row height
 * to say nothing.
 */
const PREFIX_ADVISORY_SHARE = 0.25;

interface FixedPrefixAdvisory {
  /** Estimated share of the session's average prompt, as an integer percent. */
  pct: number;
  /** Average prefix KB per request — the size the operator would act on. */
  kb: number;
}

/**
 * The overhead advisory's arithmetic, or `null` when this row cannot state it.
 *
 * Use only traces with measured prefixes for both sides of the ratio.
 * Older gateways and sessions without measurements have no advisory.
 */
function fixedPrefixAdvisory(s: SessionRecord): FixedPrefixAdvisory | null {
  if (!(s.fixedPrefixTurns > 0 && s.fixedPrefixInputTokens > 0)) return null;
  const share = s.fixedPrefixBytes / PREFIX_BYTES_PER_TOKEN / s.fixedPrefixInputTokens;
  if (share < PREFIX_ADVISORY_SHARE) return null;
  return {
    pct: Math.round(share * 100),
    kb: Math.round(s.fixedPrefixBytes / s.fixedPrefixTurns / 1024),
  };
}

/**
 * Fixed-prefix overhead row for the tokens cell.
 *
 * ADVISORY ONLY, and deliberately a separate row rather than a badge on the hit
 * rate: the gateway relays these bytes unchanged (prompt integrity), so the only
 * honest output is a number plus the CLIENT-side levers — never an action here.
 * Rendered only above {@link PREFIX_ADVISORY_SHARE}, so an ordinary session keeps
 * the 4-row stack the column height was measured against.
 */
const FixedPrefixRow: React.FC<{ s: SessionRecord }> = ({ s }) => {
  const { t } = useI18n();
  const advisory = fixedPrefixAdvisory(s);
  if (!advisory) return null;
  return (
    <TokenStatRow
      label={t('sessions.prefixShare')}
      value={`≈${advisory.pct}%`}
      title={t('sessions.prefixShareTip', { pct: advisory.pct, kb: advisory.kb })}
      color="var(--accent-amber)"
    />
  );
};

/**
 * Absorbed-cache-marker row.
 *
 * ADR-0053 lets the gate DROP a breakpoint the served wire cannot place, because
 * the wire caches that prefix unprefixed anyway. A drop is the one outcome the
 * client never learns about, so it is counted here — otherwise "my cache markers
 * are being honoured" and "my markers are being silently discarded" read the same
 * on this page. Rendered only when a trace actually absorbed one, so a session
 * that never carried a marker keeps the measured cell height.
 */
const AbsorbedCacheRow: React.FC<{ s: SessionRecord }> = ({ s }) => {
  const { t } = useI18n();
  if (!s.absorbedCacheTurns) return null;
  return (
    <TokenStatRow
      label={t('sessions.cacheAbsorbed')}
      value={String(s.absorbedCacheMarkers)}
      title={t('sessions.cacheAbsorbedTip', { count: s.absorbedCacheTurns })}
      color="var(--accent-amber)"
    />
  );
};

/**
 * Degraded tool-result attachment row.
 *
 * ADR-0054 §4 lets a text-only tool-result slot (chat-family wires, Gemini)
 * replace a non-text part with a `[<kind> omitted]` placeholder instead of
 * refusing the request. The pair survives but the attachment never reaches the
 * model, so the count is shown here — otherwise a dropped screenshot would look
 * like the model simply ignored it. Rendered only when a trace degraded one.
 */
const DegradedToolResultRow: React.FC<{ s: SessionRecord }> = ({ s }) => {
  const { t } = useI18n();
  if (!s.degradedToolResultTurns) return null;
  return (
    <TokenStatRow
      label={t('sessions.toolResultDegraded')}
      value={String(s.degradedToolResultParts)}
      title={t('sessions.toolResultDegradedTip', { count: s.degradedToolResultTurns })}
      color="var(--accent-amber)"
    />
  );
};

/**
 * Last-active cell. The clock line is the row's staleness anchor; a row from
 * another day stacks its localized date above the clock so "14:32" on a
 * three-day-old session never reads as today. The extra line costs no height —
 * the tokens cell beside it is a 4-row stack already — and keeps the column
 * narrow (see `lastActiveParts`). `0` / unusable stamps render a BLANK line
 * with no tooltip: the backend's trace-reconstruction fallback (`?? 0`) is
 * "unknown", not a 1970 instant.
 *
 * `inline` puts date and clock on ONE line. The stacked shape exists only
 * because the table column is narrow; in the card HEADER it wrapped the pair
 * onto two lines and knocked the action icons off the row's axis, so the
 * header is the one host that must never stack.
 */
const LastActiveCell: React.FC<{ at: number; inline?: boolean }> = ({ at, inline }) => {
  const parts = lastActiveParts(at);
  if (!parts) return <span>{NO_VALUE}</span>;
  if (inline) {
    return (
      <span title={new Date(at).toLocaleString()} style={{ whiteSpace: 'nowrap' }}>
        {parts.date !== null && (
          <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', marginRight: 5 }}>
            {parts.date}
          </span>
        )}
        <span style={{ fontFamily: FONT_MONO }}>{parts.time}</span>
      </span>
    );
  }
  return (
    <span title={new Date(at).toLocaleString()}>
      {parts.date !== null && (
        <span
          style={{
            display: 'block',
            fontSize: 'var(--text-2xs)',
            color: 'var(--text-dim)',
            whiteSpace: 'nowrap',
          }}
        >
          {parts.date}
        </span>
      )}
      <span style={{ display: 'block', fontFamily: FONT_MONO, whiteSpace: 'nowrap' }}>{parts.time}</span>
    </span>
  );
};

/**
 * One `label value` pair inside a summary series. Labels stay dim and small,
 * figures take the mono weight — the same hierarchy the table rows use, so a
 * series reads as a row of miniature stats rather than a sentence.
 */
const SummaryStat: React.FC<{ label: string; value: string; title?: string; color?: string }> = ({
  label,
  value,
  title,
  color,
}) => (
  <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 4, whiteSpace: 'nowrap' }}>
    <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{label}</span>
    <span
      title={title}
      style={{
        fontFamily: FONT_MONO,
        fontSize: 'var(--text-xs)',
        fontWeight: 'var(--font-regular)',
        color: color ?? 'var(--text-main)',
      }}
    >
      {value}
    </span>
  </span>
);

/** A horizontal run of SummaryStats separated by faint dots. */
const SummarySeries: React.FC<{ items: { key: string; node: React.ReactNode }[] }> = ({ items }) => (
  <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', rowGap: 4 }}>
    {items.map((item, i) => (
      <React.Fragment key={item.key}>
        {i > 0 && <span style={{ color: 'var(--divider)', fontSize: 'var(--text-2xs)' }}>·</span>}
        {item.node}
      </React.Fragment>
    ))}
  </div>
);

/**
 * Compact token display for the fixed-layout table: a 7-digit count (~65px
 * in mono 12px) overflows its half and would ellipsize (table-layout:fixed
 * plus the grid's minmax(0,1fr) halves), so ≥100K collapses to a
 * 38.9K/4.3M-style number; the exact value stays in the row tooltip.
 */
const COMPACT_FMT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const tokenDisplay = (v: number): string => (v >= 100_000 ? COMPACT_FMT.format(v) : v.toLocaleString());

/**
 * Share of the decode window spent in felt pauses that reads as choppy. A
 * tenth means one dead second in every ten of streaming — the point where
 * users describe the stream as "stuck". Display threshold only — it colours
 * the figure, never hides or rewrites it.
 */
const STALL_RATIO_WARN = 0.1;

/**
 * Compact percent for the stall-ratio cell: a BLANK line when no gap was
 * measurable, '0%' for a measured smooth stream, '<1%' so a small but real
 * share is never rounded down into "0%", and whole percents above that.
 */
const fmtStallRatio = (share: number | undefined): string => {
  if (share === undefined) return NO_VALUE;
  if (share <= 0) return '0%';
  if (share < 0.01) return '<1%';
  return `${Math.round(share * 100)}%`;
};

/**
 * Speed sub-line for a card tile: ONLY the parts a trace actually measured.
 *
 * `TTFT P50 — · P95 — · 卡顿率 —` is not information — it draws the ABSENCE of
 * three numbers as if they were there, so an unmeasured session reads as
 * broken data instead of "nothing was measured". Unmeasured parts are dropped;
 * when nothing was measured the sub-line is `undefined` and the tile keeps just
 * its figure (a tile without a sub-line still stretches to the band height).
 */
const speedSubLine = (s: SessionRecord, t: Translate): React.ReactNode | undefined => {
  const parts: React.ReactNode[] = [];
  const hasP50 = s.ttftP50Ms !== undefined;
  const hasP95 = s.ttftP95Ms !== undefined && s.ttftSamples >= 2;
  if (hasP50) {
    parts.push(
      <span
        key="p50"
        title={`${t('sessions.ttftP50Tip')} · ${t('sessions.samples', { n: String(s.ttftSamples) })}`}
      >
        {t('usage.ttft')} P50 {fmtLatency(s.ttftP50Ms!)}
      </span>,
    );
  }
  if (hasP95) {
    parts.push(
      <span key="p95" title={t('sessions.ttftP95Tip')}>
        {/* `P95` rides the `TTFT` prefix P50 established; alone it carries its own. */}
        {hasP50 ? '' : `${t('usage.ttft')} `}P95 {fmtLatency(s.ttftP95Ms!)}
      </span>,
    );
  }
  if (s.stallRatio !== undefined) {
    parts.push(
      <span
        key="stall"
        style={s.stallRatio >= STALL_RATIO_WARN ? { color: 'var(--accent-amber)' } : undefined}
        title={t('sessions.speedStallRatioTip')}
      >
        {t('sessions.speedStallRatio')} {fmtStallRatio(s.stallRatio)}
      </span>,
    );
  }
  if (parts.length === 0) return undefined;
  return parts.map((part, i) => (
    <React.Fragment key={i}>
      {i > 0 && ' · '}
      {part}
    </React.Fragment>
  ));
};

/**
 * Tier badge by entry mode (NOT a cell — it renders as the model column's
 * third stacked line since the standalone tier column merged there):
 * - combo   -> a neutral "Combo" badge (the composition is the decision, the
 *              executed member's tier is not a session ceiling).
 * - explicit-> nothing at all — a lone dash line under model/provider is
 *              empty decoration; the session simply has no tier lock.
 * - auto / mixed -> the tier badge (the ratchet's locked ceiling).
 */
const TierBadge: React.FC<{ s: SessionRecord; flat?: boolean }> = ({ s, flat }) => {
  const { t } = useI18n();
  const effortTip = lastEffortTip(s, t);
  // `flat` drops the stacked-line offset for inline hosts (the card's meta row
  // centers its own items, so a 3px top margin would push the badge off-axis).
  const box: React.CSSProperties = {
    display: 'inline-block',
    marginTop: flat ? 0 : '3px',
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    // In an inline-flex host (the card's meta row) the badge must keep its
    // width and let the long model id take the squeeze — a shrunken tier
    // badge ellipsizes the one word it exists to say. No effect in the
    // table's block cell, where there is no flex context.
    flex: 'none',
  };
  if (s.entryMode === 'combo') {
    return (
      <span
        className="badge badge-info"
        title={t('sessions.entryModeComboHint') + effortTip}
        style={box}
      >
        {t('sessions.entryModeCombo')}
      </span>
    );
  }
  if (s.entryMode === 'explicit') {
    return null;
  }
  return (
    <span
      className={`badge ${TIER_BADGE[s.maxTier]}`}
      title={t(TIER_FULL_LABEL[s.maxTier]) + effortTip}
      style={box}
    >
      {t(TIER_LABEL[s.maxTier])}
    </span>
  );
};

/**
 * Model-ref cell: model id on top (inherits the cell's bold weight), serving
 * provider underneath in dim gray — two stacked, non-wrapping lines, each
 * ellipsized, with the full id / provider in its tooltip. Pure execution
 * semantics: the routing pin never surfaces here. `null` (a row with no trace
 * at all) renders an em dash.
 *
 * The id namespace is MIXED: hand-configured models register bare ids
 * (`deepseek-chat`), catalog/tier-derived ones register `provider/model`
 * (`alibaba/qwen3.8-flash`). The serving provider is authoritative for the
 * second line, and the id's own prefix is stripped from the first line only
 * when it IS that provider — an id that merely contains a slash (a
 * vendor-qualified upstream name under a different provider) renders verbatim
 * so no part of it is lost.
 */
const MODEL_LINE_STYLE: React.CSSProperties = {
  display: 'block',
  fontWeight: 'var(--font-regular)',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
};

const DETAIL_PROTOCOL_WIDTH = 244;

/** Shared compact style for centered cells in the request-detail table. */
const DETAIL_TD_CENTER: React.CSSProperties = {
  padding: '6px 8px',
  textAlign: 'center',
  fontFamily: FONT_MONO,
  fontSize: 'var(--text-xs)',
  whiteSpace: 'nowrap',
};

/** Compact per-request transport map in its own narrow track: `client shape →
 *  the shape actually handed to the provider`. One badge per turn, because the
 *  only fact the row needs is the mapping — two same-looking protocol chips made
 *  the reader compare them to find out whether the gateway converted anything.
 *
 *  The arrow is a MAPPING between the two sides (observation vocabulary is
 *  `client | upstream`, never a vector, ADR-0024): left is the client side, right
 *  is the provider side. `JSON→JSON` = forwarded verbatim, `JSON→SSE` = the
 *  gateway streamed a client that asked for one shot. A missing side (pre-tag
 *  archive, partial record) renders an em dash rather than inventing a shape.
 *
 *  No word labels: `sessions.tokenIn` / `tokenOut` are the token-volume column
 *  labels, and borrowing them made a transport tag read as a token count. Words
 *  live in the tooltip. */
const STREAM_TAG_STYLE: React.CSSProperties = {
  flexShrink: 0,
  background: 'var(--chip-bg)',
  border: '1px solid var(--divider)',
  color: 'var(--text-dim)',
  fontFamily: FONT_MONO,
  fontSize: 'var(--text-2xs)',
  whiteSpace: 'nowrap',
};
/** `inbound surface → outbound protocol` using unambiguous canonical protocol ids
 *  (legacy rows are normalized at the backend read boundary). */
const ProtocolMap: React.FC<{ inbound?: string; outbound?: string; tip: string; wrap?: boolean }> = ({ inbound, outbound, tip, wrap }) => (
  <span
    className="badge"
    title={`${tip}
${inbound ?? '—'} → ${outbound ?? '—'}`}
    style={wrap ? {
      ...STREAM_TAG_STYLE,
      boxSizing: 'border-box',
      maxWidth: '100%',
      whiteSpace: 'normal',
      flexWrap: 'wrap',
      justifyContent: 'center',
      overflowWrap: 'anywhere',
    } : STREAM_TAG_STYLE}
  >
    <span style={wrap ? { minWidth: 0 } : undefined}>
      {inbound ?? NO_VALUE}
      <span style={{ margin: '0 3px', color: 'var(--text-dim)', opacity: 0.7 }}>→</span>
    </span>
    <span style={wrap ? { minWidth: 0 } : undefined}>{outbound ?? NO_VALUE}</span>
  </span>
);

const StreamMap: React.FC<{ client?: boolean; upstream?: boolean; tip: string }> = ({ client, upstream, tip }) => (
  <span className="badge" title={tip} style={STREAM_TAG_STYLE}>
    {client === undefined ? NO_VALUE : client ? 'SSE' : 'JSON'}
    <span style={{ margin: '0 3px', color: 'var(--text-dim)', opacity: 0.7 }}>→</span>
    {upstream === undefined ? NO_VALUE : upstream ? 'SSE' : 'JSON'}
  </span>
);
const ModelRefCell: React.FC<{
  model: string | null;
  provider?: string | null;
  /** Tier badge rendered as the cell's own third line (model / provider /
   *  tier) — the model column owns the tier display since the former
   *  standalone tier column merged into it. `undefined` (explicit entry
   *  mode) renders nothing: no tier, no dash line. */
  tier?: React.ReactNode;
}> = ({ model, provider, tier }) => {
  if (model === null) {
    return <span style={MODEL_LINE_STYLE}>{NO_VALUE}</span>;
  }
  const slash = model.indexOf('/');
  const inlineNs = slash < 0 ? null : model.slice(0, slash);
  const ns = provider && provider.length > 0 ? provider : inlineNs;
  const bare = ns !== null && ns === inlineNs ? model.slice(slash + 1) : model;
  return (
    <>
      <span title={model} style={MODEL_LINE_STYLE}>
        {bare}
      </span>
      {ns !== null && (
        <span
          title={ns}
          style={{
            ...MODEL_LINE_STYLE,
            marginTop: '3px',
            fontSize: 'var(--text-2xs)',
            fontWeight: 'var(--font-medium)',
            color: 'var(--text-dim)',
          }}
        >
          {ns}
        </span>
      )}
      {/* Third line, full-width badge: an inline-right badge squeezed the
          provider name and read as one tangled row; stacked lines keep each
          element legible and match the session-id cell's stacked rhythm.
          Skipped entirely when there is no tier (explicit mode) — a lone
          dash line is empty decoration. */}
      {tier}
    </>
  );
};

/**
 * ONE-string model reference in the canonical `namespace/id` order — the same
 * spelling the request-detail table prints and the same namespace the wire id
 * uses (ADR-0003 `modelRef`). Used where a cell has the width for a single
 * line (the session-detail summary card): the two stacked lines of
 * `ModelRefCell` exist only because the narrow LIST column cannot fit one.
 *
 * Reuses ModelRefCell's rule for the namespace: the serving provider wins, and
 * the id's own prefix is stripped only when it IS that provider — an id that
 * merely contains a slash keeps its full spelling rather than losing a segment.
 */
const modelFullRef = (model: string | null, provider?: string | null): string => {
  if (model === null) return '—';
  const slash = model.indexOf('/');
  const inlineNs = slash < 0 ? null : model.slice(0, slash);
  const ns = provider && provider.length > 0 ? provider : inlineNs;
  if (ns === null) return model;
  return ns === inlineNs ? model : `${ns}/${model}`;
};

/**
 * Shared-provider chip (trail + request-detail fold headers): printed once
 * above rows that omit the `provider/` prefix; the tooltip explains the
 * omission and the rows' own tooltips carry the full refs.
 *
 * `textTransform`/`letterSpacing` are reset explicitly: this chip renders
 * inside uppercase fold headers, and both properties INHERIT — without the
 * reset the prefix is shouted in caps (`DEEPSEEK/`) and letter-spaced like a
 * section label, which is wrong for a literal identifier.
 */
const PROVIDER_CHIP_STYLE: React.CSSProperties = {
  fontFamily: FONT_MONO,
  fontSize: 'var(--text-2xs)',
  fontWeight: 'var(--font-medium)',
  color: 'var(--text-dim)',
  background: 'var(--chip-bg)',
  border: '1px solid var(--card-border)',
  padding: '1px 8px',
  borderRadius: '4px',
  wordBreak: 'break-all',
  textTransform: 'none',
  letterSpacing: 'normal',
};
const ProviderNsChip: React.FC<{ ns: string }> = ({ ns }) => {
  const { t } = useI18n();
  return (
    <span title={t('sessions.switchProviderTip')} style={PROVIDER_CHIP_STYLE}>
      {ns}/
    </span>
  );
};

/**
 * Thinking-level cell for the per-request detail grid: shows the level the
 * gateway actually served. `requested→actual` in amber when the turn was
 * degraded below the ask (the same signal X-OCR-Thinking-Degraded carries);
 * '—' when no explicit level was in play or the trace predates the fields.
 * A gateway-decided ask (ADR-0012: judge decision / experience entry / `@ocr-*`
 * directive / model default) carries the localized `auto·` prefix and a
 * source line in the tooltip — a client ask renders bare. The gateway mark
 * renders as a micro Waypoints icon inline (the text `auto·` mark survives
 * only in text-only contexts, i.e. the tooltip lines built by lastEffortTip).
 */
// Legacy wire values from persisted traces map onto their current
// equivalents ('l2-decision' was renamed to 'judge'); unknown values fall
// through to the default label so a stale disk row can never crash the cell.
const EFFORT_SOURCE_KEY: Record<string, string> = {
  client: 'sessions.thinkSrcClient',
  judge: 'sessions.thinkSrcJudge',
  'l2-decision': 'sessions.thinkSrcJudge',
  entry: 'sessions.thinkSrcEntry',
  directive: 'sessions.thinkSrcDirective',
  // Legacy wire value: pre-directive traces recorded 'escalation'.
  escalation: 'sessions.thinkSrcDirective',
  default: 'sessions.thinkSrcDefault',
};
const effortSourceKey = (src: string): string => EFFORT_SOURCE_KEY[src] ?? 'sessions.thinkSrcDefault';

/**
 * Micro-badge stating which side MINTED a session id (see SessionIdSource,
 * backend/src/session/session-row.ts). The id's shape is not evidence: a client
 * naming it (`x-conversation-id`, embedded metadata.user_id, request.user) is
 * adopted verbatim, so a 36-char UUID in this column is the CLIENT's choice,
 * not a verbose gateway — the gateway's own mint is `sess_` + 16 hex. Icon-only
 * so the id stays the row's subject; the tooltip carries the sentence, and
 * aria-label keeps the word available to screen readers. Rendered IN FRONT of
 * the id: as a prefix it labels the value that follows, and it is not the
 * first thing an ellipsized cell drops.
 *
 * Colour: the CHIP stays neutral for both sides (`--chip-bg` / `--divider`, the
 * same quiet treatment as the internal badge and the client-ref chips) and only
 * the GLYPH is tinted. Provenance is not a status, so it must not paint blocks
 * of accent into the first column — on this gateway the client side is the
 * COMMON case (every WorkBuddy turn names its own id), and an accent block per
 * row would read as a warning and compete with the accent's selection/focus
 * meaning elsewhere. The tinted glyph keeps the one surprising fact ("the
 * client chose this string") noticeable without shouting.
 */
function IdSourceBadge({
  source,
  t,
  style,
}: {
  source: 'gateway' | 'client';
  t: Translate;
  style?: React.CSSProperties;
}) {
  const client = source === 'client';
  // `Server` (two stacked slabs) vs `SquareTerminal` (a framed screen carrying
  // `>_`). The old pair was `Server` vs `Laptop` — at 10px both collapse into "a
  // small box with a line in it", so the two were told apart by COLOUR alone
  // (and the dim gateway one read as disabled).
  //
  // NOT `Terminal`: that icon has no frame at all, it is a bare `>_` — inside a
  // 16px badge it reads as punctuation rather than as a device, which is worse
  // than the pair it replaced. `SquareTerminal` is the same glyph with the
  // screen drawn around it, so the silhouette survives at this size.
  const Icon = client ? SquareTerminal : Server;
  const label = t(client ? 'sessions.idSourceClient' : 'sessions.idSourceGateway');
  return (
    <span
      title={t(client ? 'sessions.idSourceClientTip' : 'sessions.idSourceGatewayTip')}
      role="img"
      aria-label={label}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 16,
        height: 16,
        flex: 'none',
        borderRadius: '4px',
        verticalAlign: 'middle',
        background: 'var(--chip-bg)',
        border: '1px solid var(--divider)',
        color: client ? 'var(--accent)' : 'var(--text-dim)',
        cursor: 'help',
        ...style,
      }}
    >
      <Icon size={12} strokeWidth={2.2} />
    </span>
  );
}

/**
 * Tier-cell tooltip suffix: the LATEST turn's thinking-effort sample, lifted
 * from the session aggregates (`last*Effort*` fields). Effort floats per
 * turn and is never ratcheted (ADR-0012), so the line is explicitly worded
 * "last turn" — it must never read as a session lock next to the tier
 * ceiling. '' when the last trace predates the effort fields. Mirrors
 * EffortCell's rendering rules (gateway mark — icon in the cell, text
 * `auto·` prefix here since tooltips are plain text; degraded `req→act`).
 */
const lastEffortTip = (s: SessionRecord, t: Translate): string => {
  const req = s.lastRequestedEffort;
  const act = s.lastActualEffort;
  if (!req && !act) return '';
  const src = s.lastEffortSource;
  const degraded = s.lastReasoningDegraded === true;
  const gatewayDecided = src !== undefined && src !== 'client';
  const level = degraded && req && act && req !== act ? `${req}→${act}` : act ?? req;
  const marked = `${gatewayDecided ? t('sessions.thinkAutoMark') : ''}${level}`;
  return (
    `\n${t('sessions.thinkLast', { effort: marked })}` +
    (src ? `\n${t('sessions.thinkSource', { source: t(effortSourceKey(src)) })}` : '')
  );
};

const EffortCell: React.FC<{ tr: TraceRecord }> = ({ tr }) => {
  const { t } = useI18n();
  const req = tr.execution.requestedEffort;
  const act = tr.execution.actualEffort;
  const src = tr.execution.effortSource;
  // Tooltip carries only the non-obvious fact — who decided the level.
  // Degradation is self-evident from the amber `req→act` text; no-source
  // turns (client-specified / nothing in play) get no tooltip at all.
  const tip = src ? t('sessions.thinkSource', { source: t(effortSourceKey(src)) }) : '';
  if (!req && !act) {
    return <span data-tip={tip || undefined}>{NO_VALUE}</span>;
  }
  const degraded = tr.execution.reasoningDegraded === true;
  const gatewayDecided = src !== undefined && src !== 'client';
  // Source micro-icon: Waypoints = gateway-decided, User = client-specified;
  // each carries its own themed tooltip. Only shown when a level is in play.
  const sourceIcon = gatewayDecided ? (
    <span data-tip={t('sessions.thinkAutoTip')} style={{ display: 'inline-flex', verticalAlign: '-1px' }}>
      <Waypoints size={10} style={{ marginRight: '2px', color: 'var(--text-dim)' }} />
    </span>
  ) : (
    <span data-tip={t('sessions.thinkClientTip')} style={{ display: 'inline-flex', verticalAlign: '-1px' }}>
      <User size={10} style={{ marginRight: '2px', color: 'var(--text-muted)' }} />
    </span>
  );
  return (
    <span
      data-tip={tip || undefined}
      style={{ color: degraded ? 'var(--accent-amber)' : 'var(--text-muted)' }}
    >
      {sourceIcon}
      {degraded && req && act && req !== act ? `${req}→${act}` : act ?? req}
    </span>
  );
};

/**
 * Per-turn prompt cell for the detail grid: inline summary, or — when the
 * turn carried no user message (tool-result continuation) — a bare dim
 * wrench glyph (the tooltip carries the explanation). Hovering the cell
 * reveals a copy icon; clicking it copies the full summary. `copied`
 * flips the icon to a check for a moment as feedback.
 */
const PromptCell: React.FC<{ text: string }> = ({ text }) => {
  const { t } = useI18n();
  const toast = useToast();
  const [hover, setHover] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const hasText = text.length > 0;
  return (
    <span
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => { setHover(false); setCopied(false); }}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '4px',
        minWidth: 0,
        width: '100%',
        color: hasText ? 'var(--text-muted)' : 'var(--text-dim)',
      }}
    >
      <span
        data-tip={hasText ? text : t('sessions.promptFallbackTip')}
        style={{
          minWidth: 0,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {hasText ? text : <Wrench size={10} style={{ flexShrink: 0 }} />}
      </span>
      {hasText && hover && (
        <span
          style={{ display: 'inline-flex', flexShrink: 0, cursor: 'copy', color: 'var(--text-dim)' }}
          onClick={async (e) => {
            e.stopPropagation();
            const ok = await copyToClipboard(text);
            if (ok) {
              setCopied(true);
              toast.success(t('sessions.copiedPrompt'));
              window.setTimeout(() => setCopied(false), 1500);
            } else {
              toast.error(t('sessions.copyFailed'));
            }
          }}
        >
          {copied ? <Check size={10} /> : <Copy size={10} />}
        </span>
      )}
    </span>
  );
};

type SwitchKind = 'first' | 'ratchet' | 'reset' | 'fallback' | 'switch';
interface SwitchEvent {
  at: number;
  from: string | null;
  to: string;
  kind: SwitchKind;
  detail?: string;
  /** When the reason template carries a `{tier}` slot: the localized text
   *  around it, plus the raw tier id for badge lookup (TIER_BADGE/TIER_LABEL).
   *  The trail row renders pre + tier badge + post; `detail` stays the clean
   *  plain string for the tooltip. `model` (judge decision codes only) joins the
   *  tooltip as a suffix line — never inline. */
  tieredDetail?: { tier: string; pre: string; post: string; model?: string };
}

const SWITCH_BADGE: Record<SwitchKind, string> = {
  first: 'badge-info',
  ratchet: 'badge-warning',
  reset: 'badge-success',
  fallback: 'badge-danger',
  switch: '',
};

const SWITCH_LABEL: Record<SwitchKind, string> = {
  first: 'sessions.switchFirst',
  ratchet: 'sessions.switchRatchet',
  reset: 'sessions.switchReset',
  fallback: 'sessions.switchFallback',
  switch: 'sessions.switchPlain',
};

/** Spine-dot color per switch kind — mirrors the SWITCH_BADGE hues. */
const SWITCH_DOT: Record<SwitchKind, string> = {
  first: 'var(--accent)',
  ratchet: 'var(--accent-amber)',
  reset: 'var(--accent-emerald)',
  fallback: 'var(--accent-rose)',
  switch: 'var(--text-dim)',
};

/**
 * Provider namespace shared by EVERY ref in the list, when all carry the
 * same `provider/` prefix. The modal prints the prefix once as a header
 * chip and keeps rows short (`glm-5.3-flash` instead of repeating a
 * 30-char ref per row); the rows' own tooltips carry the full refs.
 * Mixed or prefix-less models return null and rows fall back to full refs.
 */
const commonProviderOf = (models: ReadonlyArray<string | null | undefined>): string | null => {
  let ns: string | null = null;
  for (const m of models) {
    if (!m) continue;
    const slash = m.indexOf('/');
    const p = slash < 0 ? '' : m.slice(0, slash);
    if (ns === null) ns = p;
    else if (ns !== p) return null;
  }
  return ns ? ns : null;
};

/**
 * Split a tier-bearing reason text around its `{tier}` slot: rebuilds the
 * localized string with a sentinel in the slot, then cuts. The trail row
 * renders pre + tier badge + post, borrowing the sessions-table badge hues
 * (TIER_BADGE/TIER_LABEL) so a tier judgment pops out of the gray detail
 * line. Undefined when the code carries no `tier` param or the sentinel
 * did not survive the rebuild (unknown code -> raw-reason fallback) — the
 * guard is structural, no code allowlist needed.
 *
 * The routing judge's model id never renders inline (it reads like the tier was
 * inferred FROM the model — it is not; the routing judge is a dedicated decision
 * pair): it rides back as `model` for a tooltip suffix line instead.
 */
const TIER_SENTINEL = '\u0000';
const tieredDetailOf = (
  tr: TraceRecord,
  t: Translate
): { tier: string; pre: string; post: string; model?: string } | undefined => {
  const params = tr.routing?.reasonParams;
  const tier = params?.tier;
  if (!params || typeof tier !== 'string') return undefined;
  const withSentinel = formatReason(
    tr.routing?.reasonCode,
    {
      ...params,
      tier: TIER_SENTINEL,
      // Decision confidence as a 0-100 integer for the judge templates — the
      // number is the routing judge's own (self-reported on the converted path,
      // which is exactly what the "uncalibrated" caveat marks). Other
      // {tier} templates have no {confidence} slot and ignore it.
      confidence: Math.round((tr.routing?.confidence ?? 0) * 100),
    },
    tr.routing?.reason,
    t
  );
  const cut = withSentinel.indexOf(TIER_SENTINEL);
  if (cut < 0) return undefined;
  const code = tr.routing?.reasonCode;
  return {
    tier,
    pre: withSentinel.slice(0, cut),
    post: withSentinel.slice(cut + TIER_SENTINEL.length),
    model:
      (code === 'judge.system_one' || code === 'judge.system_one_uncalibrated' ||
        code === 'l2.system_one' || code === 'l2.system_one_uncalibrated') &&
      typeof params.model === 'string'
        ? params.model
        : undefined,
  };
};

/**
 * Derive the model-switch timeline from a session's chronological traces:
 * a switch happens wherever the executed model differs from the previous
 * request. Failure-driven changes (fallback/failover) are tagged separately
 * from ratchet escalations. Reasons are localized when the trace carries a
 * known `reasonCode`; anything older shows the gateway's own wording.
 */
const buildSwitchTimeline = (traces: TraceRecord[], t: Translate): SwitchEvent[] => {
  const events: SwitchEvent[] = [];
  let prev: string | null = null;
  for (const tr of traces) {
    // Helper calls (compaction, titles, Claude Code's blocking guard) attach to
    // the session but carry no turn. Counting their model as a switch turns
    // every helper/main pair into a fabricated conversation model change.
    if (tr.turnIndex === null) continue;
    const model = tr.execution.modelUsed;
    // Merge decision confidence (0-100) into the params so the judge templates'
    // {confidence} slot renders on this path too — the backend reasonParams
    // carry only {model, tier} (+{effort}). Other templates have no
    // {confidence} slot and ignore it, so this is safe for every code.
    const routingDetail = formatReason(
      tr.routing?.reasonCode,
      { ...tr.routing?.reasonParams, confidence: Math.round((tr.routing?.confidence ?? 0) * 100) },
      tr.routing?.reason,
      t
    );
    if (prev === null) {
      events.push({ at: tr.timestamp, from: null, to: model, kind: 'first', detail: routingDetail, tieredDetail: tieredDetailOf(tr, t) });
    } else if (model !== prev) {
      const code = tr.routing?.reasonCode;
      // Structured code is authoritative; sessionRatchetApplied covers rows written before codes existed.
      const reset = code === 'session.ratchet_reset';
      const ratcheted =
        code === 'session.escalated' || code === 'session.ratchet' || tr.routing?.sessionRatchetApplied === true;
      const kind: SwitchKind =
        tr.execution.fallbackOccurred || tr.execution.failoverOccurred
          ? 'fallback'
          : reset
            ? 'reset'
            : ratcheted
              ? 'ratchet'
              : 'switch';
      // Failover narrative only when it tells a story: the pool pushes its
      // first candidate into failoverPath unconditionally (orchestrator
      // failoverAttempts), so a clean turn still carries a single-entry path —
      // preferring it would clobber the real routing reason with the bare
      // model ref.
      const fp = tr.execution.failoverPath;
      const failoverStory =
        tr.execution.failoverOccurred && fp && fp.length > 1 ? fp.join(' → ') : undefined;
      const detail = tr.execution.fallbackReason || failoverStory || routingDetail;
      events.push({
        at: tr.timestamp,
        from: prev,
        to: model,
        kind,
        detail,
        // A badge only matches when the displayed text IS the reason template
        // — a fallbackReason / failover story has no {tier} slot to cut into.
        tieredDetail: detail === routingDetail ? tieredDetailOf(tr, t) : undefined,
      });
    }
    prev = model;
  }
  return events;
};

/**
 * One turn's slice of the request-detail tree: the `turnIndex` parent band and
 * the exchanges (HTTP requests) it drove as children. Children keep their
 * recorded order — the sort toggle only reorders the GROUPS — and the
 * `turnIndex: null` traces (no user prompt, one-shot helper calls, ADR-0024)
 * fold into ONE bucket because they belong to no turn.
 *
 * The trace plane knows no tool names: a child IS the exchange a tool result
 * fed, marked by its blank `userPromptSummary` in the prompt cell. Named tool
 * calls live in the capture archive, one click away.
 */
interface TurnGroup {
  key: string;
  turnIndex: number | null;
  traces: TraceRecord[];
  start: number;
  end: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  unpriced: number;
}

const NO_TURN_KEY = 'turn:none';

/**
 * Numeric band summary of one turn's exchanges: time range, token sums, cost,
 * and the unpriced count. Extracted so the model-filtered tree can re-summarize
 * a SUBSET of a turn without re-deriving the band's identity (key / turnIndex)
 * or losing its prompt, which always comes from the FULL turn.
 */
const summarizeTurn = (
  traces: TraceRecord[]
): Pick<TurnGroup, 'start' | 'end' | 'inputTokens' | 'outputTokens' | 'cachedTokens' | 'costUsd' | 'unpriced'> => {
  let start = traces[0].timestamp;
  let end = traces[0].timestamp + traces[0].execution.latencyMs;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let costUsd = 0;
  let unpriced = 0;
  for (const tr of traces) {
    start = Math.min(start, tr.timestamp);
    end = Math.max(end, tr.timestamp + tr.execution.latencyMs);
    inputTokens += tr.finops.inputTokens;
    outputTokens += tr.finops.outputTokens;
    cachedTokens += tr.finops.cachedTokens;
    if (tr.finops.costUsd !== undefined) costUsd += tr.finops.costUsd;
    else unpriced += 1;
  }
  return { start, end, inputTokens, outputTokens, cachedTokens, costUsd, unpriced };
};

const groupByTurn = (traces: TraceRecord[]): TurnGroup[] => {
  const byKey = new Map<string, { turnIndex: number | null; traces: TraceRecord[] }>();
  for (const tr of traces) {
    const turnIndex = tr.turnIndex ?? null;
    const key = turnIndex === null ? NO_TURN_KEY : `turn:${turnIndex}`;
    let g = byKey.get(key);
    if (!g) {
      g = { turnIndex, traces: [] };
      byKey.set(key, g);
    }
    g.traces.push(tr);
  }
  return (
    [...byKey.entries()]
      .map(([key, g]) => ({ key, turnIndex: g.turnIndex, traces: g.traces, ...summarizeTurn(g.traces) }))
      // Chronological by first exchange: turn indexes are monotonic, and the
      // no-turn bucket sorts by where it actually ran instead of pinning to an
      // arbitrary end. The newest-first toggle reverses this array.
      .sort((a, b) => a.start - b.start)
  );
};

/** One remembered body-layout choice. `list` = the table, `cards` = one
 *  full-width panel per session. */
type SessionCardRow = { session: SessionRecord; depth: number; childCount: number };

/**
 * One KPI tile on a card: label, ONE big figure, and at most one dim sub-line
 * of supporting detail. The card's job is hierarchy — a reader must see cost,
 * volume and speed in one glance, so each tile carries a single headline
 * number and everything else is demoted to the sub-line (full detail in the
 * tooltip, which is why the sub-line may ellipsize).
 *
 * A tile with no sub-line still stretches to the row height (grid stretch),
 * so the tiles stay one aligned band instead of a ragged staircase.
 */
const CardTile: React.FC<{
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  title?: string;
  color?: string;
  subColor?: string;
}> = ({ label, value, sub, title, color, subColor }) => (
  <div className="session-card-tile" title={title}>
    <span className="session-card-label">{label}</span>
    <span className="session-card-tile-value" style={color ? { color } : undefined}>
      {value}
    </span>
    {sub !== undefined && (
      <span className="session-card-tile-sub" style={subColor ? { color: subColor } : undefined}>
        {sub}
      </span>
    )}
  </div>
);

/** Dim label prefixing one fact on the card's meta row ("应用", "当前模型"). */
const CardMetaLabel: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <span className="session-card-label">{children}</span>
);

/**
 * Single-line model reference for the card's meta row: the served model id at
 * regular weight (colour carries it, not boldness — see the span below), the
 * serving provider dim behind it, then the tier badge. {@link ModelRefCell}'s
 * stacked shape exists only because the narrow LIST column cannot fit one
 * line — a full-width card can.
 *
 * Namespace rule is ModelRefCell's: the serving provider wins, and the id's own
 * prefix is stripped only when it IS that provider, so an id that merely
 * contains a slash keeps its full spelling. The tooltip carries the canonical
 * `namespace/id` reference.
 */
const ModelRefInline: React.FC<{
  model: string | null;
  provider?: string | null;
  tier?: React.ReactNode;
}> = ({ model, provider, tier }) => {
  if (model === null) {
    return <span>{NO_VALUE}</span>;
  }
  const slash = model.indexOf('/');
  const inlineNs = slash < 0 ? null : model.slice(0, slash);
  const ns = provider && provider.length > 0 ? provider : inlineNs;
  const bare = ns !== null && ns === inlineNs ? model.slice(slash + 1) : model;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
      <span
        title={modelFullRef(model, provider)}
        style={{
          // Regular weight: this id sits in a meta row and should not compete
          // with the prompt or other primary card information.
          fontWeight: 'var(--font-regular)',
          color: 'var(--text-main)',
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {bare}
      </span>
      {ns !== null && (
        <span
          title={ns}
          style={{
            fontSize: 'var(--text-2xs)',
            color: 'var(--text-dim)',
            whiteSpace: 'nowrap',
            flex: 'none',
          }}
        >
          {ns}
        </span>
      )}
      {tier}
    </span>
  );
};

/** One action icon, shared chrome with the table's action cell (dim, hover
 *  accent; `rose` for the destructive one). */
const CardAction: React.FC<{ tip: string; rose?: boolean; onClick: () => void; children: React.ReactNode }> = ({
  tip,
  rose,
  onClick,
  children,
}) => (
  <span
    role="button"
    aria-label={tip}
    title={tip}
    onClick={onClick}
    style={{
      color: 'var(--text-dim)',
      display: 'inline-flex',
      alignItems: 'center',
      cursor: 'pointer',
    }}
    onMouseEnter={e => (e.currentTarget.style.color = rose ? 'var(--accent-rose)' : 'var(--accent)')}
    onMouseLeave={e => (e.currentTarget.style.color = 'var(--text-dim)')}
  >
    {children}
  </span>
);

/**
 * Card view: one full-width panel per session — the SAME rows the table
 * renders (`listRows`), the SAME handlers, laid out as sections instead of 13
 * squeezed columns. Every fact the table shows is here: identity (id pair,
 * refs, first prompt), apps, model + tier + credential, switch / turn /
 * request counts, the token and speed stacks, cost and last-active, plus the
 * five actions. Width is the one thing the table never had, so long values
 * (ids, model refs, the first prompt) read unclipped here.
 */
const SessionCardList: React.FC<{
  rows: SessionCardRow[];
  collapsedBranches: Set<string>;
  onToggleBranch: (id: string) => void;
  captureOn: boolean;
  empty: string;
  onViewDetail: (s: SessionRecord) => void;
  onViewSwitches: (s: SessionRecord) => void;
  onViewUsage: (s: SessionRecord) => void;
  onJumpCapture: (s: SessionRecord) => void;
  onOpenMessages: (s: SessionRecord) => void;
  onDelete: (s: SessionRecord) => void;
}> = ({
  rows,
  collapsedBranches,
  onToggleBranch,
  captureOn,
  empty,
  onViewDetail,
  onViewSwitches,
  onViewUsage,
  onJumpCapture,
  onOpenMessages,
  onDelete,
}) => {
  const { t } = useI18n();
  const toast = useToast();
  if (rows.length === 0) {
    return (
      <div className="session-card-list">
        <div
          className="session-card-scroll scroll-table-viewport"
          style={{ padding: '24px 14px', color: 'var(--text-dim)', textAlign: 'center' }}
        >
          {empty}
        </div>
      </div>
    );
  }
  return (
    // Same shape as the table view: ScrollTable puts a framed box around its
    // body and the box owns the scrolling. Here the frame is
    // `.session-card-list` and `.session-card-scroll` is its body — so the
    // scrollbar sits INSIDE the page card, and the filter strip above and the
    // pager below stay put instead of scrolling away with the rows.
    <div className="session-card-list">
      <div className="session-card-scroll scroll-table-viewport">
      {rows.map(({ session: s, depth, childCount }) => (
        <div
          key={s.id}
          className="session-card"
          // Branch indent mirrors the table's first column: a child session
          // reads as a child here too, without the chevron carrying it alone.
          style={{ marginLeft: depth ? depth * 16 : 0 }}
        >
          {/* Header: identity left, actions right — the actions stay reachable
              without a horizontal scan, mirroring the sticky table column. */}
          <div className="session-card-header" style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {childCount > 0 ? (
              <button
                type="button"
                aria-expanded={!collapsedBranches.has(s.id)}
                title={t(
                  collapsedBranches.has(s.id)
                    ? 'sessions.branchExpand'
                    : 'sessions.branchCollapse'
                )}
                onClick={() => onToggleBranch(s.id)}
                style={{
                  display: 'inline-flex',
                  flex: 'none',
                  alignItems: 'center',
                  padding: 0,
                  border: 'none',
                  background: 'none',
                  color: 'var(--text-dim)',
                  cursor: 'pointer',
                }}
              >
                {collapsedBranches.has(s.id) ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
              </button>
            ) : depth > 0 ? (
              <GitBranch size={11} style={{ flex: 'none', color: 'var(--text-dim)' }} />
            ) : null}
            {s.idSource && <IdSourceBadge source={s.idSource} t={t} />}
            <span
              title={s.id}
              onClick={async () => {
                const ok = await copyToClipboard(s.id);
                if (ok) toast.success(t('sessions.copiedSessionId'));
                else toast.error(t('sessions.copyFailed'));
              }}
              style={{
                fontFamily: FONT_MONO,
                color: 'var(--text-main)',
                cursor: 'copy',
                flex: '1 1 auto',
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {s.id}
            </span>
            {s.internal && (
              <span
                title={t('sessions.internalBadgeTip')}
                style={{
                  display: 'inline-block',
                  flex: 'none',
                  fontFamily: 'inherit',
                  fontSize: 'var(--text-2xs)',
                  lineHeight: 'var(--leading-14)',
                  padding: '1px 6px',
                  borderRadius: '4px',
                  background: 'var(--chip-bg)',
                  border: '1px solid var(--divider)',
                  color: 'var(--text-dim)',
                }}
              >
                {t('sessions.internalBadge')}
              </span>
            )}
            <span style={{ flex: '1 1 auto' }} />
            {/* Recency belongs to the HEADER (which session, how fresh), not
                to the metric band — it is context, not a measurement. `inline`
                keeps date + clock on ONE line: the stacked shape is a narrow
                COLUMN's compromise, and in this row it wrapped the pair and
                knocked the action icons off the axis. */}
            <span
              className="session-card-recency"
              title={new Date(s.lastActiveAt).toLocaleString()}
              style={{
                display: 'inline-flex',
                alignItems: 'baseline',
                gap: 6,
                marginRight: 4,
                flex: 'none',
                whiteSpace: 'nowrap',
              }}
            >
              <span className="session-card-label session-card-recency-label">
                {t('sessions.thActive')}
              </span>
              <span
                style={{
                  fontFamily: FONT_MONO,
                  fontSize: 'var(--text-xs)',
                  fontWeight: 'var(--font-medium)',
                  color: 'var(--text-muted)',
                }}
              >
                <LastActiveCell at={s.lastActiveAt} inline />
              </span>
            </span>
            <span style={{ display: 'flex', alignItems: 'center', flex: 'none', gap: '12px', marginLeft: 8 }}>
              <CardAction tip={t('sessions.viewDetail')} onClick={() => onViewDetail(s)}>
                <Eye size={13} />
              </CardAction>
              <CardAction tip={t('sessions.viewUsage')} onClick={() => onViewUsage(s)}>
                <BarChart3 size={13} />
              </CardAction>
              <CardAction tip={t('sessions.deleteSession')} rose onClick={() => onDelete(s)}>
                <Trash2 size={13} />
              </CardAction>
              {captureOn && (
                <CardAction tip={t('sessions.jumpToCapture')} onClick={() => onJumpCapture(s)}>
                  <Archive size={13} />
                </CardAction>
              )}
              <CardAction tip={t('sessions.openMessages')} onClick={() => onOpenMessages(s)}>
                <MessagesSquare size={13} />
              </CardAction>
            </span>
          </div>
          {/* The id pair: parent-session chip (subagent branch) + the client-
              minted ref chips, same chrome and click-copy as the table. */}
          {(s.parentSessionId || (s.clientRefs && s.clientRefs.length > 0)) && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', minWidth: 0 }}>
              {s.parentSessionId && (
                <span
                  title={t('sessions.subagentChipTip', {
                    agent: s.agentId ?? '—',
                    parent: s.parentSessionId,
                  })}
                  style={{
                    display: 'inline-block',
                    maxWidth: '100%',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    padding: '1px 6px',
                    borderRadius: '4px',
                    background: 'var(--chip-bg)',
                    border: '1px solid var(--divider)',
                    color: 'var(--text-dim)',
                    fontFamily: FONT_MONO,
                    fontSize: 'var(--text-3xs)',
                    lineHeight: 'var(--leading-14)',
                    cursor: 'copy',
                  }}
                  onClick={async () => {
                    const ok = await copyToClipboard(s.parentSessionId!);
                    if (ok) toast.success(t('sessions.copiedSessionId'));
                    else toast.error(t('sessions.copyFailed'));
                  }}
                >
                  {t('sessions.subagentChip', { id: formatSessionId(s.parentSessionId) })}
                </span>
              )}
              {s.clientRefs?.map(ref => (
                <span
                  key={`${ref.kind}:${ref.id}`}
                  title={t('sessions.clientRefTooltip', { kind: ref.kind, id: ref.id })}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                    minWidth: 0,
                    maxWidth: '100%',
                    padding: '1px 6px',
                    borderRadius: '4px',
                    background: 'var(--chip-bg)',
                    border: '1px solid var(--divider)',
                    lineHeight: 'var(--leading-14)',
                    verticalAlign: 'middle',
                    cursor: 'copy',
                  }}
                  onClick={async () => {
                    const ok = await copyToClipboard(ref.id);
                    if (ok) toast.success(t('sessions.copiedClientRef'));
                    else toast.error(t('sessions.copyFailed'));
                  }}
                >
                  <span
                    style={{
                      flex: 'none',
                      fontSize: 'var(--text-3xs)',
                      letterSpacing: '0.08em',
                      textTransform: 'uppercase',
                      color: 'var(--text-dim)',
                    }}
                  >
                    {ref.kind}
                  </span>
                  <span
                    style={{
                      fontFamily: FONT_MONO,
                      fontSize: 'var(--text-2xs)',
                      color: 'var(--text-dim)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {ref.id.length > 15 ? `${ref.id.slice(0, 15).replace(/-$/, '')}…` : ref.id}
                  </span>
                </span>
              ))}
            </div>
          )}
          {/* Meta row: identity facts as ONE wrapping line — apps, the model
              that served the last turn (with its tier and bound credential)
              and the switch count. Inline instead of stacked columns: three
              stretched columns left the right half of every card empty. */}
          <div className="session-card-meta">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <CardMetaLabel>{t('sessions.thApps')}</CardMetaLabel>
              {(s.apiKeys && s.apiKeys.length > 0) || (s.clientFamilies && s.clientFamilies.length > 0) ? (
                <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '4px', minWidth: 0 }}>
                  {s.apiKeys?.map(k => (
                    <span
                      key={k.id}
                      title={t('captures.apiKeyTooltip', { name: k.name, id: k.id })}
                      style={{
                        fontSize: 'var(--text-2xs)',
                        lineHeight: 'var(--leading-14)',
                        padding: '1px 4px',
                        borderRadius: '4px',
                        background: 'color-mix(in srgb, var(--accent-emerald) 10%, transparent)',
                        border: '1px solid color-mix(in srgb, var(--accent-emerald) 25%, transparent)',
                        color: 'var(--accent-emerald)',
                        maxWidth: '150px',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {k.name}
                    </span>
                  ))}
                  {s.clientFamilies?.map(f => (
                    <span
                      key={f.id}
                      title={t('sessions.clientTip', { id: f.fingerprints.join(' · ') })}
                      style={{
                        fontSize: 'var(--text-2xs)',
                        lineHeight: 'var(--leading-14)',
                        padding: '1px 4px',
                        borderRadius: '4px',
                        background: 'color-mix(in srgb, var(--accent-violet) 10%, transparent)',
                        border: '1px solid color-mix(in srgb, var(--accent-violet) 25%, transparent)',
                        color: 'var(--accent-violet)',
                        maxWidth: '150px',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {f.id === 'unknown' ? t('sessions.clientOther') : f.label}
                    </span>
                  ))}
                </span>
              ) : (
                <span>{NO_VALUE}</span>
              )}
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <CardMetaLabel>{t('sessions.thCurrent')}</CardMetaLabel>
              <ModelRefInline
                model={s.currentModel}
                provider={s.currentProvider}
                tier={<TierBadge s={s} flat />}
              />
              {/* Credential affinity — same display rule as the table cell. */}
              {s.boundKeyHashPrefix && (
                <span
                  title={t('sessions.boundCredentialTip', {
                    prefix: s.boundKeyHashPrefix,
                    time: s.boundAt ? new Date(s.boundAt).toLocaleString() : '—',
                  })}
                  style={{
                    fontSize: 'var(--text-2xs)',
                    fontFamily:
                      s.boundCredentialLabel || s.boundCredentialMachineLogin ? undefined : FONT_MONO,
                    lineHeight: 'var(--leading-14)',
                    padding: '1px 6px',
                    borderRadius: '4px',
                    background: 'var(--chip-bg)',
                    color: 'var(--text-dim)',
                    fontWeight: 'var(--font-medium)',
                    maxWidth: '180px',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {credentialDisplayName(
                    {
                      label: s.boundCredentialLabel,
                      machineLogin: s.boundCredentialMachineLogin,
                    },
                    { unnamed: `#${s.boundKeyHashPrefix}`, machineLogin: t('op.credentialMachineLogin') },
                  )}
                </span>
              )}
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <CardMetaLabel>{t('sessions.thSwitches')}</CardMetaLabel>
              <span
                role="button"
                title={`${t('sessions.switchTitle')} · ${t('sessions.switchHint')}`}
                onClick={() => onViewSwitches(s)}
                style={{
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  fontFamily: FONT_MONO,
                  fontWeight: 'var(--font-regular)',
                  color: s.switchCount > 0 ? 'var(--accent)' : 'var(--text-dim)',
                }}
                onMouseEnter={e => (e.currentTarget.style.textDecoration = 'underline')}
                onMouseLeave={e => (e.currentTarget.style.textDecoration = 'none')}
              >
                <GitBranch size={12} />
                ×{s.switchCount}
              </span>
            </span>
          </div>
          {/* First user prompt — full text in the tooltip, click copies. It sits
              after the identity facts so the model/application context is read
              before the conversation title. */}
          {s.firstUserMessage && (
            <div
              className="session-card-prompt"
              title={s.firstUserMessage}
              onClick={async () => {
                const ok = await copyToClipboard(s.firstUserMessage!);
                if (ok) toast.success(t('sessions.copiedPrompt'));
                else toast.error(t('sessions.copyFailed'));
              }}
            >
              {s.firstUserMessage}
            </div>
          )}
          {/* KPI band: FOUR headline figures, one per column, each with at most
              one dim sub-line. A flat strip of twelve equal-weight stats has
              no hierarchy at all — nothing tells the eye where to land — so
              cost / volume / scale / speed are promoted to the headline and
              their components are demoted to the sub-line (full detail in the
              tooltip). Every advisory rides the sub-line of the figure it
              explains — there is no footnote row below the band, because a row
              only some cards have (and that one item leaves ~95% blank) reads
              as a stray element rather than as information. */}
          <div className="session-card-tiles">
            <CardTile
              label={t('sessions.thCost')}
              value={
                s.unpricedTurns > 0
                  ? `≥ ${formatCostCompact(s.costUsd)}`
                  : formatCostCompact(s.costUsd)
              }
              title={
                s.unpricedTurns > 0
                  ? `${formatCost(s.costUsd)} — ${t('sessions.costUnknownTip')}`
                  : formatCost(s.costUsd)
              }
              color={s.unpricedTurns > 0 ? 'var(--text-dim)' : 'var(--accent-amber)'}
              sub={
                s.unpricedTurns > 0 || fixedPrefixAdvisory(s) ? (
                  <>
                    {s.unpricedTurns > 0 && t('sessions.modelUnpriced', { n: s.unpricedTurns })}
                    {fixedPrefixAdvisory(s) && (
                      <span
                        style={{ color: 'var(--accent-amber)' }}
                        title={t('sessions.prefixShareTip', {
                          pct: fixedPrefixAdvisory(s)!.pct,
                          kb: fixedPrefixAdvisory(s)!.kb,
                        })}
                      >
                        {s.unpricedTurns > 0 && ' · '}
                        {t('sessions.prefixShare')} {fixedPrefixAdvisory(s)!.pct}%
                      </span>
                    )}
                  </>
                ) : t('sessions.costPriced')
              }
              subColor={s.unpricedTurns > 0 || fixedPrefixAdvisory(s) ? 'var(--accent-amber)' : undefined}
            />
            <CardTile
              label={t('sessions.thTokensTotal')}
              value={tokenDisplay(s.inputTokens + s.outputTokens)}
              title={t('sessions.tokensTotalTip')}
              sub={
                <>
                  {t('sessions.tokenIn')} {tokenDisplay(s.inputTokens)} · {t('sessions.tokenOut')}{' '}
                  {tokenDisplay(s.outputTokens)}
                  {s.cachedTokens > 0 && (
                    <>
                      {' · '}
                      {t('sessions.tokenCached')} {tokenDisplay(s.cachedTokens)}
                      {/* Hit rate is a ratio OF these tokens, so it belongs
                          beside them; the tooltip carries the precise value. */}
                      {' · '}
                      <span
                        title={t('sessions.cacheHitRate', {
                          pct: ((s.cachedTokens / s.inputTokens) * 100).toFixed(1),
                        })}
                      >
                        {t('sessions.tokenHit')}{' '}
                        {Math.round((s.cachedTokens / s.inputTokens) * 100)}%
                      </span>
                    </>
                  )}
                  {/* Absorbed cache markers explain the cache figures above:
                      the gateway dropped breakpoints this line caches anyway. */}
                  {s.absorbedCacheTurns > 0 && (
                    <span
                      style={{ color: 'var(--accent-amber)' }}
                      title={t('sessions.cacheAbsorbedTip', { count: s.absorbedCacheTurns })}
                    >
                      {' · '}
                      {t('sessions.cacheAbsorbed')} {s.absorbedCacheMarkers}
                    </span>
                  )}
                  {s.degradedToolResultTurns > 0 && (
                    <span
                      style={{ color: 'var(--accent-amber)' }}
                      title={t('sessions.toolResultDegradedTip', { count: s.degradedToolResultTurns })}
                    >
                      {' · '}
                      {t('sessions.toolResultDegraded')} {s.degradedToolResultParts}
                    </span>
                  )}
                </>
              }
            />
            <CardTile
              label={t('sessions.thTurns')}
              value={s.turnCount}
              title={t('sessions.thTurnsTip')}
              sub={`${t('sessions.thRequests')} ${s.traceCount.toLocaleString()}`}
            />
            <CardTile
              label={`${t('sessions.speedOutput')} ${t('usage.thToks')}`}
              value={
                s.genOutputTokens > 0 && s.genMsSum > 0
                  ? formatSpeed(decodeRate(s.genOutputTokens, s.genMsSum))
                  : NO_VALUE
              }
              title={
                s.genOutputTokens > 0 && s.genMsSum > 0
                  ? `${formatSpeed(decodeRate(s.genOutputTokens, s.genMsSum))} ${t('usage.thToks')} · ${t('sessions.speedOutputTip')}`
                  : t('sessions.speedOutputTip')
              }
              sub={speedSubLine(s, t)}
            />
          </div>
        </div>
      ))}
      </div>
    </div>
  );
};

export const SessionsPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const navigate = useNavigate();
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [loading, setLoading] = useState(false);
  // Capture-jump column only renders when the archive feature is on —
  // asked once at mount; toggling capture mid-session just needs a refresh.
  const [captureOn, setCaptureOn] = useState(false);
  // Switch-timeline modal: null = closed; events + raw request rows filled
  // once traces arrive (the detail list renders every turn, not only switches).
  // Fold states are decided ONCE by the entry-point intent — switch badge
  // opens trail + collapses the request detail, the Detail button is the
  // reverse — and both headers stay user-toggleable afterwards.
  const [timeline, setTimeline] = useState<{
    session: SessionRecord;
    events: SwitchEvent[];
    traces: TraceRecord[];
    detailOpen: boolean;
    trailOpen: boolean;
    summaryOpen: boolean;
  } | null>(null);
  // Message-level conversation view (ADR-0039): the snapshot plane's derived
  // message tree, fetched on demand. null = no transcript (plane off / old
  // session), and the message section simply does not render.
  const [messageTree, setMessageTree] = useState<SessionMessageTree | null>(null);
  /**
   * The message/transcript dialog is its OWN surface (`messagesFor`), not a card
   * buried inside the session-detail dialog: the two answer different questions
   * (what was SAID vs. what each REQUEST cost), and stacking them produced a
   * scroller inside a scroller with the transcript pushed below two expanded
   * cards. `messagesLoading` distinguishes "fetching" from "this session has no
   * snapshot" (the plane is opt-in, so 404 is normal and must not look broken).
   */
  const [messagesFor, setMessagesFor] = useState<SessionRecord | null>(null);
  const [messagesLoading, setMessagesLoading] = useState(false);
  /** Non-404 load failure for the transcript dialog (404 = genuinely no transcript). */
  const [messagesError, setMessagesError] = useState<string | null>(null);
  // Handoff panel state (ADR-0039): target + working dir are operator choices
  // (the gateway cannot see the client's cwd), so they live in the dialog.
  const [handoffTarget, setHandoffTarget] = useState<SessionHandoffTarget>('pi');
  /**
   * Migration mode (ADR-0039 §8): `fork` copies every part verbatim;
   * `compact` has a picked model summarize the conversation agent-style (the
   * summary replaces it in the target); `trim` mechanically strips bulk with
   * no model calls. The mode applies to BOTH the migration and the header's
   * JSONL export, so the downloaded file matches what would be written.
   */
  const [handoffMode, setHandoffMode] = useState<SessionHandoffMode>('fork');
  /**
   * `compact` mode only: the summarizer model last picked in the action-time
   * menu. Never shipped as a default — the menu opens on the migrate/export
   * click and pre-checks this value, so every run passes through an explicit
   * pick (the cost decision) before any model call is made.
   */
  const [handoffModel, setHandoffModel] = useState('');
  const [handoffModelOptions, setHandoffModelOptions] = useState<ComboboxOption[]>([]);
  /**
   * Working directory for the new client session, chosen as PROJECT + WORKSPACE
   * instead of typed by hand — the projects page already owns "which directories
   * does this operator work in", and a free-text path is how a session silently
   * lands under the wrong project (pi and omp bucket sessions by exactly this
   * directory). The workspace axis is the project's main space (its own path) or
   * a linked git worktree, derived live; `handoffWorkspacePath` empty = main
   * space. The migrate button stays disabled until a project resolves a path.
   */
  const [handoffProjectId, setHandoffProjectId] = useState('');
  const [handoffWorkspacePath, setHandoffWorkspacePath] = useState('');
  const [handoffProjects, setHandoffProjects] = useState<ProjectItem[]>([]);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [handoffResult, setHandoffResult] = useState<SessionHandoffResult | null>(null);
  const handoffDir = useMemo(
    () => handoffWorkspacePath || (handoffProjects.find((p) => p.id === handoffProjectId)?.path ?? ''),
    [handoffWorkspacePath, handoffProjects, handoffProjectId]
  );
  // Summarizer menu (ADR-0039 §8): compact's model pick happens AT ACTION
  // TIME — clicking the migrate button or the header export opens a model
  // list anchored to that control, and picking a model starts the action with
  // it immediately. The footer carries no standing picker (it read as abrupt
  // and ate the row's width); the pick itself is the run's explicit cost
  // confirmation, so no hidden default ever runs.
  const [summarizerFor, setSummarizerFor] = useState<'migrate' | 'export' | null>(null);
  const [summarizerPos, setSummarizerPos] = useState<DropdownPosition | null>(null);
  const [summarizerFilter, setSummarizerFilter] = useState('');
  const [summarizerHover, setSummarizerHover] = useState<number | null>(null);
  const summarizerAnchorRef = useRef<HTMLButtonElement | null>(null);
  const summarizerPanelRef = useRef<HTMLDivElement>(null);
  const summarizerInputRef = useRef<HTMLInputElement>(null);
  const migrateBtnRef = useRef<HTMLButtonElement>(null);
  const exportBtnRef = useRef<HTMLButtonElement>(null);
  const closeSummarizer = useCallback(() => {
    setSummarizerFor(null);
    setSummarizerPos(null);
    setSummarizerFilter('');
    setSummarizerHover(null);
    summarizerAnchorRef.current = null;
  }, []);
  const openSummarizer = (purpose: 'migrate' | 'export', anchor: HTMLButtonElement | null) => {
    summarizerAnchorRef.current = anchor;
    setSummarizerPos(anchor ? positionDropdown(anchor, 320, 360) : null);
    setSummarizerFilter('');
    setSummarizerHover(null);
    setSummarizerFor(purpose);
  };
  useEffect(() => {
    if (!summarizerFor) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      closeSummarizer();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [summarizerFor, closeSummarizer]);
  useEffect(() => {
    if (!summarizerFor) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (summarizerPanelRef.current?.contains(target) || summarizerAnchorRef.current?.contains(target)) return;
      closeSummarizer();
    };
    const onReflow = () => {
      setSummarizerPos(summarizerAnchorRef.current ? positionDropdown(summarizerAnchorRef.current, 320, 360) : null);
    };
    window.addEventListener('scroll', onReflow, true);
    window.addEventListener('resize', onReflow);
    document.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('scroll', onReflow, true);
      window.removeEventListener('resize', onReflow);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [summarizerFor, closeSummarizer]);
  useEffect(() => {
    if (summarizerFor) summarizerInputRef.current?.focus();
  }, [summarizerFor]);
  const summarizerOptions = useMemo(() => {
    const q = summarizerFilter.trim().toLowerCase();
    if (!q) return handoffModelOptions;
    return handoffModelOptions.filter((o) =>
      `${o.label} ${o.sublabel ?? ''} ${o.value}`.toLowerCase().includes(q)
    );
  }, [handoffModelOptions, summarizerFilter]);
  /** Run the migration. `modelOverride` is the just-picked summarizer — the
   *  state update has not landed yet when the pick handler fires. */
  const runMigration = async (modelOverride?: string) => {
    if (!messagesFor) return;
    const model = modelOverride ?? handoffModel;
    setHandoffBusy(true);
    setHandoffResult(null);
    try {
      const result = await api.migrateSession(messagesFor.id, {
        target: handoffTarget,
        workingDir: handoffDir,
        mode: handoffMode,
        ...(handoffMode === 'compact' ? { model } : {}),
      });
      setHandoffResult(result);
      toast.success(
        t('sessions.handoffDone', { target: handoffTarget, n: String(result.messages) })
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setHandoffBusy(false);
    }
  };
  /** Download the session JSONL. Same override contract as `runMigration`. */
  const runExport = async (modelOverride?: string) => {
    if (!messagesFor) return;
    const model = modelOverride ?? handoffModel;
    const result = await startDownload({
      url: api.sessionJsonlExportUrl(
        messagesFor.id,
        handoffTarget === 'omp' ? 'omp' : 'pi',
        handoffDir,
        handoffMode,
        handoffMode === 'compact' ? model : undefined
      ),
      fallbackName: `${messagesFor.id}.jsonl`,
    });
    if (result.ok) {
      // The desktop shell shows the saved path in the Download Center; only a
      // plain browser needs the toast.
      if (!isDesktopShell()) toast.success(t('sessions.handoffExported'));
    } else if (!result.canceled) {
      toast.error(result.error ?? t('common.failed'));
    }
  };
  /** A summarizer pick IS the run: close the menu, remember the pick, act. */
  const pickSummarizer = (model: string) => {
    const purpose = summarizerFor;
    setHandoffModel(model);
    closeSummarizer();
    if (purpose === 'migrate') void runMigration(model);
    else if (purpose === 'export') void runExport(model);
  };
  // Mode dropdown (the migrate button's chevron): a portal panel anchored to
  // the chevron, dismissed on Escape / outside pointerdown and re-anchored on
  // scroll/resize — the console's one dropdown-panel contract (dropdown.ts,
  // same rules the tier quick-add popover applies).
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [modeMenuPos, setModeMenuPos] = useState<DropdownPosition | null>(null);
  const [modeMenuHover, setModeMenuHover] = useState<SessionHandoffMode | null>(null);
  const modeMenuBtnRef = useRef<HTMLButtonElement>(null);
  const modeMenuRef = useRef<HTMLDivElement>(null);
  const placeModeMenu = useCallback(() => {
    setModeMenuPos(modeMenuBtnRef.current ? positionDropdown(modeMenuBtnRef.current, 320, 300) : null);
  }, []);
  const closeModeMenu = useCallback(() => {
    setModeMenuOpen(false);
    setModeMenuPos(null);
    setModeMenuHover(null);
  }, []);
  // Escape belongs to the panel while it is open — the shared Dialog's own
  // window listener would otherwise close the whole transcript dialog.
  useEffect(() => {
    if (!modeMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      closeModeMenu();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [modeMenuOpen, closeModeMenu]);
  useEffect(() => {
    if (!modeMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (modeMenuRef.current?.contains(target) || modeMenuBtnRef.current?.contains(target)) return;
      closeModeMenu();
    };
    const onReflow = () => placeModeMenu();
    window.addEventListener('scroll', onReflow, true);
    window.addEventListener('resize', onReflow);
    document.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('scroll', onReflow, true);
      window.removeEventListener('resize', onReflow);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [modeMenuOpen, placeModeMenu, closeModeMenu]);
  // The selected mode drives the migrate button's own label/icon, and the same
  // state feeds the header's JSONL export — one choice, both actions.
  const handoffModeRow = HANDOFF_MODE_ROWS.find((r) => r.value === handoffMode) ?? HANDOFF_MODE_ROWS[0];
  // (Backdrop dismiss + Escape + body scroll lock come from the shared
  // Dialog shell; the modal renders only while `timeline` is set.)
  // Request-detail order: false = chronological (oldest turn band / row
  // first), true = newest first. In tree view this reorders the BANDS only —
  // the exchanges inside a band always keep their recorded order. Reset per
  // open in openTimeline.
  const [detailDesc, setDetailDesc] = useState(true);
  // Request-detail shape: `tree` folds the exchanges under their write-time
  // `turnIndex` band (ADR-0024), `flat` is the whole recorded list as one
  // grid. Same columns and rows either way; only the band lines differ.
  // Reset per modal open.
  const [detailView, setDetailView] = useState<'tree' | 'flat'>('tree');
  // Request-detail model filter: `null` = every model. Single-select by design
  // — the question is "show me THIS model's rows"; clicking the active chip
  // again returns to all. Reset per modal open.
  const [modelFilter, setModelFilter] = useState<string | null>(null);
  // Request-detail tree: which `turnIndex` bands are open (their exchange
  // children visible). Emptied per modal open — every band starts folded and
  // its own line (time range, prompt, steps, sums) is the overview. There is no
  // pager and no progressive sentinel: folding bounds the paint, and the bands
  // are cheap one-line rows even for a hundred-turn session.
  const [openTurns, setOpenTurns] = useState<Set<string>>(new Set());
  // Expanded toggle (header action): the card grows to 90vw × 90vh, keeping
  // a 10% viewport margin on all sides — windowed, not `full` mode. Reset
  // per modal open.
  const [detailFull, setDetailFull] = useState(false);
  // Server-side filter (?q=), debounced from the search input; resets to page 1.
  // Seeded from the URL so a cross-page jump (the playground's session chip)
  // arrives pre-filtered, on the same convention as `?apiKey=` below.
  const [searchParams, setSearchParams] = useSearchParams();
  const urlQuery = searchParams.get('q') || '';
  const [filterInput, setFilterInput] = useState(urlQuery);
  const [filter, setFilter] = useState('');
  // Per-application selector (server-side ?apiKey=, same semantics as the
  // captures page): '' = all apps, otherwise a client API-key id. Initialized
  // from the URL so /usage row clicks arrive pre-filtered.
  const [apiKeyFilter, setApiKeyFilter] = useState(searchParams.get('apiKey') || '');
  const [apiKeyOptions, setApiKeyOptions] = useState<{ id: string; name: string }[]>([]);
  // Per-client selector (server-side ?client=, filtered on the derived client
  // FAMILY id, never the raw User-Agent — the UA is a forgeable fingerprint,
  // the family is the display/filter key). Initialized from the URL so a
  // cross-page jump can arrive pre-filtered.
  const [clientFilter, setClientFilter] = useState(searchParams.get('client') || '');
  // Family options are ACCUMULATED from every page load and never pruned:
  // while a filter is active only its families come back, so rebuilding the
  // list from the current page alone would collapse the dropdown to one entry.
  const [clientOptions, setClientOptions] = useState<{ id: string; label: string }[]>([]);
  // Exact-value selector (server-side ?tier=), URL seeded so a cross-page jump
  // can arrive pre-filtered.
  const [tierFilter, setTierFilter] = useState(searchParams.get('tier') || '');
  // Recency-window selector (server-side ?days=): '' = all sessions, otherwise
  // a quick range in days (1 / 7 / 30) cut on lastActiveAt. A display choice
  // that expresses a temporary viewing intent, so — unlike the hide* toggles — it
  // is NOT remembered in localStorage and resets to "all" on every visit;
  // only the URL seeds it so a shareable deep link lands pre-filtered.
  const [daysFilter, setDaysFilter] = useState(searchParams.get('days') || '');
  // Gateway-internal rows (console translation/probe loopback calls, reserved
  // `ocr-internal:` session ids) — server-side filter, ON by default; an
  // explicit toggle is remembered across visits. Arriving with a `?q=` deep
  // link (the playground's session chip) starts it OFF so the searched id is
  // never hidden behind a remembered exclusion.
  const [hideInternal, setHideInternal] = useState(() => !urlQuery && readFilterPref(HIDE_INTERNAL_KEY, true));
  // Genuine single-exchange conversations (a CLI exchanging exactly one turn).
  // Helper calls (title / summary / classification) never appear here: utility
  // admission is stateless and mints no session (ADR-0002 §1). Server-side
  // filter, OFF by default; an explicit toggle is remembered across visits.
  // A `?q=` deep link (the playground's session chip) always starts it OFF so
  // the searched id is never hidden behind a remembered exclusion.
  const [hideOneShot, setHideOneShot] = useState(() => !urlQuery && readFilterPref(HIDE_ONE_SHOT_KEY, false));
  // Collapse the subagent tree to root conversations only. Server-side so
  // `total` stays truthful; off by default because branches are the point of
  // the observation page. An explicit toggle is remembered across visits.
  const [hideSubagents, setHideSubagents] = useState(() => readFilterPref(HIDE_SUBAGENTS_KEY, false));
  // Body layout: the table (`list`) or one full-width card per session
  // (`cards`). Remembered across visits like the row filters.
  const [viewMode, setViewMode] = useState<SessionsViewMode>(() => readViewModePref());
  const switchViewMode = (mode: SessionsViewMode): void => {
    setViewMode(mode);
    writeViewModePref(mode);
  };
  // Branches the operator folded in the current page. Keyed by parent id;
  // a parent that scrolls off the page simply leaves a harmless stale entry.
  const [collapsedBranches, setCollapsedBranches] = useState<Set<string>>(new Set());
  // Combobox options: the configured client keys (id + application name).
  // Best-effort — a console session without /api-keys visibility just shows
  // the "all apps" entry.
  useEffect(() => {
    let alive = true;
    api
      .getApiKeys()
      .then(r => {
        if (alive) setApiKeyOptions((r.keys || []).map(k => ({ id: k.id, name: k.name })));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      setFilter(filterInput.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [filterInput]);

  useEffect(() => {
    api.getCaptureStatus().then(st => setCaptureOn(Boolean(st?.enabled))).catch(() => setCaptureOn(false));
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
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
      });
      setSessions(res.sessions);
      setTotal(res.total);
      setClientOptions(prev => {
        const byId = new Map(prev.map(o => [o.id, o]));
        for (const s of res.sessions) {
          for (const f of s.clientFamilies ?? []) {
            if (!byId.has(f.id)) byId.set(f.id, f);
          }
        }
        return byId.size === prev.length ? prev : [...byId.values()];
      });
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, filter, apiKeyFilter, clientFilter, tierFilter, daysFilter, hideInternal, hideOneShot, hideSubagents]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    const timer = setInterval(loadData, 5000);
    return () => clearInterval(timer);
  }, [loadData]);

  /**
   * Fold the loaded page into a conversation forest. The server pages by
   * `lastActiveAt`, so a parent may live on another page — a child whose
   * direct parent is absent stays a root row and keeps its parent chip. When
   * both are present, the child nests under the parent (and can be folded),
   * which is what makes an agent run legible at a glance.
   */
  const listRows = useMemo(() => {
    const byId = new Map<string, SessionRecord>();
    for (const s of sessions) if (!byId.has(s.id)) byId.set(s.id, s);
    const childrenByParent = new Map<string, SessionRecord[]>();
    const roots: SessionRecord[] = [];
    for (const s of sessions) {
      const parentId = s.parentSessionId;
      if (parentId && parentId !== s.id && byId.has(parentId)) {
        const list = childrenByParent.get(parentId) ?? [];
        list.push(s);
        childrenByParent.set(parentId, list);
      } else {
        roots.push(s);
      }
    }
    const rows: Array<{ session: SessionRecord; depth: number; childCount: number }> = [];
    const seen = new Set<SessionRecord>();
    const walk = (s: SessionRecord, depth: number): void => {
      if (seen.has(s)) return;
      seen.add(s);
      const children = childrenByParent.get(s.id) ?? [];
      rows.push({ session: s, depth, childCount: children.length });
      if (collapsedBranches.has(s.id)) return;
      for (const child of children) walk(child, depth + 1);
    };
    for (const root of roots) walk(root, 0);
    return rows;
  }, [sessions, collapsedBranches]);

  const toggleBranch = useCallback((id: string) => {
    setCollapsedBranches((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const openTimeline = useCallback(
    async (s: SessionRecord, forceOpen: boolean) => {
      // Entry intent decides the fold states at open: switch badge → trail
      // open + everything else collapsed (the operator asked to read the
      // trajectory, so the summary must not eat the space it needs);
      // Detail button → the reverse (detail open, trail and summary
      // collapsed). The refill below only adds data — a toggle made while
      // traces load survives. Fresh modal = newest first again (per-session
      // reset).
      setDetailDesc(true);
      setDetailView('tree');
      setModelFilter(null);
      setOpenTurns(new Set());
      setDetailFull(false);
      setTimeline({
        session: s,
        events: [],
        traces: [],
        detailOpen: forceOpen,
        trailOpen: !forceOpen,
        summaryOpen: forceOpen,
      });
      try {
        const traces = await api.getSessionTraces(s.id);
        setTimeline(cur =>
          cur && cur.session.id === s.id
            ? { ...cur, events: buildSwitchTimeline(traces, t), traces }
            : cur
        );
      } catch (err) {
        console.error(err);
        setTimeline(null);
        toast.error(t('sessions.switchLoadFailed'));
      }
    },
    [t, toast]
  );

  /**
   * Open the MESSAGE dialog for one session (ADR-0039) — its own surface, not a
   * card inside the request-detail dialog. Resets the handoff form and fetches
   * the tree on demand; a session with no snapshot transcript (plane off, or a
   * pre-snapshot session) lands `messageTree: null` and the dialog explains it
   * instead of showing an empty box.
   */
  const openMessages = useCallback(async (s: SessionRecord) => {
    setMessagesFor(s);
    setMessageTree(null);
    setMessagesError(null);
    setHandoffResult(null);
    setHandoffProjectId('');
    setHandoffWorkspacePath('');
    setMessagesLoading(true);
    // Projects load in parallel: they are the picker's source for the handoff
    // working directory. A failure here must not block reading the transcript —
    // the picker just shows its own "add a project" affordance.
    void api
      .listProjects()
      .then((data) => {
        setHandoffProjects(data.projects);
        setHandoffProjectId((prev) => prev || reconcileProjectSelection(null, data.projects, data.activeId));
      })
      .catch(() => setHandoffProjects([]));
    // Same for the compact mode's summarizer options: the gateway-visible chat
    // models. `systemone` rows are decision-wire only — no chat surface can
    // address them, so they could never return a summary.
    void api
      .listGatewayModels()
      .then((ms) =>
        setHandoffModelOptions(sortModelOptions(ms.filter((m) => m.wire !== 'systemone').map((m) => modelOption(m.id, m.name))))
      )
      .catch(() => setHandoffModelOptions([]));
    try {
      const tree = await api.getSessionMessageTree(s.id);
      setMessageTree(tree);
    } catch (err) {
      // A real failure (not the normal "no transcript" 404) — surface it instead
      // of letting the empty state claim nothing was ever recorded.
      setMessagesError(err instanceof Error ? err.message : String(err));
    } finally {
      setMessagesLoading(false);
    }
  }, []);

  /** Clear ALL sessions (live routing state + every trace, incl. durable store). */
  const clearAll = useCallback(async () => {
    const ok = await confirmDialog({
      title: t('sessions.clearConfirmTitle'),
      description: t('sessions.clearConfirmDesc'),
      danger: true,
      confirmLabel: t('sessions.clearAll'),
    });
    if (!ok) return;
    try {
      const res = await api.clearSessions();
      if (res.status === 'ok') {
        toast.success(
          t('sessions.clearDone', { sessions: res.sessionsCleared ?? 0, traces: res.tracesCleared ?? 0 })
        );
        setPage(1);
        await loadData();
      } else {
        toast.error(res.message || t('common.failed'));
      }
    } catch (err: any) {
      toast.error(err.message || t('common.failed'));
    }
  }, [confirmDialog, t, toast, loadData]);

  /** Delete ONE session (live state + traces, incl. reconstructed history). */
  const deleteOne = useCallback(
    async (s: SessionRecord) => {
      const ok = await confirmDialog({
        title: t('sessions.deleteConfirmTitle'),
        description: t('sessions.deleteConfirmDesc', { id: formatSessionId(s.id) }),
        danger: true,
        confirmLabel: t('common.delete'),
      });
      if (!ok) return;
      try {
        const res = await api.deleteSession(s.id);
        if (res.status === 'ok') {
          toast.success(t('sessions.deleteDone'));
          await loadData();
        } else {
          toast.error(res.message || t('common.failed'));
        }
      } catch (err: any) {
        toast.error(err.message || t('common.failed'));
      }
    },
    [confirmDialog, t, toast, loadData]
  );

  // Column widths in PX, plus the horizontal floor derived from them. PX (not
  // percentages) is the point: a percentage layout shrinks every column with
  // the window until 13 columns are 20px wide and every value renders as an
  // ellipsis. With a px floor the cells keep their honest widths and the body
  // scrolls sideways below it (ScrollTable mirrors scrollLeft onto the head).
  //   session  id + client-ref chips + first-prompt line (the widest cell)
  //   apps     app-key / client badges, two lines deep when several appear
  //   model    model id over provider + tier badge on the provider line — the
  //            former standalone tier column merged here (a Combo badge or an
  //            explicit-mode dash is unreadable without the model context)
  //   tokens   the 1×4 volume stack (In / Cached / Out / Hit): one metric
  //            per line — a 2×2 half-column proved too narrow for label +
  //            value, so the full width belongs to each row now
  //   speed    TTFT P50 / TTFT P95 / output tok/s / stall ratio — 1×4 stack,
  //            same shape as tokens
  //   cost     sub-dollar `$0.078535` is the widest honest figure (9 glyphs at
  //            11px mono + 28px cell padding = 93px, hence 96); dollar-and-up
  //            values render 2 decimals (`$267.47`) and the exact number rides
  //            the cell tooltip.
  //   actions  ONE pinned column (sticky right): detail eye + usage chart +
  //            delete + capture jump — the row's whole click surface. With 12
  //            data columns the body scrolls sideways on narrow windows, and
  //            the actions would otherwise be the FIRST thing scrolled out of
  //            view; pinning keeps them reachable without scrolling. The
  //            former `detail` / `capture` columns are folded in here.
  //
  // Widths are MEASURED against real session data, not guessed. `cost` was 68
  // and overflowed by 26px on EVERY row — cost text carries no ellipsis, so it
  // bled into the Active column and made both look cramped — while `tokens`
  // carried ~30px of dead space per half. The rebalance moves that slack to
  // cost and leaves the table's total width (i.e. how much it scrolls
  // sideways) unchanged.
  const COL_W = {
    session: 156,
    apps: 88,
    // Model + tier in one cell (badge rides the provider line): the former
    // standalone tier column's 82px moved here.
    model: 186,
    switches: 60,
    turns: 54,
    requests: 58,
    tokens: 150,
    speed: 140,
    cost: 96,
    // 84 (was 68): a non-today row stacks its date above the clock, and the
    // widest honest date line (a cross-year `11/21/2026` in text-2xs mono) must
    // fit whole rather than ellipsize — the date is the message there.
    active: 84,
    actions: 128,
  } as const;
  const colMinWidth =
    COL_W.session + COL_W.apps + COL_W.model + COL_W.switches + COL_W.turns +
    COL_W.requests + COL_W.tokens + COL_W.speed + COL_W.cost + COL_W.active + COL_W.actions;
  // Switch-timeline modal: when every event shares one provider prefix, print
  // that prefix once as a header chip and show bare model ids in the rows.
  // Only pays off across MULTIPLE events — a single-row trail renders the
  // full ref inline instead of a dangling "ns/" fragment. (The request-detail
  // table needs no dedup: it prints each turn's full model ref on one line.)
  const providerNs =
    timeline && timeline.events.length > 1
      ? commonProviderOf(timeline.events.flatMap(ev => [ev.from, ev.to]))
      : null;
  const shortModel = (ns: string | null, m: string): string =>
    ns && m.startsWith(`${ns}/`) ? m.slice(ns.length + 1) : m;

  // Request-detail model filter, derived from the LOADED traces (never the
  // polled row): a chip therefore always has rows behind it. `null` = all.
  const detailModelCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const tr of timeline?.traces ?? []) {
      const m = tr.execution.modelUsed;
      counts.set(m, (counts.get(m) ?? 0) + 1);
    }
    return counts;
  }, [timeline?.traces]);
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
    () =>
      timeline
        ? modelFiltered
          ? timeline.traces.filter((tr) => tr.execution.modelUsed === modelFilter)
          : timeline.traces
        : [],
    [timeline?.traces, modelFiltered, modelFilter]
  );

  // Request-detail tree bands (chronological; the render reverses them for
  // the newest-first toggle). `allTurnsOpen` drives the header's bulk toggle.
  // Bands are re-summarized over the VISIBLE subset so their numbers match the
  // rows below them; the band PROMPT always comes from the FULL turn, because
  // a fallback turn's prompt-start exchange may belong to another model.
  const fullTurnGroups = useMemo(() => (timeline ? groupByTurn(timeline.traces) : []), [timeline?.traces]);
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
        (timeline ? groupByTurn(timeline.traces) : [])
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
    { key: 'ttft', label: t('usage.ttft'), width: 52 },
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

  // ONE exchange row, shared by both view modes — the tree renders it under its
  // turn band, the flat view as the whole list, so the two can never drift.
  const renderTraceRow = (tr: TraceRecord) => {
    // Same unit as the session row (share of the decode window), computed per
    // turn; undefined when unmeasurable.
    const stallShare =
      tr.execution.stalledMs != null && tr.execution.genMs != null && tr.execution.genMs > 0
        ? tr.execution.stalledMs / tr.execution.genMs
        : undefined;
    return (
      <tr key={tr.requestId} style={{ borderBottom: '1px solid var(--divider)' }}>
        <td style={{ ...DETAIL_TD_CENTER, boxShadow: 'inset 2px 0 0 var(--divider)' }}>#{tr.requestNumber}</td>
        <td style={{ ...DETAIL_TD_CENTER, color: 'var(--text-dim)' }}>{new Date(tr.timestamp).toLocaleTimeString()}</td>
        <td style={{ ...DETAIL_TD_CENTER, color: 'var(--text-dim)' }}>
          {new Date(tr.timestamp + tr.execution.latencyMs).toLocaleTimeString()}
        </td>
        {/* ONE line, the full model ref. The two-line id-over-provider cell
            belongs to the dense LIST column, where width is scarce; this
            table has room and the row is the unit being compared, so a
            single line keeps every row the same height and never hides the
            provider behind a header chip. Ellipsized with the full ref in
            the tooltip only when the column is genuinely too narrow
            (expanded mode shows it verbatim). */}
        {/* Centered like every other column and like its own header. The span
            is inline-block with maxWidth:100% (not the block MODEL_LINE_STYLE)
            because a centered BLOCK would overflow on BOTH sides and clip the
            left edge with no ellipsis — as an inline box it ellipsizes
            cleanly against the cell and stays centered while it fits. */}
        <td style={DETAIL_TD_CENTER}>
          <span
            title={tr.execution.modelUsed}
            style={{ ...MODEL_LINE_STYLE, display: 'inline-block', maxWidth: '100%', verticalAlign: 'middle' }}
          >
            {tr.execution.modelUsed}
          </span>
          {/* Members the pool stood down BEFORE dialing (ADR-0033 amendment): a
              structural refusal is a fact about (wire × request), so it cost no
              failover slot — a different event from "tried and rejected", and
              the operator needs to tell the two apart when a combo feels slow. */}
          {(tr.execution.structuralSkips?.length ?? 0) > 0 && (
            <span
              title={[
                t('sessions.structuralSkipTip'),
                ...(tr.execution.structuralSkips ?? []).map((skip) => `${skip.model} · ${skip.wire} · ${skip.message}`),
              ].join('\n')}
              style={{ marginLeft: 6, color: 'var(--accent-amber)', cursor: 'help', fontSize: '0.85em' }}
            >
              ⊘{tr.execution.structuralSkips?.length}
            </span>
          )}
        </td>
        <td style={{ padding: '6px 8px', minWidth: 0 }}>
          <PromptCell text={tr.request?.userPromptSummary ?? ''} />
        </td>
        <td style={DETAIL_TD_CENTER}><EffortCell tr={tr} /></td>
        <td style={DETAIL_TD_CENTER}>{tr.finops.inputTokens.toLocaleString()}</td>
        <td style={DETAIL_TD_CENTER}>{tr.finops.outputTokens.toLocaleString()}</td>
        <td style={{ ...DETAIL_TD_CENTER, color: tr.finops.cachedTokens > 0 ? 'var(--accent-emerald)' : 'var(--text-dim)' }}>
          {tr.finops.cachedTokens.toLocaleString()}
        </td>
        <td
          style={{ ...DETAIL_TD_CENTER, color: tr.finops.costUsd === undefined ? 'var(--text-dim)' : 'var(--accent-amber)' }}
          title={tr.finops.costUsd === undefined ? t('sessions.costUnknownTip') : formatCost(tr.finops.costUsd)}
        >{formatCostCompact(tr.finops.costUsd)}</td>
        <td style={DETAIL_TD_CENTER} title={tr.execution.ttftMs != null ? `${tr.execution.ttftMs} ms` : t('usage.ttftTip')}>
          {tr.execution.ttftMs != null ? fmtLatency(tr.execution.ttftMs) : NO_VALUE}
        </td>
        <td style={DETAIL_TD_CENTER} title={t('sessions.speedOutputTip')}>
          {tr.execution.genMs != null
            ? `${formatSpeed(decodeRate(tr.finops.outputTokens, tr.execution.genMs))} ${t('usage.thToks')}`
            : NO_VALUE}
        </td>
        {/* Perceived stall time for THIS turn: total time spent in ≥1 s
            pauses. Amber when this turn's share crosses the same threshold
            the session row uses, so a bad turn is findable by scanning
            colours rather than reading numbers. */}
        <td
          style={{
            ...DETAIL_TD_CENTER,
            color:
              stallShare !== undefined && stallShare >= STALL_RATIO_WARN
                ? 'var(--accent-amber)'
                : 'var(--text-dim)',
          }}
          title={
            tr.execution.stalledMs != null
              ? `${tr.execution.stalledMs} ms · ${t('sessions.speedStallRatioTip')}`
              : t('sessions.speedStallRatioTip')
          }
        >
          {fmtStallRatio(stallShare)}
        </td>
        <td style={DETAIL_TD_CENTER} title={`${tr.execution.latencyMs} ms`}>{fmtLatency(tr.execution.latencyMs)}</td>
        <td style={DETAIL_TD_CENTER}>
          {/* Transport map of THIS turn (ADR-0008 §1): client shape → the
              shape the provider path actually ran on. Renders nothing when the
              trace carries neither tag (legacy rows), so the cell stays blank
              instead of claiming a shape it does not know. */}
          {(tr.request?.clientStream !== undefined || tr.execution.upstreamStream !== undefined) && (
            <StreamMap
              client={tr.request?.clientStream}
              upstream={tr.execution.upstreamStream === undefined ? undefined : tr.execution.upstreamStream === 'sse'}
              tip={[t('sessions.inboundStreamTip'), t('sessions.outboundStreamTip')].join('\n')}
            />
          )}
        </td>
        <td style={DETAIL_TD_CENTER}>
          {/* Protocol map (inbound surface → outbound wire); renders nothing
              on legacy rows. */}
          {(tr.request?.inboundWire !== undefined || tr.execution.wireKind !== undefined) && (
            <ProtocolMap
              inbound={tr.request?.inboundWire}
              outbound={tr.execution.wireKind}
              tip={t('sessions.protocolTip')}
              wrap
            />
          )}
        </td>
        <td style={DETAIL_TD_CENTER}>
          {/* Outbound egress of THIS turn (ADR-0018): one glyph, with the
              redacted proxy origin on its hover tip. Absent = unknown (legacy
              row / plugin transport), rendered as a dash — never as direct. */}
          <EgressIcon
            egress={tr.execution.egress}
            proxy={tr.execution.egressProxy}
          />
        </td>
      </tr>
    );
  };

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* Filter layout: the header row keeps ONLY the title + the action
          buttons (clear / refresh); every FILTER lives on its own toolbar row
          below, in one aligned strip. Cramming six controls beside the title
          made the header ragged (title squeezed left, controls wrapping
          unevenly) and gave the labeled chip group nowhere to breathe. */}
      <div className="card-header">
        <div className="card-title">
          <Users size={18} color="var(--accent-violet)" />
          <span>{t('sessions.sessionsTitle')}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button className="btn btn-sm" onClick={clearAll} disabled={loading || total === 0}>
            <Trash2 size={12} />
            <span>{t('sessions.clearAll')}</span>
          </button>
          <button className="btn btn-sm" onClick={loadData} disabled={loading}>
            <RefreshCw size={12} style={loading ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
            <span>{t('sessions.refresh')}</span>
          </button>
        </div>
      </div>
      {/* One filter strip: recency chips FIRST (the broadest axis), then the
          entity selectors (app / client / tier) WITH the free-text search, then
          the body-layout toggle pinned right. alignItems: 'center' — the chips
          are ~24px tall against ~36px inputs, so a common vertical center is
          the only alignment that reads aligned.
          The selectors + search are ONE flex item (`.session-filter-group`):
          when they were loose siblings the row could break BETWEEN the last
          selector and the search, which stranded the search alone on a second
          row while the first row still had ~200px spare. Grouped, they either
          fit beside the chips or move down together — the search never orphans. */}
      <div className="session-filter-strip">
        {/* Recency-window chips: All / Today / 7 days / 30 days — no caption
            label; the chip texts are self-explanatory. Cutoff is computed per
            load (`loadData`), so the page tracks "today" as it ages. */}
        <div className="session-filter-head">
          <div className="chip-row" style={{ flexWrap: 'nowrap', gap: 8 }}>
            {([
              { value: '', labelKey: 'sessions.daysAll', tipKey: 'sessions.daysAllTip' },
              { value: '1', labelKey: 'sessions.daysToday', tipKey: 'sessions.daysTodayTip' },
              { value: '7', labelKey: 'sessions.days7', tipKey: 'sessions.days7Tip' },
              { value: '30', labelKey: 'sessions.days30', tipKey: 'sessions.days30Tip' },
            ] as const).map(({ value, labelKey, tipKey }) => (
              <Chip
                key={labelKey}
                label={t(labelKey)}
                title={t(tipKey)}
                pressed={daysFilter === value}
                onToggle={() => {
                  setDaysFilter(value);
                  setPage(1);
                  // Keep ?days= in the URL (same convention as ?tier=) so a
                  // shareable deep link lands pre-filtered; an empty value
                  // drops the key instead of leaving ?days= behind.
                  setSearchParams(prev => {
                    const next = new URLSearchParams(prev);
                    if (value) next.set('days', value);
                    else next.delete('days');
                    return next;
                  }, { replace: true });
                }}
              />
            ))}
          </div>
        </div>
        {/* Selectors + search as ONE unit — see the strip comment above. Under
            1100px the recency chips take the whole first row, which drops this
            group onto its own row without spending an empty line on a spacer. */}
        <div className="session-filter-group">
          <Combobox
            value={apiKeyFilter}
            onChange={v => {
              setApiKeyFilter(v);
              setPage(1);
            }}
            options={[
              { value: '', label: t('sessions.apiKeyAll') },
              ...apiKeyOptions.map(k => ({ value: k.id, label: k.name })),
            ]}
            style={{ fontSize: 'var(--text-sm)', padding: '5px 8px', width: 180 }}
          />
          <Combobox
            value={clientFilter}
            onChange={v => {
              setClientFilter(v);
              setPage(1);
            }}
            options={[
              { value: '', label: t('sessions.clientAll') },
              ...clientOptions.map(o => ({
                value: o.id,
                label: o.id === 'unknown' ? t('sessions.clientOther') : o.label,
              })),
            ]}
            style={{ fontSize: 'var(--text-sm)', padding: '5px 8px', width: 180 }}
          />
          <Combobox
            value={tierFilter}
            onChange={v => {
              setTierFilter(v);
              setPage(1);
            }}
            options={[
              { value: '', label: t('sessions.tierAll') },
              ...(Object.keys(TIER_LABEL) as SessionRecord['maxTier'][]).map(tier => ({
                value: tier,
                label: t(TIER_LABEL[tier]),
              })),
            ]}
            style={{ fontSize: 'var(--text-sm)', padding: '5px 8px', width: 130 }}
          />
          {/* Search takes the remaining width; its own label row would be
              noise — the magnifier icon and placeholder already name it. */}
          <div className="session-filter-search">
            <Search
              size={12}
              style={{ position: 'absolute', left: 8, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)', pointerEvents: 'none' }}
            />
            <input
              className="input"
              value={filterInput}
              onChange={e => setFilterInput(e.target.value)}
              placeholder={t('sessions.filterPlaceholder')}
              style={{ fontSize: 'var(--text-sm)', padding: filterInput ? '5px 26px 5px 24px' : '5px 8px 5px 24px', width: '100%' }}
            />
            {filterInput && (
              <button
                type="button"
                className="input-clear"
                aria-label={t('common.clear')}
                title={t('common.clear')}
                onClick={() => setFilterInput('')}
              >
                <X size={11} strokeWidth={2.5} />
              </button>
            )}
          </div>
        </div>
        {/* Body layout toggle: table rows vs one full-width card per session.
            The choice is remembered like the row filters, so the operator
            returns to the layout they chose, not to ours.
            ICON-ONLY: the two layouts are told apart by silhouette, not by
            words — `Rows3` (stacked table rows) vs `LayoutGrid` (four tiles) —
            so the pair costs one glyph of width instead of four characters,
            and the wording lives in the tooltip + aria-label. */}
        <div
          className="chip-row"
          style={{ flexWrap: 'nowrap', gap: 0, marginLeft: 'auto' }}
          role="group"
          aria-label={t('sessions.viewModeLabel')}
        >
          <Chip
            label={<Rows3 size={14} strokeWidth={2} />}
            ariaLabel={t('sessions.viewModeList')}
            title={t('sessions.viewModeListTip')}
            pressed={viewMode === 'list'}
            onToggle={() => switchViewMode('list')}
            style={{ borderRadius: '999px 0 0 999px', padding: '4px 9px' }}
          />
          <Chip
            label={<LayoutGrid size={14} strokeWidth={2} />}
            ariaLabel={t('sessions.viewModeCards')}
            title={t('sessions.viewModeCardsTip')}
            pressed={viewMode === 'cards'}
            onToggle={() => switchViewMode('cards')}
            style={{ borderRadius: '0 999px 999px 0', marginLeft: -1, padding: '4px 9px' }}
          />
        </div>
      </div>
      {/* The row filters sit HERE, next to the copy they explain — the
          filter strip above keeps the list-wide controls only.
          `Hide internal` is a server-side filter, ON by default (ADR-0015 D6b);
          `Hide one-shot` hides genuine single-exchange conversations (OFF by
          default); helper calls are never listed (utility admission is
          stateless). `Hide subagents` folds the observation view back to root
          conversations. All three remember an explicit toggle; a `?q=` deep
          link starts the two exclusions OFF.
          flexWrap + `marginLeft: 'auto'` on the label group: the paragraph
          shrinks first (it reflows), and only when even that is too narrow do
          the checkboxes drop to their own right-aligned row instead of squeezing
          the copy to a column of single words. */}
      <div style={{ display: 'flex', alignItems: 'flex-start', flexWrap: 'wrap', gap: 16, margin: '0 0 12px 0' }}>
        <p style={{ flex: 1, fontSize: 'var(--text-md)', color: 'var(--text-muted)', lineHeight: 'var(--leading-normal)', margin: 0 }}>
          {t('sessions.sessionsDesc')}
        </p>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 16, paddingTop: 2, flexShrink: 0, marginLeft: 'auto' }}>
          <label
            style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-sm)', color: 'var(--text-dim)', whiteSpace: 'nowrap', cursor: 'pointer', userSelect: 'none' }}
            title={t('sessions.hideInternalTip')}
          >
            <input
              type="checkbox"
              checked={hideInternal}
              onChange={(e) => {
                const next = e.target.checked;
                setHideInternal(next);
                setPage(1);
                writeFilterPref(HIDE_INTERNAL_KEY, next);
              }}
              style={{ accentColor: 'var(--accent)' }}
            />
            {t('sessions.hideInternal')}
          </label>
          <label
            style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-sm)', color: 'var(--text-dim)', whiteSpace: 'nowrap', cursor: 'pointer', userSelect: 'none' }}
            title={t('sessions.hideOneShotTip')}
          >
            <input
              type="checkbox"
              checked={hideOneShot}
              onChange={(e) => {
                const next = e.target.checked;
                setHideOneShot(next);
                setPage(1);
                writeFilterPref(HIDE_ONE_SHOT_KEY, next);
              }}
              style={{ accentColor: 'var(--accent)' }}
            />
            {t('sessions.hideOneShot')}
          </label>
          <label
            style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-sm)', color: 'var(--text-dim)', whiteSpace: 'nowrap', cursor: 'pointer', userSelect: 'none' }}
            title={t('sessions.hideSubagentsTip')}
          >
            <input
              type="checkbox"
              checked={hideSubagents}
              onChange={(e) => {
                const next = e.target.checked;
                setHideSubagents(next);
                setPage(1);
                writeFilterPref(HIDE_SUBAGENTS_KEY, next);
              }}
              style={{ accentColor: 'var(--accent)' }}
            />
            {t('sessions.hideSubagents')}
          </label>
        </div>
      </div>

      {/* ScrollTable (repo standard for a scrolling table): the head is a
          normal row outside the body, and the body owns BOTH scroll axes.
          Columns carry PX widths and a matching horizontal floor — with 13
          columns, a percentage layout squeezes every cell into an ellipsis on
          a narrow window and the whole table turns into unreadable dots.
          Below the floor the body scrolls sideways (head follows) instead.
          The `cards` mode swaps the table for one full-width panel per
          session (same rows, same handlers); Pagination stays shared below. */}
      {viewMode === 'list' ? (
      <ScrollTable
        fill
        columns={[
          { key: 'session', label: t('sessions.thSessionId'), width: COL_W.session },
          { key: 'apps', label: t('sessions.thApps'), width: COL_W.apps, align: 'center' },
          { key: 'model', label: t('sessions.thCurrent'), width: COL_W.model, align: 'center' },
          { key: 'switches', label: t('sessions.thSwitches'), width: COL_W.switches, align: 'center' },
          {
            key: 'turns',
            label: <span title={t('sessions.thTurnsTip')}>{t('sessions.thTurns')}</span>,
            width: COL_W.turns,
            align: 'center',
          },
          { key: 'requests', label: t('sessions.thRequests'), width: COL_W.requests, align: 'center' },
          { key: 'tokens', label: t('sessions.thTokens'), width: COL_W.tokens },
          {
            key: 'speed',
            label: <span title={t('sessions.thSpeedTip')}>{t('sessions.thSpeed')}</span>,
            width: COL_W.speed,
          },
          { key: 'cost', label: t('sessions.thCost'), width: COL_W.cost, align: 'center' },
          { key: 'active', label: t('sessions.thActive'), width: COL_W.active, align: 'center' },
          {
            key: 'actions',
            label: t('sessions.thActions'),
            width: COL_W.actions,
            align: 'center',
            sticky: 'right',
          },
        ]}
        minWidth={colMinWidth}
        headCellStyle={{ padding: '10px 12px' }}
        empty={
          filter
            ? t('sessions.filterEmpty')
            : hideSubagents
              ? t('sessions.emptySubagentsHidden')
              : hideOneShot
                ? t('sessions.emptyOneShotHidden')
                : t('sessions.emptySessions')
        }
      >
            {listRows.map(({ session: s, depth, childCount }, rowIndex) => (
                <tr key={`${s.id}:${rowIndex}`} style={{ borderBottom: '1px solid var(--divider)' }}>
                  <td
                    style={{
                      padding: '10px 14px',
                      textAlign: 'left',
                      fontFamily: FONT_MONO,
                      color: 'var(--text-main)',
                      // The id is a single opaque token: never break it across
                      // lines (a wrapped `sess_…` reads as two ids). Narrow
                      // windows ellipsize instead; the full value is in the
                      // title tooltip and the click-copy target.
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <span
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        minWidth: 0,
                        paddingLeft: depth ? depth * 16 : 0,
                      }}
                    >
                      {childCount > 0 ? (
                        <button
                          type="button"
                          aria-expanded={!collapsedBranches.has(s.id)}
                          title={t(
                            collapsedBranches.has(s.id)
                              ? 'sessions.branchExpand'
                              : 'sessions.branchCollapse'
                          )}
                          onClick={() => toggleBranch(s.id)}
                          style={{
                            display: 'inline-flex',
                            flex: 'none',
                            alignItems: 'center',
                            padding: 0,
                            border: 'none',
                            background: 'none',
                            color: 'var(--text-dim)',
                            cursor: 'pointer',
                          }}
                        >
                          {collapsedBranches.has(s.id) ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                        </button>
                      ) : depth > 0 ? (
                        <GitBranch size={11} style={{ flex: 'none', color: 'var(--text-dim)' }} />
                      ) : null}
                      {/* Minting side rides IN FRONT of the id (see
                          IdSourceBadge): as a prefix it labels the value that
                          follows, always stays visible when the cell ellipsizes
                          (a trailing badge is the first thing a truncated row
                          drops), and keeps the copy target = the id alone. */}
                      {s.idSource && <IdSourceBadge source={s.idSource} t={t} />}
                      <span
                        title={s.id}
                        style={{
                          cursor: 'copy',
                          flex: '1 1 auto',
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        onClick={async () => {
                          const ok = await copyToClipboard(s.id);
                          if (ok) toast.success(t('sessions.copiedSessionId'));
                          else toast.error(t('sessions.copyFailed'));
                        }}
                      >
                        {formatSessionId(s.id)}
                      </span>
                    </span>
                    {/* Internal marker: with the filter on, internal rows never
                        reach the client at all (server-side exclusion), so this
                        badge only ever appears after the checkbox above was
                        cleared — it is what makes those rows identifiable. */}
                    {s.internal && (
                      <span
                        title={t('sessions.internalBadgeTip')}
                        style={{
                          display: 'inline-block',
                          marginLeft: '6px',
                          verticalAlign: 'middle',
                          fontFamily: 'inherit',
                          fontSize: 'var(--text-2xs)',
                          lineHeight: 'var(--leading-14)',
                          padding: '1px 6px',
                          borderRadius: '4px',
                          background: 'var(--chip-bg)',
                          border: '1px solid var(--divider)',
                          color: 'var(--text-dim)',
                        }}
                      >
                        {t('sessions.internalBadge')}
                      </span>
                    )}
                    {/* Subagent branch: names the parent session so a child
                        row can be correlated with the conversation it grew
                        from. Click copies the full parent id. */}
                    {s.parentSessionId && (
                      <div style={{ marginTop: '3px', minWidth: 0 }}>
                        <span
                          title={t('sessions.subagentChipTip', {
                            agent: s.agentId ?? '—',
                            parent: s.parentSessionId,
                          })}
                          style={{
                            display: 'inline-block',
                            maxWidth: '100%',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            padding: '1px 6px',
                            borderRadius: '4px',
                            background: 'var(--chip-bg)',
                            border: '1px solid var(--divider)',
                            color: 'var(--text-dim)',
                            fontFamily: FONT_MONO,
                            fontSize: 'var(--text-3xs)',
                            lineHeight: 'var(--leading-14)',
                            cursor: 'copy',
                          }}
                          onClick={async () => {
                            const ok = await copyToClipboard(s.parentSessionId!);
                            if (ok) toast.success(t('sessions.copiedSessionId'));
                            else toast.error(t('sessions.copyFailed'));
                          }}
                        >
                          {t('sessions.subagentChip', { id: formatSessionId(s.parentSessionId) })}
                        </span>
                      </div>
                    )}
                    {/* Client-minted conversation id(s): the OTHER half of the
                        mapping (ADR-0002 §1). Line 2, right under the gateway
                        id, so the two id namespaces read as a pair — and sized
                        to the id's own width (~21 mono chars ≈ 151px) rather
                        than to the cell, so the chip's right edge lands on the
                        id's last glyph instead of floating past it. Full value
                        in the tooltip, click copies the complete id, and the
                        detail dialog prints it unclipped. */}
                    {s.clientRefs && s.clientRefs.length > 0 && (
                      <div
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          gap: '4px',
                          marginTop: '3px',
                          minWidth: 0,
                        }}
                      >
                        {s.clientRefs.map(ref => (
                          <span
                            key={`${ref.kind}:${ref.id}`}
                            title={t('sessions.clientRefTooltip', { kind: ref.kind, id: ref.id })}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                              minWidth: 0,
                              maxWidth: '100%',
                              padding: '1px 6px',
                              borderRadius: '4px',
                              background: 'var(--chip-bg)',
                              border: '1px solid var(--divider)',
                              lineHeight: 'var(--leading-14)',
                              verticalAlign: 'middle',
                              cursor: 'copy',
                            }}
                            onClick={async () => {
                              const ok = await copyToClipboard(ref.id);
                              if (ok) toast.success(t('sessions.copiedClientRef'));
                              else toast.error(t('sessions.copyFailed'));
                            }}
                          >
                            <span
                              style={{
                                flex: 'none',
                                fontSize: 'var(--text-3xs)',
                                letterSpacing: '0.08em',
                                textTransform: 'uppercase',
                                color: 'var(--text-dim)',
                              }}
                            >
                              {ref.kind}
                            </span>
                            {/* 15 leading characters + ellipsis is what makes
                                the chip 152px wide — the run of a 21-char
                                gateway id at 12px mono (151px), measured, not
                                guessed. A CSS ellipsis would size the chip to
                                the cell instead (it grows to fit whatever the
                                column allows), which is the alignment the row
                                should NOT have. A trailing separator (UUID
                                hyphen) is dropped so the label ends on a glyph,
                                not on a dangling dash: 56-60 bits, unambiguous
                                between rows. */}
                            <span
                              style={{
                                fontFamily: FONT_MONO,
                                fontSize: 'var(--text-2xs)',
                                color: 'var(--text-dim)',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {ref.id.length > 15
                                ? `${ref.id.slice(0, 15).replace(/-$/, '')}…`
                                : ref.id}
                            </span>
                          </span>
                        ))}
                      </div>
                    )}
                    {/* Title = first user prompt (backend-capped summary);
                        single line, ellipsized, full text in the tooltip. It
                        follows the id pair: the ids identify, the title says
                        what the conversation was about. */}
                    {s.firstUserMessage && (
                      <div
                        title={s.firstUserMessage}
                        style={{
                          marginTop: '3px',
                          fontSize: 'var(--text-xs)',
                          color: 'var(--text-dim)',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          cursor: 'copy',
                        }}
                        onClick={async () => {
                          const ok = await copyToClipboard(s.firstUserMessage!);
                          if (ok) toast.success(t('sessions.copiedPrompt'));
                          else toast.error(t('sessions.copyFailed'));
                        }}
                      >
                        {s.firstUserMessage}
                      </div>
                    )}
                  </td>
                  <td
                    style={{
                      // Tightest horizontal padding of any cell: the column
                      // is only 88px and each side's padding comes straight
                      // out of the badge text (a 14px side leaves ~44px of
                      // name — one ellipsized word). 8px keeps the column
                      // from touching its neighbors while the badge text
                      // gets the width back.
                      // Centered like the head cell declares (`align:
                      // 'center'`): badges ride the flex `justifyContent`
                      // above, but the empty-state dash is plain text and
                      // would otherwise sit left of a centered label.
                      padding: '10px 8px',
                      textAlign: 'center',
                    }}
                  >
                    {(s.apiKeys && s.apiKeys.length > 0) ||
                    (s.clientFamilies && s.clientFamilies.length > 0) ? (
                      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '4px' }}>
                        {s.apiKeys?.map(k => (
                          <span
                            key={k.id}
                            title={t('captures.apiKeyTooltip', { name: k.name, id: k.id })}
                            style={{
                              fontSize: 'var(--text-2xs)',
                              lineHeight: 'var(--leading-14)',
                              // Chip chrome (padding + border) eats into the
                              // 88px column — 4px sides keep the name legible.
                              padding: '1px 4px',
                              borderRadius: '4px',
                              background: 'color-mix(in srgb, var(--accent-emerald) 10%, transparent)',
                              border: '1px solid color-mix(in srgb, var(--accent-emerald) 25%, transparent)',
                              color: 'var(--accent-emerald)',
                              maxWidth: '150px',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {k.name}
                          </span>
                        ))}
                        {s.clientFamilies?.map(f => (
                          <span
                            key={f.id}
                            title={t('sessions.clientTip', { id: f.fingerprints.join(' · ') })}
                            style={{
                              fontSize: 'var(--text-2xs)',
                              lineHeight: 'var(--leading-14)',
                              padding: '1px 4px',
                              borderRadius: '4px',
                              background: 'color-mix(in srgb, var(--accent-violet) 10%, transparent)',
                              border: '1px solid color-mix(in srgb, var(--accent-violet) 25%, transparent)',
                              color: 'var(--accent-violet)',
                              maxWidth: '150px',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {f.id === 'unknown' ? t('sessions.clientOther') : f.label}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <span>{NO_VALUE}</span>
                    )}
                  </td>
                  <td style={{ padding: '10px 14px', fontWeight: 'var(--font-regular)', textAlign: 'center' }}>
                    <ModelRefCell
                      model={s.currentModel}
                      provider={s.currentProvider}
                      tier={<TierBadge s={s} />}
                    />
                    {/* Credential affinity: the operator's label when the
                        registry chain carries one, else the display-safe
                        keyHash prefix (ADR-0002 §3). */}
                    {s.boundKeyHashPrefix && (
                      <span
                        title={t('sessions.boundCredentialTip', {
                          prefix: s.boundKeyHashPrefix,
                          time: s.boundAt ? new Date(s.boundAt).toLocaleString() : '—',
                        })}
                        style={{
                          display: 'block',
                          marginTop: '3px',
                          fontSize: 'var(--text-2xs)',
                          fontFamily: s.boundCredentialLabel || s.boundCredentialMachineLogin ? undefined : FONT_MONO,
                          lineHeight: 'var(--leading-14)',
                          padding: '1px 6px',
                          borderRadius: '4px',
                          background: 'var(--chip-bg)',
                          border: '1px solid var(--card-border)',
                          color: 'var(--text-dim)',
                          fontWeight: 'var(--font-medium)',
                          maxWidth: '100%',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {credentialDisplayName(
                          {
                            label: s.boundCredentialLabel,
                            machineLogin: s.boundCredentialMachineLogin,
                          },
                          { unnamed: `#${s.boundKeyHashPrefix}`, machineLogin: t('op.credentialMachineLogin') },
                        )}
                      </span>
                    )}
                  </td>
                  <td style={{ padding: '10px 14px', textAlign: 'center' }}>
                    <span
                      role="button"
                      title={`${t('sessions.switchTitle')} · ${t('sessions.switchHint')}`}
                      onClick={() => openTimeline(s, false)}
                      style={{
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        fontFamily: FONT_MONO,
                        fontWeight: 'var(--font-regular)',
                        // Color = signal: blue only when switches actually
                        // happened; a zero row stays quiet gray.
                        color: s.switchCount > 0 ? 'var(--accent)' : 'var(--text-dim)',
                      }}
                      onMouseEnter={e => (e.currentTarget.style.textDecoration = 'underline')}
                      onMouseLeave={e => (e.currentTarget.style.textDecoration = 'none')}
                    >
                      <GitBranch size={12} />
                      ×{s.switchCount}
                    </span>
                  </td>
                  <td style={{ padding: '10px 14px', textAlign: 'center' }}>{s.turnCount}</td>
                  <td style={{ padding: '10px 14px', fontFamily: FONT_MONO, textAlign: 'center' }}>
                    {s.traceCount.toLocaleString()}
                  </td>
                  <td
                    style={{
                      padding: '10px 10px',
                      textAlign: 'left',
                      // Same rationale as the speed cell: the 2×2 labels
                      // (In/Cached/Out/Hit) yield width first, so padding is
                      // what gets reclaimed at the 150px floor.
                    }}
                  >
                    {/* Volume: In / Cached / Out / Hit — 1×4 stack, same
                        shape as the speed cell (see .tokens-stat-grid in
                        index.css for why 1×4 beats 2×2 here). A session whose
                        fixed prefix dominates adds a fifth ADVISORY row; the
                        column's height was measured against four, so the fifth
                        stays behind fixedPrefixAdvisory's threshold. */}
                    <div className="tokens-stat-grid">
                      <TokenStatRow
                        label={t('sessions.tokenIn')}
                        value={tokenDisplay(s.inputTokens)}
                        title={s.inputTokens.toLocaleString()}
                      />
                      <TokenStatRow
                        label={t('sessions.tokenCached')}
                        value={tokenDisplay(s.cachedTokens)}
                        title={s.cachedTokens.toLocaleString()}
                        color={s.cachedTokens > 0 ? 'var(--accent-emerald)' : 'var(--text-dim)'}
                      />
                      <TokenStatRow
                        label={t('sessions.tokenOut')}
                        value={tokenDisplay(s.outputTokens)}
                        title={s.outputTokens.toLocaleString()}
                        color="var(--text-muted)"
                      />
                      <TokenStatRow
                        label={t('sessions.tokenHit')}
                        value={
                          s.inputTokens > 0
                            // Integer percent: a half-column is ~60px of room at
                            // ordinary window widths, and one decimal pushes
                            // "100.0%" past it (the row would ellipsize). The
                            // exact rate is in the tooltip.
                            ? `${Math.round((s.cachedTokens / s.inputTokens) * 100)}%`
                            : NO_VALUE
                        }
                        title={
                          s.inputTokens > 0
                            ? t('sessions.cacheHitRate', { pct: ((s.cachedTokens / s.inputTokens) * 100).toFixed(1) })
                            : undefined
                        }
                        color="var(--text-dim)"
                      />
                      {/* Repeated fixed prefix (instructions + tool defs), from the
                          traces' byte measurement — see fixedPrefixAdvisory. */}
                      <FixedPrefixRow s={s} />
                      {/* Cache breakpoints the served wire absorbed (ADR-0053). */}
                      <AbsorbedCacheRow s={s} />
                      {/* Tool-result attachments degraded to an omitted marker (ADR-0054). */}
                      <DegradedToolResultRow s={s} />
                    </div>
                  </td>
                  <td
                    style={{
                      padding: '10px 10px',
                      textAlign: 'left',
                      // Tighter than the default cell: every px of padding
                      // comes out of the four labels — a squeezed label
                      // ellipsizes FIRST (the value never yields), so
                      // reclaiming padding here is what keeps
                      // "TTFT"/output/stall ratio legible at the column's
                      // 140px floor. Same rationale applies to the speed
                      // cell's <td> below (shared shape, shared padding).
                    }}
                  >
                    {/* Industry decomposition of a streamed turn, all three
                        over STREAMED turns only:
                          TTFT  P50 — request start → first streamed chunk
                                (queueing + network + prefill + first decode
                                step; a proxy cannot separate those, so the
                                number is honestly named for the whole path)
                          P95   — the tail. Latency is a distribution: the
                                mean is the one statistic that hides a cold
                                start, which is why no published latency table
                                reports it.
                          Out   — output tokens ÷ decode window (first chunk
                                → stream end), i.e. OTel's time_per_output_token
                                inverted. No "prefill rate" row: prefill is a
                                server-internal measurement this proxy cannot
                                observe, and inventing input÷TTFT would just
                                track cache-hit rate.
                        Each row is one line (TokenStatRow never wraps); a
                        BLANK value when the session never streamed. */}
                    {/* Speed cell — same 1×4 shape as the tokens cell (shared
                        CSS, index.css): TTFT P50 → P95 → output tok/s →
                        stall ratio, one metric per line, label carries the
                        qualifier so the bare value never squeezes it out.
                        Row order never changes — each metric keeps its color
                        and tooltip identity. Blank when never streamed.
                        Layout lives in .tokens-speed-stack, not inline.
                        Each row is one line (TokenStatRow never wraps); the
                        session-id cell sets the row height, four rows do not
                        grow it. */}
                    <div className="tokens-speed-stack">
                      <TokenStatRow
                        // The LABEL carries the unit ("TTFT P50"), the value
                        // stays a bare compact number — the Tokens-cell trick
                        // that keeps every label fully visible in a 140px
                        // column: short values leave the label room; a
                        // value-side suffix ("1.2s (P95)") is what squeezed
                        // the labels out. The full figure + unit + sample
                        // count ride the tooltip.
                        label={`${t('usage.ttft')} P50`}
                        value={s.ttftP50Ms !== undefined ? fmtLatency(s.ttftP50Ms) : NO_VALUE}
                        title={
                          s.ttftP50Ms !== undefined
                            ? `${t('sessions.ttftP50Tip')} · ${t('sessions.samples', { n: String(s.ttftSamples) })}`
                            : t('usage.ttftTip')
                        }
                        color="var(--text-muted)"
                      />
                      <TokenStatRow
                        // Same metric as the row above, tail percentile: the
                        // P50/P95 distinction lives in the LABEL (they sit in
                        // the same 2×2 row, visually paired), the value stays
                        // bare. Below two samples P95 IS P50 — showing the
                        // same number twice reads as a bug, hence a blank.
                        label={`${t('usage.ttft')} P95`}
                        value={
                          s.ttftP95Ms !== undefined && s.ttftSamples >= 2
                            ? fmtLatency(s.ttftP95Ms)
                            : NO_VALUE
                        }
                        title={t('sessions.ttftP95Tip')}
                        color="var(--text-dim)"
                      />
                      <TokenStatRow
                        // Unit (tok/s) rides the LABEL here too — the value
                        // stays a bare compact figure so the label never
                        // ellipsizes; the exact rate + unit + OTel-metric
                        // caveat live in the tooltip.
                        label={`${t('sessions.speedOutput')} ${t('usage.thToks')}`}
                        value={
                          s.genOutputTokens > 0 && s.genMsSum > 0
                            ? formatSpeed(decodeRate(s.genOutputTokens, s.genMsSum))
                            : NO_VALUE
                        }
                        title={
                          s.genOutputTokens > 0 && s.genMsSum > 0
                            ? `${formatSpeed(decodeRate(s.genOutputTokens, s.genMsSum))} ${t('usage.thToks')} · ${t('sessions.speedOutputTip')}`
                            : t('sessions.speedOutputTip')
                        }
                        color="var(--text-muted)"
                      />
                      {/* Perceived stall ratio: share of the decode window
                          spent in ≥1 s pauses. A share (not a longest-gap
                          maximum) so repeated stutters and one long freeze
                          land on the same scale; amber past the threshold
                          announces a choppy session without a tooltip. A
                          BLANK value means no gap was measurable (never
                          streamed, or a single output chunk). */}
                      <TokenStatRow
                        label={t('sessions.speedStallRatio')}
                        value={fmtStallRatio(s.stallRatio)}
                        title={t('sessions.speedStallRatioTip')}
                        color={
                          s.stallRatio !== undefined && s.stallRatio >= STALL_RATIO_WARN
                            ? 'var(--accent-amber)'
                            : 'var(--text-dim)'
                        }
                      />
                    </div>
                  </td>
                  <td
                    style={{
                      padding: '10px 14px',
                      textAlign: 'center',
                      fontFamily: FONT_MONO,
                      // Belt and braces after the width fix: a cost figure with
                      // more digits than the column allows must ellipsize in
                      // place, never spill into the Active column (fixed table
                      // layout does not clip overflowing text by itself).
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      // Unpriced turns make the sum a FLOOR; dim the figure so a
                      // partial total never reads as the session's real spend.
                      color: s.unpricedTurns > 0 ? 'var(--text-dim)' : 'var(--accent-amber)',
                    }}
                    title={
                      s.unpricedTurns > 0
                        ? `${formatCost(s.costUsd)} — ${t('sessions.costUnknownTip')}`
                        : formatCost(s.costUsd)
                    }
                  >
                    {s.unpricedTurns > 0 ? `≥ ${formatCostCompact(s.costUsd)}` : formatCostCompact(s.costUsd)}
                  </td>
                  <td style={{ padding: '10px 8px', color: 'var(--text-dim)', textAlign: 'center' }}>
                    <LastActiveCell at={s.lastActiveAt} />
                  </td>
                  <td
                  style={{
                    ...stickyBodyCell,
                    padding: '10px 12px',
                    // Flex row: the icons must never wrap — a wrapped pair
                    // doubles every row's height.
                  }}
                >
                    <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '12px' }}>
                    <span
                      role="button"
                      aria-label={t('sessions.viewDetail')}
                      title={t('sessions.viewDetail')}
                      onClick={() => openTimeline(s, true)}
                      style={{
                        color: 'var(--text-dim)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        cursor: 'pointer',
                      }}
                      onMouseEnter={e => (e.currentTarget.style.color = 'var(--accent)')}
                      onMouseLeave={e => (e.currentTarget.style.color = 'var(--text-dim)')}
                    >
                      <Eye size={13} />
                    </span>
                    <span
                      role="button"
                      aria-label={t('sessions.viewUsage')}
                      title={t('sessions.viewUsage')}
                      onClick={() => navigate(`/usage?session=${encodeURIComponent(s.id)}`)}
                      style={{
                        color: 'var(--text-dim)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        cursor: 'pointer',
                      }}
                      onMouseEnter={e => (e.currentTarget.style.color = 'var(--accent)')}
                      onMouseLeave={e => (e.currentTarget.style.color = 'var(--text-dim)')}
                    >
                      <BarChart3 size={13} />
                    </span>
                    <span
                      role="button"
                      aria-label={t('sessions.deleteSession')}
                      title={t('sessions.deleteSession')}
                      onClick={() => deleteOne(s)}
                      style={{
                        color: 'var(--text-dim)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        cursor: 'pointer',
                      }}
                      onMouseEnter={e => (e.currentTarget.style.color = 'var(--accent-rose)')}
                      onMouseLeave={e => (e.currentTarget.style.color = 'var(--text-dim)')}
                    >
                      <Trash2 size={13} />
                    </span>
                    {captureOn && (
                      <span
                        role="button"
                        aria-label={t('sessions.jumpToCapture')}
                        title={t('sessions.jumpToCapture')}
                        onClick={() => navigate(`/captures?session=${encodeURIComponent(s.id)}`)}
                        style={{
                          color: 'var(--text-dim)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          cursor: 'pointer',
                        }}
                        onMouseEnter={e => (e.currentTarget.style.color = 'var(--accent)')}
                        onMouseLeave={e => (e.currentTarget.style.color = 'var(--text-dim)')}
                      >
                        <Archive size={13} />
                      </span>
                    )}
                    {/* Direct entry to the message-level transcript + handoff
                        (ADR-0039) — its OWN dialog. Without this the feature was
                        reachable only by scrolling the request-detail dialog past
                        two expanded cards, which read as "not implemented". */}
                    <span
                      role="button"
                      aria-label={t('sessions.openMessages')}
                      title={t('sessions.openMessages')}
                      onClick={() => void openMessages(s)}
                      style={{
                        color: 'var(--text-dim)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        cursor: 'pointer',
                      }}
                      onMouseEnter={e => (e.currentTarget.style.color = 'var(--accent)')}
                      onMouseLeave={e => (e.currentTarget.style.color = 'var(--text-dim)')}
                    >
                      <MessagesSquare size={13} />
                    </span>
                    </span>
                  </td>
                </tr>
              ))}
      </ScrollTable>
      ) : (
        <SessionCardList
          rows={listRows}
          collapsedBranches={collapsedBranches}
          onToggleBranch={toggleBranch}
          captureOn={captureOn}
          empty={
            filter
              ? t('sessions.filterEmpty')
              : hideSubagents
                ? t('sessions.emptySubagentsHidden')
                : hideOneShot
                  ? t('sessions.emptyOneShotHidden')
                  : t('sessions.emptySessions')
          }
          onViewDetail={s => openTimeline(s, true)}
          onViewSwitches={s => openTimeline(s, false)}
          onViewUsage={s => navigate(`/usage?session=${encodeURIComponent(s.id)}`)}
          onJumpCapture={s => navigate(`/captures?session=${encodeURIComponent(s.id)}`)}
          onOpenMessages={s => void openMessages(s)}
          onDelete={deleteOne}
        />
      )}
      <div style={{ padding: '0 14px' }}>
        <Pagination
          page={page}
          pageSize={pageSize}
          total={total}
          onChange={setPage}
          disabled={loading}
          showSummary
          pageSizeOptions={PAGE_SIZES}
          onPageSizeChange={(s) => { setPageSize(s); setPage(1); }}
        />
      </div>

      {/* Model-switch timeline modal (fetched on demand per session). The
          shared Dialog shell portals to document.body — the page root .card's
          backdrop-filter would otherwise make itself the containing block
          for fixed descendants and size the scrim to the card. */}
      {timeline && (
        <Dialog
          title={
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <GitBranch size={16} color="var(--accent)" />
              {t('sessions.detailTitle')}
            </span>
          }
          subtitle={
            // The lines are DIRECT children of the Dialog's subtitle slot, which
            // owns the multi-line rhythm (flex column, gap 4, text-xs, dim,
            // leading-normal — Dialog.tsx), the same convention
            // CatalogSourcesPage's subtitle uses. The first-prompt line used to
            // sit here as the stack's last entry: 4px under the id line but
            // 12px + the card's own padding above the summary grid, so it read
            // as an orphan floating over the card. It is summary data, so it
            // lives inside the card now (always visible, outside the
            // collapsible grid).
            <>
              <span style={{ fontFamily: FONT_MONO, wordBreak: 'break-all' }}>
                {/* Same minting-side marker as the table row, IN FRONT of the id
                    for the same reason (it labels the value that follows). The
                    dialog keeps the WORD beside the icon: it is where the
                    operator decides whether the id's length is the client's
                    choice or the gateway's, and a bare tooltip would hide it. */}
                {timeline.session.idSource && (
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      marginRight: 8,
                      verticalAlign: 'middle',
                    }}
                  >
                    <IdSourceBadge source={timeline.session.idSource} t={t} />
                    <span
                      style={{
                        fontFamily: 'inherit',
                        fontSize: 'var(--text-2xs)',
                        letterSpacing: '0.08em',
                        textTransform: 'uppercase',
                        color:
                          timeline.session.idSource === 'client'
                            ? 'var(--accent)'
                            : 'var(--text-dim)',
                      }}
                    >
                      {t(
                        timeline.session.idSource === 'client'
                          ? 'sessions.idSourceClient'
                          : 'sessions.idSourceGateway'
                      )}
                    </span>
                  </span>
                )}
                {timeline.session.id}
              </span>
              {/* The row can only afford a truncated prefix of a client-minted
                  conversation id; this dialog is where the FULL value is
                  readable and copyable (ADR-0002 §1). */}
              {timeline.session.clientRefs?.map(ref => (
                <span
                  key={`${ref.kind}:${ref.id}`}
                  title={t('sessions.clientRefTooltip', { kind: ref.kind, id: ref.id })}
                  style={{ cursor: 'copy', fontFamily: FONT_MONO, wordBreak: 'break-all' }}
                  onClick={async () => {
                    const ok = await copyToClipboard(ref.id);
                    if (ok) toast.success(t('sessions.copiedClientRef'));
                    else toast.error(t('sessions.copyFailed'));
                  }}
                >
                  {ref.kind} · {ref.id}
                </span>
              ))}
              {timeline.session.parentSessionId && (
                <span
                  title={t('sessions.subagentChipTip', {
                    agent: timeline.session.agentId ?? '—',
                    parent: timeline.session.parentSessionId,
                  })}
                  style={{ cursor: 'copy', fontFamily: FONT_MONO, wordBreak: 'break-all' }}
                  onClick={async () => {
                    const ok = await copyToClipboard(timeline.session.parentSessionId!);
                    if (ok) toast.success(t('sessions.copiedSessionId'));
                    else toast.error(t('sessions.copyFailed'));
                  }}
                >
                  {t('sessions.subagentChip', {
                    id: formatSessionId(timeline.session.parentSessionId),
                  })}
                </span>
              )}
            </>
          }
          onClose={() => setTimeline(null)}
          closeLabel={t('common.close')}
          // 1080 − 2×20 card padding fits the request grid's ~1008px of
          // column minima with the right padding intact. Expanded keeps a
          // 10% viewport margin on all sides (90vw × 90vh) instead of the
          // viewport-filling `full` mode.
          width={1080}
          // BOTH modes are fixed-height: the detail card flex-fills the body
          // and the table viewport is the ONE scroller (pager sits inside the
          // card, always at the dialog's bottom edge). Expand only widens —
          // never changes the scrolling mechanism.
          maxSize={detailFull ? { width: '90vw', height: '90vh' } : { height: '88vh' }}
          headerActions={
            <button
              type="button"
              className="btn btn-sm"
              style={{ display: 'flex', alignItems: 'center', height: 24, padding: '0 6px' }}
              onClick={() => setDetailFull(f => !f)}
              title={detailFull ? t('captures.collapse') : t('captures.expand')}
              aria-label={detailFull ? t('captures.collapse') : t('captures.expand')}
            >
              {detailFull ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
          }
        >
            {/* Session summary card. The dialog used to open on an id and a
                switch trail — every quantity the list row showed (model, tier,
                tokens, cost, and the streamed-only TTFT percentiles + output
                speed) disappeared exactly when the session was inspected.

                Shape: a FIXED 6-track grid, not a flex-wrap strip. Content-
                sized cells were what made the old block look ragged (each cell
                wrapped at its own width, so rows never lined up). Wide figures
                share a row as dot-separated series, so every track has one
                value line and the card reads as a 2×6 matrix.

                Collapsible: the whole card is reference data, and an operator
                who opened the dialog to read the request table does not need it
                taking a third of the body. */}
            <div
              style={{
                border: '1px solid var(--divider)',
                borderRadius: 8,
                background: 'color-mix(in srgb, var(--card-bg), var(--bg))',
                overflow: 'hidden',
                // The Dialog body is a flex COLUMN, so every card is a flex item
                // and would be shrunk (flex-shrink defaults to 1) whenever the
                // body is height-capped — `overflow: hidden` then silently clips
                // the grid. `0 0 auto` keeps each card at content height; the
                // request-detail card below is the only one that may flex-fill.
                flex: '0 0 auto',
              }}
            >
              <button
                type="button"
                aria-expanded={timeline.summaryOpen}
                onClick={() => setTimeline(cur => (cur ? { ...cur, summaryOpen: !cur.summaryOpen } : cur))}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  width: '100%',
                  padding: '9px 12px',
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  color: 'var(--text-dim)',
                  fontSize: 'var(--text-2xs)',
                  fontWeight: 'var(--font-bold)',
                  textTransform: 'uppercase',
                  letterSpacing: 'var(--tracking-label)',
                  textAlign: 'left',
                }}
              >
                {timeline.summaryOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <span>{t('sessions.summaryTitle')}</span>
                {!timeline.summaryOpen && (
                  <span
                    style={{
                      marginLeft: 'auto',
                      fontFamily: FONT_MONO,
                      fontSize: 'var(--text-xs)',
                      textTransform: 'none',
                      letterSpacing: 0,
                      color: 'var(--text-muted)',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {modelFullRef(timeline.session.currentModel, timeline.session.currentProvider)}
                    {timeline.session.ttftP50Ms !== undefined
                      ? ` · ${t('usage.ttft')} ${fmtLatency(timeline.session.ttftP50Ms)}`
                      : ''}
                  </span>
                )}
              </button>
              {/* Session title (first user prompt, backend-capped): the list row
                  shows an ellipsized single line, and this dialog is where the
                  operator confirms what the conversation was about before
                  reading the trail. It lives inside the card but OUTSIDE the
                  collapsible grid, so it stays visible whether the summary is
                  open or collapsed (it used to sit in the subtitle, where the
                  gap below it read as an orphan, and then in the grid, where
                  collapsing the card hid it entirely). No label — the mono
                  quote is self-evident. Same copy affordance as the row's.

                  Open vs collapsed is the read-depth signal: a collapsed card
                  stays compact (single ellipsized line), while an open card is
                  asking to be READ, so the title wraps to its full capped text
                  instead of hiding the part the operator opened the dialog to
                  see. */}
              {timeline.session.firstUserMessage && (
                <div style={{ padding: '2px 12px 9px', minWidth: 0 }}>
                  <span
                    title={timeline.session.firstUserMessage}
                    style={{
                      display: 'block',
                      cursor: 'copy',
                      fontFamily: FONT_MONO,
                      fontSize: 'var(--text-sm)',
                      whiteSpace: timeline.summaryOpen ? 'pre-wrap' : 'nowrap',
                      overflow: timeline.summaryOpen ? 'visible' : 'hidden',
                      textOverflow: timeline.summaryOpen ? 'clip' : 'ellipsis',
                      overflowWrap: 'anywhere',
                    }}
                    onClick={async () => {
                      const ok = await copyToClipboard(timeline.session.firstUserMessage!);
                      if (ok) toast.success(t('sessions.copiedPrompt'));
                      else toast.error(t('sessions.copyFailed'));
                    }}
                  >
                    {timeline.session.firstUserMessage}
                  </span>
                </div>
              )}
              {timeline.summaryOpen && (
                <div style={{ padding: '2px 12px 14px' }}>
                  {/* One bordered Descriptions list: label cell + value cell per
                      metric, so the block reads as a table (the shape users
                      already know from every detail drawer) instead of the old
                      scattered stat tiles whose tracks were sized by content.
                      Tokens and Speed each merge their four sub-metrics into
                      ONE value cell — they are one fact each (token split,
                      latency profile), not eight separate fields. */}
                  <Descriptions
                    column={2}
                    items={[
                      {
                        key: 'model',
                        label: t('sessions.thCurrent'),
                        span: 2,
                        children: (
                          <span
                            title={modelFullRef(timeline.session.currentModel, timeline.session.currentProvider)}
                            style={{
                              fontFamily: FONT_MONO,
                              fontSize: 'var(--text-sm)',
                              fontWeight: 'var(--font-regular)',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              minWidth: 0,
                            }}
                          >
                            {modelFullRef(timeline.session.currentModel, timeline.session.currentProvider)}
                          </span>
                        ),
                      },
                      {
                        key: 'tier',
                        label: t('sessions.thTier'),
                        children: <TierBadge s={timeline.session} />,
                      },
                      {
                        key: 'cost',
                        label: t('sessions.thCost'),
                        children: (
                          <span
                            style={{
                              fontFamily: FONT_MONO,
                              fontWeight: 'var(--font-regular)',
                              color: 'var(--accent-amber)',
                              fontSize: 'var(--text-sm)',
                            }}
                          >
                            {timeline.session.unpricedTurns > 0 ? `≥ ${formatCost(timeline.session.costUsd)}` : formatCost(timeline.session.costUsd)}
                          </span>
                        ),
                      },
                      // Per-model split of the same total (backend aggregate,
                      // trace-derived). Rendered ONLY for a genuinely mixed
                      // session — a single-model session's card stays exactly
                      // as it was, and the backend omits the field entirely.
                      ...(timeline.session.byModel && timeline.session.byModel.length > 1
                        ? [(() => {
                            const rows = timeline.session.byModel!;
                            // Shares are meaningful only when every model has a
                            // price; with an unpriced one the denominator is a
                            // floor, so the percentage is withheld outright.
                            const allPriced = rows.every((r) => r.unpricedRequests === 0);
                            const pricedTotal = rows.reduce((n, r) => n + r.costUsd, 0);
                            return {
                              key: 'costByModel',
                              label: t('sessions.thCostByModel'),
                              span: 2,
                              children: (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, width: '100%' }}>
                                  {rows.map((r) => {
                                    const share =
                                      allPriced && pricedTotal > 0
                                        ? Math.round((r.costUsd / pricedTotal) * 100)
                                        : null;
                                    return (
                                      <div
                                        key={r.model}
                                        style={{
                                          display: 'flex',
                                          alignItems: 'center',
                                          gap: 10,
                                          minWidth: 0,
                                          fontFamily: FONT_MONO,
                                          fontSize: 'var(--text-xs)',
                                        }}
                                      >
                                        <span
                                          title={r.model}
                                          style={{
                                            flex: '1 1 auto',
                                            minWidth: 0,
                                            overflow: 'hidden',
                                            textOverflow: 'ellipsis',
                                            whiteSpace: 'nowrap',
                                          }}
                                        >
                                          {r.model}
                                        </span>
                                        <span style={{ color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
                                          {t('sessions.modelReqCount', { n: r.requests })}
                                        </span>
                                        {r.unpricedRequests > 0 && (
                                          <span style={{ color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
                                            {t('sessions.modelUnpriced', { n: r.unpricedRequests })}
                                          </span>
                                        )}
                                        <span
                                          title={
                                            r.unpricedRequests > 0
                                              ? `${formatCost(r.costUsd)} — ${t('sessions.costUnknownTip')}`
                                              : formatCost(r.costUsd)
                                          }
                                          style={{
                                            color:
                                              r.unpricedRequests > 0 ? 'var(--text-dim)' : 'var(--accent-amber)',
                                            fontWeight: 'var(--font-regular)',
                                            whiteSpace: 'nowrap',
                                          }}
                                        >
                                          {r.unpricedRequests > 0
                                            ? `≥ ${formatCostCompact(r.costUsd)}`
                                            : formatCostCompact(r.costUsd)}
                                        </span>
                                        {share !== null && (
                                          <span
                                            style={{
                                              color: 'var(--text-dim)',
                                              width: 34,
                                              textAlign: 'right',
                                              whiteSpace: 'nowrap',
                                            }}
                                          >
                                            {share}%
                                          </span>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              ),
                            };
                          })()]
                        : []),
                      {
                        key: 'requests',
                        label: t('sessions.thRequests'),
                        children: (
                          <span style={{ fontFamily: FONT_MONO, fontWeight: 'var(--font-regular)', fontSize: 'var(--text-sm)' }}>
                            {timeline.session.traceCount.toLocaleString()}
                          </span>
                        ),
                      },
                      {
                        key: 'turns',
                        label: t('sessions.thTurns'),
                        title: t('sessions.thTurnsTip'),
                        children: (
                          <span style={{ fontFamily: FONT_MONO, fontWeight: 'var(--font-regular)', fontSize: 'var(--text-sm)' }}>
                            {timeline.session.turnCount.toLocaleString()}
                          </span>
                        ),
                      },
                      {
                        key: 'protocol',
                        label: t('sessions.colProtocol'),
                        title: t('sessions.firstRequestTip'),
                        span: 2,
                        children: (() => {
                          const first = detailDesc
                            ? timeline.traces[timeline.traces.length - 1]
                            : timeline.traces[0];
                          // A conversation may switch protocol mid-flight (the
                          // playground does exactly that on one session), so the
                          // first-request badge must never imply the whole session.
                          const wires = [...new Set(timeline.traces.map((tr) => tr.request?.inboundWire))];
                          const wireCount = wires.filter((w) => w !== undefined).length;
                          const hasWire =
                            first?.request?.inboundWire !== undefined || first?.execution.wireKind !== undefined;
                          const hasStream =
                            first?.request?.clientStream !== undefined || first?.execution.upstreamStream !== undefined;
                          if (!first || (!hasWire && !hasStream)) {
                            return <span style={{ fontSize: 'var(--text-sm)' }}>{NO_VALUE}</span>;
                          }
                          return (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              {hasStream && (
                                <StreamMap
                                  client={first.request?.clientStream}
                                  upstream={
                                    first.execution.upstreamStream === undefined
                                      ? undefined
                                      : first.execution.upstreamStream === 'sse'
                                  }
                                  tip={[t('sessions.inboundStreamTip'), t('sessions.outboundStreamTip')].join('\n')}
                                />
                              )}
                              {hasWire && (
                                <ProtocolMap
                                  inbound={first.request?.inboundWire}
                                  outbound={first.execution.wireKind}
                                  tip={t('sessions.protocolTip')}
                                />
                              )}
                              {wireCount > 1 && (
                                <span
                                  title={`${t('sessions.protocolMixedTip')}
${wires.filter((w) => w !== undefined).join(' · ')}`}
                                  style={{ color: 'var(--text-dim)', fontSize: 'var(--text-2xs)' }}
                                >
                                  {t('sessions.protocolMixed')}
                                </span>
                              )}
                              <span style={{ color: 'var(--text-dim)', fontSize: 'var(--text-2xs)' }}>
                                {t('sessions.firstRequestLabel')}
                              </span>
                            </div>
                          );
                        })(),
                      },
                      {
                        key: 'tokens',
                        label: t('sessions.thTokens'),
                        span: 2,
                        children: (
                          <SummarySeries
                            items={[
                              {
                                key: 'in',
                                node: (
                                  <SummaryStat
                                    label={t('sessions.tokenIn')}
                                    value={tokenDisplay(timeline.session.inputTokens)}
                                    title={timeline.session.inputTokens.toLocaleString()}
                                  />
                                ),
                              },
                              {
                                key: 'cached',
                                node: (
                                  <SummaryStat
                                    label={t('sessions.tokenCached')}
                                    value={tokenDisplay(timeline.session.cachedTokens)}
                                    title={timeline.session.cachedTokens.toLocaleString()}
                                    color={timeline.session.cachedTokens > 0 ? 'var(--accent-emerald)' : 'var(--text-dim)'}
                                  />
                                ),
                              },
                              {
                                key: 'out',
                                node: (
                                  <SummaryStat
                                    label={t('sessions.tokenOut')}
                                    value={tokenDisplay(timeline.session.outputTokens)}
                                    title={timeline.session.outputTokens.toLocaleString()}
                                    color="var(--text-muted)"
                                  />
                                ),
                              },
                              {
                                key: 'hit',
                                node: (
                                  <SummaryStat
                                    label={t('sessions.tokenHit')}
                                    value={
                                      timeline.session.inputTokens > 0
                                        ? `${Math.round((timeline.session.cachedTokens / timeline.session.inputTokens) * 100)}%`
                                        : NO_VALUE
                                    }
                                    title={
                                      timeline.session.inputTokens > 0
                                        ? t('sessions.cacheHitRate', {
                                            pct: ((timeline.session.cachedTokens / timeline.session.inputTokens) * 100).toFixed(1),
                                          })
                                        : undefined
                                    }
                                    color="var(--text-dim)"
                                  />
                                ),
                              },
                            ]}
                          />
                        ),
                      },
                      {
                        key: 'speed',
                        label: t('sessions.thSpeed'),
                        title: t('sessions.thSpeedTip'),
                        span: 2,
                        children: (
                          <SummarySeries
                            items={[
                              {
                                key: 'ttft',
                                node: (
                                  <SummaryStat
                                    label={t('usage.ttft')}
                                    value={
                                      timeline.session.ttftP50Ms !== undefined ? fmtLatency(timeline.session.ttftP50Ms) : NO_VALUE
                                    }
                                    title={
                                      timeline.session.ttftP50Ms !== undefined
                                        ? `${t('sessions.ttftP50Tip')} · ${t('sessions.samples', { n: String(timeline.session.ttftSamples) })}`
                                        : t('usage.ttftTip')
                                    }
                                    color="var(--text-muted)"
                                  />
                                ),
                              },
                              {
                                key: 'p95',
                                node: (
                                  <SummaryStat
                                    label={t('usage.ttft')}
                                    value={
                                      timeline.session.ttftP95Ms !== undefined && timeline.session.ttftSamples >= 2
                                        ? `${fmtLatency(timeline.session.ttftP95Ms)} ${t('sessions.speedP95')}`
                                        : NO_VALUE
                                    }
                                    title={t('sessions.ttftP95Tip')}
                                    color="var(--text-dim)"
                                  />
                                ),
                              },
                              {
                                key: 'rate',
                                node: (
                                  <SummaryStat
                                    label={t('sessions.speedDecode')}
                                    value={
                                      timeline.session.genOutputTokens > 0 && timeline.session.genMsSum > 0
                                        ? `${formatSpeed(decodeRate(timeline.session.genOutputTokens, timeline.session.genMsSum))} ${t('usage.thToks')}`
                                        : NO_VALUE
                                    }
                                    title={t('sessions.speedOutputTip')}
                                    color="var(--text-muted)"
                                  />
                                ),
                              },
                              {
                                key: 'silent',
                                node: (
                                  <SummaryStat
                                    label={t('sessions.speedStallRatio')}
                                    value={fmtStallRatio(timeline.session.stallRatio)}
                                    title={t('sessions.speedStallRatioTip')}
                                    color={
                                      timeline.session.stallRatio !== undefined &&
                                      timeline.session.stallRatio >= STALL_RATIO_WARN
                                        ? 'var(--accent-amber)'
                                        : 'var(--text-dim)'
                                    }
                                  />
                                ),
                              },
                            ]}
                          />
                        ),
                      },
                    ]}
                  />
                </div>
              )}
            </div>
            {/* Message-level conversation and handoff live in their OWN dialog
                (`openMessages`), not as cards here: the two surfaces answer
                different questions, and stacking them produced a scroller
                inside a scroller with the transcript pushed below two expanded
                cards. */}
            {/* Model-switch trail — the SAME card shell as the summary above
                (border + rounded + fold header), because it was the only
                section floating loose inside the dialog body. Its header is a
                real button so the fold is keyboard-operable, and it carries the
                switch count on the right the way the list column does. */}
            <div
              style={{
                border: '1px solid var(--divider)',
                borderRadius: 8,
                background: 'color-mix(in srgb, var(--card-bg), var(--bg))',
                overflow: 'hidden',
                // Content-height like the summary card — see the flex note there.
                flex: '0 0 auto',
              }}
            >
              <button
                type="button"
                aria-expanded={timeline.trailOpen}
                onClick={() => setTimeline(cur => (cur ? { ...cur, trailOpen: !cur.trailOpen } : cur))}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  width: '100%',
                  padding: '9px 12px',
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  color: 'var(--text-dim)',
                  fontSize: 'var(--text-2xs)',
                  fontWeight: 'var(--font-bold)',
                  textTransform: 'uppercase',
                  letterSpacing: 'var(--tracking-label)',
                  textAlign: 'left',
                }}
              >
                {timeline.trailOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <span>{t('sessions.switchTitle')}</span>
                <span
                  style={{
                    marginLeft: 'auto',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    fontFamily: FONT_MONO,
                    fontSize: 'var(--text-xs)',
                    textTransform: 'none',
                    letterSpacing: 0,
                    color: timeline.session.switchCount > 0 ? 'var(--accent)' : 'var(--text-dim)',
                  }}
                >
                  <GitBranch size={11} />×{timeline.session.switchCount}
                </span>
              </button>
              {timeline.trailOpen && (
                <div style={{ padding: '2px 12px 14px' }}>
                  {timeline.events.length === 0 ? (
                    <p style={{ fontSize: 'var(--text-md)', color: 'var(--text-dim)', margin: 0 }}>{t('sessions.switchEmpty')}</p>
                  ) : (
              <>
              {/* Legend, not a header ornament: the chip explains why the rows
                  BELOW omit `provider/`, so it belongs with them (and only
                  exists while they are visible). It also keeps the fold header
                  to two things — title and count. */}
              {providerNs && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    marginBottom: 10,
                    fontSize: 'var(--text-2xs)',
                    color: 'var(--text-dim)',
                  }}
                >
                  <ProviderNsChip ns={providerNs} />
                  <span>{t('sessions.switchPrefixLegend')}</span>
                </div>
              )}
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '12px',
                  // Spine: rows read as one chronological trail, the per-row
                  // dot carries the badge's kind color.
                  borderLeft: '2px solid var(--divider)',
                  paddingLeft: '16px',
                  marginLeft: '4px',
                }}
              >
                {timeline.events.map((ev, i) => {
                  // A detail that merely restates the transition (the gateway's
                  // raw reason can be the bare target ref) is pure noise.
                  const detail =
                    ev.detail && ev.detail !== ev.to && ev.detail !== `${ev.from} → ${ev.to}` ? ev.detail : undefined;
                  // judge decision identity lives in the tooltip only (suffix line) —
                  // an inline model id reads like reverse inference.
                  const detailTip =
                    ev.tieredDetail?.model && detail
                      ? `${detail}\n${t('routing.reason.decisionModel', { model: ev.tieredDetail.model })}`
                      : detail;
                  return (
                    <div
                      key={i}
                      style={{
                        display: 'flex',
                        alignItems: 'baseline',
                        gap: '10px',
                        fontSize: 'var(--text-sm)',
                        flexWrap: 'wrap',
                        position: 'relative',
                      }}
                    >
                      <span
                        aria-hidden
                        style={{
                          position: 'absolute',
                          // 6px dot centered on the 2px spine: row content
                          // starts 18px from the container edge (2 border +
                          // 16 padding), so left edge = 1 - 3 - 18 = -20.
                          left: -20,
                          top: 4,
                          width: 6,
                          height: 6,
                          borderRadius: '50%',
                          background: SWITCH_DOT[ev.kind],
                        }}
                      />
                      <span style={{ fontFamily: FONT_MONO, color: 'var(--text-dim)', minWidth: 68 }}>
                        {new Date(ev.at).toLocaleTimeString()}
                      </span>
                      <span className={'badge' + (SWITCH_BADGE[ev.kind] ? ` ${SWITCH_BADGE[ev.kind]}` : '')}>
                        {t(SWITCH_LABEL[ev.kind])}
                      </span>
                      <span
                        title={providerNs ? (ev.from ? `${ev.from} → ${ev.to}` : ev.to) : undefined}
                        style={{ fontWeight: 'var(--font-semibold)', fontFamily: FONT_MONO }}
                      >
                        {ev.from ? <><span style={{ color: 'var(--text-dim)' }}>{shortModel(providerNs, ev.from)}</span>{' → '}</> : null}
                        {shortModel(providerNs, ev.to)}
                      </span>
                      {detail && (
                        <span
                          style={{ color: 'var(--text-dim)', fontSize: 'var(--text-xs)', flexBasis: '100%', wordBreak: 'break-word' }}
                          title={detailTip}
                        >
                          {ev.tieredDetail ? (
                            <>
                              {ev.tieredDetail.pre}
                              <span
                                className={`badge ${TIER_BADGE[ev.tieredDetail.tier as SessionRecord['maxTier']] ?? ''}`}
                                style={{ margin: '0 3px' }}
                              >
                                {TIER_LABEL[ev.tieredDetail.tier as SessionRecord['maxTier']]
                                  ? t(TIER_LABEL[ev.tieredDetail.tier as SessionRecord['maxTier']])
                                  : ev.tieredDetail.tier}
                              </span>
                              {ev.tieredDetail.post}
                            </>
                          ) : (
                            detail
                          )}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
              </>
                  )}
                </div>
              )}
            </div>
            {/* Per-request detail, TWO views of the same rows: the default
                TURN TREE groups one band per write-time `turnIndex` (ADR-0024)
                with its exchanges as children — an agent turn is a parent with
                N continuation hops, not N unrelated rows — and the flat view
                is the whole recorded list on one grid. Third card in the same
                shell as the two above — a separated block, so the dialog reads
                as three stacked panels instead of one panel plus two loose
                sections. */}
            {timeline.traces.length > 0 && (<>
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
                flex: timeline.detailOpen ? '1 1 0' : '0 0 auto',
                minHeight: 0,
              }}>
                <div
                  role="button"
                  tabIndex={0}
                  aria-expanded={timeline.detailOpen}
                  onClick={() => setTimeline(cur => (cur ? { ...cur, detailOpen: !cur.detailOpen } : cur))}
                  onKeyDown={e => {
                    if (e.key !== 'Enter' && e.key !== ' ') return;
                    e.preventDefault();
                    setTimeline(cur => (cur ? { ...cur, detailOpen: !cur.detailOpen } : cur));
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '9px 12px',
                    fontSize: 'var(--text-2xs)',
                    fontWeight: 'var(--font-bold)',
                    textTransform: 'uppercase',
                    letterSpacing: 'var(--tracking-label)',
                    color: 'var(--text-dim)',
                    cursor: 'pointer',
                    userSelect: 'none',
                  }}
                >
                  {timeline.detailOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>
                    {t('sessions.requestsTitle', {
                      count: modelFiltered ? `${visibleTraces.length}/${timeline.traces.length}` : timeline.traces.length,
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
                    {detailView === 'tree' ? <Rows3 size={12} /> : <ListTree size={12} />}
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
                      setDetailDesc(d => !d);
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
                    {detailDesc ? <ArrowDownWideNarrow size={12} /> : <ArrowUpNarrowWide size={12} />}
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
                    <ChevronsUpDown size={12} />
                  </button>
                  )}
                </div>
                {/* Model filter for the detail rows — the app-wide chip
                    control, shown only when the session actually mixed
                    models. Single-select; re-clicking the active chip returns
                    to all. It filters ONLY this panel: the summary card and
                    the switch trail always describe the whole session. */}
                {timeline.detailOpen && detailModels.length > 1 && (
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
                {timeline.detailOpen && (
                <ScrollTable
                  // Open: the body is this card's flex-fill scroll region —
                  // the ONE scroller in the dialog (vertical AND horizontal).
                  // ScrollTable keeps the head OUTSIDE it, so rows never slide
                  // under a floating header — the hand-rolled grid this
                  // replaced put the header inside its own scroller and lost
                  // it as soon as the list scrolled.
                  fill={timeline.detailOpen}
                  columns={detailColumns}
                  // Floor = the declared tracks plus a readable minimum for the
                  // one elastic (prompt) column; below it the body scrolls
                  // sideways instead of crushing every column into an ellipsis.
                  // The fixed tracks other than the protocol column total
                  // 1156px; reserve another 220px for the prompt.
                  minWidth={1156 + DETAIL_PROTOCOL_WIDTH + 220}
                  headCellStyle={{ padding: '6px 8px', textAlign: 'center' }}
                  // The card already draws the frame: the table drops its own
                  // border/radius and insets to the card padding instead, so
                  // there is one rectangle per section, not a box in a box.
                  style={{ border: 'none', borderRadius: 0, margin: '0 12px 12px' }}
                >
                  {detailView === 'flat'
                    ? (detailDesc ? [...visibleTraces].reverse() : visibleTraces).map(renderTraceRow)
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
                                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                              </span>
                              <span style={{ fontFamily: FONT_MONO, fontWeight: 'var(--font-bold)', flexShrink: 0 }}>
                                {g.turnIndex === null
                                  ? t('sessions.noTurnGroup')
                                  : t('captures.turnOrdinal', { n: g.turnIndex })}
                              </span>
                              <span
                                title={`${new Date(g.start).toLocaleString()} – ${new Date(g.end).toLocaleString()}`}
                                style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', flexShrink: 0, whiteSpace: 'nowrap' }}
                              >
                                {new Date(g.start).toLocaleTimeString()} – {new Date(g.end).toLocaleTimeString()}
                                {g.end > g.start ? ` · ${fmtDur(g.end - g.start)}` : ''}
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
                        {open && g.traces.map(renderTraceRow)}
                      </React.Fragment>
                    );
                  })}
                </ScrollTable>
                )}
              </div>
            </>)}
        </Dialog>
      )}

      {/* Message / transcript dialog (ADR-0039) — its own surface. Two parts:
          the message-level list/tree of what was SAID, and the handoff card that
          turns this conversation into a NEW session in pi/omp/opencode. Kept
          separate from the request-detail dialog above because stacking the two
          produced a scroller inside a scroller. */}
      {messagesFor && (
        <Dialog
          title={
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <MessagesSquare size={16} color="var(--accent)" />
              {t('sessions.messagesDialogTitle')}
            </span>
          }
          subtitle={
            <span style={{ fontFamily: FONT_MONO, wordBreak: 'break-all' }}>{messagesFor.id}</span>
          }
          // JSONL export lives in the HEADER, not the footer: it is a read-plane
          // action on the transcript (download a copy), while the footer is the
          // handoff pipeline's own row. The SAME session file a pi/omp migration
          // would write — downloaded instead of filed under the client's home.
          // OpenCode has no JSONL session format, so it exports the pi flavor
          // (the canonical one).
          headerActions={
            messageTree && !messageTree.incomplete ? (
              <button
                ref={exportBtnRef}
                type="button"
                className="btn btn-sm"
                style={{ display: 'inline-flex', alignItems: 'center' }}
                disabled={!handoffDir}
                data-tip={handoffDir ? t('sessions.handoffExportHint') : undefined}
                title={!handoffDir ? t('sessions.handoffPickProjectFirst') : undefined}
                aria-label={t('sessions.handoffExport')}
                onClick={() => {
                  // Compact asks for its summarizer at click time, anchored to
                  // THIS button: the pick runs the export, nothing is parked in
                  // the footer.
                  if (handoffMode === 'compact') openSummarizer('export', exportBtnRef.current);
                  else void runExport();
                }}
              >
                <Download size={13} />
              </button>
            ) : undefined
          }
          onClose={() => {
            closeModeMenu();
            closeSummarizer();
            setMessagesFor(null);
          }}
          closeLabel={t('common.close')}
          width={960}
          maxSize={{ height: '88vh' }}
          // Handoff lives in the dialog FOOTER, not in the body flow: it is the
          // action of this dialog (everything above is reading material), it must
          // stay reachable while the transcript scrolls, and parking it in the
          // body meant the two scrolling regions fought over the height. `null`
          // hides it entirely when there is nothing to hand off (no transcript,
          // a load failure, or a cap-halted session).
          footerLeft={
            messageTree && !messageTree.incomplete ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  // ONE line, never an internal wrap: the Dialog footer wraps the
                  // two slots as whole units when space runs out. A slot that also
                  // wrapped internally staircased at desktop width (measured: a
                  // 167 px slot stacked the label above the target picker while
                  // the footer still had 735 px to spend). Same shrink discipline
                  // as the right slot: the label is fixed, the target picker may
                  // give up width — without `minWidth: 0` the combobox's content
                  // width wins over the footer's and overflows the card.
                  minWidth: 0,
                  maxWidth: '100%',
                }}
              >
                <span style={{ fontWeight: 'var(--font-bold)', fontSize: 'var(--text-sm)', flexShrink: 0 }}>
                  {t('sessions.handoffTitle')}
                </span>
                {/* Definite `width`, not `flex-basis`: the footer's intrinsic
                    sizing honours a width but ignores a basis, so a basis-only
                    picker collapsed to its trigger text (measured: 63 px). */}
                <div style={{ flex: '1 1 auto', width: 120, minWidth: 0, maxWidth: 160 }}>
                  <Combobox
                    value={handoffTarget}
                    onChange={v => {
                      setHandoffTarget(v as SessionHandoffTarget);
                      setHandoffResult(null);
                    }}
                    options={[
                      { value: 'pi', label: 'Pi', icon: <BrandIcon name="pi" size={14} /> },
                      { value: 'omp', label: 'Oh My Pi', icon: <BrandIcon name="omp" size={14} /> },
                      { value: 'opencode', label: 'OpenCode', icon: <BrandIcon name="opencode" size={14} /> },
                    ]}
                  />
                </div>
              </div>
            ) : null
          }
          footerRight={
            messageTree && !messageTree.incomplete ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  // ONE line as well — the picker and its button are one control
                  // pair, and an internally wrapping slot broke them onto two
                  // rows inside a 282 px box while the footer had plenty of room.
                  // The Dialog footer wraps this whole slot instead when space
                  // runs out. `minWidth: 0` keeps both children shrinkable: a
                  // bare `width: 340` on the picker wrapper once clipped the
                  // button past the card at a 400 px viewport, so the picker
                  // keeps a 260 px width and gives width up first.
                  minWidth: 0,
                  maxWidth: '100%',
                }}
              >
                {/* The working directory comes from the console's PROJECT + WORKSPACE
                    axes, never a typed path: pi/omp bucket sessions by exactly this
                    directory, so a typo files the conversation under a project that
                    does not exist. The picker also owns "new project" / "new
                    worktree", so the operator never has to leave this dialog. */}
                {/* Definite `width` for the same reason as the target picker: the
                    footer's intrinsic sizing ignores `flex-basis`. 460 px fits the
                    project combo, the workspace combo and both manage buttons on
                    one line (measured); below that the Dialog footer wraps this
                    whole slot onto its own row. */}
                <div style={{ flex: '1 1 auto', width: 460, minWidth: 0, maxWidth: 560 }} data-tip={t('sessions.handoffHint')}>
                  <WorkspacePicker
                    projects={handoffProjects}
                    projectId={handoffProjectId}
                    workspacePath={handoffWorkspacePath}
                    onChange={(next) => {
                      setHandoffProjectId(next.projectId);
                      setHandoffWorkspacePath(next.workspacePath);
                      setHandoffResult(null);
                    }}
                    onProjectsChange={(projects, activeId) => {
                      setHandoffProjects(projects);
                      const next = reconcileProjectSelection(handoffProjectId, projects, activeId);
                      if (next !== handoffProjectId) setHandoffWorkspacePath('');
                      setHandoffProjectId(next);
                    }}
                    placeholder={t('sessions.handoffDirPlaceholder')}
                    buttonHeight={30}
                  />
                </div>
                {/* Split control: the main half RUNS the migration in the mode
                    the button names (the glyph is the last confirmation of what
                    is about to be written); the chevron opens the mode list —
                    the mode lives ON the action instead of occupying a
                    separate segmented control, and the menu is where each
                    mode's full explanation fits. `stretch` keeps both halves
                    one height. Compact defers its ONE remaining choice to
                    click time: the click opens the summarizer menu anchored
                    here, and picking a model starts the run with it. */}
                <span style={{ display: 'inline-flex', alignItems: 'stretch', flexShrink: 0 }}>
                  <button
                    ref={migrateBtnRef}
                    type="button"
                    className="btn btn-primary"
                    disabled={handoffBusy || !handoffDir}
                    data-tip={handoffDir || undefined}
                    // Native title only for the DISABLED-without-prerequisite state: browsers show it
                    // without dispatching mouse events, and the instant data-tip bubble cannot
                    // answer on a control that swallows them. Enabled hovering gets the themed
                    // bubble with the exact destination instead of two stacked tooltips.
                    title={!handoffBusy && !handoffDir ? t('sessions.handoffPickProjectFirst') : undefined}
                    style={{ borderTopRightRadius: 0, borderBottomRightRadius: 0 }}
                    onClick={() => {
                      if (handoffMode === 'compact') openSummarizer('migrate', migrateBtnRef.current);
                      else void runMigration();
                    }}
                  >
                    {React.createElement(handoffModeRow.icon, { size: 13 })}
                    {handoffBusy
                      ? handoffMode === 'compact'
                        ? t('sessions.handoffSummarizing')
                        : t('sessions.handoffRunning')
                      : t(handoffModeRow.labelKey)}
                  </button>
                  <button
                    ref={modeMenuBtnRef}
                    type="button"
                    className="btn btn-primary"
                    disabled={handoffBusy}
                    aria-haspopup="menu"
                    aria-expanded={modeMenuOpen}
                    aria-label={t('sessions.handoffModeMenuTip')}
                    data-tip={t('sessions.handoffModeMenuTip')}
                    style={{
                      borderTopLeftRadius: 0,
                      borderBottomLeftRadius: 0,
                      borderLeft: '1px solid rgba(0,0,0,0.25)',
                      padding: '0 7px',
                    }}
                    onClick={() => {
                      if (modeMenuOpen) {
                        closeModeMenu();
                        return;
                      }
                      placeModeMenu();
                      setModeMenuOpen(true);
                    }}
                  >
                    <ChevronDown size={13} />
                  </button>
                </span>
                {modeMenuOpen && modeMenuPos && createPortal(
                  <div
                    ref={modeMenuRef}
                    role="menu"
                    aria-label={t('sessions.handoffModeMenuTip')}
                    style={{
                      position: 'fixed',
                      ...modeMenuPos,
                      zIndex: DROPDOWN_PANEL_Z,
                      ...dropdownSurfaceStyle,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 2,
                      minWidth: 320,
                      maxWidth: 380,
                    }}
                  >
                    {HANDOFF_MODE_ROWS.map((row) => {
                      const RowIcon = row.icon;
                      const current = handoffMode === row.value;
                      return (
                        <button
                          key={row.value}
                          type="button"
                          role="menuitemradio"
                          aria-checked={current}
                          onMouseEnter={() => setModeMenuHover(row.value)}
                          onClick={() => {
                            setHandoffMode(row.value);
                            setHandoffResult(null);
                            closeModeMenu();
                          }}
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: 'stretch',
                            gap: 3,
                            padding: '8px 10px',
                            border: 'none',
                            borderRadius: 6,
                            background: current || modeMenuHover === row.value ? 'var(--accent-bg)' : 'transparent',
                            color: 'var(--text-main)',
                            textAlign: 'left',
                            whiteSpace: 'normal',
                            cursor: 'pointer',
                          }}
                        >
                          <span
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              fontSize: 'var(--text-sm)',
                              fontWeight: 'var(--font-semibold)',
                            }}
                          >
                            <RowIcon size={13} />
                            {t(row.labelKey)}
                            <span style={{ marginLeft: 'auto', display: 'inline-flex' }}>
                              {current ? <Check size={13} color="var(--accent)" /> : null}
                            </span>
                          </span>
                          <span
                            style={{
                              fontSize: 'var(--text-2xs)',
                              color: 'var(--text-dim)',
                              lineHeight: 'var(--leading-normal)',
                            }}
                          >
                            {t(row.hintKey)}
                          </span>
                        </button>
                      );
                    })}
                  </div>,
                  document.body
                )}
                {summarizerFor && summarizerPos && createPortal(
                  <div
                    ref={summarizerPanelRef}
                    role="menu"
                    aria-label={t('sessions.handoffModelPlaceholder')}
                    style={{
                      position: 'fixed',
                      ...summarizerPos,
                      zIndex: DROPDOWN_PANEL_Z,
                      ...dropdownSurfaceStyle,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      minWidth: 320,
                      maxWidth: 380,
                    }}
                  >
                    {/* The pick IS the run: state it up front so the cost is
                        never a surprise. */}
                    <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                      {summarizerFor === 'export'
                        ? t('sessions.handoffModelPanelHintExport')
                        : t('sessions.handoffModelPanelHintMigrate')}
                    </span>
                    <div style={{ position: 'relative' }}>
                      <Search
                        size={12}
                        style={{
                          position: 'absolute',
                          left: 9,
                          top: '50%',
                          transform: 'translateY(-50%)',
                          color: 'var(--text-dim)',
                          pointerEvents: 'none',
                        }}
                      />
                      <input
                        ref={summarizerInputRef}
                        className="input"
                        value={summarizerFilter}
                        placeholder={t('sessions.handoffModelPlaceholder')}
                        onChange={(e) => setSummarizerFilter(e.target.value)}
                        style={{ fontSize: 'var(--text-sm)', padding: '6px 10px', paddingLeft: 26, width: '100%' }}
                      />
                    </div>
                    <div
                      role="listbox"
                      style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 300 }}
                    >
                      {summarizerOptions.map((o, i) => (
                        <div
                          key={o.value}
                          role="option"
                          aria-selected={handoffModel === o.value}
                          onMouseEnter={() => setSummarizerHover(i)}
                          onClick={() => pickSummarizer(o.value)}
                          style={{
                            ...dropdownOptionStyle,
                            background: summarizerHover === i ? 'var(--accent-bg)' : 'transparent',
                            cursor: 'pointer',
                          }}
                        >
                          <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {o.label}
                            </span>
                            {o.sublabel && (
                              <span
                                style={{
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                  fontSize: 'var(--text-2xs)',
                                  lineHeight: 'var(--leading-14)',
                                  color: 'var(--text-dim)',
                                }}
                              >
                                {o.sublabel}
                              </span>
                            )}
                          </span>
                          {handoffModel === o.value ? <Check size={13} color="var(--accent)" /> : null}
                        </div>
                      ))}
                      {summarizerOptions.length === 0 && (
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', padding: '6px 10px' }}>
                          {t('common.noResults')}
                        </span>
                      )}
                    </div>
                  </div>,
                  document.body
                )}              </div>
            ) : null
          }
        >
          {messagesLoading ? (
            <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>{t('common.loading')}</div>
          ) : messagesError ? (
            // A genuine load failure — say it failed (with the reason) rather than
            // reusing the "no transcript" empty state, which would be a lie.
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                fontSize: 'var(--text-sm)',
                color: 'var(--accent-rose)',
                lineHeight: 'var(--leading-normal)',
              }}
            >
              <span>{t('sessions.messagesLoadFailed')}</span>
              <span style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', wordBreak: 'break-all' }}>
                {messagesError}
              </span>
            </div>
          ) : !messageTree ? (
            // The snapshot plane is opt-in (`sessionSnapshots.enabled`), so an
            // absent transcript is the NORMAL case for a session that predates it
            // or ran while the plane was off — say so instead of an empty box,
            // and make the hint actionable (it names a page the operator can
            // actually open, not just a settings section they must hunt for).
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                fontSize: 'var(--text-sm)',
                color: 'var(--text-dim)',
                lineHeight: 'var(--leading-normal)',
              }}
            >
              <span>{t('sessions.messagesNoTranscript')}</span>
              <span style={{ fontSize: 'var(--text-xs)' }}>{t('sessions.messagesNoTranscriptHint')}</span>
              <button
                type="button"
                className="btn"
                style={{ alignSelf: 'flex-start', marginTop: 2 }}
                onClick={() => {
                  setMessagesFor(null);
                  navigate('/settings?section=snapshots');
                }}
              >
                {t('sessions.messagesOpenSnapshotSettings')}
              </button>
            </div>
          ) : (
            // The transcript IS the dialog: it fills the whole body and owns the
            // only scroller. No wrapper card (that made the reading area sit in a
            // box inside a box) and no max-height of its own (the Dialog body
            // already hands over the remaining space, see its flex `1 1 auto`).
            <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' }}>
              <SessionMessageView tree={messageTree} />
              {handoffResult && (
                <div
                  style={{
                    flexShrink: 0,
                    marginTop: 8,
                    fontFamily: FONT_MONO,
                    fontSize: 'var(--text-2xs)',
                    color: 'var(--accent-emerald)',
                    overflowWrap: 'anywhere',
                  }}
                >
                  {t('sessions.handoffLocation', { path: handoffResult.location })}
                  {handoffResult.compression?.kind === 'trim' && (
                    <div style={{ color: 'var(--text-muted)' }}>
                      {t('sessions.handoffTrimmed', {
                        think: String(handoffResult.compression.thinkingParts),
                        img: String(handoffResult.compression.imageParts),
                        tools: String(handoffResult.compression.truncatedToolResults),
                        before: String(handoffResult.compression.charsBefore),
                        after: String(handoffResult.compression.charsAfter),
                      })}
                    </div>
                  )}
                  {handoffResult.compression?.kind === 'compact' && (
                    <div style={{ color: 'var(--text-muted)' }}>
                      {t('sessions.handoffSummarized', {
                        n: String(handoffResult.compression.messagesBefore),
                        model: handoffResult.compression.model,
                        before: String(handoffResult.compression.charsBefore),
                        after: String(handoffResult.compression.charsAfter),
                      })}
                    </div>
                  )}
                  {handoffResult.skippedMedia.length > 0 && (
                    <div style={{ color: 'var(--accent-amber)' }}>
                      {t('sessions.handoffSkippedMedia', { n: String(handoffResult.skippedMedia.length) })}
                    </div>
                  )}
                </div>
              )}
              {messageTree.incomplete && (
                <div style={{ flexShrink: 0, marginTop: 8, fontSize: 'var(--text-2xs)', color: 'var(--accent-amber)' }}>
                  {t('sessions.handoffBlockedIncomplete')}
                </div>
              )}
            </div>
          )}
        </Dialog>
      )}
    </div>
  );
};
