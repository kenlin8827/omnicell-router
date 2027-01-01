import { describe, expect, it } from 'vitest';
import { DEFAULT_PRICE_LABELS, priceLabelColor, priceLabelName } from '../../lib/defaults';
import { buildPriceLabelSave, cleanLabelRows, priceLabelOrderInvalid, type LabelRowDraft } from './TierPriceLabelsDialog';

const t = (key: string, vars?: Record<string, string | number>) =>
  vars ? `${key}(${Object.values(vars).join(',')})` : key;

const factoryRows: LabelRowDraft[] = [
  { id: 'economy', name: '', maxInput: '0.3', maxOutput: '1.2' },
  { id: 'standard', name: '', maxInput: '3', maxOutput: '15' },
  { id: 'flagship', name: '', maxInput: '', maxOutput: '' },
];

const factoryTiers = {
  lite: ['economy', 'free'],
  plus: ['economy', 'standard'],
  pro: ['standard', 'flagship', 'unknown'],
  ultra: ['flagship', 'standard', 'unknown'],
};

describe('price label colors', () => {
  it('assigns fixed semantic colors and keeps factory/custom labels distinct', () => {
    expect(priceLabelColor('free')).toBe('var(--accent-emerald)');
    expect(priceLabelColor('unknown')).toBe('var(--text-dim)');
    expect(priceLabelColor('economy', DEFAULT_PRICE_LABELS)).toBe('var(--accent)');
    expect(priceLabelColor('standard', DEFAULT_PRICE_LABELS)).toBe('var(--accent-blue)');
    expect(priceLabelColor('flagship', DEFAULT_PRICE_LABELS)).toBe('var(--accent-violet)');
    expect(priceLabelColor('cheap', [{ id: 'cheap' }, { id: 'top' }])).toBe('var(--accent)');
    expect(priceLabelColor('top', [{ id: 'cheap' }, { id: 'top' }])).toBe('var(--accent-blue)');
    expect(priceLabelColor('range-1', [])).toMatch(/^var\(--/);
  });
});

describe('price label dialog helpers', () => {
  it('sends null for the factory table and factory rung lists', () => {
    const saved = buildPriceLabelSave(factoryRows, factoryTiers);
    expect(saved.labels).toBeNull();
    expect(saved.rungLabels).toEqual({ lite: null, plus: null, pro: null, ultra: null });
  });

  it('drops bounds on the open-top row and keeps custom ranges', () => {
    const rows: LabelRowDraft[] = [
      { id: 'cheap', name: '  Cheap ', maxInput: '0.5', maxOutput: '2' },
      { id: 'top', name: '', maxInput: '9', maxOutput: '9' },
    ];
    const saved = buildPriceLabelSave(rows, { ...factoryTiers, lite: ['cheap'] });
    expect(saved.labels).toEqual([
      { id: 'cheap', name: 'Cheap', maxInput: 0.5, maxOutput: 2 },
      { id: 'top' },
    ]);
    expect(saved.rungLabels.lite).toEqual(['cheap']);
    // Stale ids are filtered; an untouched rung equals the factory list under
    // the custom table (empty) and resets to null.
    expect(saved.rungLabels.plus).toBeNull();
    expect(saved.rungLabels.pro).toBeNull();
  });

  it('keeps an empty rung list as an explicit admit-none array', () => {
    const saved = buildPriceLabelSave(factoryRows, { ...factoryTiers, ultra: [] });
    expect(saved.labels).toBeNull();
    expect(saved.rungLabels.ultra).toEqual([]);
  });

  it('resolves fixed, custom, factory and unknown label names', () => {
    const labels = [{ id: 'economy', name: '' }, { id: 'vip', name: 'VIP' }];
    expect(priceLabelName(t, 'free', labels)).toBe('tierPolicy.priceLabelFree');
    expect(priceLabelName(t, 'unknown', labels)).toBe('tierPolicy.priceLabelUnknown');
    expect(priceLabelName(t, 'economy', labels)).toBe('tierPolicy.priceLabelEconomy');
    expect(priceLabelName(t, 'vip', labels)).toBe('VIP');
    expect(priceLabelName(t, 'gone', labels)).toBe('gone');
  });

  it('flags a table whose bounds tighten down the rows', () => {
    expect(priceLabelOrderInvalid(factoryRows)).toBe(false);
    expect(priceLabelOrderInvalid([
      { id: 'a', name: '', maxInput: '3', maxOutput: '15' },
      { id: 'b', name: '', maxInput: '1', maxOutput: '4' },
      { id: 'c', name: '', maxInput: '', maxOutput: '' },
    ])).toBe(true);
    // Empty bound = unbounded, so a later finite bound tightens it.
    expect(priceLabelOrderInvalid([
      { id: 'a', name: '', maxInput: '1', maxOutput: '' },
      { id: 'b', name: '', maxInput: '3', maxOutput: '15' },
      { id: 'c', name: '', maxInput: '', maxOutput: '' },
    ])).toBe(true);
    // The open-top last row ignores whatever stale bounds it carries.
    expect(priceLabelOrderInvalid([
      { id: 'a', name: '', maxInput: '1', maxOutput: '4' },
      { id: 'b', name: '', maxInput: '9', maxOutput: '9' },
    ])).toBe(false);
  });

  it('ignores invalid bounds', () => {
    expect(cleanLabelRows([{ id: 'a', name: '', maxInput: '-1', maxOutput: 'x' }, { id: 'b', name: '', maxInput: '', maxOutput: '' }]))
      .toEqual([{ id: 'a' }, { id: 'b' }]);
  });
});
