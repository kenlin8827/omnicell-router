/** Dashboard tab: live traffic rates, memory, active node and connections.
 *  Polls the backend snapshot once per second while the core is running; rates
 *  are derived from consecutive cumulative totals, so no long-lived stream is
 *  kept across tab switches. */
import React, { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Cpu, Network } from 'lucide-react';
import { api, type MihomoConnectionInfo, type MihomoDashboardSnapshot } from '../../../lib/api';
import { ScrollTable } from '../../../components/ScrollTable';
import { SearchInput } from '../../../components/SearchInput';
import { sectionTitle } from './shared';
import { useMihomoPanel } from './context';
import { ICON_SIZE } from '../../../lib/icon-size';

const HISTORY_LIMIT = 60;
const CHART_W = 600;
const CHART_H = 80;

type Sample = { down: number; up: number };

const fmtBytes = (value: number): string => {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = value;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(n >= 10 ? 1 : 2)} ${units[i]}`;
};

const fmtRate = (value: number): string => `${fmtBytes(value)}/s`;

const linePoints = (samples: Sample[], key: 'down' | 'up', peak: number): string => samples.map((sample, index) => {
  const x = samples.length <= 1 ? 0 : (index / (samples.length - 1)) * CHART_W;
  const y = CHART_H - 4 - (sample[key] / peak) * (CHART_H - 8);
  return `${x.toFixed(1)},${y.toFixed(1)}`;
}).join(' ');

const matchesConnQuery = (conn: MihomoConnectionInfo, needle: string): boolean => {
  const destination = conn.destinationIP
    ? `${conn.destinationIP}${conn.destinationPort ? `:${conn.destinationPort}` : ''}`
    : '';
  return [conn.host, destination, conn.type, conn.network, conn.rule, conn.rulePayload, ...conn.chains]
    .join(' ')
    .toLowerCase()
    .includes(needle);
};

const DashStat: React.FC<{ label: string; value: string; icon: React.ReactNode }> = ({ label, value, icon }) => (
  <div className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 14px' }}>
    <span style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
      {icon}
      <span>{label}</span>
    </span>
    <span style={{ fontSize: 'var(--text-xl)', fontWeight: 'var(--font-bold)', lineHeight: 'var(--leading-title)', fontVariantNumeric: 'tabular-nums' }}>
      {value}
    </span>
  </div>
);

export const DashboardTab: React.FC = () => {
  const { t, coreReady, status, mihomo, currentNode, currentReading, groupType, setTab } = useMihomoPanel();
  const [snapshot, setSnapshot] = useState<MihomoDashboardSnapshot | null>(null);
  const [samples, setSamples] = useState<Sample[]>([]);
  const [rates, setRates] = useState({ down: 0, up: 0 });
  const [stale, setStale] = useState(false);
  const [connQuery, setConnQuery] = useState('');
  const previousRef = useRef<{ at: number; downloadTotal: number; uploadTotal: number } | null>(null);

  useEffect(() => {
    if (!coreReady) {
      previousRef.current = null;
      setSnapshot(null);
      setSamples([]);
      setRates({ down: 0, up: 0 });
      setStale(false);
      return;
    }
    let cancelled = false;
    let inFlight = false;
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await api.getMihomoDashboard();
        if (cancelled) return;
        const at = next.at ?? Date.now();
        const previous = previousRef.current;
        let down = 0;
        let up = 0;
        if (previous && at > previous.at
          && next.downloadTotal >= previous.downloadTotal
          && next.uploadTotal >= previous.uploadTotal) {
          const seconds = Math.max(0.001, (at - previous.at) / 1000);
          down = (next.downloadTotal - previous.downloadTotal) / seconds;
          up = (next.uploadTotal - previous.uploadTotal) / seconds;
        }
        previousRef.current = { at, downloadTotal: next.downloadTotal, uploadTotal: next.uploadTotal };
        setSnapshot(next);
        setRates(previous ? { down, up } : { down: 0, up: 0 });
        setSamples(prev => [...prev, { down, up }].slice(-HISTORY_LIMIT));
        setStale(false);
      } catch {
        if (!cancelled) setStale(true);
      } finally {
        inFlight = false;
      }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [coreReady]);

  if (!coreReady) {
    return (
      <div className="pane-section">
        <div className="pane-section-scroll">
          <div className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '10px', alignItems: 'flex-start' }}>
            <div style={sectionTitle}>
              <Cpu size={ICON_SIZE['sm']} />
              <span>{t('proxy.dashOfflineTitle')}</span>
            </div>
            <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)', lineHeight: 'var(--leading-normal)'}}>
              {t('proxy.dashOfflineHint')}
            </div>
            <button className="btn btn-primary" onClick={() => setTab('general')}>
              {t('proxy.dashOpenCore')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const connections = snapshot?.connections ?? [];
  const sorted = [...connections].sort((a, b) => (b.download + b.upload) - (a.download + a.upload));
  const connNeedle = connQuery.trim().toLowerCase();
  const visibleConns = connNeedle ? sorted.filter(conn => matchesConnQuery(conn, connNeedle)) : sorted;
  const peak = Math.max(1, ...samples.flatMap(sample => [sample.down, sample.up]));
  const routingMode = status?.liveRoutingMode ?? mihomo.routingMode ?? 'rule';
  const routingKey = routingMode === 'global' ? 'proxy.routingGlobal'
    : routingMode === 'direct' ? 'proxy.routingDirect' : 'proxy.routingRule';

  return (
    <div className="pane-section">
      <div className="pane-section-scroll">
        <div className="sub-card" style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', padding: '10px 14px' }}>
          <span style={{ width: 7, height: 7, borderRadius: '50%', flexShrink: 0, background: currentNode ? 'var(--accent-emerald)' : 'var(--accent-amber)' }} />
          <span style={{ color: 'var(--text-dim)', fontSize: 'var(--text-xs)' }}>{t('proxy.nodeCurrent')}</span>
          <strong style={{ fontSize: 'var(--text-sm)' }}>{currentNode ? currentNode.name : t('proxy.nodeNone')}</strong>
          {currentNode && (
            <span style={{ color: 'var(--text-dim)', fontSize: 'var(--text-xs)' }}>
              {currentNode.name === 'DIRECT' ? t('proxy.direct') : currentNode.type}
              {currentReading.state === 'measured' ? ` · ${t('proxy.nodeDelay', { ms: currentReading.ms ?? 0 })}` : ''}
            </span>
          )}
          {groupType !== 'select' && <span className="badge badge-amber">{t('proxy.nodeAutoBadge')}</span>}
          <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
              {t('proxy.routingModeLabel')}: {t(routingKey)}
            </span>
            {stale && <span title={t('proxy.dashWaiting')} style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--accent-amber)', flexShrink: 0 }} />}
            <button className="btn btn-sm" onClick={() => setTab('general')}>{t('proxy.dashOpenCore')}</button>
          </span>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px' }}>
          <DashStat label={t('proxy.dashDownloadRate')} value={fmtRate(rates.down)} icon={<ArrowDown size={ICON_SIZE['sm']} style={{ color: 'var(--accent-emerald)' }} />} />
          <DashStat label={t('proxy.dashUploadRate')} value={fmtRate(rates.up)} icon={<ArrowUp size={ICON_SIZE['sm']} style={{ color: 'var(--accent-amber)' }} />} />
          <DashStat label={t('proxy.dashActiveConnections')} value={String(connections.length)} icon={<Network size={ICON_SIZE['sm']} />} />
          <DashStat label={t('proxy.dashMemory')} value={snapshot?.memory != null ? fmtBytes(snapshot.memory) : '—'} icon={<Cpu size={ICON_SIZE['sm']} />} />
          <div className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 14px' }}>
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.dashTotalTraffic')}</span>
            <span style={{ display: 'flex', flexDirection: 'column', gap: '2px', fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)', fontVariantNumeric: 'tabular-nums' }}>
              <span style={{ color: 'var(--accent-emerald)' }}>↓ {fmtBytes(snapshot?.downloadTotal ?? 0)}</span>
              <span style={{ color: 'var(--accent-amber)' }}>↑ {fmtBytes(snapshot?.uploadTotal ?? 0)}</span>
            </span>
          </div>
        </div>

        <div className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div className="card-header" style={{ marginBottom: 0 }}>
            <div className="card-title"><span>{t('proxy.dashTrafficTitle')}</span></div>
            <div style={{ display: 'flex', gap: '14px', alignItems: 'center', fontSize: 'var(--text-xs)', fontVariantNumeric: 'tabular-nums' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: '5px', color: 'var(--accent-emerald)' }}>
                <ArrowDown size={ICON_SIZE['xs']} />{fmtRate(rates.down)}
              </span>
              <span style={{ display: 'flex', alignItems: 'center', gap: '5px', color: 'var(--accent-amber)' }}>
                <ArrowUp size={ICON_SIZE['xs']} />{fmtRate(rates.up)}
              </span>
            </div>
          </div>
          <svg
            viewBox={`0 0 ${CHART_W} ${CHART_H}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={t('proxy.dashTrafficTitle')}
            style={{ width: '100%', height: 80, display: 'block' }}
          >
            <line x1="0" y1={CHART_H - 4} x2={CHART_W} y2={CHART_H - 4} stroke="var(--divider)" strokeWidth="1" />
            {samples.length >= 2 && (
              <>
                <polyline fill="none" stroke="var(--accent-emerald)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" points={linePoints(samples, 'down', peak)} />
                <polyline fill="none" stroke="var(--accent-amber)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" points={linePoints(samples, 'up', peak)} />
              </>
            )}
          </svg>
        </div>

        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div className="card-header" style={{ marginBottom: 0, gap: '10px', flexWrap: 'wrap' }}>
            <div className="card-title">
              <span>{t('proxy.dashActiveConnections')}</span>
              {connections.length > 0 && (
                <span className="badge">
                  {connNeedle ? `${visibleConns.length}/${connections.length}` : connections.length}
                </span>
              )}
            </div>
            {connections.length > 0 && (
              <SearchInput
                value={connQuery}
                onChange={setConnQuery}
                placeholder={t('proxy.dashConnFilter')}
                style={{ flex: '1 1 200px', minWidth: 160, maxWidth: 280 }}
              />
            )}
          </div>
          <ScrollTable
            maxHeight={360}
            minWidth={720}
            columns={[
              { key: 'host', label: t('proxy.dashConnHost') },
              { key: 'rule', label: t('proxy.dashConnRule'), width: 190 },
              { key: 'chain', label: t('proxy.dashConnChain'), width: 190 },
              { key: 'download', label: t('proxy.dashConnDownload'), width: 100, align: 'right' },
              { key: 'upload', label: t('proxy.dashConnUpload'), width: 100, align: 'right' },
            ]}
            empty={!snapshot
              ? t('proxy.dashWaiting')
              : visibleConns.length === 0 && connections.length > 0
                ? t('common.noResults')
                : t('proxy.dashConnectionsEmpty')}
          >
            {visibleConns.map((conn, index) => {
              const destination = conn.destinationIP
                ? `${conn.destinationIP}${conn.destinationPort ? `:${conn.destinationPort}` : ''}`
                : '';
              const kind = conn.type || conn.network;
              return (
                <tr key={`${conn.id}-${index}`}>
                  <td style={{ padding: '8px 10px' }}>
                    <div style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)', wordBreak: 'break-all' }}>
                      {conn.host || destination || '—'}
                    </div>
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                      {[kind, conn.host ? destination : ''].filter(Boolean).join(' · ')}
                    </div>
                  </td>
                  <td style={{ padding: '8px 10px', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)', color: 'var(--text-dim)', wordBreak: 'break-all' }}>
                    {conn.rule ? `${conn.rule}${conn.rulePayload ? ` ${conn.rulePayload}` : ''}` : '—'}
                  </td>
                  <td style={{ padding: '8px 10px', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)', wordBreak: 'break-all' }}>
                    {conn.chains.length ? conn.chains.join(' → ') : '—'}
                  </td>
                  <td style={{ padding: '8px 10px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontSize: 'var(--text-sm)' }}>{fmtBytes(conn.download)}</td>
                  <td style={{ padding: '8px 10px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontSize: 'var(--text-sm)' }}>{fmtBytes(conn.upload)}</td>
                </tr>
              );
            })}
          </ScrollTable>
        </div>
      </div>
    </div>
  );
};
