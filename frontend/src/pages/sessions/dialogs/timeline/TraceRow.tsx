import React from 'react';
import { Minimize2, Waypoints, Wrench } from 'lucide-react';
import type { TraceRecord } from '../../../../lib/api';
import { decodeRate, fmtLatency, formatCost, formatCostCompact, formatSpeed } from '../../../../lib/format';
import { FONT_MONO } from '../../../../lib/fonts';
import { useI18n } from '../../../../i18n/I18nContext';
import { EgressIcon } from '../../../../components/EgressIcon';
import { NO_VALUE, STALL_RATIO_WARN } from '../../constants';
import { compressionTraceTip, droppedToolsTraceTip, fmtStallRatio, nativeChainTraceTip } from '../../domain';
import { EffortCell, MODEL_LINE_STYLE, PromptCell, ProtocolMap, StreamMap } from '../../components/cells';
import { ICON_SIZE } from '../../../../lib/icon-size';

/** Shared compact style for centered cells in the request-detail table. */
const DETAIL_TD_CENTER: React.CSSProperties = {
  padding: '6px 8px',
  textAlign: 'center',
  fontFamily: FONT_MONO,
  fontSize: 'var(--text-xs)',
  whiteSpace: 'nowrap',
};

/** ONE exchange row, shared by both view modes — the tree renders it under its
 *  turn band, the flat view as the whole list, so the two can never drift. */
export const TraceRow: React.FC<{ tr: TraceRecord }> = ({ tr }) => {
  const { t } = useI18n();
  // Same unit as the session row (share of the decode window), computed per
  // turn; undefined when unmeasurable.
  const stallShare =
    tr.execution.stalledMs != null && tr.execution.genMs != null && tr.execution.genMs > 0
      ? tr.execution.stalledMs / tr.execution.genMs
      : undefined;
  const droppedTools = tr.request?.droppedTools;
  const droppedCount = droppedTools?.length ?? tr.request?.droppedToolDefs ?? 0;
  const nativeChain = tr.execution.nativeChain;
  const compression = tr.request?.compression;
  const compressionStages = compression
    ? [compression.rtk, compression.headroom, compression.caveman, compression.headroomSkippedReason].filter(Boolean).length
    : 0;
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
            style={{ marginLeft: 6, color: 'var(--accent-amber)', cursor: 'help', fontSize: 'var(--text-2xs)' }}
          >
            ⊘{tr.execution.structuralSkips?.length}
          </span>
        )}
        {(tr.request?.degradedMediaParts ?? 0) > 0 && (
          <span
            title={
              tr.request?.degradedMediaKinds?.length
                ? `${tr.request.degradedMediaKinds.join(', ')} (${tr.request.degradedMediaParts})`
                : `${tr.request?.degradedMediaParts}`
            }
            style={{ marginLeft: 6, color: 'var(--accent-amber)', cursor: 'help', fontSize: 'var(--text-2xs)' }}
          >
            ▽{tr.request?.degradedMediaParts}
          </span>
        )}
        {droppedCount > 0 && (
          <span
            title={droppedToolsTraceTip(droppedCount, droppedTools, t)}
            aria-label={t('sessions.droppedTools')}
            style={{ marginLeft: 6, color: 'var(--accent-amber)', cursor: 'help', fontSize: 'var(--text-2xs)' }}
          >
            <Wrench size={ICON_SIZE['2xs']} aria-hidden style={{ verticalAlign: 'middle', marginRight: 2 }} />−{droppedCount}
          </span>
        )}
        {nativeChain && (
          <span
            title={nativeChainTraceTip(nativeChain, t)}
            aria-label={t('sessions.nativeChain')}
            style={{
              marginLeft: 6,
              color:
                nativeChain.outcome === 'failed' ||
                nativeChain.outcome === 'rebased' ||
                (nativeChain.droppedNativeItems ?? 0) > 0
                  ? 'var(--accent-amber)'
                  : 'var(--text-dim)',
              cursor: 'help',
              fontSize: 'var(--text-2xs)',
            }}
          >
            <Waypoints size={ICON_SIZE['2xs']} aria-hidden style={{ verticalAlign: 'middle', marginRight: 2 }} />
            {nativeChain.restoredItems ?? 0}
          </span>
        )}
        {compression && (
          <span
            title={compressionTraceTip(compression, t)}
            aria-label={t('sessions.compression')}
            style={{
              marginLeft: 6,
              color: compression.headroomSkippedReason ? 'var(--accent-amber)' : 'var(--text-dim)',
              cursor: 'help',
              fontSize: 'var(--text-2xs)',
            }}
          >
            <Minimize2 size={ICON_SIZE['2xs']} aria-hidden style={{ verticalAlign: 'middle', marginRight: 2 }} />
            {compressionStages}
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
