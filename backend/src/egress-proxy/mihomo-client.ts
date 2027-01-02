/**
 * Mihomo external-controller client (mihomo REST API, loopback only).
 *
 * Every call sends `Authorization: Bearer <secret>`. The secret is never
 * placed in an error message, a URL, or a log line. Paths are encoded so a
 * node name with a slash cannot escape the route.
 */
import net from 'node:net';
import { DEFAULT_MIHOMO_TEST_URL, MIHOMO_DELAY_TIMEOUT_MS } from '../config/defaults.js';
import { loopbackFetch } from './loopback-http.js';

export class MihomoControllerError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = 'MihomoControllerError';
    this.status = status;
    this.code = code;
  }
}

export interface MihomoProxyNode {
  name: string;
  type: string;
  now?: string;
  all?: string[];
  delay?: number | null;
}

export interface MihomoProxiesSnapshot {
  proxies: Record<string, MihomoProxyNode>;
}

/** One row of the core's effective rule table (`GET /rules`). */
export interface MihomoRuleRow {
  type: string;
  payload: string;
  proxy: string;
}

/** One live connection in the core's `/connections` snapshot. */
export interface MihomoConnectionInfo {
  id: string;
  host: string;
  network: string;
  type: string;
  sourceIP: string;
  sourcePort: string;
  destinationIP: string;
  destinationPort: string;
  upload: number;
  download: number;
  start: string;
  chains: string[];
  rule: string;
  rulePayload: string;
  processPath: string;
}

/** Snapshot of the core's traffic counters and active connections. The totals
 *  are cumulative since the core started; rates are derived by the caller from
 *  consecutive snapshots. `memory` is null when the core does not report it. */
export interface MihomoConnectionsSnapshot {
  downloadTotal: number;
  uploadTotal: number;
  memory: number | null;
  connections: MihomoConnectionInfo[];
}

/** One answer row from the core's `/dns/query` response. `type` is the RR type
 *  name (`A`, `AAAA`, `CNAME`, …); `data` is the record payload without the header. */
export interface MihomoDnsAnswer {
  name: string;
  type: string;
  ttl: number;
  data: string;
}

export interface MihomoDnsQueryResult {
  /** DNS RCODE: 0 NOERROR, 2 SERVFAIL, 3 NXDOMAIN, … */
  rcode: number;
  answers: MihomoDnsAnswer[];
}

const DNS_RR_TYPE_NAMES: Record<number, string> = {
  1: 'A',
  2: 'NS',
  5: 'CNAME',
  6: 'SOA',
  12: 'PTR',
  15: 'MX',
  16: 'TXT',
  28: 'AAAA',
  64: 'SVCB',
  65: 'HTTPS',
};

export interface MihomoProviderInfo {
  name: string;
  vehicleType?: string;
  updatedAt?: string;
  nodeCount?: number;
}

/** One newline-delimited JSON event from the core's `/logs` stream. */
export interface MihomoLogStreamEntry {
  type: string;
  payload: string;
}

export interface MihomoClientOptions {
  port: number;
  secret: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;

export class MihomoClient {
  private readonly port: number;
  private readonly secret: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: MihomoClientOptions) {
    this.port = opts.port;
    this.secret = opts.secret;
    this.fetchImpl = opts.fetchImpl ?? loopbackFetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async version(): Promise<string | null> {
    const body = await this.request('GET', '/version');
    const version = body && typeof body === 'object' ? (body as { version?: unknown }).version : undefined;
    return typeof version === 'string' && version.trim() ? version : null;
  }

  async proxies(): Promise<MihomoProxiesSnapshot> {
    const body = await this.request('GET', '/proxies');
    const raw = body && typeof body === 'object' ? (body as { proxies?: unknown }).proxies : undefined;
    const proxies: Record<string, MihomoProxyNode> = {};
    if (raw && typeof raw === 'object') {
      for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!value || typeof value !== 'object') continue;
        const rec = value as Record<string, unknown>;
        const history = Array.isArray(rec.history) ? rec.history : [];
        const last = history.length ? (history[history.length - 1] as { delay?: unknown }) : undefined;
        // mihomo records a FAILED url-test as delay 0 in the history; zero is
        // not a measurement, it is a timeout. Keep it null so the console can
        // render "—" instead of a misleading "0 ms".
        const delay = last && typeof last.delay === 'number' && last.delay > 0 ? last.delay : null;
        proxies[name] = {
          name: typeof rec.name === 'string' ? rec.name : name,
          type: typeof rec.type === 'string' ? rec.type : 'Unknown',
          now: typeof rec.now === 'string' ? rec.now : undefined,
          all: Array.isArray(rec.all) ? rec.all.filter((item): item is string => typeof item === 'string') : undefined,
          delay,
        };
      }
    }
    return { proxies };
  }

  async select(group: string, name: string): Promise<void> {
    await this.request('PUT', `/proxies/${encodeURIComponent(group)}`, { name });
  }

  /**
   * Round-trip delay in milliseconds for one proxy.
   *
   * The config-scoped route (`/proxies/{name}/delay`) resolves names through
   * mihomo's own proxy map — the generated `proxies:` block, the groups and
   * the built-ins. A proxy-provider (subscription) node is NOT registered
   * there: it belongs to its provider, so the controller answers that route
   * with 404 "Resource not found" for a perfectly healthy node. The provider
   * scope exposes the SAME delay test at
   * `/providers/proxies/{provider}/{name}/healthcheck`, so membership decides
   * which route a name goes down.
   */
  async delay(name: string, timeoutMs = MIHOMO_DELAY_TIMEOUT_MS, testUrl = DEFAULT_MIHOMO_TEST_URL, provider?: string): Promise<number> {
    const q = new URLSearchParams({
      timeout: String(timeoutMs),
      url: testUrl,
    });
    const snapshot = await this.proxies();
    if (snapshot.proxies[name]) {
      return this.runDelay(`/proxies/${encodeURIComponent(name)}/delay?${q}`, timeoutMs);
    }
    const owners = await this.providersOwning(name);
    // Two subscriptions can publish the same node name. Probing the last one
    // written into the flat index would measure a node the caller did not pick.
    const owner = provider && owners.includes(provider)
      ? provider
      : owners.length === 1
        ? owners[0]
        : undefined;
    if (!owner) {
      if (owners.length > 1) {
        throw new MihomoControllerError(`proxy "${name}" belongs to more than one subscription`, 409, 'ambiguous-node');
      }
      throw new MihomoControllerError(`proxy "${name}" is not known to the running core`, 404, 'node-not-found');
    }
    const path = `/providers/proxies/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/healthcheck?${q}`;
    return this.runDelay(path, timeoutMs);
  }

  /** Every provider that currently publishes `name`. The flat index keeps one. */
  async providersOwning(name: string): Promise<string[]> {
    const body = await this.request('GET', '/providers/proxies');
    const raw = body && typeof body === 'object' ? (body as { providers?: unknown }).providers : undefined;
    if (!raw || typeof raw !== 'object') return [];
    const owners: string[] = [];
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const rec = value as Record<string, unknown>;
      const provider = typeof rec.name === 'string' && rec.name ? rec.name : key;
      const list = Array.isArray(rec.proxies) ? rec.proxies : [];
      const owns = list.some((item) => item === name || (item && typeof item === 'object' && (item as { name?: unknown }).name === name));
      if (owns) owners.push(provider);
    }
    return owners;
  }

  /** Shared body of the delay endpoints: run one URL test, read its measurement. */
  private async runDelay(path: string, timeoutMs: number): Promise<number> {
    let body: unknown;
    try {
      body = await this.request('GET', path, undefined, timeoutMs + 2000);
    } catch (err) {
      // A failed test is not a controller fault. mihomo answers the ctx
      // timeout with 504 (`{"message":"Timeout"}`) — its delay handler renders
      // `http.StatusGatewayTimeout` — so 504 is the timeout; 408 is kept for
      // builds/forks that answer the request-timeout status instead.
      if (err instanceof MihomoControllerError && (err.status === 504 || err.status === 408)) {
        throw new MihomoControllerError('delay test timed out (node or target unreachable)', err.status, 'timeout');
      }
      throw err;
    }
    const measured = body && typeof body === 'object' && 'delay' in body ? body.delay : undefined;
    // A failed delay test surfaces as delay 0; treat it as "no measurement"
    // rather than reporting a 0 ms round trip.
    if (typeof measured !== 'number' || !Number.isFinite(measured) || measured <= 0) {
      throw new MihomoControllerError('mihomo delay test returned no measurement', 200, 'delay-missing');
    }
    return measured;
  }

  /** name → delay (ms) for every member of a group. */
  async groupDelay(name: string, timeoutMs = MIHOMO_DELAY_TIMEOUT_MS, testUrl = DEFAULT_MIHOMO_TEST_URL): Promise<Record<string, number>> {
    const q = new URLSearchParams({
      timeout: String(timeoutMs),
      url: testUrl,
    });
    let body: unknown;
    try {
      body = await this.request('GET', `/group/${encodeURIComponent(name)}/delay?${q}`, undefined, timeoutMs + 2000);
    } catch (err) {
      // mihomo answers a batch whose members ALL failed with 504 and the
      // "get delay: all proxies timeout" message — a failed test, not a
      // controller fault, so it keeps the stable `timeout` code the single
      // node route uses. 408 is kept for builds that answer the request
      // timeout status instead.
      if (err instanceof MihomoControllerError && (err.status === 504 || err.status === 408)) {
        throw new MihomoControllerError('delay test timed out (no member answered)', err.status, 'timeout');
      }
      throw err;
    }
    const out: Record<string, number> = {};
    if (body && typeof body === 'object') {
      for (const [node, value] of Object.entries(body as Record<string, unknown>)) {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) out[node] = value;
      }
    }
    return out;
  }

  async providers(): Promise<MihomoProviderInfo[]> {
    const body = await this.request('GET', '/providers/proxies');
    const raw = body && typeof body === 'object' ? (body as { providers?: unknown }).providers : undefined;
    if (!raw || typeof raw !== 'object') return [];
    const out: MihomoProviderInfo[] = [];
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const rec = value as Record<string, unknown>;
      const proxies = Array.isArray(rec.proxies) ? rec.proxies.length : undefined;
      const updated = rec.updatedAt;
      // Go marshals `time.Time{}` — a provider that never fetched — as
      // 0001-01-01T00:00:00Z. That is "no timestamp", not an ancient one, so
      // drop it at the boundary instead of teaching every consumer the zero
      // value. Date.parse rejects junk, and the zero instant is negative.
      const updatedMs = typeof updated === 'string' ? Date.parse(updated) : NaN;
      out.push({
        name: typeof rec.name === 'string' ? rec.name : name,
        vehicleType: typeof rec.vehicleType === 'string' ? rec.vehicleType : undefined,
        updatedAt: Number.isFinite(updatedMs) && updatedMs > 0 ? (updated as string) : undefined,
        nodeCount: proxies,
      });
    }
    return out;
  }

  /**
   * Flat index of provider-backed proxies: name → { provider, type, delay }.
   *
   * WHY this exists: `/proxies` only returns the groups and the built-ins, NOT
   * the nodes a `proxy-provider` contributed — yet a group's `all` lists their
   * names. Resolving a member from `/proxies` alone therefore yields nothing,
   * which is what rendered an entire subscription as type "Unknown" with no
   * delay. `/providers/proxies` carries the full records (type + history), so it
   * is the second half of the same answer.
   */
  async providerIndex(): Promise<Record<string, { provider: string; type: string; delay: number | null }>> {
    const body = await this.request('GET', '/providers/proxies');
    const raw = body && typeof body === 'object' ? (body as { providers?: unknown }).providers : undefined;
    if (!raw || typeof raw !== 'object') return {};
    const index: Record<string, { provider: string; type: string; delay: number | null }> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const rec = value as Record<string, unknown>;
      const provider = typeof rec.name === 'string' && rec.name ? rec.name : key;
      const list = Array.isArray(rec.proxies) ? rec.proxies : [];
      for (const item of list) {
        if (typeof item === 'string') {
          index[item] = { provider, type: '', delay: null };
          continue;
        }
        if (!item || typeof item !== 'object') continue;
        const row = item as Record<string, unknown>;
        const name = typeof row.name === 'string' ? row.name : '';
        if (!name) continue;
        const history = Array.isArray(row.history) ? row.history : [];
        const last = history.length ? (history[history.length - 1] as { delay?: unknown }) : undefined;
        index[name] = {
          provider,
          type: typeof row.type === 'string' ? row.type : '',
          delay: last && typeof last.delay === 'number' && last.delay > 0 ? last.delay : null,
        };
      }
    }
    return index;
  }

  /**
   * The rule table the core actually loaded (`GET /rules`) — the effective
   * truth, not what any config file claims. A subscription's own `rules:` are
   * NOT part of it: providers only contribute proxies.
   */
  /** Live traffic totals and active connections (`GET /connections`). */
  async connections(): Promise<MihomoConnectionsSnapshot> {
    const body = await this.request('GET', '/connections');
    const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const count = (value: unknown): number =>
      typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
    const text = (value: unknown): string =>
      typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
    const list = Array.isArray(rec.connections) ? rec.connections : [];
    const connections: MihomoConnectionInfo[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const row = entry as Record<string, unknown>;
      const meta = row.metadata && typeof row.metadata === 'object'
        ? (row.metadata as Record<string, unknown>)
        : {};
      connections.push({
        id: text(row.id),
        host: text(meta.host) || text(meta.sniffHost),
        network: text(meta.network),
        type: text(meta.type),
        sourceIP: text(meta.sourceIP),
        sourcePort: text(meta.sourcePort),
        destinationIP: text(meta.destinationIP),
        destinationPort: text(meta.destinationPort),
        upload: count(row.upload),
        download: count(row.download),
        start: text(row.start),
        chains: Array.isArray(row.chains)
          ? row.chains.filter((item): item is string => typeof item === 'string')
          : [],
        rule: text(row.rule),
        rulePayload: text(row.rulePayload),
        processPath: text(meta.processPath),
      });
    }
    return {
      downloadTotal: count(rec.downloadTotal),
      uploadTotal: count(rec.uploadTotal),
      memory: typeof rec.memory === 'number' && Number.isFinite(rec.memory) && rec.memory > 0
        ? rec.memory
        : null,
      connections,
    };
  }

  async rules(): Promise<MihomoRuleRow[]> {
    const body = await this.request('GET', '/rules');
    const list = body && typeof body === 'object' ? (body as { rules?: unknown }).rules : undefined;
    if (!Array.isArray(list)) return [];
    const rows: MihomoRuleRow[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const row = entry as Record<string, unknown>;
      const type = typeof row.type === 'string' ? row.type : '';
      const proxy = typeof row.proxy === 'string' ? row.proxy : '';
      if (!type) continue;
      rows.push({ type, payload: typeof row.payload === 'string' ? row.payload : '', proxy });
    }
    return rows;
  }

  /** Ask mihomo to re-fetch one proxy-provider. */
  async refreshProvider(name: string): Promise<void> {
    await this.request('PUT', `/providers/proxies/${encodeURIComponent(name)}`);
  }

  /**
   * The live outbound mode (`/configs` → `mode`), or null when the controller
   * reports nothing usable. Distinct from the gateway's `proxy.mode`.
   */
  async routingMode(): Promise<'rule' | 'global' | 'direct' | null> {
    const body = await this.request('GET', '/configs');
    const mode = body && typeof body === 'object' ? (body as { mode?: unknown }).mode : undefined;
    if (mode === 'rule' || mode === 'global' || mode === 'direct') return mode;
    return null;
  }

  /** One lookup through the core's own DNS resolver (`GET /dns/query`). The
   *  query traverses the configured nameservers and the `viaProxy` chain, so it
   *  exercises the live DNS policy rather than the gateway's OS resolver. */
  async dnsQuery(name: string, type = 'A'): Promise<MihomoDnsQueryResult> {
    const q = new URLSearchParams({ name, type });
    const body = await this.request('GET', `/dns/query?${q}`);
    const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const rcode = typeof rec.Status === 'number' && Number.isFinite(rec.Status) ? rec.Status : 0;
    const list = Array.isArray(rec.Answer) ? rec.Answer : [];
    const answers: MihomoDnsAnswer[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const row = entry as Record<string, unknown>;
      const rawType = row.type;
      const typeName = typeof rawType === 'string'
        ? rawType
        : typeof rawType === 'number' && Number.isFinite(rawType)
          ? DNS_RR_TYPE_NAMES[rawType] ?? `TYPE${rawType}`
          : '';
      // mihomo slices the payload from `rr.String()`; trim the trailing newline
      // so the console prints the address alone.
      const data = typeof row.data === 'string' ? row.data.trim() : '';
      if (!typeName || !data) continue;
      answers.push({
        name: typeof row.name === 'string' ? row.name : name,
        type: typeName,
        ttl: typeof row.TTL === 'number' && Number.isFinite(row.TTL) ? row.TTL : 0,
        data,
      });
    }
    return { rcode, answers };
  }

  /** Hot-swap the outbound mode (PATCH /configs) — no restart, no config rewrite. */
  async setRoutingMode(mode: 'rule' | 'global' | 'direct'): Promise<void> {
    await this.request('PATCH', '/configs', { mode });
  }

  /** Runtime log level (PATCH /configs) — in-memory only, no config rewrite. */
  async setLogLevel(level: 'debug' | 'info' | 'warning' | 'error'): Promise<void> {
    await this.request('PATCH', '/configs', { 'log-level': level });
  }

  /**
   * Open the core's `/logs?level=<level>` streaming endpoint. Resolves `true`
   * once response headers arrive (stream attached) and reads newline-delimited
   * JSON entries in the background until `signal` aborts or the stream ends.
   * Resolves `false` when the endpoint is unavailable or non-2xx.
   *
   * When using the default `loopbackFetch` transport (which intentionally
   * buffers full HTTP/1.0 responses), opens a direct raw TCP stream to
   * `127.0.0.1:<port>` so env proxy variables are still bypassed and entries
   * arrive in real time. Uses `queueMicrotask` before destroying sockets to
   * avoid the Bun 1.3.14 callback segfault documented in `loopback-http.ts`.
   */
  async openLogStream(
    level: 'debug' | 'info' | 'warning' | 'error',
    signal: AbortSignal,
    onEntry: (entry: MihomoLogStreamEntry) => void,
  ): Promise<boolean> {
    if (this.fetchImpl === loopbackFetch) {
      return this.openRawLogStream(level, signal, onEntry);
    }
    const url = `http://127.0.0.1:${this.port}/logs?level=${encodeURIComponent(level)}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.secret}` },
        signal,
      });
    } catch {
      return false;
    }
    if (!res.ok || !res.body) {
      try {
        await res.body?.cancel();
      } catch {
        // best effort
      }
      return false;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      let buffer = '';
      try {
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl = buffer.indexOf('\n');
          while (nl >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            nl = buffer.indexOf('\n');
            if (!line) continue;
            this.emitLogLine(line, level, onEntry);
          }
        }
      } catch {
        // aborted or closed
      } finally {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    })();
    return true;
  }

  private emitLogLine(
    line: string,
    fallbackLevel: string,
    onEntry: (entry: MihomoLogStreamEntry) => void,
  ): void {
    try {
      const parsed = JSON.parse(line) as { type?: unknown; payload?: unknown };
      if (typeof parsed?.payload === 'string') {
        onEntry({
          type: typeof parsed.type === 'string' ? parsed.type : fallbackLevel,
          payload: parsed.payload,
        });
      }
    } catch {
      // ignore malformed log lines
    }
  }

  private openRawLogStream(
    level: 'debug' | 'info' | 'warning' | 'error',
    signal: AbortSignal,
    onEntry: (entry: MihomoLogStreamEntry) => void,
  ): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    const path = `/logs?level=${encodeURIComponent(level)}`;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let headersParsed = false;
      let isChunked = false;
      let headerBuf = Buffer.alloc(0);
      let chunkBuf = Buffer.alloc(0);
      let textBuf = '';
      const decoder = new TextDecoder();

      const socket = net.connect({ host: '127.0.0.1', port: this.port });

      const settle = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        queueMicrotask(() => {
          if (!ok) socket.destroy();
          resolve(ok);
        });
      };

      const onAbort = (): void => {
        signal.removeEventListener('abort', onAbort);
        queueMicrotask(() => {
          socket.destroy();
          if (!settled) {
            settled = true;
            resolve(false);
          }
        });
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const MAX_STREAM_BUFFER_BYTES = 1024 * 1024;
      const flushText = (bytes: Buffer): void => {
        textBuf += decoder.decode(bytes, { stream: true });
        if (textBuf.length > MAX_STREAM_BUFFER_BYTES) {
          textBuf = textBuf.slice(-MAX_STREAM_BUFFER_BYTES);
        }
        let nl = textBuf.indexOf('\n');
        while (nl >= 0) {
          const line = textBuf.slice(0, nl).trim();
          textBuf = textBuf.slice(nl + 1);
          nl = textBuf.indexOf('\n');
          if (!line) continue;
          this.emitLogLine(line, level, onEntry);
        }
      };

      const consumeBody = (bytes: Buffer): void => {
        if (bytes.length === 0) return;
        if (!isChunked) {
          flushText(bytes);
          return;
        }
        chunkBuf = Buffer.concat([chunkBuf, bytes]);
        if (chunkBuf.length > MAX_STREAM_BUFFER_BYTES) {
          chunkBuf = Buffer.alloc(0);
          socket.destroy();
          return;
        }
        while (chunkBuf.length > 0) {
          const crlf = chunkBuf.indexOf('\r\n');
          if (crlf < 0) break;
          const sizeToken = chunkBuf.subarray(0, crlf).toString('latin1').split(';')[0].trim();
          if (!/^[0-9a-f]+$/i.test(sizeToken)) {
            chunkBuf = Buffer.alloc(0);
            break;
          }
          const size = Number.parseInt(sizeToken, 16);
          if (!Number.isSafeInteger(size) || size < 0 || size > MAX_STREAM_BUFFER_BYTES) {
            chunkBuf = Buffer.alloc(0);
            break;
          }
          if (size === 0) {
            chunkBuf = Buffer.alloc(0);
            break;
          }
          const frameEnd = crlf + 2 + size + 2;
          if (chunkBuf.length < frameEnd) break;
          const payload = Buffer.from(chunkBuf.subarray(crlf + 2, crlf + 2 + size));
          chunkBuf = Buffer.from(chunkBuf.subarray(frameEnd));
          flushText(payload);
        }
      };

      socket.on('error', () => {
        signal.removeEventListener('abort', onAbort);
        settle(false);
      });

      socket.on('close', () => {
        signal.removeEventListener('abort', onAbort);
        settle(false);
      });

      socket.on('data', (chunk: Buffer) => {
        if (signal.aborted) return;
        if (!headersParsed) {
          headerBuf = Buffer.concat([headerBuf, chunk]);
          const cut = headerBuf.indexOf('\r\n\r\n');
          if (cut < 0) {
            if (headerBuf.length > 32 * 1024) {
              signal.removeEventListener('abort', onAbort);
              settle(false);
            }
            return;
          }
          const head = headerBuf.subarray(0, cut).toString('latin1');
          const rest = Buffer.from(headerBuf.subarray(cut + 4));
          headerBuf = Buffer.alloc(0);
          headersParsed = true;
          const lines = head.split('\r\n');
          const status = Number(lines[0]?.split(' ')[1]);
          if (!Number.isInteger(status) || status < 200 || status >= 300) {
            signal.removeEventListener('abort', onAbort);
            settle(false);
            return;
          }
          isChunked = lines.slice(1).some((line) => /^transfer-encoding:\s*chunked\b/i.test(line));
          settle(true);
          consumeBody(rest);
          return;
        }
        consumeBody(chunk);
      });

      const reqText =
        `GET ${path} HTTP/1.0\r\n` +
        `Host: 127.0.0.1:${this.port}\r\n` +
        `Authorization: Bearer ${this.secret}\r\n\r\n`;
      socket.write(reqText);
    });
  }

  /**
   * Whether the core actually has TUN capture enabled (`GET /configs` → `tun.enable`).
   * A core started without the privilege to create the TUN device keeps answering
   * `/version` while reporting `false` here, so activation must be verified, never
   * assumed from process health. Returns null when the field is absent.
   */
  async tunEnabled(): Promise<boolean | null> {
    const body = await this.request('GET', '/configs');
    const tun = body && typeof body === 'object' ? (body as { tun?: unknown }).tun : undefined;
    if (!tun || typeof tun !== 'object') return null;
    const enable = (tun as { enable?: unknown }).enable;
    return typeof enable === 'boolean' ? enable : null;
  }

  /** Hot-swap TUN capture (PATCH /configs). */
  async setTunEnabled(enable: boolean): Promise<void> {
    await this.request('PATCH', '/configs', { tun: { enable } });
  }

  /** Reload the on-disk config (PUT /configs). */
  async reloadConfig(configPath: string): Promise<void> {
    await this.request('PUT', '/configs?force=true', { path: configPath });
  }

  private async request(method: string, path: string, jsonBody?: unknown, timeoutMs = this.timeoutMs): Promise<unknown> {
    const url = `http://127.0.0.1:${this.port}${path}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.secret}`,
          ...(jsonBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: jsonBody !== undefined ? JSON.stringify(jsonBody) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'controller unreachable';
      throw new MihomoControllerError(`mihomo controller unreachable (${message})`, 0, 'unreachable');
    }
    const text = await res.text();
    if (res.status === 401 || res.status === 403) {
      throw new MihomoControllerError('mihomo controller rejected the secret', res.status, 'unauthorized');
    }
    if (!res.ok && res.status !== 204) {
      // The controller explains failures in a JSON `message`; dropping it
      // turns "why did the node test fail" into an opaque status code.
      let detail = '';
      try {
        const parsed = JSON.parse(text) as { message?: unknown };
        if (typeof parsed.message === 'string' && parsed.message.trim()) detail = `: ${parsed.message.trim()}`;
      } catch {
        /* non-JSON error body */
      }
      throw new MihomoControllerError(`mihomo controller returned ${res.status}${detail}`, res.status, 'controller-error');
    }
    if (!text || res.status === 204) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }
}
