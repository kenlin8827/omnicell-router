/**
 * Outbound proxy — the endpoint-selection half of the capability, and the one
 * page for the whole outbound scope.
 *
 * The route selects the configuration being viewed. The active mode is shown
 * separately and changes only through a confirmed action. URL and core drafts
 * remain independent of the master switch and mode writes.
 *
 * Both surfaces write the same `proxy:` section of the config file, so a save
 * re-reads the document and merges only the fields owned here.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Plus, RotateCcw, Send, Save } from 'lucide-react';
import { InfoTip } from '../../components/InfoTip';
import { Switch } from '../../components/Switch';
import { SegGroup } from '../../components/SegGroup';
import { Dialog } from '../../components/Dialog';
import { useConfirm } from '../../components/ConfirmProvider';
import { MihomoPanel } from './MihomoPanel';
import { MIHOMO_EGRESS_PATH, mihomoTabPath, parseEgressRoute, coreErrorText } from './mihomo/shared';
import { api } from '../../lib/api';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../../components/ToastProvider';
import { ICON_SIZE } from '../../lib/icon-size';

type ProxyMode = 'url' | 'mihomo';

/** One named upstream dialer. `primary` marks the default row the egress resolver
 *  falls back to; exactly one is primary (the sanitizer enforces this on save,
 *  the radio below enforces it in the draft). URL userinfo carries per-endpoint
 *  auth (Proxy-Authorization / SOCKS RFC 1929) — ADR-0022 amendment. */
interface ProxyEndpoint {
  id?: string;
  name: string;
  url: string;
  primary?: boolean;
}

/** Loose on purpose: the rest of the section (mihomo block, patterns) belongs to
 *  sibling pages and must survive a save here byte-for-byte. Model-split routes
 *  (pattern → named endpoint) are model-side rules and live on the Model Egress Rules
 *  page, not here — this page owns endpoint controls only (ADR-0022 amendment). */
interface ProxyShape {
  enabled?: boolean;
  mode?: ProxyMode;
  url?: string;
  endpoints?: ProxyEndpoint[];
  mihomo?: Record<string, unknown>;
}

/** Geo bootstrap recovery state: the refused write is kept as `pending` so the
 *  dialog can replay it once the databases land. */
type GeoFix = {
  pending: Partial<ProxyShape>;
  phase: 'idle' | 'busy' | 'error';
  progress?: { file: string; downloaded: number; total: number };
  message?: string;
};

const fieldLabel: React.CSSProperties = {
  fontSize: 'var(--text-xs)',
  color: 'var(--text-dim)',
  marginBottom: '4px',
  display: 'block',
};

/** Shared height for the header toolbar controls: the standard `md` tier
 *  (36px, same as `.btn` / `.input` / `--control-h-md`). Pinned on the switch's
 *  row and the mode SegGroup so they stay edge-aligned; matches the panel's own
 *  `md` switches and fields rather than sitting a step short of them. The `md`
 *  switch body (30px) is centred inside that frame. */
const TOOLBAR_CONTROL_HEIGHT = 36;

/** Endpoint names share the mihomo group-name rule so route targets can be
 *  matched in either mode. Previously saved names remain editable. */
const ENDPOINT_NAME_RE = /^[^,\u0000-\u001f\u007f\uD800-\uDFFF]{1,64}$/u;

export const EgressPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const { '*': splat } = useParams();
  const [proxy, setProxy] = useState<ProxyShape | null>(null);
  const proxyRef = useRef<ProxyShape | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const [mihomoVisited, setMihomoVisited] = useState(false);
  const [mihomoDirty, setMihomoDirty] = useState(true);
  const initialRoute = useRef(false);
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  const saveChain = useRef<Promise<void>>(Promise.resolve());
  const inflight = useRef(0);
  // Lower-cased names present in the last saved config: those are grandfathered
  // even if they predate the charset rule (see ENDPOINT_NAME_RE).
  const savedNames = useRef<Set<string>>(new Set());

  // Only the fields this page owns enter the dirty check: a node selection saved
  // in the proxy core panel must not light up "unsaved changes" here.
  const keyOf = (p: ProxyShape) =>
    JSON.stringify({
      url: p.url ?? '',
      // Canonical fields: the sanitizer drops `primary: false`, so a raw
      // JSON.stringify would keep a just-saved draft looking dirty.
      endpoints: (p.endpoints ?? []).map(e => ({
        id: e.id ?? '',
        name: e.name ?? '',
        url: e.url ?? '',
        primary: e.primary === true,
      })),
    });
  const draftKey = proxy ? keyOf(proxy) : null;
  const dirty = savedKey !== null && draftKey !== null && savedKey !== draftKey;

  // Pull the persisted proxy block into the draft. Shared by the initial mount
  // and the discard-changes button, so a reset always lands on what the server
  // actually holds (including its normalization), never a stale local snapshot.
  const reload = () => {
    setReloading(true);
    api.getConfig().then(cfg => {
      const next = (cfg.proxy || {}) as ProxyShape;
      // Normalize on read: the legacy 'manual' spelling and an omitted mode
      // both mean URL mode (the backend sanitizer does the same).
      next.mode = next.mode === 'mihomo' ? 'mihomo' : 'url';
      savedNames.current = new Set((next.endpoints ?? []).map(e => e.name.trim().toLowerCase()));
      proxyRef.current = next;
      setProxy(next);
      setSavedKey(keyOf(next));
    }).catch(console.error).finally(() => {
      setReloading(false);
      setLoading(false);
    });
  };

  useEffect(() => { reload(); }, []);

  // The route selects what is being viewed, independently of the active mode.
  useEffect(() => {
    if (loading || !proxy) return;
    const route = parseEgressRoute(splat);
    if (!initialRoute.current) {
      initialRoute.current = true;
      if (route.kind === 'root' && proxy.mode === 'mihomo') {
        navigate(mihomoTabPath('dashboard'), { replace: true });
        return;
      }
    }
    if (route.kind === 'mihomo') {
      setMihomoVisited(true);
      if (route.legacy) navigate(mihomoTabPath(route.tab), { replace: true });
    } else if (route.kind !== 'root') {
      navigate(mihomoTabPath('dashboard'), { replace: true });
    }
  }, [loading, proxy, splat, navigate]);

  const patch = (partial: Partial<ProxyShape>) => {
    const next = { ...(proxyRef.current || {}), ...partial };
    proxyRef.current = next;
    setProxy(next);
  };

  // Each operation writes only its own fields, merged into a fresh document.
  const persist = (partial: Partial<ProxyShape>, notify: boolean) => {
    if (!proxyRef.current) return;
    inflight.current += 1;
    setSaving(true);
    saveChain.current = saveChain.current.then(async () => {
      try {
        const cfg = await api.getConfig();
        const latest = (cfg.proxy || {}) as ProxyShape;
        const next: ProxyShape = { ...latest, mode: latest.mode === 'mihomo' ? 'mihomo' : 'url', ...partial };
        const res = await api.saveConfig({ proxy: next });
        const committed: Partial<ProxyShape> = {};
        if ('enabled' in partial) committed.enabled = partial.enabled;
        if ('mode' in partial) committed.mode = partial.mode;
        patch(committed);
        if ('url' in partial || 'endpoints' in partial) {
          // The server returns the sanitized proxy it actually stored: baseline
          // against that, so a row the sanitizer dropped stays visibly dirty
          // instead of being reported as saved until the next reload.
          const saved = (res && typeof res === 'object' && 'proxy' in res && res.proxy && typeof res.proxy === 'object')
            ? (res.proxy as ProxyShape)
            : next;
          savedNames.current = new Set((saved.endpoints ?? []).map(e => e.name.trim().toLowerCase()));
          setSavedKey(keyOf(saved));
        }
        if (notify) toast.success(t('proxy.savedNotice'));
      } catch (err: any) {
        if (err?.code === 'geo-missing') {
          setGeoFix({ pending: { ...partial }, phase: 'idle' });
        } else {
          toast.error(coreErrorText(err, t) ?? (err?.message ? String(err.message) : String(err)));
        }
      } finally {
        inflight.current -= 1;
        if (inflight.current === 0) setSaving(false);
      }
    });
  };

  const handleSave = () => {
    const draft = proxyRef.current;
    // Always send `endpoints` (an explicit `[]` clears the stored list): an
    // absent key leaves the previous rows in place through mergeProxyConfig.
    if (draft) persist({ url: draft.url ?? '', endpoints: draft.endpoints ?? [] }, true);
  };

  // --- Geo bootstrap recovery (ADR-0022) --------------------------------------
  // Fetches the geo databases over the machine route (never needs the core),
  // then replays the write the server refused with `geo-missing`.
  const [geoFix, setGeoFix] = useState<GeoFix | null>(null);
  const geoAbort = useRef<AbortController | null>(null);

  const closeGeoFix = () => {
    geoAbort.current?.abort();
    geoAbort.current = null;
    setGeoFix(null);
  };

  const runGeoFix = async () => {
    if (!geoFix || geoFix.phase === 'busy') return;
    const pending = geoFix.pending;
    setGeoFix({ ...geoFix, phase: 'busy', progress: undefined, message: undefined });
    const ctrl = new AbortController();
    geoAbort.current = ctrl;
    try {
      const result = await api.downloadMihomoGeo('machine', {
        signal: ctrl.signal,
        onProgress: (file, downloaded, total) =>
          setGeoFix(g => (g ? { ...g, phase: 'busy', progress: { file, downloaded, total } } : g)),
      });
      if (result.ok && result.present) {
        setGeoFix(null);
        toast.success(t('proxy.geoSyncDone'));
        persist(pending, false);
      } else {
        setGeoFix(g => (g ? { ...g, phase: 'error', message: coreErrorText(result, t) || result.error || t('proxy.geoFixFailed') } : g));
      }
    } catch (err: any) {
      if (ctrl.signal.aborted) return; // closed mid-download — the dialog is gone
      setGeoFix(g => (g ? { ...g, phase: 'error', message: coreErrorText(err, t) ?? (err?.message ? String(err.message) : String(err)) } : g));
    } finally {
      if (geoAbort.current === ctrl) geoAbort.current = null;
    }
  };

  if (loading || !proxy) {
    return <div style={{ color: 'var(--text-dim)' }}>{t('common.loading')}</div>;
  }

  const mode: ProxyMode = proxy.mode === 'mihomo' ? 'mihomo' : 'url';
  const showMihomo = parseEgressRoute(splat).kind === 'mihomo';
  const viewedMode: ProxyMode = showMihomo ? 'mihomo' : 'url';
  const targetDirty = showMihomo ? mihomoDirty : dirty;

  const handleMode = (v: string) => {
    navigate(v === 'mihomo' ? mihomoTabPath('dashboard') : MIHOMO_EGRESS_PATH);
  };

  const activateMode = async () => {
    if (saving || targetDirty || viewedMode === mode) return;
    const accepted = await confirm({
      title: t('proxy.activateModeTitle'),
      description: t('proxy.activateModeConfirm', {
        from: t(mode === 'url' ? 'proxy.modeUrl' : 'proxy.modeMihomo'),
        to: t(viewedMode === 'url' ? 'proxy.modeUrl' : 'proxy.modeMihomo'),
      }),
      confirmLabel: t('proxy.activateMode'),
      warning: true,
    });
    if (accepted) persist({ mode: viewedMode }, false);
  };

  // --- Named-endpoint editor (ADR-0022 amendment) -------------------------------
  // Edits the in-memory draft only; the single Save button flushes it through
  // `persist`. Endpoints supersede the legacy `url` field when non-empty (the
  // egress resolver prefers the primary row). Stays in the gateway config domain
  // — never written into the mihomo core config. Model-split routes that bind a
  // pattern to one of these named endpoints live on the Model Egress Rules page.
  const endpoints = proxy.endpoints ?? [];

  const newEndpointId = () => `ep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  const setEndpoints = (list: ProxyEndpoint[]) => patch({ endpoints: list.length ? list : undefined });

  const addEndpoint = () => {
    setEndpoints([
      ...endpoints,
      { id: newEndpointId(), name: '', url: '', primary: endpoints.length === 0 },
    ]);
  };

  const updateEndpoint = (i: number, partial: Partial<ProxyEndpoint>) => {
    setEndpoints(endpoints.map((e, idx) => (idx === i ? { ...e, ...partial } : e)));
  };

  const removeEndpoint = (i: number) => {
    const removed = endpoints[i];
    const next = endpoints.filter((_, idx) => idx !== i);
    // Keep exactly one primary: if the primary row was removed, promote the first.
    if (removed?.primary && next.length) next[0] = { ...next[0], primary: true };
    setEndpoints(next);
  };

  const setPrimary = (i: number) => {
    setEndpoints(endpoints.map((e, idx) => ({ ...e, primary: idx === i })));
  };

  // Name check (see ENDPOINT_NAME_RE): missing, out-of-charset, or duplicated
  // names block Save; an untouched legacy name only warns — it was written
  // before the shared-charset rule and stays valid until edited. Duplicates
  // block because route matching (and the sanitizer's dedupe) ignore case: two
  // rows named `Tokyo`/`tokyo` would collapse to one on save, leaving the
  // console showing a row that never persisted.
  type NameIssue = 'missing' | 'charset' | 'legacy' | 'duplicate';
  const nameCounts = new Map<string, number>();
  for (const ep of endpoints) {
    const k = ep.name.trim().toLowerCase();
    if (k) nameCounts.set(k, (nameCounts.get(k) ?? 0) + 1);
  }
  const nameIssueOf = (raw: string): NameIssue | null => {
    const n = raw.trim();
    if (!n) return 'missing';
    if ((nameCounts.get(n.toLowerCase()) ?? 0) > 1) return 'duplicate';
    if (ENDPOINT_NAME_RE.test(n)) return null;
    return savedNames.current.has(n.toLowerCase()) ? 'legacy' : 'charset';
  };
  const rowIssues = endpoints.map(ep => nameIssueOf(ep.name));
  const isBlockedIssue = (issue: NameIssue | null) => issue === 'missing' || issue === 'charset' || issue === 'duplicate';
  const blockedNames = rowIssues.some(isBlockedIssue);

  return (
    <div
      className="card"
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: '18px', overflow: 'hidden' }}
    >
      {/* The switch controls the proxy; the selector only changes the view. */}
      <div
        className="card-header"
        style={{ marginBottom: 0, flexShrink: 0, gap: '16px', flexWrap: 'wrap', justifyContent: 'flex-start' }}
      >
        <div className="card-title">
          <Send size={ICON_SIZE['lg']} color="var(--accent)" />
          <span>{t('proxy.title')}</span>
        </div>
        <div className="egress-toolbar" style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <label
            style={{ display: 'inline-flex', alignItems: 'center', gap: '10px', height: TOOLBAR_CONTROL_HEIGHT, cursor: 'pointer' }}
          >
            <span aria-hidden="true" className={`switch-state${proxy.enabled ? ' on' : ''}`}>
              {t(proxy.enabled ? 'proxy.stateOn' : 'proxy.stateOff')}
            </span>
            <Switch
              checked={proxy.enabled ?? false}
              disabled={saving}
              onChange={v => persist({ enabled: v }, false)}
            />
          </label>
        </div>
        {/* MihomoPanel portals its live-node pill here, at the header's leading
            edge: controls stay left, status answers on the right. */}
        {showMihomo && (
          <div
            ref={setHeaderSlot}
            style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', minWidth: 0, maxWidth: '100%' }}
          />
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', flexShrink: 0, paddingBottom: '12px', borderBottom: '1px solid var(--divider)' }}>
        <SegGroup
          size="md"
          value={viewedMode}
          onChange={handleMode}
          height={TOOLBAR_CONTROL_HEIGHT}
          options={[
            { value: 'url', label: t('proxy.modeUrl'), count: mode === 'url' ? <> {t('proxy.currentModeBadge')}</> : undefined },
            { value: 'mihomo', label: t('proxy.modeMihomo'), count: mode === 'mihomo' ? <> {t('proxy.currentModeBadge')}</> : undefined },
          ]}
        />
        <InfoTip text={t('proxy.saveHintMode')} />
        {viewedMode !== mode && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginLeft: 'auto' }}>
            {targetDirty && <span role="status" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.saveBeforeActivate')}</span>}
            <button className="btn" onClick={() => void activateMode()} disabled={saving || targetDirty}>
              {t('proxy.activateMode')}
            </button>
          </div>
        )}
      </div>

      {(mihomoVisited || showMihomo) && (
        <div style={{ display: showMihomo ? 'flex' : 'none', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          <MihomoPanel mode={mode} headerSlot={showMihomo ? headerSlot : undefined} onDirtyChange={setMihomoDirty} hidden={!showMihomo} />
        </div>
      )}
      <div style={{ display: showMihomo ? 'none' : 'flex', flexDirection: 'column', gap: '18px', maxWidth: '760px', paddingTop: '6px', overflow: 'auto' }}>
          {/* Legacy single-URL field: still the active default when no named
              endpoints exist; otherwise it is a fallback only the resolver uses
              when an endpoint name cannot be resolved. */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <label style={fieldLabel}>{t('proxy.url')}</label>
            <input
              type="text"
              placeholder="http://user:pass@127.0.0.1:7890 · socks5://user:pass@127.0.0.1:1080"
              value={proxy.url || ''}
              onChange={e => patch({ url: e.target.value })}
              className="input"
            />
            {endpoints.length > 0 && (
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {t('proxy.urlSupersededHint')}
              </span>
            )}
          </div>

          {/* Named endpoints table — one primary radio marks the default row. */}
          <div className="egress-endpoints">
            <div className="egress-endpoints-heading">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ ...fieldLabel, marginBottom: 0 }}>{t('proxy.endpoints')}</span>
                <InfoTip text={t('proxy.endpointsHint')} />
              </div>
              <button className="btn btn-sm" onClick={addEndpoint}>
                <Plus size={ICON_SIZE.sm} />
                <span>{t('proxy.endpointAdd')}</span>
              </button>
            </div>
            {endpoints.length === 0 && (
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {t('proxy.endpointsEmpty')}
              </span>
            )}
            {endpoints.map((ep, i) => (
              <div
                key={ep.id || i}
                style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}
              >
              <div className="egress-endpoint-row">
                <input
                  type="radio"
                  name="proxy-endpoint-primary"
                  checked={!!ep.primary}
                  onChange={() => setPrimary(i)}
                  title={t('proxy.endpointPrimary')}
                  aria-label={t('proxy.endpointPrimary')}
                  style={{ cursor: 'pointer' }}
                />
                <input
                  type="text"
                  className="input"
                  placeholder={t('proxy.endpointName')}
                  value={ep.name}
                  onChange={e => updateEndpoint(i, { name: e.target.value })}
                  aria-invalid={isBlockedIssue(rowIssues[i]) || undefined}
                  title={rowIssues[i]
                    ? t(rowIssues[i] === 'duplicate' ? 'proxy.endpointNameDuplicate' : 'proxy.endpointNameInvalid')
                    : undefined}
                  style={isBlockedIssue(rowIssues[i]) ? { borderColor: 'var(--accent-rose, var(--danger))' } : undefined}
                />
                <input
                  type="text"
                  className="input egress-endpoint-url"
                  placeholder="http://user:pass@host:port · socks5://user:pass@host:port"
                  value={ep.url}
                  onChange={e => updateEndpoint(i, { url: e.target.value })}
                />
                <button
                  className="btn"
                  onClick={() => removeEndpoint(i)}
                  title={t('proxy.endpointRemove')}
                  aria-label={t('proxy.endpointRemove')}
                  style={{ padding: '0 8px' }}
                >
                  ×
                </button>
              </div>
                {/* The offending row carries its own hint — a table-wide line far
                    below does not say which name is the problem. */}
                {rowIssues[i] && (
                  <span
                    role="status"
                    style={{
                      fontSize: 'var(--text-xs)',
                      color: isBlockedIssue(rowIssues[i]) ? 'var(--accent-rose, var(--danger))' : 'var(--text-dim)',
                    }}
                  >
                    {t(rowIssues[i] === 'duplicate' ? 'proxy.endpointNameDuplicate' : 'proxy.endpointNameInvalid')}
                  </span>
                )}
              </div>
            ))}
          </div>

          <div className="egress-url-actions">
            <button className="btn btn-primary" onClick={() => void handleSave()} disabled={saving || !dirty || blockedNames}>
              <Save size={ICON_SIZE['sm']} />
              <span>{t('proxy.saveSettings')}</span>
            </button>
            {/* Only shown while there is something to discard — no mystery-disabled button. */}
            {dirty && (
              <button className="btn" onClick={reload} disabled={reloading || saving} title={t('proxy.discardHint')}>
                <RotateCcw size={ICON_SIZE['sm']} />
                <span>{t('proxy.discardChanges')}</span>
              </button>
            )}
            {dirty && <InfoTip variant="warning" text={t('proxy.unsaved')} />}
          </div>
        </div>

      {geoFix && (
        <Dialog
          title={t('proxy.geoFixTitle')}
          onClose={closeGeoFix}
          closeLabel={t('common.close')}
          closeDisabled={geoFix.phase === 'busy'}
          backdropClose={geoFix.phase !== 'busy'}
          width={480}
          footerRight={
            <>
              <button className="btn" onClick={closeGeoFix} disabled={geoFix.phase === 'busy'}>
                <span>{t('common.cancel')}</span>
              </button>
              <button className="btn btn-primary" onClick={() => void runGeoFix()} disabled={geoFix.phase === 'busy'}>
                <span>{t('proxy.geoFixAction')}</span>
              </button>
            </>
          }
        >
          <p style={{ margin: '0 0 10px' }}>{t('proxy.geoFixBody')}</p>
          {geoFix.phase === 'busy' && geoFix.progress && (
            <div role="status">
              {t('proxy.geoSyncDownloading', { file: geoFix.progress.file })}{' '}
              {geoFix.progress.total > 0
                ? `${Math.min(100, Math.round((geoFix.progress.downloaded / geoFix.progress.total) * 100))}%`
                : `${(geoFix.progress.downloaded / 1048576).toFixed(1)} MB`}
            </div>
          )}
          {geoFix.phase === 'error' && (
            <div role="alert" style={{ color: 'var(--accent-rose, var(--danger))' }}>{geoFix.message}</div>
          )}
        </Dialog>
      )}
    </div>
  );
};
