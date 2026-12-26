import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Inbox, RefreshCw, Server } from 'lucide-react';
import { api, type ProxyHostStat } from '../../lib/api';
import { useI18n } from '../../i18n/I18nContext';
import { Combobox } from '../../components/Combobox';
import { Pagination } from '../../components/Pagination';
import { FONT_MONO } from '../../lib/fonts';
import { FONT_MONO_COLOR } from '../../lib/pageStyle';
import { ICON_SIZE } from '../../lib/icon-size';

/**
 * Inbound Hosts — one row per destination hostname observed through the
 * ingress proxy, aggregated on the backend from the same two sources the
 * traffic timeline federates (proxy access log + plugin traffic feeds). It is
 * the hosts tab of the inbound-proxy family and a read-only summary: hostname,
 * request count, errors, byte totals and first/last activity, with
 * time-window/kind filtering and column sort.
 */

type SortKey = 'host' | 'requests' | 'errors' | 'reqBytes' | 'respBytes' | 'firstSeen' | 'lastSeen';
type KindFilter = '' | 'http' | 'connect' | 'plugin';
type RangeFilter = 'all' | '1h' | '24h' | '7d';

const PAGE_SIZES = [20, 50, 100, 200];
const RANGE_MS: Record<RangeFilter, number | undefined> = {
  all: undefined,
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};
const POLL_MS = 5000;

const TH: React.CSSProperties = {
  textAlign: 'left',
  padding: '6px 10px',
  borderBottom: '1px solid var(--divider)',
  color: 'var(--text-dim)',
  fontWeight: 'var(--font-medium)',
  fontSize: 'var(--text-xs)',
  whiteSpace: 'normal',
  overflowWrap: 'break-word',
};
const TD: React.CSSProperties = {
  padding: '5px 10px',
  borderBottom: '1px solid var(--divider)',
  verticalAlign: 'top',
  fontSize: 'var(--text-sm)',
};

const fmtBytes = (n: number): string => {
  if (n <= 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
};

const fmtTime = (ts: number): string => (ts > 0 ? new Date(ts).toLocaleString() : '—');

const globToRe = (glob: string): RegExp =>
  new RegExp(
    `^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`,
    'i'
  );

export const IngressHostsPage: React.FC = () => {
  const { t } = useI18n();
  const [hosts, setHosts] = useState<ProxyHostStat[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [loading, setLoading] = useState(false);
  const [auto, setAuto] = useState(true);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<KindFilter>('');
  const [range, setRange] = useState<RangeFilter>('all');
  const [sortKey, setSortKey] = useState<SortKey>('lastSeen');
  const [sortAsc, setSortAsc] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZES[1]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const span = RANGE_MS[range];
      const res = await api.getProxyHosts({
        since: span ? Date.now() - span : undefined,
        kind: kind || undefined,
      });
      setHosts(res.hosts);
      setEnabled(res.enabled ?? true);
    } catch {
      // Host summary is additive on older gateways; stay silent.
    } finally {
      setLoading(false);
    }
  }, [range, kind]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!auto) return;
    const iv = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(iv);
  }, [auto, load]);

  useEffect(() => {
    setPage(1);
  }, [query, kind, range, sortKey, sortAsc]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = q
      ? hosts.filter((h) => (/[*?]/.test(q) ? globToRe(q).test(h.host) : h.host.toLowerCase().includes(q)))
      : hosts;
    const dir = sortAsc ? 1 : -1;
    return [...rows].sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      if (typeof av === 'string' && typeof bv === 'string') {
        return av.localeCompare(bv) * dir || a.host.localeCompare(b.host);
      }
      return ((av as number) - (bv as number)) * dir || a.host.localeCompare(b.host);
    });
  }, [hosts, query, sortKey, sortAsc]);

  const totalPages = Math.max(1, Math.ceil(visible.length / pageSize));
  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);
  const pageRows = useMemo(() => visible.slice((page - 1) * pageSize, page * pageSize), [visible, page, pageSize]);

  const anyFilter = Boolean(query.trim() || kind || range !== 'all');
  const resetFilters = useCallback(() => {
    setQuery('');
    setKind('');
    setRange('all');
  }, []);

  const sortHeader = (key: SortKey, label: string): React.ReactNode => {
    const active = sortKey === key;
    return (
      <button
        type="button"
        onClick={() => {
          if (active) setSortAsc((a) => !a);
          else {
            setSortKey(key);
            setSortAsc(key === 'host');
          }
        }}
        title={t('proxyHosts.sortHint')}
        style={{ all: 'unset', cursor: 'pointer', font: 'inherit', color: active ? 'var(--text)' : 'inherit' }}
      >
        {label}{' '}
        <span style={{ color: active ? 'var(--accent)' : 'var(--text-dim)', opacity: active ? 1 : 0.7 }}>
          {active ? (sortAsc ? '↑' : '↓') : '↕'}
        </span>
      </button>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="card" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <div className="card-header" style={{ marginBottom: 6 }}>
          <div className="card-title">
            <Server size={ICON_SIZE['lg']} color="var(--accent)" />
            <span>{t('proxyHosts.title')}</span>
            <span
              className="badge"
              style={{
                fontSize: 'var(--text-2xs)',
                background: enabled ? 'color-mix(in srgb, var(--accent-emerald) 13%, transparent)' : 'var(--chip-bg)',
                color: enabled ? 'var(--accent-emerald)' : 'var(--text-dim)',
                border: '1px solid var(--divider)',
              }}
            >
              {enabled ? t('proxyLog.onChip') : t('proxyLog.offChip')}
            </span>
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'stretch' }}>
            <button className={`btn btn-sm ${auto ? 'btn-primary' : ''}`} onClick={() => setAuto((a) => !a)} title={t('proxyHosts.autoHint')}>
              <RefreshCw size={ICON_SIZE['xs']} />
              <span>{t('proxyHosts.auto')}</span>
            </button>
            <button className="btn btn-sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw size={ICON_SIZE['xs']} style={loading ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
              <span>{t('proxyHosts.refresh')}</span>
            </button>
          </div>
        </div>

        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', padding: '0 0 10px', flexShrink: 0 }}>
          {t('proxyHosts.hint')}
        </div>

        <div style={{ padding: '0 14px 10px', flexShrink: 0, display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
          <input
            className="input"
            style={{ flex: 1, minWidth: '180px', fontSize: 'var(--text-sm)' }}
            value={query}
            onChange={(ev) => setQuery(ev.target.value)}
            placeholder={t('proxyHosts.search')}
          />
          <Combobox
            value={range}
            onChange={(v) => setRange((v || 'all') as RangeFilter)}
            placeholder={t('proxyHosts.range')}
            style={{ width: '150px' }}
            options={[
              { value: 'all', label: t('proxyHosts.rangeAll') },
              { value: '1h', label: t('proxyHosts.range1h') },
              { value: '24h', label: t('proxyHosts.range24h') },
              { value: '7d', label: t('proxyHosts.range7d') },
            ]}
          />
          <Combobox
            value={kind}
            onChange={(v) => setKind(v as KindFilter)}
            clearable
            placeholder={t('proxyHosts.kind')}
            style={{ width: '160px' }}
            options={[
              { value: 'http', label: t('proxyHosts.kindHttp') },
              { value: 'connect', label: t('proxyHosts.kindConnect') },
              { value: 'plugin', label: t('proxyHosts.kindPlugin') },
            ]}
          />
          <Combobox
            value={sortKey}
            onChange={(v) => {
              if (v) setSortKey(v as SortKey);
            }}
            placeholder={t('proxyHosts.sortBy')}
            style={{ width: '160px' }}
            options={[
              { value: 'lastSeen', label: t('proxyHosts.colLastSeen') },
              { value: 'requests', label: t('proxyHosts.colRequests') },
              { value: 'errors', label: t('proxyHosts.colErrors') },
              { value: 'reqBytes', label: t('proxyHosts.colReqBytes') },
              { value: 'respBytes', label: t('proxyHosts.colResBytes') },
              { value: 'firstSeen', label: t('proxyHosts.colFirstSeen') },
              { value: 'host', label: t('proxyHosts.colHost') },
            ]}
          />
          <button
            className="btn btn-sm"
            onClick={() => setSortAsc((a) => !a)}
            title={sortAsc ? t('proxyHosts.sortAsc') : t('proxyHosts.sortDesc')}
          >
            {sortAsc ? '↑' : '↓'}
          </button>
          {anyFilter && (
            <button className="btn btn-sm" onClick={resetFilters}>
              {t('proxyLog.fReset')}
            </button>
          )}
        </div>

        <div style={{ flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column' }}>
          {hosts.length === 0 ? (
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', color: 'var(--text-dim)', fontSize: 'var(--text-md)', padding: '24px' }}>
              <Inbox size={ICON_SIZE['2xl']} />
              <span>{t('proxyHosts.empty')}</span>
            </div>
          ) : visible.length === 0 ? (
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-dim)', fontSize: 'var(--text-md)', padding: '24px' }}>
              <span>{t('proxyHosts.noMatch')}</span>
            </div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--text-sm)' }}>
              <thead>
                <tr>
                  <th style={TH}>{sortHeader('host', t('proxyHosts.colHost'))}</th>
                  <th style={{ ...TH, textAlign: 'center' }}>{sortHeader('requests', t('proxyHosts.colRequests'))}</th>
                  <th style={{ ...TH, textAlign: 'center' }}>{sortHeader('errors', t('proxyHosts.colErrors'))}</th>
                  <th style={{ ...TH, textAlign: 'center' }}>{sortHeader('reqBytes', t('proxyHosts.colReqBytes'))}</th>
                  <th style={{ ...TH, textAlign: 'center' }}>{sortHeader('respBytes', t('proxyHosts.colResBytes'))}</th>
                  <th style={{ ...TH, textAlign: 'center' }}>{sortHeader('firstSeen', t('proxyHosts.colFirstSeen'))}</th>
                  <th style={{ ...TH, textAlign: 'center' }}>{sortHeader('lastSeen', t('proxyHosts.colLastSeen'))}</th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map((h) => (
                  <tr key={h.host}>
                    <td style={{ ...TD, fontFamily: FONT_MONO, maxWidth: '320px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={h.host}>
                      {h.host}
                    </td>
                    <td
                      style={{ ...TD, ...FONT_MONO_COLOR, textAlign: 'center' }}
                      title={t('proxyHosts.breakdown', { http: h.httpRequests, connect: h.connectRequests, plugin: h.pluginRequests })}
                    >
                      {h.requests}
                    </td>
                    <td style={{ ...TD, ...FONT_MONO_COLOR, textAlign: 'center', color: h.errors > 0 ? '#f87171' : 'var(--text-dim)' }}>
                      {h.errors > 0 ? h.errors : '—'}
                    </td>
                    <td style={{ ...TD, ...FONT_MONO_COLOR, textAlign: 'center', color: 'var(--text-dim)' }}>{fmtBytes(h.reqBytes)}</td>
                    <td style={{ ...TD, ...FONT_MONO_COLOR, textAlign: 'center', color: 'var(--text-dim)' }}>{fmtBytes(h.respBytes)}</td>
                    <td style={{ ...TD, ...FONT_MONO_COLOR, textAlign: 'center', color: 'var(--text-dim)' }}>{fmtTime(h.firstSeen)}</td>
                    <td style={{ ...TD, ...FONT_MONO_COLOR, textAlign: 'center' }}>{fmtTime(h.lastSeen)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {visible.length > 0 && (
          <div style={{ padding: '0 14px 12px', flexShrink: 0 }}>
            <Pagination
              page={page}
              pageSize={pageSize}
              total={visible.length}
              onChange={setPage}
              showSummary
              pageSizeOptions={PAGE_SIZES}
              onPageSizeChange={(s) => {
                setPageSize(s);
                setPage(1);
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
};
