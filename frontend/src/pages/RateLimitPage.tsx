import { progressPercent } from '../lib/progress';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Gauge, ArrowDown, ArrowUp, Search, Inbox, Activity, Eraser, RotateCcw } from 'lucide-react';
import {
  api,
  COOLDOWN_ONLY_RULE,
  type RateLimitEvent,
  type RateLimitEventKind,
  type RateLimitNoteCode,
  type RateLimitSnapshotEntry,
} from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { fmtLatency } from '../lib/format';
import { useConfirm } from '../components/ConfirmProvider';
import { useToast } from '../components/ToastProvider';
import { Combobox } from '../components/Combobox';
import { InfoTip } from '../components/InfoTip';
import { SegGroup } from '../components/SegGroup';
import { RefreshControl } from '../components/RefreshControl';

import { FONT_MONO } from '../lib/fonts';
import { ICON_SIZE } from '../lib/icon-size';
/**
 * Rate-limit observability — every TRIGGERED cap from both directions:
 *   inbound  = client API key hit its `apiKeys[].limits` window (429 / grace)
 *   outbound = an credential credential hit its `credentials:` overlay window
 *              (candidate skip / policy force / spread shaping)
 * plus the live window snapshot (headroom per choiceed constraint). The ledger
 * is a bounded ring durably mirrored in traces.db (backend
 * ratelimit/event-log.ts) — it survives restarts via boot replay, while the
 * counting windows themselves stay memory-only.
 */

const REFRESH_MS = 3000;
// Auto-refresh is a persisted preference, so a reader who pauses it keeps it
// paused across reloads (same convention as the failures page and captures tail toggle).
const AUTO_REFRESH_KEY = 'ocr.ratelimit.autoRefresh';

const KIND_COLORS: Record<RateLimitEventKind, string> = {
  denied: '#ef4444',
  forced: 'var(--accent-amber)',
  skipped: 'var(--accent-amber)',
  'grace-admitted': 'var(--accent)',
  shaped: 'var(--text-dim)',
};

const MONO: React.CSSProperties = { fontFamily: FONT_MONO, fontSize: 'var(--text-sm)' };

const TH: React.CSSProperties = {
  padding: '6px 10px',
  textAlign: 'left',
  fontSize: 'var(--text-xs)',
  color: 'var(--text-dim)',
  textTransform: 'uppercase',
  letterSpacing: 'var(--tracking-label)',
  borderBottom: '1px solid var(--divider)',
  whiteSpace: 'normal',
  overflowWrap: 'break-word',
};

const TD: React.CSSProperties = {
  padding: '6px 10px',
  borderBottom: '1px solid var(--divider)',
  verticalAlign: 'top',
  whiteSpace: 'nowrap',
};

/** ms → compact human duration ("450ms" / "12s" / "3m" / "2h"). */
function fmtMs(ms: number): string {
  if (ms <= 0) return '0';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${Math.ceil(s)}s`;
  const m = s / 60;
  if (m < 60) return `${Math.ceil(m)}m`;
  const h = m / 60;
  if (h < 24) return `${Math.ceil(h)}h`;
  return `${Math.ceil(h / 24)}d`;
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  const time = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  // The ledger now survives restarts — entries can age past midnight, so a
  // non-today row carries its date.
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay ? time : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${time}`;
}

/** Event time-window presets (client-side: the ring is capped at 500 rows). */
const TIME_RANGES: Record<string, number> = {
  '5m': 5 * 60_000,
  '1h': 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
};

/** subject `apikey:<id>` / `credential:<provider>:<prefix>` → display identity. */
function subjectLabel(subject: string): string {
  if (subject.startsWith('apikey:')) return subject.slice('apikey:'.length);
  if (subject.startsWith('credential:')) return subject.slice('credential:'.length); // provider:prefix
  return subject;
}

export const RateLimitPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  const [events, setEvents] = useState<RateLimitEvent[]>([]);
  const [windows, setWindows] = useState<RateLimitSnapshotEntry[]>([]);
  const [direction, setDirection] = useState('');
  const [kind, setKind] = useState('');
  const [timeRange, setTimeRange] = useState('');
  const [q, setQ] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(() => {
    try {
      return localStorage.getItem(AUTO_REFRESH_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const [tabVisible, setTabVisible] = useState(() => !document.hidden);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(0);
  const requestSeq = useRef(0);

  // A background poll is silent: it never spins the refresh button and never
  // stacks onto a read already in flight. Manual refreshes own the busy state.
  const loadData = useCallback(async (silent = false) => {
    if (silent && inFlightRef.current) return;
    inFlightRef.current++;
    const seq = ++requestSeq.current;
    if (!silent) setLoading(true);
    try {
      const [ev, win] = await Promise.all([api.getRateLimitEvents(), api.getRateLimitWindows()]);
      if (seq === requestSeq.current) {
        setEvents(ev.events);
        setWindows(win.windows);
        setError(null);
      }
    } catch (err: any) {
      if (seq === requestSeq.current) setError(err?.message || String(err));
    } finally {
      inFlightRef.current--;
      if (!silent && seq === requestSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(AUTO_REFRESH_KEY, autoRefresh ? '1' : '0');
    } catch {
      /* storage unavailable — the switch just won't persist */
    }
  }, [autoRefresh]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Polling stops while the tab is hidden and catches up as soon as it is
  // visible again, so a background tab neither wastes requests nor shows a
  // stale ledger on return.
  useEffect(() => {
    const onVisibility = () => {
      const visible = !document.hidden;
      setTabVisible(visible);
      if (visible && autoRefresh) void loadData(true);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [autoRefresh, loadData]);

  useEffect(() => {
    if (!autoRefresh || !tabVisible) return;
    const timer = setInterval(() => {
      void loadData(true);
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [autoRefresh, tabVisible, loadData]);

  const handleClear = useCallback(async () => {
    const ok = await confirmDialog({
      title: t('rateLimitPage.clearConfirmTitle'),
      description: t('rateLimitPage.clearConfirmDesc'),
      danger: true,
      confirmLabel: t('rateLimitPage.clear'),
    });
    if (!ok) return;
    try {
      await api.clearRateLimitEvents();
      toast.success(t('rateLimitPage.clearDone'));
      loadData();
    } catch (err: any) {
      toast.error(t('rateLimitPage.clearFailed') + ' ' + (err?.message || err));
    }
  }, [confirmDialog, toast, t, loadData]);

  const handleResetWindow = useCallback(
    async (w: RateLimitSnapshotEntry) => {
      const ok = await confirmDialog({
        title: t('rateLimitPage.resetConfirmTitle'),
        description: t('rateLimitPage.resetConfirmDesc', { subject: subjectLabel(w.subject), rule: w.rule }),
        danger: true,
        confirmLabel: t('rateLimitPage.resetWindow'),
      });
      if (!ok) return;
      try {
        await api.resetRateLimitWindows(w.subject, w.rule);
        toast.success(t('rateLimitPage.resetDone'));
        loadData();
      } catch (err: any) {
        toast.error(t('rateLimitPage.resetFailed') + ' ' + (err?.message || err));
      }
    },
    [confirmDialog, toast, t, loadData]
  );

  // Shared direction + free-text filter over both sections; the time-window
  // preset applies to the event ledger only (windows carry no timestamps).
  const evMatches = useCallback(
    (e: RateLimitEvent): boolean => {
      if (direction && e.direction !== direction) return false;
      if (kind && e.kind !== kind) return false;
      if (timeRange) {
        const span = TIME_RANGES[timeRange];
        if (span && Date.now() - e.lastTs > span) return false;
      }
      if (q) {
        const hay = `${e.subject} ${e.rule} ${e.apiKeyName ?? ''} ${e.provider ?? ''} ${e.model ?? ''} ${e.keyHashPrefix ?? ''} ${e.note ?? ''}`.toLowerCase();
        if (!hay.includes(q.toLowerCase())) return false;
      }
      return true;
    },
    [direction, kind, timeRange, q]
  );

  const filteredEvents = useMemo(() => events.filter(evMatches), [events, evMatches]);

  const winMatches = useCallback(
    (w: RateLimitSnapshotEntry): boolean => {
      const dir = w.subject.startsWith('apikey:') ? 'inbound' : 'outbound';
      if (direction && dir !== direction) return false;
      if (q && !`${w.subject} ${w.rule}`.toLowerCase().includes(q.toLowerCase())) return false;
      return true;
    },
    [direction, q]
  );

  const filteredWindows = useMemo(() => windows.filter(winMatches), [windows, winMatches]);
  const atCapCount = useMemo(
    () => filteredWindows.filter((w) => w.rule !== COOLDOWN_ONLY_RULE && w.limit > 0 && w.used >= w.limit).length,
    [filteredWindows]
  );

  const kindLabel = (k: RateLimitEventKind): string =>
    k === 'denied'
      ? t('rateLimitPage.kindDenied')
      : k === 'grace-admitted'
        ? t('rateLimitPage.kindGrace')
        : k === 'skipped'
          ? t('rateLimitPage.kindSkipped')
          : k === 'forced'
            ? t('rateLimitPage.kindForced')
            : t('rateLimitPage.kindShaped');

  /** Backend emits machine-readable `noteCode` + params; map the code to an
   *  i18n key, never regex-match the English text. Raw `note` is the fallback
   *  for legacy ledger rows replayed from disk before noteCode existed. */
  const noteLabel = (n?: string, code?: RateLimitNoteCode, params?: { ms?: number }): string | null => {
    switch (code) {
      case 'grace-exhausted':
        return t('rateLimitPage.noteGraceExhausted', { n: fmtLatency(params?.ms ?? NaN) });
      case 'grace-wait':
        return t('rateLimitPage.noteGraceWait', { n: fmtLatency(params?.ms ?? NaN) });
      case 'keep-bound':
        return t('rateLimitPage.noteKeepBound');
      case 'last-candidate':
        return t('rateLimitPage.noteLastCandidate');
      case 'spread':
        return t('rateLimitPage.noteSpread');
      case 'failover':
        return t('rateLimitPage.noteFailover');
      default:
        return n ?? null;
    }
  };

  const dirBadge = (dir: 'inbound' | 'outbound') => {
    const Icon = dir === 'inbound' ? ArrowDown : ArrowUp;
    return (
      <span
        className="badge"
        style={{
          background: dir === 'inbound' ? 'var(--chip-bg)' : 'transparent',
          border: `1px solid ${dir === 'inbound' ? 'var(--accent)' : 'var(--accent-amber)'}`,
          color: dir === 'inbound' ? 'var(--accent)' : 'var(--accent-amber)',
        }}
      >
        <Icon size={ICON_SIZE['2xs']} />
        {dir === 'inbound' ? t('rateLimitPage.inbound') : t('rateLimitPage.outbound')}
      </span>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', height: '100%' }}>
      {/* ── Triggered events ─────────────────────────────────────────────── */}
      <div className="card" style={{ display: 'flex', flexDirection: 'column', flex: '2 1 55%', minHeight: 0 }}>
        <div className="card-header">
          <div className="card-title">
            <Gauge size={ICON_SIZE['lg']} color="var(--accent)" />
            <span>{t('rateLimitPage.eventsTitle')}</span>
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginLeft: '8px' }}>
              {t('rateLimitPage.shownOf', { shown: filteredEvents.length, total: events.length })}
            </span>
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <button className="btn btn-sm btn-danger" onClick={handleClear} disabled={events.length === 0}>
              <Eraser size={ICON_SIZE['xs']} />
              <span>{t('rateLimitPage.clear')}</span>
            </button>
            <RefreshControl
              autoRefresh={autoRefresh}
              onAutoRefreshChange={setAutoRefresh}
              autoLabel={t('rateLimitPage.autoRefresh')}
              autoHint={t('rateLimitPage.autoHint')}
              refreshLabel={t('rateLimitPage.refresh')}
              onRefresh={() => { void loadData(); }}
              loading={loading}
            />
          </div>
        </div>

        {/* Filter toolbar */}
        <div style={{ display: 'flex', gap: '8px', padding: '0 14px 12px 14px', flexWrap: 'wrap', alignItems: 'center' }}>
          <SegGroup
            value={direction}
            onChange={setDirection}
            options={[
              { value: '', label: t('rateLimitPage.dirAll') },
              { value: 'inbound', label: t('rateLimitPage.inbound') },
              { value: 'outbound', label: t('rateLimitPage.outbound') },
            ]}
          />
          <Combobox
            value={kind}
            onChange={setKind}
            options={[
              { value: '', label: t('rateLimitPage.kindAll') },
              { value: 'denied', label: kindLabel('denied') },
              { value: 'grace-admitted', label: kindLabel('grace-admitted') },
              { value: 'skipped', label: kindLabel('skipped') },
              { value: 'forced', label: kindLabel('forced') },
              { value: 'shaped', label: kindLabel('shaped') },
            ]}
            style={{ fontSize: 'var(--text-sm)', padding: '5px 10px', width: '150px' }}
          />
          <div style={{ position: 'relative', flex: 1, minWidth: '180px', maxWidth: '320px' }}>
            <Search size={ICON_SIZE['sm']} style={{ position: 'absolute', left: '8px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)' }} />
            <input
              className="input"
              style={{ paddingLeft: '26px', width: '100%', fontSize: 'var(--text-sm)', padding: '5px 10px 5px 26px' }}
              placeholder={t('rateLimitPage.searchPlaceholder')}
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
          <InfoTip text={t('rateLimitPage.ledgerHint')} />
          {/* Time-range owns the right edge — the conventional slot for a
              scope filter, visually paired with the auto-refresh control. */}
          <Combobox
            value={timeRange}
            onChange={setTimeRange}
            options={[
              { value: '', label: t('rateLimitPage.timeAll') },
              { value: '5m', label: t('rateLimitPage.time5m') },
              { value: '1h', label: t('rateLimitPage.time1h') },
              { value: '24h', label: t('rateLimitPage.time24h') },
              { value: '7d', label: t('rateLimitPage.time7d') },
            ]}
            style={{ fontSize: 'var(--text-sm)', padding: '5px 10px', width: '130px', marginLeft: 'auto' }}
          />
        </div>

        {error && (
          <div style={{ padding: '0 14px 10px', color: '#ef4444', fontSize: 'var(--text-sm)' }}>{error}</div>
        )}

        <div style={{ flex: 1, overflow: 'auto' }}>
          {filteredEvents.length === 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: '8px', color: 'var(--text-dim)', fontSize: 'var(--text-md)', padding: '24px' }}>
              <Inbox size={ICON_SIZE['3xl']} />
              <span>{events.length === 0 ? t('rateLimitPage.eventsEmpty') : t('rateLimitPage.filterEmpty')}</span>
            </div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--text-md)' }}>
              <thead>
                <tr>
                  <th style={TH}>{t('rateLimitPage.colTime')}</th>
                  <th style={TH}>{t('rateLimitPage.colDirection')}</th>
                  <th style={TH}>{t('rateLimitPage.colKind')}</th>
                  <th style={TH}>{t('rateLimitPage.colSubject')}</th>
                  <th style={TH}>{t('rateLimitPage.colRule')}</th>
                  <th style={TH}>{t('rateLimitPage.colRetry')}</th>
                  <th style={TH}>{t('rateLimitPage.colDetail')}</th>
                </tr>
              </thead>
              <tbody>
                {filteredEvents.map((e) => {
                  const note = noteLabel(e.note, e.noteCode, e.noteParams);
                  return (
                    <tr key={e.id}>
                      <td style={{ ...TD, ...MONO }}>
                        {fmtTime(e.lastTs)}
                        {e.count > 1 && (
                          <span style={{ marginLeft: 6, color: 'var(--accent-amber)' }}>×{e.count}</span>
                        )}
                      </td>
                      <td style={TD}>{dirBadge(e.direction)}</td>
                      <td style={TD}>
                        <span
                          className="badge"
                          style={{
                            background: `color-mix(in srgb, ${KIND_COLORS[e.kind]} 13%, transparent)`,
                            color: KIND_COLORS[e.kind],
                            border: `1px solid color-mix(in srgb, ${KIND_COLORS[e.kind]} 40%, transparent)`,
                          }}
                        >
                          {kindLabel(e.kind)}
                        </span>
                      </td>
                      <td style={{ ...TD, ...MONO }}>{subjectLabel(e.subject)}</td>
                      <td style={{ ...TD, ...MONO }}>{e.rule}</td>
                      <td style={{ ...TD, ...MONO }}>{e.retryAfterMs > 0 ? fmtMs(e.retryAfterMs) : '—'}</td>
                      <td style={{ ...TD, whiteSpace: 'normal', color: 'var(--text-dim)' }}>
                        {[
                          e.apiKeyName ? t('rateLimitPage.fmtKey', { name: e.apiKeyName }) : null,
                          e.model ?? e.provider ?? null,
                          e.keyHashPrefix ? `#${e.keyHashPrefix}` : null,
                          note,
                        ]
                          .filter(Boolean)
                          .join(' · ') || '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* ── Live windows ─────────────────────────────────────────────────── */}
      <div className="card" style={{ display: 'flex', flexDirection: 'column', flex: '1 1 35%', minHeight: 0 }}>
        <div className="card-header">
          <div className="card-title">
            <Activity size={ICON_SIZE['lg']} color="var(--accent)" />
            <span>{t('rateLimitPage.windowsTitle')}</span>
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginLeft: '8px' }}>
              {t('rateLimitPage.shownOf', { shown: filteredWindows.length, total: windows.length })}
            </span>
            {atCapCount > 0 && (
              <span className="badge" style={{ background: '#ef444422', color: '#ef4444', marginLeft: '8px' }}>
                {t('rateLimitPage.atCap', { n: atCapCount })}
              </span>
            )}
          </div>
        </div>
        <div style={{ flex: 1, overflow: 'auto' }}>
          {filteredWindows.length === 0 ? (
            <div style={{ padding: '24px', textAlign: 'center', color: 'var(--text-dim)', fontSize: 'var(--text-md)' }}>
              {t('rateLimitPage.windowsEmpty')}
            </div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--text-md)' }}>
              <thead>
                <tr>
                  <th style={TH}>{t('rateLimitPage.colDirection')}</th>
                  <th style={TH}>{t('rateLimitPage.colSubject')}</th>
                  <th style={TH}>{t('rateLimitPage.colRule')}</th>
                  <th style={TH}>{t('rateLimitPage.colUsed')}</th>
                  <th style={{ ...TH, width: '180px' }}>{t('rateLimitPage.colFill')}</th>
                  <th style={TH}>{t('rateLimitPage.colRetry')}</th>
                  <th style={{ ...TH, width: '44px' }}></th>
                </tr>
              </thead>
              <tbody>
                {filteredWindows.map((w, i) => {
                  const inbound = w.subject.startsWith('apikey:');
                  const coolingOnly = w.rule === COOLDOWN_ONLY_RULE;
                  const ratio = coolingOnly ? 0 : (w.limit > 0 ? Math.min(1, w.used / w.limit) : 1);
                  const full = !coolingOnly && w.limit > 0 && w.used >= w.limit;
                  const hasCooldown = !!w.cooldownMs && w.cooldownMs > 0;
                  return (
                    <tr key={`${w.subject}-${w.rule}-${i}`}>
                      <td style={TD}>{dirBadge(inbound ? 'inbound' : 'outbound')}</td>
                      <td style={{ ...TD, ...MONO }}>{subjectLabel(w.subject)}</td>
                      <td style={{ ...TD, ...MONO }}>
                        {coolingOnly ? t('rateLimitPage.throttleBadge') : w.rule}
                        {hasCooldown && (
                          <span
                            title={t('rateLimitPage.upstreamThrottleCooldown', { time: fmtMs(w.cooldownMs!) })}
                            style={{
                              marginLeft: 6, fontSize: 'var(--text-2xs)', padding: '1px 6px', borderRadius: 999,
                              background: 'color-mix(in srgb, var(--accent-amber) 15%, transparent)',
                              color: 'var(--accent-amber)', fontWeight: 'var(--font-semibold)', whiteSpace: 'nowrap',
                            }}
                          >
                            {t('rateLimitPage.throttleBadge')} · {fmtMs(w.cooldownMs!)}
                          </span>
                        )}
                      </td>
                      <td style={{ ...TD, ...MONO }}>
                        {coolingOnly
                          ? '—'
                          : w.countable === 'costUsd'
                            ? `$${w.used.toFixed(4)}/$${w.limit.toFixed(2)}`
                            : `${Math.round(w.used)}/${Math.round(w.limit)}`}
                      </td>
                      <td style={TD}>
                        {coolingOnly ? (
                          <span style={{ ...MONO, color: 'var(--text-dim)' }}>—</span>
                        ) : (
                          <div style={{ height: '6px', borderRadius: '3px', background: 'var(--chip-bg)', overflow: 'hidden' }}>
                            <div
                              style={{
                                height: '100%',
                                width: `${progressPercent(Math.round(ratio * 100)) ?? 0}%`,
                                background: full ? '#ef4444' : ratio > 0.8 ? 'var(--accent-amber)' : 'var(--accent)',
                              }}
                            />
                          </div>
                        )}
                      </td>
                      <td style={{ ...TD, ...MONO, color: full || hasCooldown ? 'var(--accent-amber)' : 'var(--text-dim)' }}>
                        {hasCooldown
                          ? fmtMs(w.cooldownMs!)
                          : full && w.retryAfterMs > 0
                            ? fmtMs(w.retryAfterMs)
                            : '—'}
                      </td>
                      <td style={TD}>
                        <button
                          className="btn btn-xs btn-icon"
                          onClick={() => handleResetWindow(w)}
                          title={t('rateLimitPage.resetWindow')}
                        >
                          <RotateCcw size={ICON_SIZE['xs']} />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
};
