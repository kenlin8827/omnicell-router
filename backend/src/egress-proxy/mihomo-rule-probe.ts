/**
 * Live outbound rule probe against the running mihomo core (ADR-0022).
 *
 * Mihomo's external controller exposes no dry-run rule matcher. To avoid drift
 * from `.mrs` rule-sets, GEOSITE/GEOIP databases, split DNS, and live routing
 * modes, this module opens an authenticated HTTP `CONNECT <host>:<port>` tunnel
 * through the core's loopback mixed port (sending zero remote HTTP payload) and
 * reads the core's authoritative verdict from two complementary sources keyed
 * on the exact local TCP source port:
 *   1. `GET /connections` (primary: structured rule, payload, chains, IP)
 *   2. `GET /logs?level=info` stream (secondary: captures REJECT / fast fails
 *      that disappear before `/connections` can observe them)
 */
import net from 'node:net';
import { mihomoAuthParts } from './mihomo-auth.js';
import type { MihomoClient, MihomoConnectionInfo, MihomoProxyNode, MihomoRuleRow } from './mihomo-client.js';
import { isGatewayTunRule, isGatewayRouteRule } from './mihomo-config.js';
import { acquireMihomoInfoLogLease } from './mihomo-dns-capture.js';

export interface ParsedRuleProbeTarget {
  input: string;
  host: string;
  port: number;
  protocol: 'http' | 'https';
  connectAuthority: string;
}

export type MihomoRuleProbeOutcome = 'connected' | 'rejected' | 'timeout' | 'unreachable';

export interface MihomoRuleProbeMatchedRule {
  index: number;
  operatorIndex: number | null;
  type: string;
  payload: string;
  proxy: string;
  system: boolean;
}

export interface MihomoRuleProbeResult {
  input: string;
  host: string;
  port: number;
  routingMode: 'rule' | 'global' | 'direct' | null;
  outcome: MihomoRuleProbeOutcome;
  reachable: boolean;
  ms?: number;
  error?: string;
  rule: string;
  rulePayload: string;
  chains: string[];
  destinationIP?: string;
  matchedRule: MihomoRuleProbeMatchedRule | null;
  verdictSource: 'connections' | 'logs' | 'none';
}

export interface ProbeMihomoRuleOptions {
  target: ParsedRuleProbeTarget;
  client: MihomoClient;
  mixedPort: number;
  secret?: string;
  timeoutMs: number;
  connectHost?: string;
}

const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const LOG_READY_WAIT_MS = 300;
const LOG_VERDICT_WAIT_MS = 900;
// The core answers `200 Connection established` before the connection shows up
// in `/connections` (measured ~150–300ms on mihomo v1.19.34 while the chain
// dials), and its `/logs` stream is buffered by a similar amount. The probe
// therefore keeps the tunnel open and polls `/connections` for a short window
// instead of sampling once at header time.
const CONNECTION_VERDICT_WAIT_MS = 800;
const CONNECTION_POLL_MS = 50;
const LOG_BUFFER_MAX = 128;

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isValidHost(host: string): boolean {
  if (!host) return false;
  if (net.isIP(host) !== 0) return true;
  return HOSTNAME_RE.test(host);
}

function buildTarget(
  input: string,
  host: string,
  port: number,
  protocol: 'http' | 'https',
): ParsedRuleProbeTarget | null {
  const cleanHost = host.replace(/^\[|\]$/g, '').trim();
  if (!isValidHost(cleanHost) || !isValidPort(port)) return null;
  const normalizedHost = net.isIP(cleanHost) !== 0 ? cleanHost : cleanHost.toLowerCase();
  const connectAuthority = net.isIP(normalizedHost) === 6
    ? `[${normalizedHost}]:${port}`
    : `${normalizedHost}:${port}`;
  return {
    input,
    host: normalizedHost,
    port,
    protocol,
    connectAuthority,
  };
}

/**
 * Parse operator input (URL, scheme-less URL with path, bare domain,
 * `host:port`, IPv4, or IPv6 / `[IPv6]:port`) into a validated CONNECT target.
 */
export function parseRuleProbeTarget(raw: unknown): ParsedRuleProbeTarget | null {
  if (typeof raw !== 'string') return null;
  const input = raw.trim();
  if (!input || /[\s\u0000-\u001f\u007f]/.test(input)) return null;

  // Reject userinfo anywhere before path/query/hash.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    let parsed: URL;
    try {
      parsed = new URL(input);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const protocol = parsed.protocol === 'http:' ? 'http' : 'https';
    const port = parsed.port ? Number(parsed.port) : (protocol === 'http' ? 80 : 443);
    return buildTarget(input, parsed.hostname, port, protocol);
  }

  // Scheme-less input carrying path, query, or hash (e.g. `api.openai.com/v1/models`).
  if (/[/?#]/.test(input)) {
    let parsed: URL;
    try {
      parsed = new URL(`https://${input}`);
    } catch {
      return null;
    }
    if (parsed.username || parsed.password) return null;
    const port = parsed.port ? Number(parsed.port) : 443;
    return buildTarget(input, parsed.hostname, port, 'https');
  }

  // Reject userinfo on bare host[:port] forms as well.
  if (input.includes('@')) return null;

  // Bracketed IPv6: `[addr]` or `[addr]:port`.
  if (input.startsWith('[')) {
    const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(input);
    if (!match) return null;
    const addr = match[1];
    if (net.isIP(addr) !== 6) return null;
    const port = match[2] ? Number(match[2]) : 443;
    return buildTarget(input, addr, port, 'https');
  }

  // Bare IPv4 or bare IPv6 address.
  if (net.isIP(input) !== 0) {
    return buildTarget(input, input, 443, 'https');
  }

  // `host:port` (single colon followed by digits).
  const firstColon = input.indexOf(':');
  if (firstColon >= 0) {
    const lastColon = input.lastIndexOf(':');
    if (firstColon !== lastColon) return null;
    const host = input.slice(0, firstColon);
    const portRaw = input.slice(firstColon + 1);
    if (!/^\d+$/.test(portRaw)) return null;
    const port = Number(portRaw);
    return buildTarget(input, host, port, port === 80 ? 'http' : 'https');
  }

  // Bare hostname (default HTTPS port 443).
  return buildTarget(input, input, 443, 'https');
}

/**
 * Parse mihomo's nested `using` syntax from info logs:
 *   `DIRECT` -> `['DIRECT']`
 *   `PROXY[HK-01]` -> `['PROXY', 'HK-01']`
 *   `AI[Asia[HK-01]]` -> `['AI', 'Asia', 'HK-01']`
 * Peels only balanced outer `group[inner]` pairs so node names containing
 * brackets or spaces stay intact.
 */
export function parseMihomoUsingChain(using: string): string[] {
  const result: string[] = [];
  let current = using.trim();
  while (current) {
    const open = current.indexOf('[');
    if (open > 0 && current.endsWith(']')) {
      let depth = 0;
      let balancedOuter = true;
      for (let i = open; i < current.length; i += 1) {
        if (current[i] === '[') depth += 1;
        else if (current[i] === ']') {
          depth -= 1;
          if (depth === 0 && i < current.length - 1) {
            balancedOuter = false;
            break;
          }
        }
      }
      if (balancedOuter && depth === 0) {
        const rawHead = current.slice(0, open);
        const head = rawHead.trim();
        const inner = current.slice(open + 1, -1).trim();
        // mihomo writes nested chains as `Group[Member]` with no space before `[`.
        // Preserving trailing whitespace avoids splitting node names like `Japan [01]`.
        if (head && inner && !/\s$/.test(rawHead)) {
          result.push(head);
          current = inner;
          continue;
        }
      }
    }
    result.push(current);
    break;
  }
  return result;
}

/**
 * Parse a mihomo info log line matching the probe socket's local source port.
 * Examples:
 *   `[TCP] 127.0.0.1:54321 --> api.openai.com:443 match DomainSuffix(openai.com) using PROXY[HK-01]`
 *   `[TCP] 127.0.0.1:54321 --> example.com:443 match Match using DIRECT`
 *   `[TCP] 127.0.0.1:54321 --> example.com:443 doesn't match any rule using DIRECT`
 */
export function parseMihomoMatchLogLine(
  payload: string,
  expectedSourcePort: number,
): { rule: string; rulePayload: string; chains: string[] } | null {
  if (!payload || !Number.isInteger(expectedSourcePort) || expectedSourcePort <= 0) return null;
  const arrowIndex = payload.indexOf('-->');
  if (arrowIndex < 0) return null;
  const prefix = payload.slice(0, arrowIndex);
  const srcMatch = new RegExp(`(?:127\\.0\\.0\\.1|\\[::1\\]|::1):${expectedSourcePort}\\b`);
  if (!srcMatch.test(prefix)) return null;

  const afterArrow = payload.slice(arrowIndex + 3);
  const noMatchClause = /doesn't match any rule\s+using\s+(.+)$/i.exec(afterArrow);
  if (noMatchClause) {
    const rawUsing = noMatchClause[1].trim();
    if (!rawUsing) return null;
    return {
      rule: 'Match',
      rulePayload: '',
      chains: parseMihomoUsingChain(rawUsing),
    };
  }

  const matchClause = /\bmatch\s+(.+?)\s+using\s+(.+)$/i.exec(afterArrow);
  if (matchClause) {
    const rawRule = matchClause[1].trim();
    const rawUsing = matchClause[2].trim();
    if (!rawUsing) return null;
    const parenOpen = rawRule.indexOf('(');
    let rule = rawRule;
    let rulePayload = '';
    if (parenOpen > 0 && rawRule.endsWith(')')) {
      rule = rawRule.slice(0, parenOpen).trim();
      rulePayload = rawRule.slice(parenOpen + 1, -1).trim();
    }
    if (!rule) return null;
    return {
      rule,
      rulePayload,
      chains: parseMihomoUsingChain(rawUsing),
    };
  }

  return null;
}

function isGroupNode(node: MihomoProxyNode | undefined): boolean {
  return Boolean(node && Array.isArray(node.all) && node.all.length > 0);
}

/**
 * Normalize outbound chains to `[outermostRuleTarget, ..., leafNode]`.
 * Real mihomo `/connections` emits leaf-first (`[leaf, ..., group]`), whereas
 * `/logs` `using` emits group-first (`group[leaf]`).
 */
export function normalizeChainsOrder(
  chains: string[],
  proxies?: Record<string, MihomoProxyNode>,
  ruleProxy?: string,
  source?: 'connections' | 'logs',
): string[] {
  if (chains.length <= 1) return [...chains];
  const first = chains[0];
  const last = chains[chains.length - 1];
  const ruleKey = ruleProxy?.trim().toLowerCase();
  const firstIsGroup = isGroupNode(proxies?.[first]) || (Boolean(ruleKey) && first.toLowerCase() === ruleKey);
  const lastIsGroup = isGroupNode(proxies?.[last]) || (Boolean(ruleKey) && last.toLowerCase() === ruleKey);
  if (!firstIsGroup && lastIsGroup) {
    return [...chains].reverse();
  }
  // Neither metadata source resolved an end: fall back to the documented order
  // of the source (`/connections` is leaf-first, `/logs` is group-first).
  if (!firstIsGroup && !lastIsGroup && source === 'connections') {
    return [...chains].reverse();
  }
  return [...chains];
}

export function normalizeRuleTypeKey(type: string): string {
  return type.replace(/[^a-z0-9]/gi, '').toLowerCase();
}

/**
 * Find the matching row in mihomo's live rule table (`GET /rules`).
 * Computes both the 1-based live index and the 1-based operator index
 * (excluding gateway-injected TUN rules).
 */
export function findMatchedLiveRule(
  liveRules: Array<MihomoRuleRow & { system: boolean }>,
  rule: string,
  rulePayload: string,
  topTarget?: string,
): MihomoRuleProbeMatchedRule | null {
  if (!rule) return null;
  const targetType = normalizeRuleTypeKey(rule);
  const targetPayload = rulePayload.trim().toLowerCase();
  const targetProxy = topTarget?.trim().toLowerCase();

  let operatorCounter = 0;
  let fallback: MihomoRuleProbeMatchedRule | null = null;

  for (let i = 0; i < liveRules.length; i += 1) {
    const row = liveRules[i];
    const operatorIndex = row.system ? null : ++operatorCounter;
    if (normalizeRuleTypeKey(row.type) !== targetType) continue;
    if (row.payload.trim().toLowerCase() !== targetPayload) continue;
    const candidate: MihomoRuleProbeMatchedRule = {
      index: i + 1,
      operatorIndex,
      type: row.type,
      payload: row.payload,
      proxy: row.proxy,
      system: row.system,
    };
    if (!targetProxy || row.proxy.trim().toLowerCase() === targetProxy) {
      return candidate;
    }
    if (!fallback) fallback = candidate;
  }

  return fallback;
}

function isRejectTarget(name: string | undefined): boolean {
  if (!name) return false;
  const upper = name.trim().toUpperCase();
  return upper === 'REJECT' || upper === 'REJECT-DROP';
}

function isLoopbackSourceIP(ip: string): boolean {
  return !ip || ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function findConnectionBySourcePort(
  connections: MihomoConnectionInfo[],
  localPort: number,
): MihomoConnectionInfo | null {
  const portText = String(localPort);
  for (const conn of connections) {
    if (String(conn.sourcePort) === portText && isLoopbackSourceIP(conn.sourceIP)) {
      return conn;
    }
  }
  return null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Probe the running mihomo core for how it routes `target` and whether the
 * target is reachable through the resolved rule.
 */
export async function probeMihomoRule(opts: ProbeMihomoRuleOptions): Promise<MihomoRuleProbeResult> {
  const { target, client, mixedPort, secret, timeoutMs } = opts;
  const connectHost = opts.connectHost ?? '127.0.0.1';
  const trimmedSecret = (secret || '').trim();
  const proxyAuthHeader = trimmedSecret
    ? (() => {
      const { username, password } = mihomoAuthParts(trimmedSecret);
      const token = Buffer.from(`${username}:${password}`).toString('base64');
      return `Proxy-Authorization: Basic ${token}\r\n`;
    })()
    : '';

  const releaseLease = await acquireMihomoInfoLogLease(client);
  const logAbort = new AbortController();
  const logBuffer: string[] = [];
  let localPort: number | undefined;
  let logVerdict: { rule: string; rulePayload: string; chains: string[] } | null = null;
  let resolveLogVerdict: (() => void) | null = null;

  const inspectLogPayload = (payload: string): void => {
    if (logVerdict) return;
    if (localPort === undefined) {
      if (logBuffer.length >= LOG_BUFFER_MAX) logBuffer.shift();
      logBuffer.push(payload);
      return;
    }
    const parsed = parseMihomoMatchLogLine(payload, localPort);
    if (parsed) {
      logVerdict = parsed;
      resolveLogVerdict?.();
    }
  };

  let connVerdict: MihomoConnectionInfo | null = null;
  let liveRules: Array<MihomoRuleRow & { system: boolean }> = [];
  let routingMode: 'rule' | 'global' | 'direct' | null = null;
  let proxies: Record<string, MihomoProxyNode> | undefined;
  let socket: net.Socket | undefined;
  let overallTimer: ReturnType<typeof setTimeout> | undefined;
  let proxyStatus: number | undefined;
  let socketErrCode: string | undefined;
  let timedOut = false;
  let connectedAt: number | undefined;

  try {
    const logOpenPromise = client.openLogStream('info', logAbort.signal, (entry) => {
      inspectLogPayload(entry.payload);
    });
    const metadataPromise = Promise.all([
      client.rules().then((rows) => rows.map((row) => ({ ...row, system: isGatewayTunRule(row) || isGatewayRouteRule(row) }))).catch(() => []),
      client.routingMode().catch(() => null),
      client.proxies().then((snap) => snap.proxies).catch(() => undefined),
    ]);

    await Promise.race([logOpenPromise, delay(LOG_READY_WAIT_MS)]);
    [liveRules, routingMode, proxies] = await metadataPromise;

    const started = performance.now();

    const captureConnections = async (): Promise<void> => {
      if (localPort === undefined || connVerdict) return;
      try {
        const snap = await client.connections();
        const found = findConnectionBySourcePort(snap.connections, localPort);
        if (found) connVerdict = found;
      } catch {
        // best effort
      }
    };

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (overallTimer) {
          clearTimeout(overallTimer);
          overallTimer = undefined;
        }
        resolve();
      };

      overallTimer = setTimeout(() => {
        timedOut = true;
        void captureConnections().finally(() => {
          socket?.destroy();
          done();
        });
      }, timeoutMs);
      overallTimer.unref?.();

      socket = net.connect({ host: connectHost, port: mixedPort });

      socket.on('error', (err) => {
        socketErrCode = (err as NodeJS.ErrnoException).code || 'error';
        done();
      });

      socket.on('close', () => {
        done();
      });

      socket.once('connect', () => {
        if (typeof socket?.localPort === 'number' && socket.localPort > 0) {
          localPort = socket.localPort;
          for (const buffered of logBuffer) {
            if (logVerdict) break;
            const parsed = parseMihomoMatchLogLine(buffered, localPort);
            if (parsed) {
              logVerdict = parsed;
              resolveLogVerdict?.();
            }
          }
          logBuffer.length = 0;
        }
        const request =
          `CONNECT ${target.connectAuthority} HTTP/1.1\r\n` +
          `Host: ${target.connectAuthority}\r\n` +
          proxyAuthHeader +
          `Proxy-Connection: keep-alive\r\n\r\n`;
        socket!.write(request);
      });

      let headerBuf = Buffer.alloc(0);
      const onData = (chunk: Buffer): void => {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const end = headerBuf.indexOf('\r\n\r\n');
        if (end < 0) {
          if (headerBuf.length > 32 * 1024) {
            socket!.off('data', onData);
            socket?.destroy();
            done();
          }
          return;
        }
        socket!.off('data', onData);
        const statusLine = headerBuf.subarray(0, end).toString('latin1');
        const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/.exec(statusLine);
        if (statusMatch) proxyStatus = Number(statusMatch[1]);
        if (proxyStatus === 200) connectedAt = Math.round(performance.now() - started);
        // Keep the CONNECT tunnel open and poll `/connections` until the core
        // registers this socket (it answers 200 before the connection entry
        // exists, so a single sample at header time frequently misses it).
        const poll = async (): Promise<void> => {
          const budget = Math.min(CONNECTION_VERDICT_WAIT_MS, Math.max(0, timeoutMs - (performance.now() - started)));
          const deadline = performance.now() + budget;
          while (!settled && !connVerdict && performance.now() < deadline) {
            await captureConnections();
            if (connVerdict) break;
            await delay(CONNECTION_POLL_MS);
          }
          socket?.destroy();
          done();
        };
        void poll();
      };
      socket.on('data', onData);
    });

    if (!connVerdict && !logVerdict) {
      await new Promise<void>((resolve) => {
        let finished = false;
        const finish = (): void => {
          if (finished) return;
          finished = true;
          resolveLogVerdict = null;
          clearTimeout(waitTimer);
          resolve();
        };
        resolveLogVerdict = finish;
        const waitTimer = setTimeout(finish, LOG_VERDICT_WAIT_MS);
        waitTimer.unref?.();
      });
    }
  } finally {
    if (overallTimer) clearTimeout(overallTimer);
    socket?.destroy();
    logAbort.abort();
    await releaseLease();
  }

  const matchedConn = connVerdict as MihomoConnectionInfo | null;
  const matchedLog = logVerdict as { rule: string; rulePayload: string; chains: string[] } | null;

  const verdictSource: 'connections' | 'logs' | 'none' = matchedConn
    ? 'connections'
    : matchedLog
      ? 'logs'
      : 'none';
  const rawRule = matchedConn?.rule || matchedLog?.rule || '';
  const rawPayload = matchedConn ? matchedConn.rulePayload : (matchedLog?.rulePayload ?? '');
  const rawChains = (matchedConn?.chains.length ? matchedConn.chains : matchedLog?.chains) ?? [];
  const destinationIP = matchedConn?.destinationIP || undefined;

  const matchedRuleHint = routingMode !== 'global' && routingMode !== 'direct'
    ? findMatchedLiveRule(liveRules, rawRule, rawPayload)
    : null;
  const chains = normalizeChainsOrder(rawChains, proxies, matchedRuleHint?.proxy, matchedConn ? 'connections' : 'logs');
  const topTarget = chains[0];

  const matchedRule = routingMode !== 'global' && routingMode !== 'direct'
    ? findMatchedLiveRule(liveRules, rawRule, rawPayload, topTarget)
    : null;

  let outcome: MihomoRuleProbeOutcome;
  let reachable = false;
  let ms: number | undefined;
  let error: string | undefined;

  if (isRejectTarget(topTarget) || isRejectTarget(matchedRule?.proxy)) {
    outcome = 'rejected';
    reachable = false;
  } else if (proxyStatus === 200) {
    outcome = 'connected';
    reachable = true;
    ms = connectedAt;
  } else if (timedOut) {
    outcome = 'timeout';
    reachable = false;
    error = 'timeout';
  } else {
    outcome = 'unreachable';
    reachable = false;
    error = proxyStatus ? `proxy-${proxyStatus}` : (socketErrCode || 'error');
  }

  return {
    input: target.input,
    host: target.host,
    port: target.port,
    routingMode,
    outcome,
    reachable,
    ...(ms !== undefined ? { ms } : {}),
    ...(error !== undefined ? { error } : {}),
    rule: rawRule,
    rulePayload: rawPayload,
    chains,
    ...(destinationIP ? { destinationIP } : {}),
    matchedRule,
    verdictSource,
  };
}
