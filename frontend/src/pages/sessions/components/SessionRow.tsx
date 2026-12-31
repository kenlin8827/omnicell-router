import React from 'react';
import { ChevronDown, ChevronRight, GitBranch } from 'lucide-react';
import { ModelFamilyLogo } from '../../../components/ModelFamilyLogo';
import { decodeRate, fmtLatency, formatCost, formatCostCompact, formatSessionId, formatSpeed } from '../../../lib/format';
import { FONT_MONO } from '../../../lib/fonts';
import { useI18n } from '../../../i18n/I18nContext';
import { stickyBodyCell } from '../../../components/ScrollTable';
import { HoverCard } from '../../../components/HoverCard';
import { BRANCH_INDENT, BRANCH_RAIL_BASE, NO_VALUE, STALL_RATIO_WARN } from '../constants';
import { fmtStallRatio, tokenDisplay, type SessionRowModel } from '../domain';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useScrollHighlight } from '../hooks/useScrollHighlight';
import { isSelectionIgnoredClick, type SessionRowActions } from '../types';
import {
  AdvisoryMark,
  IdSourceBadge,
  LastActiveCell,
  ModelRefInline,
  PromptBadge,
  TierBadge,
  TokenStatRow,
  speedTip,
  tokensTip,
} from './cells';
import { SessionActions } from './SessionActions';
import {
  BoundCredentialChip,
  ClientRefChips,
  DecisionModeIcon,
  InternalBadge,
  OriginChips,
  CapabilityLatchChips,
  ParentSessionChip,
  SwitchCountButton,
} from './SessionChips';
import { ICON_SIZE } from '../../../lib/icon-size';

/**
 * One table row of the sessions table. Purely presentational: the row owns
 * the cell layout, while shared chips (`SessionChips`), the action bar
 * (`SessionActions`) and cell atoms (`cells/`) are reused by the card view.
 */
export const SessionRow: React.FC<{
  row: SessionRowModel;
  expandedBranches: Set<string>;
  onToggleBranch: (id: string) => void;
  captureOn: boolean;
  actions: SessionRowActions;
  highlight?: boolean;
  selected?: boolean;
  onSelect: () => void;
}> = ({ row, expandedBranches, onToggleBranch, captureOn, actions, highlight, selected, onSelect }) => {
  const { t } = useI18n();
  const copy = useCopyFeedback();
  const { session: s, depth, childCount } = row;
  const rowRef = useScrollHighlight<HTMLTableRowElement>(!!highlight);
  const handleSelectClick = (e: React.MouseEvent<HTMLTableRowElement>) => {
    if (isSelectionIgnoredClick(e.target)) return;
    onSelect();
  };

  return (
    <tr
      ref={rowRef}
      data-session-id={s.id}
      data-selected={selected ? 'true' : undefined}
      onClick={handleSelectClick}
      style={{ borderBottom: '1px solid var(--divider)' }}
    >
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
            client refs, apps, model and prompt alike — so the rails live in the
            gutter and never cut through a wrapped line. One flex column with
            a uniform gap keeps every stacked line equidistant instead of
            per-line margin tweaks. */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            paddingLeft: depth ? depth * BRANCH_INDENT : 0,
            minWidth: 0,
          }}
        >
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
                aria-expanded={expandedBranches.has(s.id)}
                title={t(expandedBranches.has(s.id) ? 'sessions.branchCollapse' : 'sessions.branchExpand')}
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
                {expandedBranches.has(s.id) ? <ChevronDown size={ICON_SIZE['xs']} /> : <ChevronRight size={ICON_SIZE['xs']} />}
              </button>
            ) : depth > 0 ? (
              <GitBranch size={ICON_SIZE['xs']} style={{ flex: 'none', color: 'var(--text-dim)' }} />
            ) : null}
            {/* Minting side rides IN FRONT of the id (see IdSourceBadge): as a
                prefix it labels the value that follows, always stays visible
                when the cell ellipsizes (a trailing badge is the first thing a
                truncated row drops), and keeps the copy target = the id alone. */}
            {s.idSource && <IdSourceBadge source={s.idSource} t={t} />}
            <span
              title={s.id}
              data-selection-ignore=""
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
            {/* Internal marker: with the filter on, internal rows never reach
                the client at all (server-side exclusion), so this badge only
                ever appears after the checkbox above was cleared — it is what
                makes those rows identifiable. */}
            <InternalBadge s={s} style={{ flex: 'none' }} />
          </span>
          {/* Subagent branch: names the parent session so a child row can be
              correlated with the conversation it grew from. Click copies the
              full parent id. */}
          {(s.agentRole === 'subagent' || s.parentSessionId) && (
            <div style={{ minWidth: 0 }}>
              <ParentSessionChip s={s} />
            </div>
          )}
          {/* Client-minted conversation id(s): the OTHER half of the mapping
              (ADR-0002 §1). Line 2, right under the gateway id, so the two id
              namespaces read as a pair. */}
          {s.clientRefs && s.clientRefs.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', minWidth: 0 }}>
              <ClientRefChips refs={s.clientRefs} />
            </div>
          )}
          {s.requiredCapabilities && s.requiredCapabilities.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', minWidth: 0 }}>
              <CapabilityLatchChips s={s} />
            </div>
          )}
          {/* Model line: the serving model + bound credential, its own row
              (mirrors the card's Model meta span). The family mark falls back
              to the serving provider's mark, then its initial; the tier badge
              rides the model ref. */}
          {(s.currentModel !== null || Boolean(s.boundKeyHashPrefix)) && (
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 6,
                minWidth: 0,
                fontFamily: 'var(--font-sans)',
              }}
            >
              {s.currentModel !== null && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <ModelFamilyLogo
                    name={s.currentModel}
                    repo={s.currentModel}
                    filename={s.currentModel}
                    fallbackName={s.currentModel}
                    providerId={s.currentProvider ?? undefined}
                    size={16}
                  />
                  <ModelRefInline
                    model={s.currentModel}
                    provider={s.currentProvider}
                    tier={<TierBadge s={s} flat />}
                  />
                </span>
              )}
              <BoundCredentialChip s={s} inline />
            </div>
          )}
          {/* Title = first user prompt (backend-capped summary); clamped to two
              lines with the full text in the tooltip. It closes the cell under
              the identity/model block: the machine facts sit above, the human
              subject reads last. */}
          {s.firstUserMessage && (
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, minWidth: 0 }}>
              {/* Line-box wrapper: the chip centres on the prompt's FIRST text
                  line (font-size × inherited leading), not on the two-line
                  clamp box; wrapped lines align under the text, not the chip. */}
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  flex: 'none',
                  height: 'calc(var(--text-xs) * var(--leading-normal))',
                }}
              >
                <PromptBadge t={t} />
              </span>
              <div
                title={s.firstUserMessage}
                data-selection-ignore=""
                style={{
                  flex: '1 1 auto',
                  minWidth: 0,
                  fontSize: 'var(--text-xs)',
                  color: 'var(--text-dim)',
                  display: '-webkit-box',
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: 'vertical',
                  whiteSpace: 'normal',
                  overflow: 'hidden',
                  overflowWrap: 'anywhere',
                  cursor: 'copy',
                }}
                onClick={() => void copy(s.firstUserMessage!, 'sessions.copiedPrompt')}
              >
                {s.firstUserMessage}
              </div>
            </div>
          )}
        </div>
      </td>
      {/* App identity column: the app-key / client-family chips (OriginChips)
          — TEXT-bearing chips, so they get a track of their own instead of
          stacking inside the identity block. `stack` puts ONE chip per line,
          capped to the column; a session with neither renders the blank-line
          placeholder like every other unmeasured figure. */}
      <td style={{ padding: '10px 10px', textAlign: 'center', fontFamily: 'var(--font-sans)' }}>
        <OriginChips s={s} stack />
      </td>
      <td style={{ padding: '10px 8px', textAlign: 'center' }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 4 }}>
          <DecisionModeIcon mode={s.decisionMode} />
          <SwitchCountButton s={s} onView={actions.onViewSwitches} />
        </div>
      </td>
      <td style={{ padding: '10px 14px', textAlign: 'center' }}>{s.turnCount}</td>
      <td style={{ padding: '10px 14px', fontFamily: FONT_MONO, textAlign: 'center' }}>
        {s.traceCount.toLocaleString()}
      </td>
      <td style={{ padding: 0, textAlign: 'left' }}>
        {/* Volume: In / Cached / Out / Hit — 1×4 stack, same shape as the
            speed cell (see .tokens-stat-grid in index.css). The WHOLE cell
            shares the card view's HoverCard + tokensTip body, so both views
            explain the same figures with one component; exact counts and
            advisory text live in the card, not per-row titles.

            Advisories ride ONE trailing mark on the last row instead of a row
            each: seven optional rows made a single session's row up to three
            times taller than its neighbours, and the amber warning they carried
            is preserved by the mark's own colour. */}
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
              trailing={<AdvisoryMark s={s} />}
            />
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
      <td
        style={{
          ...stickyBodyCell,
          padding: '10px 12px',
        }}
      >
        <SessionActions session={s} captureOn={captureOn} actions={actions} />
      </td>
    </tr>
  );
};
