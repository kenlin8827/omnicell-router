/**
 * Local Model Settings — mirror URL, HuggingFace token and the GGUF storage
 * directory, one card with three labelled fields. Installed engines that have
 * a setup form get a jump link to that form on the engines page: operators
 * look for engine paths here, and the form itself stays with the engine card.
 *
 * Every field resolves as console setting → environment variable → default;
 * the GET response reports where each effective value came from, so each
 * field carries a source badge (page config / env var / default). Saving is a
 * partial PUT: mirror and dir save whatever is in the box ('' = clear and
 * fall back), the token only saves when typed — a small clear button drops it.
 * Changes apply on the next request; no gateway restart.
 *
 * The model-library card holds the opt-in auto-import switches (ADR-0043) for
 * the HuggingFace hub cache, LM Studio and Ollama. Each row reports the last
 * background scan; switching a source on runs one scan immediately. Imports
 * register files in place, so the card can add rows but never removes them —
 * removal stays on the Installed-models page.
 *
 * The engines card below holds the per-engine console switch (ADR-0045 §10):
 * a disabled engine keeps its install but refuses install, build and launch,
 * its `serves()` verdict answers false so its models fall back to other
 * engines, and the engines page hides its card. An engine is enabled out of
 * the box unless its own declaration says otherwise (`enabledByDefault:
 * false`); an operator row is stored only when the choice diverges from that
 * default — absence always reads as the default, never a stale override.
 * The rows' left-hand up arrow stores the operator's engine order
 * (`engineOrder`, ADR-0045 amendment 2026-12-13): higher rows are preferred
 * when the gateway picks an engine automatically and the run console lists
 * them first.
 *
 * The mirror preset list holds the built-ins plus the operator's own rows
 * (`hfEndpointPresets`), each added through a small dialog that asks for the
 * URL and a chip label (≤10 characters — the row needs a name, the built-ins
 * have regional badges instead). Adding a row never changes the effective
 * mirror — it only pins the URL in the list; applying it is still the
 * explicit Use click.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { readLocalEngines } from '../lib/local-cache';
import { AlertTriangle, ArrowRight, ChevronDown, ChevronRight, ChevronUp, Gauge, Loader2, Plus, RefreshCw, Save, Settings, X } from 'lucide-react';
import {
  api,
  type HfMirrorPreset,
  type LocalEgress,
  type LocalEngineCatalogRow,
  type LocalModelSettingsResponse,
  type LocalSettingSource,
  type LocalLibraryId,
  type LocalLibrarySource,
  type LocalLibrarySyncState,
} from '../lib/api';
import { useLocalModelEgress } from '../lib/useLocalModelEgress';
import { SegGroup } from '../components/SegGroup';
import { Dialog } from '../components/Dialog';
import { EngineLogo } from '../components/EngineLogo';
import { useI18n } from '../i18n/I18nContext';
import { engineText } from '../lib/engine-text';
import { useToast } from '../components/ToastProvider';
import { FilePickerModal } from '../components/FilePickerModal';
import { Switch } from '../components/Switch';
import { formatTimestamp } from '../lib/format';

/** Built-in endpoint presets: latency-probed in one click, applied with a
 *  per-row button. Only endpoints that serve the real Hub API surface (search +
 *  resolve/main) are listed. The regional badge states the country NAME, never
 *  a preference — the row that wins is whichever answers fastest on this
 *  machine, which is what the probe measures. */
const MIRROR_PRESETS: { url: string; badgeKey?: 'mirrorOfficial' | 'mirrorChina' }[] = [
  { url: 'https://huggingface.co', badgeKey: 'mirrorOfficial' },
  { url: 'https://hf-mirror.com', badgeKey: 'mirrorChina' },
  { url: 'https://hf-mirror.net', badgeKey: 'mirrorChina' },
];
const SPIN: React.CSSProperties = { animation: 'ocr-spin 0.8s linear infinite' };

/** Upper bound of the gateway's parallel download connections (ADR-0059). */
const DOWNLOAD_CONNECTIONS_MAX = 16;

/** Row label for each known library; the id is the backend's, the key is i18n. */
const LIBRARY_NAME_KEYS: Record<LocalLibraryId, string> = {
  huggingface: 'localModels.sourceHuggingFace',
  lmstudio: 'localModels.sourceLmStudio',
  ollama: 'localModels.sourceOllama',
};

/** Chip-label budget for an operator-added row, in characters (code points) —
 *  the same bound the gateway enforces (`HF_MIRROR_PRESET_LABEL_MAX`). */
const MIRROR_LABEL_MAX = 10;

/** Slice by code point so ten CJK characters fit and an emoji counts once. */
const clampLabel = (raw: string): string => [...raw].slice(0, MIRROR_LABEL_MAX).join('');

/** Badge showing where the effective value came from. */
const SourceBadge: React.FC<{ source: LocalSettingSource }> = ({ source }) => {
  const { t } = useI18n();
  const key = source === 'setting' ? 'sourceSetting' : source === 'env' ? 'sourceEnv' : 'sourceDefault';
  return (
    <span
      className="badge"
      style={{
        fontSize: 'var(--text-2xs)',
        flexShrink: 0,
        ...(source === 'setting' ? { color: 'var(--accent)', borderColor: 'var(--accent)' } : {}),
      }}
    >
      {t(`localModels.${key}`)}
    </span>
  );
};

const Field: React.FC<{ label: string; hint: string; badge?: React.ReactNode; children: React.ReactNode }> = ({ label, hint, badge, children }) => (
  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <span style={{ fontSize: 'var(--text-sm)', fontWeight: 600, color: 'var(--text-main)' }}>{label}</span>
      {badge}
    </div>
    {children}
    <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{hint}</span>
  </div>
);

/** Card header that folds its body. The chevron LEADS the label — the same
 *  affordance the engines page's cards use — so the title still reads as a
 *  title, not as a link with a decorative arrow. `fit-content` keeps the
 *  hit area on the label in column layouts instead of stretching the row. */
const CardTitle: React.FC<{ open: boolean; onToggle: () => void; children: React.ReactNode }> = ({ open, onToggle, children }) => (
  <button
    type="button"
    onClick={onToggle}
    aria-expanded={open}
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      gap: 8,
      width: 'fit-content',
      background: 'none',
      border: 'none',
      padding: 0,
      cursor: 'pointer',
      color: 'var(--text)',
      fontSize: 'var(--text-lg)',
      fontWeight: 700,
      lineHeight: 1.2,
      textAlign: 'left',
      minWidth: 0,
    }}
  >
    {open
      ? <ChevronDown size={15} style={{ flexShrink: 0, color: 'var(--text-dim)' }} />
      : <ChevronRight size={15} style={{ flexShrink: 0, color: 'var(--text-dim)' }} />}
    {children}
  </button>
);

export const LocalSettingsPage: React.FC = () => {
  const { t, lang } = useI18n();
  const toast = useToast();
  const [settings, setSettings] = useState<LocalModelSettingsResponse | null>(null);
  /** Installed engines that declare a setup form. The link jumps to that
   *  form; an engine with nothing to configure is not listed. */
  const [installedEngines, setInstalledEngines] = useState<LocalEngineCatalogRow[]>([]);
  /** Every registered engine, for the per-engine console switch below. */
  const [engines, setEngines] = useState<LocalEngineCatalogRow[]>([]);
  /** Operator-added mirror rows, persisted in local-settings.json. Local state
   *  so add/remove does not re-read the form and wipe a half-typed URL. */
  const [customPresets, setCustomPresets] = useState<HfMirrorPreset[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [mirror, setMirror] = useState('');
  const [token, setToken] = useState('');
  const [dir, setDir] = useState('');
  /** Console-stored pip index override; '' echoes nothing (stays unset). */
  const [pipIndex, setPipIndex] = useState('');
  /** Parallel range connections per large download, as typed; '' only while
   *  the settings request is in flight. */
  const [connections, setConnections] = useState('');
  /** Add-mirror dialog: a fresh URL + label every time it opens. */
  const [addOpen, setAddOpen] = useState(false);
  const [draftUrl, setDraftUrl] = useState('');
  const [draftLabel, setDraftLabel] = useState('');
  /** Per-URL probe result: ms, 'fail', undefined = not measured yet. */
  const [latencies, setLatencies] = useState<Record<string, number | 'fail'>>({});
  const [pinging, setPinging] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const egressState = useLocalModelEgress();
  /** Known libraries + the background beat's last result. Probed on open and
   *  by the refresh button - each read walks the library roots (<=4 deep). */
  const [libraries, setLibraries] = useState<LocalLibrarySource[]>([]);
  const [librarySync, setLibrarySync] = useState<LocalLibrarySyncState | null>(null);
  const [librariesLoading, setLibrariesLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  /** Every card folds from its title. Settings and the engine switches start
   *  open; the auto-sync card is configuration an operator sets once and
   *  starts folded so its rows do not push the switches off-screen. */
  const [showSettings, setShowSettings] = useState(true);
  const [showLibrarySync, setShowLibrarySync] = useState(false);
  const [showEngines, setShowEngines] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      // Independent reads: fly together instead of settings-then-engines.
      const [settingsResult, catalogResult] = await Promise.allSettled([
        api.getLocalModelSettings(),
        readLocalEngines(),
      ]);
      if (settingsResult.status === 'fulfilled') {
        const data = settingsResult.value;
        setSettings(data);
        setMirror(data.hfEndpointStored);
        setCustomPresets(data.hfEndpointPresets ?? []);
        // Echo only a stored override; an env/default resolution stays as the
        // placeholder so saving the form never turns it into a stored override.
        setDir(data.modelsDirSource === 'setting' ? data.modelsDir : '');
        setPipIndex(data.pipIndexStored ?? '');
        setConnections(String(data.downloadConnections ?? 6));
      } else {
        const err = settingsResult.reason;
        toast.error(err instanceof Error ? err.message : String(err));
      }
      if (catalogResult.status === 'fulfilled') {
        const catalog = catalogResult.value;
        setEngines(catalog.engines);
        setInstalledEngines(catalog.engines.filter((engine) => engine.enabled && engine.installs.length > 0 && engine.runtime?.setup));
      } else {
        setEngines([]);
        setInstalledEngines([]);
      }
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void load();
    void loadLibraries();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadLibraries = useCallback(async () => {
    setLibrariesLoading(true);
    try {
      const res = await api.listLocalLibraries();
      setLibraries(res.libraries);
      setLibrarySync(res.sync);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLibrariesLoading(false);
    }
  }, [toast]);

  /** One scan over every enabled source. `announce` is false for the toggle
   *  path (a first import with zero new models needs no toast); the Sync Now
   *  button always answers. */
  const runLibrarySync = useCallback(async (announce: boolean) => {
    if (syncing) return;
    setSyncing(true);
    try {
      const res = await api.syncLocalLibraries();
      setLibrarySync(res.sync);
      const imported = Object.values(res.sync.sources).reduce((sum, row) => sum + (row?.imported ?? 0), 0);
      if (announce) {
        if (imported > 0) toast.success(t('localModels.librarySyncDone', { n: imported }));
        else toast.info(t('localModels.librarySyncNoNew'));
      }
    } catch (err) {
      const code = (err as Error & { code?: string }).code;
      toast.error(
        code === 'sync-running'
          ? t('localModels.librarySyncRunning')
          : err instanceof Error
            ? err.message
            : String(err),
      );
    } finally {
      setSyncing(false);
    }
  }, [syncing, t, toast]);

  /** Flip one source. Enabling runs a scan NOW (the beat's first pass is
   *  minutes away), so the first import is visible immediately. */
  const setLibrarySource = useCallback(async (source: LocalLibraryId, enabled: boolean) => {
    try {
      await api.updateLocalModelSettings({ librarySync: { [source]: enabled } });
      setSettings((prev) => (prev ? { ...prev, librarySync: { ...prev.librarySync, [source]: enabled } } : prev));
      if (enabled) await runLibrarySync(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [runLibrarySync, toast]);

  /** Built-in presets, then the operator's saved rows, then the typed URL —
   *  a hand-entered mirror gets the same probe/apply affordances before it
   *  becomes a saved row. */
  const customMirror = mirror.trim().replace(/\/+$/, '');
  const listedUrls = [...MIRROR_PRESETS.map((p) => p.url), ...customPresets.map((p) => p.url)];
  const canAddPreset = /^https?:\/\//i.test(customMirror) && !listedUrls.includes(customMirror);
  const mirrorTargets: { url: string; label?: string; badgeKey?: 'mirrorOfficial' | 'mirrorChina' }[] = [
    ...MIRROR_PRESETS,
    ...customPresets.filter((preset) => !MIRROR_PRESETS.some((builtin) => builtin.url === preset.url)),
    ...(canAddPreset ? [{ url: customMirror }] : []),
  ];

  // Add-mirror dialog: both fields are required; the URL must be new and the
  // label is clamped to the chip budget as it is typed (the gateway enforces
  // the same bound again).
  const draftUrlValue = draftUrl.trim().replace(/\/+$/, '');
  const draftLabelValue = draftLabel.trim();
  const draftUrlInvalid = draftUrlValue !== '' && !/^https?:\/\//i.test(draftUrlValue);
  const draftDuplicate = draftUrlValue !== '' && listedUrls.includes(draftUrlValue);
  const canSubmitPreset = /^https?:\/\//i.test(draftUrlValue) && draftLabelValue.length > 0 && !draftDuplicate;

  const save = useCallback(async () => {
    if (!settings) return;
    const parsedConnections = Number(connections.trim());
    if (!Number.isInteger(parsedConnections) || parsedConnections < 1 || parsedConnections > DOWNLOAD_CONNECTIONS_MAX) {
      toast.error(t('localModels.downloadConnectionsInvalid'));
      return;
    }
    setSaving(true);
    try {
      await api.updateLocalModelSettings({
        hfEndpoint: mirror.trim(),
        modelsDir: dir.trim(),
        pipIndex: pipIndex.trim(),
        downloadConnections: parsedConnections,
        ...(token.trim() ? { hfToken: token.trim() } : {}),
      });
      toast.success(t('localModels.savedToast'));
      setToken('');
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [settings, mirror, dir, pipIndex, connections, token, toast, t, load]);

  const clearToken = useCallback(async () => {
    try {
      await api.updateLocalModelSettings({ hfToken: '' });
      toast.success(t('localModels.savedToast'));
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [toast, t, load]);

  /** Persist the operator's mirror list — add and remove are one list write. */
  const savePresets = useCallback(async (next: HfMirrorPreset[]): Promise<boolean> => {
    try {
      await api.updateLocalModelSettings({ hfEndpointPresets: next });
      setCustomPresets(next);
      toast.success(t('localModels.savedToast'));
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      return false;
    }
  }, [toast, t]);

  const addPreset = useCallback(async () => {
    if (!canSubmitPreset) return;
    if (!(await savePresets([...customPresets, { url: draftUrlValue, label: draftLabelValue }]))) return;
    setAddOpen(false);
    setDraftUrl('');
    setDraftLabel('');
  }, [canSubmitPreset, draftUrlValue, draftLabelValue, customPresets, savePresets]);

  /** Removing a row never changes the effective mirror; the URL simply stops
   *  being pinned to the list (the probe result goes with it). */
  const removePreset = useCallback(async (url: string) => {
    if (!(await savePresets(customPresets.filter((item) => item.url !== url)))) return;
    setLatencies((prev) => {
      const next = { ...prev };
      delete next[url];
      return next;
    });
  }, [customPresets, savePresets]);

  /** Probe every listed URL (presets + typed custom) in parallel. */
  const testLatencies = useCallback(async () => {
    const targets = new Set(mirrorTargets.map((p) => p.url));
    setPinging(true);
    setLatencies((prev) => {
      const next = { ...prev };
      for (const url of targets) delete next[url];
      return next;
    });
    await Promise.all([...targets].map(async (url) => {
      try {
        const r = await api.pingHfMirror(url);
        setLatencies((prev) => ({ ...prev, [url]: r.ok && typeof r.ms === 'number' ? r.ms : 'fail' }));
      } catch {
        setLatencies((prev) => ({ ...prev, [url]: 'fail' }));
      }
    }));
    setPinging(false);
  }, [mirror, customPresets]);

  /** Apply a preset (or the typed URL) right away — no separate save click. */
  const applyMirror = useCallback(async (url: string) => {
    try {
      await api.updateLocalModelSettings({ hfEndpoint: url });
      setMirror(url);
      toast.success(t('localModels.savedToast'));
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [toast, t, load]);

  /** The per-engine console switch (ADR-0045 §10): one PUT per flip, applied
   *  optimistically — the switch is the acknowledgment, not the network. A
   *  refusal rolls the row back; nothing server-side depends on the flag
   *  beyond storing it, so there is no pending state worth gating on. */
  const setEngineEnabled = useCallback(
    async (engine: LocalEngineCatalogRow, enabled: boolean) => {
      setEngines((rows) => rows.map((row) => (row.id === engine.id ? { ...row, enabled } : row)));
      try {
        await api.updateLocalModelSettings({ engines: { [engine.id]: { enabled } } });
      } catch (err) {
        setEngines((rows) => rows.map((row) => (row.id === engine.id ? { ...row, enabled: engine.enabled } : row)));
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [toast]
  );

  /** Move one engine one row up (ADR-0045 amendment 2026-12-13). A single
   *  up direction reaches any order — moving DOWN is moving the next row up —
   *  so there is no second control. The whole list is sent after every move
   *  and the move paints immediately; a refusal rolls the list back. Disabled
   *  engines stay orderable — the order still matters once one is switched
   *  back on. */
  const movingEngineRef = useRef(false);
  const moveEngineUp = useCallback(
    async (engine: LocalEngineCatalogRow) => {
      if (movingEngineRef.current) return;
      const from = engines.findIndex((row) => row.id === engine.id);
      if (from <= 0) return;
      movingEngineRef.current = true;
      const previous = engines;
      const next = [...engines];
      [next[from - 1], next[from]] = [next[from], next[from - 1]];
      setEngines(next);
      try {
        await api.updateLocalModelSettings({ engineOrder: next.map((row) => row.id) });
      } catch (err) {
        setEngines(previous);
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        movingEngineRef.current = false;
      }
    },
    [engines, toast]
  );

  /** Any source on? Gates Sync Now: an all-off scan is refused server-side. */
  const anyLibraryEnabled = Object.values(settings?.librarySync ?? {}).some(Boolean);

  return (
    <div className="pane-section">
      <div className="pane-section-scroll">
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <CardTitle open={showSettings} onToggle={() => setShowSettings((v) => !v)}>
                <Settings size={16} style={{ color: 'var(--text-dim)' }} />
                <span>{t('localModels.settingsTitle')}</span>
              </CardTitle>
              <button className="btn btn-sm btn-primary" style={{ flexShrink: 0 }} onClick={() => void save()} disabled={saving || loading}>
                <Save size={13} />
                <span>{t('localModels.settingsSave')}</span>
              </button>
            </div>

            {showSettings && (
              <>
                {installedEngines.length > 0 && (
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', flexShrink: 0 }}>{t('localModels.engineSetupTitle')}</span>
                    {installedEngines.map((engine) => (
                      <Link
                        key={engine.id}
                        to={`/local-engines#engine-setup-${encodeURIComponent(engine.id)}`}
                        className="link-quiet"
                        style={{ fontSize: 'var(--text-xs)' }}
                      >
                        {engine.name}
                        <ArrowRight size={12} />
                      </Link>
                    ))}
                  </div>
                )}

                <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.settingsSubtitle')}</span>
              </>
            )}
          </div>

          {/* Two clusters, side by side once the card is wide: the download
              source (URL + the preset list that fills it) and the credentials /
              storage it authenticates against. Narrow panes stack them. */}
          {showSettings && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(380px, 100%), 1fr))', gap: 24, alignItems: 'start' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <Field
                  label={t('localModels.mirrorLabel')}
                  hint={t('localModels.mirrorHint')}
                  badge={settings ? <SourceBadge source={settings.hfEndpointSource} /> : undefined}
                >
                  <input
                    className="input"
                    style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)' }}
                    value={mirror}
                    onChange={(e) => setMirror(e.target.value)}
                    placeholder="https://hf-mirror.com"
                    spellCheck={false}
                  />
                </Field>

                {/* Mirror presets: one-click latency probe, one-click apply — the
                    reference product's download-server list, minus the paid part.
                    The operator's own rows are collected by a small dialog (URL +
                    chip label) and persist in local-settings.json; a saved row can
                    be removed without touching the effective mirror. */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.mirrorPresets')}</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <button
                        className="btn btn-sm"
                        style={{ flexShrink: 0 }}
                        onClick={() => {
                          setDraftUrl(canAddPreset ? customMirror : '');
                          setDraftLabel('');
                          setAddOpen(true);
                        }}
                      >
                        <Plus size={13} />
                        <span>{t('localModels.mirrorAdd')}</span>
                      </button>
                      <button className="btn btn-sm" style={{ flexShrink: 0 }} onClick={() => void testLatencies()} disabled={pinging}>
                        <Gauge size={13} />
                        <span>{pinging ? t('localModels.pinging') : t('localModels.pingAction')}</span>
                      </button>
                    </div>
                  </div>
                  <div className="sub-card" style={{ padding: '2px 12px' }}>
                    {mirrorTargets.map((preset, index) => {
                      const lat = latencies[preset.url];
                      const inUse = settings?.hfEndpoint === preset.url;
                      const saved = customPresets.some((item) => item.url === preset.url);
                      return (
                        <div
                          key={preset.url}
                          style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '9px 0', borderTop: index === 0 ? undefined : '1px dashed var(--divider)' }}
                        >
                          {(preset.badgeKey || preset.label) && (
                            <span className="badge" style={{ fontSize: 'var(--text-2xs)', flexShrink: 0, maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {preset.badgeKey ? t(`localModels.${preset.badgeKey}`) : preset.label}
                            </span>
                          )}
                          <span
                            title={preset.url}
                            style={{ flex: '1 1 auto', minWidth: 0, fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                          >
                            {preset.url}
                          </span>
                          {lat === 'fail' ? (
                            <span style={{ flexShrink: 0, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{t('localModels.pingFailed')}</span>
                          ) : typeof lat === 'number' ? (
                            <span style={{ flexShrink: 0, width: 56, textAlign: 'right', fontSize: 'var(--text-xs)', color: 'var(--accent-emerald)', fontVariantNumeric: 'tabular-nums' }}>
                              {lat} ms
                            </span>
                          ) : null}
                          {inUse ? (
                            <span className="badge" style={{ flexShrink: 0, fontSize: 'var(--text-2xs)', color: 'var(--accent)', borderColor: 'var(--accent)' }}>
                              {t('localModels.mirrorInUse')}
                            </span>
                          ) : (
                            <button className="btn btn-sm" style={{ flexShrink: 0, minWidth: 64, justifyContent: 'center' }} onClick={() => void applyMirror(preset.url)}>
                              {t('localModels.useMirror')}
                            </button>
                          )}
                          {saved && (
                            <button className="btn btn-sm" style={{ flexShrink: 0 }} onClick={() => void removePreset(preset.url)} title={t('localModels.mirrorRemove')}>
                              <X size={13} />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
                {/* The market's egress, editable here as on the market and engines
                    pages — one stored setting, three painted switches. The page
                    keeps the full hint text because this is the form where the
                    operator reads before picking; the probe rows below ride the
                    chosen egress, so a `proxy` pick that cannot dial is warned
                    before the probes run and fail for a reason nobody sees. */}
                {settings && (
                  <Field label={t('localModels.egressLabel')} hint={t(egressState.egress === 'proxy' ? 'localModels.egressProxyHint' : 'localModels.egressDirectHint')}>
                    {egressState.known ? (
                      <>
                        <SegGroup
                          size="md"
                          value={egressState.egress}
                          onChange={(v) => {
                            void egressState.change(v as LocalEgress)
                              .then(() => toast.success(t('localModels.egressSaved')))
                              .catch((err) => toast.error(`${t('localModels.egressSaveFail')}: ${err instanceof Error ? err.message : String(err)}`));
                          }}
                          options={[
                            { value: 'direct', label: t('localModels.egressDirect'), title: t('localModels.egressDirectHint'), disabled: egressState.busy },
                            { value: 'proxy', label: t('localModels.egressProxy'), title: t('localModels.egressProxyHint'), disabled: egressState.busy },
                          ]}
                        />
                        {egressState.egress === 'proxy' && !egressState.proxyConfigured && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
                            <AlertTriangle size={12} />
                            {t('localModels.egressNoEndpoint')}
                          </span>
                        )}
                      </>
                    ) : (
                      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                        {settings.egress === 'proxy'
                          ? `${t('localModels.egressProxy')} · ${t('localModels.egressProxyHint')}`
                          : `${t('localModels.egressDirect')} · ${t('localModels.egressDirectHint')}`}
                      </span>
                    )}
                  </Field>
                )}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
                <Field
                  label={t('localModels.tokenLabel')}
                  hint={t('localModels.tokenHint')}
                  badge={settings ? <SourceBadge source={settings.hfTokenSource} /> : undefined}
                >
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <input
                      className="input"
                      type="password"
                      style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)', flex: 1 }}
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      placeholder={settings?.hfTokenSet ? `${t('localModels.tokenSetPrefix')} ${settings.hfTokenHint}` : 'hf_...'}
                      autoComplete="new-password"
                    />
                    {settings?.hfTokenSet && (
                      <button className="btn btn-sm" style={{ flexShrink: 0 }} onClick={() => void clearToken()} title={t('localModels.tokenClear')}>
                        <X size={13} />
                        <span>{t('localModels.tokenClear')}</span>
                      </button>
                    )}
                  </div>
                </Field>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <Field
                    label={t('localModels.dirLabel')}
                    hint={t('localModels.dirHint')}
                    badge={settings ? <SourceBadge source={settings.modelsDirSource} /> : undefined}
                  >
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input
                        className="input"
                        style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)', flex: 1 }}
                        value={dir}
                        onChange={(e) => setDir(e.target.value)}
                        placeholder={settings?.defaultModelsDir ?? ''}
                        spellCheck={false}
                      />
                      <button className="btn" style={{ flexShrink: 0 }} onClick={() => setPickerOpen(true)}>
                        {t('localModels.browse')}
                      </button>
                    </div>
                  </Field>

                  {settings && settings.modelsDir !== settings.defaultModelsDir && (
                    <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                      {t('localModels.dirDefaultPrefix')} <code style={{ fontFamily: 'var(--font-mono)' }}>{settings.defaultModelsDir}</code>
                    </span>
                  )}
                </div>

                {/* Parallel ranged download connections (ADR-0059): 1 = the
                    sequential single stream, higher splits a large file across
                    that many range requests. Saved with the form like the other
                    fields; the effective default is shown as the value so the
                    box never looks empty. */}
                <Field
                  label={t('localModels.downloadConnectionsLabel')}
                  hint={t('localModels.downloadConnectionsHint')}
                  badge={settings ? <SourceBadge source={settings.downloadConnectionsSource} /> : undefined}
                >
                  <input
                    className="input"
                    type="number"
                    min={1}
                    max={DOWNLOAD_CONNECTIONS_MAX}
                    step={1}
                    style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)', maxWidth: 120 }}
                    value={connections}
                    onChange={(e) => setConnections(e.target.value)}
                  />
                </Field>

                {/* Python package index for pip installs spawned during engine
                    front-end setup (poly-strata). Empty keeps the interpreter's
                    own PIP_INDEX_URL / pip config / public PyPI. */}
                {settings && (
                  <Field
                    label={t('localModels.pipIndexLabel')}
                    hint={t('localModels.pipIndexHint')}
                    badge={<SourceBadge source={settings.pipIndexSource} />}
                  >
                    <input
                      className="input"
                      style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)' }}
                      value={pipIndex}
                      onChange={(e) => setPipIndex(e.target.value)}
                      placeholder={settings.pipIndex}
                      spellCheck={false}
                    />
                  </Field>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Known-library auto-sync (ADR-0043), collapsed by default: the roots
            are the OTHER tools' caches - imports register those files in place,
            never copy them, so a scan can only add rows. A file the other tool
            deleted leaves its row behind (removal stays an operator action).
            The title is the toggle; the header keeps refresh + sync reachable
            while folded. */}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
              <CardTitle open={showLibrarySync} onToggle={() => setShowLibrarySync((v) => !v)}>
                <span>{t('localModels.librarySyncTitle')}</span>
              </CardTitle>
              {showLibrarySync && (
                <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                  {t('localModels.librarySyncHint')}
                </span>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              <button className="btn btn-sm" onClick={() => void loadLibraries()} disabled={librariesLoading}>
                <RefreshCw size={13} />
                <span>{t('common.refresh')}</span>
              </button>
              <button
                className="btn btn-sm btn-primary"
                onClick={() => void runLibrarySync(true)}
                disabled={syncing || !anyLibraryEnabled}
              >
                {syncing ? <Loader2 size={13} style={SPIN} /> : <RefreshCw size={13} />}
                <span>{syncing ? t('localModels.librarySyncRunning') : t('localModels.librarySyncNow')}</span>
              </button>
            </div>
          </div>
          {showLibrarySync && libraries.map((library) => {
            const enabled = settings?.librarySync?.[library.id] === true;
            const result = librarySync?.sources[library.id];
            const name = t(LIBRARY_NAME_KEYS[library.id]);
            return (
              <div
                key={library.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'flex-start',
                  gap: 12,
                  paddingTop: 10,
                  borderTop: '1px dashed var(--divider)',
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                  <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)', color: 'var(--text-main)' }}>{name}</span>
                  <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', overflowWrap: 'anywhere' }}>
                    {library.present
                      ? t('localModels.importLibraryReady', { n: library.modelCount, path: library.root ?? '' })
                      : t('localModels.importLibraryMissing', { name })}
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                    <span>
                      {librariesLoading
                        ? '…'
                        : result
                          ? t('localModels.librarySyncAt', { time: formatTimestamp(result.at) })
                          : t('localModels.librarySyncNever')}
                    </span>
                    {result && result.imported > 0 && (
                      <span className="badge" style={{ fontSize: 'var(--text-2xs)' }}>
                        {t('localModels.librarySyncAdded', { n: result.imported })}
                      </span>
                    )}
                    {result && result.errors.length > 0 && (
                      <span
                        title={result.errors.join('\n')}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--accent-amber)' }}
                      >
                        <AlertTriangle size={11} />
                        {t('localModels.librarySyncErrors', { n: result.errors.length })}
                      </span>
                    )}
                  </span>
                </div>
                <Switch
                  checked={enabled}
                  onChange={(v) => void setLibrarySource(library.id, v)}
                  disabled={!settings}
                  ariaLabel={`${t('localModels.librarySyncToggle')}: ${name}`}
                />
              </div>
            );
          })}
        </div>

        {/* Per-engine console switch (ADR-0045 §10). Every registered engine
            gets a row — including ones with nothing installed, so an engine
            can be switched off before its first 500 MB download. The left
            up arrow stores the operator's engine order (ADR-0045 amendment
            2026-12-13) — the run console's priority. */}
        {engines.length > 0 && (
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <CardTitle open={showEngines} onToggle={() => setShowEngines((v) => !v)}>
                <span>{t('localModels.engineSwitchesTitle')}</span>
              </CardTitle>
              {showEngines && (
                <>
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.engineSwitchesHint')}</span>
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.engineOrderHint')}</span>
                </>
              )}
            </div>
            {showEngines && engines.map((engine, index) => (
              <div key={engine.id} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                {/* Single up-arrow reorder (ADR-0045 amendment 2026-12-13):
                    any order is reachable by moving rows up, so there is no
                    down arrow. The first row keeps a DIMMED arrow rather than
                    a hole — the control stays visible and the names align. */}
                <button
                  type="button"
                  onClick={() => void moveEngineUp(engine)}
                  disabled={index === 0}
                  aria-label={`${t('localModels.engineMoveUp')}: ${engine.name}`}
                  title={t('localModels.engineMoveUp')}
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    flexShrink: 0, width: 22, height: 22, padding: 0,
                    border: 'none', borderRadius: 6, background: 'transparent',
                    color: 'var(--text-dim)',
                    cursor: index === 0 ? 'default' : 'pointer',
                    opacity: index === 0 ? 0.3 : 1,
                  }}
                >
                  <ChevronUp size={16} />
                </button>
                <EngineLogo logo={engine.logo} size={24} />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 }}>
                  <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)', color: 'var(--text-main)' }}>{engine.name}</span>
                  <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                    {engineText(engine.descriptionKey, { t, lang }) ?? engine.description}
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={engine.enabled}
                  onClick={() => void setEngineEnabled(engine, !engine.enabled)}
                  style={{
                    flexShrink: 0,
                    width: 38,
                    height: 22,
                    borderRadius: 999,
                    border: 'none',
                    cursor: 'pointer',
                    background: engine.enabled ? 'var(--accent)' : 'var(--divider)',
                    position: 'relative',
                    transition: 'background 0.15s ease',
                  }}
                >
                  <span
                    style={{
                      position: 'absolute',
                      top: 2,
                      left: engine.enabled ? 18 : 2,
                      width: 18,
                      height: 18,
                      borderRadius: '50%',
                      background: 'var(--bg-card, #fff)',
                      transition: 'left 0.15s ease',
                    }}
                  />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
      {addOpen && (
        <Dialog
          title={t('localModels.mirrorAddTitle')}
          width={480}
          onClose={() => setAddOpen(false)}
          closeLabel={t('common.close')}
          footerRight={
            <>
              <button className="btn" onClick={() => setAddOpen(false)}>{t('common.cancel')}</button>
              <button className="btn btn-primary" onClick={() => void addPreset()} disabled={!canSubmitPreset}>
                <Plus size={13} />
                <span>{t('localModels.mirrorAdd')}</span>
              </button>
            </>
          }
        >
          <Field label={t('localModels.mirrorUrlLabel')} hint={t('localModels.mirrorUrlHint')}>
            <input
              className="input"
              style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)' }}
              value={draftUrl}
              onChange={(e) => setDraftUrl(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void addPreset(); }}
              placeholder="https://hf-mirror.com"
              spellCheck={false}
              autoFocus
            />
          </Field>
          <Field
            label={t('localModels.mirrorNameLabel')}
            hint={t('localModels.mirrorNameHint')}
            badge={
              <span style={{ marginLeft: 'auto', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
                {[...draftLabel].length}/{MIRROR_LABEL_MAX}
              </span>
            }
          >
            <input
              className="input"
              value={draftLabel}
              onChange={(e) => setDraftLabel(clampLabel(e.target.value))}
              onKeyDown={(e) => { if (e.key === 'Enter') void addPreset(); }}
              spellCheck={false}
            />
          </Field>
          {(draftUrlInvalid || draftDuplicate) && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
              <AlertTriangle size={12} />
              {draftDuplicate ? t('localModels.mirrorDuplicate') : t('localModels.mirrorUrlInvalid')}
            </span>
          )}
        </Dialog>
      )}
      <FilePickerModal
        open={pickerOpen}
        mode="dir"
        initialPath={dir || settings?.modelsDir}
        onPick={(p) => {
          setDir(p);
          setPickerOpen(false);
        }}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  );
};
