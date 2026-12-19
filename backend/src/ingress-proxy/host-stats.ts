import type { ProxyAccessEvent } from './access-log.js';
import type { TrafficExchange } from '../plugins/types.js';

/** Filter axis for the host summary: proxy plain-HTTP rows, CONNECT tunnel rows,
 *  or intercepted model exchanges read from the plugin traffic feeds. */
export type ProxyHostKind = 'http' | 'connect' | 'plugin';

export interface ProxyHostStat {
  host: string;
  requests: number;
  httpRequests: number;
  connectRequests: number;
  pluginRequests: number;
  errors: number;
  reqBytes: number;
  respBytes: number;
  firstSeen: number;
  lastSeen: number;
}

export interface HostStatsOptions {
  since?: number;
  kind?: ProxyHostKind;
}

export interface PluginTrafficExchange {
  source: string;
  ex: TrafficExchange;
}

const normalizeHost = (value: string | undefined): string =>
  (value ?? '').trim().toLowerCase().replace(/\.$/, '');

const finiteBytes = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

const mergeSeen = (row: ProxyHostStat, ts: number): void => {
  if (ts <= 0) return;
  if (row.firstSeen === 0 || ts < row.firstSeen) row.firstSeen = ts;
  if (ts > row.lastSeen) row.lastSeen = ts;
};

/**
 * Fold ingress observations into one row per destination hostname.
 *
 * Sources are the proxy access log (http/connect) and the client-gateway
 * plugin traffic feeds (intercepted model exchanges). The caller merges the
 * persisted history and live ring before passing them in; this function is
 * pure so the route and tests share one aggregation rule.
 */
export function aggregateProxyHosts(
  proxyEvents: readonly ProxyAccessEvent[],
  pluginExchanges: readonly PluginTrafficExchange[],
  options: HostStatsOptions = {},
): ProxyHostStat[] {
  const byHost = new Map<string, ProxyHostStat>();
  const bucket = (host: string, ts: number): ProxyHostStat => {
    let row = byHost.get(host);
    if (!row) {
      row = {
        host,
        requests: 0,
        httpRequests: 0,
        connectRequests: 0,
        pluginRequests: 0,
        errors: 0,
        reqBytes: 0,
        respBytes: 0,
        firstSeen: ts > 0 ? ts : 0,
        lastSeen: ts > 0 ? ts : 0,
      };
      byHost.set(host, row);
    }
    return row;
  };

  if (options.kind !== 'plugin') {
    for (const ev of proxyEvents) {
      const eventKind: ProxyHostKind = ev.kind === 'connect' ? 'connect' : 'http';
      if (options.kind && options.kind !== eventKind) continue;
      if (options.since !== undefined && ev.ts < options.since) continue;
      const host = normalizeHost(ev.host);
      if (!host) continue;
      // The SOCKS5 UDP-associate refusal rows carry a pseudo-host `udp` with
      // port 0; they are not a destination hostname.
      if (host === 'udp' && !ev.port) continue;
      const row = bucket(host, ev.ts);
      row.requests++;
      if (eventKind === 'connect') row.connectRequests++;
      else row.httpRequests++;
      if (typeof ev.status === 'number' && ev.status >= 400) row.errors++;
      row.reqBytes += finiteBytes(ev.reqBytes);
      row.respBytes += finiteBytes(ev.respBytes);
      mergeSeen(row, ev.ts);
    }
  }

  if (!options.kind || options.kind === 'plugin') {
    for (const { ex } of pluginExchanges) {
      const ts = Date.parse(ex.ts ?? '') || 0;
      if (options.since !== undefined && ts < options.since) continue;
      const host = normalizeHost(ex.authority);
      if (!host) continue;
      const row = bucket(host, ts);
      row.requests++;
      row.pluginRequests++;
      if (typeof ex.status === 'number' && ex.status >= 400) row.errors++;
      row.reqBytes += finiteBytes(ex.reqBodyBytes);
      row.respBytes += finiteBytes(ex.resBodyBytes);
      mergeSeen(row, ts);
    }
  }

  return [...byHost.values()].sort(
    (a, b) => b.lastSeen - a.lastSeen || b.requests - a.requests || a.host.localeCompare(b.host),
  );
}
