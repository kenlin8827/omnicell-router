import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronUp, Maximize2, Settings2 } from 'lucide-react';
import { Combobox, type ComboboxOption } from './Combobox';
import { Dialog } from './Dialog';
import { Drawer } from './Drawer';
import { Field } from './Form';
import { ModelMappingsEditor } from './ModelMappingsEditor';
import { SegGroup } from './SegGroup';
import { Switch } from './Switch';
import {
  api,
  opencodeApi,
  type ApiKeyItem,
  type ClientModelOption,
  type PluginConfigFieldInfo,
  type PluginConfigSectionInfo,
  type PluginViewInfo,
} from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { PLUGIN_MODEL_MAPPINGS_KEY } from '../lib/defaults';
import {
  coreEgressScope,
  drawerFields,
  formatMappingSpec,
  groupVisibleFields,
  isCoreCaptureField,
  isCoreEgressField,
  parseMappingRows,
  pickLocaleText,
  type MappingRow,
} from '../lib/plugin-config';
import { sortModelOptions, modelOption } from '../lib/model-options';
import { useToast } from './ToastProvider';
import { FONT_MONO } from '../lib/fonts';
import { humanizeKey } from '../lib/format';

/**
 * Schema-driven settings drawer for one plugin (the operator-facing config: the
 * backend reports the plugin's flat schema plus its current values with defaults
 * merged, this drawer renders one control per field and PUTs the full values
 * object back). Shared by the Plugins page and the Cursor client card so the
 * editor exists exactly once — the client card opens it in place instead of
 * navigating away and discarding its own draft.
 */

/** The schema key is metadata, not a heading: printing it beside every label
 *  repeated the row it belonged to and turned the form into a wall of
 *  identifiers. It stays reachable on hover because backend warnings
 *  (`'previewBytes' failed number validation`) and
 *  `<pluginsRoot>/config/<id>.json` both speak keys — hiding it outright would
 *  leave those unreferenceable, printing it permanently costs the label row. */
const CONFIG_LABEL: React.CSSProperties = { cursor: 'help' };
const CONFIG_NUMBER: React.CSSProperties = { width: 160 };
/** Multi-line text boxes stay SHORT by default: the drawer is a scan surface,
 *  and a 6-row box per long field pushed everything else off screen. Writing
 *  room comes from the per-field expand editor (`pluginPage.configExpand`) and
 *  from the native drag handle. */
const CONFIG_TEXTAREA: React.CSSProperties = {
  width: '100%',
  fontFamily: FONT_MONO,
  fontSize: 'var(--text-sm)',
  resize: 'vertical',
  minHeight: 66,
};
/** Label row with an optional trailing action (the expand button). */
const CONFIG_LABEL_ROW: React.CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 };
const CONFIG_TEXTAREA_ROWS = 3;
/** Fields are separated by a hairline rule instead of floating on the drawer
 *  body's gap alone, so the label→control→hint group of one field never reads
 *  as part of the next. */
const CONFIG_LIST: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 16 };
const CONFIG_DIVIDER: React.CSSProperties = { borderTop: '1px solid var(--divider)', paddingTop: 16 };

/** The type-driven default control, used when a field declares no `control`.
 *  Declaring one that cannot drive the field's type is an install-time error,
 *  so this branch never sees a mismatched pair. */
function renderByType(
  field: PluginConfigFieldInfo,
  raw: string | boolean | undefined,
  setField: (value: string | boolean) => void,
  label: string,
  lang: string
): React.ReactNode {
  switch (field.type) {
    case 'boolean':
      return <Switch checked={raw === true} onChange={setField} ariaLabel={label} />;
    case 'number':
      return (
        <input
          className="input"
          type="number"
          value={String(raw ?? '')}
          min={field.min}
          max={field.max}
          onChange={(e) => setField(e.target.value)}
          style={CONFIG_NUMBER}
        />
      );
    case 'string[]':
      return (
        <textarea
          className="input"
          value={String(raw ?? '')}
          onChange={(e) => setField(e.target.value)}
          rows={CONFIG_TEXTAREA_ROWS}
          style={CONFIG_TEXTAREA}
        />
      );
    case 'enum':
      return (
        <Combobox
          value={String(raw ?? '')}
          onChange={setField}
          options={(field.values ?? []).map((v) => ({
            value: v,
            label: pickLocaleText(field.enumLabels?.[v], lang) ?? v,
          }))}
          placeholder={label}
        />
      );
    default:
      return <input className="input" value={String(raw ?? '')} onChange={(e) => setField(e.target.value)} style={{ width: '100%' }} />;
  }
}

/** Drawer draft: string/number/enum keep their raw input text, string[] is
 *  newline-joined, booleans stay booleans. Typed conversion happens on save. */
type ConfigDraft = Record<string, string | boolean>;

/** Seed the draft from the merged values the backend returned. */
function buildDraft(schema: PluginConfigFieldInfo[], values: Record<string, unknown>): ConfigDraft {
  const draft: ConfigDraft = {};
  for (const field of schema) {
    const value = values[field.key] ?? field.default;
    if (field.type === 'boolean') draft[field.key] = value === true;
    else if (field.type === 'string[]') draft[field.key] = Array.isArray(value) ? value.map((v) => String(v)).join('\n') : '';
    else draft[field.key] = value === undefined || value === null ? '' : String(value);
  }
  return draft;
}

/** Serialize the draft back to typed values for the PUT body. Every schema key
 *  is sent — the backend expects the FULL values object. */
function buildValues(schema: PluginConfigFieldInfo[], draft: ConfigDraft): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of schema) {
    const raw = draft[field.key];
    if (field.type === 'boolean') {
      values[field.key] = raw === true;
    } else if (field.type === 'string[]') {
      // One entry per line, trimmed, empty lines dropped.
      values[field.key] = String(raw ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    } else if (field.type === 'number') {
      const num = Number(raw);
      values[field.key] = raw === '' || Number.isNaN(num) ? (typeof field.default === 'number' ? field.default : 0) : num;
    } else {
      values[field.key] = String(raw ?? '');
    }
  }
  return values;
}

export interface PluginConfigDrawerProps {
  /** Target plugin. The drawer is mounted only while one is selected, so it
   *  never renders another plugin's schema. */
  plugin: PluginViewInfo;
  onClose: () => void;
  /** Show the "model selection lives in Client Hub" pointer. Off when the
   *  drawer is opened FROM that page — telling the reader to go where they
   *  already are is noise. */
  showClientsGuide?: boolean;
  /** Display name of the Client Hub card this plugin's `card` fields are edited
   *  on (the guide note names it). Omitted = the plugin's own name. */
  cardClientName?: string;
}

export const PluginConfigDrawer: React.FC<PluginConfigDrawerProps> = ({
  plugin,
  onClose,
  showClientsGuide = true,
  cardClientName,
}) => {
  const { t, lang } = useI18n();
  const toast = useToast();
  const [schema, setSchema] = useState<PluginConfigFieldInfo[]>([]);
  const [sections, setSections] = useState<PluginConfigSectionInfo[]>([]);
  /** Explicit open/closed flag per declared group, keyed by group id. Absent =
   *  the default (`advanced` groups start collapsed, the rest expanded); a
   *  manual toggle only records the override. Collapsing is cosmetic — the
   *  draft keeps every value either way. */
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  /** QUICK vs ADVANCED view. Quick shows only `essential`-marked fields; a
   *  schema without any such field never mounts the toggle at all, so the
   *  historical single-view drawer is unchanged. The draft is shared —
   *  switching views never discards input, and Save always writes every key
   *  (the backend expects the FULL values object), including fields the
   *  current view does not render. */
  const [mode, setMode] = useState<'quick' | 'advanced'>('quick');
  /** Textarea field opened in the large editor (null = closed). The editor edits
   *  the SAME draft entry, so there is nothing to "apply" on close. */
  const [expandTarget, setExpandTarget] = useState<PluginConfigFieldInfo | null>(null);
  const [draft, setDraft] = useState<ConfigDraft>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  /** Catalog model refs for the `model` / `models` controls. Loaded once; a
   *  plugin that declares neither control simply never uses it. */
  const [modelOptions, setModelOptions] = useState<ComboboxOption[]>([]);
  /** Raw OCR models (with effort declarations) for `ModelMappingsEditor`. */
  const [gatewayModels, setGatewayModels] = useState<
    { id: string; name?: string; kind?: string; efforts?: string[] }[]
  >([]);
  /** Client-owned models reported by this gateway's `clientModels()` hook. */
  const [clientModels, setClientModels] = useState<ClientModelOption[]>([]);
  /** Structured rows when the schema declares `modelMappings`; null otherwise. */
  const [mappingRows, setMappingRows] = useState<MappingRow[] | null>(null);
  /** Enabled gateway keys for the `apiKey` control (follow-model-list mode). */
  const [apiKeys, setApiKeys] = useState<ApiKeyItem[]>([]);

  useEffect(() => {
    let cancelled = false;
    api
      .getApiKeys()
      .then((res) => {
        if (!cancelled) setApiKeys((res.keys ?? []).filter((key) => key.enabled));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .listGatewayModels()
      .then((models) => {
        if (cancelled) return;
        setGatewayModels(models);
        // Same ordering as every other model dropdown (auto aliases, combos,
        // then registered ids) -- sortModelOptions is the single ordering rule.
        // These values land in a plugin's config, so the row is config-bound:
        // the id stays on the trigger/tags, the name leads the panel row.
        const sorted = sortModelOptions(models.map((m) => ({ ...modelOption(m.id, m.name, { configBound: true }), kind: m.kind })));
        setModelOptions(sorted);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Load the schema/values whenever the target changes. A 404 (disabled/unloaded
  // plugin) surfaces inline in the drawer body.
  useEffect(() => {
    let cancelled = false;
    setSchema([]);
    setSections([]);
    setOpenGroups({});
    setExpandTarget(null);
    setDraft({});
    setClientModels([]);
    setMappingRows(null);
    setError(null);
    setMode('quick');
    setWarnings([]);
    setSaved(false);
    setLoading(true);
    opencodeApi
      .getPluginConfig(plugin.id)
      .then((res) => {
        if (cancelled) return;
        const nextSchema = res.schema ?? [];
        setSchema(nextSchema);
        setSections(res.sections ?? []);
        setDraft(buildDraft(nextSchema, res.values ?? {}));
        setClientModels(res.clientModels ?? []);
        const hasMappings = nextSchema.some((field) => field.key === PLUGIN_MODEL_MAPPINGS_KEY);
        const committed = Array.isArray(res.values?.[PLUGIN_MODEL_MAPPINGS_KEY])
          ? (res.values[PLUGIN_MODEL_MAPPINGS_KEY] as unknown[]).map(String)
          : [];
        setMappingRows(hasMappings ? parseMappingRows(committed) : null);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [plugin.id]);

  const save = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    setWarnings([]);
    setSaved(false);
    try {
      let next = draft;
      // Follow mode is a SNAPSHOT, exactly like the clients page: the plugin
      // never receives the key secret and core exposes no key-policy lookup to
      // plugins, so the console resolves the key's allowed models here and
      // stores the resulting ids. Re-save after changing the key's policy.
      if (next.modelListMode === 'follow') {
        // The binding field is the gateway's OWN declaration (`accountKeyId`
        // today), never a hardcoded name.
        const keyField = schema.find((field) => field.control === 'apiKey')?.key;
        const keyId = keyField ? String(next[keyField] ?? '') : '';
        if (!keyId) {
          toast.error(t('clients.followNoKey'));
          return;
        }
        const view = await api.getKeyModels(keyId);
        next = {
          ...next,
          models: view.models.filter((model) => model.allowed).map((model) => model.id).join('\n'),
        };
      }
      const payload = buildValues(schema, next);
      const hasMappings = schema.some((field) => field.key === PLUGIN_MODEL_MAPPINGS_KEY);
      if (hasMappings && mappingRows !== null) {
        payload[PLUGIN_MODEL_MAPPINGS_KEY] = mappingRows.map(formatMappingSpec).filter(Boolean);
      }
      const res = await opencodeApi.putPluginConfig(plugin.id, payload);
      setDraft(buildDraft(schema, res.values ?? {}));
      if (res.clientModels) setClientModels(res.clientModels);
      if (hasMappings) {
        const savedSpecs = Array.isArray(res.values?.[PLUGIN_MODEL_MAPPINGS_KEY])
          ? (res.values[PLUGIN_MODEL_MAPPINGS_KEY] as unknown[]).map(String)
          : [];
        setMappingRows(parseMappingRows(savedSpecs));
      }
      setWarnings(res.warnings ?? []);
      setSaved(true);
      toast.success(t('pluginPage.configSaved'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  /** The three states of the core outbound-egress switch, in the operator's words
   *  (ADR-0018 Revision 5). Core INJECTS that field, so its labels are console chrome
   *  and come from the translation tables — a package author's manifest never
   *  names its own override. */
  const coreEgressLabel = (value: string): string =>
    value === 'proxy' ? t('pluginPage.egressProxy')
      : value === 'direct' ? t('pluginPage.egressDirect')
        : t('pluginPage.egressInherit');

  const renderConfigField = (field: PluginConfigFieldInfo): React.ReactNode => {
    const coreEgress = isCoreEgressField(field);
    const coreCapture = isCoreCaptureField(field);
    // The switch reaches two kinds of package (ADR-0022 amendment): a gateway
    // owns the exit under its claimed hosts, a model-service owns the egress of its
    // own dials. The machine values are shared; the sentence is not.
    const egressWire = coreEgress && coreEgressScope(plugin.types) === 'wire';
    const declared = coreEgress
      ? t(egressWire ? 'pluginPage.egressWireTitle' : 'pluginPage.egressTitle')
      : coreCapture
        ? t('pluginPage.captureTitle')
        : pickLocaleText(field.title, lang);
    // A manifest may omit `title` entirely or ship it only for other locales
    // (the BCP-47 map falls through to en-US). Rather than print the raw
    // identifier as a heading, fall back to a spaced-out key; the exact key
    // stays on the label's tooltip, because that is what backend warnings quote
    // and what config/<id>.json stores.
    const label = declared ?? humanizeKey(field.key);
    const hint = coreEgress
      ? t(egressWire ? 'pluginPage.egressWireDesc' : 'pluginPage.egressDesc')
      : coreCapture
        ? t('pluginPage.captureDesc')
        : pickLocaleText(field.desc, lang);
    const raw = draft[field.key];
    const setField = (value: string | boolean): void => setDraft((prev) => ({ ...prev, [field.key]: value }));

    let control: React.ReactNode;
    switch (field.control ?? null) {
      // The closed console widget vocabulary (ADR-0017 §7). A control only
      // overrides HOW the value is edited -- storage, validation and merge stay
      // type-driven, so `model` is still a plain string in config/<id>.json.
      case 'textarea':
        control = (
          <textarea
            className="input"
            value={String(raw ?? '')}
            onChange={(e) => setField(e.target.value)}
            rows={CONFIG_TEXTAREA_ROWS}
            style={CONFIG_TEXTAREA}
          />
        );
        break;
      case 'model':
        control = (
          <Combobox
            value={String(raw ?? '')}
            onChange={setField}
            options={modelOptions}
            placeholder={label}
            clearable
          />
        );
        break;
      case 'models': {
        // Same multi-select the clients page uses for its model list: chips
        // render inside the trigger and picking toggles, so this is one widget
        // with two hosts rather than a second hand-rolled chip wall.
        const picked = String(raw ?? '')
          .split('\n')
          .map((v) => v.trim())
          .filter((v) => v !== '');
        control = (
          <Combobox
            multiple
            value={picked}
            onChange={(next) => setField(next.join('\n'))}
            options={modelOptions}
            placeholder={t('pluginPage.configAddModel')}
            panelMinWidth={360}
          />
        );
        break;
      }
      case 'mappings':
        control = (
          <ModelMappingsEditor
            rows={mappingRows ?? []}
            onChange={setMappingRows}
            clientModels={clientModels}
            ocrModels={gatewayModels}
            disabled={saving}
          />
        );
        break;
      case 'segmented':
        // A short closed choice (none / custom / follow) as joined buttons --
        // the console's own mode switches, so a 3-way plugin option does not
        // have to masquerade as a dropdown. `enumLabels` supplies the text;
        // a value without a label falls back to the raw value.
        control = (
          <SegGroup
            size="sm"
            value={String(raw ?? '')}
            onChange={setField}
            options={(((field.values as string[] | undefined) ?? []) as string[]).map((value) => ({
              value,
              label: coreEgress
                ? coreEgressLabel(value)
                : pickLocaleText(field.enumLabels?.[value], lang) ?? value,
            }))}
          />
        );
        break;
      case 'apiKey':
        // Stable key id, never the secret: the label/meta come from the live
        // key list so a rename shows up without touching the stored value.
        control = (
          <Combobox
            value={String(raw ?? '')}
            onChange={setField}
            options={apiKeys.map((key) => ({
              value: key.id,
              label: key.name,
              meta: key.key.length > 12 ? `${key.key.slice(0, 8)}…${key.key.slice(-4)}` : undefined,
            }))}
            placeholder={label}
            clearable
          />
        );
        break;
      default:
        control = renderByType(field, raw, setField, label, lang);
    }

    return (
      <Field
        label={
          <span style={CONFIG_LABEL_ROW}>
            <span style={CONFIG_LABEL} title={label === field.key ? undefined : field.key}>
              {label}
            </span>
            {field.control === 'textarea' ? (
              <button
                type="button"
                className="btn btn-sm btn-icon"
                title={t('pluginPage.configExpand')}
                aria-label={t('pluginPage.configExpand')}
                onClick={() => setExpandTarget(field)}
              >
                <Maximize2 size={11} aria-hidden />
              </button>
            ) : null}
          </span>
        }
        hint={hint}
        inline={field.type === 'boolean'}
        spread={field.type === 'boolean'}
      >
        {control}
      </Field>
    );
  };

  // Quick vs advanced is another DISPLAY-only filter over the same draft: the
  // quick view shows only `essential`-marked fields, everything else stays a
  // save-time participant. A schema without any essential field skips the
  // toggle entirely and keeps the historical single view. In the quick view the
  // per-section `advanced` collapsing is dropped — the subset is already the
  // short form, so collapsing it again would hide declared essentials.
  const hasEssential = schema.some((field) => field.essential === true);
  // `quick` applies only when the manifest marks essentials; otherwise the
  // schema has ONE view and the subset filter would empty the drawer.
  const quickView = mode === 'quick' && hasEssential;
  // Placement is the manifest's call: `card` fields belong to the Client Hub
  // card and `none` fields are dead config — neither is rendered a second time
  // here; the apiKey control is card state by contract.
  const cardFields = schema.filter((field) => field.placement === 'card');
  const visibleSchema = drawerFields(schema, quickView ? 'quick' : 'advanced');
  const visibleSections = quickView
    ? sections.filter((s) => visibleSchema.some((f) => f.section === s.id)).map((s) => ({ ...s, advanced: false }))
    : sections;
  // `visibleWhen` filters the RENDER only (ADR-0017 §7): the draft keeps every
  // value, so a field that is hidden at the moment still saves what it last held
  // — and the backend still validates it. Grouping inherits the same rule: an
  // all-hidden section renders no heading at all.
  const configGroups = groupVisibleFields(visibleSchema, visibleSections, draft);

  return (
    <>
      <Drawer
        title={
          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Settings2 size={17} aria-hidden />
            <span>{t('pluginPage.configTitle')}</span>
          </span>
        }
        subtitle={`${plugin.name} · ${plugin.id} · ${plugin.version}`}
        onClose={() => {
          // Closing the drawer must not leave the expand editor mounted on a
          // stale field (it renders above the drawer, so it would survive).
          setExpandTarget(null);
          onClose();
        }}
        closeLabel={t('common.close')}
        width="min(640px, 94vw)"
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void save()}
              disabled={saving || loading || error !== null}
            >
              {t('pluginPage.configSave')}
            </button>
          </>
        }
      >
        {loading ? (
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>{t('common.loading')}</div>
        ) : error !== null ? (
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--accent-rose)' }}>
            {t('pluginPage.configInvalid')}: {error}
          </div>
        ) : (
          <>
            {showClientsGuide && cardFields.length > 0 && (
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)', marginBottom: '12px' }}>
                {t('pluginPage.gatewayModelsMoved', { client: cardClientName ?? plugin.name })}{' '}
                <Link to="/clients/config">{t('pluginPage.cursorOpenClients')}</Link>
              </div>
            )}
            {hasEssential && (
              <div style={{ display: 'flex', justifyContent: 'flex-start' }}>
                <SegGroup
                  size="md"
                  value={mode}
                  onChange={(v) => setMode(v as 'quick' | 'advanced')}
                  options={[
                    { value: 'quick', label: t('pluginPage.configModeQuick') },
                    { value: 'advanced', label: t('pluginPage.configModeAdvanced') },
                  ]}
                />
              </div>
            )}
            {schema.length === 0 ? (
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>{t('pluginPage.configEmpty')}</div>
            ) : (
              configGroups.map((group) => {
                const key = group.id ?? '__top';
                const heading = group.title !== undefined ? pickLocaleText(group.title, lang) : undefined;
                // Every declared group renders as one collapsible CARD: the
                // heading row is a real button (keyboard-reachable), `advanced`
                // groups start collapsed, the rest expanded. The ungrouped block
                // has no heading and no card — it renders flat, always open.
                const open = openGroups[key] ?? !group.advanced;
                return (
                  <div
                    key={key}
                    className={
                      heading
                        ? `form-section form-section-card${open ? '' : ' form-section-card-closed'}`
                        : 'form-section'
                    }
                  >
                    {heading ? (
                      <button
                        type="button"
                        className="form-section-toggle"
                        aria-expanded={open}
                        onClick={() => setOpenGroups((prev) => ({ ...prev, [key]: !open }))}
                      >
                        <span className="form-section-title">{heading}</span>
                        {open ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
                      </button>
                    ) : null}
                    {open ? (
                      <div className={heading ? 'form-section-card-body' : undefined} style={CONFIG_LIST}>
                        {group.fields.map((field, index) => (
                          <div key={field.key} style={index === 0 ? undefined : CONFIG_DIVIDER}>
                            {renderConfigField(field)}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
            {warnings.length > 0 ? (
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--accent-amber)' }}>
                <div style={{ fontWeight: 'var(--font-semibold)' }}>{t('pluginPage.configWarnings')}</div>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {warnings.map((warning, index) => (
                    <li key={index}>{warning}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {saved && warnings.length === 0 ? (
              <div style={{ fontSize: 'var(--text-sm)', color: 'var(--accent-emerald)' }}>{t('pluginPage.configSaved')}</div>
            ) : null}
          </>
        )}
      </Drawer>
      {expandTarget ? (
        <Dialog
          title={pickLocaleText(expandTarget.title, lang) ?? humanizeKey(expandTarget.key)}
          // The field's own hint, not its key: the key stays a hover affordance
          // (see CONFIG_LABEL) so nothing re-introduces it at full weight, and
          // the hint is the useful context once the drawer behind is covered.
          subtitle={pickLocaleText(expandTarget.desc, lang)}
          onClose={() => setExpandTarget(null)}
          closeLabel={t('common.close')}
          maxSize={{ width: 'min(1040px, 92vw)', height: '84vh' }}
          footerRight={
            <button type="button" className="btn btn-primary" onClick={() => setExpandTarget(null)}>
              {t('common.close')}
            </button>
          }
        >
          {/* `flex: 1` + `minHeight: 0` fills the fixed-height card body (see
              Dialog's body comment); the drawer behind stays scroll-locked. */}
          <textarea
            className="input"
            value={String(draft[expandTarget.key] ?? '')}
            onChange={(e) => setDraft((prev) => ({ ...prev, [expandTarget.key]: e.target.value }))}
            style={{
              flex: 1,
              minHeight: 0,
              width: '100%',
              resize: 'none',
              fontFamily: FONT_MONO,
              fontSize: 'var(--text-sm)',
            }}
          />
        </Dialog>
      ) : null}
    </>
  );
};
