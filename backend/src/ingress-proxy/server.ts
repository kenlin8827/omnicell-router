import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { OrderedRelay } from './ordered-relay.js';
import { CertMinter, ensureCa } from './ca.js';
import { peekClientHello } from './sni.js';
import { splice, type SpliceDirection } from './relay.js';
import {
  DEFAULT_INGRESS_PROXY_MAX_CONNECTIONS,
  INGRESS_PROXY_ADMISSION_SWEEP_MS,
  INGRESS_PROXY_MAX_EXCHANGE_MS,
  INGRESS_PROXY_HANG_TIMEOUT_MS,
  INGRESS_PROXY_KEEPALIVE_MS,
  INGRESS_PROXY_STALE_TUNNEL_MS,
} from '../config/defaults.js';
import type { IngressProxyConfig } from '../config/types.js';
import {
  describeUpstreamFailure,
  resolveDialEgress,
  EGRESS_UNAVAILABLE_MESSAGE,
  egressBlockedMessage,
  failureLabel,
  filterHeaders,
  isRuleRejected,
  openViaProxy,
  parseProxy,
  ruleTunnels,
  setBootForward,
  setBootRules,
  setLiveIngressProxy,
  shouldRetryOriginAttempt,
  UPSTREAM_TIMEOUT_CODE,
  upstreamServernameOption,
} from './egress.js';
import { resolveUpstreamTls, type UpstreamTlsOptions } from './upstream-tls.js';
import type { IngressForwardConfig, IngressProxyRule, InterceptPosture } from '../config/types.js';
import { createAccessTap, recordProxyConnect, recordProxyTunnel, type AccessTap } from './access-log.js';
import { applyInboundLiveness } from '../utils/server-liveness.js';
import {
  bodyLimitFor,
  settleContinuationExpectation,
  type ContinueAdmissionRoute,
} from '../surfaces/body-admission.js';
import type { ProtocolSurface } from '../surfaces/types.js';
import { closeH2Pool, forwardH2, type H2UpstreamTls } from './h2-forward.js';
import { createWsObserver } from './ws-frames.js';
import { findGateway, listGatewayHosts } from '../plugins/gateways.js';
import http2 from 'node:http2';

/**
 * Inbound ingress proxy (the HTTP_PROXY / HTTPS_PROXY server).
 *
 * Design (settled & validated on Bun 1.3.14):
 *  - INTERCEPTION IS DECIDED (ADR-0018 Revision 4): a CONNECT is MITM'd only
 *    when a rule row says so, when a live client-gateway plugin CLAIMS the host,
 *    or when the operator turned on the audit posture (`intercept: 'all'`).
 *    Everything else is a blind tunnel. The decrypted request is inspected —
 *    LLM-protocol traffic (via `intercept`) enters the routing pipeline;
 *    everything else is forwarded transparently.
 *  - ONE ordered rule table decides both halves per host (ADR-0018,
 *    `ingressProxy.rules`): two fields per row — `ingress` = intercept (MITM) /
 *    passthrough (blind tunnel) / reject, `egress` = direct / proxy / auto. First match
 *    wins; loopback is always passthrough (cycle safety + local dev); an
 *    unmatched host takes the catch-all's `egress` and is blind-tunneled unless
 *    claimed or the audit posture is on. `reject` is answered 403 on admission —
 *    before any tunnel is opened or certificate minted.
 *  - Bun node:tls gaps worked around (all verified experimentally):
 *      * no SNICallback → per-host tls.Server with an explicit cert, cached;
 *        the servername is read by peeking the raw ClientHello (sni.ts);
 *      * socket.pipe() from a TLSSocket does not flush buffered data →
 *        explicit relay (relay.ts);
 *      * tlsServer/httpServer.emit('connection', socket) is not honored →
 *        the decrypted stream is spliced over a loopback socket into an
 *        inner http.Server that does native Bun HTTP parsing;
 *      * the node:http 'upgrade' event is unusable (the handler's socket
 *        swallows every write and the parser then answers 505) → an
 *        `Upgrade:` handshake is caught on the decrypted stream before the
 *        inner server and relayed byte-verbatim (relayUpgrade).
 *  - Per-host terminators and minted certs are LRU-bounded
 *    (MAX_HOST_TERMINATORS / MAX_CACHED_CERTS): full capture sees every host
 *    a client visits, so an unbounded cache is an fd leak per host.
 *  - Transport-complete MITM: the decrypted stream is parsed by an h1 inner
 *    OR an h2 inner (prior-knowledge h2c loopback), picked by sniffing the
 *    first decrypted bytes for the h2 connection preface. Both inners run the
 *    SAME intercept chain and the SAME transparent forward — an h2 request is
 *    re-originated upstream over h2 (h2-forward.ts) so gRPC/Connect framing,
 *    trailers and bidi streams survive the hop, with an h1 fallback when the
 *    upstream refuses h2.
 *  - ALPN: every host offers both protocols, ordered by who is talking. Bun
 *    honours the SERVER's preference, so an unclaimed host offers
 *    ['http/1.1','h2'] (dual-offer clients keep the h1 path — zero regression;
 *    h2-only clients get h2) while a gateway-claimed host offers
 *    ['h2','http/1.1']. The negotiated protocol is only a hint: the preface is
 *    the authority (Bun does not reliably surface alpnProtocol at callback
 *    time).
 *
 * No-request-loss rule: the client's decoded stream may emit data the moment
 * the handshake completes — the 'data' listener is attached SYNCHRONOUSLY in
 * the secureConnection callback; pre-connect chunks are buffered.
 */

const MAX_HELLO_BYTES = 32 * 1024;
/** Bound on the buffered HTTP/1 request head examined for an `Upgrade:`
 *  handshake; a head that outgrows it goes to the inner server unexamined. */
const MAX_HEAD_BYTES = 32 * 1024;
/** LRU bound on per-host TLS terminators (each = one listening loopback socket
 *  + one minted leaf cert). Full capture sees EVERY host a client visits, so an
 *  unbounded map leaks one file descriptor per host for the life of the process. */
const MAX_HOST_TERMINATORS = 256;
/**
 * Grace window for an evicted terminator: long enough for a CONNECT that
 * already resolved its port to finish dialing, short enough to keep the fd
 * budget bounded. `server.close()` never touches established connections, so
 * this is the ONLY cost of eviction.
 */
const TERMINATOR_DRAIN_MS = 30_000;
/** Hard cap on the draining set — eviction must not become a second cache. */
const MAX_DRAINING_TERMINATORS = 64;
/**
 * One ledger row per this window, per terminator. A client that rejects the
 * intercepted leaf (pinning, missing CA) reconnects in a tight loop; without
 * the dedupe it would flush every real row out of the access ring.
 */
const CLIENT_TLS_ERROR_DEDUPE_MS = 5_000;
/**
 * Upper bound on "the error envelope is on its way" — the abort normally fires
 * the moment the envelope chunk reaches the client transport; this only covers
 * the case where no chunk ever arrives.
 */
const MITM_ABORT_FLUSH_MS = 1_000;
/**
 * Framing-level refusals for the two HTTP/1 listener transports (RFC 9110 10.1.1: a
 * request line or header block the parser cannot use gets a FINAL status, not a
 * silent close). Mapped from the parser code so the two transports cannot drift:
 *   - header block overran the parser limit -> 431 (RFC 9110 15.5.21, and what
 *     node's own default clientError path sends when no listener exists);
 *   - unsupported message version -> 505 (RFC 9110 15.5.19);
 *   - everything else is malformed syntax -> 400.
 * No body: a peer that could not frame a request is not being asked to parse
 * JSON, and `Connection: close` (RFC 9110 9.6) says the connection is done —
 * RFC 10.1.1's advice to state whether it will be closed.
 */
function clientErrorResponse(err: unknown): string {
  const code =
    typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const [status, reason] =
    code === 'HPE_HEADER_OVERFLOW'
      ? [431, 'Request Header Fields Too Large']
      : code === 'HPE_INVALID_VERSION'
        ? [505, 'HTTP Version Not Supported']
        : [400, 'Bad Request'];
  return `HTTP/1.1 ${status} ${reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`;
}

/**
 * Answer a framing-level client error on its own socket, then close it.
 *
 * The write is DEFERRED one tick because bun's socket layer discards a write
 * issued synchronously inside a `clientError` listener (verified on bun 1.3.14
 * against node v24: bun sends nothing at all, so the client saw a bare reset and
 * no status). Deferring is the portable half of the fix; the socket is still
 * closed immediately after, so a stalled client cannot hold it open.
 */
function answerClientError(
  socket: { destroyed: boolean; writable: boolean; end(chunk: string): void },
  err: unknown,
  log: (msg: string) => void,
  transport: string
): void {
  log(`${transport} clientError ${describeClientError(err)}`);
  const packet = clientErrorResponse(err);
  setImmediate(() => {
    try {
      if (socket.destroyed || !socket.writable) return;
      socket.end(packet);
    } catch {
      // The peer is already gone; nothing left to tell.
    }
  });
}

/**
 * Credential-shaped header names in a raw packet head. The access log applies
 * the same policy to captured headers (`DENY_HEADER_SUBSTRINGS`), and this log
 * line must not become the one place a live key lands on disk.
 */
const CREDENTIAL_HEADER_LINE =
  /^(?:proxy-)?authorization$|^cookie$|^set-cookie$|-key$|api[-_]?key|apikey|token|secret/i;

/** Blank the value of every credential-shaped header line, keep the rest. */
function redactPacketHead(raw: string): string {
  return raw
    .split('\r\n')
    .map((line) => {
      const at = line.indexOf(':');
      if (at <= 0) return line;
      const name = line.slice(0, at);
      return CREDENTIAL_HEADER_LINE.test(name.trim()) ? `${name}: [REDACTED]` : line;
    })
    .join('\r\n');
}

/**
 * One line describing a request the HTTP parser refused. The 400 that follows
 * carries an EMPTY body, so without this the client only ever reports
 * "400 Bad Request" with no headers and the operator has nothing to look at —
 * the raw packet head (request line + first headers) is the only evidence of
 * what the client actually sent.
 */
function describeClientError(err: unknown): string {
  if (typeof err !== 'object' || err === null) return String(err);
  const code = 'code' in err && typeof err.code === 'string' ? err.code : 'unknown';
  const raw =
    'rawPacket' in err && Buffer.isBuffer(err.rawPacket)
      ? redactPacketHead(err.rawPacket.subarray(0, 240).toString('latin1'))
      : '';
  return raw ? `${code} raw=${JSON.stringify(raw)}` : code;
}
/** Raw-socket 403 for a CONNECT whose host a rule rejects (ADR-0018).
 *  Answered on the raw socket BEFORE the 200, so no tunnel and no minted
 *  certificate ever exist for a rejected host. */
const RULE_REJECT_RESPONSE =
  'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
/**
 * Raw-socket 502 for a CONNECT whose egress the machine cannot honour (the
 * route says `proxy` but no outbound proxy is configured). Same shape as the
 * 403 above, and answered BEFORE the 200 for the same reason: no tunnel is
 * opened, and the body names the fix.
 */
const egressUnavailableResponse = (message: string): string =>
  'HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n' + message;
/**
 * Dedupe window for pre-admission ledger rows (cap / bad request line).
 * A client hammering the cap reconnects in a tight loop; the
 * row is the audit signal, not a per-attempt count — one row per window per
 * host keeps a hostile client from flushing real rows out of the access ring.
 */
const PRE_ADMISSION_ROW_DEDUPE_MS = CLIENT_TLS_ERROR_DEDUPE_MS;
const preAdmissionRowAt = new Map<string, number>();
/** true = this pre-admission row should be recorded; false = deduped. */
function shouldRecordPreAdmission(key: string): boolean {
  const now = Date.now();
  const last = preAdmissionRowAt.get(key) ?? 0;
  if (now - last < PRE_ADMISSION_ROW_DEDUPE_MS) return false;
  preAdmissionRowAt.set(key, now);
  if (preAdmissionRowAt.size > 512) {
    // Bounded: drop expired entries instead of growing per hostile host.
    for (const [k, t] of preAdmissionRowAt) if (now - t >= PRE_ADMISSION_ROW_DEDUPE_MS) preAdmissionRowAt.delete(k);
    if (preAdmissionRowAt.size > 512) preAdmissionRowAt.clear();
  }
  return true;
}

// (hop-by-hop header filtering and the proxy egress policy live in
//  egress.ts, shared with the client-gateway relay.)

export interface IngressProxyDeps {
  port: number;
  host: string;
  caDir: string;
  /**
   * Rule table (ADR-0018): ordered, first match wins — two fields per row:
   * `ingress` = intercept (MITM) / passthrough (blind tunnel) / reject,
   * `egress` = direct / proxy / auto. Loopback is always passthrough. Boot snapshot —
   * `liveIngressProxy` (when provided) wins per request, so a console save
   * hot-applies.
   */
  rules?: IngressProxyRule[];
  /**
   * Interception posture boot snapshot (ADR-0018 Revision 4) — "claims" (default)
   * decrypts only plugin-claimed hosts and specific `ingress: intercept` rows,
   * "all" is the machine-wide audit posture. `liveIngressProxy` wins per request.
   */
  interceptPosture?: InterceptPosture;
  /**
   * Concurrent inbound socket cap; sockets opened past it are destroyed. Boot
   * snapshot — `liveIngressProxy` (when provided) wins per socket.
   */
  maxConnections?: number;
  /**
   * Live `ingressProxy` config reader (the hot-apply runtime ref). When
   * present, `rules` is re-read per request — console saves take effect without
   * a gateway restart. Port/host/CA stay boot-frozen (they shape the listening
   * socket and cert material).
   */
  liveIngressProxy?: () => IngressProxyConfig | undefined;
  /** Boot snapshot of raw TCP/UDP forwarding switches (`liveIngressProxy` wins per request). */
  forward?: IngressForwardConfig;
  /** Returns true when the request was fully handled (intercepted). */
  intercept: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>;
  log?: (msg: string) => void;
  /**
   * Extra TLS options for an upstream TLS client we originate (the transparent
   * h2 forward and the Upgrade relay). Production leaves this unset — the
   * system trust store validates real upstream certificates; tests inject a
   * local CA so those transports can be exercised against a real TLS server.
   */
  upstreamTls?: H2UpstreamTls;
  /**
   * LRU bound on cached per-host TLS terminators (tests shrink it so eviction
   * is observable in a few connections); default MAX_HOST_TERMINATORS.
   */
  maxHostTerminators?: number;
  /**
   * Admission-ledger sweep interval (tests shrink it so a leaked slot is
   * observable immediately); default INGRESS_PROXY_ADMISSION_SWEEP_MS.
   */
  admissionSweepMs?: number;
  /**
   * Silence after which an admitted socket is reclaimable WHILE THE CAP IS FULL;
   * default INGRESS_PROXY_STALE_TUNNEL_MS. Never a policy timeout — a quiet
   * tunnel only loses its slot when the alternative is refusing a live client.
   */
  staleTunnelMs?: number;
  /**
   * A spliced tunnel that relays no byte at all for this long is closed on both
   * sides (tests shrink it); default INGRESS_PROXY_ABANDONED_TUNNEL_MS.
   */
  abandonedTunnelMs?: number;
  /**
   * A tunnel that half-closed and never finished tearing down is destroyed on
   * both sides after this long (tests shrink it); default
   * INGRESS_PROXY_STALE_TUNNEL_MS. It finishes a teardown that has started —
   * it never times out a live idle tunnel.
   */
  halfCloseReapMs?: number;
  /**
   * Wall-clock ceiling on one proxied response relay (tests shrink it so the
   * abandoned-relay reclaim is observable); default INGRESS_PROXY_MAX_EXCHANGE_MS.
   */
  maxExchangeMs?: number;
  /**
   * Map a request path to the protocol surface that serves it
   * (`detectSurface` from `surfaces/table.ts`). INJECTED rather than imported:
   * the registry pulls the surface modules, and those reach `config/index.ts`
   * → the plugin host → THIS module, so a static import here closes a load-time
   * cycle — with a surface module as the entry, `table.ts` then reads
   * `responsesSurface` before its own module body finished (TDZ crash). The MITM
   * `Expect: 100-continue` refusal needs it only to answer in the surface's own
   * envelope; unset, the expectation is honoured and the body gate decides.
   */
  detectSurface?: (url: string) => ProtocolSurface | null | undefined;
}

export interface IngressProxyHandle {
  port: number;
  /** Loopback SOCKS5 listener port (CONNECT + UDP ASSOCIATE). */
  socksPort?: number;
  caCertPem: string;
  /** Live inbound-socket count (the `maxConnections` accounting; tests use it). */
  activeConnections(): number;
  close(): Promise<void>;
}

/**
 * One decrypted exchange's upstream target. Exported because client-gateway
 * plugins relay their claimed hosts through the SAME transport (`forwardTo` /
 * `forwardH2`) — a plugin must never dial an origin itself, or the rule
 * table's egress and ADR-0019's upstream trust would be silently bypassed.
 */
export interface ForwardTarget {
  host: string;
  port: number;
  path: string;
  secure: boolean;
  /** Access-log tap (non-intercepted forwards only); undefined = no capture. */
  tap?: AccessTap;
  /**
   * Body bytes already consumed by a failed h2 relay attempt (h2-forward.ts).
   * Written upstream BEFORE the live pipe so the h1 fallback never loses the
   * head of the body.
   */
  preface?: { chunks: Buffer[]; ended: boolean };
  /**
   * Wall-clock ceiling for this response relay (default
   * INGRESS_PROXY_MAX_EXCHANGE_MS). Tests shrink it; a tunnel whose client died
   * mid-stream is otherwise undetectable — see `pipeUpResponse`.
   */
  maxExchangeMs?: number;
}

/**
 * Response relays currently streaming to a client. The descriptor leak this ADR
 * revision fixes was invisible from outside (the operator could see the sockets
 * but not who owned them), so the count is exported: the console status surface
 * and the teardown tests both read it.
 */
const OPEN_ORIGIN_CALLS = new Set<http.IncomingMessage>();

/** How many proxied response relays are open right now (0 = nothing to reap). */
export function openOriginCallCount(): number {
  return OPEN_ORIGIN_CALLS.size;
}

/** Split a `host[:port]` header value (bracketed IPv6 supported). */
function splitHostPort(value: string, defaultPort: number): { host: string; port: number } {
  const raw = (value || '').trim();
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    const host = raw.slice(1, end);
    const rest = raw.slice(end + 1);
    return { host, port: rest.startsWith(':') ? parseInt(rest.slice(1), 10) || defaultPort : defaultPort };
  }
  const colon = raw.lastIndexOf(':');
  // Exactly one colon ⇒ host:port; a bare IPv6 literal (several colons) has none.
  if (colon > 0 && raw.indexOf(':') === colon) {
    return { host: raw.slice(0, colon), port: parseInt(raw.slice(colon + 1), 10) || defaultPort };
  }
  return { host: raw, port: defaultPort };
}

/**
 * The canonical spelling of a host for an `:authority` / `Host` value: the
 * default HTTPS port is implicit, any other port is kept, and an IPv6 literal
 * is bracketed. Mirrors the upstream rebuild in `h2-forward.ts` (`authorityOf`)
 * so the value a gateway plugin reads matches the one the relay forwards.
 */
function authoritySpelling(host: string, port: number): string {
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return port === 443 ? bracketed : `${bracketed}:${port}`;
}

/** One cached per-host TLS terminator (listening loopback socket + its port). */
interface HostTerminator {
  srv: tls.Server;
  port: number;
  /** `draining` = evicted from the LRU, still accepting the CONNECT already in flight. */
  state: 'live' | 'draining';
}

/**
 * The CONNECT authority an intercepted connection was opened for. Carried from
 * the CONNECT admission through the terminator into the inner request so the
 * upstream target keeps the client's port even when the request head omits it.
 */
interface MitmTarget {
  host: string;
  port: number;
  /**
   * Close the CLIENT transport for this connection.
   *
   * Needed because Bun's `res.socket.end()` on the inner http server is a no-op
   * for the loopback connection (verified 1.3.14: `writable` does not even
   * flip, the peer never sees FIN), so an error envelope written through the
   * inner server would otherwise leave the client's TLS session open — every
   * non-streaming client hangs on a response it already received in full.
   */
  abort: () => void;
}

/** Per-response slot carrying the connection's abort hook to `proxyFail`. */
const MITM_ABORT = Symbol('ocr.ingressProxy.mitmAbort');

/** One origin-form request head that carries an `Upgrade:` handshake. */
interface UpgradeHead {
  method: string;
  path: string;
  host: string;
  port: number;
  headers: http.IncomingHttpHeaders;
}

/**
 * Parse a request head that carries an `Upgrade:` handshake, else null.
 *
 * The head is read off the DECRYPTED stream (see `relayUpgrade` for why the
 * runtime's own upgrade event cannot be used). Only the target and the method
 * are extracted — the head itself is relayed byte-verbatim, so nothing about
 * the handshake (subprotocols, extensions, cookies) is ever re-serialized.
 */
function parseUpgradeHead(head: string, defaultPort: number): UpgradeHead | null {
  const lines = head.split('\r\n');
  const requestLine = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(lines[0] ?? '');
  if (!requestLine) return null;
  const headers: http.IncomingHttpHeaders = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  const upgrade = headers.upgrade;
  const connection = headers.connection;
  const hostHeader = headers.host;
  if (!upgrade || !connection || !hostHeader) return null;
  const tokens = String(connection).toLowerCase().split(',').map((v) => v.trim());
  if (!tokens.includes('upgrade')) return null;
  // Same port precedence as the request path (ADR-0018 §3a): an explicit Host
  // port > the CONNECT authority's port > 443. A WebSocket client sends the
  // plain host name, so defaulting to 443 sent an upgrade for a non-443 target
  // to the wrong port.
  const { host, port } = splitHostPort(String(hostHeader), defaultPort);
  if (!host) return null;
  return { method: requestLine[1], path: requestLine[2], host, port, headers };
}

/** Send the request body upstream: the h2 relay's captured preface first (if
 *  any), then the live stream. With a tap, chunks tee into the access log
 *  alongside the upstream writes (both consumers see every chunk).
 *
 *  A preface can be up to `GATEWAY_MAX_BODY_BYTES` (32 MiB, h2-forward.ts), so it is written
 *  under backpressure: the old loop queued every chunk regardless of
 *  `write()` returning false, spiking the outgoing buffer by the whole body. */
function pumpRequestBody(
  req: http.IncomingMessage,
  upstream: http.ClientRequest,
  tap?: AccessTap,
  preface?: { chunks: Buffer[]; ended: boolean }
): void {
  if (!preface) {
    if (tap) req.on('data', (d: Buffer) => tap.onReqChunk(d));
    req.pipe(upstream);
    req.on('error', () => {
      try {
        upstream.destroy();
      } catch {}
    });
    return;
  }

  // Keep the live listener attached even while the preface drains: a paused
  // stream does not restart itself, and Bun's h1 body may emit before the
  // preface has been flushed. Chunks queue behind the preface to keep order.
  const queue = [...preface.chunks];
  let head = 0;
  let ended = preface.ended;
  let blocked = false;
  let upstreamEnded = false;
  const flush = (): void => {
    if (blocked) return;
    while (head < queue.length) {
      const chunk = queue[head];
      tap?.onReqChunk(chunk);
      const ok = upstream.write(chunk);
      head += 1;
      if (!ok) {
        blocked = true;
        req.pause();
        upstream.once('drain', () => {
          blocked = false;
          req.resume();
          flush();
        });
        return;
      }
    }
    queue.length = 0;
    head = 0;
    if (ended && !upstreamEnded) {
      upstreamEnded = true;
      upstream.end();
    }
  };
  req.on('data', (chunk: Buffer) => {
    queue.push(chunk);
    flush();
  });
  req.on('end', () => {
    ended = true;
    flush();
  });
  req.on('error', () => {
    try {
      upstream.destroy();
    } catch {}
  });
  flush();
}

/** Pipe the upstream response to the client, teeing chunks into the tap. */
function pipeUpResponse(
  up: http.IncomingMessage,
  res: http.ServerResponse,
  req: http.IncomingMessage,
  tap?: AccessTap,
  maxExchangeMs: number = INGRESS_PROXY_MAX_EXCHANGE_MS
): void {
  if (tap) up.on('data', (d: Buffer) => tap.onResChunk(d));
  // A client that goes away mid-response must take the origin connection with it.
  // Without this the upstream socket stays ESTABLISHED for the life of the
  // process: the peer is a loopback hop (or a keep-alive origin) that never
  // times out on its own. Measured on Windows/Bun 1.3.14: one dead loopback
  // PAIR per client killed mid-stream, still there 12s later and after the
  // proxy handle was closed.
  //
  // Bun does NOT emit `res` 'close' when the peer dies (verified), so the two
  // signals used here are the ones that DO fire: `req` 'aborted', and — for a
  // stream that keeps producing — the client socket's own state checked as
  // chunks arrive (a killed peer leaves `destroyed`/`readyState: 'closed'`
  // behind even though no response event arrives). `writableFinished` keeps a
  // normally completed exchange alone: a finished response on a keep-alive
  // socket is not an abandoned one.
  const abortUpstream = (): void => {
    if (res.writableFinished) return;
    // Destroying the UPSTREAM connection is always safe (it is this exchange's own
    // socket, never the client's). Only the socket-STATE probe below has to skip
    // an h2 client, where `res.socket` is the multiplexed session shared by every
    // stream on it.
    try {
      up.destroy();
    } catch {}
  };
  req.once('aborted', abortUpstream);
  res.once('close', abortUpstream);
  const h2Client = Boolean((res as unknown as { stream?: unknown }).stream);
  up.on('data', () => {
    if (h2Client) return;
    const sock = res.socket as unknown as { destroyed?: boolean; readyState?: string } | null;
    if (sock && (sock.destroyed === true || sock.readyState === 'closed')) abortUpstream();
  });
  // The bound that does not depend on any signal arriving. Measured on Bun
  // 1.3.14: a killed client leaves the inner connection with `res.socket.destroyed ===
  // false, readyState: 'open'` and no event at all, while the origin keeps
  // producing — so both the event hooks above AND the state check are silent,
  // and the origin socket stays ESTABLISHED for the life of the process. Far
  // above any legitimate exchange (a long LLM stream is minutes); it only ever
  // closes a connection that already outlived it.
  OPEN_ORIGIN_CALLS.add(up);
  const exchangeCap = setTimeout(abortUpstream, maxExchangeMs);
  (exchangeCap as unknown as { unref?: () => void }).unref?.();
  const clearCap = (): void => {
    clearTimeout(exchangeCap);
    OPEN_ORIGIN_CALLS.delete(up);
  };
  up.once('end', clearCap);
  up.once('close', clearCap);
  up.once('error', clearCap);
  up.pipe(res);
}

/**
 * Relay one decrypted exchange upstream on the h1 transport (direct or through the
 * outbound proxy), tapping both directions when a tap is given. Gateway
 * plugins call this through the host SDK so transport policy lives in core.
 */
export function forwardTo(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  t: ForwardTarget,
  upstreamTls: UpstreamTlsOptions
): Promise<void> {
  const egress = resolveDialEgress(t.host);
  if (egress.via === 'blocked') {
    t.tap?.finish(502, undefined, `egress unavailable (${egress.reason})`);
    proxyFail(res, 502, egressBlockedMessage(egress.reason));
    return Promise.resolve();
  }
  const proxyUrl = egress.via === 'proxy'
    ? egress.url
    : egress.via === 'direct' ? egress.bypassUrl : undefined;
  if (proxyUrl) {
    return t.secure
      ? forwardSecureViaProxy(req, res, t, proxyUrl, upstreamTls)
      : forwardPlainViaProxy(req, res, t, proxyUrl);
  }
  return forwardDirect(req, res, t, upstreamTls);
}

/**
 * Enable the kernel probe on an upstream socket (see `INGRESS_PROXY_KEEPALIVE_MS`).
 * A relayed response has no application-level idle timeout — an SSE stream that has
 * gone quiet is indistinguishable from one between tokens — so the peer that
 * disappeared without FIN/RST is reaped by TCP keepalive instead. Failure is
 * non-fatal: some injected test sockets are not real handles.
 */
/**
 * The synthetic error our hang guard destroys a request with. It carries a CODE
 * so `describeUpstreamFailure` classifies it as a timeout (504) without string
 * matching a message that any future edit could reword.
 */
function hangGuardError(): Error & { code: string } {
  const err = new Error('upstream timeout') as Error & { code: string };
  err.code = UPSTREAM_TIMEOUT_CODE;
  return err;
}

function enableUpstreamKeepalive(req: http.ClientRequest): void {
  req.on('socket', (s) => {
    try {
      s.setKeepAlive(true, INGRESS_PROXY_KEEPALIVE_MS);
    } catch {}
  });
}

function forwardDirect(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  t: ForwardTarget,
  upstreamTls: UpstreamTlsOptions
): Promise<void> {
  return new Promise((resolve) => {
    const transport = t.secure ? https : http;
    const upstream = transport.request(
      {
        host: t.host,
        port: t.port,
        method: req.method,
        path: t.path,
        headers: filterHeaders(req.headers),
        ...(t.secure ? { ...upstreamServernameOption(t.host), ...(upstreamTls.opts || {}) } : {}),
      } as https.RequestOptions,
      (up) => {
        // Headers arrived — the request is alive; clear the hang-protection
        // timer so long-lived streams (SSE direct forwards) are never killed.
        // Keepalive is what still reaps a half-dead peer (see relay.ts).
        upstream.setTimeout(0);
        res.writeHead(up.statusCode || 502, filterHeaders(up.headers as http.IncomingHttpHeaders));
        pipeUpResponse(up, res, req, t.tap, t.maxExchangeMs);
        up.on('end', () => {
          t.tap?.finish(up.statusCode, up.headers);
          resolve();
        });
        up.on('error', () => {
          try {
            res.destroy();
          } catch {}
          t.tap?.finish(up.statusCode, up.headers, 'upstream error mid-response');
          resolve();
        });
      }
    );
    enableUpstreamKeepalive(upstream);
    // Hang protection: a blackholed upstream (packets dropped, no RST — e.g. a
    // blocked host) would otherwise stall the client forever. Applies only
    // until response headers arrive.
    upstream.setTimeout(INGRESS_PROXY_HANG_TIMEOUT_MS, () => {
      upstream.destroy(hangGuardError());
    });
    upstream.on('error', (err: any) => {
      const failure = describeUpstreamFailure(err);
      t.tap?.finish(undefined, undefined, failure.note);
      proxyFail(res, failure.status, failure.message);
      resolve();
    });
    pumpRequestBody(req, upstream, t.tap, t.preface);
  });
}


/**
 * The admission gate's refusal body, spelled ONCE (ADR-0018 §3): every transport
 * that answers 403 for a `reject` row — plain proxy, intercepted inner server,
 * client-gateway relay — says exactly this.
 */
export const RULE_REJECTED_MESSAGE = 'Ingress proxy: host rejected by rule';

/**
 * Answer with an error envelope and CLOSE the connection.
 *
 * `Connection: close` is not decoration: on Bun an error answer written through
 * the MITM inner server left the client's TLS session open (verified 1.3.14), so
 * a client that waits for the stream to end — every non-streaming HTTP client —
 * hung on a response it had already received in full. An error envelope is
 * terminal; the connection must say so.
 */
export function proxyFail(res: http.ServerResponse, code: number, msg: string): void {
  try {
    if (!res.headersSent) {
      res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
    }
    res.end(msg);
    // An error envelope is terminal: close the client transport. On the MITM
    // transport the only working handle is the terminator's abort hook (the inner
    // server's `res.socket.end()` is inert on Bun); on the plain-proxy transport the
    // socket is ours to end. Never touch the h2 session socket — it is
    // multiplexed, and the stream's own end is the answer; the h2 guard must
    // run BEFORE the abort hook, which end()s the whole session.
    // Runtime-attached fields the declared `res` type cannot express.
    const resExt = res as unknown as { stream?: unknown; [MITM_ABORT]?: () => void };
    if (Boolean(resExt.stream)) return;
    const abort = resExt[MITM_ABORT];
    if (abort) {
      abort();
      return;
    }
    const endSocket = (): void => {
      try {
        if (res.socket && !res.socket.destroyed) res.socket.end();
      } catch {}
    };
    // After 'finish', not right after `end()`: the envelope must be on the wire
    // before the socket closes, or the client sees a truncated body.
    if (res.writableFinished) endSocket();
    else res.once('finish', endSocket);
  } catch {}
}
/**
 * HTTPS target via an outbound HTTP proxy: CONNECT tunnel → one-shot loopback
 * relay → https.request over the relay (TLS runs end-to-end through the
 * tunnel, so the real target certificate is what gets validated).
 */
function forwardSecureViaProxy(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  t: ForwardTarget,
  proxyUrl: string,
  upstreamTls: UpstreamTlsOptions,
  attempt = 0
): Promise<void> {
  // ES2022 lib here has no Promise.withResolvers; the executor form is the
  // only way to keep `resolve` for the retry re-entry.
  return new Promise<void>((resolve) => {
  // One relay attempt. `retry` re-enters this function with attempt + 1; the
  // returned promise settles exactly once, from whichever attempt finishes.
  const relayOnce = (): void => {
    // The request stream is consumed ONLY once the origin connection is secure: a
    // retry re-reads `req` from wherever it stands, and a chunk already handed
    // to a dying TLS socket cannot be rewound. Deferring the pump makes
    // "nothing reached the origin" and "nothing left the client" the same
    // fact, so `sentBytes === 0` really is replay-safe. (The outbound proxy's
    // usual failure — a tunnel closed right after CONNECT — dies before
    // `secureConnect`, so this is exactly the case the retry exists for.)
    let originSecure = false;
    let pumping = false;
    let sentBytes = 0;
    // Assigned once the request path exists (below); the relay's connection
    // handler reads it to start the pump when the origin answers the handshake.
    let startPump: () => void = () => {};
    const countingTap: AccessTap = {
      onReqChunk: (chunk: Buffer) => {
        if (originSecure) sentBytes += chunk.length;
        t.tap?.onReqChunk(chunk);
      },
      onResChunk: (chunk: Buffer) => t.tap?.onResChunk(chunk),
      finish: (status, headers, note) => t.tap?.finish(status, headers, note),
    };
    const retry = (err: unknown): boolean => {
      // A started pump means the client stream may already be partly consumed
      // (and, on the h2 preface path, still has live listeners attached to
      // it) — never replay that, even when no byte reached the origin.
      if (pumping) return false;
      if (!shouldRetryOriginAttempt(err, { headersSent: res.headersSent, sentBytes, attempts: attempt })) return false;
      // Do NOT finish the tap here: `AccessTap.finish` appends one ledger row,
      // and the retry attempt completes the SAME tap (nothing was tapped yet —
      // the pump never started). Finishing here would leave a ghost failed row
      // beside the real one for a single exchange.
      void forwardSecureViaProxy(req, res, t, proxyUrl, upstreamTls, attempt + 1).then(resolve);
      return true;
    };
    openViaProxy(proxyUrl, t.host, t.port)
      .then((pipeSock) => {
        const relay = net.createServer((c) => {
          // A retry tears the tunnel down mid-handshake; an unhandled error on
          // the loopback connection would crash the process instead of failing the
          // attempt.
          c.on('error', () => c.destroy());
          c.pipe(pipeSock);
          pipeSock.pipe(c);
          // A TLS server speaks first (ServerHello), so the first byte back
          // through the tunnel proves the origin connection is live. This is the only
          // liveness signal Bun offers — see the pump comment below.
          pipeSock.once('data', (_d: Buffer) => {
            originSecure = true;
            startPump();
          });
        });
        const cleanup = (): void => {
          try {
            relay.close();
          } catch {}
          try {
            pipeSock.destroy();
          } catch {}
        };
        // While listen() is retrying an ephemeral-port collision the tunnel is
        // still healthy and must stay open. Only runtime errors after a
        // successful bind tear down the relay; bind exhaustion is handled once,
        // below, with an honest LOCAL error rather than blaming the proxy.
        let relayReady = false;
        relay.on('error', () => {
          if (relayReady) cleanup();
        });
        void listen(relay).then(() => {
          relayReady = true;
          const relayPort = (relay.address() as net.AddressInfo).port;
          const upstream = https.request(
            {
              host: '127.0.0.1',
              port: relayPort,
              method: req.method,
              path: t.path,
              headers: filterHeaders(req.headers),
              ...upstreamServernameOption(t.host),
              ...(upstreamTls.opts || {}),
            } as https.RequestOptions,
            (up) => {
              upstream.setTimeout(0);
              res.writeHead(up.statusCode || 502, filterHeaders(up.headers as http.IncomingHttpHeaders));
              pipeUpResponse(up, res, req, t.tap, t.maxExchangeMs);
              up.on('end', () => {
                t.tap?.finish(up.statusCode, up.headers);
                cleanup();
                resolve();
              });
              up.on('error', () => {
                try {
                  res.destroy();
                } catch {}
                t.tap?.finish(up.statusCode, up.headers, 'upstream error mid-response');
                cleanup();
                resolve();
              });
            }
          );
          // Nothing is read from `req` until the origin TLS connection is LIVE, so a
          // retry sees the request untouched. Bun cannot prove liveness from
          // the socket: it hands `https.request` a plain net.Socket that reports
          // `connecting === false` on a brand-new connection and never emits
          // `secureConnect` (verified on 1.3.14), so a socket-state gate always
          // takes its eager branch and consumes the client body into a tunnel
          // that never completed the handshake — the exact mis-replay the retry
          // exists to prevent. The loopback relay sees the tunnel's raw bytes
          // instead: a TLS server always speaks first (ServerHello), so the
          // first byte back through `pipeSock` proves the connection is live.
          // `req` has no listener until then; an inbound abort in that window
          // must not surface as an unhandled 'error'.
          req.on('error', () => {
            try {
              upstream.destroy();
            } catch {}
          });
          startPump = (): void => {
            if (pumping) return;
            pumping = true;
            pumpRequestBody(req, upstream, countingTap, t.preface);
          };
          upstream.on('socket', (sock) => {
            // Node: a fresh connection exposes `connecting` + `secureConnect`;
            // a socket reused from the keep-alive pool is already secure.
            if (sock.connecting) {
              sock.once('secureConnect', () => {
                originSecure = true;
                startPump();
              });
            } else if (sock instanceof tls.TLSSocket) {
              originSecure = true;
              startPump();
            }
            // Bun's plain net.Socket matches neither branch; the relay's
            // first-byte gate (above) is its liveness signal.
          });
          enableUpstreamKeepalive(upstream);
          // Bun's https.request does NOT open the connection (or send the TLS
          // ClientHello) until the request stream is written — it only emits
          // 'socket'. With the pump deferred until the handshake is live that is
          // a deadlock: no bytes written → no handshake → no first byte back → the
          // pump never starts. flushHeaders() kicks the connection WITHOUT
          // consuming `req`, so the pump can stay deferred (replay-safe) and Bun
          // still starts TLS. Node connects at request creation anyway, so this is
          // a no-op there beyond writing the head it was about to write.
          try {
            upstream.flushHeaders();
          } catch {}
          upstream.setTimeout(INGRESS_PROXY_HANG_TIMEOUT_MS, () => {
            upstream.destroy(hangGuardError());
          });
          upstream.on('error', (err: unknown) => {
            if (retry(err)) {
              cleanup();
              return;
            }
            const failure = describeUpstreamFailure(err, { proxied: true });
            t.tap?.finish(undefined, undefined, failure.note);
            proxyFail(res, failure.status, failure.message);
            cleanup();
            resolve();
          });
        }).catch((err: unknown) => {
          cleanup();
          const label = failureLabel(err);
          t.tap?.finish(undefined, undefined, `local relay listen failed: ${label}`);
          proxyFail(res, 502, `Ingress proxy: local relay listen failed (${label})`);
          resolve();
        });
      })
      .catch((err: unknown) => {
        // Same rule for the CONNECT itself: nothing was written, so one fresh
        // tunnel is safe. Otherwise report the outbound-proxy class distinctly.
        if (retry(err)) return;
        t.tap?.finish(undefined, undefined, `outbound proxy connect failed: ${failureLabel(err)}`);
        proxyFail(res, 502, `Ingress proxy: outbound proxy connection failed (${failureLabel(err)})`);
        resolve();
      });
  };
  relayOnce();
  });
}

/**
 * Plain-HTTP target via an outbound proxy.
 *   - `http` / `https` proxy: absolute-URI request form (TLS to the proxy for
 *     `https://`, so the proxy hop itself is encrypted and validated)
 *   - `socks5` proxy: SOCKS5 CONNECT then HTTP/1.1 over the tunnel (no
 *     absolute-URI form is defined for a SOCKS proxy)
 */
function forwardPlainViaProxy(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  t: ForwardTarget,
  proxyUrl: string
): Promise<void> {
  return new Promise((resolve) => {
    const p = parseProxy(proxyUrl);
    if (!p) {
      // The egress resolved to `proxy` (an endpoint was configured) but this transport
      // cannot parse it. Falling back to a direct dial would put the client's
      // real address on traffic the operator asked to proxy — the same silent
      // leak the host axle refuses everywhere else. Answer 502 instead.
      t.tap?.finish(undefined, undefined, 'outbound proxy url unparseable');
      proxyFail(res, 502, EGRESS_UNAVAILABLE_MESSAGE);
      resolve();
      return;
    }
    if (p.scheme === 'socks5') {
      openViaProxy(proxyUrl, t.host, t.port)
        .then((tunnelSock) => {
          const headers = filterHeaders(req.headers);
          const upstream = http.request(
            {
              host: t.host,
              port: t.port,
              method: req.method,
              path: t.path,
              headers,
              agent: false,
              createConnection: () => tunnelSock,
            } as http.RequestOptions,
            (up) => {
              upstream.setTimeout(0);
              res.writeHead(up.statusCode || 502, filterHeaders(up.headers as http.IncomingHttpHeaders));
              pipeUpResponse(up, res, req, t.tap, t.maxExchangeMs);
              up.on('end', () => {
                t.tap?.finish(up.statusCode, up.headers);
                resolve();
              });
              up.on('error', () => {
                try {
                  res.destroy();
                } catch {}
                t.tap?.finish(up.statusCode, up.headers, 'upstream error mid-response');
                resolve();
              });
            }
          );
          enableUpstreamKeepalive(upstream);
          upstream.setTimeout(INGRESS_PROXY_HANG_TIMEOUT_MS, () => {
            upstream.destroy(hangGuardError());
          });
          upstream.on('error', (err: any) => {
            const failure = describeUpstreamFailure(err, { proxied: true });
            t.tap?.finish(undefined, undefined, failure.note);
            proxyFail(res, failure.status, failure.message);
            resolve();
          });
          pumpRequestBody(req, upstream, t.tap, t.preface);
        })
        .catch((err: unknown) => {
          const failure = describeUpstreamFailure(err, { proxied: true });
          t.tap?.finish(undefined, undefined, `outbound proxy connect failed: ${failureLabel(err)}`);
          proxyFail(res, failure.status, failure.message);
          resolve();
        });
      return;
    }
    const headers = filterHeaders(req.headers);
    if (p.auth) headers['proxy-authorization'] = p.auth;
    const transport = p.scheme === 'https' ? https : http;
    const upstream = transport.request(
      {
        host: p.host,
        port: p.port,
        method: req.method,
        path: `http://${t.host}:${t.port}${t.path}`,
        headers,
        ...(p.scheme === 'https' ? upstreamServernameOption(p.host) : {}),
      } as https.RequestOptions,
      (up) => {
        upstream.setTimeout(0);
        res.writeHead(up.statusCode || 502, filterHeaders(up.headers as http.IncomingHttpHeaders));
        pipeUpResponse(up, res, req, t.tap, t.maxExchangeMs);
        up.on('end', () => {
          t.tap?.finish(up.statusCode, up.headers);
          resolve();
        });
        up.on('error', () => {
          try {
            res.destroy();
          } catch {}
          t.tap?.finish(up.statusCode, up.headers, 'upstream error mid-response');
          resolve();
        });
      }
    );
    enableUpstreamKeepalive(upstream);
    upstream.setTimeout(INGRESS_PROXY_HANG_TIMEOUT_MS, () => {
      upstream.destroy(hangGuardError());
    });
    upstream.on('error', (err: any) => {
      const failure = describeUpstreamFailure(err, { proxied: true });
      t.tap?.finish(undefined, undefined, failure.note);
      proxyFail(res, failure.status, failure.message);
      resolve();
    });
    pumpRequestBody(req, upstream, t.tap, t.preface);
  });
}

export async function createIngressProxyServer(deps: IngressProxyDeps): Promise<IngressProxyHandle> {
  const log = deps.log ?? (() => {});
  // The surface registry seam is optional only so tests can boot the proxy
  // without it; a production boot without it would silently lose the MITM transport
  // early 413/415, so say so once at startup rather than let it go quiet.
  if (!deps.detectSurface) log('inner 100-continue guard: no surface registry injected — header-decidable refusals fall through to the body gate');
  setLiveIngressProxy(deps.liveIngressProxy);
  setBootRules(deps.rules, deps.interceptPosture);
  setBootForward(deps.forward);
  const ca = ensureCa(deps.caDir);
  const minter = new CertMinter(ca);

  // ── inner HTTP server: parses decrypted MITM traffic, intercept-or-forward ──
  const inner = http.createServer((req, res) => {
    void handleInnerRequest(req, res, false);
  });
  // Same liveness bounds as the native transport (utils/server-liveness): an intercepted
  // client is the same kind of client, and "no bound set" was Bun's default —
  // which is how a stalled request could hold a MITM socket open forever.
  applyInboundLiveness(inner);
  /**
   * `Expect: 100-continue` admission on the MITM transports (RFC 9110 10.1.1): a body whose
   * declared length already exceeds the gateway cap is refused from the HEADERS, so
   * the client never pays for an upload we would discard. Only a target the surface
   * registry recognizes is judged -- a forward to a third-party host is not ours to
   * size-limit, and refusing one would be the proxy inventing a rule it never agreed
   * to. A caller that injected no `detectSurface` gets no early refusal here: the
   * expectation is honoured and the post-body gate still enforces the cap. The cap is the configured one (`bodyLimits.maxBytes`), read at call time so a
   * controlled restart picks the new value up without a rebuild.
   *
   * Installing these listeners suppresses the server's own delivery (verified on Bun
   * 1.3.14 and Node 24), so each transport re-dispatches when the guard says continue. The
   * h2 inner transport needs no guard: RFC 9113 8.2.2 forbids `Expect` in HTTP/2.
   */
  function mitmContinuationRoute(
    url: string,
    res: http.ServerResponse
  ): ContinueAdmissionRoute | undefined {
    const surface = deps.detectSurface?.(url);
    if (!surface) return undefined;
    const abort = (res as unknown as { [MITM_ABORT]?: () => void })[MITM_ABORT];
    return {
      capBytes: bodyLimitFor('gateway'),
      errorBody: (err) => surface.errorBody(err.statusCode, err.message, err.code),
      transport: 'mitm',
      // `res.end()` alone leaves the terminated TLS socket open on Bun, so the client
      // would sit waiting for the rest of a body nobody is reading: the refusal must
      // retire the terminator's own connection to be real.
      refuse: typeof abort === 'function' ? abort : undefined,
    };
  }
  inner.on('checkContinue', (req, res) => {
    if (!settleContinuationExpectation(req, res, (url) => mitmContinuationRoute(url, res))) {
      void handleInnerRequest(req, res, false);
    }
  });
  inner.on('clientError', (err, socket) => {
    answerClientError(socket, err, log, 'inner');
  });
  // ── h2 loopback inner (prior-knowledge h2c): the transport-complete half of
  //  the MITM transport. EVERY host may reach it (see the ALPN offer below) — h2 is
  //  not a vendor feature but the base transport of gRPC/Connect clients, and
  //  a proxy that terminates TLS must re-originate the protocol it accepted.
  //  Both transports dispatch through the same intercept chain, and the http2
  //  compatibility API mirrors the node-http req/res shape the gateway
  //  contract consumes.
  const h2Inner = http2.createServer();
  // No HTTP/1-style idle clocks here on purpose: an h2 session is multiplexed and
  // may legitimately sit open between streams, so `keepAliveTimeout`/
  // `headersTimeout` have no meaning on this listener. What DOES bound it: every
  // gateway-dispatched body is read through `readRequestBody`, which sets
  // `REQUEST_BODY_IDLE_TIMEOUT_MS` per chunk on both inner transports, and the session is
  // reaped by the CONNECT lifetime (`INGRESS_PROXY_KEEPALIVE_MS`). If a
  // session-level bound is ever wanted it is `sessionTimeout` on this factory —
  // do not reach for the HTTP/1 knobs.
  h2Inner.on('request', (req, res) => {
    void handleInnerRequest(
      req as unknown as http.IncomingMessage,
      res as unknown as http.ServerResponse,
      true
    );
  });
  h2Inner.on('sessionError', (err) => {
    log(`h2 inner session error: ${err?.message || err}`);
  });

  async function handleInnerRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    isH2: boolean
  ): Promise<void> {
    try {
      // The CONNECT authority's per-connection entry (host/port + the abort
      // hook); proxy admission carries no identity any more (ADR-0008 §3).
      const mitmTarget = mitmTargets.get(req.socket?.remotePort ?? -1);
      // h2 compatibility requests carry the target in `:authority` (there is
      // no `host` header) — accept either so gateway-declined h2 traffic can
      // still fall through to transparent forward.
      const hostHeader = String(req.headers[':authority'] || req.headers.host || '');
      // Port precedence: an explicit Host/`:authority` port > the CONNECT
      // authority's port > 443. HTTPS clients routinely omit the port from the
      // request head (they assume 443), so `CONNECT host:8443` + `Host: host`
      // used to be forwarded to 443 — a silent wrong-port forward. The CONNECT
      // port rides in on the per-connection `mitmTargets` entry (see
      // onDecryptedConnection), keyed by the loopback source port.
      const connectPort = mitmTarget?.port;
      if (mitmTarget) {
        (res as unknown as Record<symbol, () => void>)[MITM_ABORT] = mitmTarget.abort;
      }
      const { host, port } = splitHostPort(hostHeader, connectPort ?? 443);
      // Normalize the h2 `:authority` BEFORE any gateway sees it. An h2 client
      // may write the default port (`gw.test:443`), an h1 client's `Host`
      // normally omits it — without this a gateway plugin reads a different
      // host spelling per negotiated protocol and has to re-parse it. Same
      // rule as the upstream rebuild (`h2-forward.ts` `authorityOf`): 443 is
      // implicit, every other port is kept.
      if (isH2 && host && typeof req.headers[':authority'] === 'string') {
        req.headers[':authority'] = authoritySpelling(host, port);
      }
      if (await deps.intercept(req, res)) return;
      if (!host) {
        proxyFail(res, 400, 'Ingress proxy: missing Host header');
        return;
      }
      const tap = createAccessTap({
        host,
        port,
        method: req.method,
        path: req.url || '/',
        wire: isH2 ? 'h2' : String(req.headers.upgrade ?? '').toLowerCase().includes('websocket') ? 'ws' : 'h1',
        // h2 pseudo-headers are transport framing, not wire headers — the row
        // already carries host/method/path from them.
        requestHeaders: isH2
          ? (Object.fromEntries(
              Object.entries(req.headers).filter(([k]) => !k.startsWith(':'))
            ) as http.IncomingHttpHeaders)
          : req.headers,
      });
      const target: ForwardTarget = {
        host,
        port,
        path: req.url || '/',
        secure: true,
        tap,
        maxExchangeMs: deps.maxExchangeMs,
      };
      // Rule admission on the MITM transport: the inner Host can differ from the
      // CONNECT target, so the same gate runs here (403 lands in the ledger).
      if (isRuleRejected(host)) {
        tap?.finish(403, undefined, 'rejected by rule');
        proxyFail(res, 403, RULE_REJECTED_MESSAGE);
        return;
      }
      // Protocol fidelity: an h2 client is answered upstream over h2 (gRPC and
      // Connect cannot survive an h1 hop). `forwardH2` reports false when the
      // upstream is not h2 — nothing has reached the client at that point, so
      // the h1 forwarder takes over (ADR-0017 §3).
      const upstreamTls = resolveUpstreamTls(deps.upstreamTls);
      if (isH2) {
        const relay = await forwardH2(req, res, target, upstreamTls);
        if (relay.owned) return;
        target.preface = relay.preface;
      }
      await forwardTo(req, res, target, upstreamTls);
    } catch {
      proxyFail(res, 502, 'Ingress proxy error');
    }
  }

  // ── per-host TLS terminators (explicit certs; SNICallback unsupported on Bun) ──
  // EVERY host advertises h2; the ORDER is what differs. Bun honours the
  // SERVER's preference (verified: server ['http/1.1','h2'] + client
  // ['h2','http/1.1'] negotiates http/1.1), so:
  //   * unclaimed host  → ['http/1.1','h2']: dual-offer clients (curl, browsers,
  //     most SDKs) keep the h1 path untouched, while h2-only clients
  //     (gRPC/Connect — Cursor included) get h2 instead of a broken h1
  //     downgrade. h1 interception therefore has ZERO regression surface.
  //   * gateway-claimed host → ['h2','http/1.1']: the plugin wants h2 even
  //     from dual-offer clients (it speaks the vendor's h2 wire).
  // The negotiated protocol is only a hint — the preface sniff below is the
  // authority. Ports are assigned at the bottom (before any CONNECT arrives).
  let innerH1Port = 0;
  let innerH2Port = 0;
  // Per-host terminators, LRU-bounded (see MAX_HOST_TERMINATORS): insertion
  // order IS the LRU order — a hit re-inserts. Eviction closes the listener
  // only, never an established connection (server.close stops accepting).
  const terminators = new Map<string, HostTerminator>();
  const pendingTerminators = new Map<string, Promise<HostTerminator>>();
  /**
   * Evicted terminators still finishing their grace window (see
   * evictTerminators). Bounded: the whole point of the LRU is a finite fd
   * budget, so draining may not become a second unbounded cache.
   */
  const drainingTerminators = new Map<string, HostTerminator>();
  /**
   * Per-connection CONNECT authority, keyed by the loopback source port of the
   * connection this proxy dials into the inner server (= the inner server's
   * `remotePort`). Entries live exactly as long as their connection.
   */
  const mitmTargets = new Map<number, MitmTarget>();

  function hostTlsPort(host: string, targetPort: number): Promise<number> {
    const h2First = listGatewayHosts().has(host);
    // Cache by host + CONNECT port + ALPN mode: a runtime gateway install flips
    // a host's ALPN order, and a second CONNECT to another port of the same
    // host needs its own authority context. There is no identity to partition
    // by — proxy admission carries none (ADR-0008 §3).
    const cacheKey = `${host}:${targetPort}|${h2First ? 'gateway' : 'plain'}`;
    const live = terminators.get(cacheKey);
    if (live) {
      terminators.delete(cacheKey);
      terminators.set(cacheKey, live);
      return Promise.resolve(live.port);
    }
    const inflight = pendingTerminators.get(cacheKey);
    if (inflight) return inflight.then((t) => t.port);
    const created = createTerminator(host, targetPort, h2First, cacheKey).then(
      (t) => {
        pendingTerminators.delete(cacheKey);
        return t;
      },
      (err) => {
        // Never cache a FAILED creation — a transient listen error (e.g. an
        // ephemeral-port collision) must not permanently degrade this host to
        // the blind-tunnel fallback; the next connection retries from scratch.
        pendingTerminators.delete(cacheKey);
        throw err;
      }
    );
    pendingTerminators.set(cacheKey, created);
    return created.then((t) => t.port);
  }

  function createTerminator(
    host: string,
    targetPort: number,
    h2First: boolean,
    cacheKey: string
  ): Promise<HostTerminator> {
    return new Promise<HostTerminator>((resolve, reject) => {
      const { key, cert } = minter.get(host);
      const target: Omit<MitmTarget, 'abort'> = { host, port: targetPort };
      let clientErrorLoggedAt = 0;
      /** One ledger row per dedupe window for a client that never got a request through. */
      const reportClientFailure = (reason: string): void => {
        const now = Date.now();
        if (now - clientErrorLoggedAt < CLIENT_TLS_ERROR_DEDUPE_MS) return;
        clientErrorLoggedAt = now;
        recordProxyConnect({ host, port: targetPort, note: `connect (${reason})` });
      };
      const srv = tls.createServer(
        { key, cert, ALPNProtocols: h2First ? ['h2', 'http/1.1'] : ['http/1.1', 'h2'] },
        (tlsSock) => onDecryptedConnection(tlsSock, target, reportClientFailure)
      );
      // A client that REJECTS our leaf (certificate pinning, a missing CA in its
      // trust store) fails inside the handshake and never sends a request, so
      // this is the only place that failure is visible. The operator's question
      // is always "why does this app not work through the proxy" — a console
      // log line nobody tails is not an answer, so it lands in the ledger.
      //
      // Bun 1.3.14 does NOT emit `tlsClientError` when the client rejects the
      // certificate (verified: the server sees `secureConnection` and then a
      // bare socket close), so the abort is also caught on the decrypted stream
      // (see onDecryptedConnection). Both paths share this dedupe: a pinned
      // client retries in a tight loop and would otherwise evict every real row
      // from the ring.
      srv.on('tlsClientError', (e: any) => {
        const message = String(e?.message || e);
        log(`tlsClientError ${host}:${targetPort}: ${message}`);
        reportClientFailure(`client TLS handshake failed: ${message}`);
      });
      // Do not reject on the FIRST transient EADDRINUSE: listen() owns bind
      // errors until the port is live, then this listener keeps later runtime
      // errors observable without turning them into unhandled events.
      void listen(srv).then(() => {
        srv.on('error', (err: unknown) => {
          log(`terminator runtime error ${host}:${targetPort}: ${failureLabel(err)}`);
        });
        const terminator: HostTerminator = {
          srv,
          port: (srv.address() as net.AddressInfo).port,
          state: 'live',
        };
        terminators.set(cacheKey, terminator);
        evictTerminators();
        resolve(terminator);
      }, reject);
    });
  }

  /**
   * Retire the LRU tail into a DRAINING set instead of closing it outright.
   *
   * `srv.close()` stops accepting but leaves established connections alone —
   * however a CONNECT that already resolved this terminator's port and has not
   * dialed yet would hit ECONNREFUSED and degrade to a blind tunnel, silently
   * losing interception for that exchange. The grace window covers exactly that
   * window; a drained terminator is never reused for a NEW CONNECT (it is out
   * of `terminators`, so `hostTlsPort` misses and mints a fresh one).
   */
  function evictTerminators(): void {
    const bound = deps.maxHostTerminators ?? MAX_HOST_TERMINATORS;
    while (terminators.size > bound) {
      const oldest = terminators.keys().next();
      if (oldest.done) return;
      const victim = terminators.get(oldest.value);
      terminators.delete(oldest.value);
      if (!victim) continue;
      victim.state = 'draining';
      drainingTerminators.set(oldest.value, victim);
      const timer = setTimeout(() => {
        drainingTerminators.delete(oldest.value);
        try {
          victim.srv.close();
        } catch {}
      }, TERMINATOR_DRAIN_MS);
      // Never hold the process open for a drained listener.
      (timer as unknown as { unref?: () => void }).unref?.();
      while (drainingTerminators.size > MAX_DRAINING_TERMINATORS) {
        const stale = drainingTerminators.keys().next();
        if (stale.done) break;
        const forced = drainingTerminators.get(stale.value);
        drainingTerminators.delete(stale.value);
        try {
          forced?.srv.close();
        } catch {}
      }
      log(`terminator evicted (LRU bound ${bound}), draining: ${oldest.value}`);
    }
  }

  /**
   * Decrypted-stream entry for one TLS session: decide h2 / h1 / Upgrade, then
   * hand the bytes on.
   *
   * Attach SYNCHRONOUSLY — a Bun TLSSocket may drop data that arrives with no
   * listener; buffer until the loopback conn is ready. Bun does not reliably
   * expose alpnProtocol on the server side at callback time, so the negotiated
   * ALPN is only a hint — the h2 connection preface ('PRI * HTTP/2.0') is the
   * authority. On the h1 path the request head is buffered until it is
   * complete so an `Upgrade:` handshake can be caught BEFORE the inner server
   * (relayUpgrade); a head that outgrows MAX_HEAD_BYTES goes to the inner
   * server unexamined.
   */
  function onDecryptedConnection(
    tlsSock: tls.TLSSocket,
    target: Omit<MitmTarget, 'abort'>,
    reportClientFailure: (reason: string) => void
  ): void {
    /** Client plaintext, in arrival order, regardless of when the hop is ready. */
    const relay = new OrderedRelay();
    let conn: net.Socket | null = null;
    let decided = false;
    /**
     * True once the loopback hop to the inner server is CONNECTED. Until then
     * every decrypted chunk is held by `relay`, because `conn` exists
     * (net.connect returns before it connects) and writing to it would QUEUE
     * bytes ahead of the buffered head. That inversion is not cosmetic: a body
     * arrives as many chunks, so the tail would reach the parser before the
     * request line and the inner server answers 400 to a message it never saw —
     * the client's "request failed with empty body (code 400)" on large prompts.
     */
    let connected = false;
    /** Decrypted bytes seen so far — zero at close means the client never spoke. */
    let decryptedBytes = 0;
    /**
     * Set when the inner request answered with a terminal error envelope: the
     * client transport is closed as soon as that envelope has been handed over.
     * The next chunk the inner server emits IS the envelope, so this is exact —
     * no flush timing guesswork (an immediate `end()` truncated the response;
     * the inner server's own socket `end()` is inert on Bun).
     */
    let abortRequested = false;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    const finishAbort = (): void => {
      if (abortTimer !== undefined) {
        clearTimeout(abortTimer);
        abortTimer = undefined;
      }
      if (!abortRequested) return;
      abortRequested = false;
      try {
        tlsSock.end();
      } catch {}
    };

    /** Whatever the relay hands over goes to the inner hop, in order. */
    const forward = (chunk: Buffer): void => {
      if (!conn!.write(chunk)) {
        tlsSock.pause();
        conn!.once('drain', () => tlsSock.resume());
      }
    };

    const onDecrypted = (d: Buffer): void => {
      decryptedBytes += d.length;
      relay.push(d);
      if (connected || decided) return;
      const buf = relay.snapshot();
      const isH2 =
        tlsSock.alpnProtocol === 'h2' || buf.subarray(0, 14).toString('latin1') === 'PRI * HTTP/2.0';
      if (!isH2) {
        const headEnd = buf.indexOf('\r\n\r\n');
        if (headEnd === -1) {
          // No complete head yet: keep buffering ONLY while the bytes still
          // look like an HTTP/1 request — a non-HTTP tunnel payload (or a head
          // past MAX_HEAD_BYTES) must not wait for a head that never arrives.
          const lineEnd = buf.indexOf('\r\n');
          const firstLine = (lineEnd === -1 ? buf.subarray(0, 64) : buf.subarray(0, lineEnd)).toString('latin1');
          const looksHttp =
            lineEnd === -1
              ? /^[A-Z]{1,8}( [^\r\n]*)?$/.test(firstLine) // still mid request-line
              : /^[A-Z]+ \S+ HTTP\/1\.[01]$/.test(firstLine);
          if (buf.length <= MAX_HEAD_BYTES && looksHttp) return;
        } else {
          const parsed = parseUpgradeHead(buf.subarray(0, headEnd + 4).toString('latin1'), target.port);
          if (parsed) {
            decided = true;
            tlsSock.removeListener('data', onDecrypted);
            void relayUpgrade(tlsSock, buf, parsed);
            return;
          }
        }
      }
      decided = true;
      conn = net.connect(isH2 ? innerH2Port : innerH1Port, '127.0.0.1', () => {
        // Register the CONNECT target BEFORE the first byte reaches the inner
        // server — the inner request must never run without its authority
        // context. The key is this loopback connection's source port, which is
        // exactly the inner server's `remotePort` for the same TCP connection.
        const localPort = conn!.localPort;
        if (localPort) {
          mitmTargets.set(localPort, {
            host: target.host,
            port: target.port,
            abort: () => {
              if (abortRequested) return;
              abortRequested = true;
              // Safety net: an envelope that never produces a chunk (or a
              // response already mid-flight) still closes, just not instantly.
              abortTimer = setTimeout(finishAbort, MITM_ABORT_FLUSH_MS);
              (abortTimer as unknown as { unref?: () => void }).unref?.();
            },
          });
        }
        connected = true;
        relay.attach(forward, () => {
          connected = true;
        });
        conn!.on('data', (d2: Buffer) => {
          if (!tlsSock.write(d2)) {
            conn!.pause();
            tlsSock.once('drain', () => {
              conn!.resume();
              finishAbort();
            });
            return;
          }
          finishAbort();
        });
        conn!.on('end', () => {
          try {
            tlsSock.end();
          } catch {}
        });
        conn!.on('error', () => {
          try {
            tlsSock.destroy();
          } catch {}
        });
      });
      conn.on('close', () => {
        const localPort = conn?.localPort;
        if (localPort) mitmTargets.delete(localPort);
      });
      conn.on('error', () => {
        try {
          tlsSock.destroy();
        } catch {}
      });
    };

    tlsSock.on('data', onDecrypted);
    tlsSock.on('end', () => {
      try {
        conn?.end();
      } catch {}
    });
    // The pinning signal Bun actually gives us: a TLS session that closes
    // WITHOUT a single decrypted byte. A client that rejects our leaf aborts
    // right after the handshake, so no request head ever arrives.
    tlsSock.on('close', () => {
      if (decryptedBytes === 0) {
        reportClientFailure(
          'client closed the intercepted TLS session before any request (certificate rejected or client abort)'
        );
      }
    });
    tlsSock.on('error', () => {
      try {
        conn?.destroy();
      } catch {}
    });
  }

  // ── tunnel (no decryption) ──
  function tunnel(socket: net.Socket, host: string, port: number, replay?: Buffer): void {
    // Egress comes from the ordered rule table (ADR-0018), and a decision that
    // cannot be honoured refuses the tunnel instead of dialing direct. The
    // CONNECT admission gate already refused a blocked host before its 200, so
    // this is the backstop for the paths that run AFTER it (an MITM setup
    // failure falling back to a tunnel, and a hot config flip in between).
    // This is HTTP/HTTPS traffic: `ingressProxy.forward.tcp` governs raw TCP
    // through the SOCKS5 inlet only, never the HTTP rule table's egress column.
    const egress = resolveDialEgress(host);
    if (egress.via === 'blocked') {
      // Every caller of `tunnel()` runs AFTER the CONNECT's `200 Connection
      // Established` (the admission gate refuses a blocked host before it), so a
      // status line here would arrive inside the client's TLS stream and be read
      // as tunnel bytes. Closing is the only honest answer; the ledger row is the
      // operator's evidence.
      log(`refuse tunnel ${host}:${port} (egress unavailable, no outbound proxy)`);
      recordProxyConnect({ host, port, note: 'connect (egress unavailable, no outbound proxy)' });
      try {
        socket.destroy();
      } catch {}
      return;
    }
    const proxyUrl = egress.via === 'proxy'
      ? egress.url
      : egress.via === 'direct' ? egress.bypassUrl : undefined;
    // Tunnel observation (ADR-0020): a blind tunnel is opaque BY DESIGN, so the
    // identity we can see without decrypting (SNI, offered ALPN), the byte
    // totals and the lifetime are the whole story. The peek rides the relay's
    // own tap — it can never steal bytes from the splice.
    const started = Date.now();
    let reqBytes = replay?.length ?? 0;
    let respBytes = 0;
    let identity: string | undefined;
    let identityDone = false;
    const hello: Buffer[] = [];
    let helloTotal = 0;
    const observe = (dir: SpliceDirection, chunk: Buffer): void => {
      if (dir === 'b2a') {
        respBytes += chunk.length;
        return;
      }
      reqBytes += chunk.length;
      if (identityDone) return;
      hello.push(chunk);
      helloTotal += chunk.length;
      const peek = peekClientHello(Buffer.concat(hello, helloTotal));
      if (!peek.isTls) {
        identityDone = true;
        identity = 'not tls';
        return;
      }
      if (peek.complete || helloTotal > MAX_HELLO_BYTES) {
        identityDone = true;
        // The peek buffer is only needed until the identity is known; a tunnel
        // can outlive it by hours, so do not pin the hello bytes.
        hello.length = 0;
        if (!peek.complete) return;
        const bits = [peek.sni ? `sni ${peek.sni}` : 'no sni'];
        // Space-separated: a protocol id may itself contain '/', so a slash
        // separator would make "h2" + "http/1.1" unreadable.
        if (peek.alpn?.length) bits.push(`alpn ${peek.alpn.join(' ')}`);
        identity = bits.join(', ');
      }
    };
    let closed = false;
    const closeRow = (note: string): void => {
      if (closed) return;
      closed = true;
      recordProxyTunnel({
        host,
        port,
        note: identity ? `${note}, ${identity}` : note,
        reqBytes,
        respBytes,
        durationMs: Date.now() - started,
      });
    };
    socket.on('close', () => closeRow('connect (tunnel closed)'));
    if (proxyUrl) {
      openViaProxy(proxyUrl, host, port)
        .then((up) => {
          up.on('close', () => closeRow('connect (tunnel via outbound proxy closed)'));
          if (replay && replay.length) up.write(replay);
          splice(socket, up, { tap: observe, onActivity: () => touchAdmitted(socket), abandonedTunnelMs: deps.abandonedTunnelMs, halfCloseReapMs: deps.halfCloseReapMs });
        })
        .catch((err: any) => {
          log(`tunnel via outbound proxy failed for ${host}:${port}: ${err?.message || err}`);
          closeRow(`connect (tunnel failed: outbound proxy ${err?.code || err?.message || err})`);
          try {
            socket.destroy();
          } catch {}
        });
      return;
    }
    const up = net.connect(port, host, () => {
      if (replay && replay.length) up.write(replay);
      splice(socket, up, { tap: observe, onActivity: () => touchAdmitted(socket), abandonedTunnelMs: deps.abandonedTunnelMs, halfCloseReapMs: deps.halfCloseReapMs });
    });
    up.on('close', () => closeRow('connect (tunnel closed)'));
    up.on('error', (err: any) => closeRow(`connect (tunnel failed: ${err?.code || err?.message || err})`));
    up.on('error', () => {
      try {
        socket.destroy();
      } catch {}
    });
    socket.on('error', () => {
      try {
        up.destroy();
      } catch {}
    });
  }

  /**
   * WebSocket / generic `Upgrade:` relay on the MITM transport.
   *
   * Bun's node:http 'upgrade' event is NOT usable (verified on 1.3.14: the
   * socket handed to the handler swallows every write and the parser keeps
   * running, answering 505 to whatever the client sends next), so the
   * handshake is caught on the DECRYPTED stream before it reaches the inner
   * server and relayed byte-verbatim: request head (+ any bytes the client
   * already pipelined after it) → origin socket, then a raw bidirectional
   * splice. Nothing is re-serialized — an upgrade is a single hop, so the
   * client's own handshake headers are exactly what the origin must see, and
   * any upgrade protocol rides this path, not just WebSocket.
   *
   * Non-TLS `ws://` through the plain proxy port is NOT covered: that transport
   * never decrypts, and the same runtime gap blocks its 'upgrade' event.
   */
  async function relayUpgrade(tlsSock: tls.TLSSocket, head: Buffer, parsed: UpgradeHead): Promise<void> {
    const { host, port } = parsed;
    // A client gateway may OWN the handshake (a WS-native vendor wire). Without
    // this hook an upgrade on a claimed host is relayed verbatim and the plugin
    // never sees it — the same host would be handled for requests but not for
    // sockets. Returning false (or throwing) falls through to the relay.
    const gateway = findGateway({ method: parsed.method, url: parsed.path, headers: parsed.headers });
    if (gateway?.handleUpgrade) {
      try {
        const owned = await gateway.handleUpgrade({
          socket: tlsSock,
          head,
          host,
          port,
          method: parsed.method,
          path: parsed.path,
          headers: parsed.headers,
        });
        if (owned) return;
      } catch {
        // Ownership was ambiguous — never leave the client hanging on a socket
        // nobody drives; the gateway already had its chance to answer.
        try {
          tlsSock.destroy();
        } catch {}
        return;
      }
    }
    const tap = createAccessTap({
      host,
      port,
      method: parsed.method,
      path: parsed.path,
      requestHeaders: parsed.headers,
    });
    let status: number | undefined;
    let finished = false;
    const finish = (note?: string): void => {
      if (finished) return;
      finished = true;
      tap?.finish(status, undefined, note);
    };
    // Only answer with an error envelope while the origin has said nothing —
    // once its bytes are flowing, the client owns the stream.
    const fail = (note: string): void => {
      finish(note);
      if (status !== undefined) {
        try {
          tlsSock.destroy();
        } catch {}
        return;
      }
      try {
        tlsSock.write(
          `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\nIngress proxy: ${note}`
        );
        tlsSock.end();
      } catch {}
    };
    /**
     * The same answer, built from a classified origin failure (ADR-0019): status,
     * client-facing sentence and ledger note all come from
     * `describeUpstreamFailure`, so an upgrade relay reports a TLS trust failure
     * exactly like the h1 and h2 transports do.
     */
    const failWith = (failure: { status: number; message: string; note: string }): void => {
      finish(failure.note);
      if (status !== undefined) {
        try {
          tlsSock.destroy();
        } catch {}
        return;
      }
      try {
        tlsSock.write(
          `HTTP/1.1 ${failure.status} ${failure.status === 504 ? 'Gateway Timeout' : 'Bad Gateway'}\r\n` +
            'Content-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n' +
            failure.message
        );
        tlsSock.end();
      } catch {}
    };

    const onOrigin = (origin: net.Socket): void => {
      // Hang guard until the origin answers: a blackholed upgrade must not
      // hold the client's socket open forever. Cleared on the first byte so a
      // long-lived WebSocket is never killed.
      const hang = setTimeout(() => {
        try {
          origin.destroy();
        } catch {}
        fail('upgrade upstream timed out');
      }, INGRESS_PROXY_HANG_TIMEOUT_MS);
      // Frame-level observation (ADR-0020): the relay stays byte-verbatim, the
      // observer only counts what crosses it. Frames begin after the origin
      // response head, so the first chunk is split at its CRLFCRLF marker.
      const ws = createWsObserver();
      let responseHeadSeen = false;
      // The response head is accumulated across chunks: an origin may split it,
      // and the frames start at its end — guessing from a single chunk either
      // lost the status or fed handshake bytes to the frame parser.
      let responseHead = '';
      const noteFor = (): string => (status === 101 ? ws.note() : '');
      origin.on('data', (d: Buffer) => {
        clearTimeout(hang);
        tap?.onResChunk(d);
        if (!responseHeadSeen) {
          responseHead += d.toString('latin1');
          const end = responseHead.indexOf('\r\n\r\n');
          if (end === -1) {
            if (responseHead.length > MAX_HEAD_BYTES) responseHeadSeen = true;
            return;
          }
          responseHeadSeen = true;
          if (status === undefined) {
            const m = /^HTTP\/1\.[01] (\d{3})/.exec(responseHead.slice(0, 16));
            if (m) status = Number(m[1]);
          }
          const rest = responseHead.slice(end + 4);
          if (rest.length) ws.push('s2c', Buffer.from(rest, 'latin1'));
          return;
        }
        ws.push('s2c', d);
      });
      tlsSock.on('data', (d: Buffer) => {
        tap?.onReqChunk(d);
        ws.push('c2s', d);
      });
      origin.on('close', () => {
        clearTimeout(hang);
        finish(noteFor());
      });
      tlsSock.on('close', () => {
        clearTimeout(hang);
        finish(noteFor());
      });
      origin.write(head);
      splice(tlsSock, origin);
    };

    const egress = resolveDialEgress(host);
    if (egress.via === 'blocked') {
      // The same sentence every other transport answers: the body names the fix, the
      // ledger note names the cause.
      finish(`egress unavailable (${egress.reason})`);
      try {
        tlsSock.write(egressUnavailableResponse(egressBlockedMessage(egress.reason)));
        tlsSock.end();
      } catch {}
      return;
    }
    const proxyUrl = egress.via === 'proxy'
      ? egress.url
      : egress.via === 'direct' ? egress.bypassUrl : undefined;
    const upstreamTls = resolveUpstreamTls(deps.upstreamTls).opts;
    if (proxyUrl) {
      openViaProxy(proxyUrl, host, port)
        .then((tunnelSock) => {
          try {
            const origin = tls.connect(
              { socket: tunnelSock, ...upstreamServernameOption(host), ...(upstreamTls || {}) },
              () => onOrigin(origin)
            );
            origin.once('error', (err: any) => failWith(describeUpstreamFailure(err, { proxied: true })));
          } catch {
            // A synchronous TLS-option throw (bad servername, bad material) must
            // not escape a socket callback — answer the client instead.
            try {
              tunnelSock.destroy();
            } catch {}
            fail('upgrade upstream TLS setup failed');
          }
        })
        .catch((err: any) => fail(`upgrade outbound proxy connection failed${err?.code ? ` (${err.code})` : ''}`));
      return;
    }
    try {
      const origin = tls.connect(
        { host, port, ...upstreamServernameOption(host), ...(upstreamTls || {}) },
        () => onOrigin(origin)
      );
      origin.once('error', (err: any) => failWith(describeUpstreamFailure(err)));
    } catch {
      fail('upgrade upstream TLS setup failed');
    }
  }

  // ── CONNECT: peek ClientHello → MITM, else blind tunnel ──
  function handleConnect(req: http.IncomingMessage, socket: net.Socket, head: Buffer): void {
    // Bracket-aware: `[::1]:8443` is a valid authority, and `rawHost` becomes
    // the CERTIFICATE IDENTITY for a no-SNI client (see the MITM branch), so a
    // naive `split(':')` would mint a leaf for `[`.
    const { host: rawHost, port } = splitHostPort(String(req.url || ''), 443);
    if (!rawHost) {
      try {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      } catch {}
      return;
    }
    if (!admit(socket)) {
      // A raw socket may not be TLS-ready yet, so there is no status line to
      // write — closing it is the only honest answer.
      if (shouldRecordPreAdmission(`cap:${rawHost}`)) {
        recordProxyConnect({ host: rawHost, port, note: 'connect (503-equivalent, connection cap reached)' });
      }
      try {
        socket.destroy();
      } catch {}
      return;
    }
    // Rule admission (ADR-0018): a rejected host is answered 403 on the raw
    // socket BEFORE the 200, so no tunnel is opened and no certificate is
    // minted for a host this machine refuses to reach.
    if (isRuleRejected(rawHost)) {
      log(`reject CONNECT ${rawHost}:${port} (egress rule)`);
      recordProxyConnect({ host: rawHost, port, note: 'connect (rejected by rule)' });
      try {
        socket.end(RULE_REJECT_RESPONSE);
      } catch {}
      return;
    }
    // Egress admission for the BLIND-TUNNEL half (ADR-0018): a tunnel exists only
    // to send bytes somewhere, so a route that says `proxy` with no outbound
    // proxy is refused BEFORE the 200 — after it, a status line would be read as
    // tunnel bytes by the client. The MITM half is deliberately NOT gated here:
    // its request may never dial at all (a gateway interceptor answers it), so
    // the same refusal lives in the terminator's own forward transports.
    const tunnels = ruleTunnels(rawHost);
    const connectEgress = tunnels ? resolveDialEgress(rawHost) : null;
    if (connectEgress?.via === 'blocked') {
      log(`refuse CONNECT ${rawHost}:${port} (egress unavailable: ${connectEgress.reason})`);
      recordProxyConnect({ host: rawHost, port, note: `connect (egress unavailable: ${connectEgress.reason})` });
      try {
        socket.end(egressUnavailableResponse(egressBlockedMessage(connectEgress.reason)));
      } catch {}
      return;
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) socket.unshift(head);

    if (tunnels) {
      recordProxyConnect({ host: rawHost, port, note: 'connect (blind tunnel)' });
      // Any bytes that arrived with the CONNECT are ALREADY back in the socket's
      // read buffer (the unshift above), so no replay is passed here: doing so
      // would duplicate the client's first bytes upstream. The identity peek
      // rides the relay's tap, which is attached at dial time.
      tunnel(socket, rawHost, port);
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let decided = false;
    const onData = (d: Buffer): void => {
      if (decided) return;
      chunks.push(d);
      total += d.length;
      const buf = Buffer.concat(chunks, total);
      const peek = peekClientHello(buf);
      if (!peek.isTls) {
        // Not a TLS handshake at all (SSH, IMAPS, a bespoke protocol): relay it
        // NOW. Waiting for a ClientHello that can never arrive used to stall
        // such a tunnel until 32 KiB had accumulated on the socket.
        decided = true;
        socket.pause();
        socket.removeListener('data', onData);
        log(`tunnel ${rawHost}:${port} (not tls)`);
        recordProxyConnect({ host: rawHost, port, note: 'connect (not tls, blind tunnel)' });
        tunnel(socket, rawHost, port, buf);
        return;
      }
      if (peek.complete) {
        // A ClientHello WITHOUT SNI is still interceptable: the CONNECT
        // authority is the only identity the client offered (IP-literal
        // targets can never carry SNI — RFC 6066 forbids an IP there). Falling
        // back to a blind tunnel here let any client opt out of interception
        // simply by omitting the extension.
        const identity = peek.sni || rawHost;
        decided = true;
        socket.pause();
        socket.removeListener('data', onData);
        log(peek.sni ? `MITM ${identity}` : `MITM ${identity} (no SNI, authority identity)`);
        void startMitm(socket, buf, identity, port, peek.sni ? 'sni' : 'authority');
        return;
      }
      if (total > MAX_HELLO_BYTES) {
        decided = true;
        socket.pause();
        socket.removeListener('data', onData);
        log(`tunnel ${rawHost}:${port} (ClientHello never completed)`);
        recordProxyConnect({ host: rawHost, port, note: 'connect (hello incomplete, blind tunnel)' });
        tunnel(socket, rawHost, port, buf);
      }
    };
    socket.on('data', onData);
    socket.on('error', () => {
      try {
        socket.destroy();
      } catch {}
    });
  }

  async function startMitm(
    socket: net.Socket,
    hello: Buffer,
    identity: string,
    connectPort: number,
    by: 'sni' | 'authority'
  ): Promise<void> {
    try {
      const port = await hostTlsPort(identity, connectPort);
      recordProxyConnect({
        host: identity,
        port: connectPort,
        note: by === 'sni' ? 'connect (mitm)' : 'connect (mitm by authority, no sni)',
      });
      const up = net.connect(port, '127.0.0.1', () => {
        up.write(hello);
        splice(socket, up, { onActivity: () => touchAdmitted(socket), abandonedTunnelMs: deps.abandonedTunnelMs, halfCloseReapMs: deps.halfCloseReapMs });
      });
      up.on('error', () => {
        try {
          socket.destroy();
        } catch {}
      });
      socket.on('error', () => {
        try {
          up.destroy();
        } catch {}
      });
    } catch (err: any) {
      log(`MITM setup failed for ${identity}: ${err?.message || err} — blind tunnel fallback`);
      recordProxyConnect({ host: identity, port: connectPort, note: 'connect (mitm setup failed, blind tunnel fallback)' });
      tunnel(socket, identity, connectPort);
    }
  }

  // ── outer proxy server: CONNECT + plain-HTTP absolute-URI requests ──
  const proxy = http.createServer((req, res) => {
    void handlePlainProxyRequest(req, res);
  });
  // The outer transport terminates client TCP too, so it gets the same bounds. The blind
  // TUNNEL behind it is deliberately NOT timed by an HTTP idle clock — a tunneled
  // protocol may sit idle on purpose (IMAP IDLE), which is what
  // INGRESS_PROXY_KEEPALIVE_MS exists to reap instead.
  applyInboundLiveness(proxy);
  proxy.on('checkContinue', (req, res) => {
    // Absolute-form target on this transport (`http://gw.test:8443/v1/chat/completions`);
    // `detectSurface` matches on the trailing path, so the spelling needs no rewrite,
    // but a non-gateway target simply never matches and gets the continue.
    if (!settleContinuationExpectation(req, res, (url) => mitmContinuationRoute(url, res))) {
      void handlePlainProxyRequest(req, res);
    }
  });
  proxy.on('connect', handleConnect);
  proxy.on('clientError', (err, socket) => {
    answerClientError(socket, err, log, 'proxy');
  });

  // ── inbound socket cap ──
  // Every tunneled/MITM'd socket costs TWO fds (the accepted socket plus its
  // decrypted loopback peer) and, when MITM'd, a TLS terminator — so an
  // unbounded proxy listener is a local fd-exhaustion vector: one client can
  // open CONNECTs faster than the OS reclaims them.
  //
  // The cap is enforced at ADMISSION (the two points where the proxy starts
  // spending resources: a CONNECT tunnel and a plain-HTTP request), not at
  // accept time, because Bun's node:http exposes none of the accept-side hooks
  // (verified on 1.3.14: no `'connection'` event on http.Server, and both
  // `server.maxConnections` and `server.timeout` are inert). A socket that
  // never sends a byte is therefore bounded only by the listen backlog; the
  // admission cap covers the part that multiplies. The cap is read per
  // admission, so a console save hot-applies.
  // (
  // The cap is enforced at ADMISSION (the two points where the proxy starts
  // spending resources: a CONNECT tunnel and a plain-HTTP request), not at
  // accept time, because Bun's node:http exposes none of the accept-side hooks
  // (verified on 1.3.14: no `'connection'` event on http.Server, and both
  // `server.maxConnections` and `server.timeout` are inert). A socket that
  // never sends a byte is therefore bounded only by the listen backlog; the
  // admission cap covers the part that multiplies. The cap is read per
  // admission, so a console save hot-applies.
  //
  // The ledger is a Map, not a Set, because admission must be SELF-HEALING:
  // Bun closes the fd of a client socket it handed to a `'connect'` handler
  // without always emitting `end` / `close` / `error` on the JS object
  // (verified on 1.3.14 — the same quirk the 'end'-not-'close' note below was
  // derived from). An event-only count therefore drifts upward until the cap
  // refuses EVERY new exchange while the machine is idle: measured on a live
  // install as 512 slots held by ~460 dead entries, 69% of proxy traffic
  // refused. Every entry carries its own timestamps, and the sweep reconciles
  // the ledger against socket state instead of trusting one event to arrive.
  interface AdmittedSocket {
    socket: net.Socket;
    admittedAt: number;
    /** Last byte relayed in either direction (or the admit time while silent). */
    lastActivityAt: number;
  }
  const liveSockets = new Map<net.Socket, AdmittedSocket>();
  const staleTunnelMs = deps.staleTunnelMs ?? INGRESS_PROXY_STALE_TUNNEL_MS;
  let capWarnedAt = 0;
  let pressureLoggedAt = 0;
  const currentCap = (): number =>
    deps.liveIngressProxy?.()?.maxConnections ?? deps.maxConnections ?? DEFAULT_INGRESS_PROXY_MAX_CONNECTIONS;

  /**
   * Drop the entries the runtime already reports as dead. `destroyed` covers the
   * sockets something in this process closed; `readyState === 'closed'` is the
   * second signal Bun leaves behind (verified on 1.3.14: a CONNECT socket reads
   * `open`, then `writeOnly` once the peer half-closes, then `closed`).
   */
  const pruneDead = (): number => {
    let reaped = 0;
    for (const socket of [...liveSockets.keys()]) {
      if (!socket.destroyed && socket.readyState !== 'closed') continue;
      liveSockets.delete(socket);
      reaped++;
    }
    return reaped;
  };

  /**
   * Last resort before refusing a new exchange: retire the longest-silent
   * entries, oldest first, until the table has room again. A quiet tunnel is
   * never timed out by policy — an idle protocol is legitimate — so this runs
   * ONLY while the cap is full, where the alternative is refusing a live client.
   */
  const evictSilent = (cap: number): number => {
    const now = Date.now();
    const stale = [...liveSockets.values()]
      .filter((e) => now - e.lastActivityAt >= staleTunnelMs)
      .sort((x, y) => x.lastActivityAt - y.lastActivityAt || x.admittedAt - y.admittedAt);
    let reaped = 0;
    for (const entry of stale) {
      if (liveSockets.size < cap) break;
      liveSockets.delete(entry.socket);
      reaped++;
      // destroy() also retires the spliced peer: splice() turns a local close
      // into a peer destroy, which is what returns the second descriptor.
      try {
        entry.socket.destroy();
      } catch {}
    }
    return reaped;
  };

  /** Liveness stamp for the eviction order — the relay calls it per chunk. */
  const touchAdmitted = (socket: net.Socket): void => {
    const entry = liveSockets.get(socket);
    if (entry) entry.lastActivityAt = Date.now();
  };

  const admissionSweep = setInterval(() => {
    const cap = currentCap();
    const reaped = pruneDead();
    if (reaped > 0) {
      log(`admission ledger: pruned ${reaped} closed socket(s) (cap ${cap}, ${liveSockets.size} held)`);
    }
    // A cap that fills up is the ONE thing an operator cannot see from outside
    // (the sockets are already gone when they look), and it was three weeks of
    // "why is it slow" the first time. Say it out loud before it starts
    // refusing traffic, at most once a minute.
    const now = Date.now();
    if (liveSockets.size >= cap * 0.9 && now - pressureLoggedAt > 60_000) {
      pressureLoggedAt = now;
      log(`admission ledger: ${liveSockets.size}/${cap} slots held — reclaiming before the cap refuses traffic`);
    }
  }, deps.admissionSweepMs ?? INGRESS_PROXY_ADMISSION_SWEEP_MS);
  admissionSweep.unref?.();

  /** true = this socket may proceed; false = it was already refused. */
  const admit = (socket: net.Socket): boolean => {
    const seen = liveSockets.get(socket);
    if (seen) {
      // A keep-alive plain-HTTP socket asks once per request; re-admission is free.
      seen.lastActivityAt = Date.now();
      return true;
    }
    const cap = currentCap();
    if (liveSockets.size >= cap) {
      const reaped = pruneDead() + evictSilent(cap);
      if (reaped > 0) {
        log(
          `connection cap (${cap}) was full: reclaimed ${reaped} dead/silent socket(s), ${liveSockets.size} held`
        );
      }
    }
    if (liveSockets.size >= cap) {
      const now = Date.now();
      if (now - capWarnedAt > CLIENT_TLS_ERROR_DEDUPE_MS) {
        capWarnedAt = now;
        log(`connection cap reached (${cap}) — refusing new exchanges`);
      }
      return false;
    }
    const now = Date.now();
    liveSockets.set(socket, { socket, admittedAt: now, lastActivityAt: now });
    // Releasing only on 'close' leaked a slot per finished tunnel and wedged the
    // cap shut on a live install, so all three terminal signals release here
    // (a double release is a no-op on a Map). NONE of them is guaranteed: the
    // shapes reproduced on loopback deliver `end` (and `close` once we destroy),
    // but the drift observed in production was entries whose sockets were
    // already gone with no event delivered at all — that is what the sweep and
    // the pressure pass above are for.
    const release = (): void => {
      liveSockets.delete(socket);
    };
    socket.once('close', release);
    socket.once('end', release);
    socket.once('error', release);
    return true;
  };

  async function handlePlainProxyRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let target: URL;
    let target0: URL;
    try {
      target = new URL(req.url || '');
      target0 = target;
    } catch {
      const badReqHost = String(req.headers.host || req.socket.remoteAddress || 'unknown').split(':')[0];
      if (shouldRecordPreAdmission(`badreq:${badReqHost}`)) {
        recordProxyConnect({
          host: badReqHost,
          port: req.socket.remotePort || 0,
          note: `plain ${req.method || '?'} (400, not an absolute-form request URI)`,
        });
      }
      proxyFail(res, 400, 'Ingress proxy requires an absolute-form request URI');
      return;
    }
    if (!admit(req.socket)) {
      if (shouldRecordPreAdmission(`cap:${target0.hostname}`)) {
        recordProxyConnect({
          host: target0.hostname,
          port: parseInt(target0.port || '0', 10),
          note: `plain ${req.method} (503, connection cap reached)`,
        });
      }
      proxyFail(res, 503, 'Ingress proxy: connection limit reached');
      return;
    }
    // A PLAIN exchange holds its slot only while the exchange is in flight. The
    // socket it arrived on is a keep-alive wrapper the HTTP server owns, and on
    // this runtime it has no probeable handle at all (measured: `_handle === null`,
    // `destroyed` stays false, and not one of close/end/error/timeout ever fires
    // when the client process dies), so a slot released on socket-close leaks for
    // every abandoned keep-alive connection. CONNECT tunnels keep the connection
    // as their unit; a plain request's unit is the exchange (ADR-0018 Rev.6).
    //
    // The abandoned case is bounded, not event-driven: when the client vanishes
    // mid-exchange NONE of res 'finish'/'close' or req 'close'/'aborted' arrives
    // (measured on a real Bun server), so the slot carries the same wall clock as
    // its response relay.
    let slotCap: ReturnType<typeof setTimeout> | undefined;
    const releaseAfterExchange = (): void => {
      if (slotCap) clearTimeout(slotCap);
      liveSockets.delete(req.socket);
    };
    slotCap = setTimeout(releaseAfterExchange, deps.maxExchangeMs ?? INGRESS_PROXY_MAX_EXCHANGE_MS);
    (slotCap as unknown as { unref?: () => void }).unref?.();
    res.once('finish', releaseAfterExchange);
    res.once('close', releaseAfterExchange);
    const intercept = !ruleTunnels(target.hostname);
    try {
      // `ingress: 'passthrough'` = a blind tunnel: the intercept chain never
      // runs and the exchange is forwarded transparently.
      if (intercept && (await deps.intercept(req, res))) return;
      const tap = createAccessTap({
        host: target.hostname,
        port: parseInt(target.port || (target.protocol === 'https:' ? '443' : '80'), 10),
        method: req.method,
        path: req.url || '/',
        wire: String(req.headers.upgrade ?? '').toLowerCase().includes('websocket') ? 'ws' : 'h1',
        requestHeaders: req.headers,
      });
      if (isRuleRejected(target.hostname)) {
        tap?.finish(403, undefined, 'rejected by rule');
        proxyFail(res, 403, RULE_REJECTED_MESSAGE);
        return;
      }
      await forwardTo(
        req,
        res,
        {
          host: target.hostname,
          port: parseInt(target.port || (target.protocol === 'https:' ? '443' : '80'), 10),
          path: target.pathname + target.search,
          secure: target.protocol === 'https:',
          tap,
          maxExchangeMs: deps.maxExchangeMs,
        },
        resolveUpstreamTls(deps.upstreamTls)
      );
    } catch {
      proxyFail(res, 502, 'Ingress proxy error');
    }
  }

  await listen(inner);
  innerH1Port = (inner.address() as net.AddressInfo).port;
  await listen(h2Inner as unknown as net.Server);
  innerH2Port = (h2Inner.address() as net.AddressInfo).port;
  try {
    await listen(proxy, deps.port, deps.host);
  } catch (err) {
    // Fault-tolerance: never leak the inner listeners when our public listen
    // fails (port busy etc.) — the caller logs the error and the gateway
    // keeps running without the proxy. The admission sweep belongs to the
    // same lifetime: a failed start that a retry supervisor repeats would
    // otherwise stack one dead interval per attempt.
    clearInterval(admissionSweep);
    try {
      inner.close();
    } catch {}
    try {
      h2Inner.close();
    } catch {}
    throw err;
  }
  const port = (proxy.address() as net.AddressInfo).port;
  log(`listening on ${deps.host}:${port} (inner h1 ${innerH1Port}, h2 ${innerH2Port})`);

  return {
    port,
    caCertPem: ca.caCertPem,
    activeConnections: () => liveSockets.size,
    close(): Promise<void> {
      return new Promise((resolve) => {
        for (const terminator of terminators.values()) {
          try {
            terminator.srv.close();
          } catch {}
        }
        for (const terminator of drainingTerminators.values()) {
          try {
            terminator.srv.close();
          } catch {}
        }
        drainingTerminators.clear();
        try {
          proxy.close();
        } catch {}
        try {
          inner.close();
        } catch {}
        try {
          h2Inner.close();
        } catch {}
        closeH2Pool();
        clearInterval(admissionSweep);
        resolve();
      });
    },
  };
}

/**
 * Listen with BOUNDED EADDRINUSE retries. Port 0 means the OS picks a free
 * port, so a collision should be impossible — but Bun has been observed racing
 * ephemeral allocation under concurrent workers and one-shot relays. Four
 * attempts cover that transient without turning a persistent failure into a
 * loop. A configured fixed port keeps the historical single retry.
 *
 * Both synchronous throws and asynchronous `error` events are accepted: Bun
 * has used both forms across releases. The temporary listener is removed on
 * EVERY path, including a synchronous throw, so retries cannot accumulate
 * stale reject handlers.
 */
async function listen(server: net.Server, port = 0, host = '127.0.0.1'): Promise<void> {
  const maxAttempts = port === 0 ? 4 : 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: unknown): void => {
          cleanup();
          reject(err);
        };
        const cleanup = (): void => {
          server.removeListener('error', onError);
        };
        server.once('error', onError);
        try {
          server.listen(port, host, () => {
            cleanup();
            resolve();
          });
        } catch (err) {
          cleanup();
          reject(err);
        }
      });
      return;
    } catch (err: any) {
      if (attempt + 1 >= maxAttempts || err?.code !== 'EADDRINUSE') throw err;
      // Detach the dead listener state before retrying the same server.
      try {
        server.close();
      } catch {}
    }
  }
}