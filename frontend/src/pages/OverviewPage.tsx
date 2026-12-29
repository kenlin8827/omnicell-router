import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useOutletContext, Link, useNavigate } from 'react-router-dom';
import {
  Activity,
  Zap,
  Cpu,
  Clock,
  ShieldCheck,
  Terminal,
  DatabaseZap,
  LifeBuoy,
  BarChart3,
  ArrowUpRight,
  RefreshCw,
  Search,
} from 'lucide-react';
import { api, type ClientStatus, type GatewayStatusResponse, type UsageStatsResponse, type UsageBucketRow, type UsageGroupBy } from '../lib/api';
import { decodeRate, formatRate, fmtLatency, formatCompactTokens } from '../lib/format';
import { BrandIcon } from '../components/BrandIcons';
import { StarReminder } from '../components/StarReminder';
import { Sparkline } from '../components/Sparkline';
import { SegmentedBar, type Segment } from '../components/SegmentedBar';
import { UsageStackedBarChart } from '../components/UsageStackedBarChart';
import { useI18n } from '../i18n/I18nContext';
import { ICON_SIZE } from '../lib/icon-size';
import { clientMatchesFilter, clientsDetailPath, clientsRosterTab } from './clients/shared';

const REFRESH_INTERVAL_MS = 10_000;

// Time-range presets for the Overview's usage cards. '0' = the backend's
// default whole-trace-ring window (no `since` param sent). Users scan the
// short windows (a Claude-style 5h quota window, a day); 7d stays as the
// longest trend view.
const RANGE_OPTIONS: { value: string; labelKey: string; hours: number }[] = [
  { value: '5', labelKey: 'overview.range.5h', hours: 5 },
  { value: '24', labelKey: 'overview.range.24h', hours: 24 },
  { value: '168', labelKey: 'overview.range.7d', hours: 168 },
];

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const OVERVIEW_TIMELINE_DIMS: { value: UsageGroupBy; labelKey: string }[] = [
  { value: 'model', labelKey: 'usage.dimModel' },
  { value: 'provider', labelKey: 'usage.dimProvider' },
  { value: 'client', labelKey: 'usage.dimClient' },
];

/** Bucket width for the overview's trend & stacked timeline: hourly for short
 *  windows (5h / 24h) and daily for 7d, aligned to hour/local-day boundaries so
 *  bars line up cleanly with `/usage`. */
const bucketMsFor = (hours: number): number => (hours >= 168 ? DAY_MS : HOUR_MS);

/** Token-mix palette: theme-tuned data-viz fills in the validated CVD-safe
 *  order (teal → amber → violet; rose stays out of a three-slot mix). Color
 *  follows the entity: input is the base, cache the saving, output the product. */
const tokenMixColor = {
  input: 'var(--chart-2)',
  cached: 'var(--chart-4)',
  output: 'var(--chart-3)',
} as const;

export const OverviewPage: React.FC = () => {
  const { status, statusError, refreshStatus } = useOutletContext<{
    status: GatewayStatusResponse | null;
    statusError: boolean;
    refreshStatus?: () => Promise<void>;
  }>();
  const { t } = useI18n();
  const navigate = useNavigate();
  const metrics = status?.metrics;
  const tzOffsetMin = useMemo(() => new Date().getTimezoneOffset(), []);
  // Roster lives on its own endpoint now (GET /api/admin/clients) — the
  // 3s-polled status no longer carries it. Loaded once per mount; the card
  // is a directory view, not a live monitor.
  const [clients, setClients] = useState<ClientStatus[]>([]);
  // Overview roster filter — same predicate as the Clients page search box.
  const [clientFilter, setClientFilter] = useState('');
  useEffect(() => {
    let alive = true;
    api.getClients()
      .then(r => { if (alive) setClients(r.clients || []); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  // All four header cards report TRACE-WINDOWED raw counts from
  // /api/admin/usage (requests / input tokens / output tokens / avg
  // latency). Cost accounting was deliberately removed — these are counts,
  // not dollars. Until the first window fetch completes we fall back to the
  // cumulative FinOps token counters so the cards never look empty.
  const [rangeHours, setRangeHours] = useState<string>('24');
  const [timelineDim, setTimelineDim] = useState<UsageGroupBy>('model');
  const [usage, setUsage] = useState<UsageStatsResponse | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const reqSeqRef = useRef(0);

  const loadWindow = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    const hours = Number(rangeHours);
    const bucketMs = bucketMsFor(hours);
    const now = Date.now();
    let sinceMs: number | undefined;
    let untilMs: number | undefined;
    if (hours >= 168) {
      const todayStart = new Date(new Date(now).getFullYear(), new Date(now).getMonth(), new Date(now).getDate()).getTime();
      sinceMs = todayStart - 6 * DAY_MS;
      untilMs = todayStart + DAY_MS;
    } else if (hours > 0) {
      const nextHour = Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS;
      sinceMs = nextHour - hours * HOUR_MS;
      untilMs = nextHour;
    }
    try {
      // One fetch drives the KPI cards, sparklines, and the stacked timeline.
      const next = await api.getUsageStats(sinceMs, bucketMs, {
        untilMs,
        seriesBy: timelineDim,
        tzOffsetMin,
      });
      if (seq === reqSeqRef.current) setUsage(next);
    } catch (err) {
      if (seq === reqSeqRef.current) {
        console.error('[Overview] usage refresh failed:', err);
      }
    } finally {
      if (seq === reqSeqRef.current) setInitialLoading(false);
    }
  }, [rangeHours, timelineDim, tzOffsetMin]);

  const handleManualRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([loadWindow(), refreshStatus?.()]);
    } finally {
      setRefreshing(false);
    }
  }, [loadWindow, refreshStatus]);

  useEffect(() => {
    loadWindow();
  }, [loadWindow]);

  useEffect(() => {
    const timer = setInterval(loadWindow, REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [loadWindow]);

  const totals = usage?.totals;
  const requests = totals?.requests ?? metrics?.totalRequests ?? 0;
  const inputTokens = totals?.inputTokens ?? metrics?.tokens.totalInputTokens ?? 0;
  const outputTokens = totals?.outputTokens ?? metrics?.tokens.totalOutputTokens ?? 0;
  const cachedTokens = totals?.cachedTokens ?? metrics?.tokens.totalCachedTokens ?? 0;
  // Latency stays windowed when available; the cumulative FinOps average is
  // the in-flight fallback (semantics identical, just wider window).
  const latency = totals ? totals.avgLatencyMs : Math.round(metrics?.latency.avgMs || 0);
  // Decode throughput (industry TPS) over the trace window: the backend
  // totals already pair output tokens and decode window over streamed turns
  // only. Null while the first window fetch is pending or when the window
  // has no streamed turns.
  const toksRate = totals ? decodeRate(totals.genOutputTokens, totals.genMsSum) : null;

  // Cache-rate card: share of INPUT served from cache. Null until the first
  // window fetch lands (the cumulative counters' cached figure is the
  // in-flight fallback only when a window exists — before that the card
  // reads "no data" rather than a fabricated 0%).
  const cacheRatePct = totals && inputTokens > 0 ? (cachedTokens / inputTokens) * 100 : null;
  // Resilience-rate card: share of windowed requests that needed fallback or
  // failover — the honest error-side figure the trace plane can offer.
  const degradedCount = totals?.degradedRequests ?? 0;
  const degradedPct = totals && totals.requests > 0 ? (degradedCount / totals.requests) * 100 : null;

  // Trend series per card, oldest first, straight from the zero-filled
  // buckets. Metric choices follow each card's meaning: request volume,
  // token throughput in/out. Latency keeps its sparkline off — the ring's
  // per-bucket latency averages swing too wildly to read as a shape.
  const buckets: UsageBucketRow[] = usage?.buckets ?? [];
  const sparkRequests = buckets.map(b => b.requests);
  const sparkIn = buckets.map(b => b.inputTokens);
  const sparkOut = buckets.map(b => b.outputTokens);
  const activeBucketMs = bucketMsFor(Number(rangeHours));
  const timelineTotalTokens = inputTokens + outputTokens;
  const timelineAvgTokens = buckets.length > 0 ? timelineTotalTokens / buckets.length : 0;

  const handleTimelineBarClick = (bucket: UsageBucketRow) => {
    const d = new Date(bucket.bucketStartMs);
    const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const dimParam = timelineDim === 'model' ? '' : `&groupBy=${encodeURIComponent(timelineDim)}`;
    if (activeBucketMs >= DAY_MS) {
      navigate(`/usage?day=${encodeURIComponent(ymd)}${dimParam}`);
    } else {
      navigate(`/usage?day=${encodeURIComponent(ymd)}&bucket=${bucket.bucketStartMs}${dimParam}`);
    }
  };

  // Token mix: where the window's tokens went — cache reads are a subset of
  // input, so the honest split is uncached-input / cache-read / output, each
  // its own entity color. Zero-value segments draw nothing.
  const tokenMixSegments: Segment[] = [
    { key: 'input', label: t('overview.tokenMixInput'), value: Math.max(0, inputTokens - cachedTokens), color: tokenMixColor.input },
    { key: 'cached', label: t('overview.tokenMixCached'), value: cachedTokens, color: tokenMixColor.cached },
    { key: 'output', label: t('overview.tokenMixOutput'), value: outputTokens, color: tokenMixColor.output },
  ];
  const tokenMixTotal = tokenMixSegments.reduce((s, seg) => s + seg.value, 0);

  // Hooked clients lead: the card answers "what is connected right now", so a
  // not-hooked row never sits above a hooked one. Array.sort is stable, so the
  // backend registry order holds within each group. Proxy-access rows are the
  // same roster (`hookKind !== 'config'`) the Clients page's proxy tab shows.
  const roster = [...clients].sort((a, b) => Number(b.hooked) - Number(a.hooked));
  const hookedCount = roster.reduce((n, c) => n + (c.hooked ? 1 : 0), 0);
  const filteredRoster = roster.filter(c => clientMatchesFilter(c, clientFilter));
  const totalBreakers = status?.circuitBreakers?.total || 0;
  const trippedBreakers = status?.circuitBreakers?.tripped || 0;

  // Semantic tones and normalized meter percentages for the secondary health row.
  // Mean latency and rates are mathematically undefined when the window has no
  // requests, so all three show a muted empty state instead of a fabricated 0ms.
  const hasLatencyData = requests > 0;
  const latencyTone = !hasLatencyData
    ? 'var(--text-dim)'
    : latency >= 3000
      ? 'var(--accent-rose)'
      : latency >= 1000
        ? 'var(--accent-amber)'
        : 'var(--accent)';
  // Logarithmic fill across [10ms, 10s] so both sub-second and multi-second latencies remain readable.
  const latencyMeterPct = hasLatencyData
    ? Math.min(100, Math.max(8, ((Math.log10(Math.max(10, latency)) - 1) / 3) * 100))
    : 0;
  const cacheTone = cacheRatePct !== null ? 'var(--accent-emerald)' : 'var(--text-dim)';
  const cacheMeterPct = cacheRatePct !== null ? Math.min(100, Math.max(0, cacheRatePct)) : 0;
  const degradedTone =
    degradedPct === null
      ? 'var(--text-dim)'
      : degradedPct === 0
        ? 'var(--accent-emerald)'
        : degradedPct >= 10
          ? 'var(--accent-rose)'
          : 'var(--accent-amber)';
  const degradedMeterPct = degradedPct !== null && degradedPct > 0 ? Math.min(100, Math.max(4, degradedPct)) : 0;

  return (
    <div className="overview-page">
      {/* Gateway unreachable banner */}
      {statusError && !status && (
        <div
          style={{
            padding: '10px 16px',
            borderRadius: '10px',
            border: '1px solid var(--accent-rose)',
            background: 'color-mix(in srgb, var(--accent-rose) 8%, transparent)',
            color: 'var(--accent-rose)',
            fontSize: 'var(--text-md)',
          }}
        >
          {t('overview.statusOffline')}
        </div>
      )}

      {/* Refined topbar: title + live gateway pills on the left, segmented range selector + refresh on the right. */}
      <section className="overview-topbar">
        <div className="overview-title-block">
          <h1>{t('nav.overview')}</h1>
          <div className="overview-meta-strip">
            {clients.length > 0 && (
              <Link to="/clients/config" className="overview-meta-pill">
                <Terminal size={ICON_SIZE['xs']} style={{ color: hookedCount > 0 ? 'var(--accent-emerald)' : 'var(--text-dim)' }} />
                <span>{t('nav.clients')}</span>
                <strong>{hookedCount}/{clients.length}</strong>
              </Link>
            )}
            {totalBreakers > 0 && (
              <Link
                to="/guardrails"
                className={`overview-meta-pill${trippedBreakers > 0 ? ' is-alert' : ''}`}
                title={`${t('overview.totalBreakers')}: ${totalBreakers} · ${t('overview.openBreakers')}: ${trippedBreakers}`}
              >
                <ShieldCheck size={ICON_SIZE['xs']} style={{ color: trippedBreakers > 0 ? 'var(--accent-rose)' : 'var(--accent-emerald)' }} />
                <span>{t('nav.guardrails')}</span>
                <strong>{trippedBreakers}/{totalBreakers}</strong>
              </Link>
            )}
          </div>
        </div>
        <div className="overview-controls">
          <div className="seg-toggle" role="group" aria-label={t('overview.rangeLabel')}>
            {RANGE_OPTIONS.map((o) => (
              <button
                key={o.value}
                type="button"
                aria-pressed={rangeHours === o.value}
                onClick={() => setRangeHours(o.value)}
              >
                {t(o.labelKey)}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="app-icon-button overview-refresh-btn"
            onClick={() => void handleManualRefresh()}
            title={t('common.refresh')}
            aria-label={t('common.refresh')}
            disabled={initialLoading || refreshing}
            aria-busy={initialLoading || refreshing}
          >
            <RefreshCw size={ICON_SIZE['sm']} className={initialLoading || refreshing ? 'is-spinning' : undefined} />
          </button>
        </div>
      </section>

      {/* One-shot GitHub star nudge: self-gated on lifetime traffic and a
          localStorage dismissal flag (see the component header). */}
      <StarReminder requestCount={metrics?.totalRequests ?? 0} />

      {/* Primary throughput trio keyed to the theme accent (tone = text-grade
          accent token, sparkline = fill-grade chart token of the same hue). */}
      <div className="overview-kpi-primary">
        <div className="card overview-kpi" style={{ '--kpi-tone': 'var(--accent)' } as React.CSSProperties}>
          <div className="overview-kpi-head">
            <span className="overview-kpi-label">{t('overview.requests')}</span>
            <span className="overview-kpi-icon"><Activity size={ICON_SIZE['md']} /></span>
          </div>
          <div className="overview-kpi-main">
            <div className="overview-kpi-value" title={requests.toLocaleString()}>
              {requests.toLocaleString()}
            </div>
            {buckets.length > 0 && (
              <div className="overview-kpi-spark">
                <Sparkline
                  values={sparkRequests}
                  width={124}
                  height={42}
                  color="var(--chart-2)"
                  dotColor="var(--chart-2)"
                  fill
                  smooth
                  ariaLabel={t('overview.trendAria', { metric: t('overview.requests') })}
                />
              </div>
            )}
          </div>
          <div className="overview-kpi-foot">
            <span className="overview-kpi-foot-text">
              {t('overview.requestsSub', { fallbacks: (metrics?.fallbackCount ?? 0).toLocaleString() })}
            </span>
          </div>
        </div>

        <div className="card overview-kpi" style={{ '--kpi-tone': 'var(--accent)' } as React.CSSProperties}>
          <div className="overview-kpi-head">
            <span className="overview-kpi-label">{t('overview.tokensIn')}</span>
            <span className="overview-kpi-icon"><Cpu size={ICON_SIZE['md']} /></span>
          </div>
          <div className="overview-kpi-main">
            <div className="overview-kpi-value" title={inputTokens.toLocaleString()}>
              {inputTokens.toLocaleString()}
            </div>
            {buckets.length > 0 && (
              <div className="overview-kpi-spark">
                <Sparkline
                  values={sparkIn}
                  width={124}
                  height={42}
                  color="var(--chart-2)"
                  dotColor="var(--chart-2)"
                  fill
                  smooth
                  ariaLabel={t('overview.trendAria', { metric: t('overview.tokensIn') })}
                />
              </div>
            )}
          </div>
          <div className="overview-kpi-foot">
            <span className="overview-kpi-foot-text" title={t('overview.tokensInSub', { cached: cachedTokens.toLocaleString() })}>
              {t('overview.tokensInSub', { cached: cachedTokens.toLocaleString() })}
            </span>
            {inputTokens > 0 && (
              <span className="overview-kpi-pill">
                {t('sessions.cacheHitRate', { pct: ((cachedTokens / inputTokens) * 100).toFixed(1) })}
              </span>
            )}
          </div>
        </div>

        <div className="card overview-kpi" style={{ '--kpi-tone': 'var(--accent)' } as React.CSSProperties}>
          <div className="overview-kpi-head">
            <span className="overview-kpi-label">{t('overview.tokensOut')}</span>
            <span className="overview-kpi-icon"><Zap size={ICON_SIZE['md']} /></span>
          </div>
          <div className="overview-kpi-main">
            <div className="overview-kpi-value" title={outputTokens.toLocaleString()}>
              {outputTokens.toLocaleString()}
            </div>
            {buckets.length > 0 && (
              <div className="overview-kpi-spark">
                <Sparkline
                  values={sparkOut}
                  width={124}
                  height={42}
                  color="var(--chart-2)"
                  dotColor="var(--chart-2)"
                  fill
                  smooth
                  ariaLabel={t('overview.trendAria', { metric: t('overview.tokensOut') })}
                />
              </div>
            )}
          </div>
          <div className="overview-kpi-foot" title={t('usage.toksTip')}>
            <span className="overview-kpi-foot-text">{t('overview.tokensOutSub')}</span>
            {toksRate !== null && (
              <span className="overview-kpi-pill">≈ {formatRate(toksRate)} tok/s</span>
            )}
          </div>
        </div>
      </div>

      {/* Secondary Bento row: three compact health/efficiency meters + Token Mix distribution. */}
      <div className="overview-kpi-secondary">
        <div
          className={`card overview-kpi overview-kpi--compact${!hasLatencyData ? ' is-empty' : ''}`}
          style={{ '--kpi-tone': latencyTone } as React.CSSProperties}
        >
          <div className="overview-kpi-head">
            <span className="overview-kpi-label">{t('overview.avgLatency')}</span>
            <span className="overview-kpi-icon"><Clock size={ICON_SIZE['sm']} /></span>
          </div>
          <div
            className={`overview-kpi-value${!hasLatencyData ? ' is-empty' : ''}`}
            title={hasLatencyData ? `${latency} ms` : undefined}
          >
            {hasLatencyData ? fmtLatency(latency) : '—'}
          </div>
          {hasLatencyData && (
            <div className="overview-meter" aria-hidden="true">
              <div className="overview-meter-fill" style={{ width: `${latencyMeterPct}%` }} />
            </div>
          )}
          <div className="overview-kpi-sub" title={hasLatencyData ? t('overview.latencySub') : t('overview.noData')}>
            {hasLatencyData ? t('overview.latencySub') : t('overview.noData')}
          </div>
        </div>

        <div
          className={`card overview-kpi overview-kpi--compact${cacheRatePct === null ? ' is-empty' : ''}`}
          style={{ '--kpi-tone': cacheTone } as React.CSSProperties}
        >
          <div className="overview-kpi-head">
            <span className="overview-kpi-label">{t('overview.cacheRate')}</span>
            <span className="overview-kpi-icon"><DatabaseZap size={ICON_SIZE['sm']} /></span>
          </div>
          <div className={`overview-kpi-value${cacheRatePct === null ? ' is-empty' : ''}`}>
            {cacheRatePct !== null ? `${cacheRatePct.toFixed(1)}%` : '—'}
          </div>
          {cacheRatePct !== null && (
            <div className="overview-meter" aria-hidden="true">
              <div className="overview-meter-fill" style={{ width: `${cacheMeterPct}%` }} />
            </div>
          )}
          <div className="overview-kpi-sub" title={cacheRatePct !== null ? t('overview.cacheRateSub') : t('overview.noData')}>
            {cacheRatePct !== null ? t('overview.cacheRateSub') : t('overview.noData')}
          </div>
        </div>

        <div
          className={`card overview-kpi overview-kpi--compact${degradedPct === null ? ' is-empty' : ''}`}
          style={{ '--kpi-tone': degradedTone } as React.CSSProperties}
        >
          <div className="overview-kpi-head">
            <span className="overview-kpi-label">{t('overview.degradedRate')}</span>
            <span className="overview-kpi-icon"><LifeBuoy size={ICON_SIZE['sm']} /></span>
          </div>
          <div
            className={`overview-kpi-value${degradedPct === null ? ' is-empty' : ''}`}
            style={degradedPct !== null ? { color: degradedTone } : undefined}
          >
            {degradedPct !== null ? `${degradedPct.toFixed(1)}%` : '—'}
          </div>
          {degradedPct !== null && (
            <div className="overview-meter" aria-hidden="true">
              <div className="overview-meter-fill" style={{ width: `${degradedMeterPct}%` }} />
            </div>
          )}
          <div
            className="overview-kpi-sub"
            title={degradedPct !== null ? t('overview.degradedRateSub', { n: degradedCount.toLocaleString() }) : t('overview.noData')}
          >
            {degradedPct !== null
              ? t('overview.degradedRateSub', { n: degradedCount.toLocaleString() })
              : t('overview.noData')}
          </div>
        </div>

        <div className={`card overview-kpi overview-kpi--compact overview-token-mix${tokenMixTotal === 0 ? ' is-empty' : ''}`}>
          <div className="overview-token-mix-head">
            <div className="overview-token-mix-title">
              <strong>{t('overview.tokenMixTitle')}</strong>
              <span>{t('overview.tokenMixDesc')}</span>
            </div>
            {tokenMixTotal > 0 && (
              <span className="overview-token-mix-total" title={tokenMixTotal.toLocaleString()}>
                {formatCompactTokens(tokenMixTotal)}
              </span>
            )}
          </div>
          {tokenMixTotal > 0 ? (
            <>
              <div className="overview-token-mix-bar">
                <SegmentedBar
                  segments={tokenMixSegments}
                  height={9}
                  radius={5}
                  titleFor={(seg, pct) => t('overview.tokenMixSegmentTip', { label: seg.label, pct: pct.toFixed(1) })}
                />
              </div>
              <div className="overview-mix-legend">
                {tokenMixSegments.map((seg) => (
                  <div key={seg.key} className="overview-mix-item" title={`${seg.label}: ${seg.value.toLocaleString()}`}>
                    <span className="overview-mix-item-head">
                      <span className="overview-mix-swatch" style={{ background: seg.color }} />
                      <span>{seg.label}</span>
                    </span>
                    <span className="overview-mix-item-val">
                      <strong>{((seg.value / tokenMixTotal) * 100).toFixed(1)}%</strong>
                      <span>{formatCompactTokens(seg.value)}</span>
                    </span>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div className="overview-kpi-sub">{t('overview.tokenMixEmpty')}</div>
          )}
        </div>
      </div>

      {/* Compact stacked usage timeline with direct jump to /usage heatmap */}
      <div className="card usage-chart-card usage-overview-card">
        <div className="usage-chart-header usage-chart-header--center">
          <div className="card-title" style={{ marginBottom: 0 }}>
            <BarChart3 size={ICON_SIZE['md']} />
            <span>{t('overview.timelineTitle')}</span>
          </div>
          <div className="usage-chart-header-right">
            <div className="usage-chart-headline">
              <span className="usage-chart-stat" title={timelineTotalTokens.toLocaleString()}>
                <strong>{formatCompactTokens(timelineTotalTokens)}</strong> {t('usage.chartTotalLabel')}
              </span>
              <span className="usage-chart-stat-sep" aria-hidden="true" />
              <span className="usage-chart-stat" title={Math.round(timelineAvgTokens).toLocaleString()}>
                <strong>{formatCompactTokens(timelineAvgTokens)}</strong>{' '}
                {activeBucketMs >= DAY_MS ? t('usage.chartDailyAvg') : t('usage.chartHourlyAvg')}
              </span>
            </div>
            <div className="seg-toggle" role="group" aria-label={t('usage.dimensionBarLabel')}>
              {OVERVIEW_TIMELINE_DIMS.map((d) => (
                <button
                  key={d.value}
                  type="button"
                  aria-pressed={timelineDim === d.value}
                  onClick={() => setTimelineDim(d.value)}
                >
                  {t(d.labelKey)}
                </button>
              ))}
            </div>
            <Link
              to={`/usage?range=${encodeURIComponent(rangeHours)}${timelineDim === 'model' ? '' : `&groupBy=${encodeURIComponent(timelineDim)}`}`}
              className="btn btn-sm"
              style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
            >
              <span>{t('overview.openFullUsage')}</span>
              <ArrowUpRight size={ICON_SIZE['sm']} />
            </Link>
          </div>
        </div>
        <div className="usage-overview-body">
          {buckets.length > 0 && timelineTotalTokens > 0 ? (
            <UsageStackedBarChart
              buckets={buckets}
              series={usage?.series}
              bucketMs={activeBucketMs}
              metric="tokens"
              onSelectBucket={handleTimelineBarClick}
              height={176}
            />
          ) : (
            <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', padding: '6px 0' }}>
              {t('overview.tokenMixEmpty')}
            </div>
          )}
        </div>
      </div>

      {/* Compact gateway readiness footer: multi-column client roster with the
          circuit-breaker health pill folded into its header so the overview
          keeps live connection status without a half-empty second card.
          `flex: '0 0 auto'` opts out of shell.css's `:only-child > .card:last-child`
          shrink rule so the card expands to contain the full grid on a scrolling page. */}
      <div className="card" style={{ flex: '0 0 auto' }}>
        <div className="card-header" style={{ flexWrap: 'wrap', gap: '10px' }}>
          <div className="card-title">
            <Terminal size={ICON_SIZE['md']} />
            <span>{t('overview.clientsCardTitle')}</span>
            {clients.length > 0 && (
              <span
                style={{
                  fontSize: 'var(--text-xs)',
                  fontWeight: 'var(--font-medium)',
                  color: 'var(--text-dim)',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {hookedCount}/{clients.length}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {clients.length > 0 && (
              <div style={{ position: 'relative' }}>
                <Search size={ICON_SIZE['sm']} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)', pointerEvents: 'none' }} />
                <input
                  value={clientFilter}
                  onChange={e => setClientFilter(e.target.value)}
                  placeholder={t('clients.filterPh')}
                  aria-label={t('clients.filterPh')}
                  style={{ width: '220px', maxWidth: '100%', boxSizing: 'border-box', padding: '5px 10px 5px 30px', borderRadius: '8px', border: '1px solid var(--card-border)', background: 'var(--well-bg)', color: 'var(--text-main)', fontSize: 'var(--text-sm)' }}
                />
              </div>
            )}
            <Link
              to="/guardrails"
              title={`${t('overview.totalBreakers')}: ${totalBreakers} · ${t('overview.openBreakers')}: ${trippedBreakers} — ${t('overview.breakersDesc')}`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '4px 10px',
                borderRadius: '999px',
                fontSize: 'var(--text-xs)',
                fontVariantNumeric: 'tabular-nums',
                textDecoration: 'none',
                border: `1px solid ${trippedBreakers > 0 ? 'color-mix(in srgb, var(--accent-rose) 40%, transparent)' : 'var(--card-border)'}`,
                background: trippedBreakers > 0 ? 'color-mix(in srgb, var(--accent-rose) 10%, transparent)' : 'var(--well-bg)',
                color: trippedBreakers > 0 ? 'var(--accent-rose)' : 'var(--text-muted)',
              }}
            >
              <ShieldCheck size={ICON_SIZE['sm']} style={{ color: trippedBreakers > 0 ? 'var(--accent-rose)' : 'var(--accent-emerald)', flexShrink: 0 }} />
              <span>{t('nav.guardrails')}</span>
              <strong style={{ color: trippedBreakers > 0 ? 'var(--accent-rose)' : 'var(--text-main)' }}>
                {trippedBreakers}/{totalBreakers}
              </strong>
            </Link>
            <Link to="/clients/config" className="btn btn-sm">{t('overview.manage')}</Link>
          </div>
        </div>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))',
            gap: '10px',
          }}
        >
          {filteredRoster.map(c => (
            <Link
              key={c.name}
              to={clientsDetailPath(clientsRosterTab(c.hookKind), c.name)}
              title={c.configPath || undefined}
              className="overview-client-card"
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                <BrandIcon name={c.icon ?? c.name} size={16} />
                {/* One flat list, so the two OpenCode rows (config hook vs proxy
                    mode) keep the access-mode qualifier inline; the full config
                    path stays available on hover. */}
                <span style={{ fontWeight: 'var(--font-medium)', fontSize: 'var(--text-sm)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {c.displayName}
                </span>
                {c.hookKind !== 'config' && (
                  <span
                    style={{
                      flexShrink: 0,
                      fontSize: 'var(--text-xs)',
                      lineHeight: 'var(--leading-16)',
                      padding: '0 6px',
                      borderRadius: '999px',
                      border: '1px solid color-mix(in srgb, var(--accent) 35%, transparent)',
                      background: 'color-mix(in srgb, var(--accent) 8%, transparent)',
                      color: 'var(--accent)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {t('clients.tabProxy')}
                  </span>
                )}
              </div>
              <div style={{ flexShrink: 0 }}>
                {c.hooked ? (
                  <span className="badge badge-success">{t(c.hookKind === 'launcher' ? 'clients.launcherHookedBadge' : 'overview.hooked')}</span>
                ) : (
                  <span className="badge" style={{ background: 'var(--chip-bg)', color: 'var(--text-dim)' }}>
                    {t(c.hookKind === 'launcher' ? 'clients.launcherNotHookedBadge' : 'overview.notHooked')}
                  </span>
                )}
              </div>
            </Link>
          ))}
          {clients.length === 0 && (
            <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>...</div>
          )}
          {clients.length > 0 && filteredRoster.length === 0 && (
            <div style={{ gridColumn: '1 / -1', padding: '10px 2px', fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>
              {t('common.noResults')}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
