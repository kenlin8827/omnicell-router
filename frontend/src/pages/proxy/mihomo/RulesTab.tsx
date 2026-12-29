import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, Crosshair, Download, Loader2, Plus, RefreshCw, RotateCcw, Save, Sparkles, Trash2 } from 'lucide-react';
import { Combobox } from '../../../components/Combobox';
import { Dialog } from '../../../components/Dialog';
import { InfoTip } from '../../../components/InfoTip';
import { ScrollTable } from '../../../components/ScrollTable';
import { SegGroup } from '../../../components/SegGroup';
import { cancelTransfer, resumeTransfer } from '../../../lib/transferStore';
import type { MihomoGeoRoute, MihomoRuleTarget, MihomoRuleType } from '../../../lib/api';
import { RULE_CELL, RULE_PAYLOADS, RULE_TYPE_OPTIONS, RULES_CARD_HEADER, SPIN, fieldLabel } from './shared';
import { useMihomoPanel } from './context';
import { RuleSetsView } from './RuleSetsView';
import { RuleProbeDialog } from './RuleProbeDialog';
import { ICON_SIZE } from '../../../lib/icon-size';

export const RulesTab: React.FC = () => {
  const {
    t, addRule, allRulesSelected, applyPresets, batchMove, batchRemove, batchSetTarget, busy, changeMatchTarget, commitImport,
    coreReady, currentNode, customRules, customRulesDirty, customRulesValid, editRule, group, groupType,
    highlightedLiveRuleIndex, importApplyMatch, importBusy, importFilter, importMap, importOpen, importPicked, importPreview, importResult, importSource,
    importSubId, importText, importVisible, matchTarget, mihomo, moveRule, openPresets, openRuleProbe, presetBusy, presetCountry,
    presetCountries, presetGeoPresent, presetGeoRoute, presetMode, presetOpen, presetPaused, presetPickCreateFinal, presetPickDefaults,
    presetPickDnsSplit, presetRows, presetRun, refreshRules, reloadPresets, resetCustomRules,
    removeRule, ruleProviders, ruleRows, ruleSel, ruleSourceFilter, ruleSourceLabel, ruleSourceOptions, ruleTargetOptions, rules, rulesError,
    rulesView, runImport, saveCustomRules, setImportApplyMatch, setImportFilter, setImportMap, setImportOpen, setImportPicked,
    setImportResult, setImportSource, setImportSubId, setImportText, setPresetCountry, setPresetGeoRoute, setPresetMode, setPresetOpen,
    setPresetPickCreateFinal, setPresetPickDefaults, setPresetPickDnsSplit, setRuleSel, setRuleSourceFilter, setRulesView, subs,
    toastFailure, toggleAllRules, toggleImportPick, toggleRuleSel,
  } = useMihomoPanel();
  /** The live table's gateway-injected TUN rules sit in a foldable band: they
   *  are the answer to "why did traffic reach the ingress", not rules the
   *  operator can edit, and unfolded they buried the operator's own rows. */
  const [systemCollapsed, setSystemCollapsed] = useState(true);
  const highlightedRowRef = useRef<HTMLTableRowElement | null>(null);
  const [addRuleOpen, setAddRuleOpen] = useState(false);
  const [ruleDraft, setRuleDraft] = useState<{ type: MihomoRuleType; payload: string; target: MihomoRuleTarget }>({
    type: 'DOMAIN-SUFFIX',
    payload: '',
    target: 'PROXY',
  });
  const ruleDraftValid = ruleDraft.payload.trim().length > 0;
  const ruleSetOptions = ruleProviders.map(provider => ({
    value: provider.id,
    label: provider.name || provider.id,
    meta: `${provider.behavior} · ${provider.format}`,
  }));
  const presetCountryUpper = presetCountry.trim().toUpperCase();
  const presetGroup = presetRows
    ? (presetMode === 'region'
      ? (presetRows.region && presetRows.region.country === presetCountryUpper ? presetRows.region : null)
      : presetMode === 'cn-whitelist'
        ? presetRows.whitelist
        : { rules: [], matchTarget: 'PROXY' as MihomoRuleTarget })
    : null;
  const presetGroupRules = presetMode === 'lan' ? [] : (presetGroup?.rules ?? []);
  const presetNeedsGeo = presetGroupRules.some(rule => rule.type === 'GEOIP' || rule.type === 'GEOSITE');
  const presetNeedsGeoDownload = presetNeedsGeo && !presetGeoPresent;
  const presetRouteNeedsCore = presetNeedsGeoDownload && presetGeoRoute === 'node' && !coreReady;
  const presetCanApply = presetPickDefaults || presetGroupRules.length > 0;
  const openAddRule = () => {
    setRuleDraft({ type: 'DOMAIN-SUFFIX', payload: '', target: 'PROXY' });
    setAddRuleOpen(true);
  };
  const submitAddRule = () => {
    if (!ruleDraftValid) return;
    addRule({ type: ruleDraft.type, payload: ruleDraft.payload.trim(), target: ruleDraft.target });
    setAddRuleOpen(false);
  };
  const systemRules = useMemo(() => (
    rules
      .map((rule, i) => ({ rule, liveIndex: i + 1 }))
      .filter(({ rule }) => rule.system === true)
  ), [rules]);
  const operatorRules = useMemo(() => (
    rules
      .map((rule, i) => ({ rule, liveIndex: i + 1 }))
      .filter(({ rule }) => rule.system !== true)
  ), [rules]);

  const lastScrolledHighlightRef = useRef<number | null>(null);
  useEffect(() => {
    if (highlightedLiveRuleIndex == null) {
      lastScrolledHighlightRef.current = null;
      return;
    }
    if (rulesView !== 'live') return;
    if (lastScrolledHighlightRef.current === highlightedLiveRuleIndex) return;
    const isSystemTarget = systemRules.some(({ liveIndex }) => liveIndex === highlightedLiveRuleIndex);
    if (isSystemTarget && systemCollapsed) {
      setSystemCollapsed(false);
      return;
    }
    lastScrolledHighlightRef.current = highlightedLiveRuleIndex;
    highlightedRowRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [highlightedLiveRuleIndex, rulesView, systemCollapsed, systemRules]);
  const batchTargets = ruleTargetOptions.filter(option =>
    option.value === 'PROXY' || option.value === 'DIRECT' || option.value === 'REJECT'
    || (mihomo.groups ?? []).some(group => group.name === option.value)
    || (mihomo.manualNodes ?? []).some(node => node.name === option.value));
  return (
          <>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', flex: '0 0 auto' }}>
            <SegGroup
              value={rulesView}
              onChange={v => setRulesView(v as 'edit' | 'live' | 'ruleSets')}
              options={[
                { value: 'live', label: t('proxy.rulesViewLive') },
                { value: 'edit', label: t('proxy.rulesViewEdit') },
                { value: 'ruleSets', label: t('proxy.rulesViewRuleSets') },
              ]}
            />
            <button
              type="button"
              className="btn btn-sm"
              style={{ marginLeft: 'auto' }}
              disabled={busy !== null || !coreReady}
              title={coreReady ? undefined : t('proxy.notRunning')}
              onClick={openRuleProbe}
            >
              <Crosshair size={ICON_SIZE['sm']} />
              <span>{t('proxy.ruleProbeBtn')}</span>
            </button>
          </div>
          {/* The editable list. Saving writes the whole ordered list into the
              generated config and reconciles the core; the table below stays
              read-only because it reports what the core actually loaded. */}
          <div className="card" style={{ display: rulesView === 'edit' ? 'flex' : 'none', flexDirection: 'column', gap: '10px', flex: 1, minHeight: 0 }}>
            <div className="card-header" style={RULES_CARD_HEADER}>
              <div className="card-title">
                <span>{t('proxy.rulesCustomTitle')}</span>
                {customRules.length > 0 && <span className="badge">{customRules.length}</span>}
                {customRulesDirty && <span className="badge badge-warning">{t('proxy.unsaved')}</span>}
              </div>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <button
                  className="btn btn-sm"
                  disabled={busy !== null || !customRulesDirty}
                  onClick={resetCustomRules}
                >
                  <RotateCcw size={ICON_SIZE['sm']} />
                  <span>{t('proxy.rulesReset')}</span>
                </button>
                <button className="btn btn-sm" disabled={busy !== null} onClick={() => void openPresets()}>
                  <Sparkles size={ICON_SIZE['sm']} />
                  <span>{t('proxy.rulesPreset')}</span>
                </button>
                <button
                  className="btn btn-sm"
                  disabled={busy !== null}
                  onClick={() => {
                    setImportResult(null);
                    setImportApplyMatch(false);
                    setImportOpen(true);
                  }}
                >
                  <Download size={ICON_SIZE['sm']} />
                  <span>{t('proxy.rulesImport')}</span>
                </button>
                <button className="btn btn-sm" disabled={busy !== null} onClick={openAddRule}>
                  <Plus size={ICON_SIZE['sm']} />
                  <span>{t('proxy.rulesAdd')}</span>
                </button>
              </div>
            </div>
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
              {t('proxy.rulesCustomHint')}
            </div>
            {customRules.length === 0 ? (
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>{t('proxy.rulesCustomEmpty')}</div>
            ) : (
              // This wrapper must be the shrinking box, not its parent: without
              // flex:1 it grows to the full row count, the bounded list inside
              // never scrolls, and the save bar is pushed off the card.
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', flex: 1, minHeight: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <Combobox
                    value={ruleSourceFilter}
                    onChange={setRuleSourceFilter}
                    clearable
                    placeholder={t('proxy.rulesSourceAll')}
                    options={ruleSourceOptions}
                  />
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                    {t('proxy.rulesShown', { n: ruleRows.length })}
                  </span>
                </div>
                {/* Same floor discipline as the node table: six fixed tracks plus the
                    payload input, which resolves min-width 0 — without a floor it is
                    the column that disappears and the action buttons clip at the edge. */}
                <ScrollTable
                  fill
                  minWidth={760}
                  columns={[
                    { key: 'idx', label: '#', width: 36 },
                    {
                      key: 'sel',
                      // 15px checkbox + 10px head padding on each side = 35px;
                      // 44 keeps the control centered in its track like the
                      // body checkbox cell below.
                      label: (
                        <input
                          type="checkbox"
                          checked={allRulesSelected}
                          onChange={toggleAllRules}
                          aria-label={t('proxy.rulesSelectAll')}
                          title={t('proxy.rulesSelectAll')}
                          style={{ accentColor: 'var(--accent)', margin: 0 }}
                        />
                      ),
                      width: 44,
                      align: 'center',
                    },
                    { key: 'type', label: t('proxy.rulesType'), width: 168 },
                    { key: 'payload', label: t('proxy.rulesPayload') },
                    { key: 'target', label: t('proxy.rulesTarget'), width: 120 },
                    { key: 'source', label: t('proxy.rulesSource'), width: 120 },
                    { key: 'act', label: '', width: 128, align: 'right' },
                  ]}
                  style={{ flex: '1 1 auto', minHeight: 0 }}
                >
                  {ruleRows.map(({ rule, index }) => (
                    <tr key={index}>
                      <td style={{ ...RULE_CELL, fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{index + 1}</td>
                      <td style={{ ...RULE_CELL, textAlign: 'center' }}>
                        <input
                          type="checkbox"
                          checked={ruleSel.has(index)}
                          onChange={() => toggleRuleSel(index)}
                          aria-label={t('proxy.rulesSelectRow', { n: index + 1 })}
                          style={{ accentColor: 'var(--accent)', margin: 0 }}
                        />
                      </td>
                      <td style={RULE_CELL}>
                        <Combobox
                          value={rule.type}
                          onChange={v => editRule(index, { type: v as MihomoRuleType })}
                          options={RULE_TYPE_OPTIONS}
                        />
                      </td>
                      <td style={RULE_CELL}>
                        {rule.type === 'RULE-SET' ? (
                          <Combobox
                            value={rule.payload}
                            onChange={v => editRule(index, { payload: v })}
                            options={ruleSetOptions}
                            placeholder={t('proxy.rulesViewRuleSets')}
                            clearable
                          />
                        ) : (
                          <input
                            className="input"
                            style={{ minWidth: 0, ...(rule.payload.trim() ? null : { borderColor: 'var(--accent-amber)' }) }}
                            value={rule.payload}
                            placeholder={RULE_PAYLOADS[rule.type] ?? ''}
                            onChange={e => editRule(index, { payload: e.target.value })}
                          />
                        )}
                      </td>
                      <td style={RULE_CELL}>
                        {/* 120px track: the meta is for the panel, where the
                            target being explained is the point. In the closed
                            cell it would clip the token, which is the value. */}
                        <Combobox
                          value={rule.target}
                          onChange={v => editRule(index, { target: v as MihomoRuleTarget })}
                          options={ruleTargetOptions}
                          hideMetaInTrigger
                        />
                      </td>
                      <td
                        title={ruleSourceLabel(rule.source)}
                        style={{ ...RULE_CELL, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                      >
                        {ruleSourceLabel(rule.source)}
                      </td>
                      <td style={RULE_CELL}>
                        <div style={{ display: 'flex', gap: '2px', justifyContent: 'flex-end' }}>
                          <button
                            className="btn btn-sm"
                            disabled={index === 0}
                            onClick={() => moveRule(index, -1)}
                            aria-label={t('proxy.rulesMoveUp')}
                            title={t('proxy.rulesMoveUp')}
                          >
                            <ArrowUp size={ICON_SIZE['sm']} />
                          </button>
                          <button
                            className="btn btn-sm"
                            disabled={index === customRules.length - 1}
                            onClick={() => moveRule(index, 1)}
                            aria-label={t('proxy.rulesMoveDown')}
                            title={t('proxy.rulesMoveDown')}
                          >
                            <ArrowDown size={ICON_SIZE['sm']} />
                          </button>
                          <button
                            className="btn btn-sm"
                            onClick={() => removeRule(index)}
                            aria-label={t('proxy.rulesDelete')}
                            title={t('proxy.rulesDelete')}
                          >
                            <Trash2 size={ICON_SIZE['sm']} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </ScrollTable>
              </div>
            )}
            {ruleSel.size > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', padding: '8px 10px', borderRadius: 8, background: 'color-mix(in srgb, var(--accent) 8%, transparent)' }}>
                <span style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)'}}>{t('proxy.rulesSelected', { n: ruleSel.size })}</span>
                <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.rulesSetTarget')}</span>
                {batchTargets.map(option => (
                  <button key={option.value} className="btn btn-sm" onClick={() => batchSetTarget(option.value)}>{option.label}</button>
                ))}
                <button className="btn btn-sm" onClick={() => batchMove(-1)} title={t('proxy.rulesMoveUp')} aria-label={t('proxy.rulesMoveUp')}>
                  <ArrowUp size={ICON_SIZE['sm']} />
                </button>
                <button className="btn btn-sm" onClick={() => batchMove(1)} title={t('proxy.rulesMoveDown')} aria-label={t('proxy.rulesMoveDown')}>
                  <ArrowDown size={ICON_SIZE['sm']} />
                </button>
                <button className="btn btn-sm" onClick={batchRemove} title={t('proxy.rulesDelete')} aria-label={t('proxy.rulesDelete')}>
                  <Trash2 size={ICON_SIZE['sm']} />
                </button>
                <button className="btn btn-sm" onClick={() => setRuleSel(new Set())}>{t('proxy.rulesClearSel')}</button>
              </div>
            )}
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flex: '0 0 auto', paddingTop: '10px', borderTop: '1px solid var(--card-border)' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                <span style={{ fontFamily: 'var(--font-mono)' }}>MATCH</span>
                <InfoTip text={t('proxy.rulesMatchHint')} />
              </span>
              <Combobox
                value={matchTarget}
                onChange={v => changeMatchTarget(v as MihomoRuleTarget)}
                options={ruleTargetOptions}
              />
              <button
                className="btn btn-primary"
                disabled={busy !== null || !customRulesDirty || !customRulesValid}
                aria-busy={busy === 'rules'}
                onClick={() => void saveCustomRules()}
              >
                {busy === 'rules' ? <Loader2 size={ICON_SIZE['sm']} style={SPIN} /> : <Save size={ICON_SIZE['sm']} />}
                <span>{t('proxy.rulesApply')}</span>
              </button>
              {!customRulesValid && (
                <span style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{t('proxy.rulesPayloadRequired')}</span>
              )}
            </div>
          </div>
          {addRuleOpen && (
            <Dialog
              title={t('proxy.rulesAdd')}
              subtitle={<span>{t('proxy.rulesAddSubtitle')}</span>}
              onClose={() => setAddRuleOpen(false)}
              closeLabel={t('common.close')}
              width={520}
              footerRight={
                <>
                  <button className="btn" onClick={() => setAddRuleOpen(false)}>{t('common.cancel')}</button>
                  <button className="btn btn-primary" disabled={!ruleDraftValid} onClick={submitAddRule}>
                    {t('proxy.rulesAddConfirm')}
                  </button>
                </>
              }
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div>
                  <label style={fieldLabel}>{t('proxy.rulesType')}</label>
                  <Combobox
                    value={ruleDraft.type}
                    onChange={v => setRuleDraft(prev => ({ ...prev, type: v as MihomoRuleType }))}
                    options={RULE_TYPE_OPTIONS}
                  />
                </div>
                <div>
                  <label style={fieldLabel}>{t('proxy.rulesPayload')}</label>
                  {ruleDraft.type === 'RULE-SET' ? (
                    <Combobox
                      value={ruleDraft.payload}
                      onChange={v => setRuleDraft(prev => ({ ...prev, payload: v }))}
                      options={ruleSetOptions}
                      placeholder={t('proxy.rulesViewRuleSets')}
                      clearable
                    />
                  ) : (
                    <input
                      className="input"
                      autoFocus
                      value={ruleDraft.payload}
                      placeholder={RULE_PAYLOADS[ruleDraft.type] ?? ''}
                      onChange={e => setRuleDraft(prev => ({ ...prev, payload: e.target.value }))}
                      onKeyDown={e => { if (e.key === 'Enter' && ruleDraftValid) submitAddRule(); }}
                    />
                  )}
                </div>
                <div>
                  <label style={fieldLabel}>{t('proxy.rulesTarget')}</label>
                  <Combobox
                    value={ruleDraft.target}
                    onChange={v => setRuleDraft(prev => ({ ...prev, target: v as MihomoRuleTarget }))}
                    options={ruleTargetOptions}
                  />
                </div>
              </div>
            </Dialog>
          )}
          {presetOpen && (
            <Dialog
              title={t('proxy.rulesPresetTitle')}
              subtitle={<span>{t('proxy.rulesPresetSubtitle')}</span>}
              onClose={() => setPresetOpen(false)}
              closeLabel={t('common.close')}
              width={620}
              closeDisabled={presetBusy}
              footerRight={
                <>
                  <button className="btn" disabled={presetBusy} onClick={() => setPresetOpen(false)}>{t('common.cancel')}</button>
                  <button
                    className="btn btn-primary"
                    disabled={presetBusy || !presetRows || !presetCanApply || presetRouteNeedsCore}
                    title={presetRouteNeedsCore ? t('proxy.geoSyncNodeNeedsCore') : undefined}
                    onClick={() => void applyPresets()}
                  >
                    {presetBusy ? t('common.loading') : t('proxy.rulesPresetApply')}
                  </button>
                </>
              }
            >
              {!presetRows ? (
                <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Loader2 size={ICON_SIZE['sm']} style={SPIN} />
                  <span>{t('common.loading')}</span>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <span style={fieldLabel}>{t('proxy.rulesPresetModeLabel')}</span>
                    <SegGroup
                      size="sm"
                      value={presetMode}
                      onChange={v => {
                        const next = v as 'region' | 'cn-whitelist' | 'lan';
                        setPresetMode(next);
                        void reloadPresets(next, presetCountry);
                      }}
                      options={[
                        { value: 'region', label: t('proxy.rulesPresetModeRegion') },
                        { value: 'cn-whitelist', label: t('proxy.rulesPresetModeCnWhitelist') },
                        { value: 'lan', label: t('proxy.rulesPresetModeLan') },
                      ]}
                    />
                  </div>
                  {presetMode === 'region' && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      {presetCountries.map(code => (
                        <button
                          key={code}
                          type="button"
                          className={presetCountryUpper === code ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
                          onClick={() => {
                            setPresetCountry(code);
                            void reloadPresets('region', code);
                          }}
                        >
                          {code}
                        </button>
                      ))}
                      <input
                        className="input"
                        style={{ width: 72, textTransform: 'uppercase', fontFamily: 'var(--font-mono)' }}
                        maxLength={2}
                        spellCheck={false}
                        value={presetCountry}
                        placeholder="ISO"
                        aria-label={t('proxy.dnsDirectCountry')}
                        title={t('proxy.dnsDirectCountry')}
                        onChange={e => {
                          const code = e.target.value.replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 2);
                          setPresetCountry(code);
                          if (code.length === 2) void reloadPresets('region', code);
                        }}
                      />
                    </div>
                  )}
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                    {presetMode === 'region'
                      ? t('proxy.rulesPresetRegionHint')
                      : presetMode === 'cn-whitelist'
                        ? t('proxy.rulesPresetWhitelistHint')
                        : t('proxy.rulesPresetLanHint')}
                  </span>
                  <label style={{ display: 'flex', gap: '10px', alignItems: 'flex-start', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={presetPickDefaults}
                      onChange={e => setPresetPickDefaults(e.target.checked)}
                      style={{ accentColor: 'var(--accent)', marginTop: 2 }}
                    />
                    <span style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                      <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)' }}>
                        {t('proxy.rulesPresetLan')} <span className="badge">{presetRows.defaults.length}</span>
                      </span>
                      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                        {t('proxy.rulesPresetLanHint')}
                      </span>
                    </span>
                  </label>
                  {presetMode !== 'lan' && (
                    <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
                      <span style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                        <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)' }}>
                          {presetMode === 'region'
                            ? t('proxy.rulesPresetModeRegion')
                            : t('proxy.rulesPresetModeCnWhitelist')}
                          {' '}
                          <span className="badge">{presetGroupRules.length}</span>
                        </span>
                        <span style={{ fontSize: 'var(--text-xs)', color: presetGeoPresent || !presetNeedsGeo ? 'var(--text-dim)' : 'var(--accent-amber)', lineHeight: 'var(--leading-normal)' }}>
                          {!presetNeedsGeo || presetGeoPresent
                            ? t('proxy.rulesPresetGeoReady')
                            : t('proxy.rulesPresetGeoMissing')}
                        </span>
                        {presetNeedsGeoDownload && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: 4 }}>
                            <SegGroup
                              size="sm"
                              value={presetGeoRoute}
                              onChange={v => setPresetGeoRoute(v as MihomoGeoRoute)}
                              options={[
                                { value: 'machine', label: t('proxy.geoSyncRouteMachine') },
                                {
                                  value: 'node',
                                  label: t('proxy.geoSyncRouteNode'),
                                  title: coreReady ? undefined : t('proxy.geoSyncNodeNeedsCore'),
                                },
                              ]}
                            />
                          </div>
                        )}
                      </span>
                    </div>
                  )}
                  {presetMode !== 'lan' && (
                    <>
                      <label style={{ display: 'flex', gap: '10px', alignItems: 'flex-start', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={presetPickCreateFinal}
                          onChange={e => setPresetPickCreateFinal(e.target.checked)}
                          style={{ accentColor: 'var(--accent)', marginTop: 2 }}
                        />
                        <span style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                          <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)' }}>
                            {t('proxy.rulesPresetCreateFinal')}
                          </span>
                          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                            {t('proxy.rulesPresetCreateFinalHint')}
                          </span>
                        </span>
                      </label>
                      <label style={{ display: 'flex', gap: '10px', alignItems: 'flex-start', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={presetPickDnsSplit}
                          onChange={e => setPresetPickDnsSplit(e.target.checked)}
                          style={{ accentColor: 'var(--accent)', marginTop: 2 }}
                        />
                        <span style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                          <span style={{ fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)' }}>
                            {t('proxy.rulesPresetEnableDnsSplit')}
                          </span>
                          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                            {t('proxy.rulesPresetEnableDnsSplitHint')}
                          </span>
                        </span>
                      </label>
                    </>
                  )}
                  {presetRun && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                      {!presetPaused && <Loader2 size={ICON_SIZE['sm']} style={SPIN} />}
                      {presetPaused ? (
                        <>
                          <span>{t('localModels.modelDownloadPaused')}</span>
                          <button className="btn btn-sm" onClick={() => resumeTransfer(`mihomo:geo:${presetGeoRoute}`)}>{t('localModels.modelDownloadResume')}</button>
                        </>
                      ) : (
                        <span>
                          {t('proxy.rulesPresetDownloading', { file: presetRun.asset })}
                          {' '}
                          {presetRun.total > 0
                            ? `${Math.min(100, Math.round((presetRun.downloaded / presetRun.total) * 100))}%`
                            : `${(presetRun.downloaded / 1_048_576).toFixed(1)} MB`}
                        </span>
                      )}
                      <button className="btn btn-sm" onClick={() => cancelTransfer(`mihomo:geo:${presetGeoRoute}`)}>{t('common.cancel')}</button>
                    </div>
                  )}
                </div>
              )}
            </Dialog>
          )}
          {importOpen && (
            <Dialog
              title={t('proxy.rulesImportTitle')}
              subtitle={<span>{t('proxy.rulesImportSubtitle')}</span>}
              onClose={() => { setImportOpen(false); setImportApplyMatch(false); }}
              closeLabel={t('common.close')}
              width={640}
              footerLeft={
                importResult ? (
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                    {t('proxy.rulesImportResult', {
                      imported: importResult.rules.length,
                      skipped: importResult.skipped.reduce((sum, row) => sum + row.count, 0),
                    })}
                    {importResult.source === 'cache'
                      ? ` ${t('proxy.rulesImportCacheNote')}`
                      : importResult.source === 'network'
                        ? ` ${t('proxy.rulesImportNetNote')}`
                        : ''}
                  </span>
                ) : null
              }
              footerRight={
                <>
                  <button className="btn" onClick={() => { setImportOpen(false); setImportApplyMatch(false); }}>{t('common.cancel')}</button>
                  {importResult ? (
                    <button
                      className="btn btn-primary"
                      disabled={importBusy || (importPicked.size === 0 && !(importApplyMatch && Boolean(importResult.matchTarget)))}
                      onClick={commitImport}
                    >
                      {t('proxy.rulesImportCommit', { n: importPicked.size })}
                    </button>
                  ) : (
                    <button
                      className="btn btn-primary"
                      disabled={importBusy || (importSource === 'subscription' ? !importSubId : importText.trim() === '')}
                      onClick={() => void runImport()}
                    >
                      {importBusy ? t('common.loading') : t('proxy.rulesImportRun')}
                    </button>
                  )}
                </>
              }
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                {importResult ? (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                    <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                      {t('proxy.rulesImportSource')} · {importSource === 'subscription'
                        ? (subs.find(sub => sub.id === importSubId)?.name || importSubId)
                        : t('proxy.rulesImportSourceText')}
                    </span>
                    <button
                      className="btn btn-sm"
                      onClick={() => {
                        setImportResult(null);
                        setImportPicked(new Set());
                        setImportApplyMatch(false);
                      }}
                    >
                      {t('proxy.rulesImportBack')}
                    </button>
                  </div>
                ) : (
                  <>
                    <div>
                      <label style={fieldLabel}>{t('proxy.rulesImportSource')}</label>
                      <SegGroup
                        value={importSource}
                        onChange={v => {
                          setImportSource(v as 'subscription' | 'text');
                          setImportResult(null);
                          setImportPicked(new Set());
                        }}
                        options={[
                          { value: 'subscription', label: t('proxy.rulesImportSourceSub') },
                          { value: 'text', label: t('proxy.rulesImportSourceText') },
                        ]}
                      />
                    </div>
                    {importSource === 'subscription' ? (
                      <div>
                        <label style={fieldLabel}>{t('proxy.rulesImportPickSub')}</label>
                        <Combobox
                          value={importSubId}
                          onChange={v => { setImportSubId(v); setImportResult(null); setImportPicked(new Set()); }}
                          placeholder={t('proxy.rulesImportPickSub')}
                          options={subs.map((sub, index) => ({
                            value: sub.id || `#${index + 1}`,
                            label: sub.name || sub.id || `#${index + 1}`,
                          }))}
                        />
                      </div>
                    ) : (
                      <div>
                        <label style={fieldLabel}>{t('proxy.rulesImportText')}</label>
                        <textarea
                          className="input"
                          style={{ width: '100%', minHeight: '160px', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', resize: 'vertical' }}
                          value={importText}
                          onChange={e => { setImportText(e.target.value); setImportResult(null); setImportPicked(new Set()); }}
                          placeholder={t('proxy.rulesImportText')}
                        />
                      </div>
                    )}
                    <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-sm)', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={importMap}
                        onChange={e => setImportMap(e.target.checked)}
                        style={{ accentColor: 'var(--accent)' }}
                      />
                      <span>{t('proxy.rulesImportMapTarget')}</span>
                    </label>
                  </>
                )}
                {importResult && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)'}}>
                        {t('proxy.rulesImportPreview', { n: importPreview.length })}
                      </span>
                      {importPreview.length > 0 && (
                        <>
                          <button
                            className="btn btn-sm"
                            onClick={() => {
                              // Select-all covers what is visible: after a filter the
                              // operator is ticking a subset on purpose.
                              if (importVisible.every(({ index }) => importPicked.has(index))) {
                                setImportPicked(prev => {
                                  const next = new Set(prev);
                                  for (const { index } of importVisible) next.delete(index);
                                  return next;
                                });
                              } else {
                                setImportPicked(prev => {
                                  const next = new Set(prev);
                                  for (const { index } of importVisible) next.add(index);
                                  return next;
                                });
                              }
                            }}
                          >
                            {importVisible.length > 0 && importVisible.every(({ index }) => importPicked.has(index))
                              ? t('proxy.rulesClearSel')
                              : t('proxy.rulesSelectAll')}
                          </button>
                          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                            {t('proxy.rulesSelected', { n: importPicked.size })}
                          </span>
                        </>
                      )}
                    </div>
                    <input
                      className="input"
                      value={importFilter}
                      onChange={e => setImportFilter(e.target.value)}
                      placeholder={t('proxy.rulesFilterPlaceholder')}
                      style={{ maxWidth: '280px' }}
                    />
                    {importPreview.length === 0 ? (
                      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.rulesImportNone')}</span>
                    ) : importVisible.length === 0 ? (
                      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('proxy.rulesFilterEmpty')}</span>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '32vh', overflowY: 'auto', border: '1px solid var(--card-border)', borderRadius: 8, padding: '6px 8px' }}>
                        {importVisible.map(({ rule, index }) => (
                          <label
                            key={`${rule.type}|${rule.payload}|${rule.target}|${index}`}
                            style={{ display: 'grid', gridTemplateColumns: '22px 1fr 120px', gap: '8px', alignItems: 'center', fontSize: 'var(--text-xs)', fontFamily: 'var(--font-mono)', cursor: 'pointer' }}
                          >
                            <input
                              type="checkbox"
                              checked={importPicked.has(index)}
                              onChange={() => toggleImportPick(index)}
                              style={{ accentColor: 'var(--accent)' }}
                            />
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {rule.type} · {rule.payload}
                            </span>
                            <span style={{ color: 'var(--text-dim)' }}>{rule.target}</span>
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                {importResult && importResult.matchTarget && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: 'var(--text-xs)', cursor: 'pointer', padding: '6px 8px', borderRadius: 8, background: 'color-mix(in srgb, var(--accent) 8%, transparent)' }}>
                    <input
                      type="checkbox"
                      checked={importApplyMatch}
                      onChange={e => setImportApplyMatch(e.target.checked)}
                      style={{ accentColor: 'var(--accent)' }}
                    />
                    <span>{t('proxy.rulesImportApplyMatch', { target: importResult.matchTarget })}</span>
                  </label>
                )}
                {importResult && importResult.skipped.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <span style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)', color: 'var(--accent-amber)' }}>
                      {t('proxy.rulesImportSkipped')}
                    </span>
                    {importResult.skipped.map(row => (
                      <span key={row.reason} style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)' }}>
                        {row.reason} × {row.count}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </Dialog>
          )}
          <div className="card" style={{ display: rulesView === 'live' ? 'flex' : 'none', flexDirection: 'column', gap: '12px', flex: 1, minHeight: 0 }}>
            <div className="card-header" style={RULES_CARD_HEADER}>
              <div className="card-title">
                <span>{t('proxy.tabRules')}</span>
                {rules.length > 0 && <span className="badge">{t('proxy.rulesCount', { n: rules.length })}</span>}
              </div>
              <button className="btn btn-sm" disabled={busy !== null || !coreReady} title={coreReady ? undefined : t('proxy.notRunning')} onClick={() => void refreshRules().catch(toastFailure)}>
                <RefreshCw size={ICON_SIZE['sm']} style={busy === 'rules' ? SPIN : undefined} />
                <span>{t('common.refresh')}</span>
              </button>
            </div>
            {!coreReady && <div style={{ color: 'var(--text-dim)', fontSize: 'var(--text-sm)' }}>{t('proxy.rulesNoCore')}</div>}
            {rulesError && <div style={{ color: 'var(--accent-amber)', fontSize: 'var(--text-xs)' }}>{rulesError}</div>}
            {/* The table is only half the answer while the generated config holds
                ONE rule: name the effective path — rule → group → node in use — so
                a single MATCH row cannot read as "nothing is configured". */}
            {coreReady && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: 'var(--text-xs)' }}>
                <span style={{ color: 'var(--text-dim)' }}>{t('proxy.rulesEffective')}</span>
                <span style={{ fontFamily: 'var(--font-mono)' }}>MATCH</span>
                <span style={{ color: 'var(--text-dim)' }}>→</span>
                <span style={{ fontFamily: 'var(--font-mono)' }}>{group}</span>
                <span style={{ color: 'var(--text-dim)' }}>→</span>
                <span style={{ width: 7, height: 7, borderRadius: '50%', flexShrink: 0, background: currentNode ? 'var(--accent-emerald)' : 'var(--accent-amber)' }} />
                <strong>{currentNode ? currentNode.name : t('proxy.nodeNone')}</strong>
                {groupType !== 'select' && <span className="badge badge-amber">{t('proxy.nodeAutoBadge')}</span>}
              </div>
            )}
            <ScrollTable
              fill
              minWidth={560}
              columns={[
                { key: 'type', label: t('proxy.rulesType'), width: 170 },
                { key: 'payload', label: t('proxy.rulesPayload') },
                { key: 'proxy', label: t('proxy.rulesTarget'), width: 200 },
              ]}
              empty={t('proxy.rulesEmpty')}
            >
              {systemRules.length > 0 && (
                <tr
                  style={{
                    cursor: 'pointer',
                    background: 'color-mix(in srgb, var(--accent) 5%, transparent)',
                  }}
                  tabIndex={0}
                  aria-expanded={!systemCollapsed}
                  onClick={() => setSystemCollapsed(v => !v)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSystemCollapsed(v => !v);
                    }
                  }}
                >
                  <td colSpan={3} style={{ padding: '6px 10px', borderTop: '1px solid var(--divider)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
                      <ChevronDown
                        size={ICON_SIZE['sm']}
                        style={{
                          flexShrink: 0,
                          color: 'var(--text-dim)',
                          transform: systemCollapsed ? 'rotate(-90deg)' : undefined,
                          transition: 'transform 0.15s ease',
                        }}
                      />
                      <span style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)'}}>
                        {t('proxy.rulesSystemTitle')}
                      </span>
                      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                        {t('proxy.rulesCount', { n: systemRules.length })}
                      </span>
                      <InfoTip text={t('proxy.rulesSystemHint')} />
                    </div>
                  </td>
                </tr>
              )}
              {!(systemRules.length > 0 && systemCollapsed) && systemRules.map(({ rule, liveIndex }, index) => {
                const isHighlighted = highlightedLiveRuleIndex === liveIndex;
                return (
                  <tr
                    key={`system-${rule.type}-${rule.payload}-${index}`}
                    ref={isHighlighted ? highlightedRowRef : undefined}
                    data-highlighted={isHighlighted ? 'true' : undefined}
                    style={isHighlighted ? {
                      background: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                      outline: '1px solid color-mix(in srgb, var(--accent) 55%, transparent)',
                    } : undefined}
                  >
                    <td style={{ padding: '8px 10px', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{rule.type}</td>
                    <td style={{ padding: '8px 10px', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{rule.payload || '—'}</td>
                    <td style={{ padding: '8px 10px', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{rule.proxy || '—'}</td>
                  </tr>
                );
              })}
              {operatorRules.map(({ rule, liveIndex }, index) => {
                const isHighlighted = highlightedLiveRuleIndex === liveIndex;
                return (
                  <tr
                    key={`${rule.type}-${rule.payload}-${index}`}
                    ref={isHighlighted ? highlightedRowRef : undefined}
                    data-highlighted={isHighlighted ? 'true' : undefined}
                    style={isHighlighted ? {
                      background: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                      outline: '1px solid color-mix(in srgb, var(--accent) 55%, transparent)',
                    } : undefined}
                  >
                    <td style={{ padding: '8px 10px', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)' }}>{rule.type}</td>
                    <td style={{ padding: '8px 10px', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)' }}>{rule.payload || '—'}</td>
                    <td style={{ padding: '8px 10px', color: rule.proxy === 'DIRECT' || rule.proxy === 'REJECT' ? 'var(--text-dim)' : 'var(--accent)' }}>
                      {rule.proxy || '—'}
                    </td>
                  </tr>
                );
              })}
            </ScrollTable>
          </div>
          <RuleProbeDialog />
          <RuleSetsView active={rulesView === 'ruleSets'} />
          </>
  );
};
