import React from 'react';
import { Loader2, Plus, RefreshCw } from 'lucide-react';
import { Combobox } from '../../../components/Combobox';
import { Dialog } from '../../../components/Dialog';
import { Switch } from '../../../components/Switch';
import { DEFAULT_MIHOMO_SUB_INTERVAL_SEC } from '../../../lib/defaults';
import { fmtDur, formatTimestamp } from '../../../lib/format';
import { SPIN, fieldLabel } from './shared';
import { useMihomoPanel } from './context';
import { ICON_SIZE } from '../../../lib/icon-size';

export const SubscriptionsTab: React.FC = () => {
  const {
    t, addSub, busy, editSub, newSub, providerById, refreshAll, refreshOne, removeSub, saveSubEdit,
    setEditSub, setNewSub, subProxyOptions, subs, toggleSub,
  } = useMihomoPanel();
  return (
          <>
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '14px', flex: 1, minHeight: 0 }}>
            <div className="card-header" style={{ marginBottom: 0 }}>
              <div className="card-title"><span>{t('proxy.tabSubscriptions')}</span></div>
              <button className="btn btn-sm" disabled={busy !== null} onClick={() => void refreshAll()}>
                <RefreshCw size={ICON_SIZE['sm']} style={busy === 'refresh-all' ? SPIN : undefined} />
                <span>{t('proxy.subRefreshAll')}</span>
              </button>
            </div>
            {/* Create-only panel. Editing is per row (see below): one form
                could not tell "add" and "edit" apart, and the enable switch
                was buried inside it instead of sitting on the row it governs. */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.4fr 1fr 120px auto', gap: '8px', alignItems: 'end' }}>
              <div>
                <label style={fieldLabel}>{t('proxy.subName')}</label>
                <input className="input" value={newSub.name} onChange={e => setNewSub({ ...newSub, name: e.target.value })} />
              </div>
              <div>
                <label style={fieldLabel}>{t('proxy.subUrl')}</label>
                <input className="input" value={newSub.url} onChange={e => setNewSub({ ...newSub, url: e.target.value })} placeholder="https://" />
              </div>
              <div>
                <label style={fieldLabel}>{t('proxy.subProxy')}</label>
                <Combobox
                  value={newSub.proxy}
                  onChange={value => setNewSub({ ...newSub, proxy: value })}
                  options={subProxyOptions}
                  clearable
                />
              </div>
              <div>
                <label style={fieldLabel}>{t('proxy.subInterval')}</label>
                <input className="input" type="number" value={newSub.interval} onChange={e => setNewSub({ ...newSub, interval: e.target.value })} />
              </div>
              <button className="btn btn-primary" disabled={busy !== null || !newSub.name.trim() || !newSub.url.trim()} onClick={() => void addSub()}>
                <Plus size={ICON_SIZE['sm']} />
                <span>{t('proxy.subAdd')}</span>
              </button>
            </div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.subIntervalHint')}</div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.subProxyHint')}</div>
            {subs.length === 0 ? (
              <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>{t('proxy.subEmpty')}</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', minHeight: 0, overflowY: 'auto' }}>
                {subs.map(sub => {
                  const info = providerById.get(sub.id);
                  // '' when the provider never fetched (the client drops Go's
                  // 0001-01-01 zero time) — the label is omitted, never rendered
                  // as an epoch artifact.
                  const updated = formatTimestamp(info?.updatedAt);
                  const enabled = sub.enabled !== false;
                  return (
                    <div key={sub.id} style={{ border: '1px solid var(--divider)', borderRadius: '8px', padding: '10px 12px', display: 'flex', justifyContent: 'space-between', gap: '12px', alignItems: 'center', opacity: enabled ? 1 : 0.6 }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)'}}>
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{sub.name}</span>
                          {enabled ? null : <span className="badge">{t('proxy.subDisabled')}</span>}
                        </div>
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{sub.url}</div>
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', marginTop: '4px' }}>
                          {typeof info?.nodeCount === 'number' ? t('proxy.subNodes', { count: info.nodeCount }) : t('proxy.subNever')}
                          {enabled ? ` · ${t('proxy.subAutoEvery', { every: fmtDur((sub.interval ?? DEFAULT_MIHOMO_SUB_INTERVAL_SEC) * 1000, t) })}` : null}
                          {updated ? (
                            <>
                              {' · '}
                              <span title={info?.updatedAt}>{t('proxy.subUpdated', { time: updated })}</span>
                            </>
                          ) : null}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: '6px', flexShrink: 0, alignItems: 'center' }}>
                        {/* Enable/disable is a one-click state flip on the row
                            itself, not something you open the edit form for.
                            Default `md` (30px) keeps it level with the row's
                            `.btn-sm` actions; `sm` is the micro inline switch. */}
                        <Switch checked={enabled} ariaLabel={t('proxy.subEnabled')} disabled={busy !== null} onChange={v => void toggleSub(sub, v)} />
                        <button
                          className="btn btn-sm"
                          disabled={busy !== null}
                          onClick={() => setEditSub({ id: sub.id, name: sub.name, url: sub.url, interval: String(sub.interval ?? DEFAULT_MIHOMO_SUB_INTERVAL_SEC), proxy: sub.proxy ?? '', enabled })}
                        >
                          {t('proxy.subEdit')}
                        </button>
                        <button className="btn btn-sm" disabled={busy !== null} onClick={() => void refreshOne(sub.id)}>{t('proxy.subRefresh')}</button>
                        <button className="btn btn-sm" disabled={busy !== null} aria-busy={busy === `delete:${sub.id}`} onClick={() => void removeSub(sub)}>
                          {busy === `delete:${sub.id}` && <Loader2 size={ICON_SIZE['xs']} style={SPIN} />}
                          <span>{t('proxy.subDelete')}</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          {editSub && (
            <Dialog
              title={t('proxy.subEdit')}
              width={560}
              closeLabel={t('common.close')}
              onClose={() => { if (busy !== 'sub') setEditSub(null); }}
              closeDisabled={busy === 'sub'}
              footerLeft={
                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-sm)' }}>
                  <Switch checked={editSub.enabled} onChange={v => setEditSub({ ...editSub, enabled: v })} />
                  <span>{t('proxy.subEnabled')}</span>
                </label>
              }
              footerRight={
                <>
                  <button className="btn" disabled={busy === 'sub'} onClick={() => setEditSub(null)}>{t('common.cancel')}</button>
                  <button className="btn btn-primary" disabled={busy === 'sub' || !editSub.name.trim() || !editSub.url.trim()} onClick={() => void saveSubEdit()}>
                    {t('common.save')}
                  </button>
                </>
              }
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div>
                  <label style={fieldLabel}>{t('proxy.subName')}</label>
                  <input className="input" value={editSub.name} onChange={e => setEditSub({ ...editSub, name: e.target.value })} />
                </div>
                <div>
                  <label style={fieldLabel}>{t('proxy.subUrl')}</label>
                  <input className="input" value={editSub.url} onChange={e => setEditSub({ ...editSub, url: e.target.value })} />
                </div>
                <div>
                  <label style={fieldLabel}>{t('proxy.subProxy')}</label>
                  <Combobox
                    value={editSub.proxy}
                    onChange={value => setEditSub({ ...editSub, proxy: value })}
                    options={editSub.proxy && !subProxyOptions.some(option => option.value === editSub.proxy)
                    // A stored name the live list cannot offer (core stopped,
                    // provider removed) stays visible instead of reading as empty.
                    ? [...subProxyOptions, { value: editSub.proxy, label: editSub.proxy, meta: t('proxy.subProxyMissing') }]
                    : subProxyOptions}
                    clearable
                  />
                </div>
                <div>
                  <label style={fieldLabel}>{t('proxy.subInterval')}</label>
                  <input className="input" type="number" value={editSub.interval} onChange={e => setEditSub({ ...editSub, interval: e.target.value })} />
                </div>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>{t('proxy.subIntervalHint')}</div>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>{t('proxy.subProxyHint')}</div>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>{t('proxy.subEnabledHint')}</div>
              </div>
            </Dialog>
          )}
          </>
  );
};
