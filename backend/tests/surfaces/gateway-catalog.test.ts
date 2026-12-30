/**
 * The capability half of a client gateway's catalog (ADR-0017 `catalog()`).
 *
 * A vendor client draws its context budget and its thinking-level control
 * from what the gateway advertises; the ids alone forced every gateway to
 * invent both. These tests pin the projection: a concrete id reports the
 * registration's OWN resolved ladder (so an always-think model never offers
 * `none`, ADR-0035) and the catalog's real limits, a virtual ref reports the
 * member-set envelope plus the permissive ladder, and an id with no facts is
 * absent rather than defaulted.
 */
import { describe, expect, it } from 'bun:test';
import { GatewayCatalogProjection, projectGatewayCatalog } from '../../src/surfaces/gateway-catalog.js';
import type { ProviderRegistry } from '../../src/providers/registry.js';
import type { CatalogProviderRecord } from '../../src/opencode/catalog/types.js';
import type { ModelRegistration } from '../../src/config/types.js';

function model(over: Partial<ModelRegistration>): ModelRegistration {
  return {
    id: over.id ?? 'p/m',
    provider: over.provider ?? 'p',
    upstreamModel: over.upstreamModel ?? 'm',
    ...over,
  } as ModelRegistration;
}

const catalog: CatalogProviderRecord[] = [
  {
    id: 'p',
    custom: false,
    connected: true,
    sources: ['config'],
    models: [
      { id: 'm', name: 'GLM 4.7', source: 'config', limit: { context: 1_000_000, output: 131_072 }, modalities: { input: ['text', 'image'], output: ['text'] } },
      { id: 'text-only', source: 'config', limit: { context: 200_000 } },
    ],
  },
];

function registry(
  models: ModelRegistration[],
  combos: unknown[] = [],
  exposures: Array<{ id: string; base: ModelRegistration; variant: { id: string; reasoningEffort?: string } }> = []
) {
  return {
    getAllModels: () => models,
    getVariantExposures: () => exposures,
    getCombos: () => combos,
    getModel: (id: string) => models.find((m) => m.id === id),
    getCandidateModelsForTier: (tier: string) =>
      tier === 'pro' ? models.filter((m) => m.tier === 'pro') : [],
  } as unknown as ProviderRegistry;
}

const listCatalog = async () => catalog;

async function settle(projection: GatewayCatalogProjection): Promise<void> {
  // The seam is synchronous: the first call answers ids-only and kicks a
  // background build. Give that build a few microtask turns to land.
  projection.get();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

describe('gateway catalog capabilities', () => {
  it('projects the real context window and vision for a concrete id', async () => {
    const reg = registry([
      model({ id: 'p/m', tier: 'pro', supportedReasoningEfforts: ['low', 'high', 'max'] }),
      model({ id: 'p/text-only', tier: 'pro' }),
    ]);
    const proj = new GatewayCatalogProjection(reg, listCatalog);
    await settle(proj);
    const caps = proj.get().capabilities;
    expect(caps?.['p/m']).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      vision: true,
      thinking: true,
      supportedEfforts: ['low', 'high', 'max'],
    });
    // No declared ladder and no modalities: no vision, no effort control —
    // and the context limit still comes from the catalog.
    expect(caps?.['p/text-only']).toEqual({ contextWindow: 200_000 });
  });

  it('falls back to registration context and modalities when no catalog row exists', async () => {
    const reg = registry([
      model({
        id: 'q/local',
        provider: 'q',
        upstreamModel: 'local',
        tier: 'pro',
        contextWindow: 32_000,
        modalities: { input: ['text', 'image'], output: ['text'] } as never,
      }),
      model({
        id: 'q/always-think',
        provider: 'q',
        upstreamModel: 'always-think',
        tier: 'pro',
        contextWindow: 64_000,
        supportedReasoningEfforts: [],
        reasoningDisableable: false,
      }),
    ]);
    const proj = new GatewayCatalogProjection(reg, listCatalog);
    await settle(proj);
    expect(proj.get().capabilities?.['q/local']).toEqual({
      contextWindow: 32_000,
      vision: true,
    });
    // The always-think registration still declares thinking even with no level
    // table, so a gateway client does not treat it as a non-reasoning model.
    expect(proj.get().capabilities?.['q/always-think']).toEqual({
      contextWindow: 64_000,
      thinking: true,
    });
  });

  it('ensureFresh waits for the current snapshot and catalog revision invalidates it', async () => {
    let context = 100_000;
    let revision = 0;
    const dynamicCatalog: CatalogProviderRecord[] = [{
      id: 'p', custom: false, connected: true, sources: ['config'],
      models: [{ id: 'm', source: 'config', limit: { context } }],
    }];
    const reg = {
      getAllModels: () => [model({ id: 'p/m', tier: 'pro' })],
      getVariantExposures: () => [],
      getCombos: () => [],
      getCatalogFactsRevision: () => revision,
      getCandidateModelsForTier: () => [],
    } as unknown as ProviderRegistry;
    const proj = new GatewayCatalogProjection(reg, async () => dynamicCatalog);
    await proj.ensureFresh();
    expect(proj.get().capabilities?.['p/m']?.contextWindow).toBe(100_000);
    context = 200_000;
    (dynamicCatalog[0].models[0].limit as { context: number }).context = context;
    revision += 1;
    await proj.ensureFresh();
    expect(proj.get().capabilities?.['p/m']?.contextWindow).toBe(200_000);
  });

  it('rebuilds when a variant effort changes', async () => {
    const m = model({
      id: 'p/m',
      tier: 'pro',
      variants: [{ id: 'high', reasoningEffort: 'high' }] as never,
    });
    const reg = {
      getAllModels: () => [m],
      getVariantExposures: () => [],
      getCombos: () => [],
      getCandidateModelsForTier: () => [],
    } as unknown as ProviderRegistry;
    const proj = new GatewayCatalogProjection(reg, listCatalog);
    await settle(proj);
    expect(proj.get().capabilities?.['p/m']?.variants).toEqual([{ id: 'p/m-high', effort: 'high' }]);
    (m.variants![0] as { reasoningEffort?: string }).reasoningEffort = 'low';
    await settle(proj);
    expect(proj.get().capabilities?.['p/m']?.variants).toEqual([{ id: 'p/m-high', effort: 'low' }]);
  });

  it('publishes the registration output cap ahead of the catalog limit and rebuilds when it changes', async () => {
    const m = model({ id: 'p/m', tier: 'pro', maxOutputTokens: 65_536 });
    const reg = registry([m]);
    const proj = new GatewayCatalogProjection(reg, listCatalog);
    await settle(proj);
    expect(proj.get().capabilities?.['p/m']?.maxOutputTokens).toBe(65_536);
    expect(proj.get().capabilities?.pro?.maxOutputTokens).toBe(65_536);
    m.maxOutputTokens = 32_768;
    await settle(proj);
    expect(proj.get().capabilities?.['p/m']?.maxOutputTokens).toBe(32_768);
    expect(proj.get().capabilities?.pro?.maxOutputTokens).toBe(32_768);
  });

  it('never offers `none` for an always-think model (ADR-0035)', async () => {
    const reg = registry([
      model({ id: 'p/m', tier: 'pro', supportsReasoningEffort: true, reasoningDisableable: false }),
    ]);
    const proj = new GatewayCatalogProjection(reg, listCatalog);
    await settle(proj);
    expect(proj.get().capabilities?.['p/m']?.supportedEfforts).not.toContain('none');
  });

  it('a model the catalog declares non-reasoning is claimed as such, not defaulted to "thinks"', async () => {
    // The catalog is the authority on the `reasoning` tri-state; workbuddy's
    // `default-model` is exactly this shape (no ladder, reasoning: absent).
    const nonReasoningCatalog: CatalogProviderRecord[] = [
      {
        id: 'p',
        custom: false,
        connected: true,
        sources: ['config'],
        models: [
          { id: 'm', source: 'config', reasoning: false, limit: { context: 176_000 } },
          { id: 'stated', source: 'config', reasoning: true },
        ],
      },
    ];
    const reg = registry([model({ id: 'p/m', tier: 'pro' }), model({ id: 'p/stated', tier: 'pro' })]);
    const proj = new GatewayCatalogProjection(reg, async () => nonReasoningCatalog);
    await settle(proj);
    expect(proj.get().capabilities?.['p/m']?.thinking).toBe(false);
    expect(proj.get().capabilities?.['p/m']?.supportedEfforts).toBeUndefined();
    expect(proj.get().capabilities?.['p/stated']?.thinking).toBe(true);
  });

  it('a pinned default is published only when the ladder serves it', async () => {
    const reg = registry([
      model({ id: 'p/m', tier: 'pro', supportedReasoningEfforts: ['low', 'high'], defaultEffort: 'high' }),
      model({ id: 'p/n', tier: 'pro', supportedReasoningEfforts: ['low', 'high'], defaultEffort: 'max' }),
      model({ id: 'p/o', tier: 'pro', supportedReasoningEfforts: ['low', 'high'] }),
    ]);
    const proj = new GatewayCatalogProjection(reg, listCatalog);
    await settle(proj);
    const caps = proj.get().capabilities;
    expect(caps?.['p/m']?.defaultEffort).toBe('high');
    // A pin the ladder cannot serve is not a fact this id can state — the
    // pipeline would clamp the ask away, so a picker must not pre-check it.
    expect(caps?.['p/n']?.defaultEffort).toBeUndefined();
    expect(caps?.['p/o']?.defaultEffort).toBeUndefined();
  });

  it('a virtual ref reports the declared rung window and the permissive ladder (ADR-0041)', async () => {
    const reg = registry([model({ id: 'p/m', tier: 'pro' })]);
    const proj = new GatewayCatalogProjection(reg, listCatalog);
    await settle(proj);
    const caps = proj.get().capabilities;
    // Declared window, NOT the 1M site of the single member.
    expect(caps?.pro).toMatchObject({ contextWindow: 400_000, vision: true, thinking: true });
    expect(caps?.pro?.supportedEfforts).toContain('max');
    expect(caps?.auto).toMatchObject({ contextWindow: 200_000 });
    // An empty tier publishes only its DECLARED window; no invented envelope.
    expect(caps?.lite).toEqual({ contextWindow: 128_000 });
  });

  it('the ids-only shape is the pre-projection contract (first call)', () => {
    const reg = registry([model({ id: 'p/m', tier: 'pro' })]);
    const proj = new GatewayCatalogProjection(reg, listCatalog);
    const first = proj.get();
    expect(first.virtualModels).toEqual(['auto', 'lite', 'plus', 'pro', 'ultra']);
    expect(first.models.map((m) => m.id)).toEqual(['p/m']);
  });

  it('a model carrying variants publishes them as routable pitch-pinned siblings', async () => {
    const reg = registry([
      model({
        id: 'p/m',
        tier: 'pro',
        supportedReasoningEfforts: ['low', 'high'],
        variants: [
          { id: 'low', reasoningEffort: 'low' },
          { id: 'high', reasoningEffort: 'high' },
        ] as never,
      }),
    ]);
    const proj = new GatewayCatalogProjection(reg, listCatalog);
    await settle(proj);
    expect(proj.get().capabilities?.['p/m']?.variants).toEqual([
      { id: 'p/m-low', effort: 'low' },
      { id: 'p/m-high', effort: 'high' },
    ]);
  });

  it('projects the catalog display name for an id whose ids are opaque', async () => {
    // The registration id and upstream name may both be deployment aliases;
    // the catalog's display name is the only remaining family signal, so it
    // rides the SAME snapshot as the capabilities (a resolution read is sync).
    const reg = registry([
      model({ id: 'p/m', tier: 'pro', upstreamModel: 'deploy-1' }),
      model({ id: 'p/text-only', tier: 'pro' }),
    ]);
    const proj = new GatewayCatalogProjection(reg, listCatalog);
    // Before the first build lands: absent, never a guess.
    expect(proj.nameOf('p/m')).toBeUndefined();
    await settle(proj);
    expect(proj.nameOf('p/m')).toBe('GLM 4.7');
    // A record that states no name stays absent.
    expect(proj.nameOf('p/text-only')).toBeUndefined();
    expect(proj.nameOf('p/nope')).toBeUndefined();
  });

  it('registration limits and explicit modality denial beat catalog facts', async () => {
    const reg = registry([
      model({
        id: 'p/m',
        tier: 'pro',
        contextWindow: 64_000,
        modalities: { input: ['text'] },
      }),
      model({
        id: 'p/text-only',
        tier: 'pro',
        modalities: { input: ['text', 'image'], output: ['text'] },
      }),
    ]);
    const proj = new GatewayCatalogProjection(reg, listCatalog);
    await settle(proj);
    const caps = proj.get().capabilities;
    expect(caps?.['p/m']?.contextWindow).toBe(64_000);
    expect(caps?.['p/m']?.vision).toBe(false);
    expect(caps?.['p/text-only']).toEqual({
      contextWindow: 200_000,
      vision: true,
    });
  });

  it('advertises variant and combo rows with inherited capabilities and names', async () => {
    const base = model({
      id: 'p/m',
      tier: 'pro',
      supportedReasoningEfforts: ['low', 'high'],
      defaultEffort: 'high',
      variants: [{ id: 'high', reasoningEffort: 'high' }],
    });
    const reg = registry(
      [base],
      [{ id: 'combo-x', models: ['p/m'] }],
      [{ id: 'p/m-high', base, variant: { id: 'high', reasoningEffort: 'high' } }]
    );
    const proj = new GatewayCatalogProjection(reg, listCatalog);
    await settle(proj);
    const catalogNow = proj.get();
    expect(catalogNow.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'p/m-high', label: 'm-high' }),
        expect.objectContaining({ id: 'combo-x', label: 'combo-x' }),
      ])
    );
    expect(catalogNow.capabilities?.['p/m-high']).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      vision: true,
      thinking: true,
    });
    expect(catalogNow.capabilities?.['p/m']?.variants).toEqual([
      { id: 'p/m-high', effort: 'high' },
    ]);
    expect(catalogNow.capabilities?.['combo-x']).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      vision: true,
      thinking: true,
    });
    expect(proj.nameOf('p/m-high')).toBe('GLM 4.7');
    expect(proj.nameOf('combo-x')).toBe('GLM 4.7');
    expect(proj.nameOf('pro')).toBe('GLM 4.7');
  });

  it('omits a combo whose live member resolution is empty', async () => {
    const reg = {
      getAllModels: () => [model({ id: 'p/m', tier: 'pro' })],
      getVariantExposures: () => [],
      getCombos: () => [{ id: 'dead-combo', models: ['ghost/model'] }],
      getModel: (id: string) => (id === 'p/m' ? model({ id: 'p/m', tier: 'pro' }) : undefined),
      getCandidateModelsForTier: () => [],
      resolveCombo: () => [],
    } as unknown as ProviderRegistry;
    const proj = new GatewayCatalogProjection(reg, listCatalog);
    await settle(proj);
    const catalogNow = proj.get();
    expect(catalogNow.models.some((m) => m.id === 'dead-combo')).toBe(false);
    expect(catalogNow.capabilities?.['dead-combo']).toBeUndefined();
  });

  it('rebuilds when tier policies, allowed auto tiers or the auto decision change', async () => {
    let tierPolicies: unknown = { plus: { mode: 'auto' } };
    let autoAllowed = ['plus'];
    let autoDecision: { fingerprint?: string } | null = { fingerprint: 'decision-a' };
    let calls = 0;
    const reg = {
      getAllModels: () => [model({ id: 'p/m', tier: 'pro' })],
      getVariantExposures: () => [],
      getCombos: () => [],
      getCandidateModelsForTier: () => [],
      getTierPolicies: () => tierPolicies,
      getAutoAllowedTiers: () => autoAllowed,
      getAutoDecision: () => autoDecision,
    } as unknown as ProviderRegistry;
    const proj = new GatewayCatalogProjection(reg, async () => {
      calls += 1;
      return catalog;
    });
    await settle(proj);
    expect(calls).toBe(1);
    tierPolicies = { plus: { mode: 'manual' } };
    await settle(proj);
    expect(calls).toBe(2);
    autoAllowed = ['plus', 'pro'];
    await settle(proj);
    expect(calls).toBe(3);
    autoDecision = { fingerprint: 'decision-b' };
    await settle(proj);
    expect(calls).toBe(4);
  });

  it('rejects catalog-source failures while direct projection keeps registration facts', async () => {
    const reg = registry([
      model({
        id: 'q/local',
        provider: 'q',
        upstreamModel: 'local',
        contextWindow: 32_000,
        maxOutputTokens: 2048,
        modalities: { input: ['text', 'image'] },
      }),
    ]);
    const projected = await projectGatewayCatalog(reg, async () => {
      throw new Error('catalog offline');
    });
    expect(projected.catalogFetchFailed).toBe(true);
    expect(projected.catalog.capabilities?.['q/local']).toEqual({
      contextWindow: 32_000,
      maxOutputTokens: 2048,
      vision: true,
    });
    expect(projected.catalog.models[0]).toEqual({ id: 'q/local', label: 'local' });

    const proj = new GatewayCatalogProjection(reg, async () => {
      throw new Error('catalog offline');
    });
    await expect(proj.ensureFresh()).rejects.toThrow(/catalog source unavailable/);
  });

  it('ensureFresh rejects a snapshot that became stale while the catalog fetch was in flight', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const m = model({ id: 'p/m', tier: 'pro', contextWindow: 1000 });
    const reg = registry([m]);
    const proj = new GatewayCatalogProjection(reg, async () => {
      started();
      await gate;
      return catalog;
    });
    const pending = proj.ensureFresh();
    await startedPromise;
    m.contextWindow = 2000;
    release();
    await expect(pending).rejects.toThrow(/stale/);
    // The stale rebuild was rejected before storing: no old-fact snapshot is
    // left behind for the next caller to serve.
    expect(proj.get().capabilities).toBeUndefined();
    await proj.ensureFresh();
    expect(proj.get().capabilities?.['p/m']?.contextWindow).toBe(2000);
  });

  it('keeps the last good snapshot when a rebuild cannot reach the catalog', async () => {
    let context = 100_000;
    let fail = false;
    let revision = 0;
    const dynamicCatalog: CatalogProviderRecord[] = [{
      id: 'p', custom: false, connected: true, sources: ['config'],
      models: [{ id: 'm', source: 'config', limit: { context } }],
    }];
    const reg = {
      getAllModels: () => [model({ id: 'p/m', tier: 'pro' })],
      getVariantExposures: () => [],
      getCombos: () => [],
      getCatalogFactsRevision: () => revision,
      getCandidateModelsForTier: () => [],
    } as unknown as ProviderRegistry;
    const proj = new GatewayCatalogProjection(reg, async () => {
      if (fail) throw new Error('catalog offline');
      return dynamicCatalog;
    });
    await proj.ensureFresh();
    expect(proj.get().capabilities?.['p/m']?.contextWindow).toBe(100_000);

    fail = true;
    revision += 1;
    await expect(proj.ensureFresh()).rejects.toThrow(/catalog source unavailable/);
    expect(proj.get().capabilities?.['p/m']?.contextWindow).toBe(100_000);
  });

  it('invalidates the snapshot when registration tool/temperature/pricing facts change', async () => {
    let calls = 0;
    const m = model({ id: 'p/m', tier: 'pro', toolCall: true, temperature: true });
    const reg = registry([m]);
    const proj = new GatewayCatalogProjection(reg, async () => {
      calls += 1;
      return catalog;
    });
    await settle(proj);
    expect(calls).toBe(1);
    m.toolCall = false;
    await settle(proj);
    expect(calls).toBe(2);
    m.temperature = false;
    await settle(proj);
    expect(calls).toBe(3);
    m.pricing = { input: 1, output: 2, cacheRead: 0.5 };
    await settle(proj);
    expect(calls).toBe(4);
    m.supportedReasoningEfforts = ['low'];
    await settle(proj);
    expect(calls).toBe(5);
    m.reasoningDisableable = false;
    await settle(proj);
    expect(calls).toBe(6);
  });
});
