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
  activeTunUpstreamProxyUrl,
  checkTunAvailability,
  clearTunCaptureState,
  markTunCaptureActive,
  readTunCaptureState,
  resetTunCaptureStateCacheForTests,
  resetTunPrivilegeCacheForTests,
  setTunAvailabilityForTests,
  setTunDirectProxyUrlForTests,
  setTunUpstreamProxyUrlForTests,
  resolveTunProxyEndpoint,
  tunCaptureRequiresDirectBypass,
  writeTunCaptureState,
  type TunCaptureState,
} from '../../src/ingress-proxy/global-tun.js';
import {
  TunCaptureError,
  quarantineTunCaptureOnIngressFailure,
  disableTunCapture,
  enableTunCapture,
  reconcileGlobalTunAtBoot,
  resumeTunAfterIngressReady,
  setGlobalTunControllerFetchForTests,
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

function fakeCore(opts: { tunEverEnabled?: boolean; failTunPatch?: boolean; capturedLines?: string[] } = {}) {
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
      if (opts.failTunPatch) throw new Error('controller stalled');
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
    expect(() => writeTunCaptureState(marker({ upstreamPort: 14666 }))).toThrow(/invalid/);
    expect(() => writeTunCaptureState(marker({ upstreamPort: INGRESS_PORT }))).toThrow(/invalid/);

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

  test('honours the test override', async () => {
    setTunAvailabilityForTests({ available: true });
    expect(await checkTunAvailability({ platform: 'aix' })).toEqual({ available: true });
    setTunAvailabilityForTests({ available: false, reason: 'privilege-required' });
    expect(await checkTunAvailability()).toEqual({ available: false, reason: 'privilege-required' });
  });

  test('reports each concrete refusal reason in order', async () => {
    expect(await checkTunAvailability({ platform: 'aix' })).toEqual({ available: false, reason: 'platform-unsupported' });
    const okBin = () => ({ path: '/opt/mihomo', source: 'configured' as const });
    expect(await checkTunAvailability({
      platform: 'linux',
      hasTunDevice: () => false,
      resolveBinary: okBin,
      privilegeCheck: () => true,
    })).toEqual({ available: false, reason: 'driver-missing' });
    expect(await checkTunAvailability({
      platform: 'win32',
      resolveBinary: () => ({ path: null, source: 'missing' } as never),
      privilegeCheck: () => true,
    })).toEqual({ available: false, reason: 'binary-missing' });
    expect(await checkTunAvailability({
      platform: 'win32',
      resolveBinary: okBin,
      privilegeCheck: () => false,
    })).toEqual({ available: false, reason: 'privilege-required' });
    expect(await checkTunAvailability({
      platform: 'win32',
      resolveBinary: okBin,
      privilegeCheck: () => true,
      hasWintun: () => false,
    })).toEqual({ available: false, reason: 'driver-missing' });
    expect(await checkTunAvailability({
      platform: 'win32',
      resolveBinary: okBin,
      privilegeCheck: () => true,
      hasWintun: () => true,
    })).toEqual({ available: true });
    expect(await checkTunAvailability({
      platform: 'linux',
      hasTunDevice: () => true,
      resolveBinary: okBin,
      privilegeCheck: () => true,
    })).toEqual({ available: true });
    // macOS TUN relies on the built-in utun device (no separate driver probe),
    // so only the core binary and root privilege gate availability.
    expect(await checkTunAvailability({
      platform: 'darwin',
      resolveBinary: () => ({ path: null, source: 'missing' } as never),
      privilegeCheck: () => true,
    })).toEqual({ available: false, reason: 'binary-missing' });
    expect(await checkTunAvailability({
      platform: 'darwin',
      resolveBinary: okBin,
      privilegeCheck: () => false,
    })).toEqual({ available: false, reason: 'privilege-required' });
    expect(await checkTunAvailability({
      platform: 'darwin',
      resolveBinary: okBin,
      privilegeCheck: () => true,
    })).toEqual({ available: true });
  });
});

describe('activeTunDirectProxyUrl', () => {
  afterEach(() => {
    setTunDirectProxyUrlForTests(undefined);
    setTunUpstreamProxyUrlForTests(undefined);
    clearTunCaptureState();
    resetTunCaptureStateCacheForTests();
    registerRuntimeConfigRef(undefined);
  });

  test('keeps the bypass armed whenever a marker exists and fails closed without its secret', () => {
    setTunDirectProxyUrlForTests(null);
    expect(activeTunDirectProxyUrl()).toBeUndefined();
    expect(tunCaptureRequiresDirectBypass()).toBe(false);
    setTunDirectProxyUrlForTests('http://ocr:pw@127.0.0.1:4666');
    expect(activeTunDirectProxyUrl()).toBe('http://ocr:pw@127.0.0.1:4666');
    setTunDirectProxyUrlForTests(undefined);

    expect(activeTunDirectProxyUrl()).toBeUndefined();
    writeTunCaptureState(marker());
    registerRuntimeConfigRef({ proxy: baseProxy() } as any);
    // An orphan core may still own the routes before this process marks the
    // runtime active. The marker alone must therefore keep the bypass armed.
    expect(activeTunDirectProxyUrl()).toBe(mihomoDirectProxyEndpoint(14666, SECRET).url);
    expect(activeTunUpstreamProxyUrl()).toBeUndefined();
    expect(resolveTunProxyEndpoint('http://remote-proxy.test:8080')).toEqual({
      mode: 'blocked',
      reason: 'tun-upstream-unavailable',
    });
    markTunCaptureActive(true);
    expect(activeTunDirectProxyUrl()).toBe(mihomoDirectProxyEndpoint(14666, SECRET).url);
    registerRuntimeConfigRef({ proxy: { ...baseProxy(), mihomo: { ...baseProxy().mihomo!, controllerSecret: '' } } } as any);
    expect(activeTunDirectProxyUrl()).toBeUndefined();
    expect(tunCaptureRequiresDirectBypass()).toBe(true);
  });

  test('derives the sealed manual upstream endpoint and never rewrites loopback proxies', () => {
    writeTunCaptureState(marker({ upstreamPort: 14667 }));
    registerRuntimeConfigRef({
      proxy: {
        ...baseProxy(),
        mode: 'manual',
        url: 'socks5://user:pw@remote-proxy.test:1080',
      },
    } as any);
    const upstream = activeTunUpstreamProxyUrl();
    expect(upstream).toBe(mihomoDirectProxyEndpoint(14667, SECRET).url);
    expect(resolveTunProxyEndpoint('socks5://user:pw@remote-proxy.test:1080')).toEqual({
      mode: 'endpoint',
      url: upstream,
    });
    expect(resolveTunProxyEndpoint('http://127.0.0.1:7890')).toEqual({
      mode: 'endpoint',
      url: 'http://127.0.0.1:7890',
    });
    registerRuntimeConfigRef({
      proxy: { ...baseProxy(), mode: 'manual', url: 'http://other-proxy.test:8080' },
    } as any);
    expect(resolveTunProxyEndpoint('socks5://user:pw@remote-proxy.test:1080')).toEqual({
      mode: 'blocked',
      reason: 'tun-upstream-unavailable',
    });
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
    // MihomoClient defaults to the raw loopback transport; route its controller
    // calls through whichever fake fetch the test installed on globalThis.
    setGlobalTunControllerFetchForTests((input, init) => globalThis.fetch(input, init));
    // The no-core scenarios model a previous OCR-owned child that has really
    // exited, not merely a controller that failed to answer.
    fs.writeFileSync(path.join(workDir, 'mihomo.pid'), '99999999');
    fs.writeFileSync(path.join(workDir, 'owner'), 'spawned');
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir,
      fetchImpl: core.fetchImpl,
      spawnImpl: core.spawnImpl,
      // The spawn path's controller-identity check must resolve to the fake
      // core's pid — a real lookup here would race a sibling worker's
      // listeners and could report the fake core as a foreign holder.
      pidByPortImpl: () => 5555,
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
    setGlobalTunControllerFetchForTests(null);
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
    expect(state.upstreamPort).toBeGreaterThan(0);
    expect(state.upstreamPort).not.toBe(state.directPort);
    expect(state.directListenerName).toBe('ocr-direct');
    expect(readTunCaptureState()).toEqual(state);
    expect(core.spawned).toHaveLength(1);
    const doc = parse(fs.readFileSync(path.join(workDir, 'config.yaml'), 'utf8')) as any;
    expect(doc.tun.enable).toBe(true);
    expect(doc.listeners[0].port).toBe(state.directPort);
    expect(doc.rules[0]).toBe('IN-NAME,ocr-direct,DIRECT');
    expect(doc.rules).toContain('AND,((NETWORK,TCP),(IN-TYPE,TUN),(DST-PORT,443)),OCR-INGRESS');
    expect(doc.rules).toContain('AND,((NETWORK,TCP),(IN-TYPE,TUN)),OCR-SOCKS');
    expect(core.tunState()).toBe(true);
    expect(activeTunDirectProxyUrl()).toBe(mihomoDirectProxyEndpoint(state.directPort, SECRET).url);
    expect(JSON.stringify(core.killed)).not.toContain(SECRET);
  });

  test('manual remote egress is rendered behind the sealed upstream listener', async () => {
    const manual: ProxyConfig = {
      ...baseProxy(),
      mode: 'manual',
      url: 'https://alice:secret@remote-proxy.example:8443',
    };
    setupRuntime(manual);
    const state = await enableTunCapture({ ingressPort: INGRESS_PORT, proxy: manual });
    const doc = parse(fs.readFileSync(path.join(workDir, 'config.yaml'), 'utf8')) as any;
    expect(doc.listeners).toHaveLength(2);
    expect(doc.listeners[1]).toMatchObject({
      name: 'ocr-upstream',
      type: 'mixed',
      listen: '127.0.0.1',
      port: state.upstreamPort,
      udp: true,
    });
    expect(doc.proxies).toContainEqual({
      name: 'OCR-UPSTREAM',
      type: 'http',
      server: 'remote-proxy.example',
      port: 8443,
      username: 'alice',
      password: 'secret',
      tls: true,
      sni: 'remote-proxy.example',
    });
    expect(doc.rules[0]).toBe('IN-NAME,ocr-direct,DIRECT');
    expect(doc.rules[1]).toBe('IN-NAME,ocr-upstream,OCR-UPSTREAM');
    expect(doc.rules[2]).toBe('AND,((IN-TYPE,TUN),(DOMAIN,remote-proxy.example),(DST-PORT,8443)),DIRECT');
    expect(doc.dns['fake-ip-filter']).toContain('remote-proxy.example');
    expect(activeTunUpstreamProxyUrl()).toBe(mihomoDirectProxyEndpoint(state.upstreamPort!, SECRET).url);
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

  test('a live core with a failing controller is never mistaken for a stopped core', async () => {
    const stalled = fakeCore({ failTunPatch: true });
    globalThis.fetch = stalled.fetchImpl;
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir,
      fetchImpl: stalled.fetchImpl,
      spawnImpl: stalled.spawnImpl,
      killTreeImpl: (pid) => {
        stalled.killed.push(pid);
        return true;
      },
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      persistSecret: () => {},
      readyTimeoutMs: 1000,
      pollIntervalMs: 10,
    });
    await enableTunCapture({ ingressPort: INGRESS_PORT });
    await expect(disableTunCapture()).rejects.toMatchObject({ code: 'tun-stop-failed' });
    expect(readTunCaptureState()).not.toBeNull();
    expect(stalled.tunState()).toBe(true);
  });

  test('disable keeps the marker and reports an error when TUN cannot be disarmed', async () => {
    writeTunCaptureState(marker());
    fs.rmSync(path.join(workDir, 'mihomo.pid'), { force: true });
    fs.rmSync(path.join(workDir, 'owner'), { force: true });
    setupRuntime({
      ...baseProxy(),
      mihomo: { ...baseProxy().mihomo!, controllerSecret: '' },
    });
    await expect(disableTunCapture()).rejects.toMatchObject({ code: 'tun-stop-failed' });
    expect(readTunCaptureState()).not.toBeNull();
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
    expect(readTunCaptureState()?.upstreamPort).toBeGreaterThan(0);
    const doc = parse(fs.readFileSync(path.join(workDir, 'config.yaml'), 'utf8')) as any;
    expect(doc.tun.enable).toBe(true);
    expect(doc.listeners[0].port).toBe(14666);
  });

  test('ingress failure clears the marker only after TUN is confirmed off', async () => {
    writeTunCaptureState(marker());
    await quarantineTunCaptureOnIngressFailure();
    expect(readTunCaptureState()).toBeNull();
  });

  test('ingress failure keeps the marker when the core cannot be disarmed', async () => {
    writeTunCaptureState(marker());
    fs.rmSync(path.join(workDir, 'mihomo.pid'), { force: true });
    fs.rmSync(path.join(workDir, 'owner'), { force: true });
    setupRuntime({
      ...baseProxy(),
      mihomo: { ...baseProxy().mihomo!, controllerSecret: '' },
    });
    await quarantineTunCaptureOnIngressFailure();
    expect(readTunCaptureState()).not.toBeNull();
  });
});
