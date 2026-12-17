import '../helpers/sandbox-home.js';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RouterConfig, RoutingMode, SessionConfig, TierMemberRule } from '../../src/config/types.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import {
  RouteEntryStore,
  applyRouteEntriesConfig,
  getRouteEntryStore,
  promptHashOf,
  setRouteEntryStoreForTests,
} from '../../src/router/route-entries.js';
import { processIR } from '../helpers/ir.js';

/**
 * The lite-lead schema cascade draws EXACTLY ONCE per tier it serves.
 *
 * A JSON-contract request routed to a tier (here via an experience-table hit)
 * triggers the cascade: a lite lead runs first, and on an assertion failure the
 * request escalates to `fallback.escalateTier`. Before the hoisted predicate,
 * the pre-execution auto leader was drawn BEFORE the cascade was chosen, so
 * every cascade-eligible request advanced the tier cursor twice and discarded
 * the first draw — a 3:1 pool paired its picks (plus-2 every turn, pro/ultra
 * draws burned). The placeholder the cascade path still needs for the effort
 * preview is the pool HEAD, never a draw.
 *
 * These use `strategy: 'stateless'` so the request takes the no-pin path, where
 * the pre-execution auto draw (the bug) actually existed; a pinned session
 * supplies the model up front and never took that draw. The cascade itself
 * runs for pinned sessions too — a pin does not suppress it.
 */

let storeDir: string;

beforeAll(() => {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-cascade-draw-'));
  setRouteEntryStoreForTests(new RouteEntryStore(path.join(storeDir, 'route-entries.json')));
  applyRouteEntriesConfig({ enabled: true });
});

afterAll(() => {
  setRouteEntryStoreForTests(null);
  try {
    fs.rmSync(storeDir, { recursive: true, force: true });
  } catch {
    /* sandbox */
  }
});

function seedEntry(prompt: string, tier: 'lite' | 'plus'): void {
  getRouteEntryStore().upsert({ promptHash: promptHashOf(prompt), tier, source: 'human', confidence: 1.0 });
}

const makeConfig = (
  session?: SessionConfig,
  routingMode?: RoutingMode,
  opts?: { costEscalation?: 'to_fallback_tier' | 'never'; escalateTier?: 'plus' | 'pro' | 'ultra' },
): RouterConfig => ({
  port: 3000,
  host: '127.0.0.1',
  baselineModel: 'plus-1',
  ...(routingMode || opts?.costEscalation
    ? {
        routing: {
          ...(routingMode ? { mode: routingMode } : {}),
          ...(opts?.costEscalation ? { costEscalation: opts.costEscalation } : {}),
        },
      }
    : {}),
  fallback: {
    enabled: true,
    maxRetries: 1,
    escalateTier: opts?.escalateTier ?? 'plus',
    injectErrorContext: false,
  },
  circuitBreaker: {
    enabled: true,
    failureThreshold: 3,
  },
  retry: {
    enabled: true,
    inplace: { enabled: true, maxAttempts: 1, backoffMs: 10, jitterMs: 5 },
    failover: { enabled: true, maxAttempts: 3, tierCrossPolicy: 'allow_escalate' },
  },
  session: session ?? { enabled: true, strategy: 'stateless' },
  models: [
    {
      id: 'lite-1',
      provider: 'mock',
      upstreamModel: 'lite-1',
      tier: 'lite',
      priority: 1,
      isDefaultInTier: true,
      pricing: { input: 0.15, cacheRead: 0.015, output: 0.6 },
    },
    {
      id: 'lite-2',
      provider: 'mock',
      upstreamModel: 'lite-2',
      tier: 'lite',
      priority: 2,
      pricing: { input: 0.15, cacheRead: 0.015, output: 0.6 },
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
    {
      id: 'plus-2',
      provider: 'mock',
      upstreamModel: 'plus-2',
      tier: 'plus',
      priority: 2,
      pricing: { input: 3.0, cacheRead: 0.3, output: 15.0 },
    },
    {
      id: 'pro-1',
      provider: 'mock',
      upstreamModel: 'pro-1',
      tier: 'pro',
      priority: 1,
      isDefaultInTier: true,
      pricing: { input: 15.0, cacheRead: 1.5, output: 75.0 },
    },
  ],
  tiers: {
    lite: {
      selection: 'round_robin',
      members: [{ pattern: 'lite-1' }, { pattern: 'lite-2' }] as TierMemberRule[],
    },
    plus: {
      selection: 'round_robin',
      members: [{ pattern: 'plus-1' }, { pattern: 'plus-2' }] as TierMemberRule[],
    },
    pro: {
      selection: 'round_robin',
      members: [{ pattern: 'pro-1' }] as TierMemberRule[],
    },
  },
});

function makeOrchestrator(
  session?: SessionConfig,
  routingMode?: RoutingMode,
  opts?: { costEscalation?: 'to_fallback_tier' | 'never'; escalateTier?: 'plus' | 'pro' | 'ultra' },
): { registry: ProviderRegistry; orchestrator: PipelineOrchestrator } {
  const config = makeConfig(session, routingMode, opts);
  const registry = new ProviderRegistry(config, true);
  // Hermetic: the lazy disk replay would replace the member pools with the
  // developer's config.yaml and drop this test's strategy/members.
  registry.setAutoRefreshMembers(false);
  const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
  return { registry, orchestrator };
}

async function runAuto(
  orchestrator: PipelineOrchestrator,
  prompt: string,
  opts: { sessionId: string; json?: boolean; malformed?: boolean },
) {
  return processIR(orchestrator, {
    model: 'auto',
    messages: [{ role: 'user', content: prompt }],
    ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
    router_options: { session_id: opts.sessionId },
    ...(opts.malformed ? { __simulate_malformed__: true } : {}),
  } as any);
}

describe('lite-lead cascade — one draw per served tier', () => {
  it('a plus entry that escalates serves the plus rotation once per request', async () => {
    const prompt = 'cascade plus escalation probe';
    seedEntry(prompt, 'plus');
    const { orchestrator } = makeOrchestrator();
    const served: string[] = [];
    for (let i = 0; i < 4; i++) {
      // Malformed lite output fails the static assertion, forcing escalation.
      const r = await runAuto(orchestrator, prompt, { sessionId: 'cascade-plus', json: true, malformed: true });
      assert.equal(r.tierUsed, 'plus', `turn ${i} tier`);
      served.push(r.modelUsed!);
    }
    // Before the skip-draw fix the pre-execution auto draw burned every second
    // plus pick, so the escalation call served plus-2 on every turn.
    assert.deepEqual(served, ['plus-1', 'plus-2', 'plus-1', 'plus-2']);
  });

  it('a lite entry that passes the assertion serves the lite rotation once per request', async () => {
    const prompt = 'cascade lite pass probe';
    seedEntry(prompt, 'lite');
    const { orchestrator } = makeOrchestrator();
    const served: string[] = [];
    for (let i = 0; i < 4; i++) {
      // Valid JSON output passes the assertion, so the lite lead is the answer.
      const r = await runAuto(orchestrator, prompt, { sessionId: 'cascade-lite', json: true });
      assert.equal(r.tierUsed, 'lite', `turn ${i} tier`);
      served.push(r.modelUsed!);
    }
    // Same skip-draw contract on the lite lead: without it the pre-draw and the
    // cascade draw paired up and lite-2 served every turn (lite-1 never did).
    assert.deepEqual(served, ['lite-1', 'lite-2', 'lite-1', 'lite-2']);
  });
});

/**
 * `routing.mode` is SERVER policy, not a client contract (ADR-0001 §1): the
 * pin rides `modeTier` (reasonCode `mode`), never `routerOptions.forceTier`,
 * so the `!forceTier` guards (route-entry table, cascade, cross-tier
 * escalation) stay open to it. These pin the two behaviour differences that
 * buys: cost (lite) keeps a quality floor by escalating a failing JSON
 * contract; quality (pro) never takes a downgrading lite lead.
 */
describe('routing.mode pin — server policy through the real orchestrator', () => {
  it('cost mode pins lite but still escalates a failing JSON contract', async () => {
    const { orchestrator } = makeOrchestrator(undefined, 'cost');
    const r = await runAuto(orchestrator, 'cost mode escalation probe', {
      sessionId: 'mode-cost-escalate',
      json: true,
      malformed: true,
    });
    assert.equal(r.tierUsed, 'plus', 'the lite lead failed its assertion and escalated');
  });

  it('cost mode serves the lite lead when the JSON contract passes', async () => {
    const { orchestrator } = makeOrchestrator(undefined, 'cost');
    const r = await runAuto(orchestrator, 'cost mode pass probe', {
      sessionId: 'mode-cost-pass',
      json: true,
    });
    assert.equal(r.tierUsed, 'lite');
    const trace = orchestrator.getTraceTracker().getRecentTraces().data[0];
    const params = trace.routing.reasonParams as Record<string, unknown> | undefined;
    assert.equal(trace.routing.reasonCode, 'mode');
    assert.equal(params?.mode, 'cost');
    assert.equal(params?.tier, 'lite');
  });

  it('quality mode pins pro and never takes a lite lead', async () => {
    const { orchestrator } = makeOrchestrator(undefined, 'quality');
    const r = await runAuto(orchestrator, 'quality mode probe', {
      sessionId: 'mode-quality',
      json: true,
      malformed: true,
    });
    assert.equal(r.tierUsed, 'pro', 'a lite lead would downgrade the quality pin');
  });

  it('cost escalation is clamped to plus even when fallback.escalateTier is pro', async () => {
    const { orchestrator } = makeOrchestrator(undefined, 'cost', { escalateTier: 'pro' });
    const r = await runAuto(orchestrator, 'cost mode ceiling probe', {
      sessionId: 'mode-cost-ceiling',
      json: true,
      malformed: true,
    });
    assert.equal(r.tierUsed, 'plus', 'a cost pin must never spend pro money on escalation');
  });

  it("costEscalation: 'never' hard-pins lite and refuses the failing-contract escalation", async () => {
    const { orchestrator } = makeOrchestrator(undefined, 'cost', { costEscalation: 'never' });
    const r = await runAuto(orchestrator, 'cost mode never probe', {
      sessionId: 'mode-cost-never',
      json: true,
      malformed: true,
    });
    assert.equal(r.tierUsed, 'lite', 'the hard pin keeps the lite answer even when the contract fails');
  });
});
