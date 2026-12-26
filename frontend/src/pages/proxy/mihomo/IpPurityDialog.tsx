import React from 'react';
import { Building2, ExternalLink, Fingerprint, Loader2, MapPin, Play, Users } from 'lucide-react';
import type { MihomoIpPurityRiskLevel } from '../../../lib/api';
import { Dialog } from '../../../components/Dialog';
import { InfoTip } from '../../../components/InfoTip';
import { SPIN } from './shared';
import { useMihomoPanel } from './context';
import { ICON_SIZE } from '../../../lib/icon-size';

const RISK_LABEL_KEYS: Record<MihomoIpPurityRiskLevel, string> = {
  'very-clean': 'proxy.ipPurityLevelVeryClean',
  clean: 'proxy.ipPurityLevelClean',
  neutral: 'proxy.ipPurityLevelNeutral',
  'light-risk': 'proxy.ipPurityLevelLightRisk',
  'medium-risk': 'proxy.ipPurityLevelMediumRisk',
  'high-risk': 'proxy.ipPurityLevelHighRisk',
};

const RISK_COLORS: Record<MihomoIpPurityRiskLevel, string> = {
  'very-clean': 'var(--accent-emerald)',
  clean: '#65a30d',
  neutral: '#84cc16',
  'light-risk': 'var(--accent-amber)',
  'medium-risk': '#f97316',
  'high-risk': 'var(--accent-rose)',
};

/** Widths match the site's threshold segments: 0–15, 15–25, 25–40, 40–50, 50–70, 70–100. */
const SCORE_SEGMENTS: { end: number; color: string }[] = [
  { end: 15, color: '#166534' },
  { end: 25, color: '#22c55e' },
  { end: 40, color: '#84cc16' },
  { end: 50, color: '#eab308' },
  { end: 70, color: '#f97316' },
  { end: 100, color: '#dc2626' },
];

const ASN_TYPE_KEYS: Record<string, string> = {
  isp: 'proxy.ipPurityTypeResidential',
  hosting: 'proxy.ipPurityTypeHosting',
  business: 'proxy.ipPurityTypeHosting',
  enterprise: 'proxy.ipPurityTypeBusiness',
  education: 'proxy.ipPurityTypeEducation',
  government: 'proxy.ipPurityTypeGovernment',
};

const clampPct = (value: number | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;

const fmtPct = (value: number | undefined): string => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${Math.round(value * 10) / 10}%`;
};

const InfoCard: React.FC<{ icon: React.ReactNode; label: string; children: React.ReactNode }> = ({ icon, label, children }) => (
  <div className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px 14px', minWidth: 0 }}>
    <span style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
      {icon}
      <span>{label}</span>
    </span>
    <div style={{ fontSize: 'var(--text-sm)', lineHeight: 'var(--leading-normal)', minWidth: 0 }}>{children}</div>
  </div>
);

export const IpPurityDialog: React.FC = () => {
  const {
    t, currentNode, ipPurityOpen, ipPurityRunning, ipPurityResult, ipPurityError,
    closeIpPurity, runIpPurity,
  } = useMihomoPanel();

  if (!ipPurityOpen) return null;

  const asn = ipPurityResult?.asn;
  const geo = ipPurityResult?.geo;
  const location = geo
    ? [geo.country ?? geo.countryCode, geo.region, geo.city].filter(Boolean).join(' · ')
    : '';
  const asnTypeKey = asn?.type ? ASN_TYPE_KEYS[asn.type.toLowerCase()] : undefined;
  const asnTypeLabel = asnTypeKey ? t(asnTypeKey) : asn?.type;
  const bot = ipPurityResult?.botRatio?.bot;
  const human = ipPurityResult?.botRatio?.human;
  const humanPct = human ?? (bot !== undefined ? 100 - bot : undefined);
  const botPct = bot ?? (human !== undefined ? 100 - human : undefined);
  const hasBotRatio = human !== undefined || bot !== undefined;
  const riskColor = ipPurityResult ? RISK_COLORS[ipPurityResult.riskLevel] : undefined;

  return (
    <Dialog
      title={t('proxy.ipPurityTitle')}
      subtitle={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <span>
            {t('proxy.testCurrentNode')}{' '}
            <strong style={{ color: 'var(--text)' }}>{currentNode?.name ?? '—'}</strong>
          </span>
          <InfoTip text={t('proxy.ipPurityHint')} />
        </span>
      }
      onClose={closeIpPurity}
      closeLabel={t('common.close')}
      width={680}
      footerRight={
        <>
          <button className="btn" onClick={closeIpPurity}>{t('common.close')}</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={ipPurityRunning}
            title={ipPurityRunning ? t('proxy.ipPurityRunning') : undefined}
            onClick={() => void runIpPurity()}
          >
            {ipPurityRunning ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <Play size={ICON_SIZE['xs']} />}
            <span>
              {ipPurityRunning
                ? t('proxy.ipPurityRunning')
                : t(ipPurityResult ? 'proxy.ipPurityRerun' : 'proxy.ipPurityRun')}
            </span>
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        {ipPurityError && (
          <div
            role="alert"
            style={{
              fontSize: 'var(--text-sm)',
              color: 'var(--accent-rose)',
              padding: '10px 12px',
              background: 'var(--well-bg)',
              border: '1px solid var(--card-border)',
              borderRadius: '8px',
              wordBreak: 'break-word',
            }}
          >
            {ipPurityError}
          </div>
        )}

        {!ipPurityResult && !ipPurityError && (
          <div
            className="sub-card"
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '10px',
              padding: '32px 16px',
              color: 'var(--text-dim)',
              textAlign: 'center',
            }}
          >
            {ipPurityRunning ? (
              <>
                <Loader2 size={ICON_SIZE['2xl']} style={SPIN} />
                <span style={{ fontSize: 'var(--text-sm)' }}>{t('proxy.ipPurityRunning')}</span>
              </>
            ) : (
              <>
                <Fingerprint size={ICON_SIZE['2xl']} strokeWidth={1.5} />
                <span style={{ fontSize: 'var(--text-sm)', lineHeight: 'var(--leading-normal)', maxWidth: 420 }}>
                  {t('proxy.ipPurityEmpty')}
                </span>
              </>
            )}
          </div>
        )}

        {ipPurityResult && (
          <>
            <div className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px 14px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: 0 }}>
                  <span
                    style={{
                      fontSize: 'var(--text-xl)',
                      fontWeight: 'var(--font-bold)',
                      lineHeight: 'var(--leading-title)',
                      color: riskColor,
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    {ipPurityResult.riskScore}
                  </span>
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>/ 100</span>
                  <span
                    className="badge"
                    style={{ color: riskColor, borderColor: riskColor, marginLeft: '4px' }}
                  >
                    {t(RISK_LABEL_KEYS[ipPurityResult.riskLevel])}
                  </span>
                </div>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', marginLeft: 'auto', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                  <span>{t('proxy.ipPurityScore')}</span>
                  <InfoTip text={t('proxy.ipPurityScoreHint')} />
                </span>
              </div>
              <div style={{ position: 'relative', padding: '0 2px' }}>
                <div style={{ display: 'flex', height: 8, borderRadius: 4, overflow: 'hidden' }}>
                  {SCORE_SEGMENTS.map((segment, index) => {
                    const start = index === 0 ? 0 : SCORE_SEGMENTS[index - 1].end;
                    const width = segment.end - start;
                    const active = ipPurityResult.riskScore <= segment.end
                      && (index === 0 || ipPurityResult.riskScore > start);
                    return (
                      <span
                        key={segment.end}
                        style={{
                          width: `${width}%`,
                          background: segment.color,
                          opacity: active ? 1 : 0.3,
                        }}
                      />
                    );
                  })}
                </div>
                <span
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    top: -3,
                    bottom: -3,
                    left: `${clampPct(ipPurityResult.riskScore)}%`,
                    width: 2,
                    marginLeft: -1,
                    background: 'var(--text)',
                    borderRadius: 1,
                  }}
                />
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '10px' }}>
              <InfoCard icon={<Fingerprint size={ICON_SIZE['sm']} />} label={t('proxy.ipPurityIp')}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)', wordBreak: 'break-all' }}>
                    {ipPurityResult.ip}
                  </span>
                  <span
                    className="badge"
                    style={{
                      color: ipPurityResult.traits.isBroadcast ? 'var(--accent-amber)' : 'var(--accent-emerald)',
                      borderColor: ipPurityResult.traits.isBroadcast ? 'var(--accent-amber)' : 'var(--accent-emerald)',
                    }}
                  >
                    {t(ipPurityResult.traits.isBroadcast ? 'proxy.ipPurityBroadcastIp' : 'proxy.ipPurityNativeIp')}
                  </span>
                  {ipPurityResult.traits.isWarp && <span className="badge">{t('proxy.ipPurityWarp')}</span>}
                </div>
              </InfoCard>

              <InfoCard icon={<MapPin size={ICON_SIZE['sm']} />} label={t('proxy.ipPurityLocation')}>
                {location ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                    <span>{location}</span>
                    {geo?.timeZone && <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{geo.timeZone}</span>}
                  </div>
                ) : (
                  <span style={{ color: 'var(--text-dim)' }}>—</span>
                )}
              </InfoCard>

              <InfoCard icon={<Building2 size={ICON_SIZE['sm']} />} label={t('proxy.ipPurityNetwork')}>
                {asn && (asn.organization || asn.number !== undefined || asn.cidr) ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    {asn.organization && <span style={{ wordBreak: 'break-word' }}>{asn.organization}</span>}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      {asn.number !== undefined && <span className="badge">AS{asn.number}</span>}
                      {asnTypeLabel && (
                        <span
                          className="badge"
                          style={{
                            color: asnTypeKey && asnTypeKey.includes('Residential') ? 'var(--accent-emerald)' : undefined,
                            borderColor: asnTypeKey && asnTypeKey.includes('Residential') ? 'var(--accent-emerald)' : undefined,
                          }}
                          title={asn.type}
                        >
                          {asnTypeLabel}
                        </span>
                      )}
                      {asn.cidr && (
                        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>
                          {asn.cidr}
                        </span>
                      )}
                    </div>
                  </div>
                ) : (
                  <span style={{ color: 'var(--text-dim)' }}>—</span>
                )}
              </InfoCard>

              <InfoCard icon={<Users size={ICON_SIZE['sm']} />} label={t('proxy.ipPurityBotRatio')}>
                {hasBotRatio ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', fontSize: 'var(--text-xs)', fontVariantNumeric: 'tabular-nums' }}>
                      <span style={{ color: 'var(--accent-emerald)' }}>
                        {t('proxy.ipPurityHuman', { pct: fmtPct(humanPct) })}
                      </span>
                      <span style={{ color: 'var(--accent-rose)' }}>
                        {t('proxy.ipPurityBot', { pct: fmtPct(botPct) })}
                      </span>
                    </div>
                    <div style={{ display: 'flex', height: 6, borderRadius: 3, overflow: 'hidden', background: 'var(--well-bg)' }}>
                      <span style={{ width: `${clampPct(humanPct)}%`, background: 'var(--accent-emerald)' }} />
                      <span style={{ width: `${clampPct(botPct)}%`, background: 'var(--accent-rose)' }} />
                    </div>
                  </div>
                ) : (
                  <span style={{ color: 'var(--text-dim)' }}>{t('proxy.ipPurityNoBotData')}</span>
                )}
              </InfoCard>
            </div>
          </>
        )}

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
          <span>{t('proxy.ipPuritySourceNote')}</span>
          <a
            href="https://ippure.com/"
            target="_blank"
            rel="noreferrer"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: 'var(--accent)' }}
          >
            <span>ippure.com</span>
            <ExternalLink size={ICON_SIZE['xs']} />
          </a>
        </div>
      </div>
    </Dialog>
  );
};
