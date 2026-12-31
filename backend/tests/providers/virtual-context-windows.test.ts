/**
 * ADR-0041 — a tier alias / `auto` publishes its DECLARED rung window, never a
 * min over the members that happen to populate it; a combo keeps the safe min
 * (an overflow on any member breaks the request).
 */
import { describe, expect, it } from 'bun:test';
import {
  AUTO_CONTEXT_WINDOW,
  VIRTUAL_CONTEXT_WINDOWS,
  comboEnvelope,
  tierAliasEnvelope,
  virtualContextWindow,
} from '../../src/providers/virtual-meta.js';
import type { ProviderRegistry } from '../../src/providers/registry.js';
import type { CatalogProviderRecord } from '../../src/opencode/catalog/types.js';

const catalog: CatalogProviderRecord[] = [
  {
    id: 'p',
    custom: false,
    connected: true,
    sources: ['config'],
    models: [
      // Deliberately SMALLER than every rung's declaration: the envelope must
      // publish the declared window, not this member fact.
      { id: 'small', source: 'config', limit: { context: 64_000, output: 8_000 } },
      { id: 'big', source: 'config', limit: { context: 1_000_000, output: 64_000 } },
    ],
  },
];

const listCatalog = async () => catalog;

function reg(byTier: Record<string, string[]>): ProviderRegistry {
  return {
    getCandidateModelsForTier: (tier: string) =>
      (byTier[tier] ?? []).map((id) => ({ id, provider: 'p', upstreamModel: id.split('/').pop(), pricing: undefined })),
    getModel: (id: string) => ({ id, provider: 'p', upstreamModel: id.split('/').pop(), pricing: undefined }),
  } as unknown as ProviderRegistry;
}

describe('virtual context windows (ADR-0041)', () => {
  it('declares the fixed table and derives auto as the plus rung', () => {
    expect(VIRTUAL_CONTEXT_WINDOWS).toEqual({ lite: 128_000, plus: 200_000, pro: 400_000, ultra: 1_000_000 });
    expect(AUTO_CONTEXT_WINDOW).toBe(200_000);
    expect(virtualContextWindow('auto')).toBe(200_000);
    expect(virtualContextWindow('ultra')).toBe(1_000_000);
    expect(virtualContextWindow('some-model')).toBeUndefined();
  });

  it('tier aliases publish the declared window even when their members are smaller', async () => {
    const registry = reg({
      lite: ['p/small'],
      plus: ['p/small'],
      pro: ['p/small'],
      ultra: ['p/small'],
    });
    for (const [tier, expected] of Object.entries(VIRTUAL_CONTEXT_WINDOWS)) {
      const env = await tierAliasEnvelope(registry, listCatalog, tier);
      expect(env.memberCount).toBe(1);
      expect(env.contextWindow).toBe(expected);
    }
  });

  it('auto publishes the declared plus window, not the members', async () => {
    const registry = reg({ lite: ['p/small'], ultra: ['p/big'] });
    const env = await tierAliasEnvelope(registry, listCatalog, 'auto');
    expect(env.memberCount).toBe(2);
    expect(env.contextWindow).toBe(200_000);
  });

  it('an EMPTY rung still publishes its declared window', async () => {
    // Every surface lists virtual rows unconditionally; the window is a
    // property of the rung, so zero matched members must not erase it.
    const registry = reg({});
    for (const [tier, expected] of Object.entries(VIRTUAL_CONTEXT_WINDOWS)) {
      const env = await tierAliasEnvelope(registry, listCatalog, tier);
      expect(env.memberCount).toBe(0);
      expect(env.contextWindow).toBe(expected);
    }
    const auto = await tierAliasEnvelope(registry, listCatalog, 'auto');
    expect(auto.memberCount).toBe(0);
    expect(auto.contextWindow).toBe(AUTO_CONTEXT_WINDOW);
  });

  it('combos keep the safe min across their members', async () => {
    const registry = reg({});
    const env = await comboEnvelope(registry, listCatalog, {
      id: 'my-combo',
      models: ['p/big', 'p/small'],
    } as never);
    expect(env.contextWindow).toBe(64_000);
  });

  it('prefers a registration output cap over the catalog limit for tiers and combos', async () => {
    const registry = {
      getCandidateModelsForTier: () => [
        { id: 'p/big', provider: 'p', upstreamModel: 'big', maxOutputTokens: 32_000 },
      ],
      getModel: (id: string) => ({
        id,
        provider: 'p',
        upstreamModel: id,
        ...(id === 'p/big' ? { maxOutputTokens: 32_000 } : {}),
      }),
    } as unknown as ProviderRegistry;
    const tier = await tierAliasEnvelope(registry, listCatalog, 'pro');
    expect(tier.maxTokens).toBe(32_000);
    const combo = await comboEnvelope(registry, listCatalog, {
      id: 'c',
      models: ['p/big', 'p/small'],
    } as never);
    expect(combo.maxTokens).toBe(8_000);
  });

  it('uses full registration facts for virtual envelopes when the catalog lookup fails', async () => {
    const facts = {
      id: 'p/x',
      provider: 'p',
      upstreamModel: 'x',
      contextWindow: 32_000,
      maxOutputTokens: 4_000,
      modalities: { input: ['text', 'image'], output: ['text', 'audio'] },
      toolCall: true,
      structuredOutput: true,
      temperature: true,
      pricing: { input: 1, output: 2, cacheRead: 0.5 },
    };
    const registry = {
      getCandidateModelsForTier: (tier: string) => (tier === 'pro' ? [facts] : []),
      getModel: (id: string) => (id === 'p/x' ? facts : undefined),
    } as unknown as ProviderRegistry;
    const offline = async (): Promise<CatalogProviderRecord[]> => {
      throw new Error('catalog offline');
    };

    const combo = await comboEnvelope(registry, offline, { id: 'c', models: ['p/x'] } as never);
    expect(combo).toMatchObject({
      memberCount: 1,
      contextWindow: 32_000,
      maxTokens: 4_000,
      imageInput: true,
      inputModalities: ['text', 'image'],
      outputModalities: ['text', 'audio'],
      toolCall: true,
      structuredOutput: true,
      temperature: true,
      pricing: { input: 1, output: 2, cacheRead: 0.5 },
    });

    const tier = await tierAliasEnvelope(registry, offline, 'pro');
    expect(tier.contextWindow).toBe(VIRTUAL_CONTEXT_WINDOWS.pro);
    expect(tier.maxTokens).toBe(4_000);
    expect(tier.imageInput).toBe(true);
    expect(tier.toolCall).toBe(true);
  });

  it('explicit registration modalities override catalog attachment and unknown temperature stays non-permissive', async () => {
    const members = {
      'p/a': {
        id: 'p/a',
        provider: 'p',
        upstreamModel: 'a',
        temperature: true,
        modalities: { input: ['text'], output: ['text'] },
      },
      'p/b': {
        id: 'p/b',
        provider: 'p',
        upstreamModel: 'b',
        modalities: { input: ['text', 'image'], output: ['text'] },
      },
    };
    const registry = {
      getCandidateModelsForTier: () => [],
      getModel: (id: string) => (members as Record<string, any>)[id],
    } as unknown as ProviderRegistry;
    const catalogWithAttachment: CatalogProviderRecord[] = [
      {
        id: 'p',
        custom: false,
        connected: true,
        sources: ['config'],
        models: [
          {
            id: 'a',
            source: 'config',
            attachment: true,
            modalities: { input: ['text'], output: ['text'] },
            temperature: true,
          },
          {
            id: 'b',
            source: 'config',
            modalities: { input: ['text'], output: ['text'] },
          },
        ],
      },
    ];
    const listAttachment = async () => catalogWithAttachment;

    const explicitDenial = await comboEnvelope(registry, listAttachment, {
      id: 'c-a',
      models: ['p/a'],
    } as never);
    expect(explicitDenial.imageInput).toBeUndefined();
    expect(explicitDenial.inputModalities).toEqual(['text']);

    const mixed = await comboEnvelope(registry, listAttachment, {
      id: 'c-ab',
      models: ['p/a', 'p/b'],
    } as never);
    expect(mixed.inputModalities).toEqual(['text', 'image']);
    expect(mixed.imageInput).toBe(true);
    expect(mixed.temperature).toBeUndefined();

    const bothDeclared = await comboEnvelope(registry, listAttachment, {
      id: 'c-temp',
      models: ['p/a'],
    } as never);
    expect(bothDeclared.temperature).toBe(true);
  });

  it('keeps the chain-order leader identity when its pricing is unknown', async () => {
    const liteLeader = { id: 'p/lite', provider: 'p', upstreamModel: 'lite' };
    const proMember = {
      id: 'p/pro',
      provider: 'p',
      upstreamModel: 'pro',
      pricing: { input: 5, output: 20, cacheRead: 1 },
    };
    const registry = {
      getCandidateModelsForTier: (tier: string) =>
        tier === 'lite' ? [liteLeader] : tier === 'pro' ? [proMember] : [],
      getModel: (id: string) => (id === liteLeader.id ? liteLeader : id === proMember.id ? proMember : undefined),
    } as unknown as ProviderRegistry;
    const env = await tierAliasEnvelope(registry, listCatalog, 'auto');
    expect(env.contextWindow).toBe(AUTO_CONTEXT_WINDOW);
    expect(env.pricing).toBeUndefined();
    expect(env.leaderName).toBeUndefined();
  });
});
