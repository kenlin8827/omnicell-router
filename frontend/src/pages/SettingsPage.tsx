import React, { useState, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Sliders, Save, Check, Globe, Archive, ShieldCheck, LogOut, ChevronDown, ChevronRight, ChevronUp, Cpu, Waypoints, AtSign, BookOpen, Zap, LayoutGrid, MessagesSquare, Github, Plus, X, Gauge, Timer } from 'lucide-react';
import { api } from '../lib/api';
import type { WebAuthConfigView, GithubTokenView } from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { useToast } from '../components/ToastProvider';
import { useConfirm } from '../components/ConfirmProvider';
import { Switch } from '../components/Switch';
import { ModelPicker } from '../components/ModelPicker';
import { SegGroup } from '../components/SegGroup';
import { InfoTip } from '../components/InfoTip';
import { Dialog } from '../components/Dialog';
import { SecretInput } from '../components/SecretInput';
import {
  DEFAULT_MAX_BODY_BYTES, DEFAULT_DIRECTIVE_PREFIX, DEFAULT_GATEWAY_PORT, DEFAULT_GATEWAY_MAX_BODY_BYTES, DEFAULT_ADMIN_MAX_BODY_BYTES, BODY_LIMIT_MIN_BYTES, BODY_LIMIT_MAX_BYTES, DEFAULT_AUTO_RESYNC_FOLLOW_CATALOGS, DEFAULT_ROUTING_EFFORT_FALLBACK, DEFAULT_ROUTING_CAPABILITY_PIN_SWITCH, DEFAULT_ROUTING_CAPABILITY_MEDIA_FALLBACK,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_SYSTEMONE_CHAIN_TIMEOUT_MS,
  SYSTEMONE_CHAIN_TIMEOUT_MAX_MS,
  SYSTEMONE_CHAIN_TIMEOUT_MIN_MS,
  DEFAULT_FAILOVER_WINDOW_MS,
  FAILOVER_WINDOW_MIN_MS,
  FAILOVER_WINDOW_MAX_MS,
  DEFAULT_INPLACE_RETRY_MAX_ATTEMPTS,
  INPLACE_RETRY_MAX_ATTEMPTS_MAX,
  DEFAULT_INPLACE_RETRY_BACKOFF_MS,
  INPLACE_RETRY_BACKOFF_MAX_MS,
} from '../lib/defaults';
import { readNavPreference, writeNavPreference, type NavPreference, type NavStyleId } from '../lib/navStyle';
import { GITHUB_MIRROR_PRESETS, GITHUB_MIRRORS_MAX, normalizeGithubMirrorInput } from '../lib/github-mirrors';
import { ICON_SIZE } from '../lib/icon-size';

// UI mirror of the backend's resolveDirectivePrefix (backend/src/pipeline/
// directives.ts) — the console must display the SAME fallback the gateway
// applies, without a round-trip. Keep in sync with the backend validator.
const DIRECTIVE_PREFIX_SHAPE = /^@[a-z0-9][a-z0-9._:-]*$/;
function resolveDirectivePrefixUi(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_DIRECTIVE_PREFIX;
  const p = raw.trim().toLowerCase();
  if (p.length < 3 || p.length > 32) return DEFAULT_DIRECTIVE_PREFIX;
  if (!DIRECTIVE_PREFIX_SHAPE.test(p)) return DEFAULT_DIRECTIVE_PREFIX;
  if (!/[-._:]$/.test(p)) return DEFAULT_DIRECTIVE_PREFIX;
  return p;
}

export const SettingsPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const confirmDialog = useConfirm();
  // Deep link from another surface (e.g. the sessions transcript dialog's
  // "no transcript" hint jumps here with ?section=snapshots) — scroll to the
  // named section once the config has painted, since the section only exists
  // after `loading` clears.
  const [searchParams] = useSearchParams();
  const sectionParam = searchParams.get('section');
  const [config, setConfig] = useState<any>(null);
  // GitHub mirror list — presets + custom input append to this ordered list
  // (strongest first); the whole list rides the header save. `mirrorDraft` is
  // the custom-entry box only, cleared as soon as the entry is added.
  const [mirrorDraft, setMirrorDraft] = useState('');
  // Per-mirror probe results from the explicit test button (ADR-0048): never
  // auto-run on load; each click re-measures every preset and enabled mirror.
  const [mirrorProbing, setMirrorProbing] = useState(false);
  const [mirrorProbes, setMirrorProbes] = useState<Record<string, { ok: boolean; ms: number; error?: string; code?: number }>>({});
  // Raw text of the two outbound-identity lists — a derived value would eat
  // the newline the operator just pressed and make the editor unusable.
  const [ciStripText, setCiStripText] = useState('');
  const [ciAppendText, setCiAppendText] = useState('');
  const [loading, setLoading] = useState(true);
  const [savedNotice, setSavedNotice] = useState(false);
  // Archive-policy collapsible — set-once values, collapsed by default
  const [policyOpen, setPolicyOpen] = useState(false);
  // `@ocr-*` directive cheat-sheet dialog (opened from the namespace group)
  const [showDirCheat, setShowDirCheat] = useState(false);
  // GitHub mirror picker dialog — presets/custom entry live here so the
  // settings card stays compact; the active list (if any) stays on the card.
  const [mirrorsOpen, setMirrorsOpen] = useState(false);
  // Chain-probe in flight (the picker's "test" button).
  const [probing, setProbing] = useState(false);
  // Navigation style — browser-local like the theme, so this card applies on
  // change and stays out of the config save.
  const [navPreference, setNavPreference] = useState<NavPreference>(readNavPreference);
  const applyNavPreference = (patch: Partial<NavPreference>) => setNavPreference(writeNavPreference(patch));

  // Console webAuth (dedicated endpoints, NOT part of the whole-config save —
  // the password is hashed server-side and never round-trips through the UI)
  const [waConfig, setWaConfig] = useState<WebAuthConfigView | null>(null);
  const [waEnabled, setWaEnabled] = useState(false);
  const [waUsername, setWaUsername] = useState('');
  // Load-time snapshot of the two server-owned fields, used ONLY to render the
  // dirty badge: without it a pending change looks identical to a saved one,
  // and this block's save is the only writer (see handleSave).
  const [waBase, setWaBase] = useState<{ enabled: boolean; username: string } | null>(null);
  const [waPassword, setWaPassword] = useState('');
  const [waPassword2, setWaPassword2] = useState('');
  const [waSaving, setWaSaving] = useState(false);
  // GitHub integration credential — a neutral API secret stored by its own
  // endpoint on the header save (the typed draft rides saveGithubToken inside
  // handleSave; never part of the config payload; display-safe view only).
  const [ghToken, setGhToken] = useState<GithubTokenView | null>(null);
  const [ghTokenDraft, setGhTokenDraft] = useState('');
  const [ghTokenSaving, setGhTokenSaving] = useState(false);

  useEffect(() => {
    api.getConfig().then(data => {
      setConfig(data);
      // The migration materialises the shipped defaults on disk, so whatever
      // is here IS what the gateway does — no hidden fallback to pre-fill.
      setCiStripText((Array.isArray(data?.clientIdentity?.stripRequestHeaders) ? data.clientIdentity.stripRequestHeaders : []).join('\n'));
      setCiAppendText((Array.isArray(data?.clientIdentity?.appendRequestHeaders) ? data.clientIdentity.appendRequestHeaders : []).join('\n'));
      setLoading(false);
    }).catch(console.error);
    api.getGithubToken().then(setGhToken).catch(console.error);
    api.getWebAuthConfig().then(res => {
      setWaConfig(res.webAuth);
      setWaEnabled(res.webAuth.enabled);
      setWaUsername(res.webAuth.username);
      setWaBase({ enabled: res.webAuth.enabled, username: res.webAuth.username });
    }).catch(console.error);
  }, []);

  // Honour a `?section=` deep link once the content is on screen. Runs when
  // `loading` flips so it lands AFTER the section exists; the param is read
  // again here (not captured) so a later navigation re-triggers it. Declared
  // with the other hooks — the render below early-returns while `loading`, so
  // a hook placed past that exit would run one fewer time on the first render
  // and React would throw "Rendered more hooks than during the previous render".
  useEffect(() => {
    if (loading || !sectionParam) return;
    const el = document.getElementById(`settings-${sectionParam}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.classList.remove('jump-flash');
    void el.offsetWidth;
    el.classList.add('jump-flash');
  }, [loading, sectionParam]);

  // Pending-change detection for the Console Access block. The password field
  // counts as dirty as soon as it holds text (it never round-trips, so there is
  // no stored value to compare against).
  const waDirty = waBase !== null && (
    waEnabled !== waBase.enabled ||
    waUsername.trim() !== waBase.username.trim() ||
    waPassword !== ''
  );

  const handleWebAuthSave = async () => {
    if (!waConfig || waSaving || !waDirty) return;
    try {
      if (waEnabled && waPassword === '' && !waConfig.hasPassword) {
        toast.error(t('settings.waPasswordRequired'));
        return;
      }
      // A password can also be saved with login OFF — it still gates raw-key
      // copy on the Providers page, so its checks apply whenever it is entered.
      if (waPassword !== '') {
        if (waPassword !== waPassword2) {
          toast.error(t('settings.waMismatch'));
          return;
        }
        if (waPassword.length < 6) {
          toast.error(t('settings.waTooShort'));
          return;
        }
      }
      setWaSaving(true);
      await api.updateWebAuthConfig({
        enabled: waEnabled,
        username: waUsername.trim(),
        ...(waPassword !== '' ? { password: waPassword } : {}),
      });
      if (waEnabled && waPassword !== '') {
        // Silent self-login: the gate just activated and this browser has no
        // session cookie yet — without it the reload below would lock us out.
        try {
          await api.login(waUsername.trim(), waPassword);
        } catch { /* the login screen will simply show after reload */ }
      }
      toast.success(t('settings.waSaved'));
      window.location.reload();
    } catch (err: any) {
      toast.error(err?.message || t('common.saveFailed'));
    } finally {
      setWaSaving(false);
    }
  };

  const handleWebAuthLogout = async () => {
    const ok = await confirmDialog({
      title: t('settings.waLogoutConfirmTitle'),
      description: t('settings.waLogoutConfirmDesc'),
      confirmLabel: t('settings.waLogout'),
    });
    if (!ok) return;
    try {
      await api.logout();
    } finally {
      window.location.reload();
    }
  };

  const clearGithubToken = async () => {
    setGhTokenSaving(true);
    try {
      setGhToken(await api.updateGithubToken(''));
      setGhTokenDraft('');
      toast.success(t('settings.savedNotice'));
    } catch (err: any) {
      toast.error(t('common.failed') + (err?.message || ''));
    } finally {
      setGhTokenSaving(false);
    }
  };

  // Ordered GitHub mirror list (strongest first). Presets and custom entries
  // are just UI conveniences over `config.github.mirrors`; nothing is enabled
  // until the operator adds it, and the header save persists the whole list.
  const ghMirrors: string[] = Array.isArray(config?.github?.mirrors)
    ? config.github.mirrors.filter((m: unknown): m is string => typeof m === 'string')
    : [];
  const setGithubMirrors = (next: string[]) => {
    setConfig((prev: any) => (prev ? { ...prev, github: { ...(prev.github ?? {}), mirrors: next } } : prev));
  };
  const addGithubMirror = (raw: string): boolean => {
    const normalized = normalizeGithubMirrorInput(raw);
    if (!normalized) {
      toast.error(t('settings.githubMirrorsInvalid'));
      return false;
    }
    if (ghMirrors.includes(normalized)) return true;
    if (ghMirrors.length >= GITHUB_MIRRORS_MAX) {
      toast.error(t('settings.githubMirrorsMax'));
      return false;
    }
    setGithubMirrors([...ghMirrors, normalized]);
    return true;
  };
  const removeGithubMirror = (url: string) => {
    setGithubMirrors(ghMirrors.filter(m => m !== url));
  };
  const moveGithubMirror = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= ghMirrors.length) return;
    const next = [...ghMirrors];
    [next[index], next[target]] = [next[target], next[index]];
    setGithubMirrors(next);
  };
  /** Server-side latency/availability probe for presets + enabled mirrors. */
  const testGithubMirrors = async () => {
    const targets = Array.from(new Set([...GITHUB_MIRROR_PRESETS, ...ghMirrors]));
    setMirrorProbing(true);
    setMirrorProbes(prev => {
      const next = { ...prev };
      for (const url of targets) delete next[url];
      return next;
    });
    await Promise.all(targets.map(async url => {
      try {
        const r = await api.probeGithubMirror(url);
        setMirrorProbes(prev => ({
          ...prev,
          [url]: { ok: !!r.ok, ms: r.ms ?? 0, error: r.error, code: r.code },
        }));
      } catch (err) {
        setMirrorProbes(prev => ({
          ...prev,
          [url]: { ok: false, ms: 0, error: err instanceof Error ? err.message : 'probe failed' },
        }));
      }
    }));
    setMirrorProbing(false);
  };

  const handleSave = async () => {
    if (waDirty) {
      const ok = await confirmDialog({
        title: t('settings.waTopSaveConfirmTitle'),
        description: t('settings.waUnsavedHint'),
        warning: true,
        confirmLabel: t('common.confirm'),
      });
      if (!ok) return;
    }
    try {
      // Console Access (webAuth) is owned EXCLUSIVELY by the dedicated
      // /api/admin/auth/config endpoint: the password is hashed server-side and
      // never round-trips, and the generic path cannot validate "enabled implies
      // a stored hash" (validateWebAuthStartup only runs at boot). Posting a
      // stale page snapshot here would overwrite enabled/username and can brick
      // the console permanently (enabled + no hash = unmatchable login, then a
      // hard boot failure). Strip it — saveConfig preserves the on-disk node.
      const payload: Record<string, unknown> = { ...config };
      delete payload.webAuth;
      await api.saveConfig(payload);
      // The GitHub token is a neutral secret in its own store (github.json),
      // not a config key — a typed draft rides this same header save through
      // its dedicated endpoint instead of a per-field button. An empty box
      // means "keep current" (same contract as the HuggingFace token field).
      const draft = ghTokenDraft.trim();
      if (draft) {
        setGhTokenSaving(true);
        try {
          setGhToken(await api.updateGithubToken(draft));
          setGhTokenDraft('');
        } finally {
          setGhTokenSaving(false);
        }
      }
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 3000);
    } catch (err: any) {
      toast.error(t('common.failed') + err.message);
    }
  };

  if (loading || !config) {
    return <div style={{ color: 'var(--text-dim)' }}>Loading...</div>;
  }

  // The capture master (requestCapture.enabled) is the SINGLE gate: on =
  // full-chain capture everywhere, including /v1/systemone (client pair +
  // the gateway's upstream pair, plus the judge decision pair). Subordinate
  // sections render ONLY while the master is on — the off state stays a
  // single compact row.
  const captureOn = config.requestCapture?.enabled ?? false;
  // Global thinking-level matching (ADR-0011): a serving model that does not
  // declare the requested level is matched by this policy — for EVERY request
  // (direct model ids included), not only auto routing. Lives here because it
  // is gateway-wide model behavior, not an auto-only routing knob.
  const effortFallback = config.routing?.effortFallback ?? DEFAULT_ROUTING_EFFORT_FALLBACK;
  const effortFallbackHint =
    effortFallback === 'up'
      ? 'settings.effortFallbackHintUp'
      : effortFallback === 'nearest'
        ? 'settings.effortFallbackHintNearest'
        : 'settings.effortFallbackHintDown';
  const capabilityPinSwitch = config.routing?.capabilityPinSwitch ?? DEFAULT_ROUTING_CAPABILITY_PIN_SWITCH;
  const capabilityPinSwitchHint =
    capabilityPinSwitch === 'auto'
      ? 'settings.capabilityPinSwitchHintAuto'
      : 'settings.capabilityPinSwitchHintConfirm';
  const capabilityMediaFallback = config.routing?.capabilityMediaFallback ?? DEFAULT_ROUTING_CAPABILITY_MEDIA_FALLBACK;
  const capabilityMediaFallbackHint =
    capabilityMediaFallback === 'history_only'
      ? 'settings.capabilityMediaFallbackHintHistoryOnly'
      : capabilityMediaFallback === 'refuse'
        ? 'settings.capabilityMediaFallbackHintRefuse'
        : 'settings.capabilityMediaFallbackHintPlaceholder';

  // saveConfig posts the whole config and the backend shallow-merges each
  // top-level section, so every write rebuilds the COMPLETE requestCapture
  // node: defaults first, current section next, changed key LAST. Anything
  // left out of the object literal is dropped server-side.
  // (config is untyped `any` page-wide — api.getConfig returns the raw
  // RouterConfig envelope; see frontend/src/lib/api.ts.)
  const patchRequestCapture = (patch: Record<string, unknown>) => setConfig({
    ...config,
    requestCapture: {
      retentionDays: DEFAULT_RETENTION_DAYS,
      maxTotalMB: 2048,
      maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
      maxSessionMB: 512,
      storeMedia: true,
      ...(config.requestCapture || {}),
      ...patch,
    },
  });
  // Session-snapshot handoff store (SessionSnapshotConfig, ADR-0038): same
  // whole-node discipline as requestCapture — the backend shallow-merges each
  // top-level section, so every write rebuilds the complete node.
  const patchSessionSnapshots = (patch: Record<string, unknown>) => setConfig({
    ...config,
    sessionSnapshots: {
      enabled: true,
      retentionDays: 30,
      maxTotalMB: 1024,
      maxTurnMB: 8,
      ...(config.sessionSnapshots || {}),
      ...patch,
    },
  });
  // Outbound client identity (ClientIdentityConfig, ADR-0052). Whole-node
  // discipline again. An empty list is written as an empty array, never
  // omitted: there is no runtime fallback, so "strip nothing" must be a value
  // the operator can actually save.
  const patchClientIdentity = (patch: Record<string, unknown>) => setConfig({
    ...config,
    clientIdentity: {
      ...(config.clientIdentity || {}),
      ...patch,
    },
  });
  // Same whole-node discipline for `bodyLimits` (BodyLimitsConfig, ADR-0008). The
  // fields are edited in MiB and stored in bytes — the unit the gateway answers
  // 413 with and the unit config.yaml carries. Boot-frozen by Fastify's
  // registration-time bodyLimit read, so the save reports restartRequired.
  const patchBodyLimits = (patch: Record<string, unknown>) => setConfig({
    ...config,
    bodyLimits: {
      maxBytes: DEFAULT_GATEWAY_MAX_BODY_BYTES,
      adminMaxBytes: DEFAULT_ADMIN_MAX_BODY_BYTES,
      ...(config.bodyLimits || {}),
      ...patch,
    },
  });
  // The TOP-LEVEL `systemone` surface node (SystemoneSurfaceConfig) — a
  // different node from requestCapture.systemone above; same whole-node
  // discipline (spread-preserve, replace wholesale on write).
  const patchSystemoneSurface = (patch: Record<string, unknown>) => setConfig({
    ...config,
    systemone: { ...(config.systemone || {}), ...patch },
  });
  // Same whole-node discipline for `defaultModels` (DefaultModelsConfig) —
  // today only the console's internal translation model.
  const patchDefaultModels = (patch: Record<string, unknown>) => setConfig({
    ...config,
    defaultModels: { ...(config.defaultModels || {}), ...patch },
  });
  // Fires the REAL /v1/systemone fallback path (model omitted → systemone.defaultModel): the
  // System One picker's "test" affordance. Same explicit-click-spends contract as the translation
  // probe; a probe is a real surface request, so the capture ledger records it like any client's.
  const handleSysoneProbe = async () => {
    if (probing) return;
    setProbing(true);
    try {
      const probe = await api.systemoneProbe(config.systemone?.defaultModel ?? '');
      if (probe.ok && probe.model) {
        toast.success(t('settings.sysoneProbeOk', { model: probe.model, ms: String(probe.latencyMs) }));
      } else {
        toast.error(t('settings.sysoneProbeFail', { errors: probe.error || probe.code || 'unknown' }));
      }
    } catch (err: any) {
      toast.error(err?.message || t('common.saveFailed'));
    } finally {
      setProbing(false);
    }
  };
  // Fires the REAL translation chain over a one-line payload (never cached): the picker's
  // "test" affordance. The click is the explicit consent to the one-call spend.
  const handleProbe = async () => {
    if (probing) return;
    setProbing(true);
    try {
      const probe = await api.translationProbe('en', config.defaultModels?.translation ?? '');
      if (probe.ok && probe.model) {
        toast.success(t('settings.probeOk', { model: probe.model, ms: String(probe.latencyMs) }));
      } else {
        const detail =
          probe.attempts?.filter(a => !a.ok).map(a => a.error).filter(Boolean).join(' | ')
          || probe.code
          || 'unknown';
        toast.error(t('settings.probeFail', { errors: detail }));
      }
    } catch (err: any) {
      toast.error(err?.message || t('common.saveFailed'));
    } finally {
      setProbing(false);
    }
  };
  // Same whole-node discipline for `routeEntries` (ADR-0011 experience table
  // gate) — hot-applied server-side via applyRouteEntriesConfig on every save.
  // Same whole-node discipline for `directives` (ADR-0011 escalation surface):
  // hot-applied server-side via applyDirectivesConfig on every save.
  const patchDirectives = (patch: Record<string, unknown>) => setConfig({
    ...config,
    directives: {
      enabled: true,
      ...(config.directives || {}),
      ...patch,
    },
  });
  // The sheet and hints show the RESOLVED prefix — what the gateway will
  // actually apply after its own validation — never the raw typed text.
  const rawPrefix: unknown = config.directives?.prefix;
  const directivePrefix = resolveDirectivePrefixUi(rawPrefix);
  const prefixInvalid =
    typeof rawPrefix === 'string' && resolveDirectivePrefixUi(rawPrefix) !== rawPrefix.trim().toLowerCase();

  // Cheat-sheet rows for the directive dialog — tokens reflect the LIVE
  // configured prefix, so the sheet stays truthful after a prefix rename.
  const pfx = directivePrefix;
  const dirCheatGroups: Array<{ label: string; rows: Array<[string, string]> }> = [
    {
      label: t('settings.dirCheatGroupStep'),
      rows: [
        [`${pfx}tier-up`, t('settings.dirCheatTierUp')],
        [`${pfx}tier-down`, t('settings.dirCheatTierDown')],
        [`${pfx}effort-up`, t('settings.dirCheatEffortUp')],
        [`${pfx}effort-down`, t('settings.dirCheatEffortDown')],
      ],
    },
    {
      label: t('settings.dirCheatGroupPin'),
      rows: [
        [`${pfx}tier-{lite|plus|pro|ultra}`, t('settings.dirCheatTierPin')],
        [`${pfx}effort-{none…max}`, t('settings.dirCheatEffortPin')],
      ],
    },
    {
      label: t('settings.dirCheatGroupContent'),
      rows: [
        [`${pfx}continue`, t('settings.dirCheatContinue')],
        [`${pfx}switch`, t('settings.dirCheatSwitch')],
      ],
    },
  ];

  const patchRouteEntries = (patch: Record<string, unknown>) => setConfig({
    ...config,
    routeEntries: {
      enabled: true,
      snippetEnabled: true,
      maxEntries: 5000,
      ...(config.routeEntries || {}),
      ...patch,
    },
  });

  // Retry & failover policy (`retry.inplace` / `retry.failover`): whole-section
  // spread-preserve so untouched siblings (retryOnCauses, tierCrossPolicy, …)
  // survive a knob edit; the backend sanitizer clamps on save.
  const patchRetry = (patch: { inplace?: Record<string, unknown>; failover?: Record<string, unknown> }) => setConfig({
    ...config,
    retry: {
      ...(config.retry || {}),
      inplace: { ...(config.retry?.inplace || {}), ...(patch.inplace || {}) },
      failover: { ...(config.retry?.failover || {}), ...(patch.failover || {}) },
    },
  });

  // In-page nav — same pattern as /tiers (TiersPage): chips sit in the header
  // card and the content below is its own scroll region, so the chips stay
  // visible without any sticky/fixed hacks.
  const NAV = [
    { key: 'net', label: t('settings.navNet'), icon: Globe, color: 'var(--accent)' },
    { key: 'github', label: t('settings.navGithub'), icon: Github, color: 'var(--accent)' },
    { key: 'capture', label: t('settings.navCapture'), icon: Archive, color: 'var(--accent)' },
    { key: 'snapshots', label: t('settings.navSnapshots'), icon: MessagesSquare, color: 'var(--accent)' },
    { key: 'defaults', label: t('settings.navDefaults'), icon: Cpu, color: 'var(--accent-violet)' },
    { key: 'route', label: t('settings.routingTitle'), icon: Sliders, color: 'var(--accent-violet)' },
    { key: 'routeentries', label: t('settings.reTitle'), icon: Waypoints, color: 'var(--accent-violet)' },
    { key: 'retry', label: t('settings.navRetry'), icon: Timer, color: 'var(--accent-violet)' },
    { key: 'webauth', label: t('settings.navWebAuth'), icon: ShieldCheck, color: 'var(--accent)' },
    { key: 'menu', label: t('settings.navMenu'), icon: LayoutGrid, color: 'var(--accent-violet)' },
  ];
  const jumpTo = (key: string) => {
    const el = document.getElementById(`settings-${key}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    // Grid siblings share a row top, so the scroll may move 0px — the flash
    // guarantees every chip click has visible feedback.
    el.classList.remove('jump-flash');
    void el.offsetWidth; // restart the CSS animation
    el.classList.add('jump-flash');
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', height: '100%' }}>
      <div className="card" style={{ flexShrink: 0 }}>
        <div className="card-header settings-header">
          <div className="card-title">
            <Sliders size={ICON_SIZE['lg']} color="var(--accent)" />
            <span>{t('settings.title')}</span>
          </div>
          <div className="settings-nav" style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
            {NAV.map(({ key, label, icon: NavIcon, color }) => (
              <button
                key={key}
                className="btn btn-sm"
                style={{ color }}
                onClick={() => jumpTo(key)}
              >
                <NavIcon size={ICON_SIZE['xs']} />
                <span>{label}</span>
              </button>
            ))}
          </div>
          <button className="btn btn-primary settings-save" onClick={handleSave}>
            <Save size={ICON_SIZE['sm']} />
            <span>{t('settings.saveBtn')}</span>
          </button>
        </div>

        {savedNotice && (
          <div style={{ padding: '10px 14px', borderRadius: '8px', background: 'color-mix(in srgb, var(--accent-emerald) 15%, transparent)', border: '1px solid color-mix(in srgb, var(--accent-emerald) 30%, transparent)', color: 'var(--accent-emerald)', fontSize: 'var(--text-md)', display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
            <Check size={ICON_SIZE['md']} />
            <span>{t('settings.savedNotice')}</span>
          </div>
        )}
      </div>

      {/* Internal scroll region (TiersPage pattern): only the cards scroll. */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '20px' }}>
        <div className="settings-cards" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '20px' }}>
          {/* Section 1: Server & Network */}
          <div id="settings-net" className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Globe size={ICON_SIZE['sm']} />
              {t('settings.netTitle')}
            </div>
            <div>
              <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>{t('settings.port')}</label>
              <input
                type="number"
                value={config.port || DEFAULT_GATEWAY_PORT}
                onChange={e => setConfig({ ...config, port: parseInt(e.target.value) || DEFAULT_GATEWAY_PORT })}
                className="input"
              />
            </div>
            <div>
              <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>{t('settings.host')}</label>
              <input
                type="text"
                value={config.host || '0.0.0.0'}
                onChange={e => setConfig({ ...config, host: e.target.value })}
                className="input"
              />
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', marginTop: '6px' }}>
                {t('settings.hostAuthHint')}{' '}
                <button
                  type="button"
                  onClick={() => jumpTo('webauth')}
                  style={{ background: 'none', border: 'none', padding: 0, fontSize: 'var(--text-xs)', color: 'var(--accent)', cursor: 'pointer', textDecoration: 'underline' }}
                >
                  {t('settings.hostAuthJump')}
                </button>
              </div>
            </div>
          </div>

          {/* GitHub integration — anonymous mirror prefixes (ADR-0048) plus the
              shared API token. Mirrors ride the whole-config save; the token
              rides the same header save through its own endpoint (a typed
              draft is flushed by handleSave; clear is its own action). */}
          <div id="settings-github" className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Github size={ICON_SIZE['sm']} />
              {t('settings.githubTitle')}
            </div>
            <div>
              <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-sm)', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '8px' }}>
                <Waypoints size={ICON_SIZE['sm']} />
                {t('settings.githubMirrorsTitle')}
                <InfoTip text={t('settings.githubMirrorsHint')} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                  <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('settings.githubMirrors')}</label>
                  <button className="btn btn-sm" style={{ flexShrink: 0 }} onClick={() => setMirrorsOpen(true)}>
                    <Plus size={ICON_SIZE['sm']} />
                    <span>{t('settings.githubMirrorsManage')}</span>
                  </button>
                </div>
                {ghMirrors.length === 0 ? (
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', padding: '10px 12px', border: '1px dashed var(--divider)', borderRadius: '8px' }}>
                    {t('settings.githubMirrorsEmpty')}
                  </div>
                ) : (
                  <div className="sub-card" style={{ padding: '2px 12px' }}>
                    {ghMirrors.map((mirror, index) => (
                      <div
                        key={mirror}
                        style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '7px 0', borderTop: index === 0 ? undefined : '1px dashed var(--divider)' }}
                      >
                        <span style={{ width: '18px', flexShrink: 0, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>{index + 1}</span>
                        <span title={mirror} style={{ flex: '1 1 auto', minWidth: 0, fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{mirror}</span>
                        {mirrorProbes[mirror] && (
                          <span
                            title={mirrorProbes[mirror].error}
                            style={{
                              flexShrink: 0,
                              fontFamily: 'var(--font-mono)',
                              fontSize: 'var(--text-xs)',
                              color: mirrorProbes[mirror].ok ? 'var(--accent-emerald)' : 'var(--accent-rose)',
                            }}
                          >
                            {mirrorProbes[mirror].ok ? `${mirrorProbes[mirror].ms} ms` : t('settings.githubMirrorsProbeFail')}
                          </span>
                        )}
                        <button
                          className="btn btn-xs btn-icon"
                          style={{ flexShrink: 0 }}
                          disabled={index === 0}
                          onClick={() => moveGithubMirror(index, -1)}
                          title={t('settings.githubMirrorsMoveUp')}
                        >
                          <ChevronUp size={ICON_SIZE['sm']} />
                        </button>
                        <button
                          className="btn btn-xs btn-icon"
                          style={{ flexShrink: 0 }}
                          disabled={index === ghMirrors.length - 1}
                          onClick={() => moveGithubMirror(index, 1)}
                          title={t('settings.githubMirrorsMoveDown')}
                        >
                          <ChevronDown size={ICON_SIZE['sm']} />
                        </button>
                        <button
                          className="btn btn-xs btn-icon"
                          style={{ flexShrink: 0 }}
                          onClick={() => removeGithubMirror(mirror)}
                          title={t('settings.githubMirrorsRemove')}
                        >
                          <X size={ICON_SIZE['sm']} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <div style={{ borderTop: '1px solid var(--divider)', paddingTop: '12px' }}>
              <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-sm)', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '8px' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  {t('settings.githubTokenLabel')}
                  <InfoTip text={t('settings.githubHint')} />
                </span>
                {ghToken && (
                  <span style={{ fontWeight: 'var(--font-regular)', fontSize: 'var(--text-xs)', color: ghToken.githubTokenSet ? 'var(--accent-emerald)' : 'var(--text-dim)' }}>
                    {ghToken.githubTokenSet
                      ? `${t('localModels.tokenSetPrefix')} ${ghToken.githubTokenHint}` +
                        (ghToken.githubTokenSource === 'env' ? ` (${t('localModels.sourceEnv')})` : '')
                      : t('settings.githubTokenUnset')}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <SecretInput
                  value={ghTokenDraft}
                  onChange={setGhTokenDraft}
                  placeholder="ghp_..."
                  disabled={ghTokenSaving}
                  style={{ flex: 1 }}
                  inputStyle={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)' }}
                />
                {ghToken?.githubTokenSet && (
                  <button className="btn btn-sm" style={{ flexShrink: 0 }} disabled={ghTokenSaving} onClick={() => void clearGithubToken()} title={t('localModels.tokenClear')}>
                    {t('localModels.tokenClear')}
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Section 1b: Outbound client identity (gateway-level, hot-applied) */}
          <div id="settings-identity" className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <ShieldCheck size={ICON_SIZE['sm']} />
              {t('settings.ciTitle')}
              <InfoTip text={t('settings.ciHint')} />
            </div>
            <div>
              <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                {t('settings.ciStrip')}
                <InfoTip text={t('settings.ciStripHint')} />
              </label>
              <textarea
                className="input"
                rows={2}
                spellCheck={false}
                placeholder={t('settings.ciStripPlaceholder')}
                value={ciStripText}
                onChange={e => {
                  setCiStripText(e.target.value);
                  patchClientIdentity({ stripRequestHeaders: e.target.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean) });
                }}
                style={{ resize: 'vertical', minHeight: '48px', fontFamily: 'var(--font-mono)' }}
              />
            </div>
            <div>
              <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                {t('settings.ciAppend')}
                <InfoTip text={t('settings.ciAppendHint')} />
              </label>
              <textarea
                className="input"
                rows={2}
                spellCheck={false}
                placeholder={t('settings.ciAppendPlaceholder')}
                value={ciAppendText}
                onChange={e => {
                  setCiAppendText(e.target.value);
                  patchClientIdentity({ appendRequestHeaders: e.target.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean) });
                }}
                style={{ resize: 'vertical', minHeight: '48px', fontFamily: 'var(--font-mono)' }}
              />
            </div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
              {t('settings.ciNoFallback')}
            </div>
          </div>

          {/* Section 2: Request Capture (hot-applied — no restart needed) */}
          <div id="settings-capture" className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Archive size={ICON_SIZE['sm']} />
              {t('settings.capTitle')}
            </div>
            <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 'var(--text-md)', cursor: 'pointer' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>{t('settings.capEnable')}<InfoTip text={t('settings.capPrivacyHint')} /></span>
              <Switch
                checked={config.requestCapture?.enabled ?? false}
                onChange={v => patchRequestCapture({ enabled: v })}
              />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 'var(--text-md)', cursor: 'pointer' }}>
              <span>{t('settings.capRedactSecrets')}</span>
              <Switch
                checked={config.requestCapture?.redactSecrets ?? true}
                onChange={v => patchRequestCapture({ redactSecrets: v })}
                ariaLabel={t('settings.capRedactSecrets')}
              />
            </label>

            {/* The archive-policy block renders only while the master is on
                (off = compact single row). */}
            {captureOn && (<>
            {/* Archive policy: set-once values — collapsed by default so the
                capture switch stays the focus. The header summarizes current
                values; the privacy warning below stays always visible. */}
            <div style={{ borderTop: '1px solid var(--divider)', paddingTop: '12px' }}>
              <button
                type="button"
                onClick={() => setPolicyOpen(v => !v)}
                style={{ display: 'flex', alignItems: 'center', gap: '6px', width: '100%', background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)', color: 'var(--text-main)', fontFamily: 'inherit', textAlign: 'left' }}
              >
                {policyOpen ? <ChevronDown size={ICON_SIZE['sm']} style={{ flexShrink: 0 }} /> : <ChevronRight size={ICON_SIZE['sm']} style={{ flexShrink: 0 }} />}
                <span style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>{t('settings.capPolicyGroup')}</span>
                {!policyOpen && (
                  // Summary truncates with ellipsis when the card is narrow;
                  // the group title above never wraps (no orphan second line).
                  <span style={{ marginLeft: 'auto', fontWeight: 'var(--font-regular)', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
                    {t('settings.capPolicySummary', {
                      days: config.requestCapture?.retentionDays ?? DEFAULT_RETENTION_DAYS,
                      mb: config.requestCapture?.maxTotalMB ?? 2048,
                      ses: config.requestCapture?.maxSessionMB ?? 512,
                      bytes: config.requestCapture?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
                    })}
                  </span>
                )}
              </button>
              {policyOpen && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '12px' }}>
                  <div>
                    <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>{t('settings.capRetention')}</label>
                    <input
                      type="number"
                      min="1"
                      value={config.requestCapture?.retentionDays ?? DEFAULT_RETENTION_DAYS}
                      onChange={e => patchRequestCapture({ retentionDays: parseInt(e.target.value) || DEFAULT_RETENTION_DAYS })}
                      className="input"
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>{t('settings.capMaxTotal')}</label>
                    <input
                      type="number"
                      min="1"
                      value={config.requestCapture?.maxTotalMB ?? 2048}
                      onChange={e => patchRequestCapture({ maxTotalMB: parseInt(e.target.value) || 2048 })}
                      className="input"
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>{t('settings.capSession')}</label>
                    <input
                      type="number"
                      min="1"
                      value={config.requestCapture?.maxSessionMB ?? 512}
                      onChange={e => patchRequestCapture({ maxSessionMB: parseInt(e.target.value) || 512 })}
                      className="input"
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>{t('settings.capMaxBody')}</label>
                    <input
                      type="number"
                      min="1024"
                      step="1024"
                      value={config.requestCapture?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES}
                      onChange={e => patchRequestCapture({ maxBodyBytes: parseInt(e.target.value) || DEFAULT_MAX_BODY_BYTES })}
                      className="input"
                    />
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', fontSize: 'var(--text-sm)', cursor: 'pointer' }}>
                    <span>{t('settings.capStoreMedia')}</span>
                    <Switch
                      checked={config.requestCapture?.storeMedia ?? true}
                      onChange={v => patchRequestCapture({ storeMedia: v })}
                      ariaLabel={t('settings.capStoreMedia')}
                    />
                  </label>
                </div>
              )}
            </div>
            </>)}
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
              {t('settings.capHotHint')}
            </div>
          {/* Body admission caps (ADR-0008) — one inference ceiling for all wires, one admin ceiling. */}
          <div id="settings-bodylimits" style={{ borderTop: '1px solid var(--divider)', paddingTop: '12px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-sm)', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <ShieldCheck size={ICON_SIZE['sm']} />
              {t('settings.bodyLimits')}
              <InfoTip text={t('settings.bodyLimitsHint')} />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px' }}>
              <div>
                <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>{t('settings.capGatewayBytes')}</label>
                <input
                  type="number"
                  min={Math.ceil(BODY_LIMIT_MIN_BYTES / 1048576)}
                  max={Math.floor(BODY_LIMIT_MAX_BYTES / 1048576)}
                  step="1"
                  value={Math.round((config.bodyLimits?.maxBytes ?? DEFAULT_GATEWAY_MAX_BODY_BYTES) / 1048576)}
                  onChange={e => {
                    const mib = parseInt(e.target.value) || 0;
                    const bytes = Math.min(Math.max(Math.round(mib * 1048576), BODY_LIMIT_MIN_BYTES), BODY_LIMIT_MAX_BYTES);
                    patchBodyLimits({ maxBytes: bytes });
                  }}
                  className="input"
                />
              </div>
              <div>
                <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>{t('settings.capAdminBytes')}</label>
                <input
                  type="number"
                  min={Math.ceil(BODY_LIMIT_MIN_BYTES / 1048576)}
                  max={Math.floor(BODY_LIMIT_MAX_BYTES / 1048576)}
                  step="1"
                  value={Math.round((config.bodyLimits?.adminMaxBytes ?? DEFAULT_ADMIN_MAX_BODY_BYTES) / 1048576)}
                  onChange={e => {
                    const mib = parseInt(e.target.value) || 0;
                    const bytes = Math.min(Math.max(Math.round(mib * 1048576), BODY_LIMIT_MIN_BYTES), BODY_LIMIT_MAX_BYTES);
                    patchBodyLimits({ adminMaxBytes: bytes });
                  }}
                  className="input"
                />
              </div>
            </div>
          </div>
          </div>

          {/* Section 2b: Session snapshots — the conversation HANDOFF plane
              (ADR-0038). A different observation plane from requestCapture:
              one canonical-request record per completed model request, not a
              byte-faithful debug log. */}
          <div id="settings-snapshots" className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Archive size={ICON_SIZE['sm']} />
              {t('settings.snapTitle')}
            </div>
            <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 'var(--text-md)', cursor: 'pointer' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>{t('settings.snapEnable')}<InfoTip text={t('settings.snapPrivacyHint')} /></span>
              <Switch
                checked={config.sessionSnapshots?.enabled ?? true}
                onChange={v => patchSessionSnapshots({ enabled: v })}
              />
            </label>
            {config.sessionSnapshots?.enabled && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div>
                  <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>{t('settings.snapRetention')}</label>
                  <input
                    type="number"
                    min="1"
                    value={config.sessionSnapshots?.retentionDays ?? 30}
                    onChange={e => patchSessionSnapshots({ retentionDays: parseInt(e.target.value) || 30 })}
                    className="input"
                  />
                </div>
                <div>
                  <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>{t('settings.snapMaxTotal')}</label>
                  <input
                    type="number"
                    min="1"
                    value={config.sessionSnapshots?.maxTotalMB ?? 1024}
                    onChange={e => patchSessionSnapshots({ maxTotalMB: parseInt(e.target.value) || 1024 })}
                    className="input"
                  />
                </div>
                <div>
                  <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>{t('settings.snapMaxTurn')}</label>
                  <input
                    type="number"
                    min="1"
                    value={config.sessionSnapshots?.maxTurnMB ?? 8}
                    onChange={e => patchSessionSnapshots({ maxTurnMB: parseInt(e.target.value) || 8 })}
                    className="input"
                  />
                </div>
              </div>
            )}
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
              {t('settings.snapHotHint')}
            </div>
          </div>

          {/* Model settings — the auto-resync switch plus the picks the
              gateway itself spends on, in one group: the System One protocol
              surface's fallback (`systemone.defaultModel` — it backs
              /v1/systemone requests sent without a model and doubles as the
              routing judge's fallback decision model when `judge.model` is
              unset; it is a protocol-surface
              default, NOT a routing default-model container) and the console's
              internal translation spend (`defaultModels.translation` — the
              `lite` alias is the tail and `auto` never enters the chain
              unsolicited, ADR-0015). */}
          <div id="settings-defaults" className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', color: 'var(--accent-violet)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Cpu size={ICON_SIZE['sm']} />
              {t('settings.defaultsTitle')}
            </div>
            <div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={config.autoResyncFollowCatalogs ?? DEFAULT_AUTO_RESYNC_FOLLOW_CATALOGS}
                  onChange={(e) => setConfig({ ...config, autoResyncFollowCatalogs: e.target.checked })}
                />
                <span style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  {t('settings.autoResyncFollowCatalogs')}
                  <InfoTip text={t('settings.autoResyncFollowCatalogsHint')} />
                </span>
              </label>
            </div>
            <div style={{ borderTop: '1px solid var(--divider)' }} />
            <div>
              <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                {t('settings.sysoneModelLabel')}
                <InfoTip text={t('settings.sysoneModelHint')} />
              </label>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  {/* A model, a combo or a tier alias: the surface resolves the
                      name through the same decider cascade the routing judge uses
                      and walks the candidates until one answers, bounded by
                      systemone.timeoutMs — the surface response always names the
                      model that did. */}
                  <ModelPicker
                    kinds={['model', 'combo', 'tier']}
                    value={config.systemone?.defaultModel ?? ''}
                    onChange={(v: string) => patchSystemoneSurface({ defaultModel: v || undefined })}
                    clearable
                    placeholder={t('settings.sysoneModelUnset')}
                  />
                </div>
                <button
                  className="btn btn-xs"
                  onClick={handleSysoneProbe}
                  disabled={probing}
                  style={{ flexShrink: 0 }}
                >
                  <Zap size={ICON_SIZE['xs']} />
                  <span>{t('settings.probeBtn')}</span>
                </button>
              </div>
              {/* The budget belongs to the WHOLE chain, not to one dial: the surface
                  starts a candidate only while what remains can still carry its answer,
                  and the shipped default is the inbound request bound. Hot — no restart. */}
              <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', margin: '10px 0 4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                {t('settings.sysoneTimeoutLabel')}
                <InfoTip text={t('settings.sysoneTimeoutHint')} />
              </label>
              <input
                type="number"
                min={SYSTEMONE_CHAIN_TIMEOUT_MIN_MS}
                max={SYSTEMONE_CHAIN_TIMEOUT_MAX_MS}
                step={250}
                value={config.systemone?.timeoutMs ?? DEFAULT_SYSTEMONE_CHAIN_TIMEOUT_MS}
                onChange={(e) => patchSystemoneSurface({ timeoutMs: parseInt(e.target.value, 10) || undefined })}
                className="input"
                style={{ width: 140 }}
              />
            </div>
            <div>
              <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                {t('settings.translationModelLabel')}
                <InfoTip text={t('settings.translationModelHint')} />
              </label>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  {/* Tier aliases first (cheap → expensive; `auto` deliberately
                      absent — an internal call must not escalate), then models,
                      then combos: a pool here is availability, not a second
                      routing decision — the gateway walks it until a healthy
                      member answers. */}
                  <ModelPicker
                    kinds={['tier', 'model', 'combo']}
                    value={config.defaultModels?.translation ?? ''}
                    onChange={(v: string) => patchDefaultModels({ translation: v || undefined })}
                    clearable
                    placeholder={t('settings.translationModelUnset')}
                  />
                </div>
                <button
                  className="btn btn-xs"
                  onClick={handleProbe}
                  disabled={probing}
                  style={{ flexShrink: 0 }}
                >
                  <Zap size={ICON_SIZE['xs']} />
                  <span>{t('settings.probeBtn')}</span>
                </button>
              </div>
            </div>
          </div>
          {/* Routing semantics — effort fallback and the directive namespace. */}
          <div id="settings-route" className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', color: 'var(--accent-violet)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Sliders size={ICON_SIZE['sm']} />
              {t('settings.routingTitle')}
            </div>
            <div>
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                {t('settings.effortFallbackLabel')}
                <InfoTip text={t('settings.effortFallbackScope')} />
              </div>
              <div style={{ display: 'flex', gap: '8px' }}>
                {(['down', 'up', 'nearest'] as const).map(v => (
                  <button
                    key={v}
                    type="button"
                    className={effortFallback === v ? 'btn btn-primary' : 'btn'}
                    style={{ fontSize: 'var(--text-sm)', flex: 1 }}
                    onClick={() => setConfig({ ...config, routing: { ...(config.routing || {}), effortFallback: v } })}
                  >
                    {t(v === 'down' ? 'settings.effortFallbackDown' : v === 'up' ? 'settings.effortFallbackUp' : 'settings.effortFallbackNearest')}
                  </button>
                ))}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '8px' }}>
                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t(effortFallbackHint)}</div>
              </div>
            </div>
            <div>
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                {t('settings.capabilityPinSwitchLabel')}
                <InfoTip text={t('settings.capabilityPinSwitchScope')} />
              </div>
              <div style={{ display: 'flex', gap: '8px' }}>
                {(['confirm', 'auto'] as const).map(v => (
                  <button
                    key={v}
                    type="button"
                    className={capabilityPinSwitch === v ? 'btn btn-primary' : 'btn'}
                    style={{ fontSize: 'var(--text-sm)', flex: 1 }}
                    onClick={() => setConfig({ ...config, routing: { ...(config.routing || {}), capabilityPinSwitch: v } })}
                  >
                    {t(v === 'confirm' ? 'settings.capabilityPinSwitchConfirm' : 'settings.capabilityPinSwitchAuto')}
                  </button>
                ))}
              </div>
              <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', marginTop: '8px' }}>{t(capabilityPinSwitchHint)}</div>
            </div>
            <div>
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                {t('settings.capabilityMediaFallbackLabel')}
                <InfoTip text={t('settings.capabilityMediaFallbackScope')} />
              </div>
              <div style={{ display: 'flex', gap: '8px' }}>
                {(['placeholder', 'history_only', 'refuse'] as const).map(v => (
                  <button
                    key={v}
                    type="button"
                    className={capabilityMediaFallback === v ? 'btn btn-primary' : 'btn'}
                    style={{ fontSize: 'var(--text-sm)', flex: 1 }}
                    onClick={() => setConfig({ ...config, routing: { ...(config.routing || {}), capabilityMediaFallback: v } })}
                  >
                    {t(
                      v === 'placeholder'
                        ? 'settings.capabilityMediaFallbackPlaceholder'
                        : v === 'history_only'
                          ? 'settings.capabilityMediaFallbackHistoryOnly'
                          : 'settings.capabilityMediaFallbackRefuse'
                    )}
                  </button>
                ))}
              </div>
              <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', marginTop: '8px' }}>{t(capabilityMediaFallbackHint)}</div>
            </div>
            <div style={{ borderTop: '1px solid var(--divider)', paddingTop: '12px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-sm)', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <AtSign size={ICON_SIZE['sm']} />
                  {t('settings.dirTitle')}
                  <InfoTip text={`${t('settings.dirEnableHint')}\n${t('settings.dirPrefixHint')}\n${t('settings.reDirectiveHint', { prefix: directivePrefix })}`} />
                </div>
                <button className="btn btn-sm" onClick={() => setShowDirCheat(true)}>
                  <BookOpen size={ICON_SIZE['sm']} />
                  <span>{t('settings.dirCheatBtn')}</span>
                </button>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 'var(--text-md)', cursor: 'pointer' }}>
                <span>{t('settings.dirEnable')}</span>
                <Switch
                  checked={config.directives?.enabled ?? true}
                  onChange={v => patchDirectives({ enabled: v })}
                />
              </label>
              <div>
                <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>{t('settings.dirPrefix')}</label>
                <input
                  value={config.directives?.prefix ?? DEFAULT_DIRECTIVE_PREFIX}
                  onChange={e => patchDirectives({ prefix: e.target.value })}
                  placeholder={DEFAULT_DIRECTIVE_PREFIX}
                  className="input"
                  spellCheck={false}
                />
                {prefixInvalid && (
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)', lineHeight: 'var(--leading-normal)', marginTop: '6px' }}>
                    {t('settings.dirPrefixInvalid', { prefix: directivePrefix })}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Route experience table (routeEntries.*) — prompt-memory facts. */}
          <div id="settings-routeentries" className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', color: 'var(--accent-violet)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Waypoints size={ICON_SIZE['sm']} />
              {t('settings.reTitle')}
            </div>
            <div>
              <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 'var(--text-md)', cursor: 'pointer' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>{t('settings.reEnable')}<InfoTip text={t('settings.reEnableHint')} /></span>
                <Switch
                  checked={config.routeEntries?.enabled ?? true}
                  onChange={v => patchRouteEntries({ enabled: v })}
                />
              </label>
            </div>
            <div>
              <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 'var(--text-md)', cursor: 'pointer' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>{t('settings.reSnippet')}<InfoTip text={t('settings.reSnippetHint')} /></span>
                <Switch
                  checked={config.routeEntries?.snippetEnabled ?? true}
                  onChange={v => patchRouteEntries({ snippetEnabled: v })}
                />
              </label>
            </div>
            <div>
              <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>{t('settings.reMaxEntries')}<InfoTip text={t('settings.reMaxEntriesHint')} /></label>
              <input
                type="number"
                min="1"
                value={config.routeEntries?.maxEntries ?? 5000}
                onChange={e => patchRouteEntries({ maxEntries: parseInt(e.target.value, 10) || 5000 })}
                className="input"
              />
            </div>
          </div>

        {/* Retry & failover policy — window-bounded chain walk, in-place retry
            count/backoff. */}
        <div id="settings-retry" className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', color: 'var(--accent-violet)', display: 'flex', alignItems: 'center', gap: '6px' }}>
            <Timer size={ICON_SIZE['sm']} />
            {t('settings.retryTitle')}
          </div>
          <div>
            <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
              {t('settings.failoverWindowLabel')}
              <InfoTip text={t('settings.failoverWindowHint')} />
            </label>
            <input
              type="number"
              min={FAILOVER_WINDOW_MIN_MS}
              max={FAILOVER_WINDOW_MAX_MS}
              step={1000}
              value={config.retry?.failover?.windowMs ?? DEFAULT_FAILOVER_WINDOW_MS}
              onChange={(e) => patchRetry({ failover: { windowMs: parseInt(e.target.value, 10) || undefined } })}
              className="input"
              style={{ width: 140 }}
            />
          </div>
          <div>
            <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
              {t('settings.inplaceRetriesLabel')}
              <InfoTip text={t('settings.inplaceRetriesHint')} />
            </label>
            <input
              type="number"
              min={0}
              max={INPLACE_RETRY_MAX_ATTEMPTS_MAX}
              step={1}
              value={config.retry?.inplace?.maxAttempts ?? DEFAULT_INPLACE_RETRY_MAX_ATTEMPTS}
              onChange={(e) => {
                const n = parseInt(e.target.value, 10);
                patchRetry({ inplace: { maxAttempts: Number.isNaN(n) ? undefined : n } });
              }}
              className="input"
              style={{ width: 140 }}
            />
          </div>
          <div>
            <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
              {t('settings.retryBackoffLabel')}
              <InfoTip text={t('settings.retryBackoffHint')} />
            </label>
            <input
              type="number"
              min={0}
              max={INPLACE_RETRY_BACKOFF_MAX_MS}
              step={50}
              value={config.retry?.inplace?.backoffMs ?? DEFAULT_INPLACE_RETRY_BACKOFF_MS}
              onChange={(e) => patchRetry({ inplace: { backoffMs: parseInt(e.target.value, 10) || undefined } })}
              className="input"
              style={{ width: 140 }}
            />
          </div>
        </div>

        {showDirCheat && (
          <Dialog
            title={t('settings.dirCheatTitle')}
            subtitle={
              <>
                <span>{t('settings.dirCheatRuleLast')}</span>
                <span>{t('settings.dirCheatRuleScrub')}</span>
                <span>{t('settings.dirCheatRuleTurn')}</span>
              </>
            }
            onClose={() => setShowDirCheat(false)}
            closeLabel={t('settings.dirCheatClose')}
            width={560}
          >
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: 'var(--text-md)', tableLayout: 'fixed' }}>
              <thead>
                <tr
                  style={{
                    background: 'var(--bg-elev)',
                    borderBottom: '1px solid var(--divider)',
                    fontSize: 'var(--text-xs)',
                    fontWeight: 'var(--font-medium)',
                    color: 'var(--text-dim)',
                    textTransform: 'uppercase',
                    letterSpacing: 'var(--tracking-wide)',
                  }}
                >
                  <th style={{ padding: '8px 12px', width: '46%', whiteSpace: 'normal' }}>{t('settings.dirCheatThToken')}</th>
                  <th style={{ padding: '8px 12px' }}>{t('settings.dirCheatThEffect')}</th>
                </tr>
              </thead>
              {dirCheatGroups.map((group) => (
                <tbody key={group.label}>
                  <tr>
                    <td
                      colSpan={2}
                      style={{
                        padding: '10px 12px 4px',
                        fontSize: 'var(--text-xs)',
                        fontWeight: 'var(--font-medium)',
                        letterSpacing: 'var(--tracking-wide)',
                        color: 'var(--accent-violet)',
                        textTransform: 'uppercase',
                      }}
                    >
                      {group.label}
                    </td>
                  </tr>
                  {group.rows.map(([token, effect]) => (
                    <tr key={token} style={{ borderBottom: '1px solid var(--divider)' }}>
                      <td style={{ padding: '7px 12px', verticalAlign: 'middle' }}>
                        <code
                          style={{
                            fontFamily: 'var(--font-mono)',
                            fontSize: 'var(--text-xs)',
                            padding: '2px 8px',
                            borderRadius: 6,
                            background: 'color-mix(in srgb, var(--accent-violet) 10%, transparent)',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {token}
                        </code>
                      </td>
                      <td style={{ padding: '7px 12px', color: 'var(--text-main)', verticalAlign: 'middle' }}>{effect}</td>
                    </tr>
                  ))}
                </tbody>
              ))}
            </table>
          </Dialog>
        )}

        {mirrorsOpen && (
          <Dialog
            title={t('settings.githubMirrorsTitle')}
            subtitle={<span>{t('settings.githubMirrorsHint')}</span>}
            onClose={() => setMirrorsOpen(false)}
            closeLabel={t('common.close')}
            width={560}
            headerActions={
              <button className="btn btn-sm" disabled={mirrorProbing} onClick={() => void testGithubMirrors()}>
                <Gauge size={ICON_SIZE['sm']} />
                <span>{mirrorProbing ? t('settings.githubMirrorsTesting') : t('settings.githubMirrorsTest')}</span>
              </button>
            }
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('settings.githubMirrorsPresets')}</span>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' }}>
                {GITHUB_MIRROR_PRESETS.map(preset => {
                  const added = ghMirrors.includes(preset);
                  const full = !added && ghMirrors.length >= GITHUB_MIRRORS_MAX;
                  const probe = mirrorProbes[preset];
                  return (
                    <button
                      key={preset}
                      type="button"
                      className="chip"
                      aria-pressed={added}
                      title={probe ? (probe.ok ? preset : `${preset} — ${probe.error ?? ''}`) : added ? t('settings.githubMirrorsRemove') : preset}
                      onClick={() => (added ? removeGithubMirror(preset) : addGithubMirror(preset))}
                      disabled={full}
                    >
                      {added ? <Check size={ICON_SIZE['xs']} /> : <Plus size={ICON_SIZE['xs']} />}
                      <span>{preset.replace(/^https:\/\//, '').replace(/\/$/, '')}</span>
                      {probe && (
                        <span style={{ marginLeft: '2px', fontWeight: 'var(--font-semibold)', color: added ? 'inherit' : probe.ok ? 'var(--accent-emerald)' : 'var(--accent-rose)' }}>
                          {probe.ok ? `${probe.ms}ms` : '✗'}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <input
                className="input"
                style={{ flex: 1, fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)' }}
                spellCheck={false}
                placeholder={t('settings.githubMirrorsPlaceholder')}
                value={mirrorDraft}
                onChange={e => setMirrorDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    if (addGithubMirror(mirrorDraft)) setMirrorDraft('');
                  }
                }}
                disabled={ghMirrors.length >= GITHUB_MIRRORS_MAX}
              />
              <button
                className="btn btn-sm"
                style={{ flexShrink: 0 }}
                disabled={!mirrorDraft.trim() || ghMirrors.length >= GITHUB_MIRRORS_MAX}
                onClick={() => {
                  if (addGithubMirror(mirrorDraft)) setMirrorDraft('');
                }}
              >
                <Plus size={ICON_SIZE['sm']} />
                <span>{t('settings.githubMirrorsAdd')}</span>
              </button>
            </div>
          </Dialog>
        )}

        {/* Console Access (webAuth) — narrow group like the siblings; keeps a
            DEDICATED save flow (it is not hot-applied by the header save), see
            handleWebAuthSave. The dirty badge exists because a pending change
            here is invisible to the header save. */}
        <div id="settings-webauth" className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
            <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <ShieldCheck size={ICON_SIZE['sm']} />
              <span>{t('settings.waTitle')}</span>
              {waDirty && (
                <span
                  style={{
                    fontSize: 'var(--text-2xs)',
                    fontWeight: 'var(--font-semibold)',
                    padding: '1px 7px',
                    borderRadius: '999px',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                    color: 'var(--accent-amber)',
                    background: 'color-mix(in srgb, var(--accent-amber) 15%, transparent)',
                    border: '1px solid color-mix(in srgb, var(--accent-amber) 35%, transparent)',
                  }}
                >
                  {t('settings.waUnsaved')}
                </span>
              )}
            </div>
            <button
              className="btn btn-sm btn-primary"
              onClick={handleWebAuthSave}
              disabled={waSaving || !waConfig || !waDirty}
              title={waDirty ? undefined : t('settings.waUnsavedHint')}
              style={waDirty ? { boxShadow: '0 0 0 2px color-mix(in srgb, var(--accent) 35%, transparent)' } : undefined}
            >
              <Save size={ICON_SIZE['sm']} />
              <span>{t('settings.waSave')}</span>
            </button>
          </div>

          {!waConfig ? (
            <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-md)' }}>…</div>
          ) : (
            <>
              <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 'var(--text-md)', cursor: 'pointer' }}>
                <span>{t('settings.waEnable')}</span>
                <Switch
                  checked={waEnabled}
                  disabled={waConfig.forced}
                  onChange={v => setWaEnabled(v)}
                />
              </label>

              {waConfig.forced && (
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)', lineHeight: 'var(--leading-normal)'}}>
                  {t('settings.waForcedHint')}
                </div>
              )}

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
                <div>
                  <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>
                    {t('settings.waUsername')}
                  </label>
                  <input
                    type="text"
                    value={waUsername}
                    onChange={e => setWaUsername(e.target.value)}
                    placeholder="admin"
                    className="input"
                  />
                </div>
                <div>
                  <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>
                    {t('settings.waNewPassword')}
                  </label>
                  <SecretInput
                    value={waPassword}
                    onChange={setWaPassword}
                    placeholder={waConfig.hasPassword ? t('settings.waKeepPassword') : '••••••'}
                  />
                </div>
                <div>
                  <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>
                    {t('settings.waConfirm')}
                  </label>
                  <SecretInput
                    value={waPassword2}
                    onChange={setWaPassword2}
                    disabled={waPassword === ''}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
                  {t('settings.waHint')}
                </div>
                {waConfig.active && (
                  <button className="btn btn-sm" onClick={handleWebAuthLogout}>
                    <LogOut size={ICON_SIZE['sm']} />
                    <span>{t('settings.waLogout')}</span>
                  </button>
                )}
              </div>
            </>
          )}
        </div>

          {/* Menu & navigation. A browser-local preference (theme tier): it
              applies the moment it changes and is deliberately outside the
              config save, because nothing here reaches the gateway. */}
          {/* The card gap separates GROUPS, so each setting's label+control+hint
              is wrapped as one column with its own tight gap: a flat 12px stack
              put a hint exactly as far from its own label as from the next
              setting, so nothing read as grouped once the switch grew to 30px. */}
          <div id="settings-menu" className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)', color: 'var(--accent-violet)', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <LayoutGrid size={ICON_SIZE['sm']} />
              {t('settings.menuTitle')}
            </div>
            <div>
              <label style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '4px', display: 'block' }}>
                {t('settings.menuStyleLabel')}
              </label>
              <SegGroup
                size="lg"
                value={navPreference.style}
                onChange={(value) => applyNavPreference({ style: value as NavStyleId })}
                options={[
                  { value: 'rail', label: t('settings.menuStyleRail') },
                  { value: 'flat', label: t('settings.menuStyleFlat') },
                ]}
              />
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', marginTop: '6px' }}>
                {t('settings.menuStyleHint')}
              </div>
            </div>
            {/* Only the selected style's sub-options are rendered: a control that
                does nothing in this style would be a puzzle, not a choice. */}
            {navPreference.style === 'rail' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', fontSize: 'var(--text-md)', cursor: 'pointer' }}>
                  <span>{t('settings.menuRailLabels')}</span>
                  <Switch
                    checked={navPreference.railLabels}
                    onChange={(value) => applyNavPreference({ railLabels: value })}
                  />
                </label>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
                  {t('settings.menuRailLabelsHint')}
                </div>
              </div>
            )}

            {navPreference.style === 'flat' && <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', fontSize: 'var(--text-md)', cursor: 'pointer' }}>
                  <span>{t('settings.menuDensity')}</span>
                  <Switch
                    checked={navPreference.density === 'compact'}
                    onChange={(value) => applyNavPreference({ density: value ? 'compact' : 'comfortable' })}
                  />
                </label>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
                  {t('settings.menuDensityHint')}
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', fontSize: 'var(--text-md)', cursor: 'pointer' }}>
                  <span>{t('settings.menuCollapsible')}</span>
                  <Switch
                    checked={navPreference.collapsible}
                    onChange={(value) => applyNavPreference({ collapsible: value })}
                  />
                </label>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
                  {t('settings.menuCollapsibleHint')}
                </div>
              </div>
            </>}

            {/* Applies to BOTH styles, so it sits outside the style-specific
                blocks above. ON by default: the local-inference group is six
                rows, and hiding it is a deliberate declutter rather than the
                first-run state. */}
            <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', fontSize: 'var(--text-md)', cursor: 'pointer' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>{t('settings.menuLocalGroup')}<InfoTip text={t('settings.menuLocalGroupHint')} /></span>
              <Switch
                checked={navPreference.localGroupVisible}
                onChange={(value) => applyNavPreference({ localGroupVisible: value })}
              />
            </label>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', borderTop: '1px solid var(--divider)', paddingTop: '10px' }}>
              {t('settings.menuStorageHint')}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
