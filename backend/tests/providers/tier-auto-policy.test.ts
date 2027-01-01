import { describe, expect, it } from 'bun:test';
import type { ModelRegistration, TiersConfig } from '../../src/config/types.js';
import {
  AUTO_PLUS_MIN_CONTEXT,
  AUTO_PRO_MIN_CONTEXT,
  AUTO_ULTRA_MIN_CONTEXT,
  catalogFactsFromRecords,
  computeAutoTierMembership,
  lookupCatalogFacts,
  type AutoCatalogFacts,
} from '../../src/providers/tier-auto-policy.js';
import {
  priceLabelOf,
  priceLabelOrderError,
  resolvePriceLabels,
  sanitizeAutoPriceLabels,
  sanitizePriceLabels,
  sanitizeTiersPriceLabels,
} from '../../src/providers/price-labels.js';
import { VIRTUAL_CONTEXT_WINDOWS } from '../../src/providers/virtual-meta.js';
import { DEFAULT_PRICE_LABELS } from '../../src/config/defaults.js';

/**
 * Declared auto membership policy (ADR-0003): admission, overlapping rungs,
 * price labels (free / economy / standard / flagship / unknown), per-rung
 * label lists, the local/exclude/systemone vetoes (catalog status and tool
 * support never veto), and an explicit configTier pin.
 */

const model = (id: string, extra: Partial<ModelRegistration> = {}): ModelRegistration => ({
  id,
  provider: extra.provider ?? 'acme',
  upstreamModel: extra.upstreamModel ?? id.split('/')[1] ?? id,
  autoTier: true,
  ...extra,
});

const price = (input: number, output: number) => ({ input, output, cacheRead: 0 });

const factsOf = (table: Record<string, AutoCatalogFacts>) => (m: ModelRegistration) => table[m.id];

describe('price labels', () => {
  it('classifies free, unknown, economy, standard and flagship by declared rates', () => {
    const labels = resolvePriceLabels(undefined);
    expect(priceLabelOf(model('a/free', { pricing: price(0, 0) }), labels)).toBe('free');
    expect(priceLabelOf(model('a/none'), labels)).toBe('unknown');
    expect(priceLabelOf(model('a/partial', { pricing: { input: 0, cacheRead: 0 } }), labels)).toBe('unknown');
    expect(priceLabelOf(model('a/cheap', { pricing: price(0.3, 1.2) }), labels)).toBe('economy');
    expect(priceLabelOf(model('a/edge-in', { pricing: price(0.31, 1.2) }), labels)).toBe('standard');
    expect(priceLabelOf(model('a/edge-out', { pricing: price(0.3, 1.21) }), labels)).toBe('standard');
    expect(priceLabelOf(model('a/mid', { pricing: price(3, 15) }), labels)).toBe('standard');
    expect(priceLabelOf(model('a/top', { pricing: price(3.01, 15) }), labels)).toBe('flagship');
    // Both bounds must hold: cheap input with expensive output is not economy.
    expect(priceLabelOf(model('a/skew', { pricing: price(0.5, 30) }), labels)).toBe('flagship');
    // A flagship-class model at DeepSeek V4 Pro pricing is standard, not economy.
    expect(priceLabelOf(model('a/deepseek-pro', { pricing: price(0.66, 1.98) }), labels)).toBe('standard');
  });

  it('normalizes a custom label table: last row is the open top range, fixed ids drop', () => {
    const clean = sanitizePriceLabels([
      { id: 'cheap', name: 'Cheap', maxInput: 0.5, maxOutput: 2 },
      { id: 'free', maxInput: 1, maxOutput: 1 },
      { id: 'top', maxInput: 99, maxOutput: 99 },
    ]);
    expect(clean).toEqual([
      { id: 'cheap', name: 'Cheap', maxInput: 0.5, maxOutput: 2 },
      { id: 'top' },
    ]);
    expect(sanitizePriceLabels([{ id: 'bad id' }])).toBeUndefined();
  });

  it('rejects a range table whose bounds tighten down the rows; accepts relaxing or open bounds', () => {
    expect(priceLabelOrderError(DEFAULT_PRICE_LABELS)).toBeNull();
    expect(priceLabelOrderError([
      { id: 'cheap', maxInput: 1, maxOutput: 4 },
      { id: 'mid', maxInput: 1, maxOutput: 4 },
      { id: 'top' },
    ])).toBeNull();
    // Unbounded axis on an earlier row is the loosest bound, so a later finite
    // bound is a tightening and gets rejected.
    expect(priceLabelOrderError([
      { id: 'cheap', maxInput: 1 },
      { id: 'mid', maxInput: 3, maxOutput: 15 },
      { id: 'top' },
    ])).toContain('maxOutput');
    expect(priceLabelOrderError([
      { id: 'cheap', maxInput: 3, maxOutput: 4 },
      { id: 'mid', maxInput: 1, maxOutput: 15 },
      { id: 'top' },
    ])).toContain('mid');
  });

  it('adds label notes and records label-skip for rungs a label cannot enter', () => {
    const decision = computeAutoTierMembership(
      [model('acme/top', { pricing: price(10, 30) })],
      () => ({ context: AUTO_ULTRA_MIN_CONTEXT, reasoning: true }),
    );
    const verdict = decision.verdicts[0]!;
    expect(verdict.priceLabel).toBe('flagship');
    expect(verdict.notes).toContain('label:flagship');
    expect(verdict.notes).toContain('label-skip:lite');
    expect(verdict.notes).toContain('label-skip:plus');
    expect(verdict.tiers).toEqual(['pro', 'ultra']);
  });

  it('skips the label gate when no admitted unpinned model has a known price', () => {
    const decision = computeAutoTierMembership(
      [model('acme/unpriced')],
      () => ({ context: AUTO_PLUS_MIN_CONTEXT }),
    );
    expect(decision.members.lite).toEqual(['acme/unpriced']);
    expect(decision.members.plus).toEqual(['acme/unpriced']);
    expect(decision.verdicts[0]?.notes).toContain('labels:unavailable');
    expect(decision.verdicts[0]?.notes).not.toContain('label-skip:lite');
  });

  it('honours a custom rung label list (including an empty "admit none")', () => {
    const models = [
      model('acme/cheap', { pricing: price(0.2, 0.5) }),
      model('acme/free', { pricing: price(0, 0) }),
    ];
    const custom: TiersConfig = {
      priceLabels: [{ id: 'cheap', maxInput: 1, maxOutput: 4 }, { id: 'top' }],
      lite: { membershipMode: 'auto', autoPriceLabels: ['free', 'cheap', 'deleted-id'] },
      plus: { membershipMode: 'auto', autoPriceLabels: [] },
      pro: { membershipMode: 'auto' },
      ultra: { membershipMode: 'auto' },
    };
    const decision = computeAutoTierMembership(
      models,
      factsOf({
        'acme/cheap': { context: AUTO_PLUS_MIN_CONTEXT },
        'acme/free': { context: AUTO_PLUS_MIN_CONTEXT },
      }),
      sanitizeTiersPriceLabels(custom),
    );
    // `deleted-id` is ignored on read; free leads cheap in lite.
    expect(decision.members.lite).toEqual(['acme/free', 'acme/cheap']);
    // Explicit empty list admits nothing to plus.
    expect(decision.members.plus).toEqual([]);
    expect(resolvePriceLabels(custom).map((l) => l.id)).toEqual(['cheap', 'top']);
  });

  it('treats a rung label list whose ids are all deleted as absent (factory table), unlike an explicit empty list', () => {
    const known = new Set(['free', 'cheap']);
    expect(sanitizeAutoPriceLabels(['deleted-id'], known)).toBeUndefined();
    expect(sanitizeAutoPriceLabels([], known)).toEqual([]);
    const sanitized = sanitizeTiersPriceLabels({
      priceLabels: [{ id: 'cheap', maxInput: 1, maxOutput: 4 }],
      lite: { membershipMode: 'auto', autoPriceLabels: ['deleted-id'] },
      plus: { membershipMode: 'auto', autoPriceLabels: [] },
      pro: { membershipMode: 'auto' },
      ultra: { membershipMode: 'auto' },
    });
    expect(sanitized.lite?.autoPriceLabels).toBeUndefined();
    expect(sanitized.plus?.autoPriceLabels).toEqual([]);
  });

  it('changes the fingerprint when labels or rung mappings change', () => {
    const models = [model('acme/cheap', { pricing: price(0.2, 0.5) })];
    const base = computeAutoTierMembership(models, () => undefined, {
      lite: { membershipMode: 'auto' }, plus: { membershipMode: 'auto' },
      pro: { membershipMode: 'auto' }, ultra: { membershipMode: 'auto' },
    });
    const edited = computeAutoTierMembership(models, () => undefined, {
      priceLabels: [{ id: 'cheap', maxInput: 1, maxOutput: 4 }, { id: 'top' }],
      lite: { membershipMode: 'auto' }, plus: { membershipMode: 'auto' },
      pro: { membershipMode: 'auto' }, ultra: { membershipMode: 'auto' },
    });
    expect(edited.fingerprint).not.toBe(base.fingerprint);
  });
});

describe('computeAutoTierMembership', () => {
  it('admits every qualifying cloud chat model into lite, ordered by label then price then id', () => {
    const models = [
      model('acme/zeta', { pricing: price(0.2, 0.8) }),
      model('acme/alpha', { pricing: price(0.2, 0.8) }),
      model('acme/cheap', { pricing: price(0.1, 0.2) }),
      model('acme/freebie', { pricing: price(0, 0) }),
      model('acme/unpriced'),
    ];
    const decision = computeAutoTierMembership(models, () => undefined);
    // economy (cheap, alpha, zeta) before free; unpriced (unknown) skips lite.
    expect(decision.members.lite).toEqual(['acme/cheap', 'acme/alpha', 'acme/zeta', 'acme/freebie']);
    const byId = new Map(decision.verdicts.map((v) => [v.id, v]));
    expect(byId.get('acme/unpriced')?.notes).toContain('price:unknown');
    expect(byId.get('acme/unpriced')?.notes).toContain('label-skip:lite');
  });

  it('keeps free models out of plus/pro/ultra by default', () => {
    const decision = computeAutoTierMembership(
      [model('acme/free-wide', { pricing: price(0, 0), supportedReasoningEfforts: ['high'] })],
      () => ({ context: AUTO_ULTRA_MIN_CONTEXT, reasoning: true }),
    );
    expect(decision.members.lite).toEqual(['acme/free-wide']);
    expect(decision.members.plus).toEqual([]);
    expect(decision.members.pro).toEqual([]);
    expect(decision.members.ultra).toEqual([]);
  });

  it('derives tier context floors from VIRTUAL_CONTEXT_WINDOWS and keeps 128K in lite only', () => {
    expect(AUTO_PLUS_MIN_CONTEXT).toBe(VIRTUAL_CONTEXT_WINDOWS.plus);
    expect(AUTO_PLUS_MIN_CONTEXT).toBe(200_000);
    expect(AUTO_PRO_MIN_CONTEXT).toBe(VIRTUAL_CONTEXT_WINDOWS.pro);
    expect(AUTO_ULTRA_MIN_CONTEXT).toBe(VIRTUAL_CONTEXT_WINDOWS.ultra);

    const decision = computeAutoTierMembership(
      [model('acme/lite-128k')],
      factsOf({ 'acme/lite-128k': { context: VIRTUAL_CONTEXT_WINDOWS.lite } }),
    );
    expect(decision.members.lite).toEqual(['acme/lite-128k']);
    expect(decision.members.plus).not.toContain('acme/lite-128k');
  });

  it('keeps a known window below the plus floor in lite only; undeclared windows join plus', () => {
    const models = [model('acme/small'), model('acme/wide'), model('acme/plain')];
    const decision = computeAutoTierMembership(
      models,
      factsOf({
        'acme/small': { context: AUTO_PLUS_MIN_CONTEXT - 1 },
        'acme/wide': { context: AUTO_PLUS_MIN_CONTEXT },
      }),
    );
    expect(decision.members.lite).toEqual(['acme/plain', 'acme/small', 'acme/wide']);
    expect(decision.members.plus).toEqual(['acme/wide', 'acme/plain']);
    expect(decision.members.plus).not.toContain('acme/small');
  });

  it('requires a known window for pro/ultra and a reasoning ladder for ultra', () => {
    const models = [
      model('acme/pro', { supportedReasoningEfforts: ['low', 'high'] }),
      model('acme/ultra', { supportedReasoningEfforts: ['high'] }),
      model('acme/wide-no-reason'),
      model('acme/undeclared'),
    ];
    const decision = computeAutoTierMembership(
      models,
      factsOf({
        'acme/pro': { context: AUTO_PRO_MIN_CONTEXT, reasoning: true },
        'acme/ultra': { context: AUTO_ULTRA_MIN_CONTEXT, reasoning: true },
        'acme/wide-no-reason': { context: AUTO_ULTRA_MIN_CONTEXT, reasoning: false },
      }),
    );
    expect(decision.members.pro).toContain('acme/pro');
    expect(decision.members.pro).toContain('acme/ultra');
    expect(decision.members.pro).not.toContain('acme/undeclared');
    expect(decision.members.ultra).toEqual(['acme/ultra']);
    expect(decision.members.ultra).not.toContain('acme/wide-no-reason');
  });

  it('vetoes only local, exclude and systemone; a deprecated or tool-less catalog entry is admitted; configTier pins one rung', () => {
    const models = [
      model('local/gpu', { provider: 'local' }),
      model('acme/blocked'),
      model('acme/old'),
      model('acme/judge', { wire: 'systemone' }),
      model('acme/pinned', { configTier: 'pro' }),
      model('acme/ok', { pricing: price(0.2, 0.8) }),
    ];
    // The catalog calls `old` deprecated and tool-less; neither restricts it.
    const cache = catalogFactsFromRecords([
      {
        id: 'acme',
        models: [
          { id: 'old', status: 'deprecated', tool_call: false, reasoning: true, limit: { context: AUTO_ULTRA_MIN_CONTEXT } } as any,
          { id: 'pinned', limit: { context: 8_000 } } as any,
          { id: 'ok', limit: { context: AUTO_PLUS_MIN_CONTEXT } } as any,
        ],
      },
    ]);
    const decision = computeAutoTierMembership(
      models,
      (m) => lookupCatalogFacts(cache, m),
      { exclude: ['acme/blocked'] },
    );
    const byId = new Map(decision.verdicts.map((v) => [v.id, v]));
    expect(byId.get('local/gpu')?.excludeReason).toBe('local');
    expect(byId.get('acme/blocked')?.excludeReason).toBe('exclude');
    expect(byId.get('acme/judge')?.excludeReason).toBe('systemone');
    // No price → `unknown` label: out of lite/plus, into pro/ultra by window.
    expect(byId.get('acme/old')).toMatchObject({ admitted: true, tiers: ['pro', 'ultra'] });
    expect(byId.get('acme/pinned')).toMatchObject({ admitted: true, tiers: ['pro'], priceLabel: 'unknown' });
    expect(byId.get('acme/pinned')?.notes).toContain('label:unknown');
    expect(decision.members.pro).toContain('acme/pinned');
    expect(decision.members.pro).toContain('acme/old');
    expect(decision.members.lite).not.toContain('acme/pinned');
    expect(decision.members.lite).toContain('acme/ok');
    expect(decision.members.lite).not.toContain('local/gpu');
  });

  it('does not borrow catalog facts from another provider that shares an upstream id', () => {
    const cache = catalogFactsFromRecords([
      { id: 'alpha', models: [{ id: 'shared', reasoning: true, limit: { context: AUTO_ULTRA_MIN_CONTEXT } } as any] },
      { id: 'beta', models: [{ id: 'shared', reasoning: false, limit: { context: AUTO_PLUS_MIN_CONTEXT } } as any] },
    ]);
    const beta = model('beta/shared', { provider: 'beta', upstreamModel: 'shared' });
    expect(lookupCatalogFacts(cache, beta)?.reasoning).toBe(false);
    expect(lookupCatalogFacts(cache, beta)?.context).toBe(AUTO_PLUS_MIN_CONTEXT);
    const unknown = model('gamma/shared', { provider: 'gamma', upstreamModel: 'shared' });
    expect(lookupCatalogFacts(cache, unknown)).toBeUndefined();
  });

  it('orders plus/pro/ultra by label priority, then window, reasoning, price; lite by label then price', () => {
    const models = [
      model('acme/narrow', { pricing: price(0.1, 0.2), supportedReasoningEfforts: ['high'] }), // economy
      model('acme/wide', { pricing: price(2, 8) }), // standard
      model('acme/wide-think', { pricing: price(3, 15), supportedReasoningEfforts: ['low', 'high'] }), // standard
      model('acme/top', { pricing: price(10, 30), supportedReasoningEfforts: ['high'] }), // flagship
    ];
    const decision = computeAutoTierMembership(
      models,
      factsOf({
        'acme/narrow': { context: AUTO_PLUS_MIN_CONTEXT, reasoning: true },
        'acme/wide': { context: AUTO_ULTRA_MIN_CONTEXT, reasoning: false },
        'acme/wide-think': { context: AUTO_ULTRA_MIN_CONTEXT, reasoning: true },
        'acme/top': { context: AUTO_ULTRA_MIN_CONTEXT, reasoning: true },
      }),
    );
    expect(decision.members.lite).toEqual(['acme/narrow']);
    expect(decision.members.plus).toEqual(['acme/narrow', 'acme/wide-think', 'acme/wide']);
    expect(decision.members.pro).toEqual(['acme/wide-think', 'acme/wide', 'acme/top']);
    expect(decision.members.ultra).toEqual(['acme/top', 'acme/wide-think']);
  });

  it('lets tiers.overrides assign one model by hand: listed rungs only, exclude still wins', () => {
    const models = [
      model('local/gpu', { provider: 'local' }),
      model('acme/pinned', { configTier: 'pro' }),
      model('acme/top', { pricing: price(10, 30) }),
      model('acme/blocked'),
      model('acme/ok', { pricing: price(0.2, 0.8) }),
    ];
    const decision = computeAutoTierMembership(
      models,
      factsOf({
        'local/gpu': { context: AUTO_ULTRA_MIN_CONTEXT },
        'acme/pinned': { context: 8_000 },
        'acme/top': { context: AUTO_ULTRA_MIN_CONTEXT },
        'acme/ok': { context: AUTO_PLUS_MIN_CONTEXT },
      }),
      {
        exclude: ['acme/blocked'],
        overrides: {
          'local/gpu': ['pro', 'ultra'],
          'ACME/Pinned': ['lite'],
          'acme/top': [],
          'acme/blocked': ['lite'],
          'acme/ok': ['ultra', 'bogus'],
        },
      },
    );
    const byId = new Map(decision.verdicts.map((v) => [v.id, v]));
    expect(byId.get('local/gpu')).toMatchObject({ admitted: true, tiers: ['pro', 'ultra'] });
    expect(decision.members.pro).toContain('local/gpu');
    expect(decision.members.lite).not.toContain('local/gpu');
    // Replaces the configTier pin (ids match case-insensitively).
    expect(byId.get('acme/pinned')?.tiers).toEqual(['lite']);
    expect(decision.members.pro).not.toContain('acme/pinned');
    // [] = in no auto rung; [] also skips the label gate.
    expect(byId.get('acme/top')?.tiers).toEqual([]);
    expect(decision.members.ultra).not.toContain('acme/top');
    expect(byId.get('acme/blocked')?.excludeReason).toBe('exclude');
    // Unknown rung names are dropped; a listed rung joins whatever its label says.
    expect(byId.get('acme/ok')?.tiers).toEqual(['ultra']);
  });
});
