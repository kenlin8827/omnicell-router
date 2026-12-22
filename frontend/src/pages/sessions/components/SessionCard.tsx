import React from 'react';
import { ChevronDown, ChevronRight, GitBranch } from 'lucide-react';
import { decodeRate, formatCost, formatCostCompact, formatSpeed } from '../../../lib/format';
import { FONT_MONO } from '../../../lib/fonts';
import { useI18n } from '../../../i18n/I18nContext';
import { NO_VALUE } from '../constants';
import { compressionTip, droppedToolsTip, fixedPrefixAdvisory, nativeChainTip, tokenDisplay, type SessionRowModel } from '../domain';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import type { SessionRowActions } from '../types';
import { IdSourceBadge, LastActiveCell, ModelRefInline, TierBadge, speedSubLine } from './cells';
import { SessionActions } from './SessionActions';
import {
  BoundCredentialChip,
  ClientRefChips,
  InternalBadge,
  OriginChips,
  ParentSessionChip,
  SwitchCountButton,
} from './SessionChips';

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
 * One session as a full-width panel — the card-view counterpart of
 * `SessionRow`: the SAME row model and the SAME shared chips / actions / cell
 * atoms, laid out as sections instead of 13 squeezed columns.
 */
export const SessionCard: React.FC<{
  row: SessionRowModel;
  collapsedBranches: Set<string>;
  onToggleBranch: (id: string) => void;
  captureOn: boolean;
  actions: SessionRowActions;
  /** Subagent cards nested INSIDE this card (card view wraps the branch). */
  children?: React.ReactNode;
}> = ({ row, collapsedBranches, onToggleBranch, captureOn, actions, children }) => {
  const { t } = useI18n();
  const copy = useCopyFeedback();
  const { session: s, depth, childCount } = row;
  const prefix = fixedPrefixAdvisory(s);
  const hasOrigin = Boolean((s.apiKeys && s.apiKeys.length > 0) || (s.clientFamilies && s.clientFamilies.length > 0));
  const nestedChildren = React.Children.count(children) > 0 ? children : null;

  return (
    <div className="session-card">
      {/* Header: identity left, actions right — the actions stay reachable
          without a horizontal scan, mirroring the sticky table column. */}
      <div className="session-card-header" style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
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
        {s.idSource && <IdSourceBadge source={s.idSource} t={t} />}
        <span
          title={s.id}
          onClick={() => void copy(s.id, 'sessions.copiedSessionId')}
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
        <InternalBadge s={s} style={{ flex: 'none' }} />
        <span style={{ flex: '1 1 auto' }} />
        {/* Recency belongs to the HEADER (which session, how fresh), not to
            the metric band — it is context, not a measurement. `inline` keeps
            date + clock on ONE line: the stacked shape is a narrow COLUMN's
            compromise, and in this row it wrapped the pair and knocked the
            action icons off the axis. */}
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
          <span className="session-card-label session-card-recency-label">{t('sessions.thActive')}</span>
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
        <span style={{ flex: 'none', marginLeft: 8 }}>
          <SessionActions session={s} captureOn={captureOn} actions={actions} />
        </span>
      </div>
      {/* The id pair: parent-session chip (subagent branch) + the client-minted
          ref chips, same chrome and click-copy as the table. */}
      {(s.parentSessionId || (s.clientRefs && s.clientRefs.length > 0)) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', minWidth: 0 }}>
          <ParentSessionChip s={s} />
          <ClientRefChips refs={s.clientRefs} />
        </div>
      )}
      {/* Meta row: identity facts as ONE wrapping line — apps, the model that
          served the last turn (with its tier and bound credential) and the
          switch count. Inline instead of stacked columns: three stretched
          columns left the right half of every card empty. */}
      <div className="session-card-meta">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <CardMetaLabel>{t('sessions.thApps')}</CardMetaLabel>
          {hasOrigin ? (
            <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '4px', minWidth: 0 }}>
              <OriginChips s={s} />
            </span>
          ) : (
            <span>{NO_VALUE}</span>
          )}
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <CardMetaLabel>{t('sessions.thCurrent')}</CardMetaLabel>
          <ModelRefInline model={s.currentModel} provider={s.currentProvider} tier={<TierBadge s={s} flat />} />
          <BoundCredentialChip s={s} inline />
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <CardMetaLabel>{t('sessions.thSwitches')}</CardMetaLabel>
          <SwitchCountButton s={s} onView={actions.onViewSwitches} />
        </span>
      </div>
      {/* First user prompt — full text in the tooltip, click copies. It sits
          after the identity facts so the model/application context is read
          before the conversation title. */}
      {s.firstUserMessage && (
        <div
          className="session-card-prompt"
          title={s.firstUserMessage}
          onClick={() => void copy(s.firstUserMessage!, 'sessions.copiedPrompt')}
        >
          {s.firstUserMessage}
        </div>
      )}
      {/* KPI band: FOUR headline figures, one per column, each with at most one
          dim sub-line. A flat strip of twelve equal-weight stats has no
          hierarchy at all — cost / volume / scale / speed are promoted to the
          headline and their components demoted to the sub-line (full detail in
          the tooltip). Every advisory rides the sub-line of the figure it
          explains — there is no footnote row below the band. */}
      <div className="session-card-tiles">
        <CardTile
          label={t('sessions.thCost')}
          value={s.unpricedTurns > 0 ? `≥ ${formatCostCompact(s.costUsd)}` : formatCostCompact(s.costUsd)}
          title={
            s.unpricedTurns > 0
              ? `${formatCost(s.costUsd)} — ${t('sessions.costUnknownTip')}`
              : formatCost(s.costUsd)
          }
          color={s.unpricedTurns > 0 ? 'var(--text-dim)' : 'var(--accent-amber)'}
          sub={
            s.unpricedTurns > 0 || prefix ? (
              <>
                {s.unpricedTurns > 0 && t('sessions.modelUnpriced', { n: s.unpricedTurns })}
                {prefix && (
                  <span
                    style={{ color: 'var(--accent-amber)' }}
                    title={t('sessions.prefixShareTip', { pct: prefix.pct, kb: prefix.kb })}
                  >
                    {s.unpricedTurns > 0 && ' · '}
                    {t('sessions.prefixShare')} {prefix.pct}%
                  </span>
                )}
              </>
            ) : (
              t('sessions.costPriced')
            )
          }
          subColor={s.unpricedTurns > 0 || prefix ? 'var(--accent-amber)' : undefined}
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
                  {/* Hit rate is a ratio OF these tokens, so it belongs beside
                      them; the tooltip carries the precise value. */}
                  {' · '}
                  <span title={t('sessions.cacheHitRate', { pct: ((s.cachedTokens / s.inputTokens) * 100).toFixed(1) })}>
                    {t('sessions.tokenHit')} {Math.round((s.cachedTokens / s.inputTokens) * 100)}%
                  </span>
                </>
              )}
              {/* Dropped cache markers explain the cache figures above: the
                  gateway dropped breakpoints this line caches anyway. */}
              {s.droppedCacheTurns > 0 && (
                <span
                  style={{ color: 'var(--accent-amber)' }}
                  title={t('sessions.cacheDroppedTip', { count: s.droppedCacheTurns })}
                >
                  {' · '}
                  {t('sessions.cacheDropped')} {s.droppedCacheMarkers}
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
              {s.droppedToolTurns > 0 && (
                <span
                  style={{ color: 'var(--accent-amber)' }}
                  title={droppedToolsTip(s, t)}
                >
                  {' · '}
                  {t('sessions.droppedTools')} {s.droppedToolDefs}
                </span>
              )}
              {s.strippedSignatureTurns > 0 && (
                <span
                  style={{ color: 'var(--accent-amber)' }}
                  title={t('sessions.signatureStrippedTip', { count: s.strippedSignatureTurns })}
                >
                  {' · '}
                  {t('sessions.signatureStripped')} {s.strippedSignatures}
                </span>
              )}
              {s.nativeChain && s.nativeChain.requests > 0 && (
                <span
                  style={{
                    color:
                      s.nativeChain.failed > 0 ||
                      s.nativeChain.rebased > 0 ||
                      s.nativeChain.droppedNativeItems > 0
                        ? 'var(--accent-amber)'
                        : undefined,
                  }}
                  title={nativeChainTip(s, t)}
                >
                  {' · '}
                  {t('sessions.nativeChain')} {s.nativeChain.requests}
                </span>
              )}
              {s.compression && s.compression.turns > 0 && (
                <span
                  style={{ color: s.compression.skippedTurns > 0 ? 'var(--accent-amber)' : undefined }}
                  title={compressionTip(s, t)}
                >
                  {' · '}
                  {t('sessions.compression')} {s.compression.turns}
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
            s.genOutputTokens > 0 && s.genMsSum > 0 ? formatSpeed(decodeRate(s.genOutputTokens, s.genMsSum)) : NO_VALUE
          }
          title={
            s.genOutputTokens > 0 && s.genMsSum > 0
              ? `${formatSpeed(decodeRate(s.genOutputTokens, s.genMsSum))} ${t('usage.thToks')} · ${t('sessions.speedOutputTip')}`
              : t('sessions.speedOutputTip')
          }
          sub={speedSubLine(s, t)}
        />
      </div>
      {/* Nested branch: child cards live INSIDE the parent card's frame, under
          a guide rail that joins siblings — the branch reads as one unit
          instead of sibling panels that merely sit further right. */}
      {nestedChildren && <div className="session-card-children">{nestedChildren}</div>}
    </div>
  );
};
