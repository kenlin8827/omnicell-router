import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, ScrollText } from 'lucide-react';

import { Combobox } from '../components/Combobox';
import { Dialog } from '../components/Dialog';
import { PluginFamilyNav, usePendingPluginUpdates } from '../components/PluginFamilyNav';
import { ScrollTable } from '../components/ScrollTable';
import { useToast } from '../components/ToastProvider';
import { useI18n } from '../i18n/I18nContext';
import { DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS } from '../lib/defaults';
import { FONT_MONO } from '../lib/fonts';
import { opencodeApi, type PluginViewInfo } from '../lib/api';
import { ICON_SIZE } from '../lib/icon-size';

/**
 * /plugins/activity — job-level plugin activity (check-in sweeps, etc.).
 *
 * Not request capture and not gateway.log: each package appends day JSONL under
 * `<ocrHome>/plugins/activity/<id>/`, and this page reads it through the admin
 * API. Defaults to EVERY plugin's ledger merged newest-first; pick one to focus,
 * then refresh and load older pages.
 */

const HEADER: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  margin: '0 0 12px',
  flexWrap: 'wrap',
};
const TITLE: React.CSSProperties = {
  fontSize: 'var(--text-xl)',
  fontWeight: 'var(--font-semibold)',
  lineHeight: 'var(--leading-24)',
  letterSpacing: 'var(--tracking-tight)',
  display: 'flex',
  alignItems: 'center',
  gap: 8,
};
const SUBTLE: React.CSSProperties = { fontSize: 'var(--text-sm)', color: 'var(--text-dim)' };
const CELL: React.CSSProperties = { padding: '8px 10px', verticalAlign: 'middle' };
const MONO: React.CSSProperties = { fontFamily: FONT_MONO, fontSize: 'var(--text-xs)' };

type ActivityEvent = {
  pluginId: string;
  ts: string;
  kind: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  detail?: Record<string, unknown>;
};

function levelBadge(level: ActivityEvent['level']): string {
  if (level === 'error') return 'badge badge-danger';
  if (level === 'warn') return 'badge badge-warning';
  return 'badge';
}

function pluginLabel(p: PluginViewInfo): string {
  const name = typeof p.name === 'string' ? p.name.trim() : '';
  return name && name !== p.id ? name : p.id;
}

/** Local calendar day stamp N days back — matches the day-file semantics on disk. */
function daysAgoStamp(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function PluginsActivityPage(): React.ReactElement {
  const { t } = useI18n();
  const toast = useToast();
  const [clearOpen, setClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearScope, setClearScope] = useState('');
  const [clearFrom, setClearFrom] = useState('');
  const [clearTo, setClearTo] = useState('');
  const pendingUpdates = usePendingPluginUpdates();

  const [plugins, setPlugins] = useState<PluginViewInfo[]>([]);
  const [pluginId, setPluginId] = useState('');
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [dateFrom, setDateFrom] = useState(() => daysAgoStamp(6));
  const [dateTo, setDateTo] = useState('');
  const [retentionDays, setRetentionDays] = useState(DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS);
  const [loadingPlugins, setLoadingPlugins] = useState(true);
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [unavailable, setUnavailable] = useState(false);

  const pluginOptions = useMemo(
    () => [
      { value: '', label: t('pluginActivity.allPlugins') },
      ...plugins.map((p) => {
        const label = pluginLabel(p);
        return {
          value: p.id,
          label,
          sublabel: label !== p.id ? p.id : undefined,
        };
      }),
    ],
    [plugins, t]
  );

  // Merged view: the Plugin column shows the display name, the id as its tip.
  const pluginNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of plugins) map.set(p.id, pluginLabel(p));
    return map;
  }, [plugins]);

  const loadPlugins = useCallback(async (): Promise<void> => {
    try {
      const res = await opencodeApi.listPlugins();
      const list = res.plugins ?? [];
      setPlugins(list);
    setPluginId((cur) => (cur && list.some((p) => p.id === cur) ? cur : ''));
    } catch (err) {
      toast.error(`${t('pluginActivity.loadFail')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingPlugins(false);
    }
  }, [t, toast]);

  const loadEvents = useCallback(
    async (id: string, offset: number, append: boolean): Promise<void> => {
      setLoadingEvents(true);
      setUnavailable(false);
      try {
        // id '' = the merged all-plugins ledger (null picks the bare route).
        const res = await opencodeApi.getPluginActivity(id === '' ? null : id, {
          limit: 200,
          offset,
          from: dateFrom || undefined,
          to: dateTo || undefined,
        });
        setEvents((cur) => (append ? [...cur, ...res.events] : res.events));
        setHasMore(res.hasMore);
        setRetentionDays(res.retentionDays ?? DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Old gateway binaries do not ship the activity routes yet.
        if (/\b404\b/.test(msg) || /not found/i.test(msg)) {
          setUnavailable(true);
          setEvents([]);
          setHasMore(false);
        } else {
          toast.error(`${t('pluginActivity.loadFail')}: ${msg}`);
        }
      } finally {
        setLoadingEvents(false);
      }
    },
    [t, toast, dateFrom, dateTo]
  );

  useEffect(() => {
    void loadPlugins();
  }, [loadPlugins]);

  useEffect(() => {
    void loadEvents(pluginId, 0, false);
  }, [pluginId, dateFrom, dateTo, loadEvents]);

  const openClear = useCallback((): void => {
    // Seed from the current view: the dialog starts with what the operator sees.
    setClearScope(pluginId);
    setClearFrom(dateFrom);
    setClearTo(dateTo);
    setClearOpen(true);
  }, [pluginId, dateFrom, dateTo]);

  const confirmClear = useCallback(async (): Promise<void> => {
    setClearing(true);
    try {
      const res = await opencodeApi.clearPluginActivity(clearScope === '' ? null : clearScope, {
        from: clearFrom || undefined,
        to: clearTo || undefined,
      });
      setClearOpen(false);
      if (res.cleared.length === 0) toast.info(t('pluginActivity.clearNothing'));
      else toast.success(t('pluginActivity.clearDone', { n: String(res.cleared.length) }));
      await loadEvents(pluginId, 0, false);
    } catch (err) {
      toast.error(`${t('pluginActivity.clearFail')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setClearing(false);
    }
  }, [clearScope, clearFrom, clearTo, t, toast, loadEvents, pluginId]);

  return (
    <>
      <PluginFamilyNav pendingUpdates={pendingUpdates} />
      <div style={HEADER}>
        <div>
          <div style={TITLE}>
            <ScrollText size={ICON_SIZE['md']} aria-hidden />
            {t('pluginActivity.title')}
          </div>
          <div style={{ ...SUBTLE, marginTop: 4 }}>{t('pluginActivity.desc', { days: String(retentionDays) })}</div>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ minWidth: 220 }}>
            <Combobox
              value={pluginId}
              onChange={setPluginId}
              options={pluginOptions}
              placeholder={t('pluginActivity.pickPlugin')}
            />
          </div>
          <input
            type="date"
            className="input"
            style={{ width: 150 }}
            value={dateFrom}
            aria-label={t('pluginActivity.filterFrom')}
            onChange={(e) => setDateFrom(e.target.value)}
          />
          <span style={SUBTLE}>–</span>
          <input
            type="date"
            className="input"
            style={{ width: 150 }}
            value={dateTo}
            aria-label={t('pluginActivity.filterTo')}
            onChange={(e) => setDateTo(e.target.value)}
          />
          {(dateFrom || dateTo) && (
            <button
              className="btn"
              onClick={() => {
                setDateFrom('');
                setDateTo('');
              }}
            >
              {t('pluginActivity.filterClear')}
            </button>
          )}
          <button
            className="btn"
            onClick={() => void loadEvents(pluginId, 0, false)}
            disabled={loadingEvents}
          >
            <RefreshCw
              size={ICON_SIZE['sm']}
              aria-hidden
              style={loadingEvents ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined}
            />
            {loadingEvents ? t('pluginActivity.refreshing') : t('pluginActivity.refresh')}
          </button>
          <button className="btn" onClick={openClear} disabled={loadingEvents}>
            {t('pluginActivity.clearLog')}
          </button>
        </div>
      </div>

      {unavailable ? (
        <div className="card" style={{ padding: 16, ...SUBTLE }}>
          {t('pluginActivity.unavailable')}
        </div>
      ) : loadingPlugins ? (
        <div style={SUBTLE}>{t('pluginActivity.loading')}</div>
      ) : plugins.length === 0 ? (
        <div style={SUBTLE}>{t('pluginActivity.noPlugins')}</div>
      ) : (
        <>
        <ScrollTable
          columns={[
            ...(pluginId === '' ? [{ key: 'plugin', label: t('pluginActivity.colPlugin'), width: 170 }] : []),
            { key: 'time', label: t('pluginActivity.colTime'), width: 180 },
            { key: 'level', label: t('pluginActivity.colLevel'), width: 90 },
            { key: 'kind', label: t('pluginActivity.colKind'), width: 160 },
            { key: 'message', label: t('pluginActivity.colMessage') },
          ]}
          minWidth={pluginId === '' ? 890 : 720}
          empty={loadingEvents ? t('pluginActivity.loading') : t('pluginActivity.empty')}
        >
          {events.map((ev, i) => (
            <tr key={`${ev.pluginId}-${ev.ts}-${ev.kind}-${i}`}>
              {pluginId === '' && (
                <td style={CELL} title={ev.pluginId}>
                  {pluginNameById.get(ev.pluginId) ?? ev.pluginId}
                </td>
              )}
              <td style={{ ...CELL, ...MONO, whiteSpace: 'nowrap' }}>
                {ev.ts ? new Date(ev.ts).toLocaleString() : '—'}
              </td>
              <td style={CELL}>
                <span className={levelBadge(ev.level)}>{t(`pluginActivity.level.${ev.level}`)}</span>
              </td>
              <td style={{ ...CELL, ...MONO }}>{ev.kind}</td>
              <td style={CELL} title={ev.message}>
                {ev.message}
              </td>
            </tr>
          ))}
        </ScrollTable>
        {hasMore && !loadingEvents && (
          <div style={{ marginTop: 12 }}>
            <button className="btn" onClick={() => void loadEvents(pluginId, events.length, true)}>
              {t('pluginActivity.loadOlder')}
            </button>
          </div>
        )}
        </>
      )}
      {clearOpen && (
        <Dialog
          title={t('pluginActivity.clearTitle')}
          subtitle={t('pluginActivity.clearWarn')}
          onClose={() => setClearOpen(false)}
          closeLabel={t('common.cancel')}
          width={480}
          footerRight={
            <>
              <button className="btn" onClick={() => setClearOpen(false)}>
                {t('common.cancel')}
              </button>
              <button className="btn btn-danger" onClick={() => void confirmClear()} disabled={clearing}>
                {t('pluginActivity.clearLog')}
              </button>
            </>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={SUBTLE}>{t('pluginActivity.clearScope')}</span>
              <Combobox value={clearScope} onChange={setClearScope} options={pluginOptions} />
            </label>
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <span style={SUBTLE}>{t('pluginActivity.filterFrom')}</span>
                <input
                  type="date"
                  className="input"
                  style={{ width: 170 }}
                  value={clearFrom}
                  onChange={(e) => setClearFrom(e.target.value)}
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <span style={SUBTLE}>{t('pluginActivity.filterTo')}</span>
                <input
                  type="date"
                  className="input"
                  style={{ width: 170 }}
                  value={clearTo}
                  onChange={(e) => setClearTo(e.target.value)}
                />
              </label>
            </div>
            <div style={SUBTLE}>{t('pluginActivity.clearRangeHint')}</div>
          </div>
        </Dialog>
      )}
    </>
  );
}
