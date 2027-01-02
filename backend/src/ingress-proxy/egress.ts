import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { IngressForwardConfig, IngressProxyConfig, IngressProxyRule, InterceptPosture } from '../config/types.js';
import {
  DEFAULT_INGRESS_PROXY_INTERCEPT,
  DEFAULT_INGRESS_FORWARD_TCP,
  DEFAULT_INGRESS_FORWARD_UDP,
} from '../config/defaults.js';
import { listGatewayHosts, claimEgressFor, claimIngressFor } from '../plugins/gateways.js';
import { resolveHost, type RuleDecision } from './rules.js';
import {
  activeTunDirectProxyUrl,
  activeTunDirectUdpProxyUrl,
  resolveTunProxyEndpoint,
  resolveTunUdpProxyEndpoint,
  tunCaptureRequiresDirectBypass,
} from './global-tun.js';
import {
  TUN_DIRECT_UNAVAILABLE_MESSAGE as TUN_DIRECT_UNAVAILABLE_BASE,
  TUN_UPSTREAM_UNAVAILABLE_MESSAGE as TUN_UPSTREAM_UNAVAILABLE_BASE,
} from './tun-messages.js';
import { hostDialChoice, ingressProxyEndpoint, ingressUdpProxyEndpoint, type MatchedHostEgressRule } from '../utils/proxy.js';
import { socks5Connect } from './socks5-wire.js';

/**
 * Shared egress plumbing for everything that forwards bytes to an ORIGINAL
 * dial target: the ingress-proxy's forwarders and tunnels (server.ts,
 * h2-forward.ts) and the client-gateway relay (`relayUpstream`).
 *
 * `ruleDecision` answers route and ingress for one host; `isProxyRouted` is
 * its intent-only projection, and `resolveDialEgress` is the comparison against the
 * configured endpoint that a dial actually calls. All three read the LIVE config
 * per request so a console save hot-applies without a restart.
 * Module-level because only one ingress proxy instance exists per process
 * (last created wins — createIngressProxyServer sets them).
 */

let liveIngressProxy: (() => IngressProxyConfig | undefined) | undefined;
/** Boot snapshot of the rule table (the live reader wins per request). */
let bootRules: IngressProxyRule[] | undefined;
/** Boot snapshot of the interception posture (same fallback order). */
let bootIntercept: InterceptPosture = DEFAULT_INGRESS_PROXY_INTERCEPT;
/** Boot snapshot of the raw-forwarding switches (live reader wins per request). */
let bootForward: Required<IngressForwardConfig> = {
  tcp: DEFAULT_INGRESS_FORWARD_TCP,
  udp: DEFAULT_INGRESS_FORWARD_UDP,
};

export function setLiveIngressProxy(reader: (() => IngressProxyConfig | undefined) | undefined): void {
  liveIngressProxy = reader;
}

/** Boot snapshot of the rule table + posture — only one ingress proxy exists per process. */
export function setBootRules(rules: IngressProxyRule[] | undefined, intercept?: InterceptPosture): void {
  bootRules = rules;
  bootIntercept = intercept ?? DEFAULT_INGRESS_PROXY_INTERCEPT;
}

export function setBootForward(forward: IngressForwardConfig | undefined): void {
  bootForward = {
    tcp: forward?.tcp ?? DEFAULT_INGRESS_FORWARD_TCP,
    udp: forward?.udp ?? DEFAULT_INGRESS_FORWARD_UDP,
  };
}

/** Raw TCP/UDP forwarding switches in force (live config first, boot snapshot second). */
export function currentForwardConfig(): Required<IngressForwardConfig> {
  const live = liveIngressProxy?.()?.forward;
  if (!live) return bootForward;
  return {
    tcp: live.tcp ?? bootForward.tcp,
    udp: live.udp ?? bootForward.udp,
  };
}

/** The rule table in force for this request (live config first, boot snapshot second). */
export function currentRules(): IngressProxyRule[] | undefined {
  return liveIngressProxy?.()?.rules ?? bootRules;
}

/** The interception posture in force for this request (live config first, boot snapshot second). */
export function currentInterceptPosture(): InterceptPosture {
  return liveIngressProxy?.()?.intercept ?? bootIntercept;
}

/**
 * The full decision for one host. Every path and the console preview call this
 * (directly or through the thin helpers below), so they cannot disagree.
 *
 * Claims are read from the LIVE plugin registry on every call (the host swaps it
 * atomically on install/uninstall/disable, ADR-0017), and the posture comes from
 * the live config ref — so neither a plugin install nor a console save needs a
 * restart. The egress callback is live for the same reason: the tier that owns a
 * claimed host's egress may be the plugin's own code answering for THIS request.
 */
export function ruleDecision(host: string): RuleDecision {
  return resolveHost(host, currentRules(), {
    claimed: listGatewayHosts(),
    claimEgress: claimEgressFor,
    claimIngress: claimIngressFor,
    intercept: currentInterceptPosture(),
  });
}

/**
 * Admission gate: true when a rule rejects this host. Every proxy transport consults
 * this BEFORE opening a tunnel or minting a certificate.
 */
export function isRuleRejected(host: string): boolean {
  return ruleDecision(host).action === 'reject';
}

/** True when the host must NOT be intercepted (blind tunnel). */
export function ruleTunnels(host: string): boolean {
  return ruleDecision(host).tunnel;
}

/**
 * Does a rule or a claim WANT this host on the outbound proxy?
 *
 * The INTENT half, and only that: it reads the rule table plus the live claim
 * ladder and says which egress they name. It deliberately does not look at
 * `proxy.enabled` — "the operator declared this host must be proxied" and "this
 * machine has a proxy to send it through" are two facts, and answering them in
 * one place used to let the second silently overwrite the first. That comparison
 * lives in {@link resolveDialEgress}, which is what a dial actually calls.
 *
 * The empty-table escape survives for the same reason it always had: no table
 * installed means the historical DIRECT, but a claim's egress is not a table row,
 * so the escape must not swallow it — relaying direct while every preview of the
 * same host reads `proxy` is the preview/reality split this module exists to
 * prevent.
 *
 * `auto` is NOT "wants proxy": it is a conditional intent resolved in
 * {@link resolveDialEgressFrom} against the live endpoint, so this projection
 * answers false for it.
 */
function isProxyRoutedFrom(decision: RuleDecision, rules: IngressProxyRule[] | undefined): boolean {
  if ((!rules || rules.length === 0) && !decision.egressClaim) return false;
  return decision.action === 'proxy';
}

export function isProxyRouted(host: string): boolean {
  return isProxyRoutedFrom(ruleDecision(host), currentRules());
}

/**
 * What a DIAL must do for one host, decided in ONE place.
 *
 * This is the only code that compares "the route says proxy" against "there is
 * an outbound proxy to dial through". Before it existed, every path asked the
 * two questions separately and quietly answered DIRECT when the second came
 * back empty — a host the operator had declared must be proxied went out over
 * this machine's own address with no log, no ledger row and no console warning
 * (`proxy-rule-without-proxy` covers table rows only, and a plugin claim is not
 * a row).
 *
 * A tagged union, not a bag of optional fields: every outcome has a name, so a
 * call site never reaches "direct" by a value being absent (the trap ADR-0009
 * bans for the plugin seam, applied here for the same reason). `blocked` is a
 * REFUSAL, not a fallback — the operator's intent and the machine's
 * configuration disagree, so the egress is answered with
 * {@link EGRESS_UNAVAILABLE_MESSAGE} instead of a silent direct dial.
 */
export type EgressBlockedReason = 'no-endpoint' | 'tun-direct-unavailable' | 'tun-upstream-unavailable';

export type DialEgress =
  | { via: 'proxy'; url: string; hostRule?: MatchedHostEgressRule }
  | { via: 'direct'; bypassUrl?: string; hostRule?: MatchedHostEgressRule }
  | { via: 'blocked'; reason: EgressBlockedReason };

function proxyEgress(url: string, hostRule?: MatchedHostEgressRule): DialEgress {
  const endpoint = resolveTunProxyEndpoint(url);
  return endpoint.mode === 'endpoint'
    ? { via: 'proxy', url: endpoint.url, ...(hostRule ? { hostRule } : {}) }
    : { via: 'blocked', reason: endpoint.reason };
}

function directEgress(hostRule?: MatchedHostEgressRule): DialEgress {
  const bypassUrl = activeTunDirectProxyUrl();
  if (bypassUrl) return { via: 'direct', bypassUrl, ...(hostRule ? { hostRule } : {}) };
  return tunCaptureRequiresDirectBypass()
    ? { via: 'blocked', reason: 'tun-direct-unavailable' }
    : { via: 'direct', ...(hostRule ? { hostRule } : {}) };
}

/**
 * The dial exit for an ALREADY-resolved rule decision and table snapshot.
 * `resolveDialEgress` is this against the live module state; the console's
 * path probe passes the same live snapshot it previewed with, so the preview
 * stays honest even when the ingress listener has not been created yet in
 * this process (the module's boot snapshot would still be empty).
 */
export function resolveDialEgressFrom(host: string, decision: RuleDecision, rules?: IngressProxyRule[]): DialEgress {
  // OS loopback never traverses TUN. Do not make local service access depend
  // on the sealed bypass being alive, and never send it through another proxy.
  if (isLoopbackAddress(host)) return { via: 'direct' };
  // `auto` (ADR-0018 Revision 9): the row declares "use the outbound proxy when
  // one is available, otherwise direct". Availability is the same endpoint the
  // `proxy` branch dials (`proxy.enabled` + a valid endpoint), never a live
  // reachability probe. No endpoint falls through to directEgress(), which
  // still fails closed under active TUN without the sealed bypass.
  if (decision.action === 'auto') {
    const url = ingressProxyEndpoint()?.url;
    return url ? proxiedHostEgress(host, url) : directEgress();
  }
  if (!isProxyRoutedFrom(decision, rules)) return directEgress();
  const url = ingressProxyEndpoint()?.url;
  return url ? proxiedHostEgress(host, url) : { via: 'blocked', reason: 'no-endpoint' };
}

/** After the ingress table chose the outbound proxy, a host rule may force
 *  direct or pick a named endpoint / proxy group for this destination. */
function proxiedHostEgress(host: string, fallbackUrl: string): DialEgress {
  const choice = hostDialChoice(host);
  if (choice.kind === 'direct') return directEgress(choice.rule);
  if (choice.kind === 'blocked') return { via: 'blocked', reason: 'no-endpoint' };
  if (choice.kind === 'proxy') return proxyEgress(choice.url, choice.rule);
  return proxyEgress(fallbackUrl);
}

export function resolveDialEgress(host: string): DialEgress {
  return resolveDialEgressFrom(host, ruleDecision(host), currentRules());
}

/** True when the operator's egress proxy is switched on at all. */
export function isEgressProxyEnabled(): boolean {
  return ingressProxyEndpoint()?.url !== undefined;
}

function isLoopbackAddress(host: string): boolean {
  const h = (host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return !h || h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h) || h === '0.0.0.0';
}

/**
 * Egress for a RAW TCP connection arriving through the SOCKS5 inlet (or TUN
 * capture relayed to it) under the `ingressProxy.forward.tcp` switch:
 *   - `rules`  → the ordered rule table (`resolveDialEgress`)
 *   - `proxy`  → force the outbound proxy, refuse when none is configured
 *   - `direct` → force a direct dial (loopback is always direct)
 * Reject rules stay admission and win over every switch. HTTP/HTTPS traffic
 * through the HTTP ingress (CONNECT tunnels, decrypted requests, upgrades)
 * keeps following the rule table via `resolveDialEgress`.
 */
export function resolveConnectEgressFrom(
  host: string,
  decision: RuleDecision,
  rules: IngressProxyRule[] | undefined,
  forwardTcp: Required<IngressForwardConfig>['tcp'],
): DialEgress {
  if (decision.action === 'reject') return { via: 'blocked', reason: 'no-endpoint' };
  if (isLoopbackAddress(host)) return { via: 'direct' };
  if (forwardTcp === 'direct') return directEgress();
  if (forwardTcp === 'proxy') {
    const url = ingressProxyEndpoint()?.url;
    return url ? proxiedHostEgress(host, url) : { via: 'blocked', reason: 'no-endpoint' };
  }
  return resolveDialEgressFrom(host, decision, rules);
}

export function resolveConnectEgress(host: string): DialEgress {
  return resolveConnectEgressFrom(host, ruleDecision(host), currentRules(), currentForwardConfig().tcp);
}

export type UdpEgress =
  | { via: 'reject' }
  | { via: 'direct'; bypassUrl?: string }
  | { via: 'proxy'; url: string }
  | { via: 'blocked'; reason: EgressBlockedReason };

/**
 * UDP egress policy under `ingressProxy.forward.udp`:
 *   - `reject` → refuse UDP ASSOCIATE (QUIC falls back to TCP)
 *   - `direct` → relay datagrams straight out (under active TUN through the
 *                sealed direct listener's SOCKS5 UDP ASSOCIATE, because a raw
 *                send would be captured by TUN and looped back into OCR)
 *   - `proxy`  → relay through the UDP-capable outbound proxy; HTTP/HTTPS
 *                proxies cannot carry datagrams, so a missing socks5 endpoint
 *                is a hard refusal instead of a silent drop/direct leak.
 */
export function resolveUdpEgress(): UdpEgress {
  const mode = currentForwardConfig().udp;
  if (mode === 'reject') return { via: 'reject' };
  if (mode === 'direct') {
    const bypassUrl = activeTunDirectUdpProxyUrl();
    if (bypassUrl) return { via: 'direct', bypassUrl };
    return tunCaptureRequiresDirectBypass()
      ? { via: 'blocked', reason: 'tun-direct-unavailable' }
      : { via: 'direct' };
  }
  const endpoint = ingressUdpProxyEndpoint();
  if (!endpoint) return { via: 'blocked', reason: 'no-endpoint' };
  const protectedEndpoint = resolveTunUdpProxyEndpoint(endpoint.url);
  return protectedEndpoint.mode === 'endpoint'
    ? { via: 'proxy', url: protectedEndpoint.url }
    : { via: 'blocked', reason: protectedEndpoint.reason };
}

/**
 * The refusal every transport answers for `{ via: 'blocked' }`. Spelled once: the
 * client sees the same sentence on h1, h2, blind tunnels and the client-gateway
 * relay, and it names the FIX rather than the symptom.
 */
export const EGRESS_UNAVAILABLE_MESSAGE =
  'Ingress proxy: this host is routed through the outbound proxy, but no outbound proxy is configured — ' +
  'enable `proxy.enabled` with a URL (or a mihomo core), or switch the plugin\'s egress to direct/auto.';

export const TUN_DIRECT_UNAVAILABLE_MESSAGE =
  'Ingress proxy: ' + TUN_DIRECT_UNAVAILABLE_BASE;

export const TUN_UPSTREAM_UNAVAILABLE_MESSAGE =
  'Ingress proxy: ' + TUN_UPSTREAM_UNAVAILABLE_BASE;

export function egressBlockedMessage(reason: EgressBlockedReason): string {
  if (reason === 'tun-direct-unavailable') return TUN_DIRECT_UNAVAILABLE_MESSAGE;
  if (reason === 'tun-upstream-unavailable') return TUN_UPSTREAM_UNAVAILABLE_MESSAGE;
  return EGRESS_UNAVAILABLE_MESSAGE;
}

const HOP_BY_HOP: Record<string, true> = {
  connection: true,
  'proxy-connection': true,
  'keep-alive': true,
  'proxy-authenticate': true,
  'proxy-authorization': true,
  te: true,
  trailer: true,
  'transfer-encoding': true,
  upgrade: true,
  // RFC 9110 7.6.1 lists `Expect` as hop-by-hop, and 10.1 makes it a demand on
  // THIS recipient: the gateway has already consumed (or refused) the body, so a
  // live `Expect: 100-continue` reaching the origin would make it wait for bytes
  // that will never arrive. Node's own http agent strips the same field.
  expect: true,
};

export function filterHeaders(headers: http.IncomingHttpHeaders): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    // HTTP/2 pseudo-headers (`:method`, `:path`, `:authority`, …) are transport
    // framing. The h2→h1 fallback reuses the same request object, and Node's
    // h1 client throws ERR_INVALID_HTTP_TOKEN on them.
    if (k.startsWith(':')) continue;
    if (HOP_BY_HOP[k.toLowerCase()]) continue;
    // An AMBIGUOUS `Content-Length` is never relayed (RFC 9112 6.3: a proxy must
    // not forward a message whose framing it cannot determine). Bun accepts a
    // duplicated CL and hands the app an array, so the value that reached us is
    // already unrepresentable on the wire — dropping it lets the outbound client
    // re-frame from the bytes it actually writes. A single well-formed value is
    // kept: it is end-to-end, not hop-by-hop.
    if (k.toLowerCase() === 'content-length' && (Array.isArray(v) || !/^\d+$/.test(v))) continue;
    out[k] = v;
  }
  return out;
}

export interface ParsedProxyUrl {
  scheme: 'http' | 'https' | 'socks5';
  host: string;
  port: number;
  /** `Basic ...` header value for HTTP(S) proxies. */
  auth?: string;
  /** Raw decoded credentials for SOCKS5 auth. */
  username?: string;
  password?: string;
}

export function parseProxy(proxyUrl: string): ParsedProxyUrl | null {
  try {
    const u = new URL(proxyUrl);
    const scheme: ParsedProxyUrl['scheme'] | undefined =
      u.protocol === 'socks5:' || u.protocol === 'socks5h:'
        ? 'socks5'
        : u.protocol === 'https:'
          ? 'https'
          : u.protocol === 'http:'
            ? 'http'
            : undefined;
    if (!scheme) return null;
    const port = parseInt(u.port || (scheme === 'https' ? '443' : scheme === 'socks5' ? '1080' : '80'), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const username = u.username ? decodeURIComponent(u.username) : undefined;
    const password = u.password ? decodeURIComponent(u.password) : undefined;
    if (scheme === 'socks5') {
      const host = u.hostname.replace(/^\[|\]$/g, '');
      if (!host) return null;
      return { scheme, host, port, ...(username ? { username } : {}), ...(password ? { password } : {}) };
    }
    const auth = username
      ? 'Basic ' + Buffer.from(`${username}:${password ?? ''}`).toString('base64')
      : undefined;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!host) return null;
    return { scheme, host, port, ...(auth ? { auth } : {}) };
  } catch {
    return null;
  }
}

/** Open one TCP connection to the proxy itself (TLS for `https://` proxies). */
function proxyTransport(p: ParsedProxyUrl): net.Socket {
  if (p.scheme === 'https') {
    // SNI forbids an IP literal; `upstreamServernameOption` omits it there.
    return tls.connect({ host: p.host, port: p.port, ...upstreamServernameOption(p.host) });
  }
  return net.connect(p.port, p.host);
}

/**
 * Open a raw byte pipe to `host:port` through an outbound proxy:
 *   - `http` / `https`: HTTP CONNECT (TLS to the proxy itself for https)
 *   - `socks5` / `socks5h`: SOCKS5 CONNECT (RFC 1928/1929)
 * Resolves with the tunneled socket (paused — consumers must splice/pipe,
 * which resumes it; Bun drops listener-less early data, hence the pause).
 */
export function openViaProxy(proxyUrl: string, host: string, port: number, timeoutMs = 15_000): Promise<net.Socket> {
  const connectTimeoutMs = Math.max(1, timeoutMs);
  const protectedEndpoint = resolveTunProxyEndpoint(proxyUrl);
  if (protectedEndpoint.mode === 'blocked') {
    return Promise.reject(new Error(egressBlockedMessage(protectedEndpoint.reason)));
  }
  const p = parseProxy(protectedEndpoint.url);
  if (!p) return Promise.reject(new Error('invalid outbound proxy url'));
  if (p.scheme === 'socks5') {
    return socks5Connect(
      { host: p.host, port: p.port, ...(p.username ? { username: p.username } : {}), ...(p.password ? { password: p.password } : {}) },
      host,
      port,
      connectTimeoutMs,
    ).then((sock) => {
      sock.pause();
      return sock;
    });
  }
  return new Promise((resolve, reject) => {
    const sock = proxyTransport(p);
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error('outbound proxy connect timeout'));
      }
    }, connectTimeoutMs);
    let buf = '';
    const onData = (d: Buffer): void => {
      buf += d.toString('latin1');
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      settled = true;
      clearTimeout(timer);
      sock.removeListener('data', onData);
      const head = buf.slice(0, idx);
      const rest = buf.slice(idx + 4);
      if (!/^HTTP\/1\.[01] 200/.test(head)) {
        sock.destroy();
        reject(new Error(`outbound proxy rejected CONNECT: ${head.split('\r\n')[0] || 'no status'}`));
        return;
      }
      if (rest.length) sock.unshift(Buffer.from(rest, 'latin1'));
      sock.pause();
      resolve(sock);
    };
    sock.on('data', onData);
    sock.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    const sendConnect = (): void => {
      const lines = [
        `CONNECT ${host}:${port} HTTP/1.1`,
        `Host: ${host}:${port}`,
        ...(p.auth ? [`Proxy-Authorization: ${p.auth}`] : []),
        '',
        '',
      ];
      sock.write(lines.join('\r\n'));
    };
    if (p.scheme === 'https') sock.once('secureConnect', sendConnect);
    else sock.once('connect', sendConnect);
  });
}

/** Node http/https request verb for a target scheme. */
export function transportFor(secure: boolean): typeof http | typeof https {
  return secure ? https : http;
}

/**
 * `servername` for an upstream TLS client we originate on a proxied client's
 * behalf — empty for an IP literal.
 *
 * RFC 6066 forbids an IP address in SNI, and Node/Bun do not degrade quietly:
 * `tls.connect({ servername: '127.0.0.1' })` THROWS synchronously (verified on
 * Bun 1.3.14: "Setting the TLS ServerName to an IP address is not permitted").
 * Thrown from a socket 'data' listener that is an uncaught exception, so an
 * IP-addressed origin (an IP literal in the request line, a passthrough-rule
 * host, an
 * internal service) used to kill the connection silently. An IP origin needs
 * no SNI: the certificate is validated against its IP SAN instead.
 */
export function upstreamServernameOption(host: string): { servername?: string } {
  const h = (host || '').trim().replace(/^\[|\]$/g, '');
  if (!h) return {};
  // Dotted IPv4 or a bare IPv6 literal (colons never appear in a DNS name).
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':')) return {};
  return { servername: h };
}

/**
 * ONE honest sentence for a failed origin connection, shared by every forwarder (h1
 * direct, h1 through the outbound proxy, the h2 relay and the Upgrade relay).
 *
 * Every failure used to collapse into "upstream connection failed", throwing
 * away the only information that identifies the cause: a TLS TRUST failure (a
 * private CA the operator has to trust — ADR-0019), a DNS failure, a refused
 * port. The error code now rides in the message the client sees AND in the
 * ledger note, so "why did this host stop working" is answerable from the
 * console instead of from a packet capture.
 */
export interface UpstreamFailure {
  status: number;
  message: string;
  /** Ledger note (a stable prefix + the code), never user-facing prose. */
  note: string;
}

/** Codes that mean "we could not verify the origin's certificate". */
const TLS_TRUST_CODES: Record<string, true> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: true,
  SELF_SIGNED_CERT_IN_CHAIN: true,
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: true,
  UNABLE_TO_GET_ISSUER_CERT: true,
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: true,
  CERT_HAS_EXPIRED: true,
  CERT_NOT_YET_VALID: true,
  CERT_UNTRUSTED: true,
  ERR_TLS_CERT_ALTNAME_INVALID: true,
  ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED: true,
};

/**
 * TLS failures that are NOT a trust decision — a version/cipher mismatch, a
 * broken handshake. Grouped with the trust codes for the ledger, but the
 * operator must not be told to "trust the issuing CA" for them.
 */
const TLS_HANDSHAKE_CODES: Record<string, true> = {
  ERR_TLS_INVALID_PROTOCOL_VERSION: true,
  ERR_TLS_HANDSHAKE_TIMEOUT: true,
  ERR_SSL_WRONG_VERSION_NUMBER: true,
  ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION: true,
  ERR_SSL_NO_SHARED_CIPHER: true,
};

/** Our own hang guard's code (never a socket error). */
export const UPSTREAM_TIMEOUT_CODE = 'OCR_UPSTREAM_TIMEOUT';

const DNS_CODES: Record<string, true> = { ENOTFOUND: true, EAI_AGAIN: true, EAI_FAIL: true, EAI_NONAME: true };

/**
 * Origin-connection failures that provably delivered nothing. An exchange is replayed
 * ONLY when nothing was written toward the origin (`sentBytes === 0`) and no
 * response byte reached the client, so the retry can never double-execute a
 * request the origin already saw. The outbound proxy in between (mihomo proxy core)
 * does close freshly opened tunnels; without this, one dropped tunnel surfaces
 * as a 502 in the client and the hub gives up.
 */
const RETRYABLE_ORIGIN_CODES: Record<string, true> = {
  ERR_SOCKET_CLOSED: true,
  ECONNRESET: true,
  EPIPE: true,
  // Bun surfaces a tunnel that dies MID-TLS-HANDSHAKE as this code (verified on
  // 1.3.14, with `rejectUnauthorized: false`): the outbound proxy (mihomo proxy core)
  // accepts the CONNECT, the ClientHello goes out, then the tunnel is dropped —
  // the socket error Bun raises is "unknown certificate verification error",
  // not ECONNRESET. Without this entry the retry the drop exists for never
  // fires, and a single freshly-closed tunnel reads as an unretryable 502. A
  // genuine trust failure carries a specific code (UNABLE_TO_VERIFY_LEAF_*
  // etc.); replaying it is harmless anyway (the predicate only fires when
  // nothing left the client).
  UNKNOWN_CERTIFICATE_VERIFICATION_ERROR: true,
};

/** Human label for a failed origin connection: the socket code when it has one. */
export function failureLabel(err: unknown): string {
  if (err && typeof err === 'object') {
    if ('code' in err && typeof err.code === 'string' && err.code) return err.code;
    if ('message' in err && typeof err.message === 'string' && err.message) return err.message;
  }
  return String(err);
}

export function shouldRetryOriginAttempt(
  err: unknown,
  state: { headersSent: boolean; sentBytes: number; attempts: number }
): boolean {
  if (state.headersSent || state.sentBytes > 0 || state.attempts >= 1) return false;
  if (!err || typeof err !== 'object' || !('code' in err)) return false;
  const { code } = err;
  return typeof code === 'string' && RETRYABLE_ORIGIN_CODES[code] === true;
}

/**
 * Classify an origin-connection error.
 *
 * `timedOut` is passed by the callers that set their own hang guard (the guard
 * destroys the request with a synthetic `upstream timeout` error, so the code
 * is ours, not the socket's).
 */
export function describeUpstreamFailure(
  err: unknown,
  opts: { proxied?: boolean; timedOut?: boolean; prefix?: string } = {}
): UpstreamFailure {
  const via = opts.proxied ? ' (via outbound proxy)' : '';
  const prefix = opts.prefix ?? 'Ingress proxy';
  const code = String((err as { code?: string })?.code ?? '');
  const message = String((err as { message?: string })?.message ?? err ?? '');
  const timedOut = opts.timedOut === true || code === UPSTREAM_TIMEOUT_CODE || message === 'upstream timeout';
  if (timedOut) {
    return {
      status: 504,
      message: `${prefix}: upstream timed out${via} (target unreachable from this machine?)`,
      note: 'upstream timeout',
    };
  }
  if (code && TLS_TRUST_CODES[code]) {
    return {
      status: 502,
      message:
        `${prefix}: upstream TLS certificate rejected (${code})${via} — ` +
        'trust the issuing CA via ingressProxy.upstreamTls.caFile',
      note: `upstream tls: ${code}`,
    };
  }
  if (code && TLS_HANDSHAKE_CODES[code]) {
    return {
      status: 502,
      message: `${prefix}: upstream TLS handshake failed (${code})${via} — the origin does not accept this client's protocol or cipher`,
      note: `upstream tls: ${code}`,
    };
  }
  if (code && DNS_CODES[code]) {
    return {
      status: 502,
      message: `${prefix}: upstream host could not be resolved (${code})${via}`,
      note: `upstream dns: ${code}`,
    };
  }
  return {
    status: 502,
    message: `${prefix}: upstream connection failed${code ? ` (${code})` : ''}${via}`,
    note: `upstream connect: ${code || message || 'unknown'}`,
  };
}
