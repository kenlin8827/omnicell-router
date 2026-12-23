import React from 'react';
import type { SessionRecord } from '../../../../lib/api';
import type { Translate } from '../../../../lib/reason';
import { decodeRate, fmtLatency, formatSpeed } from '../../../../lib/format';
import { FONT_MONO } from '../../../../lib/fonts';
import { useI18n } from '../../../../i18n/I18nContext';
import { STALL_RATIO_WARN } from '../../constants';
import { compressionTip, droppedToolsTip, fixedPrefixAdvisory, fmtStallRatio, nativeChainTip } from '../../domain';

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
export const TokenStatRow: React.FC<{ label: string; value: string; color?: string }> = ({
  label,
  value,
  color,
}) => (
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
  </div>
);

/**
 * Fixed-prefix overhead row for the tokens cell.
 *
 * ADVISORY ONLY, and deliberately a separate row rather than a badge on the hit
 * rate: the gateway relays these bytes unchanged (prompt integrity), so the only
 * honest output is a number plus the CLIENT-side levers — never an action here.
 * Rendered only above {@link PREFIX_ADVISORY_SHARE}, so an ordinary session keeps
 * the 4-row stack the column height was measured against.
 */
export const FixedPrefixRow: React.FC<{ s: SessionRecord }> = ({ s }) => {
  const { t } = useI18n();
  const advisory = fixedPrefixAdvisory(s);
  if (!advisory) return null;
  return (
    <TokenStatRow
      label={t('sessions.prefixShare')}
      value={`≈${advisory.pct}%`}
      color="var(--accent-amber)"
    />
  );
};

/**
 * Dropped-cache-marker row.
 *
 * ADR-0053 lets the gate DROP a breakpoint the served wire cannot place, because
 * the wire caches that prefix unprefixed anyway. A drop is the one outcome the
 * client never learns about, so it is counted here — otherwise "my cache markers
 * are being honoured" and "my markers are being silently discarded" read the same
 * on this page. Rendered only when a trace actually dropped one, so a session
 * that never carried a marker keeps the measured cell height.
 */
export const DroppedCacheRow: React.FC<{ s: SessionRecord }> = ({ s }) => {
  const { t } = useI18n();
  if (!s.droppedCacheTurns) return null;
  return (
    <TokenStatRow
      label={t('sessions.cacheDropped')}
      value={String(s.droppedCacheMarkers)}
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
export const DegradedToolResultRow: React.FC<{ s: SessionRecord }> = ({ s }) => {
  const { t } = useI18n();
  if (!s.degradedToolResultTurns) return null;
  return (
    <TokenStatRow
      label={t('sessions.toolResultDegraded')}
      value={String(s.degradedToolResultParts)}
      color="var(--accent-amber)"
    />
  );
};

/**
 * Dropped tool-definition row.
 *
 * Portable-Chat wires cannot carry builtin/hosted or custom tool definitions,
 * so the boundary drops them while keeping function tools (ADR-0033 amendment).
 * The turn still succeeds, which makes the loss invisible without this row;
 * the tooltip names every dropped definition.
 */
export const DroppedToolsRow: React.FC<{ s: SessionRecord }> = ({ s }) => {
  const { t } = useI18n();
  if (!s.droppedToolTurns) return null;
  return (
    <TokenStatRow
      label={t('sessions.droppedTools')}
      value={String(s.droppedToolDefs)}
      color="var(--accent-amber)"
    />
  );
};

/**
 * Stripped-signature row.
 *
 * The chat surface strips signed reasoning / tool-call metadata on the output
 * direction because a chat client can never replay opaque signatures
 * (ADR-0033 amendment). The answer and tool arguments survive, which makes
 * the loss invisible without this row; the tooltip explains the per-request
 * count and the `X-OCR-Stripped-Signatures` header.
 */
export const StrippedSignatureRow: React.FC<{ s: SessionRecord }> = ({ s }) => {
  const { t } = useI18n();
  if (!s.strippedSignatureTurns) return null;
  return (
    <TokenStatRow
      label={t('sessions.signatureStripped')}
      value={String(s.strippedSignatures)}
      color="var(--accent-amber)"
    />
  );
};

/**
 * Protocol-native chain snapshot row (ADR-0062). Cross-protocol traffic keeps
 * opaque upstream state in a scoped snapshot; the count here is how many
 * requests touched it, and the tooltip carries the outcome/reason breakdown
 * without exposing any opaque payload or credential material.
 */
export const NativeChainRow: React.FC<{ s: SessionRecord }> = ({ s }) => {
  const { t } = useI18n();
  const nc = s.nativeChain;
  if (!nc || nc.requests <= 0) return null;
  const degraded = nc.failed > 0 || nc.rebased > 0 || nc.droppedNativeItems > 0;
  return (
    <TokenStatRow
      label={t('sessions.nativeChain')}
      value={String(nc.requests)}
      color={degraded ? 'var(--accent-amber)' : undefined}
    />
  );
};

/**
 * Compression-stage row: counts requests that ran any gateway compression
 * stage (RTK, headroom, caveman). Amber when a headroom stage failed open so
 * a skip reason is never hidden behind a successful response.
 */
export const CompressionRow: React.FC<{ s: SessionRecord }> = ({ s }) => {
  const { t } = useI18n();
  const c = s.compression;
  if (!c || c.turns <= 0) return null;
  return (
    <TokenStatRow
      label={t('sessions.compression')}
      value={String(c.turns)}
      color={c.skippedTurns > 0 ? 'var(--accent-amber)' : undefined}
    />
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
 * `TTFT — · 卡顿率 —` is not information — it draws the ABSENCE of numbers as
 * if they were there, so an unmeasured session reads as broken data instead of
 * "nothing was measured". Unmeasured parts are dropped; when nothing was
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

/** Micro-badge for one row of a metric hover card (`P50`, `P95`, `卡顿率`). */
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
      lineHeight: '14px',
      letterSpacing: '0.02em',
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
              letterSpacing: '0.04em',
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
 * decimal, and the full text of every advisory row that the session triggered.
 */
export const tokensTip = (s: SessionRecord, t: Translate): React.ReactNode | undefined => {
  if (s.inputTokens === 0 && s.cachedTokens === 0 && s.outputTokens === 0) return undefined;
  const sections: React.ReactNode[] = [
    <TipMetric
      key="total"
      badge={t('sessions.thTokensTotal')}
      value={(s.inputTokens + s.outputTokens).toLocaleString()}
      detail={t('sessions.tokensTotalTip')}
    />,
  ];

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

  const advisory = fixedPrefixAdvisory(s);
  if (advisory) {
    sections.push(
      <TipMetric
        key="prefix"
        badge={t('sessions.prefixShare')}
        value={`≈${advisory.pct}%`}
        valueColor="var(--accent-amber)"
        detail={t('sessions.prefixShareTip', { pct: advisory.pct, kb: advisory.kb })}
      />,
    );
  }
  if (s.droppedCacheTurns > 0) {
    sections.push(
      <TipMetric
        key="dropped-cache"
        badge={t('sessions.cacheDropped')}
        value={String(s.droppedCacheMarkers)}
        valueColor="var(--accent-amber)"
        detail={t('sessions.cacheDroppedTip', { count: s.droppedCacheTurns })}
      />,
    );
  }
  if (s.degradedToolResultTurns > 0) {
    sections.push(
      <TipMetric
        key="degraded-tool-result"
        badge={t('sessions.toolResultDegraded')}
        value={String(s.degradedToolResultParts)}
        valueColor="var(--accent-amber)"
        detail={t('sessions.toolResultDegradedTip', { count: s.degradedToolResultTurns })}
      />,
    );
  }
  if (s.droppedToolTurns > 0) {
    sections.push(
      <TipMetric
        key="dropped-tools"
        badge={t('sessions.droppedTools')}
        value={String(s.droppedToolDefs)}
        valueColor="var(--accent-amber)"
        detail={droppedToolsTip(s, t)}
      />,
    );
  }
  if (s.strippedSignatureTurns > 0) {
    sections.push(
      <TipMetric
        key="stripped-signatures"
        badge={t('sessions.signatureStripped')}
        value={String(s.strippedSignatures)}
        valueColor="var(--accent-amber)"
        detail={t('sessions.signatureStrippedTip', { count: s.strippedSignatureTurns })}
      />,
    );
  }
  const nc = s.nativeChain;
  if (nc && nc.requests > 0) {
    const degraded = nc.failed > 0 || nc.rebased > 0 || nc.droppedNativeItems > 0;
    sections.push(
      <TipMetric
        key="native-chain"
        badge={t('sessions.nativeChain')}
        value={String(nc.requests)}
        valueColor={degraded ? 'var(--accent-amber)' : undefined}
        detail={nativeChainTip(s, t)}
      />,
    );
  }
  const compression = s.compression;
  if (compression && compression.turns > 0) {
    sections.push(
      <TipMetric
        key="compression"
        badge={t('sessions.compression')}
        value={String(compression.turns)}
        valueColor={compression.skippedTurns > 0 ? 'var(--accent-amber)' : undefined}
        detail={compressionTip(s, t)}
      />,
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
