/**
 * Global Proxy — machine-wide capture into the OCR ingress rule table
 * (ADR-0018 / ADR-0022).
 *
 * The page opens with an explicit two-mode choice:
 *  - System proxy: points the OS proxy at the inbound ingress proxy; only
 *    applications that honour the OS proxy traverse the ingress rule table.
 *  - TUN: captures all machine TCP/UDP traffic into the same ingress rule
 *    table, including applications that ignore the OS proxy. Activation needs
 *    administrator/root privileges and a TUN-capable platform; when those are
 *    missing the backend reports the concrete reason and the option stays
 *    visible with that explanation.
 *
 * Both modes feed ONE OCR target: the ingress proxy. The outbound core's mixed
 * port is never exposed as a proxy target.
 */
import React, { useCallback, useEffect, useId, useState, useSyncExternalStore } from 'react';
import { Link, useOutletContext } from 'react-router-dom';
import { MonitorCog, Network, Eraser, ArrowRight, Link2, Copy, AlertTriangle, Download, Loader2, Square, Route, Terminal, ChevronDown, ChevronRight, ScanSearch } from 'lucide-react';
import { Combobox } from '../../components/Combobox';
import { CodePre } from '../../components/CodePre';
import { ENV_SHELLS, setSnippet, clearSnippet, type EnvShell } from '../../lib/proxy-snippets';
import { api, type GlobalProxyMode, type GlobalProxyStatus, type InstallTunResult, type TunAdapter, type TunAdapterList } from '../../lib/api';
import { ingressStartFailureText } from '../../lib/ingress-status';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../../components/ToastProvider';
import { useConfirmChoice } from '../../components/ConfirmProvider';
import { Dialog } from '../../components/Dialog';
import { InfoTip } from '../../components/InfoTip';
import {
  canPauseTransfer,
  canRestartTransfer,
  cancelTransfer,
  getTransferSnapshot,
  pauseTransfer,
  restartTransfer,
  resumeTransfer,
  startTransfer,
  subscribeTransfers,
} from '../../lib/transferStore';
import { copyToClipboard } from '../../lib/clipboard';
import { FONT_MONO } from '../../lib/fonts';
import { ProxyPathProbeDialog } from './ProxyPathProbeDialog';
import { ICON_SIZE } from '../../lib/icon-size';

const STATE_KEYS: Record<GlobalProxyStatus['state'], string> = {
  on: 'proxyLog.sysStateOn',
  off: 'proxyLog.sysStateOff',
  external: 'proxyLog.sysStateExternal',
  stale: 'proxyLog.sysStateStale',
  unsupported: 'proxyLog.sysStateUnsupported',
  unreadable: 'proxyLog.sysStateUnreadable',
};

/** The operator's chosen capture mode is TUN: a live marker, or a persisted
 *  selection that a restart could not restore (older gateways omit `selected`). */
const tunChosen = (gp: GlobalProxyStatus): boolean => gp.mode === 'tun' || gp.tun?.selected === true;

const MODE_CARD_DESC: React.CSSProperties = {
  fontSize: 'var(--text-xs)',
  color: 'var(--text-dim)',
  lineHeight: 'var(--leading-normal)',
};

const SPIN: React.CSSProperties = { animation: 'ocr-spin 0.8s linear infinite' };
const TUN_TRANSFER_ID = 'mihomo:tun';
const TUN_BACKEND_TRANSFER_ID = 'tun';
const TUN_ADAPTER_CELL: React.CSSProperties = {
  padding: '4px 12px 4px 0',
  textAlign: 'left',
  verticalAlign: 'top',
};
/** One tickable adapter in the uninstall dialog. */
const TUN_REMOVAL_ROW: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 10,
  padding: '6px 0',
  fontSize: 'var(--text-sm)',
  lineHeight: 'var(--leading-snug)',
  color: 'var(--text-main)',
  cursor: 'pointer',
};

/**
 * Uninstalling the leftover Wintun adapters: the selection IS the confirm. The
 * operator ticks what goes — nothing is ticked when it opens — and the action
 * names the count. The tick lives only as long as the dialog: closing it
 * discards the selection, so nothing is ever carried over from an earlier view
 * of the machine. The listing behind it stays a pure diagnostic.
 */
const TunAdapterRemovalDialog: React.FC<{
  /** The removable adapters of the listing on screen. */
  adapters: TunAdapter[];
  /** A disconnected adapter is left alone (TAP-Windows): said under the list. */
  leftAlone: boolean;
  busy: boolean;
  onClose: () => void;
  onConfirm: (devices: string[]) => void;
}> = ({ adapters, leftAlone, busy, onClose, onConfirm }) => {
  const { t } = useI18n();
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set());
  const devices = adapters.filter((adapter) => ticked.has(adapter.device)).map((adapter) => adapter.device);
  const toggle = (device: string) => {
    setTicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(device)) next.add(device);
      return next;
    });
  };
  /** The header box: ticks every adapter, or clears them all. */
  const toggleAll = () => {
    setTicked((prev) => (
      adapters.every((adapter) => prev.has(adapter.device))
        ? new Set()
        : new Set(adapters.map((adapter) => adapter.device))
    ));
  };
  return (
    <Dialog
      title={t('proxyLog.gpTunAdaptersRemoveTitle')}
      subtitle={<span>{t('proxyLog.gpTunAdaptersRemoveDesc')}</span>}
      onClose={onClose}
      closeLabel={t('common.close')}
      closeDisabled={busy}
      width={520}
      footerRight={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
          <button className="btn btn-danger" disabled={busy || devices.length === 0} onClick={() => onConfirm(devices)}>
            {busy ? <Loader2 size={ICON_SIZE['sm']} style={SPIN} /> : <Eraser size={ICON_SIZE['sm']} />}
            <span>{t('proxyLog.gpTunAdaptersRemoveBtnSelected', { n: devices.length })}</span>
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {/* One row per removable adapter: an adapter in use or a TAP adapter is
            not listed at all, so it cannot even be ticked. */}
        {adapters.length > 1 && (
          <label style={{ ...TUN_REMOVAL_ROW, color: 'var(--text-dim)' }}>
            <input
              type="checkbox"
              aria-label={t('proxyLog.gpTunAdaptersSelectAll')}
              checked={devices.length === adapters.length}
              ref={(el) => {
                if (el) el.indeterminate = devices.length > 0 && devices.length < adapters.length;
              }}
              disabled={busy}
              onChange={toggleAll}
            />
            <span>{t('proxyLog.gpTunAdaptersSelectAll')}</span>
          </label>
        )}
        {adapters.map((adapter) => (
          <label key={adapter.device} style={TUN_REMOVAL_ROW}>
            <input
              type="checkbox"
              aria-label={t('proxyLog.gpTunAdaptersSelectOne', { name: adapter.device })}
              checked={ticked.has(adapter.device)}
              disabled={busy}
              onChange={() => toggle(adapter.device)}
            />
            <span style={{ wordBreak: 'break-all' }}>
              <span style={{ fontFamily: FONT_MONO }}>{adapter.device}</span>
              {adapter.description && <span style={{ color: 'var(--text-dim)' }}> · {adapter.description}</span>}
            </span>
          </label>
        ))}
      </div>
      {leftAlone && (
        <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-xs)', lineHeight: 'var(--leading-normal)' }}>
          {t('proxyLog.gpTunAdaptersRemoveTapNote')}
        </div>
      )}
    </Dialog>
  );
};

type PillTone = 'success' | 'warning' | 'muted';

const PILL_COLORS: Record<PillTone, string> = {
  success: 'var(--accent-emerald)',
  warning: 'var(--accent-amber)',
  muted: 'var(--text-dim)',
};

const StatusPill: React.FC<{ tone: PillTone; label: string; style?: React.CSSProperties }> = ({ tone, label, style }) => (
  <span
    className="badge"
    style={{
      fontSize: 'var(--text-2xs)',
      border: '1px solid var(--divider)',
      color: PILL_COLORS[tone],
      background: 'var(--chip-bg)',
      ...style,
    }}
  >
    {tone === 'warning' && <AlertTriangle size={ICON_SIZE['xs']} aria-hidden />}
    <span>{label}</span>
  </span>
);

const modeCardStyle = (selected: boolean): React.CSSProperties => ({
  display: 'flex',
  flexDirection: 'column',
  gap: '10px',
  padding: '16px',
  borderRadius: '10px',
  border: `1px solid ${selected ? 'var(--accent)' : 'var(--card-border)'}`,
  background: selected ? 'var(--chip-bg)' : 'var(--bg-elev)',
  cursor: 'pointer',
  textAlign: 'left',
  font: 'inherit',
  color: 'inherit',
  outline: 'none',
});

const radioDotStyle = (selected: boolean): React.CSSProperties => ({
  width: 16,
  height: 16,
  borderRadius: '50%',
  border: `2px solid ${selected ? 'var(--accent)' : 'var(--divider)'}`,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
});

const MetaRow: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
    <span style={{ marginRight: '6px' }}>{label}</span>
    <span style={{ fontFamily: FONT_MONO, wordBreak: 'break-all' }}>{children}</span>
  </div>
);

// Color the small subset emitted by the gateway, not arbitrary JavaScript.
const renderPacScript = (text: string): React.ReactNode => {
  const parts: React.ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(/(\/\/[^\r\n]*)|('(?:\\[^\r\n]|[^'\\\r\n])*'|"(?:\\[^\r\n]|[^"\\\r\n])*")|\b(?:function|if|return)\b/g)) {
    const [token, comment, string] = match;
    const start = match.index;
    const kind = comment ? 'comment' : string ? 'value' : 'keyword';
    parts.push(text.slice(end, start), <span key={start} className={`code-pre-token-${kind}`}>{token}</span>);
    end = start + token.length;
  }
  parts.push(text.slice(end));
  return parts;
};

// These are the generated proxy environment commands, not a general shell grammar.
const renderShellLine = (line: string): React.ReactNode => {
  const match = /^(?:(export |set |unset |Remove-Item ))?((?:\$env:|Env:)?[A-Z_][A-Z_0-9]*)(?:(=)(.*)|( -ErrorAction )(\S+))?(\r?)$/.exec(line);
  if (!match) return line;
  const [, command, variable, equals, value, option, argument, ending] = match;
  return (
    <>
      {command && <span className="code-pre-token-keyword">{command}</span>}
      <span className="code-pre-token-variable">{variable}</span>
      {equals}
      {option && <span className="code-pre-token-keyword">{option}</span>}
      {(value || argument) && <span className="code-pre-token-value">{value || argument}</span>}
      {ending}
    </>
  );
};

const PacScriptPreview: React.FC = () => {
  const { t } = useI18n();
  const [script, setScript] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    // The console proxies this gateway route in dev, too. The copyable PAC URL
    // is for external clients and can have a different origin from the console.
    fetch('/proxy.pac', { signal: controller.signal })
      .then(response => {
        if (!response.ok) throw new Error(String(response.status));
        return response.text();
      })
      .then(text => {
        if (!controller.signal.aborted) setScript(text.trim() ? text : '');
      })
      .catch(() => {
        if (!controller.signal.aborted) setScript('');
      });
    return () => controller.abort();
  }, []);

  if (!script) {
    return (
      <div role="status" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
        {t(script === null ? 'common.loading' : 'proxy.pacPreviewUnavailable')}
      </div>
    );
  }
  return (
    <div
      role="region"
      aria-label={t('proxy.pacPreview')}
      tabIndex={0}
      style={{ maxHeight: 'min(260px, 40vh)', overflow: 'auto' }}
    >
      <CodePre flush text={script} renderText={renderPacScript} />
    </div>
  );
};

export const GlobalProxyPage: React.FC = () => {
  const { t } = useI18n();
  const outlet = useOutletContext<{ refreshStatus?: () => void } | undefined>();
  const toast = useToast();
  const confirmChoice = useConfirmChoice();
  const [gp, setGp] = useState<GlobalProxyStatus | null>(null);
  const [selectedMode, setSelectedMode] = useState<GlobalProxyMode | null>(null);
  const [busy, setBusy] = useState<'apply' | 'exit' | null>(null);
  const [pacOpen, setPacOpen] = useState(false);
  const [pacPreviewOpen, setPacPreviewOpen] = useState(false);
  const pacPreviewId = useId();
  const [shellGuideOpen, setShellGuideOpen] = useState(false);
  const [shell, setShell] = useState<EnvShell>('sh');
  const [probeOpen, setProbeOpen] = useState(false);
  const [tunAdapters, setTunAdapters] = useState<TunAdapterList | null>(null);
  /** Manual commands for what the last reset could not clear (a declined or
   *  impossible consent, or a write that did not stick) — shown in place so
   *  the operator can copy them; cleared by the next reset. */
  const [cleanupManual, setCleanupManual] = useState<string[]>([]);
  const [tunAdaptersBusy, setTunAdaptersBusy] = useState(false);
  /** The last listing failed: said in place of the listing, retried by the
   *  button and by the next opening of the card. */
  const [tunAdaptersFailed, setTunAdaptersFailed] = useState(false);
  /** The uninstall dialog is open. It owns its own tick, so no selection
   *  outlives it and the listing never carries a checkbox. */
  const [tunRemovalOpen, setTunRemovalOpen] = useState(false);
  const [tunRemoving, setTunRemoving] = useState(false);
  const transfers = useSyncExternalStore(subscribeTransfers, getTransferSnapshot);

  const load = useCallback(async () => {
    try {
      setGp(await api.getGlobalProxy());
    } catch {
      // Keep the last known state: a probe blip must not blank the page.
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  // The TUN card lists its adapters when it is OPENED — a page load that lands
  // on it, and every switch to it — so the verdict and the uninstall action
  // are simply there. Opening is also the one moment a failed listing is
  // retried on its own. Still never in the 5 s status poll: one platform
  // command per opening (about a second on Windows), and a listing that is
  // merely replaced or dropped never re-triggers it — only an opening does.
  useEffect(() => {
    if (!gp) return;
    const opened = selectedMode ?? (tunChosen(gp) ? 'tun' : 'system-proxy');
    if (opened !== 'tun' || tunAdaptersBusy) return;
    setTunAdaptersFailed(false);
    if (!tunAdapters) void detectTunAdapters();
  }, [selectedMode, gp?.mode, gp?.tun?.selected]);

  const pacUrl = gp?.pacUrl ?? '';
  const tunEntry = transfers[TUN_TRANSFER_ID];
  const tunRun = tunEntry && (tunEntry.phase === 'active' || tunEntry.phase === 'paused')
    ? (tunEntry.run ?? { stage: 'download' as const, asset: '', downloaded: 0, total: 0, assetIndex: 1, assetTotal: 1 })
    : undefined;
  /** Install button label: percentage while the size is known, MB otherwise. */
  const tunInstallLabel = (): string => {
    if (!tunRun) return t('proxyLog.gpModeTunInstallBtn');
    if (tunRun.total > 0) {
      const pct = Math.min(100, Math.floor((tunRun.downloaded / tunRun.total) * 100));
      return t('proxy.installingPct', { pct });
    }
    if (tunRun.downloaded > 0) return t('proxy.installingSize', { mb: (tunRun.downloaded / 1048576).toFixed(1) });
    return t('proxy.installing');
  };
  const copyPac = async () => {
    if (!pacUrl) return;
    if (await copyToClipboard(pacUrl)) toast.success(t('common.copied'));
    else toast.error(t('common.failed'));
  };
  const copyManualCommands = async (commands: string[]) => {
    if (await copyToClipboard(commands.join('\n'))) toast.success(t('common.copied'));
    else toast.error(t('common.failed'));
  };
  const openPacDialog = () => {
    setPacPreviewOpen(false);
    setPacOpen(true);
  };


  /**
   * Why Global Proxy cannot activate right now. `enabled && !running` is a
   * PENDING RESTART or an APPLY-NOW away (the listener follows the saved
   * config through the ingress lifecycle), never "enable the ingress proxy
   * first" — the switch is already on. A start failure renders its classified
   * cause through the ONE shared renderer.
   */
  const ingressGateHint = (): string => {
    if (gp?.ingress?.enabled !== true) return t('proxyLog.sysForwardOff');
    if (gp.ingress.error) return ingressStartFailureText(gp.ingress, t);
    return t('proxyLog.sysForwardRestartPending');
  };

  /** One error-to-toast mapping for enable and teardown. Backend `detail` is
   *  a sanitized single-line diagnostic, bounded here so a transient toast
   *  never pushes the localized action prefix off screen. */
  const formatGlobalProxyError = (
    code: string | undefined,
    err: unknown,
    keys: Record<string, string>,
  ): string => {
    const raw = err as { detail?: unknown } | undefined;
    const detail = typeof raw?.detail === 'string' && raw.detail.trim()
      ? `: ${raw.detail.trim().slice(0, 160)}`
      : '';
    if (code && keys[code]) {
      const showDetail = code === 'system-proxy-enable-failed' || code === 'exit-failed' || code === 'unsupported-platform'
        // The conflict names the TUN device to turn off elsewhere.
        || code === 'tun-conflict';
      return t(keys[code]) + (showDetail ? detail : '');
    }
    return code || String(err);
  };

  /** One platform command per run (about a second on Windows), never part of
   *  the 5 s status poll: the TUN card runs it when it is opened, and the
   *  button runs it again on demand. A failure is said in place of the
   *  listing — never a toast, because an opening nobody "clicked" must not
   *  pop one. */
  const detectTunAdapters = async () => {
    setTunAdaptersBusy(true);
    try {
      setTunAdapters(await api.listTunAdapters());
      setTunAdaptersFailed(false);
    } catch {
      // The listing failed, so an earlier answer would describe another
      // moment: drop it rather than leave a stale verdict on screen.
      setTunAdapters(null);
      setTunAdaptersFailed(true);
    } finally {
      setTunAdaptersBusy(false);
    }
  };

  /** Uninstall the leftover Wintun adapters that were ticked in the dialog.
   *  The backend recomputes who is a candidate from a fresh listing — a tick
   *  can only narrow — and asks the OS for the administrator once; the console
   *  sends names, never a device address. */
  const removeLeftoverTunAdapters = async (devices: string[]) => {
    if (devices.length === 0) return;
    setTunRemoving(true);
    try {
      const result = await api.removeTunAdapterLeftovers(devices);
      // Each outcome is its own statement: an adapter the administrator could
      // not remove and one that stopped being a candidate are different facts.
      if (result.failed.length > 0) toast.warning(t('proxyLog.gpTunAdaptersRemovePartial', { n: result.removed.length, rest: result.failed.length }));
      if (result.skipped.length > 0) toast.warning(t('proxyLog.gpTunAdaptersRemoveSkipped', { n: result.removed.length, rest: result.skipped.length }));
      if (result.failed.length === 0 && result.skipped.length === 0) toast.success(t('proxyLog.gpTunAdaptersRemoveDone', { n: result.removed.length }));
      setTunRemovalOpen(false);
      await detectTunAdapters();
    } catch (err: any) {
      const code = err?.message;
      if (code === 'elevation-declined') {
        // The operator's own "no" to the system prompt: nothing ran, so the
        // dialog stays with its tick and trying again is one click.
        toast.info(t('proxyLog.gpTunAdaptersRemoveDeclined'));
        return;
      }
      if (code === 'nothing-to-remove') toast.info(t('proxyLog.gpTunAdaptersRemoveNothing'));
      else if (code === 'elevation-unavailable') toast.error(t('proxyLog.gpTunAdaptersRemoveUnavailable'));
      else toast.error(t('proxyLog.gpTunAdaptersRemoveFailed'));
      setTunRemovalOpen(false);
      // Nothing ticked is a candidate any more: the listing on screen
      // described a moment that is over, so take it again.
      if (code === 'nothing-to-remove') await detectTunAdapters();
    } finally {
      setTunRemoving(false);
    }
  };

  const apply = async (mode: GlobalProxyMode) => {
    setBusy('apply');
    try {
      const next = await api.enableGlobalProxy(mode);
      setGp(next);
      setSelectedMode(next.mode);
      // The listing predates the new capture: drop it. The operator is left
      // looking at the TUN card when TUN was what got enabled, and a card
      // does not sit without its listing — so take a fresh one.
      setTunAdapters(null);
      if (next.mode === 'tun') void detectTunAdapters();
      outlet?.refreshStatus?.();
    } catch (err: any) {
      const code = err?.message;
      const errorKeys: Record<string, string> = {
        'platform-unsupported': 'proxyLog.gpModeTunReasonPlatform',
        'unsupported-platform': 'proxyLog.sysUnsupportedNote',
        'system-proxy-enable-failed': 'proxyLog.sysEnableFailed',
        'binary-missing': 'proxyLog.gpModeTunReasonBinary',
        'privilege-required': 'proxyLog.gpModeTunReasonPrivilege',
        'driver-missing': 'proxyLog.gpModeTunReasonDriver',
        // The consent dialog for the privileged proxy core: the operator's
        // answer, not a core fault — each says what happened to the machine.
        'elevation-declined': 'proxyLog.gpModeTunErrElevationDeclined',
        'elevation-unavailable': 'proxyLog.gpModeTunErrElevationUnavailable',
        // Another application's TUN is capturing: refused by device name.
        'tun-conflict': 'proxyLog.gpModeTunErrConflict',
        'system-proxy-clear-failed': 'proxyLog.gpModeTunErrClear',
        'port-alloc-failed': 'proxyLog.gpModeTunErrPort',
        'tun-start-failed': 'proxyLog.gpModeTunErrStart',
        'tun-stop-failed': 'proxyLog.gpModeTunErrStop',
        'core-start-failed': 'proxyLog.gpModeTunErrCore',
        'adopted-core': 'proxyLog.gpModeTunErrCore',
        'udp-egress-missing': 'proxyLog.gpModeTunErrUdpEgress',
      };
      // `ingress-not-running` has two different truths: the switch is simply
      // off, or it IS on but the listener only starts with the next boot.
      const msg = code === 'ingress-not-running'
        ? ingressGateHint()
        : formatGlobalProxyError(code, err, errorKeys);
      const action = mode === 'tun' ? t('proxyLog.gpModeTunEnableBtn') : t('proxyLog.sysEnableBtn');
      toast.error(action + ': ' + msg);
    } finally {
      setBusy(null);
    }
  };

  /** Install the missing TUN runtime pieces (core when absent, Wintun on Windows). */
  const installTun = () => {
    void startTransfer<InstallTunResult>(TUN_TRANSFER_ID, {
      initial: { stage: 'download', asset: '', downloaded: 0, total: 0, assetIndex: 1, assetTotal: 1 },
      cancelRemote: () => api.cancelMihomoTransfer(TUN_BACKEND_TRANSFER_ID),
      request: (signal, onEvent, runOpts) => api.installTunRuntime(onEvent, {
        signal,
        ...(runOpts?.restart ? { restart: true } : {}),
      }),
      onOk: (result) => {
        if (result.code === 'download-aborted') return;
        if (result.ok === false || result.status === 'error') {
          const detail = result.error ? `: ${result.error}` : '';
          toast.error(`${t('proxyLog.gpModeTunInstallFailed')}${detail}`);
        } else {
          toast.success(t('proxyLog.gpModeTunInstallDone'));
        }
        void load();
      },
      onError: (message) => {
        toast.error(message);
        void load();
      },
    });
  };

  if (!gp) return <div style={{ color: 'var(--text-dim)' }}>{t('common.loading')}</div>;

  const activeMode: GlobalProxyMode = gp.mode === 'tun' ? 'tun' : 'system-proxy';
  const effectiveMode: GlobalProxyMode = selectedMode ?? (tunChosen(gp) ? 'tun' : activeMode);
  const systemActive = activeMode === 'system-proxy' && gp.state === 'on';
  const systemStale = activeMode === 'system-proxy' && gp.state === 'stale';
  const systemExternal = activeMode === 'system-proxy' && gp.state === 'external';
  const systemUnreadable = activeMode === 'system-proxy' && gp.state === 'unreadable';
  // A snapshot survives an unreadable OS read — keep Clear reachable, or the
  // snapshot would be stranded with no UI path to clear/restore the machine.
  const ownsSystemSnapshot = activeMode === 'system-proxy' && (gp.state === 'on' || gp.state === 'stale' || (systemUnreadable && Boolean(gp.snapshot)));
  // A system proxy ANOTHER application set is cleared by the same action, and
  // on every platform — a mode switch and an exit take effect regardless of
  // who wrote the pointer last. So it is something the header can clear.
  const canClearSystem = ownsSystemSnapshot || systemExternal;
  const systemBadgeTone: PillTone = !gp.supported ? 'muted' : systemActive ? 'success' : systemStale || systemExternal || systemUnreadable ? 'warning' : 'muted';
  const systemBadgeLabel = !gp.supported
    ? t('proxyLog.sysStateUnsupported')
    : systemActive
      ? t('proxyLog.sysActiveBtn')
      : systemStale
        ? t('proxyLog.sysStateStale')
        : systemExternal
          ? t('proxyLog.sysStateExternal')
          : systemUnreadable
            ? t('proxyLog.sysStateUnreadable')
            : t('proxyLog.sysStateOff');
  const tunActive = gp.mode === 'tun' && gp.state === 'on' && gp.tun?.active !== false;
  const tunConfigured = gp.tun?.configured ?? gp.mode === 'tun';
  // An automatic restore is still running — typically awaiting the OS consent
  // dialog. Not a finished failure: it can carry a fresh marker (the enable
  // writes one before asking for elevation), which must not read as "stale,
  // re-enable or clear".
  const tunRestoring = gp.tun?.restoring === true && !tunActive;
  const tunStale = gp.mode === 'tun' && tunConfigured && !tunActive && !tunRestoring;
  // TUN is still the chosen mode, but the ownership marker is gone: a restart
  // could not restore capture (declined consent, unavailable TUN, failed
  // start), or capture was disarmed after it stopped. The card stays selected
  // with the enable action one click away.
  const tunRestartPending = tunChosen(gp) && !tunActive && !tunStale && !tunRestoring;
  const tunAvailable = gp.tun ? gp.tun.available : gp.availableModes ? gp.availableModes.includes('tun') : tunActive;
  // Offer installation only where it can actually fix the refusal: a missing
  // binary is downloadable on every supported platform; a missing TUN driver
  // is downloadable only on Windows (Linux needs /dev/net/tun; macOS ships utun).
  const tunInstallable = gp.tun?.reason === 'binary-missing'
    || (gp.platform === 'win32' && gp.tun?.reason === 'driver-missing');
  const tunBadgeTone: PillTone = tunActive ? 'success' : tunStale || tunRestoring || tunRestartPending || !tunAvailable ? 'warning' : 'muted';
  const tunBadgeLabel = tunActive
    ? t('proxyLog.sysActiveBtn')
    : tunRestoring
      ? t('proxyLog.gpModeTunRestoringBadge')
      : tunStale
        ? t('proxyLog.gpModeTunStaleBadge')
        : tunRestartPending
          ? t('proxyLog.gpModeTunNotStartedBadge')
          : !tunAvailable
            ? t('proxyLog.gpModeUnavailableBadge')
            : t('proxyLog.sysStateOff');
  // TUN capture is the marker or the live runtime, not the saved mode choice.
  // A restart that left TUN selected but not running is not a TUN capture, so
  // a system proxy another application set is still described as system proxy.
  const tunCaptureHeld = tunActive || tunStale || tunRestoring;
  const ownsTun = tunCaptureHeld || tunRestartPending;
  const ownsCapture = canClearSystem || ownsTun;
  // Only another application's proxy is set: there is nothing of ours to stop,
  // and the clear must say so rather than speak of exiting a capture mode.
  const externalOnly = systemExternal && !ownsSystemSnapshot && !tunCaptureHeld;
  /** What the adapter listing means for TUN capture here. Only an adapter the
   *  OS routes Internet traffic through is capturing; one merely existing is not. */
  const foreignCapturing = tunAdapters?.adapters.some((adapter) => adapter.defaultRoute && !adapter.own) ?? false;
  /** The disconnected Wintun adapters this machine can uninstall. */
  const removableTunAdapters = tunAdapters?.adapters.filter((adapter) => adapter.removable) ?? [];
  /** A disconnected adapter that will NOT be offered (a TAP-Windows adapter):
   *  the uninstall dialog says why it is missing. */
  const tunLeftAlone = tunAdapters?.adapters.some((adapter) => !adapter.removable && adapter.status !== 'connected') ?? false;
  const tunAdapterVerdict: { text: string; tone: PillTone } = !tunAdapters || tunAdapters.adapters.length === 0
    ? { text: '', tone: 'muted' }
    : foreignCapturing
      ? { text: t('proxyLog.gpTunAdaptersConflict'), tone: 'warning' }
      : tunAdapters.adapters.some((adapter) => adapter.own)
        ? { text: t('proxyLog.gpTunAdaptersOwnHint'), tone: 'success' }
        : { text: t('proxyLog.gpTunAdaptersIdle'), tone: 'muted' };
  const canResetProxy = ['win32', 'darwin', 'linux'].includes(gp.platform);

  /** Exit capture (optionally also resetting machine proxy settings). */
  const runTeardown = async (deep: boolean, resetOnly: boolean, externalOnly = false) => {
    setBusy('exit');
    try {
      const next = await api.exitGlobalProxy(deep);
      setGp(next);
      setSelectedMode(null);
      // The capture just changed hands; an adapter listing on screen describes
      // the moment before that and would read as a verdict about now.
      setTunAdapters(null);
      outlet?.refreshStatus?.();
      if (next.cleanup) {
        const { cleared, skipped, failed, elevation, manual } = next.cleanup;
        setCleanupManual(manual ?? []);
        const rest = skipped.length + failed.length;
        const elevationKey = elevation === 'declined'
          ? 'proxyLog.gpCleanupDeclined'
          : elevation === 'unavailable'
            ? 'proxyLog.gpCleanupUnavailable'
            : null;
        if (cleared.length === 0 && rest === 0) {
          toast.info(t('proxyLog.gpCleanupNone'));
        } else if (rest > 0) {
          toast.warning(t(elevationKey ?? 'proxyLog.gpCleanupPartial', { cleared: cleared.length, rest }));
        } else {
          toast.success(t('proxyLog.gpCleanupDone', { n: cleared.length }));
        }
      } else if (externalOnly) {
        toast.success(t('proxyLog.gpClearExternalDone'));
      } else {
        toast.success(t('proxyLog.gpExitDone'));
      }
    } catch (err: any) {
      const code = err?.message;
      const message = formatGlobalProxyError(code, err, {
        'tun-stop-failed': 'proxyLog.gpModeTunErrStop',
        'unsupported-platform': 'proxyLog.sysUnsupportedNote',
        'exit-failed': 'proxyLog.gpExitFailed',
      });
      const label = resetOnly ? t('proxyLog.gpCleanupBtn') : t('proxyLog.sysClearBtn');
      toast.error(label + ': ' + message);
    } finally {
      setBusy(null);
    }
  };

  /** ONE header teardown action: active capture exits (with an opt-in deep
   *  reset); without capture a supported host resets proxy settings. */
  const teardown = async () => {
    if (ownsCapture) {
      if (externalOnly) {
        const { confirmed } = await confirmChoice({
          title: t('proxyLog.gpClearExternalTitle'),
          description: t('proxyLog.gpClearExternalDesc'),
          danger: true,
          confirmLabel: t('proxyLog.sysClearBtn'),
        });
        if (!confirmed) return;
        await runTeardown(false, false, true);
        return;
      }
      const { confirmed, checked } = await confirmChoice({
        title: t('proxyLog.gpExitTitle'),
        description: tunCaptureHeld
          ? t('proxyLog.gpExitTunDesc')
          : tunRestartPending && !canClearSystem
            ? t('proxyLog.gpExitTunIdleDesc')
            : t('proxyLog.gpExitDesc'),
        danger: true,
        confirmLabel: t('proxyLog.sysClearBtn'),
        ...(canResetProxy ? { checkbox: { label: t('proxyLog.gpExitDeepOption') } } : {}),
      });
      if (!confirmed) return;
      await runTeardown(canResetProxy && checked, false);
      return;
    }
    if (!canResetProxy) return;
    const { confirmed } = await confirmChoice({
      title: t('proxyLog.gpCleanupTitle'),
      description: t('proxyLog.gpCleanupDesc'),
      danger: true,
      confirmLabel: t('proxyLog.gpCleanupBtn'),
    });
    if (!confirmed) return;
    await runTeardown(true, true);
  };
  const headerStateLabel = tunRestoring
    ? t('proxyLog.gpModeTunRestoringBadge')
    : tunRestartPending
      ? t('proxyLog.gpModeTunNotStartedBadge')
      : gp.mode === 'tun' && gp.state === 'stale'
        ? t('proxyLog.gpModeTunStaleBadge')
        : t(STATE_KEYS[gp.state]);
  const headerTone: PillTone = tunRestartPending || tunRestoring ? 'warning'
    : gp.state === 'on' ? 'success'
      : gp.state === 'stale' || gp.state === 'external' || gp.state === 'unreadable' ? 'warning' : 'muted';
  const tunReasonKeys: Record<string, string> = {
    'platform-unsupported': 'proxyLog.gpModeTunReasonPlatform',
    'binary-missing': 'proxyLog.gpModeTunReasonBinary',
    'privilege-required': 'proxyLog.gpModeTunReasonPrivilege',
    'driver-missing': 'proxyLog.gpModeTunReasonDriver',
  };
  const tunReason = gp.tun?.reason
    ? t(tunReasonKeys[gp.tun.reason] ?? 'proxyLog.gpModeTunUnavailable')
    : t('proxyLog.gpModeTunUnavailable');
  // Non-HTTP TCP / UDP forwarding switches (set on the Ingress Proxy page) —
  // both capture modes hand raw TCP/UDP to the loopback SOCKS5 inlet.
  const forward = gp.forward ?? { tcp: 'rules', udp: 'reject' };
  const tcpForwardKey =
    forward.tcp === 'proxy'
      ? 'ingressProxy.forwardTcpProxy'
      : forward.tcp === 'direct'
        ? 'ingressProxy.forwardTcpDirect'
        : 'ingressProxy.forwardTcpRules';
  const udpForwardKey =
    forward.udp === 'proxy'
      ? 'ingressProxy.forwardUdpProxy'
      : forward.udp === 'direct'
        ? 'ingressProxy.forwardUdpDirect'
        : 'ingressProxy.forwardUdpReject';
  const forwardSummary = t('proxyLog.gpForwardSummary', {
    tcp: t(tcpForwardKey),
    udp: t(udpForwardKey),
  });

  const ingressEnabled = gp.ingress?.enabled === true;
  const ingressRunning = gp.ingress?.running === true;
  const gateOk = ingressEnabled && ingressRunning;
  const gateHint = ingressGateHint();
  const port = gp.ingress?.port ?? '';

  const selectMode = (mode: GlobalProxyMode) => setSelectedMode(mode);
  const onModeKey = (mode: GlobalProxyMode) => (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      selectMode(mode);
    }
  };

  const modeTitleStyle: React.CSSProperties = {
    fontSize: 'var(--text-md)',
    fontWeight: 'var(--font-semibold)',
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', height: '100%', minHeight: 0 }}>
      <div className="card" style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div className="card-header" style={{ marginBottom: 0 }}>
          <div className="card-title">
            <MonitorCog size={ICON_SIZE['lg']} color="var(--accent)" />
            <span>{t('nav.globalProxy')}</span>
            <StatusPill tone={headerTone} label={headerStateLabel} />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {/* Read-only path explanation: shows which layers would handle a URL
                without sending traffic. */}
            <button
              className="btn btn-sm"
              title={t('proxyLog.gpProbeTitle')}
              onClick={() => setProbeOpen(true)}
            >
              <Route size={ICON_SIZE['xs']} />
              <span>{t('proxyLog.gpProbeOpen')}</span>
            </button>
            {/* PAC is a page-level reference, not a capture mode: it lives in
                the header beside clear, and the dialog carries the how-to. */}
            {/* Shell env guide: same reference pattern as PAC — a header button
                opening a dialog, never a resident card. Set + clear per shell. */}
            <button
              className="btn btn-sm"
              title={t('proxyLog.shellGuideTitle')}
              onClick={() => setShellGuideOpen(true)}
            >
              <Terminal size={ICON_SIZE['xs']} />
              <span>{t('proxyLog.shellGuideOpen')}</span>
            </button>
            <button
              className="btn btn-sm"
              disabled={!pacUrl}
              title={t('proxy.pacSummary')}
              onClick={openPacDialog}
            >
              <Link2 size={ICON_SIZE['xs']} />
              <span>{t('proxy.pacOpen')}</span>
            </button>
            {ownsCapture ? (
              // The header clear is the ONLY exit action once Global Proxy is
              // active (the mode buttons turn into disabled "Active" badges), so
              // it is never a quiet ghost button. Rose (btn-danger) matches this
              // console's teardown convention and reads as an action, unlike
              // accent primary which means confirm/enable. The action CLEARS the
              // OS proxy (2026-12 amendment, ADR-0022) — it never replays the
              // snapshot — so the eraser icon, not an undo arrow.
              <button
                className="btn btn-sm btn-danger"
                disabled={busy !== null}
                onClick={() => void teardown()}
              >
                <Eraser size={ICON_SIZE['xs']} />
                <span>{t('proxyLog.sysClearBtn')}</span>
              </button>
            ) : canResetProxy ? (
              // No capture to exit, but any supported host may still carry proxy
              // settings OCR never set (env vars / OS proxy settings).
              <button
                className="btn btn-sm"
                disabled={busy !== null}
                onClick={() => void teardown()}
              >
                <Eraser size={ICON_SIZE['xs']} />
                <span>{t('proxyLog.gpCleanupBtn')}</span>
              </button>
            ) : null}
          </div>
        </div>

        <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', whiteSpace: 'pre-wrap' }}>
          {t('proxyLog.sysPageIntro')}
        </div>

        {cleanupManual.length > 0 && (
          <div
            className="sub-card"
            style={{ display: 'flex', flexDirection: 'column', gap: '8px', borderColor: 'var(--warning)' }}
          >
            <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
              {t('proxyLog.gpCleanupManualHint')}
            </div>
            {cleanupManual.map((command, i) => (
              <code
                key={i}
                style={{
                  fontSize: 'var(--text-xs)',
                  fontFamily: 'var(--font-mono)',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-all',
                  userSelect: 'all',
                }}
              >
                {command}
              </code>
            ))}
            <div>
              <button
                className="btn btn-sm"
                onClick={() => void copyManualCommands(cleanupManual)}
              >
                <Copy size={ICON_SIZE['xs']} />
                <span>{t('common.copy')}</span>
              </button>
            </div>
          </div>
        )}

        <div>
          <div style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)', color: 'var(--text-dim)', marginBottom: '8px' }}>
            {t('proxyLog.gpModeTitle')}
          </div>
          <div
            role="radiogroup"
            aria-label={t('proxyLog.gpModeTitle')}
            style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px' }}
          >
            <div
              role="radio"
              aria-checked={effectiveMode === 'system-proxy'}
              aria-label={t('proxyLog.sysForwardTitle')}
              tabIndex={0}
              onClick={() => selectMode('system-proxy')}
              onKeyDown={onModeKey('system-proxy')}
              style={modeCardStyle(effectiveMode === 'system-proxy')}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span aria-hidden style={radioDotStyle(effectiveMode === 'system-proxy')}>
                  {effectiveMode === 'system-proxy' && (
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--accent)' }} />
                  )}
                </span>
                <MonitorCog size={ICON_SIZE['md']} color={effectiveMode === 'system-proxy' ? 'var(--accent)' : 'var(--text-dim)'} />
                <span style={modeTitleStyle}>{t('proxyLog.sysForwardTitle')}</span>
                <StatusPill
                  tone={systemBadgeTone}
                  label={systemBadgeLabel}
                  style={{ marginLeft: 'auto' }}
                />
              </div>
              <div style={MODE_CARD_DESC}>{t('proxyLog.gpModeSystemDesc')}</div>
            </div>

            <div
              role="radio"
              aria-checked={effectiveMode === 'tun'}
              aria-label={t('proxyLog.gpModeTunTitle')}
              tabIndex={0}
              onClick={() => selectMode('tun')}
              onKeyDown={onModeKey('tun')}
              style={modeCardStyle(effectiveMode === 'tun')}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span aria-hidden style={radioDotStyle(effectiveMode === 'tun')}>
                  {effectiveMode === 'tun' && (
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--accent)' }} />
                  )}
                </span>
                <Network size={ICON_SIZE['md']} color={effectiveMode === 'tun' ? 'var(--accent)' : 'var(--text-dim)'} />
                <span style={modeTitleStyle}>{t('proxyLog.gpModeTunTitle')}</span>
                <StatusPill
                  tone={tunBadgeTone}
                  label={tunBadgeLabel}
                  style={{ marginLeft: 'auto' }}
                />
              </div>
              <div style={MODE_CARD_DESC}>{t('proxyLog.gpModeTunDesc')}</div>
            </div>
          </div>
        </div>

        {effectiveMode === 'system-proxy' ? (
          <div
            className="sub-card"
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
              border: systemActive ? '1px solid var(--accent)' : undefined,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 }}>
                <span style={modeTitleStyle}>{t('proxyLog.sysForwardTitle')}</span>
                {systemActive && <StatusPill tone="success" label={t('proxyLog.sysActiveBtn')} />}
                {systemStale && <StatusPill tone="warning" label={t('proxyLog.sysStateStale')} />}
                {systemUnreadable && <StatusPill tone="warning" label={t('proxyLog.sysStateUnreadable')} />}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
                <Link to="/proxy/ingress" className="link-quiet">
                  <span>{t('nav.proxyAccess')}</span>
                  <ArrowRight size={ICON_SIZE['xs']} />
                </Link>
                <button
                  className="btn btn-sm btn-primary"
                  disabled={busy !== null || systemActive}
                  onClick={() => {
                    if (!gp.supported) {
                      toast.error(t('proxyLog.sysUnsupportedNote'));
                      return;
                    }
                    if (!gateOk) {
                      toast.error(gateHint);
                      return;
                    }
                    void apply('system-proxy');
                  }}
                >
                  <MonitorCog size={ICON_SIZE['xs']} />
                  <span>{systemActive ? t('proxyLog.sysActiveBtn') : t('proxyLog.sysEnableBtn')}</span>
                </button>
              </div>
            </div>

            {!gp.supported ? (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxyLog.sysUnsupportedNote')}</div>
            ) : (
              <>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>{t('proxyLog.sysHint')}</div>
                {!gateOk && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{gateHint}</div>}
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                  <span style={{ fontFamily: FONT_MONO, wordBreak: 'break-all' }}>127.0.0.1:{port}</span>
                </div>
                {gp.socksServer && (
                  <MetaRow label={t('proxyLog.gpSocksLabel')}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                      <span style={{ fontFamily: FONT_MONO }}>{gp.socksServer}</span>
                      <InfoTip text={t('ingressProxy.socksPortHint')} />
                    </span>
                  </MetaRow>
                )}
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
                  <span>{forwardSummary}</span>
                  <InfoTip text={t('ingressProxy.forwardHint')} />
                </div>
                {gp.currentServer && <MetaRow label={t('proxyLog.sysCurrentLabel')}>{gp.currentServer}</MetaRow>}
                {gp.readError && <MetaRow label={t('proxyLog.sysReadError')}>{gp.readError}</MetaRow>}
                {gp.override && <MetaRow label={t('proxyLog.sysOverrideLabel')}>{gp.override}</MetaRow>}
                {systemStale && (
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{t('proxyLog.sysStaleHint')}</div>
                )}
                {ownsSystemSnapshot && gp.ingress?.enabled === false && (
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{t('proxyLog.sysClearBarHint')}</div>
                )}
              </>
            )}
          </div>
        ) : (
          <div
            className="sub-card"
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
              border: tunActive ? '1px solid var(--accent)' : undefined,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 }}>
                <span style={modeTitleStyle}>{t('proxyLog.gpModeTunTitle')}</span>
                {tunActive
                  ? <StatusPill tone="success" label={t('proxyLog.sysActiveBtn')} />
                  : tunRestoring
                    ? <StatusPill tone="warning" label={t('proxyLog.gpModeTunRestoringBadge')} />
                    : tunStale
                      ? <StatusPill tone="warning" label={t('proxyLog.gpModeTunStaleBadge')} />
                      : tunRestartPending
                        ? <StatusPill tone="warning" label={t('proxyLog.gpModeTunNotStartedBadge')} />
                        : !tunAvailable && <StatusPill tone="warning" label={t('proxyLog.gpModeUnavailableBadge')} />}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
                <button
                  className="btn btn-sm"
                  disabled={tunAdaptersBusy}
                  onClick={() => void detectTunAdapters()}
                >
                  {tunAdaptersBusy ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <ScanSearch size={ICON_SIZE['xs']} />}
                  <span>{t('proxyLog.gpTunAdaptersBtn')}</span>
                </button>
                <Link to="/proxy/ingress" className="link-quiet">
                  <span>{t('nav.proxyAccess')}</span>
                  <ArrowRight size={ICON_SIZE['xs']} />
                </Link>
                <button
                  className="btn btn-sm btn-primary"
                  disabled={busy !== null || tunActive || tunRestoring}
                  onClick={() => {
                    if (!tunAvailable) {
                      toast.error(tunReason);
                      return;
                    }
                    if (!gateOk) {
                      toast.error(gateHint);
                      return;
                    }
                    void apply('tun');
                  }}
                >
                  <Network size={ICON_SIZE['xs']} />
                  <span>{tunActive ? t('proxyLog.sysActiveBtn') : t('proxyLog.gpModeTunEnableBtn')}</span>
                </button>
              </div>
            </div>

            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>{t('proxyLog.gpModeTunDesc')}</div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>{t('proxyLog.gpModeTunReq')}</div>
            {gp.tun?.elevation === 'prompt' && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>{t('proxyLog.gpModeTunElevationNote')}</div>
            )}
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
              {forwardSummary}
            </div>
            {tunRestoring && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{t('proxyLog.gpModeTunRestoringHint')}</div>
            )}
            {tunStale && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{t('proxyLog.gpModeTunStaleHint')}</div>
            )}
            {tunRestartPending && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{t('proxyLog.gpModeTunRestartHint')}</div>
            )}
            {!tunAvailable && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
                  <AlertTriangle size={ICON_SIZE['sm']} aria-hidden style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{tunReason}</span>
                </div>
                {tunInstallable && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <button
                      className="btn btn-sm btn-primary"
                      disabled={tunRun !== undefined}
                      onClick={() => installTun()}
                    >
                      {tunRun ? <Loader2 size={ICON_SIZE['sm']} style={SPIN} /> : <Download size={ICON_SIZE['sm']} />}
                      <span>{tunInstallLabel()}</span>
                    </button>
                    {tunEntry && (tunEntry.phase === 'active' || tunEntry.phase === 'paused') && (
                      <>
                        {tunEntry.phase === 'active' && canPauseTransfer(TUN_TRANSFER_ID) && (
                          <button className="btn btn-sm" onClick={() => pauseTransfer(TUN_TRANSFER_ID)}>
                            {t('localModels.modelDownloadPause')}
                          </button>
                        )}
                        {tunEntry.phase === 'paused' && (
                          <button className="btn btn-sm" onClick={() => resumeTransfer(TUN_TRANSFER_ID)}>
                            {t('localModels.modelDownloadResume')}
                          </button>
                        )}
                        {canRestartTransfer(TUN_TRANSFER_ID) && (
                          <button className="btn btn-sm" onClick={() => restartTransfer(TUN_TRANSFER_ID)}>
                            {t('localModels.modelDownloadRestart')}
                          </button>
                        )}
                        <button className="btn btn-sm" onClick={() => cancelTransfer(TUN_TRANSFER_ID)}>
                          <Square size={ICON_SIZE['sm']} />
                          <span>{t('common.cancel')}</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
                {gp.tun?.reason === 'privilege-required' && (
                  <div
                    style={{
                      padding: '10px 12px',
                      borderRadius: '8px',
                      border: '1px solid var(--divider)',
                      background: 'var(--chip-bg)',
                      fontSize: 'var(--text-xs)',
                      color: 'var(--text-dim)',
                      lineHeight: 'var(--leading-normal)',
                    }}
                  >
                    <div style={{ fontWeight: 'var(--font-semibold)', color: 'var(--text)', marginBottom: '4px' }}>
                      {t('proxyLog.gpModeTunGuideTitle')}
                    </div>
                    <div style={{ whiteSpace: 'pre-wrap' }}>
                      {t(gp.platform === 'win32' ? 'proxyLog.gpModeTunGuideWin' : 'proxyLog.gpModeTunGuideUnix')}
                    </div>
                  </div>
                )}
              </div>
            )}
            {tunAvailable && !gateOk && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{gateHint}</div>
            )}
            {(tunActive || tunStale || tunRestoring) && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <MetaRow label={t('proxyLog.gpModeTunIngressLabel')}>
                  127.0.0.1:{gp.tun?.ingressPort ?? port}
                </MetaRow>
                {gp.tun?.directPort != null && (
                  <MetaRow label={t('proxyLog.gpModeTunDirectLabel')}>
                    127.0.0.1:{gp.tun.directPort}
                  </MetaRow>
                )}
              </div>
            )}
            {tunAdaptersFailed && !tunAdapters && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)', lineHeight: 'var(--leading-normal)' }}>
                {t('proxyLog.gpTunAdaptersFailed')}
              </div>
            )}
            {tunAdapters && (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                  fontSize: 'var(--text-xs)',
                  lineHeight: 'var(--leading-normal)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                  <div style={{ color: 'var(--text-dim)' }}>{t('proxyLog.gpTunAdaptersTitle')}</div>
                  {/* The listing is a diagnostic and stays one: the action is a
                      plain button whenever something can be uninstalled, and
                      the tick lives in the dialog it opens. */}
                  {removableTunAdapters.length > 0 && (
                    <button
                      className="btn btn-sm"
                      disabled={tunRemoving}
                      onClick={() => setTunRemovalOpen(true)}
                    >
                      {tunRemoving ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <Eraser size={ICON_SIZE['xs']} />}
                      <span>{t('proxyLog.gpTunAdaptersRemoveBtn')}</span>
                    </button>
                  )}
                </div>
                {tunAdapters.adapters.length === 0 ? (
                  <div style={{ color: 'var(--text-dim)' }}>{t('proxyLog.gpTunAdaptersNone')}</div>
                ) : (
                  <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                    <thead>
                      <tr style={{ color: 'var(--text-dim)' }}>
                        <th style={TUN_ADAPTER_CELL}>{t('proxyLog.gpTunAdaptersColName')}</th>
                        <th style={TUN_ADAPTER_CELL}>{t('proxyLog.gpTunAdaptersColStatus')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tunAdapters.adapters.map((adapter) => (
                        <tr key={adapter.device}>
                          <td style={TUN_ADAPTER_CELL}>
                            <span style={{ fontFamily: FONT_MONO, wordBreak: 'break-all' }}>{adapter.device}</span>
                            {adapter.description && (
                              <span style={{ color: 'var(--text-dim)' }}> · {adapter.description}</span>
                            )}
                            {/* Only the adapter the OS routes Internet traffic
                                through is capturing, so only it gets a tag: the
                                eye goes straight to it, and no column sits empty
                                on every other row. */}
                            {adapter.defaultRoute && (
                              <StatusPill
                                tone={adapter.own ? 'success' : 'warning'}
                                label={t(adapter.own ? 'proxyLog.gpTunAdaptersOwn' : 'proxyLog.gpTunAdaptersCapturing')}
                                style={{ marginLeft: '8px' }}
                              />
                            )}
                          </td>
                          <td style={{ ...TUN_ADAPTER_CELL, color: 'var(--text-dim)' }}>
                            {adapter.status
                              ? t(adapter.status === 'connected' ? 'proxyLog.gpTunAdaptersUp' : 'proxyLog.gpTunAdaptersDown')
                              : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {tunAdapterVerdict.text !== '' && (
                  <div style={{ color: PILL_COLORS[tunAdapterVerdict.tone] }}>{tunAdapterVerdict.text}</div>
                )}
              </div>
            )}
            {tunRemovalOpen && tunAdapters && removableTunAdapters.length > 0 && (
              <TunAdapterRemovalDialog
                adapters={removableTunAdapters}
                leftAlone={tunLeftAlone}
                busy={tunRemoving}
                onClose={() => setTunRemovalOpen(false)}
                onConfirm={(devices) => void removeLeftoverTunAdapters(devices)}
              />
            )}
          </div>
        )}

        {pacOpen && pacUrl && (
          <Dialog
            title={t('proxy.pacLabel')}
            subtitle={<span>{t('proxy.pacHint')}</span>}
            onClose={() => setPacOpen(false)}
            closeLabel={t('common.close')}
            width={560}
            footerRight={
              <button className="btn btn-primary" onClick={() => void copyPac()}>
                <Copy size={ICON_SIZE['sm']} />
                <span>{t('proxy.pacCopyUrl')}</span>
              </button>
            }
          >
            <input className="input" aria-label={t('proxy.pacLabel')} readOnly value={pacUrl} style={{ fontFamily: 'var(--font-mono)' }} onFocus={e => e.currentTarget.select()} />
            <button
              type="button"
              className="btn"
              aria-expanded={pacPreviewOpen}
              aria-controls={pacPreviewId}
              onClick={() => setPacPreviewOpen(open => !open)}
              style={{ alignSelf: 'flex-start' }}
            >
              {pacPreviewOpen ? <ChevronDown size={ICON_SIZE['sm']} aria-hidden /> : <ChevronRight size={ICON_SIZE['sm']} aria-hidden />}
              <span>{t('proxy.pacPreview')}</span>
            </button>
            <div id={pacPreviewId} hidden={!pacPreviewOpen}>
              {pacPreviewOpen && <PacScriptPreview />}
            </div>
          </Dialog>
        )}
        {shellGuideOpen && (
          <Dialog
            title={t('proxyLog.shellGuideTitle')}
            subtitle={<span>{t('proxyLog.shellGuideHint')}</span>}
            onClose={() => setShellGuideOpen(false)}
            closeLabel={t('common.close')}
            width={620}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <Combobox
                value={shell}
                onChange={v => setShell(v as EnvShell)}
                options={ENV_SHELLS.map(s => ({ value: s, label: s }))}
                style={{ width: '160px' }}
              />
              <div style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)'}}>
                {t('proxyLog.shellGuideSetLabel')}
              </div>
              <CodePre flush text={setSnippet(`http://127.0.0.1:${port}`, `socks5h://127.0.0.1:${gp.ingress?.socksPort ?? port}`, gp?.caPath)[shell]} prompt={shell === 'PowerShell' ? 'PS>' : '$'} renderText={renderShellLine} />
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
                {t('ingressProxy.socksEnvNote')}
              </div>
              <div style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)'}}>
                {t('proxyLog.shellGuideClearLabel')}
              </div>
              <CodePre flush text={clearSnippet(shell)} prompt={shell === 'PowerShell' ? 'PS>' : '$'} renderText={renderShellLine} />
            </div>
          </Dialog>
        )}
        {probeOpen && <ProxyPathProbeDialog onClose={() => setProbeOpen(false)} />}
      </div>
    </div>
  );
};
