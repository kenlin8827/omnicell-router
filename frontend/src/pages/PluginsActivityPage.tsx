import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, ScrollText } from 'lucide-react';

import { Combobox } from '../components/Combobox';
import { PluginFamilyNav, usePendingPluginUpdates } from '../components/PluginFamilyNav';
import { ScrollTable } from '../components/ScrollTable';
import { useToast } from '../components/ToastProvider';
import { useI18n } from '../i18n/I18nContext';
import { DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS } from '../lib/defaults';
import { FONT_MONO } from '../lib/fonts';
import { opencodeApi, type PluginViewInfo } from '../lib/api';

/**
 * /plugins/activity — job-level plugin activity (check-in sweeps, etc.).
 *
 * Not request capture and not gateway.log: each package appends day JSONL under
 * `<ocrHome>/plugins/activity/<id>/`, and this page reads it through the admin
 * API. Pick a plugin, refresh, skim newest first.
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
  fontWeight: 'var(--font-bold)',
  display: 'flex',
  alignItems: 'center',
  gap: 8,
};
const SUBTLE: React.CSSProperties = { fontSize: 'var(--text-sm)', color: 'var(--text-dim)' };
const CELL: React.CSSProperties = { padding: '8px 10px', verticalAlign: 'middle' };
const MONO: React.CSSProperties = { fontFamily: FONT_MONO, fontSize: 'var(--text-xs)' };

type ActivityEvent = {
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

export function PluginsActivityPage(): React.ReactElement {
  const { t } = useI18n();
  const toast = useToast();
  const pendingUpdates = usePendingPluginUpdates();

  const [plugins, setPlugins] = useState<PluginViewInfo[]>([]);
  const [pluginId, setPluginId] = useState('');
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [retentionDays, setRetentionDays] = useState(DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS);
  const [loadingPlugins, setLoadingPlugins] = useState(true);
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [unavailable, setUnavailable] = useState(false);

  const pluginOptions = useMemo(
    () =>
      plugins.map((p) => {
        const label = pluginLabel(p);
        return {
          value: p.id,
          label,
          sublabel: label !== p.id ? p.id : undefined,
        };
      }),
    [plugins]
  );

  const loadPlugins = useCallback(async (): Promise<void> => {
    try {
      const res = await opencodeApi.listPlugins();
      const list = res.plugins ?? [];
      setPlugins(list);
      setPluginId((cur) => {
        if (cur && list.some((p) => p.id === cur)) return cur;
        return list[0]?.id ?? '';
      });
    } catch (err) {
      toast.error(`${t('pluginActivity.loadFail')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingPlugins(false);
    }
  }, [t, toast]);

  const loadEvents = useCallback(
    async (id: string): Promise<void> => {
      if (!id) {
        setEvents([]);
        return;
      }
      setLoadingEvents(true);
      setUnavailable(false);
      try {
        const res = await opencodeApi.getPluginActivity(id, { limit: 200 });
        setEvents(res.events ?? []);
        setRetentionDays(res.retentionDays ?? DEFAULT_PLUGIN_ACTIVITY_RETENTION_DAYS);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Old gateway binaries do not ship the activity route yet.
        if (/\b404\b/.test(msg) || /not found/i.test(msg)) {
          setUnavailable(true);
          setEvents([]);
        } else {
          toast.error(`${t('pluginActivity.loadFail')}: ${msg}`);
        }
      } finally {
        setLoadingEvents(false);
      }
    },
    [t, toast]
  );

  useEffect(() => {
    void loadPlugins();
  }, [loadPlugins]);

  useEffect(() => {
    if (pluginId) void loadEvents(pluginId);
  }, [pluginId, loadEvents]);

  return (
    <>
      <PluginFamilyNav pendingUpdates={pendingUpdates} />
      <div style={HEADER}>
        <div>
          <div style={TITLE}>
            <ScrollText size={16} aria-hidden />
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
          <button
            className="btn"
            onClick={() => void loadEvents(pluginId)}
            disabled={!pluginId || loadingEvents}
          >
            <RefreshCw
              size={13}
              aria-hidden
              style={loadingEvents ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined}
            />
            {loadingEvents ? t('pluginActivity.refreshing') : t('pluginActivity.refresh')}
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
        <ScrollTable
          columns={[
            { key: 'time', label: t('pluginActivity.colTime'), width: 180 },
            { key: 'level', label: t('pluginActivity.colLevel'), width: 90 },
            { key: 'kind', label: t('pluginActivity.colKind'), width: 160 },
            { key: 'message', label: t('pluginActivity.colMessage') },
          ]}
          minWidth={720}
          empty={loadingEvents ? t('pluginActivity.loading') : t('pluginActivity.empty')}
        >
          {events.map((ev, i) => (
            <tr key={`${ev.ts}-${ev.kind}-${i}`}>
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
      )}
    </>
  );
}
