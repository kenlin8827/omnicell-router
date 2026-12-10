import { describe, expect, it } from 'bun:test';
import { resolveComboHints, type ComboHintModel } from '../../src/opencode/catalog/combo-hints.js';
import type { CatalogModel, CatalogProviderRecord } from '../../src/opencode/catalog/types.js';

/** Minimal catalog record builder; the hint resolver reads only ids, names,
 *  canonical ids, status and disabled. */
const provider = (id: string, models: Array<Partial<CatalogModel> & { id: string }>): CatalogProviderRecord => ({
  id,
  custom: false,
  connected: false,
  sources: ['builtin'],
  models: models.map((m) => ({ source: 'builtin', ...m })) as CatalogModel[],
});

const model = (id: string, providerId: string, name?: string): ComboHintModel => ({
  id,
  provider: providerId,
  name,
});

const catalog = (
  ogModels: Array<Partial<CatalogModel> & { id: string }>,
  extra: CatalogProviderRecord[] = [],
): CatalogProviderRecord[] => [
  provider('opencode-go', ogModels),
  ...extra,
];

describe('resolveComboHints — exact opencode-go aliases', () => {
  it('matches a normalized id tail and returns the opencode-go display name', () => {
    const providers = catalog([{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1017' }]);
    const hints = resolveComboHints(
      [model('workbuddy/deepseek-v4.1-flash', 'workbuddy', 'Deepseek-V4.1-Flash')],
      providers,
    );
    expect(hints.get('workbuddy/deepseek-v4.1-flash')).toEqual({
      id: 'deepseek-v4.1-flash',
      label: 'DeepSeek V4.1 Flash 1017',
      family: 'deepseek-v4.1-flash',
      match: 'id',
    });
  });

  it('matches a normalized full display name', () => {
    const providers = catalog([{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1017' }]);
    const hints = resolveComboHints(
      [model('deepseek/deepseek-flash', 'deepseek', 'DeepSeek V4.1 Flash 1017')],
      providers,
    );
    expect(hints.get('deepseek/deepseek-flash')?.match).toBe('name');
    expect(hints.get('deepseek/deepseek-flash')?.id).toBe('deepseek-v4.1-flash');
  });

  it('uses the id tail when a name merely repeats the full id', () => {
    const providers = catalog([{ id: 'glm-5.3', name: 'GLM-5.3' }]);
    const hints = resolveComboHints([model('zhipuai/glm-5.3', 'zhipuai', 'zhipuai/glm-5.3')], providers);
    expect(hints.get('zhipuai/glm-5.3')?.match).toBe('id');
  });

  it('refuses an ambiguous id or name lookup', () => {
    const providers = catalog([
      { id: 'same', name: 'Family A' },
      { id: 'same-2', name: 'Family A' },
    ]);
    const hints = resolveComboHints([model('p/family', 'p', 'Family A')], providers);
    expect(hints.has('p/family')).toBe(false);
  });

  it('refuses conflicting id and name resolutions', () => {
    const providers = catalog([
      { id: 'alpha', name: 'Beta Name' },
      { id: 'beta', name: 'Alpha Name' },
    ]);
    const hints = resolveComboHints([model('p/alpha', 'p', 'Alpha Name')], providers);
    expect(hints.has('p/alpha')).toBe(false);
  });

  it('keeps exact aliases for the same entry even when the display names differ', () => {
    const providers = catalog([{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1017' }]);
    const hints = resolveComboHints(
      [
        model('deepseek/deepseek-flash', 'deepseek', 'DeepSeek V4.1 Flash 1017'),
        model('workbuddy/deepseek-v4.1-flash', 'workbuddy', 'Deepseek-V4.1-Flash'),
      ],
      providers,
    );
    expect(hints.get('deepseek/deepseek-flash')?.id).toBe('deepseek-v4.1-flash');
    expect(hints.get('workbuddy/deepseek-v4.1-flash')?.id).toBe('deepseek-v4.1-flash');
  });
  it('reports the canonical family behind an exact alias', () => {
    const providers = catalog([{ id: 'alias', name: 'Alias', canonical_model_id: 'family/x' }]);
    const hints = resolveComboHints([model('p/alias', 'p')], providers);
    expect(hints.get('p/alias')).toMatchObject({ id: 'alias', family: 'family/x', match: 'id' });
  });
});

describe('resolveComboHints — canonical labels', () => {
  it('falls back to a unique canonical entry and keeps the match provenance', () => {
    const canonical = 'deepseek/deepseek-v4.1-flash-1017';
    const providers = catalog(
      [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1017', canonical_model_id: canonical }],
      [provider('deepseek', [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', canonical_model_id: canonical }])],
    );
    const hints = resolveComboHints(
      [model('deepseek/deepseek-v4-flash', 'deepseek', 'DeepSeek V4 Flash')],
      providers,
    );
    expect(hints.get('deepseek/deepseek-v4-flash')).toMatchObject({
      id: 'deepseek-v4.1-flash',
      family: canonical,
      match: 'canonical',
    });
  });

  it('prefers non-free, non-deprecated entries and sorts ties by id', () => {
    const canonical = 'minimax/MiniMax-M3.1-Flash';
    const providers = catalog(
      [
        { id: 'minimax-m3.1-flash-free', name: 'MiniMax M3.1 Flash Free', canonical_model_id: canonical },
        { id: 'minimax-m3.1-flash', name: 'MiniMax M3.1 Flash', canonical_model_id: canonical },
        { id: 'minimax-m3.1-flash-old', name: 'MiniMax M3.1 Flash Old', canonical_model_id: canonical, status: 'deprecated' },
      ],
      [provider('p', [{ id: 'other', canonical_model_id: canonical }])],
    );
    const hints = resolveComboHints([model('p/other', 'p')], providers);
    expect(hints.get('p/other')?.id).toBe('minimax-m3.1-flash');
  });

  it('gives an exact alias precedence over canonical', () => {
    const providers = catalog(
      [
        { id: 'exact-entry', name: 'Exact Entry' },
        { id: 'canonical-entry', name: 'Canonical Entry', canonical_model_id: 'canon/P' },
      ],
      [provider('p', [{ id: 'm', name: 'M', canonical_model_id: 'canon/P' }])],
    );
    const hints = resolveComboHints([model('p/exact-entry', 'p', 'M')], providers);
    expect(hints.get('p/exact-entry')).toEqual({
      id: 'exact-entry',
      label: 'Exact Entry',
      family: 'exact-entry',
      match: 'id',
    });
  });

  it('returns no hints when opencode-go is absent', () => {
    const hints = resolveComboHints([model('p/x', 'p', 'X')], [provider('p', [])]);
    expect(hints.size).toBe(0);
  });
});
