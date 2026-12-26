import React, { useEffect, useState } from 'react';
import { Loader2, Play, RefreshCw, Save, ShieldCheck, Trash2 } from 'lucide-react';
import { ActionSegGroup } from '../../../components/ActionSegGroup';
import { Combobox } from '../../../components/Combobox';
import { Switch } from '../../../components/Switch';
import { InfoTip } from '../../../components/InfoTip';
import { Dialog } from '../../../components/Dialog';
import {
  DEFAULT_DNS_TEST_DOMAIN,
  DEFAULT_MIHOMO_DNS_DIRECT_NAMESERVERS,
  DEFAULT_MIHOMO_DNS_NAMESERVERS,
  MIHOMO_CN_DNS_DIRECT_NAMESERVERS,
} from '../../../lib/defaults';
import type { MihomoDnsSplitMode, MihomoGeoRoute } from '../../../lib/api';
import { fieldLabel, sectionTitle, SPIN } from './shared';
import { useMihomoPanel } from './context';
import { ICON_SIZE } from '../../../lib/icon-size';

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
    t, busy, clearDnsLogs, coreReady, dirty, dnsLogs, geo, geoBusy, geoRoute, handleSave, logFollowRef, logScrollRef, mihomo,
    patchDns, refreshDnsLogs, saving, setGeoRoute, status, syncGeo,
    dnsTestOpen, dnsTestDomain, setDnsTestDomain, dnsTestRunning, dnsTestResult, dnsTestError,
    openDnsTest, closeDnsTest, runDnsTest,
  } = useMihomoPanel();
  const dns = mihomo.dns ?? {};
  const rawSplitMode = dns.splitMode as string | undefined;
  const splitMode: MihomoDnsSplitMode =
    rawSplitMode === 'rules' || rawSplitMode === 'cn-direct'
      ? 'rules'
      : rawSplitMode === 'geo-fallback' || rawSplitMode === 'cn-fallback'
        ? 'geo-fallback'
        : 'off';
  const directCountry = (dns.directCountry ?? '').toUpperCase();
  const directLines = dns.directNameservers ?? DEFAULT_MIHOMO_DNS_DIRECT_NAMESERVERS;
  const upstreamLines = dns.nameservers ?? DEFAULT_MIHOMO_DNS_NAMESERVERS;
  const upstreamKey = upstreamLines.join('\n');
  const directKey = directLines.join('\n');
  const [upstreamText, setUpstreamText] = useState(upstreamKey);
  const [directText, setDirectText] = useState(directKey);
  useEffect(() => {
    setUpstreamText(prev => {
      const normalized = prev.split(/\r?\n/).map(line => line.trim()).filter(Boolean).join('\n');
      return normalized === upstreamKey ? prev : upstreamKey;
    });
  }, [upstreamKey]);
  useEffect(() => {
    setDirectText(prev => {
      const normalized = prev.split(/\r?\n/).map(line => line.trim()).filter(Boolean).join('\n');
      return normalized === directKey ? prev : directKey;
    });
  }, [directKey]);
  const sameAs = (preset: string[]) => preset.length === directLines.length && preset.every((line, index) => line === directLines[index]);
  const geoMissing = geo != null && !geo.present;
  const directCountryMissing = splitMode === 'geo-fallback' && !/^[A-Z]{2}$/.test(directCountry);
  const splitNeedsGeo = splitMode === 'geo-fallback' || (splitMode === 'rules' && directCountry.length > 0);
  const splitHint = splitMode === 'rules'
    ? t('proxy.dnsSplitRulesHint')
    : splitMode === 'geo-fallback'
      ? t('proxy.dnsSplitGeoFallbackHint')
      : t('proxy.dnsSplitOffHint');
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
                disabled={saving || !dirty || directCountryMissing}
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
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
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
                onChange={v => patchDns({ viaProxy: v })}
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
              value={upstreamText}
              placeholder={DEFAULT_MIHOMO_DNS_NAMESERVERS.join('\n')}
              onChange={e => {
                const raw = e.target.value;
                setUpstreamText(raw);
                patchDns({
                  nameservers: raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
                });
              }}
            />
            <div className="mihomo-setting-hint">{t('proxy.dnsNameserversHint')}</div>
            <div className="mihomo-setting-hint">{t('proxy.dnsLeakHint')}</div>
          </div>
          <div className="mihomo-setting-block">
            <label style={fieldLabel}>{t('proxy.dnsSplitMode')}</label>
            <div style={{ maxWidth: 320 }}>
              <Combobox
                value={splitMode}
                onChange={v => patchDns({ splitMode: v as MihomoDnsSplitMode })}
                options={[
                  { value: 'off', label: t('proxy.dnsSplitOff') },
                  { value: 'rules', label: t('proxy.dnsSplitRules') },
                  { value: 'geo-fallback', label: t('proxy.dnsSplitGeoFallback') },
                ]}
              />
            </div>
            <div className="mihomo-setting-hint">{splitHint}</div>
            {splitMode !== 'off' && (
              <>
                <label style={{ ...fieldLabel, marginTop: '8px' }}>{t('proxy.dnsDirectNameservers')}</label>
                <textarea
                  className="input"
                  rows={3}
                  style={{ width: '100%', resize: 'vertical', fontFamily: 'var(--font-mono)' }}
                  spellCheck={false}
                  value={directText}
                  placeholder={DEFAULT_MIHOMO_DNS_DIRECT_NAMESERVERS.join('\n')}
                  onChange={e => {
                    const raw = e.target.value;
                    setDirectText(raw);
                    patchDns({
                      directNameservers: raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean),
                    });
                  }}
                />
                <div className="mihomo-setting-hint">{t('proxy.dnsDirectNameserversHint')}</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '6px' }}>
                  <button
                    type="button"
                    className={sameAs(DEFAULT_MIHOMO_DNS_DIRECT_NAMESERVERS) ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
                    onClick={() => patchDns({ directNameservers: [...DEFAULT_MIHOMO_DNS_DIRECT_NAMESERVERS] })}
                  >
                    {t('proxy.dnsPresetSystem')}
                  </button>
                  <button
                    type="button"
                    className={sameAs(DEFAULT_MIHOMO_DNS_NAMESERVERS) ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
                    onClick={() => patchDns({ directNameservers: [...DEFAULT_MIHOMO_DNS_NAMESERVERS] })}
                  >
                    {t('proxy.dnsPresetGlobalDoh')}
                  </button>
                  <button
                    type="button"
                    className={sameAs(MIHOMO_CN_DNS_DIRECT_NAMESERVERS) ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
                    onClick={() => patchDns({ directNameservers: [...MIHOMO_CN_DNS_DIRECT_NAMESERVERS] })}
                  >
                    {t('proxy.dnsPresetCnDoh')}
                  </button>
                </div>
                <label style={{ ...fieldLabel, marginTop: '8px' }}>{t('proxy.dnsDirectCountry')}</label>
                <input
                  className="input"
                  style={{ maxWidth: 160, fontFamily: 'var(--font-mono)', textTransform: 'uppercase', ...(directCountryMissing ? { borderColor: 'var(--accent-rose)' } : null) }}
                  spellCheck={false}
                  maxLength={2}
                  value={directCountry}
                  placeholder="CN"
                  onChange={e => patchDns({ directCountry: e.target.value.replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 2) })}
                />
                <div className="mihomo-setting-hint">{t('proxy.dnsDirectCountryHint')}</div>
                {directCountryMissing && (
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-rose)', marginTop: '4px' }}>
                    {t('proxy.dnsDirectCountryRequired')}
                  </div>
                )}
                {splitNeedsGeo && geoMissing && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '6px', padding: '8px 10px', borderRadius: 8, background: 'color-mix(in srgb, var(--accent-amber) 10%, transparent)', fontSize: 'var(--text-xs)' }}>
                    <span style={{ color: 'var(--accent-amber)' }}>{t('proxy.dnsSplitGeoMissing')}</span>
                    <ActionSegGroup
                      ariaLabel={t('proxy.geoSyncGroup')}
                      value={geoRoute}
                      onChange={v => setGeoRoute(v as MihomoGeoRoute)}
                      options={[
                        { value: 'machine', label: t('proxy.geoSyncRouteMachine') },
                        { value: 'node', label: t('proxy.geoSyncRouteNode'), title: coreReady ? undefined : t('proxy.geoSyncNodeNeedsCore') },
                      ]}
                      actionLabel={t('proxy.geoSyncAction')}
                      actionIcon={geoBusy ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <RefreshCw size={ICON_SIZE['xs']} />}
                      onAction={() => void syncGeo()}
                      actionDisabled={geoBusy || (geoRoute === 'node' && !coreReady)}
                      actionTitle={geoRoute === 'node' && !coreReady ? t('proxy.geoSyncNodeNeedsCore') : undefined}
                    />
                  </div>
                )}
              </>
            )}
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
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
            {t('proxy.dnsLogsHint')}
          </div>
          <div
            ref={logScrollRef}
            onScroll={e => {
              const el = e.currentTarget;
              logFollowRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            }}
            style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '10px 12px', background: 'var(--well-bg)', border: '1px solid var(--card-border)', borderRadius: '8px', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', lineHeight: 'var(--leading-normal)'}}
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
