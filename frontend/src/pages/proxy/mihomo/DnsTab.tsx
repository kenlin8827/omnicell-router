import React from 'react';
import { Loader2, Play, RefreshCw, Save, ShieldCheck, Trash2 } from 'lucide-react';
import { Switch } from '../../../components/Switch';
import { InfoTip } from '../../../components/InfoTip';
import { Dialog } from '../../../components/Dialog';
import { ICON_SIZE } from '../../../lib/icon-size';
import { DEFAULT_DNS_TEST_DOMAIN, DEFAULT_MIHOMO_DNS_NAMESERVERS } from '../../../lib/defaults';
import { fieldLabel, sectionTitle, SPIN } from './shared';
import { useMihomoPanel } from './context';

const DNS_RCODE_NAMES: Record<number, string> = {
  0: 'NOERROR',
  1: 'FORMERR',
  2: 'SERVFAIL',
  3: 'NXDOMAIN',
  4: 'NOTIMP',
  5: 'REFUSED',
};

export const DnsTab: React.FC = () => {
  const {
    t, busy, clearDnsLogs, coreReady, dirty, dnsLogs, handleSave, logFollowRef, logScrollRef, mihomo,
    patchMihomo, refreshDnsLogs, saving, status,
    dnsTestOpen, dnsTestDomain, setDnsTestDomain, dnsTestRunning, dnsTestResult, dnsTestError,
    openDnsTest, closeDnsTest, runDnsTest,
  } = useMihomoPanel();
  return (
    <div className="pane-section">
      <div className="pane-section-scroll">
        {/* DNS: upstream resolvers and leak policy for the generated config.
            Defaults are encrypted IP-literal DoH dialed through the outbound;
            hostname resolvers are refused because resolving them would itself
            fall back to local DNS. */}
        <div id="mihomo-dns-card" className="sub-card mihomo-settings-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <div style={sectionTitle}>
              <ShieldCheck size={ICON_SIZE['sm']} />
              <span>{t('proxy.dnsSection')}</span>
            </div>
            <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
              {dirty && <span className="badge badge-warning">{t('proxy.unsaved')}</span>}
              <InfoTip text={t('proxy.saveHintDns')} />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void handleSave()}
                disabled={saving || !dirty}
              >
                <Save size={ICON_SIZE['sm']} />
                <span>{t('proxy.saveDnsBtn')}</span>
              </button>
            </div>
          </div>
          <label
            className={`toggle-row${(mihomo.dns?.viaProxy ?? true) ? ' on' : ''}`}
            style={{ alignItems: 'flex-start' }}
          >
            <span style={{ display: 'flex', flexDirection: 'column', gap: '2px', paddingTop: '2px', fontSize: 'var(--text-sm)' }}>
              <span>{t('proxy.dnsViaProxy')}</span>
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                {t('proxy.dnsViaProxyHint')}
              </span>
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '10px', paddingTop: '2px' }}>
              <span aria-hidden="true" className={`switch-state${(mihomo.dns?.viaProxy ?? true) ? ' on' : ''}`}>
                {t((mihomo.dns?.viaProxy ?? true) ? 'proxy.stateOn' : 'proxy.stateOff')}
              </span>
              <Switch
                checked={mihomo.dns?.viaProxy ?? true}
                disabled={busy !== null}
                onChange={v => patchMihomo({
                  dns: {
                    viaProxy: v,
                    nameservers: mihomo.dns?.nameservers ?? DEFAULT_MIHOMO_DNS_NAMESERVERS,
                  },
                })}
              />
            </span>
          </label>
          <div className="mihomo-setting-block">
            <label style={fieldLabel}>{t('proxy.dnsNameservers')}</label>
            <textarea
              className="input"
              rows={3}
              style={{ width: '100%', resize: 'vertical', fontFamily: 'var(--font-mono)' }}
              spellCheck={false}
              value={(mihomo.dns?.nameservers ?? DEFAULT_MIHOMO_DNS_NAMESERVERS).join('\n')}
              placeholder={DEFAULT_MIHOMO_DNS_NAMESERVERS.join('\n')}
              onChange={e => patchMihomo({
                dns: {
                  viaProxy: mihomo.dns?.viaProxy ?? true,
                  nameservers: e.target.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
                },
              })}
            />
            <div className="mihomo-setting-hint">{t('proxy.dnsNameserversHint')}</div>
            <div className="mihomo-setting-hint">{t('proxy.dnsLeakHint')}</div>
          </div>
        </div>
        {/* The lookup log lives beside the settings it verifies. The debug
            lease is tied to this section being open; the pane is memory-only
            and follows the tail unless the operator scrolls up. */}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '10px', flex: 1, minHeight: '240px' }}>
          <div className="card-header" style={{ marginBottom: 0 }}>
            <div className="card-title">
              <span>{t('proxy.dnsLogsTitle')}</span>
              {dnsLogs.length > 0 && <span className="badge">{dnsLogs.length}</span>}
            </div>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button className="btn btn-sm" onClick={() => void refreshDnsLogs()}>
                <RefreshCw size={ICON_SIZE['xs']} />
                <span>{t('common.refresh')}</span>
              </button>
              <button className="btn btn-sm" disabled={dnsLogs.length === 0} onClick={() => void clearDnsLogs()}>
                <Trash2 size={ICON_SIZE['xs']} />
                <span>{t('common.clear')}</span>
              </button>
              <button
                className="btn btn-sm btn-primary"
                disabled={!coreReady}
                title={coreReady ? undefined : t('proxy.testNeedsCore')}
                onClick={openDnsTest}
              >
                <Play size={ICON_SIZE['xs']} />
                <span>{t('proxy.dnsTestBtn')}</span>
              </button>
            </div>
          </div>
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
            {t('proxy.dnsLogsHint')}
          </div>
          <div
            ref={logScrollRef}
            onScroll={e => {
              const el = e.currentTarget;
              logFollowRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            }}
            style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '10px 12px', background: 'var(--well-bg)', border: '1px solid var(--card-border)', borderRadius: '8px', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', lineHeight: 'var(--leading-normal)' }}
          >
            {dnsLogs.length === 0 ? (
              <div style={{ color: 'var(--text-dim)', fontFamily: 'inherit' }}>
                {status?.adopted && status?.running ? t('proxy.logsAdopted') : t('proxy.dnsLogsEmpty')}
              </div>
            ) : dnsLogs.map(line => (
              <div
                key={line.id}
                style={{
                  display: 'flex',
                  gap: '10px',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  color: line.level === 'warning' || line.level === 'error' ? 'var(--accent-rose)' : 'var(--text)',
                }}
              >
                <span style={{ flexShrink: 0, color: 'var(--text-dim)' }}>{new Date(line.ts).toLocaleTimeString()}</span>
                <span>{line.text}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
      {dnsTestOpen && (
        <Dialog
          title={t('proxy.dnsTestTitle')}
          subtitle={<span>{t('proxy.dnsTestHint')}</span>}
          onClose={closeDnsTest}
          closeLabel={t('common.close')}
          width={520}
          footerRight={
            <>
              <button className="btn" onClick={closeDnsTest}>{t('common.close')}</button>
              <button
                className="btn btn-primary"
                disabled={dnsTestRunning || !dnsTestDomain.trim()}
                onClick={() => void runDnsTest()}
              >
                {dnsTestRunning ? <Loader2 size={ICON_SIZE['sm']} style={SPIN} /> : <Play size={ICON_SIZE['sm']} />}
                <span>{dnsTestRunning ? t('proxy.dnsTestRunning') : t('proxy.dnsTestRun')}</span>
              </button>
            </>
          }
        >
          <form
            style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}
            onSubmit={e => {
              e.preventDefault();
              void runDnsTest();
            }}
          >
            <label style={fieldLabel} htmlFor="dns-test-domain">{t('proxy.dnsTestDomain')}</label>
            <input
              id="dns-test-domain"
              className="input"
              autoFocus
              spellCheck={false}
              autoComplete="off"
              style={{ width: '100%', fontFamily: 'var(--font-mono)' }}
              value={dnsTestDomain}
              placeholder={DEFAULT_DNS_TEST_DOMAIN}
              disabled={dnsTestRunning}
              onChange={e => setDnsTestDomain(e.target.value)}
            />
          </form>
          {dnsTestError && (
            <div style={{ fontSize: 'var(--text-sm)', color: 'var(--accent-rose)', wordBreak: 'break-word' }}>
              {dnsTestError}
            </div>
          )}
          {dnsTestResult && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {dnsTestResult.rcode !== 0 ? (
                <div style={{ fontSize: 'var(--text-sm)', color: 'var(--accent-rose)' }}>
                  {t('proxy.dnsTestFailed', { code: `${DNS_RCODE_NAMES[dnsTestResult.rcode] ?? 'RCODE'} (${dnsTestResult.rcode})` })}
                </div>
              ) : dnsTestResult.answers.length === 0 ? (
                <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>
                  {t('proxy.dnsTestEmpty')}
                </div>
              ) : dnsTestResult.answers.map((answer, index) => {
                const geo = answer.geo;
                const location = geo ? [geo.country, geo.region, geo.city].filter(Boolean).join(' · ') : '';
                const network = geo
                  ? [geo.org || geo.isp, geo.asn !== undefined ? `AS${geo.asn}` : undefined].filter(Boolean).join(' · ')
                  : '';
                const ipRecord = answer.type === 'A' || answer.type === 'AAAA';
                return (
                  <div
                    key={`${answer.type}-${answer.data}-${index}`}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px',
                      padding: '8px 10px',
                      background: 'var(--well-bg)',
                      border: '1px solid var(--card-border)',
                      borderRadius: '8px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span className="badge">{answer.type}</span>
                      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-sm)', wordBreak: 'break-all' }}>
                        {answer.data}
                      </span>
                      {answer.ttl > 0 && (
                        <span style={{ marginLeft: 'auto', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                          {t('proxy.dnsTestTtl', { ttl: answer.ttl })}
                        </span>
                      )}
                    </div>
                    {ipRecord && (
                      geo && (location || network) ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                          {location && <span>{location}</span>}
                          {network && <span>{network}</span>}
                        </div>
                      ) : (
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                          {t('proxy.dnsTestGeoUnavailable')}
                        </div>
                      )
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Dialog>
      )}
    </div>
  );
};
