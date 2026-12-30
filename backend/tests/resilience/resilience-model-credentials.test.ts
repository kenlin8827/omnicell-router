import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CredentialStateStore } from '../../src/resilience/credential-state.js';
import { BreakerStateStore } from '../../src/resilience/breaker-state.js';
import { CircuitBreakerManager } from '../../src/resilience/circuit-breaker-manager.js';
import { ErrorClassifier, UpstreamError } from '../../src/resilience/error-classifier.js';
import { ActiveHealthProber, type ProberTargetResolver } from '../../src/resilience/health-prober.js';
import { clampProbeIntervalMs, DEFAULT_PROBE_INTERVAL_MS } from '../../src/utils/probe-interval.js';
import { FailureEventLog, getFailureEventLog, setFailureEventLogForTests } from '../../src/observability/failure-events.js';
import type { CredentialPaths } from '../../src/opencode/credentials/paths.js';
import type { ChatCompletionRequest, ChatCompletionResponse } from '../../src/types/openai.js';
import type { ModelRegistration } from '../../src/config/types.js';
import type { CallCredential } from '../../src/opencode/credentials/types.js';
import type { CircuitBreakerConfig, ErrorDiagnosis } from '../../src/resilience/types.js';

/**
 * The resilience CORE: model-credential breakers keyed
 * (modelId x credentialKeyHashPrefix), classifier tripScope, SUSPECT credential
 * flags, model aggregation, prober per-model budget.
 *
 * State root is sandboxed the same way the credential tests sandbox theirs —
 * the operator's ~/.omnicell-router is never touched.
 */

function sandboxPaths(): CredentialPaths {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-model-credentials-'));
  const ocrHome = path.join(dir, 'ocr-home');
  return {
    configDir: path.join(dir, 'config', 'opencode'),
    dataDir: path.join(dir, 'data', 'opencode'),
    authJsonPath: path.join(dir, 'data', 'opencode', 'auth.json'),
    opencodeDbPath: path.join(dir, 'data', 'opencode', 'opencode.db'),
    installedVersionPath: path.join(dir, 'config', 'opencode', 'installed.version'),
    ocrHome,
    serviceJsonCandidates: [path.join(dir, 'config', 'opencode', 'service.json')],
  };
}

const CELL_CFG: CircuitBreakerConfig = {
  enabled: true,
  failureThreshold: 3,
  initialCooldownMs: 1000,
  quotaCooldownMs: 60_000,
};

/** Fixed clock, advanced by hand — no sleeping in resilience tests. */
function makeClock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

function makeManager(cfg: CircuitBreakerConfig = CELL_CFG, clock = makeClock(), store?: CredentialStateStore) {
  const paths = sandboxPaths();
  const credentialState = store ?? new CredentialStateStore({ paths, now: clock.now });
  const manager = new CircuitBreakerManager(cfg, clock.now, credentialState);
  return { manager, credentialState, paths, clock };
}

function model(id: string, provider: string): ModelRegistration {
  return {
    id,
    provider,
    upstreamModel: id.split('/')[1] ?? id,
    tier: 'plus',
    pricing: { input: 1, output: 2, cacheRead: 0.1 },
  };
}

const diagnosis = (over: Partial<ErrorDiagnosis> = {}): ErrorDiagnosis => ({
  category: 'RATE_LIMITED',
  isRetriable: true,
  isInPlaceRetriable: false,
  shouldTripBreaker: true,
  hardTrip: true,
  // Realistic hard-429 shape: the manager gate re-derives hard/counted from
  // retryAfterSeconds vs trip.rateLimit.hardTripAboveMs (2000ms default), and
  // the hard-trip length from Retry-After — minCooldownMs is only a
  // statistical-path floor, never a hard-trip duration anymore.
  retryAfterSeconds: 60,
  minCooldownMs: 60_000,
  reason: 'test diagnosis',
  ...over,
});

// ─── (a) classifier tripScope table ─────────────────────────────────────────

function stamped(status: number, message: string, keyHashPrefix?: string, extra: Record<string, unknown> = {}): UpstreamError {
  const err = new UpstreamError({ message, status, provider: 'p', modelId: 'p/m1', ...extra });
  if (keyHashPrefix) (err as { usedCredentialKeyHashPrefix?: string }).usedCredentialKeyHashPrefix = keyHashPrefix;
  return err;
}

describe('(a) classifier tripScope + credentialSuspect table', () => {
  const K = 'aaaaaaaaaaaa';

  it('QUOTA 402 -> provider_credential, and NOT suspect (quota recovers on its own)', () => {
    const d = ErrorClassifier.classify(stamped(402, 'insufficient_quota', K), 'p/m1', 'p');
    expect(d.category).toBe('QUOTA_EXHAUSTED');
    expect(d.tripScope).toBe('provider_credential');
    expect(d.credentialSuspect).toBeUndefined();
  });

  it('AUTH 401 -> provider_credential + credentialSuspect', () => {
    const d = ErrorClassifier.classify(stamped(401, 'invalid_api_key', K), 'p/m1', 'p');
    expect(d.category).toBe('AUTHENTICATION_ERROR');
    expect(d.tripScope).toBe('provider_credential');
    expect(d.credentialSuspect).toBe(true);
  });

  it('RATE_LIMITED 429 -> model-credential (per-model RPM window), Retry-After still honored', () => {
    const d = ErrorClassifier.classify(stamped(429, 'requests per minute exceeded', K, { retryAfterSeconds: 3600 }), 'p/m1', 'p');
    expect(d.category).toBe('RATE_LIMITED');
    expect(d.tripScope).toBe('model_credential');
    expect(d.minCooldownMs).toBe(3_600_000);
    expect(d.credentialSuspect).toBeUndefined();
  });

  it('RATE_LIMITED time-window wording never widens the radius — wording is not evidence', () => {
    // A model-scoped daily cap and a key-scoped one read identically; only
    // credential-level escalation (several distinct models throttled inside the
    // window, circuit-breaker-manager) can widen a plain 429.
    const weekly = ErrorClassifier.classify(
      stamped(429, 'You have hit your weekly limit, resets at 9pm', K, { retryAfterSeconds: 3600 }),
      'p/m1',
      'p',
    );
    expect(weekly.tripScope).toBe('model_credential');
    expect(weekly.hardTrip).toBe(true); // the stated wait is still honored, on the model-credential
    expect(weekly.credentialSuspect).toBeUndefined();
    const daily = ErrorClassifier.classify(stamped(429, 'daily limit of 100 requests exceeded', K), 'p/m1', 'p');
    expect(daily.tripScope).toBe('model_credential');
    // The same fact in Chinese must land on the same radius (no wording asymmetry).
    const cn = ErrorClassifier.classify(stamped(429, '今日次数已达上限', K), 'p/m1', 'p');
    expect(cn.tripScope).toBe('model_credential');
  });

  it('credential-budget ceilings name the account, not a time window -> QUOTA_EXHAUSTED provider_credential', () => {
    // Three shapes that used to fall through and cool NOTHING: an OpenAI org
    // spend cap (429), an Anthropic empty balance (400) and a CN 余额不足 (429).
    const billing = ErrorClassifier.classify(stamped(429, 'Billing hard limit has been reached', K), 'p/m1', 'p');
    expect(billing.category).toBe('QUOTA_EXHAUSTED');
    expect(billing.tripScope).toBe('provider_credential');
    const credit = ErrorClassifier.classify(
      stamped(400, 'Your credit balance is too low to access the API', K),
      'p/m1',
      'p',
    );
    expect(credit.category).toBe('QUOTA_EXHAUSTED');
    expect(credit.tripScope).toBe('provider_credential');
    const cn = ErrorClassifier.classify(stamped(429, '余额不足，请充值', K), 'p/m1', 'p');
    expect(cn.category).toBe('QUOTA_EXHAUSTED');
    expect(cn.tripScope).toBe('provider_credential');
    // Same fact in the other shapes vendors actually send: an arrears code
    // (Alibaba DashScope 400 `Arrearage`, en + zh), an account balance stated
    // as a sentence or a bare code (Moonshot / MiniMax), and a 403 欠费 stop.
    for (const [status, message] of [
      [400, '{"code":"Arrearage","message":"Access denied, please make sure your account is in good standing."}'],
      [400, '{"code":"Arrearage","message":"账户已欠费，请充值后重试"}'],
      [429, '{"error":{"message":"Your account balance is insufficient"}}'],
      [429, '{"base_resp":{"status_code":1008,"status_msg":"insufficient_balance"}}'],
      [403, '{"message":"账户已欠费"}'],
    ] as [number, string][]) {
      const d = ErrorClassifier.classify(stamped(status, message, K), 'p/m1', 'p');
      expect(d.category).toBe('QUOTA_EXHAUSTED');
      expect(d.tripScope).toBe('provider_credential');
    }
    // A generic "exceeded your current quota" without a money/credit token stays
    // a throttle on the model-credential: Gemini's free-tier daily cap speaks the same words
    // as a project quota, so wording alone must not reach the credential.
    const generic = ErrorClassifier.classify(
      stamped(429, 'You exceeded your current quota, please check your plan and billing details.', K),
      'p/m1',
      'p',
    );
    expect(generic.category).toBe('RATE_LIMITED');
    expect(generic.tripScope).toBe('model_credential');
  });

  it('5xx / network jitter -> model', () => {
    const five = ErrorClassifier.classify(stamped(503, 'bad gateway', K), 'p/m1', 'p');
    expect(five.category).toBe('SERVICE_UNAVAILABLE');
    expect(five.tripScope).toBe('model');
    const net = ErrorClassifier.classify(stamped(0, 'socket hang up', K), 'p/m1', 'p');
    expect(net.tripScope).toBe('model');
  });

  it('host-level connection failure (DNS / refused / TLS) -> provider', () => {
    const dns = ErrorClassifier.classify(stamped(0, 'fetch failed (ENOTFOUND)', K), 'p/m1', 'p');
    expect(dns.category).toBe('SERVICE_UNAVAILABLE');
    expect(dns.tripScope).toBe('provider');
    expect(dns.usedKeyHashPrefix).toBe(K); // attribution rides along, never narrows
    expect(dns.hardTrip).toBe(false); // statistical evidence only
    const refused = ErrorClassifier.classify(stamped(0, 'fetch failed (ECONNREFUSED)', K), 'p/m1', 'p');
    expect(refused.tripScope).toBe('provider');
    const tls = ErrorClassifier.classify(stamped(0, 'self-signed certificate in chain', K), 'p/m1', 'p');
    expect(tls.tripScope).toBe('provider');
  });

  it('unclassified -> model-credential (Decision 6: under-cool rather than over-cool)', () => {
    const d = ErrorClassifier.classify(new Error('something nobody recognizes'), 'p/m1', 'p');
    expect(d.category).toBe('UNKNOWN');
    expect(d.tripScope).toBeUndefined(); // chain-less: no attribution, no scope stamp
    const attributed = ErrorClassifier.classify(
      Object.assign(new Error('something nobody recognizes'), { usedCredentialKeyHashPrefix: K }),
      'p/m1',
      'p'
    );
    expect(attributed.category).toBe('UNKNOWN');
    expect(attributed.tripScope).toBe('model_credential');
  });

  it('CLIENT_ERROR -> no trip at all, even under attribution', () => {
    const d = ErrorClassifier.classify(
      stamped(400, 'context_length_exceeded: this prompt is too long', K),
      'p/m1',
      'p'
    );
    expect(d.category).toBe('CLIENT_ERROR');
    expect(d.shouldTripBreaker).toBe(false);
    expect(d.tripScope).toBeUndefined();
  });

  // The legacy guarantee: with no credential attribution the diagnosis is
  // field-for-field what pre-P3 produced — same keys, same values. With
  // attribution the ONLY additions are the new blast-radius fields.
  const legacyCases: Array<[string, number, string, string | undefined]> = [
    ['quota', 402, 'insufficient_quota', 'provider_credential'],
    ['auth', 401, 'invalid_api_key', 'provider_credential'],
    ['rate', 429, 'too many requests', 'model_credential'],
    ['rate-weekly', 429, 'weekly limit reached', 'model_credential'],
    ['outage', 503, 'bad gateway', 'model'],
    ['unknown', 403, 'forbidden', 'model_credential'],
    ['client', 400, 'context_length_exceeded', undefined],
  ];

  it.each(legacyCases)('chain-less %s error keeps byte-identical model-level semantics', (_label, status, message, scope) => {
    const plain = ErrorClassifier.classify(stamped(status, message), 'p/m1', 'p');
    expect('tripScope' in plain).toBe(false);
    expect('credentialSuspect' in plain).toBe(false);
    expect('usedKeyHashPrefix' in plain).toBe(false);

    const attributed = ErrorClassifier.classify(stamped(status, message, 'bbbbbbbbbbbb'), 'p/m1', 'p');
    const plainKeys = Object.keys(plain);
    const added = Object.keys(attributed).filter((k) => !plainKeys.includes(k));
    // The stamp rides only on trip-bearing diagnoses (CLIENT_ERROR never trips
    // and never carries blast radius, so it stays stamp-free).
    const expectedAdded = scope
      ? ['tripScope', 'usedKeyHashPrefix', ...(status === 401 ? ['credentialSuspect'] : [])].sort()
      : [];
    expect(added.sort()).toEqual(expectedAdded);
    expect(attributed.tripScope).toBe(scope);
    if (scope) expect(attributed.usedKeyHashPrefix).toBe('bbbbbbbbbbbb');
    for (const key of plainKeys as Array<keyof ErrorDiagnosis>) {
      if (key === 'rawError') continue;
      expect(attributed[key]).toEqual(plain[key]);
    }
  });
});

// ─── (b) model-credential trip isolation ────────────────────────────────────────────────

describe('(b) model-credential trips are isolated per (model x credential)', () => {
  it('a model-credential trip on X/K1 leaves X/K2 and Y/K1 and every other tuple untouched', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.registerModel(model('p/y', 'p'));

    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model_credential' }), 'p', 'K1');

    expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getState()).toBe('OPEN');
    expect(manager.canExecuteScoped('p/x', 'K2').allowed).toBe(true);
    expect(manager.canExecuteScoped('p/y', 'K1').allowed).toBe(true); // model-specific independence
    expect(manager.getModelCredentialBreaker('p/x', '')?.getState() ?? 'CLOSED').toBe('CLOSED'); // sentinel tuple never cooled by a credential fault
    expect(manager.canExecute('p/x').allowed).toBe(true);

    const agg = manager.modelAvailability('p/x', ['K1', 'K2']);
    expect(agg.available).toBe(true);
    expect(agg.openPrefixes).toEqual(['K1']);
  });

  it('a soft no-chain model-scope failure accumulates on the sentinel tuple', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    const soft = diagnosis({ hardTrip: false, category: 'SERVICE_UNAVAILABLE' });

    // Model-scope fan-out without a chain: no materialized tuples and no
    // chain prefixes means the failure degenerates to the sentinel '' tuple.
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model', ...soft }), 'p', 'K1');

    expect(manager.getModelCredentialBreaker('p/x', '')?.getState()).toBe('CLOSED'); // threshold not reached yet
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model', ...soft }), 'p', 'K1');
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model', ...soft }), 'p', 'K1');
    expect(manager.getModelCredentialBreaker('p/x', '')?.getState()).toBe('OPEN'); // sentinel ladder tripped at threshold
    expect(manager.getModelCredentialBreaker('p/x', 'K1')).toBeUndefined(); // attribution never materializes a K1 tuple on a model-scope fan-out
  });
});

// ─── (c) credential expansion ──────────────────────────────────────────────────────

describe('(c) provider credential scope cools the whole provider credential, not the model', () => {
  it('quota on K1 opens every K1 model-credential, K2 stays alive, model available via K2', () => {
    const { manager, credentialState } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.registerModel(model('p/y', 'p'));
    manager.registerModel(model('q/z', 'q')); // other provider must not care

    manager.recordFailureScoped('p/x', diagnosis({ category: 'QUOTA_EXHAUSTED', tripScope: 'provider_credential' }), 'p', 'K1');

    expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getState()).toBe('OPEN');
    expect(manager.getModelCredentialBreaker('p/y', 'K1')?.getState()).toBe('OPEN'); // never-used model, still covered
    expect(manager.canExecuteScoped('p/y', 'K1').allowed).toBe(false);
    expect(manager.canExecuteScoped('p/x', 'K2').allowed).toBe(true);
    expect(manager.canExecute('p/x').allowed).toBe(true); // the sentinel tuple is untouched by a provider-credential-scoped trip

    const agg = manager.modelAvailability('p/x', ['K1', 'K2']);
    expect(agg.available).toBe(true);
    expect(agg.openPrefixes).toEqual(['K1']);
    // Provider credential scope did not spread to another provider's model-credential breakers.
    expect(manager.getModelCredentialBreaker('q/z', 'K1')).toBeUndefined();
    expect(credentialState.list()).toEqual([]); // quota is NOT suspect
  });

  it('a provider credential with every credential down takes the model down through the aggregate', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    const providerCredentialDiagnosis = diagnosis({ category: 'QUOTA_EXHAUSTED', tripScope: 'provider_credential' });
    manager.recordFailureScoped('p/x', providerCredentialDiagnosis, 'p', 'K1');
    manager.recordFailureScoped('p/x', providerCredentialDiagnosis, 'p', 'K2');

    const agg = manager.modelAvailability('p/x', ['K1', 'K2']);
    expect(agg.available).toBe(false);
    expect(agg.openPrefixes).toEqual(['K1', 'K2']);
    expect(manager.canExecuteScoped('p/x', 'K1').allowed).toBe(false);
  });
});
// ─── (c2) attribution fallback from the diagnosis stamp ─────────────────────

describe('(c2) a provider credential fault with no selection prefix still cools the provider credential', () => {
  it('quota carrying the stamp trips the model-credential even when the caller passes no prefix', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.registerModel(model('p/y', 'p'));

    // Degenerate selection (all-unhealthy / no-session): prefix undefined,
    // but the default credential served the attempt and registry.execute stamped it.
    manager.recordFailureScoped(
      'p/x',
      diagnosis({ category: 'QUOTA_EXHAUSTED', tripScope: 'provider_credential', usedKeyHashPrefix: 'K1' }),
      'p',
      undefined
    );

    expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getState()).toBe('OPEN');
    expect(manager.getModelCredentialBreaker('p/y', 'K1')?.getState()).toBe('OPEN'); // provider-credential-wide via the stamp
    expect(manager.canExecute('p/x').allowed).toBe(true); // the sentinel tuple is untouched by a provider-credential-scoped trip
    expect(manager.canExecuteScoped('p/x', 'K2').allowed).toBe(true);
  });

  it('end-to-end: a stamped 402 classified without a selection prefix lands on the model-credential', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    const d = ErrorClassifier.classify(stamped(402, 'insufficient_quota', 'K1'), 'p/x', 'p');

    manager.recordFailureScoped('p/x', d, 'p', undefined);

    expect(d.usedKeyHashPrefix).toBe('K1');
    expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getState()).toBe('OPEN');
    expect(manager.canExecute('p/x').allowed).toBe(true); // credential fault never touches the sentinel tuple
  });

  it('no stamp and no prefix lands on the sentinel model-credential (the chain-less degeneracy)', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));

    manager.recordFailureScoped('p/x', diagnosis({ category: 'QUOTA_EXHAUSTED', tripScope: 'provider_credential' }), 'p', undefined);

    expect(manager.getModelCredentialBreaker('p/x', 'K1')).toBeUndefined();
    expect(manager.getModelCredentialBreaker('p/x', '')?.getState()).toBe('OPEN'); // the sentinel tuple carries the unattributed trip
    expect(manager.canExecute('p/x').allowed).toBe(false);
  });
});

// ─── (d) model trip via 5xx ────────────────────────────────────────────────

describe('(d) model trip takes every credential out', () => {
  it('an outage with the chain fans out: every tuple trips at threshold and nothing serves', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    // Realistic shape: SERVICE_UNAVAILABLE counts toward the statistical
    // detectors (threshold 3 in CELL_CFG); no hard-trip hatch exists for 5xx.
    // The orchestrator passes the chain prefixes, so the model-scope fan-out
    // covers credentials that never served the failing attempt.
    const outage = diagnosis({ category: 'SERVICE_UNAVAILABLE', tripScope: 'model', hardTrip: false });
    const chainPrefixes = ['K1', 'K2'];

    for (let i = 0; i < 3; i++) {
      manager.recordFailureScoped('p/x', outage, 'p', 'K1', chainPrefixes);
    }

    expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getState()).toBe('OPEN');
    expect(manager.getModelCredentialBreaker('p/x', 'K2')?.getState()).toBe('OPEN'); // created on demand by the fan-out
    const agg = manager.modelAvailability('p/x', chainPrefixes);
    expect(agg.available).toBe(false);
    expect(agg.openPrefixes).toEqual(['K1', 'K2']); // every tuple down = nothing serves
    expect(manager.canExecuteScoped('p/x', 'K2').allowed).toBe(false);
  });

  it('without a chain the model-scope fan-out degenerates to the sentinel tuple', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    const outage = diagnosis({ category: 'SERVICE_UNAVAILABLE', tripScope: 'model', hardTrip: false });

    for (let i = 0; i < 3; i++) {
      manager.recordFailureScoped('p/x', outage, 'p', 'K1');
    }

    // No chain prefixes passed and nothing materialized before the first
    // failure: the fan-out lands on the sentinel '' tuple, never on K1.
    expect(manager.getModelCredentialBreaker('p/x', '')?.getState()).toBe('OPEN');
    expect(manager.getModelCredentialBreaker('p/x', 'K1')).toBeUndefined();
    expect(manager.modelAvailability('p/x', ['K1', 'K2']).available).toBe(true); // no tuple is out
  });
});

// ─── (d2) provider scope: host-level faults cool the whole provider ─────────

describe('(d2) provider scope fans out over every model of the provider, never wider', () => {
  const hostDown = () => diagnosis({ category: 'SERVICE_UNAVAILABLE', tripScope: 'provider', hardTrip: false });

  it('one DNS blip adds one rung per tuple; the threshold trips every model x chain tuple', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.registerModel(model('p/y', 'p'));
    manager.registerModel(model('q/z', 'q')); // other provider must stay untouched
    const chain = ['K1', 'K2'];

    // Equal fan-out accounting: one failed request = one rung on EVERY tuple,
    // and a single blip never trips (threshold 3 absorbs it — no false kill).
    manager.recordFailureScoped('p/x', hostDown(), 'p', 'K1', chain);
    expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getState()).toBe('CLOSED');
    expect(manager.getModelCredentialBreaker('p/y', 'K2')?.getState()).toBe('CLOSED');

    manager.recordFailureScoped('p/x', hostDown(), 'p', 'K1', chain);
    manager.recordFailureScoped('p/x', hostDown(), 'p', 'K1', chain);

    for (const m of ['p/x', 'p/y']) {
      for (const k of chain) {
        expect(manager.getModelCredentialBreaker(m, k)?.getState()).toBe('OPEN');
      }
    }
    expect(manager.modelAvailability('p/x', chain).available).toBe(false);
    expect(manager.modelAvailability('p/y', chain).available).toBe(false);
    expect(manager.modelAvailability('q/z', ['K1']).available).toBe(true); // provider boundary holds
    expect(
      manager.snapshotsWithModelCredentials().find((s) => s.modelId === 'p/y' && s.keyHashPrefix === 'K2')?.scope
    ).toBe('provider');
  });

  it('without a chain the provider fan-out degenerates to each model sentinel', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.registerModel(model('p/y', 'p'));
    for (let i = 0; i < 3; i++) manager.recordFailureScoped('p/x', hostDown(), 'p', 'K1');
    expect(manager.getModelCredentialBreaker('p/x', '')?.getState()).toBe('OPEN');
    expect(manager.getModelCredentialBreaker('p/y', '')?.getState()).toBe('OPEN');
    expect(manager.getModelCredentialBreaker('p/x', 'K1')).toBeUndefined(); // attribution never materializes a tuple
  });

  it('a real classified DNS failure never hard-trips on its own', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    const dns = ErrorClassifier.classify(new Error('fetch failed (ENOTFOUND)'), 'p/x', 'p');
    manager.recordFailureScoped('p/x', dns, 'p');
    expect(manager.getModelCredentialBreaker('p/x', '')?.getState()).toBe('CLOSED');
    expect(manager.getModelCredentialBreaker('p/x', '')?.getSnapshot().consecutiveFailures).toBe(1);
  });

  it('manual provider trip + resetByScope(provider) round-trip across the whole chain', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.registerModel(model('p/y', 'p'));
    manager.registerModel(model('q/z', 'q'));

    const r = manager.tripByScope('provider', { providerId: 'p', chainPrefixes: ['K1', 'K2'] }, { cooldownMs: 60_000 });
    expect(r.affected).toBe(4); // 2 models x 2 chain credentials
    expect(manager.modelAvailability('p/x', ['K1', 'K2']).available).toBe(false);
    expect(manager.modelAvailability('p/y', ['K1', 'K2']).available).toBe(false);
    expect(manager.modelAvailability('q/z', ['K1', 'K2']).available).toBe(true);

    const reset = manager.resetByScope('provider', { providerId: 'p' });
    expect(reset.resetCount).toBe(4);
    expect(manager.modelAvailability('p/x', ['K1', 'K2']).available).toBe(true);
    expect(manager.modelAvailability('p/y', ['K1', 'K2']).available).toBe(true);
  });

  it('resetByScope(provider) without a provider id is a no-op with a message', () => {
    const { manager } = makeManager();
    const r = manager.resetByScope('provider', {});
    expect(r.resetCount).toBe(0);
    expect(r.message).toContain('requires a provider');
  });

  it('a chain-less provider takedown also trips the sentinel when stray model-credential tuples exist', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.registerModel(model('p/y', 'p'));
    // A prior provider-credential trip materialized model-credential tuples, but the provider has
    // no chain — the sentinel stays the chain-less execution path.
    manager.tripByScope('provider_credential', { keyHashPrefix: 'K1', providerId: 'p' }, { cooldownMs: 60_000 });
    manager.resetByScope('provider_credential', { keyHashPrefix: 'K1', providerId: 'p' });

    const r = manager.tripByScope('provider', { providerId: 'p' }, { cooldownMs: 60_000 });
    expect(r.affected).toBe(4); // (K1 + sentinel) x 2 models
    expect(manager.getModelCredentialBreaker('p/x', '')?.getState()).toBe('OPEN');
    expect(manager.getModelCredentialBreaker('p/y', '')?.getState()).toBe('OPEN');
    expect(manager.modelAvailability('p/x', []).available).toBe(false);
    expect(manager.modelAvailability('p/y', []).available).toBe(false);
  });
});

// ─── (e) SUSPECT flag lifecycle ─────────────────────────────────────────────

describe('(e) SUSPECT flag: auth provider-credential-scope marks it, it survives recreation, clear() lifts it', () => {
  it('marks, persists, blocks after the cooldown expires, clears', () => {
    const paths = sandboxPaths();
    const clock = makeClock();
    const store = new CredentialStateStore({ paths, now: clock.now });
    const { manager } = makeManager(CELL_CFG, clock, store);
    manager.registerModel(model('p/x', 'p'));
    manager.registerModel(model('p/y', 'p'));

    const auth = diagnosis({ category: 'AUTHENTICATION_ERROR', tripScope: 'provider_credential', credentialSuspect: true });
    manager.recordFailureScoped('p/x', auth, 'p', 'K1');

    expect(store.list().map((a) => a.providerId + '/' + a.keyHashPrefix)).toEqual(['p/K1']);
    expect(store.isSuspect('p', 'K1')).toBe(true);
    expect(store.isSuspect('p', 'K2')).toBe(false);
    expect(store.isSuspect('q', 'K1')).toBe(false); // composite key, not prefix-only

    // Idempotent: re-marking never duplicates and never re-stamps markedAt.
    const first = store.get('p', 'K1')!.markedAt;
    store.mark('p', 'K1', 'again');
    expect(store.list()).toHaveLength(1);
    expect(store.get('p', 'K1')!.markedAt).toBe(first);

    // SUSPECT is file-backed under the OCR GLOBAL state root, display-safe only.
    const file = path.join(paths.ocrHome, 'suspect-credentials.json');
    expect(fs.existsSync(file)).toBe(true);
    const onDisk = fs.readFileSync(file, 'utf8');
    expect(onDisk).toContain('K1');
    expect(onDisk).not.toMatch(/sk-/);

    // Cooldown expiry un-trips the model-credential breakers — the flag must still refuse service.
    clock.advance(120_000);
    manager.reset(); // simulates a restart-and-untrip world
    const rebound = new CircuitBreakerManager(CELL_CFG, clock.now, new CredentialStateStore({ paths, now: clock.now }));
    rebound.registerModel(model('p/x', 'p'));
    expect(rebound.isSuspect('p/x', 'K1')).toBe(true);
    expect(rebound.canExecuteScoped('p/x', 'K1').allowed).toBe(false);
    expect(rebound.modelAvailability('p/x', ['K1', 'K2'])).toEqual({ available: true, openPrefixes: ['K1'] });

    // Explicit clear (console reconnect / admin REST) is the only way back.
    expect(rebound.getCredentialStateStore().clear('p', 'K1')).toBe(true);
    expect(rebound.isSuspect('p/x', 'K1')).toBe(false);
    expect(rebound.canExecuteScoped('p/x', 'K1').allowed).toBe(true);
    expect(rebound.getCredentialStateStore().clear('p', 'K1')).toBe(false); // idempotent clear
    expect(fs.existsSync(file)).toBe(true);
  });

  it('a corrupt flags file is preserved, never silently replaced', () => {
    const paths = sandboxPaths();
    fs.mkdirSync(paths.ocrHome, { recursive: true });
    const file = path.join(paths.ocrHome, 'suspect-credentials.json');
    fs.writeFileSync(file, '{"version":1,"acc', 'utf8');

    const store = new CredentialStateStore({ paths });
    expect(store.isSuspect('p', 'K1')).toBe(false); // reads as empty, does not throw
    store.mark('p', 'K1', 'dead key');

    const survivors = fs.readdirSync(paths.ocrHome).filter((f) => f.includes('.corrupt.'));
    expect(survivors).toHaveLength(1);
    expect(fs.readFileSync(file, 'utf8')).toContain('K1');
  });

  it('a well-formed flags file with an unknown version is preserved too', () => {
    const paths = sandboxPaths();
    fs.mkdirSync(paths.ocrHome, { recursive: true });
    const file = path.join(paths.ocrHome, 'suspect-credentials.json');
    // Parses cleanly but no reader here understands it: the preserveCorrupt
    // path must fire on the shape branch, not only on the JSON-error branch.
    fs.writeFileSync(file, '{"version":2,"credentials":{}}', 'utf8');

    const store = new CredentialStateStore({ paths });
    expect(store.isSuspect('p', 'K1')).toBe(false); // read as empty, not fatal
    store.mark('p', 'K1', 'dead key');

    const survivors = fs.readdirSync(paths.ocrHome).filter((f) => f.includes('.corrupt.'));
    expect(survivors).toHaveLength(1);
    expect(fs.readFileSync(path.join(paths.ocrHome, survivors[0]), 'utf8')).toContain('"version":2');
    expect(fs.readFileSync(file, 'utf8')).toContain('K1');
  });

  it('a manual credential trip never implies a suspect mark', () => {
    const { manager, credentialState } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.tripProviderCredential('K1', { reason: 'maintenance' }, 'p');
    expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getState()).toBe('OPEN');
    expect(credentialState.list()).toEqual([]);
  });
});

// ─── (f) prober per-model budget ───────────────────────────────────────────

interface ProbeCall {
  modelId: string;
  prefix?: string;
}

function makeResolver(opts: {
  models: ModelRegistration[];
  chains: Record<string, CallCredential[]>;
  failing?: Set<string>; // `${modelId}|${prefix ?? ''}`
}): { resolver: ProberTargetResolver; calls: ProbeCall[] } {
  const calls: ProbeCall[] = [];
  const byId = new Map(opts.models.map((m) => [m.id, m]));
  const resolver: ProberTargetResolver = {
    getModel: (id) => byId.get(id),
    getCredentialChain: (name) => opts.chains[name],
    async execute(_req: ChatCompletionRequest, model: ModelRegistration, _ctx?: unknown, prefix?: string) {
      calls.push({ modelId: model.id, prefix });
      if (opts.failing?.has(`${model.id}|${prefix ?? ''}`)) {
        throw new UpstreamError({ message: 'still down', status: 503, provider: model.provider, modelId: model.id });
      }
      return { id: 'ok', object: 'chat.completion', created: 1, model: model.upstreamModel, choices: [] } as ChatCompletionResponse;
    },
  };
  return { resolver, calls };
}

const chain = (...prefixes: string[]): CallCredential[] =>
  prefixes.map((keyHashPrefix) => ({ keyHashPrefix, label: keyHashPrefix, key: `sk-${keyHashPrefix}` }));

describe('(f) prober probes one representative model-credential per model', () => {
  it('budget 1: a fully tripped model yields exactly one call', () => {
    const clock = makeClock();
    const { manager } = makeManager({ ...CELL_CFG, halfOpenMaxProbes: 1 }, clock);
    const m = model('p/x', 'p');
    manager.registerModel(m);
    for (const prefix of ['K1', 'K2', 'K3']) {
      manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model_credential' }), 'p', prefix);
    }
    clock.advance(120_000); // cooldowns elapsed -> HALF_OPEN, due for probe

    const { resolver, calls } = makeResolver({ models: [m], chains: { p: chain('K1', 'K2', 'K3') } });
    const prober = new ActiveHealthProber(manager, resolver);
    return prober.probeTrippedModels().then(() => {
      expect(calls).toHaveLength(1);
      expect(calls[0]!.modelId).toBe('p/x');
      expect(manager.snapshotsWithModelCredentials().filter((s) => s.keyHashPrefix)).toHaveLength(3);
      // and the probe closed the model-credential it went through (success)
      expect(manager.getModelCredentialBreaker('p/x', calls[0]!.prefix!)?.getState()).toBe('CLOSED');
    });
  });

  it('a tripped model breaker probes through the first live prefix, skipping OPEN and SUSPECT', () => {
    const clock = makeClock();
    const paths = sandboxPaths();
    const store = new CredentialStateStore({ paths, now: clock.now });
    const { manager } = makeManager(CELL_CFG, clock, store);
    const m = model('p/x', 'p');
    manager.registerModel(m);
    // model breaker down with a SHORT cooldown, two model-credentials down with a LONG one,
    // a third credential administratively suspect: only K4 is live when due.
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model', hardTrip: true }), 'p', 'K0');
    const stillCooling = diagnosis({ tripScope: 'model_credential', retryAfterSeconds: 600 }); // hard 429, 600_000ms cooldown
    manager.recordFailureScoped('p/x', stillCooling, 'p', 'K1');
    manager.recordFailureScoped('p/x', stillCooling, 'p', 'K2');
    store.mark('p', 'K3', 'dead key');
    clock.advance(120_000); // model HALF_OPEN; K1/K2 still OPEN; K4 never failed

    const { resolver, calls } = makeResolver({ models: [m], chains: { p: chain('K1', 'K2', 'K3', 'K4') } });
    const prober = new ActiveHealthProber(manager, resolver);
    return prober.probeTrippedModels().then(() => {
      expect(calls.map((c) => c.prefix)).toEqual(['K4']);
      // The probe EXECUTES through K4 (the live representative), but the trial
      // slot belongs to the active sentinel tuple — the outcome closes THAT one
      // (verified recovery; see acquireProbeTrial). K4 never failed, so no K4
      // tuple is created, and K1 was never probed (budget spent).
      expect(manager.getModelCredentialBreaker('p/x', 'K4')).toBeUndefined();
      expect(manager.getModelCredentialBreaker('p/x', '')?.getState()).toBe('CLOSED');
      expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getState()).toBe('OPEN'); // never probed: budget spent
    });
  });

  it('budget 2: two representative credentials per model, never three', () => {
    const clock = makeClock();
    const { manager } = makeManager({ ...CELL_CFG, halfOpenMaxProbes: 2 }, clock);
    const m = model('p/x', 'p');
    manager.registerModel(m);
    for (const prefix of ['K1', 'K2', 'K3']) {
      manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model_credential' }), 'p', prefix);
    }
    clock.advance(120_000);

    const { resolver, calls } = makeResolver({ models: [m], chains: { p: chain('K1', 'K2', 'K3') } });
    const prober = new ActiveHealthProber(manager, resolver);
    return prober.probeTrippedModels().then(() => {
      expect(calls).toHaveLength(2);
      expect(calls.map((c) => c.prefix)).toEqual(['K1', 'K2']);
    });
  });

  it('a suspect model-credential is never probed (no auto-return, Decision 6)', () => {
    const clock = makeClock();
    const paths = sandboxPaths();
    const store = new CredentialStateStore({ paths, now: clock.now });
    const { manager } = makeManager(CELL_CFG, clock, store);
    const m = model('p/x', 'p');
    manager.registerModel(m);
    store.mark('p', 'K1', 'dead key');
    manager.tripModelCredential('p/x', 'K1', { cooldownMs: 1000 }, 'p');
    clock.advance(120_000);

    const { resolver, calls } = makeResolver({ models: [m], chains: { p: chain('K1') } });
    const prober = new ActiveHealthProber(manager, resolver);
    return prober.probeTrippedModels().then(() => {
      expect(calls).toEqual([]);
    });
  });

  it('no model-credential breakers and no chain = today\'s bare model probe', () => {
    const clock = makeClock();
    const { manager } = makeManager(CELL_CFG, clock);
    const m = model('p/x', 'p');
    manager.registerModel(m);
    manager.recordFailure('p/x', diagnosis({ tripScope: undefined, hardTrip: true }), 'p');
    clock.advance(120_000);

    const { resolver, calls } = makeResolver({ models: [m], chains: {} });
    const prober = new ActiveHealthProber(manager, resolver);
    return prober.probeTrippedModels().then(() => {
      expect(calls).toEqual([{ modelId: 'p/x', prefix: undefined }]);
      expect(manager.getModelCredentialBreaker('p/x', '')?.getState()).toBe('CLOSED');
    });
  });
});

// ─── recordProbeFailure: physical fact + active verdict ──────────────────────

describe('recordProbeFailure attribution', () => {
  it('a failed representative probe also cools the credential that served it', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    // K2 holds the trial slot; the ping physically ran through K1 (the live
    // representative of a model-scope trip). Charging only the active tuple left
    // K1 CLOSED, so it was re-picked as representative on every cycle while the
    // console showed nothing but a role:'probe' ledger row.
    manager.recordProbeFailure('p/x', diagnosis({ tripScope: 'model_credential' }), 'p', 'K2', 'K1');
    expect(manager.getModelCredentialBreaker('p/x', 'K2')?.getState()).toBe('OPEN'); // active: its own model-credential-scoped verdict
    expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getState()).toBe('OPEN'); // probe target: the physical record
  });

  it('the model-credential record never doubles a rung the blast radius already delivered', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    const counted = (over: Partial<ErrorDiagnosis>): ErrorDiagnosis =>
      diagnosis({ category: 'SERVICE_UNAVAILABLE', hardTrip: false, retryAfterSeconds: undefined, ...over });
    manager.recordFailureScoped('p/x', counted({ tripScope: 'model_credential' }), 'p', 'K1');
    const rung = (): number => manager.getModelCredentialBreaker('p/x', 'K1')!.getSnapshot().consecutiveFailures;
    expect(rung()).toBe(1);
    // Model scope: the fan-out hands K1 its rung itself, so the probe-target
    // record must be skipped — one failure, one rung.
    manager.recordProbeFailure('p/x', counted({ tripScope: 'model' }), 'p', 'K2', 'K1');
    expect(rung()).toBe(2);
  });

  it('a provider-scope probe verdict never doubles the fan-out rung either', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    const counted = (over: Partial<ErrorDiagnosis>): ErrorDiagnosis =>
      diagnosis({ category: 'SERVICE_UNAVAILABLE', hardTrip: false, retryAfterSeconds: undefined, ...over });
    manager.recordFailureScoped('p/x', counted({ tripScope: 'model_credential' }), 'p', 'K1');
    const rung = (): number => manager.getModelCredentialBreaker('p/x', 'K1')!.getSnapshot().consecutiveFailures;
    expect(rung()).toBe(1);
    manager.recordProbeFailure('p/x', counted({ tripScope: 'provider' }), 'p', 'K2', 'K1');
    expect(rung()).toBe(2); // one fan-out rung, physical record skipped
    expect(manager.getModelCredentialBreaker('p/x', 'K2')).toBeUndefined(); // no chain: active tuple not materialized
  });

  it('a provider-credential-scope probe verdict charges the credential that served it, never the active one', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.registerModel(model('p/y', 'p'));
    // K2 holds the trial slot; the ping physically ran through K1 and got a 401.
    // Charging the active prefix would have cooled K2 across every model it can
    // serve AND marked it SUSPECT (administrative, never self-returning) while
    // K1 — the dead key — stayed selectable.
    manager.recordProbeFailure(
      'p/x',
      diagnosis({ category: 'AUTHENTICATION_ERROR', tripScope: 'provider_credential', credentialSuspect: true }),
      'p',
      'K2',
      'K1'
    );
    expect(manager.isSuspect('p/x', 'K1')).toBe(true); // the culprit is flagged
    expect(manager.isSuspect('p/x', 'K2')).toBe(false); // the active tuple is not
    expect(manager.getModelCredentialBreaker('p/y', 'K1')?.getState()).toBe('OPEN'); // provider-credential-wide on the culprit
    expect(manager.getModelCredentialBreaker('p/y', 'K2')).toBeUndefined(); // active stays model-credential-scoped
    expect(manager.getModelCredentialBreaker('p/x', 'K2')?.getState()).toBe('OPEN'); // ...but its trial slot is released
  });

  it('a sentinel active prefix never turns the physical record into a model-wide fan-out', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    // duePrefix '' is the chain-less sentinel, not a credential: the physical
    // verdict must stay a single model-credential rung on K1 (and no sentinel tuple at all).
    manager.recordProbeFailure('p/x', diagnosis({ tripScope: 'model_credential' }), 'p', '', 'K1');
    expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getSnapshot().consecutiveFailures).toBe(1);
    expect(manager.getModelCredentialBreaker('p/x', '')).toBeUndefined(); // no sentinel tuple materialized
  });
});

// ─── acquireProbeTrial: the consuming probe-admission gate ──────────────────

describe('acquireProbeTrial admission (consuming gate)', () => {
  it('denies while the own tuple is still cooling (nothing due to recover)', () => {
    const clock = makeClock();
    const { manager } = makeManager(CELL_CFG, clock);
    manager.registerModel(model('p/x', 'p'));
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model', hardTrip: true, retryAfterSeconds: 600 }), 'p', 'K0');
    clock.advance(120_000); // within the 600 s cooldown: OPEN, still cooling
    expect(manager.acquireProbeTrial('p/x', 'K0')).toBeUndefined();
    expect(manager.acquireProbeTrial('p/x', undefined)).toBeUndefined();
  });

  it('denies when the only due slot is held by a real canary', () => {
    const clock = makeClock();
    const { manager } = makeManager(CELL_CFG, clock);
    manager.registerModel(model('p/x', 'p'));
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model', hardTrip: true }), 'p', 'K0');
    clock.advance(120_000); // sentinel due (HALF_OPEN after refresh)

    // A real canary consumes the HALF_OPEN slot first — the prober must not
    // double-book the same tuple's single trial slot.
    expect(manager.getModelCredentialBreaker('p/x', '')!.canExecute().allowed).toBe(true);
    expect(manager.acquireProbeTrial('p/x', undefined)).toBeUndefined();
    expect(manager.acquireProbeTrial('p/x', 'K4')).toBeUndefined();
  });

  it('denies when nothing needs recovery (all tuples CLOSED)', () => {
    const clock = makeClock();
    const { manager } = makeManager(CELL_CFG, clock);
    manager.registerModel(model('p/x', 'p'));
    // One counted failure — below the 3-rung threshold, tuple stays CLOSED.
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model_credential', hardTrip: false, retryAfterSeconds: 1 }), 'p', 'K1');
    expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getState()).toBe('CLOSED');
    expect(manager.acquireProbeTrial('p/x', 'K1')).toBeUndefined();
  });

  it('routes a healthy representative pick onto the ACTIVE tuple (own CLOSED must not swallow the trial)', () => {
    const clock = makeClock();
    const { manager } = makeManager(CELL_CFG, clock);
    manager.registerModel(model('p/x', 'p'));
    // K4 took one counted model-credential failure — below threshold, own tuple CLOSED.
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model_credential', hardTrip: false, retryAfterSeconds: 1 }), 'p', 'K4');
    // Set the sentinel DIRECTLY (a model-scope hard trip would blast every
    // existing tuple OPEN — the (d)/(c3) whole-chain contract — and this
    // scenario is about a healthy representative coexisting with an active
    // model tuple, not about the blast radius).
    manager.tripModelCredential('p/x', '', { cooldownMs: 1000 }, 'p');
    clock.advance(120_000); // sentinel due (HALF_OPEN after refresh)

    const trial = manager.acquireProbeTrial('p/x', 'K4');
    // The trial belongs to the active sentinel — NOT to K4's healthy CLOSED
    // tuple (recording there would leave the sentinel HALF_OPEN forever).
    expect(trial?.recordPrefix).toBe('');

    // Deliver the verdict the way probeOne does: success on the active tuple.
    manager.recordSuccessScoped('p/x', trial!.recordPrefix, 'p');
    expect(manager.getModelCredentialBreaker('p/x', '')?.getState()).toBe('CLOSED'); // verified recovery
    expect(manager.getModelCredentialBreaker('p/x', 'K4')?.getSnapshot().consecutiveFailures).toBe(1); // ladder untouched
  });

  it('skips a SUSPECT tuple in the active-tuple scan (the due slot is not burned)', () => {
    const clock = makeClock();
    const paths = sandboxPaths();
    const store = new CredentialStateStore({ paths, now: clock.now });
    const { manager } = makeManager(CELL_CFG, clock, store);
    manager.registerModel(model('p/x', 'p'));
    // K4: healthy representative with its own CLOSED tuple (1 counted rung).
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model_credential', hardTrip: false, retryAfterSeconds: 1 }), 'p', 'K4');
    // K1: tripped AND suspect — planProbes would never pick it.
    store.mark('p', 'K1', 'dead key');
    manager.tripModelCredential('p/x', 'K1', { cooldownMs: 1000 }, 'p');
    // Sentinel set directly.
    manager.tripModelCredential('p/x', '', { cooldownMs: 1000 }, 'p');
    clock.advance(120_000); // all three due (HALF_OPEN after refresh)

    // Probe target is the representative K4; without the SUSPECT skip the scan
    // would set K1's due tuple (its HALF_OPEN slot burned on a credential the
    // plan phase rejects). With the skip, the trial lands on the sentinel.
    const trial = manager.acquireProbeTrial('p/x', 'K4');
    expect(trial?.recordPrefix).toBe('');
    // K1's single HALF_OPEN slot is untouched — a later real canary (or a
    // post-reconnect probe) can still claim it.
    expect(manager.getModelCredentialBreaker('p/x', 'K1')!.canExecute().allowed).toBe(true);
  });

  it('denies a SUSPECT own tuple (own-tuple path mirrors the plan-phase rule)', () => {
    const clock = makeClock();
    const paths = sandboxPaths();
    const store = new CredentialStateStore({ paths, now: clock.now });
    const { manager } = makeManager(CELL_CFG, clock, store);
    manager.registerModel(model('p/x', 'p'));
    store.mark('p', 'K1', 'dead key');
    manager.tripModelCredential('p/x', 'K1', { cooldownMs: 1000 }, 'p');
    clock.advance(120_000); // model-credential cooldown elapsed, but the credential is SUSPECT

    expect(manager.acquireProbeTrial('p/x', 'K1')).toBeUndefined();
  });
});

// ─── operator DISABLED: probes never touch a taken-down credential ─────────

describe('probe admission never touches operator-disabled credentials', () => {
  it('model-credential scan skips a disabled model-credential and probes the enabled sibling instead', () => {
    const clock = makeClock();
    const paths = sandboxPaths();
    const store = new CredentialStateStore({ paths, now: clock.now });
    const { manager } = makeManager(CELL_CFG, clock, store);
    const m = model('p/x', 'p');
    manager.registerModel(m);
    store.disable('p', 'K1', 'operator takedown');
    manager.tripModelCredential('p/x', 'K1', { cooldownMs: 1000 }, 'p');
    manager.tripModelCredential('p/x', 'K2', { cooldownMs: 1000 }, 'p');
    clock.advance(120_000); // both due (HALF_OPEN after refresh)

    const { resolver, calls } = makeResolver({ models: [m], chains: { p: chain('K1', 'K2') } });
    const prober = new ActiveHealthProber(manager, resolver);
    return prober.probeTrippedModels().then(() => {
      // Only the enabled sibling was planned and executed: the disabled K1
      // can never auto-return, so probing it would burn budget for nothing.
      expect(calls.map((c) => c.prefix)).toEqual(['K2']);
      // Verified recovery on K2; the disabled tuple stays active untouched.
      expect(manager.getModelCredentialBreaker('p/x', 'K2')?.getState()).toBe('CLOSED');
      expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getState()).toBe('HALF_OPEN');
    });
  });

  it('skips a DISABLED tuple in the active-tuple scan (the due slot is not burned)', () => {
    const clock = makeClock();
    const paths = sandboxPaths();
    const store = new CredentialStateStore({ paths, now: clock.now });
    const { manager } = makeManager(CELL_CFG, clock, store);
    manager.registerModel(model('p/x', 'p'));
    // K4: healthy representative with its own CLOSED tuple (1 counted rung).
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model_credential', hardTrip: false, retryAfterSeconds: 1 }), 'p', 'K4');
    // K1: tripped AND operator-disabled — the plan phase would never pick it.
    store.disable('p', 'K1', 'operator takedown');
    manager.tripModelCredential('p/x', 'K1', { cooldownMs: 1000 }, 'p');
    // Sentinel set directly.
    manager.tripModelCredential('p/x', '', { cooldownMs: 1000 }, 'p');
    clock.advance(120_000); // all three due (HALF_OPEN after refresh)

    // Probe target is the representative K4; without the DISABLED skip the
    // scan would set K1's due tuple on a credential the operator took down.
    // With it, the trial lands on the sentinel — and K1's HALF_OPEN slot is
    // untouched, claimable by a real canary once the credential is re-enabled.
    const trial = manager.acquireProbeTrial('p/x', 'K4');
    expect(trial?.recordPrefix).toBe('');
    expect(manager.getModelCredentialBreaker('p/x', 'K1')!.canExecute().allowed).toBe(true);
  });

  it('denies a DISABLED own tuple even when it is the only candidate', () => {
    const clock = makeClock();
    const paths = sandboxPaths();
    const store = new CredentialStateStore({ paths, now: clock.now });
    const { manager } = makeManager(CELL_CFG, clock, store);
    manager.registerModel(model('p/x', 'p'));
    store.disable('p', 'K1', 'operator takedown');
    manager.tripModelCredential('p/x', 'K1', { cooldownMs: 1000 }, 'p');
    clock.advance(120_000); // model-credential cooldown elapsed, but the credential is DISABLED

    // Both the own-tuple path and the active scan (same single tuple) deny.
    expect(manager.acquireProbeTrial('p/x', 'K1')).toBeUndefined();
  });

  it('an enabled SUSPECT model-credential is still skipped as before (existing behavior preserved)', () => {
    const clock = makeClock();
    const paths = sandboxPaths();
    const store = new CredentialStateStore({ paths, now: clock.now });
    const { manager } = makeManager(CELL_CFG, clock, store);
    const m = model('p/x', 'p');
    manager.registerModel(m);
    store.mark('p', 'K1', 'dead key'); // SUSPECT, not disabled
    store.disable('p', 'K3', 'operator takedown'); // DISABLED, not suspect
    manager.tripModelCredential('p/x', 'K1', { cooldownMs: 1000 }, 'p');
    manager.tripModelCredential('p/x', 'K2', { cooldownMs: 1000 }, 'p');
    manager.tripModelCredential('p/x', 'K3', { cooldownMs: 1000 }, 'p');
    clock.advance(120_000); // all three due (HALF_OPEN after refresh)

    const { resolver, calls } = makeResolver({ models: [m], chains: { p: chain('K1', 'K2', 'K3') } });
    const prober = new ActiveHealthProber(manager, resolver);
    return prober.probeTrippedModels().then(() => {
      // Only the plain tripped sibling is probed: the SUSPECT rule and the
      // DISABLED rule each exclude their own credential.
      expect(calls.map((c) => c.prefix)).toEqual(['K2']);
    });
  });
});

describe('probe failure ledger (role + outage evidence)', () => {
  it('a failing probe records a role:probe ledger row and re-cools the tuple (no stuck HALF_OPEN)', () => {
    const clock = makeClock();
    const { manager } = makeManager(CELL_CFG, clock);
    const m = model('p/x', 'p');
    manager.registerModel(m);
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model_credential' }), 'p', 'K1');
    clock.advance(120_000); // due for probe

    const { resolver } = makeResolver({ models: [m], chains: { p: chain('K1') }, failing: new Set(['p/x|K1']) });
    const prober = new ActiveHealthProber(manager, resolver);
    const prev = setFailureEventLogForTests(new FailureEventLog());
    return prober.probeTrippedModels()
      .then(() => {
        const rows = getFailureEventLog().list({ model: 'p/x', role: 'probe' });
        expect(rows).toHaveLength(1);
        expect(rows[0]!.errorClass).toBe('SERVICE_UNAVAILABLE'); // the simulated 503

        // Outage evidence: the failed HALF_OPEN trial re-cooled the breaker —
        // OPEN again, and NOT pinned in HALF_OPEN (the pre-timeout livelock).
        const snap = manager.getModelCredentialBreaker('p/x', 'K1')!.getSnapshot();
        expect(snap.state).toBe('OPEN');
      })
      .finally(() => setFailureEventLogForTests(prev));
  });
});

describe('probe sweep interval clamp (shared by both probers)', () => {
  it('clamps to [10 s, 1 h] and falls back on absent / NaN / non-positive input', () => {
    expect(clampProbeIntervalMs(undefined)).toBe(DEFAULT_PROBE_INTERVAL_MS);
    expect(clampProbeIntervalMs(Number.NaN)).toBe(DEFAULT_PROBE_INTERVAL_MS);
    expect(clampProbeIntervalMs(-5)).toBe(DEFAULT_PROBE_INTERVAL_MS);
    expect(clampProbeIntervalMs(1)).toBe(10_000);
    expect(clampProbeIntervalMs(10_000_000)).toBe(3_600_000);
    expect(clampProbeIntervalMs(30_000)).toBe(30_000);
  });
});

// ─── Extras: degeneracy, snapshots, per-model budget ────────────────────────

describe('Extras: single-model-credential degeneracy and snapshot surfaces', () => {
  it('a caller that omits the prefix is byte-identical to the legacy API', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    const noScope = diagnosis({ tripScope: undefined });

    manager.recordFailureScoped('p/x', noScope, 'p');

    expect(manager.getModelCredentialBreaker('p/x', 'K1')).toBeUndefined();
    expect(manager.snapshotsWithModelCredentials().filter((s) => s.keyHashPrefix)).toEqual([]);
    expect(manager.getModelCredentialBreaker('p/x', '')?.getState()).toBe('OPEN'); // hardTrip diagnosis lands on the sentinel tuple
    expect(manager.canExecuteScoped('p/x')).toEqual(manager.canExecute('p/x'));
    expect(manager.canExecuteScoped('p/x').allowed).toBe(false);
    // A success does not un-trip an OPEN breaker — same as recordSuccess(modelId).
    manager.recordSuccessScoped('p/x');
    expect(manager.getModelCredentialBreaker('p/x', '')?.getState()).toBe('OPEN');
    manager.reset('p/x');
    expect(manager.getModelCredentialBreaker('p/x', '')?.getState()).toBe('CLOSED');
    // Empty candidate list = no chain registered = model check alone.
    expect(manager.modelAvailability('p/x', [])).toEqual({ available: true, openPrefixes: [] });
  });

  it('getSummary/getAllSnapshots fold the worst tuple state per model', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.registerModel(model('p/y', 'p'));
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model_credential' }), 'p', 'K1');
    manager.recordFailureScoped('p/y', diagnosis({ tripScope: 'model_credential' }), 'p', 'K2');

    expect(manager.getAllSnapshots()).toHaveLength(2);
    expect(manager.getSummary().total).toBe(2);
    expect(manager.getSummary().tripped).toBe(2); // an OPEN tuple folds its model to OPEN
    expect(manager.snapshotsWithModelCredentials()).toHaveLength(2);
    expect(manager.snapshotsWithModelCredentials().filter((s) => s.keyHashPrefix).map((s) => s.keyHashPrefix).sort()).toEqual(['K1', 'K2']);
  });

  it('getModelCredentialSummary reports ONLY model-credential breakers — the console status `modelCredentials` block', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.registerModel(model('p/y', 'p'));
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model_credential' }), 'p', 'K1');
    manager.recordFailureScoped('p/y', diagnosis({ tripScope: 'model_credential' }), 'p', 'K2');
    manager.recordFailureScoped('p/y', diagnosis({ tripScope: 'model_credential' }), 'p', 'K3');
    manager.resetScoped('p/y', 'K2'); // one model-credential back to CLOSED → split the counts

    const summary = manager.getModelCredentialSummary();
    expect(summary.total).toBe(3);
    expect(summary.tripped).toBe(2);
    expect(summary.healthy).toBe(1);
    expect(summary.halfOpen).toBe(0);
    // Every row carries the credential identity — readers never mix layers.
    expect(summary.breakers.every((s) => s.keyHashPrefix !== undefined)).toBe(true);
    // The model summary is the derived fold of the same tuples.
    expect(manager.getSummary().total).toBe(2);
    expect(manager.getSummary().tripped).toBe(2);
  });

  it('reset(modelId) clears every tuple of the model; resetScoped clears one', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model_credential' }), 'p', 'K1');
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model_credential' }), 'p', 'K2');

    expect(manager.resetScoped('p/x', 'K1').resetCount).toBe(1);
    expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getState()).toBe('CLOSED');
    expect(manager.getModelCredentialBreaker('p/x', 'K2')?.getState()).toBe('OPEN');
    expect(manager.resetScoped('p/x', 'K4').resetCount).toBe(0); // unknown model-credential: no-op

    expect(manager.resetByScope('model', { modelId: 'p/x' }).resetCount).toBe(2); // both tuples of the model
    expect(manager.getModelCredentialBreaker('p/x', 'K2')?.getState()).toBe('CLOSED');
  });
});

// ─── Extras: prober budget is per model, not global ────────────────────────

describe('Extras: prober budget is per model, not global', () => {
  it('two tripped models get one probe each, not one in total', () => {
    const clock = makeClock();
    const { manager } = makeManager(CELL_CFG, clock);
    const x = model('p/x', 'p');
    const y = model('p/y', 'p');
    manager.registerModel(x);
    manager.registerModel(y);
    manager.recordFailureScoped('p/x', diagnosis({ tripScope: 'model_credential' }), 'p', 'K1');
    manager.recordFailureScoped('p/y', diagnosis({ tripScope: 'model_credential' }), 'p', 'K1');
    clock.advance(120_000);

    const { resolver, calls } = makeResolver({
      models: [x, y],
      chains: { p: chain('K1') },
    });
    const prober = new ActiveHealthProber(manager, resolver);
    return prober.probeTrippedModels().then(() => {
      expect(calls.map((c) => `${c.modelId}/${c.prefix}`)).toEqual(['p/x/K1', 'p/y/K1']);
    });
  });
});

// ─── (c3) manual takedowns mirror the fan-out contract ──────────────────────

describe('(c3) a manual model-scope trip takes the WHOLE chain out', () => {
  it('trips every chain tuple even when nothing has failed yet', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));

    // Operator takedown with the full chain — no prior tuples exist.
    const result = manager.trip('p/x', undefined, 'p', ['K1', 'K2']);

    expect(result.affected).toBe(2);
    expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getState()).toBe('OPEN');
    expect(manager.getModelCredentialBreaker('p/x', 'K2')?.getState()).toBe('OPEN');
    expect(manager.canExecuteScoped('p/x', 'K1').allowed).toBe(false);
    expect(manager.modelAvailability('p/x', ['K1', 'K2']).available).toBe(false);
  });

  it('modelAvailability consults the sentinel tuple when the chain is empty', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.trip('p/x', undefined, 'p');
    // A chain-less manual trip lives on the sentinel tuple — it must read out.
    expect(manager.modelAvailability('p/x', []).available).toBe(false);
    expect(manager.modelHealthView('p/x', [])).toBe('unavailable');
  });

  it('an empty chain with a healthy sentinel stays available', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    expect(manager.modelAvailability('p/x', []).available).toBe(true);
  });

  it('a chain-less model takedown trips the sentinel even when stray model-credential tuples exist', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.tripByScope('model_credential', { modelId: 'p/x', keyHashPrefix: 'K1', providerId: 'p' }, { cooldownMs: 60_000 });
    manager.resetByScope('model_credential', { modelId: 'p/x', keyHashPrefix: 'K1' });

    const r = manager.trip('p/x', undefined, 'p'); // no chain known
    expect(r.affected).toBe(2); // stray K1 tuple + the sentinel
    expect(manager.getModelCredentialBreaker('p/x', '')?.getState()).toBe('OPEN');
    expect(manager.modelAvailability('p/x', []).available).toBe(false);
  });
});

// ─── (c4) recovery symmetry: resetByScope restores exactly what the trip touched ──

describe('(c4) recovery symmetry per scope, including the lastScope label round-trip', () => {
  it('model_credential trip → resetByScope(model_credential) restores only that tuple', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.tripByScope('model_credential', { modelId: 'p/x', keyHashPrefix: 'K1', providerId: 'p' }, { cooldownMs: 60_000 });
    manager.tripByScope('model_credential', { modelId: 'p/x', keyHashPrefix: 'K2', providerId: 'p' }, { cooldownMs: 60_000 });

    const r = manager.resetByScope('model_credential', { modelId: 'p/x', keyHashPrefix: 'K1' });
    expect(r.resetCount).toBe(1);
    expect(manager.getModelCredentialBreaker('p/x', 'K1')?.getState()).toBe('CLOSED');
    expect(manager.getModelCredentialBreaker('p/x', 'K2')?.getState()).toBe('OPEN'); // sibling untouched
  });

  it('provider-credential trip → resetByScope(provider_credential) restores every model the trip fanned out to', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.registerModel(model('p/y', 'p'));
    manager.tripProviderCredential('K1', { cooldownMs: 60_000 }, 'p');

    const r = manager.resetByScope('provider_credential', { keyHashPrefix: 'K1' });
    expect(r.resetCount).toBe(2); // p/x and p/y
    expect(manager.canExecuteScoped('p/x', 'K1').allowed).toBe(true);
    expect(manager.canExecuteScoped('p/y', 'K1').allowed).toBe(true);
  });

  it('model trip → resetByScope(model) restores the whole chain and nothing else', () => {
    const { manager } = makeManager();
    manager.registerModel(model('p/x', 'p'));
    manager.registerModel(model('p/y', 'p'));
    manager.tripByScope('model', { modelId: 'p/x', providerId: 'p', chainPrefixes: ['K1', 'K2'] }, { cooldownMs: 60_000 });

    const r = manager.resetByScope('model', { modelId: 'p/x' });
    expect(r.resetCount).toBe(2);
    expect(manager.modelAvailability('p/x', ['K1', 'K2']).available).toBe(true);
    expect(manager.modelAvailability('p/y', ['K1', 'K2']).available).toBe(true); // p/y untouched
  });

  it('the lastScope label survives snapshotsWithModelCredentials and a persisted restart', () => {
    const paths = sandboxPaths('scope-label');
    const clock = makeClock();
    const credentialState = new CredentialStateStore({ paths, now: clock.now });
    const store = new BreakerStateStore({ paths, debounceMs: 3_600_000 });
    const first = new CircuitBreakerManager(CELL_CFG, clock.now, credentialState);
    first.registerModel(model('p/x', 'p'));
    first.attachStateStore(store);

    first.tripByScope('model', { modelId: 'p/x', providerId: 'p', chainPrefixes: ['K1', 'K2'] }, { cooldownMs: 60_000 });
    first.tripByScope('model_credential', { modelId: 'p/x', keyHashPrefix: 'K1', providerId: 'p' }, { cooldownMs: 60_000 }); // re-trips K1 as model-credential
    expect(first.snapshotsWithModelCredentials().find((s) => s.keyHashPrefix === 'K1')?.scope).toBe('model_credential');
    expect(first.snapshotsWithModelCredentials().find((s) => s.keyHashPrefix === 'K2')?.scope).toBe('model');
    store.flush();

    // "Restart": the labels ride the persisted records back into lastScope.
    const store2 = new BreakerStateStore({ paths, debounceMs: 3_600_000 });
    const second = new CircuitBreakerManager(CELL_CFG, clock.now, credentialState);
    second.registerModel(model('p/x', 'p'));
    second.attachStateStore(store2);
    second.restoreState();
    expect(second.snapshotsWithModelCredentials().find((s) => s.keyHashPrefix === 'K1')?.scope).toBe('model_credential');
    expect(second.snapshotsWithModelCredentials().find((s) => s.keyHashPrefix === 'K2')?.scope).toBe('model');
  });

  it('the provider scope label survives a persisted restart too', () => {
    const paths = sandboxPaths();
    const clock = makeClock();
    const credentialState = new CredentialStateStore({ paths, now: clock.now });
    const store = new BreakerStateStore({ paths, debounceMs: 3_600_000 });
    const first = new CircuitBreakerManager(CELL_CFG, clock.now, credentialState);
    first.registerModel(model('p/x', 'p'));
    first.attachStateStore(store);

    first.tripByScope('provider', { providerId: 'p', chainPrefixes: ['K1'] }, { cooldownMs: 60_000 });
    expect(first.snapshotsWithModelCredentials().find((s) => s.keyHashPrefix === 'K1')?.scope).toBe('provider');
    store.flush();

    const store2 = new BreakerStateStore({ paths, debounceMs: 3_600_000 });
    const second = new CircuitBreakerManager(CELL_CFG, clock.now, credentialState);
    second.registerModel(model('p/x', 'p'));
    second.attachStateStore(store2);
    second.restoreState();
    expect(second.snapshotsWithModelCredentials().find((s) => s.keyHashPrefix === 'K1')?.scope).toBe('provider');
  });
});

describe('probe timeout (withTimeout)', () => {
  it('a hanging probe rejects at the deadline and the late settlement is dropped', async () => {
    const { withTimeout } = await import('../../src/resilience/health-prober.js');
    let settled = false;
    const hanging = new Promise<void>((resolve) => setTimeout(() => { settled = true; resolve(); }, 200));
    await expect(withTimeout(hanging, 20)).rejects.toThrow('timed out');
    expect(settled).toBe(false); // the loser has not settled yet; its late resolve is dropped
    await new Promise((r) => setTimeout(r, 250));
    expect(settled).toBe(true); // and when it does, nothing throws
  });

  it('a probe that resolves in time passes through untouched', async () => {
    const { withTimeout } = await import('../../src/resilience/health-prober.js');
    await expect(withTimeout(Promise.resolve('ok'), 1000)).resolves.toBe('ok');
  });
});
