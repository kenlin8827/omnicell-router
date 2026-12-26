/**
 * Global Proxy TUN capture orchestration (ADR-0018).
 *
 * TUN capture is a machine-wide ownership: the mihomo core owns the TUN device
 * and routes captured traffic into the ingress proxy rule table. This module
 * serialises enable/disable, keeps the system-proxy and TUN modes mutually
 * exclusive, persists the ownership marker for crash/boot recovery, and rolls
 * back to the normal core configuration when activation fails.
 *
 * Availability contract:
 *  - a healthy gateway-owned core is reloaded in place (no process restart,
 *    no dropped connections) and its existing loopback listener ports are
 *    reused whenever they are still valid;
 *  - activation is only reported after the controller confirms TUN enabled;
 *  - a lightweight watchdog re-arms TUN when the core crashes, reloads without
 *    it or loses the capture layer, and cleans up when it can no longer run;
 *  - disabling/clearing TUN removes the marker, the runtime flag and the
 *    generated TUN config even when the marker itself was already lost, so
 *    switching capture modes never leaves the other mode's residue behind.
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
  generatedMihomoConfigHasTun,
  getMihomoStatus,
  mihomoCoreIsSpawnedOwned,
  reconcileMihomoSidecar,
  restartMihomoSidecar,
  scrubTunFromGeneratedConfig,
  stopMihomoSidecar,
  type MihomoOpResult,
  type MihomoSidecarDeps,
} from '../egress-proxy/mihomo-sidecar.js';
import { MihomoClient } from '../egress-proxy/mihomo-client.js';
import { clearSystemProxyResidueBeforeTun } from './global-proxy.js';
import {
  checkTunAvailability,
  clearTunCaptureState,
  markTunCaptureActive,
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

const TUN_PROBE_TIMEOUT_MS = 2500;
const TUN_DISARM_VERIFY_ATTEMPTS = 6;
const TUN_DISARM_VERIFY_DELAY_MS = 100;
export const TUN_WATCHDOG_INTERVAL_MS = 5_000;
const TUN_HEAL_BACKOFF_BASE_MS = 5_000;
const TUN_HEAL_BACKOFF_MAX_MS = 60_000;
const TUN_HEAL_GIVE_UP_ATTEMPTS = 3;

let queue: Promise<unknown> = Promise.resolve();
/** Tests only: the controller client's transport (default is loopbackFetch). */
let controllerFetchOverride: typeof fetch | undefined;

let watchdogTimer: NodeJS.Timeout | null = null;
let watchdogTickInFlight = false;
let recoveryPauseCount = 0;
let healAttempts = 0;
let nextHealAt = 0;

export function setGlobalTunControllerFetchForTests(fetchImpl: typeof fetch | null): void {
  controllerFetchOverride = fetchImpl ?? undefined;
}

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.then(() => undefined, () => undefined);
  return run;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resetHealing(): void {
  healAttempts = 0;
  nextHealAt = 0;
}

function currentProxy(override?: ProxyConfig): ProxyConfig {
  return override ?? (getRuntimeConfigRef()?.proxy ?? loadConfig().proxy ?? {});
}

function sidecarDepsFor(proxyOverride?: ProxyConfig): MihomoSidecarDeps | undefined {
  return proxyOverride ? { config: proxyOverride } : undefined;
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

function loopbackPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      srv.close(() => resolve(true));
    });
  });
}

/** Keep valid persisted TUN ports across reactivations; allocate only what is missing/invalid. */
async function resolveTunPorts(
  existing: TunCaptureState | null,
  opts: {
    ingressPort: number;
    socksPort: number;
    proxy: ProxyConfig;
    ownedListenerPorts: ReadonlySet<number>;
  },
): Promise<{ directPort: number; upstreamPort: number }> {
  const { mixedPort, controllerPort } = mihomoConfig(opts.proxy);
  const taken = new Set<number>([mixedPort, controllerPort, opts.ingressPort, opts.socksPort]);
  const reusable = async (port: number | undefined, allowOwned: boolean): Promise<boolean> => {
    if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) return false;
    if (taken.has(port)) return false;
    if (allowOwned && opts.ownedListenerPorts.has(port)) return true;
    return loopbackPortAvailable(port);
  };
  let directPort: number | undefined;
  let upstreamPort: number | undefined;
  const existingUpstream = existing?.upstreamPort;
  if (existing && await reusable(existing.directPort, true)) {
    directPort = existing.directPort;
    taken.add(directPort);
  }
  if (existingUpstream !== undefined && await reusable(existingUpstream, true)) {
    upstreamPort = existingUpstream;
    taken.add(upstreamPort);
  }
  if (directPort === undefined) {
    const picked = await allocateLoopbackPort([...taken]);
    if (picked == null) {
      throw new TunCaptureError('port-alloc-failed', 'could not allocate a loopback port for the TUN direct listener');
    }
    directPort = picked;
    taken.add(picked);
  }
  if (upstreamPort === undefined) {
    const picked = await allocateLoopbackPort([...taken]);
    if (picked == null) {
      throw new TunCaptureError('port-alloc-failed', 'could not allocate a loopback port for the TUN upstream listener');
    }
    upstreamPort = picked;
  }
  return { directPort, upstreamPort };
}

async function refreshTunStatePorts(
  existing: TunCaptureState,
  opts: {
    ingressPort: number;
    socksPort: number;
    proxy: ProxyConfig;
    ownedListenerPorts: ReadonlySet<number>;
  },
): Promise<TunCaptureState> {
  const ports = await resolveTunPorts(existing, opts);
  if (
    existing.ingressPort === opts.ingressPort
    && existing.directPort === ports.directPort
    && existing.upstreamPort === ports.upstreamPort
  ) {
    return existing;
  }
  const updated: TunCaptureState = {
    ...existing,
    ingressPort: opts.ingressPort,
    directPort: ports.directPort,
    upstreamPort: ports.upstreamPort,
  };
  writeTunCaptureState(updated);
  return updated;
}

async function probeTunRuntime(proxy: ProxyConfig): Promise<{ reachable: boolean; enabled: boolean }> {
  const { controllerPort, secret } = mihomoConfig(proxy);
  if (!secret) return { reachable: false, enabled: false };
  try {
    const enabled = await new MihomoClient({
      port: controllerPort,
      secret,
      timeoutMs: TUN_PROBE_TIMEOUT_MS,
      fetchImpl: controllerFetchOverride,
    }).tunEnabled();
    return { reachable: true, enabled: enabled === true };
  } catch {
    return { reachable: false, enabled: false };
  }
}

async function verifyTunRuntime(proxy: ProxyConfig): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    if ((await probeTunRuntime(proxy)).enabled) return true;
    if (attempt < 4) await sleep(100);
  }
  return false;
}

async function disarmRuntimeTun(proxy: ProxyConfig): Promise<boolean> {
  const { controllerPort, secret } = mihomoConfig(proxy);
  if (secret) {
    const client = new MihomoClient({
      port: controllerPort,
      secret,
      timeoutMs: 2500,
      fetchImpl: controllerFetchOverride,
    });
    try {
      await client.setTunEnabled(false);
      // A 204 PATCH is a request, not proof the runtime turned TUN off. Read it
      // back before trusting it; a stalled controller may accept and ignore it.
      for (let attempt = 0; attempt < TUN_DISARM_VERIFY_ATTEMPTS; attempt++) {
        try {
          const enabled = await client.tunEnabled();
          if (enabled !== true) return true;
        } catch {
          // Controller may be applying the change; retry the read-back.
        }
        if (attempt < TUN_DISARM_VERIFY_ATTEMPTS - 1) await sleep(TUN_DISARM_VERIFY_DELAY_MS);
      }
    } catch {
      // Fall through to positive proof. An unreachable controller by itself
      // says nothing about whether an orphan still owns the routes.
    }
  }
  // The controller could not confirm TUN off (wedged, ignored, or unreachable).
  // An OCR-owned child must not keep the machine captured: terminate OUR core
  // and then prove it is gone. An operator-owned core is never killed here.
  try {
    if (mihomoCoreIsSpawnedOwned({ config: proxy })) {
      await stopMihomoSidecar({ config: proxy });
    }
  } catch {
    // Fall through to the positive proof below (fail-closed if still alive).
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

/** Remove the generated TUN section after the runtime has been disarmed. */
async function scrubGeneratedTun(proxyOverride?: ProxyConfig): Promise<void> {
  try {
    await scrubTunFromGeneratedConfig(sidecarDepsFor(proxyOverride));
  } catch (err) {
    console.warn(`[GlobalTun] scrub of generated TUN config failed: ${safeLogError(err)}`);
  }
}

/**
 * Bring the core back to its normal (non-TUN) generated config after TUN was
 * disarmed: reconcile first, retry through an owned restart on a reload
 * failure (stale runtime listeners would otherwise linger), then scrub the
 * generated file so even a stopped core cannot reload TUN from disk.
 */
async function settleCoreAfterTunTeardown(proxyOverride?: ProxyConfig): Promise<void> {
  try {
    let result = await reconcileMihomoSidecar(undefined, sidecarDepsFor(proxyOverride));
    if (!result.ok && result.code === 'reload-failed') {
      const status = await getMihomoStatus(sidecarDepsFor(proxyOverride));
      if (status.running && status.managed) {
        result = await restartMihomoSidecar(sidecarDepsFor(proxyOverride));
      }
    }
    if (!result.ok) {
      console.warn(`[GlobalTun] could not restore the normal core config after TUN teardown (${result.code ?? 'failed'}): ${result.error ?? 'unknown error'}`);
    }
  } catch (err) {
    console.warn(`[GlobalTun] reconcile after TUN teardown failed: ${safeLogError(err)}`);
  }
  await scrubGeneratedTun(proxyOverride);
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
    const existing = readTunCaptureState();
    const currentCore = await getMihomoStatus(sidecarDepsFor(opts.proxy));
    const runtime = currentCore.running ? await probeTunRuntime(proxy) : { reachable: false, enabled: false };
    const clearSystemProxy = async (): Promise<void> => {
      // Switching capture modes must clear the other mode's residue BEFORE
      // arming TUN: a surviving OS system-proxy pointer plus TUN would capture
      // twice. A refusal before this point deliberately leaves that mode alone.
      try {
        await clearSystemProxyResidueBeforeTun(ingressPort, opts.bypassList ?? []);
      } catch (err) {
        throw new TunCaptureError(
          'system-proxy-clear-failed',
          `could not clear the OS system proxy (${safeLogError(err)})`,
        );
      }
    };
    // Already active with the identical listener topology: only refresh the
    // capture mode's ownership record if needed and return without touching
    // the core (a click on an already-active mode must not drop connections).
    if (
      existing
      && existing.ingressPort === ingressPort
      && existing.upstreamPort !== undefined
      && currentCore.running
      && runtime.enabled
    ) {
      await clearSystemProxy();
      resetHealing();
      markTunCaptureActive(true);
      return existing;
    }
    // An operator-owned core must never be reloaded with TUN (nor killed by a
    // restart): TUN captures the whole machine and has to die with this gateway.
    if (currentCore.running && !currentCore.managed) {
      throw new TunCaptureError(
        'adopted-core',
        'TUN capture requires an OCR-owned proxy core; stop the operator-owned core first',
      );
    }
    await clearSystemProxy();
    const ownedListenerPorts = new Set<number>();
    if (currentCore.running && runtime.enabled) {
      if (existing) ownedListenerPorts.add(existing.directPort);
      if (existing?.upstreamPort !== undefined) ownedListenerPorts.add(existing.upstreamPort);
    }
    const { directPort, upstreamPort } = await resolveTunPorts(existing, {
      ingressPort,
      socksPort,
      proxy,
      ownedListenerPorts,
    });
    const state: TunCaptureState = {
      version: 1,
      platform: process.platform,
      setAt: new Date().toISOString(),
      ingressPort,
      directPort,
      upstreamPort,
      directListenerName: DEFAULT_TUN_DIRECT_LISTENER,
    };
    // Persist the fail-closed ownership marker BEFORE the capture layer can go
    // live: gateway egress must never dial a raw socket that TUN would capture
    // back into the ingress proxy. Ports are reused where possible, so no
    // marker ever points at a freshly rotated (dead) loopback endpoint during
    // a normal enable.
    writeTunCaptureState(state);
    const sidecarDeps: MihomoSidecarDeps = {
      ...(opts.proxy ? { config: opts.proxy } : {}),
      tunState: state,
      ingressRunning: () => true,
    };
    let result: MihomoOpResult;
    try {
      result = await reconcileMihomoSidecar(undefined, sidecarDeps);
      if (
        !result.ok
        && currentCore.running
        && (result.code === 'reload-failed' || result.code === 'tun-failed')
      ) {
        // A healthy core whose live reload cannot arm TUN gets one controlled
        // restart as recovery; an already-armed/healthy core never reaches here.
        console.warn(`[GlobalTun] live reload failed (${result.code}); retrying with an owned core restart`);
        result = await restartMihomoSidecar(sidecarDeps);
      }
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
    if (result.ok && !(await verifyTunRuntime(proxy))) {
      result = {
        ok: false,
        action: result.action,
        reused: result.reused,
        pid: result.pid,
        version: result.version,
        error: 'the proxy core did not keep TUN capture enabled',
        code: 'tun-failed',
      };
    }
    if (!result.ok) {
      const disarmed = await disarmAndClear(proxy);
      if (disarmed) {
        await settleCoreAfterTunTeardown(opts.proxy);
      } else {
        console.warn('[GlobalTun] failed TUN start could not be disarmed; keeping the ownership marker fail-closed');
      }
      const code: TunCaptureErrorCode = result.code === 'tun-failed' ? 'tun-start-failed' : 'core-start-failed';
      throw new TunCaptureError(code, result.error || 'TUN capture could not be started');
    }
    resetHealing();
    markTunCaptureActive(true);
    console.log(
      `[GlobalTun] TUN capture enabled: ingress=127.0.0.1:${ingressPort} direct=127.0.0.1:${directPort}`,
    );
    return state;
  });
}

async function disableTunCaptureUnlocked(): Promise<DisableTunCaptureResult> {
  const state = readTunCaptureState();
  const proxy = currentProxy();
  if (!state) {
    // No marker does not prove there is no TUN residue: a crash between the
    // generated config write and the marker write, or an interrupted disable,
    // can leave TUN listeners in the core config. Clean that before the other
    // capture mode is armed.
    const configHasTun = generatedMihomoConfigHasTun();
    if (!configHasTun) return { stopped: false, state: null };
    const status = await getMihomoStatus();
    if (status.running) {
      const runtime = await probeTunRuntime(proxy);
      if (runtime.enabled || !runtime.reachable) {
        const disarmed = await disarmRuntimeTun(proxy);
        if (!disarmed) {
          throw new TunCaptureError(
            'tun-stop-failed',
            'a running TUN capture could not be confirmed off; refusing to arm the other capture mode',
          );
        }
      }
    } else if (status.managed || status.adopted || status.pid !== null) {
      // A live core exists but its controller did not answer: never assume TUN
      // is off while the process could still own the OS routes.
      const disarmed = await disarmRuntimeTun(proxy);
      if (!disarmed) {
        throw new TunCaptureError(
          'tun-stop-failed',
          'a live proxy core could not be confirmed free of TUN capture; refusing to arm the other capture mode',
        );
      }
    }
    await settleCoreAfterTunTeardown();
    resetHealing();
    console.log('[GlobalTun] cleared residual TUN capture configuration (no ownership marker)');
    return { stopped: true, state: null };
  }
  if (!await disarmAndClear(proxy)) {
    throw new TunCaptureError(
      'tun-stop-failed',
      'TUN capture could not be confirmed off; the ownership marker was kept so gateway egress remains fail-closed',
    );
  }
  await settleCoreAfterTunTeardown();
  resetHealing();
  console.log(`[GlobalTun] TUN capture disabled (was ingress=127.0.0.1:${state.ingressPort})`);
  return { stopped: true, state };
}

/** Deactivate TUN capture and bring the core back to the saved run policy. */
export function disableTunCapture(): Promise<DisableTunCaptureResult> {
  return enqueue(disableTunCaptureUnlocked);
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
async function resumeTunUnlocked(proxyOverride?: ProxyConfig): Promise<void> {
  let existing = readTunCaptureState();
  if (!existing) return;
  const proxy = currentProxy(proxyOverride);
  const fp = getRuntimeConfigRef()?.ingressProxy;
  const livePorts = liveIngressListenPorts(fp);
  if (
    fp?.enabled !== true
    || !getIngressProxyStatus().running
  ) {
    await disarmAndClear(proxy);
    await scrubGeneratedTun(proxyOverride);
    resetHealing();
    return;
  }
  // Apply now can move the bind after the marker was written. Follow the
  // live listener instead of treating the previous port as a reason to drop
  // capture — the sidecar already dials the bound SOCKS port.
  const availability = await checkTunAvailability();
  if (!availability.available) {
    await disarmAndClear(proxy);
    await scrubGeneratedTun(proxyOverride);
    resetHealing();
    console.warn(`[GlobalTun] TUN capture could not resume (${availability.reason ?? 'unavailable'})`);
    return;
  }
  const statusBefore = await getMihomoStatus(sidecarDepsFor(proxyOverride));
  const runtimeBefore = statusBefore.running
    ? await probeTunRuntime(proxy)
    : { reachable: false, enabled: false };
  const ownedListenerPorts = new Set<number>();
  if (statusBefore.running && runtimeBefore.enabled) {
    ownedListenerPorts.add(existing.directPort);
    if (existing.upstreamPort !== undefined) ownedListenerPorts.add(existing.upstreamPort);
  }
  // Reuse persisted ports only while they are still ours or bindable: after a
  // reboot another process may hold the old loopback port, and retrying a dead
  // port forever would leave capture down. Fresh ports are allocated instead.
  const state = await refreshTunStatePorts(existing, {
    ingressPort: livePorts.port,
    socksPort: livePorts.socksPort,
    proxy,
    ownedListenerPorts,
  });
  const sidecarDeps: MihomoSidecarDeps = {
    ...(proxyOverride ? { config: proxyOverride } : {}),
    tunState: state,
    ingressRunning: () => true,
  };
  let result: MihomoOpResult;
  if (mihomoCoreIsSpawnedOwned(sidecarDepsFor(proxyOverride))) {
    result = await reconcileMihomoSidecar(undefined, sidecarDeps);
  } else if (statusBefore.running && !statusBefore.managed) {
    const disarmed = await disarmAndClear(proxy);
    await scrubGeneratedTun(proxyOverride);
    resetHealing();
    console.warn(disarmed
      ? '[GlobalTun] TUN capture not resumed: the running proxy core is operator-owned'
      : '[GlobalTun] operator-owned core could not be disarmed; keeping the TUN marker fail-closed');
    return;
  } else {
    result = await restartMihomoSidecar(sidecarDeps);
  }
  if (result.ok && !(await verifyTunRuntime(proxy))) {
    result = {
      ok: false,
      action: result.action,
      reused: result.reused,
      pid: result.pid,
      version: result.version,
      error: 'the proxy core did not keep TUN capture enabled',
      code: 'tun-failed',
    };
  }
  if (result.ok) {
    resetHealing();
    markTunCaptureActive(true);
    console.log(
      `[GlobalTun] TUN capture resumed: ingress=127.0.0.1:${state.ingressPort} direct=127.0.0.1:${state.directPort}`,
    );
    return;
  }
  const disarmed = await disarmAndClear(proxy);
  if (disarmed) {
    await settleCoreAfterTunTeardown(proxyOverride);
  } else {
    console.warn('[GlobalTun] failed TUN resume could not be disarmed; keeping the ownership marker fail-closed');
  }
  resetHealing();
  console.warn(
    `[GlobalTun] TUN capture could not resume (${result.code ?? 'failed'}): ${result.error ?? 'unknown error'}`,
  );
}

/** Called once the ingress proxy is listening: restore a persisted TUN marker. */
export function resumeTunAfterIngressReady(): Promise<void> {
  return enqueue(() => resumeTunUnlocked());
}

/**
 * The ingress listeners went down while a TUN marker exists — a failed boot
 * start, a failed restart, or a deliberate stop through the console. An orphan
 * core may still own the OS routes, so try to disarm it but never drop the
 * ownership marker until that is confirmed. Keeping the marker makes every
 * gateway egress fail closed.
 */
export function quarantineTunCaptureOnIngressFailure(reason = 'the ingress proxy failed to start'): Promise<void> {
  return enqueue(async () => {
    const hadMarker = readTunCaptureState() !== null;
    if (!hadMarker && !generatedMihomoConfigHasTun()) return;
    const disarmed = await disarmAndClear(currentProxy());
    if (disarmed) {
      await settleCoreAfterTunTeardown();
    }
    resetHealing();
    console.warn(disarmed
      ? `[GlobalTun] TUN capture disarmed after ${reason}`
      : `[GlobalTun] ${reason} and TUN could not be disarmed; keeping the marker fail-closed`);
  });
}

/* ── runtime self-healing watchdog ─────────────────────────────────────── */

async function healTunCaptureUnlocked(proxy: ProxyConfig): Promise<void> {
  const existing = readTunCaptureState();
  if (!existing) return;
  const fp = getRuntimeConfigRef()?.ingressProxy;
  if (fp?.enabled !== true) {
    const disarmed = await disarmAndClear(proxy);
    if (disarmed) {
      await settleCoreAfterTunTeardown();
      resetHealing();
      console.warn('[GlobalTun] TUN capture cleared: the ingress proxy is disabled');
    }
    return;
  }
  if (!getIngressProxyStatus().running) {
    // A dead ingress while TUN still captures routes traffic into a black
    // hole. Disarm immediately when the runtime may still be capturing (or
    // when the ingress start failed with no retry scheduled); a marker with
    // capture confirmed off simply waits for the ingress-ready resume.
    const coreStatus = await getMihomoStatus();
    const runtime = coreStatus.running
      ? await probeTunRuntime(proxy)
      : { reachable: false, enabled: false };
    const captureMayBeLive = coreStatus.running && (runtime.enabled || !runtime.reachable);
    const ingressStatus = getIngressProxyStatus();
    const stranded = ingressStatus.error !== undefined && ingressStatus.nextRetryAt === undefined;
    if (captureMayBeLive || stranded) {
      const disarmed = await disarmAndClear(proxy);
      if (disarmed) {
        await settleCoreAfterTunTeardown();
        resetHealing();
        console.warn('[GlobalTun] TUN capture cleared: the ingress proxy is not running');
      } else {
        console.warn('[GlobalTun] TUN capture could not be disarmed while the ingress proxy is down; keeping the marker fail-closed');
      }
    }
    return;
  }
  const availability = await checkTunAvailability();
  if (!availability.available) {
    const disarmed = await disarmAndClear(proxy);
    if (disarmed) {
      await settleCoreAfterTunTeardown();
      resetHealing();
      console.warn(`[GlobalTun] TUN capture cleared: no longer available (${availability.reason ?? 'unavailable'})`);
    }
    return;
  }
  const livePorts = liveIngressListenPorts(fp);
  const status = await getMihomoStatus();
  const runtime = status.running
    ? await probeTunRuntime(proxy)
    : { reachable: false, enabled: false };
  if (status.running && !status.managed) {
    const disarmed = await disarmAndClear(proxy);
    if (disarmed) {
      await settleCoreAfterTunTeardown();
      resetHealing();
      console.warn('[GlobalTun] TUN capture cleared: the running proxy core is operator-owned');
    } else {
      console.warn('[GlobalTun] TUN capture is parked on an operator-owned core and could not be disarmed; keeping the marker fail-closed');
    }
    return;
  }
  const ownedListenerPorts = new Set<number>();
  if (status.running && runtime.enabled) {
    ownedListenerPorts.add(existing.directPort);
    if (existing.upstreamPort !== undefined) ownedListenerPorts.add(existing.upstreamPort);
  }
  const state = await refreshTunStatePorts(existing, {
    ingressPort: livePorts.port,
    socksPort: livePorts.socksPort,
    proxy,
    ownedListenerPorts,
  });
  const sidecarDeps: MihomoSidecarDeps = {
    tunState: state,
    ingressRunning: () => true,
  };
  let result = await reconcileMihomoSidecar(undefined, sidecarDeps);
  if (!result.ok && status.running && (result.code === 'reload-failed' || result.code === 'tun-failed')) {
    result = await restartMihomoSidecar(sidecarDeps);
  }
  if (result.ok && (await verifyTunRuntime(proxy))) {
    resetHealing();
    markTunCaptureActive(true);
    console.log(
      `[GlobalTun] TUN capture restored: ingress=127.0.0.1:${state.ingressPort} direct=127.0.0.1:${state.directPort}`,
    );
    return;
  }
  const failure = result.ok ? 'the proxy core did not keep TUN capture enabled' : (result.error ?? 'unknown error');
  healAttempts += 1;
  if (healAttempts >= TUN_HEAL_GIVE_UP_ATTEMPTS) {
    const disarmed = await disarmAndClear(proxy);
    if (disarmed) {
      await settleCoreAfterTunTeardown();
      resetHealing();
      console.warn(
        `[GlobalTun] TUN capture could not be restored after ${TUN_HEAL_GIVE_UP_ATTEMPTS} attempts (${failure}); rolled back and cleared the marker`,
      );
      return;
    }
  }
  const delay = Math.min(TUN_HEAL_BACKOFF_BASE_MS * 2 ** (healAttempts - 1), TUN_HEAL_BACKOFF_MAX_MS);
  nextHealAt = Date.now() + delay;
  console.warn(
    `[GlobalTun] TUN capture restore failed (attempt ${healAttempts}, retrying in ${Math.round(delay / 1000)}s): ${failure}`,
  );
}

/** One watchdog beat; exported for deterministic tests. Never rejects: a
 *  watchdog must not take the gateway down (an unhandled rejection can). */
export async function runTunCaptureWatchdogTick(): Promise<void> {
  if (watchdogTickInFlight || recoveryPauseCount > 0) return;
  watchdogTickInFlight = true;
  try {
    await enqueue(async () => {
      if (recoveryPauseCount > 0) return;
      const state = readTunCaptureState();
      if (!state) {
        resetHealing();
        // Without a marker a residual TUN config still captures the machine
        // with no ownership record (and gateway egress would dial raw sockets
        // into it). Clean that residue on the quiet path too.
        try {
          if (generatedMihomoConfigHasTun()) await disableTunCaptureUnlocked();
        } catch (err) {
          console.warn(`[GlobalTun] residue cleanup without a marker failed: ${safeLogError(err)}`);
        }
        return;
      }
      const proxy = currentProxy();
      const fp = getRuntimeConfigRef()?.ingressProxy;
      const status = await getMihomoStatus();
      const runtime = status.running ? await probeTunRuntime(proxy) : { reachable: false, enabled: false };
      const ingressReady = getIngressProxyStatus().running;
      if (status.running && runtime.enabled && fp?.enabled === true && ingressReady) {
        const livePorts = liveIngressListenPorts(fp);
        if (state.ingressPort !== livePorts.port) {
          writeTunCaptureState({ ...state, ingressPort: livePorts.port });
        }
        // TUN is the selected mode; any surviving system-proxy ownership
        // snapshot is residue of the other mode and must not stay armed.
        try {
          await clearSystemProxyResidueBeforeTun(state.ingressPort, []);
        } catch (err) {
          console.warn(`[GlobalTun] could not clear system-proxy residue while TUN is active: ${safeLogError(err)}`);
        }
        markTunCaptureActive(true);
        resetHealing();
        return;
      }
      if (Date.now() < nextHealAt) return;
      try {
        await healTunCaptureUnlocked(proxy);
      } catch (err) {
        healAttempts += 1;
        const delay = Math.min(TUN_HEAL_BACKOFF_BASE_MS * 2 ** (healAttempts - 1), TUN_HEAL_BACKOFF_MAX_MS);
        nextHealAt = Date.now() + delay;
        console.warn(
          `[GlobalTun] TUN watchdog recovery threw (attempt ${healAttempts}, retrying in ${Math.round(delay / 1000)}s): ${safeLogError(err)}`,
        );
      }
    });
  } catch (err) {
    console.warn(`[GlobalTun] TUN watchdog tick failed: ${safeLogError(err)}`);
  } finally {
    watchdogTickInFlight = false;
  }
}

/**
 * Start the periodic self-healing check. Idempotent; returns a stop function.
 * Unref'd so it never keeps a CLI/test process alive.
 */
export function startTunCaptureWatchdog(intervalMs = TUN_WATCHDOG_INTERVAL_MS): () => void {
  if (watchdogTimer) clearInterval(watchdogTimer);
  const timer = setInterval(() => {
    void runTunCaptureWatchdogTick().catch((err: unknown) => {
      console.warn(`[GlobalTun] TUN watchdog tick threw: ${safeLogError(err)}`);
    });
  }, intervalMs);
  timer.unref?.();
  watchdogTimer = timer;
  return () => {
    if (watchdogTimer === timer) watchdogTimer = null;
    clearInterval(timer);
  };
}

/**
 * Pause the watchdog AND run the operation on the TUN controller's queue, so
 * a direct core stop/restart cannot interleave with an in-flight heal tick
 * (which could otherwise re-arm TUN right after the stop). The pause flag is
 * raised before queueing, so a tick queued behind us skips itself.
 */
export function withTunAutoRecoveryPaused<T>(operation: () => Promise<T>): Promise<T> {
  recoveryPauseCount += 1;
  const run = enqueue(operation);
  return run.finally(() => {
    recoveryPauseCount = Math.max(0, recoveryPauseCount - 1);
  });
}
