import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RouterConfig } from '../../src/config/types.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { getRouteEntryStore, promptHashOf } from '../../src/router/route-entries.js';
import { createServer } from '../../src/server.js';
import { DEFAULT_MAX_RATE_LIMIT_WAIT_MS, ErrorClassifier, UpstreamError } from '../../src/resilience/index.js';
import { loadConfig } from '../../src/config/index.js';
import { credentialModelSubject, credentialSubject, getRateLimiter, setRateLimiterForTests, RateLimiter } from '../../src/ratelimit/rate-limiter.js';
import { processIR, responseIR } from '../helpers/ir.js';
import { retryAfterHeaders } from '../../src/surfaces/retry-after-headers.js';

/** Restores a monkey-patched rate-limiter singleton (see the 429 shaping test);
 *  a leaked spy would shape every later test in this process. */
let restoreRateLimiterPenalize: (() => void) | null = null;
afterEach(() => {
  restoreRateLimiterPenalize?.();
  restoreRateLimiterPenalize = null;
});

/**
 * Auth mirror of server.ts preHandler key resolution: when the local
 * config.yaml defines apiKeys, inference endpoints require a valid key even
 * though the test config passes none (disk keys win over the test config by
 * design). Reuse the first enabled disk key so the e2e cases run both on
 * machines with a populated config.yaml and in clean CI checkouts.
 */
const authHeaders = (): Record<string, string> => {
  const diskKeys = (loadConfig().apiKeys || []).filter(k => k.enabled !== false && k.key);
  return diskKeys.length > 0 ? { authorization: `Bearer ${diskKeys[0].key}` } : {};
};

describe('Resilience: Cost-Aware In-Place Retry & KV Cache Preservation ', () => {
  const baseConfig: RouterConfig = {
    port: 3000,
    host: '127.0.0.1',
    baselineModel: 'primary-plus',
    fallback: {
      enabled: false,
      maxRetries: 1,
      escalateTier: 'plus',
      injectErrorContext: true,
    },
    circuitBreaker: {
      enabled: true,
      failureThreshold: 2,
    },
    retry: {
      enabled: true,
      inplace: {
        enabled: true,
        maxAttempts: 1,
        backoffMs: 10,
        jitterMs: 5,
      },
      failover: {
        enabled: true,
        tierCrossPolicy: 'allow_escalate',
      },
    },
    models: [
      {
        id: 'primary-plus',
        provider: 'mock',
        upstreamModel: 'primary-plus',
        tier: 'plus',
        priority: 1,
        isDefaultInTier: true,
        pricing: { input: 3.0, cacheRead: 0.3, output: 15.0 },
      },
      {
        id: 'secondary-plus',
        provider: 'mock',
        upstreamModel: 'secondary-plus',
        tier: 'plus',
        priority: 2,
        pricing: { input: 3.0, cacheRead: 0.3, output: 15.0 },
      },
      {
        id: 'mock-lite-1',
        provider: 'mock',
        upstreamModel: 'mock-lite-1',
        tier: 'lite',
        priority: 1,
        isDefaultInTier: true,
        pricing: { input: 0.15, cacheRead: 0.015, output: 0.6 },
      },
      {
        id: 'mock-lite-2',
        provider: 'mock',
        upstreamModel: 'mock-lite-2',
        tier: 'lite',
        priority: 2,
        pricing: { input: 0.15, cacheRead: 0.015, output: 0.6 },
      },
    ],
  };

  it('should succeed via In-Place Retry on transient 503, preserving same model and 100% KV cache', async () => {
    const registry = new ProviderRegistry(baseConfig, true);
    const tracker = new FinOpsTracker();
    const orchestrator = new PipelineOrchestrator(baseConfig, registry, tracker);

    // Primary plus fails once with 503, then succeeds on in-place retry
    const req: any = {
      model: 'plus',
      messages: [{ role: 'user', content: 'Explain distributed consensus algorithms' }],
      __simulate_error_model__: 'primary-plus',
      __simulate_status__: 503,
      __simulate_message__: 'Temporary upstream 503 gateway blip',
      __simulate_fail_times__: 1,
    };

    const result = await processIR(orchestrator, req);

    // Verified: Request succeeded on primary-plus!
    assert.ok(result.response);
    assert.equal(result.modelUsed, 'primary-plus');
    assert.equal(result.failoverOccurred, false);
    assert.equal(result.failoverAttempts, 1);
    assert.equal(result.inplaceRetries, 1);

    // Circuit breaker must still be CLOSED because the in-place retry recovered.
    // CLOSED alone would also pass under the OLD per-attempt accounting (a
    // single 503 never reaches baseConfig's threshold) — the load-bearing
    // assertion is the LADDER: per logical-request accounting must have
    // recorded ZERO failures for a request that eventually succeeded.
    const breaker = registry.getCircuitBreakerManager().getModelCredentialBreaker('primary-plus', '');
    assert.equal(breaker?.getState(), 'CLOSED');
    assert.equal(breaker?.getSnapshot().consecutiveFailures, 0);
    assert.equal(breaker?.getSnapshot().totalFailures, 0);
  });

  it('should skip in-place retry and immediately failover to backup model when inplace.enabled is false', async () => {
    const noInplaceConfig: RouterConfig = {
      ...baseConfig,
      retry: {
        ...baseConfig.retry,
        inplace: {
          enabled: false,
          maxAttempts: 0,
        },
      },
    };

    const registry = new ProviderRegistry(noInplaceConfig, true);
    const tracker = new FinOpsTracker();
    const orchestrator = new PipelineOrchestrator(noInplaceConfig, registry, tracker);

    const req: any = {
      model: 'plus',
      messages: [{ role: 'user', content: 'Explain Paxos' }],
      __simulate_error_model__: 'primary-plus',
      __simulate_status__: 503,
      __simulate_fail_times__: 1,
    };

    const result = await processIR(orchestrator, req);

    // Because inplace is disabled, it immediately fails over to secondary-plus
    assert.equal(result.modelUsed, 'secondary-plus');
    assert.equal(result.failoverOccurred, true);
    assert.equal(result.failoverAttempts, 2);
    assert.equal(result.inplaceRetries, 0);
  });

  it('should immediately bypass in-place retry on 402 Quota Exhausted and failover with 0 wasted retries', async () => {
    const registry = new ProviderRegistry(baseConfig, true);
    const tracker = new FinOpsTracker();
    const orchestrator = new PipelineOrchestrator(baseConfig, registry, tracker);

    const req: any = {
      model: 'plus',
      messages: [{ role: 'user', content: 'Explain Raft' }],
      __simulate_error_model__: 'primary-plus',
      __simulate_status__: 402,
      __simulate_message__: 'insufficient_quota: credential balance is 0',
    };

    const result = await processIR(orchestrator, req);

    // Verified: Bypassed in-place retry, switched immediately to backup
    assert.equal(result.modelUsed, 'secondary-plus');
    assert.equal(result.failoverOccurred, true);
    assert.equal(result.failoverAttempts, 2);
    assert.equal(result.inplaceRetries, 0);

    // Primary breaker must be hard-tripped into OPEN
    const breaker = registry.getCircuitBreakerManager().getModelCredentialBreaker('primary-plus', '');
    assert.equal(breaker?.getState(), 'OPEN');
    assert.equal(breaker?.getSnapshot().category, 'QUOTA_EXHAUSTED');
  });

  it('should abort immediately on non-retriable 400 client error without retries or failover', async () => {
    const registry = new ProviderRegistry(baseConfig, true);
    const tracker = new FinOpsTracker();
    const orchestrator = new PipelineOrchestrator(baseConfig, registry, tracker);

    const req: any = {
      model: 'plus',
      messages: [{ role: 'user', content: 'Super massive prompt' }],
      __simulate_error_model__: 'primary-plus',
      __simulate_status__: 400,
      __simulate_message__: 'context_length_exceeded: prompt exceeds max 128k',
    };

    await assert.rejects(async () => {
      await processIR(orchestrator, req);
    }, (err: any) => {
      assert.ok(err.message.includes('context_length_exceeded') || err.message.includes('400'));
      return true;
    });

    // Primary breaker must NOT be tripped on client input error
    const breaker = registry.getCircuitBreakerManager().getModelCredentialBreaker('primary-plus', '');
    assert.equal(breaker?.getState(), 'CLOSED');
  });

  describe('Explicit-model failover contract (ADR-0014 amendment)', () => {
    const failReq = (model: string, extra: Record<string, unknown> = {}) => ({
      model,
      messages: [{ role: 'user', content: 'ping' }],
      __simulate_error_model__: 'mock-lite-1',
      __simulate_status__: 503,
      __simulate_message__: 'upstream 503',
      __simulate_fail_times__: 99,
      ...extra,
    });

    it('a named model is NEVER substituted: exhaustion fails loud naming the model', async () => {
      const registry = new ProviderRegistry(baseConfig, true);
      const orchestrator = new PipelineOrchestrator(baseConfig, registry, new FinOpsTracker());
      await assert.rejects(
        () => processIR(orchestrator, failReq('mock-lite-1') as any),
        /Explicit model 'mock-lite-1' did not serve the request/
      );
    });

    it('router_options.failover: true restores tier-pool substitution for that request only', async () => {
      const registry = new ProviderRegistry(baseConfig, true);
      const orchestrator = new PipelineOrchestrator(baseConfig, registry, new FinOpsTracker());
      const result = await processIR(orchestrator, failReq('mock-lite-1', {
        router_options: { failover: true },
      }) as any);
      assert.equal(result.modelUsed, 'mock-lite-2');
      assert.equal(result.failoverOccurred, true);
    });

    it('forced tier keeps its in-tier failover without any opt-in', async () => {
      const registry = new ProviderRegistry(baseConfig, true);
      const orchestrator = new PipelineOrchestrator(baseConfig, registry, new FinOpsTracker());
      const result = await processIR(orchestrator, failReq('lite') as any);
      assert.equal(result.modelUsed, 'mock-lite-2');
      assert.equal(result.failoverOccurred, true);
    });
  });

  describe('in-place ladder: budget gate and exact retry count (ADR-0004 §2)', () => {
    const withInplace = (inplace: Record<string, unknown>): RouterConfig => ({
      ...baseConfig,
      retry: {
        ...baseConfig.retry,
        inplace: { ...baseConfig.retry!.inplace, ...inplace },
      },
    });

    it('a failure that already spent the in-place budget fails over instead of re-dialing', async () => {
      // budgetMs: 0 = the candidate's first dial already exhausted the clock.
      // A guess that expensive is not worth repeating while another model can answer.
      const cfg = withInplace({ budgetMs: 0 });
      const registry = new ProviderRegistry(cfg, true);
      const orchestrator = new PipelineOrchestrator(cfg, registry, new FinOpsTracker());

      const result = await processIR(orchestrator, {
        model: 'plus',
        messages: [{ role: 'user', content: 'ping' }],
        __simulate_error_model__: 'primary-plus',
        __simulate_status__: 503,
        __simulate_fail_times__: 1,
      } as any);

      assert.equal(result.modelUsed, 'secondary-plus');
      assert.equal(result.failoverOccurred, true);
      assert.equal(result.failoverAttempts, 2);
      assert.equal(result.inplaceRetries, 0);
    });

    it('a cheap failure with an alternative behind it still spends exactly maxAttempts in place', async () => {
      // Default budget, maxAttempts 1: two dials on primary-plus (0 + 1 retry),
      // then the alternative — the configured count is the exact count whether
      // or not another candidate is reachable.
      const registry = new ProviderRegistry(baseConfig, true);
      const orchestrator = new PipelineOrchestrator(baseConfig, registry, new FinOpsTracker());

      const result = await processIR(orchestrator, {
        model: 'plus',
        messages: [{ role: 'user', content: 'ping' }],
        __simulate_error_model__: 'primary-plus',
        __simulate_status__: 503,
        __simulate_fail_times__: 2,
      } as any);

      assert.equal(result.modelUsed, 'secondary-plus');
      assert.equal(result.failoverAttempts, 2);
      assert.equal(result.inplaceRetries, 1);
    });

    it('a pinned model honours the exact configured retry count (no last-hope widening)', async () => {
      // Nothing to fail over to: the ladder is the operator's configured count,
      // not a widened last-hope floor. maxAttempts 3 survives three 503s.
      const cfg = withInplace({ maxAttempts: 3, backoffMs: 1, jitterMs: 1 });
      const registry = new ProviderRegistry(cfg, true);
      const orchestrator = new PipelineOrchestrator(cfg, registry, new FinOpsTracker());

      const result = await processIR(orchestrator, {
        model: 'mock-lite-1',
        messages: [{ role: 'user', content: 'ping' }],
        __simulate_error_model__: 'mock-lite-1',
        __simulate_status__: 503,
        __simulate_fail_times__: 3,
      } as any);

      assert.equal(result.modelUsed, 'mock-lite-1');
      assert.equal(result.failoverOccurred, false);
      assert.equal(result.inplaceRetries, 3);
    });

    it('an operator who turned in-place retry OFF keeps a one-dial pin', async () => {
      // `inplace.enabled: false` sets maxInplaceAttempts 0, so the pin stays a
      // single dial. fail_times 2 is the discriminator: any ladder would answer
      // on a later dial, the single-dial pin must refuse.
      const cfg = withInplace({ enabled: false });
      const registry = new ProviderRegistry(cfg, true);
      const orchestrator = new PipelineOrchestrator(cfg, registry, new FinOpsTracker());

      await assert.rejects(
        () =>
          processIR(orchestrator, {
            model: 'mock-lite-1',
            messages: [{ role: 'user', content: 'ping' }],
            __simulate_error_model__: 'mock-lite-1',
            __simulate_status__: 503,
            __simulate_fail_times__: 2,
          } as any),
        /Explicit model 'mock-lite-1' did not serve the request/
      );
    });

    it('the in-place ladder is still bounded by the budget', async () => {
      // backoffMs 100 > budgetMs 60: even the first retry sleep overshoots,
      // so the ladder refuses to start and the pin answers 503 immediately.
      const cfg = withInplace({ budgetMs: 60, backoffMs: 100, jitterMs: 5 });
      const registry = new ProviderRegistry(cfg, true);
      const orchestrator = new PipelineOrchestrator(cfg, registry, new FinOpsTracker());

      await assert.rejects(
        () =>
          processIR(orchestrator, {
            model: 'mock-lite-1',
            messages: [{ role: 'user', content: 'ping' }],
            __simulate_error_model__: 'mock-lite-1',
            __simulate_status__: 503,
            __simulate_fail_times__: 99,
          } as any),
        /Explicit model 'mock-lite-1' did not serve the request/
      );
    });

    it('a chain that already spent the request budget stops instead of starting another candidate', async () => {
      // totalBudgetMs 0 = the first dial spent the whole chain budget. Without a
      // deadline each candidate keeps its own full provider timeout, so a chain
      // of N models multiplied into an unbounded wait: primary-plus' 503 would
      // be followed by a SECOND 30-minute attempt on secondary-plus. The 503 is
      // the answer the client gets; the alternative is never dialed.
      const cfg: RouterConfig = {
        ...baseConfig,
        retry: { ...baseConfig.retry, totalBudgetMs: 0 },
      };
      const registry = new ProviderRegistry(cfg, true);
      const orchestrator = new PipelineOrchestrator(cfg, registry, new FinOpsTracker());

      await assert.rejects(
        () =>
          processIR(orchestrator, {
            model: 'plus',
            messages: [{ role: 'user', content: 'ping' }],
            __simulate_error_model__: 'primary-plus',
            __simulate_status__: 503,
            __simulate_fail_times__: 99,
          } as any),
        (err: any) => {
          assert.ok(err.message.includes('503'), `expected the 503 verdict, got: ${err.message}`);
          return true;
        }
      );
    });

    it('a bare 429 (no stated wait) on a pinned model spends the configured ladder', async () => {
      // With nothing to fail over to, a 429 carrying no Retry-After used to be
      // thrown straight back — the client's own retry arrives a few ms later as
      // a fresh request, which is a worse guess than ours. maxAttempts 2 is the
      // exact count; fail_times 2 answers on the third dial.
      const cfg = withInplace({ maxAttempts: 2 });
      const registry = new ProviderRegistry(cfg, true);
      const orchestrator = new PipelineOrchestrator(cfg, registry, new FinOpsTracker());

      const result = await processIR(orchestrator, {
        model: 'mock-lite-1',
        messages: [{ role: 'user', content: 'ping' }],
        __simulate_error_model__: 'mock-lite-1',
        __simulate_status__: 429,
        __simulate_fail_times__: 2,
      } as any);

      assert.equal(result.modelUsed, 'mock-lite-1');
      assert.equal(result.inplaceRetries, 2);
    });

    it('a bare 429 with an alternative behind it still fails over without guessing in place', async () => {
      // The guess is a last-hope privilege only: when another model can answer,
      // a throttle verdict is information, not jitter to hide.
      const registry = new ProviderRegistry(baseConfig, true);
      const orchestrator = new PipelineOrchestrator(baseConfig, registry, new FinOpsTracker());

      const result = await processIR(orchestrator, {
        model: 'plus',
        messages: [{ role: 'user', content: 'ping' }],
        __simulate_error_model__: 'primary-plus',
        __simulate_status__: 429,
        __simulate_fail_times__: 99,
      } as any);

      assert.equal(result.modelUsed, 'secondary-plus');
      assert.equal(result.inplaceRetries, 0);
    });
  });
});

describe('Resilience: Hierarchical Failover & Tier Crossing Policies ', () => {
  const crossTierConfig: RouterConfig = {
    port: 3000,
    host: '127.0.0.1',
    baselineModel: 'plus-1',
    fallback: {
      enabled: false,
      maxRetries: 1,
      escalateTier: 'plus',
      injectErrorContext: false,
    },
    circuitBreaker: {
      enabled: true,
      failureThreshold: 1,
    },
    retry: {
      enabled: true,
      inplace: {
        enabled: true,
        maxAttempts: 1,
        backoffMs: 10,
        jitterMs: 5,
      },
      failover: {
        enabled: true,
        tierCrossPolicy: 'allow_escalate',
      },
    },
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
    ],
  };

  it('auto (entry-hit lite) escalates to plus via the allow_escalate pool tail when every lite attempt fails', async () => {
    const registry = new ProviderRegistry(crossTierConfig, true);
    const tracker = new FinOpsTracker();
    const orchestrator = new PipelineOrchestrator(crossTierConfig, registry, tracker);

    // Genuine-AUTO lite decision: seed the experience table so the entry
    // layer (auto-only) places the prompt at lite — the only way an auto
    // request lands at lite without a decision model. The cross-tier escalation tail
    // is an AUTO-routing policy (ADR-0014); this is the path that may cross.
    getRouteEntryStore().upsert({
      promptHash: promptHashOf('Tail escalation greeting'),
      tier: 'lite',
      source: 'human',
      confidence: 1.0,
    });

    // Wire failure on lite-1 (execution-level) plus a trip on lite-2 (skip).
    // The session pin (lite-1, born healthy) is followed and stays healthy —
    // the pin-eviction repair path CANNOT be what serves plus: with both
    // lite attempts gone, the allow_escalate tail is the only route to plus-1.
    registry.getCircuitBreakerManager().trip('lite-2', { reason: '503 outage', cooldownMs: 3600000 });

    const req: any = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Tail escalation greeting' }],
      __simulate_error_model__: 'lite-1',
      __simulate_status__: 503,
    };

    const result = await processIR(orchestrator, req);

    // Under allow_escalate, should escalate up to plus-1 to preserve user uptime!
    assert.equal(result.tierUsed, 'plus');
    assert.equal(result.modelUsed, 'plus-1');
  });

  it('lite (forced tier) must NEVER cross tiers — all-lite outage fails cleanly', async () => {
    const registry = new ProviderRegistry(crossTierConfig, true);
    const tracker = new FinOpsTracker();
    const orchestrator = new PipelineOrchestrator(crossTierConfig, registry, tracker);

    // Trip both lite-1 and lite-2 to simulate total outage in Lite Tier
    registry.getCircuitBreakerManager().trip('lite-1', { reason: '503 outage', cooldownMs: 3600000 });
    registry.getCircuitBreakerManager().trip('lite-2', { reason: '503 outage', cooldownMs: 3600000 });

    const req: any = {
      model: 'lite',
      messages: [{ role: 'user', content: 'Quick greeting' }],
      // Breaker OPEN alone only skips candidates (the last one is force-tried
      // and the mock serves it) — simulate real wire failures so the chain
      // genuinely exhausts with no plus tail to fall into.
      __simulate_error_all__: true,
      __simulate_status__: 503,
    };

    // A forced tier is a contract (ADR-0014): no plus tail, fail loud.
    await assert.rejects(async () => {
      await processIR(orchestrator, req);
    }, (err: any) => {
      assert.ok(err.message.includes('503'));
      return true;
    });
  });

  it('should refuse to cross tiers and fail cleanly when tierCrossPolicy is same_tier_only', async () => {
    const strictConfig: RouterConfig = {
      ...crossTierConfig,
      retry: {
        ...crossTierConfig.retry,
        failover: {
          enabled: true,
          tierCrossPolicy: 'same_tier_only',
        },
      },
    };

    const registry = new ProviderRegistry(strictConfig, true);
    const tracker = new FinOpsTracker();
    const orchestrator = new PipelineOrchestrator(strictConfig, registry, tracker);

    // Both lite models fail
    const req: any = {
      model: 'lite',
      messages: [{ role: 'user', content: 'Batch task' }],
      __simulate_error_all__: true,
      __simulate_status__: 503,
    };

    await assert.rejects(async () => {
      await processIR(orchestrator, req);
    }, (err: any) => {
      assert.ok(err.message.includes('503'));
      return true;
    });
  });

  it('should enforce Strict Anti-Downgrade: Plus requests must NEVER downgrade to lite tier', async () => {
    const registry = new ProviderRegistry(crossTierConfig, true);
    const tracker = new FinOpsTracker();
    const orchestrator = new PipelineOrchestrator(crossTierConfig, registry, tracker);

    // Trip plus-1
    registry.getCircuitBreakerManager().trip('plus-1', { reason: 'Plus down', cooldownMs: 3600000 });

    const req: any = {
      model: 'plus',
      messages: [{ role: 'user', content: 'Critical architecture design' }],
      __simulate_error_model__: 'plus-1',
      __simulate_status__: 503,
    };

    // Must NOT downgrade to lite-1; should fail instead of degrading code intelligence
    await assert.rejects(async () => {
      await processIR(orchestrator, req);
    });
  });
});

describe('Resilience: End-to-End HTTP Headers & Observability', () => {
  const e2eConfig: RouterConfig = {
    port: 3000,
    host: '127.0.0.1',
    baselineModel: 'primary-model',
    fallback: {
      enabled: false,
      maxRetries: 1,
      escalateTier: 'plus',
      injectErrorContext: false,
    },
    circuitBreaker: {
      enabled: true,
      failureThreshold: 2,
    },
    retry: {
      enabled: true,
      inplace: {
        enabled: true,
        maxAttempts: 1,
        backoffMs: 10,
        jitterMs: 5,
      },
      failover: {
        enabled: true,
        tierCrossPolicy: 'allow_escalate',
      },
    },
    models: [
      {
        id: 'primary-model',
        provider: 'mock',
        upstreamModel: 'primary-model',
        tier: 'plus',
        priority: 1,
        isDefaultInTier: true,
        pricing: { input: 3.0, cacheRead: 0.3, output: 15.0 },
      },
    ],
  };

  it('POST /v1/chat/completions should attach X-OCR-InPlace-Retries and X-OCR-Failover headers', async () => {
    const { app } = createServer(e2eConfig, true);

    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: authHeaders(),
      payload: {
        model: 'auto',
        messages: [{ role: 'user', content: 'What is 42?' }],
        __simulate_error_model__: 'primary-model',
        __simulate_status__: 503,
        __simulate_fail_times__: 1,
      },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['x-ocr-model'], 'primary-model');
    assert.equal(res.headers['x-ocr-inplace-retries'], '1');
    assert.equal(res.headers['x-ocr-failover'], 'false');
    assert.equal(res.headers['x-ocr-failover-attempts'], '1');
    assert.equal(res.headers['x-ocr-breaker-state'], 'CLOSED');
  });
});

describe('Resilience: Fine-Grained Network Jitter Taxonomy & Cause Filtering ', () => {
  it('should accurately diagnose specific network jitter causes and in-place retriability', () => {
    // 1. Connection reset
    const errReset = new Error('read ECONNRESET: socket hang up');
    const diagReset = ErrorClassifier.classify(errReset, 'gpt-4o', 'openai');
    assert.equal(diagReset.networkCause, 'CONNECTION_RESET');
    assert.equal(diagReset.isInPlaceRetriable, true);

    // 2. Network Timeout
    const errTimeout = new Error('fetch failed: ETIMEDOUT connection timeout');
    const diagTimeout = ErrorClassifier.classify(errTimeout, 'claude-3-5-sonnet', 'anthropic');
    assert.equal(diagTimeout.networkCause, 'NETWORK_TIMEOUT');
    assert.equal(diagTimeout.isInPlaceRetriable, true);

    // 3. Gateway 502 / 503
    const err502 = new UpstreamError({ message: 'Bad Gateway', status: 502, modelId: 'gpt-4o' });
    const diag502 = ErrorClassifier.classify(err502, 'gpt-4o', 'openai');
    assert.equal(diag502.networkCause, 'GATEWAY_ERROR');
    assert.equal(diag502.isInPlaceRetriable, true);

    // 4. Rate limit short burst (inside the in-place wait budget) -> In-place retriable!
    const err429Short = new UpstreamError({
      message: 'Rate limit exceeded',
      status: 429,
      retryAfterSeconds: 1,
      modelId: 'gpt-4o-mini',
    });
    const diag429Short = ErrorClassifier.classify(err429Short, 'gpt-4o-mini', 'openai');
    assert.equal(diag429Short.networkCause, 'RATE_LIMIT_BURST');
    assert.equal(diag429Short.isInPlaceRetriable, true);

    // 4b. A vendor queue naming exactly the budget (a 30s admission wait) is still
    //     slept out in place: the stated wait is cheaper than a cold prompt on
    //     another account, which is the whole reason the budget exists.
    const budgetSeconds = DEFAULT_MAX_RATE_LIMIT_WAIT_MS / 1000;
    const err429AtBudget = new UpstreamError({
      message: 'Rate limit exceeded',
      status: 429,
      retryAfterSeconds: budgetSeconds,
      modelId: 'gpt-4o-mini',
    });
    const diag429AtBudget = ErrorClassifier.classify(err429AtBudget, 'gpt-4o-mini', 'openai');
    assert.equal(diag429AtBudget.isInPlaceRetriable, true);

    // 5. Rate limit beyond the budget -> NOT in-place retriable: fail over, or hand
    //    the wait back to the client as Retry-After.
    const err429Long = new UpstreamError({
      message: 'Rate limit exceeded',
      status: 429,
      retryAfterSeconds: budgetSeconds + 30,
      modelId: 'gpt-4o-mini',
    });
    const diag429Long = ErrorClassifier.classify(err429Long, 'gpt-4o-mini', 'openai');
    assert.equal(diag429Long.isInPlaceRetriable, false);

    // 6. Hard failure (402, 401, 400) -> NEVER in-place retriable
    const err402 = new UpstreamError({ message: 'insufficient_quota', status: 402, modelId: 'gpt-4o' });
    const diag402 = ErrorClassifier.classify(err402, 'gpt-4o', 'openai');
    assert.equal(diag402.networkCause, 'HARD_FAILURE');
    assert.equal(diag402.isInPlaceRetriable, false);

    // 7. Server internal error (500) -> in-place retriable by default (bounded by the budget)
    const err500 = new UpstreamError({ message: 'Internal Server Error', status: 500, modelId: 'gpt-4o' });
    const diag500 = ErrorClassifier.classify(err500, 'gpt-4o', 'openai');
    assert.equal(diag500.networkCause, 'SERVER_INTERNAL_ERROR');
    assert.equal(diag500.isInPlaceRetriable, true);

    // 8. Permanent 5xx -> failover only, never re-dial the same candidate
    for (const status of [501, 505, 507]) {
      const errPermanent = new UpstreamError({ message: `HTTP ${status}`, status, modelId: 'gpt-4o' });
      const diagPermanent = ErrorClassifier.classify(errPermanent, 'gpt-4o', 'openai');
      assert.equal(diagPermanent.category, 'SERVICE_UNAVAILABLE', `status ${status}`);
      assert.equal(diagPermanent.isRetriable, true, `status ${status}: failover stays allowed`);
      assert.equal(diagPermanent.isInPlaceRetriable, false, `status ${status}: no in-place retry`);
    }
  });

  it('should respect custom retryOnCauses filter in configuration', async () => {
    // Only allow 'network_timeout', disallow 'gateway_error'
    const customConfig: RouterConfig = {
      port: 3000,
      host: '127.0.0.1',
      baselineModel: 'model-a',
      fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
      circuitBreaker: { enabled: true, failureThreshold: 2 },
      retry: {
        enabled: true,
        inplace: {
          enabled: true,
          maxAttempts: 1,
          backoffMs: 10,
          jitterMs: 5,
          retryOnCauses: ['network_timeout'], // Only in-place retry on timeouts!
        },
        failover: {
          enabled: true,
          tierCrossPolicy: 'same_tier_only',
        },
      },
      models: [
        {
          id: 'model-a',
          provider: 'mock',
          upstreamModel: 'model-a',
          tier: 'plus',
          priority: 1,
          isDefaultInTier: true,
          pricing: { input: 3.0, cacheRead: 0.3, output: 15.0 },
        },
        {
          id: 'model-b',
          provider: 'mock',
          upstreamModel: 'model-b',
          tier: 'plus',
          priority: 2,
          pricing: { input: 3.0, cacheRead: 0.3, output: 15.0 },
        },
      ],
    };

    const registry = new ProviderRegistry(customConfig, true);
    const tracker = new FinOpsTracker();
    const orchestrator = new PipelineOrchestrator(customConfig, registry, tracker);

    // 503 is GATEWAY_ERROR. Since retryOnCauses only contains 'network_timeout',
    // it must NOT in-place retry on model-a and should immediately failover to model-b!
    const req: any = {
      model: 'plus',
      messages: [{ role: 'user', content: 'Test custom cause filtering' }],
      __simulate_error_model__: 'model-a',
      __simulate_status__: 503,
      __simulate_fail_times__: 1,
    };

    const result = await processIR(orchestrator, req);
    assert.equal(result.modelUsed, 'model-b');
    assert.equal(result.failoverOccurred, true);
    assert.equal(result.inplaceRetries, 0); // 0 in-place retries because 503 wasn't in retryOnCauses!
  });

  it('should automatically provide DEFAULT_RETRIABLE_CAUSES when retryOnCauses is omitted', async () => {
    const { loadConfig } = await import('../../src/config/index.js');
    const { DEFAULT_RETRIABLE_CAUSES } = await import('../../src/resilience/types.js');

    // Default configuration must have all default retriable causes populated
    const cfg = loadConfig();
    assert.ok(cfg.retry?.inplace?.retryOnCauses);
    assert.deepEqual(cfg.retry?.inplace?.retryOnCauses, DEFAULT_RETRIABLE_CAUSES);

    // ErrorClassifier without explicit retryOnCauses must default to DEFAULT_RETRIABLE_CAUSES
    const errReset = new Error('ECONNRESET');
    const diag = ErrorClassifier.classify(errReset, 'model-1', 'provider-1', undefined, {
      enabled: true,
      inplace: { enabled: true }, // retryOnCauses omitted!
    });
    assert.equal(diag.isInPlaceRetriable, true);
    assert.equal(diag.networkCause, 'CONNECTION_RESET');
  });

  it('three in-place 503 attempts against one dying upstream record ONE ladder failure (logical-request accounting, ADR-0004 §2)', async () => {
    const config: RouterConfig = {
      port: 3000,
      host: '127.0.0.1',
      baselineModel: 'primary-plus',
      fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: true },
      circuitBreaker: { enabled: true, failureThreshold: 2 },
      retry: {
        enabled: true,
        inplace: { enabled: true, maxAttempts: 2, backoffMs: 1, jitterMs: 0 },
        failover: { enabled: true, tierCrossPolicy: 'allow_escalate' },
      },
      models: [
        { id: 'primary-plus', provider: 'mock', upstreamModel: 'primary-plus', tier: 'plus', priority: 1, isDefaultInTier: true, pricing: { input: 3, cacheRead: 0.3, output: 15 } },
        { id: 'secondary-plus', provider: 'mock', upstreamModel: 'secondary-plus', tier: 'plus', priority: 2, pricing: { input: 3, cacheRead: 0.3, output: 15 } },
      ],
    };
    const registry = new ProviderRegistry(config, true);
    const tracker = new FinOpsTracker();
    const orchestrator = new PipelineOrchestrator(config, registry, tracker);

    // All three in-place attempts hit 503 on the same model+credential.
    const req: any = {
      model: 'plus',
      messages: [{ role: 'user', content: 'ping' }],
      __simulate_error_model__: 'primary-plus',
      __simulate_status__: 503,
      __simulate_message__: 'upstream dying',
      __simulate_fail_times__: 3,
    };

    const result = await processIR(orchestrator, req);

    // The turn survives via failover; the question is what the breaker saw.
    assert.equal(result.modelUsed, 'secondary-plus');
    assert.equal(result.failoverOccurred, true);
    assert.equal(result.inplaceRetries, 2);

    // Before the accounting fix each of the 3 attempts recorded a rung:
    // consecutiveFailures 3 ≥ threshold 2 → the breaker OPENED on ONE bad
    // logical request. Now: one candidate visit = one failure record.
    const snap = registry.getCircuitBreakerManager().getModelCredentialBreaker('primary-plus', '')!.getSnapshot();
    assert.equal(snap.consecutiveFailures, 1);
    assert.equal(snap.state, 'CLOSED');
  });

  it('a soft 429 retried away in-place feeds SHAPING but NOT the breaker ladder (suppression pins both contracts)', async () => {
    const config: RouterConfig = {
      port: 3000,
      host: '127.0.0.1',
      baselineModel: 'primary-plus',
      fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: true },
      circuitBreaker: { enabled: true, failureThreshold: 2 },
      retry: {
        enabled: true,
        inplace: { enabled: true, maxAttempts: 2, backoffMs: 1, jitterMs: 0 },
        failover: { enabled: true, tierCrossPolicy: 'allow_escalate' },
      },
      models: [
        { id: 'primary-plus', provider: 'mock', upstreamModel: 'primary-plus', tier: 'plus', priority: 1, isDefaultInTier: true, pricing: { input: 3, cacheRead: 0.3, output: 15 } },
        { id: 'secondary-plus', provider: 'mock', upstreamModel: 'secondary-plus', tier: 'plus', priority: 2, pricing: { input: 3, cacheRead: 0.3, output: 15 } },
      ],
    };
    const registry = new ProviderRegistry(config, true);
    // A real credential chain gives the call a selection prefix — without it
    // limitPrefix is undefined and the shaping half of this contract has no
    // subject to observe.
    registry.refreshCredentialChain('mock', [
      { keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' },
    ]);
    const tracker = new FinOpsTracker();
    const orchestrator = new PipelineOrchestrator(config, registry, tracker);

    // Soft 429: Retry-After 1 s sits below the in-place boundary, so the
    // diagnosis is COUNTED and in-place retriable — the attempt is retried
    // away and the breaker record is suppressed. Shaping evidence is captured
    // by spying on penalize: the keep-bound wait on attempt 2 lasts exactly
    // the declared window, so a post-hoc peek() would always race expiry.
    const penalizeCalls: Array<{ subject: string; ms: number }> = [];
    const limiter = getRateLimiter();
    const originalPenalize = limiter.penalize.bind(limiter);
    (limiter as any).penalize = (subject: string, ms: number) => {
      penalizeCalls.push({ subject, ms });
      originalPenalize(subject, ms);
    };
    restoreRateLimiterPenalize = () => {
      (limiter as any).penalize = originalPenalize;
    };

    const req: any = {
      model: 'plus',
      messages: [{ role: 'user', content: 'ping' }],
      __simulate_error_model__: 'primary-plus',
      __simulate_status__: 429,
      __simulate_retry_after__: 1,
      __simulate_message__: 'soft throttle',
      __simulate_fail_times__: 1,
    };

    const result = await processIR(orchestrator, req);

    assert.equal(result.modelUsed, 'primary-plus');
    assert.equal(result.inplaceRetries, 1);

    // Contract 1 (breaker suppression): a retried-away attempt leaves NO
    // ladder rung even though the diagnosis is counted — so thoroughly that
    // no breaker tuple was ever materialized for the credential.
    assert.equal(registry.getCircuitBreakerManager().getModelCredentialBreaker('primary-plus', 'aa11bb22'), undefined);
    // The model-level gate materializes the sentinel tuple for its own
    // bookkeeping — what matters is that its ladder stayed at zero.
    const sentinel = registry.getCircuitBreakerManager().getModelCredentialBreaker('primary-plus', '')!.getSnapshot();
    assert.equal(sentinel.consecutiveFailures, 0);
    assert.equal(sentinel.totalFailures, 0);

    // Contract 2 (shaping fed): the provider-declared wait reached the local
    // shaper for THIS credential × model subject — subject and duration pinned. A
    // plain 429 names one model's window (tripScope 'model_credential'), so the
    // cooldown is filed on that subject and the credential's other models stay admissible.
    assert.ok(
      penalizeCalls.some(
        (c) => c.subject === credentialModelSubject('mock', 'aa11bb22', 'primary-plus') && c.ms >= 1_000
      ),
      `expected penalize on the credential × model subject, got ${JSON.stringify(penalizeCalls)}`
    );
  });

  it('a vendor queue longer than the in-place budget is handed BACK as Retry-After when no other model is left', async () => {
    // The single-model / single-credential case: there is nowhere to fail over
    // to, and the stated wait (60s) is past the budget we are willing to hold a
    // socket for. The gateway must not discard that number — an agent client
    // that receives Retry-After sleeps exactly that long and retries, which is
    // how the turn survives without the gateway pinning the connection.
    const config: RouterConfig = {
      port: 3000,
      host: '127.0.0.1',
      baselineModel: 'solo-plus',
      fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: true },
      circuitBreaker: { enabled: true, failureThreshold: 2 },
      retry: {
        enabled: true,
        inplace: { enabled: true, maxAttempts: 2, backoffMs: 1, jitterMs: 0 },
        failover: { enabled: true, tierCrossPolicy: 'allow_escalate' },
      },
      models: [
        { id: 'solo-plus', provider: 'mock', upstreamModel: 'solo-plus', tier: 'plus', priority: 1, isDefaultInTier: true, pricing: { input: 3, cacheRead: 0.3, output: 15 } },
      ],
    };
    const registry = new ProviderRegistry(config, true);
    registry.refreshCredentialChain('mock', [
      { keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' },
    ]);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());

    const req: any = {
      model: 'plus',
      messages: [{ role: 'user', content: 'ping' }],
      __simulate_error_all__: true,
      __simulate_status__: 429,
      __simulate_retry_after__: 60,
      __simulate_message__: 'queued for capacity',
    };

    await assert.rejects(
      async () => { await processIR(orchestrator, req); },
      (err: any) => {
        assert.equal(err.statusCode, 429);
        assert.equal(err.retryAfterSeconds, 60);
        // The terminal renderer turns exactly this fact into the header.
        assert.deepEqual(retryAfterHeaders(err, err.statusCode), { 'retry-after': '60' });
        return true;
      }
    );
  });

  it('an unavailable endpoint (503) that states a wait past the budget hands the SAME Retry-After back', async () => {
    // RFC 9110 §10.2.3 scopes `Retry-After` to 503 as well as 429. A 503 that
    // names a wait longer than the in-place budget has the same problem as a
    // long queue: the gateway cannot hold the socket, and the client needs the
    // number to back off. `failureThreshold: 1` makes this single failure cool
    // the only model, so the route is genuinely exhausted and the terminal
    // shape is reached on the first verdict.
    const config: RouterConfig = {
      port: 3000,
      host: '127.0.0.1',
      baselineModel: 'solo-plus',
      fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: true },
      circuitBreaker: { enabled: true, failureThreshold: 1 },
      retry: {
        enabled: true,
        inplace: { enabled: true, maxAttempts: 2, backoffMs: 1, jitterMs: 0 },
        failover: { enabled: true, tierCrossPolicy: 'allow_escalate' },
      },
      models: [
        { id: 'solo-plus', provider: 'mock', upstreamModel: 'solo-plus', tier: 'plus', priority: 1, isDefaultInTier: true, pricing: { input: 3, cacheRead: 0.3, output: 15 } },
      ],
    };
    const registry = new ProviderRegistry(config, true);
    registry.refreshCredentialChain('mock', [
      { keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' },
    ]);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());

    const req: any = {
      model: 'plus',
      messages: [{ role: 'user', content: 'ping' }],
      __simulate_error_all__: true,
      __simulate_status__: 503,
      __simulate_retry_after__: 60,
      __simulate_message__: 'service temporarily unavailable',
    };

    await assert.rejects(
      async () => { await processIR(orchestrator, req); },
      (err: any) => {
        assert.equal(err.statusCode, 503);
        assert.equal(err.retryAfterSeconds, 60);
        assert.deepEqual(retryAfterHeaders(err, err.statusCode), { 'retry-after': '60' });
        return true;
      }
    );
  });

  it('stated Retry-After cannot sleep past poolDeadlineAt (retry.totalBudgetMs)', async () => {
    const config: RouterConfig = {
      port: 3000,
      host: '127.0.0.1',
      baselineModel: 'solo-plus',
      fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: true },
      circuitBreaker: { enabled: true, failureThreshold: 5 },
      retry: {
        enabled: true,
        totalBudgetMs: 120,
        inplace: { enabled: true, maxAttempts: 2, maxRateLimitWaitMs: 30_000, backoffMs: 1, jitterMs: 0 },
        failover: { enabled: true, tierCrossPolicy: 'same_tier_only' },
      },
      models: [
        { id: 'solo-plus', provider: 'p-ra', upstreamModel: 'solo', tier: 'plus', priority: 1, isDefaultInTier: true, pricing: { input: 1, cacheRead: 0, output: 1 } },
      ],
    };
    const registry = new ProviderRegistry(config, false);
    let calls = 0;
    registry.registerProvider('p-ra', {
      name: 'p-ra',
      async createCompletion() {
        calls++;
        throw new UpstreamError({ message: 'rate limited', status: 429, retryAfterSeconds: 30, provider: 'p-ra', modelId: 'solo-plus' });
      },
    } as never, [{ keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' }]);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const t0 = Date.now();
    await assert.rejects(
      () => processIR(orchestrator, { model: 'solo-plus', messages: [{ role: 'user', content: 'ping' }] }),
      (err: any) => err?.statusCode === 429,
    );
    const elapsed = Date.now() - t0;
    assert.equal(calls, 1, 'stated 30s wait must not start sleeping when totalBudgetMs is 120ms');
    assert.ok(elapsed < 2000, `expected fast return under poolDeadlineAt, got ${elapsed}ms`);
  });

  it('last-hope bare 429 succeeding in place leaves NO 60s RateLimiter cooldown', async () => {
    setRateLimiterForTests(new RateLimiter());
    const config: RouterConfig = {
      port: 3000,
      host: '127.0.0.1',
      baselineModel: 'solo-plus',
      fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: true },
      circuitBreaker: { enabled: true, failureThreshold: 5 },
      retry: {
        enabled: true,
        inplace: { enabled: true, maxAttempts: 2, backoffMs: 10, jitterMs: 0 },
        failover: { enabled: true, tierCrossPolicy: 'same_tier_only' },
      },
      models: [
        { id: 'solo-plus', provider: 'p-bare', upstreamModel: 'solo', tier: 'plus', priority: 1, isDefaultInTier: true, pricing: { input: 1, cacheRead: 0, output: 1 } },
      ],
    };
    const registry = new ProviderRegistry(config, false);
    let calls = 0;
    registry.registerProvider('p-bare', {
      name: 'p-bare',
      async createCompletion() {
        calls++;
        if (calls === 1) {
          throw new UpstreamError({ message: 'Too many requests', status: 429, provider: 'p-bare', modelId: 'solo-plus' });
        }
        return responseIR('recovered', { id: 'ok', model: 'solo', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
      },
    } as never, [{ keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' }]);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const res = await processIR(orchestrator, { model: 'solo-plus', messages: [{ role: 'user', content: 'ping' }] });
    assert.equal(res.modelUsed, 'solo-plus');
    assert.equal(res.inplaceRetries, 1);
    const modelCredentialSubject = credentialModelSubject('p-bare', 'aa11bb22', 'solo-plus');
    assert.equal(getRateLimiter().peek(modelCredentialSubject).allowed, true, 'bare last-hope 429 must not leave a 60s default cooldown');
  });

  it('aborting opts.signal interrupts an in-place sleep immediately', async () => {
    const config: RouterConfig = {
      port: 3000,
      host: '127.0.0.1',
      baselineModel: 'solo-plus',
      fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: true },
      circuitBreaker: { enabled: true, failureThreshold: 5 },
      retry: {
        enabled: true,
        inplace: { enabled: true, maxAttempts: 2, maxRateLimitWaitMs: 30_000, backoffMs: 10, jitterMs: 0 },
        failover: { enabled: true, tierCrossPolicy: 'same_tier_only' },
      },
      models: [
        { id: 'solo-plus', provider: 'p-abort', upstreamModel: 'solo', tier: 'plus', priority: 1, isDefaultInTier: true, pricing: { input: 1, cacheRead: 0, output: 1 } },
      ],
    };
    const registry = new ProviderRegistry(config, false);
    const ac = new AbortController();
    let calls = 0;
    registry.registerProvider('p-abort', {
      name: 'p-abort',
      async createCompletion() {
        calls++;
        setTimeout(() => ac.abort(), 30);
        throw new UpstreamError({ message: 'rate limited', status: 429, retryAfterSeconds: 20, provider: 'p-abort', modelId: 'solo-plus' });
      },
    } as never, [{ keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' }]);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const t0 = Date.now();
    await assert.rejects(
      () => processIR(orchestrator, { model: 'solo-plus', messages: [{ role: 'user', content: 'ping' }] }, { signal: ac.signal }),
    );
    const elapsed = Date.now() - t0;
    assert.equal(calls, 1);
    assert.ok(elapsed < 2000, `expected abort to interrupt in-place sleep promptly, got ${elapsed}ms`);
  });

  it('multi-candidate exhaustion preserves minimum remaining 429/503 Retry-After across differing waits', async () => {
    setRateLimiterForTests(new RateLimiter());
    const config: RouterConfig = {
      port: 3000,
      host: '127.0.0.1',
      baselineModel: 'm-slow',
      fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: true },
      circuitBreaker: { enabled: true, failureThreshold: 5 },
      retry: {
        enabled: true,
        inplace: { enabled: false, maxAttempts: 0 },
        failover: { enabled: true, tierCrossPolicy: 'same_tier_only' },
      },
      models: [
        { id: 'm-slow', provider: 'p-slow', upstreamModel: 'slow', tier: 'plus', priority: 1, isDefaultInTier: true, pricing: { input: 1, cacheRead: 0, output: 1 } },
        { id: 'm-fast', provider: 'p-fast', upstreamModel: 'fast', tier: 'plus', priority: 2, pricing: { input: 1, cacheRead: 0, output: 1 } },
      ],
    };
    const registry = new ProviderRegistry(config, false);
    registry.registerProvider('p-slow', {
      name: 'p-slow',
      async createCompletion() {
        throw new UpstreamError({ message: 'queued slow', status: 429, retryAfterSeconds: 90, provider: 'p-slow', modelId: 'm-slow' });
      },
    } as never, [{ keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' }]);
    registry.registerProvider('p-fast', {
      name: 'p-fast',
      async createCompletion() {
        throw new UpstreamError({ message: 'busy fast', status: 503, retryAfterSeconds: 45, provider: 'p-fast', modelId: 'm-fast' });
      },
    } as never, [{ keyHashPrefix: 'cc33dd44', label: 'k2', key: 'sk-k2' }]);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    await assert.rejects(
      () => processIR(orchestrator, { model: 'plus', messages: [{ role: 'user', content: 'ping' }] }),
      (err: any) => {
        assert.ok(err.statusCode === 429 || err.statusCode === 503);
        assert.ok(typeof err.retryAfterSeconds === 'number' && err.retryAfterSeconds > 40 && err.retryAfterSeconds <= 45, `expected ~45s min wait, got ${err.retryAfterSeconds}`);
        return true;
      },
    );
  });

  it('poolDeadlineHit suppresses stale Retry-After and expired earliestWaitUntilMs never emits Retry-After: 1', async () => {
    // Case 1: poolDeadlineAt cuts off the second candidate after the first returned RA: 60.
    const deadlineCfg: RouterConfig = {
      port: 3000,
      host: '127.0.0.1',
      baselineModel: 'd-1',
      fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
      circuitBreaker: { enabled: true, failureThreshold: 5 },
      retry: {
        enabled: true,
        totalBudgetMs: 40,
        inplace: { enabled: false, maxAttempts: 0 },
        failover: { enabled: true, tierCrossPolicy: 'same_tier_only' },
      },
      models: [
        { id: 'd-1', provider: 'p-d1', upstreamModel: 'd1', tier: 'plus', priority: 1, isDefaultInTier: true, pricing: { input: 1, cacheRead: 0, output: 1 } },
        { id: 'd-2', provider: 'p-d2', upstreamModel: 'd2', tier: 'plus', priority: 2, pricing: { input: 1, cacheRead: 0, output: 1 } },
      ],
    };
    const reg1 = new ProviderRegistry(deadlineCfg, false);
    reg1.registerProvider('p-d1', {
      name: 'p-d1',
      async createCompletion() {
        await new Promise((r) => setTimeout(r, 70));
        throw new UpstreamError({ message: 'slow 429', status: 429, retryAfterSeconds: 60, provider: 'p-d1', modelId: 'd-1' });
      },
    } as never, [{ keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' }]);
    reg1.registerProvider('p-d2', {
      name: 'p-d2',
      async createCompletion() {
        throw new Error('d-2 must not be dialed after totalBudgetMs elapsed');
      },
    } as never, [{ keyHashPrefix: 'cc33dd44', label: 'k2', key: 'sk-k2' }]);
    const orch1 = new PipelineOrchestrator(deadlineCfg, reg1, new FinOpsTracker());
    await assert.rejects(
      () => processIR(orch1, { model: 'plus', messages: [{ role: 'user', content: 'ping' }] }),
      (err: any) => {
        assert.equal(err.retryAfterSeconds, undefined, 'poolDeadlineHit must suppress stale Retry-After');
        assert.equal(retryAfterHeaders(err, err.statusCode), undefined);
        return true;
      },
    );

    // Case 2: first candidate stated RA 0.05s, second candidate took 100ms — earliest wait already expired.
    const expCfg: RouterConfig = {
      port: 3000,
      host: '127.0.0.1',
      baselineModel: 'e-1',
      fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
      circuitBreaker: { enabled: true, failureThreshold: 5 },
      retry: {
        enabled: true,
        totalBudgetMs: 5000,
        inplace: { enabled: false, maxAttempts: 0 },
        failover: { enabled: true, tierCrossPolicy: 'same_tier_only' },
      },
      models: [
        { id: 'e-1', provider: 'p-e1', upstreamModel: 'e1', tier: 'plus', priority: 1, isDefaultInTier: true, pricing: { input: 1, cacheRead: 0, output: 1 } },
        { id: 'e-2', provider: 'p-e2', upstreamModel: 'e2', tier: 'plus', priority: 2, pricing: { input: 1, cacheRead: 0, output: 1 } },
      ],
    };
    const reg2 = new ProviderRegistry(expCfg, false);
    reg2.registerProvider('p-e1', {
      name: 'p-e1',
      async createCompletion() {
        throw new UpstreamError({ message: 'short 429', status: 429, retryAfterSeconds: 0.05, provider: 'p-e1', modelId: 'e-1' });
      },
    } as never, [{ keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' }]);
    reg2.registerProvider('p-e2', {
      name: 'p-e2',
      async createCompletion() {
        await new Promise((r) => setTimeout(r, 120));
        throw new UpstreamError({ message: 'late 503', status: 503, retryAfterSeconds: 60, provider: 'p-e2', modelId: 'e-2' });
      },
    } as never, [{ keyHashPrefix: 'cc33dd44', label: 'k2', key: 'sk-k2' }]);
    const orch2 = new PipelineOrchestrator(expCfg, reg2, new FinOpsTracker());
    await assert.rejects(
      () => processIR(orch2, { model: 'plus', messages: [{ role: 'user', content: 'ping' }] }),
      (err: any) => {
        assert.equal(err.retryAfterSeconds, undefined, 'expired wait must not round up to Retry-After: 1');
        assert.equal(retryAfterHeaders(err, err.statusCode), undefined);
        return true;
      },
    );
  });

  it('penalizes credentialSubject when 429 escalates to credential scope, and credentialModelSubject for a single-model 429', async () => {
    const rl = new RateLimiter();
    setRateLimiterForTests(rl);
    const config: RouterConfig = {
      port: 3000,
      host: '127.0.0.1',
      baselineModel: 'esc/m1',
      fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
      circuitBreaker: {
        enabled: true,
        failureThreshold: 5,
        rules: { trip: { rateLimit: { enabled: true, scope: 'auto', escalate: { enabled: true, distinctModels: 3, windowMs: 60_000, cooldownMs: 60_000 } } } },
      },
      retry: {
        enabled: true,
        inplace: { enabled: false, maxAttempts: 0 },
        failover: { enabled: true, tierCrossPolicy: 'same_tier_only' },
      },
      models: [
        { id: 'esc/m1', provider: 'p-esc', upstreamModel: 'm1', tier: 'plus', priority: 1, isDefaultInTier: true, pricing: { input: 1, cacheRead: 0, output: 1 } },
        { id: 'esc/m2', provider: 'p-esc', upstreamModel: 'm2', tier: 'plus', priority: 2, pricing: { input: 1, cacheRead: 0, output: 1 } },
        { id: 'esc/m3', provider: 'p-esc', upstreamModel: 'm3', tier: 'plus', priority: 3, pricing: { input: 1, cacheRead: 0, output: 1 } },
      ],
    };
    const registry = new ProviderRegistry(config, false);
    registry.registerProvider('p-esc', {
      name: 'p-esc',
      async createCompletion(_req: unknown, model: { id: string }) {
        throw new UpstreamError({ message: 'rate limited', status: 429, retryAfterSeconds: 45, provider: 'p-esc', modelId: model.id });
      },
    } as never, [{ keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' }]);
    const orch = new PipelineOrchestrator(config, registry, new FinOpsTracker());

    // Single model 429 -> credential × model subject only, credential subject stays open.
    await assert.rejects(() => processIR(orch, { model: 'esc/m1', messages: [{ role: 'user', content: '1' }] }));
    assert.equal(rl.peek(credentialModelSubject('p-esc', 'aa11bb22', 'esc/m1')).allowed, false);
    assert.equal(rl.peek(credentialSubject('p-esc', 'aa11bb22')).allowed, true);

    // Second and third distinct models -> breaker escalates to credential scope, penalize mirrors credentialSubject.
    await assert.rejects(() => processIR(orch, { model: 'esc/m2', messages: [{ role: 'user', content: '2' }] }));
    await assert.rejects(() => processIR(orch, { model: 'esc/m3', messages: [{ role: 'user', content: '3' }] }));
    assert.equal(rl.peek(credentialSubject('p-esc', 'aa11bb22')).allowed, false);

    // Explicit rule override scope: 'provider_credential' also penalizes credentialSubject on first 429.
    const rl2 = new RateLimiter();
    setRateLimiterForTests(rl2);
    const ruleCfg: RouterConfig = {
      ...config,
      circuitBreaker: {
        enabled: true,
        failureThreshold: 5,
        rules: { trip: { rateLimit: { enabled: true, scope: 'provider_credential' } } },
      },
    };
    const regRule = new ProviderRegistry(ruleCfg, false);
    regRule.registerProvider('p-esc', {
      name: 'p-esc',
      async createCompletion(_req: unknown, model: { id: string }) {
        throw new UpstreamError({ message: 'rate limited', status: 429, retryAfterSeconds: 45, provider: 'p-esc', modelId: model.id });
      },
    } as never, [{ keyHashPrefix: 'bb22cc33', label: 'k2', key: 'sk-k2' }]);
    const orchRule = new PipelineOrchestrator(ruleCfg, regRule, new FinOpsTracker());
    await assert.rejects(() => processIR(orchRule, { model: 'esc/m1', messages: [{ role: 'user', content: '1' }] }));
    assert.equal(rl2.peek(credentialSubject('p-esc', 'bb22cc33')).allowed, false);
  });
});


