import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import type { ProxyConfig } from '../../src/config/types.js';
import { registerRuntimeConfigRef } from '../../src/config/index.js';
import { setIngressProxyStatus } from '../../src/ingress-proxy/status.js';
import {
  TUN_STATE_FILE,
  activeTunDirectProxyUrl,
  checkTunAvailability,
  clearTunCaptureState,
  markTunCaptureActive,
  readTunCaptureState,
  resetTunCaptureStateCacheForTests,
  resetTunPrivilegeCacheForTests,
  setTunAvailabilityForTests,
  setTunDirectProxyUrlForTests,
  writeTunCaptureState,
  type TunCaptureState,
} from '../../src/ingress-proxy/global-tun.js';
import {
  TunCaptureError,
  clearTunCaptureOnIngressFailure,
  disableTunCapture,
  enableTunCapture,
  reconcileGlobalTunAtBoot,
  resumeTunAfterIngressReady,
} from '../../src/ingress-proxy/global-tun-controller.js';
import { mihomoDirectProxyEndpoint } from '../../src/egress-proxy/mihomo-auth.js';
import { setMihomoSidecarDepsForTests } from '../../src/egress-proxy/mihomo-sidecar.js';
import { ingressProxyDataPath } from '../../src/ingress-proxy/data-dir.js';

const SECRET = 'tun-controller-secret-do-not-log';
const INGRESS_PORT = 4555;

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-global-tun-'));
}

function baseProxy(): ProxyConfig {
  return {
    enabled: true,
    mode: 'mihomo',
    mihomo: {
      mixedPort: 17890,
      controllerPort: 19090,
      controllerSecret: SECRET,
      selectedGroup: 'PROXY',
      autoStart: true,
    },
  };
}

function marker(over: Partial<TunCaptureState> = {}): TunCaptureState {
  return {
    version: 1,
    platform: process.platform,
    setAt: new Date().toISOString(),
    ingressPort: INGRESS_PORT,
    directPort: 14666,
    directListenerName: 'ocr-direct',
    ...over,
  };
}

function fakeCore(opts: { tunEverEnabled?: boolean; capturedLines?: string[] } = {}) {
  let running = false;
  let tun = false;
  const spawned: Array<{ cmd: string; args: string[] }> = [];
  const killed: number[] = [];
  const originalFetch = globalThis.fetch;
  const fetchImpl = (async (input: any, init?: any) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (!running) throw new Error('connect ECONNREFUSED');
    if (url.endsWith('/version')) return new Response(JSON.stringify({ version: 'v1.19.34' }), { status: 200 });
    if (url.includes('/configs?')) {
      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const doc = parse(fs.readFileSync(body.path, 'utf8')) as any;
        tun = doc?.tun?.enable === true;
      }
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/configs') && method === 'PATCH') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (typeof body?.tun?.enable === 'boolean') tun = body.tun.enable;
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/configs') && method === 'GET') {
      return new Response(JSON.stringify({ tun: { enable: tun } }), { status: 200 });
    }
    if (url.endsWith('/proxies')) return new Response(JSON.stringify({ proxies: {} }), { status: 200 });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const spawnImpl = (_cmd: string, args: string[]) => {
    spawned.push({ cmd: _cmd, args });
    running = true;
    const yamlPath = args[args.indexOf('-f') + 1] ?? '';
    if (opts.tunEverEnabled === false) {
      tun = false;
    } else {
      try {
        const doc = parse(fs.readFileSync(yamlPath, 'utf8')) as any;
        tun = doc?.tun?.enable === true;
      } catch {
        tun = false;
      }
    }
    return {
      pid: 5555,
      on: () => {},
      unref: () => {},
      stdout: { on: () => {} },
      stderr: { on: () => {} },
    };
  };
  return { fetchImpl, spawnImpl, spawned, killed, originalFetch, tunState: () => tun, running: () => running };
}

function setupRuntime(proxy = baseProxy()): void {
  registerRuntimeConfigRef({
    proxy,
    ingressProxy: { enabled: true, port: INGRESS_PORT },
  } as any);
  setIngressProxyStatus({ running: true, port: INGRESS_PORT });
}

describe('global TUN capture state', () => {
  beforeEach(() => {
    clearTunCaptureState();
    resetTunCaptureStateCacheForTests();
  });
  afterEach(() => {
    clearTunCaptureState();
    resetTunCaptureStateCacheForTests();
  });

  test('writes, reads, validates and clears the ownership marker', () => {
    expect(readTunCaptureState()).toBeNull();
    const written = writeTunCaptureState(marker());
    expect(readTunCaptureState()).toEqual(written);
    expect(fs.existsSync(ingressProxyDataPath(TUN_STATE_FILE))).toBe(true);

    expect(() => writeTunCaptureState(marker({ ingressPort: 1, directPort: 1 }))).toThrow(/invalid/);
    expect(() => writeTunCaptureState(marker({ directListenerName: 'a,b' }))).toThrow(/invalid/);
    expect(() => writeTunCaptureState(marker({ directListenerName: 'a\nb' }))).toThrow(/invalid/);
    expect(() => writeTunCaptureState(marker({ ingressPort: 0 }))).toThrow(/invalid/);

    fs.writeFileSync(ingressProxyDataPath(TUN_STATE_FILE), '{"version":1,"platform":"x","setAt":"now"}', 'utf8');
    resetTunCaptureStateCacheForTests();
    expect(readTunCaptureState()).toBeNull();

    fs.writeFileSync(ingressProxyDataPath(TUN_STATE_FILE), '{broken', 'utf8');
    resetTunCaptureStateCacheForTests();
    expect(readTunCaptureState()).toBeNull();

    writeTunCaptureState(marker());
    clearTunCaptureState();
    expect(readTunCaptureState()).toBeNull();
    expect(fs.existsSync(ingressProxyDataPath(TUN_STATE_FILE))).toBe(false);
  });
});

describe('checkTunAvailability', () => {
  afterEach(() => {
    setTunAvailabilityForTests(undefined);
    resetTunPrivilegeCacheForTests();
  });

  test('honours the test override', () => {
    setTunAvailabilityForTests({ available: true });
    expect(checkTunAvailability({ platform: 'aix' })).toEqual({ available: true });
    setTunAvailabilityForTests({ available: false, reason: 'privilege-required' });
    expect(checkTunAvailability()).toEqual({ available: false, reason: 'privilege-required' });
  });

  test('reports each concrete refusal reason in order', () => {
    expect(checkTunAvailability({ platform: 'aix' })).toEqual({ available: false, reason: 'platform-unsupported' });
    const okBin = () => ({ path: '/opt/mihomo', source: 'configured' as const });
    expect(checkTunAvailability({
      platform: 'linux',
      hasTunDevice: () => false,
      resolveBinary: okBin,
      privilegeCheck: () => true,
    })).toEqual({ available: false, reason: 'driver-missing' });
    expect(checkTunAvailability({
      platform: 'win32',
      resolveBinary: () => ({ path: null, source: 'missing' } as never),
      privilegeCheck: () => true,
    })).toEqual({ available: false, reason: 'binary-missing' });
    expect(checkTunAvailability({
      platform: 'win32',
      resolveBinary: okBin,
      privilegeCheck: () => false,
    })).toEqual({ available: false, reason: 'privilege-required' });
    expect(checkTunAvailability({
      platform: 'linux',
      hasTunDevice: () => true,
      resolveBinary: okBin,
      privilegeCheck: () => true,
    })).toEqual({ available: true });
  });
});

describe('activeTunDirectProxyUrl', () => {
  afterEach(() => {
    setTunDirectProxyUrlForTests(undefined);
    clearTunCaptureState();
    resetTunCaptureStateCacheForTests();
    registerRuntimeConfigRef(undefined);
  });

  test('uses the test override and otherwise derives the URL from the marker', () => {
    setTunDirectProxyUrlForTests(null);
    expect(activeTunDirectProxyUrl()).toBeUndefined();
    setTunDirectProxyUrlForTests('http://ocr:pw@127.0.0.1:4666');
    expect(activeTunDirectProxyUrl()).toBe('http://ocr:pw@127.0.0.1:4666');
    setTunDirectProxyUrlForTests(undefined);

    expect(activeTunDirectProxyUrl()).toBeUndefined();
    writeTunCaptureState(marker());
    registerRuntimeConfigRef({ proxy: baseProxy() } as any);
    // A marker alone (boot window, dead core) must not route dials at the bypass port.
    expect(activeTunDirectProxyUrl()).toBeUndefined();
    markTunCaptureActive(true);
    expect(activeTunDirectProxyUrl()).toBe(mihomoDirectProxyEndpoint(14666, SECRET).url);
    registerRuntimeConfigRef({ proxy: { ...baseProxy(), mihomo: { ...baseProxy().mihomo!, controllerSecret: '' } } } as any);
    expect(activeTunDirectProxyUrl()).toBeUndefined();
  });
});

describe('global TUN controller', () => {
  let workDir: string;
  let core: ReturnType<typeof fakeCore>;

  beforeEach(() => {
    workDir = tempDir();
    clearTunCaptureState();
    resetTunCaptureStateCacheForTests();
    setTunAvailabilityForTests({ available: true });
    setupRuntime();
    core = fakeCore();
    globalThis.fetch = core.fetchImpl;
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir,
      fetchImpl: core.fetchImpl,
      spawnImpl: core.spawnImpl,
      killTreeImpl: (pid) => {
        core.killed.push(pid);
        return true;
      },
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      persistSecret: () => {},
      readyTimeoutMs: 1000,
      pollIntervalMs: 10,
    });
  });

  afterEach(() => {
    globalThis.fetch = core.originalFetch;
    setMihomoSidecarDepsForTests(null);
    setTunAvailabilityForTests(undefined);
    setIngressProxyStatus({ running: false });
    registerRuntimeConfigRef(undefined);
    clearTunCaptureState();
    resetTunCaptureStateCacheForTests();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  test('enable starts an owned core with the TUN capture layer and persists the marker', async () => {
    const state = await enableTunCapture({ ingressPort: INGRESS_PORT });
    expect(state.ingressPort).toBe(INGRESS_PORT);
    expect(state.directPort).toBeGreaterThan(0);
    expect(state.directPort).not.toBe(INGRESS_PORT);
    expect(state.directListenerName).toBe('ocr-direct');
    expect(readTunCaptureState()).toEqual(state);
    expect(core.spawned).toHaveLength(1);
    const doc = parse(fs.readFileSync(path.join(workDir, 'config.yaml'), 'utf8')) as any;
    expect(doc.tun.enable).toBe(true);
    expect(doc.listeners[0].port).toBe(state.directPort);
    expect(doc.rules[0]).toBe('IN-NAME,ocr-direct,DIRECT');
    expect(doc.rules[2]).toBe('IN-TYPE,TUN,OCR-INGRESS');
    expect(core.tunState()).toBe(true);
    expect(activeTunDirectProxyUrl()).toBe(mihomoDirectProxyEndpoint(state.directPort, SECRET).url);
    expect(JSON.stringify(core.killed)).not.toContain(SECRET);
  });

  test('enable refuses when ingress is not running or TUN is unavailable', async () => {
    setIngressProxyStatus({ running: false });
    await expect(enableTunCapture({ ingressPort: INGRESS_PORT })).rejects.toMatchObject({
      code: 'ingress-not-running',
    });
    expect(core.spawned).toHaveLength(0);

    setupRuntime();
    setTunAvailabilityForTests({ available: false, reason: 'privilege-required' });
    const err = await enableTunCapture({ ingressPort: INGRESS_PORT }).catch((e) => e);
    expect(err).toBeInstanceOf(TunCaptureError);
    expect(err.code).toBe('privilege-required');
    expect(readTunCaptureState()).toBeNull();
    expect(core.spawned).toHaveLength(0);
  });

  test('enable disarms and clears the marker when the core cannot activate TUN', async () => {
    const denied = fakeCore({ tunEverEnabled: false });
    globalThis.fetch = denied.fetchImpl;
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir,
      fetchImpl: denied.fetchImpl,
      spawnImpl: denied.spawnImpl,
      killTreeImpl: (pid) => {
        denied.killed.push(pid);
        return true;
      },
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      persistSecret: () => {},
      readyTimeoutMs: 1000,
      pollIntervalMs: 10,
    });
    const err = await enableTunCapture({ ingressPort: INGRESS_PORT }).catch((e) => e);
    expect(err).toBeInstanceOf(TunCaptureError);
    expect(err.code).toBe('tun-start-failed');
    expect(readTunCaptureState()).toBeNull();
    expect(denied.killed).toContain(5555);
    expect(denied.tunState()).toBe(false);
  }, 10_000);

  test('disable disarms TUN, clears the marker and reconciles the core', async () => {
    await enableTunCapture({ ingressPort: INGRESS_PORT });
    const result = await disableTunCapture();
    expect(result.stopped).toBe(true);
    expect(result.state?.ingressPort).toBe(INGRESS_PORT);
    expect(readTunCaptureState()).toBeNull();
    expect(core.tunState()).toBe(false);
    const again = await disableTunCapture();
    expect(again).toEqual({ stopped: false, state: null });
  });

  test('boot reconciliation clears an invalid marker but keeps a valid one', async () => {
    writeTunCaptureState(marker());
    setTunAvailabilityForTests({ available: false, reason: 'platform-unsupported' });
    await reconcileGlobalTunAtBoot();
    expect(readTunCaptureState()).toBeNull();
    // Disarm touched the patched fetch only (PATCH /configs), never a real core.
    expect(core.spawned).toHaveLength(0);

    setTunAvailabilityForTests({ available: true });
    setupRuntime();
    writeTunCaptureState(marker());
    await reconcileGlobalTunAtBoot();
    expect(readTunCaptureState()).not.toBeNull();

    setupRuntime({ ...baseProxy(), mihomo: { ...baseProxy().mihomo! } });
    registerRuntimeConfigRef({ proxy: baseProxy(), ingressProxy: { enabled: true, port: 4777 } } as any);
    await reconcileGlobalTunAtBoot();
    expect(readTunCaptureState()).toBeNull();
  });

  test('resume after ingress ready restarts a non-owned core and keeps the marker on success', async () => {
    writeTunCaptureState(marker());
    await resumeTunAfterIngressReady();
    expect(core.spawned).toHaveLength(1);
    expect(core.tunState()).toBe(true);
    expect(readTunCaptureState()).not.toBeNull();
    const doc = parse(fs.readFileSync(path.join(workDir, 'config.yaml'), 'utf8')) as any;
    expect(doc.tun.enable).toBe(true);
    expect(doc.listeners[0].port).toBe(14666);
  });

  test('ingress failure clears the marker', () => {
    writeTunCaptureState(marker());
    clearTunCaptureOnIngressFailure();
    expect(readTunCaptureState()).toBeNull();
  });
});
