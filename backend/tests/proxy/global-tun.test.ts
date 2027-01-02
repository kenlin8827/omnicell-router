import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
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
  isTunCaptureActive,
  isTunRestoreInFlight,
  markTunCaptureActive,
  readTunCaptureState,
  resetTunCaptureStateCacheForTests,
  resetTunPrivilegeCacheForTests,
  resetTunRestoreInFlightForTests,
  setTunAdapterProbeForTests,
  setTunAvailabilityForTests,
  setTunDirectProxyUrlForTests,
  setTunUpstreamProxyUrlForTests,
  resolveTunProxyEndpoint,
  resolveTunUdpProxyEndpoint,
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
  runTunCaptureWatchdogTick,
  setGlobalTunControllerFetchForTests,
  setTunSystemProxyTakeoverForTests,
  withTunAutoRecoveryPaused,
} from '../../src/ingress-proxy/global-tun-controller.js';
import { mihomoDirectProxyEndpoint, mihomoTunUpstreamEndpoint } from '../../src/egress-proxy/mihomo-auth.js';
import { setMihomoSidecarDepsForTests } from '../../src/egress-proxy/mihomo-sidecar.js';
import { ingressProxyDataPath } from '../../src/ingress-proxy/data-dir.js';
import {
  clearChosenGlobalProxyMode,
  readChosenGlobalProxyMode,
} from '../../src/ingress-proxy/global-proxy.js';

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

function fakeCore(opts: {
  tunEverEnabled?: boolean;
  failTunPatch?: boolean;
  ignoreTunPatch?: boolean;
  pid?: number;
  capturedLines?: string[];
  diesOnKill?: boolean;
} = {}) {
  let running = false;
  let tun = false;
  let reloads = 0;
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
        reloads += 1;
        const body = JSON.parse(String(init?.body ?? '{}'));
        const doc = parse(fs.readFileSync(body.path, 'utf8')) as any;
        tun = doc?.tun?.enable === true;
      }
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/configs') && method === 'PATCH') {
      if (opts.failTunPatch) throw new Error('controller stalled');
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (!opts.ignoreTunPatch && typeof body?.tun?.enable === 'boolean') tun = body.tun.enable;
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
      pid: opts.pid ?? 5555,
      on: () => {},
      unref: () => {},
      stdout: { on: () => {} },
      stderr: { on: () => {} },
    };
  };
  return {
    fetchImpl,
    spawnImpl,
    spawned,
    killed,
    originalFetch,
    tunState: () => tun,
    setTun: (value: boolean) => { tun = value; },
    stop: () => { running = false; tun = false; },
    reloadCount: () => reloads,
    running: () => running,
    // With `diesOnKill` the controller falls silent the moment the core is
    // killed, as a real process does; by default the fake keeps answering.
    kill: (pid: number): boolean => {
      killed.push(pid);
      if (opts.diesOnKill) running = false;
      return true;
    },
  };
}

function wireCore(target: ReturnType<typeof fakeCore>, pid: number, workDir: string): void {
  globalThis.fetch = target.fetchImpl;
  setGlobalTunControllerFetchForTests((input, init) => globalThis.fetch(input, init));
  setMihomoSidecarDepsForTests({
    config: baseProxy(),
    workDir,
    fetchImpl: target.fetchImpl,
    spawnImpl: target.spawnImpl,
    gatewayElevated: () => true,
    pidByPortImpl: () => pid,
    killTreeImpl: (p) => {
      target.killed.push(p);
      return true;
    },
    binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
    persistSecret: () => {},
    readyTimeoutMs: 1000,
    pollIntervalMs: 10,
  });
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
    // A session that cannot show a consent dialog keeps the manual-start refusal.
    const noPrompt = () => false;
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
      canRequestElevation: noPrompt,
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
    })).toEqual({ available: true, elevation: 'granted' });
    expect(await checkTunAvailability({
      platform: 'linux',
      hasTunDevice: () => true,
      resolveBinary: okBin,
      privilegeCheck: () => true,
    })).toEqual({ available: true, elevation: 'granted' });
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
      canRequestElevation: noPrompt,
    })).toEqual({ available: false, reason: 'privilege-required' });
    expect(await checkTunAvailability({
      platform: 'darwin',
      resolveBinary: okBin,
      privilegeCheck: () => true,
    })).toEqual({ available: true, elevation: 'granted' });
  });

  test('an unprivileged gateway that can ask for elevation is offered TUN as a prompt (ADR-0065)', async () => {
    const okBin = () => ({ path: '/opt/mihomo', source: 'configured' as const });
    // Windows: the consent dialog is always available to a desktop session.
    expect(await checkTunAvailability({
      platform: 'win32',
      resolveBinary: okBin,
      privilegeCheck: () => false,
      hasWintun: () => true,
    })).toEqual({ available: true, elevation: 'prompt' });
    // The driver refusal still comes AFTER the privilege answer, prompt or not.
    expect(await checkTunAvailability({
      platform: 'win32',
      resolveBinary: okBin,
      privilegeCheck: () => false,
      hasWintun: () => false,
    })).toEqual({ available: false, reason: 'driver-missing' });
    // Linux: a display-less or SSH session has nothing to show the dialog.
    expect(await checkTunAvailability({
      platform: 'linux',
      hasTunDevice: () => true,
      resolveBinary: okBin,
      privilegeCheck: () => false,
      canRequestElevation: () => true,
    })).toEqual({ available: true, elevation: 'prompt' });
    expect(await checkTunAvailability({
      platform: 'linux',
      hasTunDevice: () => true,
      resolveBinary: okBin,
      privilegeCheck: () => false,
      canRequestElevation: () => false,
    })).toEqual({ available: false, reason: 'privilege-required' });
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
    expect(upstream).toBe(mihomoTunUpstreamEndpoint(14667, SECRET, 'socks5://user:pw@remote-proxy.test:1080'));
    expect(resolveTunProxyEndpoint('socks5://user:pw@remote-proxy.test:1080')).toEqual({
      mode: 'endpoint',
      url: mihomoTunUpstreamEndpoint(14667, SECRET, 'socks5://user:pw@remote-proxy.test:1080'),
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

  test('selects distinct URL credentials for TCP and UDP and refuses unrelated proxies', () => {
    const first = 'http://alice:pw@first.example:8080';
    const second = 'socks5://bob:pw@second.example:1080';
    writeTunCaptureState(marker({ upstreamPort: 14667 }));
    registerRuntimeConfigRef({ proxy: { ...baseProxy(), mode: 'url', endpoints: [
      { id: 'a', name: 'A', url: first, primary: true }, { id: 'b', name: 'B', url: second },
    ] } } as any);
    expect(resolveTunProxyEndpoint(first)).toEqual({ mode: 'endpoint', url: mihomoTunUpstreamEndpoint(14667, SECRET, first) });
    expect(resolveTunProxyEndpoint(second)).toEqual({ mode: 'endpoint', url: mihomoTunUpstreamEndpoint(14667, SECRET, second) });
    expect(resolveTunUdpProxyEndpoint(first)).toEqual({ mode: 'endpoint', url: mihomoTunUpstreamEndpoint(14667, SECRET, first, true) });
    expect(resolveTunUdpProxyEndpoint(second)).toEqual({ mode: 'blocked', reason: 'tun-upstream-unavailable' });
    expect(resolveTunProxyEndpoint('http://unrelated.example:8080')).toEqual({ mode: 'blocked', reason: 'tun-upstream-unavailable' });
    expect(mihomoTunUpstreamEndpoint(14667, SECRET, first)).not.toBe(mihomoTunUpstreamEndpoint(14667, SECRET, `${first}x`));
  });
});

describe('global TUN controller', () => {
  let workDir: string;
  let core: ReturnType<typeof fakeCore>;

  beforeEach(() => {
    workDir = tempDir();
    clearTunCaptureState();
    clearChosenGlobalProxyMode();
    resetTunCaptureStateCacheForTests();
    resetTunRestoreInFlightForTests();
    setTunAvailabilityForTests({ available: true });
    setupRuntime();
    // The machine this suite runs on is not the machine under test: a TUN
    // enable asks it for foreign TUN adapters (a platform command) and clears
    // its system proxy once capture is up. Both are answered here instead.
    setTunAdapterProbeForTests(async () => ({ supported: true, adapters: [] }));
    setTunSystemProxyTakeoverForTests(async () => {});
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
      // These tests exercise the privileged-gateway path (the core as OUR
      // child); the supervisor path has its own suite.
      gatewayElevated: () => true,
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
    setTunAdapterProbeForTests(null);
    setTunSystemProxyTakeoverForTests(null);
    setIngressProxyStatus({ running: false });
    registerRuntimeConfigRef(undefined);
    clearTunCaptureState();
    clearChosenGlobalProxyMode();
    resetTunCaptureStateCacheForTests();
    resetTunRestoreInFlightForTests();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  test('records TUN as the chosen mode on enable and clears it only on an explicit disable', async () => {
    expect(readChosenGlobalProxyMode()).toBeNull();
    await enableTunCapture({ ingressPort: INGRESS_PORT });
    expect(readChosenGlobalProxyMode()).toBe('tun');

    await disableTunCapture();
    expect(readChosenGlobalProxyMode()).toBeNull();
  });

  test('a boot check that drops an unrestorable marker keeps the chosen TUN mode', async () => {
    writeTunCaptureState(marker());
    setTunAvailabilityForTests({ available: false, reason: 'driver-missing' });

    await reconcileGlobalTunAtBoot();

    // The fail-closed ownership marker is gone, but the operator's selection
    // survives so the console can point back to the Global Proxy page.
    expect(readTunCaptureState()).toBeNull();
    expect(readChosenGlobalProxyMode()).toBe('tun');
  });

  test('a resume that cannot restore capture keeps the chosen TUN mode', async () => {
    writeTunCaptureState(marker());
    setTunAvailabilityForTests({ available: false, reason: 'driver-missing' });

    await resumeTunAfterIngressReady();

    expect(readTunCaptureState()).toBeNull();
    expect(readChosenGlobalProxyMode()).toBe('tun');
  });

  test('a boot resume waiting on the consent dialog reports restoring until the dialog is answered', async () => {
    const binDir = tempDir();
    const binary = path.join(binDir, 'mihomo');
    fs.writeFileSync(binary, 'placeholder core binary');
    writeTunCaptureState(marker());
    setTunAvailabilityForTests({ available: true, elevation: 'prompt' });
    let answer!: (result: { outcome: 'declined'; detail: string }) => void;
    const dialog = new Promise<{ outcome: 'declined'; detail: string }>((resolve) => { answer = resolve; });
    let dialogShown!: () => void;
    const shown = new Promise<void>((resolve) => { dialogShown = resolve; });
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir,
      fetchImpl: core.fetchImpl,
      spawnImpl: core.spawnImpl,
      // An unprivileged gateway: restoring TUN asks the OS for the privileged
      // supervisor, and the consent dialog is the operator's to answer.
      gatewayElevated: () => false,
      binaryResolver: () => ({ path: binary, source: 'configured' }),
      persistSecret: () => {},
      elevationImpl: () => {
        dialogShown();
        return dialog;
      },
      pidByPortImpl: () => 5555,
      killTreeImpl: () => true,
      readyTimeoutMs: 200,
      pollIntervalMs: 10,
    });
    let resume: Promise<void> | null = null;
    let answered = false;
    const answerAndSettle = async () => {
      if (!answered) {
        answered = true;
        answer({ outcome: 'declined', detail: 'the administrator prompt was dismissed' });
      }
      // Never strand the serialised controller/sidecar queues behind an
      // unanswered dialog, or every later test in this file times out.
      if (resume) await Promise.race([resume.catch(() => {}), new Promise((r) => setTimeout(r, 10_000))]);
    };
    try {
      expect(isTunRestoreInFlight()).toBe(false);
      resume = resumeTunAfterIngressReady();
      await Promise.race([
        shown,
        new Promise((_, reject) => setTimeout(() => reject(new Error('the resume never asked for consent')), 10_000)),
      ]);
      expect(isTunRestoreInFlight()).toBe(true);
      expect(readChosenGlobalProxyMode()).toBe('tun');
      // Fail-closed invariant + ADR-0065 §7: the ownership marker is NOT
      // written while the consent dialog sits unanswered (gateway egress must
      // not block behind a minutes-long UAC prompt); it is persisted via
      // `onBeforeTunActivate` only after consent is granted, right before the
      // core starts.
      expect(readTunCaptureState()).toBeNull();
    } finally {
      await answerAndSettle();
      fs.rmSync(binDir, { recursive: true, force: true });
    }
    expect(isTunRestoreInFlight()).toBe(false);
    expect(readTunCaptureState()).toBeNull();
    expect(readChosenGlobalProxyMode()).toBe('tun');
  });

  test('quarantine on ingress failure keeps the chosen TUN mode even without a prior boot check', async () => {
    writeTunCaptureState(marker());
    expect(readChosenGlobalProxyMode()).toBeNull();

    await quarantineTunCaptureOnIngressFailure('test ingress stop');

    expect(readTunCaptureState()).toBeNull();
    expect(readChosenGlobalProxyMode()).toBe('tun');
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
    expect(doc.rules[1]).toMatch(/^IN-USER,ocr-upstream-[0-9a-f]+,OCR-UPSTREAM$/);
    expect(doc.rules[2]).toBe('AND,((NETWORK,UDP),(IN-NAME,ocr-upstream)),OCR-UPSTREAM');
    expect(doc.rules[3]).toBe('IN-NAME,ocr-upstream,REJECT');
    expect(doc.rules[4]).toBe('AND,((IN-TYPE,TUN),(DOMAIN,remote-proxy.example),(DST-PORT,8443)),DIRECT');
    expect(doc.dns['fake-ip-filter']).toContain('remote-proxy.example');
    expect(activeTunUpstreamProxyUrl()).toBe(mihomoTunUpstreamEndpoint(state.upstreamPort!, SECRET, manual.url!));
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
      gatewayElevated: () => true,
      pidByPortImpl: () => 5555,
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

  test('a failed start that left no core running clears the marker and brings the core back without TUN', async () => {
    // The fake above keeps answering its controller after being "killed", so
    // the rollback disarms through a PATCH. A real core is silent from the
    // moment it dies: with no controller to PATCH and no owner marker left to
    // confirm, the marker used to be kept fail-closed over a machine that had
    // no core at all, and TUN could no longer be turned off. The sidecar's own
    // statement that it reaped its child is the proof in that case.
    const dying = fakeCore({ tunEverEnabled: false, diesOnKill: true });
    globalThis.fetch = dying.fetchImpl;
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir,
      fetchImpl: dying.fetchImpl,
      spawnImpl: dying.spawnImpl,
      gatewayElevated: () => true,
      pidByPortImpl: () => 5555,
      killTreeImpl: dying.kill,
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      persistSecret: () => {},
      readyTimeoutMs: 1000,
      pollIntervalMs: 10,
    });
    const err = await enableTunCapture({ ingressPort: INGRESS_PORT }).catch((e) => e);
    expect(err.code).toBe('tun-start-failed');
    expect(readTunCaptureState()).toBeNull();
    // The core came back as the gateway's own child, without the TUN layer.
    expect(dying.spawned).toHaveLength(2);
    expect(dying.tunState()).toBe(false);
    expect(fs.readFileSync(path.join(workDir, 'owner'), 'utf8')).toBe('spawned');
    // TUN is off, so a later disable is the plain no-op instead of a refusal.
    expect(await disableTunCapture()).toEqual({ stopped: false, state: null });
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
      gatewayElevated: () => true,
      pidByPortImpl: () => 5555,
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

  test('enable reuses persisted ports and hot-reloads a healthy owned core without killing it', async () => {
    const live = fakeCore({ pid: process.pid });
    wireCore(live, process.pid, workDir);
    const first = await enableTunCapture({ ingressPort: INGRESS_PORT });
    expect(live.spawned).toHaveLength(1);
    expect(first.upstreamPort).toBeGreaterThan(0);
    // Simulate a core whose runtime lost the TUN captures (e.g. a manual
    // PATCH /configs tun.enable=false) while the marker and ports survive.
    live.setTun(false);
    const second = await enableTunCapture({ ingressPort: INGRESS_PORT });
    expect(second.directPort).toBe(first.directPort);
    expect(second.upstreamPort).toBe(first.upstreamPort);
    expect(second.ingressPort).toBe(INGRESS_PORT);
    expect(live.spawned).toHaveLength(1);
    expect(live.killed).toEqual([]);
    expect(live.reloadCount()).toBeGreaterThanOrEqual(1);
    expect(live.tunState()).toBe(true);
    expect(readTunCaptureState()).toEqual(second);
  });

  test('disable verifies the TUN read-back instead of trusting PATCH 204', async () => {
    const sticky = fakeCore({ pid: process.pid, ignoreTunPatch: true });
    wireCore(sticky, process.pid, workDir);
    await enableTunCapture({ ingressPort: INGRESS_PORT });
    await expect(disableTunCapture()).rejects.toMatchObject({ code: 'tun-stop-failed' });
    expect(readTunCaptureState()).not.toBeNull();
    expect(sticky.tunState()).toBe(true);
    // The controller ignored the patch, so the gateway tries to stop its own
    // child; this fake keeps answering /version, so capture is not yet proven
    // off and the fail-closed marker must survive.
    expect(sticky.killed).toEqual([process.pid]);
  });

  test('disable force-stops an owned core that ignores the TUN patch and clears the marker', async () => {
    const stubborn = fakeCore({ pid: process.pid, ignoreTunPatch: true });
    wireCore(stubborn, process.pid, workDir);
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir,
      fetchImpl: stubborn.fetchImpl,
      spawnImpl: stubborn.spawnImpl,
      gatewayElevated: () => true,
      pidByPortImpl: () => stubborn.running() ? process.pid : null,
      killTreeImpl: (pid) => {
        stubborn.killed.push(pid);
        stubborn.stop();
        return true;
      },
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      persistSecret: () => {},
      readyTimeoutMs: 1000,
      pollIntervalMs: 10,
    });
    await enableTunCapture({ ingressPort: INGRESS_PORT });
    const result = await disableTunCapture();
    expect(result.stopped).toBe(true);
    expect(readTunCaptureState()).toBeNull();
    expect(stubborn.killed).toEqual([process.pid]);
    expect(stubborn.tunState()).toBe(false);
  });

  test('disable clears residual runtime and generated TUN config even without a marker', async () => {
    const live = fakeCore({ pid: process.pid });
    wireCore(live, process.pid, workDir);
    await enableTunCapture({ ingressPort: INGRESS_PORT });
    clearTunCaptureState();
    expect(readTunCaptureState()).toBeNull();
    expect(live.tunState()).toBe(true);
    const result = await disableTunCapture();
    expect(result).toEqual({ stopped: true, state: null });
    expect(live.tunState()).toBe(false);
    const doc = parse(fs.readFileSync(path.join(workDir, 'config.yaml'), 'utf8')) as any;
    expect(doc.tun).toBeUndefined();
    expect(doc.listeners).toBeUndefined();
  });

  test('watchdog restores TUN when a healthy core loses the capture layer', async () => {
    const live = fakeCore({ pid: process.pid });
    wireCore(live, process.pid, workDir);
    const state = await enableTunCapture({ ingressPort: INGRESS_PORT });
    live.setTun(false);
    await runTunCaptureWatchdogTick();
    expect(live.tunState()).toBe(true);
    expect(readTunCaptureState()).toEqual(state);
    expect(live.spawned).toHaveLength(1);
    expect(live.killed).toEqual([]);
    expect(live.reloadCount()).toBeGreaterThanOrEqual(1);
  });

  test('watchdog clears TUN when the ingress describing the marker becomes disabled', async () => {
    const live = fakeCore({ pid: process.pid });
    wireCore(live, process.pid, workDir);
    await enableTunCapture({ ingressPort: INGRESS_PORT });
    registerRuntimeConfigRef({
      proxy: baseProxy(),
      ingressProxy: { enabled: false, port: INGRESS_PORT },
    } as any);
    await runTunCaptureWatchdogTick();
    expect(readTunCaptureState()).toBeNull();
    expect(live.tunState()).toBe(false);
    const doc = parse(fs.readFileSync(path.join(workDir, 'config.yaml'), 'utf8')) as any;
    expect(doc.tun).toBeUndefined();
  });

  test('disable clears a marker when the spawned core already exited and removed its own markers', async () => {
    writeTunCaptureState(marker());
    // A core that exits on its own runs the sidecar exit handler, which removes
    // mihomo.pid and owner; the positive spawned-pid proof is gone.
    fs.rmSync(path.join(workDir, 'mihomo.pid'), { force: true });
    fs.rmSync(path.join(workDir, 'owner'), { force: true });
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir,
      fetchImpl: core.fetchImpl,
      spawnImpl: core.spawnImpl,
      portProbeImpl: () => false,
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
    const result = await disableTunCapture();
    expect(result.stopped).toBe(true);
    expect(result.state?.ingressPort).toBe(INGRESS_PORT);
    expect(readTunCaptureState()).toBeNull();
  });

  test('a TUN enable hands the machine over to TUN only once capture is confirmed up, whoever wrote the system proxy', async () => {
    // The snapshot is the record of a system proxy OCR itself wrote, and the
    // takeover must not consult it: a proxy another application set is cleared
    // just the same. It is cleared AFTER the core reports TUN on — one cleared
    // before the start would leave the machine with no capture at all when the
    // start then fails.
    const snapshot = path.join(ingressProxyDataPath(), 'global-proxy.json');
    fs.rmSync(snapshot, { force: true });
    const takeovers: Array<{ tun: boolean; marker: boolean; snapshot: boolean; port: number }> = [];
    setTunSystemProxyTakeoverForTests(async (port) => {
      takeovers.push({ tun: core.tunState(), marker: readTunCaptureState() !== null, snapshot: fs.existsSync(snapshot), port });
    });
    const state = await enableTunCapture({ ingressPort: INGRESS_PORT });
    expect(takeovers).toEqual([{ tun: true, marker: true, snapshot: false, port: INGRESS_PORT }]);
    expect(readTunCaptureState()).toEqual(state);
    expect(isTunCaptureActive()).toBe(true);
  });

  test('an enable while already capturing still clears the system proxy', async () => {
    // Another application can assert a system proxy while TUN is already up;
    // the operator clicking TUN again means the machine is TUN's.
    await enableTunCapture({ ingressPort: INGRESS_PORT });
    const takeovers: number[] = [];
    setTunSystemProxyTakeoverForTests(async () => { takeovers.push(1); });
    const again = await enableTunCapture({ ingressPort: INGRESS_PORT });
    expect(again).toEqual(readTunCaptureState());
    expect(core.spawned).toHaveLength(1);
    expect(takeovers).toHaveLength(1);
  });

  test('a failed start never reaches the system proxy', async () => {
    const denied = fakeCore({ tunEverEnabled: false });
    globalThis.fetch = denied.fetchImpl;
    setMihomoSidecarDepsForTests({
      config: baseProxy(),
      workDir,
      fetchImpl: denied.fetchImpl,
      spawnImpl: denied.spawnImpl,
      gatewayElevated: () => true,
      killTreeImpl: (pid) => {
        denied.killed.push(pid);
        return true;
      },
      binaryResolver: () => ({ path: '/opt/mihomo', source: 'configured' }),
      persistSecret: () => {},
      readyTimeoutMs: 1000,
      pollIntervalMs: 10,
    });
    const takeovers: number[] = [];
    setTunSystemProxyTakeoverForTests(async () => { takeovers.push(1); });
    const err = await enableTunCapture({ ingressPort: INGRESS_PORT }).catch((e) => e);
    expect(err.code).toBe('tun-start-failed');
    expect(takeovers).toHaveLength(0);
  }, 10_000);

  test('watchdog disarms immediately when TUN is still active but the ingress stopped', async () => {
    const live = fakeCore({ pid: process.pid });
    wireCore(live, process.pid, workDir);
    await enableTunCapture({ ingressPort: INGRESS_PORT });
    setIngressProxyStatus({ running: false, error: 'listener crashed', errorCode: 'start_failed' });
    await runTunCaptureWatchdogTick();
    expect(live.tunState()).toBe(false);
    expect(readTunCaptureState()).toBeNull();
    const doc = parse(fs.readFileSync(path.join(workDir, 'config.yaml'), 'utf8')) as any;
    expect(doc.tun).toBeUndefined();
  });

  test('watchdog cleans a residual TUN config when the ownership marker is lost', async () => {
    const live = fakeCore({ pid: process.pid });
    wireCore(live, process.pid, workDir);
    await enableTunCapture({ ingressPort: INGRESS_PORT });
    clearTunCaptureState();
    expect(live.tunState()).toBe(true);
    await runTunCaptureWatchdogTick();
    expect(live.tunState()).toBe(false);
    const doc = parse(fs.readFileSync(path.join(workDir, 'config.yaml'), 'utf8')) as any;
    expect(doc.tun).toBeUndefined();
  });

  test('resume reallocates persisted ports that another process now holds', async () => {
    const occupied = net.createServer();
    await new Promise<void>((resolve) => occupied.listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolve));
    const held = (occupied.address() as { port: number }).port;
    const occupied2 = net.createServer();
    await new Promise<void>((resolve) => occupied2.listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolve));
    const held2 = (occupied2.address() as { port: number }).port;
    try {
      writeTunCaptureState(marker({ directPort: held, upstreamPort: held2 }));
      await resumeTunAfterIngressReady();
      const state = readTunCaptureState();
      expect(state).not.toBeNull();
      expect(state!.directPort).not.toBe(held);
      expect(state!.upstreamPort).not.toBe(held2);
      expect(core.tunState()).toBe(true);
      const doc = parse(fs.readFileSync(path.join(workDir, 'config.yaml'), 'utf8')) as any;
      const listenerPorts = doc.listeners.map((listener: any) => listener.port);
      expect(listenerPorts).toContain(state!.directPort);
      expect(listenerPorts).not.toContain(held);
      expect(listenerPorts).not.toContain(held2);
    } finally {
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
      await new Promise<void>((resolve) => occupied2.close(() => resolve()));
    }
  });

  test('a paused watchdog does not heal and resumes only after the operation settles', async () => {
    const live = fakeCore({ pid: process.pid });
    wireCore(live, process.pid, workDir);
    await enableTunCapture({ ingressPort: INGRESS_PORT });
    live.setTun(false);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const paused = withTunAutoRecoveryPaused(async () => {
      await gate;
      return 'stopped';
    });
    await runTunCaptureWatchdogTick();
    expect(live.tunState()).toBe(false);
    release();
    await expect(paused).resolves.toBe('stopped');
    await runTunCaptureWatchdogTick();
    expect(live.tunState()).toBe(true);
  });

  test('a system proxy that cannot be cleared rolls TUN back and leaves no marker', async () => {
    setTunSystemProxyTakeoverForTests(async () => { throw new Error('registry key locked'); });
    const err = await enableTunCapture({ ingressPort: INGRESS_PORT }).catch((e) => e);
    expect(err).toBeInstanceOf(TunCaptureError);
    expect(err.code).toBe('system-proxy-clear-failed');
    expect(err.message).toContain('registry key locked');
    // Two capture modes at once is the one outcome worse than neither: the
    // machine is handed back to the owner it had, and nothing of ours remains.
    expect(readTunCaptureState()).toBeNull();
    expect(isTunCaptureActive()).toBe(false);
    expect(core.tunState()).toBe(false);
    expect(await disableTunCapture()).toEqual({ stopped: false, state: null });
  }, 10_000);

  test('a TUN enable refuses while another application carries the default route, naming the device', async () => {
    setTunAdapterProbeForTests(async () => ({
      supported: true,
      adapters: [
        // A merely existing adapter is no conflict; the routed one is.
        { device: 'eth9', status: 'disconnected', defaultRoute: false },
        { device: 'utun9', status: 'connected', defaultRoute: true },
      ],
    }));
    const takeovers: number[] = [];
    setTunSystemProxyTakeoverForTests(async () => { takeovers.push(1); });
    const err = await enableTunCapture({ ingressPort: INGRESS_PORT }).catch((e) => e);
    expect(err).toBeInstanceOf(TunCaptureError);
    expect(err.code).toBe('tun-conflict');
    expect(err.message).toBe('utun9');
    expect(core.spawned).toHaveLength(0);
    expect(readTunCaptureState()).toBeNull();
    expect(takeovers).toHaveLength(0);
  });

  test('a probe that cannot run never refuses the enable', async () => {
    // The probe protects against a conflict; its own failure must not refuse
    // the feature.
    setTunAdapterProbeForTests(async () => { throw new Error('powershell not found'); });
    const state = await enableTunCapture({ ingressPort: INGRESS_PORT });
    expect(state.ingressPort).toBe(INGRESS_PORT);
    expect(isTunCaptureActive()).toBe(true);
  });
});
