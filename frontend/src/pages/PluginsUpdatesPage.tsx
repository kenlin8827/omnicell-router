import React, { useCallback, useState } from 'react';
import {
  ArrowUpCircle,
  BadgeCheck,
  CircleHelp,
  Download,
  ArrowLeft,
  Github,
  RefreshCw,
  ScrollText,
  TriangleAlert,
} from 'lucide-react';
import { Link } from 'react-router-dom';

import {
  opencodeApi,
  type PluginUpdateInfo,
} from '../lib/api';
import { openExternal } from '../lib/openExternal';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { ScrollTable } from '../components/ScrollTable';
import { PluginFamilyNav } from '../components/PluginFamilyNav';
import { PluginChangelogDrawer } from '../components/PluginChangelogDrawer';
import { FONT_MONO } from '../lib/fonts';
import { useSwr, primeSwr } from '../lib/swr-store';
import { ICON_SIZE } from '../lib/icon-size';

/**
 * /plugins/updates — the plugin VERSION MONITOR (ADR-0037 §7).
 *
 * The market page answers "what can I install"; this page answers "what did I
 * install, and has its repository moved?". Both read the same registry and the
 * same cache, so the two pages can never disagree about which version is
 * current.
 *
 * Three lists, because three different operator facts:
 *  - `updates`    — an installed plugin's repository has a NEWER version;
 *  - `upToDate`   — monitored and current;
 *  - `unmonitored`— no registry entry describes it (hand-installed `.zip`, or a
 *    repository whose manifest could not be read), so nothing can be promised.
 */

const HEADER: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  margin: '0 0 4px',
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

/** `1.2.0` → `v1.2.0` reads as a version, not a float. */
const v = (version: string): string => (version.startsWith('v') ? version : `v${version}`);

export function PluginsUpdatesPage(): React.ReactElement {
  const { t, lang } = useI18n();
  const toast = useToast();
  // Same shared store as the market page: an update check is the most expensive
  // read in this family (it compares every installed plugin against its
  // repository), so re-entering this page must not pay for it again.
  const updateFeed = useSwr('plugin-updates', (signal) => opencodeApi.getPluginUpdates({ signal }), {
    /**
     * ZERO. `checkPluginUpdates` is a COMPARISON over the market snapshot, and
     * that snapshot is the cached one — so a quiet re-read costs one local round
     * trip, not a GitHub sweep. A front-end window would only delay the moment a
     * just-finished upgrade disappears from this list, and that is the single
     * thing this page exists to report.
     */
    staleTime: 0,
    revalidateOnFocus: 'throttled',
  });
  const snapshot = updateFeed.data ?? null;
  const loading = updateFeed.loading && snapshot === null;
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [runningAll, setRunningAll] = useState(false);
  /** The update whose repository manifest declared a release history. */
  const [changelogTarget, setChangelogTarget] = useState<PluginUpdateInfo | null>(null);

  const load = useCallback(
    async (refresh = false): Promise<void> => {
      // `refresh` FORCES the backend to re-read every repository; the quiet path
      // is the store's own revalidation (which still honours its staleTime).
      if (refresh) setChecking(true);
      try {
        if (refresh) primeSwr('plugin-updates', await opencodeApi.getPluginUpdates({ refresh: true }));
        else await updateFeed.refresh();
      } catch (err) {
        toast.error(`${t('pluginUpdates.loadFail')}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setChecking(false);
      }
    },
    // `updates.refresh` is stable per key; `t`/`toast` cover the error path.
    [t, toast, updateFeed.refresh] // eslint-disable-line react-hooks/exhaustive-deps
  );

  const upgradeOne = async (update: PluginUpdateInfo): Promise<void> => {
    setBusy(update.id);
    try {
      const res = await opencodeApi.upgradePlugin(update.id, update.ref ? { ref: update.ref } : {});
      if (res.incompatible) {
        toast.warning(t('pluginPage.installParked', { name: res.id, reason: res.error ?? '' }));
      } else {
        toast.success(t('pluginUpdates.upgradedOne', { name: update.name, version: res.version ?? update.availableVersion }));
      }
      // The interface VERSION of the upgrade does not move the repository, so a
      // quiet re-read recomputes the comparison from the cached rows. Forcing
      // `refresh: true` here re-ran a full GitHub sweep to learn one local fact.
      await updateFeed.refresh();
    } catch (err) {
      toast.error(`${t('pluginUpdates.upgradeFail')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const upgradeAll = async (): Promise<void> => {
    setRunningAll(true);
    try {
      const res = await opencodeApi.upgradeAllPlugins();
      const failed = res.results.filter((row) => !row.ok);
      if (failed.length === 0) {
        toast.success(t('pluginUpdates.upgradedAll', { n: res.results.length }));
      } else {
        // Partial success is reported honestly: which ones landed, and which did not.
        toast.warning(
          t('pluginUpdates.upgradedSome', {
            ok: String(res.results.length - failed.length),
            total: String(res.results.length),
            failed: failed.map((row) => `${row.id}: ${row.error ?? ''}`).join('; '),
          })
        );
      }
      // Same reasoning as `upgradeOne`: the installed set moved, the repository
      // did not. The comparison recomputes from cached rows.
      await updateFeed.refresh();
    } catch (err) {
      toast.error(`${t('pluginUpdates.upgradeFail')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRunningAll(false);
    }
  };

  const updates = snapshot?.updates ?? [];
  const upToDate = snapshot?.upToDate ?? [];
  const unmonitored = snapshot?.unmonitored ?? [];

  return (
    <>
      <PluginFamilyNav pendingUpdates={updates.length} />
      <div style={HEADER}>
        <div style={TITLE}>
          <ArrowUpCircle size={ICON_SIZE['md']} aria-hidden />
          {t('pluginUpdates.title')}
          {updates.length > 0 ? <span className="badge badge-info">{updates.length}</span> : null}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={() => void load(true)} disabled={checking || runningAll}>
            <RefreshCw
              size={ICON_SIZE['sm']}
              aria-hidden
              style={checking ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined}
            />
            {checking ? t('pluginUpdates.checking') : t('pluginUpdates.check')}
          </button>
          <button
            className="btn btn-primary"
            onClick={() => void upgradeAll()}
            disabled={runningAll || updates.length === 0}
            title={updates.length === 0 ? t('pluginUpdates.nothingToUpgrade') : undefined}
          >
            <Download size={ICON_SIZE['sm']} aria-hidden style={runningAll ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
            {runningAll ? t('pluginUpdates.upgradingAll') : t('pluginUpdates.upgradeAll', { n: updates.length })}
          </button>
          <Link className="btn" to="/plugins/market">
            <ArrowLeft size={ICON_SIZE['sm']} aria-hidden />
            {t('pluginUpdates.toMarket')}
          </Link>
        </div>
      </div>
      <p style={{ margin: '0 0 12px', ...SUBTLE }}>{t('pluginUpdates.desc')}</p>
      {/* A TRANSPORT failure, distinct from a structured backend `problem`: the
          background revalidation failed, so say so instead of showing an empty
          page with no explanation. */}
      {updateFeed.error && !snapshot ? (
        <div className="sub-card" style={{ marginBottom: 14, borderColor: 'color-mix(in srgb, var(--accent-rose) 45%, transparent)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 'var(--font-semibold)'}}>
            <TriangleAlert size={ICON_SIZE['sm']} aria-hidden />
            {t('pluginUpdates.loadFail')}
          </div>
          <div style={{ ...MONO, marginTop: 6, color: 'var(--text-dim)' }}>{updateFeed.error.message}</div>
          <div style={{ marginTop: 10 }}>
            <button className="btn btn-sm" onClick={() => void load(true)} disabled={checking}>
              <RefreshCw size={ICON_SIZE['xs']} aria-hidden style={checking ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
              {t('pluginUpdates.check')}
            </button>
          </div>
        </div>
      ) : null}
      {snapshot?.problem ? (
        <div className="sub-card" style={{ marginBottom: 14, borderColor: 'color-mix(in srgb, var(--accent-amber) 45%, transparent)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 'var(--font-semibold)'}}>
            <TriangleAlert size={ICON_SIZE['sm']} aria-hidden />
            {t(`pluginMarket.problem.${snapshot.problem.code}.title`)}
          </div>
          <div style={{ ...MONO, marginTop: 6, color: 'var(--text-dim)' }}>{snapshot.problem.message}</div>
        </div>
      ) : null}
      {snapshot?.stale ? <p style={{ margin: '0 0 12px', ...SUBTLE }}>{t('pluginMarket.stale')}</p> : null}

      {loading ? (
        <p style={SUBTLE}>{t('common.loading')}</p>
      ) : (
        <>
          <h3 style={{ fontSize: 'var(--text-md)', margin: '0 0 8px' }}>{t('pluginUpdates.sectionAvailable')}</h3>
          {updates.length === 0 ? (
            <p style={{ margin: '0 0 18px', ...SUBTLE }}>{t('pluginUpdates.noUpdates')}</p>
          ) : (
            <ScrollTable
              columns={[
                { key: 'name', label: t('pluginPage.colName') },
                { key: 'installed', label: t('pluginUpdates.colInstalled'), width: 120 },
                { key: 'available', label: t('pluginUpdates.colAvailable'), width: 120 },
                { key: 'source', label: t('pluginUpdates.colSource'), width: 220 },
                { key: 'actions', label: t('pluginPage.colActions'), align: 'center', width: 320 },
              ]}
              minWidth={980}
              empty={t('pluginUpdates.noUpdates')}
            >
              {updates.map((update) => (
                <tr key={update.id}>
                  <td style={CELL}>
                    <div style={{ fontWeight: 'var(--font-semibold)'}}>{update.name}</div>
                    <div style={{ ...MONO, color: 'var(--text-dim)' }}>{update.id}</div>
                  </td>
                  <td style={{ ...CELL, ...MONO, color: 'var(--text-dim)' }}>{v(update.installedVersion)}</td>
                  <td style={{ ...CELL, ...MONO, color: 'var(--accent)' }}>{v(update.availableVersion)}</td>
                  <td style={CELL}>
                    <span style={{ ...MONO, color: 'var(--text-dim)' }}>{update.repo}</span>
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                      {t(`pluginMarket.method.${update.method}`)}
                      {update.ref ? ` · ${update.ref}` : ''}
                    </div>
                  </td>
                  <td style={CELL}>
                    <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
                      <button
                        className="btn btn-sm btn-primary"
                        onClick={() => void upgradeOne(update)}
                        disabled={busy === update.id || runningAll || (update.method === 'code' && update.buildReady === false)}
                        title={update.method === 'code' && update.buildReady === false ? t('pluginMarket.buildToolsMissing') : undefined}
                      >
                        <ArrowUpCircle size={ICON_SIZE['xs']} aria-hidden />
                        {busy === update.id ? t('pluginPage.installing') : t('pluginUpdates.upgrade')}
                      </button>
                      {/* What the upgrade lands, read from the remote manifest
                          already carried by `update.row`. */}
                      {update.row.changelog?.length ? (
                        <button
                          className="btn btn-sm"
                          onClick={() => setChangelogTarget(update)}
                          title={t('pluginPage.changelog')}
                        >
                          <ScrollText size={ICON_SIZE['xs']} aria-hidden />
                          {t('pluginPage.changelog')}
                        </button>
                      ) : null}
                      <button className="btn btn-sm" onClick={() => openExternal(`https://github.com/${update.repo}`)}>
                        <Github size={ICON_SIZE['xs']} aria-hidden />
                        {t('pluginMarket.source')}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </ScrollTable>
          )}

          <h3 style={{ fontSize: 'var(--text-md)', margin: '20px 0 8px' }}>{t('pluginUpdates.sectionCurrent')}</h3>
          {upToDate.length === 0 ? (
            <p style={{ margin: '0 0 18px', ...SUBTLE }}>{t('pluginUpdates.noneCurrent')}</p>
          ) : (
            <div className="chip-row" style={{ rowGap: 6, marginBottom: 18 }}>
              {upToDate.map((row) => (
                <span key={row.id} className="chip" aria-pressed={false} title={row.repo ? `${row.repo} · ${row.version}` : row.version} style={{ cursor: 'default' }}>
                  <BadgeCheck size={ICON_SIZE['xs']} aria-hidden />
                  {` ${row.name} ${v(row.version)}`}
                </span>
              ))}
            </div>
          )}

          {unmonitored.length > 0 ? (
            <>
              <h3 style={{ fontSize: 'var(--text-md)', margin: '0 0 8px', display: 'flex', alignItems: 'center', gap: 6 }}>
                <CircleHelp size={ICON_SIZE['sm']} aria-hidden />
                {t('pluginUpdates.sectionUnmonitored')}
              </h3>
              <p style={{ margin: '0 0 8px', ...SUBTLE }}>{t('pluginUpdates.unmonitoredDesc')}</p>
              <div className="chip-row" style={{ rowGap: 6 }}>
                {unmonitored.map((row) => (
                  <span key={row.id} className="chip" aria-pressed={false} title={row.id} style={{ cursor: 'default' }}>
                    {`${row.name} ${v(row.version)}`}
                  </span>
                ))}
              </div>
            </>
          ) : null}
          {snapshot?.checkedAt ? (
            <p style={{ margin: '16px 0 0', ...SUBTLE, ...MONO }}>
              {t('pluginUpdates.checkedAt', { time: new Date(snapshot.checkedAt).toLocaleTimeString(lang) })}
            </p>
          ) : null}
        </>
      )}
      {changelogTarget ? (
        <PluginChangelogDrawer
          name={changelogTarget.name}
          version={changelogTarget.availableVersion}
          changelog={changelogTarget.row.changelog ?? []}
          currentVersion={changelogTarget.installedVersion}
          onClose={() => setChangelogTarget(null)}
        />
      ) : null}
    </>
  );
}
