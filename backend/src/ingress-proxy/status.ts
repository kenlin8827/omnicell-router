/**
 * Runtime status of the inbound ingress proxy — a module singleton so the
 * console status endpoint (/api/admin/status) can report it without threading the
 * handle through createServer(). `lifecycle.ts` is the ONLY writer: it records a
 * successful start (running + port/startedAt) or the failure.
 *
 * The gateway boot NEVER blocks on the proxy (see `bootIngressProxy` in
 * lifecycle.ts) — this status is how a failed start stays visible on the Inbound
 * Proxy page instead of silently disappearing.
 */

/** Which of the two loopback listeners (HTTP ingress / SOCKS5 inlet) a failure is about. */
export type IngressListenerId = 'http' | 'socks5';

/**
 * Machine class of a failed start, so the console can localize a known cause
 * instead of rendering runtime prose. `port_in_use` and `bind_refused` are the
 * BIND class: another process holds the port, or the OS refused the bind (a
 * reserved Windows port range) — the only classes the start supervisor retries
 * on a timer, because only they can clear without a config change.
 * `start_failed` is everything else (a config or CA fault): a save reconciles
 * it, a timer would only repeat it.
 */
export type IngressStartErrorCode = 'port_in_use' | 'bind_refused' | 'start_failed';

/** The facts behind `errorCode` — enough for the console to name the fix. */
export interface IngressStartErrorDetail {
  listener: IngressListenerId;
  host: string;
  port: number;
  /** The process listening on the port, when it could be identified. */
  holderPid?: number;
  holderName?: string;
  /** The runtime's errno code of a refused bind (`bind_refused`). */
  cause?: string;
  /** The sibling that DID bind in the same start and was closed with the failure. */
  closedListener?: IngressListenerId;
  closedPort?: number;
}

export interface IngressProxyRuntimeStatus {
  running: boolean;
  port?: number;
  /** Loopback SOCKS5 inlet port (CONNECT + UDP ASSOCIATE), when running. */
  socksPort?: number;
  host?: string;
  startedAt?: number;
  /** Human-readable failure line (English; the log and the raw fallback). */
  error?: string;
  /** Machine class of `error`; the console localizes the known classes. */
  errorCode?: IngressStartErrorCode;
  errorDetail?: IngressStartErrorDetail;
  /** Start attempts since the listener was last running in this process. */
  attempts?: number;
  /** Epoch ms of the next scheduled attempt; absent when nothing is scheduled. */
  nextRetryAt?: number;
  /**
   * Live occupancy of the admission ledger and of the response relays it owns
   * (ADR-0018 Revision 6). Read on demand, never cached: a descriptor leak used
   * to be visible only in netstat, never from the console.
   */
  connections?: number;
  originCalls?: number;
  maxConnections?: number;
}

let status: IngressProxyRuntimeStatus = { running: false };

/** Set by index.ts once the listener exists: the counters of the live handle. */
let liveCounters: (() => { connections: number; originCalls: number; maxConnections: number }) | null = null;

export function setIngressProxyLiveCounters(
  read: (() => { connections: number; originCalls: number; maxConnections: number }) | null
): void {
  liveCounters = read;
}

export function setIngressProxyStatus(next: IngressProxyRuntimeStatus): void {
  status = next;
}

export function getIngressProxyStatus(): IngressProxyRuntimeStatus {
  const base = { ...status };
  if (!base.running || !liveCounters) return base;
  return { ...base, ...liveCounters() };
}