import React, { useState, useEffect, useCallback } from 'react';
import { useSearchParams, useNavigate, useNavigationType } from 'react-router-dom';
import { X, ArrowLeft } from 'lucide-react';
import { api, type UsageStatsResponse, type KeyUsageRow, type TraceRecord } from '../lib/api';
import { formatCost, shortId, decodeRate, formatRate, fmtLatency } from '../lib/format';
import { Combobox } from '../components/Combobox';
import { useI18n } from '../i18n/I18nContext';

import { FONT_MONO } from '../lib/fonts';
const REFRESH_INTERVAL_MS = 30_000;

const TIME_RANGE_OPTIONS: { value: string; labelKey: string; hours: number }[] = [
  { value: '5', labelKey: 'overview.range.5h', hours: 5 },
  { value: '24', labelKey: 'overview.range.24h', hours: 24 },
  { value: '168', labelKey: 'overview.range.7d', hours: 168 },
];

/** Header metrics for the summary table — a plain first row, never a floating sticky head. */
// Column tracks for the scoped (per-session / per-model) request grid — the
// header row and the scrolling body MUST share one template or columns drift.
const SCOPED_GRID = '64px 64px 30px minmax(90px, 1fr) 56px 56px 60px 86px 52px 44px';
const TH_STYLE: React.CSSProperties = {
  padding: '10px 14px',
};

// Sum displayed rows when the ?key= filter is on, so the cards and the table
// always describe the same population.
const sumRows = (rows: KeyUsageRow[]): UsageStatsResponse['totals'] => {
  let requests = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let latencyMsSum = 0;
  let costUsd = 0;
  let unpricedRequests = 0;
  let genOutputTokens = 0;
  let genMsSum = 0;
  for (const r of rows) {
    requests += r.requests;
    inputTokens += r.inputTokens;
    outputTokens += r.outputTokens;
    cachedTokens += r.cachedTokens;
    latencyMsSum += r.latencyMsSum;
    costUsd += r.costUsd;
    unpricedRequests += r.unpricedRequests;
    genOutputTokens += r.genOutputTokens;
    genMsSum += r.genMsSum;
  }
  return {
    requests,
    inputTokens,
    outputTokens,
    cachedTokens,
    avgLatencyMs: requests > 0 ? Math.round(latencyMsSum / requests) : 0,
    costUsd: Number(costUsd.toFixed(6)),
    unpricedRequests,
    genOutputTokens,
    genMsSum,
    degradedRequests: 0,
  };
};

export const UsagePage: React.FC = () => {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const keyFilter = searchParams.get('key') || '';
  const sessionFilter = searchParams.get('session') || '';
  const modelFilter = searchParams.get('modelId') || '';
  const [rangeHours, setRangeHours] = useState('24');
  const [data, setData] = useState<UsageStatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  // Scoped view (entered from /sessions 📊 button or a ?modelId= deep link):
  // per-request rows straight from the trace store, not the per-key aggregation.
  const [scopedTraces, setScopedTraces] = useState<TraceRecord[]>([]);

  useEffect(() => {
    if (!sessionFilter && !modelFilter) {
      setScopedTraces([]);
      return;
    }
    let alive = true;
    const hours = Number(rangeHours);
    const sinceMs = hours > 0 ? Date.now() - hours * 3_600_000 : undefined;
    const fetcher = sessionFilter
      ? api.getSessionTraces(sessionFilter)
      : api.getTracesByModel(modelFilter, sinceMs);
    fetcher
      .then(tr => {
        if (alive) setScopedTraces(tr);
      })
      .catch(err => console.error('[Usage] scoped traces failed:', err));
    return () => {
      alive = false;
    };
  }, [sessionFilter, modelFilter, rangeHours]);

  const sumTraces = (tr: TraceRecord[]): UsageStatsResponse['totals'] => {
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let latencyMsSum = 0;
    let costUsd = 0;
    let unpricedRequests = 0;
    let genOutputTokens = 0;
    let genMsSum = 0;
    for (const r of tr) {
      inputTokens += r.finops.inputTokens;
      outputTokens += r.finops.outputTokens;
      cachedTokens += r.finops.cachedTokens;
      latencyMsSum += r.execution.latencyMs;
      // Unpriced turns are skipped, not folded in as 0 — the sum then reads as
      // "cost of what we could price". `unpricedTurns` below flags the gap.
      if (r.finops.costUsd !== undefined) costUsd += r.finops.costUsd;
      else unpricedRequests++;
      // Decode-TPS pairing: both sides accumulate over streamed turns only.
      if (typeof r.execution.genMs === 'number') {
        genOutputTokens += r.finops.outputTokens;
        genMsSum += r.execution.genMs;
      }
    }
    return {
      requests: tr.length,
      inputTokens,
      outputTokens,
      cachedTokens,
      avgLatencyMs: tr.length > 0 ? Math.round(latencyMsSum / tr.length) : 0,
      costUsd: Number(costUsd.toFixed(6)),
      unpricedRequests,
      genOutputTokens,
      genMsSum,
      degradedRequests: tr.filter(r => r.execution.fallbackOccurred || r.execution.failoverOccurred).length,
    };
  };

  const load = useCallback(async () => {
    const hours = Number(rangeHours);
    const sinceMs = hours > 0 ? Date.now() - hours * 3_600_000 : undefined;
    try {
      setData(await api.getUsageStats(sinceMs));
    } catch (err) {
      console.error('[Usage] refresh failed:', err);
    } finally {
      setLoading(false);
    }
  }, [rangeHours]);

  useEffect(() => {
    load();
    const timer = setInterval(load, REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [load]);

  const allRows = data?.keys ?? [];
  const rows = keyFilter ? allRows.filter(r => r.id === keyFilter) : allRows;
  const scoped = Boolean(sessionFilter || modelFilter);
  const totals = scoped
    ? sumTraces(scopedTraces)
    : keyFilter
      ? sumRows(rows)
      : data?.totals;

  const clearFilter = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('key');
    next.delete('session');
    next.delete('modelId');
    setSearchParams(next, { replace: true });
  };

  // Decode throughput (industry TPS) over the *displayed* population —
  // `totals` already pairs numerator and denominator over streamed turns only
  // in all three branches (sumTraces / sumRows / backend totals), so the
  // quotient is a pure decode rate; '—' when nothing streamed.
  const toksRate = decodeRate(totals?.genOutputTokens ?? 0, totals?.genMsSum ?? 0);

  const cards: { label: string; value: string; color: string; tip?: string; sub?: string }[] = totals
    ? [
        { label: t('usage.thRequests'), value: totals.requests.toLocaleString(), color: 'var(--accent-emerald)' },
        { label: t('sessions.thTokensIn'), value: totals.inputTokens.toLocaleString(), color: 'var(--text-main)' },
        { label: t('sessions.thTokensOut'), value: totals.outputTokens.toLocaleString(), color: 'var(--text-main)' },
        {
          label: t('sessions.thTokensCached'),
          value: totals.cachedTokens.toLocaleString(),
          color: 'var(--accent-emerald)',
          // Token-weighted hit share of the input side; hidden when no input yet.
          sub: totals.inputTokens > 0
            ? t('sessions.cacheHitRate', { pct: ((totals.cachedTokens / totals.inputTokens) * 100).toFixed(1) })
            : undefined,
        },
        // Total = in + out; cached is a subset of input, never added again.
        { label: t('sessions.thTokensTotal'), value: (totals.inputTokens + totals.outputTokens).toLocaleString(), color: 'var(--text-main)', tip: t('sessions.tokensTotalTip') },
        {
          label: t('sessions.thCost'),
          // `≥` (dimmed) when some requests could not be priced: the sum is a
          // floor, and an undimmed total would read as the window's real spend.
          value: totals.unpricedRequests > 0 ? `≥ ${formatCost(totals.costUsd)}` : formatCost(totals.costUsd),
          color: totals.unpricedRequests > 0 ? 'var(--text-dim)' : 'var(--accent-amber)',
          ...(totals.unpricedRequests > 0 ? { tip: t('sessions.costUnknownTip') } : {}),
        },
        { label: t('overview.avgLatency'), value: fmtLatency(totals.avgLatencyMs), tip: `${totals.avgLatencyMs} ms`, color: 'var(--text-main)' },
        { label: t('usage.thToks'), value: formatRate(toksRate), color: 'var(--text-dim)', tip: t('usage.toksTip') },
      ]
    : [];

  // A filtered view is entered by drilling in (sessions 📊, keys row, model
  // cell). Show a back button when something is likely behind this URL: an
  // in-app push, or a prior tab history entry (covers refresh after drill-in).
  // A cold deep link in a fresh tab has neither, so only the filter chip X is
  // offered there.
  const navigationType = useNavigationType();
  const hasFilter = Boolean(keyFilter || sessionFilter || modelFilter);
  const canGoBack = hasFilter && (navigationType === 'PUSH' || window.history.length > 1);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <section className="page-intro">
        <div className="page-intro-copy">
          <div className="page-title-row">
            {canGoBack && <button type="button" className="app-icon-button" onClick={() => navigate(-1)} title={t('usage.back')} aria-label={t('usage.back')}><ArrowLeft size={17} /></button>}
            <h1>{sessionFilter ? t('usage.sessionTitle') : modelFilter ? t('usage.modelTitle') : t('nav.usage')}</h1>
            {(keyFilter || sessionFilter || modelFilter) && (
              <span className="active-filter">
                {sessionFilter ? shortId(sessionFilter) : modelFilter ? modelFilter : (allRows.find(r => r.id === keyFilter)?.name ?? keyFilter)}
                <button type="button" aria-label={t('usage.clearFilter')} title={t('usage.clearFilter')} onClick={clearFilter}><X size={12} /></button>
              </span>
            )}
          </div>
          <p>{t('usage.windowHint')}</p>
        </div>
        {!sessionFilter && (
          <div className="page-intro-actions">
            <span className="page-control-label">{t('overview.rangeLabel')}</span>
            <Combobox value={rangeHours} onChange={setRangeHours} options={TIME_RANGE_OPTIONS.map(o => ({ value: o.value, label: t(o.labelKey) }))}
              style={{ fontSize: 'var(--text-sm)', padding: '6px 10px', width: '128px' }} />
          </div>
        )}
      </section>

      {/* Totals cards (recomputed over the filtered row when ?key= is set) */}
      <div className="usage-metric-grid">
        {cards.map(c => (
          <div key={c.label} className="card usage-metric" title={c.tip}>
            <div className="usage-metric-label">{c.label}</div>
            <div className="usage-metric-value" style={{ color: c.color }}>{c.value}</div>
            {c.sub && <div className="usage-metric-sub">{c.sub}</div>}
          </div>
        ))}
      </div>

      {scoped ? (
        <div className="card" style={{ padding: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
          {scopedTraces.length === 0 ? (
            <div style={{ padding: '48px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 'var(--text-md)' }}>
              {t('usage.empty')}
            </div>
          ) : (
            // Horizontal padding only on the flex wrapper: vertical padding on a
            // flex column with minHeight 0 eats the scroll body's space to zero.
            <div style={{ padding: '0 20px', flex: '1 1 auto', display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' }}>
              {/* Session per-request table — same column set as the sessions modal detail grid.
                  The head is a NORMAL ROW outside the scrolling body (ScrollTable convention:
                  never a sticky head); the body scrolls vertically once rows overflow. */}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: SCOPED_GRID,
                  columnGap: '8px',
                  rowGap: '6px',
                  fontSize: 'var(--text-xs)',
                  fontFamily: FONT_MONO,
                  padding: '16px 0 6px',
                  flexShrink: 0,
                }}
              >
                {[
                  t('sessions.colStart'),
                  t('sessions.colEnd'),
                  '#',
                  t('sessions.colModel'),
                  t('sessions.colIn'),
                  t('sessions.colOut'),
                  t('sessions.colCached'),
                  t('sessions.colCost'),
                  t('sessions.colMs'),
                  t('usage.thToks'),
                ].map((label, i) => (
                  <span key={i} style={{ color: 'var(--text-dim)', fontSize: 'var(--text-2xs)', fontWeight: 'var(--font-bold)', textTransform: 'uppercase' }}>
                    {label}
                  </span>
                ))}
              </div>
              <div style={{ overflowY: 'auto', flex: '1 1 auto', minHeight: 0, padding: '6px 0 16px' }}>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: SCOPED_GRID,
                  columnGap: '8px',
                  rowGap: '6px',
                  fontSize: 'var(--text-xs)',
                  fontFamily: FONT_MONO,
                }}
              >
                {scopedTraces.map(tr => (
                  <React.Fragment key={tr.requestId}>
                    <span style={{ color: 'var(--text-dim)' }}>{new Date(tr.timestamp).toLocaleTimeString()}</span>
                    <span style={{ color: 'var(--text-dim)' }}>
                      {new Date(tr.timestamp + tr.execution.latencyMs).toLocaleTimeString()}
                    </span>
                    <span style={{ color: 'var(--text-dim)' }}>#{tr.requestNumber}</span>
                    {/* Session view: clicking the model drills into its per-model call list. */}
                    <span
                      role={sessionFilter ? 'button' : undefined}
                      tabIndex={sessionFilter ? 0 : undefined}
                      onKeyDown={
                        sessionFilter
                          ? e => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                navigate(`/usage?modelId=${encodeURIComponent(tr.execution.modelUsed)}`);
                              }
                            }
                          : undefined
                      }
                      style={{
                        color: 'var(--text-main)',
                        wordBreak: 'break-all',
                        cursor: sessionFilter ? 'pointer' : 'default',
                        textDecoration: sessionFilter ? 'underline' : 'none',
                        textDecorationColor: 'var(--divider)',
                      }}
                      onClick={() =>
                        sessionFilter
                          ? navigate(`/usage?modelId=${encodeURIComponent(tr.execution.modelUsed)}`)
                          : undefined
                      }
                    >{tr.execution.modelUsed}</span>
                    <span>{tr.finops.inputTokens.toLocaleString()}</span>
                    <span>{tr.finops.outputTokens.toLocaleString()}</span>
                    <span style={{ color: tr.finops.cachedTokens > 0 ? 'var(--accent-emerald)' : 'var(--text-dim)' }}>
                      {tr.finops.cachedTokens.toLocaleString()}
                    </span>
                    <span style={{ color: 'var(--accent-amber)' }}>{formatCost(tr.finops.costUsd)}</span>
                    <span title={`${tr.execution.latencyMs} ms`}>{fmtLatency(tr.execution.latencyMs)}</span>
                    <span title={t('usage.toksTip')}>{formatRate(decodeRate(tr.finops.outputTokens, tr.execution.genMs))}</span>
                  </React.Fragment>
                ))}
              </div>
              </div>
            </div>
          )}
        </div>
      ) : (
      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        {loading ? (
          <div style={{ padding: '48px', textAlign: 'center', color: 'var(--text-muted)' }}>{t('common.loading')}</div>
        ) : rows.length === 0 ? (
          <div style={{ padding: '48px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 'var(--text-md)' }}>{t('usage.empty')}</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: 'var(--text-md)' }}>
              <thead>
                <tr
                  style={{
                    background: 'var(--bg-elev)',
                    borderBottom: '1px solid var(--divider)',
                    fontSize: 'var(--text-xs)',
                    fontWeight: 'var(--font-bold)',
                    color: 'var(--text-dim)',
                    textTransform: 'uppercase',
                    letterSpacing: 'var(--tracking-wide)',
                  }}
                >
                  <th style={TH_STYLE}>{t('usage.thApp')}</th>
                  <th style={TH_STYLE}>{t('usage.thRequests')}</th>
                  <th style={TH_STYLE}>{t('sessions.thTokensIn')}</th>
                  <th style={TH_STYLE}>{t('sessions.thTokensOut')}</th>
                  <th style={TH_STYLE}>{t('sessions.thTokensCached')}</th>
                  <th style={TH_STYLE}>{t('sessions.thCost')}</th>
                  <th style={TH_STYLE}>{t('usage.thAvgMs')}</th>
                  <th style={TH_STYLE} title={t('usage.toksTip')}>{t('usage.thToks')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(r => (
                  <tr
                    key={r.id || 'anonymous'}
                    style={{ borderBottom: '1px solid var(--divider)', cursor: 'pointer' }}
                    // Click a row to jump to that application's sessions view.
                    onClick={() => (r.id ? navigate(`/sessions?apiKey=${encodeURIComponent(r.id)}`) : undefined)}
                  >
                    <td style={{ padding: '10px 14px' }}>
                      <div style={{ fontWeight: 'var(--font-semibold)' }}>{r.id ? r.name : t('usage.anonymous')}</div>
                      {r.id && (
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontFamily: FONT_MONO }}>
                          {shortId(r.id)}
                        </div>
                      )}
                    </td>
                    <td style={{ padding: '10px 14px', fontFamily: FONT_MONO }}>{r.requests.toLocaleString()}</td>
                    <td style={{ padding: '10px 14px', fontFamily: FONT_MONO }}>{r.inputTokens.toLocaleString()}</td>
                    <td style={{ padding: '10px 14px', fontFamily: FONT_MONO }}>{r.outputTokens.toLocaleString()}</td>
                    <td style={{ padding: '10px 14px', fontFamily: FONT_MONO, color: 'var(--accent-emerald)' }}>
                      {r.cachedTokens.toLocaleString()}
                      {/* Token-weighted hit share per app, matching the cards. */}
                      {r.inputTokens > 0 && (
                        <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontWeight: 'var(--font-regular)' }}>
                          {t('sessions.cacheHitRate', { pct: ((r.cachedTokens / r.inputTokens) * 100).toFixed(1) })}
                        </div>
                      )}
                    </td>
                    <td
                      style={{ padding: '10px 14px', fontFamily: FONT_MONO, color: r.unpricedRequests > 0 ? 'var(--text-dim)' : 'var(--accent-amber)' }}
                      title={r.unpricedRequests > 0 ? t('sessions.costUnknownTip') : undefined}
                    >
                      {r.unpricedRequests > 0 ? `≥ ${formatCost(r.costUsd)}` : formatCost(r.costUsd)}
                    </td>
                    <td
                      style={{ padding: '10px 14px', fontFamily: FONT_MONO }}
                      title={`${r.requests > 0 ? Math.round(r.latencyMsSum / r.requests) : 0} ms`}
                    >
                      {fmtLatency(r.requests > 0 ? r.latencyMsSum / r.requests : 0)}
                    </td>
                    <td style={{ padding: '10px 14px', fontFamily: FONT_MONO, color: 'var(--text-dim)' }}>
                      {formatRate(decodeRate(r.genOutputTokens, r.genMsSum))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      )}
    </div>
  );
};
