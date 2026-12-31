import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../../src/server.js';
import { resetCredentialStateStoreForTests } from '../../src/resilience/credential-state.js';
import { ErrorClassifier } from '../../src/resilience/error-classifier.js';
import type { RouterConfig } from '../../src/config/types.js';

/**
 * Manual-trip scope on the admin REST surface.
 *
 *   scope 'model'   (default, legacy body)  -> model trip, today's behavior
 *   scope 'provider_credential' (keyHashPrefix) -> every model-credential breaker of one provider credential
 *   scope 'model_credential'    (model + credential)       -> exactly one breaker
 *   scope 'provider' (provider id)             -> every tuple of every model of the provider
 * Historical read-only aliases: 'pair' -> 'model_credential', 'credential' -> 'provider_credential'.
 * plus the explicit SUSPECT clear endpoint. Bad combos keep returning 400.
 *
 * The suspect store is sandboxed through OCR_HOME before the server is built
 * (the default store resolves lazily, never at import time), so the operator's
 * real ~/.omnicell-router is never written.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-model-credentials-rest-'));
const previousOcrHome = process.env.OCR_HOME;
process.env.OCR_HOME = path.join(sandbox, 'ocr-home');
// Owns its home → declares its book-set name (the runner's tripwire name
// `itest` exists only in the runner's own sandbox home).
process.env.OCR_ENV = 'default';
resetCredentialStateStoreForTests();

const config = {
  port: 3000,
  host: '127.0.0.1',
  baselineModel: 'plus-1',
  fallback: { enabled: true, maxRetries: 1, escalateTier: 'plus', injectErrorContext: true },
  circuitBreaker: { enabled: true, failureThreshold: 2 },
  models: [
    {
      id: 'plus-1',
      provider: 'mock',
      upstreamModel: 'plus-1',
      tier: 'plus',
      isDefaultInTier: true,
      pricing: { input: 3.0, cacheRead: 0.75, output: 12.0 },
    },
    {
      id: 'plus-2',
      provider: 'mock',
      upstreamModel: 'plus-2',
      tier: 'plus',
      pricing: { input: 1.0, cacheRead: 0.25, output: 4.0 },
    },
  ],
} as unknown as RouterConfig;

const { app, registry } = createServer(config, true);
const cb = () => registry.getCircuitBreakerManager();
// The scope label is manager-stamped (tuple.lastScope), not part of the
// breaker's own snapshot — read it through the merged model-credential view.
const tupleSnap = (model: string, prefix: string) =>
  cb().snapshotsWithModelCredentials().find((s) => s.modelId === model && s.keyHashPrefix === prefix);

beforeAll(async () => {
  await app.ready();
});
afterAll(async () => {
  await app.close();
  if (previousOcrHome === undefined) delete process.env.OCR_HOME;
  else process.env.OCR_HOME = previousOcrHome;
  resetCredentialStateStoreForTests();
});

const post = (url: string, payload?: Record<string, unknown>) =>
  app.inject({ method: 'POST', url, payload: payload ?? {} });

describe('POST /api/admin/health/circuit-breakers/trip — scopes', () => {
  it('legacy body {model} still trips the model breaker (backward compatible)', async () => {
    cb().reset();
    const res = await post('/api/admin/health/circuit-breakers/trip', { model: 'plus-1', cooldownMs: 60000 });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.status).toBe('ok');
    expect(json.model).toBe('plus-1');
    expect(json.tripped).toBe(true);
    expect(json.scope).toBe('model');
    expect(cb().getModelCredentialBreaker('plus-1', '')?.getState()).toBe('OPEN'); // the model trip lands on the sentinel tuple
    expect(cb().snapshotsWithModelCredentials().filter((s) => s.keyHashPrefix)).toEqual([]); // no model-credential breakers invented
  });

  it('rejects a body with no model (unchanged 400 contract)', async () => {
    const res = await post('/api/admin/health/circuit-breakers/trip', { reason: 'oops' });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain('Model id is required');
  });

  it("scope 'model_credential' trips one (model, credential) breaker and leaves its siblings", async () => {
    cb().reset();
    const res = await post('/api/admin/health/circuit-breakers/trip', {
      scope: 'model_credential',
      model: 'plus-1',
      credential: 'k1prefix0000',
      cooldownMs: 60000,
      reason: 'canary',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().affected).toBe(1);

    expect(cb().getModelCredentialBreaker('plus-1', 'k1prefix0000')?.getState()).toBe('OPEN');
    expect(cb().getModelCredentialBreaker('plus-2', 'k1prefix0000')).toBeUndefined(); // other model untouched
    expect(cb().getModelCredentialBreaker('plus-1', '')?.getState() ?? 'CLOSED').toBe('CLOSED'); // and NOT the sentinel tuple
    expect(cb().modelAvailability('plus-1', ['k1prefix0000', 'k2prefix0000'])).toEqual({
      available: true,
      openPrefixes: ['k1prefix0000'],
    });
  });

  it("accepts historical 'pair' as a read-only input alias and normalizes it to 'model_credential'", async () => {
    cb().reset();
    const res = await post('/api/admin/health/circuit-breakers/trip', {
      scope: 'pair',
      model: 'plus-1',
      credential: 'kAlias',
      cooldownMs: 60000,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().scope).toBe('model_credential');
    expect(res.json().affected).toBe(1);
    expect(cb().getModelCredentialBreaker('plus-1', 'kAlias')?.getState()).toBe('OPEN');
    expect(tupleSnap('plus-1', 'kAlias')?.scope).toBe('model_credential');
  });

  it("scope 'provider_credential' trips every model-credential breaker of the provider credential without marking SUSPECT", async () => {
    cb().reset();
    await post('/api/admin/health/circuit-breakers/trip', { scope: 'model_credential', model: 'plus-1', credential: 'kA' });
    const res = await post('/api/admin/health/circuit-breakers/trip', {
      scope: 'provider_credential',
      credential: 'kA',
      cooldownMs: 30000,
      reason: 'billing freeze',
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.scope).toBe('provider_credential');
    expect(json.affected).toBeGreaterThanOrEqual(1);
    expect(json.credential).toBe('kA');
    expect(cb().getModelCredentialBreaker('plus-1', 'kA')?.getState()).toBe('OPEN');
    // provider 'mock' owns both registered models -> the provider credential scope covers them both
    expect(cb().getModelCredentialBreaker('plus-2', 'kA')?.getState()).toBe('OPEN');
    expect(tupleSnap('plus-1', 'kA')?.scope).toBe('provider_credential');
    expect(cb().getCredentialStateStore().list()).toEqual([]); // manual != administrative
  });

  it("accepts historical 'credential' as a read-only input alias and normalizes it to 'provider_credential'", async () => {
    cb().reset();
    await post('/api/admin/health/circuit-breakers/trip', { scope: 'model_credential', model: 'plus-1', credential: 'kLegacy' });
    const res = await post('/api/admin/health/circuit-breakers/trip', {
      scope: 'credential',
      credential: 'kLegacy',
      cooldownMs: 60000,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().scope).toBe('provider_credential');
    expect(res.json().affected).toBeGreaterThanOrEqual(1);
    expect(cb().getModelCredentialBreaker('plus-1', 'kLegacy')?.getState()).toBe('OPEN');
    expect(tupleSnap('plus-1', 'kLegacy')?.scope).toBe('provider_credential');
  });

  it('keeps a cooldown floor and ceiling via the shared manual trip rule', async () => {
    cb().reset();
    const tiny = await post('/api/admin/health/circuit-breakers/trip', { model: 'plus-1', cooldownMs: 1 });
    expect(tiny.statusCode).toBe(200);
    expect(cb().getSnapshot('plus-1')?.remainingCooldownMs).toBeGreaterThan(0);
  });

  it('400s the unknown combos', async () => {
    // Old wire words from the matrix vocabulary ('row') must fail LOUD, never
    // silently map to a scope.
    const badScope = await post('/api/admin/health/circuit-breakers/trip', { model: 'plus-1', scope: 'row' });
    expect(badScope.statusCode).toBe(400);
    expect(badScope.json().message).toContain("Unknown scope 'row'");
    expect(badScope.json().message).toContain('model_credential');
    expect(badScope.json().message).toContain('provider_credential');
    expect(badScope.json().message).not.toContain("'pair'");
    expect(badScope.json().message).not.toContain("'credential'");

    const providerCredentialWithoutPrefix = await post('/api/admin/health/circuit-breakers/trip', { scope: 'provider_credential' });
    expect(providerCredentialWithoutPrefix.statusCode).toBe(400);
    expect(providerCredentialWithoutPrefix.json().message).toContain("scope 'provider_credential' requires a credential");

    const modelCredentialWithoutCredential = await post('/api/admin/health/circuit-breakers/trip', { scope: 'model_credential', model: 'plus-1' });
    expect(modelCredentialWithoutCredential.statusCode).toBe(400);

    const modelCredentialWithoutModel = await post('/api/admin/health/circuit-breakers/trip', { scope: 'model_credential', credential: 'kA' });
    expect(modelCredentialWithoutModel.statusCode).toBe(400);

    const providerWithoutId = await post('/api/admin/health/circuit-breakers/trip', { scope: 'provider' });
    expect(providerWithoutId.statusCode).toBe(400);
    expect(providerWithoutId.json().message).toContain('requires a provider');
  });
});

describe('POST /api/admin/health/circuit-breakers — provider scope', () => {
  it("scope 'provider' trips every model of the provider (sentinel tuples when no model-credential tuples exist)", async () => {
    cb().reset();
    const res = await post('/api/admin/health/circuit-breakers/trip', {
      scope: 'provider',
      provider: 'mock',
      cooldownMs: 60000,
      reason: 'host outage',
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.scope).toBe('provider');
    expect(json.affected).toBeGreaterThanOrEqual(2); // plus-1 + plus-2
    expect(cb().getModelCredentialBreaker('plus-1', '')?.getState()).toBe('OPEN');
    expect(cb().getModelCredentialBreaker('plus-2', '')?.getState()).toBe('OPEN');
    expect(tupleSnap('plus-1', '')?.scope).toBe('provider');
  });

  it("scope 'provider' also covers existing model-credential tuples and never marks SUSPECT", async () => {
    cb().reset();
    await post('/api/admin/health/circuit-breakers/trip', { scope: 'model_credential', model: 'plus-1', credential: 'kP' });
    const res = await post('/api/admin/health/circuit-breakers/trip', { scope: 'provider', provider: 'mock', cooldownMs: 60000 });
    expect(res.statusCode).toBe(200);
    expect(cb().getModelCredentialBreaker('plus-1', 'kP')?.getState()).toBe('OPEN');
    expect(tupleSnap('plus-1', 'kP')?.scope).toBe('provider');
    expect(cb().getCredentialStateStore().list()).toEqual([]); // manual != administrative
  });

  it("scope 'provider' reset recovers every tuple of the provider", async () => {
    cb().reset();
    await post('/api/admin/health/circuit-breakers/trip', { scope: 'provider', provider: 'mock', cooldownMs: 60000 });
    const res = await post('/api/admin/health/circuit-breakers/reset', { scope: 'provider', provider: 'mock' });
    expect(res.statusCode).toBe(200);
    expect(res.json().resetCount).toBeGreaterThanOrEqual(2);
    expect(cb().getModelCredentialBreaker('plus-1', '')?.getState()).toBe('CLOSED');
    expect(cb().getModelCredentialBreaker('plus-2', '')?.getState()).toBe('CLOSED');
  });

  it('400s provider scope without a provider id on both endpoints', async () => {
    const trip = await post('/api/admin/health/circuit-breakers/trip', { scope: 'provider' });
    expect(trip.statusCode).toBe(400);
    const reset = await post('/api/admin/health/circuit-breakers/reset', { scope: 'provider' });
    expect(reset.statusCode).toBe(400);
    expect(reset.json().message).toContain('requires a provider');
  });

  it('an unknown provider trips nothing (400, not a fake success)', async () => {
    cb().reset();
    const res = await post('/api/admin/health/circuit-breakers/trip', { scope: 'provider', provider: 'no-such-provider' });
    expect(res.statusCode).toBe(400);
    expect(res.json().affected).toBe(0);
  });
});

describe('POST /api/admin/health/circuit-breakers/reset — scopes', () => {
  it('scope model_credential / provider_credential reset their breakers, leaving the model path alone', async () => {
    cb().reset();
    await post('/api/admin/health/circuit-breakers/trip', { scope: 'model_credential', model: 'plus-1', credential: 'kA' });
    await post('/api/admin/health/circuit-breakers/trip', { scope: 'model_credential', model: 'plus-1', credential: 'kB' });

    const one = await post('/api/admin/health/circuit-breakers/reset', { scope: 'model_credential', model: 'plus-1', credential: 'kA' });
    expect(one.statusCode).toBe(200);
    expect(one.json().resetCount).toBe(1);
    expect(cb().getModelCredentialBreaker('plus-1', 'kA')?.getState()).toBe('CLOSED');
    expect(cb().getModelCredentialBreaker('plus-1', 'kB')?.getState()).toBe('OPEN');

    const credentialReset = await post('/api/admin/health/circuit-breakers/reset', { scope: 'provider_credential', credential: 'kB' });
    expect(credentialReset.statusCode).toBe(200);
    expect(credentialReset.json().scope).toBe('provider_credential');
    expect(credentialReset.json().resetCount).toBe(1);
    expect(cb().getModelCredentialBreaker('plus-1', 'kB')?.getState()).toBe('CLOSED');
  });

  it("accepts historical 'pair' on reset and normalizes it to 'model_credential'", async () => {
    cb().reset();
    await post('/api/admin/health/circuit-breakers/trip', { scope: 'pair', model: 'plus-1', credential: 'kAliasR' });
    const res = await post('/api/admin/health/circuit-breakers/reset', { scope: 'pair', model: 'plus-1', credential: 'kAliasR' });
    expect(res.statusCode).toBe(200);
    expect(res.json().scope).toBe('model_credential');
    expect(res.json().resetCount).toBe(1);
    expect(cb().getModelCredentialBreaker('plus-1', 'kAliasR')?.getState()).toBe('CLOSED');
  });

  it("accepts historical 'credential' on reset and normalizes it to 'provider_credential'", async () => {
    cb().reset();
    await post('/api/admin/health/circuit-breakers/trip', { scope: 'model_credential', model: 'plus-1', credential: 'kAliasC' });
    await post('/api/admin/health/circuit-breakers/trip', { scope: 'provider_credential', credential: 'kAliasC', cooldownMs: 60000 });
    const res = await post('/api/admin/health/circuit-breakers/reset', { scope: 'credential', credential: 'kAliasC' });
    expect(res.statusCode).toBe(200);
    expect(res.json().scope).toBe('provider_credential');
    expect(res.json().resetCount).toBeGreaterThanOrEqual(1);
    expect(cb().getModelCredentialBreaker('plus-1', 'kAliasC')?.getState()).toBe('CLOSED');
  });

  it("scope provider_credential never lifts SUSPECT — that needs the explicit clear endpoint", async () => {
    cb().reset();
    const auth = ErrorClassifier.classify(
      Object.assign(new Error('invalid_api_key'), { status: 401, usedCredentialKeyHashPrefix: 'kS' }),
      'plus-1',
      'mock'
    );
    cb().recordFailureScoped('plus-1', auth, 'mock', 'kS');
    expect(cb().getCredentialStateStore().isSuspect('mock', 'kS')).toBe(true);

    const reset = await post('/api/admin/health/circuit-breakers/reset', { scope: 'provider_credential', credential: 'kS' });
    expect(reset.statusCode).toBe(200);
    expect(cb().getCredentialStateStore().isSuspect('mock', 'kS')).toBe(true);
    expect(cb().modelAvailability('plus-1', ['kS']).available).toBe(false); // still out of service
  });

  it('legacy ?model= query still resets every tuple of the model', async () => {
    cb().reset();
    await post('/api/admin/health/circuit-breakers/trip', { model: 'plus-1', cooldownMs: 60000 });
    await post('/api/admin/health/circuit-breakers/trip', { scope: 'model_credential', model: 'plus-1', credential: 'kZ', cooldownMs: 600000 });

    const res = await post('/api/admin/health/circuit-breakers/reset?model=plus-1');
    expect(res.statusCode).toBe(200);
    expect(res.json().scope).toBe('model');
    expect(res.json().resetCount).toBeGreaterThanOrEqual(2); // model breaker + its model-credential tuple
    expect(cb().getSnapshot('plus-1')?.state).toBe('CLOSED');
    expect(cb().getModelCredentialBreaker('plus-1', 'kZ')?.getState()).toBe('CLOSED'); // model reset clears its model-credential tuples

    // Second model: a targeted reset leaves other models' tuples alone.
    await post('/api/admin/health/circuit-breakers/trip', { model: 'plus-2', cooldownMs: 60000 });
    const other = await post('/api/admin/health/circuit-breakers/reset?model=plus-2');
    expect(other.json().resetCount).toBeGreaterThanOrEqual(1);
    expect(cb().getSnapshot('plus-2')?.state).toBe('CLOSED');
  });

  it('400s an unknown scope and a scope that needs an credential without one', async () => {
    // 'column' is not in the manual vocabulary (model / credential / model_credential / provider) — rejected, not mapped.
    const unknown = await post('/api/admin/health/circuit-breakers/reset', { scope: 'column' });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().message).toContain('model_credential');
    expect(unknown.json().message).not.toContain("'pair'");
    expect((await post('/api/admin/health/circuit-breakers/reset', { scope: 'model_credential', model: 'plus-1' })).statusCode).toBe(400);
  });
});

describe('POST /api/admin/health/suspect-credentials/clear', () => {
  it('requires both halves of the composite key, clears, and is idempotent', async () => {
    cb().reset();
    const auth = ErrorClassifier.classify(
      Object.assign(new Error('unauthorized'), { status: 401, usedCredentialKeyHashPrefix: 'kC' }),
      'plus-1',
      'mock'
    );
    cb().recordFailureScoped('plus-1', auth, 'mock', 'kC');
    expect(cb().getCredentialStateStore().isSuspect('mock', 'kC')).toBe(true);

    expect((await post('/api/admin/health/suspect-credentials/clear', { credential: 'kC' })).statusCode).toBe(400);
    expect((await post('/api/admin/health/suspect-credentials/clear', { provider: 'mock' })).statusCode).toBe(400);

    const cleared = await post('/api/admin/health/suspect-credentials/clear', { provider: 'mock', credential: 'kC' });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({ status: 'ok', provider: 'mock', credential: 'kC', cleared: true });
    expect(cb().isSuspect('plus-1', 'kC')).toBe(false);
    // Clearing the ADMINISTRATIVE flag does not un-trip the model-credential breakers the credential
    // expansion left open — the two gates are independent by design.
    expect(cb().modelAvailability('plus-1', ['kC'])).toEqual({ available: false, openPrefixes: ['kC'] });
    await post('/api/admin/health/circuit-breakers/reset', { scope: 'provider_credential', credential: 'kC' });
    expect(cb().modelAvailability('plus-1', ['kC'])).toEqual({ available: true, openPrefixes: [] });

    const again = await post('/api/admin/health/suspect-credentials/clear', { provider: 'mock', credential: 'kC' });
    expect(again.json().cleared).toBe(false);

    // and the file landed in the sandboxed state root, display-safe only
    const file = path.join(process.env.OCR_HOME!, 'suspect-credentials.json');
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).not.toMatch(/kC/);
  });
});

describe('GET breaker observability and reset/trip target validation', () => {
  it('GET /api/admin/health/circuit-breakers exposes modelCredentials and rules.byProvider', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/health/circuit-breakers' });
    expect(res.statusCode).toBe(200);
    const data = res.json();
    expect(data.modelCredentials).toBeDefined();
    expect(Array.isArray(data.modelCredentials.breakers)).toBe(true);
    expect(data.rules).toBeDefined();
    expect(data.rules.rules).toBeDefined();
    expect(data.rules.byProvider === undefined || typeof data.rules.byProvider === 'object').toBe(true);
  });

  it('scoped reset returns 404 on zero matches; trip rejects unknown targets without creating tuples', async () => {
    cb().reset();
    const reset = await post('/api/admin/health/circuit-breakers/reset', {
      scope: 'model_credential',
      model: 'plus-1',
      credential: 'no-such-prefix',
    });
    expect(reset.statusCode).toBe(404);
    expect(reset.json().resetCount).toBe(0);

    const badModel = await post('/api/admin/health/circuit-breakers/trip', {
      scope: 'model_credential',
      model: 'ghost-model',
      credential: 'k1',
    });
    expect(badModel.statusCode).toBe(400);
    expect(badModel.json().affected).toBe(0);
    expect(cb().getModelCredentialBreaker('ghost-model', 'k1')).toBeUndefined();

    const badProvider = await post('/api/admin/health/circuit-breakers/trip', {
      scope: 'provider',
      provider: 'ghost-provider',
    });
    expect(badProvider.statusCode).toBe(400);
    expect(badProvider.json().affected).toBe(0);
  });
});
