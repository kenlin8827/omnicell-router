import React, { useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { Combobox, type ComboboxOption } from './Combobox';
import { InfoTip } from './InfoTip';
import { Switch } from './Switch';
import { useToast } from './ToastProvider';
import { useI18n } from '../i18n/I18nContext';
import { FONT_MONO } from '../lib/fonts';
import { effortOptionList, EFFORT_LADDER } from '../lib/effort';
import { modelOption } from '../lib/model-options';
import { modelRefBadge } from '../lib/modelRefBadge';
import { matchMappingPattern, type MappingRow } from '../lib/plugin-config';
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

/**
 * Reusable row-table editor for the global `modelMappings` contract
 * (`[!]clientId=target[@effort][#label]`), shared by the Client Hub card and
 * the plugin settings drawer.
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
  const toast = useToast();
  const [batch, setBatch] = useState<{ pattern: string; target: string }>({ pattern: '', target: '' });

  const normalizedClientModels = useMemo(() => {
    const byId = new Map<string, ClientModelOption>();
    for (const model of clientModels) {
      const id = model.id.trim();
      if (!id) continue;
      const rawLabel = model.label?.trim();
      const label = rawLabel && rawLabel !== id ? rawLabel : undefined;
      const existing = byId.get(id);
      if (!existing) byId.set(id, label ? { id, label } : { id });
      else if (!existing.label && label) existing.label = label;
    }
    return [...byId.values()];
  }, [clientModels]);

  const clientModelIds = useMemo(
    () => normalizedClientModels.map((model) => model.id),
    [normalizedClientModels],
  );

  const clientOptionFor = (model: ClientModelOption): ComboboxOption =>
    model.label && model.label !== model.id
      ? { value: model.id, label: model.label, sublabel: model.id, triggerLabel: model.id }
      : { value: model.id, label: model.id };

  const clientOptionsForRow = (currentId: string): ComboboxOption[] => {
    const trimmed = currentId.trim();
    const list = normalizedClientModels.map(clientOptionFor);
    if (trimmed && !normalizedClientModels.some((model) => model.id === trimmed)) {
      list.unshift({ value: trimmed, label: trimmed });
    }
    return list;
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

  const clientPlaceholder = placeholderClientId ?? t('clients.mappingRowClientId');
  const allEnabled = rows.length > 0 && rows.every((row) => row.enabled);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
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
      {rows.map((row, index) => {
        const cellDim: React.CSSProperties = { minWidth: 0, opacity: row.enabled ? 1 : 0.52 };
        return (
          <div key={index} style={ROW_GRID}>
            <Switch
              size="sm"
              checked={row.enabled}
              disabled={disabled}
              ariaLabel={t('clients.mappingRowToggle')}
              onChange={(enabled) => patchRow(index, { enabled })}
            />
            <div style={cellDim}>
              {normalizedClientModels.length > 0 ? (
                <Combobox
                  value={row.clientId}
                  disabled={disabled}
                  allowCustom
                  onChange={(v) => patchRow(index, { clientId: v ?? '' })}
                  options={clientOptionsForRow(row.clientId)}
                  placeholder={clientPlaceholder}
                  panelMinWidth={320}
                />
              ) : (
                <input
                  className="input"
                  value={row.clientId}
                  disabled={disabled}
                  onChange={(e) => patchRow(index, { clientId: e.target.value })}
                  placeholder={clientPlaceholder}
                  style={{ fontFamily: FONT_MONO }}
                />
              )}
            </div>
            <div style={cellDim}>
              <Combobox
                value={row.target}
                disabled={disabled}
                onChange={(v) => {
                  const target = v ?? '';
                  patchRow(
                    index,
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
                onChange={(v) => patchRow(index, { effort: v ?? '' })}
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
                onChange={(e) => patchRow(index, { label: e.target.value })}
                placeholder={
                  row.target
                    ? 'OCR · ' + row.target + (row.effort ? ' · ' + row.effort : '')
                    : t('clients.mappingRowLabel')
                }
              />
            </div>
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
          </div>
        );
      })}
      {rows.length === 0 && (
        <span style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
          {t('clients.mappingEmpty')}
        </span>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
        <button
          type="button"
          className="btn btn-sm"
          disabled={disabled}
          onClick={() => onChange([...rows, { clientId: '', target: '', effort: '', label: '', enabled: true }])}
        >
          {t('clients.mappingAdd')}
        </button>
        <span style={{ width: 12 }} />
        {normalizedClientModels.length > 0 ? (
          <Combobox
            style={{ width: 150, fontFamily: FONT_MONO }}
            value={batch.pattern}
            disabled={disabled}
            allowCustom
            onChange={(v) => setBatch((prev) => ({ ...prev, pattern: v ?? '' }))}
            options={normalizedClientModels.map(clientOptionFor)}
            placeholder={t('clients.mappingPatternPlaceholder')}
            panelMinWidth={240}
          />
        ) : (
          <input
            className="input"
            style={{ width: 150, fontFamily: FONT_MONO }}
            value={batch.pattern}
            disabled={disabled}
            onChange={(e) => setBatch((prev) => ({ ...prev, pattern: e.target.value }))}
            placeholder={t('clients.mappingPatternPlaceholder')}
            title={t('clients.mappingPatternHint')}
          />
        )}
        <InfoTip text={t('clients.mappingPatternHint')} />
        {normalizedClientModels.length > 0 ? (
          <Combobox
            style={{ width: 220 }}
            value={batch.target}
            disabled={disabled}
            onChange={(v) => setBatch((prev) => ({ ...prev, target: v ?? '' }))}
            options={ocrOptions}
            placeholder={t('clients.mappingRowTarget')}
            panelMinWidth={320}
          />
        ) : null}
        <button
          type="button"
          className="btn btn-sm"
          disabled={disabled || normalizedClientModels.length === 0 || !batch.pattern.trim()}
          onClick={() => {
            if (!batch.target) {
              toast.error(t('clients.mappingPatternNeedsTarget'));
              return;
            }
            const matches = matchMappingPattern(batch.pattern, clientModelIds).filter(
              (id) => !rows.some((row) => row.clientId === id),
            );
            if (matches.length === 0) {
              toast.error(t('clients.mappingPatternNoMatch'));
              return;
            }
            onChange([
              ...rows,
              ...matches.map((id) => ({ clientId: id, target: batch.target, effort: '', label: '', enabled: true })),
            ]);
            setBatch((prev) => ({ ...prev, pattern: '' }));
          }}
        >
          {t('clients.mappingAddByPattern')}
        </button>
      </div>
      {normalizedClientModels.length === 0 ? (
        <span style={{ color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
          {t('clients.mappingCatalogEmpty')}
        </span>
      ) : null}
    </div>
  );
};
