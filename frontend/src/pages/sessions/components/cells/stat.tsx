import React from 'react';
import { AlertTriangle, Info } from 'lucide-react';
import type { SessionRecord } from '../../../../lib/api';
import type { Translate } from '../../../../lib/reason';
import { decodeRate, fmtLatency, formatSpeed } from '../../../../lib/format';
import { FONT_MONO } from '../../../../lib/fonts';
import { useI18n } from '../../../../i18n/I18nContext';
import { STALL_RATIO_WARN } from '../../constants';
import { compressionTip, droppedToolsTip, fixedPrefixAdvisory, fmtStallRatio, nativeChainTip } from '../../domain';
import { ICON_SIZE } from '../../../../lib/icon-size';

/**
 * One labeled stat line inside the merged tokens cell. The fixed-width dim
 * label keeps the number columns vertically aligned across the cell's 2×2
 * grid (In/Out stacked left, Cached/Hit stacked right) and across the Speed
 * column's two rows. Exact values and definitions ride the cell's hover card.
 *
 * The row NEVER wraps: a two-line row would grow the whole table row and, in
 * the 2×2 grid, break the left/right pairing. A number too wide for its half
 * ellipsizes instead (the full value stays in the tooltip).
 */
export const TokenStatRow: React.FC<{
  label: string;
  value: string;
  color?: string;
  /** Right-aligned trailing mark (the cell's advisory marker). Zero height cost:
   *  it rides the row's own line instead of adding a row. */
  trailing?: React.ReactNode;
}> = ({ label, value, color, trailing }) => (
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
    {trailing !== undefined && <span style={{ marginLeft: 'auto', flexShrink: 0 }}>{trailing}</span>}
  </div>
);

/**
 * Every advisory this session triggered, as DATA — the single source of truth
 * for BOTH surfaces that show advisories: the trailing {@link AdvisoryMark}
 * (count + severity) and the tokens hover card (badge, figure, definition).
 *
 * The visible cell keeps only the base figures. An advisory is a hover-only
 * detail, and printing the same list twice is exactly how the two surfaces
 * drifted apart before (a row here, a chip there, a tooltip in a third place).
 */
export interface SessionAdvisory {
  key: string;
  badge: string;
  value: string;
  detail: string;
  /** A loss or a fail-open skip (amber) vs informational activity (dim). */
  degraded: boolean;
}

export const sessionAdvisories = (s: SessionRecord, t: Translate): SessionAdvisory[] => {
  const out: SessionAdvisory[] = [];

  // Fixed-prefix overhead (instructions + tool defs), from the traces' byte
  // measurement. ADVISORY ONLY: the gateway relays these bytes unchanged
  // (prompt integrity), so the only honest output is the number plus the
  // CLIENT-side levers — never an action here.
  const prefix = fixedPrefixAdvisory(s);
  if (prefix) {
    out.push({
      key: 'prefix',
      badge: t('sessions.prefixShare'),
      value: `≈${prefix.pct}%`,
      detail: t('sessions.prefixShareTip', { pct: prefix.pct, kb: prefix.kb }),
      degraded: true,
    });
  }

  // ADR-0053: the gate DROPS a breakpoint the served wire cannot place (it
  // caches that prefix on its own anyway) or a request-level cache key on a
  // wire with no key-addressed cache. A drop is the one outcome the client
  // never learns about.
  if (s.droppedCacheTurns > 0) {
    out.push({
      key: 'dropped-cache',
      badge: t('sessions.cacheDropped'),
      value: String(s.droppedCacheMarkers),
      detail: t('sessions.cacheDroppedTip', { count: s.droppedCacheTurns }),
      degraded: true,
    });
  }

  // ADR-0054 §4: a text-only tool-result slot replaces a non-text part with a
  // `[<kind> omitted]` placeholder instead of refusing the request.
  if (s.degradedToolResultTurns > 0) {
    out.push({
      key: 'degraded-tool-result',
      badge: t('sessions.toolResultDegraded'),
      value: String(s.degradedToolResultParts),
      detail: t('sessions.toolResultDegradedTip', { count: s.degradedToolResultTurns }),
      degraded: true,
    });
  }

  // ADR-0033 amendment: portable-Chat wires cannot carry builtin/hosted or
  // custom tool definitions, so the boundary drops them and keeps function tools.
  if (s.droppedToolTurns > 0) {
    out.push({
      key: 'dropped-tools',
      badge: t('sessions.droppedTools'),
      value: String(s.droppedToolDefs),
      detail: droppedToolsTip(s, t),
      degraded: true,
    });
  }

  // ADR-0033 amendment: the chat surface strips signed reasoning / tool-call
  // metadata on the output direction — a chat client can never replay it.
  if (s.strippedSignatureTurns > 0) {
    out.push({
      key: 'stripped-signatures',
      badge: t('sessions.signatureStripped'),
      value: String(s.strippedSignatures),
      detail: t('sessions.signatureStrippedTip', { count: s.strippedSignatureTurns }),
      degraded: true,
    });
  }

  // ADR-0062: cross-protocol traffic keeps opaque upstream state in a scoped
  // snapshot. Healthy activity is informational; a rebase, a failure or a
  // dropped native item is a loss.
  const nc = s.nativeChain;
  if (nc && nc.requests > 0) {
    out.push({
      key: 'native-chain',
      badge: t('sessions.nativeChain'),
      value: String(nc.requests),
      detail: nativeChainTip(s, t),
      degraded: nc.failed > 0 || nc.rebased > 0 || nc.droppedNativeItems > 0,
    });
  }

  // Gateway compression stages (RTK, headroom, caveman). A fail-open headroom
  // skip is the one outcome that must not hide behind a successful response.
  const compression = s.compression;
  if (compression && compression.turns > 0) {
    out.push({
      key: 'compression',
      badge: t('sessions.compression'),
      value: String(compression.turns),
      detail: compressionTip(s, t),
      degraded: compression.skippedTurns > 0,
    });
  }

  return out;
};

/**
 * Trailing advisory mark: ONE compact marker instead of a row per advisory.
 *
 * The number is how many advisories this session triggered; amber when any of
 * them reports a loss or a fail-open skip, dim when they are informational
 * only. It carries no definition of its own — it sits INSIDE the tokens
 * cell/tile trigger, so hovering it opens the same hover card that lists every
 * advisory in full (a second card on the mark would stack two bubbles).
 */
export const AdvisoryMark: React.FC<{ s: SessionRecord }> = ({ s }) => {
  const { t } = useI18n();
  const list = sessionAdvisories(s, t);
  if (list.length === 0) return null;
  const degraded = list.some((advisory) => advisory.degraded);
  const Icon = degraded ? AlertTriangle : Info;
  return (
    <span
      aria-label={t('sessions.advisoryMark', { count: list.length })}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        flexShrink: 0,
        fontFamily: FONT_MONO,
        fontSize: 'var(--text-2xs)',
        lineHeight: 'var(--leading-snug)',
        color: degraded ? 'var(--accent-amber)' : 'var(--text-dim)',
      }}
    >
      <Icon size={ICON_SIZE['xs']} aria-hidden="true" />
      {list.length}
    </span>
  );
};

/**
 * One `label value` pair inside a summary series. Labels stay dim and small,
 * figures take the mono weight — the same hierarchy the table rows use, so a
 * series reads as a row of miniature stats rather than a sentence.
 */
export const SummaryStat: React.FC<{ label: string; value: string; title?: string; color?: string }> = ({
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
export const SummarySeries: React.FC<{ items: { key: string; node: React.ReactNode }[] }> = ({ items }) => (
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
 * Speed sub-line for a card tile: ONLY the parts a trace actually measured.
 *
 * Drawing placeholders for both TTFT and stall ratio is not information — it
 * draws the ABSENCE of numbers as if they were there, so an unmeasured session
 * reads as broken data instead of "nothing was measured". Unmeasured parts are dropped; when nothing was
 * measured the sub-line is `undefined` and the tile keeps just its figure (a
 * tile without a sub-line still stretches to the band height).
 *
 * The tile is one of four columns, so the percentile qualifiers stay OFF the
 * line (`TTFT 25ms / 23.5s`) and the tile's hover card (`speedTip`) carries
 * them: one row per percentile with its micro-badge, value and definition.
 */
export const speedSubLine = (s: SessionRecord, t: Translate): React.ReactNode | undefined => {
  const parts: React.ReactNode[] = [];
  const hasP50 = s.ttftP50Ms !== undefined;
  const hasP95 = s.ttftP95Ms !== undefined && s.ttftSamples >= 2;
  if (hasP50) {
    parts.push(
      <span key="ttft">
        {t('usage.ttft')} {fmtLatency(s.ttftP50Ms!)}
        {hasP95 && ` / ${fmtLatency(s.ttftP95Ms!)}`}
      </span>,
    );
  } else if (hasP95) {
    parts.push(
      <span key="ttft">
        {t('usage.ttft')} P95 {fmtLatency(s.ttftP95Ms!)}
      </span>,
    );
  }
  if (s.stallRatio !== undefined) {
    parts.push(
      <span
        key="stall"
        style={s.stallRatio >= STALL_RATIO_WARN ? { color: 'var(--accent-amber)' } : undefined}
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

/** Micro-badge for one row of a metric hover card (`P50`, `P95`, stall ratio). */
const TipBadge: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <span
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      padding: '1px 5px',
      borderRadius: 4,
      border: '1px solid var(--card-border)',
      background: 'var(--chip-bg)',
      fontFamily: FONT_MONO,
      fontSize: 'var(--text-2xs)',
      lineHeight: 'var(--leading-14)',
      letterSpacing: 'var(--tracking-tight)',
      color: 'var(--text-muted)',
      whiteSpace: 'nowrap',
    }}
  >
    {children}
  </span>
);

/** One hover-card row: badge + figure, with an optional one-line definition. */
const TipMetric: React.FC<{
  badge: string;
  value: string;
  detail?: string;
  valueColor?: string;
}> = ({ badge, value, detail, valueColor }) => (
  <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
      <TipBadge>{badge}</TipBadge>
      <span
        style={{
          fontFamily: FONT_MONO,
          fontSize: 'var(--text-sm)',
          fontWeight: 'var(--font-semibold)',
          fontVariantNumeric: 'tabular-nums',
          color: valueColor ?? 'var(--text-main)',
        }}
      >
        {value}
      </span>
    </div>
    {detail && (
      <span
        style={{
          fontSize: 'var(--text-2xs)',
          lineHeight: 'var(--leading-snug)',
          color: 'var(--text-dim)',
        }}
      >
        {detail}
      </span>
    )}
  </div>
);

/**
 * Hover-card body for the card view's speed tile. The sub-line keeps only the
 * figures; this lists EVERY measured speed metric as its own row so the two
 * TTFT numbers stay distinguishable (P50 median vs P95 tail) without
 * lengthening the line.
 *
 * Descriptions are kept only where the number is NOT self-explanatory: the
 * output-speed window boundary (ADR-0005 requires it beside the figure), the
 * TTFT window once for the group (the P50/P95 badges already name the
 * percentiles), and the bespoke stall-ratio definition. The per-percentile
 * long tips live on the table row and timeline instead of repeating here.
 */
export const speedTip = (s: SessionRecord, t: Translate): React.ReactNode | undefined => {
  const sections: React.ReactNode[] = [];

  if (s.genOutputTokens > 0 && s.genMsSum > 0) {
    sections.push(
      <TipMetric
        key="output"
        badge={`${t('sessions.speedOutput')} ${t('usage.thToks')}`}
        value={formatSpeed(decodeRate(s.genOutputTokens, s.genMsSum))}
        detail={t('sessions.speedOutputTip')}
      />,
    );
  }

  const hasP50 = s.ttftP50Ms !== undefined;
  const hasP95 = s.ttftP95Ms !== undefined && s.ttftSamples >= 2;
  if (hasP50 || hasP95) {
    const rows: React.ReactNode[] = [];
    if (hasP50) {
      rows.push(<TipMetric key="p50" badge="P50" value={fmtLatency(s.ttftP50Ms!)} />);
    }
    if (hasP95) {
      rows.push(<TipMetric key="p95" badge="P95" value={fmtLatency(s.ttftP95Ms!)} />);
    }
    sections.push(
      <div key="ttft" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
          <span
            style={{
              fontSize: 'var(--text-2xs)',
              fontWeight: 'var(--font-semibold)',
              letterSpacing: 'var(--tracking-wide)',
              color: 'var(--text-muted)',
            }}
          >
            {t('usage.ttft')}
          </span>
          <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
            {t('sessions.samples', { n: String(s.ttftSamples) })}
          </span>
        </div>
        <span
          style={{
            fontSize: 'var(--text-2xs)',
            lineHeight: 'var(--leading-snug)',
            color: 'var(--text-dim)',
          }}
        >
          {t('usage.ttftTip')}
        </span>
        <div style={{ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: 12 }}>{rows}</div>
      </div>,
    );
  }

  if (s.stallRatio !== undefined) {
    sections.push(
      <TipMetric
        key="stall"
        badge={t('sessions.speedStallRatio')}
        value={fmtStallRatio(s.stallRatio)}
        valueColor={s.stallRatio >= STALL_RATIO_WARN ? 'var(--accent-amber)' : undefined}
        detail={t('sessions.speedStallRatioTip')}
      />,
    );
  }

  if (sections.length === 0) return undefined;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {sections.map((section, i) => (
        <React.Fragment key={i}>
          {i > 0 && <div style={{ borderTop: '1px solid var(--divider)' }} />}
          {section}
        </React.Fragment>
      ))}
    </div>
  );
};

/**
 * Hover-card body for the card view's tokens tile and the list view's tokens
 * cell — ONE body for both views. The visible stack keeps compact figures; the
 * card carries the exact counts (locale-grouped), the hit rate with its
 * decimal, and every advisory the session triggered with its full definition
 * (the visible surfaces show only the {@link AdvisoryMark} count).
 *
 * Advisories are listed even when the session carries no tokens at all: the
 * trailing mark is visible in that case, so its explanation must be too.
 */
export const tokensTip = (s: SessionRecord, t: Translate): React.ReactNode | undefined => {
  const advisories = sessionAdvisories(s, t);
  const hasTokens = s.inputTokens > 0 || s.cachedTokens > 0 || s.outputTokens > 0;
  if (!hasTokens && advisories.length === 0) return undefined;
  const sections: React.ReactNode[] = [];

  if (hasTokens) {
    sections.push(
      <TipMetric
        key="total"
        badge={t('sessions.thTokensTotal')}
        value={(s.inputTokens + s.outputTokens).toLocaleString()}
        detail={t('sessions.tokensTotalTip')}
      />,
    );

    const base: React.ReactNode[] = [
      <TipMetric key="in" badge={t('sessions.tokenIn')} value={s.inputTokens.toLocaleString()} />,
      <TipMetric
        key="cached"
        badge={t('sessions.tokenCached')}
        value={s.cachedTokens.toLocaleString()}
        valueColor={s.cachedTokens > 0 ? 'var(--accent-emerald)' : undefined}
      />,
      <TipMetric key="out" badge={t('sessions.tokenOut')} value={s.outputTokens.toLocaleString()} />,
    ];
    if (s.inputTokens > 0) {
      base.push(
        <TipMetric
          key="hit"
          badge={t('sessions.tokenHit')}
          value={`${((s.cachedTokens / s.inputTokens) * 100).toFixed(1)}%`}
        />,
      );
    }
    sections.push(
      <div key="base" style={{ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: 14 }}>
        {base}
      </div>,
    );
  }

  if (advisories.length > 0) {
    sections.push(
      <div key="advisories" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {advisories.map((advisory) => (
          <TipMetric
            key={advisory.key}
            badge={advisory.badge}
            value={advisory.value}
            valueColor={advisory.degraded ? 'var(--accent-amber)' : undefined}
            detail={advisory.detail}
          />
        ))}
      </div>,
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {sections.map((section, i) => (
        <React.Fragment key={i}>
          {i > 0 && <div style={{ borderTop: '1px solid var(--divider)' }} />}
          {section}
        </React.Fragment>
      ))}
    </div>
  );
};
