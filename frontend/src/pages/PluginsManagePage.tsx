import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Download, RefreshCw, Puzzle, ScrollText, Trash2, Upload, Power, PowerOff, Settings2, Check, X } from 'lucide-react';
import { ScrollTable } from '../components/ScrollTable';
import { ProviderLogo } from '../components/ProviderLogo';
import { Combobox } from '../components/Combobox';
import { Drawer } from '../components/Drawer';
import { Prose } from '../components/Prose';
import { PluginConfigDrawer } from '../components/PluginConfigDrawer';
import { PluginFamilyNav, usePendingPluginUpdates } from '../components/PluginFamilyNav';
import { opencodeApi, type PluginAxisApiWindow, type PluginViewInfo } from '../lib/api';
import { isDesktopShell } from '../lib/download';
import { startDownload } from '../lib/download-manager';
import { useI18n } from '../i18n/I18nContext';
import { pickLocaleText } from '../lib/plugin-config';
import { pluginWarningText } from '../lib/warnings';
import { useToast } from '../components/ToastProvider';
import { useConfirmChoice } from '../components/ConfirmProvider';
import { FONT_MONO } from '../lib/fonts';
import { ICON_SIZE } from '../lib/icon-size';

/**
 * /plugins — OCR plugin management. Plugins are USER-INSTALLED packages
 * (`.zip` in <ocrHome>/plugins, or the untracked dev tree) of either type
 * ('model-service' outbound executors or 'client-gateway' inbound SNI-host
 * gateways, ADR-0017); this page lists what is installed, which type and
 * wires it serves, and whether it loaded. Disable/enable toggles a plugin
 * without deleting anything (works for dev-tree plugins too); uninstall
 * removes the package, its settings and every provider def it registered
 * (credentials survive — they are operator state, not plugin state); Download
 * exports an installable package (a dev-tree plugin is zipped on the fly by
 * the backend).
 * Reload re-scans and rebuilds the routing pool so changes apply without a
 * restart.
 * Settings opens the operator-facing config drawer (`PluginConfigDrawer`, shared
 * with the Cursor client card so the editor exists once): the backend reports
 * the plugin's flat schema plus its current values (defaults merged), the drawer
 * renders one control per field and PUTs the full values object back.
 */

const HEADER: React.CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, margin: '0 0 4px', flexWrap: 'wrap' };

const TITLE: React.CSSProperties = { fontSize: 'var(--text-xl)', fontWeight: 'var(--font-semibold)', lineHeight: 'var(--leading-24)', letterSpacing: 'var(--tracking-tight)', display: 'flex', alignItems: 'center', gap: 8 };
const CELL: React.CSSProperties = { padding: '7px 10px', verticalAlign: 'middle' };
/** A dormant package keeps its mark but says so: same treatment the provider
 *  cards give a disabled row, so a disabled plugin never reads as live. */
const LOGO_DORMANT: React.CSSProperties = { filter: 'grayscale(1)', opacity: 0.55 };
/** Description cell: three lines, then ellipsis (full text on hover). Unclamped,
 *  one long manifest turns its row into a scroll of its own. */
const DETAIL_CLAMP: React.CSSProperties = {
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
  marginTop: 2,
  fontSize: 'var(--text-xs)',
  fontWeight: 'var(--font-regular)',
  color: 'var(--text-dim)',
  lineHeight: 'var(--leading-normal)',
};
/** Manifest plugin types (ADR-0017 / ADR-0028) accepted by the `?type=`
 *  deep link. An unknown value is ignored instead of hiding every row. */
const PLUGIN_TYPE_VALUES = new Set(['model-service', 'client-gateway', 'client-adapter', 'local-engine']);

export function PluginsManagePage(): React.ReactElement {
  const { t, lang } = useI18n();
  const toast = useToast();
  /** Uninstall asks ONE extra question in the same dialog (keep the settings or
   *  not), so it needs the answer the plain `useConfirm` drops on purpose. */
  const confirmChoice = useConfirmChoice();
  const [plugins, setPlugins] = useState<PluginViewInfo[]>([]);
  const [supportedApi, setSupportedApi] = useState<Record<string, PluginAxisApiWindow>>({});
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [reloading, setReloading] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [statusFilter, setStatusFilter] = useState('');
  /** A page-wide probe is in flight (the header's single re-check), and which
   *  package's answer is expanded. Environment preflight is a machine-side axis
   *  (ADR-0042): it never runs on a page READ, but it does run by itself when
   *  the page mounts — a badge the operator has to summon one row at a time is
   *  a badge they will not see. */
  const [envChecking, setEnvChecking] = useState(false);
  const [envOpen, setEnvOpen] = useState<Record<string, boolean>>({});
  const fileInput = useRef<HTMLInputElement>(null);
  /** The family strip's pending count — read once, silent on failure. */
  const pendingUpdates = usePendingPluginUpdates();

  /** Settings drawer target. Non-null mounts the shared drawer, which loads the
   *  plugin's schema/values itself. */
  const [configTarget, setConfigTarget] = useState<PluginViewInfo | null>(null);
  /** Changelog drawer target: the manifest's declared release history. */
  const [changelogTarget, setChangelogTarget] = useState<PluginViewInfo | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await opencodeApi.listPlugins();
      setPlugins(res.plugins ?? []);
      if (res.supportedApi) setSupportedApi(res.supportedApi);
    } finally {
      setLoading(false);
    }
  }, []);

  /** One retry is enough for a stale-while-revalidate answer: the second read
   *  normally finds the refreshed entry, and looping on it would hammer a
   *  backend that keeps answering stale. */
  const staleRetry = useRef(false);
  /** Latest translator, read through a ref. `useI18n().t` is a NEW function on
   *  every render, so having it in `runEnvironment`'s dependency list would give
   *  that callback a new identity each render — and the effect that runs the
   *  probe depends on the callback, so the probe would re-fire on every state
   *  update, forever. The ref keeps the callback stable and still localized. */
  const tr = useRef(t);
  tr.current = t;

  /**
   * Probe every loaded package's `environment()` and fold the answers into the
   * rows (ADR-0042).
   *
   * Runs by ITSELF: on mount, and again whenever the package set changes
   * (install / uninstall / reload / enable-toggle). A preflight the operator has
   * to summon one row at a time reports nothing — the badge exists to be seen,
   * not to be requested. `fresh` is only the explicit re-check on an expanded
   * panel: the automatic passes honor the TTL cache, which is what keeps a page
   * open cheap once every package has an answer.
   *
   * Failure is silent unless the operator asked (`fresh`) — the plugins list
   * must still render when the probe route is unavailable (an older backend, a
   * dropped child process), and inventing a console-side verdict for it would be
   * the second judgment ADR-0042 forbids.
   */
  const runEnvironment = useCallback(
    async (fresh: boolean): Promise<void> => {
      // The spinner belongs to the button the operator pressed. An automatic
      // pass has nothing on screen waiting for it (the panel is usually
      // collapsed), and flashing a control the operator did not click reads as
      // a glitch.
      if (fresh) setEnvChecking(true);
      try {
        const res = await opencodeApi.pluginEnvironment({ fresh });
        const env = res.environment ?? {};
        setPlugins((prev) =>
          prev.map((p) => (Object.prototype.hasOwnProperty.call(env, p.id) ? { ...p, environment: env[p.id] } : p))
        );
        // A stale answer means the backend started a background refresh while
        // it answered. Pick the refreshed value up once so the "(cached)" mark
        // clears without anyone pressing anything. The latch resets on the next
        // non-stale answer, so a later stale read retries too.
        const stale = Object.values(env).some((state) => state.stale);
        if (!fresh && stale && !staleRetry.current) {
          staleRetry.current = true;
          window.setTimeout(() => void runEnvironment(false), 1500);
        } else if (!stale) {
          staleRetry.current = false;
        }
      } catch (err) {
        if (fresh) toast.error(`${tr.current('pluginPage.envTitle')}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (fresh) setEnvChecking(false);
      }
    },
    [toast]
  );

  useEffect(() => {
    void load();
  }, [load]);

  /** Re-probe whenever the loaded SET changes — install, uninstall, reload and
   *  the enable/disable switch all funnel through `plugins`, so one dependency
   *  covers every path instead of a call at each mutation site (and a forgotten
   *  call site would leave a new row badge-less). Cached answers answer
   *  instantly; only a package with no answer yet spawns anything. */
  const loadedKey = useMemo(
    () =>
      plugins
        .filter((p) => p.loaded)
        .map((p) => p.id)
        .sort()
        .join(','),
    [plugins]
  );
  useEffect(() => {
    if (loadedKey === '') return;
    void runEnvironment(false);
  }, [loadedKey, runEnvironment]);

  /** Dismiss one advisory (or re-trigger the package's whole list with `codes: []`).
   *  SOFT by contract: the acknowledgement touches the badge only — the package
   *  stays loaded and usable, which is why this is not the disable switch. The
   *  answer carries the refreshed environment, so the row updates without a
   *  second probe. */
  const setAck = useCallback(
    async (id: string, codes: string[], rearm: boolean): Promise<void> => {
      try {
        await opencodeApi.acknowledgePluginEnvironment(id, codes);
        // Re-read the row's answer so the acknowledged flags and the badge agree
        // with the ledger the backend just wrote (no probe: cached answer only).
        const res = await opencodeApi.pluginEnvironment({ id });
        const env = res.environment?.[id];
        if (env) setPlugins((prev) => prev.map((p) => (p.id === id ? { ...p, environment: env } : p)));
        else if (rearm) await runEnvironment(false);
      } catch (err) {
        toast.error(`${t('pluginPage.envTitle')}: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [runEnvironment, t, toast]
  );

  const uninstall = async (id: string): Promise<void> => {
    // Uninstall is destructive BEYOND the package: it removes every artifact the
    // plugin wrote (state, sidecars, traffic feeds, launchers) and every provider
    // def it registered — including models that were auto-pulled. The plugin's
    // SETTINGS are kept by default (that is what makes a reinstall land on the
    // operator's values instead of the manifest defaults), so removing them is a
    // separate, explicit choice in the SAME dialog.
    const choice = await confirmChoice({
      title: t('pluginPage.uninstallConfirm').replace('{name}', id),
      description: t('pluginPage.uninstallConfirmDetail'),
      danger: true,
      confirmLabel: t('pluginPage.uninstall'),
      checkbox: { label: t('pluginPage.uninstallPurgeConfig'), defaultChecked: false },
    });
    if (!choice.confirmed) return;
    try {
      const res = await opencodeApi.uninstallPlugin(id, { purgeConfig: choice.checked });
      setPlugins(res.plugins ?? []);
      toast.success(t('pluginPage.uninstallOk').replace('{name}', id));
    } catch (err) {
      toast.error(`${t('pluginPage.uninstallFail')}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const toggle = async (p: PluginViewInfo): Promise<void> => {
    try {
      const res = await opencodeApi.setPluginDisabled(p.id, !p.disabled);
      setPlugins(res.plugins ?? []);
      toast.success(t(p.disabled ? 'pluginPage.enableOk' : 'pluginPage.disableOk').replace('{name}', p.id));
    } catch (err) {
      toast.error(`${t(p.disabled ? 'pluginPage.enableFail' : 'pluginPage.disableFail')}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  /** One picker, N packages: the install endpoint takes a single .zip body
   *  (per-package rollback included), so a batch is N sequential uploads. A
   *  failed package must not swallow the rest — collect its reason and keep
   *  going, then report the failures in one toast. Parked packages are reported
   *  separately: nothing failed, but nothing runs either. */
  const install = async (files: File[]): Promise<void> => {
    setInstalling(true);
    const failures: string[] = [];
    const parked: string[] = [];
    try {
      for (const file of files) {
        try {
          const res = await opencodeApi.installPlugin(await file.arrayBuffer());
          setPlugins(res.plugins ?? []);
          // An engine-incompatible package answers 200 and lands as a DISABLED
          // row, so the green toast must be gated on the flag — a green
          // "installed" over a dead row is the one reading an operator must not
          // be left with.
          if (res.incompatible) {
            // PARKED, not refused (ADR-0036 §5): the bytes landed and the row
            // is listed as disabled. Honest wording, not an error: re-uploading
            // moves nothing, and the row adopts the package by itself once the
            // side the sentence names is updated.
            parked.push(`${file.name}: ${t('pluginPage.installParked', { name: res.id, reason: res.error ?? '' })}`);
          } else {
            toast.success(t('pluginPage.installOk').replace('{name}', res.id));
          }
        } catch (err) {
          // A 4xx here means NOTHING landed (engine refusal of a swap that
          // would displace a working install, a bad zip, an ownership clash),
          // but the row list may ride the error when the loader reported one.
          const rows = (err as { plugins?: PluginViewInfo[] }).plugins;
          if (rows) setPlugins(rows);
          failures.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      setInstalling(false);
      if (fileInput.current) fileInput.current.value = '';
    }
    if (failures.length > 0) {
      toast.error(`${t('pluginPage.installFail')}: ${failures.join('; ')}`);
    }
    if (parked.length > 0) {
      toast.warning(parked.join('; '));
    }
  };

  const download = async (id: string): Promise<void> => {
    const result = await startDownload({
      url: opencodeApi.pluginPackageUrl(id),
      name: `${id}.zip`,
      fallbackName: `${id}.zip`,
    });
    if (result.ok) {
      // The desktop panel already shows progress/status/path; only the
      // browser console (which has its own download UI) needs a toast.
      if (!isDesktopShell()) toast.success(t('pluginPage.downloadOk'));
    } else if (!result.canceled) {
      toast.error(`${t('pluginPage.downloadFail')}: ${result.error ?? ''}`);
    }
  };

  const reload = async (): Promise<void> => {
    setReloading(true);
    try {
      const res = await opencodeApi.reloadPlugins();
      setPlugins(res.plugins ?? []);
      // A no-op reload and a repaired one both "succeed" — name what changed,
      // or the operator cannot tell a dead preset def from a working one.
      if (res.registered?.length) {
        toast.success(t('pluginPage.reloadRegistered').replace('{names}', res.registered.join(', ')));
      } else {
        toast.success(t('pluginPage.reloadOk'));
      }
    } catch (err) {
      toast.error(`${t('pluginPage.reloadFail')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setReloading(false);
    }
  };

  // `/plugins/installed?plugin=cursor-gateway` (fallback links on the client
  // card and the provider cards' plugin pills) does TWO things: filters the
  // table to that one plugin (the param IS the filter; it STAYS in the URL —
  // refresh and bookmark keep it, the chip's clear button removes it) and
  // opens its settings drawer ONCE per jump. `openedFor` keeps those two
  // roles compatible: closing the drawer must not re-fire the effect while
  // the filter stays active. A param naming a plugin the list no longer
  // knows (uninstalled since the jump) filters to an empty table and opens
  // nothing.
  const [searchParams, setSearchParams] = useSearchParams();
  const pluginParam = searchParams.get('plugin');
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  useEffect(() => {
    if (!pluginParam || plugins.length === 0) return;
    if (pluginParam === openedFor) return;
    setOpenedFor(pluginParam);
    const target = plugins.find((plugin) => plugin.id === pluginParam);
    if (target) setConfigTarget(target);
  }, [pluginParam, plugins, openedFor, setConfigTarget]);

  const clearPluginFilter = (): void => {
    const next = new URLSearchParams(searchParams);
    next.delete('plugin');
    setSearchParams(next, { replace: true });
  };

  // `?type=local-engine` is the "more engines" deep link from /local-engines.
  // Kept in the URL (not component state) so the filtered view is bookmarkable
  // and a browser Back returns to the unfiltered list.
  const requestedType = searchParams.get('type') ?? '';
  const typeFilter = PLUGIN_TYPE_VALUES.has(requestedType) ? requestedType : '';
  const setTypeFilter = (value: string): void => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set('type', value);
    else next.delete('type');
    // Drop only the filter: a simultaneous `?plugin=` drawer deep link keeps
    // its parameter, and other bookmarks keep theirs.
    setSearchParams(next, { replace: true });
  };

  // Brand marks come from the packages themselves (`manifest.logo`, ADR-0036
  // shape): the core never keeps a plugin→logo table. Rows that declare no
  // asset are simply absent here and `ProviderLogo` steps down to its
  // initial-letter chip.
  const logoMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const p of plugins) if (p.logo) map[p.id] = opencodeApi.pluginLogoUrl(p.id);
    return map;
  }, [plugins]);

  return (
    <>
      <PluginFamilyNav pendingUpdates={pendingUpdates} />
      <div style={HEADER}>
        <div style={TITLE}>
          <Puzzle size={ICON_SIZE['md']} aria-hidden />
          {t('pluginPage.title')}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            ref={fileInput}
            type="file"
            accept=".zip"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              if (files.length > 0) void install(files);
            }}
          />
          <button className="btn" onClick={() => fileInput.current?.click()} disabled={installing}>
            <Upload size={ICON_SIZE['sm']} aria-hidden />
            {installing ? t('pluginPage.installing') : t('pluginPage.install')}
          </button>
          <button className="btn" onClick={() => void reload()} disabled={reloading}>
            <RefreshCw size={ICON_SIZE['sm']} aria-hidden style={reloading ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
            {t('pluginPage.reload')}
          </button>
        </div>
      </div>
      <p style={{ margin: '0 0 12px', fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>{t('pluginPage.desc')}</p>
      <div style={{ display: 'flex', gap: 8, alignItems: 'stretch', margin: '0 0 10px', flexWrap: 'wrap' }}>
        <input
          className="input"
          placeholder={t('pluginPage.searchPlaceholder')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{ width: 260 }}
        />
        <div style={{ width: 150 }}>
          <Combobox
            value={statusFilter}
            onChange={setStatusFilter}
            clearable
            options={[
              { value: '', label: t('pluginPage.statusAll') },
              { value: 'loaded', label: t('pluginPage.statusLoaded') },
              { value: 'disabled', label: t('pluginPage.statusDisabled') },
              { value: 'incompatible', label: t('pluginPage.statusIncompatible') },
              { value: 'error', label: t('pluginPage.statusError') },
            ]}
          />
        </div>
        {pluginParam && (
          <span
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, border: '1px solid color-mix(in srgb, var(--accent) 45%, transparent)', borderRadius: 4, padding: '2px 4px 2px 8px', fontSize: 'var(--text-xs)', color: 'var(--accent)', fontFamily: FONT_MONO }}
            title={t('op.pluginOriginTip', { plugin: pluginParam })}
          >
            {pluginParam}
            <button
              className="btn btn-sm"
              style={{ padding: '0 4px', height: 16, minHeight: 16 }}
              title={t('common.clear')}
              aria-label={t('common.clear')}
              onClick={clearPluginFilter}
            >
              <X size={ICON_SIZE['xs']} />
            </button>
          </span>
        )}
        <div style={{ width: 150 }}>
          <Combobox
            value={typeFilter}
            onChange={setTypeFilter}
            clearable
            options={[
              { value: '', label: t('pluginPage.typeAll') },
              { value: 'model-service', label: t('pluginPage.typeModelService') },
              { value: 'client-gateway', label: t('pluginPage.typeClientGateway') },
              { value: 'client-adapter', label: t('pluginPage.typeClientAdapter') },
              { value: 'local-engine', label: t('pluginPage.typeLocalEngine') },
            ]}
          />
        </div>
      </div>
      <ScrollTable
        columns={[
          // The description lives UNDER the name in the same cell instead of owning a
          // column: as its own column it was the one width-less track in a
          // `table-layout: fixed` table whose seven declared widths already summed
          // past the viewport, so it collapsed to 0px and every description wrapped
          // one word per line (1158px rows). Stacking also puts the text where it is
          // read — the name column is the one track that absorbs leftover width.
          { key: 'name', label: t('pluginPage.colName') },
          { key: 'version', label: t('pluginPage.colVersion'), width: 80 },
          { key: 'type', label: t('pluginPage.colType'), width: 190 },
          { key: 'status', label: t('pluginPage.colStatus'), width: 140 },
          { key: 'actions', label: t('pluginPage.colActions'), align: 'center', width: 480 },
        ]}
        minWidth={1160}
        empty={loading ? t('common.loading') : (query || statusFilter || pluginParam || typeFilter) ? t('pluginPage.noMatch') : t('pluginPage.empty')}
      >
        {plugins
          .filter((p) => {
            const q = query.toLowerCase();
            // Deep-link filter (`?plugin=<id>`): EXACT id — the jump answers
            // "this one", so name/version fuzzy matching would be wrong here.
            if (pluginParam && p.id !== pluginParam) return false;
            const d = p.description;
            const desc = typeof d === 'string' ? d : Object.values(d ?? {}).join(' ');
            if (q && !`${p.name} ${p.version} ${desc}`.toLowerCase().includes(q)) return false;
            // A package can occupy several extension axes (ADR-0028): matching
            // the primary `type` alone would miss a multi-part plugin whose
            // local-engine half is what the deep link asked for.
            if (typeFilter && !(p.types?.length ? p.types : [p.type]).includes(typeFilter)) return false;
            // `incompatible` rows are ALSO disabled, so the disabled bucket must
            // exclude them or the same row answers two filters.
            if (statusFilter === 'incompatible' && !p.incompatible) return false;
            if (statusFilter === 'disabled' && (!p.disabled || p.incompatible)) return false;
            if (statusFilter === 'loaded' && (p.disabled || !p.loaded)) return false;
            if (statusFilter === 'error' && (p.disabled || p.loaded)) return false;
            return true;
          })
          .map((p) => (
          <React.Fragment key={p.id}>
          <tr>
            <td style={CELL}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <div style={p.disabled ? LOGO_DORMANT : undefined}>
                  <ProviderLogo providerId={p.id} logoMap={logoMap} size={40} />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 'var(--font-semibold)'}}>{p.name}</div>
              {/* Error first (an operator scrolling the list needs the reason), then
                  the localized description clamped to two lines; the tooltip keeps
                  the full text plus where the plugin was loaded from. */}
              {p.error ? (
                <div style={{ ...DETAIL_CLAMP, color: 'var(--accent-rose)' }} title={p.error}>
                  {/* An engine-incompatible package gets the localised ACTION
                      first: the core sentence names which side is behind, but
                      "update the gateway or the plugin" is what the operator
                      has to do. */}
                  {p.incompatible ? (
                    <>
                      {t('pluginPage.incompatibleHint', { version: p.version, name: p.name })}
                      <div style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginTop: 2 }}>
                        {p.error}
                      </div>
                    </>
                  ) : (
                    p.error
                  )}
                </div>
              ) : (
                (() => {
                  const source = `${p.source === 'dev' ? t('pluginPage.sourceDev') : t('pluginPage.sourcePackaged')} · ${p.path}`;
                  // Manifest locale maps key by BCP-47 ('zh-CN'/'en-US'); the UI
                  // Lang is the short code ('zh'/'en') — pickLocaleText translates
                  // before lookup, then falls back en-US/en.
                  const text = pickLocaleText(p.description, lang) ?? source;
                  return (
                    <div style={DETAIL_CLAMP} title={`${text}\n${source}`}>
                      {text}
                    </div>
                  );
                })()
              )}
                </div>
              </div>
            </td>
            <td style={{ ...CELL, fontFamily: FONT_MONO, fontSize: 'var(--text-xs)' }}>
              {/* Two facts, two lines: the package release and the contract it
                  targets. Sharing one line read as a single version string. */}
              <div>{p.version}</div>
              {(() => {
                const axes = p.types?.length ? p.types : [p.type];
                const entries = axes
                  .map((axis) => [axis, p.apiVersions?.[axis] ?? p.apiVersion] as const)
                  .filter((e): e is readonly [string, number] => typeof e[1] === 'number');
                if (entries.length === 0 && p.apiVersion === undefined) return null;
                const unique = [...new Set(entries.map(([, v]) => v))];
                const displayApi =
                  entries.length > 0
                    ? unique.length === 1
                      ? String(unique[0])
                      : entries.map(([, v]) => v).join(' / ')
                    : String(p.apiVersion);
                const detail =
                  entries.length > 0
                    ? entries
                        .map(([axis, v]) => {
                          const w = supportedApi[axis];
                          const range = w ? (w.min === w.current ? String(w.current) : `${w.min}–${w.current}`) : '';
                          return range ? `${axis}: ${v} (${range})` : `${axis}: ${v}`;
                        })
                        .join(', ')
                    : String(p.apiVersion);
                return (
                  <div style={{ color: 'var(--text-dim)', marginTop: 2 }} title={t('pluginPage.apiVersionTip', { detail })}>
                    {t('pluginPage.apiVersionLabel', { apiVersion: displayApi })}
                  </div>
                );
              })()}
            </td>
            <td style={CELL}>
              {/* One label per part (ADR-0028): a package that is both an
                  ingress hook and a gateway must say so here, because the two
                  halves are enabled and observed in different places. */}
              {(p.types?.length ? p.types : [p.type]).map((type, i) => (
                <span key={type}>
                  {i > 0 && <span style={{ color: 'var(--text-dim)' }}>{' + '}</span>}
                  {type === 'client-gateway'
                    ? t('pluginPage.typeClientGateway')
                    : type === 'client-adapter'
                      ? t('pluginPage.typeClientAdapter')
                      : type === 'local-engine'
                        ? t('pluginPage.typeLocalEngine')
                        : t('pluginPage.typeModelService')}
                </span>
              ))}
              {/* Folded in from its own column: `wires` is set for model-service plugins
                  only, so a dedicated 120px track sat empty on every client-gateway row. */}
              {p.wires.length > 0 && (
                <span
                  title={t('pluginPage.colWires')}
                  style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}
                >
                  {' · '}
                  {p.wires.join(', ')}
                </span>
              )}
            </td>
            <td style={CELL}>
              <span
                className={`badge ${p.incompatible ? 'badge-danger' : p.disabled ? 'badge-warning' : p.loaded ? 'badge-success' : 'badge-danger'}`}
                title={
                  p.incompatible ? t('pluginPage.incompatibleHint', { version: p.version, name: p.name }) : undefined
                }
              >
                {p.incompatible
                  ? t('pluginPage.statusIncompatible')
                  : p.disabled
                    ? t('pluginPage.statusDisabled')
                    : p.loaded
                      ? t('pluginPage.statusLoaded')
                      : t('pluginPage.statusError')}
              </span>
              {/* Folded in from its own column for the same reason as `wires`: one
                  timestamp per row does not earn a track. */}
              {p.loaded && p.loadedAt && (
                <div
                  title={t('pluginPage.colLoadedAt')}
                  style={{ marginTop: 2, fontFamily: FONT_MONO, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}
                >
                  {new Date(p.loadedAt).toLocaleTimeString()}
                </div>
              )}
              {/* Environment preflight (ADR-0042). SOFT and QUIET: the probe runs
                  by itself, so the row must not shout about a healthy answer. An
                  open advisory is a count badge; a clean answer is a dim check
                  glyph; nothing at all when the package declares no probe. The
                  engine never summarizes the package's verdict into words of its
                  own, because "too old" and "not installed" are different facts
                  only the package can tell apart. Never shown for a row that
                  failed to load. */}
              {p.loaded && p.environment ? (
                <div style={{ marginTop: 4 }}>
                  {(() => {
                    const active = p.environment.reports.filter(
                      (r) => !r.acknowledged && r.status !== 'present' && r.status !== 'unsupported'
                    );
                    const open = (): void => setEnvOpen((prev) => ({ ...prev, [p.id]: !prev[p.id] }));
                    if (active.length === 0) {
                      // Checked and clean: a dim glyph, not a word and not a
                      // button — the row must stay quiet, but "checked" has to be
                      // distinguishable from "never asked". Clicking still opens
                      // the detail (timestamp, and any ignored advisories).
                      return (
                        <span
                          onClick={open}
                          style={{
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            fontSize: 'var(--text-xs)',
                            color: 'var(--text-dim)',
                            opacity: 0.75,
                          }}
                          title={`${t('pluginPage.envOk')} · ${t('pluginPage.envCheckedAt', {
                            time: new Date(p.environment.checkedAt).toLocaleTimeString(),
                          })}`}
                        >
                          <Check size={ICON_SIZE['xs']} aria-hidden />
                          {t('pluginPage.envOk')}
                        </span>
                      );
                    }
                    const tone = active.some((r) => r.status === 'missing' || r.status === 'outdated')
                      ? 'badge-warning'
                      : 'badge-info';
                    return (
                      <span
                        className={`badge ${tone}`}
                        title={p.environment.reports
                          .filter((r) => !r.acknowledged)
                          .map(
                            (r) =>
                              pluginWarningText(p.warningLabels, r.code, r.params, lang) ??
                              `${r.code}${r.status ? ` (${r.status})` : ''}`
                          )
                          .join('\n')}
                        onClick={open}
                        style={{ cursor: 'pointer' }}
                      >
                        {t('pluginPage.envBadge', { count: String(active.length) })}
                      </span>
                    );
                  })()}
                </div>
              ) : null}
            </td>
            <td style={CELL}>
              {/* Row-level actions use the compact button size — a full-height .btn inside a
                  7px-padded cell pushes the row past every other management table.
                  flex containers ignore text-align, so the button row centers itself. */}
              <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
                {/* No switch on a refused row: `incompatible` comes from the
                    ENGINE gate, so enabling it would change the ledger and
                    nothing else — the remedy is an upgrade, tooltip included. */}
                {p.incompatible ? (
                  <span
                    style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', alignSelf: 'center', maxWidth: 200 }}
                    title={t('pluginPage.incompatibleHint', { version: p.version, name: p.name })}
                  >
                    {t('pluginPage.statusIncompatible')}
                  </span>
                ) : (
                  <button
                    className={p.disabled ? 'btn btn-sm btn-success' : 'btn btn-sm btn-warning'}
                    onClick={() => void toggle(p)}
                    title={p.disabled ? t('pluginPage.enable') : t('pluginPage.disable')}
                  >
                    {p.disabled ? <Power size={ICON_SIZE['xs']} aria-hidden /> : <PowerOff size={ICON_SIZE['xs']} aria-hidden />}
                    {p.disabled ? t('pluginPage.enable') : t('pluginPage.disable')}
                  </button>
                )}
                <button
                  className="btn btn-sm"
                  onClick={() => void download(p.id)}
                  title={t('pluginPage.download')}
                >
                  <Download size={ICON_SIZE['xs']} aria-hidden />
                  {t('pluginPage.download')}
                </button>
                {/* Only a package that declares a history gets the action; an
                    always-present button would open an empty drawer on most rows. */}
                {p.changelog?.length ? (
                  <button
                    className="btn btn-sm"
                    onClick={() => setChangelogTarget(p)}
                    title={t('pluginPage.changelog')}
                  >
                    <ScrollText size={ICON_SIZE['xs']} aria-hidden />
                    {t('pluginPage.changelog')}
                  </button>
                ) : null}
                <button
                  className="btn btn-sm"
                  onClick={() => setConfigTarget(p)}
                  title={t('pluginPage.settings')}
                >
                  <Settings2 size={ICON_SIZE['xs']} aria-hidden />
                  {t('pluginPage.settings')}
                </button>
                {p.source === 'packaged' ? (
                  <button
                    className="btn btn-sm btn-danger"
                    onClick={() => void uninstall(p.id)}
                    title={t('pluginPage.uninstall')}
                  >
                    <Trash2 size={ICON_SIZE['xs']} aria-hidden />
                    {t('pluginPage.uninstall')}
                  </button>
                ) : null}
              </div>
            </td>
          </tr>
          {envOpen[p.id] && p.environment ? (
            <tr>
              <td colSpan={5} style={{ ...CELL, paddingTop: 0 }}>
                <div style={{ padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 6 }}>
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: 6 }}>
                    {t('pluginPage.envCheckedAt', { time: new Date(p.environment.checkedAt).toLocaleTimeString() })}
                    {p.environment.stale ? ` ${t('pluginPage.envStale')}` : ''}
                    {' · '}
                    {t('pluginPage.envHint')}
                    {/* The re-check lives HERE, beside the answer it refreshes,
                        instead of in the table cell or the header: the badge is
                        what the operator reads, so it is where they fix it after
                        installing the Cursor update an advisory asked for. One
                        button, on the expanded panel — the automatic pass already
                        covers "just tell me". */}
                    <button
                      className="btn btn-sm"
                      style={{ marginLeft: 8 }}
                      onClick={() => void runEnvironment(true)}
                      disabled={envChecking}
                      title={t('pluginPage.envCheckHint')}
                    >
                      <RefreshCw
                        size={ICON_SIZE['xs']}
                        aria-hidden
                        style={envChecking ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined}
                      />
                      {envChecking ? t('pluginPage.envChecking') : t('pluginPage.envCheck')}
                    </button>
                  </div>
                  <ul style={{ margin: 0, paddingLeft: 18, fontSize: 'var(--text-sm)' }}>
                    {p.environment.reports.map((r, i) => {
                      const text =
                        pluginWarningText(p.warningLabels, r.code, r.params, lang) ??
                        `${r.code}${r.status ? ` (${r.status})` : ''}`;
                      const color = r.acknowledged
                        ? 'var(--text-dim)'
                        : r.status === 'missing' || r.status === 'outdated'
                          ? 'var(--color-warning, #b45309)'
                          : !r.status || r.status === 'unknown'
                            ? 'var(--text-dim)'
                            : 'var(--color-success, #15803d)';
                      return (
                        <li key={`${r.code}-${i}`} style={{ color, marginBottom: 3 }}>
                          <span style={r.acknowledged ? { textDecoration: 'line-through' } : undefined}>{text}</span>
                          {r.status === 'unsupported' ? ` · ${t('pluginPage.envOptional')}` : ''}
                          {/* The escape hatch, per advisory: a package's probe can
                              be wrong, and this must never require disabling the
                              package (which would change what the engine runs). */}
                          {r.acknowledged ? (
                            <button
                              className="btn btn-sm"
                              style={{ marginLeft: 8 }}
                              onClick={() => void setAck(p.id, [], true)}
                            >
                              {t('pluginPage.envUnack')}
                            </button>
                          ) : (
                            <button
                              className="btn btn-sm"
                              style={{ marginLeft: 8 }}
                              title={t('pluginPage.envAckHint')}
                              onClick={() => void setAck(p.id, [r.code], false)}
                            >
                              {t('pluginPage.envAck')}
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </td>
            </tr>
          ) : null}
          </React.Fragment>
        ))}
      </ScrollTable>
      {configTarget ? (
        <PluginConfigDrawer plugin={configTarget} onClose={() => setConfigTarget(null)} />
      ) : null}
      {changelogTarget ? (
        <Drawer
          title={t('pluginPage.changelogTitle')}
          subtitle={`${changelogTarget.name} · v${changelogTarget.version}`}
          onClose={() => setChangelogTarget(null)}
          closeLabel={t('common.close')}
          width="min(600px, 94vw)"
        >
          {/* Manifest order IS the display order (the author declares newest
              first); the entry matching the installed version is marked so the
              operator does not have to compare version strings by eye. The
              timeline styling lives in styles/index.css (`.plugin-changelog`). */}
          <div className="plugin-changelog">
            {(changelogTarget.changelog ?? []).map((entry) => {
              const notes = pickLocaleText(entry.notes, lang) ?? '';
              const current = entry.version === changelogTarget.version;
              return (
                <article key={entry.version} className="plugin-changelog-entry" data-current={current}>
                  <div className="plugin-changelog-head">
                    <span className="plugin-changelog-version">v{entry.version}</span>
                    {entry.date ? <span className="plugin-changelog-date">{entry.date}</span> : null}
                    {current ? (
                      <span className="badge badge-success plugin-changelog-current">
                        {t('pluginPage.changelogCurrent')}
                      </span>
                    ) : null}
                  </div>
                  <div className="plugin-changelog-notes">
                    <Prose text={notes} markdown open hideToggle bg="transparent" border="transparent" />
                  </div>
                </article>
              );
            })}
          </div>
        </Drawer>
      ) : null}
    </>
  );
}
