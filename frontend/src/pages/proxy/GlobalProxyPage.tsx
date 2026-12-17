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
import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { MonitorCog, Network, Undo2, ArrowRight, Link2, Copy, AlertTriangle } from 'lucide-react';
import { api, type GlobalProxyMode, type GlobalProxyStatus } from '../../lib/api';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../../components/ToastProvider';
import { Dialog } from '../../components/Dialog';
import { copyToClipboard } from '../../lib/clipboard';
import { FONT_MONO } from '../../lib/fonts';

const STATE_KEYS: Record<GlobalProxyStatus['state'], string> = {
  on: 'proxyLog.sysStateOn',
  off: 'proxyLog.sysStateOff',
  external: 'proxyLog.sysStateExternal',
  stale: 'proxyLog.sysStateStale',
  unsupported: 'proxyLog.sysStateUnsupported',
};

const MODE_CARD_DESC: React.CSSProperties = {
  fontSize: 'var(--text-xs)',
  color: 'var(--text-dim)',
  lineHeight: 'var(--leading-normal)',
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
    {tone === 'warning' && <AlertTriangle size={11} aria-hidden />}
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

export const GlobalProxyPage: React.FC = () => {
  const { t } = useI18n();
  const toast = useToast();
  const [gp, setGp] = useState<GlobalProxyStatus | null>(null);
  const [selectedMode, setSelectedMode] = useState<GlobalProxyMode | null>(null);
  const [busy, setBusy] = useState<'apply' | 'restore' | null>(null);
  const [pacOpen, setPacOpen] = useState(false);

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

  const pacUrl = gp?.pacUrl ?? '';
  const copyPac = async () => {
    if (!pacUrl) return;
    if (await copyToClipboard(pacUrl)) toast.success(t('common.copied'));
    else toast.error(t('common.failed'));
  };

  /**
   * Why Global Proxy cannot activate right now. `enabled && !running` is a
   * PENDING RESTART (the listener only starts with the next boot), never
   * "enable the ingress proxy first" — the switch is already on. A boot-time
   * start failure surfaces its concrete error instead of a misleading restart hint.
   */
  const ingressGateHint = (): string => {
    if (gp?.ingress?.enabled !== true) return t('proxyLog.sysForwardOff');
    if (gp.ingress.error) return t('ingressProxy.statusError', { error: gp.ingress.error });
    return t('proxyLog.sysForwardRestartPending');
  };

  const apply = async (mode: GlobalProxyMode) => {
    setBusy('apply');
    try {
      const next = await api.enableGlobalProxy(mode);
      setGp(next);
      setSelectedMode(next.mode);
    } catch (err: any) {
      const code = err?.message;
      const errorKeys: Record<string, string> = {
        'platform-unsupported': 'proxyLog.gpModeTunReasonPlatform',
        'binary-missing': 'proxyLog.gpModeTunReasonBinary',
        'privilege-required': 'proxyLog.gpModeTunReasonPrivilege',
        'driver-missing': 'proxyLog.gpModeTunReasonDriver',
        'system-proxy-restore-failed': 'proxyLog.gpModeTunErrRestore',
        'port-alloc-failed': 'proxyLog.gpModeTunErrPort',
        'tun-start-failed': 'proxyLog.gpModeTunErrStart',
        'core-start-failed': 'proxyLog.gpModeTunErrCore',
        'adopted-core': 'proxyLog.gpModeTunErrCore',
      };
      // `ingress-not-running` has two different truths: the switch is simply
      // off, or it IS on but the listener only starts with the next boot.
      const msg = code === 'ingress-not-running'
        ? ingressGateHint()
        : errorKeys[code] ? t(errorKeys[code]) : code || String(err);
      const action = mode === 'tun' ? t('proxyLog.gpModeTunEnableBtn') : t('proxyLog.sysEnableBtn');
      toast.error(action + ': ' + msg);
    } finally {
      setBusy(null);
    }
  };

  const restore = async () => {
    setBusy('restore');
    try {
      setGp(await api.disableGlobalProxy());
      setSelectedMode(null);
    } catch (err: any) {
      toast.error(t('proxyLog.sysRestoreBtn') + ': ' + (err?.message || err));
    } finally {
      setBusy(null);
    }
  };

  if (!gp) return <div style={{ color: 'var(--text-dim)' }}>{t('common.loading')}</div>;

  const activeMode: GlobalProxyMode = gp.mode === 'tun' ? 'tun' : 'system-proxy';
  const effectiveMode: GlobalProxyMode = selectedMode ?? activeMode;
  const systemActive = activeMode === 'system-proxy' && gp.state === 'on';
  const systemStale = activeMode === 'system-proxy' && gp.state === 'stale';
  const systemExternal = activeMode === 'system-proxy' && gp.state === 'external';
  const ownsSystemSnapshot = activeMode === 'system-proxy' && (gp.state === 'on' || gp.state === 'stale');
  const systemBadgeTone: PillTone = !gp.supported ? 'muted' : systemActive ? 'success' : systemStale || systemExternal ? 'warning' : 'muted';
  const systemBadgeLabel = !gp.supported
    ? t('proxyLog.sysStateUnsupported')
    : systemActive
      ? t('proxyLog.sysActiveBtn')
      : systemStale
        ? t('proxyLog.sysStateStale')
        : systemExternal
          ? t('proxyLog.sysStateExternal')
          : t('proxyLog.sysStateOff');
  const tunActive = gp.mode === 'tun' && gp.state === 'on' && gp.tun?.active !== false;
  const tunConfigured = gp.tun?.configured ?? gp.mode === 'tun';
  const tunStale = gp.mode === 'tun' && tunConfigured && !tunActive;
  const tunAvailable = gp.tun ? gp.tun.available : gp.availableModes ? gp.availableModes.includes('tun') : tunActive;
  const tunBadgeTone: PillTone = tunActive ? 'success' : tunStale || !tunAvailable ? 'warning' : 'muted';
  const tunBadgeLabel = tunActive
    ? t('proxyLog.sysActiveBtn')
    : tunStale
      ? t('proxyLog.gpModeTunStaleBadge')
      : !tunAvailable
        ? t('proxyLog.gpModeUnavailableBadge')
        : t('proxyLog.sysStateOff');
  const ownsTun = gp.mode === 'tun' && (tunActive || tunStale);
  const ownsCapture = ownsSystemSnapshot || ownsTun;
  const headerStateLabel = gp.mode === 'tun' && gp.state === 'stale'
    ? t('proxyLog.gpModeTunStaleBadge')
    : t(STATE_KEYS[gp.state]);
  const headerTone: PillTone = gp.state === 'on' ? 'success' : gp.state === 'stale' || gp.state === 'external' ? 'warning' : 'muted';
  const tunReasonKeys: Record<string, string> = {
    'platform-unsupported': 'proxyLog.gpModeTunReasonPlatform',
    'binary-missing': 'proxyLog.gpModeTunReasonBinary',
    'privilege-required': 'proxyLog.gpModeTunReasonPrivilege',
    'driver-missing': 'proxyLog.gpModeTunReasonDriver',
  };
  const tunReason = gp.tun?.reason
    ? t(tunReasonKeys[gp.tun.reason] ?? 'proxyLog.gpModeTunUnavailable')
    : t('proxyLog.gpModeTunUnavailable');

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
        <div className="card-header">
          <div className="card-title">
            <MonitorCog size={18} color="var(--accent)" />
            <span>{t('nav.globalProxy')}</span>
            <StatusPill tone={headerTone} label={headerStateLabel} />
          </div>
          {ownsCapture && (
            // The header restore is the ONLY exit action once Global Proxy is
            // active (the mode buttons turn into disabled "Active" badges), so
            // it is never a quiet ghost button. Rose (btn-danger) matches this
            // console's teardown/restore convention and reads as an action,
            // unlike accent primary which means confirm/enable.
            <button
              className="btn btn-sm btn-danger"
              disabled={busy !== null}
              onClick={() => void restore()}
            >
              <Undo2 size={12} />
              <span>{t('proxyLog.sysRestoreBtn')}</span>
            </button>
          )}
        </div>

        <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', whiteSpace: 'pre-wrap' }}>
          {t('proxyLog.sysPageIntro')}
        </div>

        <div>
          <div style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-bold)', color: 'var(--text-dim)', marginBottom: '8px' }}>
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
                <MonitorCog size={16} color={effectiveMode === 'system-proxy' ? 'var(--accent)' : 'var(--text-dim)'} />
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
                <Network size={16} color={effectiveMode === 'tun' ? 'var(--accent)' : 'var(--text-dim)'} />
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
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <Link to="/proxy/ingress" className="link-quiet">
                  <span>{t('nav.proxyAccess')}</span>
                  <ArrowRight size={12} />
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
                  <MonitorCog size={12} />
                  <span>{systemActive ? t('proxyLog.sysActiveBtn') : t('proxyLog.sysEnableBtn')}</span>
                </button>
              </div>
            </div>

            {!gp.supported ? (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxyLog.sysUnsupportedNote')}</div>
            ) : (
              <>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>{t('proxyLog.sysHint')}</div>
                {!gateOk && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{gateHint}</div>}
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                  <span style={{ fontFamily: FONT_MONO, wordBreak: 'break-all' }}>127.0.0.1:{port}</span>
                </div>
                {gp.currentServer && <MetaRow label={t('proxyLog.sysCurrentLabel')}>{gp.currentServer}</MetaRow>}
                {gp.override && <MetaRow label={t('proxyLog.sysOverrideLabel')}>{gp.override}</MetaRow>}
                {systemStale && (
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{t('proxyLog.sysStaleHint')}</div>
                )}
                {ownsSystemSnapshot && gp.ingress?.enabled === false && (
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{t('proxyLog.sysRestoreBarHint')}</div>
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
                  : tunStale
                    ? <StatusPill tone="warning" label={t('proxyLog.gpModeTunStaleBadge')} />
                    : !tunAvailable && <StatusPill tone="warning" label={t('proxyLog.gpModeUnavailableBadge')} />}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <Link to="/proxy/ingress" className="link-quiet">
                  <span>{t('nav.proxyAccess')}</span>
                  <ArrowRight size={12} />
                </Link>
                <button
                  className="btn btn-sm btn-primary"
                  disabled={busy !== null || tunActive}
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
                  <Network size={12} />
                  <span>{tunActive ? t('proxyLog.sysActiveBtn') : t('proxyLog.gpModeTunEnableBtn')}</span>
                </button>
              </div>
            </div>

            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>{t('proxyLog.gpModeTunDesc')}</div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>{t('proxyLog.gpModeTunReq')}</div>
            {tunStale && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{t('proxyLog.gpModeTunStaleHint')}</div>
            )}
            {!tunAvailable && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
                  <AlertTriangle size={13} aria-hidden style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{tunReason}</span>
                </div>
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
            {(tunActive || tunStale) && (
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
          </div>
        )}

        {/* PAC: clients that only accept an auto-config URL (browsers, OS
            network preferences) get the ingress port and the direct-bypass
            list from one URL the gateway serves itself. */}
        <div className="sub-card" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)' }}>
              <Link2 size={14} />
              <span>{t('proxy.clientAccess')}</span>
            </div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginTop: '4px' }}>{t('proxy.pacSummary')}</div>
          </div>
          <button className="btn btn-sm" disabled={!pacUrl} onClick={() => setPacOpen(true)}>
            <span>{t('proxy.pacOpen')}</span>
          </button>
        </div>
        {pacOpen && pacUrl && (
          <Dialog
            title={t('proxy.pacLabel')}
            subtitle={<span>{t('proxy.pacHint')}</span>}
            onClose={() => setPacOpen(false)}
            closeLabel={t('common.close')}
            width={560}
            footerRight={
              <button className="btn btn-primary" onClick={() => void copyPac()}>
                <Copy size={13} />
                <span>{t('common.copy')}</span>
              </button>
            }
          >
            <input className="input" readOnly value={pacUrl} style={{ fontFamily: 'var(--font-mono)' }} onFocus={e => e.currentTarget.select()} />
          </Dialog>
        )}
      </div>
    </div>
  );
};
