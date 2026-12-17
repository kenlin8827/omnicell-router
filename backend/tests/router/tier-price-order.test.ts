import '../helpers/sandbox-home.js';
import { describe, it, expect } from 'bun:test';
import assert from 'node:assert/strict';
import type { ModelPricing, ModelRegistration, RouterConfig, SessionConfig, TierMemberRule } from '../../src/config/types.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { processIR } from '../helpers/ir.js';
import type { ChatCompletionRequest } from '../../src/types/openai.js';

/**
 * Cost mode's tier-INTERIOR ordering (ADR-0001 §2): `routing.mode: cost`
 * promises "the cheapest tier that WORKS", so the pool must also serve its
 * cheapest member instead of whatever the operator's weights put first.
 *
 * The order is a PER-REQUEST projection (`costOrder` threads to the pool read),
 * never registry state — smart mode's weights ARE its quality statement and a
 * quality pin buys the pro tier, so both keep the declared order. Inside a
 * price BUCKET the declared order survives, which is why the pool sort uses the
 * bucket comparator (no id axis) while bare-name disambiguation uses the total
 * one.
 */

const P = (input: number): ModelPricing => ({ input, output: input * 5, cacheRead: input / 10 });

const model = (id: string, input: number | undefined, extra: Partial<ModelRegistration> = {}): ModelRegistration => ({
  id,
  provider: 'mock',
  upstreamModel: id,
  tier: 'plus',
  priority: 10,
  ...(input === undefined ? {} : { pricing: P(input) }),
  ...extra,
});

function reg(
  models: ModelRegistration[],
  plusMembers: TierMemberRule[],
  selection: 'priority' | 'weighted_round_robin' | 'round_robin' = 'priority'
): ProviderRegistry {
  const config = {
    port: 0,
    host: '127.0.0.1',
    models,
    tiers: { plus: { selection, members: plusMembers } },
  } as unknown as RouterConfig;
  const r = new ProviderRegistry(config, true);
  // Hermetic: the lazy disk replay would swap in the developer's config.yaml.
  r.setAutoRefreshMembers(false);
  return r;
}

const ids = (r: ProviderRegistry, costOrder?: boolean) =>
  r.getCandidateModelsForTier('plus', true, costOrder === undefined ? undefined : { costOrder }).map((m) => m.id);

describe('costOrder reorders the tier pool by price (per request, never state)', () => {
  it('without costOrder the declared order leads: weight desc, then member position', () => {
    const r = reg(
      [model('pricey', 9), model('cheap', 0.5)],
      [{ pattern: 'pricey', weight: 10 }, { pattern: 'cheap' }]
    );
    expect(ids(r)).toEqual(['pricey', 'cheap']);
    expect(r.getModelForTier('plus', true)).toBe(r.getModel('pricey')!);
  });

  it('with costOrder the cheapest member leads', () => {
    const r = reg(
      [model('pricey', 9), model('cheap', 0.5)],
      [{ pattern: 'pricey', weight: 10 }, { pattern: 'cheap' }]
    );
    expect(ids(r, true)).toEqual(['cheap', 'pricey']);
    expect(r.getModelForTier('plus', true, true)).toBe(r.getModel('cheap')!);
  });

  it('priority strategy still leads with the cheapest member when the caller list is NOT price-sorted', () => {
    // A widened / externally-filtered candidate list is not pre-sorted by the
    // pool builder, so the cheapest-bucket filter must run BEFORE the
    // `priority` short-circuit — otherwise a pricier head is served.
    const r = reg(
      [model('pricey', 9), model('cheap', 0.5)],
      [{ pattern: 'pricey' }, { pattern: 'cheap' }]
    );
    expect(r.pickLeader('plus', [r.getModel('pricey')!, r.getModel('cheap')!], true).id).toBe('cheap');
  });

  it('inside one price bucket the DECLARED order survives (no alphabetical override)', () => {
    const r = reg(
      [model('z', 1), model('m', 1), model('a', 1)],
      [{ pattern: 'z', weight: 5 }, { pattern: 'm' }, { pattern: 'a' }]
    );
    // A total price-then-id order would return ['a','m','z'] — the bug this pins.
    expect(ids(r, true)).toEqual(['z', 'm', 'a']);
  });

  it('unpriced members sort behind every priced one', () => {
    const r = reg(
      [model('u1', undefined, { priority: 1 }), model('p1', 2)],
      [{ pattern: 'u1' }, { pattern: 'p1' }]
    );
    expect(ids(r)).toEqual(['u1', 'p1']);
    expect(ids(r, true)).toEqual(['p1', 'u1']);
  });

  it('an all-unpriced pool keeps the declared order under costOrder', () => {
    const r = reg(
      [model('u2', undefined), model('u1', undefined)],
      [{ pattern: 'u2', weight: 3 }, { pattern: 'u1' }]
    );
    expect(ids(r, true)).toEqual(['u2', 'u1']);
  });

  it('costOrder is a projection: the next plain read is back to declared order', () => {
    const r = reg(
      [model('pricey', 9), model('cheap', 0.5)],
      [{ pattern: 'pricey', weight: 10 }, { pattern: 'cheap' }]
    );
    expect(ids(r, true)).toEqual(['cheap', 'pricey']);
    expect(ids(r)).toEqual(['pricey', 'cheap']);
  });
});

describe('costOrder rotation draws only inside the cheapest bucket', () => {
  const rotationModels = () => [model('cheap-1', 1), model('cheap-2', 1), model('pricey', 8)];
  const rotationMembers = (): TierMemberRule[] => [
    { pattern: 'cheap-1', weight: 3 },
    { pattern: 'cheap-2' },
    { pattern: 'pricey' },
  ];

  it('declared rotation still spans the whole pool in order', () => {
    const r = reg(rotationModels(), rotationMembers(), 'round_robin');
    expect([
      r.getModelForTier('plus', true).id,
      r.getModelForTier('plus', true).id,
      r.getModelForTier('plus', true).id,
      r.getModelForTier('plus', true).id,
    ]).toEqual(['cheap-1', 'cheap-2', 'pricey', 'cheap-1']);
  });

  it('costOrder rotation alternates equal-priced members and never draws the pricier one', () => {
    const r = reg(rotationModels(), rotationMembers(), 'round_robin');
    expect([
      r.getModelForTier('plus', true, true).id,
      r.getModelForTier('plus', true, true).id,
      r.getModelForTier('plus', true, true).id,
      r.getModelForTier('plus', true, true).id,
    ]).toEqual(['cheap-1', 'cheap-2', 'cheap-1', 'cheap-2']);
  });

  it('orderChain keeps the bucket leader first under costOrder', () => {
    const r = reg(rotationModels(), rotationMembers(), 'round_robin');
    const chain = r.orderChain('plus', r.getCandidateModelsForTier('plus', true, { costOrder: true }), true);
    expect(chain[0].id).toBe('cheap-1');
    expect(chain.map((m) => m.id)).not.toContain(undefined);
    expect(chain.length).toBe(3); // the failover tail stays complete, only its order is price-led
  });
});

// ── end-to-end: the mode pin decides WHICH member serves ─────────────────────

const makeConfig = (routingMode?: 'smart' | 'cost' | 'quality', session?: SessionConfig): RouterConfig => ({
  port: 3000,
  host: '127.0.0.1',
  baselineModel: 'lite-pricey',
  ...(routingMode ? { routing: { mode: routingMode } } : {}),
  fallback: {
    enabled: true,
    maxRetries: 1,
    escalateTier: 'plus',
    injectErrorContext: false,
  },
  circuitBreaker: { enabled: true, failureThreshold: 3 },
  retry: {
    enabled: true,
    inplace: { enabled: true, maxAttempts: 1, backoffMs: 10, jitterMs: 5 },
    failover: { enabled: true, maxAttempts: 3, tierCrossPolicy: 'allow_escalate' },
  },
  session: session ?? { enabled: true, strategy: 'stateless' },
  models: [
    {
      id: 'lite-pricey',
      provider: 'mock',
      upstreamModel: 'lite-pricey',
      tier: 'lite',
      priority: 1,
      isDefaultInTier: true,
      pricing: { input: 0.4, cacheRead: 0.04, output: 2.0 },
    },
    {
      id: 'lite-cheap',
      provider: 'mock',
      upstreamModel: 'lite-cheap',
      tier: 'lite',
      priority: 2,
      pricing: { input: 0.05, cacheRead: 0.005, output: 0.2 },
    },
    {
      id: 'plus-1',
      provider: 'mock',
      upstreamModel: 'plus-1',
      tier: 'plus',
      priority: 1,
      isDefaultInTier: true,
      pricing: { input: 3.0, cacheRead: 0.3, output: 15.0 },
    },
  ],
  tiers: {
    lite: { selection: 'priority', members: [{ pattern: 'lite-pricey', weight: 10 }, { pattern: 'lite-cheap' }] },
    plus: { selection: 'priority', members: [{ pattern: 'plus-1' }] },
  },
});

async function serve(mode: 'smart' | 'cost' | 'quality', forceTier?: 'lite' | 'plus', session?: SessionConfig): Promise<string> {
  const config = makeConfig(mode, session);
  const registry = new ProviderRegistry(config, true);
  registry.setAutoRefreshMembers(false);
  const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
  const request: ChatCompletionRequest & Record<string, unknown> = {
    model: 'auto',
    messages: [{ role: 'user', content: 'explain the difference between the two plans' }],
    ...(forceTier ? { router_options: { force_tier: forceTier } } : {}),
  };
  const result = await processIR(orchestrator, request);
  assert.ok(result.modelUsed, 'a model served');
  return result.modelUsed!;
}

describe('the mode pin decides which member actually serves (end-to-end)', () => {
  it('cost mode serves the CHEAP lite member, not the weight head', async () => {
    expect(await serve('cost')).toBe('lite-cheap');
  });

  it('a CLIENT-forced tier is never price-redirected, even under cost mode', async () => {
    // `routingModeForceTier` yields undefined when the client already named a
    // tier, so `costOrder` stays false and the declared weight head serves.
    expect(await serve('cost', 'lite')).toBe('lite-pricey');
  });

  it('smart mode with no entry/judge decision lands on the default plus tier', async () => {
    // Smart carries no tier pin: without an experience-table hit or a judge
    // model the router keeps its documented default plus tier (never the lite pool).
    expect(await serve('smart')).toBe('plus-1');
  });
});

describe('cost mode price-orders the effort-aware pick (pickModelForEffort)', () => {
  // A request carrying `reasoning_effort` is served by pickModelForEffort, a
  // DIFFERENT path from the autoLeader chain; it read the pool in DECLARED
  // order, so the birth-pin fix did not cover it. `costOrder` now threads here
  // too (the tier-INTERIOR projection applies to every selection path).
  const makeEffortConfig = (routingMode: 'smart' | 'cost'): RouterConfig => ({
    port: 3000,
    host: '127.0.0.1',
    baselineModel: 'lite-effort-pricey',
    routing: { mode: routingMode },
    fallback: { enabled: false, maxRetries: 0, escalateTier: 'plus', injectErrorContext: false },
    session: { enabled: true, strategy: 'stateless' },
    models: [
      {
        id: 'lite-effort-pricey',
        provider: 'mock',
        upstreamModel: 'lite-effort-pricey',
        tier: 'lite',
        priority: 1,
        supportedReasoningEfforts: ['low', 'medium', 'high'],
        pricing: { input: 0.4, cacheRead: 0.04, output: 2.0 },
      },
      {
        id: 'lite-effort-cheap',
        provider: 'mock',
        upstreamModel: 'lite-effort-cheap',
        tier: 'lite',
        priority: 2,
        supportedReasoningEfforts: ['low', 'medium', 'high'],
        pricing: { input: 0.05, cacheRead: 0.005, output: 0.2 },
      },
    ],
    tiers: {
      lite: {
        selection: 'priority',
        members: [{ pattern: 'lite-effort-pricey', weight: 10 }, { pattern: 'lite-effort-cheap' }],
      },
    },
  });

  it('registry: costOrder flips the effort pick to the cheapest capable member', () => {
    const registry = new ProviderRegistry(makeEffortConfig('cost'), true);
    registry.setAutoRefreshMembers(false);
    const declared = registry.pickModelForEffort('lite', 'high', true);
    const priced = registry.pickModelForEffort('lite', 'high', true, true);
    expect(declared?.model.id).toBe('lite-effort-pricey');
    expect(priced?.model.id).toBe('lite-effort-cheap');
  });

  it('e2e: cost mode + reasoning_effort serves the cheapest effort-capable member', async () => {
    const config = makeEffortConfig('cost');
    const registry = new ProviderRegistry(config, true);
    registry.setAutoRefreshMembers(false);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const request: ChatCompletionRequest & Record<string, unknown> = {
      model: 'auto',
      messages: [{ role: 'user', content: 'explain the difference between the two plans' }],
      reasoning_effort: 'high',
    };
    const result = await processIR(orchestrator, request);
    expect(result.modelUsed).toBe('lite-effort-cheap');
  });
});

describe('cost mode never lets the effort pick leave its tier ceiling', () => {
  // pickModelForEffort's Pass 2 (cross-tier fallback) walked EVERY tier
  // highest-first, so a cost-pin request whose lite pool cannot serve the
  // requested effort could be served by an ultra/pro model while the pin still
  // claimed `lite` — a ceiling breach ADR-0001 §28 forbids. `maxTier` bounds
  // that walk; smart/quality pass nothing and keep the open search.
  const makeCeilingConfig = (routingMode: 'smart' | 'cost'): RouterConfig => ({
    port: 3000,
    host: '127.0.0.1',
    baselineModel: 'plus-thinker',
    routing: { mode: routingMode },
    fallback: { enabled: false, maxRetries: 0, escalateTier: 'plus', injectErrorContext: false },
    session: { enabled: true, strategy: 'stateless' },
    models: [
      {
        id: 'lite-plain',
        provider: 'mock',
        upstreamModel: 'lite-plain',
        tier: 'lite',
        priority: 1,
        pricing: { input: 0.05, cacheRead: 0.005, output: 0.2 },
      },
      {
        id: 'plus-thinker',
        provider: 'mock',
        upstreamModel: 'plus-thinker',
        tier: 'plus',
        priority: 10,
        supportedReasoningEfforts: ['low', 'medium', 'high'],
        pricing: { input: 1.0, cacheRead: 0.1, output: 5.0 },
      },
      {
        id: 'ultra-thinker',
        provider: 'mock',
        upstreamModel: 'ultra-thinker',
        tier: 'ultra',
        priority: 10,
        supportedReasoningEfforts: ['low', 'medium', 'high'],
        pricing: { input: 15.0, cacheRead: 1.5, output: 75.0 },
      },
    ],
    tiers: {
      lite: { selection: 'priority', members: [{ pattern: 'lite-plain' }] },
      plus: { selection: 'priority', members: [{ pattern: 'plus-thinker' }] },
      ultra: { selection: 'priority', members: [{ pattern: 'ultra-thinker' }] },
    },
  });

  it('registry: maxTier caps Pass 2; omitting it keeps the open cross-tier search', () => {
    const registry = new ProviderRegistry(makeCeilingConfig('cost'), true);
    registry.setAutoRefreshMembers(false);
    const open = registry.pickModelForEffort('lite', 'high', true, true);
    expect(open?.model.id).toBe('ultra-thinker');
    const capped = registry.pickModelForEffort('lite', 'high', true, true, 'plus');
    expect(capped?.model.id).toBe('plus-thinker');
  });

  it('e2e: cost mode + an unservable lite effort lands on plus, never ultra', async () => {
    const config = makeCeilingConfig('cost');
    const registry = new ProviderRegistry(config, true);
    registry.setAutoRefreshMembers(false);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const request: ChatCompletionRequest & Record<string, unknown> = {
      model: 'auto',
      messages: [{ role: 'user', content: 'prove the invariant for every input' }],
      reasoning_effort: 'high',
    };
    const result = await processIR(orchestrator, request);
    expect(result.modelUsed).toBe('plus-thinker');
  });
});

describe('cost mode survives a session ratchet (the birth pin is price-ordered too)', () => {
  // Production defaults to `{ enabled: true, strategy: 'monotonic' }`
  // (session-manager.ts), so the session BIRTH PIN is the model every later
  // turn follows by KV affinity. It resolved through `getModelForTier(tier)`
  // WITHOUT costOrder, which silently defeated cost mode for the whole session.
  it('a monotonic session is born on the CHEAP lite member, not the weight head', async () => {
    expect(await serve('cost', undefined, { enabled: true, strategy: 'monotonic' })).toBe('lite-cheap');
  });

  it('a sticky session is born on the CHEAP lite member too', async () => {
    expect(await serve('cost', undefined, { enabled: true, strategy: 'sticky' })).toBe('lite-cheap');
  });

  it('smart mode under a ratchet still serves the default plus tier (no price redirect)', async () => {
    expect(await serve('smart', undefined, { enabled: true, strategy: 'monotonic' })).toBe('plus-1');
  });
});

describe('cost and declared-order projections keep separate rotation cursors', () => {
  // `routing.mode` is hot-reloadable (config/runtime.ts `syncRuntimeAuthView`
  // mutates the live snapshot in place), so both projections can draw on the
  // SAME tier inside ONE process. Sharing the WeightedRoundRobin key
  // `${tier}:${strategy}` made each toggle reset the other projection's credit
  // vector: the cost bucket then served its head forever, violating ADR-0001
  // "equal-priced members keep sharing turns".
  it('a smart draw between cost draws never restarts the cheapest bucket rotation', () => {
    const r = reg(
      [model('cheapA', 1), model('cheapB', 1), model('dear', 9)],
      [{ pattern: 'cheapA' }, { pattern: 'cheapB' }, { pattern: 'dear' }],
      'weighted_round_robin'
    );
    const pool = r.getCandidateModelsForTier('plus', true);
    const costDraws: string[] = [];
    for (let i = 0; i < 8; i++) {
      const costOrder = i % 2 === 0;
      const picked = r.pickLeader('plus', pool, costOrder);
      if (costOrder) costDraws.push(picked.id);
    }
    // Equal-priced members alternate; the dear member never leads a cost draw.
    expect(costDraws).toEqual(['cheapA', 'cheapB', 'cheapA', 'cheapB']);
  });
});
