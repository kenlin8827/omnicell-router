import React from 'react';
import { Link } from 'react-router-dom';
import { X } from 'lucide-react';
import { Combobox } from '../Combobox';
import { SegGroup } from '../SegGroup';
import { InfoTip } from '../InfoTip';
import { useI18n } from '../../i18n/I18nContext';
import { useToast } from '../ToastProvider';
import { FONT_MONO } from '../../lib/fonts';
import { modelRefBadge } from '../../lib/modelRefBadge';
import { effortOptionList, EFFORT_LADDER } from '../../lib/effort';
import { modelOption } from '../../lib/model-options';
import {
  gatewayCardShape,
  matchMappingPattern,
  parseMappingRows,
  pickLocaleText,
  SHARED_GATEWAY_CARD_KEYS,
  type GatewayCfgDraft,
  type MappingRow,
} from '../../lib/plugin-config';
import type {
  ApiKeyItem,
  ClientStatus,
  PluginConfigFieldInfo,
  PluginConfigSectionInfo,
  PluginViewInfo,
} from '../../lib/api';
import { ClientModelChips } from './ClientBadges';
import { VIRTUAL_MODEL_IDS, type GatewayPluginState } from './helpers';

export interface GatewayCatalogSectionProps {
  client: ClientStatus;
  plugin?: GatewayPluginState;
  draft?: GatewayCfgDraft;
  busy: boolean;
  schema: PluginConfigFieldInfo[];
  sections: PluginConfigSectionInfo[];
  apiKeys: ApiKeyItem[];
  selectedKeyId: string;
  keyError: boolean;
  keyPickerRef: (el: HTMLButtonElement | null) => void;
  onSelectKey: (keyId: string) => void;
  followView?: { models: { id: string; allowed: boolean }[] };
  models: { id: string; name?: string; kind?: string; efforts?: string[] }[];
  chipsExpanded: boolean;
  onToggleChipsExpanded: (next: boolean) => void;
  cardEdits: Record<string, unknown>;
  onSetCardEdit: (key: string, value: string) => void;
  mappingEdits?: { key: string; rows: MappingRow[] };
  onSetMappingEdits: (key: string, rows: MappingRow[]) => void;
  mappingBatch: { pattern: string; target: string };
  onSetMappingBatch: (next: { pattern: string; target: string }) => void;
  savedNotice: boolean;
  onUpdateDraft: (patch: Partial<GatewayCfgDraft>) => void;
  onSave: () => void;
  onOpenAdvanced: (view: PluginViewInfo) => void;
}

/**
 * Inline model-catalog editor for a gateway-backed client. The plugin owns
 * the catalog; this section edits the model-catalog subset of its config.
 */
export const GatewayCatalogSection: React.FC<GatewayCatalogSectionProps> = ({
  client: c,
  plugin,
  draft,
  busy,
  schema,
  sections,
  apiKeys,
  selectedKeyId,
  keyError,
  keyPickerRef,
  onSelectKey,
  followView,
  models,
  chipsExpanded,
  onToggleChipsExpanded,
  cardEdits,
  onSetCardEdit,
  mappingEdits,
  onSetMappingEdits,
  mappingBatch,
  onSetMappingBatch,
  savedNotice,
  onUpdateDraft: update,
  onSave,
  onOpenAdvanced,
}) => {
  const { t, lang } = useI18n();
  const toast = useToast();
  const pluginId = c.catalogPlugin;
  if (!pluginId) return null;

  return (
    <div className="client-panel" style={{ fontSize: 'var(--text-xs)' }}>
      <div className="client-panel__title">
        {t('clients.gatewayModels', { client: c.displayName })}
        <InfoTip text={t('clients.gatewayModelsInfo', { client: c.displayName })} />
      </div>
      {plugin && !plugin.loaded ? (
        <div style={{ color: 'var(--accent-amber)', lineHeight: 'var(--leading-normal)' }}>
          {plugin.installed
            ? t(plugin.disabled ? 'clients.gatewayPluginDisabled' : 'clients.gatewayPluginNotLoaded', { client: c.displayName })
            : t('clients.gatewayPluginMissing', { client: c.displayName })}
        </div>
      ) : busy && !draft ? (
        <div style={{ color: 'var(--text-dim)' }}>{t('common.loading')}</div>
      ) : draft ? (
        (() => {
          const mode = draft.modelListMode;
          const followKey = apiKeys.find((key) => key.id === selectedKeyId);
          const listed = mode === 'default'
            ? VIRTUAL_MODEL_IDS
            : mode === 'custom'
              ? draft.models
              : followView
                ? followView.models.filter((model) => model.allowed).map((model) => model.id)
                : draft.models;
          const visible = [...new Set(listed)];
          const shape = gatewayCardShape(schema);
          const hideDefaultModel = schema.find((field) => field.key === 'model')?.placement === 'none';
          const defaultOptions = [...new Set([draft.model, ...visible].filter(Boolean))];

          return (
            <div style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: '8px', rowGap: '12px', alignItems: 'baseline' }}>
              <span style={{ gridColumn: 1, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
                {t('clients.gatewayApiKey')}{' '}
                <InfoTip text={t('clients.gatewayApiKeyHint')} />
              </span>
              <Combobox
                style={{ gridColumn: 2, minWidth: 0 }}
                value={selectedKeyId}
                onChange={onSelectKey}
                options={apiKeys.map((key) => ({
                  value: key.id,
                  label: key.name,
                  meta: key.key.length > 12 ? `${key.key.slice(0, 8)}…${key.key.slice(-4)}` : undefined,
                }))}
                placeholder={t('clients.apiKeySelect')}
                panelMinWidth={320}
                invalid={keyError}
                triggerRef={keyPickerRef}
              />
              {!selectedKeyId ? (
                <span style={{ gridColumn: '1 / -1', color: 'var(--accent-amber)', fontSize: 'var(--text-xs)' }}>
                  {t('clients.gatewayKeyRequired')}
                </span>
              ) : null}

              {shape.modelList && (
                <>
                  <span style={{ gridColumn: 1, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
                    {t('clients.gatewayModelList')}
                  </span>
                  <div style={{ gridColumn: 2, display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                      <SegGroup
                        size="sm"
                        value={mode}
                        onChange={(v) => update({ modelListMode: v as 'default' | 'custom' | 'follow' })}
                        options={([
                          ['default', 'clients.modelModeDefault'],
                          ['custom', 'clients.modelModeCustom'],
                          ['follow', 'clients.modelModeFollow'],
                        ] as const).map(([value, key]) => ({ value, label: t(key), disabled: busy }))}
                      />
                    </div>

                    {mode === 'follow' && (
                      !followKey ? (
                        <div style={{ color: 'var(--accent-amber)' }}>{t('clients.followNoKey')}</div>
                      ) : !followView ? (
                        <div style={{ color: 'var(--text-dim)' }}>{t('clients.followLoading')}</div>
                      ) : (
                        <>
                          <ClientModelChips
                            ids={visible}
                            expanded={chipsExpanded}
                            onToggleExpanded={onToggleChipsExpanded}
                            cell={{ marginBottom: 0 }}
                          />
                          <div style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                            {t('clients.followCount', { n: visible.length })} · {t('clients.gatewayFollowSnapshot')}
                          </div>
                        </>
                      )
                    )}

                    {mode === 'custom' && (
                      <>
                        <Combobox
                          value=""
                          onChange={(id) => {
                            if (id && !draft.models.includes(id)) {
                              update({ models: [...draft.models, id] });
                            }
                          }}
                          options={models
                            .filter((model) => !draft.models.includes(model.id))
                            .map((model) => ({ ...modelOption(model.id, model.name, { configBound: true }), ...modelRefBadge(model.kind, t) }))}
                          placeholder={t('clients.addModel')}
                          panelMinWidth={320}
                        />
                        <ClientModelChips
                          ids={draft.models}
                          expanded={chipsExpanded}
                          onToggleExpanded={onToggleChipsExpanded}
                          onRemove={(id) => update({ models: draft.models.filter((model) => model !== id) })}
                          cell={{ marginBottom: 0 }}
                        />
                      </>
                    )}

                    {mode === 'default' && (
                      <>
                        <ClientModelChips
                          ids={visible}
                          expanded={chipsExpanded}
                          onToggleExpanded={onToggleChipsExpanded}
                          trailing={(
                            <span style={{ color: 'var(--text-dim)' }}>
                              {t(draft.catalogReplace ? 'clients.gatewayReplaceSummary' : 'clients.gatewayAppendSummary', { n: visible.length })}
                            </span>
                          )}
                          cell={{ marginBottom: 0 }}
                        />
                        <div style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                          {t('clients.modelModeUnsetHint')}
                        </div>
                      </>
                    )}

                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--text-dim)' }}>
                      <input
                        type="checkbox"
                        checked={draft.catalogReplace}
                        disabled={busy}
                        onChange={(e) => update({ catalogReplace: e.target.checked })}
                      />
                      {t('clients.gatewayReplace', { client: c.displayName })}
                    </label>
                    {!draft.catalogReplace && (
                      <label style={{ display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--text-dim)' }}>
                        <input
                          type="checkbox"
                          checked={draft.catalogPrefix}
                          disabled={busy}
                          onChange={(e) => update({ catalogPrefix: e.target.checked })}
                        />
                        {t('clients.gatewayCatalogPrefix')}
                      </label>
                    )}
                  </div>
                </>
              )}

              {shape.routingDefault && !hideDefaultModel && (
                <>
                  <span style={{ gridColumn: 1, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>
                    {t('clients.gatewayDefaultModel')}
                  </span>
                  <div style={{ gridColumn: 2, display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
                    <Combobox
                      style={{ minWidth: 0 }}
                      value={draft.model}
                      onChange={(model) => update({ model })}
                      options={defaultOptions.map((id) => ({ value: id, label: id }))}
                      placeholder={t('clients.gatewayDefaultModel')}
                      panelMinWidth={320}
                    />
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--text-dim)' }}>
                      <input
                        type="checkbox"
                        checked={draft.forceModel}
                        disabled={busy}
                        onChange={(e) => update({ forceModel: e.target.checked })}
                      />
                      {t('clients.gatewayForceModel')}
                    </label>
                  </div>
                </>
              )}

              {(() => {
                const fields = schema.filter(
                  (field) => field.placement === 'card' && SHARED_GATEWAY_CARD_KEYS[field.key] !== true
                );
                if (!fields.length) return null;
                const committed = draft.values ?? {};
                const valueOf = (field: PluginConfigFieldInfo): string => {
                  if (field.key in cardEdits) return String(cardEdits[field.key]);
                  const raw = committed[field.key];
                  if (typeof raw === 'string') return raw;
                  return typeof field.default === 'string' ? field.default : '';
                };
                const listed = [...new Set(visible.map((id) => id.replace(/^ocr\//, '')))];
                const groups = new Map<string, PluginConfigFieldInfo[]>();
                for (const field of fields) {
                  const id = field.section ?? '';
                  groups.set(id, [...(groups.get(id) ?? []), field]);
                }
                return [...groups].map(([sectionId, sectionFields]) => {
                  const section = sections.find((entry) => entry.id === sectionId);
                  const heading = pickLocaleText(section?.title, lang);
                  const hint = pickLocaleText(section?.desc, lang);
                  return (
                    <React.Fragment key={sectionId || 'card'}>
                      {heading && (
                        <div style={{ gridColumn: '1 / -1', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--text-dim)' }}>
                          {heading} {hint ? <InfoTip text={hint} /> : null}
                        </div>
                      )}
                      {sectionFields.map((field) => {
                        const label = pickLocaleText(field.title, lang) ?? field.key;
                        const value = valueOf(field);
                        return (
                          <React.Fragment key={field.key}>
                            <span style={{ gridColumn: 1, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>{label}</span>
                            {field.control === 'model' ? (
                              <Combobox
                                style={{ gridColumn: 2, minWidth: 0 }}
                                value={value}
                                clearable
                                disabled={busy}
                                onChange={(v) => onSetCardEdit(field.key, v ?? '')}
                                options={[...new Set([value, ...listed])].filter(Boolean).map((id) => ({ value: id, label: id }))}
                                placeholder={label}
                              />
                            ) : field.control === 'mappings' ? (
                              <div style={{ gridColumn: 2, display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
                                {(() => {
                                  const committedSpecs = Array.isArray(committed[field.key])
                                    ? (committed[field.key] as unknown[]).map(String)
                                    : [];
                                  const rows = mappingEdits?.rows ?? parseMappingRows(committedSpecs);
                                  const catalogIds = [...new Set(c.catalogIds ?? [])];
                                  const setRows = (next: MappingRow[]): void => onSetMappingEdits(field.key, next);
                                  const patchRow = (index: number, patch: Partial<MappingRow>): void =>
                                    setRows(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
                                  const levelOptionsFor = (target: string): readonly string[] => {
                                    const declared = models.find((model) => model.id === target)?.efforts ?? [];
                                    const levels = declared.filter((level) => (EFFORT_LADDER as readonly string[]).includes(level));
                                    return levels.length > 0 ? levels : EFFORT_LADDER;
                                  };
                                  const rowGrid: React.CSSProperties = {
                                    display: 'grid',
                                    gridTemplateColumns: 'minmax(120px, 1fr) minmax(150px, 1.2fr) minmax(96px, 0.7fr) minmax(80px, 1fr) 24px',
                                    gap: '6px',
                                    alignItems: 'center',
                                  };
                                  return (
                                    <>
                                      <div style={{ ...rowGrid, color: 'var(--text-dim)' }}>
                                        <span>{t('clients.mappingRowClientId')}</span>
                                        <span>{t('clients.mappingRowTarget')}</span>
                                        <span>{t('clients.mappingRowLevel')}</span>
                                        <span>{t('clients.mappingRowLabel')}</span>
                                        <span />
                                      </div>
                                      {rows.map((row, index) => (
                                        <div key={index} style={rowGrid}>
                                          {catalogIds.length > 0 ? (
                                            <Combobox
                                              value={row.clientId}
                                              disabled={busy}
                                              allowCustom
                                              onChange={(v) => patchRow(index, { clientId: v ?? '' })}
                                              options={[...new Set([row.clientId, ...catalogIds])].filter(Boolean).map((id) => ({ value: id, label: id }))}
                                              placeholder="gemini-4-argon-high"
                                              panelMinWidth={320}
                                            />
                                          ) : (
                                            <input
                                              className="input"
                                              value={row.clientId}
                                              disabled={busy}
                                              onChange={(e) => patchRow(index, { clientId: e.target.value })}
                                              placeholder="gemini-4-argon-high"
                                              style={{ fontFamily: FONT_MONO }}
                                            />
                                          )}
                                          <Combobox
                                            value={row.target}
                                            disabled={busy}
                                            onChange={(v) => {
                                              const target = v ?? '';
                                              patchRow(index, levelOptionsFor(target).includes(row.effort) ? { target } : { target, effort: '' });
                                            }}
                                            options={models.map((model) => ({ ...modelOption(model.id, model.name, { configBound: true }), ...modelRefBadge(model.kind, t) }))}
                                            placeholder={t('clients.mappingRowTarget')}
                                            panelMinWidth={320}
                                          />
                                          <Combobox
                                            value={row.effort}
                                            disabled={busy}
                                            clearable
                                            onChange={(v) => patchRow(index, { effort: v ?? '' })}
                                            options={effortOptionList(t, levelOptionsFor(row.target)).filter((option) => option.value !== '')}
                                            placeholder={t('clients.mappingRowLevel')}
                                            panelMinWidth={200}
                                          />
                                          <input
                                            className="input"
                                            value={row.label}
                                            disabled={busy}
                                            onChange={(e) => patchRow(index, { label: e.target.value })}
                                            placeholder={row.target ? 'OCR · ' + row.target + (row.effort ? ' · ' + row.effort : '') : t('clients.mappingRowLabel')}
                                          />
                                          <button
                                            type="button"
                                            disabled={busy}
                                            onClick={() => setRows(rows.filter((_, i) => i !== index))}
                                            title={t('clients.mappingRowRemove')}
                                            style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--text-dim)' }}
                                          >
                                            <X size={12} />
                                          </button>
                                        </div>
                                      ))}
                                      {rows.length === 0 && (
                                        <span style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>{t('clients.mappingEmpty')}</span>
                                      )}
                                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                        <button
                                          type="button"
                                          className="btn btn-sm"
                                          disabled={busy}
                                          onClick={() => setRows([...rows, { clientId: '', target: '', effort: '', label: '' }])}
                                        >
                                          {t('clients.mappingAdd')}
                                        </button>
                                        <span style={{ width: 12 }} />
                                        {catalogIds.length > 0 ? (
                                          <Combobox
                                            style={{ width: 150, fontFamily: FONT_MONO }}
                                            value={mappingBatch.pattern}
                                            disabled={busy}
                                            allowCustom
                                            onChange={(v) => onSetMappingBatch({ ...mappingBatch, pattern: v ?? '' })}
                                            options={catalogIds.map((id) => ({ value: id, label: id }))}
                                            placeholder={t('clients.mappingPatternPlaceholder')}
                                            panelMinWidth={240}
                                          />
                                        ) : (
                                          <input
                                            className="input"
                                            style={{ width: 150, fontFamily: FONT_MONO }}
                                            value={mappingBatch.pattern}
                                            disabled={busy}
                                            onChange={(e) => onSetMappingBatch({ ...mappingBatch, pattern: e.target.value })}
                                            placeholder={t('clients.mappingPatternPlaceholder')}
                                            title={t('clients.mappingPatternHint')}
                                          />
                                        )}
                                        <InfoTip text={t('clients.mappingPatternHint')} />
                                        {catalogIds.length > 0 ? (
                                          <Combobox
                                            style={{ width: 220 }}
                                            value={mappingBatch.target}
                                            disabled={busy}
                                            onChange={(v) => onSetMappingBatch({ ...mappingBatch, target: v })}
                                            options={models.map((model) => ({ ...modelOption(model.id, model.name, { configBound: true }), ...modelRefBadge(model.kind, t) }))}
                                            placeholder={t('clients.mappingRowTarget')}
                                            panelMinWidth={320}
                                          />
                                        ) : null}
                                        <button
                                          type="button"
                                          className="btn btn-sm"
                                          disabled={busy || catalogIds.length === 0 || !mappingBatch.pattern.trim()}
                                          onClick={() => {
                                            if (!mappingBatch.target) {
                                              toast.error(t('clients.mappingPatternNeedsTarget'));
                                              return;
                                            }
                                            const matches = matchMappingPattern(mappingBatch.pattern, catalogIds).filter(
                                              (id) => !rows.some((row) => row.clientId === id),
                                            );
                                            if (matches.length === 0) {
                                              toast.error(t('clients.mappingPatternNoMatch'));
                                              return;
                                            }
                                            setRows([
                                              ...rows,
                                              ...matches.map((id) => ({ clientId: id, target: mappingBatch.target, effort: '', label: '' })),
                                            ]);
                                            onSetMappingBatch({ pattern: '', target: mappingBatch.target });
                                          }}
                                        >
                                          {t('clients.mappingAddByPattern')}
                                        </button>
                                      </div>
                                      {catalogIds.length === 0 ? (
                                        <span style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                                          {t('clients.mappingCatalogEmpty')}
                                        </span>
                                      ) : null}
                                    </>
                                  );
                                })()}
                              </div>
                            ) : (
                              <input
                                className="input"
                                style={{ gridColumn: 2, minWidth: 0 }}
                                value={value}
                                disabled={busy}
                                onChange={(e) => onSetCardEdit(field.key, e.target.value)}
                                placeholder={label}
                              />
                            )}
                          </React.Fragment>
                        );
                      })}
                    </React.Fragment>
                  );
                });
              })()}

              <div style={{ gridColumn: 2, display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  {c.hooked && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busy}
                      onClick={onSave}
                    >
                      {t('pluginPage.configSave')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!plugin?.view}
                    onClick={() => plugin?.view && onOpenAdvanced(plugin.view)}
                  >
                    {t('clients.gatewayAdvancedSettings')}
                  </button>
                </div>
                {!c.hooked && (
                  <span style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
                    {t('clients.gatewayAutoSaveHint')}
                  </span>
                )}
              </div>
              {savedNotice && (
                <div style={{ gridColumn: '1 / -1', padding: '8px 10px', borderRadius: '6px', background: 'color-mix(in srgb, var(--accent) 8%, transparent)', border: '1px solid color-mix(in srgb, var(--accent) 25%, transparent)', color: 'var(--text-muted)', fontSize: 'var(--text-xs)', lineHeight: 'var(--leading-normal)' }}>
                  {t('clients.gatewayCatalogRestartNotice', { client: c.displayName })}
                </div>
              )}
            </div>
          );
        })()
      ) : (
        <Link className="btn btn-sm" to={plugin?.installed ? `/plugins/installed?plugin=${pluginId}` : '/plugins/installed'}>
          {plugin?.installed ? t('clients.gatewayConfigureModels') : t('clients.gatewayInstallPlugin')}
        </Link>
      )}
    </div>
  );
};
