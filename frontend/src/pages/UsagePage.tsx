import React, { useState, useEffect, useCallback } from 'react';
import { useSearchParams, useNavigate, useNavigationType } from 'react-router-dom';
import { X, ArrowLeft } from 'lucide-react';
import {
  api,
  type UsageStatsResponse,
  type UsageGroupBy,
  type UsageFilters,
  type UsageRow,
  type TraceRecord,
} from '../lib/api';
import { formatCost, shortId, decodeRate, formatRate, fmtLatency } from '../lib/format';
import { Combobox } from '../components/Combobox';
import { useI18n } from '../i18n/I18nContext';

import { FONT_MONO } from '../lib/fonts';

const REFRESH_INTERVAL_MS = 30_000;
const MODEL_TRACE_LIMIT = 500;
const USAGE_ANONYMOUS_FILTER = '__anonymous__';

const TIME_RANGE_OPTIONS: { value: string; labelKey: string; hours: number }[] = [
  { value: '5', labelKey: 'overview.range.5h', hours: 5 },
  { value: '24', labelKey: 'overview.range.24h', hours: 24 },
  { value: '168', labelKey: 'overview.range.7d', hours: 168 },
];

const DIMENSIONS: { value: UsageGroupBy; labelKey: string; mono: boolean }[] = [
  { value: 'key', labelKey: 'usage.dimKey', mono: false },
  { value: 'model', labelKey: 'usage.dimModel', mono: true },
  { value: 'provider', labelKey: 'usage.dimProvider', mono: true },
  { value: 'tier', labelKey: 'usage.dimTier', mono: true },
  { value: 'effort', labelKey: 'usage.dimEffort', mono: true },
  { value: 'wire', labelKey: 'usage.dimWire', mono: true },
  { value: 'client', labelKey: 'usage.dimClient', mono: false },
  { value: 'egress', labelKey: 'usage.dimEgress', mono: false },
];
const DIMENSION_BY_ID = Object.fromEntries(DIMENSIONS.map(d => [d.value, d])) as Record<
  UsageGroupBy,
  { value: UsageGroupBy; labelKey: string; mono: boolean }
>;
const FILTER_DIMS = DIMENSIONS.map(d => d.value);

const SCOPED_GRID = '64px 64px 30px minmax(90px, 1fr) 56px 56px 60px 86px 52px 44px';
const TH_STYLE: React.CSSProperties = { padding: '10px 14px' };
const NUM_TH: React.CSSProperties = { ...TH_STYLE, textAlign: 'right' };
const NUM_TD: React.CSSProperties = { padding: '10px 14px', fontFamily: FONT_MONO, textAlign: 'right' };

const isUsageGroupBy = (value: string): value is UsageGroupBy =>
  (FILTER_DIMS as string[]).includes(value);

const readFilters = (sp: URLSearchParams): UsageFilters => {
  const filters: UsageFilters = {};
  for (const dim of FILTER_DIMS) {
    const value = sp.get(dim);
    if (value) filters[dim] = value;
  }
  return filters;
};

const rowFilterValue = (dim: UsageGroupBy, id: string): string =>
  dim === 'key' && id === '' ? USAGE_ANONYMOUS_FILTER : id;

export const UsagePage: React.FC = () => {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const searchKey = searchParams.toString();
  const groupByRaw = searchParams.get('groupBy') || '';
  const groupBy: UsageGroupBy = isUsageGroupBy(groupByRaw) ? groupByRaw : 'key';
  const filters = readFilters(searchParams);
  const sessionFilter = searchParams.get('session') || '';
  const modelFilter = searchParams.get('modelId') || '';
  const [rangeHours, setRangeHours] = useState('24');
  const [data, setData] = useState<UsageStatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  // Scoped view (entered from /sessions or a ?modelId= deep link): per-request
  // rows straight from the trace store. The aggregate cards still come from
  // /api/admin/usage with the same filter, so a 500-row page never truncates
  // the totals.
  const [scopedTraces, setScopedTraces] = useState<TraceRecord[]>([]);

  useEffect(() => {
    if (!sessionFilter && !modelFilter) {
      setScopedTraces([]);
      return;
    }
    let alive = true;
    const hours = Number(rangeHours);
    // A session detail view covers the whole session (matching its own trace
    // endpoint); a model deep link respects the selected time range.
    const sinceMs = sessionFilter
      ? undefined
      : hours > 0 ? Date.now() - hours * 3_600_000 : undefined;
    const fetcher = sessionFilter
      ? api.getSessionTraces(sessionFilter)
      : api.getTracesByModel(modelFilter, sinceMs, MODEL_TRACE_LIMIT);
    fetcher
      .then(tr => {
        if (!alive) return;
        setScopedTraces(sinceMs === undefined ? tr : tr.filter(row => row.timestamp >= sinceMs));
      })
      .catch(err => console.error('[Usage] scoped traces failed:', err));
    return () => {
      alive = false;
    };
  }, [sessionFilter, modelFilter, rangeHours]);

  const load = useCallback(async () => {
    const sp = new URLSearchParams(searchKey);
    const activeGroupRaw = sp.get('groupBy') || '';
    const activeGroupBy: UsageGroupBy = isUsageGroupBy(activeGroupRaw) ? activeGroupRaw : 'key';
    const activeFilters = readFilters(sp);
    const sessionId = sp.get('session') || '';
    const modelId = sp.get('modelId') || '';
    if (sessionId) activeFilters.session = sessionId;
    if (modelId) activeFilters.model = modelId;

    const hours = Number(rangeHours);
    // Session detail is windowless; every other view honors the range picker.
    const sinceMs = sessionId
      ? undefined
      : hours > 0 ? Date.now() - hours * 3_600_000 : undefined;
    try {
      setData(await api.getUsageStats(sinceMs, undefined, {
        groupBy: activeGroupBy,
        filters: activeFilters,
      }));
    } catch (err) {
      console.error('[Usage] refresh failed:', err);
    } finally {
      setLoading(false);
    }
  }, [rangeHours, searchKey]);

  useEffect(() => {
    load();
    const timer = setInterval(load, REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [load]);

  const rows = data?.rows ?? [];
  const totals = data?.totals;
  const scoped = Boolean(sessionFilter || modelFilter);

  const rowName = (dim: UsageGroupBy, row: UsageRow): string => {
    if (dim === 'key') return row.id ? row.name : t('usage.anonymous');
    if (dim === 'client') {
      return row.id === 'unknown' ? t('sessions.clientOther') : row.name;
    }
    if (dim === 'egress') {
      if (row.id === 'direct') return t('usage.egressDirect');
      if (row.id === 'proxy') return t('usage.egressProxy');
      if (row.id === 'unknown') return t('usage.unknown');
    }
    return row.id === 'unknown' ? t('usage.unknown') : row.name;
  };

  const rowSub = (dim: UsageGroupBy, row: UsageRow): string | undefined => {
    if (dim === 'key') return row.id ? shortId(row.id) : undefined;
    if (dim === 'client' || dim === 'egress') return row.id;
    if (dim === 'tier' && totals && totals.requests > 0) {
      return t('usage.shareOfRequests', { pct: ((row.requests / totals.requests) * 100).toFixed(1) });
    }
    return undefined;
  };

  const filterLabel = (dim: UsageGroupBy, value: string): string => {
    if (dim === 'key' && value === USAGE_ANONYMOUS_FILTER) return t('usage.anonymous');
    if (dim === 'key') {
      const keyRow = data?.keys.find(r => r.id === value);
      if (keyRow) return keyRow.id ? keyRow.name : t('usage.anonymous');
    }
    const row = data?.rows.find(r => r.id === value);
    if (row) return rowName(dim, row);
    if (value === 'unknown') return t('usage.unknown');
    if (dim === 'egress' && value === 'direct') return t('usage.egressDirect');
    if (dim === 'egress' && value === 'proxy') return t('usage.egressProxy');
    return value;
  };

  const setGroupBy = (value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value === 'key') next.delete('groupBy');
    else next.set('groupBy', value);
    setSearchParams(next, { replace: true });
  };

  const removeParam = (param: string) => {
    const next = new URLSearchParams(searchParams);
    next.delete(param);
    setSearchParams(next, { replace: true });
  };

  const toggleFilter = (dim: UsageGroupBy, id: string) => {
    const next = new URLSearchParams(searchParams);
    const value = rowFilterValue(dim, id);
    if (next.get(dim) === value) next.delete(dim);
    else next.set(dim, value);
    setSearchParams(next, { replace: true });
  };

  const clearFilter = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('session');
    next.delete('modelId');
    for (const dim of FILTER_DIMS) next.delete(dim);
    setSearchParams(next, { replace: true });
  };

  const toksRate = decodeRate(totals?.genOutputTokens ?? 0, totals?.genMsSum ?? 0);
  const activeFilters = DIMENSIONS.filter(d => typeof filters[d.value] === 'string' && filters[d.value] !== '');
  const hasFilter = Boolean(sessionFilter || modelFilter || activeFilters.length > 0);
  const chipCount = (sessionFilter ? 1 : 0) + (modelFilter ? 1 : 0) + activeFilters.length;

  const cards: { label: string; value: string; color: string; tip?: string; sub?: string }[] = totals
    ? [
        {
          label: t('usage.thRequests'),
          value: totals.requests.toLocaleString(),
          color: 'var(--accent-emerald)',
          sub: hasFilter ? t('usage.filteredCard') : t('usage.windowTotalCard'),
        },
        {
          label: t('sessions.thTokensIn'),
          value: totals.inputTokens.toLocaleString(),
          color: 'var(--text-main)',
          sub: totals.inputTokens > 0
            ? t('sessions.cacheHitRate', { pct: ((totals.cachedTokens / totals.inputTokens) * 100).toFixed(1) })
            : undefined,
        },
        {
          label: t('sessions.thTokensOut'),
          value: totals.outputTokens.toLocaleString(),
          color: 'var(--text-main)',
          sub: t('usage.outputHint'),
        },
        {
          label: t('sessions.thCost'),
          value: totals.unpricedRequests > 0 ? `≥ ${formatCost(totals.costUsd)}` : formatCost(totals.costUsd),
          color: totals.unpricedRequests > 0 ? 'var(--text-dim)' : 'var(--accent-amber)',
          tip: totals.unpricedRequests > 0 ? t('sessions.costUnknownTip') : t('usage.costHint'),
          sub: t('usage.costHint'),
        },
        {
          label: t('overview.avgLatency'),
          value: fmtLatency(totals.avgLatencyMs),
          tip: `${totals.avgLatencyMs} ms`,
          color: 'var(--text-main)',
        },
        {
          label: t('usage.thToks'),
          value: formatRate(toksRate),
          color: 'var(--text-dim)',
          tip: t('usage.toksTip'),
        },
      ]
    : [];

  const navigationType = useNavigationType();
  const canGoBack = hasFilter && (navigationType === 'PUSH' || window.history.length > 1);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <section className="page-intro">
        <div className="page-intro-copy">
          <div className="page-title-row">
            {canGoBack && <button type="button" className="app-icon-button" onClick={() => navigate(-1)} title={t('usage.back')} aria-label={t('usage.back')}><ArrowLeft size={17} /></button>}
            <h1>{sessionFilter ? t('usage.sessionTitle') : modelFilter ? t('usage.modelTitle') : t('nav.usage')}</h1>
            {hasFilter && (
              <>
                {sessionFilter && (
                  <span className="active-filter">
                    {shortId(sessionFilter)}
                    <button type="button" aria-label={t('usage.clearFilter')} title={t('usage.clearFilter')} onClick={() => removeParam('session')}><X size={12} /></button>
                  </span>
                )}
                {modelFilter && (
                  <span className="active-filter">
                    {modelFilter}
                    <button type="button" aria-label={t('usage.clearFilter')} title={t('usage.clearFilter')} onClick={() => removeParam('modelId')}><X size={12} /></button>
                  </span>
                )}
                {activeFilters.map(d => (
                  <span key={d.value} className="active-filter">
                    <span style={{ color: 'var(--text-dim)' }}>{t(d.labelKey)}</span>
                    {filterLabel(d.value, filters[d.value] ?? '')}
                    <button type="button" aria-label={t('usage.clearFilter')} title={t('usage.clearFilter')} onClick={() => removeParam(d.value)}><X size={12} /></button>
                  </span>
                ))}
                {chipCount > 1 && (
                  <button type="button" className="app-icon-button" onClick={clearFilter} title={t('usage.clearFilter')} aria-label={t('usage.clearFilter')}><X size={14} /></button>
                )}
              </>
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
          {modelFilter && scopedTraces.length >= MODEL_TRACE_LIMIT && (
            <div style={{ padding: '10px 20px', borderBottom: '1px solid var(--divider)', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
              {t('usage.scopedTruncated', { n: MODEL_TRACE_LIMIT })}
            </div>
          )}
          {scopedTraces.length === 0 ? (
            <div style={{ padding: '48px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 'var(--text-md)' }}>
              {t('usage.empty')}
            </div>
          ) : (
            <div style={{ padding: '0 20px', flex: '1 1 auto', display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' }}>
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
          <div className="usage-panel-head">
            <div role="group" aria-label={t('usage.groupByLabel')} style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
              {DIMENSIONS.map(d => {
                const active = groupBy === d.value;
                return (
                  <button
                    key={d.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setGroupBy(d.value)}
                    style={{
                      padding: '5px 10px',
                      borderRadius: '7px',
                      border: active ? '1px solid color-mix(in srgb, var(--accent) 35%, transparent)' : '1px solid transparent',
                      background: active ? 'var(--accent-bg)' : 'transparent',
                      color: active ? 'var(--accent)' : 'var(--text-dim)',
                      fontWeight: active ? 'var(--font-semibold)' : 'var(--font-regular)',
                      fontSize: 'var(--text-sm)',
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {t(d.labelKey)}
                  </button>
                );
              })}
            </div>
            <div className="usage-filter-wrap">
              {activeFilters.length === 0 ? (
                <span style={{ color: 'var(--text-muted)' }}>{t('usage.filterHint')}</span>
              ) : (
                <span style={{ color: 'var(--text-muted)' }}>{t('usage.filteredHint')}</span>
              )}
            </div>
          </div>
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
                    <th style={TH_STYLE}>{t(DIMENSION_BY_ID[groupBy].labelKey)}</th>
                    <th style={NUM_TH}>{t('usage.thRequests')}</th>
                    <th style={NUM_TH}>{t('sessions.thTokensIn')}</th>
                    <th style={NUM_TH}>{t('sessions.thTokensOut')}</th>
                    <th style={NUM_TH}>{t('sessions.thTokensCached')}</th>
                    <th style={NUM_TH}>{t('sessions.thCost')}</th>
                    <th style={NUM_TH}>{t('usage.thAvgMs')}</th>
                    <th style={NUM_TH} title={t('usage.toksTip')}>{t('usage.thToks')}</th>
                    <th style={NUM_TH} title={t('usage.degradedTip')}>{t('usage.thDegraded')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(r => {
                    const selected = filters[groupBy] === rowFilterValue(groupBy, r.id);
                    const sub = rowSub(groupBy, r);
                    const avgLatency = r.requests > 0 ? r.latencyMsSum / r.requests : 0;
                    const degPct = r.requests > 0 ? (r.degradedRequests / r.requests) * 100 : 0;
                    const degColor = degPct >= 2 ? 'var(--accent-rose)' : degPct >= 1 ? 'var(--accent-amber)' : 'var(--text-dim)';
                    const mono = DIMENSION_BY_ID[groupBy].mono;
                    return (
                      <tr
                        key={r.id || 'anonymous'}
                        style={{
                          borderBottom: '1px solid var(--divider)',
                          background: selected ? 'var(--accent-bg)' : undefined,
                        }}
                      >
                        <td style={{ padding: '10px 14px' }}>
                          <button
                            type="button"
                            className="usage-row-button"
                            aria-pressed={selected}
                            onClick={() => toggleFilter(groupBy, r.id)}
                          >
                            <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <span style={{ fontWeight: 'var(--font-semibold)', fontFamily: mono ? FONT_MONO : undefined, wordBreak: 'break-all' }}>
                                {rowName(groupBy, r)}
                              </span>
                              <span aria-hidden="true" className="usage-row-chev">›</span>
                            </span>
                            {sub && (
                              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontFamily: FONT_MONO }}>
                                {sub}
                              </span>
                            )}
                          </button>
                        </td>
                        <td style={NUM_TD}>{r.requests.toLocaleString()}</td>
                        <td style={NUM_TD}>{r.inputTokens.toLocaleString()}</td>
                        <td style={NUM_TD}>{r.outputTokens.toLocaleString()}</td>
                        <td style={{ ...NUM_TD, color: 'var(--accent-emerald)' }}>
                          {r.cachedTokens.toLocaleString()}
                          {r.inputTokens > 0 && (
                            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontWeight: 'var(--font-regular)' }}>
                              {t('sessions.cacheHitRate', { pct: ((r.cachedTokens / r.inputTokens) * 100).toFixed(1) })}
                            </div>
                          )}
                        </td>
                        <td
                          style={{ ...NUM_TD, color: r.unpricedRequests > 0 ? 'var(--text-dim)' : 'var(--accent-amber)' }}
                          title={r.unpricedRequests > 0 ? t('sessions.costUnknownTip') : undefined}
                        >
                          {r.unpricedRequests > 0 ? `≥ ${formatCost(r.costUsd)}` : formatCost(r.costUsd)}
                        </td>
                        <td style={NUM_TD} title={`${Math.round(avgLatency)} ms`}>
                          {fmtLatency(avgLatency)}
                        </td>
                        <td style={{ ...NUM_TD, color: 'var(--text-dim)' }}>
                          {formatRate(decodeRate(r.genOutputTokens, r.genMsSum))}
                        </td>
                        <td style={{ ...NUM_TD, color: degColor }} title={t('usage.degradedTip')}>
                          {r.degradedRequests.toLocaleString()}
                          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontWeight: 'var(--font-regular)' }}>
                            {degPct.toFixed(1)}%
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
