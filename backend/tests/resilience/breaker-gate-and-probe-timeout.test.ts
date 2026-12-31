import { describe, expect, it, vi } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CircuitBreakerManager } from '../../src/resilience/circuit-breaker-manager.js';
import { CredentialStateStore } from '../../src/resilience/credential-state.js';
import { ProbeTimeoutError, withTimeout } from '../../src/resilience/health-prober.js';
import type { ModelRegistration } from '../../src/config/types.js';
import type { CredentialPaths } from '../../src/opencode/credentials/paths.js';
import type { CircuitBreakerConfig, ErrorDiagnosis } from '../../src/resilience/types.js';

const MODEL = 'p/x';
const MODEL_REG = { id: MODEL, provider: 'p' } as ModelRegistration;

const CFG: CircuitBreakerConfig = {
  enabled: true,
  failureThreshold: 1,
  slidingWindowSize: 20,
  failureRateThreshold: 0.5,
  initialCooldownMs: 1000,
  maxCooldownMs: 60_000,
  cooldownMultiplier: 2,
  quotaCooldownMs: 60_000,
  halfOpenMaxProbes: 1,
};

const SERVICE_503: ErrorDiagnosis = {
  category: 'SERVICE_UNAVAILABLE',
  isRetriable: true,
  isInPlaceRetriable: false,
  shouldTripBreaker: true,
  hardTrip: false,
  reason: '503 upstream unavailable',
  reasonCode: 'breaker.network',
  tripScope: 'model_credential',
};

function sandboxPaths(): CredentialPaths {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-gate-probe-'));
  return {
    configDir: path.join(dir, 'config', 'opencode'),
    dataDir: path.join(dir, 'data', 'opencode'),
    authJsonPath: path.join(dir, 'data', 'opencode', 'auth.json'),
    opencodeDbPath: path.join(dir, 'data', 'opencode', 'opencode.db'),
    installedVersionPath: path.join(dir, 'config', 'opencode', 'installed.version'),
    ocrHome: path.join(dir, 'ocr-home'),
    serviceJsonCandidates: [path.join(dir, 'config', 'opencode', 'service.json')],
  };
}

function makeManager(over: Partial<CircuitBreakerConfig> = {}) {
  let now = 1_000_000;
  const clock = { now: () => now, advance: (ms: number) => { now += ms; } };
  const credentialState = new CredentialStateStore({ paths: sandboxPaths(), now: clock.now });
  const manager = new CircuitBreakerManager({ ...CFG, ...over }, clock.now, credentialState);
  manager.registerModel(MODEL_REG);
  return { manager, credentialState, clock };
}

describe('structured breaker gate denial reasons', () => {
  it('reports disabled, suspect, open, and half_open_quota distinctly', () => {
    const { manager, credentialState, clock } = makeManager();

    credentialState.disable('p', 'K1', 'operator disabled');
    expect(manager.canExecuteScoped(MODEL, 'K1')).toMatchObject({ allowed: false, deniedBy: 'disabled' });

    credentialState.mark('p', 'K2', 'operator suspect');
    expect(manager.canExecuteScoped(MODEL, 'K2')).toMatchObject({ allowed: false, deniedBy: 'suspect' });

    manager.tripModelCredential(MODEL, 'K3', { cooldownMs: 1000 }, 'p');
    expect(manager.canExecuteScoped(MODEL, 'K3')).toMatchObject({ allowed: false, deniedBy: 'open' });

    clock.advance(1000);
    const first = manager.canExecuteScoped(MODEL, 'K3');
    expect(first).toMatchObject({ allowed: true, state: 'HALF_OPEN' });
    expect(manager.canExecuteScoped(MODEL, 'K3')).toMatchObject({
      allowed: false,
      deniedBy: 'half_open_quota',
    });
  });
});

describe('synthetic probe timeout isolation', () => {
  it('charges only the probe and due prefixes, leaving healthy peers CLOSED', () => {
    const { manager } = makeManager();
    manager.recordSuccessScoped(MODEL, 'K3', 'p');

    manager.recordProbeFailure(MODEL, SERVICE_503, 'p', 'K2', 'K1', { syntheticTimeout: true });

    expect(manager.getModelCredentialBreaker(MODEL, 'K1')?.getState()).toBe('OPEN');
    expect(manager.getModelCredentialBreaker(MODEL, 'K2')?.getState()).toBe('OPEN');
    const healthy = manager.getModelCredentialBreaker(MODEL, 'K3')!.getSnapshot();
    expect(healthy.state).toBe('CLOSED');
    expect(healthy.totalFailures).toBe(0);
  });

  it('breaker globally disabled: synthetic timeout records nothing and creates no tuple', () => {
    const { manager } = makeManager({ enabled: false });
    expect(
      manager.recordProbeFailure(MODEL, SERVICE_503, 'p', 'K2', 'K1', { syntheticTimeout: true })
    ).toBeUndefined();
    expect(manager.getModelCredentialBreaker(MODEL, 'K1')).toBeUndefined();
    expect(manager.getModelCredentialBreaker(MODEL, 'K2')).toBeUndefined();
  });

  it('non-penalizing synthetic timeout releases the HALF_OPEN trial slot (no stuck quota)', () => {
    const { manager, clock } = makeManager();
    manager.tripModelCredential(MODEL, 'K1', { cooldownMs: 1000 }, 'p');
    clock.advance(1000);
    expect(manager.canExecuteScoped(MODEL, 'K1').allowed).toBe(true); // HALF_OPEN slot consumed
    expect(manager.getModelCredentialBreaker(MODEL, 'K1')!.getSnapshot().halfOpenProbes).toBe(1);

    const CLIENT_400: ErrorDiagnosis = {
      category: 'CLIENT_ERROR',
      isRetriable: false,
      isInPlaceRetriable: false,
      shouldTripBreaker: false,
      hardTrip: false,
      reason: '400 bad request',
    };
    expect(
      manager.recordProbeFailure(MODEL, CLIENT_400, 'p', undefined, 'K1', { syntheticTimeout: true })
    ).toBeUndefined();

    const snap = manager.getModelCredentialBreaker(MODEL, 'K1')!.getSnapshot();
    expect(snap.state).toBe('HALF_OPEN');
    expect(snap.halfOpenProbes).toBe(0);
  });

  it('withTimeout aborts the exchange, rejects ProbeTimeoutError, swallows late rejection, resolves fast work', async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      let rejectLate!: (err: Error) => void;
      const hanging = new Promise<never>((_, reject) => { rejectLate = reject; });
      const timed = withTimeout(hanging, 5, { onTimeout: () => { aborted = true; } });
      const caught = timed.then(
        () => undefined,
        (err: unknown) => err
      );
      vi.advanceTimersByTime(5);
      expect(await caught).toBeInstanceOf(ProbeTimeoutError);
      expect(aborted).toBe(true);
      // The loser settles after the timeout won; withTimeout must swallow it.
      rejectLate(new Error('late failure must be swallowed'));
      await Promise.resolve();

      // The fast path settles before the timer can fire and clears it.
      await expect(withTimeout(Promise.resolve('ok'), 50)).resolves.toBe('ok');
    } finally {
      vi.useRealTimers();
    }
  });
});
