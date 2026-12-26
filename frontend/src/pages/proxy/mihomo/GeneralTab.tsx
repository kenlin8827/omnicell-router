import React from 'react';
import { Activity, Send, Cpu, Database, Loader2, Network, Play, RefreshCw, Square } from 'lucide-react';
import { SegGroup } from '../../../components/SegGroup';
import { Switch } from '../../../components/Switch';
import { ICON_SIZE } from '../../../lib/icon-size';
import { DEFAULT_MIHOMO_CONTROLLER_PORT, DEFAULT_MIHOMO_GROUP_INTERVAL_SEC, DEFAULT_MIHOMO_GROUP_TOLERANCE_MS, DEFAULT_MIHOMO_MIXED_PORT, DEFAULT_MIHOMO_TEST_URL, MIHOMO_GROUP_INTERVAL_MAX_SEC, MIHOMO_GROUP_INTERVAL_MIN_SEC, MIHOMO_GROUP_TOLERANCE_MAX_MS } from '../../../lib/defaults';
import { formatTimestamp } from '../../../lib/format';
import type { MihomoGeoRoute, MihomoGroupType, MihomoRoutingMode } from '../../../lib/api';
import { CORE_ERROR_KEYS, SPIN, fieldLabel, sectionTitle } from './shared';
import { useMihomoPanel } from './context';

export const GeneralTab: React.FC = () => {
  const {
    t, busy, changeRoutingMode, coreReady, coreRun, geo, geoBusy, geoRoute, geoSyncPaused, geoSyncRun,
    installLabel, mihomo, mihomoTransferActions, mode, openEndpointTest, patchMihomo, routingPending, runCore, saveBar,
    setAutoStart, setGeoRoute, setTab, status, syncGeo,
  } = useMihomoPanel();
  return (
    <>
              {/* The fields are the tall part, so they own the scroll; the save
                  row is the section's footer and must stay reachable without
                  scrolling a form to its end (same shape as Settings: header and
                  action pinned, only the cards scroll). */}
              <div className="pane-section">
                <div className="pane-section-scroll">

                {/* Core lifecycle: the two state pills live in the header (colour
                    = recognizability), the binary's own caveats sit under them as
                    plain lines, and the four controls follow. Their availability
                    tracks the core's state: a running core offers stop/restart and
                    refuses start — and the binary cannot be swapped under a live
                    process. */}
                <div id="mihomo-core-card" className="sub-card mihomo-core-card">
                  <div className="mihomo-core-heading">
                    <div style={sectionTitle}>
                      <Cpu size={ICON_SIZE['sm']} />
                      <span>{t('proxy.statusTitle')}</span>
                    </div>
                    <div className="mihomo-core-badges">
                      {/* State reads as two pills first (colour = recognizability), with the
                          version / pid as plain metadata after them. */}
                      <span
                        className={status?.running ? 'badge badge-success' : 'badge'}
                        style={status?.running ? undefined : { background: 'var(--chip-bg)', color: 'var(--text-dim)' }}
                      >
                        <span style={{ width: 7, height: 7, borderRadius: '50%', background: status?.running ? 'var(--accent-emerald)' : 'var(--accent-rose)', flexShrink: 0 }} />
                        {status?.running ? t('proxy.running') : t('proxy.stopped')}
                      </span>
                      <span
                        className={status?.installed ? 'badge' : 'badge badge-warning'}
                        style={status?.installed ? { background: 'var(--chip-bg)', color: 'var(--text-dim)' } : undefined}
                      >
                        <span style={{ width: 7, height: 7, borderRadius: '50%', background: status?.installed ? 'var(--accent-emerald)' : 'var(--accent-amber)', flexShrink: 0 }} />
                        {status?.installed ? t('proxy.installed') : t('proxy.notInstalled')}
                      </span>
                      {status?.version ? <span>{status.version}</span> : null}
                      {status?.pid ? <span>{t('proxy.pid')} {status.pid}</span> : null}
                    </div>
                  </div>
                  <div className="mihomo-core-summary">
                    <div>{t('proxy.coreHint')}</div>
                    <div>{status?.secretConfigured ? t('proxy.secretSet') : t('proxy.secretMissing')}</div>
                    {status?.error && (
                      <div
                        style={{ color: 'var(--accent-amber)' }}
                        title={status.code && CORE_ERROR_KEYS[status.code] ? status.error : undefined}
                      >
                        {(status.code && CORE_ERROR_KEYS[status.code] ? t(CORE_ERROR_KEYS[status.code]) : status.error)}
                      </div>
                    )}
                  </div>
                  {/* Run policy, deliberately separate from the outbound mode
                      below: the core is a capability of its own. Turning this off
                      does not point traffic elsewhere — it only stops keeping the
                      process alive. Absent in the file = follow the mode. */}
                  <label
                    className={`toggle-row${(mihomo.autoStart ?? mode === 'mihomo') ? ' on' : ''}`}
                    style={{ alignItems: 'flex-start' }}
                  >
                    <span style={{ display: 'flex', flexDirection: 'column', gap: '2px', paddingTop: '2px', fontSize: 'var(--text-sm)' }}>
                      <span>{t('proxy.mihomoAutoStart')}</span>
                      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                        {t('proxy.mihomoAutoStartHint')}
                      </span>
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '10px', paddingTop: '2px' }}>
                      <span aria-hidden="true" className={`switch-state${(mihomo.autoStart ?? mode === 'mihomo') ? ' on' : ''}`}>
                        {t((mihomo.autoStart ?? mode === 'mihomo') ? 'proxy.stateOn' : 'proxy.stateOff')}
                      </span>
                      <Switch
                        checked={mihomo.autoStart ?? mode === 'mihomo'}
                        disabled={busy !== null}
                        onChange={v => void setAutoStart(v)}
                      />
                    </span>
                  </label>
                  <div className="mihomo-core-actions">
                    <div className="mihomo-core-action-group">
                      <button className="btn btn-sm btn-primary" disabled={busy !== null || coreRun !== undefined || coreReady} title={coreReady ? t('proxy.alreadyRunning') : undefined} onClick={() => void runCore('start')}><Play size={ICON_SIZE['sm']} /><span>{t('proxy.start')}</span></button>
                      <button className="btn btn-sm" disabled={busy !== null || coreRun !== undefined || !coreReady} title={coreReady ? undefined : t('proxy.notRunning')} onClick={() => void runCore('stop')}><Square size={ICON_SIZE['sm']} /><span>{t('proxy.stop')}</span></button>
                      <button className="btn btn-sm" disabled={busy !== null || coreRun !== undefined || !coreReady} title={coreReady ? undefined : t('proxy.notRunning')} onClick={() => void runCore('restart')}><RefreshCw size={ICON_SIZE['sm']} style={busy === 'restart' ? SPIN : undefined} /><span>{t('proxy.restart')}</span></button>
                    </div>
                    <div className="mihomo-core-action-group mihomo-core-binary-actions">
                      <button className="btn btn-sm" disabled={busy !== null || coreRun !== undefined || coreReady} title={coreReady ? t('proxy.stopFirst') : undefined} onClick={() => void runCore('install')}>
                        {coreRun && <Loader2 size={ICON_SIZE['sm']} style={SPIN} />}
                        <span>{installLabel()}</span>
                      </button>
                      {/* Pause / Resume / Restart / Cancel: the gateway sees the
                          stop, the bytes already fetched stay staged, and the next
                          attempt resumes from them (ADR-0022). Restart discards the
                          staged part and fetches from byte zero. */}
                      {mihomoTransferActions('mihomo:core')}
                    </div>
                  </div>
                </div>
                {/* Traffic policy and node selection are sibling decisions. On a
                    wide pane they sit side by side; the grid falls back to one
                    column before either control group becomes cramped. */}
                <div className="mihomo-general-grid">
                {/* Outbound mode + listening ports. `direct` is the quick kill switch
                    that keeps the core (and its subscription updates) alive while
                    traffic bypasses the tunnel; `rule` applies the generated MATCH
                    rule, which today equals `global`. The mode is applied live via the
                    controller, so switching never restarts the core — the ports are
                    baked into the generated config instead, which is why they are
                    editable only while the core is stopped. */}
                <div className="sub-card mihomo-settings-card">
                  <div style={sectionTitle}>
                    <Send size={ICON_SIZE['sm']} />
                    <span>{t('proxy.outboundSection')}</span>
                  </div>
                  <div className="mihomo-setting-block">
                    <label style={fieldLabel}>{t('proxy.routingModeLabel')}</label>
                    <SegGroup
                      value={mihomo.routingMode ?? 'rule'}
                      onChange={v => void changeRoutingMode(v as MihomoRoutingMode)}
                      options={[
                        { value: 'rule', label: t('proxy.routingRule') },
                        { value: 'global', label: t('proxy.routingGlobal') },
                        { value: 'direct', label: t('proxy.routingDirect') },
                      ]}
                    />
                    <div className="mihomo-setting-hint">{t('proxy.routingHint')}</div>
                    {coreReady && !routingPending && status?.liveRoutingMode && status.liveRoutingMode !== (mihomo.routingMode ?? 'rule') && (
                      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
                        {t('proxy.routingLiveMismatch', { live: t(`proxy.routing${status.liveRoutingMode === 'rule' ? 'Rule' : status.liveRoutingMode === 'global' ? 'Global' : 'Direct'}`) })}
                      </div>
                    )}
                  </div>
                  <div className="mihomo-port-grid">
                    <div>
                      <label style={fieldLabel}>{t('proxy.mixedPort')}</label>
                      <input
                        className="input"
                        type="number"
                        disabled={coreReady}
                        value={mihomo.mixedPort ?? DEFAULT_MIHOMO_MIXED_PORT}
                        onChange={e => patchMihomo({ mixedPort: Number(e.target.value) })}
                      />
                    </div>
                    <div>
                      <label style={fieldLabel}>{t('proxy.controllerPort')}</label>
                      <input
                        className="input"
                        type="number"
                        disabled={coreReady}
                        value={mihomo.controllerPort ?? DEFAULT_MIHOMO_CONTROLLER_PORT}
                        onChange={e => patchMihomo({ controllerPort: Number(e.target.value) })}
                      />
                    </div>
                  </div>
                  {coreReady && (
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.portsLocked')}</div>
                  )}
                </div>
                {/* Who picks the node. Applied by the generated config, so unlike
                    the outbound mode this one takes a save (and a core restart);
                    `url-test`/`fallback` also disable the console's own picker. */}
                <div className="sub-card mihomo-settings-card">
                  <div style={sectionTitle}>
                    <Network size={ICON_SIZE['sm']} />
                    <span>{t('proxy.tabNodes')}</span>
                  </div>
                  <div className="mihomo-setting-block">
                    <label style={fieldLabel}>{t('proxy.groupTypeLabel')}</label>
                    <SegGroup
                      value={mihomo.groupType ?? 'select'}
                      onChange={v => patchMihomo({ groupType: v as MihomoGroupType })}
                      options={[
                        { value: 'select', label: t('proxy.groupSelect') },
                        { value: 'url-test', label: t('proxy.groupUrlTest') },
                        { value: 'fallback', label: t('proxy.groupFallback') },
                      ]}
                    />
                    <div className="mihomo-setting-hint">{t('proxy.groupHint')}</div>
                  </div>
                  {(mihomo.groupType ?? 'select') !== 'select' && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                      <div>
                        <label style={fieldLabel}>{t('proxy.groupInterval')}</label>
                        <input
                          className="input"
                          type="number"
                          min={MIHOMO_GROUP_INTERVAL_MIN_SEC}
                          max={MIHOMO_GROUP_INTERVAL_MAX_SEC}
                          value={mihomo.groupInterval ?? DEFAULT_MIHOMO_GROUP_INTERVAL_SEC}
                          onChange={e => patchMihomo({ groupInterval: Number(e.target.value) })}
                        />
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginTop: 4 }}>
                          {t('proxy.groupIntervalHint', { sec: mihomo.groupInterval ?? DEFAULT_MIHOMO_GROUP_INTERVAL_SEC })}
                        </div>
                      </div>
                      {(mihomo.groupType ?? 'select') === 'url-test' && (
                        <div>
                          <label style={fieldLabel}>{t('proxy.groupTolerance')}</label>
                          <input
                            className="input"
                            type="number"
                            min={0}
                            max={MIHOMO_GROUP_TOLERANCE_MAX_MS}
                            value={mihomo.groupTolerance ?? DEFAULT_MIHOMO_GROUP_TOLERANCE_MS}
                            onChange={e => patchMihomo({ groupTolerance: Number(e.target.value) })}
                          />
                        </div>
                      )}
                    </div>
                  )}
                  {/* The health check does not only drive latency readouts: an
                      automatic group's own url-test uses this same URL, and the
                      generated provider health-check carries it too. That makes
                      it a basic setting, not a nodes-table filter. */}
                  <div className="mihomo-probe-setting">
                    <label style={fieldLabel}>{t('proxy.nodeTestUrl')}</label>
                    <div className="mihomo-probe-field">
                      <input
                        className="input"
                        style={{ flex: 1 }}
                        value={mihomo.testUrl ?? ''}
                        placeholder={DEFAULT_MIHOMO_TEST_URL}
                        spellCheck={false}
                        onChange={e => patchMihomo({ testUrl: e.target.value })}
                      />
                      {/* The probe surface is the nodes header's dialog: it is
                          about endpoints, the same current node and several
                          cards, not a settings field. Setting a winner here stays
                          a field edit, so the save that writes it is the
                          settings card's. */}
                      <button
                        className="btn"
                        onClick={() => { openEndpointTest(); setTab('nodes'); }}
                        style={{ flexShrink: 0, justifyContent: 'center', whiteSpace: 'nowrap' }}
                      >
                        <Activity size={ICON_SIZE['xs']} />
                        <span>{t('proxy.endpointTestBtn')}</span>
                      </button>
                    </div>
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginTop: '6px' }}>
                      {t('proxy.nodeTestUrlHint')}
                    </div>
                  </div>
                </div>
                </div>
                {/* Geo databases: GEOIP / GEOSITE rules read them from the core's
                    work dir. The core never updates them on its own — a failed
                    self-download kills it — and both the rule save and the core
                    start refuse a geo-rule config without them. Syncing is the
                    operator's explicit action on one of two routes, mirroring the
                    endpoint probe: the machine's own network (OS system proxy,
                    bypass list honoured) or the proxy core node. */}
                <div id="mihomo-geo-card" className="sub-card mihomo-geo-card" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                    <div style={sectionTitle}>
                      <Database size={ICON_SIZE['sm']} />
                      <span>{t('proxy.geoSyncTitle')}</span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'stretch', gap: '8px', flexWrap: 'wrap' }}>
                      <SegGroup
                        size="sm"
                        value={geoRoute}
                        onChange={v => setGeoRoute(v as MihomoGeoRoute)}
                        options={[
                          { value: 'machine', label: t('proxy.geoSyncRouteMachine') },
                          { value: 'node', label: t('proxy.geoSyncRouteNode'), title: coreReady ? undefined : t('proxy.geoSyncNodeNeedsCore') },
                        ]}
                      />
                      <button
                        className="btn btn-sm"
                        disabled={geoBusy || (geoRoute === 'node' && !coreReady)}
                        title={geoRoute === 'node' && !coreReady ? t('proxy.geoSyncNodeNeedsCore') : undefined}
                        onClick={() => void syncGeo()}
                      >
                        {geoBusy ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <RefreshCw size={ICON_SIZE['xs']} />}
                        <span>{t('proxy.geoSyncAction')}</span>
                      </button>
                    </div>
                  </div>
                  {(geo?.files ?? []).map(file => (
                    <div key={file.key} style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                      <span style={{ fontFamily: 'var(--font-mono)' }}>{file.file}</span>
                      <span>{file.exists ? `${(file.size / 1_048_576).toFixed(1)} MB` : t('proxy.geoFileMissing')}</span>
                      {file.exists && file.updatedAt ? <span>{t('proxy.geoUpdatedAt', { time: formatTimestamp(file.updatedAt) })}</span> : null}
                      {file.stale ? <span className="badge badge-warning">{t('proxy.geoStale')}</span> : null}
                    </div>
                  ))}
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                    <div>{t('proxy.geoSyncHint')}</div>
                    <div style={{ marginTop: 2 }}>
                      {geoRoute === 'node' && !coreReady
                        ? <span style={{ color: 'var(--accent-amber)' }}>{t('proxy.geoSyncNodeNeedsCore')}</span>
                        : t('proxy.geoSyncRouteHint')}
                    </div>
                  </div>
                  {((geoBusy && geoSyncRun) || geoSyncPaused) && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', flexWrap: 'wrap' }}>
                      {geoSyncRun && !geoSyncPaused && (
                        <>
                          <Loader2 size={ICON_SIZE['xs']} style={SPIN} />
                          <span>{t('proxy.geoSyncDownloading', { file: geoSyncRun.asset })}</span>
                          <span>
                            {geoSyncRun.total > 0
                              ? `${Math.min(100, Math.round((geoSyncRun.downloaded / geoSyncRun.total) * 100))}%`
                              : `${(geoSyncRun.downloaded / 1_048_576).toFixed(1)} MB`}
                          </span>
                        </>
                      )}
                      {geoSyncPaused && <span>{t('localModels.modelDownloadPaused')}</span>}
                      {mihomoTransferActions(`mihomo:geo:${geoRoute}`)}
                    </div>
                  )}
                </div>
                </div>
                {saveBar('proxy.saveHintCore')}
              </div>
    </>
  );
};
