/**
 * Inbound-proxy listener lifecycle (ADR-0060 revision 2026-12-19).
 *
 * The two ingress listeners (HTTP + SOCKS5) used to start exactly once, at
 * boot, fire-and-forget: a failed start left a bare error string in the
 * status and the only recovery was restarting the whole gateway — even when
 * the cause was a port collision whose holder would eventually exit. This
 * module owns the listener lifetime instead:
 *
 *   bootIngressProxy       the boot start (fire-and-forget; boot never blocks
 *                          on the proxy, the same fault-tolerance contract as
 *                          before).
 *   reconcileIngressProxy  post-save: enabled + not running → start NOW (and
 *                          drop any queued retry); disabled → cancel the
 *                          queued retry and clear the failure. A RUNNING
 *                          listener is never stopped here: disable stays
 *                          "stop pending" until a gateway restart, because
 *                          killing it would cut live client tunnels.
 *   restartIngressProxy    console "apply now": probe the NEW ports FIRST —
 *                          a refused bind must not cost the working listener —
 *                          then close-old → await → start-new. The h2 pool is
 *                          process-global, so the old handle MUST be fully
 *                          closed before the new start binds. Overlapping
 *                          Apply calls are serialized: two probes that both
 *                          see the live ports as held would otherwise close
 *                          the listener the first start just bound and leave
 *                          HTTP and SOCKS down until the retry ladder.
 *
 * Start failures classified `port_in_use` / `bind_refused` retry on a backoff
 * ladder (1s/2s/5s/10s/30s, then steady every 60s) for as long as the config
 * says the proxy should run: the holder may exit at any time, and every beat
 * costs only a probe (the real start creates nothing while a port is taken).
 * Config-class failures (`start_failed`) never retry on a timer — only a save
 * changes their cause, and the save reconciles.
 *
 * This module is the ONLY writer of the ingress runtime status (`status.ts`).
 */
import type { PipelineOrchestrator } from '../pipeline/orchestrator.js';
import { getRuntimeConfigRef } from '../config/runtime.js';
import { loadConfig } from '../config/index.js';
import {
  DEFAULT_INGRESS_PROXY_HOST,
  INGRESS_PROXY_START_RETRY_DELAYS_MS,
  INGRESS_PROXY_START_RETRY_STEADY_MS,
} from '../config/defaults.js';
import type { IngressProxyConfig } from '../config/types.js';
import {
  IngressBindSafetyError,
  IngressStartError,
  probeIngressPorts,
  startIngressProxy,
  type IngressProxyHandle,
  type IngressStartDeps,
} from './index.js';
import { getIngressProxyStatus, setIngressProxyStatus, type IngressStartErrorDetail } from './status.js';
import { quarantineTunCaptureOnIngressFailure, resumeTunAfterIngressReady } from './global-tun-controller.js';

/** Injectable seams so tests exercise the state machine without real ports or tools. */
export interface IngressLifecycleDeps {
  startImpl?: typeof startIngressProxy;
  probeImpl?: typeof probeIngressPorts;
  holderLookup?: IngressStartDeps['holderLookup'];
  setTimeoutImpl?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimeoutImpl?: (timer: NodeJS.Timeout) => void;
}

let deps: IngressLifecycleDeps = {};

/** Tests only; production never swaps the seams. */
export function setIngressLifecycleDepsForTests(next: IngressLifecycleDeps | null): void {
  deps = next ?? {};
}

function defaultSetTimeout(fn: () => void, ms: number): NodeJS.Timeout {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return timer;
}

/** The live listeners; `null` = nothing this process owns is listening. */
let handle: IngressProxyHandle | null = null;
/** In-flight start, so boot / reconcile / restart / a retry beat coalesce. */
let starting: Promise<void> | null = null;
/** Retry timer awaiting its beat (null = nothing scheduled). */
let retryTimer: NodeJS.Timeout | null = null;
/** Index into the backoff ladder for the NEXT schedule; caps at steady. */
let retryStep = 0;
/** Start attempts since the listener was last running in this process. */
let attempts = 0;
/**
 * Tail of the Apply-now queue. Overlapping `restartIngressProxy` calls run
 * one after another; a rejected apply must not stall the next one.
 */
let applyTail: Promise<void> = Promise.resolve();

function enqueueApply<T>(fn: () => Promise<T>): Promise<T> {
  const run = applyTail.then(fn, fn);
  applyTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function currentIngressConfig(): IngressProxyConfig {
  return getRuntimeConfigRef()?.ingressProxy ?? loadConfig().ingressProxy ?? {};
}

function cancelRetry(): void {
  if (retryTimer) {
    (deps.clearTimeoutImpl ?? clearTimeout)(retryTimer);
    retryTimer = null;
  }
  retryStep = 0;
}

async function closeListeners(): Promise<void> {
  const closing = handle;
  handle = null;
  if (!closing) return;
  await closing.close().catch(() => {});
}

function startFailure(err: unknown, orchestrator: PipelineOrchestrator): void {
  attempts += 1;
  handle = null;
  const classified =
    err instanceof IngressStartError
      ? err
      : new IngressStartError('start_failed', { listener: 'http', host: '', port: 0 }, err instanceof Error ? err.message : String(err));
  const retryable = classified.code === 'port_in_use' || classified.code === 'bind_refused';
  let nextRetryAt: number | undefined;
  if (retryable) {
    const delay =
      retryStep < INGRESS_PROXY_START_RETRY_DELAYS_MS.length
        ? INGRESS_PROXY_START_RETRY_DELAYS_MS[retryStep]
        : INGRESS_PROXY_START_RETRY_STEADY_MS;
    retryStep += 1;
    nextRetryAt = Date.now() + delay;
    const setTimer = deps.setTimeoutImpl ?? defaultSetTimeout;
    retryTimer = setTimer(() => {
      retryTimer = null;
      void startNow(orchestrator);
    }, delay);
  }
  setIngressProxyStatus({
    running: false,
    error: classified.message,
    errorCode: classified.code,
    errorDetail: classified.detail,
    attempts,
    ...(nextRetryAt !== undefined ? { nextRetryAt } : {}),
  });
  console.warn(
    `[OCR] Ingress proxy failed to start (attempt ${attempts}${nextRetryAt !== undefined ? `, retrying in ${Math.round((nextRetryAt - Date.now()) / 1000)}s` : ', no automatic retry'})` +
      ` — the gateway continues without it: ${classified.message}`
  );
  // The listeners are down; an orphan core may still own the OS routes.
  void quarantineTunCaptureOnIngressFailure().catch((tunErr: unknown) => {
    const message = tunErr instanceof Error ? tunErr.message : String(tunErr);
    console.warn(`[OCR] TUN quarantine after ingress failure threw: ${message}`);
  });
}

async function startNow(orchestrator: PipelineOrchestrator): Promise<void> {
  if (starting) return starting;
  const run = (async () => {
    const cfg = currentIngressConfig();
    const host = cfg.host?.trim() || DEFAULT_INGRESS_PROXY_HOST;
    try {
      const started = await (deps.startImpl ?? startIngressProxy)(cfg, orchestrator, {
        holderLookup: deps.holderLookup,
      });
      handle = started;
      cancelRetry();
      attempts = 0;
      setIngressProxyStatus({
        running: true,
        port: started.port,
        socksPort: started.socksPort,
        host,
        startedAt: Date.now(),
      });
      console.log(
        `👉 Ingress Proxy     : http://${host}:${started.port} (SOCKS5 ${host}:${started.socksPort}; set HTTP_PROXY / HTTPS_PROXY on clients)`
      );
      void resumeTunAfterIngressReady().catch((resumeErr: unknown) => {
        const message = resumeErr instanceof Error ? resumeErr.message : String(resumeErr);
        console.warn(`[OCR] TUN capture resume threw: ${message}`);
      });
    } catch (err) {
      startFailure(err, orchestrator);
    } finally {
      starting = null;
    }
  })();
  starting = run;
  return run;
}

/**
 * The boot start. Fire-and-forget on purpose: a failing or slow proxy must
 * never block or crash the gateway — a failure lands in the runtime status
 * (and, for bind causes, the retry ladder) instead.
 */
export function bootIngressProxy(orchestrator: PipelineOrchestrator): void {
  if (currentIngressConfig()?.enabled !== true) return;
  void startNow(orchestrator);
}

/**
 * Post-save reconcile — the ingress counterpart of the mihomo reconcile the
 * generic config routes already run. Called after every successful
 * `saveConfig` / `saveRawConfig`, because the two routes are the only writers
 * of the boot-frozen ingress fields (`enabled` / `port` / `socksPort` /
 * `host`).
 */
export function reconcileIngressProxy(orchestrator: PipelineOrchestrator): Promise<void> {
  const cfg = currentIngressConfig();
  if (cfg?.enabled === true) {
    if (getIngressProxyStatus().running || starting) return Promise.resolve();
    // A save turned the proxy on (or changed a field) while nothing is
    // listening: start now instead of waiting out the retry ladder — the
    // operator just told us the ports to use.
    cancelRetry();
    attempts = 0;
    console.log('[IngressProxy] config save requests the listener — starting now');
    return startNow(orchestrator);
  }
  // Disabled: nothing may be scheduled to start. A RUNNING listener is NOT
  // stopped here — that stays a pending stop (the listener exits with the
  // next gateway restart), and a queued retry would fight the operator's
  // switch, so it goes. A stale failure record from a cancelled retry clears.
  cancelRetry();
  attempts = 0;
  if (!handle && !starting) {
    const prev = getIngressProxyStatus();
    if (prev.error !== undefined || prev.nextRetryAt !== undefined) {
      setIngressProxyStatus({ running: false });
    }
  }
  return Promise.resolve();
}

/** What `POST /api/admin/proxy/ingress/restart` answers with. */
export interface IngressRestartResult {
  ok: boolean;
  /** Machine reason for a refusal — the proxy-family kebab-case codes. */
  code?: 'ingress-port-in-use' | 'ingress-bind-refused' | 'ingress-start-failed';
  message?: string;
  detail?: IngressStartErrorDetail;
}

function refusalOf(err: IngressStartError): IngressRestartResult {
  return {
    ok: false,
    code:
      err.code === 'port_in_use'
        ? 'ingress-port-in-use'
        : err.code === 'bind_refused'
          ? 'ingress-bind-refused'
          : 'ingress-start-failed',
    message: err.message,
    detail: err.detail,
  };
}

/**
 * Apply the saved config to the listeners WITHOUT a gateway restart. The
 * probe decides everything: while the new ports are not bindable the running
 * listeners stay UP — a refused apply must never cost the operator the
 * working ingress it still has.
 */
export function restartIngressProxy(orchestrator: PipelineOrchestrator): Promise<IngressRestartResult> {
  return enqueueApply(() => applyIngressProxy(orchestrator));
}

async function applyIngressProxy(orchestrator: PipelineOrchestrator): Promise<IngressRestartResult> {
  const cfg = currentIngressConfig();
  if (cfg?.enabled !== true) {
    // The switch is off: "apply" means stop-and-stay-stopped. The listener a
    // previous boot left running is shut down deliberately.
    cancelRetry();
    attempts = 0;
    const hadListener = handle !== null;
    await closeListeners();
    if (hadListener) {
      await quarantineTunCaptureOnIngressFailure('the ingress proxy was stopped from the console').catch(
        (tunErr: unknown) => {
          const message = tunErr instanceof Error ? tunErr.message : String(tunErr);
          console.warn(`[OCR] TUN quarantine after ingress stop threw: ${message}`);
        }
      );
    }
    setIngressProxyStatus({ running: false });
    return { ok: true };
  }
  const host = cfg.host?.trim() || DEFAULT_INGRESS_PROXY_HOST;
  // Endpoints THIS process already owns are skipped by the probe: a restart
  // onto the same ports must not refuse because the old listener holds them.
  const held: { host: string; port: number }[] = [];
  if (handle) {
    held.push({ host, port: handle.port });
    if (handle.socksPort !== undefined) held.push({ host, port: handle.socksPort });
  }
  const probe = deps.probeImpl ?? probeIngressPorts;
  try {
    await probe(cfg, { holderLookup: deps.holderLookup }, held);
  } catch (err) {
    if (err instanceof IngressStartError) return refusalOf(err);
    // A wide bind is a config refusal, not a bind the retry ladder can clear.
    // Apply now answers 409 ingress-bind-refused and leaves the live listeners
    // up; boot still records start_failed and does not retry.
    if (err instanceof IngressBindSafetyError) {
      return {
        ok: false,
        code: 'ingress-bind-refused',
        message: err.message,
      };
    }
    return {
      ok: false,
      code: 'ingress-start-failed',
      message: err instanceof Error ? err.message : String(err),
    };
  }
  // Bound: close the old handle and WAIT — the h2 pool is process-global and
  // a new start must not inherit a pool a dying close is about to tear down.
  await closeListeners();
  await startNow(orchestrator);
  const status = getIngressProxyStatus();
  if (!status.running) {
    return {
      ok: false,
      code:
        status.errorCode === 'port_in_use'
          ? 'ingress-port-in-use'
          : status.errorCode === 'bind_refused'
            ? 'ingress-bind-refused'
            : 'ingress-start-failed',
      message: status.error,
      detail: status.errorDetail,
    };
  }
  return { ok: true };
}
