import React from 'react';
import { Activity, ArrowDown, ArrowUp, ArrowUpDown, Fingerprint, Gauge, Loader2, Plus } from 'lucide-react';
import { Combobox } from '../../../components/Combobox';
import { Dialog } from '../../../components/Dialog';
import { ScrollTable } from '../../../components/ScrollTable';
import { SearchInput } from '../../../components/SearchInput';
import { SegGroup } from '../../../components/SegGroup';
import { Switch } from '../../../components/Switch';
import { SecretInput } from '../../../components/SecretInput';
import { delayColor } from '../../../lib/delay';
import type { MihomoManualNodeType } from '../../../lib/api';
import { SPIN, fieldLabel, nodeSourceKey } from './shared';
import { optionList, type NodeDraft } from './node-draft';
import { IpPurityDialog } from './IpPurityDialog';
import { useMihomoPanel } from './context';
import { ICON_SIZE } from '../../../lib/icon-size';

/** The paste entry imports one OR MORE proxy definitions, so the example is a
 *  YAML list item — a single node belongs in the form. */
const NODE_PASTE_PLACEHOLDER = '- name: "node-1"\n  type: vless\n  server: example.com\n  port: 443\n  uuid: 00000000-0000-0000-0000-000000000000';

export const NodesTab: React.FC = () => {
  const {
    t, activeType, addNode, busy, coreReady, currentRowRef, delaySort, deletingNodeId, editNode, group, groups, groupType, mihomo,
    nodeBusy, nodeCatalog, nodeDialog, nodeFieldError, nodeSubmittable, nodeTest, nodes, openEndpointTest, openIpPurity, patchNodeDraft,
    probeNodeDraft, query, rawNodeForm, readingOf, refreshNodes, removeNode, saveNode, selectNode,
    setDelaySort, setGroup, setNodeDialog, setQuery, setSourceFilter, setTypeFilter, sortedNodes, sourceFilter,
    sourceLabel, sourceOptions, testAll, testNode, toastFailure, typeOptions,
  } = useMihomoPanel();
  const nodeDialogEdit = Boolean(nodeDialog?.id);
  /** The raw-mapping mode is only offered when it has something to edit: a
   *  pasted row carries its stored mapping, and a form-created row has none
   *  (an empty "raw" editor that can never save is not a mode). Adding always
   *  offers paste import — that is where a batch or a `proxies:` block enters. */
  const yamlModeAvailable = Boolean(nodeDialog && (!nodeDialog.id || nodeDialog.yaml));
  /** Paste import is the add-node YAML mode: multi-row by design, so the
   *  single-node direct-TCP probe (which takes exactly one mapping) is absent
   *  there; a saved node is tested from the node table instead. */
  const yamlPasteMode = Boolean(nodeDialog && !nodeDialog.id && nodeDialog.mode === 'yaml');
  return (
    <>
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '12px', flex: 1, minHeight: 0 }}>
            <div className="card-header" style={{ marginBottom: 0 }}>
              <div className="card-title"><span>{t('proxy.tabNodes')}</span></div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <button className="btn btn-sm btn-primary" disabled={nodeBusy} onClick={() => void addNode()}>
                  <Plus size={ICON_SIZE['sm']} />
                  <span>{t('proxy.nodeAdd')}</span>
                </button>
                <span aria-hidden="true" style={{ width: 1, height: 18, background: 'var(--divider)', margin: '0 2px' }} />
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!coreReady}
                  title={coreReady ? undefined : t('proxy.ipPurityNeedsCore')}
                  onClick={openIpPurity}
                >
                  <Fingerprint size={ICON_SIZE['xs']} />
                  <span>{t('proxy.ipPurityBtn')}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => openEndpointTest()}
                >
                  <Activity size={ICON_SIZE['xs']} />
                  <span>{t('proxy.endpointTestBtn')}</span>
                </button>
                <span aria-hidden="true" style={{ width: 1, height: 18, background: 'var(--divider)', margin: '0 2px' }} />
                <button className="btn btn-sm" disabled={busy !== null} onClick={() => void testAll()}>
                  {busy === 'test-all' ? <Loader2 size={ICON_SIZE['xs']} style={SPIN} /> : <Gauge size={ICON_SIZE['xs']} />}
                  <span>{t('proxy.nodeTestAll')}</span>
                </button>
              </div>
            </div>
            {!coreReady && <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>{t('proxy.notRunning')}</div>}
            {nodes.length === 0 && <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>{t('proxy.nodeEmpty')}</div>}
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <div style={{ minWidth: 220 }}>
                <Combobox
                  value={group}
                  onChange={value => {
                    setGroup(value);
                    void refreshNodes(value).catch(toastFailure);
                  }}
                  options={(groups.length ? groups : [{ name: group, type: 'Selector', now: '', all: [] }]).map(item => ({ value: item.name, label: item.name, meta: item.type }))}
                />
              </div>
              {sourceOptions.length > 1 && (
                <div style={{ minWidth: 200 }}>
                  <Combobox
                    value={sourceFilter}
                    onChange={setSourceFilter}
                    options={[
                      { value: '', label: t('proxy.nodeAllSources'), meta: String(nodes.length) },
                      ...sourceOptions.map(option => ({
                        value: option.key,
                        label: option.label,
                        meta: String(option.count),
                      })),
                    ]}
                  />
                </div>
              )}
              {typeOptions.length > 1 && (
                <div style={{ minWidth: 160 }}>
                  <Combobox
                    value={activeType}
                    onChange={setTypeFilter}
                    options={[
                      { value: '', label: t('proxy.nodeAllTypes'), meta: String(sourceFilter ? nodes.filter(node => nodeSourceKey(node.source) === sourceFilter).length : nodes.length) },
                      ...typeOptions.map(option => ({ value: option.type, label: option.type, meta: String(option.count) })),
                    ]}
                  />
                </div>
              )}
              <SearchInput value={query} onChange={setQuery} placeholder={t('proxy.nodeSearch')} />
            </div>
            {/* Every sibling column is nowrap or a fixed-width control, so without a
                floor the auto layout dumps all shrinkage on the node name and it wraps
                one character per line on a narrow screen (ScrollTable scrolls sideways
                below this width instead). 240px for the name is the readable minimum. */}
            <ScrollTable
              fill
              minWidth={900}
              columns={[
                { key: 'name', label: t('proxy.subName') },
                { key: 'type', label: t('proxy.nodeType'), width: 120 },
                { key: 'source', label: t('proxy.nodeSource'), width: 140 },
                {
                  key: 'delay',
                  label: (
                    <button
                      type="button"
                      className="th-sort"
                      onClick={() => setDelaySort(prev => (prev === 'asc' ? 'desc' : 'asc'))}
                      title={t('proxy.nodeSortDelay')}
                      aria-label={t('proxy.nodeSortDelay')}
                    >
                      <span>{t('proxy.nodeColDelay')}</span>
                      {delaySort === 'asc' ? <ArrowUp size={ICON_SIZE['xs']} /> : delaySort === 'desc' ? <ArrowDown size={ICON_SIZE['xs']} /> : <ArrowUpDown size={ICON_SIZE['xs']} />}
                    </button>
                  ),
                  width: 100,
                },
                { key: 'state', label: t('proxy.nodeSelected'), width: 90 },
                { key: 'actions', label: '', width: 300 },
              ]}
              empty={query ? t('common.noResults') : undefined}
            >
              {sortedNodes.map(node => {
                const reading = readingOf(node);
                return (
                <tr
                  key={node.name}
                  className={node.selected ? 'is-current' : undefined}
                  ref={node.selected ? currentRowRef : undefined}
                >
                  <td style={{ padding: '8px 10px', ...(node.selected ? { boxShadow: 'inset 2px 0 0 var(--accent)' } : {}) }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                      {node.selected && (
                        <span style={{ width: 7, height: 7, borderRadius: '50%', flexShrink: 0, background: 'var(--accent-emerald)', display: 'inline-block' }} />
                      )}
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{node.name}</span>
                    </div>
                  </td>
                  <td style={{ padding: '8px 10px', color: 'var(--text-dim)' }}>
                    {node.name === 'DIRECT'
                      ? t('proxy.direct')
                      : node.source.kind === 'group' && node.now
                        ? `${node.type} · ${node.now}`
                        : node.type}
                  </td>
                  <td style={{ padding: '8px 10px', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{sourceLabel(node.source)}</td>
                  <td style={{ padding: '8px 10px' }}>
                    <span style={{
                      display: 'inline-flex', alignItems: 'center', gap: '5px',
                      color: delayColor(reading),
                      fontWeight: node.selected ? 'var(--font-semibold)' : undefined,
                    }}>
                      {reading.state === 'testing' && <Loader2 size={ICON_SIZE['xs']} style={SPIN} />}
                      {reading.state === 'measured'
                        ? t('proxy.nodeDelay', { ms: reading.ms ?? 0 })
                        : reading.state === 'testing' ? t('proxy.nodeTesting')
                          : reading.state === 'timeout' ? t('proxy.nodeOffline')
                            : reading.state === 'error' ? t('proxy.nodeError')
                              : '—'}
                    </span>
                  </td>
                  <td style={{ padding: '8px 10px' }}>{node.selected ? <span className="badge badge-success">{t('proxy.nodeSelected')}</span> : <span style={{ color: 'var(--text-dim)' }} />}</td>
                  <td style={{ padding: '8px 10px' }}>
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'nowrap' }}>
                      <button
                        className="btn btn-sm"
                        disabled={busy !== null || node.selected || groupType !== 'select'}
                        title={groupType === 'select' ? undefined : t('proxy.nodePickAuto')}
                        onClick={() => void selectNode(node.name)}
                      >{t('proxy.nodeSelect')}</button>
                      <button className="btn btn-sm" disabled={busy !== null} onClick={() => void testNode(node.name, node.source.kind === 'subscription' ? node.source.id ?? undefined : undefined)}>
                        {busy === `test:${node.name}` && <Loader2 size={ICON_SIZE['xs']} style={SPIN} />}
                        <span>{t('proxy.nodeTest')}</span>
                      </button>
                      {node.manualId && (
                        <>
                          <button className="btn btn-sm" disabled={nodeBusy} onClick={() => void editNode(node.manualId!)}>{t('proxy.subEdit')}</button>
                          <button
                            className="btn btn-sm"
                            disabled={nodeBusy}
                            aria-busy={deletingNodeId === node.manualId}
                            onClick={() => {
                              const manual = (mihomo.manualNodes ?? []).find(item => item.id === node.manualId);
                              if (manual) void removeNode(manual);
                            }}
                          >
                            {deletingNodeId === node.manualId && <Loader2 size={ICON_SIZE['xs']} style={SPIN} />}
                            <span>{t('common.delete')}</span>
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
                );
              })}
            </ScrollTable>
              {nodeDialog && (
                <Dialog
                  title={nodeDialog.id ? t('proxy.nodeEdit') : t('proxy.nodeAdd')}
                  closeLabel={t('common.close')}
                  onClose={() => { if (!nodeBusy) setNodeDialog(null); }}
                  closeDisabled={nodeBusy}
                  width={560}
                  footerLeft={yamlPasteMode ? undefined : (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <button
                        className="btn"
                        disabled={nodeBusy || nodeTest.state === 'running' || (nodeDialog.mode === 'yaml'
                          ? !nodeDialog.yaml.trim()
                          : !nodeDialog.server.trim() || !Number(nodeDialog.port))}
                        onClick={() => void probeNodeDraft()}
                        style={{ flexShrink: 0, minWidth: 112, justifyContent: 'center', whiteSpace: 'nowrap' }}
                      >
                        {nodeTest.state === 'running' && <Loader2 size={ICON_SIZE['xs']} style={SPIN} />}
                        <span>{nodeTest.state === 'running' ? t('proxy.tcpProbeRunning') : t('proxy.tcpProbe')}</span>
                      </button>
                      {nodeTest.state === 'ok' && (
                        <span style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-emerald)' }}>{t('proxy.tcpOk', { ms: nodeTest.ms ?? 0 })}</span>
                      )}
                      {nodeTest.state === 'fail' && (
                        <span style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-rose)' }}>{t('proxy.tcpFail', { error: nodeTest.error ?? '' })}</span>
                      )}
                    </div>
                  )}
                  footerRight={
                    <>
                      <button className="btn" disabled={nodeBusy} onClick={() => setNodeDialog(null)}>{t('common.cancel')}</button>
                      <button className="btn btn-primary" disabled={nodeBusy || !nodeSubmittable} onClick={() => void saveNode()}>
                        {t('common.save')}
                      </button>
                    </>
                  }
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    {yamlModeAvailable && (
                      <SegGroup
                        value={nodeDialog.mode}
                        onChange={value => patchNodeDraft({ mode: value as 'form' | 'yaml' })}
                        options={[
                          { value: 'form', label: t('proxy.nodeModeForm') },
                          { value: 'yaml', label: t(nodeDialogEdit ? 'proxy.nodeModeRaw' : 'proxy.nodeModePaste') },
                        ]}
                      />
                    )}
                    {nodeDialog.mode === 'yaml' ? (
                      <div>
                        <label style={fieldLabel}>{t(nodeDialogEdit ? 'proxy.nodeModeRaw' : 'proxy.nodeModePaste')}</label>
                        <textarea
                          className="input"
                          value={nodeDialog.yaml}
                          onChange={e => patchNodeDraft({ yaml: e.target.value })}
                          rows={12}
                          spellCheck={false}
                          style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', resize: 'vertical', lineHeight: 'var(--leading-normal)'}}
                          placeholder={NODE_PASTE_PLACEHOLDER}
                        />
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginTop: '6px', lineHeight: 'var(--leading-normal)'}}>{t(nodeDialogEdit ? 'proxy.nodeRawHint' : 'proxy.nodePasteHint')}</div>
                      </div>
                    ) : (
                    <>
                    {nodeFieldError && (
                      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-rose)' }}>{nodeFieldError.message}</div>
                    )}
                    {nodeDialog.unmodeled.length > 0 && (
                      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                        {t('proxy.nodeUnmodeled', { keys: nodeDialog.unmodeled.join(', ') })}
                      </div>
                    )}
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 160px', gap: '8px' }}>
                      <div>
                        <label style={fieldLabel}>{t('proxy.subName')}</label>
                        <input className="input" value={nodeDialog.name} onChange={e => patchNodeDraft({ name: e.target.value })} />
                      </div>
                      <div>
                        <label style={fieldLabel}>{t('proxy.nodeType')}</label>
                        {rawNodeForm ? (
                          <input className="input" value={nodeDialog.type} disabled />
                        ) : (
                          <Combobox
                            value={nodeDialog.type}
                            onChange={value => patchNodeDraft({ type: value as MihomoManualNodeType })}
                            options={optionList(nodeCatalog?.protocols)}
                          />
                        )}
                      </div>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 120px', gap: '8px' }}>
                      <div>
                        <label style={fieldLabel}>{t('proxy.nodeServer')}</label>
                        <input className="input" value={nodeDialog.server} onChange={e => patchNodeDraft({ server: e.target.value })} placeholder="example.com" />
                      </div>
                      <div>
                        <label style={fieldLabel}>{t('proxy.nodePort')}</label>
                        <input className="input" type="number" value={nodeDialog.port} onChange={e => patchNodeDraft({ port: e.target.value })} />
                      </div>
                    </div>
                    {!rawNodeForm && (
                    <>
                    {nodeDialog.type === 'ss' && (
                      <>
                        <div>
                          <label style={fieldLabel}>{t('proxy.nodeCipher')}</label>
                          <Combobox value={nodeDialog.cipher} onChange={value => patchNodeDraft({ cipher: value })} options={optionList(nodeCatalog?.enums.ssCiphers)} />
                        </div>
                        <div>
                          <label style={fieldLabel}>{t('proxy.nodePassword')}</label>
                          <SecretInput value={nodeDialog.password} onChange={value => patchNodeDraft({ password: value })} />
                        </div>
                        <div>
                          <label style={fieldLabel}>{t('proxy.nodePlugin')}</label>
                          <Combobox
                            value={nodeDialog.plugin}
                            onChange={value => patchNodeDraft({ plugin: value, pluginMode: '', pluginHost: '', pluginPath: '' })}
                            options={[{ value: '', label: t('proxy.nodeOptionNone') }, ...optionList(nodeCatalog?.enums.ssPlugins)]}
                          />
                        </div>
                        {nodeDialog.plugin === 'obfs' && (
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                            <div>
                              <label style={fieldLabel}>{t('proxy.nodePluginMode')}</label>
                              <Combobox value={nodeDialog.pluginMode} onChange={value => patchNodeDraft({ pluginMode: value })} options={optionList(nodeCatalog?.enums.obfsModes)} />
                            </div>
                            <div>
                              <label style={fieldLabel}>{t('proxy.nodePluginHost')}</label>
                              <input className="input" value={nodeDialog.pluginHost} onChange={e => patchNodeDraft({ pluginHost: e.target.value })} placeholder="example.com" />
                            </div>
                          </div>
                        )}
                        {nodeDialog.plugin === 'v2ray-plugin' && (
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                            <div>
                              <label style={fieldLabel}>{t('proxy.nodePluginHost')}</label>
                              <input className="input" value={nodeDialog.pluginHost} onChange={e => patchNodeDraft({ pluginHost: e.target.value })} placeholder="example.com" />
                            </div>
                            <div>
                              <label style={fieldLabel}>{t('proxy.nodePluginPath')}</label>
                              <input className="input" value={nodeDialog.pluginPath} onChange={e => patchNodeDraft({ pluginPath: e.target.value })} placeholder="/" />
                            </div>
                          </div>
                        )}
                        {nodeDialog.plugin === 'v2ray-plugin' && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <Switch checked={nodeDialog.pluginTls} onChange={value => patchNodeDraft({ pluginTls: value })} ariaLabel={t('proxy.nodePluginTls')} />
                            <span style={{ fontSize: 'var(--text-sm)' }}>{t('proxy.nodePluginTls')}</span>
                          </div>
                        )}
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <Switch checked={nodeDialog.udp} onChange={value => patchNodeDraft({ udp: value })} ariaLabel={t('proxy.nodeUdp')} />
                          <span style={{ fontSize: 'var(--text-sm)' }}>{t('proxy.nodeUdp')}</span>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 160px', gap: '8px', alignItems: 'center' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-sm)' }}>
                            <Switch checked={nodeDialog.tfo} onChange={value => patchNodeDraft({ tfo: value })} ariaLabel={t('proxy.nodeTfo')} />
                            <span>{t('proxy.nodeTfo')}</span>
                          </label>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeIpVersion')}</label>
                            <Combobox
                              value={nodeDialog.ipVersion}
                              onChange={value => patchNodeDraft({ ipVersion: value })}
                              options={[{ value: '', label: t('proxy.nodeOptionNone') }, ...optionList(nodeCatalog?.enums.ipVersions)]}
                            />
                          </div>
                        </div>
                      </>
                    )}
                    {(nodeDialog.type === 'vmess' || nodeDialog.type === 'vless') && (
                      <>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 120px', gap: '8px' }}>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeUuid')}</label>
                            <input className="input" value={nodeDialog.uuid} onChange={e => patchNodeDraft({ uuid: e.target.value })} placeholder="00000000-0000-0000-0000-000000000000" />
                          </div>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeNetwork')}</label>
                            <Combobox
                              value={nodeDialog.network}
                              onChange={value => patchNodeDraft({ network: value as NodeDraft['network'] })}
                              options={optionList(nodeCatalog?.enums.networks)}
                            />
                          </div>
                        </div>
                        {nodeDialog.type === 'vmess' && (
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                            <div>
                              <label style={fieldLabel}>{t('proxy.nodeAlterId')}</label>
                              <input className="input" type="number" value={nodeDialog.alterId} onChange={e => patchNodeDraft({ alterId: e.target.value })} />
                            </div>
                            <div>
                              <label style={fieldLabel}>{t('proxy.nodeVmessCipher')}</label>
                              <Combobox value={nodeDialog.vmessCipher} onChange={value => patchNodeDraft({ vmessCipher: value })} options={optionList(nodeCatalog?.enums.vmessCiphers)} />
                            </div>
                          </div>
                        )}
                        {nodeDialog.type === 'vless' && (
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeFlow')}</label>
                            <input className="input" value={nodeDialog.flow} onChange={e => patchNodeDraft({ flow: e.target.value })} placeholder="xtls-rprx-vision" />
                          </div>
                        )}
                        {nodeDialog.network === 'ws' && (
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                            <div>
                              <label style={fieldLabel}>{t('proxy.nodeWsPath')}</label>
                              <input className="input" value={nodeDialog.wsPath} onChange={e => patchNodeDraft({ wsPath: e.target.value })} placeholder="/" />
                            </div>
                            <div>
                              <label style={fieldLabel}>{t('proxy.nodeWsHost')}</label>
                              <input className="input" value={nodeDialog.wsHost} onChange={e => patchNodeDraft({ wsHost: e.target.value })} placeholder="example.com" />
                            </div>
                          </div>
                        )}
                        {nodeDialog.network === 'grpc' && (
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeGrpcService')}</label>
                            <input className="input" value={nodeDialog.grpcServiceName} onChange={e => patchNodeDraft({ grpcServiceName: e.target.value })} />
                          </div>
                        )}
                        {nodeDialog.network === 'h2' && (
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                            <div>
                              <label style={fieldLabel}>{t('proxy.nodeH2Host')}</label>
                              <input className="input" value={nodeDialog.h2Host} onChange={e => patchNodeDraft({ h2Host: e.target.value })} placeholder="example.com" />
                            </div>
                            <div>
                              <label style={fieldLabel}>{t('proxy.nodeH2Path')}</label>
                              <input className="input" value={nodeDialog.h2Path} onChange={e => patchNodeDraft({ h2Path: e.target.value })} placeholder="/" />
                            </div>
                          </div>
                        )}
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <Switch checked={nodeDialog.tls} onChange={value => patchNodeDraft({ tls: value })} ariaLabel={t('proxy.nodeTls')} />
                          <span style={{ fontSize: 'var(--text-sm)' }}>{t('proxy.nodeTls')}</span>
                        </div>
                        <div>
                          <label style={fieldLabel}>{t('proxy.nodeSni')}</label>
                          <input className="input" value={nodeDialog.sni} onChange={e => patchNodeDraft({ sni: e.target.value })} placeholder="example.com" />
                        </div>
                        {nodeDialog.type === 'vless' && (
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                            <div>
                              <label style={fieldLabel}>{t('proxy.nodeRealityPublicKey')}</label>
                              <input className="input" value={nodeDialog.realityPublicKey} onChange={e => patchNodeDraft({ realityPublicKey: e.target.value })} placeholder="REALITY public key" />
                            </div>
                            <div>
                              <label style={fieldLabel}>{t('proxy.nodeRealityShortId')}</label>
                              <input className="input" value={nodeDialog.realityShortId} onChange={e => patchNodeDraft({ realityShortId: e.target.value })} placeholder="short-id" />
                            </div>
                          </div>
                        )}
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 160px', gap: '8px' }}>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeAlpn')}</label>
                            <input className="input" value={nodeDialog.alpn} onChange={e => patchNodeDraft({ alpn: e.target.value })} placeholder="h2, http/1.1" />
                          </div>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeFingerprint')}</label>
                            <Combobox value={nodeDialog.clientFingerprint} onChange={value => patchNodeDraft({ clientFingerprint: value })} options={optionList(nodeCatalog?.enums.fingerprints)} />
                          </div>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 160px', gap: '8px', alignItems: 'center' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-sm)' }}>
                            <Switch checked={nodeDialog.tfo} onChange={value => patchNodeDraft({ tfo: value })} ariaLabel={t('proxy.nodeTfo')} />
                            <span>{t('proxy.nodeTfo')}</span>
                          </label>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeIpVersion')}</label>
                            <Combobox
                              value={nodeDialog.ipVersion}
                              onChange={value => patchNodeDraft({ ipVersion: value })}
                              options={[{ value: '', label: t('proxy.nodeOptionNone') }, ...optionList(nodeCatalog?.enums.ipVersions)]}
                            />
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '16px', flexWrap: 'wrap' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-sm)' }}>
                            <Switch checked={nodeDialog.skipCertVerify} onChange={value => patchNodeDraft({ skipCertVerify: value })} ariaLabel={t('proxy.nodeSkipCertVerify')} />
                            <span>{t('proxy.nodeSkipCertVerify')}</span>
                          </label>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-sm)' }}>
                            <Switch checked={nodeDialog.udp} onChange={value => patchNodeDraft({ udp: value })} ariaLabel={t('proxy.nodeUdp')} />
                            <span>{t('proxy.nodeUdp')}</span>
                          </label>
                        </div>
                      </>
                    )}
                    {nodeDialog.type === 'trojan' && (
                      <>
                        <div>
                          <label style={fieldLabel}>{t('proxy.nodePassword')}</label>
                          <SecretInput value={nodeDialog.password} onChange={value => patchNodeDraft({ password: value })} />
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeNetwork')}</label>
                            <Combobox
                              value={nodeDialog.network}
                              onChange={value => patchNodeDraft({ network: value as NodeDraft['network'] })}
                              options={optionList(nodeCatalog?.enums.networks).filter(option => option.value !== 'h2')}
                            />
                          </div>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeSni')}</label>
                            <input className="input" value={nodeDialog.sni} onChange={e => patchNodeDraft({ sni: e.target.value })} placeholder="example.com" />
                          </div>
                        </div>
                        {nodeDialog.network === 'ws' && (
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                            <div>
                              <label style={fieldLabel}>{t('proxy.nodeWsPath')}</label>
                              <input className="input" value={nodeDialog.wsPath} onChange={e => patchNodeDraft({ wsPath: e.target.value })} placeholder="/" />
                            </div>
                            <div>
                              <label style={fieldLabel}>{t('proxy.nodeWsHost')}</label>
                              <input className="input" value={nodeDialog.wsHost} onChange={e => patchNodeDraft({ wsHost: e.target.value })} placeholder="example.com" />
                            </div>
                          </div>
                        )}
                        {nodeDialog.network === 'grpc' && (
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeGrpcService')}</label>
                            <input className="input" value={nodeDialog.grpcServiceName} onChange={e => patchNodeDraft({ grpcServiceName: e.target.value })} />
                          </div>
                        )}
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 160px', gap: '8px' }}>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeAlpn')}</label>
                            <input className="input" value={nodeDialog.alpn} onChange={e => patchNodeDraft({ alpn: e.target.value })} placeholder="h2, http/1.1" />
                          </div>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeFingerprint')}</label>
                            <Combobox value={nodeDialog.clientFingerprint} onChange={value => patchNodeDraft({ clientFingerprint: value })} options={optionList(nodeCatalog?.enums.fingerprints)} />
                          </div>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 160px', gap: '8px', alignItems: 'center' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-sm)' }}>
                            <Switch checked={nodeDialog.tfo} onChange={value => patchNodeDraft({ tfo: value })} ariaLabel={t('proxy.nodeTfo')} />
                            <span>{t('proxy.nodeTfo')}</span>
                          </label>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeIpVersion')}</label>
                            <Combobox
                              value={nodeDialog.ipVersion}
                              onChange={value => patchNodeDraft({ ipVersion: value })}
                              options={[{ value: '', label: t('proxy.nodeOptionNone') }, ...optionList(nodeCatalog?.enums.ipVersions)]}
                            />
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '16px', flexWrap: 'wrap' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-sm)' }}>
                            <Switch checked={nodeDialog.skipCertVerify} onChange={value => patchNodeDraft({ skipCertVerify: value })} ariaLabel={t('proxy.nodeSkipCertVerify')} />
                            <span>{t('proxy.nodeSkipCertVerify')}</span>
                          </label>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-sm)' }}>
                            <Switch checked={nodeDialog.udp} onChange={value => patchNodeDraft({ udp: value })} ariaLabel={t('proxy.nodeUdp')} />
                            <span>{t('proxy.nodeUdp')}</span>
                          </label>
                        </div>
                      </>
                    )}
                    {nodeDialog.type === 'hysteria2' && (
                      <>
                        <div>
                          <label style={fieldLabel}>{t('proxy.nodePassword')}</label>
                          <SecretInput value={nodeDialog.password} onChange={value => patchNodeDraft({ password: value })} />
                        </div>
                        <div>
                          <label style={fieldLabel}>{t('proxy.nodeSni')}</label>
                          <input className="input" value={nodeDialog.sni} onChange={e => patchNodeDraft({ sni: e.target.value })} placeholder="example.com" />
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeObfs')}</label>
                            <Combobox
                              value={nodeDialog.obfs}
                              onChange={value => patchNodeDraft({ obfs: value, obfsPassword: '' })}
                              options={[{ value: '', label: t('proxy.nodeOptionNone') }, { value: 'salamander', label: 'salamander' }]}
                            />
                          </div>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeObfsPassword')}</label>
                            <SecretInput value={nodeDialog.obfsPassword} onChange={value => patchNodeDraft({ obfsPassword: value })} disabled={nodeDialog.obfs !== 'salamander'} />
                          </div>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeUp')}</label>
                            <input className="input" value={nodeDialog.up} onChange={e => patchNodeDraft({ up: e.target.value })} placeholder="100 Mbps" />
                          </div>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeDown')}</label>
                            <input className="input" value={nodeDialog.down} onChange={e => patchNodeDraft({ down: e.target.value })} placeholder="100 Mbps" />
                          </div>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodePorts')}</label>
                            <input className="input" value={nodeDialog.ports} onChange={e => patchNodeDraft({ ports: e.target.value })} placeholder="443,1000-2000" />
                          </div>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeIpVersion')}</label>
                            <Combobox
                              value={nodeDialog.ipVersion}
                              onChange={value => patchNodeDraft({ ipVersion: value })}
                              options={[{ value: '', label: t('proxy.nodeOptionNone') }, ...optionList(nodeCatalog?.enums.ipVersions)]}
                            />
                          </div>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 160px', gap: '8px' }}>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeAlpn')}</label>
                            <input className="input" value={nodeDialog.alpn} onChange={e => patchNodeDraft({ alpn: e.target.value })} placeholder="h3" />
                          </div>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-sm)', paddingTop: '18px' }}>
                            <Switch checked={nodeDialog.skipCertVerify} onChange={value => patchNodeDraft({ skipCertVerify: value })} ariaLabel={t('proxy.nodeSkipCertVerify')} />
                            <span>{t('proxy.nodeSkipCertVerify')}</span>
                          </label>
                        </div>
                      </>
                    )}
                    {(nodeDialog.type === 'http' || nodeDialog.type === 'socks5') && (
                      <>
                        <div>
                          <label style={fieldLabel}>{t('proxy.nodeUsername')}</label>
                          <input className="input" autoComplete="off" value={nodeDialog.username} onChange={e => patchNodeDraft({ username: e.target.value })} />
                        </div>
                        <div>
                          <label style={fieldLabel}>{t('proxy.nodePassword')}</label>
                          <SecretInput value={nodeDialog.password} onChange={value => patchNodeDraft({ password: value })} />
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <Switch checked={nodeDialog.tls} onChange={value => patchNodeDraft({ tls: value })} ariaLabel={t('proxy.nodeTls')} />
                          <span style={{ fontSize: 'var(--text-sm)' }}>{t('proxy.nodeTls')}</span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <Switch checked={nodeDialog.skipCertVerify} onChange={value => patchNodeDraft({ skipCertVerify: value })} ariaLabel={t('proxy.nodeSkipCertVerify')} />
                          <span style={{ fontSize: 'var(--text-sm)' }}>{t('proxy.nodeSkipCertVerify')}</span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <Switch checked={nodeDialog.udp} onChange={value => patchNodeDraft({ udp: value })} ariaLabel={t('proxy.nodeUdp')} />
                          <span style={{ fontSize: 'var(--text-sm)' }}>{t('proxy.nodeUdp')}</span>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 160px', gap: '8px', alignItems: 'center' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-sm)' }}>
                            <Switch checked={nodeDialog.tfo} onChange={value => patchNodeDraft({ tfo: value })} ariaLabel={t('proxy.nodeTfo')} />
                            <span>{t('proxy.nodeTfo')}</span>
                          </label>
                          <div>
                            <label style={fieldLabel}>{t('proxy.nodeIpVersion')}</label>
                            <Combobox
                              value={nodeDialog.ipVersion}
                              onChange={value => patchNodeDraft({ ipVersion: value })}
                              options={[{ value: '', label: t('proxy.nodeOptionNone') }, ...optionList(nodeCatalog?.enums.ipVersions)]}
                            />
                          </div>
                        </div>
                      </>
                    )}
                    </>
                    )}
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
                      {rawNodeForm ? t('proxy.nodeRawFormHint') : t('proxy.nodeHint')}
                    </div>
                    </>
                    )}
                    {/* Rendered in both single-node modes: the footer button exists in both,
                        and its verb is deliberately NOT the endpoint connectivity
                        dialog's — the socket leaves this host directly, never
                        through the proxy, so a green answer here must not be read
                        as "this node carries traffic". Paste import has no such
                        button (it accepts a batch), so its hint is absent too. */}
                    {!yamlPasteMode && (
                      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
                        {t('proxy.tcpProbeHint')}
                      </div>
                    )}
                  </div>
                </Dialog>
              )}
          </div>
          <IpPurityDialog />
    </>
  );
};
