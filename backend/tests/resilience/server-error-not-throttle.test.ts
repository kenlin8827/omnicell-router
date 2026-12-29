import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RouterConfig } from '../../src/config/types.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { credentialModelSubject, credentialSubject, getRateLimiter } from '../../src/ratelimit/rate-limiter.js';
import { ClientAbortedError } from '../../src/resilience/error-classifier.js';
import { processIR } from '../helpers/ir.js';

/** Restores a monkey-patched rate-limiter singleton; a leaked spy would shape
 *  every later test in this process. */
let restoreRateLimiterPenalize: (() => void) | null = null;
afterEach(() => {
  restoreRateLimiterPenalize?.();
  restoreRateLimiterPenalize = null;
});

/**
 * A server error stays a server error, even when it announces a wait.
 *
 * RFC 9110 §15.6.4 makes 503 mean "this endpoint cannot serve you right now",
 * which is an OUTAGE, not a quota verdict: the fix belongs to every model on the
 * host, not to the one credential that happened to dial it. So a 5xx answers on
 * the outage radius — the model breaker — even when it carries a `Retry-After`
 * header or a retry code in the body (`RetryLater`, `ThrottlingException`, …).
 * The stated number is still worth having, so it survives as a cooldown FLOOR
 * (never as a hard trip), and the whole class remains switchable by the
 * `counting.serverErrors` row an operator can turn off.
 *
 * These cases drive the mock provider through the real orchestrator, so the
 * classification is proven to reach the three decisions that matter: the rung is
 * accounted on the MODEL radius (`scope: 'model'`) rather than as a verdict on
 * one credential, the local request-shaper is not fed, and a stated wait longer
 * than the in-place budget fails over instead of holding the client for it.
 */
function makeConfig(failureThreshold = 2): RouterConfig {
  return {
    port: 3000,
    host: '127.0.0.1',
    baselineModel: 'primary-plus',
    fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: true },
    circuitBreaker: { enabled: true, failureThreshold },
    retry: {
      enabled: true,
      inplace: { enabled: true, maxAttempts: 1, backoffMs: 1, jitterMs: 0 },
      failover: { enabled: true, tierCrossPolicy: 'allow_escalate' },
    },
    models: [
      { id: 'primary-plus', provider: 'mock', upstreamModel: 'primary-plus', tier: 'plus', priority: 1, isDefaultInTier: true, pricing: { input: 3, cacheRead: 0.3, output: 15 } },
      { id: 'secondary-plus', provider: 'mock', upstreamModel: 'secondary-plus', tier: 'plus', priority: 2, pricing: { input: 3, cacheRead: 0.3, output: 15 } },
    ],
  } as RouterConfig;
}

/** Wraps the rate-limiter singleton so every shaping call is recorded. */
function spyOnShaping(): { calls: Array<{ subject: string; ms: number }>; restore: () => void } {
  const calls: Array<{ subject: string; ms: number }> = [];
  const limiter = getRateLimiter();
  const originalPenalize = limiter.penalize.bind(limiter);
  (limiter as any).penalize = (subject: string, ms: number) => {
    calls.push({ subject, ms });
    originalPenalize(subject, ms);
  };
  const restore = () => {
    (limiter as any).penalize = originalPenalize;
  };
  return { calls, restore };
}

/**
 * BOTH shaping subjects a credential × model verdict can name: the credential
 * subject and its credential × model subject. A negative assertion has to cover
 * both, or a model-credential-scoped cooldown a plain 429 writes would slip
 * past it unnoticed.
 */
function shapingSubjects(): string[] {
  return [
    credentialSubject('mock', 'aa11bb22'),
    credentialModelSubject('mock', 'aa11bb22', 'primary-plus'),
  ];
}

describe('Server error with a stated wait — outage radius, never a throttle', () => {
  it('keeps a short-waiting 503 out of the shaper and retries it in place', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, true);
    // A real credential chain gives the call a selection prefix — without it
    // there is no credential subject to prove the shaper stayed silent.
    registry.refreshCredentialChain('mock', [
      { keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' },
    ]);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const shaping = spyOnShaping();
    restoreRateLimiterPenalize = shaping.restore;

    const result = await processIR(orchestrator, {
      model: 'plus',
      messages: [{ role: 'user', content: 'ping' }],
      __simulate_error_model__: 'primary-plus',
      __simulate_status__: 503,
      __simulate_code__: 'RetryLater',
      __simulate_retry_after__: 1,
      __simulate_fail_times__: 1,
    } as any);

    // The wait fits the in-place budget, so the SAME model-credential tuple still serves the turn.
    assert.equal(result.modelUsed, 'primary-plus');
    assert.equal(result.failoverOccurred, false);
    assert.equal(result.inplaceRetries, 1);

    // Outage, not quota: the local per-credential shaper is fed only by a
    // RATE_LIMITED diagnosis, and a 503 must not reach it.
    assert.ok(
      !shaping.calls.some((c) => shapingSubjects().includes(c.subject)),
      `a 5xx must not shape the credential, got ${JSON.stringify(shaping.calls)}`
    );

    // A retried-away attempt leaves no ladder rung even though the class counts.
    assert.equal(
      registry.getCircuitBreakerManager().getModelCredentialBreaker('primary-plus', 'aa11bb22'),
      undefined
    );
    const sentinel = registry.getCircuitBreakerManager().getModelCredentialBreaker('primary-plus', '')!.getSnapshot();
    assert.equal(sentinel.consecutiveFailures, 0);
    assert.equal(sentinel.totalFailures, 0);
  });

  it('fails over a 503 whose stated wait exceeds the in-place budget', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, true);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());

    const result = await processIR(orchestrator, {
      model: 'plus',
      messages: [{ role: 'user', content: 'ping' }],
      __simulate_error_model__: 'primary-plus',
      __simulate_status__: 503,
      __simulate_code__: 'RetryLater',
      __simulate_retry_after__: 45,
    } as any);

    // The gateway never holds the client for an outage window it cannot verify:
    // the request moves on, and the wait rides as a cooldown floor instead
    // (proven by the floor case below).
    assert.equal(result.modelUsed, 'secondary-plus');
    assert.equal(result.inplaceRetries, 0);
  });

  it('counts a 503 that only SAYS it is throttled, on the outage radius', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, true);
    registry.refreshCredentialChain('mock', [
      { keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' },
    ]);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const shaping = spyOnShaping();
    restoreRateLimiterPenalize = shaping.restore;

    // No Retry-After: the body wording is the whole claim. A declared 5xx closes
    // the prose gate, so this is one ordinary server error.
    const payload = {
      model: 'plus',
      messages: [{ role: 'user', content: 'ping' }],
      __simulate_error_model__: 'primary-plus',
      __simulate_status__: 503,
      __simulate_message__: 'Too many requests, please try again later',
    } as any;
    const result = await processIR(orchestrator, payload);

    assert.equal(result.modelUsed, 'secondary-plus');
    // A second identical failure so the rung TRIPS: a trip record is what shows
    // which class charged the model, not merely that something was counted.
    assert.equal((await processIR(orchestrator, payload)).modelUsed, 'secondary-plus');
    assert.ok(
      !shaping.calls.some((c) => shapingSubjects().includes(c.subject)),
      `prose on a 5xx must not shape the credential, got ${JSON.stringify(shaping.calls)}`
    );

    const mgr = registry.getCircuitBreakerManager();
    // A known credential chain covers exactly its tuples, so the outage lands on
    // that tuple but is ACCOUNTED on the model radius: the rung reads "this model
    // is down", which is what a 503 announces — never a quota verdict on the key.
    const rungs = mgr.snapshotsWithModelCredentials().filter((s) => s.modelId === 'primary-plus');
    assert.equal(
      rungs.length,
      1,
      `expected the outage on one tuple only, got ${JSON.stringify(rungs.map((r) => r.keyHashPrefix))}`
    );
    const snap = rungs[0];
    // Two failures trip the statistical ladder, filed as an outage — the class an operator can
    // switch off with counting.serverErrors.enabled, cooled on the ladder's own
    // default rather than on a wait the body quoted.
    assert.equal(snap.state, 'OPEN');
    assert.equal(snap.scope, 'model', 'an outage is accounted on the model radius');
    assert.equal(snap.consecutiveFailures, 2);
    assert.equal(snap.category, 'SERVICE_UNAVAILABLE');
    assert.equal(snap.reasonCode, 'breaker.consecutive');
    assert.equal(snap.currentCooldownMs, 30_000);
  });

  it('honors the stated wait as a floor on the model-scoped cooldown', async () => {
    const config = makeConfig(1);
    const registry = new ProviderRegistry(config, true);
    registry.refreshCredentialChain('mock', [
      { keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' },
    ]);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const shaping = spyOnShaping();
    restoreRateLimiterPenalize = shaping.restore;

    const result = await processIR(orchestrator, {
      model: 'plus',
      messages: [{ role: 'user', content: 'ping' }],
      __simulate_error_model__: 'primary-plus',
      __simulate_status__: 503,
      __simulate_retry_after__: 45,
    } as any);

    assert.equal(result.modelUsed, 'secondary-plus');

    const mgr = registry.getCircuitBreakerManager();
    const rungs = mgr.snapshotsWithModelCredentials().filter((s) => s.modelId === 'primary-plus');
    assert.equal(
      rungs.length,
      1,
      `expected the outage on one tuple only, got ${JSON.stringify(rungs.map((r) => r.keyHashPrefix))}`
    );
    const snap = rungs[0];
    assert.equal(snap.state, 'OPEN');
    assert.equal(snap.scope, 'model', 'a stated wait on a 5xx stays an outage verdict');
    assert.equal(snap.category, 'SERVICE_UNAVAILABLE');
    // The provider asked for 45s and the ladder would have guessed far less, so
    // the stated wait floors the cooldown ...
    assert.equal(snap.currentCooldownMs, 45_000);
    // ... WITHOUT the verdict being about the credential that dialed it: the
    // shaper never saw this fault, and the sibling model that absorbed the
    // failover stays warm. An outage cools a model, not a key.
    assert.ok(
      !shaping.calls.some((c) => shapingSubjects().includes(c.subject)),
      `a 5xx with a stated wait must not shape the credential, got ${JSON.stringify(shaping.calls)}`
    );
    const served = mgr.snapshotsWithModelCredentials().find((s) => s.modelId === 'secondary-plus');
    assert.equal(served?.state, 'CLOSED', 'a 503 on one model must not cool everything the key serves');
  });

  it('releases the client the moment it aborts a stated-wait sleep', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, true);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const controller = new AbortController();

    // A 429 whose wait sits exactly at the in-place budget: the gateway does
    // sleep it, but a client that hangs up must not leave a timer holding it.
    const abortTimer = setTimeout(() => controller.abort(), 30);
    const started = Date.now();
    let thrown: unknown;
    try {
      await processIR(
        orchestrator,
        {
          model: 'plus',
          messages: [{ role: 'user', content: 'ping' }],
          __simulate_error_model__: 'primary-plus',
          __simulate_status__: 429,
          __simulate_retry_after__: 2,
          __simulate_fail_times__: 1,
        } as any,
        { signal: controller.signal } as any,
      );
    } catch (e) {
      thrown = e;
    } finally {
      clearTimeout(abortTimer);
    }
    const elapsed = Date.now() - started;

    assert.ok(
      thrown instanceof ClientAbortedError,
      `the hang-up must surface as ClientAbortedError, got ${String(thrown)}`
    );
    assert.ok(
      elapsed < 1_500,
      `abort must interrupt the stated 2s wait, waited ${elapsed}ms`
    );
    // Hanging up mid-wait is a client fact, not upstream evidence: the breaker
    // must not charge the model for a request the client cancelled.
    assert.ok(
      !registry
        .getCircuitBreakerManager()
        .snapshotsWithModelCredentials()
        .some((s) => s.modelId === 'primary-plus' && s.totalFailures > 0),
      'an aborted wait must not count as a model failure'
    );
  });

  it('keeps a 529 overload out of the shaper even when its body says too many requests', async () => {
    // Anthropic answers 529 for an overloaded engine, and an overload body can
    // carry throttling vocabulary. That wording must not re-classify a declared
    // 5xx as RATE_LIMITED: the verdict is an outage on the model radius, not a
    // quota verdict on the credential that happened to dial it.
    const config = makeConfig();
    const registry = new ProviderRegistry(config, true);
    registry.refreshCredentialChain('mock', [
      { keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' },
    ]);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const shaping = spyOnShaping();
    restoreRateLimiterPenalize = shaping.restore;

    const result = await processIR(orchestrator, {
      model: 'plus',
      messages: [{ role: 'user', content: 'ping' }],
      __simulate_error_model__: 'primary-plus',
      __simulate_status__: 529,
      __simulate_message__: 'Overloaded: too many requests for this engine',
      __simulate_retry_after__: 1,
      __simulate_fail_times__: 1,
    } as any);

    assert.equal(result.modelUsed, 'primary-plus');
    assert.equal(result.inplaceRetries, 1);
    assert.ok(
      !shaping.calls.some((c) => shapingSubjects().includes(c.subject)),
      `a 529 must not shape the credential, got ${JSON.stringify(shaping.calls)}`
    );
  });

  it('still puts a real 429 on the throttle path (control)', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, true);
    registry.refreshCredentialChain('mock', [
      { keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' },
    ]);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const shaping = spyOnShaping();
    restoreRateLimiterPenalize = shaping.restore;

    const result = await processIR(orchestrator, {
      model: 'plus',
      messages: [{ role: 'user', content: 'ping' }],
      __simulate_error_model__: 'primary-plus',
      __simulate_status__: 429,
      __simulate_retry_after__: 1,
      __simulate_fail_times__: 1,
    } as any);

    assert.equal(result.modelUsed, 'primary-plus');
    assert.equal(result.inplaceRetries, 1);
    // The mirror image of case 1: 429 is quota, so the credential that hit it is
    // shaped and the credential × model subject carries the wait. A plain 429 names ONE model's window
    // (tripScope 'model_credential'), so the cooldown lands on the credential × model subject and
    // the same credential's other models stay admissible.
    assert.ok(
      shaping.calls.some(
        (c) => c.subject === credentialModelSubject('mock', 'aa11bb22', 'primary-plus') && c.ms >= 1_000
      ),
      `expected penalize on the credential × model subject, got ${JSON.stringify(shaping.calls)}`
    );
  });
});
