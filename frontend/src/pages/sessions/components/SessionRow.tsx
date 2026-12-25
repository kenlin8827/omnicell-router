import React from 'react';
import { ChevronDown, ChevronRight, GitBranch } from 'lucide-react';
import { decodeRate, fmtLatency, formatCost, formatCostCompact, formatSessionId, formatSpeed } from '../../../lib/format';
import { FONT_MONO } from '../../../lib/fonts';
import { useI18n } from '../../../i18n/I18nContext';
import { stickyBodyCell } from '../../../components/ScrollTable';
import { HoverCard } from '../../../components/HoverCard';
import { BRANCH_INDENT, BRANCH_RAIL_BASE, NO_VALUE, STALL_RATIO_WARN } from '../constants';
import { fmtStallRatio, tokenDisplay, type SessionRowModel } from '../domain';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import type { SessionRowActions } from '../types';
import {
  CompressionRow,
  DroppedCacheRow,
  DegradedToolResultRow,
  DroppedToolsRow,
  FixedPrefixRow,
  NativeChainRow,
  StrippedSignatureRow,
  IdSourceBadge,
  LastActiveCell,
  ModelRefCell,
  TierBadge,
  TokenStatRow,
  speedTip,
  tokensTip,
} from './cells';
import { SessionActions } from './SessionActions';
import {
  BoundCredentialChip,
  ClientRefChips,
  InternalBadge,
  OriginChips,
  CapabilityLatchChips,
  ParentSessionChip,
  SwitchCountButton,
} from './SessionChips';

/**
 * One table row of the sessions table. Purely presentational: the row owns
 * the cell layout, while shared chips (`SessionChips`), the action bar
 * (`SessionActions`) and cell atoms (`cells/`) are reused by the card view.
 */
export const SessionRow: React.FC<{
  row: SessionRowModel;
  collapsedBranches: Set<string>;
  onToggleBranch: (id: string) => void;
  captureOn: boolean;
  actions: SessionRowActions;
}> = ({ row, collapsedBranches, onToggleBranch, captureOn, actions }) => {
  const { t } = useI18n();
  const copy = useCopyFeedback();
  const { session: s, depth, childCount } = row;
  const hasOrigin = Boolean((s.apiKeys && s.apiKeys.length > 0) || (s.clientFamilies && s.clientFamilies.length > 0));

  return (
    <tr style={{ borderBottom: '1px solid var(--divider)' }}>
      <td
        className="session-tree-cell"
        style={{
          padding: '10px 14px',
          textAlign: 'left',
          fontFamily: FONT_MONO,
          color: 'var(--text-main)',
          // The id is a single opaque token: never break it across lines (a
          // wrapped `sess_…` reads as two ids). Narrow windows ellipsize
          // instead; the full value is in the title tooltip and the
          // click-copy target.
          whiteSpace: 'nowrap',
        }}
      >
        {/* Accent guide rails: one per ancestor depth, spanning the full cell
            height (padding included, plus the row rule) so sibling rows'
            rails meet and read as one continuous branch line. */}
        {Array.from({ length: depth }, (_, level) => (
          <span
            key={level}
            aria-hidden
            className="session-tree-rail"
            style={{ left: BRANCH_RAIL_BASE + level * BRANCH_INDENT }}
          />
        ))}
        {/* The WHOLE cell body takes the branch indent — id line, parent chip,
            client refs and prompt alike — so the rails live in the gutter and
            never cut through a wrapped line. */}
        <div style={{ paddingLeft: depth ? depth * BRANCH_INDENT : 0, minWidth: 0 }}>
          <span
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              minWidth: 0,
            }}
          >
            {childCount > 0 ? (
              <button
                type="button"
                aria-expanded={!collapsedBranches.has(s.id)}
                title={t(collapsedBranches.has(s.id) ? 'sessions.branchExpand' : 'sessions.branchCollapse')}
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
            {/* Minting side rides IN FRONT of the id (see IdSourceBadge): as a
                prefix it labels the value that follows, always stays visible
                when the cell ellipsizes (a trailing badge is the first thing a
                truncated row drops), and keeps the copy target = the id alone. */}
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
              onClick={() => void copy(s.id, 'sessions.copiedSessionId')}
            >
              {formatSessionId(s.id)}
            </span>
          </span>
          {/* Internal marker: with the filter on, internal rows never reach the
              client at all (server-side exclusion), so this badge only ever
              appears after the checkbox above was cleared — it is what makes
              those rows identifiable. */}
          <InternalBadge s={s} style={{ marginLeft: '6px', verticalAlign: 'middle' }} />
          {/* Subagent branch: names the parent session so a child row can be
              correlated with the conversation it grew from. Click copies the
              full parent id. */}
          {(s.agentRole === 'subagent' || s.parentSessionId) && (
            <div style={{ marginTop: '3px', minWidth: 0 }}>
              <ParentSessionChip s={s} />
            </div>
          )}
          {/* Client-minted conversation id(s): the OTHER half of the mapping
              (ADR-0002 §1). Line 2, right under the gateway id, so the two id
              namespaces read as a pair. */}
          {s.clientRefs && s.clientRefs.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '3px', minWidth: 0 }}>
              <ClientRefChips refs={s.clientRefs} />
            </div>
          )}
          {s.requiredCapabilities && s.requiredCapabilities.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '3px', minWidth: 0 }}>
              <CapabilityLatchChips s={s} />
            </div>
          )}
          {/* Title = first user prompt (backend-capped summary); single line,
              ellipsized, full text in the tooltip. It follows the id pair: the
              ids identify, the title says what the conversation was about. */}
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
              onClick={() => void copy(s.firstUserMessage!, 'sessions.copiedPrompt')}
            >
              {s.firstUserMessage}
            </div>
          )}
        </div>
      </td>
      <td
        style={{
          // Tightest horizontal padding of any cell: the column is only 88px
          // and each side's padding comes straight out of the badge text.
          padding: '10px 8px',
          textAlign: 'center',
        }}
      >
        {hasOrigin ? (
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '4px' }}>
            <OriginChips s={s} />
          </div>
        ) : (
          <span>{NO_VALUE}</span>
        )}
      </td>
      <td style={{ padding: '10px 14px', fontWeight: 'var(--font-regular)', textAlign: 'center' }}>
        <ModelRefCell model={s.currentModel} provider={s.currentProvider} tier={<TierBadge s={s} />} />
        <BoundCredentialChip s={s} />
      </td>
      <td style={{ padding: '10px 14px', textAlign: 'center' }}>
        <SwitchCountButton s={s} onView={actions.onViewSwitches} />
      </td>
      <td style={{ padding: '10px 14px', textAlign: 'center' }}>{s.turnCount}</td>
      <td style={{ padding: '10px 14px', fontFamily: FONT_MONO, textAlign: 'center' }}>
        {s.traceCount.toLocaleString()}
      </td>
      <td style={{ padding: 0, textAlign: 'left' }}>
        {/* Volume: In / Cached / Out / Hit — 1×4 stack, same shape as the
            speed cell (see .tokens-stat-grid in index.css). A session whose
            fixed prefix dominates adds a fifth ADVISORY row. The WHOLE cell
            shares the card view's HoverCard + tokensTip body, so both views
            explain the same figures with one component; exact counts and
            advisory text live in the card, not per-row titles. */}
        <HoverCard as="div" content={tokensTip(s, t)} style={{ padding: '10px 10px' }}>
          <div className="tokens-stat-grid">
            <TokenStatRow
              label={t('sessions.tokenIn')}
              value={tokenDisplay(s.inputTokens)}
            />
            <TokenStatRow
              label={t('sessions.tokenCached')}
              value={tokenDisplay(s.cachedTokens)}
              color={s.cachedTokens > 0 ? 'var(--accent-emerald)' : 'var(--text-dim)'}
            />
            <TokenStatRow
              label={t('sessions.tokenOut')}
              value={tokenDisplay(s.outputTokens)}
              color="var(--text-muted)"
            />
            <TokenStatRow
              label={t('sessions.tokenHit')}
              value={
                s.inputTokens > 0
                  ? // Integer percent: a half-column is ~60px of room at ordinary
                    // window widths, and one decimal pushes "100.0%" past it (the
                    // row would ellipsize). The exact rate is in the hover card.
                    `${Math.round((s.cachedTokens / s.inputTokens) * 100)}%`
                  : NO_VALUE
              }
              color="var(--text-dim)"
            />
            {/* Repeated fixed prefix (instructions + tool defs), from the
                traces' byte measurement — see fixedPrefixAdvisory. */}
            <FixedPrefixRow s={s} />
            {/* Cache breakpoints the served wire dropped (ADR-0053). */}
            <DroppedCacheRow s={s} />
            {/* Tool-result attachments degraded to an omitted marker (ADR-0054). */}
            <DegradedToolResultRow s={s} />
            {/* Builtin/custom tool definitions dropped at a portable-Chat boundary. */}
            <DroppedToolsRow s={s} />
            {/* Signed reasoning / tool-call metadata stripped for chat clients. */}
            <StrippedSignatureRow s={s} />
            {/* Protocol-native chain snapshot activity (ADR-0062). */}
            <NativeChainRow s={s} />
            {/* Gateway compression stages (RTK, headroom, caveman). */}
            <CompressionRow s={s} />
          </div>
        </HoverCard>
      </td>
      <td style={{ padding: 0, textAlign: 'left' }}>
        {/* Speed cell — same 1×4 shape as the tokens cell (shared CSS):
            TTFT P50 → P95 → output tok/s → stall ratio, one metric per line,
            label carries the qualifier so the bare value never squeezes it
            out. Blank when never streamed. The WHOLE cell shares the card
            view's HoverCard + speedTip body, so both views explain the same
            figures with one component; per-row titles are gone (they would
            stack a second tooltip on top of the card). The td padding rides
            the trigger wrapper so hovering the cell's padding counts too. */}
        <HoverCard as="div" content={speedTip(s, t)} style={{ padding: '10px 10px' }}>
          <div className="tokens-speed-stack">
            <TokenStatRow
              // The LABEL carries the unit ("TTFT P50"), the value stays a bare
              // compact number. The full figure + unit + sample count ride the
              // shared hover card.
              label={`${t('usage.ttft')} P50`}
              value={s.ttftP50Ms !== undefined ? fmtLatency(s.ttftP50Ms) : NO_VALUE}
              color="var(--text-muted)"
            />
            <TokenStatRow
              // Same metric as the row above, tail percentile: below two samples
              // P95 IS P50 — showing the same number twice reads as a bug, hence
              // a blank.
              label={`${t('usage.ttft')} P95`}
              value={s.ttftP95Ms !== undefined && s.ttftSamples >= 2 ? fmtLatency(s.ttftP95Ms) : NO_VALUE}
              color="var(--text-dim)"
            />
            <TokenStatRow
              label={`${t('sessions.speedOutput')} ${t('usage.thToks')}`}
              value={s.genOutputTokens > 0 && s.genMsSum > 0 ? formatSpeed(decodeRate(s.genOutputTokens, s.genMsSum)) : NO_VALUE}
              color="var(--text-muted)"
            />
            {/* Perceived stall ratio: share of the decode window spent in ≥1 s
                pauses. A BLANK value means no gap was measurable. */}
            <TokenStatRow
              label={t('sessions.speedStallRatio')}
              value={fmtStallRatio(s.stallRatio)}
              color={s.stallRatio !== undefined && s.stallRatio >= STALL_RATIO_WARN ? 'var(--accent-amber)' : 'var(--text-dim)'}
            />
          </div>
        </HoverCard>
      </td>
      <td
        style={{
          padding: '10px 14px',
          textAlign: 'center',
          fontFamily: FONT_MONO,
          // Belt and braces: a cost figure with more digits than the column
          // allows must ellipsize in place, never spill into the Active column.
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          // Unpriced turns make the sum a FLOOR; dim the figure so a partial
          // total never reads as the session's real spend.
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
      <td style={{ ...stickyBodyCell, padding: '10px 12px' }}>
        <SessionActions session={s} captureOn={captureOn} actions={actions} />
      </td>
    </tr>
  );
};
