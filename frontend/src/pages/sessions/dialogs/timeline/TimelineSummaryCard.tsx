import React from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { SessionRecord, TraceRecord } from '../../../../lib/api';
import { copyToClipboard } from '../../../../lib/clipboard';
import { decodeRate, fmtLatency, formatCost, formatCostCompact, formatSpeed } from '../../../../lib/format';
import { FONT_MONO } from '../../../../lib/fonts';
import { useI18n } from '../../../../i18n/I18nContext';
import { useToast } from '../../../../components/ToastProvider';
import { Descriptions } from '../../../../components/Descriptions';
import { NO_VALUE, STALL_RATIO_WARN } from '../../constants';
import { compressionTip, droppedToolsTip, fmtStallRatio, formatCompressionSkippedReasons, formatDroppedTools, formatNativeChainReasons, modelFullRef, nativeChainTip, tokenDisplay } from '../../domain';
import { ProtocolMap, StreamMap, SummarySeries, SummaryStat, TierBadge } from '../../components/cells';
import { ICON_SIZE } from '../../../../lib/icon-size';

/** Session summary card inside the request-detail dialog (collapsible). */
export const TimelineSummaryCard: React.FC<{
  session: SessionRecord;
  open: boolean;
  onToggle: () => void;
  traces: TraceRecord[];
  detailDesc: boolean;
}> = ({ session, open, onToggle, traces, detailDesc }) => {
  const { t } = useI18n();
  const toast = useToast();
  return (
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
        aria-expanded={open}
        onClick={onToggle}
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
          fontWeight: 'var(--font-medium)',
          textTransform: 'uppercase',
          letterSpacing: 'var(--tracking-label)',
          textAlign: 'left',
        }}
      >
        {open ? <ChevronDown size={ICON_SIZE['xs']} /> : <ChevronRight size={ICON_SIZE['xs']} />}
        <span>{t('sessions.summaryTitle')}</span>
        {!open && (
          <span
            style={{
              marginLeft: 'auto',
              fontFamily: FONT_MONO,
              fontSize: 'var(--text-xs)',
              textTransform: 'none',
              letterSpacing: 'var(--tracking-normal)',
              color: 'var(--text-muted)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {modelFullRef(session.currentModel, session.currentProvider)}
            {session.ttftP50Ms !== undefined
              ? ` · ${t('usage.ttft')} ${fmtLatency(session.ttftP50Ms)}`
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
      {session.firstUserMessage && (
        <div style={{ padding: '2px 12px 9px', minWidth: 0 }}>
          <span
            title={session.firstUserMessage}
            style={{
              display: 'block',
              cursor: 'copy',
              fontFamily: FONT_MONO,
              fontSize: 'var(--text-sm)',
              whiteSpace: open ? 'pre-wrap' : 'nowrap',
              overflow: open ? 'visible' : 'hidden',
              textOverflow: open ? 'clip' : 'ellipsis',
              overflowWrap: 'anywhere',
            }}
            onClick={async () => {
              const ok = await copyToClipboard(session.firstUserMessage!);
              if (ok) toast.success(t('sessions.copiedPrompt'));
              else toast.error(t('sessions.copyFailed'));
            }}
          >
            {session.firstUserMessage}
          </span>
        </div>
      )}
      {open && (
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
                    title={modelFullRef(session.currentModel, session.currentProvider)}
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
                    {modelFullRef(session.currentModel, session.currentProvider)}
                  </span>
                ),
              },
              {
                key: 'tier',
                label: t('sessions.thTier'),
                children: <TierBadge s={session} />,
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
                    {session.unpricedTurns > 0 ? `≥ ${formatCost(session.costUsd)}` : formatCost(session.costUsd)}
                  </span>
                ),
              },
              // Per-model split of the same total (backend aggregate,
              // trace-derived). Rendered ONLY for a genuinely mixed
              // session — a single-model session's card stays exactly
              // as it was, and the backend omits the field entirely.
              ...(session.byModel && session.byModel.length > 1
                ? [(() => {
                    const rows = session.byModel!;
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
                    {session.traceCount.toLocaleString()}
                  </span>
                ),
              },
              {
                key: 'turns',
                label: t('sessions.thTurns'),
                title: t('sessions.thTurnsTip'),
                children: (
                  <span style={{ fontFamily: FONT_MONO, fontWeight: 'var(--font-regular)', fontSize: 'var(--text-sm)' }}>
                    {session.turnCount.toLocaleString()}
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
                    ? traces[traces.length - 1]
                    : traces[0];
                  // A conversation may switch protocol mid-flight (the
                  // playground does exactly that on one session), so the
                  // first-request badge must never imply the whole session.
                  const wires = [...new Set(traces.map((tr) => tr.request?.inboundWire))];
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
                            value={tokenDisplay(session.inputTokens)}
                            title={session.inputTokens.toLocaleString()}
                          />
                        ),
                      },
                      {
                        key: 'cached',
                        node: (
                          <SummaryStat
                            label={t('sessions.tokenCached')}
                            value={tokenDisplay(session.cachedTokens)}
                            title={session.cachedTokens.toLocaleString()}
                            color={session.cachedTokens > 0 ? 'var(--accent-emerald)' : 'var(--text-dim)'}
                          />
                        ),
                      },
                      {
                        key: 'out',
                        node: (
                          <SummaryStat
                            label={t('sessions.tokenOut')}
                            value={tokenDisplay(session.outputTokens)}
                            title={session.outputTokens.toLocaleString()}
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
                              session.inputTokens > 0
                                ? `${Math.round((session.cachedTokens / session.inputTokens) * 100)}%`
                                : NO_VALUE
                            }
                            title={
                              session.inputTokens > 0
                                ? t('sessions.cacheHitRate', {
                                    pct: ((session.cachedTokens / session.inputTokens) * 100).toFixed(1),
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
                              session.ttftP50Ms !== undefined ? fmtLatency(session.ttftP50Ms) : NO_VALUE
                            }
                            title={
                              session.ttftP50Ms !== undefined
                                ? `${t('sessions.ttftP50Tip')} · ${t('sessions.samples', { n: String(session.ttftSamples) })}`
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
                              session.ttftP95Ms !== undefined && session.ttftSamples >= 2
                                ? `${fmtLatency(session.ttftP95Ms)} ${t('sessions.speedP95')}`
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
                              session.genOutputTokens > 0 && session.genMsSum > 0
                                ? `${formatSpeed(decodeRate(session.genOutputTokens, session.genMsSum))} ${t('usage.thToks')}`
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
                            value={fmtStallRatio(session.stallRatio)}
                            title={t('sessions.speedStallRatioTip')}
                            color={
                              session.stallRatio !== undefined &&
                              session.stallRatio >= STALL_RATIO_WARN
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
              ...(session.droppedToolTurns > 0
                ? [
                    {
                      key: 'droppedTools',
                      label: t('sessions.droppedTools'),
                      title: droppedToolsTip(session, t),
                      span: 2,
                      children: (
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'baseline',
                            flexWrap: 'wrap',
                            gap: 8,
                            minWidth: 0,
                            fontFamily: FONT_MONO,
                          }}
                        >
                          <span style={{ fontSize: 'var(--text-sm)', color: 'var(--accent-amber)' }}>
                            {session.droppedToolDefs}
                          </span>
                          {formatDroppedTools(session.droppedTools) && (
                            <span
                              title={droppedToolsTip(session, t)}
                              style={{
                                fontSize: 'var(--text-xs)',
                                color: 'var(--text-muted)',
                                minWidth: 0,
                                overflowWrap: 'anywhere',
                              }}
                            >
                              {formatDroppedTools(session.droppedTools)}
                            </span>
                          )}
                        </div>
                      ),
                    },
                  ]
                : []),
              ...(session.nativeChain && session.nativeChain.requests > 0
                ? [
                    {
                      key: 'nativeChain',
                      label: t('sessions.nativeChain'),
                      title: nativeChainTip(session, t),
                      span: 2,
                      children: (
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'baseline',
                            flexWrap: 'wrap',
                            gap: 8,
                            minWidth: 0,
                            fontFamily: FONT_MONO,
                          }}
                        >
                          <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-main)' }}>
                            {session.nativeChain.requests}
                          </span>
                          {formatNativeChainReasons(session.nativeChain.reasons) && (
                            <span
                              title={nativeChainTip(session, t)}
                              style={{
                                fontSize: 'var(--text-xs)',
                                color: 'var(--text-muted)',
                                minWidth: 0,
                                overflowWrap: 'anywhere',
                              }}
                            >
                              {formatNativeChainReasons(session.nativeChain.reasons)}
                            </span>
                          )}
                        </div>
                      ),
                    },
                  ]
                : []),
              ...(session.compression && session.compression.turns > 0
                ? [
                    {
                      key: 'compression',
                      label: t('sessions.compression'),
                      title: compressionTip(session, t),
                      span: 2,
                      children: (
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'baseline',
                            flexWrap: 'wrap',
                            gap: 8,
                            minWidth: 0,
                            fontFamily: FONT_MONO,
                          }}
                        >
                          <span
                            style={{
                              fontSize: 'var(--text-sm)',
                              color: session.compression.skippedTurns > 0 ? 'var(--accent-amber)' : 'var(--text-main)',
                            }}
                          >
                            {session.compression.turns}
                          </span>
                          {formatCompressionSkippedReasons(session.compression.skippedReasons) && (
                            <span
                              title={compressionTip(session, t)}
                              style={{
                                fontSize: 'var(--text-xs)',
                                color: 'var(--text-muted)',
                                minWidth: 0,
                                overflowWrap: 'anywhere',
                              }}
                            >
                              {formatCompressionSkippedReasons(session.compression.skippedReasons)}
                            </span>
                          )}
                        </div>
                      ),
                    },
                  ]
                : []),
            ]}
          />
        </div>
      )}
    </div>
  );
};
