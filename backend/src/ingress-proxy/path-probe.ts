import net from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { loadConfig } from '../config/index.js';
import { getRuntimeConfigRef } from '../config/runtime.js';
import {
  DEFAULT_INGRESS_FORWARD_TCP,
  DEFAULT_INGRESS_FORWARD_UDP,
  DEFAULT_INGRESS_PROXY_INTERCEPT,
  DEFAULT_MIHOMO_MIXED_PORT,
} from '../config/defaults.js';
import type {
  IngressForwardConfig,
  IngressProxyRule,
  ProxyConfig,
} from '../config/types.js';
import {
  getGlobalProxyStatus,
  osProxyBypasses,
  type GlobalProxyMode,
  type GlobalProxyState,
  type GlobalProxyStatus,
} from './global-proxy.js';
import { getIngressProxyStatus } from './status.js';
import {
  isLoopbackHost,
  normalizeRules,
  osBypassHosts,
  resolveHost,
  type RuleDecision,
} from './rules.js';
import {
  resolveConnectEgressFrom,
  resolveDialEgressFrom,
  type DialEgress,
} from './egress.js';
import { liveIngressListenPorts } from './ports.js';
import {
  claimEgressFor,
  claimIngressFor,
  listGatewayHosts,
  WILDCARD_HOST_CLAIM,
} from '../plugins/gateways.js';
import { MihomoClient, MihomoControllerError } from '../egress-proxy/mihomo-client.js';
import { getMihomoStatus } from '../egress-proxy/mihomo-sidecar.js';
import { sanitizeMihomoDnsNameservers } from '../egress-proxy/mihomo-dns.js';
import { mihomoMixedProxyEndpoint } from '../egress-proxy/mihomo-auth.js';
import { isFakeIp, resolveRealTargetIps } from '../egress-proxy/real-target-dns.js';
import { directFetch, fetchViaProxy, type MatchedHostEgressRule } from '../utils/proxy.js';

/**
 * "What does OCR actually do with this URL right now?"
 *
 * Read-only explanation for the Global Proxy page dialog. Every verdict comes
 * from the SAME resolvers the proxy transports call (`resolveHost`,
 * `resolveDialEgressFrom` / `resolveConnectEgressFrom`), and the timeline only
 * advances through stages the request would really reach: an uncaptured URL
 * stops at capture, and a DNS failure stops before the ingress rule.
 */

export interface ParsedProbeUrl {
  url: string;
  scheme: 'http' | 'https';
  host: string;
  port: number;
}

export type PathProbeCaptureReason =
  | 'loopback'
  | 'tun'
  | 'system-proxy'
  | 'system-proxy-bypass'
  | 'inactive'
  | 'stale'
  | 'external'
  | 'unsupported';

export type PathProbeEntry = 'http-ingress' | 'socks-inlet';

export interface PathProbeCapture {
  mode: GlobalProxyMode;
  state: GlobalProxyState;
  /** Would machine-level capture bring this URL into OCR at all? */
  applies: boolean;
  reason: PathProbeCaptureReason;
  /** Which OCR inlet would receive the connection if it is captured. */
  entry: PathProbeEntry;
  ingress: { port: number; socksPort: number; enabled: boolean; running: boolean };
  forward: { tcp: Required<IngressForwardConfig>['tcp']; udp: Required<IngressForwardConfig>['udp'] };
}

/** Real DNS data: TUN core answers, or a local resolver lookup under the system proxy. */
export type PathProbeDns =
  | {
      state: 'core';
      rcode: number;
      answers: Array<{ name: string; type: string; ttl: number; data: string }>;
    }
  | { state: 'local'; addresses: string[] }
  | { state: 'core-error'; code: 'not-running' | 'dns-timeout' | 'dns-disabled' | 'dns-failed' };

export type PathProbeEgress =
  | { via: 'proxy'; proxy: string; proxyMode: 'mihomo' | 'url'; hostRule?: MatchedHostEgressRule }
  | { via: 'direct'; tunBypass: boolean; hostRule?: MatchedHostEgressRule }
  | {
      via: 'blocked';
      reason: 'rejected' | 'no-endpoint' | 'tun-direct-unavailable' | 'tun-upstream-unavailable';
    };

export interface ProxyPathProbeResult {
  status: 'ok';
  url: string;
  scheme: 'http' | 'https';
  host: string;
  port: number;
  /** Real target host addresses: core DNS answers, IP literal, or a best-effort local lookup; fake-ip addresses are never reported here. */
  targetIps: string[];
  capture: PathProbeCapture;
  /**
   * Null when no DNS lookup happened — stopped before DNS or an IP literal.
   */
  dns: PathProbeDns | null;
  /** Null when an earlier stage stops the request. */
  ingress: RuleDecision | null;
  /** Null when an earlier stage stops the request. */
  egress: PathProbeEgress | null;
}

export function parseProbeUrl(raw: string): ParsedProbeUrl | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host) return undefined;
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return {
    url: parsed.toString(),
    scheme: parsed.protocol === 'https:' ? 'https' : 'http',
    host,
    port,
  };
}

export function classifyPathCapture(
  host: string,
  port: number,
  gp: Pick<GlobalProxyStatus, 'mode' | 'state'>,
  bypassList: string[],
): { applies: boolean; reason: PathProbeCaptureReason; entry: PathProbeEntry } {
  const loopback = isLoopbackHost(host);
  const tunActive = gp.mode === 'tun' && gp.state === 'on';
  // TUN sends HTTP/HTTPS ports to the HTTP ingress; every other TCP port is
  // raw TCP and enters through the SOCKS5 inlet (forward.tcp decides its exit).
  const entry: PathProbeEntry = tunActive && port !== 80 && port !== 443 ? 'socks-inlet' : 'http-ingress';
  if (loopback) return { applies: false, reason: 'loopback', entry };
  if (gp.mode === 'tun') {
    if (tunActive) return { applies: true, reason: 'tun', entry };
    return { applies: false, reason: gp.state === 'stale' ? 'stale' : 'inactive', entry };
  }
  if (gp.state === 'on') {
    const bypass = ['localhost', '127.0.0.1', '<local>', ...bypassList];
    if (osProxyBypasses(host, bypass)) return { applies: false, reason: 'system-proxy-bypass', entry };
    return { applies: true, reason: 'system-proxy', entry };
  }
  switch (gp.state) {
    case 'stale':
      return { applies: false, reason: 'stale', entry };
    case 'external':
      return { applies: false, reason: 'external', entry };
    case 'unsupported':
      return { applies: false, reason: 'unsupported', entry };
    default:
      return { applies: false, reason: 'inactive', entry };
  }
}

function sanitizeProxyAddress(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return 'proxy';
  }
}

function buildEgress(
  host: string,
  decision: RuleDecision,
  rules: IngressProxyRule[],
  entry: PathProbeEntry,
  forwardTcp: Required<IngressForwardConfig>['tcp'],
  proxyMode: ProxyConfig['mode'],
): PathProbeEgress {
  if (decision.action === 'reject') return { via: 'blocked', reason: 'rejected' };
  const dial: DialEgress = entry === 'socks-inlet'
    ? resolveConnectEgressFrom(host, decision, rules, forwardTcp)
    : resolveDialEgressFrom(host, decision, rules);
  if (dial.via === 'proxy') {
    return {
      via: 'proxy',
      proxy: sanitizeProxyAddress(dial.url),
      proxyMode: proxyMode === 'mihomo' ? 'mihomo' : 'url',
      ...(dial.hostRule ? { hostRule: dial.hostRule } : {}),
    };
  }
  if (dial.via === 'direct') {
    return {
      via: 'direct',
      tunBypass: Boolean(dial.bypassUrl),
      ...(dial.hostRule ? { hostRule: dial.hostRule } : {}),
    };
  }
  return { via: 'blocked', reason: dial.reason };
}

async function queryCoreDns(host: string): Promise<PathProbeDns> {
  const proxy = loadConfig().proxy ?? {};
  const secret = (proxy.mihomo?.controllerSecret || '').trim();
  const controllerPort = proxy.mihomo?.controllerPort;
  if (!secret || !controllerPort) return { state: 'core-error', code: 'not-running' };
  const client = new MihomoClient({ port: controllerPort, secret });
  if (!(await getMihomoStatus()).running) return { state: 'core-error', code: 'not-running' };
  try {
    const a = await client.dnsQuery(host, 'A');
    if (a.answers.length > 0 || a.rcode !== 0) return { state: 'core', rcode: a.rcode, answers: a.answers };
    const aaaa = await client.dnsQuery(host, 'AAAA');
    return { state: 'core', rcode: aaaa.rcode, answers: aaaa.answers };
  } catch (err) {
    if (err instanceof MihomoControllerError && err.status === 500) {
      if (/context deadline exceeded|i\/o timeout/i.test(err.message)) {
        return { state: 'core-error', code: 'dns-timeout' };
      }
      if (/DNS section is disabled/i.test(err.message)) {
        return { state: 'core-error', code: 'dns-disabled' };
      }
    }
    return { state: 'core-error', code: 'dns-failed' };
  }
}

async function resolveProbeDns(
  host: string,
  tunActive: boolean,
  override?: PathProbeDns,
): Promise<PathProbeDns | null> {
  if (override) return override;
  if (net.isIP(host) !== 0 || isLoopbackHost(host)) return null;
  return tunActive ? queryCoreDns(host) : { state: 'local', addresses: [] };
}

const LOOKUP_TIMEOUT_MS = 1500;

async function lookupTargetIps(host: string): Promise<string[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      dnsLookup(host, { all: true, verbatim: true }).then((list) => list.map((a) => a.address)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('dns-timeout')), LOOKUP_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    return [...new Set(addresses)];
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function realTargetAddresses(addresses: string[]): string[] {
  return [...new Set(addresses.filter((address) => net.isIP(address) !== 0 && !isFakeIp(address)))];
}

/** The core's `/dns/query` answers from its raw resolver (no fake-ip layer), so
 *  its A/AAAA records are the real destinations. Prefer it when our own core
 *  is running; otherwise resolve through the configured upstream servers. */
async function queryCoreTargetIps(host: string, proxyCfg: ProxyConfig): Promise<string[]> {
  if (proxyCfg.mode !== 'mihomo') return [];
  const secret = (proxyCfg.mihomo?.controllerSecret || '').trim();
  const controllerPort = proxyCfg.mihomo?.controllerPort;
  if (!secret || !controllerPort) return [];
  if (!(await getMihomoStatus()).running) return [];
  const client = new MihomoClient({ port: controllerPort, secret });
  const queryType = async (type: 'A' | 'AAAA'): Promise<string[]> => {
    try {
      const res = await client.dnsQuery(host, type);
      if (res.rcode !== 0) return [];
      return realTargetAddresses(
        res.answers.filter((answer) => answer.type === type).map((answer) => answer.data),
      );
    } catch {
      return [];
    }
  };
  const v4 = await queryType('A');
  return v4.length > 0 ? v4 : queryType('AAAA');
}

async function resolveBypassTargetIps(host: string, proxyCfg: ProxyConfig): Promise<string[]> {
  const dns = proxyCfg.mihomo?.dns;
  const viaProxy = dns?.viaProxy !== false;
  let fetchImpl: typeof fetch = directFetch;
  if (viaProxy && proxyCfg.mode === 'mihomo') {
    const mixedPort = proxyCfg.mihomo?.mixedPort ?? DEFAULT_MIHOMO_MIXED_PORT;
    const proxyUrl = mihomoMixedProxyEndpoint(mixedPort, proxyCfg.mihomo?.controllerSecret).url;
    fetchImpl = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      try {
        const res = await fetchViaProxy(url, init ?? {}, proxyUrl);
        if (res.ok) return res;
      } catch {
        /* fall through to a direct DoH dial when the mixed port is unavailable */
      }
      return directFetch(input, init);
    };
  }
  return resolveRealTargetIps(host, {
    nameservers: sanitizeMihomoDnsNameservers(dns?.nameservers),
    fetchImpl,
  });
}

async function resolveTargetIps(
  host: string,
  dns: PathProbeDns | null,
  overrides: PathProbeOverrides,
  proxyCfg: ProxyConfig,
): Promise<string[]> {
  if (overrides.targetIps) return overrides.targetIps;
  if (net.isIP(host) !== 0) return [host];
  if (dns !== null && dns.state === 'core-error') return [];
  let candidates: string[] = [];
  if (dns !== null) {
    if (dns.state === 'core') {
      if (dns.answers.length === 0) return [];
      candidates = dns.answers
        .filter((answer) => answer.type === 'A' || answer.type === 'AAAA')
        .map((answer) => answer.data);
    } else if (dns.state === 'local') {
      candidates = dns.addresses;
    }
  } else {
    candidates = await lookupTargetIps(host);
  }
  const real = realTargetAddresses(candidates);
  if (real.length > 0) return real;
  const hadFake = candidates.some((address) => isFakeIp(address));
  const needsBypass = hadFake || candidates.length === 0;
  if (!needsBypass) return [];
  const core = overrides.targetCoreResolver
    ? await overrides.targetCoreResolver(host)
    : await queryCoreTargetIps(host, proxyCfg);
  const realCore = realTargetAddresses(core);
  if (realCore.length > 0) return realCore;
  const bypass = overrides.targetBypassResolver
    ? await overrides.targetBypassResolver(host)
    : await resolveBypassTargetIps(host, proxyCfg);
  return realTargetAddresses(bypass);
}

export interface PathProbeOverrides {
  /** Precomputed Global Proxy status — lets tests pin every capture branch. */
  gp?: GlobalProxyStatus;
  /** Skip the live proxy-core DNS lookup. */
  dns?: PathProbeDns;
  /** Precomputed target addresses — skips live resolution. */
  targetIps?: string[];
  /** Test seam — replaces the core `/dns/query` target resolver. */
  targetCoreResolver?: (host: string) => Promise<string[]>;
  /** Test seam — replaces the bypass-fake-ip upstream resolver. */
  targetBypassResolver?: (host: string) => Promise<string[]>;
}

export type PathProbeOutcome =
  | { status: 'ok'; result: ProxyPathProbeResult }
  | { status: 'error'; code: 'invalid-url' };

export async function probeProxyPath(rawUrl: string, overrides: PathProbeOverrides = {}): Promise<PathProbeOutcome> {
  const parsed = parseProbeUrl(rawUrl);
  if (!parsed) return { status: 'error', code: 'invalid-url' };
  const live = getRuntimeConfigRef();
  const fp = live?.ingressProxy;
  const { port, socksPort } = liveIngressListenPorts(fp);
  const bypassList = osBypassHosts(fp?.rules);
  const gp = overrides.gp ?? (await getGlobalProxyStatus(port, bypassList));
  const ingressStatus = getIngressProxyStatus();
  const rules = normalizeRules(fp?.rules);
  const intercept = fp?.intercept ?? DEFAULT_INGRESS_PROXY_INTERCEPT;
  const forward = {
    tcp: fp?.forward?.tcp ?? DEFAULT_INGRESS_FORWARD_TCP,
    udp: fp?.forward?.udp ?? DEFAULT_INGRESS_FORWARD_UDP,
  };
  const claimed = new Set([...listGatewayHosts()].filter((h) => h !== WILDCARD_HOST_CLAIM));
  const classified = classifyPathCapture(parsed.host, parsed.port, gp, bypassList);
  const ingressEnabled = Boolean(fp?.enabled);
  const ingressRunning = ingressStatus.running;
  const captured = classified.applies && ingressEnabled && ingressRunning;
  let dns: PathProbeDns | null = null;
  let decision: RuleDecision | null = null;
  let egress: PathProbeEgress | null = null;
  if (captured) {
    const tunActive = gp.mode === 'tun' && gp.state === 'on';
    if (!tunActive && net.isIP(parsed.host) === 0 && !isLoopbackHost(parsed.host)) {
      const localIps = overrides.targetIps ?? await lookupTargetIps(parsed.host);
      dns = overrides.dns ?? { state: 'local', addresses: localIps };
    } else {
      dns = await resolveProbeDns(parsed.host, tunActive, overrides.dns);
    }
    const dnsFailed = dns !== null
      && (dns.state === 'core-error' || (dns.state === 'core' && (dns.rcode !== 0 || dns.answers.length === 0)));
    if (!dnsFailed) {
      decision = resolveHost(parsed.host, rules, {
        claimed,
        claimEgress: claimEgressFor,
        claimIngress: claimIngressFor,
        intercept,
      });
      const proxyCfg = live?.proxy ?? loadConfig().proxy ?? {};
      egress = buildEgress(parsed.host, decision, rules, classified.entry, forward.tcp, proxyCfg.mode);
    }
  }
  const proxyCfg = live?.proxy ?? loadConfig().proxy ?? {};
  const targetIps = await resolveTargetIps(parsed.host, dns, overrides, proxyCfg);
  return {
    status: 'ok',
    result: {
      status: 'ok',
      url: parsed.url,
      scheme: parsed.scheme,
      host: parsed.host,
      port: parsed.port,
      targetIps,
      capture: {
        mode: gp.mode,
        state: gp.state,
        applies: classified.applies,
        reason: classified.reason,
        entry: classified.entry,
        ingress: { port, socksPort, enabled: ingressEnabled, running: ingressRunning },
        forward,
      },
      dns,
      ingress: decision,
      egress,
    },
  };
}
