import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { InterceptPosture, IngressProxyConfig, IngressProxyRule } from '../config/types.js';
import { DEFAULT_INGRESS_PROXY_INTERCEPT } from '../config/defaults.js';
import { listGatewayHosts, claimEgressFor, claimIngressFor } from '../plugins/gateways.js';
import { resolveHost, type RuleDecision } from './rules.js';
import { activeTunDirectProxyUrl } from './global-tun.js';
import { egressEndpointUrl } from '../utils/proxy.js';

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

export function setLiveIngressProxy(reader: (() => IngressProxyConfig | undefined) | undefined): void {
  liveIngressProxy = reader;
}

/** Boot snapshot of the rule table + posture — only one ingress proxy exists per process. */
export function setBootRules(rules: IngressProxyRule[] | undefined, intercept?: InterceptPosture): void {
  bootRules = rules;
  bootIntercept = intercept ?? DEFAULT_INGRESS_PROXY_INTERCEPT;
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
 */
export function isProxyRouted(host: string): boolean {
  const decision = ruleDecision(host);
  const rules = currentRules();
  if ((!rules || rules.length === 0) && !decision.egressClaim) return false;
  return decision.action === 'proxy';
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
export type DialEgress =
  | { via: 'proxy'; url: string }
  | { via: 'direct'; bypassUrl?: string }
  | { via: 'blocked'; reason: 'no-endpoint' };

export function resolveDialEgress(host: string): DialEgress {
  if (!isProxyRouted(host)) {
    // With TUN capture active, a raw direct dial would be captured by TUN and
    // routed straight back into the ingress proxy. The core's sealed loopback
    // listener forwards to DIRECT without re-entering TUN; without TUN the
    // shape stays exactly `{ via: 'direct' }`.
    const bypassUrl = activeTunDirectProxyUrl();
    return bypassUrl ? { via: 'direct', bypassUrl } : { via: 'direct' };
  }
  const url = egressEndpointUrl();
  return url ? { via: 'proxy', url } : { via: 'blocked', reason: 'no-endpoint' };
}

/** True when the operator's egress proxy is switched on at all. */
export function isEgressProxyEnabled(): boolean {
  return egressEndpointUrl() !== undefined;
}

/**
 * The refusal every transport answers for `{ via: 'blocked' }`. Spelled once: the
 * client sees the same sentence on h1, h2, blind tunnels and the client-gateway
 * relay, and it names the FIX rather than the symptom.
 */
export const EGRESS_UNAVAILABLE_MESSAGE =
  'Ingress proxy: this host is routed through the outbound proxy, but no outbound proxy is configured — ' +
  'enable `proxy.enabled` with a URL (or a mihomo core), or switch the plugin\'s egress to direct.';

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

export function parseProxy(proxyUrl: string): { host: string; port: number; auth?: string } | null {
  try {
    const u = new URL(proxyUrl);
    const port = parseInt(u.port || (u.protocol === 'https:' ? '443' : '80'), 10);
    const auth = u.username
      ? 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')
      : undefined;
    return { host: u.hostname, port, auth };
  } catch {
    return null;
  }
}

/**
 * Open a raw byte pipe to `host:port` through an HTTP CONNECT proxy.
 * Resolves with the tunneled socket (paused — consumers must splice/pipe,
 * which resumes it; Bun drops listener-less early data, hence the pause).
 */
export function openViaProxy(proxyUrl: string, host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const p = parseProxy(proxyUrl);
    if (!p) return reject(new Error('invalid outbound proxy url'));
    const sock = net.connect(p.port, p.host);
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error('outbound proxy connect timeout'));
      }
    }, 15000);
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
    sock.on('connect', () => {
      const lines = [
        `CONNECT ${host}:${port} HTTP/1.1`,
        `Host: ${host}:${port}`,
        ...(p.auth ? [`Proxy-Authorization: ${p.auth}`] : []),
        '',
        '',
      ];
      sock.write(lines.join('\r\n'));
    });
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
 * request the origin already saw. The outbound proxy in between (mihomo/Clash)
 * does close freshly opened tunnels; without this, one dropped tunnel surfaces
 * as a 502 in the client and the hub gives up.
 */
const RETRYABLE_ORIGIN_CODES: Record<string, true> = {
  ERR_SOCKET_CLOSED: true,
  ECONNRESET: true,
  EPIPE: true,
  // Bun surfaces a tunnel that dies MID-TLS-HANDSHAKE as this code (verified on
  // 1.3.14, with `rejectUnauthorized: false`): the outbound proxy (mihomo/Clash)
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
