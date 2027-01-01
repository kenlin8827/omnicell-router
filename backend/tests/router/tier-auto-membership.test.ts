import { describe, expect, it } from 'bun:test';
import { loadConfig, saveConfig } from '../../src/config/index.js';
import type { ModelRegistration, RouterConfig, TiersConfig } from '../../src/config/types.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { AUTO_PLUS_MIN_CONTEXT, AUTO_PRO_MIN_CONTEXT } from '../../src/providers/tier-auto-policy.js';
import { createServer } from '../../src/server.js';

/**
 * Auto membership through the registry commit path: first-boot routing, a
 * mode switch that writes no members, exclude/local/window/configTier, pin
 * stay on reorder, and an unchanged fingerprint does not reset the rotation
 * cursor.
 */

const AUTO_TIERS: TiersConfig = {
  lite: { membershipMode: 'auto', selection: 'round_robin' },
  plus: { membershipMode: 'auto' },
  pro: { membershipMode: 'auto' },
  ultra: { membershipMode: 'auto' },
};

const MANUAL_SHELLS: TiersConfig = {
  lite: { membershipMode: 'manual' },
  plus: { membershipMode: 'manual' },
  pro: { membershipMode: 'manual' },
  ultra: { membershipMode: 'manual' },
};

const chat = (id: string, extra: Partial<ModelRegistration> = {}): ModelRegistration => ({
  id,
  provider: extra.provider ?? 'acme',
  upstreamModel: id.split('/')[1] ?? id,
  autoTier: extra.configTier ? undefined : true,
  pricing: extra.pricing ?? { input: 0.2, output: 0.8, cacheRead: 0 },
  contextWindow: extra.contextWindow ?? AUTO_PLUS_MIN_CONTEXT,
  ...extra,
});

function makeRegistry(models: ModelRegistration[], tiers: TiersConfig): ProviderRegistry {
  const config = {
    port: 3000,
    host: '127.0.0.1',
    fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
    circuitBreaker: { enabled: false },
    models,
    tiers,
  } as unknown as RouterConfig;
  const registry = new ProviderRegistry(config, false);
  registry.setAutoRefreshMembers(false);
  return registry;
}

describe('auto tier membership commit', () => {
  it('lets a fresh auto install route plus without any members list', () => {
    const registry = makeRegistry(
      [chat('acme/daily', { contextWindow: AUTO_PLUS_MIN_CONTEXT })],
      AUTO_TIERS,
    );
    expect(AUTO_TIERS.lite?.members).toBeUndefined();
    expect(AUTO_TIERS.plus?.members).toBeUndefined();
    expect(registry.getCandidateModelsForTier('plus', false).map((m) => m.id)).toEqual(['acme/daily']);
    expect(registry.getModelForTier('plus', false).id).toBe('acme/daily');
  });

  it('keeps a manual list of exact ids fixed and ignores later models', () => {
    const first = [chat('acme/a'), chat('acme/b')];
    const registry = makeRegistry(first, AUTO_TIERS);
    const frozen: TiersConfig = { ...MANUAL_SHELLS };
    for (const tier of ['lite', 'plus', 'pro', 'ultra'] as const) {
      frozen[tier] = {
        membershipMode: 'manual',
        members: registry.resolveTierPool(tier).pool.map(({ model, weight }) => ({ pattern: model.id, weight })),
      };
    }
    const snapshot = frozen.plus?.members?.map((m) => m.pattern) ?? [];
    expect(snapshot.sort()).toEqual(['acme/a', 'acme/b']);

    const later = makeRegistry([...first, chat('acme/c')], frozen);
    expect(later.getCandidateModelsForTier('plus', false).map((m) => m.id).sort()).toEqual(['acme/a', 'acme/b']);
    expect(later.getCandidateModelsForTier('plus', false).map((m) => m.id)).not.toContain('acme/c');
  });

  it('honours exclude, local, short windows, and configTier pins', () => {
    const registry = makeRegistry(
      [
        chat('acme/keep'),
        chat('acme/drop'),
        chat('local/gpu', { provider: 'local' }),
        chat('acme/tiny', { contextWindow: AUTO_PLUS_MIN_CONTEXT - 1 }),
        chat('acme/pin', { configTier: 'pro', autoTier: undefined, tier: 'pro', contextWindow: 8_000 }),
      ],
      { ...AUTO_TIERS, exclude: ['acme/drop'] },
    );
    const plus = registry.getCandidateModelsForTier('plus', false).map((m) => m.id);
    expect(plus).toContain('acme/keep');
    expect(plus).not.toContain('acme/drop');
    expect(plus).not.toContain('local/gpu');
    expect(plus).not.toContain('acme/tiny');
    expect(registry.getCandidateModelsForTier('lite', false).map((m) => m.id)).toContain('acme/tiny');
    expect(registry.getCandidateModelsForTier('pro', false).map((m) => m.id)).toContain('acme/pin');
    expect(registry.getCandidateModelsForTier('lite', false).map((m) => m.id)).not.toContain('acme/pin');
  });

  it('reorders plus candidates by price within one price label after a pure price reorder', () => {
    saveConfig({
      tiers: {
        lite: { membershipMode: 'auto' },
        plus: { membershipMode: 'auto' },
        pro: { membershipMode: 'auto' },
        ultra: { membershipMode: 'auto' },
      },
    });
    // Both stay in the `standard` label (input ≤ 3 AND output ≤ 15), the only
    // range label plus admits besides `economy`.
    const cheap = chat('acme/cheap', { pricing: { input: 2, output: 10, cacheRead: 0 }, contextWindow: AUTO_PRO_MIN_CONTEXT, supportedReasoningEfforts: ['high'] });
    const dear = chat('acme/dear', { pricing: { input: 2.5, output: 12, cacheRead: 0 }, contextWindow: AUTO_PRO_MIN_CONTEXT, supportedReasoningEfforts: ['high'] });
    const registry = makeRegistry([cheap, dear], loadConfig().tiers || AUTO_TIERS);
    registry.setCatalogFactsFromProviders([
      {
        id: 'acme',
        models: [
          { id: 'cheap', limit: { context: AUTO_PRO_MIN_CONTEXT }, reasoning: true },
          { id: 'dear', limit: { context: AUTO_PRO_MIN_CONTEXT }, reasoning: true },
        ],
      } as any,
    ]);
    registry.applyTierConfigNow();
    expect(registry.getCandidateModelsForTier('plus', false).map((m) => m.id)).toContain('acme/dear');

    cheap.pricing = { input: 2.8, output: 14, cacheRead: 0 };
    registry.applyTierConfigNow();
    const plus = registry.getCandidateModelsForTier('plus', false).map((m) => m.id);
    expect(plus).toContain('acme/dear');
    // Same label, window and reasoning: price is only the tiebreak, so the
    // dearer model leads after the cheaper one is repriced above it.
    expect(plus[0]).toBe('acme/dear');
  });

  it('does not reset the round-robin cursor when the auto fingerprint is unchanged', () => {
    saveConfig({
      tiers: {
        lite: { membershipMode: 'auto', selection: 'round_robin' },
        plus: { membershipMode: 'auto' },
        pro: { membershipMode: 'auto' },
        ultra: { membershipMode: 'auto' },
      },
    });
    const models = [
      chat('acme/m1', { pricing: { input: 0.2, output: 0.8, cacheRead: 0 } }),
      chat('acme/m2', { pricing: { input: 0.2, output: 0.8, cacheRead: 0 } }),
      chat('acme/m3', { pricing: { input: 0.2, output: 0.8, cacheRead: 0 } }),
    ];
    const registry = makeRegistry(models, loadConfig().tiers || AUTO_TIERS);
    registry.applyTierConfigNow();
    const first = registry.getModelForTier('lite', false).id;
    const second = registry.getModelForTier('lite', false).id;
    registry.applyTierConfigNow();
    const third = registry.getModelForTier('lite', false).id;
    expect(new Set([first, second, third]).size).toBe(3);
  });

  it('POST membership-mode manual flips only that rung, writes no members, and leaves the others auto', async () => {
    saveConfig({
      tiers: {
        lite: { membershipMode: 'auto' },
        plus: { membershipMode: 'auto' },
        pro: { membershipMode: 'auto' },
        ultra: { membershipMode: 'auto' },
      },
    });
    const models = [chat('acme/a'), chat('acme/b')];
    const config = {
      ...(loadConfig() as RouterConfig),
      models,
      webAuth: { enabled: false },
    };
    const { app, registry } = createServer(config, false);
    const live = await app.inject({ method: 'GET', url: '/api/admin/tier-pools/live' });
    expect(live.statusCode).toBe(200);
    const liveIds = (live.json().pools.plus.pool as { id: string }[]).map((m) => m.id).sort();
    expect(liveIds).toEqual(['acme/a', 'acme/b']);

    const switched = await app.inject({
      method: 'POST',
      url: '/api/admin/tiers/membership-mode',
      payload: { tier: 'plus', mode: 'manual' },
    });
    expect(switched.statusCode).toBe(200);
    const saved = loadConfig().tiers;
    expect(saved?.plus?.membershipMode).toBe('manual');
    expect(saved?.lite?.membershipMode).toBe('auto');
    // No snapshot: the switch never writes members, so the rung starts empty.
    expect(saved?.plus?.members ?? []).toEqual([]);

    // The route rebuilds the live pool from provider defs; this fixture seeds
    // models in memory instead of the defs book, so re-seed them after the
    // post-save refresh before asserting the manual + auto split.
    registry.registerModel(chat('acme/a'), false);
    registry.registerModel(chat('acme/b'), false);
    registry.registerModel(chat('acme/c'), false);
    registry.applyTierConfigNow();
    expect(registry.getCandidateModelsForTier('plus', false)).toHaveLength(0);
    expect(registry.getCandidateModelsForTier('lite', false).map((m) => m.id)).toContain('acme/c');
  });

  it('POST membership-mode never writes members: a dormant list comes back verbatim, an absent one stays absent', async () => {
    const curated = [
      { pattern: 'acme/*', weight: 3, effortMap: { high: 'medium' } },
      { pattern: 'combo:team' },
    ];
    saveConfig({
      tiers: {
        lite: { membershipMode: 'manual' },
        plus: { membershipMode: 'manual', members: curated },
        pro: { membershipMode: 'manual' },
        ultra: { membershipMode: 'manual' },
      },
    });
    const config = {
      ...(loadConfig() as RouterConfig),
      models: [chat('acme/a'), chat('acme/b')],
      webAuth: { enabled: false },
    };
    const { app, registry } = createServer(config, false);
    const post = (payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/api/admin/tiers/membership-mode', payload });

    // manual → auto leaves the list dormant.
    expect((await post({ tier: 'plus', mode: 'auto' })).statusCode).toBe(200);
    expect(loadConfig().tiers?.plus?.members).toEqual(curated);

    const back = await post({ tier: 'plus', mode: 'manual' });
    expect(back.statusCode).toBe(200);
    expect(loadConfig().tiers?.plus?.members).toEqual(curated);

    // No list on this rung: the switch must not invent one from the live pool.
    await post({ tier: 'ultra', mode: 'auto' });
    expect((await post({ tier: 'ultra', mode: 'manual' })).statusCode).toBe(200);
    expect(loadConfig().tiers?.ultra?.members ?? []).toEqual([]);

    for (const id of ['acme/a', 'acme/b']) registry.registerModel(chat(id), false);
    registry.applyTierConfigNow();
    expect(registry.getCandidateModelsForTier('ultra', false)).toHaveLength(0);
    expect(registry.getCandidateModelsForTier('plus', false).map((m) => m.id).sort()).toEqual(['acme/a', 'acme/b']);
  });

  it('keeps a stamped local model out of auto pools and lets a manual list claim it', () => {
    const local = chat('local/gpu', { provider: 'local', autoTier: true, tier: undefined });
    const auto = makeRegistry([chat('acme/a'), local], AUTO_TIERS);
    expect(auto.getCandidateModelsForTier('lite', false).map((m) => m.id)).not.toContain('local/gpu');
    expect(auto.getCandidateModelsForTier('plus', false).map((m) => m.id)).not.toContain('local/gpu');

    const manual = makeRegistry([chat('acme/a'), local], {
      lite: { membershipMode: 'manual', members: [{ pattern: 'local/gpu' }] },
      plus: { membershipMode: 'manual' },
      pro: { membershipMode: 'manual' },
      ultra: { membershipMode: 'manual' },
    });
    expect(manual.getCandidateModelsForTier('lite', false).map((m) => m.id)).toEqual(['local/gpu']);
  });

  it('lets a mixed install keep plus manual while lite stays auto', () => {
    const registry = makeRegistry(
      [chat('acme/a'), chat('acme/manual')],
      {
        lite: { membershipMode: 'auto' },
        plus: { membershipMode: 'manual', members: [{ pattern: 'acme/manual' }] },
        pro: { membershipMode: 'auto' },
        ultra: { membershipMode: 'manual' },
      },
    );
    expect(registry.getCandidateModelsForTier('plus', false).map((m) => m.id)).toEqual(['acme/manual']);
    expect(registry.getCandidateModelsForTier('lite', false).map((m) => m.id).sort()).toEqual(['acme/a', 'acme/manual']);
    expect(registry.getCandidateModelsForTier('ultra', false)).toHaveLength(0);
  });
});
