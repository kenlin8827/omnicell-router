import { describe, expect, it } from 'bun:test';
import { loadConfig } from '../../src/config/index.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { credentialSpreadIndex } from '../../src/pipeline/credential-selection.js';
import { keyHashPrefix } from '../../src/opencode/credentials/index.js';
import type { CallCredential } from '../../src/providers/base.js';
import type { ChatCompletionRequest, ChatCompletionResponse } from '../../src/types/openai.js';
import type { ModelRegistration, RouterConfig } from '../../src/config/types.js';
import { processIR, responseIR } from '../helpers/ir.js';

/**
 * Session affinity through the REAL orchestrator pipeline
 * (no net: stub providers record the credential each call was served with; the
 * model-credential state is driven through the public breaker API, not injected errors).
 * Harness mirrors registry-credential-selection.test.ts (stub LLMProvider +
 * registered chains) crossed with pipeline.test.ts (process() end to end).
 */

const cred = (key: string, label: string): CallCredential => ({
  key,
  keyHashPrefix: keyHashPrefix(key),
  label,
});
const chainP1 = [cred('sk-aff-p1-a', 'p1-a'), cred('sk-aff-p1-b', 'p1-b')];
const chainP2 = [cred('sk-aff-p2-a', 'p2-a'), cred('sk-aff-p2-b', 'p2-b')];

const m1: ModelRegistration = {
  id: 'p1/alpha',
  provider: 'p1',
  upstreamModel: 'alpha',
  tier: 'plus',
  isDefaultInTier: true,
  pricing: { input: 1, output: 2, cacheRead: 0.1 },
};
const m2: ModelRegistration = {
  id: 'p2/beta',
  provider: 'p2',
  upstreamModel: 'beta',
  tier: 'plus',
  pricing: { input: 1.2, output: 2.4, cacheRead: 0.1 },
};

/** Stub provider recording every credential it was handed. */
function makeStub(name: string) {
  const seen: (CallCredential | undefined)[] = [];
  const provider = {
    name,
    async createCompletion(
      _req: unknown,
      model: ModelRegistration,
      _ctx: unknown,
      credential?: CallCredential
    ) {
      seen.push(credential);
      return responseIR('ok', { id: `ok-${name}`, model: model.upstreamModel });
    },
  };
  return { provider: provider as unknown as import('../../src/providers/base.js').LLMProvider, seen };
}

function makeFixture(
  combos?: { id: string; models: string[] }[],
  mode: 'both' | 'm1only' = 'both',
  strategy: 'monotonic' | 'stateless' = 'monotonic'
) {
  const base = loadConfig();
  const config = {
    ...base,
    models: [],
    tiers: base.tiers ?? {},
    combos,
    session: { enabled: true, strategy, ttlSeconds: 3600, maxSessions: 100 },
    circuitBreaker: {
      ...base.circuitBreaker,
      enabled: true,
      failureThreshold: 1000, // manual trips drive state here; auto trips must not fire
      initialCooldownMs: 600000,
      credentialAffinity: { cacheTtlMs: 300000 },
    },
  } as unknown as RouterConfig;
  const registry = new ProviderRegistry(config, false);
  registry.setAutoRefreshMembers(false);
  const stub1 = makeStub('p1');
  const stub2 = makeStub('p2');
  registry.registerProvider('p1', stub1.provider, chainP1);
  if (mode === 'both') registry.registerProvider('p2', stub2.provider, chainP2);
  registry.registerModel(m1, true);
  if (mode === 'both') registry.registerModel(m2);
  const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
  return { registry, orchestrator, stub1, stub2 };
}

const sessCtx = (sessionId: string) => ({ headers: { 'x-session-id': sessionId } });
const turn = (content: string, model = 'p1/alpha'): ChatCompletionRequest => ({
  model,
  messages: [{ role: 'user', content }],
});

describe('affinity bind + persistence across turns', () => {
  it('turn 1 spreads deterministically and persists the bind; turn 2 keeps it', async () => {
    const { orchestrator, stub1 } = makeFixture();
    const sessionId = 'sess-aff-keep';

    const r1 = await processIR(orchestrator, turn('first hello', 'p1/alpha'), sessCtx(sessionId));
    const expected = chainP1[credentialSpreadIndex(sessionId, 2)].keyHashPrefix;
    expect(stub1.seen[0]?.keyHashPrefix).toBe(expected); // selection actually served
    expect(r1.servedCredentialPrefix).toBe(expected); // observability mirrors it (additive)
    expect(r1.breakerState).toBe('CLOSED'); // legacy field shape kept
    const session = orchestrator.getSessionManager().getSession(sessionId)!;
    expect(session.boundKeyHashPrefix).toBe(expected);
    expect(typeof session.boundAt).toBe('number');

    // Turn 2: explicit head "changes" (nothing tripped) — no rebalancing allowed.
    const r2 = await processIR(orchestrator, turn('second hello', 'p1/alpha'), sessCtx(sessionId));
    expect(stub1.seen[1]?.keyHashPrefix).toBe(expected);
    expect(session.boundKeyHashPrefix).toBe(expected);
    expect(r2.servedCredentialPrefix).toBe(expected);
  });

  it('forced failover: OPEN bound model-credential breaker moves to the other credential and the rebind persists', async () => {
    const { orchestrator, registry, stub1 } = makeFixture();
    const sessionId = 'sess-aff-fail';
    const cb = registry.getCircuitBreakerManager();

    await processIR(orchestrator, turn('hello', 'p1/alpha'), sessCtx(sessionId));
    const bound = orchestrator.getSessionManager().getSession(sessionId)!.boundKeyHashPrefix!;
    const other = chainP1.find((c) => c.keyHashPrefix !== bound)!;

    cb.tripModelCredential(m1.id, bound, { cooldownMs: 600000 }, 'p1');
    const r2 = await processIR(orchestrator, turn('hello again', 'p1/alpha'), sessCtx(sessionId));
    expect(r2.modelUsed).toBe(m1.id); // SAME model — only the credential moved
    expect(stub1.seen[1]?.keyHashPrefix).toBe(other.keyHashPrefix);
    expect(orchestrator.getSessionManager().getSession(sessionId)!.boundKeyHashPrefix).toBe(other.keyHashPrefix);
    expect(r2.servedCredentialPrefix).toBe(other.keyHashPrefix);

    // Old credential recovers: NO switch-back (the prefix lives where traffic went).
    cb.resetScoped(m1.id, bound);
    const r3 = await processIR(orchestrator, turn('hello third', 'p1/alpha'), sessCtx(sessionId));
    expect(stub1.seen[2]?.keyHashPrefix).toBe(other.keyHashPrefix);
    expect(orchestrator.getSessionManager().getSession(sessionId)!.boundKeyHashPrefix).toBe(other.keyHashPrefix);
    expect(r3.servedCredentialPrefix).toBe(other.keyHashPrefix);
  });

  it('all-unhealthy last resort runs a real fallback prefix with attribution, binding frozen', async () => {
    const { orchestrator, registry, stub1 } = makeFixture(undefined, 'm1only');
    const sessionId = 'sess-aff-nospec';
    await processIR(orchestrator, turn('hello', 'p1/alpha'), sessCtx(sessionId));
    const bound = orchestrator.getSessionManager().getSession(sessionId)!.boundKeyHashPrefix!;

    // Trip BOTH p1 credentials: selection says all-unhealthy (no bind decided).
    // m1 is the pool's only candidate -> the structured last-candidate bypass
    // runs the first non-disabled/non-suspect chain credential; the binding must
    // not move without a verified alternative.
    const cb = registry.getCircuitBreakerManager();
    for (const c of chainP1) cb.tripModelCredential(m1.id, c.keyHashPrefix, { cooldownMs: 600000 }, 'p1');
    const r2 = await processIR(orchestrator, turn('hello again', 'p1/alpha'), sessCtx(sessionId));
    expect(r2.modelUsed).toBe(m1.id); // served via the last-candidate force
    expect(stub1.seen[1]).toBe(chainP1[0]); // real fallback prefix, never undefined
    expect(r2.servedCredentialPrefix).toBe(chainP1[0]!.keyHashPrefix);
    expect(orchestrator.getSessionManager().getSession(sessionId)!.boundKeyHashPrefix).toBe(bound);
  });

  it('stateless requests select a real chain prefix with no session binding', async () => {
    const { orchestrator, stub1 } = makeFixture(undefined, 'm1only', 'stateless');
    const r = await processIR(orchestrator, turn('hello', 'p1/alpha'), sessCtx('sess-stateless'));
    expect(stub1.seen[0]).toBeDefined();
    expect(chainP1.some((c) => c.keyHashPrefix === stub1.seen[0]!.keyHashPrefix)).toBe(true);
    expect(r.servedCredentialPrefix).toBe(stub1.seen[0]!.keyHashPrefix);
    const s = orchestrator.getSessionManager().getSession('sess-stateless');
    expect(s?.boundKeyHashPrefix).toBeUndefined();
  });

  it('all-disabled and all-suspect chains never bypass the gate on the last candidate', async () => {
    const disabled = makeFixture(undefined, 'm1only');
    const disableStore = disabled.registry.getCircuitBreakerManager().getCredentialStateStore();
    try {
      for (const c of chainP1) disableStore.disable('p1', c.keyHashPrefix, 'test disabled');
      await expect(
        processIR(disabled.orchestrator, turn('hello', 'p1/alpha'), sessCtx('sess-disabled'))
      ).rejects.toThrow(/disabled/i);
      expect(disabled.stub1.seen).toHaveLength(0);
    } finally {
      for (const c of chainP1) disableStore.enable('p1', c.keyHashPrefix);
    }

    const suspect = makeFixture(undefined, 'm1only');
    const suspectStore = suspect.registry.getCircuitBreakerManager().getCredentialStateStore();
    try {
      for (const c of chainP1) suspectStore.mark('p1', c.keyHashPrefix, 'test suspect');
      await expect(
        processIR(suspect.orchestrator, turn('hello', 'p1/alpha'), sessCtx('sess-suspect'))
      ).rejects.toThrow(/disabled or suspect/i);
      expect(suspect.stub1.seen).toHaveLength(0);
    } finally {
      for (const c of chainP1) suspectStore.clear('p1', c.keyHashPrefix);
    }
  });
});

describe('self-healing: credential rebind rides the model repin', () => {
  it('model down repins the model and re-spreads onto the new provider chain', async () => {
    const { orchestrator, registry, stub1, stub2 } = makeFixture();
    const sessionId = 'sess-aff-heal';

    const r1 = await processIR(orchestrator, turn('hello', 'p1/alpha'), sessCtx(sessionId));
    expect(r1.modelUsed).toBe(m1.id);
    const boundP1 = orchestrator.getSessionManager().getSession(sessionId)!.boundKeyHashPrefix!;
    expect(chainP1.some((c) => c.keyHashPrefix === boundP1)).toBe(true);

    // m1 fully out (every tuple of the model): aggregate unavailable ->
    // self-healing repins to m2, and the (foreign) binding is stale for p2's
    // chain -> forced re-spread.
    for (const c of chainP1) {
      registry.getCircuitBreakerManager().tripModelCredential(m1.id, c.keyHashPrefix, { reason: 'test outage' }, 'p1');
    }
    // auto mode so the session pin (ratchet) drives the preference:
    const r2 = await processIR(orchestrator, turn('hello again', 'plus'), sessCtx(sessionId));
    expect(r2.modelUsed).toBe(m2.id);
    const session = orchestrator.getSessionManager().getSession(sessionId)!;
    expect(session.pinnedModel).toBe(m2.id);
    expect(stub2.seen[0]?.keyHashPrefix).toBeDefined(); // selection passed a real credential
    expect(session.boundKeyHashPrefix).toBe(stub2.seen[0]!.keyHashPrefix); // continuity moved to p2
    expect(chainP2.some((c) => c.keyHashPrefix === session.boundKeyHashPrefix)).toBe(true);
    expect(chainP2.some((c) => c.keyHashPrefix === boundP1)).toBe(false); // different credential space
    expect(stub1.seen).toHaveLength(1); // m1 never called after the trip (model gate)
  });

  it('binding survives a same-provider model repin (continuity kept, NOT re-spread)', async () => {
    // m1 and m2 share provider p1's chain: the self-healed repin keeps the bound
    // credential because the prefix exists in the new pin's chain.
    const base = loadConfig();
    const config = {
      ...base,
      models: [],
      tiers: base.tiers ?? {},
      session: { enabled: true, strategy: 'monotonic', ttlSeconds: 3600, maxSessions: 100 },
      circuitBreaker: { ...base.circuitBreaker, enabled: true, failureThreshold: 1000, initialCooldownMs: 600000 },
    } as unknown as RouterConfig;
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    const stub = makeStub('p1');
    registry.registerProvider('p1', stub.provider, chainP1);
    const m2same = { ...m2, id: 'p1/beta', provider: 'p1' } as ModelRegistration;
    registry.registerModel(m1, true);
    registry.registerModel(m2same);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const sessionId = 'sess-aff-heal-same';

    await processIR(orchestrator, turn('hello', 'p1/alpha'), sessCtx(sessionId));
    const bound = orchestrator.getSessionManager().getSession(sessionId)!.boundKeyHashPrefix!;
    for (const c of chainP1) {
      registry.getCircuitBreakerManager().tripModelCredential(m1.id, c.keyHashPrefix, undefined, 'p1');
    }
    const r2 = await processIR(orchestrator, turn('hello again', 'plus'), sessCtx(sessionId));
    expect(r2.modelUsed).toBe(m2same.id);
    expect(orchestrator.getSessionManager().getSession(sessionId)!.boundKeyHashPrefix).toBe(bound); // continuity
    expect(stub.seen[1]?.keyHashPrefix).toBe(bound); // served on the SAME credential
  });
});

describe('explicit-pin and combo paths flow through the same selection', () => {
  it('combo leader serves through the selected credential (no bypass)', async () => {
    const { orchestrator, stub1 } = makeFixture([{ id: 'mycombo', models: ['p1/alpha', 'p2/beta'] }]);
    const sessionId = 'sess-aff-combo';
    const result = await processIR(orchestrator, turn('hello combo', 'mycombo'), sessCtx(sessionId));
    expect(result.modelUsed).toBe(m1.id); // priority strategy: first healthy member leads
    const served = stub1.seen[0];
    expect(served).toBeDefined();
    expect(chainP1.some((c) => c.keyHashPrefix === served!.keyHashPrefix)).toBe(true);
    expect(result.servedCredentialPrefix).toBe(served!.keyHashPrefix);
    // Combo sessions carry no session row (bypass mode never creates one): the
    // deterministic hash is the affinity; nothing to persist. Documented shape.
    expect(orchestrator.getSessionManager().getSession(sessionId)).toBeUndefined();
  });

  it('unknown-prefix selectors cannot reach the registry throw (stale binding recovers)', async () => {
    const { orchestrator, stub1 } = makeFixture();
    const sessionId = 'sess-aff-stale';
    // Turn 1 binds through the spread.
    await processIR(orchestrator, turn('hello', 'p1/alpha'), sessCtx(sessionId));
    const session = orchestrator.getSessionManager().getSession(sessionId)!;
    // Simulate the stale-binding boot state (pool rebuilt without that key):
    session.boundKeyHashPrefix = 'ffffffffffff';
    const r2 = await processIR(orchestrator, turn('hello again', 'p1/alpha'), sessCtx(sessionId));
    expect(r2.servedCredentialPrefix).toBeDefined(); // recovered via forced re-spread
    expect(r2.servedCredentialPrefix).not.toBe('ffffffffffff');
    expect(session.boundKeyHashPrefix).toBe(r2.servedCredentialPrefix);
    expect(stub1.seen[1]?.keyHashPrefix).toBe(r2.servedCredentialPrefix); // and it was actually served
  });
});
