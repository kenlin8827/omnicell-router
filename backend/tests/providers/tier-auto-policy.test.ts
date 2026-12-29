import { describe, expect, it } from 'bun:test';
import type { ModelRegistration } from '../../src/config/types.js';
import {
  AUTO_PLUS_MIN_CONTEXT,
  AUTO_PRO_MIN_CONTEXT,
  AUTO_ULTRA_MIN_CONTEXT,
  catalogFactsFromRecords,
  computeAutoTierMembership,
  lookupCatalogFacts,
  type AutoCatalogFacts,
} from '../../src/providers/tier-auto-policy.js';
import { VIRTUAL_CONTEXT_WINDOWS } from '../../src/providers/virtual-meta.js';

/**
 * Declared auto membership policy (ADR-0003): admission, overlapping rungs,
 * unknown price last, local/exclude/tools/deprecated/systemone vetoes, and
 * an explicit configTier pin.
 */

const model = (id: string, extra: Partial<ModelRegistration> = {}): ModelRegistration => ({
  id,
  provider: extra.provider ?? 'acme',
  upstreamModel: extra.upstreamModel ?? id.split('/')[1] ?? id,
  autoTier: true,
  ...extra,
});

const factsOf = (table: Record<string, AutoCatalogFacts>) => (m: ModelRegistration) => table[m.id];

describe('computeAutoTierMembership', () => {
  it('admits every qualifying cloud chat model into lite, ordered by price then id; unknown price last', () => {
    const models = [
      model('acme/zeta', { pricing: { input: 2, output: 4, cacheRead: 0 } }),
      model('acme/alpha', { pricing: { input: 2, output: 4, cacheRead: 0 } }),
      model('acme/cheap', { pricing: { input: 0.1, output: 0.2, cacheRead: 0 } }),
      model('acme/unpriced'),
    ];
    const decision = computeAutoTierMembership(models, () => undefined);
    expect(decision.members.lite).toEqual(['acme/cheap', 'acme/alpha', 'acme/zeta', 'acme/unpriced']);
    expect(decision.verdicts.find((v) => v.id === 'acme/unpriced')?.notes).toContain('price:unknown');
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
        'acme/wide-no-reason': { context: AUTO_ULTRA_MIN_CONTEXT, reasoning: false, toolCall: true },
      }),
    );
    expect(decision.members.pro).toContain('acme/pro');
    expect(decision.members.pro).toContain('acme/ultra');
    expect(decision.members.pro).not.toContain('acme/undeclared');
    expect(decision.members.ultra).toEqual(['acme/ultra']);
    expect(decision.members.ultra).not.toContain('acme/wide-no-reason');
  });

  it('vetoes local, exclude, no-tools, deprecated, and systemone; configTier pins one rung', () => {
    const models = [
      model('local/gpu', { provider: 'local' }),
      model('acme/blocked'),
      model('acme/no-tools'),
      model('acme/old'),
      model('acme/judge', { wire: 'systemone' }),
      model('acme/pinned', { configTier: 'pro' }),
      model('acme/ok', { pricing: { input: 1, output: 2, cacheRead: 0 } }),
    ];
    const decision = computeAutoTierMembership(
      models,
      factsOf({
        'acme/no-tools': { toolCall: false, context: AUTO_ULTRA_MIN_CONTEXT },
        'acme/old': { status: 'deprecated', context: AUTO_ULTRA_MIN_CONTEXT },
        'acme/pinned': { context: 8_000 },
        'acme/ok': { context: AUTO_PLUS_MIN_CONTEXT },
      }),
      ['acme/blocked'],
    );
    const byId = new Map(decision.verdicts.map((v) => [v.id, v]));
    expect(byId.get('local/gpu')?.excludeReason).toBe('local');
    expect(byId.get('acme/blocked')?.excludeReason).toBe('exclude');
    expect(byId.get('acme/no-tools')?.excludeReason).toBe('no-tools');
    expect(byId.get('acme/old')?.excludeReason).toBe('deprecated');
    expect(byId.get('acme/judge')?.excludeReason).toBe('systemone');
    expect(byId.get('acme/pinned')).toMatchObject({ admitted: true, tiers: ['pro'] });
    expect(decision.members.pro).toContain('acme/pinned');
    expect(decision.members.lite).not.toContain('acme/pinned');
    expect(decision.members.lite).toContain('acme/ok');
    expect(decision.members.lite).not.toContain('local/gpu');
  });

  it('does not treat a missing tool_call declaration as false', () => {
    const decision = computeAutoTierMembership([model('acme/silent')], () => ({ context: AUTO_PLUS_MIN_CONTEXT }));
    expect(decision.verdicts[0]?.admitted).toBe(true);
  });

  it('does not borrow catalog facts from another provider that shares an upstream id', () => {
    const cache = catalogFactsFromRecords([
      { id: 'alpha', models: [{ id: 'shared', status: 'deprecated', limit: { context: AUTO_ULTRA_MIN_CONTEXT } } as any] },
      { id: 'beta', models: [{ id: 'shared', tool_call: true, limit: { context: AUTO_PLUS_MIN_CONTEXT } } as any] },
    ]);
    const beta = model('beta/shared', { provider: 'beta', upstreamModel: 'shared' });
    expect(lookupCatalogFacts(cache, beta)?.status).toBeUndefined();
    expect(lookupCatalogFacts(cache, beta)?.context).toBe(AUTO_PLUS_MIN_CONTEXT);
    const unknown = model('gamma/shared', { provider: 'gamma', upstreamModel: 'shared' });
    expect(lookupCatalogFacts(cache, unknown)).toBeUndefined();
  });

  it('orders plus/pro/ultra by window, then reasoning, then price; lite stays price-first', () => {
    const models = [
      model('acme/narrow', { pricing: { input: 0.1, output: 0.2, cacheRead: 0 }, supportedReasoningEfforts: ['high'] }),
      model('acme/wide', { pricing: { input: 4, output: 8, cacheRead: 0 } }),
      model('acme/wide-think', { pricing: { input: 8, output: 16, cacheRead: 0 }, supportedReasoningEfforts: ['low', 'high'] }),
    ];
    const decision = computeAutoTierMembership(
      models,
      factsOf({
        'acme/narrow': { context: AUTO_PLUS_MIN_CONTEXT, reasoning: true },
        'acme/wide': { context: AUTO_ULTRA_MIN_CONTEXT, reasoning: false, toolCall: true },
        'acme/wide-think': { context: AUTO_ULTRA_MIN_CONTEXT, reasoning: true },
      }),
    );
    expect(decision.members.lite).toEqual(['acme/narrow', 'acme/wide', 'acme/wide-think']);
    expect(decision.members.plus).toEqual(['acme/wide-think', 'acme/wide', 'acme/narrow']);
    expect(decision.members.pro).toEqual(['acme/wide-think', 'acme/wide']);
    expect(decision.members.pro).not.toContain('acme/narrow');
    expect(decision.members.ultra).toEqual(['acme/wide-think']);
  });
});
