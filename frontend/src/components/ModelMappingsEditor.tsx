import React, { useMemo, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { Combobox } from './Combobox';
import { Dialog } from './Dialog';
import { SuggestInput, type SuggestSuggestion } from './SuggestInput';
import { Switch } from './Switch';
import { useI18n } from '../i18n/I18nContext';
import { FONT_MONO } from '../lib/fonts';
import { effortOptionList, EFFORT_LADDER } from '../lib/effort';
import { modelOption } from '../lib/model-options';
import { modelRefBadge } from '../lib/modelRefBadge';
import { type MappingRow } from '../lib/plugin-config';
import type { ClientModelOption } from '../lib/api';

export interface ModelMappingsEditorProps {
  rows: MappingRow[];
  onChange: (rows: MappingRow[]) => void;
  clientModels: readonly ClientModelOption[];
  ocrModels: readonly { id: string; name?: string; kind?: string; efforts?: string[] }[];
  disabled?: boolean;
  placeholderClientId?: string;
}

const ROW_GRID: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '32px minmax(120px, 1fr) minmax(150px, 1.2fr) minmax(96px, 0.7fr) minmax(80px, 1fr) 24px',
  gap: '6px',
  alignItems: 'center',
};

/** Seed of the trailing add-row. It lives in editor-local state and is never
 *  emitted to the parent while blank — an abandoned row is simply not saved
 *  (the serializers drop rows that lack both client id and target). */
const BLANK_ROW: MappingRow = { clientId: '', target: '', effort: '', label: '', enabled: true };

/**
 * Reusable row-table editor for the global `modelMappings` contract
 * (`[!]clientId=target[@effort][#label]`), shared by the Client Hub card and
 * the plugin settings drawer.
 *
 * Edits like the combo member list: the real rows plus ONE permanent trailing
 * add-row (dashed border, `+` gutter). The add-row accumulates edits in local
 * state; the moment a client id lands it commits as a real row and a fresh
 * blank appears beneath, so a blank line is never carried into the contract.
 */
export const ModelMappingsEditor: React.FC<ModelMappingsEditorProps> = ({
  rows,
  onChange,
  clientModels,
  ocrModels,
  disabled = false,
  placeholderClientId,
}) => {
  const { t } = useI18n();
  const [staging, setStaging] = useState<MappingRow>(BLANK_ROW);
  const [presetPickerOpen, setPresetPickerOpen] = useState(false);
  const [pickedPresets, setPickedPresets] = useState<Set<string>>(new Set());

  const normalizedClientModels = useMemo(() => {
    const byId = new Map<string, ClientModelOption>();
    for (const model of clientModels) {
      const id = model.id.trim();
      if (!id) continue;
      const rawLabel = model.label?.trim();
      const label = rawLabel && rawLabel !== id ? rawLabel : undefined;
      const target = model.target?.trim() || undefined;
      const existing = byId.get(id);
      const incoming: ClientModelOption = { id };
      if (label) incoming.label = label;
      if (model.preset) incoming.preset = true;
      if (target && model.preset) incoming.target = target;
      if (!existing) {
        byId.set(id, incoming);
      } else if (existing.preset && !model.preset) {
        // What the client reported outranks what the plugin shipped, in FULL,
        // whichever order they arrive in: the client's own label wins.
        byId.set(id, incoming);
      } else if (!existing.preset && model.preset) {
        // Already reported by the client: a shipped twin adds nothing — not even a label.
      } else {
        if (!existing.label && label) existing.label = label;
        if (!existing.target && target && model.preset) existing.target = target;
      }
    }
    return [...byId.values()];
  }, [clientModels]);

  // Suggestions are ONLY what the client reports or the plugin ships as a
  // preset. The field's own text is never one: it already IS the value, and
  // listing it would make every typed id match itself and pop a panel over
  // the typing.
  const clientSuggestions = useMemo(
    () =>
      normalizedClientModels.map((model) => {
        const suggestion: SuggestSuggestion = { value: model.id };
        if (model.label) suggestion.label = model.label;
        // A row the plugin shipped — not one the client reported — says so on the row.
        if (model.preset) {
          suggestion.badge = t('clients.mappingPresetBadge');
          suggestion.badgeTip = t('clients.mappingPresetTip');
        }
        return suggestion;
      }),
    [normalizedClientModels, t],
  );

  const presetModels = useMemo(
    () => normalizedClientModels.filter((model) => model.preset),
    [normalizedClientModels],
  );
  const missingPresets = useMemo(() => {
    const present = new Set(rows.map((row) => row.clientId));
    return presetModels.filter((model) => !present.has(model.id));
  }, [presetModels, rows]);

  const openPresetPicker = (): void => {
    setPickedPresets(new Set(missingPresets.map((model) => model.id)));
    setPresetPickerOpen(true);
  };

  const togglePreset = (id: string): void => {
    setPickedPresets((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const allPresetsPicked = missingPresets.length > 0 && missingPresets.every((model) => pickedPresets.has(model.id));

  const toggleAllPresets = (): void => {
    setPickedPresets(allPresetsPicked ? new Set() : new Set(missingPresets.map((model) => model.id)));
  };

  const addPickedPresetRows = (): void => {
    const picked = missingPresets.filter((model) => pickedPresets.has(model.id));
    if (picked.length === 0) return;
    onChange([
      ...rows,
      ...picked.map((model) => {
        // A preset target may carry the row grammar's effort pin
        // (`ultra@high`): split it so the row lands structured (target +
        // effort columns) instead of one string the effort column ignores.
        const raw = model.target ?? '';
        const at = raw.lastIndexOf('@');
        const effort =
          at > 0 && (EFFORT_LADDER as readonly string[]).includes(raw.slice(at + 1).trim().toLowerCase())
            ? raw.slice(at + 1).trim().toLowerCase()
            : '';
        const target = effort ? raw.slice(0, at).trim() : raw;
        return {
          clientId: model.id,
          target,
          effort,
          label: '',
          enabled: true,
        };
      }),
    ]);
    setPresetPickerOpen(false);
  };

  const ocrOptions = useMemo(
    () =>
      ocrModels.map((model) => ({
        ...modelOption(model.id, model.name, { configBound: true }),
        ...modelRefBadge(model.kind, t),
      })),
    [ocrModels, t],
  );

  const levelOptionsFor = (target: string): readonly string[] => {
    const declared = ocrModels.find((model) => model.id === target)?.efforts ?? [];
    const levels = declared.filter((level) => (EFFORT_LADDER as readonly string[]).includes(level));
    return levels.length > 0 ? levels : EFFORT_LADDER;
  };

  const patchRow = (index: number, patch: Partial<MappingRow>): void => {
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const patchStaging = (patch: Partial<MappingRow>): void => {
    const next = { ...staging, ...patch };
    setStaging(next);
    // Combo add-row parity: a non-empty client id turns the staging row into a
    // real row; a target typed first accumulates here until the id lands.
    if (next.clientId.trim()) {
      onChange([...rows, next]);
      setStaging(BLANK_ROW);
    }
  };

  const clientPlaceholder = placeholderClientId ?? t('clients.mappingRowClientId');
  const allEnabled = rows.length > 0 && rows.every((row) => row.enabled);

  /**
   * Real rows plus the staging row as the LAST index — the combo add-row
   * trick. Committing turns the staging values into `rows[last]`, so the
   * numeric key (and its DOM node, focus included) passes to the committed
   * row while the fresh blank slides to a new key; typing straight through a
   * commit never splits into one row per keystroke.
   */
  const displayRows: { row: MappingRow; isAddRow: boolean }[] = [
    ...rows.map((row) => ({ row, isAddRow: false })),
    { row: staging, isAddRow: true },
  ];

  /** The four editable cells of a row; the gutter (switch / `+`) and the
   *  trailing action cell differ between real rows and the add-row. */
  const mappingCells = (row: MappingRow, patch: (p: Partial<MappingRow>) => void, isAddRow: boolean) => {
    const cellDim: React.CSSProperties = { minWidth: 0, opacity: row.enabled ? 1 : 0.52 };
    const clientIdPlaceholder = isAddRow ? t('clients.mappingAddRowPlaceholder') : clientPlaceholder;
    return (
      <>
        <div style={cellDim}>
          {/* An id is free text the suggestions only help with: the field is
              typed in directly (the input IS the value) and the list is a
              hint — an id the client has not reported yet is still legal. */}
          <SuggestInput
            value={row.clientId}
            disabled={disabled}
            onChange={(v) => patch({ clientId: v })}
            suggestions={clientSuggestions}
            placeholder={clientIdPlaceholder}
            panelMinWidth={320}
            style={{ fontFamily: FONT_MONO }}
          />
        </div>
        <div style={cellDim}>
          <Combobox
            value={row.target}
            disabled={disabled}
            onChange={(v) => {
              const target = v ?? '';
              patch(
                levelOptionsFor(target).includes(row.effort) ? { target } : { target, effort: '' },
              );
            }}
            options={ocrOptions}
            placeholder={t('clients.mappingRowTarget')}
            panelMinWidth={320}
          />
        </div>
        <div style={cellDim}>
          <Combobox
            value={row.effort}
            disabled={disabled}
            clearable
            onChange={(v) => patch({ effort: v ?? '' })}
            options={effortOptionList(t, levelOptionsFor(row.target)).filter((option) => option.value !== '')}
            placeholder={t('clients.mappingRowLevel')}
            panelMinWidth={200}
          />
        </div>
        <div style={cellDim}>
          <input
            className="input"
            value={row.label}
            disabled={disabled}
            onChange={(e) => patch({ label: e.target.value })}
            placeholder={
              row.target
                ? 'OCR · ' + row.target + (row.effort ? ' · ' + row.effort : '')
                : t('clients.mappingRowLabel')
            }
          />
        </div>
      </>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
      {presetModels.length > 0 ? (
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="btn btn-sm"
            disabled={disabled || missingPresets.length === 0}
            onClick={openPresetPicker}
            title={t('clients.mappingApplyPresets')}
          >
            {t('clients.mappingApplyPresets')}
          </button>
        </div>
      ) : null}
      <div style={{ ...ROW_GRID, color: 'var(--text-dim)' }}>
        {rows.length > 0 ? (
          <Switch
            size="sm"
            checked={allEnabled}
            disabled={disabled}
            ariaLabel={t('clients.mappingToggleAll')}
            onChange={(checked) => onChange(rows.map((row) => ({ ...row, enabled: checked })))}
          />
        ) : (
          <span />
        )}
        <span>{t('clients.mappingRowClientId')}</span>
        <span>{t('clients.mappingRowTarget')}</span>
        <span>{t('clients.mappingRowLevel')}</span>
        <span>{t('clients.mappingRowLabel')}</span>
        <span />
      </div>
      {displayRows.map(({ row, isAddRow }, index) => (
        <div
          key={index}
          // The add-row frame is an INSET outline, not a border: a border would
          // take a pixel per side and shift that row's grid off the header's
          // columns; an outline takes no space, so every row shares one grid.
          style={{
            ...ROW_GRID,
            outline: isAddRow ? '1px dashed var(--divider)' : undefined,
            outlineOffset: -1,
            borderRadius: 6,
          }}
        >
          {isAddRow ? (
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--text-dim)',
              }}
            >
              <Plus size={13} />
            </span>
          ) : (
            <Switch
              size="sm"
              checked={row.enabled}
              disabled={disabled}
              ariaLabel={t('clients.mappingRowToggle')}
              onChange={(enabled) => patchRow(index, { enabled })}
            />
          )}
          {mappingCells(row, isAddRow ? patchStaging : (p) => patchRow(index, p), isAddRow)}
          {isAddRow ? (
            <span />
          ) : (
            <button
              type="button"
              disabled={disabled}
              onClick={() => onChange(rows.filter((_, i) => i !== index))}
              title={t('clients.mappingRowRemove')}
              aria-label={t('clients.mappingRowRemove')}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: 'none',
                border: 'none',
                padding: 0,
                cursor: 'pointer',
                color: 'var(--text-dim)',
              }}
            >
              <X size={12} />
            </button>
          )}
        </div>
      ))}
      {normalizedClientModels.length === 0 ? (
        <span style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
          {t('clients.mappingCatalogEmpty')}
        </span>
      ) : null}
      {presetPickerOpen ? (
        <Dialog
          title={t('clients.mappingPresetDialogTitle')}
          subtitle={t('clients.mappingPresetDialogDesc')}
          onClose={() => setPresetPickerOpen(false)}
          closeLabel={t('common.cancel')}
          width={520}
          footerLeft={
            <button type="button" className="btn btn-sm" onClick={toggleAllPresets}>
              {allPresetsPicked ? t('clients.mappingPresetDeselectAll') : t('clients.mappingPresetSelectAll')}
            </button>
          }
          footerRight={
            <>
              <button type="button" className="btn" onClick={() => setPresetPickerOpen(false)}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={pickedPresets.size === 0}
                onClick={addPickedPresetRows}
              >
                {t('clients.mappingPresetConfirm', { n: pickedPresets.size })}
              </button>
            </>
          }
        >
          <div className="list-group" style={{ maxHeight: 320, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
            {missingPresets.map((model) => (
              <label
                key={model.id}
                className="list-row"
                style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', fontSize: 'var(--text-sm)', cursor: 'pointer' }}
              >
                <input
                  type="checkbox"
                  checked={pickedPresets.has(model.id)}
                  onChange={() => togglePreset(model.id)}
                />
                <span>{model.label ?? model.id}</span>
                <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, fontFamily: FONT_MONO }}>
                  {model.label ? (
                    <span style={{ color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {model.id}
                    </span>
                  ) : null}
                  {model.target ? (
                    <span style={{ color: 'var(--accent)', whiteSpace: 'nowrap' }}>→ {model.target}</span>
                  ) : null}
                </span>
              </label>
            ))}
          </div>
        </Dialog>
      ) : null}
    </div>
  );
};
