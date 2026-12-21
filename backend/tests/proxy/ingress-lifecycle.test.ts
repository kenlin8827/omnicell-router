/**
 * Inbound-proxy listener lifecycle (ADR-0060 revision 2026-12-19).
 *
 * The two listeners used to start exactly once, fire-and-forget, and a failed
 * start was a bare Bun error string with no recovery short of a gateway
 * restart. These tests pin the replacement contract: classified bind failures
 * (which listener, which port, who holds it), the backoff ladder with an
 * unbounded steady beat, the post-save reconcile, and a restart that probes
 * BEFORE tearing anything down — a refused apply must not cost the working
 * listeners. Ports come from explicit free-port probes; the defaults (4555 /
 * 4556) are never used, so a machine running a real gateway cannot flake.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { registerRuntimeConfigRef } from '../../src/config/runtime.js';
import { startIngressProxy, IngressStartError } from '../../src/ingress-proxy/index.js';
import {
  bootIngressProxy,
  reconcileIngressProxy,
  restartIngressProxy,
  setIngressLifecycleDepsForTests,
  type IngressLifecycleDeps,
} from '../../src/ingress-proxy/lifecycle.js';
import { getIngressProxyStatus, setIngressProxyStatus } from '../../src/ingress-proxy/status.js';
import { pidByPort } from '../../src/utils/port-holder.js';
import {
  setProxyAccessLogPersistDir,
  setProxyAccessLogSettingsReader,
  clearProxyAccessLog,
  flushProxyAccessLogPersistence,
  initProxyAccessLogPersistence,
  listProxyAccessEvents,
  createAccessTap,
} from '../../src/ingress-proxy/access-log.js';

const fakeOrchestrator = {} as unknown as PipelineOrchestrator;

/** A free loopback port, released again before the assertion uses it. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

/** Whether a plain TCP bind on `port` succeeds right now. */
function bindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

/** Whether a loopback TCP connect to `port` succeeds right now. */
function tcpOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (ok: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(800, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

async function waitRunning(timeoutMs = 4000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (getIngressProxyStatus().running) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return getIngressProxyStatus().running;
}

/** Minimal orchestrator: the real start path builds the interceptor from it. */
const liveOrchestrator = {
  getRegistry: () => ({
    getAllModels: () => [],
    getModel: () => undefined,
    resolveCombo: () => [],
    resolveVariantRef: () => null,
    getCredentialChain: () => [],
  }),
  process: async () => {
    throw new Error('unused');
  },
} as unknown as PipelineOrchestrator;

interface CapturedTimer {
  fn: () => void;
  ms: number;
}

/** Timer seams: nothing waits in real time; the test fires the beat by hand. */
function timerSeams(): { deps: IngressLifecycleDeps; timers: CapturedTimer[]; cleared: unknown[] } {
  const timers: CapturedTimer[] = [];
  const cleared: unknown[] = [];
  return {
    timers,
    cleared,
    deps: {
      setTimeoutImpl: (fn: () => void, ms: number) => {
        const timer: CapturedTimer = { fn, ms };
        timers.push(timer);
        return timer as unknown as NodeJS.Timeout;
      },
      clearTimeoutImpl: (timer: NodeJS.Timeout) => {
        cleared.push(timer);
      },
    },
  };
}

afterEach(() => {
  setIngressLifecycleDepsForTests(null);
  setIngressProxyStatus({ running: false });
  registerRuntimeConfigRef(undefined);
});

describe('ingress lifecycle: classified bind failures', () => {
  it('reports a taken SOCKS port as port_in_use naming the listener, port and holder — and leaves the HTTP port free', async () => {
    const httpPort = await freePort();
    const socksPort = await freePort();
    // The holder: a real listener on the SOCKS port this process owns.
    const holder = net.createServer();
    await new Promise<void>((r) => holder.listen(socksPort, '127.0.0.1', () => r()));
    try {
      registerRuntimeConfigRef({
        ingressProxy: { enabled: true, port: httpPort, socksPort, host: '127.0.0.1' },
      } as never);
      const err = await startIngressProxy(
        { enabled: true, port: httpPort, socksPort, host: '127.0.0.1' },
        fakeOrchestrator,
        { holderLookup: async () => ({ pid: 424242, name: 'holder-proc' }) },
      ).then(
        () => null,
        (e: unknown) => e,
      );
      assert.ok(err instanceof IngressStartError, 'the failure is classified, not a bare Error');
      assert.equal(err.code, 'port_in_use');
      assert.equal(err.detail.listener, 'socks5');
      assert.equal(err.detail.port, socksPort);
      assert.equal(err.detail.holderPid, 424242);
      assert.equal(err.detail.holderName, 'holder-proc');
      assert.equal(err.message.includes(String(socksPort)), true, 'the message names the port');
      // The probe refused BEFORE any real listener existed: the HTTP port must
      // still be free (the pre-lifecycle failure path closed it with the error).
      assert.equal(await bindable(httpPort), true, 'the HTTP port was never occupied');
    } finally {
      await new Promise<void>((r) => holder.close(() => r()));
    }
  });

  it('identifies a real listener by port (the test process itself)', async () => {
    const port = await freePort();
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(port, '127.0.0.1', () => r()));
    try {
      const pid = await pidByPort(port);
      assert.equal(pid, process.pid, 'the lookup names the listener this process owns');
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe('ingress lifecycle: the retry supervisor', () => {
  it('schedules a retry after a bind-class failure and recovers when the holder exits', async () => {
    const { deps, timers } = timerSeams();
    let calls = 0;
    setIngressLifecycleDepsForTests({
      ...deps,
      startImpl: async () => {
        calls += 1;
        if (calls === 1) {
          throw new IngressStartError('port_in_use', { listener: 'socks5', host: '127.0.0.1', port: 4556 }, 'taken');
        }
        return {
          port: 46001,
          socksPort: 46002,
          caCertPem: '',
          activeConnections: () => 0,
          close: async () => {},
        };
      },
    });
    registerRuntimeConfigRef({ ingressProxy: { enabled: true } } as never);
    bootIngressProxy(fakeOrchestrator);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(getIngressProxyStatus().running, false);
    assert.equal(getIngressProxyStatus().errorCode, 'port_in_use');
    assert.equal(getIngressProxyStatus().attempts, 1);
    assert.notEqual(getIngressProxyStatus().nextRetryAt, undefined);
    assert.equal(timers.length, 1, 'one retry beat is scheduled');
    assert.equal(timers[0].ms >= 1000, true, 'the first beat waits at least 1s');
    // The holder exits; the beat fires and the start succeeds.
    timers[0].fn();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(getIngressProxyStatus().running, true, 'the retry recovered the listener');
    assert.equal(getIngressProxyStatus().attempts, undefined, 'a running listener reports no attempt counter');
    assert.equal(getIngressProxyStatus().errorCode, undefined, 'the failure record is gone with the recovery');
    assert.equal(getIngressProxyStatus().nextRetryAt, undefined);
    assert.equal(getIngressProxyStatus().port, 46001);
  });

  it('never schedules a retry for a config-class failure', async () => {
    const { deps, timers } = timerSeams();
    setIngressLifecycleDepsForTests({
      ...deps,
      startImpl: async () => {
        throw new IngressStartError('start_failed', { listener: 'http', host: '127.0.0.1', port: 46003 }, 'boom');
      },
    });
    registerRuntimeConfigRef({ ingressProxy: { enabled: true } } as never);
    bootIngressProxy(fakeOrchestrator);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(getIngressProxyStatus().errorCode, 'start_failed');
    assert.equal(getIngressProxyStatus().nextRetryAt, undefined, 'only a save changes this cause');
    assert.equal(timers.length, 0);
  });
});

describe('ingress lifecycle: post-save reconcile', () => {
  it('starts NOW when enabled and not running — a save must not wait out the ladder', async () => {
    const { deps, timers } = timerSeams();
    let calls = 0;
    setIngressLifecycleDepsForTests({
      ...deps,
      startImpl: async () => {
        calls += 1;
        return {
          port: 46004,
          socksPort: 46005,
          caCertPem: '',
          activeConnections: () => 0,
          close: async () => {},
        };
      },
    });
    registerRuntimeConfigRef({ ingressProxy: { enabled: true } } as never);
    await reconcileIngressProxy(fakeOrchestrator);
    assert.equal(calls, 1);
    assert.equal(getIngressProxyStatus().running, true);
    assert.equal(timers.length, 0);
  });

  it('cancels a queued retry and clears the failure when the save disables the proxy', async () => {
    const { deps, timers, cleared } = timerSeams();
    setIngressLifecycleDepsForTests({
      ...deps,
      startImpl: async () => {
        throw new IngressStartError('port_in_use', { listener: 'http', host: '127.0.0.1', port: 46006 }, 'taken');
      },
    });
    registerRuntimeConfigRef({ ingressProxy: { enabled: true } } as never);
    bootIngressProxy(fakeOrchestrator);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(timers.length, 1, 'a retry is queued');
    // The save turns the switch off: the queued retry must die, the failure
    // record must go — a stale "port in use" next to a disabled switch is noise.
    registerRuntimeConfigRef({ ingressProxy: { enabled: false } } as never);
    await reconcileIngressProxy(fakeOrchestrator);
    assert.equal(cleared.length, 1, 'the queued retry was cleared');
    assert.equal(getIngressProxyStatus().error, undefined);
    assert.equal(getIngressProxyStatus().nextRetryAt, undefined);
  });
});

describe('ingress lifecycle: restart (apply now)', () => {
  it('refuses on a taken port WITHOUT touching the running listeners', async () => {
    setIngressLifecycleDepsForTests({
      probeImpl: async () => {
        throw new IngressStartError('port_in_use', { listener: 'socks5', host: '127.0.0.1', port: 4556 }, 'taken');
      },
    });
    registerRuntimeConfigRef({ ingressProxy: { enabled: true } } as never);
    setIngressProxyStatus({ running: true, port: 46007, socksPort: 46008 });
    const result = await restartIngressProxy(fakeOrchestrator);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ingress-port-in-use');
    assert.equal(result.detail?.listener, 'socks5');
    assert.equal(getIngressProxyStatus().running, true, 'the working listeners stayed UP');
    assert.equal(getIngressProxyStatus().port, 46007);
  });

  it('applies a new config: close-old, then start-new on the saved ports', async () => {
    const { deps } = timerSeams();
    let started = 0;
    setIngressLifecycleDepsForTests({
      ...deps,
      probeImpl: async () => undefined,
      startImpl: async () => {
        started += 1;
        return {
          port: 46009,
          socksPort: 46010,
          caCertPem: '',
          activeConnections: () => 0,
          close: async () => {},
        };
      },
    });
    registerRuntimeConfigRef({ ingressProxy: { enabled: true } } as never);
    const result = await restartIngressProxy(fakeOrchestrator);
    assert.equal(result.ok, true);
    assert.equal(started, 1);
    assert.equal(getIngressProxyStatus().running, true);
    assert.equal(getIngressProxyStatus().port, 46009);
  });

  it('stops and stays stopped when the saved config disables the proxy', async () => {
    registerRuntimeConfigRef({ ingressProxy: { enabled: false } } as never);
    const result = await restartIngressProxy(fakeOrchestrator);
    assert.equal(result.ok, true);
    assert.equal(getIngressProxyStatus().running, false);
    assert.equal(getIngressProxyStatus().error, undefined);
  });

  it('keeps HTTP and SOCKS up when Apply now overlaps, after a sequential Apply still succeeds', async () => {
    const httpPort = await freePort();
    const socksPort = await freePort();
    registerRuntimeConfigRef({
      ingressProxy: { enabled: true, host: '127.0.0.1', port: httpPort, socksPort },
    } as never);
    bootIngressProxy(liveOrchestrator);
    try {
      assert.equal(await waitRunning(), true, 'the boot listener came up');
      assert.equal(await tcpOpen(httpPort), true);
      assert.equal(await tcpOpen(socksPort), true);

      const sequential = await restartIngressProxy(liveOrchestrator);
      assert.equal(sequential.ok, true, 'a sequential Apply still succeeds');
      assert.equal(await tcpOpen(httpPort), true);
      assert.equal(await tcpOpen(socksPort), true);
      assert.equal(getIngressProxyStatus().running, true);

      const overlapping = await Promise.all(
        Array.from({ length: 9 }, () => restartIngressProxy(liveOrchestrator)),
      );
      assert.equal(
        overlapping.every((result) => result.ok),
        true,
        'every overlapping Apply completes instead of racing the bind',
      );
      assert.equal(await tcpOpen(httpPort), true, 'HTTP stayed reachable after overlapping Apply');
      assert.equal(await tcpOpen(socksPort), true, 'SOCKS stayed reachable after overlapping Apply');
      assert.equal(getIngressProxyStatus().running, true);
      assert.equal(getIngressProxyStatus().port, httpPort);
      assert.equal(getIngressProxyStatus().socksPort, socksPort);
    } finally {
      registerRuntimeConfigRef({ ingressProxy: { enabled: false } } as never);
      await restartIngressProxy(liveOrchestrator);
    }
  });

  it('refuses a saved wide bind as ingress-bind-refused and keeps the live listeners', async () => {
    const httpPort = await freePort();
    const socksPort = await freePort();
    registerRuntimeConfigRef({
      ingressProxy: { enabled: true, host: '127.0.0.1', port: httpPort, socksPort },
    } as never);
    bootIngressProxy(liveOrchestrator);
    try {
      assert.equal(await waitRunning(), true, 'the boot listener came up');
      registerRuntimeConfigRef({
        ingressProxy: { enabled: true, host: '0.0.0.0', port: httpPort, socksPort },
      } as never);
      const result = await restartIngressProxy(liveOrchestrator);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ingress-bind-refused');
      assert.match(result.message ?? '', /not loopback/);
      assert.equal(await tcpOpen(httpPort), true, 'HTTP stayed reachable after the refused Apply');
      assert.equal(await tcpOpen(socksPort), true, 'SOCKS stayed reachable after the refused Apply');
      assert.equal(getIngressProxyStatus().running, true);
      assert.equal(getIngressProxyStatus().port, httpPort);
    } finally {
      registerRuntimeConfigRef({ ingressProxy: { enabled: false } } as never);
      await restartIngressProxy(liveOrchestrator);
    }
  });
});

describe('access-log persistence init is idempotent across listener restarts', () => {
  it('a second init does not re-append the persisted history', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-pa-init-'));
    setProxyAccessLogPersistDir(dir);
    setProxyAccessLogSettingsReader(() => ({ enabled: true, bodyBytes: 1024, persist: true, persistDays: 7 }));
    clearProxyAccessLog();
    // One real event, flushed to its day file — the shape a boot replays.
    const tap = createAccessTap({ host: 'h.test', port: 443, method: 'GET', path: '/init', requestHeaders: { host: 'h.test' } });
    assert.ok(tap);
    await tap.finish(200, {});
    await flushProxyAccessLogPersistence();
    const dayFile = fs.readdirSync(dir).find((f) => /^access-log-\d{8}\.jsonl$/.test(f));
    assert.ok(dayFile, 'the event reached its day file');
    const line = fs.readFileSync(path.join(dir, dayFile!), 'utf8').trim();
    // Replay conditions: empty ring, one persisted line — then init twice.
    clearProxyAccessLog();
    fs.writeFileSync(path.join(dir, dayFile!), `${line}\n`);
    initProxyAccessLogPersistence();
    assert.equal(listProxyAccessEvents().length, 1, 'the first init replays the history');
    initProxyAccessLogPersistence();
    assert.equal(listProxyAccessEvents().length, 1, 'the second init is a no-op — no duplicated rows');
    clearProxyAccessLog();
  });
});
