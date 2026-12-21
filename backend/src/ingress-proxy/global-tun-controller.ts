/**
 * Global Proxy TUN capture orchestration (ADR-0018).
 *
 * TUN capture is a machine-wide ownership: the mihomo core owns the TUN device
 * and routes captured traffic into the ingress proxy rule table. This module
 * serialises enable/disable, keeps the system-proxy and TUN modes mutually
 * exclusive, persists the ownership marker for crash/boot recovery, and rolls
 * back to the normal core configuration when activation fails.
 */
import net from 'node:net';
import { getRuntimeConfigRef } from '../config/runtime.js';
import { loadConfig } from '../config/index.js';
import {
  DEFAULT_INGRESS_PROXY_PORT,
  DEFAULT_MIHOMO_CONTROLLER_PORT,
  DEFAULT_MIHOMO_MIXED_PORT,
} from '../config/defaults.js';
import type { ProxyConfig } from '../config/types.js';
import {
  confirmSpawnedMihomoCoreStopped,
  getMihomoStatus,
  mihomoCoreIsSpawnedOwned,
  reconcileMihomoSidecar,
  restartMihomoSidecar,
  type MihomoOpResult,
} from '../egress-proxy/mihomo-sidecar.js';
import { MihomoClient } from '../egress-proxy/mihomo-client.js';
import {
  disableGlobalProxy,
  hasOwnedSystemProxySnapshot,
} from './global-proxy.js';
import {
  checkTunAvailability,
  clearTunCaptureState,
  readTunCaptureState,
  writeTunCaptureState,
  DEFAULT_TUN_DIRECT_LISTENER,
  type TunCaptureState,
  type TunUnavailableReason,
} from './global-tun.js';
import { getIngressProxyStatus } from './status.js';
import { liveIngressListenPorts } from './ports.js';
import { ingressUdpProxyEndpointFrom } from '../utils/proxy-endpoint.js';

export type TunCaptureErrorCode =
  | 'ingress-not-running'
  | TunUnavailableReason
  | 'system-proxy-clear-failed'
  | 'port-alloc-failed'
  | 'tun-start-failed'
  | 'tun-stop-failed'
  | 'core-start-failed'
  | 'adopted-core'
  | 'udp-egress-missing';

export class TunCaptureError extends Error {
  readonly code: TunCaptureErrorCode;

  constructor(code: TunCaptureErrorCode, message: string) {
    super(message);
    this.name = 'TunCaptureError';
    this.code = code;
  }
}

export interface EnableTunCaptureOptions {
  ingressPort: number;
  bypassList?: string[];
  /** Tests may inject the proxy section instead of relying on disk/runtime config. */
  proxy?: ProxyConfig;
}

export interface DisableTunCaptureResult {
  stopped: boolean;
  state: TunCaptureState | null;
}

let queue: Promise<unknown> = Promise.resolve();
/** Tests only: the controller client's transport (default is loopbackFetch). */
let controllerFetchOverride: typeof fetch | undefined;

export function setGlobalTunControllerFetchForTests(fetchImpl: typeof fetch | null): void {
  controllerFetchOverride = fetchImpl ?? undefined;
}

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.then(() => undefined, () => undefined);
  return run;
}

function currentProxy(override?: ProxyConfig): ProxyConfig {
  return override ?? (getRuntimeConfigRef()?.proxy ?? loadConfig().proxy ?? {});
}

function mihomoConfig(proxy: ProxyConfig): { mixedPort: number; controllerPort: number; secret: string } {
  const mihomo = proxy.mihomo ?? {};
  return {
    mixedPort: mihomo.mixedPort ?? DEFAULT_MIHOMO_MIXED_PORT,
    controllerPort: mihomo.controllerPort ?? DEFAULT_MIHOMO_CONTROLLER_PORT,
    secret: (mihomo.controllerSecret || '').trim(),
  };
}

async function allocateLoopbackPort(excluded: number[]): Promise<number | null> {
  const blocked = new Set(excluded);
  for (let attempt = 0; attempt < 8; attempt++) {
    const port = await new Promise<number | null>((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(null));
      srv.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
        const address = srv.address();
        const picked = typeof address === 'object' && address ? address.port : null;
        srv.close(() => resolve(picked));
      });
    });
    if (port != null && !blocked.has(port)) return port;
  }
  return null;
}

async function ensureUpstreamPort(state: TunCaptureState, proxy: ProxyConfig, socksPort: number): Promise<TunCaptureState> {
  if (state.upstreamPort !== undefined) return state;
  const { mixedPort, controllerPort } = mihomoConfig(proxy);
  const upstreamPort = await allocateLoopbackPort([
    mixedPort,
    controllerPort,
    state.ingressPort,
    state.directPort,
    socksPort,
  ]);
  if (upstreamPort == null) {
    throw new TunCaptureError('port-alloc-failed', 'could not allocate a loopback port for the TUN upstream listener');
  }
  const upgraded = { ...state, upstreamPort };
  writeTunCaptureState(upgraded);
  return upgraded;
}

async function disarmRuntimeTun(proxy: ProxyConfig): Promise<boolean> {
  const { controllerPort, secret } = mihomoConfig(proxy);
  if (secret) {
    try {
      await new MihomoClient({ port: controllerPort, secret, timeoutMs: 2500, fetchImpl: controllerFetchOverride }).setTunEnabled(false);
      return true;
    } catch {
      // Fall through to positive process proof. An unreachable controller by
      // itself says nothing about whether an orphan still owns the routes.
    }
  }
  try {
    return await confirmSpawnedMihomoCoreStopped({ config: proxy });
  } catch {
    return false;
  }
}

async function disarmAndClear(proxy: ProxyConfig): Promise<boolean> {
  const confirmed = await disarmRuntimeTun(proxy);
  if (confirmed) clearTunCaptureState();
  return confirmed;
}

function safeLogError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Activate TUN capture. Serialised with disable/rollback so two clicks cannot
 * interleave core restarts or overwrite each other's ownership state.
 */
export function enableTunCapture(opts: EnableTunCaptureOptions): Promise<TunCaptureState> {
  return enqueue(async () => {
    const fp = getRuntimeConfigRef()?.ingressProxy;
    if (fp?.enabled !== true || !getIngressProxyStatus().running) {
      throw new TunCaptureError('ingress-not-running', 'the inbound ingress proxy is not enabled and running');
    }
    const availability = await checkTunAvailability();
    if (!availability.available) {
      const reason = availability.reason ?? 'platform-unsupported';
      throw new TunCaptureError(reason, `TUN capture is not available (${reason})`);
    }
    const livePorts = liveIngressListenPorts(fp);
    const socksPort = livePorts.socksPort;
    const ingressPort = livePorts.port;
    const proxy = currentProxy(opts.proxy);
    // TUN hands captured UDP to the SOCKS5 inlet; that inlet can only forward
    // UDP through a UDP-capable outbound endpoint. Saving already rejects this
    // combination, but a hand-edited / legacy config can still reach here —
    // refuse before touching the OS routing table instead of blackholing UDP.
    if (fp.forward?.udp === 'proxy' && !ingressUdpProxyEndpointFrom(proxy)) {
      throw new TunCaptureError(
        'udp-egress-missing',
        'ingressProxy.forward.udp=proxy requires a UDP-capable outbound proxy (proxy.mode=mihomo, or proxy.mode=manual with a socks5:// proxy.url)',
      );
    }
    const { mixedPort, controllerPort } = mihomoConfig(proxy);
    let existing = readTunCaptureState();
    const upgradingExisting = existing !== null && existing.upstreamPort === undefined;
    if (existing) existing = await ensureUpstreamPort(existing, proxy, socksPort);
    if (!upgradingExisting && existing && existing.ingressPort === ingressPort) {
      const probe = await new MihomoClient({
        port: controllerPort,
        secret: mihomoConfig(proxy).secret,
        timeoutMs: 2000,
        fetchImpl: controllerFetchOverride,
      }).tunEnabled().then((enabled) => enabled === true).catch(() => false);
      if (probe) return existing;
    }
    // An operator-owned core must never be reloaded with TUN (nor killed by a
    // restart): TUN captures the whole machine and has to die with this gateway.
    const currentCore = await getMihomoStatus(opts.proxy ? { config: opts.proxy } : undefined);
    if (currentCore.running && !currentCore.managed) {
      throw new TunCaptureError(
        'adopted-core',
        'TUN capture requires an OCR-owned proxy core; stop the operator-owned core first',
      );
    }
    if (hasOwnedSystemProxySnapshot()) {
      try {
        await disableGlobalProxy(ingressPort, opts.bypassList ?? []);
      } catch (err) {
        throw new TunCaptureError(
          'system-proxy-clear-failed',
          `could not clear the OS system proxy (${safeLogError(err)})`,
        );
      }
    }
    const exclude = [mixedPort, controllerPort, ingressPort, socksPort];
    const directPort = await allocateLoopbackPort(exclude);
    if (directPort == null) {
      throw new TunCaptureError('port-alloc-failed', 'could not allocate a loopback port for the TUN direct listener');
    }
    const upstreamPort = await allocateLoopbackPort([...exclude, directPort]);
    if (upstreamPort == null) {
      throw new TunCaptureError('port-alloc-failed', 'could not allocate a loopback port for the TUN upstream listener');
    }
    const state: TunCaptureState = {
      version: 1,
      platform: process.platform,
      setAt: new Date().toISOString(),
      ingressPort,
      directPort,
      upstreamPort,
      directListenerName: DEFAULT_TUN_DIRECT_LISTENER,
    };
    writeTunCaptureState(state);
    let result: MihomoOpResult;
    try {
      result = await restartMihomoSidecar({
        ...(opts.proxy ? { config: opts.proxy } : {}),
        tunState: state,
        ingressRunning: () => true,
      });
    } catch (err) {
      result = {
        ok: false,
        action: 'noop',
        reused: false,
        pid: null,
        version: null,
        error: safeLogError(err),
        code: 'tun-failed',
      };
    }
    if (!result.ok) {
      const disarmed = await disarmAndClear(proxy);
      if (disarmed) {
        try {
          await reconcileMihomoSidecar(undefined, opts.proxy ? { config: opts.proxy } : undefined);
        } catch (err) {
          console.warn(`[GlobalTun] rollback after failed TUN start failed: ${safeLogError(err)}`);
        }
      } else {
        console.warn('[GlobalTun] failed TUN start could not be disarmed; keeping the ownership marker fail-closed');
      }
      const code: TunCaptureErrorCode = result.code === 'tun-failed' ? 'tun-start-failed' : 'core-start-failed';
      throw new TunCaptureError(code, result.error || 'TUN capture could not be started');
    }
    console.log(
      `[GlobalTun] TUN capture enabled: ingress=127.0.0.1:${ingressPort} direct=127.0.0.1:${directPort}`,
    );
    return state;
  });
}

/** Deactivate TUN capture and bring the core back to the saved run policy. */
export function disableTunCapture(): Promise<DisableTunCaptureResult> {
  return enqueue(async () => {
    const state = readTunCaptureState();
    if (!state) return { stopped: false, state: null };
    const proxy = currentProxy();
    if (!await disarmAndClear(proxy)) {
      throw new TunCaptureError(
        'tun-stop-failed',
        'TUN capture could not be confirmed off; the ownership marker was kept so gateway egress remains fail-closed',
      );
    }
    try {
      await reconcileMihomoSidecar();
    } catch (err) {
      console.warn(`[GlobalTun] reconcile after TUN disable failed: ${safeLogError(err)}`);
    }
    console.log(`[GlobalTun] TUN capture disabled (was ingress=127.0.0.1:${state.ingressPort})`);
    return { stopped: true, state };
  });
}

/**
 * Boot check: keep a valid marker so the sidecar/ingress-ready path can restore
 * TUN, or disarm the runtime and drop the marker when this boot cannot honour
 * it. The marker alone never starts TUN — the sidecar still requires the
 * ingress to be listening.
 */
export function reconcileGlobalTunAtBoot(): Promise<void> {
  return enqueue(async () => {
    const state = readTunCaptureState();
    if (!state) return;
    const proxy = currentProxy();
    const fp = getRuntimeConfigRef()?.ingressProxy;
    const configuredPort = fp?.port ?? DEFAULT_INGRESS_PROXY_PORT;
    const ingressOk = fp?.enabled === true && state.ingressPort === configuredPort;
    const availability = await checkTunAvailability();
    if (!ingressOk || !availability.available) {
      const disarmed = await disarmAndClear(proxy);
      const reason = !ingressOk ? 'ingress-disabled-or-port-moved' : availability.reason ?? 'unavailable';
      console.warn(disarmed
        ? `[GlobalTun] TUN capture marker cleared at boot (${reason})`
        : `[GlobalTun] TUN capture could not be disarmed at boot (${reason}); keeping the marker fail-closed`);
    }
  });
}

/**
 * Called once the ingress proxy is listening: restore a persisted TUN marker.
 * The core must be gateway-owned so it dies with the gateway; a healthy foreign
 * core is restarted into our own spawned core. Failures roll the core back to
 * its normal config only after capture is confirmed off; otherwise the marker
 * remains as the fail-closed egress boundary.
 */
export function resumeTunAfterIngressReady(): Promise<void> {
  return enqueue(async () => {
    let existing = readTunCaptureState();
    if (!existing) return;
    const proxy = currentProxy();
    const fp = getRuntimeConfigRef()?.ingressProxy;
    const livePorts = liveIngressListenPorts(fp);
    if (
      fp?.enabled !== true
      || !getIngressProxyStatus().running
    ) {
      await disarmAndClear(proxy);
      return;
    }
    // Apply now can move the bind after the marker was written. Follow the
    // live listener instead of treating the previous port as a reason to drop
    // capture — the sidecar already dials the bound SOCKS port.
    if (existing.ingressPort !== livePorts.port) {
      existing = { ...existing, ingressPort: livePorts.port };
      writeTunCaptureState(existing);
    }
    const availability = await checkTunAvailability();
    if (!availability.available) {
      await disarmAndClear(proxy);
      console.warn(`[GlobalTun] TUN capture could not resume (${availability.reason ?? 'unavailable'})`);
      return;
    }
    const state = await ensureUpstreamPort(existing, proxy, livePorts.socksPort);
    const sidecarDeps = { tunState: state, ingressRunning: () => true } as const;
    let result: MihomoOpResult;
    if (mihomoCoreIsSpawnedOwned()) {
      result = await reconcileMihomoSidecar(undefined, sidecarDeps);
    } else {
      const currentCore = await getMihomoStatus();
      if (currentCore.running && !currentCore.managed) {
        const disarmed = await disarmAndClear(proxy);
        console.warn(disarmed
          ? '[GlobalTun] TUN capture not resumed: the running proxy core is operator-owned'
          : '[GlobalTun] operator-owned core could not be disarmed; keeping the TUN marker fail-closed');
        return;
      }
      result = await restartMihomoSidecar(sidecarDeps);
    }
    if (result.ok) {
      console.log(
        `[GlobalTun] TUN capture resumed: ingress=127.0.0.1:${state.ingressPort} direct=127.0.0.1:${state.directPort}`,
      );
      return;
    }
    const disarmed = await disarmAndClear(proxy);
    if (disarmed) {
      try {
        await reconcileMihomoSidecar();
      } catch (err) {
        console.warn(`[GlobalTun] rollback after TUN resume failure failed: ${safeLogError(err)}`);
      }
    } else {
      console.warn('[GlobalTun] failed TUN resume could not be disarmed; keeping the ownership marker fail-closed');
    }
    console.warn(
      `[GlobalTun] TUN capture could not resume (${result.code ?? 'failed'}): ${result.error ?? 'unknown error'}`,
    );
  });
}

/**
 * The ingress listeners went down while a TUN marker exists — a failed boot
 * start, a failed restart, or a deliberate stop through the console. An orphan
 * core may still own the OS routes, so try to disarm it but never drop the
 * ownership marker until that is confirmed. Keeping the marker makes every
 * gateway egress fail closed. `reason` names the trigger so the log does not
 * report a deliberate stop as a startup failure.
 */
export function quarantineTunCaptureOnIngressFailure(reason = 'the ingress proxy failed to start'): Promise<void> {
  return enqueue(async () => {
    if (!readTunCaptureState()) return;
    const disarmed = await disarmAndClear(currentProxy());
    console.warn(disarmed
      ? `[GlobalTun] TUN capture disarmed after ${reason}`
      : `[GlobalTun] ${reason} and TUN could not be disarmed; keeping the marker fail-closed`);
  });
}
