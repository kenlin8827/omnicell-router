import React, { useEffect, useState } from 'react';
import { Copy, Download, Eye, ListPlus, Loader2, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { Combobox } from '../../../components/Combobox';
import { Dialog } from '../../../components/Dialog';
import { ScrollTable } from '../../../components/ScrollTable';
import { SegGroup } from '../../../components/SegGroup';
import { ActionSegGroup } from '../../../components/ActionSegGroup';
import { Switch } from '../../../components/Switch';
import { useConfirm } from '../../../components/ConfirmProvider';
import { cancelTransfer, resumeTransfer } from '../../../lib/transferStore';
import {
  type MihomoGeoRoute,
  type MihomoRuleProvider,
  type MihomoRuleProviderBehavior,
  type MihomoRuleProviderFileInfo,
  type MihomoRuleProviderFormat,
  type MihomoRuleSetContentPage,
  type MihomoRuleTarget,
} from '../../../lib/api';
import { ICON_SIZE } from '../../../lib/icon-size';
import { MIHOMO_RULE_PROVIDERS_MAX } from '../../../lib/defaults';
import { RULE_CELL, RULES_CARD_HEADER, SPIN, fieldLabel, formatSize } from './shared';
import { RuleSetCatalogDialog } from './RuleSetCatalogDialog';
import { useMihomoPanel } from './context';

const BEHAVIOR_OPTIONS: { value: MihomoRuleProviderBehavior; label: string }[] = [
  { value: 'domain', label: 'domain' },
  { value: 'ipcidr', label: 'ipcidr' },
  { value: 'classical', label: 'classical' },
];
const FORMAT_OPTIONS: { value: MihomoRuleProviderFormat; label: string }[] = [
  { value: 'mrs', label: 'mrs' },
  { value: 'yaml', label: 'yaml' },
  { value: 'text', label: 'text' },
];

interface ProviderDraft {
  id: string;
  name: string;
  behavior: MihomoRuleProviderBehavior;
  format: MihomoRuleProviderFormat;
  url: string;
}
const emptyDraft = (): ProviderDraft => ({ id: '', name: '', behavior: 'domain', format: 'mrs', url: '' });

/** The offline rule-set manager: provider CRUD, catalog picker, NDJSON sync
 *  and the paged content viewer for a downloaded provider. */
export const RuleSetsView: React.FC<{ active: boolean }> = ({ active }) => {
  const confirm = useConfirm();
  const {
    t, busy, coreReady, customRules, customRulesDirty, customRulesValid, mihomo,
    ruleProviders, ruleSetRoute, setRuleSetRoute, ruleSetBusy, ruleTargetOptions,
    ruleSyncRun, ruleSyncPaused, activeRuleSetTransferId,
    refreshRuleProviders, syncRuleProviders, quickAddRuleSetRule,
    createRuleProvider, updateRuleProvider, deleteRuleProvider, deletingRuleProviderId,
    ruleSetViewOpen, ruleSetViewProvider,
    ruleSetContent, ruleSetContentQuery, setRuleSetContentQuery, setRuleSetContentOffset,
    ruleSetContentLoading, ruleSetContentError, openRuleSetContent, closeRuleSetContent, copyRuleSetPage,
  } = useMihomoPanel();

  const [editOpen, setEditOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<MihomoRuleProviderFileInfo | null>(null);
  const [draft, setDraft] = useState<ProviderDraft>(emptyDraft());
  const [deleteInUse, setDeleteInUse] = useState<MihomoRuleProviderFileInfo | null>(null);
  const [quickRuleProvider, setQuickRuleProvider] = useState<MihomoRuleProviderFileInfo | null>(null);
  const [quickTarget, setQuickTarget] = useState<MihomoRuleTarget>('PROXY');
  const [quickPosition, setQuickPosition] = useState<'top' | 'bottom'>('top');

  const [catalogOpen, setCatalogOpen] = useState(false);

  useEffect(() => {
    if (active) void refreshRuleProviders();
  }, [active, refreshRuleProviders]);

  const routeNeedsCore = ruleSetRoute === 'node' && !coreReady;
  const downloading = ruleSyncRun !== undefined || activeRuleSetTransferId !== undefined;

  const isReferenced = (id: string): boolean =>
    customRules.some(rule => rule.type === 'RULE-SET' && rule.payload === id)
    || (mihomo.rules ?? []).some(rule => rule.type === 'RULE-SET' && rule.payload === id);

  const savedTargetsFor = (id: string): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const rule of mihomo.rules ?? []) {
      if (rule.type === 'RULE-SET' && rule.payload === id && !seen.has(rule.target)) {
        seen.add(rule.target);
        out.push(rule.target);
      }
    }
    return out;
  };

  const draftOnlyTargetsFor = (id: string): string[] => {
    const saved = new Set(savedTargetsFor(id));
    const seen = new Set<string>();
    const out: string[] = [];
    for (const rule of customRules) {
      if (rule.type === 'RULE-SET' && rule.payload === id && !saved.has(rule.target) && !seen.has(rule.target)) {
        seen.add(rule.target);
        out.push(rule.target);
      }
    }
    return out;
  };

  const openQuickRule = (provider: MihomoRuleProviderFileInfo) => {
    setQuickRuleProvider(provider);
    setQuickTarget('PROXY');
    setQuickPosition('top');
  };

  const quickExistingTargets = quickRuleProvider
    ? Array.from(new Set(
      customRules
        .filter(rule => rule.type === 'RULE-SET' && rule.payload === quickRuleProvider.id)
        .map(rule => rule.target),
    ))
    : [];

  const duplicateExact = quickRuleProvider !== null
    && customRules.some(
      rule => rule.type === 'RULE-SET'
        && rule.payload === quickRuleProvider.id
        && rule.target === quickTarget,
    );

  const submitQuickRule = async (applyNow: boolean) => {
    if (!quickRuleProvider || duplicateExact) return;
    const ok = await quickAddRuleSetRule(quickRuleProvider.id, quickTarget, {
      position: quickPosition,
      applyNow,
    });
    if (ok) setQuickRuleProvider(null);
  };

  const openAdd = () => {
    setEditTarget(null);
    setDraft(emptyDraft());
    setEditOpen(true);
  };
  const openEdit = (provider: MihomoRuleProviderFileInfo) => {
    setEditTarget(provider);
    setDraft({
      id: provider.id,
      name: provider.name,
      behavior: provider.behavior,
      format: provider.format,
      url: provider.url,
    });
    setEditOpen(true);
  };

  const draftValid = draft.name.trim().length > 0
    && /^https?:\/\//i.test(draft.url.trim())
    && (editTarget ? true : /^[A-Za-z0-9_-]{1,64}$/.test(draft.id.trim()))
    && !(draft.format === 'mrs' && draft.behavior === 'classical');

  const submitEdit = async () => {
    if (!draftValid) return;
    const base: MihomoRuleProvider = {
      id: draft.id.trim(),
      name: draft.name.trim(),
      behavior: draft.behavior,
      format: draft.format,
      url: draft.url.trim(),
    };
    const ok = editTarget
      ? await updateRuleProvider(editTarget.id, { ...base, enabled: editTarget.enabled })
      : await createRuleProvider(base);
    if (ok) setEditOpen(false);
  };

  const toggleEnabled = (provider: MihomoRuleProviderFileInfo) => {
    void updateRuleProvider(provider.id, {
      name: provider.name,
      behavior: provider.behavior,
      format: provider.format,
      url: provider.url,
      enabled: !provider.enabled,
    });
  };

  const requestDelete = async (provider: MihomoRuleProviderFileInfo) => {
    if (isReferenced(provider.id)) {
      setDeleteInUse(provider);
      return;
    }
    const ok = await confirm({
      title: `${t('common.delete')} · ${provider.name || provider.id}`,
      description: `${provider.name || provider.id} (${provider.id})`,
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (ok) void deleteRuleProvider(provider.id);
  };

  const openCatalog = () => setCatalogOpen(true);

  const content: MihomoRuleSetContentPage | null = ruleSetContent;
  const pageStart = content && content.filtered > 0 ? content.offset + 1 : 0;
  const pageEnd = content ? Math.min(content.offset + content.entries.length, content.filtered) : 0;

  const atLimit = ruleProviders.length >= MIHOMO_RULE_PROVIDERS_MAX;
  return (
    <>
      <div
        className="card"
        style={{ display: active ? 'flex' : 'none', flexDirection: 'column', gap: '10px', flex: 1, minHeight: 0 }}
      >
        <div className="card-header" style={RULES_CARD_HEADER}>
          <div className="card-title">
            <span>{t('proxy.ruleSetTitle')}</span>
            {ruleProviders.length > 0 && <span className="badge">{ruleProviders.length}</span>}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            {/* The route is not a standalone mode toggle: it is where the one
                sync action dials from. Route first, action second — pick the
                route, then commit the sync it governs — in one frame. */}
            <ActionSegGroup
              ariaLabel={t('proxy.ruleSetSyncGroup')}
              value={ruleSetRoute}
              onChange={v => setRuleSetRoute(v as MihomoGeoRoute)}
              options={[
                { value: 'machine', label: t('proxy.geoSyncRouteMachine') },
                { value: 'node', label: t('proxy.geoSyncRouteNode'), title: coreReady ? undefined : t('proxy.geoSyncNodeNeedsCore') },
              ]}
              actionLabel={t('proxy.ruleSetSyncAll')}
              actionIcon={downloading
                ? <Loader2 size={ICON_SIZE['sm']} style={SPIN} />
                : <RefreshCw size={ICON_SIZE['sm']} />}
              onAction={() => syncRuleProviders(undefined, true, ruleSetRoute)}
              actionDisabled={ruleSetBusy || downloading || routeNeedsCore || ruleProviders.length === 0}
              actionTitle={routeNeedsCore ? t('proxy.geoSyncNodeNeedsCore') : undefined}
            />
            <button className="btn btn-sm" disabled={ruleSetBusy || atLimit} onClick={openCatalog}>
              <Download size={ICON_SIZE['sm']} />
              <span>{t('proxy.ruleSetAddCatalog')}</span>
            </button>
            <button className="btn btn-sm" disabled={ruleSetBusy || atLimit} onClick={openAdd}>
              <Plus size={ICON_SIZE['sm']} />
              <span>{t('proxy.ruleSetAddCustom')}</span>
            </button>
          </div>
        </div>
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
          {t('proxy.ruleSetHint')}
        </div>
        {downloading && activeRuleSetTransferId && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)', flexWrap: 'wrap' }}>
            {ruleSyncRun && !ruleSyncPaused && (
              <>
                <Loader2 size={ICON_SIZE['sm']} style={SPIN} />
                <span>
                  {t('proxy.ruleSetDownloading', { file: ruleSyncRun.asset || '…' })}
                  {' '}
                  {ruleSyncRun.total > 0
                    ? `${Math.min(100, Math.round((ruleSyncRun.downloaded / ruleSyncRun.total) * 100))}%`
                    : `${(ruleSyncRun.downloaded / 1_048_576).toFixed(1)} MB`}
                </span>
              </>
            )}
            {ruleSyncPaused && (
              <>
                <span>{t('localModels.modelDownloadPaused')}</span>
                <button className="btn btn-sm" onClick={() => resumeTransfer(activeRuleSetTransferId)}>
                  {t('localModels.modelDownloadResume')}
                </button>
              </>
            )}
            <button className="btn btn-sm" onClick={() => cancelTransfer(activeRuleSetTransferId)}>{t('common.cancel')}</button>
          </div>
        )}
        {ruleProviders.length === 0 ? (
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>{t('proxy.ruleSetEmpty')}</div>
        ) : (
          <ScrollTable
            fill
            minWidth={800}
            columns={[
              { key: 'name', label: t('proxy.ruleSetColName') },
              { key: 'kind', label: t('proxy.ruleSetColKind'), width: 150 },
              { key: 'status', label: t('proxy.ruleSetColStatus'), width: 200 },
              { key: 'act', label: '', width: 212, align: 'right' },
            ]}
            style={{ flex: '1 1 auto', minHeight: 0 }}
          >
            {ruleProviders.map(provider => {
              const savedTargets = savedTargetsFor(provider.id);
              const draftOnlyTargets = draftOnlyTargetsFor(provider.id);
              const quickDisabled = ruleSetBusy || busy !== null || !provider.enabled || !provider.exists;
              const quickTitle = !provider.enabled
                ? t('proxy.ruleSetQuickRuleNeedEnabled')
                : !provider.exists
                  ? t('proxy.ruleSetQuickRuleNeedDownload')
                  : t('proxy.ruleSetQuickRule');
  return (
              <tr key={provider.id}>
                <td style={RULE_CELL}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }}>
                    <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)' }}>
                      {provider.name || provider.id}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
                      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                        {provider.id}
                      </span>
                      {savedTargets.map(target => (
                        <span key={`saved-${target}`} className="badge badge-info">
                          → {target}
                        </span>
                      ))}
                      {draftOnlyTargets.map(target => (
                        <span key={`draft-${target}`} className="badge badge-warning">
                          → {target} ({t('proxy.unsaved')})
                        </span>
                      ))}
                    </div>
                  </div>
                </td>
                <td style={RULE_CELL}>
                  <span className="badge">{provider.behavior}</span>
                  <span className="badge" style={{ marginLeft: 4 }}>{provider.format}</span>
                </td>
                <td style={RULE_CELL}>
                  {provider.exists ? (
                    <span
                      title={provider.updatedAt ? new Date(provider.updatedAt).toLocaleString() : undefined}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}
                    >
                      {formatSize(provider.size)}
                      {provider.stale && <span className="badge badge-warning">{t('proxy.geoStale')}</span>}
                    </span>
                  ) : (
                    <span style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>
                      {t('proxy.ruleSetMissingShort')}
                    </span>
                  )}
                </td>
                <td style={RULE_CELL}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px', justifyContent: 'flex-end' }}>
                    <Switch
                      checked={provider.enabled}
                      disabled={ruleSetBusy}
                      ariaLabel={provider.enabled ? t('proxy.ruleSetEnabled') : t('proxy.ruleSetDisabled')}
                      onChange={() => toggleEnabled(provider)}
                    />
                    <button
                      className="btn btn-sm"
                      disabled={downloading || routeNeedsCore}
                      title={t('proxy.geoSyncAction')}
                      aria-label={t('proxy.geoSyncAction')}
                      onClick={() => syncRuleProviders(provider.id, true, ruleSetRoute)}
                    >
                      <Download size={ICON_SIZE['sm']} />
                    </button>
                    <button
                      className="btn btn-sm"
                      disabled={quickDisabled}
                      title={quickTitle}
                      aria-label={t('proxy.ruleSetQuickRule')}
                      onClick={() => openQuickRule(provider)}
                    >
                      <ListPlus size={ICON_SIZE['sm']} />
                    </button>
                    <button
                      className="btn btn-sm"
                      disabled={!provider.exists}
                      title={t('proxy.ruleSetView')}
                      aria-label={t('proxy.ruleSetView')}
                      onClick={() => openRuleSetContent(provider)}
                    >
                      <Eye size={ICON_SIZE['sm']} />
                    </button>
                    <button
                      className="btn btn-sm"
                      disabled={ruleSetBusy}
                      title={t('proxy.ruleSetEdit')}
                      aria-label={t('proxy.ruleSetEdit')}
                      onClick={() => openEdit(provider)}
                    >
                      <Pencil size={ICON_SIZE['sm']} />
                    </button>
                    <button
                      className="btn btn-sm"
                      disabled={ruleSetBusy}
                      aria-busy={deletingRuleProviderId === provider.id}
                      title={t('common.delete')}
                      aria-label={t('common.delete')}
                      onClick={() => void requestDelete(provider)}
                    >
                      {deletingRuleProviderId === provider.id ? <Loader2 size={ICON_SIZE['sm']} style={SPIN} /> : <Trash2 size={ICON_SIZE['sm']} />}
                    </button>
                  </div>
                </td>
              </tr>
              );
            })}
          </ScrollTable>
        )}
      </div>

      {editOpen && (
        <Dialog
          title={editTarget ? t('proxy.ruleSetEdit') : t('proxy.ruleSetAddCustom')}
          onClose={() => setEditOpen(false)}
          closeLabel={t('common.close')}
          width={560}
          footerRight={
            <>
              <button className="btn" onClick={() => setEditOpen(false)}>{t('common.cancel')}</button>
              <button className="btn btn-primary" disabled={ruleSetBusy || !draftValid} onClick={() => void submitEdit()}>
                {t('common.save')}
              </button>
            </>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <label style={fieldLabel}>{t('proxy.ruleSetId')}</label>
              <input
                className="input"
                value={draft.id}
                disabled={Boolean(editTarget)}
                spellCheck={false}
                onChange={e => setDraft(prev => ({ ...prev, id: e.target.value }))}
              />
            </div>
            <div>
              <label style={fieldLabel}>{t('proxy.ruleSetColName')}</label>
              <input
                className="input"
                value={draft.name}
                onChange={e => setDraft(prev => ({ ...prev, name: e.target.value }))}
              />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
              <div>
                <label style={fieldLabel}>{t('proxy.ruleSetBehavior')}</label>
                <Combobox
                  value={draft.behavior}
                  onChange={v => {
                    const nextBehavior = v as MihomoRuleProviderBehavior;
                    setDraft(prev => ({
                      ...prev,
                      behavior: nextBehavior,
                      format: nextBehavior === 'classical' && prev.format === 'mrs' ? 'yaml' : prev.format,
                    }));
                  }}
                  options={BEHAVIOR_OPTIONS}
                />
              </div>
              <div>
                <label style={fieldLabel}>{t('proxy.ruleSetFormat')}</label>
                <Combobox
                  value={draft.format}
                  onChange={v => setDraft(prev => ({ ...prev, format: v as MihomoRuleProviderFormat }))}
                  options={FORMAT_OPTIONS.filter(opt => !(opt.value === 'mrs' && draft.behavior === 'classical'))}
                />
              </div>
            </div>
            <div>
              <label style={fieldLabel}>{t('proxy.ruleSetUrl')}</label>
              <input
                className="input"
                value={draft.url}
                spellCheck={false}
                placeholder="https://"
                onChange={e => setDraft(prev => ({ ...prev, url: e.target.value }))}
              />
            </div>
          </div>
        </Dialog>
      )}

      {deleteInUse && (
        <Dialog
          title={t('proxy.ruleSetDeleteInUseTitle')}
          onClose={() => setDeleteInUse(null)}
          closeLabel={t('common.close')}
          width={460}
          footerRight={
            <>
              <button className="btn" onClick={() => setDeleteInUse(null)}>{t('common.cancel')}</button>
              <button
                className="btn btn-danger"
                disabled={ruleSetBusy}
                onClick={() => {
                  const target = deleteInUse;
                  setDeleteInUse(null);
                  void deleteRuleProvider(target.id, true);
                }}
              >
                {t('common.delete')}
              </button>
            </>
          }
        >
          <div style={{ fontSize: 'var(--text-sm)', lineHeight: 'var(--leading-normal)' }}>
            {t('proxy.ruleSetDeleteInUseBody', { id: deleteInUse.id })}
          </div>
        </Dialog>
      )}

      {quickRuleProvider && (
        <Dialog
          title={t('proxy.ruleSetQuickRuleTitle')}
          subtitle={(
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span>{quickRuleProvider.name || quickRuleProvider.id}</span>
              <span style={{ fontFamily: 'var(--font-mono)' }}>RULE-SET,{quickRuleProvider.id}</span>
            </span>
          )}
          onClose={() => setQuickRuleProvider(null)}
          closeLabel={t('common.close')}
          closeDisabled={busy !== null}
          width={480}
          footerRight={
            <>
              <button className="btn" disabled={busy !== null} onClick={() => setQuickRuleProvider(null)}>
                {t('common.cancel')}
              </button>
              <button
                className="btn"
                disabled={busy !== null || duplicateExact}
                onClick={() => void submitQuickRule(false)}
              >
                {t('proxy.ruleSetQuickRuleDraft')}
              </button>
              <button
                className="btn btn-primary"
                disabled={busy !== null || duplicateExact || !customRulesValid}
                onClick={() => void submitQuickRule(true)}
              >
                {t('proxy.ruleSetQuickRuleApply')}
              </button>
            </>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <label style={fieldLabel}>{t('proxy.rulesTarget')}</label>
              <Combobox
                value={quickTarget}
                onChange={v => setQuickTarget(v as MihomoRuleTarget)}
                options={ruleTargetOptions}
              />
            </div>
            <div>
              <label style={fieldLabel}>{t('proxy.ruleSetQuickRulePosition')}</label>
              <SegGroup
                size="sm"
                value={quickPosition}
                onChange={v => setQuickPosition(v as 'top' | 'bottom')}
                options={[
                  { value: 'top', label: t('proxy.ruleSetQuickRulePosTop') },
                  { value: 'bottom', label: t('proxy.ruleSetQuickRulePosBottom') },
                ]}
              />
            </div>
            {quickExistingTargets.length > 0 && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                {t('proxy.ruleSetQuickRuleExisting', { targets: quickExistingTargets.join(', ') })}
              </div>
            )}
            {duplicateExact && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)', lineHeight: 'var(--leading-normal)' }}>
                {t('proxy.ruleSetQuickRuleDuplicate')}
              </div>
            )}
            {customRulesDirty && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)', lineHeight: 'var(--leading-normal)' }}>
                {t('proxy.ruleSetQuickRuleDirtyHint')}
              </div>
            )}
            {!customRulesValid && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)', lineHeight: 'var(--leading-normal)' }}>
                {t('proxy.rulesPayloadRequired')}
              </div>
            )}
          </div>
        </Dialog>
      )}

      {catalogOpen && <RuleSetCatalogDialog onClose={() => setCatalogOpen(false)} />}

      {ruleSetViewOpen && ruleSetViewProvider && (
        <Dialog
          title={ruleSetViewProvider.name || ruleSetViewProvider.id}
          subtitle={(
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontFamily: 'var(--font-mono)' }}>{content?.file || ruleSetViewProvider.id}</span>
              <span className="badge">{ruleSetViewProvider.behavior}</span>
              <span className="badge">{ruleSetViewProvider.format}</span>
              {content && <span>{formatSize(content.size)}</span>}
            </span>
          )}
          onClose={closeRuleSetContent}
          closeLabel={t('common.close')}
          width={720}
          footerRight={
            <>
              <button
                className="btn"
                disabled={!content || content.entries.length === 0}
                onClick={() => void copyRuleSetPage()}
              >
                <Copy size={ICON_SIZE['sm']} />
                <span>{t('proxy.ruleSetViewCopy')}</span>
              </button>
              <button className="btn" onClick={closeRuleSetContent}>{t('common.close')}</button>
            </>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <input
              className="input"
              value={ruleSetContentQuery}
              placeholder={t('proxy.ruleSetViewSearch')}
              onChange={e => {
                setRuleSetContentQuery(e.target.value);
              }}
            />
            {ruleSetContentError && (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-rose)' }}>{ruleSetContentError}</div>
            )}
            {ruleSetContentLoading && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                <Loader2 size={ICON_SIZE['sm']} style={SPIN} />
                <span>{t('common.loading')}</span>
              </div>
            )}
            {content && (
              <>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                  {t('proxy.ruleSetViewSummary', { total: content.total, shown: content.entries.length, filtered: content.filtered })}
                </div>
                {content.entries.length === 0 ? (
                  <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>{t('proxy.ruleSetViewEmpty')}</div>
                ) : (
                  <div style={{ maxHeight: '44vh', overflowY: 'auto', border: '1px solid var(--card-border)', borderRadius: 8, padding: '6px 10px', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', lineHeight: 'var(--leading-relaxed)' }}>
                    {content.entries.map((entry, idx) => (
                      <div key={`${content.offset + idx}-${entry}`} style={{ display: 'grid', gridTemplateColumns: '52px 1fr', gap: 8, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                        <span style={{ color: 'var(--text-dim)', userSelect: 'none', textAlign: 'right' }}>{content.offset + idx + 1}</span>
                        <span>{entry}</span>
                      </div>
                    ))}
                  </div>
                )}
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', justifyContent: 'flex-end' }}>
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                    {pageStart}–{pageEnd} / {content.filtered}
                  </span>
                  <button
                    className="btn btn-sm"
                    disabled={ruleSetContentLoading || content.offset === 0}
                    onClick={() => setRuleSetContentOffset(Math.max(0, content.offset - content.limit))}
                  >
                    {t('proxy.ruleSetViewPrev')}
                  </button>
                  <button
                    className="btn btn-sm"
                    disabled={ruleSetContentLoading || content.offset + content.entries.length >= content.filtered}
                    onClick={() => setRuleSetContentOffset(content.offset + content.limit)}
                  >
                    {t('proxy.ruleSetViewNext')}
                  </button>
                </div>
              </>
            )}
          </div>
        </Dialog>
      )}
    </>
  );
};
