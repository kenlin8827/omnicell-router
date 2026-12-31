import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ModelRegistration, RouterConfig } from '../../src/config/types.js';
import type { CanonicalRequest, CanonicalResponse } from '../../src/ir/types.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { UpstreamError } from '../../src/resilience/index.js';
import { processIR, responseIR } from '../helpers/ir.js';

const pricing = { input: 1, cacheRead: 0.1, output: 2 };

function plusModel(id: string, provider: string, priority: number, isDefaultInTier = false): ModelRegistration {
  return {
    id,
    provider,
    upstreamModel: id,
    tier: 'plus',
    priority,
    ...(isDefaultInTier ? { isDefaultInTier: true } : {}),
    pricing,
  };
}

const userRequest = (extra: Record<string, unknown> = {}) => ({
  model: 'plus',
  messages: [{ role: 'user', content: 'ping' }],
  ...extra,
});

/** Mock-mode registry: `__simulate_*` controls drive per-model 503/402 failures. */
function makeMock(overrides: Partial<RouterConfig> = {}) {
  const config: RouterConfig = {
    port: 3000,
    host: '127.0.0.1',
    baselineModel: 'plus-1',
    session: { enabled: true, strategy: 'monotonic', ttlSeconds: 3600, maxSessions: 100 },
    fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
    circuitBreaker: { enabled: true, failureThreshold: 5 },
    retry: {
      enabled: true,
      // maxAttempts omitted on purpose: the orchestrator falls back to the shipped default (2).
      inplace: { enabled: true, backoffMs: 1, jitterMs: 0 },
      failover: { enabled: true, windowMs: 30_000, tierCrossPolicy: 'same_tier_only' },
    },
    models: [
      plusModel('plus-1', 'mock', 1, true),
      plusModel('plus-2', 'mock', 2),
      plusModel('plus-3', 'mock', 3),
    ],
    ...overrides,
  };
  const registry = new ProviderRegistry(config, true);
  const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
  return { config, registry, orchestrator };
}

/** Real-provider harness whose per-model behavior is scripted by the test. */
function setupCustom(overrides: Partial<RouterConfig> = {}) {
  const calls: Record<string, number> = {};
  const behavior = new Map<string, (call: number) => Promise<CanonicalResponse> | CanonicalResponse>();
  const config: RouterConfig = {
    port: 3000,
    host: '127.0.0.1',
    baselineModel: 'p1',
    session: { enabled: true, strategy: 'monotonic', ttlSeconds: 3600, maxSessions: 100 },
    fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
    circuitBreaker: { enabled: true, failureThreshold: 5 },
    retry: {
      enabled: true,
      inplace: { enabled: false, maxAttempts: 0, backoffMs: 1, jitterMs: 0 },
      failover: { enabled: true, windowMs: 30_000, tierCrossPolicy: 'same_tier_only' },
    },
    models: [
      plusModel('p1', 'p', 1, true),
      plusModel('p2', 'p', 2),
      plusModel('p3', 'p', 3),
      plusModel('p4', 'p', 4),
    ],
    ...overrides,
  };
  const provider = {
    name: 'p',
    async createCompletion(_req: CanonicalRequest, model: ModelRegistration) {
      const call = (calls[model.id] = (calls[model.id] ?? 0) + 1);
      const handler = behavior.get(model.id);
      if (handler) return handler(call);
      return responseIR(`served-by:${model.id}`, { model: model.upstreamModel });
    },
  };
  const registry = new ProviderRegistry(config, false);
  registry.registerProvider('p', provider as never);
  const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
  return { config, calls, behavior, orchestrator };
}

const failWith =
  (modelId: string, status: number, message: string, onThrow?: () => void) =>
  async (): Promise<CanonicalResponse> => {
    onThrow?.();
    throw new UpstreamError({ message, status, provider: 'p', modelId });
  };

describe('window-bounded failover walk (ADR-0004 §2)', () => {
  it('walks past the retired two-attempt cap to a fourth candidate inside the window', async () => {
    const { orchestrator, behavior } = setupCustom();
    behavior.set('p1', failWith('p1', 402, 'quota exhausted'));
    behavior.set('p2', failWith('p2', 402, 'quota exhausted'));
    behavior.set('p3', failWith('p3', 402, 'quota exhausted'));

    const result = await processIR(orchestrator, userRequest());

    assert.equal(result.modelUsed, 'p4');
    assert.equal(result.failoverOccurred, true);
    assert.equal(result.failoverAttempts, 4);
    assert.deepEqual(result.failoverPath, ['p1', 'p2', 'p3', 'p4']);
    assert.equal(result.inplaceRetries, 0);
  });

  it('stops starting a new candidate once the failover window has elapsed', async () => {
    const { orchestrator, behavior, calls } = setupCustom({
      retry: {
        enabled: true,
        inplace: { enabled: false, maxAttempts: 0, backoffMs: 1, jitterMs: 0 },
        failover: { enabled: true, windowMs: 10, tierCrossPolicy: 'same_tier_only' },
      },
    });
    // Deterministic clock: shift Date.now() past the 10 ms window inside the
    // first candidate's failure instead of sleeping on the wall clock.
    const realNow = Date.now;
    let shift = 0;
    Date.now = () => realNow() + shift;
    try {
      behavior.set('p1', failWith('p1', 402, 'quota exhausted', () => { shift = 1_000; }));

      await assert.rejects(
        () => processIR(orchestrator, userRequest()),
        (err: Error) => {
          assert.match(err.message, /Route exhausted after 1 candidate\(s\) on tier 'plus' \(p1\)/);
          return true;
        }
      );
    } finally {
      Date.now = realNow;
    }
    assert.equal(calls.p1, 1);
    assert.equal(calls.p2 ?? 0, 0);
  });

  it('tries the pinned model first on a later turn and retries a 503 twice by default', async () => {
    const { orchestrator } = makeMock();
    const sid = 'failover-window-pin-retry';

    const turn1 = await processIR(
      orchestrator,
      userRequest({ router_options: { session_id: sid } })
    );
    assert.equal(turn1.modelUsed, 'plus-1');
    assert.equal(orchestrator.getSessionManager().getSession(sid)?.pinnedModel, 'plus-1');

    const turn2 = await processIR(
      orchestrator,
      userRequest({
        router_options: { session_id: sid },
        __simulate_error_model__: 'plus-1',
        __simulate_status__: 503,
        __simulate_fail_times__: 2,
      })
    );

    assert.equal(turn2.modelUsed, 'plus-1');
    assert.equal(turn2.inplaceRetries, 2);
    assert.equal(turn2.failoverAttempts, 1);
    assert.deepEqual(turn2.failoverPath, ['plus-1']);
    assert.equal(turn2.failoverOccurred, false);
  });

  it('falls through to the same window-bounded chain after the pinned model exhausts its retries', async () => {
    const { orchestrator } = makeMock();
    const sid = 'failover-window-pin-fallthrough';

    const turn1 = await processIR(
      orchestrator,
      userRequest({ router_options: { session_id: sid } })
    );
    assert.equal(turn1.modelUsed, 'plus-1');

    const turn2 = await processIR(
      orchestrator,
      userRequest({
        router_options: { session_id: sid },
        __simulate_error_model__: 'plus-1',
        __simulate_status__: 503,
        __simulate_fail_times__: 3,
      })
    );

    assert.equal(turn2.modelUsed, 'plus-2');
    assert.equal(turn2.inplaceRetries, 2);
    assert.equal(turn2.failoverAttempts, 2);
    assert.deepEqual(turn2.failoverPath, ['plus-1', 'plus-2']);
    assert.equal(turn2.failoverOccurred, true);
  });

  it('skips a breaker-open candidate and serves the next healthy one', async () => {
    const { orchestrator, registry } = makeMock();
    registry
      .getCircuitBreakerManager()
      .trip('plus-2', { reason: 'pre-tripped for skip test', cooldownMs: 3_600_000 });

    const result = await processIR(
      orchestrator,
      userRequest({
        __simulate_error_model__: 'plus-1',
        __simulate_status__: 402,
        __simulate_message__: 'quota exhausted',
      })
    );

    assert.equal(result.modelUsed, 'plus-3');
    assert.equal(result.failoverAttempts, 2);
    assert.deepEqual(result.failoverPath, ['plus-1', 'plus-3']);
  });

  it('keeps an explicit named model a one-model chain', async () => {
    const { orchestrator, behavior, calls } = setupCustom();
    behavior.set('p1', failWith('p1', 402, 'quota exhausted'));

    await assert.rejects(
      () => processIR(orchestrator, userRequest({ model: 'p1' })),
      /Explicit model 'p1' did not serve the request/
    );
    assert.equal(calls.p1, 1);
    assert.equal(calls.p2 ?? 0, 0);
  });

  it('limits a request to one candidate when failover is disabled', async () => {
    const { orchestrator, behavior, calls } = setupCustom({
      retry: {
        enabled: true,
        inplace: { enabled: false, maxAttempts: 0, backoffMs: 1, jitterMs: 0 },
        failover: { enabled: false, windowMs: 30_000, tierCrossPolicy: 'same_tier_only' },
      },
    });
    behavior.set('p1', failWith('p1', 402, 'quota exhausted'));

    await assert.rejects(
      () => processIR(orchestrator, userRequest()),
      /Route exhausted after 1 candidate\(s\) on tier 'plus' \(p1\)/
    );
    assert.equal(calls.p1, 1);
    assert.equal(calls.p2 ?? 0, 0);
  });

  it('does not give the cascade escalation a fresh exempt dial after the lite lead spent the shared window', async () => {
    const { orchestrator, behavior, calls } = setupCustom({
      fallback: { enabled: true, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
      retry: {
        enabled: true,
        inplace: { enabled: false, maxAttempts: 0, backoffMs: 1, jitterMs: 0 },
        failover: { enabled: true, windowMs: 10, tierCrossPolicy: 'same_tier_only' },
      },
      models: [
        { ...plusModel('lite-1', 'p', 1, true), tier: 'lite' },
        plusModel('plus-1', 'p', 1, true),
      ],
    });
    const realNow = Date.now;
    let shift = 0;
    Date.now = () => realNow() + shift;
    try {
      behavior.set('lite-1', failWith('lite-1', 402, 'quota exhausted', () => { shift = 1_000; }));

      await assert.rejects(
        () =>
          processIR(orchestrator, {
            model: 'auto',
            messages: [{ role: 'user', content: 'json please' }],
            response_format: { type: 'json_object' },
          }),
        (err: Error) => {
          assert.match(err.message, /No model on tier 'lite' could serve this request \(tried: lite-1\)/);
          return true;
        }
      );
    } finally {
      Date.now = realNow;
    }
    assert.equal(calls['lite-1'], 1);
    assert.equal(calls['plus-1'] ?? 0, 0);
  });
});
