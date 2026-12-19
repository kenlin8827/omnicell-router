import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { ShieldCheck, Save, BookOpen, ChevronDown, ChevronLeft, ChevronRight, Plus, Trash2, RefreshCw, MonitorCog, Eraser, Copy, ArrowUp, ArrowDown, AlertTriangle, ScanSearch } from 'lucide-react';
import { api, opencodeApi, type GatewayStatusResponse, type GlobalProxyStatus, type InterceptPosture, type RuleEgress, type RuleIngress, type IngressProxyRule, type HostDecision, type RuleWarning, type CaMeta, type CaTrustResponse, type CaInventoryResponse, type CaInventoryStoreId, type CaRemoveHint, type CaStoreFailure, type ClaimSource, type ClaimHostOutcome } from '../../lib/api';
import { ingressStartFailureText, ingressApplyPending } from '../../lib/ingress-status';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../../components/ToastProvider';
import { Switch } from '../../components/Switch';
import { InfoTip } from '../../components/InfoTip';
import { Combobox, type ComboboxOption } from '../../components/Combobox';
import { SegGroup } from '../../components/SegGroup';
import { copyToClipboard } from '../../lib/clipboard';
import { DEFAULT_INGRESS_PROXY_PORT, DEFAULT_INGRESS_PROXY_SOCKS_PORT, DEFAULT_INGRESS_PROXY_HOST, DEFAULT_INGRESS_PROXY_MAX_CONNECTIONS, DEFAULT_PROXY_ACCESS_LOG_PERSIST_DAYS, PROXY_ACCESS_LOG_PERSIST_DAYS_MIN, PROXY_ACCESS_LOG_PERSIST_DAYS_MAX } from '../../lib/defaults';
import { formatTimestamp } from '../../lib/format';

import { FONT_MONO } from '../../lib/fonts';
import { FONT_MONO_COLOR, SEC_TITLE } from '../../lib/pageStyle';
import { Dialog } from '../../components/Dialog';
import { ProviderLogo } from '../../components/ProviderLogo';
import { ScrollTable, type ScrollTableColumn } from '../../components/ScrollTable';
import { IngressFamilyNav, type IngressTab } from './IngressFamilyNav';
import { IngressLogPage } from './IngressLogPage';
import { IngressHostsPage } from './IngressHostsPage';

/**
 * Proxy Access — the SETTINGS side of the inbound ingress proxy (HTTP_PROXY /
 * HTTPS_PROXY server): everything here is configuration, and the traffic those
 * rules produce is observed on the sibling Traffic Log page (`/proxy/ingress-log`).
 *
 * Layout:
 *  Card 1 — configuration, ALWAYS visible (status chip + enable / port /
 *           bypass form; Export-CA + Save live in the header).
 *  Card 2 — the setup HELP rendered as a wizard: horizontal clickable stepper,
 *           click a step → its content panel shows; prev/next walk the flow.
 * The status chip polls /api/admin/status every 4s: running / failed /
 * enabled-pending-restart / disabled — a failed start stays visible (the
 * gateway itself never fails on it).
 */

interface IngressProxyShape {
  enabled?: boolean;
  port?: number;
  /** Loopback SOCKS5 listener port (CONNECT + UDP ASSOCIATE) — boot-frozen like port. */
  socksPort?: number;
  /** Raw TCP/UDP forwarding switches (hot-applied). */
  forward?: { tcp?: 'rules' | 'proxy' | 'direct'; udp?: 'reject' | 'proxy' | 'direct' };
  /** Listen address — boot-frozen like port (shape of the listening socket). */
  host?: string;
  /** MITM CA directory — boot-frozen (cert material). */
  caDir?: string;
  /** The rule table (ADR-0018) — one ordered list, first match wins; each row is
   *  `{ match, ingress, egress }`: what happens at ingress and where the bytes exit. */
  rules?: IngressProxyRule[];
  /** Interception posture (ADR-0018 Revision 4): `claims` = decrypt only what a
   *  live gateway plugin claims (+ explicit intercept rows); `all` = every host
   *  is decrypted (audit mode). Hot-applies on save. */
  intercept?: InterceptPosture;
  /** Concurrent inbound socket cap (default 512). Raw-YAML page only. */
  maxConnections?: number;
  accessLog?: { enabled?: boolean; bodyBytes?: number; persist?: boolean; persistDays?: number };
}

const preStyle: React.CSSProperties = {
  margin: '6px 0 0 0',
  padding: '10px 12px',
  borderRadius: '8px',
  // Terminal well (--term-bg): one step deeper than the card in dark, a
  // clear paper tint in light — the background is what makes the block read
  // as a terminal pane instead of floating mono text.
  background: 'var(--term-bg)',
  border: '1px solid var(--card-border)',
  fontFamily: FONT_MONO,
  fontSize: 'var(--text-xs)',
  lineHeight: 'var(--leading-normal)',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-all',
  color: 'var(--text-muted)',
};

/**
 * Copyable command well shared by EVERY command/snippet in the wizard.
 *
 * The visual baseline is the CA install row's original look: a terminal
 * well with bright (`--text-main`) command text and the copy glyph sitting
 * ON the command line as a flex sibling at the right edge. All other steps
 * — verify, env snippets, client routing — inherit that look, so no step
 * grows a second species of code block.
 *
 * `prompt` is the shell-glyph decoration (`$` / `PS>`): it marks the lines
 * that can be pasted at a terminal AS-IS, and it is DISPLAY-ONLY — the copy
 * payload is always the raw `text`, glyph never included. Comment (`#`) and
 * blank lines carry no glyph; blocks of plain config values (env settings
 * that are written into a profile, not typed) take no `prompt` at all —
 * the glyph means "this line runs". The toast is the feedback: the icon
 * alone cannot confirm a hit while the command is being pasted.
 *
 * `flush` removes the 6px stand-off when a parent row already owns the
 * spacing (TrustCmdRow), keeping the badge and the well on one top edge.
 */
const CodePre: React.FC<{ text: string; prompt?: string; flush?: boolean }> = ({ text, prompt, flush = false }) => {
  const { t } = useI18n();
  const toast = useToast();
  /** Promptable = a typed command: comments and blank separators are not. */
  const isCommand = (line: string): boolean => line.trim() !== '' && !line.trimStart().startsWith('#');
  return (
    <div
      style={{
        ...preStyle,
        margin: flush ? 0 : '6px 0 0 0',
        padding: '8px 10px',
        display: 'flex',
        alignItems: 'flex-start',
        gap: '6px',
        whiteSpace: 'normal',
      }}
    >
      <pre
        style={{
          flex: 1,
          minWidth: 0,
          margin: 0,
          fontFamily: FONT_MONO,
          fontSize: 'var(--text-xs)',
          lineHeight: 'var(--leading-normal)',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-all',
          color: 'var(--text-main)',
        }}
      >
        {prompt
          ? text.split('\n').map((line, i) => (
              <React.Fragment key={i}>
                {i > 0 && '\n'}
                {isCommand(line) ? (
                  <>
                    <span style={{ color: 'var(--text-dim)' }}>{prompt} </span>
                    {line}
                  </>
                ) : (
                  line
                )}
              </React.Fragment>
            ))
          : text}
      </pre>
      <button
        type="button"
        className="btn btn-sm btn-icon"
        title={t('common.copy')}
        style={{ flexShrink: 0 }}
        onClick={() =>
          void copyToClipboard(text).then(ok =>
            ok ? toast.success(t('common.copied')) : toast.error(t('common.copyFailed')),
          )
        }
      >
        <Copy size={12} />
      </button>
    </div>
  );
};


/**
 * The rule table (ADR-0018) is ONE grid (`.ingress-rules-grid` in
 * styles/index.css): the head row and every rule row are cells of the same
 * template, so a column label can never drift off the field it names (the
 * match input takes the slack, the controls hug their content). The template
 * itself — and the narrow-card two-line reflow — live in CSS next to the
 * other ingress layout rules.
 */

/**
 * Inline advisory strip for the egress card (ADR-0018).
 * `warn` = the table cannot do what it says (no catch-all / proxy rules with the
 * outbound proxy off); `info` = the table is currently inert (listener off).
 *
 * `action` is the finding's own one-shot fix. It trails the sentence IN THE SAME
 * INLINE FLOW, so it sits at the end of the text when there is room and wraps
 * when there is not — the sentence always keeps the full width. Two layout
 * constraints hold this together:
 * - Never a flex row with the action as a sibling: the control becomes a column
 *   constraint, the prose wraps early into a narrow ragged block, and the button
 *   floats in the whitespace the wrap created.
 * - Whatever is passed must be TEXT-LEVEL (see `.btn-note`): the line box here is
 *   16.5px, so any inline box tall enough to look like a button grows the single
 *   line it sits on, and the paragraph reads as if a gap were punched into it.
 *   That is a layout constraint, not a style preference.
 */
const EgressNote: React.FC<{ tone: 'warn' | 'info'; text: string; action?: React.ReactNode }> = ({ tone, text, action }) => (
  <div
    style={{
      display: 'flex',
      gap: '8px',
      alignItems: 'flex-start',
      padding: '8px 10px',
      marginBottom: '10px',
      borderRadius: '8px',
      border: `1px solid ${tone === 'warn' ? 'rgba(248,113,113,0.45)' : 'var(--card-border)'}`,
      background: tone === 'warn' ? 'rgba(248,113,113,0.10)' : 'var(--well-bg)',
      color: tone === 'warn' ? '#f87171' : 'var(--text-dim)',
      fontSize: 'var(--text-xs)',
      lineHeight: 1.5,
    }}
  >
    {tone === 'warn' && <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />}
    <div style={{ minWidth: 0 }}>
      <span>{text}</span>
      {/* Plain inline wrapper: the action is text, so it must stay in the
          paragraph's flow (an inline-flex wrapper re-introduces a box with its
          own height, which is the gap this layout exists to avoid). */}
      {action && <span style={{ marginLeft: '8px' }}>{action}</span>}
    </div>
  </div>
);

/** Swap one rule with its neighbour. Order IS the semantics — this is the only
 *  way an operator can change which rule wins. */
function moveRule<T>(rules: T[], idx: number, delta: -1 | 1): T[] {
  const to = idx + delta;
  if (to < 0 || to >= rules.length) return rules;
  const next = [...rules];
  [next[idx], next[to]] = [next[to], next[idx]];
  return next;
}

/** New rules land BEFORE the catch-all — appended after it they would never
 *  match, which reads as "the feature is broken" rather than "you put it in the
 *  wrong place". The value is inherited from the catch-all so the common case
 *  (add an exception to the default posture) needs no second click. */
function insertRule<T extends { match: string }>(rules: T[], make: (catchAll: T | undefined) => T): T[] {
  const catchAllAt = rules.findIndex(r => r.match.trim() === '*');
  const row = make(catchAllAt >= 0 ? rules[catchAllAt] : undefined);
  if (catchAllAt < 0) return [...rules, row];
  const next = [...rules];
  next.splice(catchAllAt, 0, row);
  return next;
}

const ENV_SNIPPETS = (server: string, socksServer: string, caPath?: string): Record<string, string> => {
  const ca = caPath?.trim();
  return {
    PowerShell: [
      `$env:HTTP_PROXY='${server}'`,
      `$env:HTTPS_PROXY='${server}'`,
      `$env:ALL_PROXY='${socksServer}'`,
      `$env:NO_PROXY='localhost,127.0.0.1,::1'`,
      ...(ca ? [`$env:NODE_EXTRA_CA_CERTS='${ca}'`] : []),
    ].join('\n'),
    cmd: [
      `set HTTP_PROXY=${server}`,
      `set HTTPS_PROXY=${server}`,
      `set ALL_PROXY=${socksServer}`,
      `set NO_PROXY=localhost,127.0.0.1,::1`,
      ...(ca ? [`set NODE_EXTRA_CA_CERTS=${ca}`] : []),
    ].join('\r\n'),
    sh: [
      `export HTTP_PROXY=${server}`,
      `export HTTPS_PROXY=${server}`,
      `export ALL_PROXY=${socksServer}`,
      `export NO_PROXY=localhost,127.0.0.1,::1`,
      ...(ca ? [`export NODE_EXTRA_CA_CERTS='${ca}'`] : []),
    ].join('\n'),
  };
};

/** One OS-tagged command row of the CA trust wizard (install AND uninstall).
 *  This component owns only the OS attribution (badge) and the prose around
 *  the command (hint). The command well is the wizard's SHARED `CodePre`,
 *  whose visual baseline is THIS row's original look: terminal well, bright
 *  command text, copy glyph on the command line. Install, uninstall, the env
 *  snippets and the verify step therefore all read as one surface — same
 *  prompt rules, same copy glyph, same toast. `flush` drops the standalone
 *  stand-off so the well lines up with the badge's top edge. */
const TrustCmdRow: React.FC<{ os: string; cmd: string; hint?: string }> = ({ os, cmd, hint }) => {
  const prompt = os === 'Windows' ? 'PS>' : '$';
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: '14px' }}>
      <span
        className="badge"
        style={{
          flexShrink: 0, minWidth: '60px', justifyContent: 'center',
          textTransform: 'none', letterSpacing: 0, whiteSpace: 'nowrap',
          color: 'var(--text-muted)', border: '1px solid var(--card-border)',
        }}
      >
        {os}
      </span>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0, flex: 1 }}>
        <CodePre text={cmd} prompt={prompt} flush />
        {hint && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', overflowWrap: 'anywhere' }}>{hint}</div>}
      </div>
    </div>
  );
};

/** The verify snippet is platform-mixed: a blank line separates the
 *  macOS/Linux half from the Windows half, and each half opens with a `#`
 *  comment. That comment is a bare platform label on the first half (the
 *  badge owns that job now) and the --ssl-no-revoke rationale on the second,
 *  which becomes the row's prose hint. Only the command stays in the well —
 *  and therefore in the clipboard payload: a pasted `#` line is dead weight
 *  in a shell. All eight locales share this shape. */
const verifyRows = (snippet: string): { os: string; cmd: string; hint?: string }[] =>
  snippet.split('\n\n').map(seg => {
    const lines = seg.split('\n');
    const comment = lines.find(l => l.trimStart().startsWith('#'))?.replace(/^\s*#\s*/, '').trim() ?? '';
    const cmd = lines.filter(l => l.trim() !== '' && !l.trimStart().startsWith('#')).join('\n');
    return {
      os: comment.startsWith('Windows') ? 'Windows' : 'macOS / Linux',
      cmd,
      hint: comment && comment !== 'macOS / Linux' ? comment : undefined,
    };
  });

/**
 * Global Proxy status card: snapshot state, the bypass the target writes,
 * and restore. It is READ-ONLY on the pointer — Global Proxy has one target
 * and one switch, and that switch lives on the Global Proxy page. `restore`
 * stays here because recovering from a stale pointer must not require finding
 * that page. Embedded form drops the outer card frame — it is one route of the
 * wizard's client-routing step, not a card nested inside another card.
 */
const GlobalProxyCard: React.FC<{ embedded?: boolean }> = ({ embedded = false }) => {
  const { t } = useI18n();
  const toast = useToast();
  const [st, setSt] = useState<GlobalProxyStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api.getGlobalProxy().then(setSt).catch(() => {});
  }, []);
  useEffect(() => {
    load();
    const iv = setInterval(load, 5000);
    return () => clearInterval(iv);
  }, [load]);

  const clearProxy = async () => {
    setBusy(true);
    try {
      setSt(await api.disableGlobalProxy());
    } catch (err: any) {
      toast.error(t('proxyLog.sysClearBtn') + ': ' + (err?.message || err));
    } finally {
      setBusy(false);
    }
  };

  const stateKey: Record<string, string> = {
    on: 'proxyLog.sysStateOn',
    off: 'proxyLog.sysStateOff',
    external: 'proxyLog.sysStateExternal',
    stale: 'proxyLog.sysStateStale',
    unsupported: 'proxyLog.sysStateUnsupported',
  };
  const badgeKey = st?.state === 'stale' && st?.mode === 'tun'
    ? 'proxyLog.gpModeTunStaleBadge'
    : stateKey[st?.state ?? 'off'] || 'proxyLog.sysStateOff';
  const stateColor = st?.state === 'on' ? 'var(--accent-emerald)' : st?.state === 'stale' || st?.state === 'external' ? 'var(--accent-amber)' : 'var(--text-dim)';

  return (
    <div className={embedded ? 'sub-card' : 'card'}>
      <div className="card-header">
        <div className="card-title">
          <MonitorCog size={18} color="var(--accent)" />
          <span>{t('proxyLog.sysTitle')}</span>
          {st && (
            <span className="badge" style={{ fontSize: 'var(--text-2xs)', border: '1px solid var(--divider)', color: stateColor, background: 'var(--chip-bg)' }}>
              {(st.state === 'stale' || st.state === 'external') && <AlertTriangle size={11} aria-hidden />}
              <span>{t(badgeKey)}</span>
            </span>
          )}
        </div>
        {st?.supported && (
          <div style={{ display: 'flex', gap: '8px' }}>
            {st.state === 'stale' && (
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)', alignSelf: 'center' }}>
                {t(st.mode === 'tun' ? 'proxyLog.gpModeTunStaleHint' : 'proxyLog.sysStaleHint')}
              </span>
            )}
            <Link to="/proxy/global" className="btn btn-sm">
              <MonitorCog size={12} />
              <span>{t('proxyLog.sysOpenPage')}</span>
            </Link>
            <button className="btn btn-danger btn-sm" disabled={busy || (st.state !== 'on' && st.state !== 'stale')} onClick={() => void clearProxy()}>
              <Eraser size={12} />
              <span>{t('proxyLog.sysClearBtn')}</span>
            </button>
          </div>
        )}
      </div>

      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', padding: '0 14px 10px' }}>
        {t(st?.mode === 'tun' ? 'proxyLog.gpModeTunDesc' : 'proxyLog.sysHint')}
      </div>

      {st?.supported && st.override && (
        <div style={{ padding: '0 14px 10px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
          <span style={{ marginRight: '6px' }}>{t('proxyLog.sysOverrideLabel')}</span>
          <span style={{ fontFamily: FONT_MONO, wordBreak: 'break-all' }}>{st.override}</span>
        </div>
      )}
      {st && !st.supported && (
        <div style={{ padding: '0 14px 14px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxyLog.sysUnsupportedNote')}</div>
      )}
    </div>
  );
};

const stepCircle = (active: boolean): React.CSSProperties => ({
  width: '24px',
  height: '24px',
  borderRadius: '50%',
  background: active ? 'var(--btn-primary-bg)' : 'var(--surface-hover)',
  color: active ? 'var(--btn-primary-text)' : 'var(--text-dim)',
  fontSize: 'var(--text-sm)',
  fontWeight: 'var(--font-bold)',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
});

/**
 * Route guard for the inbound-proxy family: `/proxy/ingress` is settings,
 * `/proxy/ingress/log` and `/proxy/ingress/hosts` are the other tabs, and any
 * other segment normalizes to settings with `replace`.
 */
export const IngressRoute: React.FC = () => {
  const { tab } = useParams();
  if (tab === 'log' || tab === 'hosts') return <IngressPage tab={tab} />;
  return <Navigate to="/proxy/ingress" replace />;
};

export const IngressPage: React.FC<{ tab?: IngressTab }> = ({ tab = 'settings' }) => (
  <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
    <IngressFamilyNav tab={tab} />
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {tab === 'log' ? <IngressLogPage /> : tab === 'hosts' ? <IngressHostsPage /> : <IngressSettingsPage />}
    </div>
  </div>
);

const IngressSettingsPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const [fp, setFp] = useState<IngressProxyShape | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<GatewayStatusResponse | null>(null);
  /** This install's CA path — interpolated into the wizard snippets so every
   *  example shows the real file instead of a placeholder. */
  const [caMeta, setCaMeta] = useState<CaMeta | null>(null);
  /** A failed `/ca/meta` (older gateway, offline console) must not strand the
   *  wizard on "Loading…": fall back to the documented `<appData>` placeholder
   *  the help copy already uses, so every snippet still renders. */
  const [caMetaFailed, setCaMetaFailed] = useState(false);
  /** Platform trust of the CA — tri-state (`unknown` ≠ not trusted). Probed on
   *  mount and on demand, NEVER polled: the backend probe spawns OS tools. */
  const [caTrust, setCaTrust] = useState<CaTrustResponse | null>(null);
  const [caTrustBusy, setCaTrustBusy] = useState(false);
  /** CA details (fingerprint / validity) — expanded by default: the
   *  fingerprint is what the operator checks against the OS trust prompt at
   *  install time, so hiding it behind a fold costs the exact click the
   *  verification moment needs. */
  const [caDetailsOpen, setCaDetailsOpen] = useState(true);
  /** Installed-root DETECTION — `null` until the operator asks for a pass. A
   *  read-only enumeration (no polling, no persisted state): the trust chip
   *  above answers "is OUR certificate trusted" and structurally cannot see a
   *  root left behind by a CA rotation. */
  const [caInv, setCaInv] = useState<CaInventoryResponse | null>(null);
  const [caInvBusy, setCaInvBusy] = useState(false);
  const [caInvError, setCaInvError] = useState<string | null>(null);
  /** The config-card entry opens the inventory in a Dialog: the table plus its
   *  warning lines are too large for the rail card, but the card must still
   *  offer a way in — the wizard step alone is not discoverable. */
  const [caInvOpen, setCaInvOpen] = useState(false);
  /** Trust-route sub-tab of the trust step (step 1): `shell` = trust-store
   *  install/uninstall commands (system CA store — the default, every
   *  browser/CLI/tool), `code` = env-var injection (Node / Python CLIs,
   *  process-level, never touches the system store). The two routes never
   *  mix: uninstall is a store operation, so it lives in `shell` only. */
  const [trustRoute, setTrustRoute] = useState<'shell' | 'code'>('shell');
  /** Uninstall commands are a rare, destructive follow-up — collapsed by
   *  default so the trust step stays install-only until asked. */
  const [removeOpen, setRemoveOpen] = useState(false);
  /** Deep link from the Clients proxy tab: `/proxy/ingress?view=wizard` opens
   *  the setup wizard dialog on the trust step, so the CA warning is one click
   *  from its fix. `view=sys` was the retired standalone tab — it now lands on
   *  the wizard's client-routing step with the OS route preselected. */
  const deepView = new URLSearchParams(window.location.search).get('view');
  /** `/proxy/ingress?view=log` was the log tab of this page before it moved to
   *  its own route; saved links must keep resolving, so they redirect. */
  if (deepView === 'log') return <Navigate to="/proxy/ingress/log" replace />;
  /** Current wizard step id */
  const [step, setStep] = useState(deepView === 'sys' ? '2' : '1');
  /** Client-routing sub-tab of wizard step 2: `env` = per-process proxy vars
   *  (the default path for CLI clients), `os` = machine-wide OS proxy (the
   *  optional route for clients that ignore env vars). */
  const [clientRoute, setClientRoute] = useState<'env' | 'os'>(deepView === 'sys' ? 'os' : 'env');
  /** Shell variant for the generated env snippet (generator path). */
  const [envShell, setEnvShell] = useState('PowerShell');
  /** The setup wizard is a DIALOG over the config page, not a peer tab: it is
   *  a one-off walkthrough (trust CA → point clients → verify), and keeping it
   *  out of the page chrome leaves one scroll owner and one always-visible
   *  configuration surface. */
  const [wizardOpen, setWizardOpen] = useState(deepView === 'wizard' || deepView === 'sys');
  /** Global-proxy recovery is a machine-level fault, so it has to be visible
   *  without opening the wizard. Probed on mount and when the wizard closes,
   *  never on a 5s poll: the win32 probe spawns `reg`, and the wizard card
   *  polls on its own while it is mounted. */
  const [sysStatus, setSysStatus] = useState<GlobalProxyStatus | null>(null);
  const [clearing, setClearing] = useState(false);
  useEffect(() => {
    let alive = true;
    void api.getGlobalProxy().then(s => { if (alive) setSysStatus(s); }).catch(() => {});
    return () => { alive = false; };
  }, [wizardOpen]);
  const clearOsProxy = async () => {
    setClearing(true);
    try {
      setSysStatus(await api.disableGlobalProxy());
    } catch (err: any) {
      toast.error(t('proxyLog.sysClearBarBtn') + ': ' + (err?.message || err));
    } finally {
      setClearing(false);
    }
  };
  /** Config-tab fold state. Traffic logging is ON by default and writes
   *  request/response bodies to disk, so the group starts open — a default
   *  that carries a privacy cost must not sit behind a disclosure. */
  const [fold, setFold] = useState({ log: true });
  /** The rule table (ADR-0018). Order is the semantics — the ↑↓ buttons are the
   *  ONLY thing keeping it readable, not a convenience. */
  const [ruleRows, setRuleRows] = useState<IngressProxyRule[]>([]);
  /** Lint + preview come from the backend resolvers (never a local re-implementation). */
  const [ruleWarnings, setRuleWarnings] = useState<RuleWarning[]>([]);
  const [probeHost, setProbeHost] = useState('');
  const [probeDecision, setProbeDecision] = useState<HostDecision | null>(null);
  /** Hosts a live client-gateway plugin claims — decrypted under the `claims`
   *  posture even when the table says `passthrough` (ADR-0018 Revision 4). */
  const [claimedHosts, setClaimedHosts] = useState<string[]>([]);
  /** The same claim set attributed per plugin — the "who decrypts what" dialog. */
  const [claimSources, setClaimSources] = useState<ClaimSource[]>([]);
  const [claimsOpen, setClaimsOpen] = useState(false);
  /** Plugin filter of the claims dialog ('' = every plugin). Reset on open so a
   *  stale selection never hides rows the operator just asked to see. */
  const [claimPlugin, setClaimPlugin] = useState('');
  /** Collapsed claim groups, by plugin id. Rows are grouped per plugin and each
   *  band folds its own rows; the state deliberately survives close/reopen — a
   *  plugin the operator folded stays folded while they work the next one. */
  const [collapsedClaims, setCollapsedClaims] = useState<Record<string, boolean>>({});
  /** Plugin id whose egress override is being written (one save at a time). */
  const [claimEgressSaving, setClaimEgressSaving] = useState<string | null>(null);
  const toggleClaimGroup = (pluginId: string) =>
    setCollapsedClaims(prev => ({ ...prev, [pluginId]: !prev[pluginId] }));
  /** Picking a plugin — or clearing back to all — is a navigation act: the
   *  operator is asking for ROWS, so every group re-expands. Otherwise a
   *  folded plugin could answer the filter with a single closed band and no
   *  rows, which reads as the filter being broken. */
  const selectClaimPlugin = (pluginId: string) => {
    setClaimPlugin(pluginId);
    setCollapsedClaims({});
  };
  const [tightening, setTightening] = useState(false);
  const [applying, setApplying] = useState(false);

  /** The config AS LOADED — the diff baseline for boot-frozen fields. The live
   *  `fp` state already contains the operator's edits, so the restart-warning
   *  diff must run against this snapshot, never against `fp` itself. */
  const bootSnapshot = useRef<IngressProxyShape>({});
  useEffect(() => {
    api.getConfig().then(cfg => {
      const fpCfg = ((cfg as any).ingressProxy as IngressProxyShape) || {};
      bootSnapshot.current = fpCfg;
      setFp(fpCfg);
      setRuleRows(fpCfg.rules || []);
      setLoading(false);
    }).catch(() => setLoading(false));
  }, []);

  useEffect(() => {
    let alive = true;
    api
      .getProxyCaMeta()
      .then(m => {
        if (alive) setCaMeta(m);
      })
      .catch(() => {
        if (alive) setCaMetaFailed(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  /** `force` bypasses the backend's 60s TTL — required after an install, or
   *  the re-check would replay the pre-install verdict. */
  const loadCaTrust = useCallback((force = false) => {
    setCaTrustBusy(true);
    api.getProxyCaTrust(force)
      .then(r => setCaTrust(r))
      .catch(() => setCaTrust(null))
      .finally(() => setCaTrustBusy(false));
  }, []);
  useEffect(() => {
    loadCaTrust();
  }, [loadCaTrust]);

  /** One detection pass, only when the operator asks for it. No cache and no
   *  re-run on mount: the backend spawns OS trust tools, and "which roots are
   *  installed" is a question you ask at the moment you are cleaning up. */
  const detectInstalledCas = useCallback(() => {
    setCaInvBusy(true);
    setCaInvError(null);
    api.getProxyCaInstalled()
      .then(r => setCaInv(r))
      .catch((err: unknown) => {
        setCaInv(null);
        setCaInvError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setCaInvBusy(false));
  }, []);

  /** Opening the dialog IS the ask, so it runs the pass when no result exists
   *  yet; a previous pass stays visible with its timestamp and the panel's own
   *  button re-runs it (an explicit click, never a poll). */
  const openCaInventory = useCallback(() => {
    setCaInvOpen(true);
    if (caInv === null && !caInvBusy) detectInstalledCas();
  }, [caInv, caInvBusy, detectInstalledCas]);

  /** Copy a row's removal command. Nothing here executes a delete: the parsed
   *  identity is best-effort (platform tools answer in the OS locale), so the
   *  last step stays with the operator. */
  const copyRemoveCommand = useCallback((cmd: string) => {
    void copyToClipboard(cmd).then(ok => {
      if (ok) toast.success(t('ingressProxy.caInvCopied'));
    });
  }, [t, toast]);

  // Runtime status poll — the chip must reflect a FAILED start (the gateway
  // keeps serving; only the proxy is absent) as clearly as a running one.
  useEffect(() => {
    let alive = true;
    const load = () => {
      api.getStatus()
        .then(s => { if (alive) setStatus(s); })
        .catch(() => {});
    };
    load();
    const iv = setInterval(load, 4000);
    return () => { alive = false; clearInterval(iv); };
  }, []);

  // Lint + probe — one debounced call to the backend resolver (the same
  // function the proxy routes call, so the preview cannot disagree with reality).
  useEffect(() => {
    const host = probeHost.trim();
    const timer = setTimeout(() => {
      api
        .resolveIngressProxyRules({ host: host || undefined, rules: ruleRows, intercept: fp?.intercept })
        .then(r => {
          setRuleWarnings(r.warnings);
          setProbeDecision(r.decision);
          setClaimedHosts(r.claimed ?? []);
          setClaimSources(r.claimSources ?? []);
        })
        .catch(() => {});
    }, 350);
    return () => clearTimeout(timer);
  }, [probeHost, ruleRows, fp?.intercept]);

  /** One-click tighten (ADR-0018 Revision 4): rewrite the catch-all to a blind
   *  tunnel and pin the posture to `claims`. The backend performs the save (and
   *  the hot-apply); this only re-reads the result, so the table on screen is
   *  what the proxy now runs. */
  const handleTighten = async () => {
    setTightening(true);
    try {
      const r = await api.tightenIngressProxyRules();
      setRuleRows(r.rules);
      setRuleWarnings(r.warnings);
      setFp(prev => ({ ...(prev || {}), rules: r.rules, intercept: r.intercept }));
      bootSnapshot.current = { ...bootSnapshot.current, rules: r.rules, intercept: r.intercept };
      toast.success(t('ingressProxy.ruleTightenDone'));
    } catch (err: any) {
      toast.error(t('common.failed') + err.message);
    } finally {
      setTightening(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      // This page writes the WHOLE ingressProxy section (the server
      // shallow-merges at the top level), so it re-reads the document first and
      // spreads the on-disk value UNDER its own keys. The guarantee is
      // top-level only: keys this page does not touch (`proxy`, `upstreamTls`,
      // …) survive a save here; a key this page holds but does not render is
      // replaced by its own state, which is why the render set must stay the
      // whole editable section.
      const fresh = await api.getConfig();
      const diskFp = (fresh.ingressProxy || {}) as Record<string, unknown>;
      const fpRest = { ...(diskFp || {}), ...(fp || {}) } as Record<string, unknown>;
      const next = {
        ingressProxy: {
          ...fpRest,
          // Blank rows never persist (an empty glob
          // would match nothing but still round-trip as noise); trimming matches
          // the backend normalizer, and rows already carry the full two-field
          // shape, so they persist as-is.
          rules: ruleRows
            .filter(r => r.match.trim())
            .map(r => ({ match: r.match.trim(), ingress: r.ingress, egress: r.egress })),
        },
      } as { ingressProxy: Record<string, unknown> };
      await api.saveConfig(next);
      // The saved section becomes the new diff baseline: the apply-pending
      // chip compares the RUNTIME ports against what was SAVED, so a save
      // followed by "Apply now" must not keep comparing against page load.
      bootSnapshot.current = next.ingressProxy as IngressProxyShape;
      // Only enabled / port / socksPort / host / caDir shape the listening
      // socket and CA material. The save itself reconciles: a proxy that is
      // not running starts NOW; a RUNNING listener keeps its ports until
      // "Apply now" (the toast below says so) — no gateway restart involved
      // on either path (ADR-0060 revision 2026-12-19).
      const boot = bootSnapshot.current;
      const saved = next.ingressProxy;
      const frozen = (v: unknown, fallback: unknown): unknown => (v === undefined || v === '' ? fallback : v);
      const bootFrozenChanged =
        frozen(boot.enabled, false) !== frozen(saved.enabled, false) ||
        frozen(boot.port, DEFAULT_INGRESS_PROXY_PORT) !== frozen(saved.port, DEFAULT_INGRESS_PROXY_PORT) ||
        frozen(boot.socksPort, DEFAULT_INGRESS_PROXY_SOCKS_PORT) !== frozen(saved.socksPort, DEFAULT_INGRESS_PROXY_SOCKS_PORT) ||
        frozen(boot.host, DEFAULT_INGRESS_PROXY_HOST) !== frozen(saved.host, DEFAULT_INGRESS_PROXY_HOST) ||
        frozen(boot.caDir, '') !== frozen(saved.caDir, '');
      if (bootFrozenChanged) toast.warning(t('ingressProxy.savedNotice'));
      else toast.success(t('ingressProxy.savedHotNotice'));
    } catch (err: any) {
      toast.error(t('common.failed') + err.message);
    } finally {
      setSaving(false);
    }
  };

  /** Retry / apply-now: hand the saved config to the listeners without a
   *  gateway restart. A refusal (ports still taken) renders its reason; the
   *  status poll picks up the new runtime state either way. */
  const handleApplyNow = async () => {
    setApplying(true);
    try {
      const r = await api.restartIngressProxy();
      if (!r.ok) {
        toast.error(t('ingressProxy.restartRefused', { message: r.message ?? r.code ?? '?' }));
      } else if (r.ingressProxy?.running) {
        toast.success(t('ingressProxy.restartDone', {
          port: r.ingressProxy.port ?? '?',
          socksPort: r.ingressProxy.socksPort ?? '?',
        }));
      } else {
        toast.success(t('ingressProxy.restartStopped'));
      }
      api.getStatus().then(s => setStatus(s)).catch(() => {});
    } catch (err: any) {
      toast.error(t('common.failed') + err.message);
    } finally {
      setApplying(false);
    }
  };

  if (loading || !fp) {
    return <div style={{ color: 'var(--text-dim)' }}>Loading...</div>;
  }


  const port = fp.port || DEFAULT_INGRESS_PROXY_PORT;
  const socksPort = fp.socksPort || DEFAULT_INGRESS_PROXY_SOCKS_PORT;
  const ingressOptions: ComboboxOption[] = [
    // Full descriptions surface on OPTION HOVER via the app-wide [data-tip]
    // provider (the panel row carries them as `meta` — never rendered inline).
    { value: 'intercept', label: t('ingressProxy.ingressIntercept'), meta: t('ingressProxy.ruleDescIngressIntercept') },
    { value: 'passthrough', label: t('ingressProxy.ingressPassthrough'), meta: t('ingressProxy.ruleDescIngressPassthrough') },
    { value: 'reject', label: t('ingressProxy.ingressReject'), meta: t('ingressProxy.ruleDescIngressReject') },
  ];
  const egressOptions: ComboboxOption[] = [
    { value: 'direct', label: t('ingressProxy.exitDirect'), meta: t('ingressProxy.ruleDescEgressDirect') },
    { value: 'proxy', label: t('ingressProxy.exitProxy'), meta: t('ingressProxy.ruleDescEgressProxy') },
    { value: 'auto', label: t('ingressProxy.exitAuto'), meta: t('ingressProxy.ruleDescEgressAuto') },
  ];
  /** Translated label for a resolved exit (probe display) — RuleExit, not RuleIngress. */
  const exitLabel = (a: HostDecision['action']): string =>
    a === 'direct' ? t('ingressProxy.exitDirect')
      : a === 'proxy' ? t('ingressProxy.exitProxy')
        : a === 'auto' ? t('ingressProxy.exitAuto')
          : t('ingressProxy.exitReject');
  /** The ingress half of a decision, in the SAME words as the row's dropdown —
   *  the probe must not invent a second name for what the operator just picked. */
  const ingressLabel = (tunnel: boolean): string =>
    tunnel ? t('ingressProxy.ingressPassthrough') : t('ingressProxy.ingressIntercept');
  /** Columns of the claimed-host dialog: the host, WHICH live plugin declares
   *  it, and the resolved ingress / egress — both modes come from the SAME
   *  backend resolver the relay calls, so this list is not an interpretation
   *  of the manifest. Whether the plugin's client is hooked up is NOT a column:
   *  it is a separate fact (Client-side), shown as a marker inside the ingress
   *  cell only when the client is not attached. */
  const claimColumns: ScrollTableColumn[] = [
    // Host takes whatever the fixed tracks leave: it is the one column whose
    // content is unbounded, so it stretches with the dialog instead of wrapping a
    // domain at a fixed percentage. The other widths are pinned to their content,
    // so a wide dialog buys the host ALL the extra room.
    { key: 'host', label: t('ingressProxy.ruleClaimsColHost') },
    { key: 'plugin', label: t('ingressProxy.ruleClaimsColPlugin'), width: 170 },
    { key: 'ingress', label: t('ingressProxy.ruleClaimsColIngress'), width: 130 },
    { key: 'egress', label: t('ingressProxy.ruleClaimsColEgress'), width: 110 },
  ];
  /** The plugin picker is driven by the LIVE claim set, and a selection whose
   *  plugin disappeared (uninstalled while the dialog was open) falls back to
   *  "all" instead of an empty table nobody can explain. */
  const activeClaimPlugin = claimSources.some(s => s.pluginId === claimPlugin) ? claimPlugin : '';
  /** The packages' own marks (manifest `logo`, ADR-0036 shape) served from the
   *  per-plugin `/logo` route — the same source the plugin pages use; the core
   *  keeps no plugin→logo table of its own. A package without the asset 404s
   *  and `ProviderLogo` steps down to its initial-letter chip. */
  const claimLogoMap = Object.fromEntries(
    claimSources.map(s => [s.pluginId, opencodeApi.pluginLogoUrl(s.pluginId)]),
  );
  const claimPluginMark = (pluginId: string, size: number) => (
    <ProviderLogo providerId={pluginId} logoMap={claimLogoMap} size={size} />
  );
  const claimPluginOptions: ComboboxOption[] = claimSources.map(s => ({
    value: s.pluginId,
    label: s.pluginId,
    icon: claimPluginMark(s.pluginId, 20),
    meta: String(s.hosts.length),
  }));
  const visibleClaimSources = activeClaimPlugin
    ? claimSources.filter(s => s.pluginId === activeClaimPlugin)
    : claimSources;
  /** The one-button fold answer: the label names the ACTION (what clicking
   *  does), derived from what is on screen right now. Folding acts on the
   *  VISIBLE groups only, so a filtered view never silently folds a plugin
   *  the operator is not looking at. */
  const claimAnyCollapsed = visibleClaimSources.some(s => collapsedClaims[s.pluginId] === true);
  const toggleAllClaimGroups = () => {
    if (claimAnyCollapsed) setCollapsedClaims({});
    else setCollapsedClaims(Object.fromEntries(visibleClaimSources.map(s => [s.pluginId, true])));
  };
  /** Claim rows: host names and plugin ids are single unbreakable tokens, and the
   *  table is `table-layout: fixed`, so such a token paints straight over the next
   *  column instead of widening its own. Break them inside the track. */
  const CLAIM_CELL_WRAP: React.CSSProperties = { overflowWrap: 'anywhere' };
  /** WHICH TIER owns a claimed host's exit (ADR-0018 Revision 5). Over a claimed host
   *  the claim outranks the table, so the operator reading their own row as the
   *  answer would be reading a lie — the column names the tier instead, and the
   *  plugin's settings drawer is where the operator's word actually is. */
  const claimEgressSource = (o: ClaimHostOutcome): string => {
    if (o.egressClaim === 'operator') return t('ingressProxy.ruleClaimsEgressFromOperator');
    if (o.egressClaim === 'code') return t('ingressProxy.ruleClaimsEgressFromPlugin');
    if (o.egressClaim === 'manifest') return t('ingressProxy.ruleClaimsEgressFromManifest');
    if (o.reason === 'rule') return t('ingressProxy.ruleClaimsEgressFromRule');
    return t('ingressProxy.ruleClaimsEgressFromCatchAll');
  };
  /** The ingress half of a claimed host's resolved decision, in the SAME words
   *  the rule table uses. `reject` is an admission verdict, not a tunnel mode,
   *  so it keeps its own label instead of collapsing into intercept/passthrough. */
  const claimIngressLabel = (o: ClaimHostOutcome): string => {
    if (o.action === 'reject') return t('ingressProxy.ingressReject');
    return ingressLabel(o.tunnel);
  };
  /** Persist ONE plugin's operator egress override from its band header and
   *  re-run the resolver preview right away, so the row cells (and the control
   *  itself) show what the relay now does instead of waiting for the debounce.
   *  Writes through the SAME plugin-config route the settings drawer uses — GET
   *  first so the full-values PUT carries every sibling key — and the backend
   *  guard still refuses `proxy` while the outbound proxy is off (the toast
   *  shows that sentence and the control stays on its old value). */
  const handleClaimEgressChange = async (pluginId: string, next: string) => {
    const current = claimSources.find(s => s.pluginId === pluginId)?.operatorEgress ?? 'inherit';
    if (claimEgressSaving || next === current) return;
    setClaimEgressSaving(pluginId);
    try {
      const cfg = await opencodeApi.getPluginConfig(pluginId);
      await opencodeApi.putPluginConfig(pluginId, { ...cfg.values, egress: next });
      toast.success(t('ingressProxy.ruleClaimsEgressSaved'));
      const host = probeHost.trim();
      const r = await api.resolveIngressProxyRules({
        host: host || undefined, rules: ruleRows, intercept: fp?.intercept,
      });
      setRuleWarnings(r.warnings);
      setProbeDecision(r.decision);
      setClaimedHosts(r.claimed ?? []);
      setClaimSources(r.claimSources ?? []);
    } catch (err: any) {
      toast.error(t('common.failed') + (err?.message || err));
    } finally {
      setClaimEgressSaving(null);
    }
  };
  /** Client-side half of a claim: which /clients/proxy rows belong to this
   *  gateway package and whether any is hooked up. A gateway whose client is
   *  NOT hooked up still claims the host and still intercepts a connection
   *  that reaches the proxy (e.g. under Global Proxy), so the resolved ingress
   *  answer stays as-is and the cell carries a dim marker explaining that the
   *  traffic normally never arrives. A package that ships no client adapter
   *  has nothing to attach, so it gets no marker. */
  const claimNotAttached = (src: ClaimSource): boolean =>
    src.clients.length > 0 && !src.clients.some(c => c.hooked);
  const claimNotAttachedTip = (src: ClaimSource): string => {
    const names = src.clients.filter(c => !c.hooked).map(c => c.displayName).join(' / ');
    const tip = t('ingressProxy.ruleClaimsClientNotAttachedTip');
    return names ? `${names} — ${tip}` : tip;
  };
  /** Row-level lint sentence for EVERY code in the mirrored union. Banner-level
   *  codes return null (the note above the table already says it); the `never`
   *  assertion makes a new backend code a typecheck failure here rather than a
   *  silently wrong sentence. */
  const rowWarningText = (code: RuleWarning['code']): string | null => {
    switch (code) {
      case 'invalid-rule': return t('ingressProxy.ruleInvalid');
      case 'unreachable-rule': return t('ingressProxy.ruleUnreachable');
      // Row-level: the row's `egress` is never consulted on these hosts because
      // their gateway claim owns the egress — the operator must be told, not left
      // to debug a rule that looks correct.
      case 'claim-owns-egress': return t('ingressProxy.ruleClaimOwnsEgress');
      // Row-level: the row's `passthrough` wins the ingress over a claiming
      // gateway, which blinds it. Same fact the claims dialog shows in red.
      case 'claim-ingress-blinded': return t('ingressProxy.ruleClaimIngressBlinded');
      // Banner-level, like the two below: the finding belongs to the CONDITION,
      // not to a row (it carries no `ruleIndex`), and its sentence needs the host
      // name — returned here it would render an unsubstituted `{host}`.
      case 'claim-proxy-without-proxy': return null;
      case 'proxy-rule-without-proxy': return null;
      case 'no-catch-all': return null;
      // Table-level: the catch-all row reads as "decrypt everything" but the
      // claims posture makes it decrypt nothing unclaimed — banner above.
      case 'catch-all-intercepts': return null;
      default: {
        const unmapped: never = code;
        throw new Error(`unmapped rule warning: ${unmapped}`);
      }
    }
  };


  // ── status chip ──
  const fpStatus = status?.ingressProxy;
  // `bootSnapshot` is the LAST SAVED section (updated by handleSave), so the
  // hidden pending state — running on ports a previous config chose — compares
  // the runtime against it, never against the page's unsaved draft.
  const applyPending = fpStatus?.running ? ingressApplyPending(fpStatus, bootSnapshot.current) : null;
  let dotColor = 'var(--text-dim)';
  let statusText = t('ingressProxy.statusDisabled');
  if (fpStatus?.running) {
    // Running is a RUNTIME fact; `enabled` mirrors the saved config. Saved-off
    // while still listening is a pending stop; saved ports that differ from
    // the bound ones are a pending APPLY — both amber, both applied by the
    // Apply-now button instead of a gateway restart (ADR-0060 2026-12-19).
    const host = fpStatus.host || DEFAULT_INGRESS_PROXY_HOST;
    const portLabel = String(fpStatus.port ?? port);
    if (fpStatus.enabled === false) {
      dotColor = 'var(--accent-amber)';
      statusText = t('ingressProxy.statusStopPending', { host, port: portLabel });
    } else if (applyPending) {
      dotColor = 'var(--accent-amber)';
      statusText = t('ingressProxy.statusApplyPending', { bound: applyPending.bound, saved: applyPending.saved });
    } else {
      dotColor = 'var(--accent-emerald)';
      statusText = t('ingressProxy.statusRunning', {
        host,
        port: portLabel,
        time: fpStatus.startedAt ? new Date(fpStatus.startedAt).toLocaleTimeString() : '—',
      });
    }
  } else if (fpStatus?.error) {
    dotColor = '#f87171';
    statusText = ingressStartFailureText(fpStatus, t);
  } else if (fpStatus?.enabled ?? (fp.enabled ?? false)) {
    dotColor = 'var(--accent-amber)';
    statusText = t('ingressProxy.statusRestartPending');
  }
  // One lifecycle button: retry after a failed start, apply after editing a
  // listener-shaping field. The backend route decides — and while the new
  // ports are not bindable it refuses WITHOUT stopping the working listeners.
  const lifecycleActionable =
    !!fpStatus?.error ||
    applyPending !== null ||
    (fpStatus?.running && fpStatus.enabled === false) ||
    (!fpStatus?.running && (fpStatus?.enabled ?? (fp.enabled ?? false)));
  const lifecycleLabel = fpStatus?.error ? t('ingressProxy.retryBtn') : t('ingressProxy.applyBtn');

  // ── help wizard steps (content only — configuration lives in the card above) ──
  // Wizard steps (display order — the i18n key numbers are historical: the old
  // "enable proxy" step was removed since enabling lives in the always-visible
  // config card above). Steps: 1 trust CA · 2 point clients · 3 verify.
  // System-store install snippets: one row per OS so the platform reads as a
  // tag and the command as code, instead of one pre-line text blob.
  const caPath = caMeta?.path ?? (caMetaFailed ? '<appData>/ingress-proxy/ca.pem' : undefined);
  const sysInstallRows: { os: string; cmd: string; hint?: string }[] = caPath
    ? [
        { os: 'Windows', cmd: t('ingressProxy.sysInstallWinCmd', { caPath }), hint: t('ingressProxy.sysInstallWinHint', { caPath }) },
        { os: 'macOS', cmd: t('ingressProxy.sysInstallMacCmd', { caPath }) },
        { os: 'Linux', cmd: t('ingressProxy.sysInstallLinuxCmd', { caPath }) },
      ]
    : [];
  // Uninstall mirrors the install: same OS rows, the SAME subject/identity the
  // trust probe looks for. The macOS row names the certificate by CN, so it
  // takes the CN from the CA actually on disk (`CaMeta.subject`) rather than
  // the constant a fresh install would mint — an upgraded install still carries
  // the CN it was created with, and a hardcoded name would fail to remove it.
  const caCommonName = caMeta?.subject?.match(/CN=([^,]+)/)?.[1]?.trim();
  const sysRemoveRows: { os: string; cmd: string; hint?: string }[] = caPath
    ? [
        { os: 'Windows', cmd: t('ingressProxy.sysRemoveWinCmd'), hint: t('ingressProxy.sysRemoveWinHint') },
        {
          os: 'macOS',
          cmd: t('ingressProxy.sysRemoveMacCmd', { cn: caCommonName ?? '' }),
          hint: t('ingressProxy.sysRemoveMacHint'),
        },
        { os: 'Linux', cmd: t('ingressProxy.sysRemoveLinuxCmd') },
      ]
    : [];

  // ── installed-root DETECTION panel (read-only, on demand) ──
  // Every label below comes from `t()`: the backend deliberately emits machine
  // tokens (store ids, reason codes) and never user-facing prose.
  const caInvStoreLabel = (store: CaInventoryStoreId): string => {
    switch (store) {
      case 'win-user-root': return t('ingressProxy.caInvStoreWinUser');
      case 'win-machine-root': return t('ingressProxy.caInvStoreWinMachine');
      case 'darwin-login': return t('ingressProxy.caInvStoreMacLogin');
      case 'darwin-system': return t('ingressProxy.caInvStoreMacSystem');
      case 'darwin-system-roots': return t('ingressProxy.caInvStoreMacRoots');
      case 'linux-anchor': return t('ingressProxy.caInvStoreLinuxAnchor');
      case 'linux-bundle': return t('ingressProxy.caInvStoreLinuxBundle');
      case 'linux-nss': return t('ingressProxy.caInvStoreLinuxNss');
      default: {
        const unmapped: never = store;
        return unmapped;
      }
    }
  };
  const caInvHintText = (hint: CaRemoveHint): string => {
    switch (hint) {
      case 'elevation': return t('ingressProxy.caInvHintElevation');
      case 'sourceAnchor': return t('ingressProxy.caInvHintSourceAnchor');
      case 'nssNickname': return t('ingressProxy.caInvHintNssNickname');
      case 'noIdentity': return t('ingressProxy.caInvHintNoIdentity');
      case 'unsupported': return t('ingressProxy.caInvHintUnsupported');
      default: {
        const unmapped: never = hint;
        return unmapped;
      }
    }
  };
  const caInvFailText = (reason: CaStoreFailure): string => {
    switch (reason) {
      case 'toolMissing': return t('ingressProxy.caInvFailToolMissing');
      case 'notReadable': return t('ingressProxy.caInvFailNotReadable');
      case 'unparsed': return t('ingressProxy.caInvFailUnparsed');
      case 'tooLarge': return t('ingressProxy.caInvFailTooLarge');
      default: {
        const unmapped: never = reason;
        return unmapped;
      }
    }
  };
  const caInvRows = caInv?.certs ?? [];
  const caInvOrphans = caInvRows.filter(r => !r.isActive).length;
  const caInvActiveInstalled = caInvRows.some(r => r.isActive);
  // What the pass could NOT see. Listed verbatim so an `unknown` answer always
  // carries its cause — "could not check" with no reason is a support ticket.
  const caInvUnreadable = (caInv?.stores ?? []).filter(s => s.status === 'unreadable');
  const caInvColumns: ScrollTableColumn[] = [
    { key: 'state', label: t('ingressProxy.caInvColState'), width: 92 },
    { key: 'cert', label: t('ingressProxy.caInvColCert'), width: '32%' },
    { key: 'store', label: t('ingressProxy.caInvColStore'), width: '28%' },
    { key: 'sha1', label: t('ingressProxy.caInvColSha1'), width: 150 },
    { key: 'action', label: t('ingressProxy.caInvColAction') },
  ];
  const caInvPanel = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
        <button className="btn btn-sm" style={{ gap: '6px' }} disabled={caInvBusy} onClick={detectInstalledCas}>
          <ScanSearch size={12} style={caInvBusy ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
          <span>{t('ingressProxy.caInvDetect')}</span>
        </button>
        {caInv?.state === 'ok' && (
          <span>
            {t('ingressProxy.caInvSummary', { total: String(caInvRows.length), orphans: String(caInvOrphans) })}
            {caInv.checkedAt > 0 && ` · ${t('ingressProxy.caInvCheckedAt', { time: formatTimestamp(caInv.checkedAt) })}`}
          </span>
        )}
        <InfoTip text={t('ingressProxy.caInvHint')} />
      </div>
      {caInvError && (
        <div style={{ fontSize: 'var(--text-xs)', color: '#f87171' }}>{t('ingressProxy.caInvError', { error: caInvError })}</div>
      )}
      {/* An unreadable pass is NEVER an empty result: say so, name the stores. */}
      {caInv?.state === 'unknown' && (
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{t('ingressProxy.caInvUnknown')}</div>
      )}
      {caInv?.state === 'ok' && caInv.activeThumbprintSha1 && !caInvActiveInstalled && (
        // The inverse gap: the CA this gateway signs with is NOT in any store we
        // could read. Every client behind the proxy fails its TLS handshake.
        <div style={{ fontSize: 'var(--text-xs)', color: '#f87171' }}>{t('ingressProxy.caInvActiveMissing')}</div>
      )}
      {/* Only when the active root IS installed: otherwise the line above already
          says the more serious thing, and "5 orphans here" next to "the CA you
          sign with is not installed" reads as a contradiction. */}
      {caInv?.state === 'ok' && caInvActiveInstalled && caInvOrphans > 0 && (
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
          {t('ingressProxy.caInvOrphanWarn', { count: String(caInvOrphans) })}
        </div>
      )}
      {caInv?.state === 'ok' && caInv.truncated && (
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{t('ingressProxy.caInvTruncated')}</div>
      )}
      {caInv?.state === 'ok' && caInvRows.length === 0 && (
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('ingressProxy.caInvEmpty')}</div>
      )}
      {caInvRows.length > 0 && (
        <ScrollTable columns={caInvColumns} minWidth={640} maxHeight={240}>
          {caInvRows.map(row => (
            <tr key={`${row.store}:${row.location}:${row.thumbprintSha1}`}>
              <td>
                <span
                  className="badge"
                  style={{
                    fontSize: 'var(--text-2xs)',
                    border: '1px solid var(--divider)',
                    background: 'var(--chip-bg)',
                    color: row.isActive ? 'var(--accent-emerald)' : 'var(--accent-amber)',
                  }}
                >
                  {t(row.isActive ? 'ingressProxy.caInvRowActive' : 'ingressProxy.caInvRowOrphan')}
                </span>
              </td>
              <td>
                <div style={{ ...FONT_MONO_COLOR, fontFamily: FONT_MONO }}>{row.commonName}</div>
                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', wordBreak: 'break-all' }}>{row.subject}</div>
              </td>
              <td>
                <div>{caInvStoreLabel(row.store)}</div>
                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', wordBreak: 'break-all' }}>{row.location}</div>
              </td>
              <td>
                <span style={{ fontFamily: FONT_MONO, fontSize: 'var(--text-2xs)' }} title={row.thumbprintSha1}>
                  {row.thumbprintSha1.slice(0, 16)}…
                </span>
              </td>
              <td>
                {row.isActive ? (
                  // The root this gateway signs with is never a cleanup target:
                  // deleting it breaks every client mid-flight.
                  <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('ingressProxy.caInvActiveLocked')}</span>
                ) : row.removeCommand ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                    <button
                      className="btn btn-sm btn-icon"
                      title={row.removeCommand}
                      onClick={() => copyRemoveCommand(row.removeCommand!)}
                    >
                      <Copy size={12} />
                    </button>
                    {row.removeHint && (
                      <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{caInvHintText(row.removeHint)}</span>
                    )}
                  </div>
                ) : (
                  <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                    {caInvHintText(row.removeHint ?? 'unsupported')}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </ScrollTable>
      )}
      {caInvUnreadable.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
          {caInvUnreadable.map(s => (
            <div key={`${s.store}:${s.location}`}>
              <span style={{ fontFamily: FONT_MONO }}>{s.location}</span>
              {' — '}
              {caInvFailText(s.reason ?? 'notReadable')}
              {s.detail ? `: ${s.detail}` : ''}
            </div>
          ))}
        </div>
      )}
    </div>
  );

  // ── CA trust chip (tri-state: `unknown` is NOT a failure) ──
  const caTrustLabel = caTrust?.trusted === true
    ? t('ingressProxy.caTrustTrusted')
    : caTrust?.trusted === false
      ? t('ingressProxy.caTrustNotTrusted')
      : t('ingressProxy.caTrustUnknown');
  const caTrustColor = caTrust?.trusted === true
    ? 'var(--accent-emerald)'
    : caTrust?.trusted === false
      ? '#f87171'
      : 'var(--text-dim)';
  // One row, rendered in the config card AND in the trust step: installing the
  // root is the page's first action and its first support question.
  const caTrustRow = caTrust ? (
    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: 'var(--text-sm)' }}>
      <span
        className="badge"
        style={{ fontSize: 'var(--text-2xs)', border: '1px solid var(--divider)', color: caTrustColor, background: 'var(--chip-bg)' }}
      >
        {caTrustLabel}
      </span>
      <InfoTip text={t('ingressProxy.caTrustHint')} />
      <button className="btn btn-sm" style={{ gap: '6px' }} disabled={caTrustBusy} onClick={() => loadCaTrust(true)}>
        <RefreshCw size={12} style={caTrustBusy ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
        <span>{t('ingressProxy.caTrustRecheck')}</span>
      </button>
      {caTrust?.trusted === false && !wizardOpen && (
        <button
          className="btn btn-sm"
          style={{ gap: '6px' }}
          onClick={() => {
            setStep('1');
            setWizardOpen(true);
          }}
        >
          <BookOpen size={12} />
          <span>{t('ingressProxy.caTrustOpenWizard')}</span>
        </button>
      )}
    </div>
  ) : null;
  /** Card header action opening the installed-root inventory dialog. A normal
   *  `.btn-sm` next to Export CA — the same weight as the other card-level
   *  action, instead of a tiny link dangling after the trust row's recheck. */
  const caInvEntry = (
    <button type="button" className="btn btn-sm" style={{ gap: '6px' }} onClick={openCaInventory}>
      <ScanSearch size={12} />
      <span>{t('ingressProxy.caInvOpen')}</span>
    </button>
  );

  /** A disabled ingress proxy can leave the machine pointed at a dead port
   *  (`on`) or leave a snapshot the OS no longer honours (`stale`). Both are
   *  visible here with a direct clear, so recovery never depends on finding
   *  the wizard sub-route. `proxyEnabled` is the RUNTIME flag, not the form
   *  draft. */
  const sysClearRow = sysStatus && sysStatus.proxyEnabled === false && (sysStatus.state === 'on' || sysStatus.state === 'stale') ? (
    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: 'var(--text-sm)' }}>
      <span className="badge" style={{ fontSize: 'var(--text-2xs)', border: '1px solid var(--divider)', color: 'var(--accent-amber)', background: 'var(--chip-bg)' }}>
        {t('proxyLog.sysClearBarTitle')}
      </span>
      <span style={{ color: 'var(--text-dim)' }}>
        {t(sysStatus.mode === 'tun' ? 'proxyLog.gpModeTunStaleHint' : 'proxyLog.sysClearBarHint')}
      </span>
      <button className="btn btn-sm" style={{ gap: '6px' }} disabled={clearing} onClick={() => void clearOsProxy()}>
        <Eraser size={12} />
        <span>{t('proxyLog.sysClearBarBtn')}</span>
      </button>
    </div>
  ) : null;

  const steps: { id: string; title: string; body: React.ReactNode }[] = [
    {
      id: '1',
      title: t('ingressProxy.step2Title'),
      body: (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div>{t('ingressProxy.helpStep2')}</div>
          {caTrustRow}
          {caPath ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              {/* Trust-route sub-tab: shell (store install) vs code (env vars).
                  Two audiences, two routes — never one linear flow where the
                  code snippet reads as a mandatory step for everyone. */}
              <SegGroup
                size="sm"
                value={trustRoute}
                onChange={v => setTrustRoute(v as 'shell' | 'code')}
                options={[
                  { value: 'shell', label: t('ingressProxy.trustTabShell') },
                  { value: 'code', label: t('ingressProxy.trustTabCode') },
                ]}
              />
              {trustRoute === 'shell' ? (
                <>
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('ingressProxy.sysInstallTitle')}</div>
                  {sysInstallRows.map(row => <TrustCmdRow key={row.os} {...row} />)}
                  <details
                    open={removeOpen}
                    onToggle={e => setRemoveOpen((e.target as HTMLDetailsElement).open)}
                    style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginTop: '4px' }}
                  >
                    <summary style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', listStyle: 'none' }}>
                      <ChevronDown
                        size={12}
                        style={{ flexShrink: 0, transform: removeOpen ? 'none' : 'rotate(-90deg)', transition: 'transform 0.15s' }}
                      />
                      <span>{t('ingressProxy.sysRemoveTitle')}</span>
                    </summary>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', marginTop: '10px' }}>
                      {sysRemoveRows.map(row => <TrustCmdRow key={`remove-${row.os}`} {...row} />)}
                      <div style={{ color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>{t('ingressProxy.sysRemoveNote')}</div>
                    </div>
                  </details>
                </>
              ) : (
                <>
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('ingressProxy.trustTabCodeHint')}</div>
                  <CodePre text={t('ingressProxy.helpStep2Code', { caPath })} />
                </>
              )}
            </div>
          ) : (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('common.loading')}</div>
          )}
          {/* Verification details live in the trust step only: the path is
              already in every command above, the fingerprint matters exactly
              when the user is checking the root they just installed. */}
          {caMeta && (
            <details
              open={caDetailsOpen}
              onToggle={e => setCaDetailsOpen((e.target as HTMLDetailsElement).open)}
              style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}
            >
              <summary style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', listStyle: 'none' }}>
                <ChevronDown
                  size={12}
                  style={{ flexShrink: 0, transform: caDetailsOpen ? 'none' : 'rotate(-90deg)', transition: 'transform 0.15s' }}
                />
                <span>{t('ingressProxy.caCardDetails')}</span>
              </summary>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px' }}>
                  <span style={{ minWidth: '96px' }}>{t('ingressProxy.caCardFingerprint')}</span>
                  <span style={{ fontFamily: FONT_MONO, color: 'var(--text-main)', wordBreak: 'break-all' }}>{caMeta.fingerprintSha256}</span>
                  <button
                    className="btn btn-sm btn-icon"
                    title={t('common.copy')}
                    style={{ flexShrink: 0 }}
                    onClick={() => void copyToClipboard(caMeta.fingerprintSha256).then(ok => { if (ok) toast.success(t('ingressProxy.caCardCopied')); })}
                  >
                    <Copy size={12} />
                  </button>
                </div>
                <div>{t('ingressProxy.caCardValidUntil', { date: new Date(caMeta.notAfter).toLocaleDateString() })}</div>
              </div>
            </details>
          )}
          {/* Installed-root detection lives HERE, next to the fingerprint: the
              moment an operator checks which root is installed is the moment a
              leftover from an older CA is worth seeing. */}
          {caInvPanel}
        </div>
      ),
    },
    {
      id: '2',
      title: t('ingressProxy.step3Title'),
      body: (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {/* Two routes, same shape as the trust step's shell/code split.
              Per-process env vars are the default; taking ownership of the OS
              proxy is the optional machine-wide route for clients that do not
              read those vars. */}
          <SegGroup
            size="sm"
            value={clientRoute}
            onChange={v => setClientRoute(v as 'env' | 'os')}
            options={[
              { value: 'env', label: t('ingressProxy.clientTabEnv') },
              { value: 'os', label: t('ingressProxy.clientTabOs') },
            ]}
          />
          {clientRoute === 'env' ? (
            <>
              <div>{t('ingressProxy.helpStep3')}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxWidth: '720px' }}>
                <Combobox value={envShell} onChange={setEnvShell} options={['PowerShell', 'cmd', 'sh'].map(s => ({ value: s, label: s }))} style={{ width: '160px' }} />
                <CodePre flush text={ENV_SNIPPETS(`http://127.0.0.1:${port}`, `socks5h://127.0.0.1:${socksPort}`, caPath)[envShell]} />
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>{t('ingressProxy.socksEnvNote')}</div>
              </div>
            </>
          ) : (
            <GlobalProxyCard embedded />
          )}
        </div>
      ),
    },
    {
      id: '3',
      title: t('ingressProxy.step4Title'),
      body: (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div>{t('ingressProxy.helpStep4')}</div>
          {caPath ? (
            /* Same OS-tagged row shape as the CA trust step: badge, command
               well with its platform prompt, prose hint. The Windows hint
               keeps the --ssl-no-revoke rationale out of the clipboard. */
            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              {verifyRows(t('ingressProxy.helpStep4Code', { port, caPath })).map(row => (
                <TrustCmdRow key={row.os} {...row} />
              ))}
            </div>
          ) : (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('common.loading')}</div>
          )}
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('ingressProxy.helpNotes')}</div>
        </div>
      ),
    },
  ];
  const stepIndex = Math.max(0, steps.findIndex(s => s.id === step));
  const active = steps[stepIndex];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', height: '100%' }}>
      {/* One full-height card: the header row is a fixed flex-shrink:0 zone
          inside the card frame, only the body below scrolls — the border stays
          a complete rectangle instead of two stacked cards. */}
      <div className="card" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 0 }}>
        <div className="card-header" style={{ flexShrink: 0, padding: '20px 20px 14px', marginBottom: 0, borderBottom: '1px solid var(--divider)', alignItems: 'center', gap: '16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '16px', minWidth: 0, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
              <div className="card-title">
                <ShieldCheck size={18} color="var(--accent)" />
                <span>{t('ingressProxy.title')}</span>
              </div>
              {/* Live runtime status — pinned to the fixed header so it stays in
                  view while the body scrolls instead of floating above card 1. */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                  <span
                    style={{
                      width: '8px',
                      height: '8px',
                      borderRadius: '50%',
                      background: dotColor,
                      boxShadow: dotColor !== 'var(--text-dim)' ? `0 0 8px ${dotColor}` : undefined,
                      flexShrink: 0,
                    }}
                  />
                  <span>{statusText}</span>
                </div>
                {/* The ONE standing hint a port-in-use failure owes: two OCR
                    book-sets on one machine collide exactly here. */}
                {fpStatus?.running === false && fpStatus?.errorCode === 'port_in_use' && (
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                    {t('ingressProxy.failPortInUseHint')}
                  </div>
                )}
              </div>
            </div>
            {/* Secondary actions sit beside the title so Save stays the one
                primary action alone on the right. */}
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexShrink: 0 }}>
              {lifecycleActionable && (
                <button className="btn btn-sm" style={{ gap: '6px' }} onClick={handleApplyNow} disabled={applying}>
                  <RefreshCw size={13} style={applying ? { animation: 'ocr-spin 0.8s linear infinite' } : undefined} />
                  <span>{lifecycleLabel}</span>
                </button>
              )}
              <button className="btn btn-sm" style={{ gap: '6px' }} onClick={() => { setStep('1'); setWizardOpen(true); }}>
                <BookOpen size={13} />
                <span>{t('ingressProxy.helpTitle')}</span>
              </button>
            </div>
          </div>
          <button className="btn btn-primary" style={{ marginLeft: 'auto', flexShrink: 0 }} onClick={handleSave} disabled={saving}>
            <Save size={14} />
            <span>{t('ingressProxy.saveBtn')}</span>
          </button>
        </div>
        <div className="ingress-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '16px 20px 20px' }}>
        <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', marginBottom: '12px', whiteSpace: 'pre-line' }}>
          {t('ingressProxy.hint')}
        </div>

        {/* Machine-level fault (OS proxy left pointing at a dead port) — the
            only thing that stays outside the two-column grid, because recovery
            must be reachable no matter which card the operator is looking at. */}
        {sysClearRow && (
          <div style={{ marginBottom: '12px', padding: '10px 12px', borderRadius: '10px', border: '1px solid var(--card-border)', background: 'var(--well-bg)' }}>
            {sysClearRow}
          </div>
        )}

        <div className="ingress-layout">
          {/* ── Section 1: primary enable switch — the page's main on/off,
              first thing in the left rail (draft flag, applied on Save). ── */}
          <div className="sub-card ingress-area-enable">
            <label className={`toggle-row${fp.enabled ? ' on' : ''}`} style={{ margin: 0 }}>
              <span style={{ display: 'block', minWidth: 0 }}>
                <span style={{ fontSize: 'var(--text-sm)' }}>{t('ingressProxy.enable')}</span>
              </span>
              <Switch
                checked={fp.enabled ?? false}
                onChange={v => setFp({ ...fp, enabled: v })}
              />
            </label>
          </div>

          {/* ── Section 2: listener settings — this card only holds the socket shape ── */}
          <div className="sub-card ingress-area-listener">
            <div style={SEC_TITLE}>{t('ingressProxy.secListener')}</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr)', gap: '12px', alignItems: 'stretch' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                    {t('ingressProxy.port')}
                    <InfoTip text={t('ingressProxy.portHint')} />
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder={String(DEFAULT_INGRESS_PROXY_PORT)}
                    value={fp.port ?? ''}
                    onChange={e => {
                      const digits = e.target.value.replace(/[^0-9]/g, '');
                      setFp({ ...fp, port: digits === '' ? undefined : parseInt(digits, 10) });
                    }}
                    className="input"
                  />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                    {t('ingressProxy.socksPort')}
                    <InfoTip text={`${t('ingressProxy.socksPortHint')} ${t('ingressProxy.socksPortNote')}`} />
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder={String(DEFAULT_INGRESS_PROXY_SOCKS_PORT)}
                    value={fp.socksPort ?? ''}
                    onChange={e => {
                      const digits = e.target.value.replace(/[^0-9]/g, '');
                      setFp({ ...fp, socksPort: digits === '' ? undefined : parseInt(digits, 10) });
                    }}
                    className="input"
                  />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                    {t('ingressProxy.maxConnections')}
                    <InfoTip text={`${t('ingressProxy.maxConnectionsRange')} ${t('ingressProxy.maxConnectionsHint')}`} />
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder={String(DEFAULT_INGRESS_PROXY_MAX_CONNECTIONS)}
                    value={fp.maxConnections ?? ''}
                    onChange={e => {
                      const digits = e.target.value.replace(/[^0-9]/g, '');
                      setFp({ ...fp, maxConnections: digits === '' ? undefined : parseInt(digits, 10) });
                    }}
                    className="input"
                  />
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '12px' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                    {t('ingressProxy.forwardTcp')}
                    <InfoTip text={t('ingressProxy.forwardHint')} />
                  </label>
                  <Combobox
                    value={fp.forward?.tcp ?? 'rules'}
                    onChange={v => setFp({ ...fp, forward: { ...(fp.forward || {}), tcp: v as 'rules' | 'proxy' | 'direct' } })}
                    options={[
                      { value: 'rules', label: t('ingressProxy.forwardTcpRules') },
                      { value: 'proxy', label: t('ingressProxy.forwardTcpProxy') },
                      { value: 'direct', label: t('ingressProxy.forwardTcpDirect') },
                    ]}
                    style={{ width: '100%' }}
                  />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                    {t('ingressProxy.forwardUdp')}
                    <InfoTip text={t('ingressProxy.forwardHint')} />
                  </label>
                  <Combobox
                    value={fp.forward?.udp ?? 'reject'}
                    onChange={v => setFp({ ...fp, forward: { ...(fp.forward || {}), udp: v as 'reject' | 'proxy' | 'direct' } })}
                    options={[
                      { value: 'reject', label: t('ingressProxy.forwardUdpReject') },
                      { value: 'proxy', label: t('ingressProxy.forwardUdpProxy') },
                      { value: 'direct', label: t('ingressProxy.forwardUdpDirect') },
                    ]}
                    style={{ width: '100%' }}
                  />
                </div>
              </div>
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', borderTop: '1px solid var(--divider)', paddingTop: '10px' }}>
                {t('ingressProxy.hostNote')}
              </div>
            </div>
          </div>

          {/* ── Section 2: the rule table (ADR-0018) — ordered, first match wins ── */}
          <div className="sub-card ingress-area-rules">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap', marginBottom: '6px' }}>
              <div style={{ ...SEC_TITLE, marginBottom: 0 }}>{t('ingressProxy.ruleTable')}</div>
              {claimedHosts.length > 0 && (
                <button
                  className="btn btn-sm"
                  style={{ gap: '6px' }}
                  onClick={() => { setClaimPlugin(''); setClaimsOpen(true); }}
                >
                  <ShieldCheck size={13} />
                  <span>{t('ingressProxy.ruleClaimsBtn', { n: String(claimedHosts.length) })}</span>
                </button>
              )}
            </div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginBottom: '12px', lineHeight: 1.5 }}>
              {t('ingressProxy.ruleTableHint')}
            </div>
            {/* Interception posture (ADR-0018 Revision 4). Default `claims`:
                decrypt only what a live gateway plugin claims plus explicit
                intercept rows — everything else stays a blind tunnel. `all` is
                the audit posture and says so in red. */}
            <label className="toggle-row" style={{ alignItems: 'flex-start', marginBottom: '12px' }}>
              <span style={{ display: 'block', minWidth: 0 }}>
                <span style={{ fontSize: 'var(--text-sm)' }}>{t('ingressProxy.interceptAll')}</span>
                <span style={{ display: 'block', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginTop: '4px', lineHeight: 'var(--leading-normal)' }}>
                  {t('ingressProxy.interceptAllHint', { claimed: String(claimedHosts.length) })}
                </span>
              </span>
              <Switch
                checked={fp.intercept === 'all'}
                onChange={v => setFp({ ...fp, intercept: v ? 'all' : 'claims' })}
              />
            </label>
            {fp.intercept === 'all' && (
              <EgressNote tone="warn" text={t('ingressProxy.interceptAllWarning')} />
            )}
            {/* Dormancy is a state, not a finding: one muted line instead of a
                full advisory strip, so the table itself stays the focus. */}
            {fp.enabled !== true && (
              <div style={{ marginBottom: '10px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {t('ingressProxy.ruleDormant')}
              </div>
            )}
            {ruleWarnings.some(w => w.code === 'proxy-rule-without-proxy') && (
              <EgressNote tone="warn" text={t('ingressProxy.ruleProxyOff')} />
            )}
            {ruleWarnings.some(w => w.code === 'claim-proxy-without-proxy') && (
              <EgressNote
                tone="warn"
                text={t('ingressProxy.ruleClaimProxyOff', {
                  host: String(ruleWarnings.find(w => w.code === 'claim-proxy-without-proxy')?.detail ?? ''),
                })}
              />
            )}
            {status?.ingressProxy?.upstreamInsecure === true && (
              <EgressNote tone="warn" text={t('ingressProxy.ruleUpstreamInsecure')} />
            )}
            {ruleWarnings.some(w => w.code === 'no-catch-all') && (
              <EgressNote tone="warn" text={t('ingressProxy.ruleNoCatchAll')} />
            )}
            {/* The tighten action is a one-shot MIGRATION affordance, not a
                standing control: it lives inside the finding it clears and
                disappears with it (the `action` slot of EgressNote). A table
                that is already tight has nothing to tighten, so a permanently
                greyed button would only be noise — re-open the finding (put the
                catch-all back to `intercept`) to see it again. */}
            {ruleWarnings.some(w => w.code === 'catch-all-intercepts') && (
              <EgressNote
                tone="warn"
                text={t('ingressProxy.ruleCatchAllIntercepts')}
                action={
                  /* A sentence-level action, not a control box: anything tall enough
                     to be a button is taller than the note's 16.5px line box, so it
                     punches a gap into exactly one line of the paragraph. See
                     `.btn-note` in styles/index.css. */
                  <button className="btn-note" disabled={tightening} onClick={handleTighten}>
                    {t('ingressProxy.ruleTighten')}
                  </button>
                }
              />
            )}
            {ruleRows.length > 0 && (
              <div className="ingress-rules-grid">
                <span className="ingress-rule-head is-num">#</span>
                <span className="ingress-rule-head is-match ingress-cell-match">{t('ingressProxy.ruleColMatch')}</span>
                <span className="ingress-rule-head is-center is-ingress ingress-cell-ingress">{t('ingressProxy.ruleColIngress')}</span>
                <span className="ingress-rule-head is-center is-egress ingress-cell-egress">{t('ingressProxy.ruleColEgress')}</span>
                <span className="ingress-rule-head is-center is-actions ingress-cell-actions">{t('ingressProxy.ruleColActions')}</span>
                {ruleRows.map((row, idx) => {
                  const rowWarnings = ruleWarnings.filter(w => w.ruleIndex === idx);
                  return (
                    <React.Fragment key={idx}>
                      <span className="ingress-rule-num">#{idx + 1}</span>
                      <input
                        type="text"
                        placeholder={t('ingressProxy.pattern')}
                        value={row.match}
                        onChange={e => {
                          const next = [...ruleRows];
                          next[idx] = { ...next[idx], match: e.target.value };
                          setRuleRows(next);
                        }}
                        className="input ingress-cell-match"
                        style={rowWarnings.some(w => w.code === 'invalid-rule') ? { borderColor: '#f87171' } : undefined}
                      />
                      <div className="ingress-cell-ingress">
                        <Combobox
                          value={row.ingress}
                          hideMetaInTrigger
                          hoverMetaOnly
                          onChange={v => {
                            const next = [...ruleRows];
                            // A reject row never sends bytes anywhere, so its
                            // egress is pinned to direct (the picker greys out).
                            next[idx] = { ...next[idx], ingress: v as RuleIngress, egress: v === 'reject' ? 'direct' : next[idx].egress };
                            setRuleRows(next);
                          }}
                          options={ingressOptions}
                        />
                      </div>
                      <div className="ingress-cell-egress">
                        <Combobox
                          value={row.egress}
                          hideMetaInTrigger
                          hoverMetaOnly
                          disabled={row.ingress === 'reject'}
                          onChange={v => {
                            const next = [...ruleRows];
                            next[idx] = { ...next[idx], egress: v as RuleEgress };
                            setRuleRows(next);
                          }}
                          options={egressOptions}
                        />
                      </div>
                      <div className="ingress-cell-actions">
                        <button
                          className="btn btn-sm"
                          style={{ padding: '4px 6px' }}
                          title={t('ingressProxy.ruleMoveUp')}
                          disabled={idx === 0}
                          onClick={() => setRuleRows(moveRule(ruleRows, idx, -1))}
                        >
                          <ArrowUp size={14} />
                        </button>
                        <button
                          className="btn btn-sm"
                          style={{ padding: '4px 6px' }}
                          title={t('ingressProxy.ruleMoveDown')}
                          disabled={idx === ruleRows.length - 1}
                          onClick={() => setRuleRows(moveRule(ruleRows, idx, 1))}
                        >
                          <ArrowDown size={14} />
                        </button>
                        <button
                          className="btn btn-danger btn-sm"
                          style={{ padding: '4px 8px' }}
                          onClick={() => setRuleRows(ruleRows.filter((_, i) => i !== idx))}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                      {rowWarnings.map((w, wi) => {
                        const text = rowWarningText(w.code);
                        if (!text) return null;
                        return (
                          <div
                            key={wi}
                            style={{ gridColumn: '1 / -1', marginTop: '-4px', marginLeft: '24px', fontSize: 'var(--text-xs)', color: '#f87171', lineHeight: 1.5 }}
                          >
                            {text}
                          </div>
                        );
                      })}
                    </React.Fragment>
                  );
                })}
              </div>
            )}
            <button
              className="btn btn-sm"
              style={{ alignSelf: 'flex-start', gap: '6px', marginTop: ruleRows.length > 0 ? '10px' : 0 }}
              onClick={() => setRuleRows(insertRule(ruleRows, (c) => ({ match: '', ingress: 'intercept', egress: c?.egress ?? 'auto' })))}
            >
              <Plus size={14} />
              <span>{t('ingressProxy.ruleAdd')}</span>
            </button>
            {/* Probe — an ordered table is only readable if you can ask it a
                question, and the answer must come from the SAME resolver the
                proxy routes call (the backend), never a local re-implementation. */}
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginTop: '14px', paddingTop: '12px', borderTop: '1px solid var(--divider)', flexWrap: 'wrap' }}>
              <input
                type="text"
                placeholder={t('ingressProxy.ruleProbe')}
                /* Placeholder doubles as the hint, so mirror it as the
                   accessible name — a placeholder stops being announced once
                   the operator types, and that is exactly when the field's
                   meaning matters most. */
                aria-label={t('ingressProxy.ruleProbe')}
                value={probeHost}
                onChange={e => setProbeHost(e.target.value)}
                className="input"
                style={{ maxWidth: '260px' }}
              />
              {probeDecision && (
                <span style={{ ...FONT_MONO_COLOR, fontSize: 'var(--text-xs)', color: probeDecision.action === 'reject' ? '#f87171' : 'var(--text-muted)' }}>
                  {probeDecision.reason === 'rule'
                    ? t('ingressProxy.ruleProbeRule', {
                        action: exitLabel(probeDecision.action),
                        mode: ingressLabel(probeDecision.tunnel),
                        index: String((probeDecision.ruleIndex ?? 0) + 1),
                        match: probeDecision.match ?? '',
                      })
                    : probeDecision.reason === 'claim'
                      ? t('ingressProxy.ruleProbeClaim', {
                          action: exitLabel(probeDecision.action),
                          mode: ingressLabel(probeDecision.tunnel),
                        })
                      : t(
                          probeDecision.reason === 'loopback' ? 'ingressProxy.ruleProbeLoopback' : 'ingressProxy.ruleProbeFallback',
                          { action: exitLabel(probeDecision.action), mode: ingressLabel(probeDecision.tunnel) },
                        )}
                </span>
              )}
            </div>
          </div>

          {/* ── Section 3: traffic log switches (hot-apply on save). The ROWS the
              log records are observed on the sibling Traffic Log page, so the
              header carries the way there — the switches alone would leave the
              operator looking for the table they just configured. ── */}
          <details
            className="sub-card ingress-area-log"
            open={fold.log}
            onToggle={e => setFold(f => ({ ...f, log: (e.target as HTMLDetailsElement).open }))}
          >
            <summary style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <ChevronDown
                size={14}
                color="var(--text-dim)"
                style={{ flexShrink: 0, transform: fold.log ? 'none' : 'rotate(-90deg)', transition: 'transform 0.15s' }}
              />
              <span style={{ ...SEC_TITLE, marginBottom: 0 }}>{t('ingressProxy.secLog')}</span>
              <Link
                to="/proxy/ingress-log"
                className="btn btn-sm"
                style={{ marginLeft: 'auto', flexShrink: 0 }}
                onClick={e => e.stopPropagation()}
              >
                {t('proxyLog.openLog')}
              </Link>
            </summary>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '12px' }}>
              <label className="toggle-row">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-sm)' }}>
                  {t('proxyLog.switch')}
                  <InfoTip text={t('proxyLog.switchHint')} />
                </span>
                <Switch checked={fp.accessLog?.enabled ?? true} onChange={v => setFp({ ...fp, accessLog: { ...(fp.accessLog || {}), enabled: v } })} />
              </label>
              <label className="toggle-row">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-sm)' }}>
                  {t('proxyLog.persistSwitch')}
                  <InfoTip text={t('proxyLog.persistHint')} />
                </span>
                <Switch checked={fp.accessLog?.persist ?? true} onChange={v => setFp({ ...fp, accessLog: { ...(fp.accessLog || {}), persist: v } })} />
              </label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '0 2px' }}>
                <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', flexShrink: 0 }}>{t('proxyLog.persistDays')}</span>
                <input
                  type="number"
                  min={PROXY_ACCESS_LOG_PERSIST_DAYS_MIN}
                  max={PROXY_ACCESS_LOG_PERSIST_DAYS_MAX}
                  className="input"
                  style={{ width: '90px', fontSize: 'var(--text-sm)' }}
                  value={fp.accessLog?.persistDays ?? DEFAULT_PROXY_ACCESS_LOG_PERSIST_DAYS}
                  onChange={e => {
                    const n = Math.min(PROXY_ACCESS_LOG_PERSIST_DAYS_MAX, Math.max(PROXY_ACCESS_LOG_PERSIST_DAYS_MIN, Math.floor(Number(e.target.value) || DEFAULT_PROXY_ACCESS_LOG_PERSIST_DAYS)));
                    setFp({ ...fp, accessLog: { ...(fp.accessLog || {}), persistDays: n } });
                  }}
                />
              </div>
            </div>
          </details>

          {/* ── Section 4: CA trust — the trust badge, recheck and the pointer
              to the wizard, grouped as its own rail card instead of floating
              between the cards. ── */}
          <div className="sub-card ingress-area-ca">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', marginBottom: '12px', flexWrap: 'wrap' }}>
              <div style={{ ...SEC_TITLE, marginBottom: 0 }}>{t('ingressProxy.step2Title')}</div>
              {/* Card-level actions share the header: export and inspect sit on
                  one line instead of the inventory getting a row of its own. */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                {caInvEntry}
                <a className="btn btn-sm" href="/api/admin/proxy/ingress/ca" download>
                  {t('ingressProxy.caBtn')}
                </a>
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {caTrustRow}
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                {t('ingressProxy.caHint')}
              </div>
            </div>
          </div>
        </div>
        </div>
      </div>

      {/* Setup wizard DIALOG — the same walkthrough the old second tab showed,
          now a modal over the config page. The header action carries Export CA
          (step 1 tells the operator to click it) and the footer pins prev/next
          while only the step body scrolls. */}
      {wizardOpen && (
        <Dialog
          title={t('ingressProxy.helpTitle')}
          onClose={() => setWizardOpen(false)}
          closeLabel={t('common.close')}
          width={780}
          headerActions={
            <a className="btn btn-sm" href="/api/admin/proxy/ingress/ca" download>
              {t('ingressProxy.caBtn')}
            </a>
          }
          footerLeft={(fp.enabled ?? false) ? (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '12px' }}>
              <button
                className="btn btn-sm"
                disabled={stepIndex <= 0}
                onClick={() => setStep(steps[Math.max(0, stepIndex - 1)].id)}
                style={{ gap: '6px' }}
              >
                <ChevronLeft size={13} />
                <span>{t('ingressProxy.wizardPrev')}</span>
              </button>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {stepIndex + 1} / {steps.length}
              </span>
            </span>
          ) : undefined}
          footerRight={(fp.enabled ?? false) ? (
            <button
              className="btn btn-primary btn-sm"
              disabled={stepIndex >= steps.length - 1}
              onClick={() => setStep(steps[Math.min(steps.length - 1, stepIndex + 1)].id)}
              style={{ gap: '6px' }}
            >
              <span>{t('ingressProxy.wizardNext')}</span>
              <ChevronRight size={13} />
            </button>
          ) : undefined}
        >
        {!(fp.enabled ?? false) ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', lineHeight: 'var(--leading-relaxed)', maxWidth: '640px' }}>
              {t('ingressProxy.wizardDisabledHint')}
            </div>
            {/* The wizard has no steps to show, but the OS-proxy snapshot may
                still outlive a disabled or crashed ingress proxy. Only draw the
                status/restore panel when OCR actually owns (or owned) the OS
                proxy — a fresh install should not see an empty global-proxy
                card. The pointer switch lives on the Global Proxy page. */}
            {(sysStatus?.state === 'on' || sysStatus?.state === 'stale') && <GlobalProxyCard embedded />}
          </div>
        ) : (
          <>
          {/* Horizontal clickable stepper */}
          <div style={{ display: 'flex', alignItems: 'center', marginBottom: '8px', overflowX: 'auto', paddingBottom: '4px' }}>
          {steps.map((s, i) => {
            const isActive = s.id === active.id;
            return (
              <React.Fragment key={s.id}>
                {i > 0 && <div style={{ width: '56px', height: '1px', background: 'var(--card-border)', flexShrink: 0 }} />}
                <button
                  onClick={() => setStep(s.id)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '6px 12px 6px 6px',
                    borderRadius: '999px',
                    cursor: 'pointer',
                    background: isActive ? 'var(--chip-bg)' : 'transparent',
                    border: isActive ? '1px solid var(--card-border)' : '1px solid transparent',
                    color: isActive ? 'var(--text-main)' : 'var(--text-muted)',
                    fontSize: 'var(--text-sm)',
                    fontWeight: isActive ? 'var(--font-semibold)' : 'var(--font-medium)',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  <span style={stepCircle(isActive)}>{s.id}</span>
                  <span>{s.title}</span>
                </button>
              </React.Fragment>
            );
          })}
        </div>

        {/* Step content panel */}
        <div style={{ minHeight: '140px', fontSize: 'var(--text-sm)', color: 'var(--text-muted)', lineHeight: 'var(--leading-relaxed)', maxWidth: '760px' }}>
          {active.body}
        </div>
          </>
        )}
        </Dialog>
      )}
      {/* Installed-root inventory dialog — opened from the CA trust card. Same
          panel the wizard's trust step renders inline (one component, no
          second table); the Dialog is what keeps the 5-column table out of the
          rail card. */}
      {caInvOpen && (
        <Dialog
          title={t('ingressProxy.caInvDialogTitle')}
          onClose={() => setCaInvOpen(false)}
          closeLabel={t('common.close')}
          width={780}
        >
          {caInvPanel}
        </Dialog>
      )}
      {/* Hosts declared by live gateway plugins, attributed per plugin. A table
          (not an inline sentence) because the operator's real question is which
          plugin declares THIS host and what the resolver actually does with
          it. */}
      {claimsOpen && (
        <Dialog
          title={t('ingressProxy.ruleClaimsTitle')}
          subtitle={t('ingressProxy.ruleClaimsHint')}
          onClose={() => setClaimsOpen(false)}
          closeLabel={t('common.close')}
          width={780}
        >
          {/* View controls, not config ones: on a long claim set "which plugin
              drags THIS host in" is usually asked about one plugin at a time,
              and the fold button sweeps the bands that are on screen. */}
          {claimSources.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {claimSources.length > 1 && (
                <>
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                    {t('ingressProxy.ruleClaimsColPlugin')}
                  </span>
                  <Combobox
                    value={activeClaimPlugin}
                    onChange={selectClaimPlugin}
                    options={claimPluginOptions}
                    placeholder={t('ingressProxy.ruleClaimsFilterAll')}
                    // Five plugins today, but the operator types a name to jump to it;
                    // the shared threshold (options > 8) would hide the search box.
                    forceFilter
                    clearable
                    // The rows already carry everything inline (id + mark + host
                    // count); a hover bubble restating the row is noise.
                    hideTips
                    style={{ width: '240px' }}
                  />
                </>
              )}
              <button
                type="button"
                className="btn btn-sm"
                style={{ marginLeft: 'auto', flexShrink: 0 }}
                onClick={toggleAllClaimGroups}
              >
                {claimAnyCollapsed
                  ? t('ingressProxy.ruleClaimsUnfoldAll')
                  : t('ingressProxy.ruleClaimsFoldAll')}
              </button>
            </div>
          )}
          {/* The horizontal floor keeps the auto host track from crushing a domain on a
              narrow window; below it the body scrolls sideways instead. */}
          <ScrollTable columns={claimColumns} maxHeight={420} minWidth={640} empty={t('ingressProxy.ruleClaimsEmpty')}>
            {/* One collapsible band per plugin, then that plugin's host rows.
                The band's label cell spans the leading columns and the picker
                sits in the egress column's own track; its cell count stays
                below the column count, so ScrollTable's column measurement
                skips it and reads the tracks off the first host row below.
                Each band folds only its own rows — a plugin folded stays folded. */}
            {visibleClaimSources.map(src => {
              const notAttached = claimNotAttached(src);
              const collapsed = collapsedClaims[src.pluginId] === true;
              return (
                <React.Fragment key={src.pluginId}>
                  <tr
                    style={{
                      cursor: 'pointer',
                      // A whisper of the accent, NOT `--accent-bg` (11%): five
                      // bands stacked in one column read as stripes at that
                      // strength. 5% keeps the band identifiable without
                      // painting the whole dialog teal.
                      background: 'color-mix(in srgb, var(--accent) 5%, transparent)',
                    }}
                    tabIndex={0}
                    aria-label={src.pluginId}
                    onClick={() => toggleClaimGroup(src.pluginId)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        toggleClaimGroup(src.pluginId);
                      }
                    }}
                  >
                    <td colSpan={claimColumns.length - 1} style={{ padding: '6px 10px', borderTop: '1px solid var(--divider)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                        <ChevronDown
                          size={13}
                          style={{
                            flexShrink: 0,
                            color: 'var(--text-dim)',
                            transform: collapsed ? 'rotate(-90deg)' : undefined,
                            transition: 'transform 0.15s ease',
                          }}
                        />
                        {claimPluginMark(src.pluginId, 18)}
                        <span style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)', overflowWrap: 'anywhere' }}>
                          {src.pluginId}
                        </span>
                        <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                          {t('ingressProxy.ruleClaimsGroupHosts', { n: String(src.hosts.length) })}
                        </span>
                      </div>
                    </td>
                    {/* The picker sits in the egress column's OWN track (not pushed
                        to the row's far edge), so it lines up with the header and
                        the resolved cells below it. */}
                    <td style={{ padding: '6px 4px', borderTop: '1px solid var(--divider)', verticalAlign: 'middle' }}>
                      {src.operatorEgress !== undefined && (
                        /* Per-plugin override right where its hosts are listed
                           (ADR-0018 Revision 8) — the SAME plugin-level `egress`
                           field the settings drawer edits. A ghost value picker,
                           not a standing 3-segment switch: every expanded band
                           shows only its current choice, and the three options
                           open on demand, so a stack of bands stays quiet. The
                           wrapper stops click/keydown bubbling so changing it
                           never folds the band. */
                        <span
                          onClick={e => e.stopPropagation()}
                          onKeyDown={e => e.stopPropagation()}
                        >
                          <Combobox
                            variant="ghost"
                            value={src.operatorEgress}
                            onChange={v => void handleClaimEgressChange(src.pluginId, v)}
                            disabled={claimEgressSaving !== null}
                            options={[
                              {
                                value: 'inherit',
                                label: t('ingressProxy.ruleClaimsEgressInherit'),
                                tip: src.operatorEgress === 'inherit' ? t('ingressProxy.ruleClaimsEgressControlTip') : undefined,
                              },
                              {
                                value: 'direct',
                                label: t('ingressProxy.exitDirect'),
                                tip: src.operatorEgress === 'direct' ? t('ingressProxy.ruleClaimsEgressControlTip') : undefined,
                              },
                              {
                                value: 'proxy',
                                label: t('ingressProxy.exitProxy'),
                                tip: src.operatorEgress === 'proxy' ? t('ingressProxy.ruleClaimsEgressControlTip') : undefined,
                              },
                            ]}
                            style={{ width: 'auto', maxWidth: '100%', padding: '2px 4px', fontSize: 'var(--text-xs)' }}
                          />
                        </span>
                      )}
                    </td>
                  </tr>
                  {!collapsed && src.hosts.map((host, i) => {
                    const o = src.outcomes.find(x => x.host === host);
                    return (
                      <tr key={`${src.pluginId}:${host}`}>
                        <td style={{ padding: '8px 10px', fontFamily: FONT_MONO, fontSize: 'var(--text-sm)', ...CLAIM_CELL_WRAP }}>
                          {/* Per-group row number (`#1` restarts at every band):
                              a host row carries no identity of its own, and the
                              band's count is easier to reason about when each
                              row is addressable within its group. */}
                          <span style={{ color: 'var(--text-dim)', marginRight: 6 }}>#{i + 1}</span>
                          {/* A break opportunity AFTER each dot: a wrap lands on a label boundary
                              (`generativelanguage.` / `googleapis.com`) instead of the arbitrary
                              point `overflow-wrap: anywhere` would otherwise pick. */}
                          {host.split('.').map((part, j, parts) => (
                            <React.Fragment key={j}>
                              {part}
                              {j < parts.length - 1 ? <>.<wbr /></> : null}
                            </React.Fragment>
                          ))}
                        </td>
                        <td style={{ padding: '8px 10px', fontSize: 'var(--text-sm)', ...CLAIM_CELL_WRAP }}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            {claimPluginMark(src.pluginId, 18)}
                            <span style={{ color: 'var(--text-dim)', minWidth: 0 }}>{src.pluginId}</span>
                          </span>
                        </td>
                        <td style={{ padding: '8px 10px', fontSize: 'var(--text-sm)' }}>
                          {o ? (
                            /* Two ways a claimed host resolves to passthrough, and
                               they are NOT the same fact:
                               - `reason: 'rule'` — a rule row blinds the gateway
                                 that claims it (alert colour: the operator's row
                                 is fighting the plugin);
                               - `reason: 'claim'` — the plugin ITSELF declared it
                                 has nothing to read on this host under its live
                                 config (no model mapping / its intercept switch is
                                 off), so the core blind-tunnels instead of
                                 decrypting bytes nobody consumes (neutral: normal
                                 state, not a misconfiguration). */
                            <span
                              style={o.tunnel
                                ? (o.reason === 'rule' ? { color: '#f87171' } : { color: 'var(--text-dim)' })
                                : undefined}
                              data-tip={o.tunnel
                                ? (o.reason === 'rule'
                                  ? t('ingressProxy.ruleClaimsEgressBlinded')
                                  : o.reason === 'claim'
                                    ? t('ingressProxy.ruleClaimsPluginPassthroughTip')
                                    : undefined)
                                : undefined}
                            >
                              {claimIngressLabel(o)}
                            </span>
                          ) : '—'}
                          {/* Client-side note, not a second ingress state: an
                              unhooked client sends nothing here unless Global Proxy
                              is on, but the resolved answer above stays the proxy's
                              own fact. The amber InfoTip icon replaces the inline
                              sentence — the explanation lives in its bubble. */}
                          {notAttached && (
                            <span style={{ marginLeft: '6px', display: 'inline-flex', verticalAlign: 'middle' }}>
                              <InfoTip variant="warning" text={claimNotAttachedTip(src)} />
                            </span>
                          )}
                        </td>
                        <td style={{ padding: '8px 10px', fontSize: 'var(--text-sm)' }}>
                          {o ? (
                            <span data-tip={claimEgressSource(o)}>{exitLabel(o.action)}</span>
                          ) : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </React.Fragment>
              );
            })}
          </ScrollTable>
          {/* The egress switch lives on each plugin band, never in a rule row:
              a claimed host's exit belongs to the claim (ADR-0018 Revision 5),
              and the band's switch writes the SAME plugin-level `egress` field
              the settings drawer edits (Revision 8). Host rows stay read-only —
              they are the resolved answer, not a second config plane. */}
          {claimSources.length > 0 && (
            <div style={{ marginTop: '12px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 1.5 }}>
              {t('ingressProxy.ruleClaimsEgressDrawerHint')}
            </div>
          )}
        </Dialog>
      )}
    </div>
  );
};