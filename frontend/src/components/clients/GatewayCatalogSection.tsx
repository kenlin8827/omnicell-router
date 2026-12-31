import React from 'react';
import { Link } from 'react-router-dom';
import { Combobox } from '../Combobox';
import { ModelPicker } from '../ModelPicker';
import { modelOption } from '../../lib/model-options';
import { SegGroup } from '../SegGroup';
import { InfoTip } from '../InfoTip';
import { ModelMappingsEditor } from '../ModelMappingsEditor';
import { useI18n } from '../../i18n/I18nContext';
import { PLUGIN_MODEL_MAPPINGS_KEY } from '../../lib/defaults';
import {
  gatewayCardShape,
  parseMappingRows,
  pickLocaleText,
  SHARED_GATEWAY_CARD_KEYS,
  type GatewayCfgDraft,
  type MappingRow,
} from '../../lib/plugin-config';
import type {
  ApiKeyItem,
  ClientModelOption,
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
  mappingEdits?: MappingRow[];
  onSetMappingEdits: (rows: MappingRow[]) => void;
  clientModels: readonly ClientModelOption[];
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
  clientModels,
  savedNotice,
  onUpdateDraft: update,
  onSave,
  onOpenAdvanced,
}) => {
  const { t, lang } = useI18n();
  const pluginId = c.catalogPlugin;
  if (!pluginId) return null;

  return (
    <div className="client-panel" style={{ fontSize: 'var(--text-xs)' }}>
      <div className="client-panel__title">
        {t('clients.gatewayModels', { client: c.displayName })}
        <InfoTip text={t('clients.gatewayModelsInfo', { client: c.displayName })} />
      </div>
      {plugin && !plugin.loaded ? (
        <div style={{ color: 'var(--accent-amber)', lineHeight: 'var(--leading-normal)'}}>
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
                          <div style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
                            {t('clients.followCount', { n: visible.length })} · {t('clients.gatewayFollowSnapshot')}
                          </div>
                        </>
                      )
                    )}

                    {mode === 'custom' && (
                      <>
                        <ModelPicker
                          models={models}
                          exclude={(model) => draft.models.includes(model.id)}
                          value=""
                          onChange={(id) => {
                            if (id && !draft.models.includes(id)) {
                              update({ models: [...draft.models, id] });
                            }
                          }}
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
                        <div style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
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
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--text-dim)' }}>
                      <input
                        type="checkbox"
                        checked={draft.catalogPrefix}
                        disabled={busy}
                        onChange={(e) => update({ catalogPrefix: e.target.checked })}
                      />
                      {t('clients.gatewayCatalogPrefix')}
                    </label>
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
                      // Config-bound rows: name over id while picking (defs have names),
                      // id on the closed trigger — the value is written verbatim into the
                      // client config. Unlisted ids (aliases, foreign pins) fall back to
                      // the id-only row automatically.
                      options={defaultOptions.map((id) => modelOption(id, models.find((m) => m.id === id)?.name, { configBound: true }))}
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
                  // The mappings editor renders its own title; a section heading
                  // above it would read as a stray empty section-heading row.
                  const onlyMappings = sectionFields.every((field) => field.control === 'mappings');
                  const heading = onlyMappings ? undefined : pickLocaleText(section?.title, lang);
                  const hint = onlyMappings ? undefined : pickLocaleText(section?.desc, lang);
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
                                options={[...new Set([value, ...listed])].filter(Boolean).map((id) => modelOption(
                                  id,
                                  // `listed` strips the `ocr/` prefix; catalog ids keep it, so look up both spellings.
                                  (models.find((m) => m.id === id) ?? models.find((m) => m.id === `ocr/${id}`))?.name,
                                  { configBound: true },
                                ))}
                                placeholder={label}
                              />
                            ) : field.control === 'mappings' ? (
                              <div style={{ gridColumn: 2, minWidth: 0 }}>
                                {(() => {
                                  const committedSpecs = Array.isArray(committed[PLUGIN_MODEL_MAPPINGS_KEY])
                                    ? (committed[PLUGIN_MODEL_MAPPINGS_KEY] as unknown[]).map(String)
                                    : [];
                                  const rows = mappingEdits ?? parseMappingRows(committedSpecs);
                                  return (
                                    <ModelMappingsEditor
                                      rows={rows}
                                      onChange={onSetMappingEdits}
                                      clientModels={clientModels}
                                      ocrModels={models}
                                      disabled={busy}
                                    />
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
                  <span style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)'}}>
                    {t('clients.gatewayAutoSaveHint')}
                  </span>
                )}
              </div>
              {savedNotice && (
                <div style={{ gridColumn: '1 / -1', padding: '8px 10px', borderRadius: '6px', background: 'color-mix(in srgb, var(--accent) 8%, transparent)', border: '1px solid color-mix(in srgb, var(--accent) 25%, transparent)', color: 'var(--text-muted)', fontSize: 'var(--text-xs)', lineHeight: 'var(--leading-normal)'}}>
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
