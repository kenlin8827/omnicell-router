import React, { useState } from 'react';
import { AlertTriangle, ArrowUpRight, Check, CircleX, Globe, Inbox, Loader2, Route, Search, ShieldCheck, Target, type LucideIcon } from 'lucide-react';
import { Dialog } from '../../components/Dialog';
import { useI18n } from '../../i18n/I18nContext';
import {
  api,
  type ClaimEgressSource,
  type HostDecision,
  type PathProbeDns,
  type PathProbeEgress,
  type PathProbeEntry,
  type ProxyPathProbeResult,
} from '../../lib/api';
import { FONT_MONO } from '../../lib/fonts';
import { DEFAULT_MIHOMO_TEST_URL } from '../../lib/defaults';
import { ICON_SIZE } from '../../lib/icon-size';

const SPIN: React.CSSProperties = { animation: 'ocr-spin 0.8s linear infinite' };

const TIMELINE: React.CSSProperties = {
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  gap: '18px',
  paddingLeft: '30px',
};

const TIMELINE_SPINE: React.CSSProperties = {
  position: 'absolute',
  left: 8,
  top: 9,
  bottom: 9,
  width: 2,
  background: 'var(--divider)',
  borderRadius: 1,
};

const STEP_TITLE: React.CSSProperties = {
  fontSize: 'var(--text-sm)',
  fontWeight: 'var(--font-semibold)',
  lineHeight: 'var(--leading-18)',
  color: 'var(--text-dim)',
};

type StepTone = 'default' | 'ok' | 'warn' | 'error';

const STEP_TONES: Record<StepTone, { color: string; halo?: string }> = {
  default: { color: 'var(--text-dim)' },
  ok: {
    color: 'var(--accent-emerald)',
    halo: '0 0 0 3px color-mix(in srgb, var(--accent-emerald) 18%, transparent)',
  },
  warn: {
    color: 'var(--accent-amber)',
    halo: '0 0 0 3px color-mix(in srgb, var(--accent-amber) 18%, transparent)',
  },
  error: {
    color: 'var(--accent-rose)',
    halo: '0 0 0 3px color-mix(in srgb, var(--accent-rose) 18%, transparent)',
  },
};

const TimelineStep: React.FC<{ title: string; icon: LucideIcon; tone?: StepTone; children: React.ReactNode }> = ({
  title,
  icon: Icon,
  tone = 'default',
  children,
}) => {
  const NodeIcon = tone === 'ok' ? Check : tone === 'warn' ? AlertTriangle : tone === 'error' ? CircleX : Icon;
  return (
  <div style={{ position: 'relative', minWidth: 0 }}>
    <span
      aria-hidden
      data-tone={tone}
      style={{
        position: 'absolute',
        left: -30,
        top: 0,
        width: 18,
        height: 18,
        boxSizing: 'border-box',
        borderRadius: '50%',
        border: `1px solid ${tone === 'default' ? 'var(--card-border)' : STEP_TONES[tone].color}`,
        background: 'var(--card-bg)',
        color: STEP_TONES[tone].color,
        boxShadow: STEP_TONES[tone].halo,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <NodeIcon size={ICON_SIZE['xs']} />
    </span>
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
      <div style={STEP_TITLE}>{title}</div>
      {children}
    </div>
  </div>
  );
};

const BODY: React.CSSProperties = {
  fontSize: 'var(--text-sm)',
  color: 'var(--text-main)',
  lineHeight: 'var(--leading-normal)',
};

const DIM: React.CSSProperties = {
  ...BODY,
  color: 'var(--text-dim)',
};

const CLAIM_SOURCE_KEY: Record<ClaimEgressSource, string> = {
  operator: 'ingressProxy.ruleClaimsEgressFromOperator',
  code: 'ingressProxy.ruleClaimsEgressFromPlugin',
  manifest: 'ingressProxy.ruleClaimsEgressFromManifest',
};

const DEFAULT_PROBE_URL = DEFAULT_MIHOMO_TEST_URL;
const CONTROL_HEIGHT = 36;

/**
 * Read-only explanation of what OCR does with a URL right now: capture, DNS,
 * ingress rule, egress. Every verdict is rendered from the backend probe
 * response — the same resolvers the live transports call — so this dialog
 * never re-implements rule matching in the browser. Stages the request never
 * reaches are absent from the response and not rendered.
 */
export const ProxyPathProbeDialog: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { t } = useI18n();
  const [url, setUrl] = useState(DEFAULT_PROBE_URL);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ProxyPathProbeResult | null>(null);
  const [error, setError] = useState<'invalid' | 'failed' | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = url.trim();
    if (!trimmed) {
      setError('invalid');
      setResult(null);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setResult(await api.probeProxyPath(trimmed));
    } catch (err: any) {
      setResult(null);
      setError(err?.message === 'invalid-url' ? 'invalid' : 'failed');
    } finally {
      setBusy(false);
    }
  };

  const exitLabel = (a: HostDecision['action']): string =>
    a === 'direct'
      ? t('ingressProxy.exitDirect')
      : a === 'proxy'
        ? t('ingressProxy.exitProxy')
        : a === 'auto'
          ? t('ingressProxy.exitAuto')
          : t('ingressProxy.exitReject');
  const ingressLabel = (tunnel: boolean): string =>
    tunnel ? t('ingressProxy.ingressPassthrough') : t('ingressProxy.ingressIntercept');
  const entryLabel = (entry: PathProbeEntry): string =>
    entry === 'socks-inlet' ? t('proxyLog.gpProbeEntrySocks') : t('proxyLog.gpProbeEntryHttp');

  const formatHostPort = (host: string, port: number): string =>
    `${host.includes(':') ? `[${host}]` : host}:${port}`;

  const renderTarget = (r: ProxyPathProbeResult): React.ReactNode => {
    const ips = (r.targetIps ?? []).filter((ip) => ip !== r.host);
    return (
      <TimelineStep title={t('proxyLog.gpProbeStepTarget')} icon={Target}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '6px' }}>
          <span style={{ ...BODY, fontFamily: FONT_MONO, wordBreak: 'break-all' }}>
            {formatHostPort(r.host, r.port)}
          </span>
          {ips.length > 0 && (
            <span style={{ ...DIM, fontFamily: FONT_MONO, wordBreak: 'break-all' }}>
              → {ips.map((ip) => formatHostPort(ip, r.port)).join(', ')}
            </span>
          )}
        </div>
      </TimelineStep>
    );
  };

  const renderCapture = (r: ProxyPathProbeResult): React.ReactNode => {
    const c = r.capture;
    const entry = entryLabel(c.entry);
    const text = c.reason === 'tun'
      ? t('proxyLog.gpProbeCaptureTun', { entry })
      : c.reason === 'system-proxy'
        ? t('proxyLog.gpProbeCaptureSystemProxy')
        : c.reason === 'system-proxy-bypass'
          ? t('proxyLog.gpProbeCaptureSystemProxyBypass')
          : c.reason === 'loopback'
            ? t('proxyLog.gpProbeCaptureLoopback')
            : c.reason === 'stale'
              ? t('proxyLog.gpProbeCaptureStale')
              : c.reason === 'external'
                ? t('proxyLog.gpProbeCaptureExternal')
                : c.reason === 'unsupported'
                  ? t('proxyLog.gpProbeCaptureUnsupported')
                  : t('proxyLog.gpProbeCaptureInactive');
    const addr = c.entry === 'socks-inlet'
      ? `127.0.0.1:${c.ingress.socksPort}`
      : `127.0.0.1:${c.ingress.port}`;
    const warning = !c.applies
      ? null
      : !c.ingress.enabled
        ? t('proxyLog.gpProbeIngressDisabled')
        : !c.ingress.running
          ? t('proxyLog.gpProbeIngressDown')
          : null;
    return (
      <TimelineStep
        title={t('proxyLog.gpProbeStepCapture')}
        icon={Inbox}
        tone={!c.applies
          ? (c.reason === 'stale' || c.reason === 'unsupported' ? 'warn' : 'default')
          : (!c.ingress.enabled || !c.ingress.running ? 'warn' : 'ok')}
      >
        <div style={BODY}>{text}</div>
        {c.applies && (
          <div style={{ ...DIM, fontFamily: FONT_MONO, wordBreak: 'break-all' }}>
            {t('proxyLog.gpProbeEntryLine', { entry, addr })}
          </div>
        )}
        {warning && <div style={{ ...BODY, color: 'var(--accent-amber)' }}>{warning}</div>}
      </TimelineStep>
    );
  };

  const renderIngress = (d: HostDecision): React.ReactNode => {
    const action = exitLabel(d.action);
    const mode = ingressLabel(d.tunnel);
    const text = d.reason === 'rule'
      ? t('ingressProxy.ruleProbeRule', {
          action,
          mode,
          index: String((d.ruleIndex ?? 0) + 1),
          match: d.match ?? '',
        })
      : d.reason === 'claim'
        ? t('ingressProxy.ruleProbeClaim', { action, mode })
        : t(
            d.reason === 'loopback' ? 'ingressProxy.ruleProbeLoopback' : 'ingressProxy.ruleProbeFallback',
            { action, mode },
          );
    return (
      <TimelineStep title={t('proxyLog.gpProbeStepIngress')} icon={ShieldCheck} tone={d.action === 'reject' ? 'error' : 'ok'}>
        <div style={{ ...BODY, color: d.action === 'reject' ? 'var(--accent-rose)' : 'var(--text-main)' }}>{text}</div>
        {d.egressClaim && <div style={DIM}>{t(CLAIM_SOURCE_KEY[d.egressClaim])}</div>}
      </TimelineStep>
    );
  };

  const renderDns = (d: PathProbeDns): React.ReactNode => {
    let content: React.ReactNode;
    let tone: StepTone;
    if (d.state === 'core') {
      const failed = d.rcode !== 0 || d.answers.length === 0;
      tone = failed ? 'error' : 'ok';
      content = (
        <>
          <div style={BODY}>{t('proxyLog.gpProbeDnsCore', { rcode: String(d.rcode) })}</div>
          {d.answers.length === 0 ? (
            <div style={{ ...DIM, color: 'var(--accent-rose)' }}>{t('proxyLog.gpProbeDnsCoreEmpty')}</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
              {d.answers.map((a, i) => (
                <div key={i} style={{ ...BODY, fontFamily: FONT_MONO, display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <span>{a.type}</span>
                  <span style={{ wordBreak: 'break-all' }}>{a.data}</span>
                  <span style={{ color: 'var(--text-dim)' }}>TTL {a.ttl}s</span>
                </div>
              ))}
            </div>
          )}
        </>
      );
    } else if (d.state === 'local') {
      const empty = d.addresses.length === 0;
      tone = empty ? 'warn' : 'ok';
      content = (
        <>
          <div style={BODY}>{t('proxyLog.gpProbeDnsLocal')}</div>
          {empty ? (
            <div style={{ ...DIM, color: 'var(--accent-amber)' }}>{t('proxyLog.gpProbeDnsLocalEmpty')}</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
              {d.addresses.map((address, i) => (
                <div key={i} style={{ ...BODY, fontFamily: FONT_MONO, wordBreak: 'break-all' }}>
                  {address}
                </div>
              ))}
            </div>
          )}
        </>
      );
    } else {
      tone = 'error';
      const text = d.code === 'not-running'
        ? t('proxyLog.gpProbeDnsNotRunning')
        : d.code === 'dns-timeout'
          ? t('proxyLog.gpProbeDnsTimeout')
          : d.code === 'dns-disabled'
            ? t('proxyLog.gpProbeDnsDisabled')
            : t('proxyLog.gpProbeDnsFailed');
      content = <div style={{ ...BODY, color: 'var(--accent-rose)' }}>{text}</div>;
    }
    return (
      <TimelineStep title={t('proxyLog.gpProbeStepDns')} icon={Globe} tone={tone}>
        {content}
      </TimelineStep>
    );
  };

  const renderEgress = (e: PathProbeEgress): React.ReactNode => {
    let content: React.ReactNode;
    const hostRuleNote = e.via !== 'blocked' && e.hostRule ? (
      <div style={{ ...BODY, color: 'var(--text-muted)', marginTop: '4px' }}>
        {e.hostRule.egress === 'direct'
          ? t('proxyLog.gpProbeEgressHostRuleDirect', { pattern: e.hostRule.pattern })
          : e.hostRule.target
            ? t('proxyLog.gpProbeEgressHostRuleProxyTarget', { pattern: e.hostRule.pattern, target: e.hostRule.target })
            : t('proxyLog.gpProbeEgressHostRuleProxyPrimary', { pattern: e.hostRule.pattern })}
      </div>
    ) : null;
    if (e.via === 'proxy') {
      content = (
        <>
          <div style={BODY}>
            {t(
              e.proxyMode === 'mihomo' ? 'proxyLog.gpProbeEgressProxyMihomo' : 'proxyLog.gpProbeEgressProxyManual',
              { proxy: e.proxy },
            )}
          </div>
          {hostRuleNote}
        </>
      );
    } else if (e.via === 'direct') {
      content = (
        <>
          <div style={BODY}>{t(e.tunBypass ? 'proxyLog.gpProbeEgressDirectTunBypass' : 'proxyLog.gpProbeEgressDirect')}</div>
          {hostRuleNote}
        </>
      );
    } else {
      const text = e.reason === 'rejected'
        ? t('proxyLog.gpProbeEgressRejected')
        : e.reason === 'no-endpoint'
          ? t('proxyLog.gpProbeEgressBlockedNoEndpoint')
          : e.reason === 'tun-direct-unavailable'
            ? t('proxyLog.gpProbeEgressBlockedDirect')
            : t('proxyLog.gpProbeEgressBlockedUpstream');
      content = <div style={{ ...BODY, color: 'var(--accent-rose)' }}>{text}</div>;
    }
    return (
      <TimelineStep title={t('proxyLog.gpProbeStepEgress')} icon={ArrowUpRight} tone={e.via === 'blocked' ? 'error' : 'ok'}>
        {content}
      </TimelineStep>
    );
  };

  return (
    <Dialog
      title={t('proxyLog.gpProbeTitle')}
      subtitle={<span>{t('proxyLog.gpProbeSubtitle')}</span>}
      onClose={onClose}
      closeLabel={t('common.close')}
      width={620}
      footerRight={
        <button className="btn" onClick={onClose}>
          {t('common.close')}
        </button>
      }
    >
      <form onSubmit={(e) => void submit(e)} style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
        <input
          type="text"
          className="input"
          aria-label={t('proxyLog.gpProbeInputLabel')}
          placeholder={t('proxyLog.gpProbePlaceholder')}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          style={{ flex: '1 1 240px', minWidth: 0, height: CONTROL_HEIGHT, fontFamily: FONT_MONO }}
          autoFocus
        />
        <button
          type="submit"
          className="btn btn-primary"
          style={{ flexShrink: 0 }}
          disabled={busy}
        >
          {busy ? <Loader2 size={ICON_SIZE['sm']} style={SPIN} /> : <Search size={ICON_SIZE['sm']} />}
          <span>{busy ? t('proxyLog.gpProbeRunning') : t('proxyLog.gpProbeRun')}</span>
        </button>
      </form>
      {error && (
        <div style={{ fontSize: 'var(--text-sm)', color: 'var(--accent-rose)' }}>
          {error === 'invalid' ? t('proxyLog.gpProbeInvalid') : t('proxyLog.gpProbeFailed')}
        </div>
      )}
      {result && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>
            <Route size={ICON_SIZE['sm']} aria-hidden />
            <span style={{ fontFamily: FONT_MONO, wordBreak: 'break-all' }}>{result.url}</span>
          </div>
          <div style={TIMELINE}>
            <div aria-hidden style={TIMELINE_SPINE} />
            {renderCapture(result)}
            {result.dns && renderDns(result.dns)}
            {result.ingress && renderIngress(result.ingress)}
            {result.egress && renderEgress(result.egress)}
            {renderTarget(result)}
          </div>
        </>
      )}
    </Dialog>
  );
};
