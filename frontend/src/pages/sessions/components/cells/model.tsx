import React from 'react';
import { User, Waypoints } from 'lucide-react';
import type { SessionRecord, TraceRecord } from '../../../../lib/api';
import { FONT_MONO } from '../../../../lib/fonts';
import { useI18n } from '../../../../i18n/I18nContext';
import { NO_VALUE } from '../../constants';
import { TIER_BADGE, TIER_FULL_LABEL, TIER_LABEL } from '../../../../lib/tier-board';
import { effortSourceKey, lastEffortTip, modelFullRef } from '../../domain';
import { ICON_SIZE } from '../../../../lib/icon-size';

/**
 * Tier badge by entry mode (NOT a cell — it renders as the model column's
 * third stacked line since the standalone tier column merged there):
 * - combo   -> a neutral "Combo" badge (the composition is the decision, the
 *              executed member's tier is not a session ceiling).
 * - explicit-> nothing at all — a lone dash line under model/provider is
 *              empty decoration; the session simply has no tier lock.
 * - auto / mixed -> the tier badge (the ratchet's locked ceiling).
 */
export const TierBadge: React.FC<{ s: SessionRecord; flat?: boolean }> = ({ s, flat }) => {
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
      <span className="badge badge-info" title={t('sessions.entryModeComboHint') + effortTip} style={box}>
        {t('sessions.entryModeCombo')}
      </span>
    );
  }
  if (s.entryMode === 'explicit') {
    return null;
  }
  return (
    <span className={`badge ${TIER_BADGE[s.maxTier]}`} title={t(TIER_FULL_LABEL[s.maxTier]) + effortTip} style={box}>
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
export const MODEL_LINE_STYLE: React.CSSProperties = {
  display: 'block',
  fontWeight: 'var(--font-regular)',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
};

export const ModelRefCell: React.FC<{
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
 * Compact per-request transport map in its own narrow track: `client shape →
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
export const ProtocolMap: React.FC<{ inbound?: string; outbound?: string; tip: string; wrap?: boolean }> = ({
  inbound,
  outbound,
  tip,
  wrap,
}) => (
  <span
    className="badge"
    title={`${tip}
${inbound ?? '—'} → ${outbound ?? '—'}`}
    style={
      wrap
        ? {
            ...STREAM_TAG_STYLE,
            boxSizing: 'border-box',
            maxWidth: '100%',
            whiteSpace: 'normal',
            flexWrap: 'wrap',
            justifyContent: 'center',
            overflowWrap: 'anywhere',
          }
        : STREAM_TAG_STYLE
    }
  >
    <span style={wrap ? { minWidth: 0 } : undefined}>
      {inbound ?? NO_VALUE}
      <span style={{ margin: '0 3px', color: 'var(--text-dim)', opacity: 0.7 }}>→</span>
    </span>
    <span style={wrap ? { minWidth: 0 } : undefined}>{outbound ?? NO_VALUE}</span>
  </span>
);

export const StreamMap: React.FC<{ client?: boolean; upstream?: boolean; tip: string }> = ({
  client,
  upstream,
  tip,
}) => (
  <span className="badge" title={tip} style={STREAM_TAG_STYLE}>
    {client === undefined ? NO_VALUE : client ? 'SSE' : 'JSON'}
    <span style={{ margin: '0 3px', color: 'var(--text-dim)', opacity: 0.7 }}>→</span>
    {upstream === undefined ? NO_VALUE : upstream ? 'SSE' : 'JSON'}
  </span>
);

export const EffortCell: React.FC<{ tr: TraceRecord }> = ({ tr }) => {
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
      <Waypoints size={ICON_SIZE['2xs']} style={{ marginRight: '2px', color: 'var(--text-dim)' }} />
    </span>
  ) : (
    <span data-tip={t('sessions.thinkClientTip')} style={{ display: 'inline-flex', verticalAlign: '-1px' }}>
      <User size={ICON_SIZE['2xs']} style={{ marginRight: '2px', color: 'var(--text-muted)' }} />
    </span>
  );
  return (
    <span data-tip={tip || undefined} style={{ color: degraded ? 'var(--accent-amber)' : 'var(--text-muted)' }}>
      {sourceIcon}
      {degraded && req && act && req !== act ? `${req}→${act}` : act ?? req}
    </span>
  );
};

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
export const ModelRefInline: React.FC<{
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
