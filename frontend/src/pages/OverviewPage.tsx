import React, { useState, useEffect, useCallback } from 'react';
import { useOutletContext, Link } from 'react-router-dom';
import {
  Activity,
  Zap,
  Cpu,
  Clock,
  ShieldCheck,
  Terminal,
  DatabaseZap,
  LifeBuoy,
} from 'lucide-react';
import { api, type ClientStatus, type GatewayStatusResponse, type UsageStatsResponse, type UsageBucketRow } from '../lib/api';
import { decodeRate, formatRate, fmtLatency } from '../lib/format';
import { BrandIcon } from '../components/BrandIcons';
import { Combobox } from '../components/Combobox';
import { StarReminder } from '../components/StarReminder';
import { Sparkline } from '../components/Sparkline';
import { SegmentedBar, type Segment } from '../components/SegmentedBar';
import { useI18n } from '../i18n/I18nContext';

import { FONT_MONO } from '../lib/fonts';
const REFRESH_INTERVAL_MS = 10_000;
/** Roster body cap: about six client rows, then the card scrolls internally
 *  instead of stretching the page. */
const CLIENTS_CARD_BODY_MAX_HEIGHT = 424;

// Time-range presets for the Overview's usage cards. '0' = the backend's
// default whole-trace-ring window (no `since` param sent). Users scan the
// short windows (a Claude-style 5h quota window, a day); 7d stays as the
// longest trend view.
const RANGE_OPTIONS: { value: string; labelKey: string; hours: number }[] = [
  { value: '5', labelKey: 'overview.range.5h', hours: 5 },
  { value: '24', labelKey: 'overview.range.24h', hours: 24 },
  { value: '168', labelKey: 'overview.range.7d', hours: 168 },
];

/** Sparkline resolution: ~12 points over the window (stat-tile contract's
 *  12-point trend). Derived from the range so the bucket width always spans
 *  the full picker window. */
const SPARK_POINTS = 12;
const bucketMsFor = (hours: number): number =>
  Math.max(60_000, Math.floor((hours * 3_600_000) / SPARK_POINTS));

/** Token-mix palette: the console's accent tokens in the validated order
 *  (teal → amber → violet passes the CVD adjacency gates on both themes;
 *  rose stays out of a three-slot mix). Color follows the entity: input is
 *  the base, cache the saving, output the product — never re-assigned by
 *  rank. */
const tokenMixColor = {
  input: 'var(--accent)',
  cached: 'var(--accent-amber)',
  output: 'var(--accent-violet)',
} as const;

export const OverviewPage: React.FC = () => {
  const { status, statusError } = useOutletContext<{ status: GatewayStatusResponse | null; statusError: boolean }>();
  const { t } = useI18n();
  const metrics = status?.metrics;
  // Roster lives on its own endpoint now (GET /api/admin/clients) — the
  // 3s-polled status no longer carries it. Loaded once per mount; the card
  // is a directory view, not a live monitor.
  const [clients, setClients] = useState<ClientStatus[]>([]);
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
  const [usage, setUsage] = useState<UsageStatsResponse | null>(null);

  const loadWindow = useCallback(async () => {
    const hours = Number(rangeHours);
    const sinceMs = hours > 0 ? Date.now() - hours * 3_600_000 : undefined;
    try {
      // Same fetch carries totals and the ~12-bucket trend series; both the
      // sparklines and the rate cards read one response.
      setUsage(await api.getUsageStats(sinceMs, hours > 0 ? bucketMsFor(hours) : undefined));
    } catch (err) {
      console.error('[Overview] usage refresh failed:', err);
    }
  }, [rangeHours]);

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

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
      {/* Gateway unreachable banner */}
      {statusError && !status && (
        <div
          style={{
            padding: '10px 16px',
            borderRadius: '8px',
            border: '1px solid var(--accent-rose)',
            background: 'color-mix(in srgb, var(--accent-rose) 8%, transparent)',
            color: 'var(--accent-rose)',
            fontSize: 'var(--text-md)',
          }}
        >
          {t('overview.statusOffline')}
        </div>
      )}

      <section className="page-intro">
        <div className="page-intro-copy">
          <h1>{t('nav.overview')}</h1>
        </div>
        <div className="page-intro-actions">
          <span className="page-control-label">{t('overview.rangeLabel')}</span>
          <Combobox
            value={rangeHours}
            onChange={setRangeHours}
            options={RANGE_OPTIONS.map(o => ({ value: o.value, label: t(o.labelKey) }))}
            style={{ fontSize: 'var(--text-sm)', padding: '6px 10px', width: '128px' }}
          />
        </div>
      </section>
      {/* One-shot GitHub star nudge: self-gated on lifetime traffic and a
          localStorage dismissal flag (see the component header). */}
      <StarReminder requestCount={metrics?.totalRequests ?? 0} />
      <div className="metric-grid metric-grid--6">
        <div className="card metric-card">
          <div className="metric-card-top">
            <span>{t('overview.requests')}</span>
            <span className="metric-icon"><Activity size={16} /></span>
          </div>
          <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 10 }}>
            <div className="metric-value">{requests.toLocaleString()}</div>
            {buckets.length > 0 && (
              <Sparkline
                values={sparkRequests}
                color="var(--text-dim)"
                dotColor="var(--accent)"
                ariaLabel={t('overview.trendAria', { metric: t('overview.requests') })}
              />
            )}
          </div>
          <div className="metric-sub">{t('overview.requestsSub', { fallbacks: (metrics?.fallbackCount ?? 0).toLocaleString() })}</div>
        </div>
        <div className="card metric-card">
          <div className="metric-card-top">
            <span>{t('overview.tokensIn')}</span>
            <span className="metric-icon"><Cpu size={16} /></span>
          </div>
          <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 10 }}>
            <div className="metric-value">{inputTokens.toLocaleString()}</div>
            {buckets.length > 0 && (
              <Sparkline
                values={sparkIn}
                color="var(--text-dim)"
                dotColor="var(--accent)"
                ariaLabel={t('overview.trendAria', { metric: t('overview.tokensIn') })}
              />
            )}
          </div>
          <div className="metric-sub">
            {t('overview.tokensInSub', { cached: cachedTokens.toLocaleString() })}
            {inputTokens > 0 && ` · ${t('sessions.cacheHitRate', { pct: ((cachedTokens / inputTokens) * 100).toFixed(1) })}`}
          </div>
        </div>
        <div className="card metric-card">
          <div className="metric-card-top">
            <span>{t('overview.tokensOut')}</span>
            <span className="metric-icon"><Zap size={16} /></span>
          </div>
          <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 10 }}>
            <div className="metric-value">{outputTokens.toLocaleString()}</div>
            {buckets.length > 0 && (
              <Sparkline
                values={sparkOut}
                color="var(--text-dim)"
                dotColor="var(--accent)"
                ariaLabel={t('overview.trendAria', { metric: t('overview.tokensOut') })}
              />
            )}
          </div>
          <div className="metric-sub" title={t('usage.toksTip')}>
            {t('overview.tokensOutSub')}{toksRate !== null ? ` ≈ ${formatRate(toksRate)} tok/s` : ''}
          </div>
        </div>
        <div className="card metric-card">
          <div className="metric-card-top"><span>{t('overview.avgLatency')}</span><span className="metric-icon"><Clock size={16} /></span></div>
          <div className="metric-value" title={`${latency} ms`}>{fmtLatency(latency)}</div>
          <div className="metric-sub">{t('overview.latencySub')}</div>
        </div>
        {/* Rate row — the two ratio figures the screenshot teaches: each is a
            meter against its own whole, so a value + sub line is the honest
            form (a meter against "100%" reads as filler). */}
        <div className="card metric-card">
          <div className="metric-card-top"><span>{t('overview.cacheRate')}</span><span className="metric-icon"><DatabaseZap size={16} /></span></div>
          <div className="metric-value">{cacheRatePct !== null ? `${cacheRatePct.toFixed(1)}%` : '—'}</div>
          <div className="metric-sub">
            {cacheRatePct !== null
              ? t('overview.cacheRateSub')
              : t('overview.noData')}
          </div>
        </div>
        <div className="card metric-card">
          <div className="metric-card-top"><span>{t('overview.degradedRate')}</span><span className="metric-icon"><LifeBuoy size={16} /></span></div>
          <div
            className="metric-value"
            style={degradedPct !== null && degradedPct > 0 ? { color: 'var(--accent-amber)' } : undefined}
          >
            {degradedPct !== null ? `${degradedPct.toFixed(1)}%` : '—'}
          </div>
          <div className="metric-sub">
            {degradedPct !== null
              ? t('overview.degradedRateSub', { n: degradedCount.toLocaleString() })
              : t('overview.noData')}
          </div>
        </div>
      </div>

      {/* Token mix — one thin segmented bar beside its figures (the thin
          figure spec: the text beside the bar carries the numbers). */}
      <div className="card" style={{ padding: 20 }}>
        <div className="card-title" style={{ marginBottom: 2 }}>
          <span>{t('overview.tokenMixTitle')}</span>
        </div>
        <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', marginBottom: 12 }}>
          {t('overview.tokenMixDesc')}
        </div>
        {tokenMixTotal > 0 ? (
          <>
            <SegmentedBar
              segments={tokenMixSegments}
              titleFor={(seg, pct) => t('overview.tokenMixSegmentTip', { label: seg.label, pct: pct.toFixed(1) })}
            />
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 18px', marginTop: 10 }}>
              {tokenMixSegments.map(seg => (
                <span key={seg.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
                  <span style={{ width: 9, height: 9, borderRadius: 2, background: seg.color, flexShrink: 0 }} />
                  {seg.label}
                  <span style={{ color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
                    {tokenMixTotal > 0 ? `${((seg.value / tokenMixTotal) * 100).toFixed(1)}%` : '—'}
                  </span>
                </span>
              ))}
            </div>
          </>
        ) : (
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>{t('overview.tokenMixEmpty')}</div>
        )}
      </div>

      {/* Two Column Section: Client Interception & Circuit Breakers */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '20px' }}>
        {/* Clients Hub Card */}
        <div className="card">
          <div className="card-header">
            <div className="card-title">
              <Terminal size={16} />
              <span>{t('overview.clientsCardTitle')}</span>
            </div>
            <Link to="/clients/config" className="btn btn-sm">{t('overview.manage')}</Link>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', maxHeight: `${CLIENTS_CARD_BODY_MAX_HEIGHT}px`, overflowY: 'auto', paddingRight: '2px' }}>
            {roster.map(c => (
              <div
                key={c.name}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '10px 14px',
                  borderRadius: '8px',
                  background: 'var(--well-bg)',
                  border: '1px solid var(--card-border)',
                  flexShrink: 0,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                  <BrandIcon name={c.icon ?? c.name} size={18} />
                  <div style={{ minWidth: 0 }}>
                    {/* One flat list, so the two OpenCode rows (config hook vs proxy
                        mode) need the qualifier here — /clients keeps it implicit in
                        the tab and shows the hook's `shortName`. */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                      <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {c.displayName}
                      </div>
                      {/* Proxy rows are the same roster the Clients page's proxy tab
                          lists; the tag states the access mode so this flat card
                          never hides that half. */}
                      {c.hookKind !== 'config' && (
                        <span
                          style={{
                            flexShrink: 0,
                            fontSize: 'var(--text-xs)',
                            lineHeight: '16px',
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
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontFamily: FONT_MONO, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {c.configPath}
                    </div>
                  </div>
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
              </div>
            ))}
            {clients.length === 0 && (
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>...</div>
            )}
          </div>
        </div>

        {/* Circuit Breakers Card */}
        <div className="card">
          <div className="card-header">
            <div className="card-title">
              <ShieldCheck size={16} />
              <span>{t('overview.breakersCardTitle')}</span>
            </div>
            <Link to="/guardrails" className="btn btn-sm">{t('overview.viewAll')}</Link>
          </div>
          <div style={{ display: 'flex', gap: '16px', marginBottom: '14px' }}>
            <div style={{ flex: 1, padding: '12px', background: 'var(--bg-elev)', borderRadius: '8px' }}>
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('overview.totalBreakers')}</div>
              <div style={{ fontSize: 'var(--text-3xl)', fontWeight: 'var(--font-bold)' }}>{status?.circuitBreakers?.total || 0}</div>
            </div>
            <div style={{ flex: 1, padding: '12px', background: 'var(--bg-elev)', borderRadius: '8px' }}>
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('overview.openBreakers')}</div>
              <div style={{ fontSize: 'var(--text-3xl)', fontWeight: 'var(--font-bold)', color: status?.circuitBreakers?.tripped ? 'var(--accent-rose)' : 'var(--accent-emerald)' }}>
                {status?.circuitBreakers?.tripped || 0}
              </div>
            </div>
          </div>
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', lineHeight: 'var(--leading-normal)' }}>
            {t('overview.breakersDesc')}
          </div>
        </div>
      </div>
    </div>
  );
};
