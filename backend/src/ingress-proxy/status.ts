/**
 * Runtime status of the inbound ingress proxy — a module singleton so the
 * console status endpoint (/api/admin/status) can report it without threading the
 * handle through createServer(). index.ts is the ONLY writer: it records a
 * successful start (running + port/startedAt) or the failure message.
 *
 * The gateway boot NEVER blocks on the proxy (see the fire-and-forget start in
 * index.ts) — this status is how a failed start stays visible on the Proxy
 * Access page instead of silently disappearing.
 */
export interface IngressProxyRuntimeStatus {
  running: boolean;
  port?: number;
  /** Loopback SOCKS5 inlet port (CONNECT + UDP ASSOCIATE), when running. */
  socksPort?: number;
  host?: string;
  startedAt?: number;
  error?: string;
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