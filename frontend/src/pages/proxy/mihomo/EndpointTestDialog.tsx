import React from 'react';
import { AlertTriangle, Info, Loader2, Play, SlidersHorizontal } from 'lucide-react';
import { Combobox } from '../../../components/Combobox';
import { Dialog } from '../../../components/Dialog';
import { SegGroup } from '../../../components/SegGroup';
import { DEFAULT_MIHOMO_TEST_URL } from '../../../lib/defaults';
import { EndpointLogo, ProbeStatus, SPIN, endpointHost, fieldLabel, type ProbeRoute } from './shared';
import { TestSiteManagerDialog } from './TestSiteManagerDialog';
import { useMihomoPanel } from './context';
import { ICON_SIZE } from '../../../lib/icon-size';

/** Endpoint reachability probe — ONE dialog shared by every entry point: the
 *  nodes header button, the per-group probe button on each group card in
 *  Groups (which opens it already scoped to that group), and the General
 *  shortcut. The group picker stays inside so the scope can be changed without
 *  closing and reopening from another entry. */
export const EndpointTestDialog: React.FC = () => {
  const {
    t, activeTestUrl, closeEndpointTest, coreReady, currentNode, customSites, customTestUrl, endpointTestOpen, group,
    groups, presetManagerOpen, probeEveryUrl, probeOf, probeRoute, probeUrl, refreshNodes, saveTestSites,
    setCustomTestUrl, setGroup, setPresetManagerOpen, setProbeRoute, setTab, toastFailure, urlBatch,
    visibleSiteIds, visibleSites,
  } = useMihomoPanel();

  if (!endpointTestOpen) return null;

  // One option per live proxy group (main + custom). With the core down the
  // live list is empty, so the picker still names the configured group.
  const groupOptions = (groups.length > 0 ? groups : [{ name: group, type: '', now: '', all: [] }])
    .map(item => ({ value: item.name, label: item.name, meta: item.type || undefined }));

  return (
    <Dialog
      title={t('proxy.endpointTestTitle')}
      // Preset management is a dialog-level setting (which cards the grid
      // shows), not a probe action — it lives in the title bar beside the close
      // control, so the body row is left to the route switch and its one
      // primary action.
      headerActions={
        <button className="btn" onClick={() => setPresetManagerOpen(true)}>
          <SlidersHorizontal size={ICON_SIZE['sm']} />
          <span>{t('proxy.testManagePresets')}</span>
        </button>
      }
      onClose={closeEndpointTest}
      closeLabel={t('common.close')}
      width={860}
    >
      {/* One toolbar: the SCOPE selectors on the left (route, and under the
          tunnel route the group whose current node is probed) and the batch
          probe that rides them closing the row at the right edge. Keeping
          scope and action on one line is what stops the header reading as a
          stack of unrelated floating rows. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px 12px', flexWrap: 'wrap', minWidth: 0 }}>
        {/* The route switch is the diagnostic axis: `tunnel` proves node + URL
            together, `machine` shows what this machine's own egress (OS system
            proxy when set) makes of the same URL. Answers are kept per route,
            so switching back is free. */}
        <div role="group" aria-label={t('proxy.testRouteGroup')}>
        <SegGroup
          size="md"
          value={probeRoute}
          onChange={v => setProbeRoute(v as ProbeRoute)}
          options={[
            { value: 'tunnel', label: t('proxy.testRouteTunnel') },
            { value: 'machine', label: t('proxy.testRouteMachine') },
          ]}
        />
        </div>
        {probeRoute === 'tunnel' && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', minWidth: 0 }}>
            {/* Every proxy group has its own current node, so the tunnel probe
                names the group it rides: picking another group re-scopes both
                the current-node readout and the probes below, whose answers
                stay keyed per group. Disabled while a batch runs — half a
                batch on one group and half on another would make the progress
                count lie. */}
            <span style={{ whiteSpace: 'nowrap' }}>{t('proxy.testProbeGroup')}</span>
            <div style={{ width: 168, flex: '0 1 168px', minWidth: 0 }}>
              <Combobox
                ariaLabel={t('proxy.testProbeGroup')}
                value={group}
                disabled={!coreReady || urlBatch.running}
                onChange={value => {
                  setGroup(value);
                  void refreshNodes(value).catch(toastFailure);
                }}
                options={groupOptions}
              />
            </div>
          </span>
        )}
        {probeRoute === 'tunnel' && currentNode && (
          <span
            title={`${t('proxy.testCurrentNode')} ${currentNode.name}`}
            style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', minWidth: 0, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          >
            {t('proxy.testCurrentNode')}{' '}
            <strong style={{ color: 'var(--text)' }}>{currentNode.name}</strong>
          </span>
        )}
        <button
          type="button"
          className="btn btn-primary"
          style={{ marginLeft: 'auto' }}
          disabled={(probeRoute === 'tunnel' && !coreReady) || urlBatch.running}
          title={probeRoute === 'tunnel' && !coreReady ? t('proxy.testNeedsCore') : undefined}
          onClick={() => void probeEveryUrl()}
        >
          {urlBatch.running ? <Loader2 size={ICON_SIZE['sm']} style={SPIN} /> : <Play size={ICON_SIZE['sm']} />}
          <span>
            {urlBatch.running
              ? t('proxy.testUrlBatchRunning', { done: urlBatch.done, n: urlBatch.total })
              : t('proxy.testUrlBatch')}
          </span>
        </button>
      </div>
      {probeRoute === 'tunnel' && !coreReady && (
        <div className="endpoint-notice endpoint-notice--warn">
          <AlertTriangle size={ICON_SIZE['sm']} />
          <span style={{ flex: 1, minWidth: 0 }}>{t('proxy.testNeedsCore')}</span>
          <button className="btn btn-sm" onClick={() => setTab('general')}>{t('proxy.tabGeneral')}</button>
        </div>
      )}
      {probeRoute === 'machine' && (
        <div className="endpoint-notice">
          <Info size={ICON_SIZE['sm']} />
          <span style={{ minWidth: 0 }}>{t('proxy.testRouteMachineHint')}</span>
        </div>
      )}
      {presetManagerOpen && (
        <TestSiteManagerDialog
          visibleIds={visibleSiteIds}
          customSites={customSites}
          onClose={() => setPresetManagerOpen(false)}
          onSave={saveTestSites}
        />
      )}
      {/* One card per site: brand mark, host, its last outcome and the probe
          action. This dialog only probes — the probe URL is a settings field
          on the Groups tab. */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gap: '10px' }}>
        {visibleSites.length === 0 && (
          <div style={{ gridColumn: '1 / -1', fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>
            {t('proxy.testPresetsEmpty')}
          </div>
        )}
        {visibleSites.map(site => {
          const probe = probeOf(site.url);
          const inUse = site.url === activeTestUrl;
          return (
            <div key={site.id} className="sub-card" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                <EndpointLogo mark={site.logo} />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 'var(--font-semibold)', fontSize: 'var(--text-md)' }}>{site.label}</div>
                  <div
                    title={site.url}
                    style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  >{endpointHost(site.url)}</div>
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
                  onClick={() => void probeUrl(site.url)}
                >
                  {probe?.state === 'testing' ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <Play size={ICON_SIZE['xs']} />}
                  <span>{t('proxy.testUrlBtn')}</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {/* Custom target: the divider separates "sites the dialog ships with"
          from "your own address", and the hint sits inside the same block so
          it reads as that field's caption instead of a stray footer. */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', borderTop: '1px solid var(--divider)', paddingTop: '12px' }}>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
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
            className="btn"
            disabled={(probeRoute === 'tunnel' && !coreReady) || !customTestUrl.trim() || probeOf(customTestUrl.trim())?.state === 'testing'}
            title={probeRoute === 'tunnel' && !coreReady
              ? t('proxy.testNeedsCore')
              : probeOf(customTestUrl.trim())?.state === 'testing' ? t('proxy.testUrlRunning') : undefined}
            onClick={() => void probeUrl(customTestUrl.trim())}
          >
            {probeOf(customTestUrl.trim())?.state === 'testing' ? <Loader2 size={ICON_SIZE['sm']} style={SPIN} /> : <Play size={ICON_SIZE['sm']} />}
            <span>{t('proxy.testUrlBtn')}</span>
          </button>
        </div>
        {/* A typed address is not one of the cards, so without this line its
            probe has nowhere to land — a button that answers nothing reads as
            a dead control. */}
        {customTestUrl.trim() !== '' && <ProbeStatus probe={probeOf(customTestUrl.trim())} route={probeRoute} />}
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.testCustomHint')}</div>
      </div>
    </Dialog>
  );
};
