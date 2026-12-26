import { progressPercent } from '../lib/progress';
/**
 * Local Engines — engine management for locally-hosted inference.
 *
 * One card per engine: the catalog row lists every build
 * target this platform can run, the dependency probe says which runtimes this
 * machine actually has, and the install button streams the release download
 * with live progress (NDJSON, same contract as the mihomo core install — a
 * cancelled transfer keeps its staged bytes and the next click resumes).
 *
 * The HuggingFace marketplace and the installed model files live on their own
 * page (`/model-market`, ModelMarketPage) — engines are infrastructure, models
 * are payload. Neither page writes gateway config: pointing the GATEWAY at a
 * running engine (its OpenAI-compatible port) is a provider row on the Keys
 * page.
 */
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { peekLocalEngines, readLocalEngines } from '../lib/local-cache';
import { AlertTriangle, ArrowUpCircle, Check, ChevronDown, CircleCheck, CircleX, Copy, Cpu, Download, ExternalLink, FolderOpen, Loader2, Package, Puzzle, RefreshCw, Settings2, Sparkles, Trash2 } from 'lucide-react';
import {
  api,
  type DrafterStatus,
  type LocalDepCheck,
  type LocalDetectResponse,
  type LocalEngineAsset,
  type LocalEngineAvailabilityRow,
  type LocalEngineCatalogRow,
  type LocalEngineTarget,
  type LocalEnginesResponse,
  type LocalInstallResult,
} from '../lib/api';
import { useLocalModelEgress } from '../lib/useLocalModelEgress';
import type { LocalEgress } from '../lib/api';
import { ActionSegGroup } from '../components/ActionSegGroup';
import {
  canPauseTransfer,
  cancelTransfer,
  getTransferSnapshot,
  hasTransferDescriptor,
  pauseTransfer,
  restartTransfer,
  resumeTransfer,
  startTransfer,
  subscribeTransfers,
  type TransferEntry,
  type TransferView,
} from '../lib/transferStore';
import { useI18n } from '../i18n/I18nContext';
import { engineText } from '../lib/engine-text';
import { useToast } from '../components/ToastProvider';
import { useConfirm } from '../components/ConfirmProvider';
import { FilePickerModal } from '../components/FilePickerModal';
import { Dialog } from '../components/Dialog';
import { EngineLogo } from '../components/EngineLogo';
import { fmtGiB, formatTimestamp } from '../lib/format';
import { isNewerVersion } from '../lib/version';
import { ICON_SIZE } from '../lib/icon-size';

const SPIN: React.CSSProperties = { animation: 'ocr-spin 0.8s linear infinite' };

interface ToolchainGuide {
  error: string;
  tools: string[];
  command: string;
}

/** The engine reports `missing-build-tools` with its own message; pull the
 *  tool names and install command out for a structured in-console guide. */
function parseToolchainGuide(error: string | undefined): ToolchainGuide {
  const text = (error ?? '').trim();
  const toolsMatch = /Missing build tools:\s*([^.\n]+)/i.exec(text);
  const commandMatch = /Install them first:\s*(.+)$/im.exec(text);
  return {
    error: text,
    tools: toolsMatch ? toolsMatch[1].split(',').map((s) => s.trim()).filter(Boolean) : [],
    command: commandMatch ? commandMatch[1].trim() : '',
  };
}

const ToolchainGuideDialog: React.FC<{ guide: ToolchainGuide; onClose: () => void }> = ({ guide, onClose }) => {
  const { t } = useI18n();
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(guide.command);
      setCopied(true);
      toast.success(t('localModels.runCopied'));
    } catch {
      toast.error(t('localModels.runCopyFailed'));
    }
  };
  return (
    <Dialog
      title={t('localModels.toolchainGuideTitle')}
      subtitle={<span>{t('localModels.toolchainGuideIntro')}</span>}
      onClose={onClose}
      closeLabel={t('localModels.toolchainGuideClose')}
      width={560}
      footerRight={
        <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>
          {t('localModels.toolchainGuideClose')}
        </button>
      }
    >
      {guide.tools.length > 0 ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {guide.tools.map((tool) => (
            <code
              key={tool}
              style={{
                fontFamily: 'var(--font-mono)',
                fontSize: 'var(--text-xs)',
                padding: '2px 8px',
                borderRadius: 6,
                background: 'var(--well-bg)',
                border: '1px solid var(--divider)',
                color: 'var(--text-main)',
              }}
            >
              {tool}
            </code>
          ))}
        </div>
      ) : null}
      {guide.command ? (
        <div>
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: 6 }}>
            {t('localModels.toolchainGuideCommand')}
          </div>
          <pre
            style={{
              margin: 0,
              padding: '10px 12px',
              borderRadius: 8,
              background: 'var(--well-bg)',
              border: '1px solid var(--card-border)',
              fontFamily: 'var(--font-mono)',
              fontSize: 'var(--text-xs)',
              lineHeight: 'var(--leading-normal)',
              color: 'var(--text-main)',
              overflowX: 'auto',
            }}
          >
            {guide.command}
          </pre>
          <div style={{ marginTop: 8 }}>
            <button type="button" className="btn btn-sm" onClick={() => void copy()}>
              {copied ? <Check size={ICON_SIZE['sm']} /> : <Copy size={ICON_SIZE['sm']} />}
              <span>{copied ? t('localModels.runCopied') : t('localModels.runCopy')}</span>
            </button>
          </div>
        </div>
      ) : guide.error ? (
        <pre
          style={{
            margin: 0,
            padding: '10px 12px',
            borderRadius: 8,
            background: 'var(--well-bg)',
            border: '1px solid var(--card-border)',
            fontFamily: 'var(--font-mono)',
            fontSize: 'var(--text-xs)',
            lineHeight: 'var(--leading-normal)',
            color: 'var(--text-main)',
            whiteSpace: 'pre-wrap',
          }}
        >
          {guide.error}
        </pre>
      ) : null}
      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
        {t('localModels.toolchainGuideHint')}
      </div>
    </Dialog>
  );
};

/** The optional drafter an engine declares (`EngineRuntimeInfo.drafter`): one
 *  pack under the engine's data directory, shared by every model. The mirror it
 *  uses stays on local settings, and the routes are engine-agnostic — which is
 *  why this row is rendered from the declaration, never from an engine id. */
const DrafterRow: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const [drafter, setDrafter] = useState<DrafterStatus | null>(null);
  const [fetching, setFetching] = useState(false);

  const load = useCallback(async () => {
    try {
      setDrafter(await api.getDrafter());
    } catch {
      setDrafter(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (drafter?.job?.status !== 'fetching') return;
    const timer = setInterval(() => void load(), 1500);
    return () => clearInterval(timer);
  }, [drafter?.job?.status, load]);

  const cancel = useCallback(async () => {
    try {
      await api.cancelDrafterFetch();
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [load, toast]);

  const start = useCallback(async () => {
    setFetching(true);
    try {
      await api.startDrafterFetch();
      await load();
    } catch (err) {
      const code = (err as { code?: string }).code;
      toast.error(code === 'runtime-missing' ? t('localModels.drafterNoRuntime') : err instanceof Error ? err.message : String(err));
    } finally {
      setFetching(false);
    }
  }, [load, t, toast]);

  if (!drafter?.available) return null;
  const job = drafter.job;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)'}}>{t('localModels.drafterTitle')}</span>
        <span className="badge" style={{ fontSize: 'var(--text-2xs)', ...(drafter.present ? { color: 'var(--accent)', borderColor: 'var(--accent)' } : {}) }}>
          {drafter.present ? t('localModels.drafterReady') : t('localModels.drafterMissing')}
        </span>
        <button className="btn btn-sm" onClick={() => void start()} disabled={fetching || job?.status === 'fetching'}>
          <Download size={ICON_SIZE['sm']} />
          <span>{job?.status === 'fetching' ? t('localModels.drafterFetching') : t('localModels.drafterFetch')}</span>
        </button>
        {job?.status === 'fetching' && (
          <button className="btn btn-sm" onClick={() => void cancel()}>
            <span>{t('localModels.drafterCancel')}</span>
          </button>
        )}
        {job?.status === 'fetching' && job.total && job.total > 1 && (
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
            {((job.done ?? 0) / 1e9).toFixed(2)} / {(job.total / 1e9).toFixed(2)} GB
          </span>
        )}
        {job?.status === 'failed' && job.error && job.errorCode !== 'cancelled' && (
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={job.error}>
            {job.error}
          </span>
        )}
      </div>
      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>{t('localModels.drafterHint')}</span>
    </div>
  );
};

/** `#engine-setup-<id>` is the local-settings jump target for one installed
 *  engine; `#engine-assets-<id>` is the model market's jump target for a missing
 *  runtime part; `#engine-card-<id>` is the model/run page jump target for a
 *  serving engine whose build is not installed. Each opens the same card and
 *  scrolls to its target block (the card itself for `card`); the market also
 *  names the part (`?asset=<id>`) so the scroll lands on its row. */
function engineDeepLink(hash: string): { id: string; block: 'setup' | 'assets' | 'card' } | null {
  const match = /^#engine-(setup|assets|card)-(.+)$/.exec(hash);
  if (!match) return null;
  const block = match[1] === 'assets' ? 'assets' : match[1] === 'card' ? 'card' : 'setup';
  try { return { id: decodeURIComponent(match[2]), block }; } catch { return { id: match[2], block }; }
}

/** scrollIntoView leaves a nested pane alone when the target is already
 *  inside the window. Drive the pane's own scroll owner directly. */
function scrollPaneTo(el: HTMLElement) {
  const scroller = el.closest('[data-pane-scroll]');
  if (!(scroller instanceof HTMLElement)) return;
  const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 12;
  scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
}

const sectionTitle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  fontSize: 'var(--text-sm)',
  fontWeight: 'var(--font-semibold)',
};

/** The page's one scroll region. The card fills the canvas and its header row
 *  (description + egress + refresh) stays put, so ONLY the probe card and the
 *  engine list scroll — a page-level scrollbar carried the title off the top
 *  while the operator was reading engine state, and put the rail outside the
 *  card. `data-pane-scroll` is what `scrollPaneTo` drives for the
 *  `#engine-setup-*` deep links. */
const CONTENT_SCROLL: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
  scrollbarGutter: 'stable',
  paddingRight: 2,
};

const fmtMB = (bytes: number): string => `${(bytes / 1_048_576).toFixed(1)} MB`;

/** Installer error codes with operator-facing copy; unknown codes stay raw. */
const INSTALL_ERROR_KEYS: Record<string, string> = {
  'asset-missing': 'localModels.errAssetMissing',
  'version-missing': 'localModels.errVersionMissing',
  'release-lookup-failed': 'localModels.errReleaseLookup',
  'release-lookup-rate-limited': 'localModels.errReleaseLookupRateLimited',
  'unpack-failed': 'localModels.errUnpackFailed',
  'unsupported-platform': 'localModels.errUnsupportedPlatform',
};

/** Full transfer-store id for one engine:target install. */
const engineTransferId = (engineId: string, target: string): string => `engine:${engineId}:${target}`;

/** Full transfer-store id for one installation asset (front-end / shape). */
const assetTransferId = (engineId: string, assetId: string): string => `asset:${engineId}:${assetId}`;

/**
 * Picked build target per engine, kept OUTSIDE the component: live install
 * state already survives route switches (`lib/transferStore`), and leaving the
 * picker in component state meant a return visit showed the default target
 * while the install it belongs to was still running on another one — progress
 * present, selection reset. Module scope keeps the two in lockstep.
 */
let selectedTargets: Record<string, string> = {};

export const LocalEnginesPage: React.FC = () => {
  const { t, lang } = useI18n();
  const i18n = { t, lang };

  const location = useLocation();
  const toast = useToast();
  const confirmDialog = useConfirm();

  const [catalog, setCatalog] = useState<LocalEnginesResponse | null>(() => peekLocalEngines() ?? null);
  /** The switch row at the top carries EVERY registered engine — including
   *  switched-off ones, or a disabled engine would have no way back — while
   *  the cards below render only the enabled ones: an engine the operator
   *  has withdrawn refuses install/build/launch server-side, so its card
   *  would only advertise buttons that all fail. */
  const allEngines = catalog?.engines ?? null;
  const visibleEngines = catalog ? catalog.engines.filter((row) => row.enabled) : null;
  const [loading, setLoading] = useState(() => !peekLocalEngines());
  const [detect, setDetect] = useState<LocalDetectResponse | null>(null);
  const [detecting, setDetecting] = useState(false);
  /** Release availability per engine id; absent = not probed yet / probe failed. */
  const [avail, setAvail] = useState<Record<string, LocalEngineAvailabilityRow>>({});
  /** Selected build target per engine; absent = the recommended (or first) one.
   *  Backed by module-level `selectedTargets` so the pick survives navigation. */
  const [selected, setSelectedState] = useState<Record<string, string>>(selectedTargets);
  const setSelected = (update: (prev: Record<string, string>) => Record<string, string>) => {
    setSelectedState((prev) => {
      const next = update(prev);
      selectedTargets = next;
      return next;
    });
  };
  /** Installer error message per transfer; cleared when that install restarts. */
  const [errors, setErrors] = useState<Record<string, string>>({});
  /** Build-toolchain guidance modal raised by an engine's preflight refusal. */
  const [toolchainGuide, setToolchainGuide] = useState<ToolchainGuide | null>(null);
  /** Per-engine fold override, ACCORDION style: the map holds at most one
   *  entry — the card the operator last opened; expanding one card replaces
   *  the map, collapsing it empties it. Absent = the derived default (every
   *  card starts collapsed; the summary row carries the state, so a folded
   *  card still answers "what is here and is it moving"). A deep link or a
   *  started install writes the same map, so their card opens and the others
   *  close in one commit. */
  const [openOverrides, setOpenOverrides] = useState<Record<string, boolean>>({});
  /** Engine-level setup (ADR-0045 §10): stored values per engine id, the
   *  edited drafts beside them, and a saving flag per engine. `setupResolved`
   *  is what auto-discovery would use with no stored override — the form
   *  pre-fills it so the operator pins a real path instead of guessing one. */
  const [setupStored, setSetupStored] = useState<Record<string, Record<string, string>>>({});
  const [setupResolved, setSetupResolved] = useState<Record<string, Record<string, string>>>({});
  const [setupDrafts, setSetupDrafts] = useState<Record<string, Record<string, string>>>({});
  const [setupSaving, setSetupSaving] = useState<Record<string, boolean>>({});
  /** The setup field the path picker is open for, if any. */
  const [setupPicker, setSetupPicker] = useState<{ engineId: string; fieldKey: string; mode: 'dir' | 'file' } | null>(null);

  // The market's egress (ADR-0022 / ADR-0043) — engine release lookups and asset
  // downloads dial through the same transport, so the switch lives here too.
  // A probe answer describes the egress it ran over; a flip re-runs the probe so
  // "no release" from an unreachable host is not left standing as a fact.
  const egressState = useLocalModelEgress();
  const [probing, setProbing] = useState(false);
  const runProbe = useCallback(async () => {
    setProbing(true);
    try {
      const res = await api.getLocalEngineAvailability();
      setAvail(Object.fromEntries(res.engines.map((row) => [row.id, row])));
    } catch {
      // An unavailable host keeps the previous chips; install time re-discovers.
    } finally {
      setProbing(false);
    }
  }, []);

  // Live install view state lives at module scope (`lib/transferStore`), so a
  // route switch neither cancels an install nor loses its progress readout.
  // Each card reads its OWN transfers (`engine:<id>:*`, `asset:<id>:*`): a build on
  // one card is that card's business, never a reason to grey out another
  // engine's buttons. The gateway serialises per destination, not globally.
  const transfers = useSyncExternalStore(subscribeTransfers, getTransferSnapshot);

  /** Per-engine enable switch (ADR-0045 §10) — the same flag the settings
   *  page's switch card writes, applied optimistically the same way: the
   *  switch is the acknowledgment, not the network; a refusal rolls the row
   *  back. Nothing server-side depends on the flag beyond storing it. */
  const setEngineEnabled = useCallback(
    async (engineId: string, enabled: boolean) => {
      setCatalog((prev) => (prev
        ? { ...prev, engines: prev.engines.map((row) => (row.id === engineId ? { ...row, enabled } : row)) }
        : prev));
      try {
        await api.updateLocalModelSettings({ engines: { [engineId]: { enabled } } });
      } catch (err) {
        setCatalog((prev) => (prev
          ? { ...prev, engines: prev.engines.map((row) => (row.id === engineId ? { ...row, enabled: !enabled } : row)) }
          : prev));
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [toast],
  );

  const refresh = useCallback(async () => {
    try {
      const data = await readLocalEngines();
      setCatalog(data);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => { void refresh(); }, [refresh]);

  // A resumed/restarted transfer rebuilt from its persisted descriptor has no
  // per-page onOk callback; refresh the cards as soon as any transfer settles
  // so an install that finished in the background shows its installed state.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onSettled = () => { void refresh(); };
    window.addEventListener('ocr:transfer-settled', onSettled);
    return () => window.removeEventListener('ocr:transfer-settled', onSettled);
  }, [refresh]);

  // A link from /local-settings (setup fields) or from the model market (a
  // missing front-end / shape engine) lands on one engine's card. The card is
  // folded once the engine is installed, so open it, then scroll the pane —
  // once per arrival, so a later collapse stays collapsed. `?asset=<id>` names
  // the PART the market said was missing, so the ring lands on its row.
  const deepLink = engineDeepLink(location.hash);
  const setupTarget = deepLink?.id ?? null;
  const setupBlock = deepLink?.block ?? 'setup';
  const assetFocus = new URLSearchParams(location.search).get('asset');
  const setupJumped = useRef<string | null>(null);
  const setupOpened = useRef<string | null>(null);
  /** The hash the jump refs were last minted for. A→B→A must count A as a NEW
   *  arrival, so the refs reset whenever the hash differs from the one they
   *  were minted for — a re-clicked link re-opens the fold. */
  const setupHash = useRef<string | null>(null);
  useEffect(() => {
    if (!setupTarget || !catalog) return;
    const engine = visibleEngines?.find((row) => row.id === setupTarget);
    if (!engine) return;
    // The assets block exists on every engine that declares parts (installed or
    // not); the setup block needs a setup schema.
    if (setupBlock === 'setup' && !engine.runtime?.setup) return;
    const jumpKey = `${setupTarget}:${setupBlock}${assetFocus ? `:${assetFocus}` : ''}`;
    if (setupHash.current !== location.hash) {
      // New arrival (or a return to this hash): mint fresh guards so the fold
      // force-opens and scrolls again. openOverrides-driven re-runs keep them.
      setupHash.current = location.hash;
      setupJumped.current = null;
      setupOpened.current = null;
    }
    if (setupJumped.current === jumpKey) return;
    const opened = openOverrides[setupTarget] ?? false;
    if (!opened) {
      // Force the fold open ONCE per arrival (see setupOpened above): a later
      // accordion change — the operator opening another card or closing this
      // one — must win over the stale deep link.
      if (setupOpened.current === jumpKey) return;
      setupOpened.current = jumpKey;
      setOpenOverrides((prev) => (prev[setupTarget] ? prev : { [setupTarget]: true }));
      return;
    }
    // The fold opens on the next commit; measuring before that lands the
    // scroll on the summary. Wait until the block has a box.
    let frames = 0;
    let raf = 0;
    const tick = () => {
      const card = document.getElementById(`engine-${setupTarget}`) as HTMLDetailsElement | null;
      const el = setupBlock === 'card' ? card : document.getElementById(`engine-${setupBlock}-${setupTarget}`);
      const part = setupBlock === 'assets' && assetFocus ? document.getElementById(`engine-asset-${setupTarget}-${assetFocus}`) : null;
      if (!card?.open || !el || el.getBoundingClientRect().height === 0) {
        if (frames < 10) {
          frames += 1;
          raf = requestAnimationFrame(tick);
        }
        return;
      }
      setupJumped.current = jumpKey;
      // Scroll to the NAMED part when the link names one: the operator asked to
      // install that piece, not to read the card's first row.
      scrollPaneTo(part ?? el);
      // `jump-flash` is the shared "landed here" ring (styles/index.css) — the
      // old `settings-jump-flash` spelling had no rule at all, so neither jump
      // ever flashed.
      const flash = (target: HTMLElement | null) => {
        if (!target) return;
        target.classList.remove('jump-flash');
        void target.offsetWidth;
        target.classList.add('jump-flash');
      };
      flash(el);
      // The part the link named gets its own ring, so "install THIS" is where
      // the eye lands on a card that lists several parts.
      flash(part);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [setupTarget, setupBlock, assetFocus, catalog, openOverrides]);

  // Release availability probe on mount: drives chip state, fails silently —
  // an offline machine keeps every chip enabled and discovers at install time.
  useEffect(() => {
    void runProbe();
    void api.getLocalModelSettings()
      .then((res) => {
        setSetupStored(res.engineSetup ?? {});
        setSetupResolved(res.engineSetupResolved ?? {});
      })
      .catch(() => undefined);
  }, [runProbe]);

  // An egress change makes the on-screen probe answers stale (they ran over the
  // previous route): re-run once the save settles, so a chip that read
  // "unavailable" over a dead direct dial flips to the truth over the proxy.
  // The FIRST known read is the baseline, not a flip — a saved `proxy` must
  // not double-probe on every page load.
  const egressRef = useRef<LocalEgress | null>(null);
  useEffect(() => {
    if (!egressState.known) return;
    if (egressRef.current === null) {
      egressRef.current = egressState.egress;
      return;
    }
    if (egressRef.current === egressState.egress) return;
    egressRef.current = egressState.egress;
    void runProbe();
  }, [egressState.known, egressState.egress, runProbe]);

  /** The edited setup values of one engine (draft over stored). */
  const setupDraft = (engineId: string): Record<string, string> => setupDrafts[engineId] ?? setupStored[engineId] ?? {};

  const setupFieldSpec = (engineId: string, fieldKey: string) =>
    catalog?.engines.find((row) => row.id === engineId)?.runtime?.setup?.fields.find((f) => f.key === fieldKey);

  /** What one field SHOWS: the edit, else the stored pin, else the discovered
   *  value — the field reads as the effective path, never an empty guess. A
   *  DERIVED field (python ← workspace) stays empty instead: its resolved
   *  value rides the placeholder, so it keeps following the field it derives
   *  from instead of going stale as a pin. */
  const setupValue = (engineId: string, fieldKey: string): string => {
    const edited = setupDraft(engineId)[fieldKey];
    if (edited !== undefined) return edited;
    if (setupFieldSpec(engineId, fieldKey)?.derived) return '';
    return setupResolved[engineId]?.[fieldKey] ?? '';
  };

  /** Save one engine's setup: the DISPLAYED values are persisted (a shown
   *  discovered path becomes the pin — what you see is what runs), and an
   *  emptied field drops the key (discovery owns it again). Derived fields
   *  are excluded from the pin-the-discovered merge: only an explicit edit
   *  or an existing stored value lands there. */
  const saveEngineSetup = async (engineId: string) => {
    if (setupSaving[engineId]) return;
    setSetupSaving((prev) => ({ ...prev, [engineId]: true }));
    try {
      const derivedKeys = new Set(
        (catalog?.engines.find((row) => row.id === engineId)?.runtime?.setup?.fields ?? [])
          .filter((f) => f.derived)
          .map((f) => f.key)
      );
      const shown: Record<string, string> = {
        ...Object.fromEntries(Object.entries(setupResolved[engineId] ?? {}).filter(([key]) => !derivedKeys.has(key))),
        ...setupDraft(engineId),
      };
      const clean: Record<string, string> = {};
      for (const [key, value] of Object.entries(shown)) {
        const trimmed = value.trim();
        if (trimmed) clean[key] = trimmed;
      }
      await api.updateLocalModelSettings({ engineSetup: { [engineId]: clean } });
      setSetupStored((prev) => {
        const next = { ...prev };
        if (Object.keys(clean).length > 0) next[engineId] = clean;
        else delete next[engineId];
        return next;
      });
      setSetupDrafts((prev) => {
        const next = { ...prev };
        delete next[engineId];
        return next;
      });
      toast.success(t('localModels.engineSetupSaved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSetupSaving((prev) => ({ ...prev, [engineId]: false }));
    }
  };

  const runDetect = useCallback(async () => {
    setDetecting(true);
    try {
      setDetect(await api.detectLocalDependencies({ refresh: true }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setDetecting(false);
    }
  }, [toast]);

  /** The target an install will use: the operator's pick, else a build that is
   *  ALREADY on disk (a GPU build before a cpu one — the same preference the
   *  plan route states), else the detected recommendation, else the catalog's
   *  first target (a CPU build exists for every llama.cpp platform). Without
   *  the installed step a fresh page load — detect not run yet — would point
   *  the card at a build nobody has while the real one sits further along the
   *  chip row, offering an install button for something already installed. */
  const targetFor = (engine: LocalEngineCatalogRow): string => {
    /** A target the current release can actually install. An absent probe row
     *  counts as available: an offline machine must be able to try. */
    const installable = (id: string) => {
      const row = avail[engine.id]?.targets?.[id];
      return row == null || row.available;
    };
    /** The machine declares this target's runtime. An UNRUN detect is unknown,
     *  not a refusal (the probe is optional and can fail offline). */
    const depOk = (requires: string[]) => {
      if (!detect) return true;
      const ok = new Set(detect.report.checks.filter((check) => check.ok).map((check) => check.id));
      return requires.every((dep) => ok.has(dep));
    };
    const picked = selected[engine.id];
    // An explicit pick is the operator's, not ours to override.
    if (picked) return picked;
    const backendOf = (id: string) => engine.targets.find((target) => target.id === id)?.backend ?? 'cpu';
    const onDisk = engine.installs.find((item) => backendOf(item.target) !== 'cpu') ?? engine.installs[0];
    if (onDisk && engine.targets.some((target) => target.id === onDisk.target)) return onDisk.target;
    const recommended = detect?.recommended[engine.id] ?? null;
    if (recommended && engine.targets.some((target) => target.id === recommended)) {
      // The recommendation is a machine fact, not a release fact: a release
      // that ships only a build VARIANT of the recommended backend (the Linux
      // CUDA 12 line ships `cuda12-noavx2-experimental` and no cuda13 at all)
      // would otherwise point a fresh install at a chip the probe disabled.
      if (installable(recommended)) return recommended;
    }
    const usable = engine.targets.find((target) => installable(target.id) && depOk(target.requires));
    return usable?.id ?? engine.targets.find((target) => installable(target.id))?.id ?? engine.targets[0]?.id ?? '';
  };

  /** Install one engine:target — the target the install button points at, or an
   *  explicit one when the update affordance acts on a build the picker is not
   *  showing. `upgrade` only affects the success copy: an update replaces a
   *  record, and calling that "installed" reads like a second copy landed.
   *  The streaming loop runs at module scope, so it survives route navigation;
   *  the store entry carries the progress back into view when the operator
   *  returns. */
  const install = (engine: LocalEngineCatalogRow, explicitTarget?: string, upgrade = false) => {
    const target = explicitTarget ?? targetFor(engine);
    if (!target) return;
    const transferId = engineTransferId(engine.id, target);
    setSelected((prev) => ({ ...prev, [engine.id]: target }));
    // Accordion: open THIS card and close the others in one commit — the
    // operator asked to read where the build landed, not to keep the previous
    // card up. The folded cards' summaries still carry their live percentages.
    setOpenOverrides({ [engine.id]: true });
    setErrors((prev) => ({ ...prev, [transferId]: '' }));
    void startTransfer<LocalInstallResult>(transferId, {
      descriptor: { kind: 'engine-install', engineId: engine.id, target },
      initial: { stage: 'resolve', asset: '', downloaded: 0, total: 0, assetIndex: 1, assetTotal: 1 },
      request: (signal, onEvent, runOpts) => api.installLocalEngine(engine.id, {
        target,
        onEvent,
        signal,
        ...(runOpts?.restart ? { restart: true } : {}),
      }),
      onOk: (result) => {
        if (result.ok) {
          toast.success(t(upgrade ? 'localModels.updateDone' : 'localModels.installDone'));
        } else if (result.code === 'download-aborted') {
          toast.info(t('localModels.installCancelled'));
          setErrors((prev) => ({ ...prev, [transferId]: t('localModels.installCancelled') }));
        } else {
          const key = result.code ? INSTALL_ERROR_KEYS[result.code] : undefined;
          const base = (key ? t(key) : '') || result.error || t('localModels.installFailed');
          // Keep the concrete cause beside the translated copy: a 403 rate
          // limit and a socket timeout both used to render as the same generic
          // "release lookup failed" line, hiding what the operator has to fix.
          const detail = key && result.error && result.error !== base ? ` (${result.error})` : '';
          const message = `${base}${detail}`;
          toast.error(message);
          setErrors((prev) => ({ ...prev, [transferId]: message }));
        }
        void refresh();
      },
      onCancelled: () => {
        toast.info(t('localModels.installCancelled'));
        setErrors((prev) => ({ ...prev, [transferId]: t('localModels.installCancelled') }));
        void refresh();
      },
      onError: (message) => {
        toast.error(message);
        setErrors((prev) => ({ ...prev, [transferId]: message }));
        void refresh();
      },
    });
  };

  const uninstall = async (engine: LocalEngineCatalogRow, target: string) => {
    const ok = await confirmDialog({
      title: t('localModels.uninstallConfirmTitle'),
      description: t('localModels.uninstallConfirmDesc'),
      confirmLabel: t('localModels.uninstall'),
    });
    if (!ok) return;
    const result = await api.uninstallLocalEngine(engine.id, target);
    if (result.status === 'ok') {
      toast.success(t('localModels.uninstalled'));
      void refresh();
    } else {
      toast.error(result.message || t('localModels.installFailed'));
    }
  };

  /** Install / repair one part of the INSTALLATION (a front-end runtime, a
   *  shape engine). It rides its own transfer, so its bytes and its cancel
   *  are independent of any engine or model transfer. */
  const installAsset = (engine: LocalEngineCatalogRow, asset: LocalEngineAsset) => {
    const transferId = assetTransferId(engine.id, asset.id);
    // Accordion, same as `install`: this card opens, the others close.
    setOpenOverrides({ [engine.id]: true });
    setErrors((prev) => ({ ...prev, [transferId]: '' }));
    void startTransfer<LocalInstallResult>(transferId, {
      descriptor: { kind: 'engine-asset', engineId: engine.id, asset: asset.id },
      initial: { stage: 'resolve', asset: '', downloaded: 0, total: 0, assetIndex: 1, assetTotal: 1 },
      request: (signal, onEvent, runOpts) => api.installLocalEngineAsset(engine.id, asset.id, {
        onEvent,
        signal,
        ...(runOpts?.restart ? { restart: true } : {}),
      }),
      onOk: (result) => {
        if (result.ok) {
          toast.success(t('localModels.assetInstallDone', { name: asset.name }));
        } else if (result.code === 'download-aborted') {
          toast.info(t('localModels.installCancelled'));
        } else if (result.code === 'missing-build-tools') {
          setToolchainGuide(parseToolchainGuide(result.error));
        } else {
          toast.error(result.error || result.message || t('localModels.assetInstallFailed', { name: asset.name }));
        }
        void refresh();
      },
      onCancelled: () => {
        toast.info(t('localModels.installCancelled'));
        void refresh();
      },
      onError: (message) => {
        toast.error(message);
        void refresh();
      },
    });
  };

  const removeAsset = async (engine: LocalEngineCatalogRow, asset: LocalEngineAsset) => {
    const ok = await confirmDialog({
      title: t('localModels.assetRemoveConfirmTitle', { name: asset.name }),
      description: t('localModels.assetRemoveConfirmDesc'),
      confirmLabel: t('localModels.assetRemove'),
    });
    if (!ok) return;
    const result = await api.removeLocalEngineAsset(engine.id, asset.id);
    if (result.status === 'ok') {
      toast.success(t('localModels.assetRemoved', { name: asset.name }));
      void refresh();
    } else {
      toast.error(result.message || t('localModels.assetRemoveFailed'));
    }
  };

  if (loading) {
    return <div style={{ color: 'var(--text-dim)' }}>{t('common.loading')}</div>;
  }
  if (!catalog) {
    return <div style={{ color: 'var(--text-dim)' }}>{t('localModels.installFailed')}</div>;
  }

  const renderCheck = (check: LocalDepCheck) => (
    <div key={check.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
      {check.ok
        ? <CircleCheck size={ICON_SIZE['sm']} style={{ color: 'var(--accent-emerald)', flexShrink: 0 }} />
        : <CircleX size={ICON_SIZE['sm']} style={{ color: 'var(--accent-rose)', flexShrink: 0 }} />}
      <span style={{ color: 'var(--text)' }}>{check.label}</span>
      <span>{check.ok ? check.detail : t('localModels.checkMissing')}</span>
    </div>
  );

  const renderEngine = (engine: LocalEngineCatalogRow) => {
    const picked = targetFor(engine);
    // The live install may be on a target the fresh mount cannot derive yet
    // (the detect probe that feeds targetFor is still in flight), so locate
    // the active transfer by engine prefix first — the card must keep showing its
    // progress across a remount, never just a row of grey buttons.
    const transferId = Object.entries(transfers).find(
      ([key, entry]) => (entry.phase === 'active' || entry.phase === 'paused') && key.startsWith(`engine:${engine.id}:`),
    )?.[0] ?? engineTransferId(engine.id, picked);
    const entry: TransferEntry | undefined = transfers[transferId];
    const activeHere = entry?.phase === 'active';
    const pausedHere = entry?.phase === 'paused';
    const run: TransferView | undefined = activeHere || pausedHere ? entry.run : undefined;
    const busyHere = activeHere || pausedHere;
    const error = errors[transferId] || '';
    const recommended = detect?.recommended[engine.id] ?? null;
    const availability = avail[engine.id] ?? null;
    const availabilityOf = (targetId: string) => availability?.targets?.[targetId] ?? null;
    /** The version the CURRENT release would install for one target. The
     *  probe's `version` is authoritative and the tag only a fallback: the
     *  backend omits `version` when it equals the tag, so llama.cpp (tag IS the
     *  version) arrives as `tag`, while another engine answers with the engine version
     *  parsed out of the asset name (`0.1.69` under release tag `v0.2.22`).
     *  Comparing such a record against the tag alone would report every
     *  install of it as outdated forever. */
    const offeredVersionFor = (targetId: string): string | null => {
      const row = availabilityOf(targetId);
      if (!row?.available) return null;
      return row.version ?? availability?.tag ?? null;
    };
    const pickedUnavailable = (() => {
      const row = availabilityOf(picked);
      return row !== null && !row.available;
    })();
    /** Runtime requirements the machine does not report for one target. An
     *  UNRUN detect is unknown, never a refusal. */
    const unmetDeps = (requires: string[]): string[] => {
      if (!detect) return [];
      const ok = new Set(detect.report.checks.filter((check) => check.ok).map((check) => check.id));
      return requires.filter((dep) => !ok.has(dep));
    };
    const pickedMissingDeps = unmetDeps(engine.targets.find((target) => target.id === picked)?.requires ?? []);
    const installs = engine.installs;
    const pickedInstall = installs.find((item) => item.target === picked) ?? null;
    /** An engine installed ONLY through its own assets (ADR-0045 §7): the
     *  release probe completed and found no release asset for ANY catalog
     *  target, nothing was ever release-installed, and the engine offers
     *  installable assets. Its real install path is the assets block below —
     *  the release picker and the install row would render as dead chrome. */
    const assetDriven = availability !== null
      && installs.length === 0
      && (engine.targets.length > 0 || availability.kind === 'source')
      && engine.targets.every((target) => availabilityOf(target.id)?.available === false)
      && engine.assets.some((asset) => asset.offered && !asset.derived);
    /** "Installed" state for the card summary: a release install exists, or —
     *  for an asset-driven engine — its offered assets are on disk. */
    const engineInstalled = installs.length > 0
      || (assetDriven && engine.assets.some((asset) => asset.installed));
    /** A chip the operator can actually act on: the release ships its asset
     *  (an absent probe row is unknown, not a refusal — same rule as
     *  `targetFor`) and the machine reports its runtime. Mirrors the chip's own
     *  disabled test so ORDER never disagrees with clickability. */
    const usableTarget = (target: LocalEngineTarget): boolean => {
      const row = availabilityOf(target.id);
      if (row !== null && !row.available) return false;
      return unmetDeps(target.requires).length === 0;
    };
    // Installed targets lead: once a build is on disk this card is about
    // maintaining it, and the catalog order (CPU, Vulkan, then every
    // accelerator) would otherwise park the operator's one real build behind
    // rows they never use. After them: the detected recommendation, then every
    // other installable build, and last the ones this release cannot install /
    // this machine cannot run — so the chips a click can act on are never
    // behind a row of dead ones while nothing is installed yet. Partition,
    // never a re-sort — each group keeps the catalog's own order, and
    // pick/install semantics are untouched (a picked chip stays picked
    // wherever it lands).
    const installedTargetIds = new Set(installs.map((item) => item.target));
    const orderedTargets = [
      ...engine.targets.filter((target) => installedTargetIds.has(target.id)),
      ...engine.targets.filter((target) => !installedTargetIds.has(target.id) && target.id === recommended),
      ...engine.targets.filter((target) => !installedTargetIds.has(target.id) && target.id !== recommended && usableTarget(target)),
      ...engine.targets.filter((target) => !installedTargetIds.has(target.id) && target.id !== recommended && !usableTarget(target)),
    ];
    const pct = run && run.total > 0 ? (progressPercent(Math.floor((run.downloaded / run.total) * 100)) ?? 0) : 0;
    const stageLabel = pausedHere
      ? t('localModels.modelDownloadPaused')
      : run
      ? run.stage === 'resolve' ? t('localModels.stageResolve')
        : run.stage === 'extract' ? (run.total > 0 ? t('localModels.stageExtractPct', { asset: run.asset, pct }) : t('localModels.stageExtract', { asset: run.asset }))
          : run.stage === 'finalize' ? t('localModels.stageFinalize')
                          : t('localModels.stageDownload', { asset: run.asset })
      : '';
    // Multi-asset install (llama.cpp CUDA = main + cudart): without the
    // position marker the second asset's 0→100% looks like a restart.
    const assetPosition = run && run.assetTotal > 1 ? ` · ${run.assetIndex}/${run.assetTotal}` : '';
    // Fold default: COLLAPSED for every engine (operator request), and the
    // page is an ACCORDION — at most one card open at a time, managed by the
    // single-entry override map. The summary row carries the state the
    // operator needs without expanding (installed / not-installed, live
    // progress percentage), so a folded card still answers "is it moving".
    const engineOpen = openOverrides[engine.id] ?? false;
    // The picked target and the version the current release would install for
    // it: the install button reads "Update" only when the newer build is
    // actually reachable — an offline probe must not promise an update.
    const pickedOffered = pickedInstall ? offeredVersionFor(picked) : null;
    // STRICTLY newer only: a release list that points at an older tag than the
    // build on disk (nightly tags move) must not offer its own downgrade as an
    // "update" — string inequality would.
    const pickedOutdated = pickedInstall !== null && pickedOffered !== null && isNewerVersion(pickedOffered, pickedInstall.version);
    return (
      <details
        key={engine.id}
        id={`engine-${engine.id}`}
        className="sub-card"
        open={engineOpen}
        onToggle={(e) => {
          // React nulls SyntheticEvent.currentTarget after dispatch and the
          // state updater runs later (batched render) — read `open` NOW.
          // Accordion: opening one card REPLACES the map (the others close).
          // A collapse only clears the map when THIS engine is the one it
          // names: the browser also fires `toggle` for the previous card when
          // React forces it closed after another opened, and clearing there
          // would close the newly opened card too.
          const open = e.currentTarget.open;
          setOpenOverrides((prev) => (open ? { [engine.id]: true } : prev[engine.id] ? {} : prev));
        }}
      >
        {/* The summary IS the card: engine name, repo link, install state and —
            while a transfer runs — its live percentage, so a folded card still
            answers "what is here and is it moving" without expanding. */}
        <summary style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
            <ChevronDown
              size={ICON_SIZE['sm']}
              style={{ flexShrink: 0, color: 'var(--text-dim)', transition: 'transform 0.15s ease', transform: engineOpen ? undefined : 'rotate(-90deg)' }}
            />
            <EngineLogo logo={engine.logo} size={22} />
            <strong style={{ fontSize: 'var(--text-sm)' }}>{engine.name}</strong>
            {/* The repo link lives in the body, not here: a click inside a
                <summary> would toggle the card as well as open the browser. */}
            {availability?.tag && (
              <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                <span title={availability.tag}>{availability.kind === 'source'
                  ? t('localModels.sourceVersion', { tag: availability.tag.slice(0, 7) })
                  : t('localModels.latestRelease', { tag: availability.tag })}</span>
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            {/* The per-engine console switch (ADR-0045 §10) lives in the row of
                switches at the top of the page, not on the card: a disabled
                engine's card is hidden entirely, so a card-mounted switch
                could never be reached to re-enable it. */}
            {engineInstalled ? (
              <>
                <span className="badge badge-success">
                  <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--accent-emerald)', flexShrink: 0 }} />
                  {t('localModels.installed')}
                </span>
                {/* One neutral chip per install: the badge's own uppercase
                    convention suits the target (`cuda-12.4` → CUDA-12.4, a
                    brand spelling), but NOT the release tag — `b8933` and
                    `B8933` are different strings, so the version segment
                    opts out of the transform and goes mono. */}
                {installs.map((item) => {
                  const offered = offeredVersionFor(item.target);
                  const isOutdated = offered !== null && isNewerVersion(offered, item.version);
                  return (
                    <span
                      key={item.target}
                      className={isOutdated ? 'badge badge-info' : 'badge'}
                      style={isOutdated ? undefined : { background: 'var(--chip-bg)', color: 'var(--text-dim)' }}
                      title={isOutdated ? t('localModels.updateAvailableHint', { from: item.version, to: offered }) : undefined}
                    >
                      {item.target}
                      <span aria-hidden style={{ opacity: 0.45 }}>·</span>
                      <span style={{ fontFamily: 'var(--font-mono)', textTransform: 'none' }}>{item.version}</span>
                      {isOutdated && (
                        <>
                          <span aria-hidden style={{ opacity: 0.45 }}>→</span>
                          <span style={{ fontFamily: 'var(--font-mono)', textTransform: 'none' }}>{offered}</span>
                        </>
                      )}
                    </span>
                  );
                })}
              </>
            ) : (
              <span className="badge badge-warning">
                <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--accent-amber)', flexShrink: 0 }} />
                {t('localModels.notInstalled')}
              </span>
            )}
            {busyHere && run && run.total > 0 && (
              <span className="badge" style={{ background: 'var(--chip-bg)', color: 'var(--text-dim)' }}>
                {pct}%
              </span>
            )}
            {!busyHere && error && (
              <span className="badge badge-warning">{t('localModels.installFailed')}</span>
            )}
          </div>
        </summary>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <a href={`https://github.com/${engine.repo}`} target="_blank" rel="noreferrer"
              className="badge" style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', background: 'var(--chip-bg)', color: 'var(--text-dim)' }}>
              {engine.repo}<ExternalLink size={ICON_SIZE['2xs']} />
            </a>
            {availability?.kind === 'source' && /^[a-f0-9]{40}$/i.test(availability.tag ?? '') && (
              <a href={`https://github.com/${engine.repo}/commit/${availability.tag}`} target="_blank" rel="noreferrer" className="badge" title={availability.tag}>
                {t('localModels.sourceVersion', { tag: availability.tag!.slice(0, 7) })}<ExternalLink size={ICON_SIZE['2xs']} />
              </a>
            )}
          </div>

          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
            {engineText(engine.descriptionKey, i18n) ?? engine.description}
          </div>

          {/* Installed facts: where each target lives and which binary serves it. */}
          {installs.map((item) => {
            const offered = offeredVersionFor(item.target);
            const isOutdated = offered !== null && isNewerVersion(offered, item.version);
            return (
              <div key={item.target} style={{ display: 'flex', flexDirection: 'column', gap: '2px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  <span className="badge" style={{ fontSize: 'var(--text-2xs)' }}>{item.target}</span>
                  <span style={{ fontFamily: 'var(--font-mono)' }}>{item.installDir}</span>
                  {/* Update is a PER-TARGET action, offered right where the
                      version lives: the picked chip may be a different build,
                      and the install button below only ever acts on that one.
                      The picked target is skipped here — its update is the
                      primary action below, and two buttons doing the same
                      thing in one card read as two different operations. */}
                  {isOutdated && item.target !== picked && (
                    <button
                      className="btn btn-sm btn-primary"
                      disabled={busyHere || !engine.enabled}
                      title={!engine.enabled ? t('localModels.engineSwitchesHint') : t('localModels.updateHint')}
                      onClick={() => install(engine, item.target, true)}
                    >
                      <ArrowUpCircle size={ICON_SIZE['xs']} />
                      <span>{t('localModels.update')} {item.version} → {offered}</span>
                    </button>
                  )}
                </div>
                {item.binaries.length > 0 && (
                  <div>{t('localModels.binariesLabel')}: {item.binaries.map((bin) => bin.split(/[\\/]/).pop()).join(', ')}</div>
                )}
                {/* A declared companion this build should ship is gone from
                    disk (ADR-0045): the feature it powers degrades silently, so
                    the row says it and offers the one fix — reinstall this
                    build, which re-extracts the archive over it. */}
                {item.missing?.length ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <AlertTriangle size={ICON_SIZE['xs']} style={{ color: 'var(--accent-amber)', flexShrink: 0 }} />
                    <span title={t('localModels.buildMissingHint', { part: item.missing.join(', ') })}>
                      {t('localModels.buildMissing', { part: item.missing.join(', ') })}
                    </span>
                    {item.target !== picked && (
                      <button
                        className="btn btn-sm"
                        disabled={busyHere || !engine.enabled}
                        title={!engine.enabled ? t('localModels.engineSwitchesHint') : t('localModels.buildMissingHint', { part: item.missing.join(', ') })}
                        onClick={() => install(engine, item.target)}
                      >
                        <RefreshCw size={ICON_SIZE['xs']} />
                        <span>{t('localModels.reinstall')}</span>
                      </button>
                    )}
                  </div>
                ) : null}
                <div>{t('localModels.installedAt')}: {formatTimestamp(item.installedAt)}</div>
              </div>
            );
          })}

          {/* Target picker: pills for every target this platform can run, with a
              spark on the detected recommendation and a dot on installed ones.
              One target = no choice to make, the section is folded away. */}
          {engine.targets.length > 1 && !assetDriven && (
            <div>
            <div style={{ ...sectionTitle, marginBottom: '6px' }}>
              <Cpu size={ICON_SIZE['sm']} />
              <span>{t('localModels.targetLabel')}</span>
            </div>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              {orderedTargets.map((target) => {
                const isPicked = target.id === picked;
                const isRecommended = target.id === recommended;
                const isInstalled = installs.some((item) => item.target === target.id);
                const targetAvail = availabilityOf(target.id);
                const isUnavailable = targetAvail !== null && !targetAvail.available;
                const missingDeps = unmetDeps(target.requires);
                const chipDisabled = busyHere || isUnavailable || missingDeps.length > 0;
                return (
                  <button
                    key={target.id}
                    type="button"
                    disabled={chipDisabled}
                    onClick={() => setSelected((prev) => ({ ...prev, [engine.id]: target.id }))}
                    className={isPicked ? 'badge badge-success' : 'badge'}
                    style={{
                      cursor: chipDisabled ? 'not-allowed' : 'pointer',
                      background: isPicked ? undefined : 'var(--chip-bg)',
                      color: isPicked ? undefined : 'var(--text-dim)',
                      opacity: isUnavailable || missingDeps.length > 0 ? 0.45 : 1,
                      display: 'inline-flex', alignItems: 'center', gap: '5px',
                      /* One step above the badge tag but below the run page's
                       * md controls: this picker lives inside a dense card, and
                       * md here towers over the card's 11-12px text. */
                      padding: '3px 10px', fontSize: 'var(--text-xs)', textTransform: 'none', letterSpacing: 'var(--tracking-normal)',
                    }}
                    title={isUnavailable
                      ? t('localModels.targetUnavailable', { tag: availability?.tag ?? '' })
                      : missingDeps.length > 0
                        ? t('localModels.targetNeeds', { deps: missingDeps.join(', ') })
                        : target.note
                          ? engineText(target.note, i18n)
                          : target.requires.join(', ')}
                  >
                    {isRecommended && <Sparkles size={ICON_SIZE['xs']} style={{ color: 'var(--accent-amber)' }} />}
                    {isInstalled && <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--accent-emerald)', flexShrink: 0 }} />}
                    {target.label}
                    {target.approxBytes > 0 && <span style={{ opacity: 0.7 }}>~{fmtMB(target.approxBytes)}</span>}
                  </button>
                );
              })}
            </div>
          </div>
          )}

          {error && (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{error}</div>
          )}

          {/* Install / cancel / uninstall — per picked target. The install
              button doubles as the progress readout while a transfer is live;
              the label is stage-aware: a percentage only makes sense while
              bytes are moving — the extract step reports archive-read progress
              (downloaded/total become archive bytes), while finalize stays
              pinned at 100% and must say so instead of reading as a stuck
              "downloading 100%". An asset-driven engine never installs from
              releases, so the row would hold a disabled button and a stale
              "unavailable" note beside its real assets block — keep it only
              while a transfer it owns is still visible. */}
          {(!assetDriven || busyHere) && (
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            {busyHere ? (
              <>
                <button className="btn btn-sm" disabled>
                  {activeHere && <Loader2 size={ICON_SIZE['sm']} style={SPIN} />}
                  <span>{pausedHere
                    ? t('localModels.modelDownloadPaused')
                    : !run || run.stage === 'resolve'
                      ? t('localModels.installing')
                      : run.stage === 'extract'
                        ? run.total > 0 ? t('localModels.stageExtractPct', { asset: run.asset, pct }) : t('localModels.stageExtract', { asset: run.asset })
                        : run.stage === 'finalize'
                          ? t('localModels.stageFinalize')
                          : run.indeterminate
                            ? t('localModels.installing')
                            : run.total > 0 ? t('localModels.installingPct', { pct }) : t('localModels.installing')}</span>
                </button>
                {/* The point of no return: extraction cannot be interrupted
                    (extractTarGz takes no signal) and the gateway finishes what
                    it started — single-asset installs complete and register.
                    Offering a Pause/Cancel here only produced "cancelled" followed by a
                    surprising "installed" on refresh, or a pointless full re-download
                    that queued behind the very extract it tried to stop. */}
                {activeHere && canPauseTransfer(transferId) && (
                  <button
                    className="btn btn-sm"
                    disabled={!run || run.stage === 'extract' || run.stage === 'finalize'}
                    title={!run || run.stage === 'extract' || run.stage === 'finalize' ? t('localModels.installCancelLocked') : undefined}
                    onClick={() => pauseTransfer(transferId)}
                  >
                    {t('localModels.modelDownloadPause')}
                  </button>
                )}
                {pausedHere && (
                  <>
                    <button className="btn btn-sm" onClick={() => resumeTransfer(transferId)}>
                      {t('localModels.modelDownloadResume')}
                    </button>
                    <button
                      className="btn btn-sm"
                      onClick={() => restartTransfer(transferId)}
                    >
                      {t('localModels.modelDownloadRestart')}
                    </button>
                  </>
                )}
                <button
                  className="btn btn-sm"
                  disabled={activeHere && (!run || run.stage === 'extract' || run.stage === 'finalize')}
                  title={activeHere && (!run || run.stage === 'extract' || run.stage === 'finalize') ? t('localModels.installCancelLocked') : undefined}
                  onClick={() => cancelTransfer(transferId)}
                >
                  {t('common.cancel')}
                </button>
                {run && run.total === 0 && run.downloaded > 0 && (
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                    {t('localModels.installingSize', { mb: fmtMB(run.downloaded) })}
                  </span>
                )}
              </>
            ) : (
              <>
                <button
                  className="btn btn-sm btn-primary"
                  disabled={busyHere || engine.targets.length === 0 || pickedUnavailable || pickedMissingDeps.length > 0 || !engine.enabled}
                  onClick={() => install(engine, undefined, pickedOutdated)}
                  title={
                    !engine.enabled
                      ? t('localModels.engineSwitchesHint')
                      : pickedMissingDeps.length > 0
                        ? t('localModels.targetNeeds', { deps: pickedMissingDeps.join(', ') })
                        : pickedOutdated ? t('localModels.updateHint') : undefined
                  }
                >
                  {pickedOutdated ? <ArrowUpCircle size={ICON_SIZE['sm']} /> : <Download size={ICON_SIZE['sm']} />}
                  <span>
                    {pickedOutdated
                      ? `${t('localModels.update')} ${pickedInstall?.version} → ${pickedOffered}`
                      : pickedInstall ? t('localModels.reinstall') : t('localModels.install')}
                  </span>
                </button>
                {hasTransferDescriptor(transferId) && (
                  <button
                    className="btn btn-sm"
                    onClick={() => {
                      setErrors((prev) => ({ ...prev, [transferId]: '' }));
                      restartTransfer(transferId);
                    }}
                  >
                    {t('localModels.modelDownloadRestart')}
                  </button>
                )}
                {pickedUnavailable && (
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
                    {t('localModels.targetUnavailable', { tag: availability?.tag ?? '' })}
                  </span>
                )}
                {!pickedUnavailable && pickedMissingDeps.length > 0 && (
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
                    {t('localModels.targetNeeds', { deps: pickedMissingDeps.join(', ') })}
                  </span>
                )}
                {pickedInstall && (
                  <button className="btn btn-sm" disabled={busyHere} onClick={() => void uninstall(engine, picked)}>
                    <Trash2 size={ICON_SIZE['sm']} />
                    <span>{t('localModels.uninstall')} · {picked}</span>
                  </button>
                )}
                {picked && detect && (
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                    {t('localModels.recommended')}: {recommended ?? t('localModels.recommendNone')}
                  </span>
                )}
              </>
            )}
          </div>
          )}

          {busyHere && run && (run.total > 0 || run.indeterminate) && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <div style={{ height: 4, borderRadius: 999, background: 'var(--divider)', overflow: 'hidden' }}>
                <div
                  className={run.indeterminate ? 'model-progress-indeterminate' : undefined}
                  style={{
                    ...(run.indeterminate ? {} : { width: `${pct}%` }),
                    height: '100%',
                    background: pausedHere ? 'var(--accent-amber)' : 'var(--accent)',
                    transition: 'width 0.2s ease',
                  }}
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                <span>{stageLabel}{assetPosition}</span>
                {run.indeterminate
                  ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} />
                  : <span>{fmtMB(run.downloaded)} / {fmtMB(run.total)}</span>}
              </div>
            </div>
          )}
          {/* Installation assets (ADR-0045 §7): the front-end runtime every
              launch goes through, and the per-geometry shape engines. They are
              parts of the INSTALLATION, not of any model — listed here so
              nothing the engine needs can sit on disk invisible or stay when it
              is no longer wanted. */}
          {engine.assets.length > 0 && (
            <fieldset id={`engine-assets-${engine.id}`} style={{ border: '1px solid var(--divider)', borderRadius: 10, padding: '12px 14px', margin: 0, display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
              <legend style={{ ...sectionTitle, fontSize: 'var(--text-xs)', padding: '0 6px' }}>
                <Package size={ICON_SIZE['sm']} />
                <span>{t('localModels.assetTitle')}</span>
              </legend>
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
                {t('localModels.assetHint')}
              </div>
              {engine.assets.map((asset, index) => {
                const assetTransferKey = assetTransferId(engine.id, asset.id);
                const assetEntry = transfers[assetTransferKey];
                const assetActive = assetEntry?.phase === 'active';
                const assetPaused = assetEntry?.phase === 'paused';
                const assetRun = assetActive || assetPaused ? assetEntry.run : undefined;
                const assetBusy = assetActive || assetPaused;
                const installed = asset.installed;
                const offered = asset.offered;
                // A tree with no recorded version came from outside this
                // gateway's installer; an offered build only reads as newer
                // when there is a version to compare it with.
                const outdated = !!(installed && offered
                  && (!installed.version || (availability?.kind === 'source' ? offered.version !== installed.version : isNewerVersion(offered.version, installed.version))));
                const assetPct = assetRun && assetRun.total > 0
                  ? (progressPercent(Math.floor((assetRun.downloaded / assetRun.total) * 100)) ?? 0)
                  : 0;
                return (
                  <div
                    key={asset.id}
                    id={`engine-asset-${engine.id}-${asset.id}`}
                    style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0, ...(index > 0 ? { borderTop: '1px solid var(--divider)', paddingTop: 8 } : {}) }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 'var(--text-xs)' }}>
                      <span style={{ fontWeight: 'var(--font-semibold)'}}>{engineText(asset.label, i18n)}</span>
                      <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-dim)' }}>{asset.name}</span>
                      {asset.description && <span style={{ flexBasis: '100%', color: 'var(--text-dim)' }}>{engineText(asset.description, i18n)}</span>}
                      {installed ? (
                        <span className="badge badge-success">
                          <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--accent-emerald)', flexShrink: 0 }} />
                          <span title={installed.version}>{availability?.kind === 'source' ? installed.version?.slice(0, 7) ?? t('localModels.assetVersionUnknown') : installed.version ?? t('localModels.assetVersionUnknown')}</span>
                          {installed.target && (
                            <>
                              <span aria-hidden style={{ opacity: 0.45 }}>·</span>
                              {installed.target}
                            </>
                          )}
                        </span>
                      ) : (
                        <span className="badge badge-warning">
                          <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--accent-amber)', flexShrink: 0 }} />
                          {t('localModels.notInstalled')}
                        </span>
                      )}
                      {installed && outdated && offered && (
                        <span className="badge badge-info" title={t('localModels.updateAvailableHint', { from: installed.version ?? asset.name, to: offered.version })}>
                          → {availability?.kind === 'source' ? offered.version.slice(0, 7) : offered.version}
                        </span>
                      )}
                      {installed && !installed.managed && (
                        <span title={t('localModels.assetPinnedHint')}>{t('localModels.assetPinned')}</span>
                      )}
                      {installed && asset.missing?.length ? (
                        <span
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--accent-amber)' }}
                          title={t('localModels.buildMissingHint', { part: asset.missing.join(', ') })}
                        >
                          <AlertTriangle size={ICON_SIZE['xs']} style={{ flexShrink: 0 }} />
                          {t('localModels.buildMissing', { part: asset.missing.join(', ') })}
                        </span>
                      ) : null}
                      {asset.derived ? (
                        // Auto-derived from installing the engine (e.g. a
                        // declaration written beside its binary): no separate
                        // archive, no install/remove action. It is a status
                        // detail, restored by reinstalling the engine itself.
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                          {t('localModels.assetDerivedHint')}
                        </span>
                      ) : assetBusy ? (
                        <>
                          {assetActive && canPauseTransfer(assetTransferKey) && (
                            <button
                              className="btn btn-sm"
                              disabled={!assetRun || assetRun.stage === 'extract' || assetRun.stage === 'finalize'}
                              title={!assetRun || assetRun.stage === 'extract' || assetRun.stage === 'finalize' ? t('localModels.installCancelLocked') : undefined}
                              onClick={() => pauseTransfer(assetTransferKey)}
                            >
                              {t('localModels.modelDownloadPause')}
                            </button>
                          )}
                          {assetPaused && (
                            <>
                              <button className="btn btn-sm" onClick={() => resumeTransfer(assetTransferKey)}>
                                {t('localModels.modelDownloadResume')}
                              </button>
                              <button className="btn btn-sm" onClick={() => restartTransfer(assetTransferKey)}>
                                {t('localModels.modelDownloadRestart')}
                              </button>
                            </>
                          )}
                          <button
                            className="btn btn-sm"
                            disabled={assetActive && (!assetRun || assetRun.stage === 'extract' || assetRun.stage === 'finalize')}
                            title={assetActive && (!assetRun || assetRun.stage === 'extract' || assetRun.stage === 'finalize') ? t('localModels.installCancelLocked') : undefined}
                            onClick={() => cancelTransfer(assetTransferKey)}
                          >
                            {t('common.cancel')}
                          </button>
                        </>
                      ) : (
                        <>
                          {/* `installed.managed: false` is the operator's own tree (a setup pin or a discovered vendor
                              install): the engine runtime refuses to reinstall or delete it, so no action is offered.
                              `outdated` therefore only labels a managed row (Update vs Reinstall). */}
                          {offered && (!installed || installed.managed) && (
                            <button
                              className={installed && !outdated ? 'btn btn-sm' : 'btn btn-sm btn-primary'}
                              disabled={!engine.enabled}
                              title={!engine.enabled ? t('localModels.engineSwitchesHint') : undefined}
                              onClick={() => installAsset(engine, asset)}
                            >
                              {installed
                                ? (outdated ? <ArrowUpCircle size={ICON_SIZE['xs']} /> : <RefreshCw size={ICON_SIZE['xs']} />)
                                : <Download size={ICON_SIZE['xs']} />}
                              <span>
                                {installed
                                  ? (outdated ? t('localModels.update') : t('localModels.reinstall'))
                                  : t('localModels.install')}
                              </span>
                            </button>
                          )}
                          {hasTransferDescriptor(assetTransferKey) && (
                            <button className="btn btn-sm" onClick={() => restartTransfer(assetTransferKey)}>
                              {t('localModels.modelDownloadRestart')}
                            </button>
                          )}
                          {installed?.managed && (
                            <button className="btn btn-sm" onClick={() => void removeAsset(engine, asset)}>
                              <Trash2 size={ICON_SIZE['xs']} />
                              <span>{t('localModels.assetRemove')}</span>
                            </button>
                          )}
                          {!offered && !installed && (
                            <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--accent-amber)' }}>
                              {t('localModels.assetNoArchive')}
                            </span>
                          )}
                        </>
                      )}
                    </div>
                    {assetBusy && assetRun && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                        <div style={{ flex: 1, height: 4, borderRadius: 999, background: 'var(--divider)', overflow: 'hidden' }}>
                          <div
                            className={assetRun.indeterminate ? 'model-progress-indeterminate' : undefined}
                            style={{
                              ...(assetRun.indeterminate ? {} : { width: `${assetPct}%` }),
                              height: '100%',
                              background: assetPaused ? 'var(--accent-amber)' : 'var(--accent)',
                              transition: 'width 0.2s ease',
                            }}
                          />
                        </div>
                        <span style={{ flexShrink: 0 }}>
                          {assetPaused
                            ? t('localModels.modelDownloadPaused')
                            : assetRun.stage === 'extract'
                            ? (assetRun.total > 0 ? t('localModels.stageExtractPct', { asset: assetRun.asset, pct: assetPct }) : t('localModels.stageExtract', { asset: assetRun.asset }))
                            : assetRun.stage === 'finalize'
                              ? t('localModels.stageFinalize')
                              : t('localModels.stageDownload', { asset: assetRun.asset })}
                        </span>
                        {assetRun.indeterminate
                          ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} />
                          : <span style={{ fontFamily: 'var(--font-mono)', flexShrink: 0 }}>{fmtMB(assetRun.downloaded)} / {fmtMB(assetRun.total)}</span>}
                      </div>
                    )}
                  </div>
                );
              })}
            </fieldset>
          )}

          {/* Engine setup (ADR-0045 §10): installation-level facts, one set per
              engine — declared by the engine, rendered generically. An empty
              field means auto-discovery owns the value. It sits AFTER the
              install action: setup overrides feed discovery, but installing is
              the card's primary job and must not wait behind a config form.
              Bordered as one fieldset so the form reads as a group distinct
              from the target picker and install row above it. */}
          {engine.runtime?.setup && (
            <fieldset id={`engine-setup-${engine.id}`} style={{ border: '1px solid var(--divider)', borderRadius: 10, padding: '12px 14px', margin: 0, display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
              <legend style={{ ...sectionTitle, fontSize: 'var(--text-xs)', padding: '0 6px' }}>
                <Settings2 size={ICON_SIZE['sm']} />
                <span>{t('localModels.engineSetupTitle')}</span>
              </legend>
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
                {engineText(engine.runtime.setup.intro, i18n)}
              </div>
              {engine.runtime.setup.fields.map((field) => (
                <div key={field.key} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <span style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)'}}>{engineText(field.label, i18n)}</span>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <input
                      className="input"
                      type="text"
                      value={setupValue(engine.id, field.key)}
                      placeholder={(field.derived && setupResolved[engine.id]?.[field.key]) || t('localModels.engineSetupAuto')}
                      style={{ flex: 1, minWidth: 0, ...(field.mono ? { fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)' } : {}) }}
                      onChange={(e) =>
                        setSetupDrafts((prev) => ({
                          ...prev,
                          [engine.id]: { ...(prev[engine.id] ?? setupStored[engine.id] ?? {}), [field.key]: e.target.value },
                        }))
                      }
                    />
                    {(field.picker === 'directory' || field.picker === 'file') && (
                      <button
                        className="btn btn-sm"
                        style={{ flexShrink: 0, justifyContent: 'center' }}
                        title={t('localModels.engineSetupBrowse')}
                        onClick={() => setSetupPicker({
                          engineId: engine.id,
                          fieldKey: field.key,
                          mode: field.picker === 'file' ? 'file' : 'dir',
                        })}
                      >
                        <FolderOpen size={ICON_SIZE['sm']} />
                      </button>
                    )}
                  </div>
                  {field.hint && (
                    <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{engineText(field.hint, i18n)}</span>
                  )}
                </div>
              ))}
              <div>
                <button
                  className="btn btn-sm btn-primary"
                  disabled={!!setupSaving[engine.id]}
                  onClick={() => void saveEngineSetup(engine.id)}
                >
                  {setupSaving[engine.id] && <Loader2 size={ICON_SIZE['xs']} style={SPIN} />}
                  <span>{t('localModels.engineSetupSave')}</span>
                </button>
              </div>
            </fieldset>
          )}
          {engine.runtime?.drafter === true && <DrafterRow />}
          {!busyHere && installs.length === 0 && (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.resumableHint')}</div>
          )}
        </div>
      </details>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '14px', flex: 1, minHeight: 0 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', maxWidth: 560 }}>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
              {t('localModels.description')}
            </div>
            {/* Staged engine archives die with the sweep once they are a week
                old (ADR-0022) — shown so the operator does not read them as an
                install in progress. */}
            {catalog.partialBytes > 0 && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {t('localModels.partialBytes', { size: fmtGiB(catalog.partialBytes) })}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {/* The egress, switchable here too (the market header carries the
                same control; both paint one stored setting). Unresolved while
                the settings read has not landed — a loader, never a segment.
                The refresh action probes availability over the picked egress,
                so the route and the action share one frame. */}
            {egressState.known ? (
              <>
                <ActionSegGroup
                  ariaLabel={t('localModels.egressLabel')}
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
                  actionLabel={t('localModels.refresh')}
                  actionIcon={<RefreshCw size={ICON_SIZE['sm']} aria-hidden style={probing ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />}
                  onAction={() => { void refresh(); void runProbe(); }}
                  actionDisabled={probing}
                />
                {egressState.egress === 'proxy' && !egressState.proxyConfigured && (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }} title={t('localModels.egressNoEndpoint')}>
                    <AlertTriangle size={ICON_SIZE['xs']} />
                  </span>
                )}
              </>
            ) : (
              <>
                <Loader2 size={ICON_SIZE['sm']} style={SPIN} aria-label={t('common.refresh')} />
                <button
                  className="btn btn-sm"
                  onClick={() => { void refresh(); void runProbe(); }}
                  disabled={probing}
                >
                  <RefreshCw size={ICON_SIZE['sm']} aria-hidden style={probing ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
                  <span>{t('localModels.refresh')}</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* The row of engine switches (ADR-0045 §10): one chip per registered
            engine, INCLUDING the disabled ones — this row is the only place a
            disabled engine is still visible, so it is also the way back. A
            flip writes the same stored flag the settings page's switch card
            writes, optimistically; a refusal rolls the chip back. */}
        {allEngines && allEngines.length > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', flexShrink: 0 }}>
              {t('localModels.engineSwitchesTitle')}:
            </span>
            {allEngines.map((engine) => (
              <button
                key={engine.id}
                type="button"
                role="switch"
                aria-checked={engine.enabled}
                title={t('localModels.engineSwitchesHint')}
                onClick={() => void setEngineEnabled(engine.id, !engine.enabled)}
                className="badge"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '0 10px',
                  minHeight: 24,
                  boxSizing: 'border-box',
                  borderRadius: 999,
                  border: 'none',
                  cursor: 'pointer',
                  fontSize: 'var(--text-xs)',
                  lineHeight: 'var(--leading-16)',
                  textTransform: 'none',
                  letterSpacing: 'var(--tracking-normal)',
                  boxShadow: 'inset 0 0 0 1px var(--divider)',
                  opacity: engine.enabled ? 1 : 0.75,
                  transition: 'opacity 0.15s ease',
                }}
              >
                <span
                  aria-hidden
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: '50%',
                    flexShrink: 0,
                    background: engine.enabled ? 'var(--accent-emerald)' : 'var(--divider)',
                  }}
                />
                <EngineLogo logo={engine.logo} size={16} />
                <span>{engine.name}</span>
              </button>
            ))}
            {/* Engines beyond the built-in catalog ship as local-engine
                packages. The link closes the switch row — the one place that
                already enumerates every engine — and the type param lands on
                the filtered system plugins list. */}
            <Link className="btn btn-xs" to="/plugins/installed?type=local-engine" title={t('pluginPage.typeLocalEngine')}>
              <Puzzle size={ICON_SIZE['sm']} aria-hidden />
              <span>{t('localModels.moreEngines')}</span>
            </Link>
          </div>
        )}

        <div data-pane-scroll style={CONTENT_SCROLL}>
          {/* Dependency probe: one card, one button, results stay until the next
              probe — the answer ages with the machine, not with the page. */}
          <div className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <div style={sectionTitle}>
                <Cpu size={ICON_SIZE['sm']} />
                <span>{t('localModels.detectTitle')}</span>
                <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontWeight: 'var(--font-regular)'}}>
                  {catalog.platform}/{catalog.arch}
                </span>
              </div>
              <button className="btn btn-sm" onClick={() => void runDetect()} disabled={detecting}>
                {detecting ? <Loader2 size={ICON_SIZE['sm']} style={SPIN} /> : <Sparkles size={ICON_SIZE['sm']} />}
                <span>{detecting ? t('localModels.detecting') : t('localModels.detectAction')}</span>
              </button>
            </div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
              {t('localModels.detectHint')}
            </div>
            {detect && (
              <>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  {detect.report.checks.map(renderCheck)}
                </div>
                <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                  <span>
                    {t('localModels.gpusLabel')}: {detect.report.gpus.length > 0 ? detect.report.gpus.join(', ') : t('localModels.noGpu')}
                  </span>
                  {detect.report.cudaVersion && <span>CUDA {detect.report.cudaVersion}</span>}
                  <span>
                    {t('localModels.recommended')}:
                    {' '}
                    {visibleEngines?.map((engine, index) => (
                      <React.Fragment key={engine.id}>
                        {index > 0 ? ' · ' : ''}
                        {engine.name} = {detect.recommended[engine.id] ?? t('localModels.recommendNone')}
                      </React.Fragment>
                    ))}
                  </span>
                </div>
              </>
            )}
          </div>

          {visibleEngines?.map(renderEngine)}
        </div>
      </div>

      {/* Engine setup path picker: the same server-side browser the
          storage-dir setting uses — it walks the GATEWAY machine's filesystem,
          which is the machine the path must exist on. */}
      <FilePickerModal
        open={setupPicker !== null}
        mode={setupPicker?.mode ?? 'dir'}
        initialPath={setupPicker ? setupValue(setupPicker.engineId, setupPicker.fieldKey) : ''}
        onPick={(picked) => {
          if (setupPicker) {
            const { engineId, fieldKey } = setupPicker;
            setSetupDrafts((prev) => ({
              ...prev,
              [engineId]: { ...(prev[engineId] ?? setupStored[engineId] ?? {}), [fieldKey]: picked },
            }));
          }
          setSetupPicker(null);
        }}
        onClose={() => setSetupPicker(null)}
      />
      {toolchainGuide ? (
        <ToolchainGuideDialog guide={toolchainGuide} onClose={() => setToolchainGuide(null)} />
      ) : null}
    </div>
  );
};
