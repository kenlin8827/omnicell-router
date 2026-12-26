import React from 'react';
import { Loader2, Play, SlidersHorizontal } from 'lucide-react';
import { ActionSegGroup } from '../../../components/ActionSegGroup';
import { Dialog } from '../../../components/Dialog';
import { DEFAULT_MIHOMO_TEST_URL } from '../../../lib/defaults';
import { DEFAULT_TEST_PRESET_IDS, EndpointLogo, ProbeStatus, SPIN, TEST_URL_PRESETS, endpointHost, fieldLabel, type ProbeRoute } from './shared';
import { useMihomoPanel } from './context';
import { ICON_SIZE } from '../../../lib/icon-size';

/** Endpoint reachability probe, opened from the nodes header and the Groups
 *  probe-URL row. Kept out of the side rail: it is a diagnostic about the
 *  current node / this machine, the same family as the node latency test and
 *  the IP purity dialog next to it. */
export const EndpointTestDialog: React.FC = () => {
  const {
    t, activeTestUrl, closeEndpointTest, coreReady, currentNode, customTestUrl, endpointTestOpen,
    openPresetManager, presetDraftIds, presetManagerOpen, probeEveryUrl, probeOf, probeRoute, probeUrl,
    savePresetSelection, setCustomTestUrl, setPresetDraftIds, setPresetManagerOpen, setProbeRoute, setTab,
    togglePresetDraft, urlBatch, visiblePresets,
  } = useMihomoPanel();

  if (!endpointTestOpen) return null;

  return (
    <Dialog
      title={t('proxy.endpointTestTitle')}
      onClose={closeEndpointTest}
      closeLabel={t('common.close')}
      width={860}
    >
      <div style={{ display: 'flex', alignItems: 'stretch', gap: '8px', flexWrap: 'wrap', minWidth: 0 }}>
        {/* The route switch is the diagnostic axis: `tunnel` proves node + URL
            together, `machine` shows what this machine's own egress (OS system
            proxy when set) makes of the same URL. Answers are kept per route,
            so switching back is free. It sits joined to the batch probe it
            selects the route for — the route changes nothing until a probe
            reads it. */}
        <ActionSegGroup
          ariaLabel={t('proxy.testRouteGroup')}
          value={probeRoute}
          onChange={v => setProbeRoute(v as ProbeRoute)}
          options={[
            { value: 'tunnel', label: t('proxy.testRouteTunnel') },
            { value: 'machine', label: t('proxy.testRouteMachine') },
          ]}
          actionLabel={urlBatch.running
            ? t('proxy.testUrlBatchRunning', { done: urlBatch.done, n: urlBatch.total })
            : t('proxy.testUrlBatch')}
          actionIcon={urlBatch.running ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <Play size={ICON_SIZE['xs']} />}
          onAction={() => void probeEveryUrl()}
          actionDisabled={(probeRoute === 'tunnel' && !coreReady) || urlBatch.running}
          actionTitle={probeRoute === 'tunnel' && !coreReady ? t('proxy.testNeedsCore') : undefined}
        />
        <button className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={openPresetManager}>
          <SlidersHorizontal size={ICON_SIZE['xs']} />
          <span>{t('proxy.testManagePresets')}</span>
        </button>
      </div>
      {probeRoute === 'tunnel' && (
        <div style={{ display: 'flex', gap: '8px 14px', flexWrap: 'wrap', alignItems: 'center', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
          <span>
            {t('proxy.testCurrentNode')}{' '}
            <strong style={{ color: 'var(--text)' }}>{currentNode?.name ?? '—'}</strong>
          </span>
        </div>
      )}
      {probeRoute === 'tunnel' && !coreReady && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>
          <span>{t('proxy.testNeedsCore')}</span>
          <button className="btn btn-sm" onClick={() => setTab('general')}>{t('proxy.tabGeneral')}</button>
        </div>
      )}
      {probeRoute === 'machine' && (
        <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>{t('proxy.testRouteMachineHint')}</div>
      )}
      {presetManagerOpen && (
        <Dialog
          title={t('proxy.testManageTitle')}
          subtitle={t('proxy.testManageHint')}
          onClose={() => setPresetManagerOpen(false)}
          closeLabel={t('common.close')}
          width={540}
          footerLeft={
            <button className="btn btn-sm" onClick={() => setPresetDraftIds([...DEFAULT_TEST_PRESET_IDS])}>
              {t('proxy.testManageReset')}
            </button>
          }
          footerRight={
            <>
              <button className="btn btn-sm" onClick={() => setPresetManagerOpen(false)}>{t('common.cancel')}</button>
              <button className="btn btn-sm btn-primary" onClick={savePresetSelection}>{t('common.save')}</button>
            </>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {TEST_URL_PRESETS.map(preset => (
              <label
                key={preset.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  padding: '6px 10px',
                  borderRadius: '6px',
                  border: '1px solid var(--divider)',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={presetDraftIds.includes(preset.id)}
                  onChange={e => togglePresetDraft(preset.id, e.target.checked)}
                  style={{ accentColor: 'var(--accent)' }}
                />
                <EndpointLogo mark={preset.logo} size={30} />
                <span style={{ minWidth: 0, flex: 1 }}>
                  <span style={{ display: 'block', fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)'}}>{preset.label}</span>
                  <span
                    title={preset.url}
                    style={{
                      display: 'block',
                      fontFamily: 'var(--font-mono)',
                      fontSize: 'var(--text-2xs)',
                      color: 'var(--text-dim)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >{endpointHost(preset.url)}</span>
                </span>
              </label>
            ))}
          </div>
        </Dialog>
      )}
      {/* One card per site: brand mark, host, its last outcome and the probe
          action. This dialog only probes — the probe URL is a settings field
          on the Groups tab. */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gap: '10px' }}>
        {visiblePresets.length === 0 && (
          <div style={{ gridColumn: '1 / -1', fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>
            {t('proxy.testPresetsEmpty')}
          </div>
        )}
        {visiblePresets.map(preset => {
          const probe = probeOf(preset.url);
          const inUse = preset.url === activeTestUrl;
          return (
            <div key={preset.url} className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                <EndpointLogo mark={preset.logo} />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)' }}>{preset.label}</div>
                  <div
                    title={preset.url}
                    style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  >{endpointHost(preset.url)}</div>
                </div>
                {inUse && <span className="badge badge-success">{t('proxy.testInUse')}</span>}
              </div>
              <ProbeStatus probe={probe} route={probeRoute} />
              <div>
                <button
                  className="btn btn-sm"
                  disabled={(probeRoute === 'tunnel' && !coreReady) || probe?.state === 'testing'}
                  title={probeRoute === 'tunnel' && !coreReady
                    ? t('proxy.testNeedsCore')
                    : probe?.state === 'testing' ? t('proxy.testUrlRunning') : undefined}
                  onClick={() => void probeUrl(preset.url)}
                >
                  {probe?.state === 'testing' ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <Play size={ICON_SIZE['xs']} />}
                  <span>{t('proxy.testUrlBtn')}</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>
      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', borderTop: '1px solid var(--divider)', paddingTop: '12px' }}>
        <label style={{ ...fieldLabel, marginBottom: 0 }}>{t('proxy.testCustomLabel')}</label>
        <input
          className="input"
          style={{ flex: 1, minWidth: 200 }}
          value={customTestUrl}
          placeholder={DEFAULT_MIHOMO_TEST_URL}
          spellCheck={false}
          onChange={e => setCustomTestUrl(e.target.value)}
        />
        <button
          className="btn btn-sm"
          disabled={(probeRoute === 'tunnel' && !coreReady) || !customTestUrl.trim() || probeOf(customTestUrl.trim())?.state === 'testing'}
          title={probeRoute === 'tunnel' && !coreReady
            ? t('proxy.testNeedsCore')
            : probeOf(customTestUrl.trim())?.state === 'testing' ? t('proxy.testUrlRunning') : undefined}
          onClick={() => void probeUrl(customTestUrl.trim())}
        >
          {probeOf(customTestUrl.trim())?.state === 'testing' ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <Play size={ICON_SIZE['xs']} />}
          <span>{t('proxy.testUrlBtn')}</span>
        </button>
      </div>
      {/* A typed address is not one of the cards, so without this line its
          probe has nowhere to land — a button that answers nothing reads as
          a dead control. */}
      {customTestUrl.trim() !== '' && <ProbeStatus probe={probeOf(customTestUrl.trim())} route={probeRoute} />}
      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.testCustomHint')}</div>
    </Dialog>
  );
};
