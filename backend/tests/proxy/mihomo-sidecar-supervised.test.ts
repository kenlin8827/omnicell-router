import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { registerRuntimeConfigRef } from '../../src/config/index.js';
import type { ProxyConfig } from '../../src/config/types.js';
import {
  clearTunCaptureState,
  readTunCaptureState,
  resetTunCaptureStateCacheForTests,
  setTunAdapterProbeForTests,
  setTunAvailabilityForTests,
} from '../../src/ingress-proxy/global-tun.js';
import {
  disableTunCapture,
  enableTunCapture,
  setGlobalTunControllerFetchForTests,
  setTunSystemProxyTakeoverForTests,
} from '../../src/ingress-proxy/global-tun-controller.js';
import { setIngressProxyStatus } from '../../src/ingress-proxy/status.js';
import {
  confirmSpawnedMihomoCoreStopped,
  getMihomoStatus,
  mihomoCoreIsSpawnedOwned,
  restartMihomoSidecar,
  setMihomoSidecarDepsForTests,
  startMihomoSidecar,
  stopMihomoSidecar,
  stopSpawnedMihomoSync,
  supervisedCoreIsLive,
} from '../../src/egress-proxy/mihomo-sidecar.js';
import { mihomoCoreLogs } from '../../src/egress-proxy/mihomo-logs.js';
import {
  clearSupervisorStop,
  heartbeatIsLive,
  newSupervisorToken,
  parseSupervisorSpec,
  readSupervisorStatus,
  sha256File,
  stopIsRequested,
  supervisorFilesFor,
  writeSupervisorSpec,
  writeSupervisorStatus,
  type SupervisorSpec,
} from '../../src/egress-proxy/core-supervisor-spec.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-sidecar-sup-'));
}

const SECRET = 'supervised-secret-do-not-log';

function baseProxy(): ProxyConfig {
  return {
    enabled: true,
    mode: 'mihomo',
    mihomo: {
      mixedPort: 7890,
      controllerPort: 9090,
      controllerSecret: SECRET,
      selectedGroup: 'PROXY',
    },
  };
}

function tunState() {
  return {
    version: 1 as const,
    platform: process.platform,
    setAt: new Date().toISOString(),
    ingressPort: 4555,
    directPort: 4666,
    directListenerName: 'ocr-direct',
  };
}

/** A controller the fake supervised core answers on. */
function fakeController(opts: { tun: boolean | (() => boolean); running?: () => boolean } = { tun: true }) {
  let puts = 0;
  const fetchImpl = (async (input: any, init?: any) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const up = opts.running ? opts.running() : true;
    if (!up) throw new Error('connect ECONNREFUSED');
    if (url.endsWith('/version')) return new Response(JSON.stringify({ version: 'v1.19.34' }), { status: 200 });
    if (url.includes('/configs?') && method === 'PUT') {
      puts += 1;
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/configs') && method === 'GET') {
      const tun = typeof opts.tun === 'function' ? opts.tun() : (opts.tun ?? true);
      return new Response(JSON.stringify({ tun: { enable: tun } }), { status: 200 });
    }
    if (url.endsWith('/proxies')) return new Response(JSON.stringify({ proxies: {} }), { status: 200 });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, puts: () => puts };
}

/**
 * The privileged side, in miniature: reads the spec the gateway wrote, starts
 * the "core" (reports `running` with its pid) once the heartbeat appears, and
 * tears it down on the stop flag — the contract the real role honours.
 */
function startFakeSupervisor(workDir: string, corePid = 7777) {
  const state = { started: false };
  const tick = (): void => {
    let spec: SupervisorSpec | null = null;
    try {
      spec = parseSupervisorSpec(JSON.parse(fs.readFileSync(supervisorFilesFor(workDir).spec, 'utf8')));
    } catch {
      return;
    }
    if (!spec) return;
    if (stopIsRequested(workDir, spec.token)) {
      clearSupervisorStop(workDir);
      writeSupervisorStatus(workDir, { token: spec.token, state: 'stopped', corePid: null, supervisorPid: 4242, updatedAt: new Date().toISOString() });
      stop();
      return;
    }
    if (!heartbeatIsLive(workDir, spec.token)) return;
    state.started = true;
    writeSupervisorStatus(workDir, { token: spec.token, state: 'running', corePid, supervisorPid: 4242, updatedAt: new Date().toISOString() });
  };
  const timer = setInterval(tick, 10);
  const stop = (): void => clearInterval(timer);
  return { stop, state };
}

function binaryIn(dir: string): { path: string; source: 'configured' } {
  const file = path.join(dir, 'mihomo-fake');
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  return { path: file, source: 'configured' };
}

/** Pre-existing supervised session, as a previous gateway leaves it. */
function seedSupervised(dir: string, binaryPath: string): SupervisorSpec {
  const spec: SupervisorSpec = {
    v: 1,
    token: newSupervisorToken(),
    binary: { path: binaryPath, sha256: sha256File(binaryPath) },
    args: ['-d', dir, '-f', path.join(dir, 'config.yaml')],
    cwd: dir,
    coreLog: supervisorFilesFor(dir).coreLog,
  };
  fs.mkdirSync(dir, { recursive: true });
  writeSupervisorSpec(dir, spec);
  writeSupervisorStatus(dir, { token: spec.token, state: 'running', corePid: 7777, supervisorPid: 4242, updatedAt: new Date().toISOString() });
  fs.writeFileSync(path.join(dir, 'mihomo.pid'), '7777');
  fs.writeFileSync(path.join(dir, 'owner'), 'supervised');
  return spec;
}

// A TUN enable asks two things of the machine this suite must not touch: the
// TUN adapters (a platform command) and the system proxy settings (a clear,
// once capture is up). Both are answered here — "no foreign TUN", "cleared".
beforeEach(() => {
  setTunAdapterProbeForTests(async () => ({ supported: true, adapters: [] }));
  setTunSystemProxyTakeoverForTests(async () => {});
});

afterEach(() => {
  setMihomoSidecarDepsForTests(null);
  setTunAdapterProbeForTests(null);
  setTunSystemProxyTakeoverForTests(null);
});

describe('mihomo sidecar — supervised core (ADR-0065)', () => {
  test('consent hands over to a paused supervisor, the core comes up privileged, markers name it supervised', async () => {
    const dir = tempDir();
    const binDir = tempDir();
    const binary = binaryIn(binDir);
    // The controller answers only once the fake supervisor has started the
    // "core" — as on a real machine, where nothing listens before hand-over.
    const fake: { current: ReturnType<typeof startFakeSupervisor> | null } = { current: null };
    const core = fakeController({ running: () => fake.current?.state.started === true });
    let elevationCalls = 0;
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir: dir,
      fetchImpl: core.fetchImpl,
      gatewayElevated: () => false,
      binaryResolver: () => binary,
      persistSecret: () => {},
      readyTimeoutMs: 2000,
      pollIntervalMs: 10,
      supervisorPollMs: 10,
      pidByPortImpl: () => 7777,
      elevationImpl: async (request, workDir) => {
        elevationCalls += 1;
        // The elevated side is THIS binary under the role flag; the spec path
        // is absolute and the runtime is never a bare name.
        expect(request.runtime.bin).toBe(process.execPath);
        expect(path.isAbsolute(request.specPath)).toBe(true);
        const spec = parseSupervisorSpec(JSON.parse(fs.readFileSync(request.specPath, 'utf8')));
        expect(spec).not.toBeNull();
        expect(spec!.binary.sha256).toBe(binary && sha256File(binary.path));
        expect(spec!.args).toEqual(['-d', dir, '-f', path.join(dir, 'config.yaml')]);
        writeSupervisorStatus(workDir, { token: spec!.token, state: 'waiting', corePid: null, supervisorPid: 4242, updatedAt: new Date().toISOString() });
        fake.current = startFakeSupervisor(workDir);
        return { outcome: 'granted', detail: '' };
      },
    });
    const result = await startMihomoSidecar({ workDir: dir, tunState: tunState(), ingressRunning: () => true });
    expect(result.ok).toBe(true);
    expect(result.action).toBe('start');
    expect(result.pid).toBe(7777);
    expect(elevationCalls).toBe(1);
    expect(fs.readFileSync(path.join(dir, 'owner'), 'utf8')).toBe('supervised');
    expect(fs.readFileSync(path.join(dir, 'mihomo.pid'), 'utf8')).toBe('7777');
    expect(supervisedCoreIsLive({ workDir: dir })).toBe(true);
    // The heartbeat — the gateway's liveness signal — is being written.
    expect(fs.existsSync(supervisorFilesFor(dir).heartbeat)).toBe(true);
    const status = await getMihomoStatus({ workDir: dir, config: baseProxy(), fetchImpl: core.fetchImpl });
    expect(status).toMatchObject({ running: true, managed: true, adopted: false, supervised: true, pid: 7777 });

    // A stop is a request: the stop flag names the session, and the supervisor
    // confirms by leaving `running`.
    const stopped = await stopMihomoSidecar({ workDir: dir, config: baseProxy(), fetchImpl: core.fetchImpl });
    expect(stopped.ok).toBe(true);
    expect(stopped.action).toBe('stop');
    expect(fs.existsSync(path.join(dir, 'owner'))).toBe(false);
    expect(supervisedCoreIsLive({ workDir: dir })).toBe(false);
    fake.current?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  test('a declined consent stops nothing: the running unprivileged core is left exactly as it was', async () => {
    const dir = tempDir();
    const binDir = tempDir();
    const binary = binaryIn(binDir);
    const core = fakeController({ tun: false });
    const killed: number[] = [];
    let spawned = 0;
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir: dir,
      fetchImpl: core.fetchImpl,
      gatewayElevated: () => false,
      binaryResolver: () => binary,
      persistSecret: () => {},
      killTreeImpl: (pid) => {
        killed.push(pid);
        return true;
      },
      spawnImpl: () => {
        spawned += 1;
        return { pid: 1, on: () => {}, unref: () => {} };
      },
      elevationImpl: async () => ({ outcome: 'declined', detail: 'the administrator prompt was dismissed' }),
    });
    const result = await restartMihomoSidecar({ workDir: dir, tunState: tunState(), ingressRunning: () => true });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('elevation-declined');
    expect(result.error).not.toContain(SECRET);
    expect(killed).toEqual([]);
    expect(spawned).toBe(0);

    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir: dir,
      fetchImpl: core.fetchImpl,
      gatewayElevated: () => false,
      binaryResolver: () => binary,
      persistSecret: () => {},
      killTreeImpl: (pid) => {
        killed.push(pid);
        return true;
      },
      elevationImpl: async () => ({ outcome: 'unavailable', detail: 'no polkit agent' }),
    });
    const unavailable = await restartMihomoSidecar({ workDir: dir, tunState: tunState(), ingressRunning: () => true });
    expect(unavailable.code).toBe('elevation-unavailable');
    expect(killed).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  test('a live supervised core takes a restart as a reload and is re-adopted — no kill, no second consent', async () => {
    const dir = tempDir();
    const binDir = tempDir();
    const binary = binaryIn(binDir);
    const spec = seedSupervised(dir, binary.path);
    const core = fakeController();
    const killed: number[] = [];
    let elevationCalls = 0;
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir: dir,
      fetchImpl: core.fetchImpl,
      gatewayElevated: () => false,
      binaryResolver: () => binary,
      persistSecret: () => {},
      killTreeImpl: (pid) => {
        killed.push(pid);
        return true;
      },
      elevationImpl: async () => {
        elevationCalls += 1;
        return { outcome: 'granted', detail: '' };
      },
      supervisorPollMs: 10,
    });
    const result = await restartMihomoSidecar({ workDir: dir, tunState: tunState(), ingressRunning: () => true });
    expect(result.ok).toBe(true);
    expect(result.action).toBe('reload');
    expect(core.puts()).toBe(1);
    expect(killed).toEqual([]);
    expect(elevationCalls).toBe(0);
    // Adoption resumed the heartbeat under the session's token.
    expect(heartbeatIsLive(dir, spec.token)).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'owner'), 'utf8')).toBe('supervised');
    expect(mihomoCoreIsSpawnedOwned({ workDir: dir })).toBe(true);
    setMihomoSidecarDepsForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  test('a supervised core is alive while its supervisor says so — never by pidAlive, which cannot see it', async () => {
    const dir = tempDir();
    const binDir = tempDir();
    const binary = binaryIn(binDir);
    const spec = seedSupervised(dir, binary.path);
    const down = fakeController({ tun: true, running: () => false });
    const deps = { workDir: dir, config: baseProxy(), fetchImpl: down.fetchImpl };
    // pid 7777 is not a live process; the status file is the truth.
    expect(mihomoCoreIsSpawnedOwned(deps)).toBe(true);
    expect(await confirmSpawnedMihomoCoreStopped(deps)).toBe(false);
    expect(supervisedCoreIsLive(deps)).toBe(true);

    writeSupervisorStatus(dir, { token: spec.token, state: 'stopped', corePid: null, supervisorPid: 4242, updatedAt: new Date().toISOString() });
    expect(mihomoCoreIsSpawnedOwned(deps)).toBe(false);
    expect(supervisedCoreIsLive(deps)).toBe(false);
    // Stopped supervisor + no controller = the positive proof the fail-closed
    // contract needs to clear the TUN marker.
    expect(await confirmSpawnedMihomoCoreStopped(deps)).toBe(true);
    const status = await getMihomoStatus(deps);
    expect(status).toMatchObject({ running: false, managed: false, supervised: false, pid: null });
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  test('the exit teardown leaves a supervised core to the heartbeat (the adoption window)', () => {
    const dir = tempDir();
    const binDir = tempDir();
    const binary = binaryIn(binDir);
    seedSupervised(dir, binary.path);
    const killed: number[] = [];
    stopSpawnedMihomoSync((pid) => {
      killed.push(pid);
      return true;
    });
    expect(killed).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'owner'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'mihomo.pid'), 'utf8')).toBe('7777');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  test('the session tick notices the core leaving and clears only the markers that name it', async () => {
    const dir = tempDir();
    const binDir = tempDir();
    const binary = binaryIn(binDir);
    const spec = seedSupervised(dir, binary.path);
    const core = fakeController();
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir: dir,
      fetchImpl: core.fetchImpl,
      gatewayElevated: () => false,
      binaryResolver: () => binary,
      persistSecret: () => {},
      supervisorPollMs: 10,
      supervisorTickMs: 20,
    });
    const result = await restartMihomoSidecar({ workDir: dir, tunState: tunState(), ingressRunning: () => true });
    expect(result.ok).toBe(true);
    expect(fs.existsSync(path.join(dir, 'owner'))).toBe(true);
    writeSupervisorStatus(dir, { token: spec.token, state: 'exited', corePid: null, supervisorPid: 4242, updatedAt: new Date().toISOString(), exitCode: 3 });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fs.existsSync(path.join(dir, 'owner'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'mihomo.pid'))).toBe(false);
    expect(supervisedCoreIsLive({ workDir: dir })).toBe(false);
    expect(mihomoCoreLogs(50).some((line) => line.text.includes('supervised core is no longer held by its supervisor (exited, code 3)'))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  test('a stop nobody confirms is reported as kill-failed, never as stopped', async () => {
    const dir = tempDir();
    const binDir = tempDir();
    const binary = binaryIn(binDir);
    seedSupervised(dir, binary.path);
    const core = fakeController();
    const result = await stopMihomoSidecar({ workDir: dir, config: baseProxy(), fetchImpl: core.fetchImpl, supervisorPollMs: 10, supervisorStopWaitMs: 60 });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('kill-failed');
    // The request is on disk for whatever supervisor still runs; the markers stay.
    const spec = parseSupervisorSpec(JSON.parse(fs.readFileSync(supervisorFilesFor(dir).spec, 'utf8')));
    expect(stopIsRequested(dir, spec!.token)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'owner'))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  test('a supervised core that never reports TUN fails with tun-failed and is asked to stop', async () => {
    const dir = tempDir();
    const binDir = tempDir();
    const binary = binaryIn(binDir);
    const fake: { current: ReturnType<typeof startFakeSupervisor> | null } = { current: null };
    const core = fakeController({ tun: false, running: () => fake.current?.state.started === true });
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir: dir,
      fetchImpl: core.fetchImpl,
      gatewayElevated: () => false,
      binaryResolver: () => binary,
      persistSecret: () => {},
      readyTimeoutMs: 2000,
      pollIntervalMs: 10,
      supervisorPollMs: 10,
      pidByPortImpl: () => 7777,
      elevationImpl: async (_request, workDir) => {
        const spec = parseSupervisorSpec(JSON.parse(fs.readFileSync(supervisorFilesFor(workDir).spec, 'utf8')));
        writeSupervisorStatus(workDir, { token: spec!.token, state: 'waiting', corePid: null, supervisorPid: 4242, updatedAt: new Date().toISOString() });
        fake.current = startFakeSupervisor(workDir);
        return { outcome: 'granted', detail: '' };
      },
    });
    const result = await startMihomoSidecar({ workDir: dir, tunState: tunState(), ingressRunning: () => true });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('tun-failed');
    // The supervisor confirmed the teardown: the TUN controller may take that
    // as its disarm proof without a live controller to PATCH.
    expect(result.coreStopped).toBe(true);
    expect(fs.existsSync(path.join(dir, 'owner'))).toBe(false);
    fake.current?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  test('a Global Proxy exit touches the system layer only: the supervised core is hot-reloaded, never stopped, and TUN returns without a second consent', async () => {
    // Applications reach the ingress endpoint directly and depend on the
    // ingress → egress chain through the core. A core restart on exit would
    // drop every in-flight stream through it and refuse new ones while the
    // core comes back, so the exit must be: TUN off, marker cleared, config
    // hot-reloaded — and nothing else. The elevated core steps down at the
    // next core restart or at gateway exit, not here.
    const dir = tempDir();
    const binDir = tempDir();
    const binary = binaryIn(binDir);
    const fake: { current: ReturnType<typeof startFakeSupervisor> | null } = { current: null };
    // The "core's" runtime TUN flag: whatever the generated file last said (its
    // start or a reload), until a PATCH says otherwise — as the real core.
    let patched: boolean | null = null;
    const fileTun = (): boolean => {
      const doc = parse(fs.readFileSync(path.join(dir, 'config.yaml'), 'utf8')) as any;
      return doc?.tun?.enable === true;
    };
    const base = fakeController({ tun: () => patched ?? fileTun(), running: () => fake.current?.state.started === true });
    let reloads = 0;
    const patches: boolean[] = [];
    const fetchImpl = (async (input: any, init?: any) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/configs?') && method === 'PUT') {
        reloads += 1;
        patched = null;
      }
      if (url.endsWith('/configs') && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (typeof body?.tun?.enable === 'boolean') {
          patched = body.tun.enable;
          patches.push(body.tun.enable);
        }
      }
      return base.fetchImpl(input, init);
    }) as typeof fetch;
    const killed: number[] = [];
    let elevationCalls = 0;
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir: dir,
      fetchImpl,
      gatewayElevated: () => false,
      binaryResolver: () => binary,
      persistSecret: () => {},
      killTreeImpl: (pid) => {
        killed.push(pid);
        return true;
      },
      readyTimeoutMs: 2000,
      pollIntervalMs: 10,
      supervisorPollMs: 10,
      pidByPortImpl: () => 7777,
      elevationImpl: async (_request, workDir) => {
        elevationCalls += 1;
        const spec = parseSupervisorSpec(JSON.parse(fs.readFileSync(supervisorFilesFor(workDir).spec, 'utf8')));
        writeSupervisorStatus(workDir, { token: spec!.token, state: 'waiting', corePid: null, supervisorPid: 4242, updatedAt: new Date().toISOString() });
        fake.current = startFakeSupervisor(workDir);
        return { outcome: 'granted', detail: '' };
      },
    });
    registerRuntimeConfigRef({ proxy: baseProxy(), ingressProxy: { enabled: true, port: 4555 } } as any);
    setIngressProxyStatus({ running: true, port: 4555 });
    setTunAvailabilityForTests({ available: true, elevation: 'prompt' });
    setGlobalTunControllerFetchForTests(fetchImpl);
    try {
      await enableTunCapture({ ingressPort: 4555 });
      expect(elevationCalls).toBe(1);
      const spec = parseSupervisorSpec(JSON.parse(fs.readFileSync(supervisorFilesFor(dir).spec, 'utf8')));
      expect(spec).not.toBeNull();
      expect(fs.readFileSync(path.join(dir, 'owner'), 'utf8')).toBe('supervised');

      const result = await disableTunCapture();
      expect(result.stopped).toBe(true);
      expect(readTunCaptureState()).toBeNull();
      expect(patches).toEqual([false]);
      // The chain through the core was never interrupted: no stop request, the
      // supervisor still reports `running`, the owner is unchanged, nothing was
      // killed, and the only thing the core saw was one config reload.
      expect(stopIsRequested(dir, spec!.token)).toBe(false);
      expect(supervisedCoreIsLive({ workDir: dir })).toBe(true);
      expect(fs.readFileSync(path.join(dir, 'owner'), 'utf8')).toBe('supervised');
      expect(fs.readFileSync(path.join(dir, 'mihomo.pid'), 'utf8')).toBe('7777');
      expect(killed).toEqual([]);
      expect(reloads).toBe(1);
      expect('tun' in (parse(fs.readFileSync(path.join(dir, 'config.yaml'), 'utf8')) as any)).toBe(false);

      // TUN back on while the elevated core is still there: a reload again —
      // the operator is not asked a second time.
      const again = await enableTunCapture({ ingressPort: 4555 });
      expect(elevationCalls).toBe(1);
      expect(reloads).toBe(2);
      expect(patches).toEqual([false]);
      expect(readTunCaptureState()).toEqual(again);
      expect(killed).toEqual([]);
    } finally {
      fake.current?.stop();
      setGlobalTunControllerFetchForTests(null);
      setTunAvailabilityForTests(undefined);
      setIngressProxyStatus({ running: false });
      registerRuntimeConfigRef(undefined);
      clearTunCaptureState();
      resetTunCaptureStateCacheForTests();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  test('a stale supervisor status is never a confirmation: a live orphan reads kill-failed and its markers stay', async () => {
    const dir = tempDir();
    const binDir = tempDir();
    const binary = binaryIn(binDir);
    const spec = seedSupervised(dir, binary.path);
    // The supervisor died more than a status window ago; its elevated core is
    // still alive and still answers the controller. Nobody is left to read a
    // stop flag, so "the status stopped saying running" proves nothing.
    writeSupervisorStatus(dir, { token: spec.token, state: 'running', corePid: 7777, supervisorPid: 4242, updatedAt: new Date(Date.now() - 60_000).toISOString() });
    const core = fakeController();
    const result = await stopMihomoSidecar({ workDir: dir, config: baseProxy(), fetchImpl: core.fetchImpl, supervisorPollMs: 10, supervisorStopWaitMs: 100, pidByPortImpl: () => 7777 });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('kill-failed');
    expect(fs.existsSync(path.join(dir, 'owner'))).toBe(true);
    expect(stopIsRequested(dir, spec.token)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  test('a supervisor that could not terminate its core says stop-failed, and the stop reads kill-failed', async () => {
    const dir = tempDir();
    const binDir = tempDir();
    const binary = binaryIn(binDir);
    const spec = seedSupervised(dir, binary.path);
    // The privileged side reads the flag but cannot end the core: its verdict
    // names the failure instead of leaving `running` as if the core were gone.
    const unresponsive = setInterval(() => {
      if (!stopIsRequested(dir, spec.token)) return;
      clearSupervisorStop(dir);
      writeSupervisorStatus(dir, { token: spec.token, state: 'stop-failed', corePid: 7777, supervisorPid: 4242, updatedAt: new Date().toISOString() });
    }, 10);
    const core = fakeController();
    const result = await stopMihomoSidecar({ workDir: dir, config: baseProxy(), fetchImpl: core.fetchImpl, supervisorPollMs: 10, supervisorStopWaitMs: 500 });
    clearInterval(unresponsive);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('kill-failed');
    expect(fs.existsSync(path.join(dir, 'owner'))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  test('a failed supervised TUN start leaves no marker behind, and the core comes back as the gateway\'s own child', async () => {
    const dir = tempDir();
    const binDir = tempDir();
    const binary = binaryIn(binDir);
    clearTunCaptureState();
    resetTunCaptureStateCacheForTests();
    setTunAvailabilityForTests({ available: true });
    registerRuntimeConfigRef({ proxy: baseProxy(), ingressProxy: { enabled: true, port: 4555 } } as any);
    setIngressProxyStatus({ running: true, port: 4555 });
    const fake: { current: ReturnType<typeof startFakeSupervisor> | null } = { current: null };
    // The privileged core comes up but never enables TUN, and nothing answers
    // once the supervisor has torn it down — as on a real machine. The
    // controller answers exactly while the status file says `running`.
    let respawned = false;
    const core = fakeController({
      tun: false,
      running: () => (respawned ? true : readSupervisorStatus(dir)?.state === 'running'),
    });
    setGlobalTunControllerFetchForTests((input, init) => core.fetchImpl(input as any, init as any));
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir: dir,
      fetchImpl: core.fetchImpl,
      gatewayElevated: () => false,
      binaryResolver: () => binary,
      persistSecret: () => {},
      readyTimeoutMs: 2000,
      pollIntervalMs: 10,
      supervisorPollMs: 10,
      pidByPortImpl: () => (respawned ? 1 : 7777),
      spawnImpl: () => {
        respawned = true;
        return { pid: 1, on: () => {}, unref: () => {} };
      },
      elevationImpl: async (_request, workDir) => {
        const spec = parseSupervisorSpec(JSON.parse(fs.readFileSync(supervisorFilesFor(workDir).spec, 'utf8')));
        writeSupervisorStatus(workDir, { token: spec!.token, state: 'waiting', corePid: null, supervisorPid: 4242, updatedAt: new Date().toISOString() });
        fake.current = startFakeSupervisor(workDir);
        return { outcome: 'granted', detail: '' };
      },
    });
    try {
      const err = await enableTunCapture({ ingressPort: 4555 }).catch((e) => e);
      expect(err.code).toBe('tun-start-failed');
      // Without the sidecar's statement the controller could prove nothing here
      // — no controller to PATCH, no owner marker to confirm — and the marker
      // stayed as a fail-closed boundary over a machine with no core.
      expect(readTunCaptureState()).toBeNull();
      expect(fs.readFileSync(path.join(dir, 'owner'), 'utf8')).toBe('spawned');
      expect(await disableTunCapture()).toEqual({ stopped: false, state: null });
    } finally {
      fake.current?.stop();
      setGlobalTunControllerFetchForTests(null);
      setTunAvailabilityForTests(undefined);
      setIngressProxyStatus({ running: false });
      registerRuntimeConfigRef(undefined);
      clearTunCaptureState();
      resetTunCaptureStateCacheForTests();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  }, 10_000);
});
