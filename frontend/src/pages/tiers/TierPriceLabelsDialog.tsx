import React, { useEffect, useState } from 'react';
import { GripVertical, Loader2, Plus, RefreshCw, Save, X } from 'lucide-react';
import { Dialog } from '../../components/Dialog';
import { Combobox } from '../../components/Combobox';
import { useI18n } from '../../i18n/I18nContext';
import { ICON_SIZE } from '../../lib/icon-size';
import { useDragSort } from '../../lib/use-drag-sort';
import {
  DEFAULT_PRICE_LABELS,
  DEFAULT_TIER_PRICE_LABELS,
  PRICE_LABEL_FACTORY_NAME_KEYS,
  PRICE_LABEL_FIXED_NAME_KEYS,
  PRICE_LABEL_FREE,
  PRICE_LABEL_UNKNOWN,
  priceLabelColor,
  priceLabelName,
  type PriceLabel,
} from '../../lib/defaults';

export type PriceLabelTier = 'lite' | 'plus' | 'pro' | 'ultra';
export const PRICE_LABEL_TIERS: PriceLabelTier[] = ['lite', 'plus', 'pro', 'ultra'];
const TIER_LABEL_KEYS: Record<PriceLabelTier, string> = {
  lite: 'tierPolicy.tierLite',
  plus: 'tierPolicy.tierPlus',
  pro: 'tierPolicy.tierPro',
  ultra: 'tierPolicy.tierUltra',
};
const MAX_RANGE_LABELS = 12;
const MAX_NAME = 40;

export interface LabelRowDraft {
  id: string;
  name: string;
  maxInput: string;
  maxOutput: string;
}


const toDraft = (labels: readonly PriceLabel[]): LabelRowDraft[] =>
  labels.map((l) => ({
    id: l.id,
    name: l.name ?? '',
    maxInput: l.maxInput !== undefined ? String(l.maxInput) : '',
    maxOutput: l.maxOutput !== undefined ? String(l.maxOutput) : '',
  }));

const boundOf = (raw: string): number | undefined => {
  const s = raw.trim();
  if (s === '') return undefined;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

/** Draft rows → config-shaped range labels. The last row is the open top and
 *  drops its bounds (mirrors backend `sanitizePriceLabels`). */
export const cleanLabelRows = (rows: LabelRowDraft[]): PriceLabel[] =>
  rows.map((row, i) => {
    const out: PriceLabel = { id: row.id };
    const name = row.name.trim().slice(0, MAX_NAME);
    if (name) out.name = name;
    if (i < rows.length - 1) {
      const maxInput = boundOf(row.maxInput);
      const maxOutput = boundOf(row.maxOutput);
      if (maxInput !== undefined) out.maxInput = maxInput;
      if (maxOutput !== undefined) out.maxOutput = maxOutput;
    }
    return out;
  });

const FACTORY_CLEAN = cleanLabelRows(toDraft(DEFAULT_PRICE_LABELS));

/** Mirror of backend `priceLabelOrderError`: bounds must relax row by row
 *  (cleaned rows, so the open-top last row is always unbounded). True when a
 *  later row is tighter than the row above it. */
export const priceLabelOrderInvalid = (rows: LabelRowDraft[]): boolean => {
  const labels = cleanLabelRows(rows);
  const bound = (v: number | undefined): number => (v === undefined ? Infinity : v);
  for (let i = 1; i < labels.length; i++) {
    const prev = labels[i - 1]!;
    const cur = labels[i]!;
    if (bound(cur.maxInput) < bound(prev.maxInput) || bound(cur.maxOutput) < bound(prev.maxOutput)) return true;
  }
  return false;
};

/**
 * Translate the dialog drafts into the save payload. `null` means "factory"
 * (the backend deletes the field); a rung list equal to its factory default
 * under the effective labels is also sent as `null`, and an empty list is a
 * legal "admit none" so it is sent as `[]`.
 */
export const buildPriceLabelSave = (
  rows: LabelRowDraft[],
  tierDrafts: Record<PriceLabelTier, string[]>,
): { labels: PriceLabel[] | null; rungLabels: Record<PriceLabelTier, string[] | null> } => {
  const labels = cleanLabelRows(rows);
  const known = new Set<string>([PRICE_LABEL_FREE, PRICE_LABEL_UNKNOWN, ...labels.map((l) => l.id)]);
  const rungLabels = {} as Record<PriceLabelTier, string[] | null>;
  for (const tier of PRICE_LABEL_TIERS) {
    const list = tierDrafts[tier].filter((id) => known.has(id));
    const factory = DEFAULT_TIER_PRICE_LABELS[tier].filter((id) => known.has(id));
    const isFactory = list.length === factory.length && list.every((id, i) => id === factory[i]);
    rungLabels[tier] = isFactory ? null : list;
  }
  const labelsIsFactory = JSON.stringify(labels) === JSON.stringify(FACTORY_CLEAN);
  return { labels: labelsIsFactory ? null : labels, rungLabels };
};

const chipBtnStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 'var(--control-h-xs, 24px)',
  height: 'var(--control-h-xs, 24px)',
  padding: 0,
  border: 'none',
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  borderRadius: 999,
};

/** One orderable label pill — 30px control tier, `--text-sm` text, matching
 *  the "add label" select in the same row. */
const tierChipStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 2,
  height: 'var(--control-h-sm, 30px)',
  padding: '0 2px 0 10px',
  borderRadius: 999,
  border: '1px solid var(--card-border)',
  background: 'var(--btn-bg)',
  fontSize: 'var(--text-sm)',
  fontWeight: 'var(--font-semibold)',
  lineHeight: 'var(--leading-snug)',
  whiteSpace: 'nowrap',
};

/** Price labels + tier ↔ label mapping editor (ADR-0003 §2). Fixed labels
 *  (`free`, `unknown`) are listed for reference only; the last range row is
 *  the open top range. Save writes through the normal tiers config save. */
export const TierPriceLabelsDialog: React.FC<{
  open: boolean;
  /** Effective range labels (factory table when the config leaves it unset). */
  labels: readonly PriceLabel[];
  /** Effective ordered label admission per rung. */
  rungLabels: Readonly<Record<PriceLabelTier, readonly string[]>>;
  saving: boolean;
  onClose: () => void;
  onSave: (labels: PriceLabel[] | null, rungLabels: Record<PriceLabelTier, string[] | null>) => void;
}> = ({ open, labels, rungLabels, saving, onClose, onSave }) => {
  const { t } = useI18n();
  const [rows, setRows] = useState<LabelRowDraft[]>(() => toDraft(labels));
  const [tierDrafts, setTierDrafts] = useState<Record<PriceLabelTier, string[]>>(() => ({
    lite: [...rungLabels.lite],
    plus: [...rungLabels.plus],
    pro: [...rungLabels.pro],
    ultra: [...rungLabels.ultra],
  }));
  const { startDrag } = useDragSort((group, fromId, toId) => {
    const tier = group as PriceLabelTier;
    setTierDrafts((prev) => {
      const list = [...prev[tier]];
      const from = list.indexOf(fromId);
      const to = list.indexOf(toId);
      if (from < 0 || to < 0 || from === to) return prev;
      const [item] = list.splice(from, 1);
      list.splice(to, 0, item!);
      return { ...prev, [tier]: list };
    });
  });

  useEffect(() => {
    if (!open) return;
    setRows(toDraft(labels));
    setTierDrafts({
      lite: [...rungLabels.lite],
      plus: [...rungLabels.plus],
      pro: [...rungLabels.pro],
      ultra: [...rungLabels.ultra],
    });
  }, [open, labels, rungLabels]);

  if (!open) return null;

  const draftLabels = cleanLabelRows(rows);
  const orderInvalid = priceLabelOrderInvalid(rows);
  const knownIds = [PRICE_LABEL_FREE, PRICE_LABEL_UNKNOWN, ...rows.map((r) => r.id)];

  const patchRow = (id: string, patch: Partial<LabelRowDraft>) =>
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  const removeRow = (id: string) => {
    if (rows.length <= 1) return;
    setRows((prev) => prev.filter((r) => r.id !== id));
    setTierDrafts((prev) => {
      const next = { ...prev };
      for (const tier of PRICE_LABEL_TIERS) next[tier] = prev[tier].filter((x) => x !== id);
      return next;
    });
  };

  const addRow = () => {
    setRows((prev) => {
      if (prev.length >= MAX_RANGE_LABELS) return prev;
      const taken = new Set(prev.map((r) => r.id));
      let n = 1;
      while (taken.has(`range-${n}`)) n++;
      const fresh: LabelRowDraft = { id: `range-${n}`, name: '', maxInput: '', maxOutput: '' };
      // Insert before the last row so the existing open-top row stays the catch-all.
      return prev.length === 0 ? [fresh] : [...prev.slice(0, -1), fresh, prev[prev.length - 1]!];
    });
  };

  const restoreFactory = () => {
    setRows(toDraft(DEFAULT_PRICE_LABELS));
    setTierDrafts({
      lite: [...DEFAULT_TIER_PRICE_LABELS.lite],
      plus: [...DEFAULT_TIER_PRICE_LABELS.plus],
      pro: [...DEFAULT_TIER_PRICE_LABELS.pro],
      ultra: [...DEFAULT_TIER_PRICE_LABELS.ultra],
    });
  };

  const moveTierLabel = (tier: PriceLabelTier, from: number, to: number) => {
    setTierDrafts((prev) => {
      const list = [...prev[tier]];
      if (from < 0 || from >= list.length || to < 0 || to >= list.length || from === to) return prev;
      const [item] = list.splice(from, 1);
      list.splice(to, 0, item!);
      return { ...prev, [tier]: list };
    });
  };

  /* Pointer drag-sort is shared via use-drag-sort (ghost clone + placeholder +
     swap lock); keyboard reordering stays on the grip (arrows / Home / End). */

  const removeTierLabel = (tier: PriceLabelTier, id: string) =>
    setTierDrafts((prev) => ({ ...prev, [tier]: prev[tier].filter((x) => x !== id) }));

  const addTierLabel = (tier: PriceLabelTier, id: string) => {
    if (!id) return;
    setTierDrafts((prev) => (prev[tier].includes(id) ? prev : { ...prev, [tier]: [...prev[tier], id] }));
  };

  const gridStyle: React.CSSProperties = {
    display: 'grid',
    gridTemplateColumns: 'minmax(0,1fr) 112px 24px 112px 36px',
    gap: 8,
    alignItems: 'center',
  };
  const andGlyphStyle: React.CSSProperties = {
    textAlign: 'center',
    fontSize: 'var(--text-xs)',
    color: 'var(--text-dim)',
    fontWeight: 'var(--font-medium)',
    whiteSpace: 'nowrap',
  };

  return (
    <Dialog
      title={t('tierPolicy.priceLabelsTitle')}
      onClose={onClose}
      closeLabel={t('common.close')}
      closeDisabled={saving}
      width={680}
      footerLeft={
        <button type="button" className="btn" onClick={restoreFactory} disabled={saving}>
          <RefreshCw size={ICON_SIZE['sm']} />
          <span>{t('tierPolicy.priceLabelsRestore')}</span>
        </button>
      }
      footerRight={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={saving}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving || orderInvalid}
            onClick={() => {
              if (orderInvalid) return;
              const saved = buildPriceLabelSave(rows, tierDrafts);
              onSave(saved.labels, saved.rungLabels);
            }}
          >
            {saving ? (
              <Loader2 size={ICON_SIZE['sm']} style={{ animation: 'ocr-spin 0.8s linear infinite' }} />
            ) : (
              <Save size={ICON_SIZE['sm']} />
            )}
            <span>{t('common.save')}</span>
          </button>
        </>
      }
    >
      <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
        {t('tierPolicy.priceLabelsHint')}
      </div>

      {([PRICE_LABEL_FREE, PRICE_LABEL_UNKNOWN] as const).map((id) => (
        <div
          key={id}
          style={{
            display: 'flex',
            alignItems: 'baseline',
            gap: 8,
            padding: '7px 10px',
            border: '1px solid var(--card-border)',
            borderRadius: 8,
            fontSize: 'var(--text-sm)',
            lineHeight: 'var(--leading-snug)',
          }}
        >
          <span style={{ fontWeight: 'var(--font-semibold)', whiteSpace: 'nowrap', color: priceLabelColor(id, draftLabels) }}>
            {t(PRICE_LABEL_FIXED_NAME_KEYS[id]!)}
          </span>
          <span style={{ color: 'var(--text-dim)' }}>
            {t(id === PRICE_LABEL_FREE ? 'tierPolicy.priceLabelFreeRule' : 'tierPolicy.priceLabelUnknownRule')}
          </span>
        </div>
      ))}

      <div style={{ ...gridStyle, fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontWeight: 'var(--font-medium)' }}>
        <span>{t('tierPolicy.priceLabelName')}</span>
        <span>{t('tierPolicy.priceLabelMaxInput')}</span>
        <span style={andGlyphStyle}>{t('tierPolicy.priceLabelAnd')}</span>
        <span>{t('tierPolicy.priceLabelMaxOutput')}</span>
        <span />
      </div>

      {rows.map((row, i) => {
        const isTop = i === rows.length - 1;
        const factoryPh = PRICE_LABEL_FACTORY_NAME_KEYS[row.id] ? t(PRICE_LABEL_FACTORY_NAME_KEYS[row.id]!) : '';
        return (
          <div key={row.id} style={gridStyle}>
            <input
              className="input"
              value={row.name}
              maxLength={MAX_NAME}
              placeholder={factoryPh}
              onChange={(e) => patchRow(row.id, { name: e.target.value })}
            />
            <input
              className="input"
              type="number"
              min={0}
              step="any"
              disabled={isTop}
              value={isTop ? '' : row.maxInput}
              placeholder={isTop ? t('tierPolicy.priceLabelOpenTop') : '∞'}
              onChange={(e) => patchRow(row.id, { maxInput: e.target.value })}
            />
            <span aria-hidden="true" style={andGlyphStyle}>{t('tierPolicy.priceLabelAnd')}</span>
            <input
              className="input"
              type="number"
              min={0}
              step="any"
              disabled={isTop}
              value={isTop ? '' : row.maxOutput}
              placeholder={isTop ? t('tierPolicy.priceLabelOpenTop') : '∞'}
              onChange={(e) => patchRow(row.id, { maxOutput: e.target.value })}
            />
            <button
              type="button"
              className="btn btn-icon btn-icon-md"
              title={t('tierPolicy.priceLabelRemove')}
              aria-label={t('tierPolicy.priceLabelRemove')}
              disabled={rows.length <= 1 || saving}
              onClick={() => removeRow(row.id)}
            >
              <X size={ICON_SIZE['sm']} />
            </button>
          </div>
        );
      })}

      {rows.length < MAX_RANGE_LABELS && (
        <button type="button" className="btn" style={{ alignSelf: 'flex-start' }} onClick={addRow} disabled={saving}>
          <Plus size={ICON_SIZE['sm']} />
          <span>{t('tierPolicy.priceLabelAdd')}</span>
        </button>
      )}

      {orderInvalid && (
        <div role="alert" style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-rose)', lineHeight: 'var(--leading-normal)' }}>
          {t('tierPolicy.priceLabelsOrderError')}
        </div>
      )}

      <div style={{ fontSize: 'var(--text-md)', fontWeight: 'var(--font-semibold)', marginTop: 12 }}>
        {t('tierPolicy.priceLabelTierMapping')}
      </div>

      {PRICE_LABEL_TIERS.map((tier) => {
        const list = tierDrafts[tier];
        const available = knownIds.filter((id) => !list.includes(id));
        return (
          <div
            key={tier}
            data-drag-list=""
            style={{
              display: 'flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 8,
              padding: '8px 10px',
              border: '1px solid var(--card-border)',
              borderRadius: 8,
            }}
          >
            <span
              style={{
                minWidth: 112,
                flexShrink: 0,
                fontSize: 'var(--text-sm)',
                fontWeight: 'var(--font-semibold)',
                whiteSpace: 'nowrap',
              }}
            >
              {t(TIER_LABEL_KEYS[tier])}
            </span>
            {list.length === 0 && (
              <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                {t('tierPolicy.priceLabelTierEmpty')}
              </span>
            )}
            {list.map((id, i) => {
              const labelColor = priceLabelColor(id, draftLabels);
              return (
                <span
                  key={id}
                  data-drag-item=""
                  data-drag-id={id}
                  onPointerDown={(e) => {
                    if (!saving) startDrag(tier, id, e);
                  }}
                  style={{
                    ...tierChipStyle,
                    padding: '0 2px',
                    cursor: 'grab',
                    touchAction: 'none',
                    color: labelColor,
                    borderColor: `color-mix(in srgb, ${labelColor} 45%, transparent)`,
                    background: 'transparent',
                  }}
                >
                  <button
                    type="button"
                    style={{
                      ...chipBtnStyle,
                      cursor: 'inherit',
                      color: 'var(--text-dim)',
                    }}
                    title={t('tierPolicy.dragSort')}
                    aria-label={t('tierPolicy.dragSort')}
                    disabled={saving}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                        e.preventDefault();
                        moveTierLabel(tier, i, i - 1);
                      } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                        e.preventDefault();
                        moveTierLabel(tier, i, i + 1);
                      } else if (e.key === 'Home') {
                        e.preventDefault();
                        moveTierLabel(tier, i, 0);
                      } else if (e.key === 'End') {
                        e.preventDefault();
                        moveTierLabel(tier, i, list.length - 1);
                      }
                    }}
                  >
                    <GripVertical size={ICON_SIZE.xs} />
                  </button>
                  <span>
                    {i + 1}. {priceLabelName(t, id, draftLabels)}
                  </span>
                  <button
                    type="button"
                    style={chipBtnStyle}
                    title={t('tierPolicy.priceLabelRemove')}
                    aria-label={t('tierPolicy.priceLabelRemove')}
                    disabled={saving}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => removeTierLabel(tier, id)}
                  >
                    <X size={ICON_SIZE.xs} />
                  </button>
                </span>
              );
            })}
            {available.length > 0 && (
              <Combobox
                value=""
                onChange={(v) => addTierLabel(tier, v)}
                options={available.map((id) => ({
                  value: id,
                  label: priceLabelName(t, id, draftLabels),
                  swatch: priceLabelColor(id, draftLabels),
                }))}
                placeholder={t('tierPolicy.priceLabelAddToTier')}
                ariaLabel={t('tierPolicy.priceLabelAddToTier')}
                disabled={saving}
                style={{
                  width: 'auto',
                  minWidth: 0,
                  minHeight: 'var(--control-h-sm, 30px)',
                  padding: '4px 10px',
                  flexShrink: 0,
                  fontFamily: 'inherit',
                  fontSize: 'var(--text-sm)',
                  lineHeight: 'var(--leading-16)',
                  borderRadius: 999,
                }}
              />
            )}
          </div>
        );
      })}
    </Dialog>
  );
};
