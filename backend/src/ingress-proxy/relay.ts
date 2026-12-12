import type net from 'node:net';
import {
  INGRESS_PROXY_ABANDONED_TUNNEL_MS,
  INGRESS_PROXY_KEEPALIVE_MS,
  INGRESS_PROXY_STALE_TUNNEL_MS,
} from '../config/defaults.js';

/**
 * Which way a relayed chunk travelled: `a2b` = first argument → second.
 */
export type SpliceDirection = 'a2b' | 'b2a';

/** Options for one relay. */
export interface SpliceOptions {
  /** Observe every relayed chunk (never consumes bytes). */
  tap?: (dir: SpliceDirection, chunk: Buffer) => void;
  /**
   * Liveness stamp for the caller's own ledger (the ingress proxy's admission
   * cap orders eviction by it). Called on every relayed chunk, either direction.
   */
  onActivity?: () => void;
  /** Override for tests; default INGRESS_PROXY_ABANDONED_TUNNEL_MS. */
  abandonedTunnelMs?: number;
  /** Override for tests; default INGRESS_PROXY_STALE_TUNNEL_MS. */
  halfCloseReapMs?: number;
}

/**
 * Bidirectional byte relay between two sockets with backpressure.
 *
 * Two Bun node:net/tls quirks are load-bearing here (verified on 1.3.14):
 *  - `socket.pipe()` FROM a TLSSocket does not flush already-buffered data —
 *    an explicit 'data' relay is used instead;
 *  - a previously `pause()`d stream does NOT auto-flow when a 'data' listener
 *    attaches — `resume()` must be called explicitly.
 *
 * `tap` observes every relayed chunk WITHOUT owning the stream: it runs inside
 * the relay's own 'data' handler, so it can never consume bytes that the relay
 * has not forwarded yet. (Attaching a separate 'data' listener before the relay
 * starts — the obvious way to "peek" a tunnel — silently eats everything that
 * arrives during the async dial.)
 *
 * TCP keepalive is enabled on BOTH sockets. A relayed connection has no
 * application-level idle timeout on purpose (a tunnel may carry a legitimately
 * silent protocol — IMAP IDLE keeps quiet for ~29 minutes), so the only way a
 * peer that vanished without FIN/RST gets reaped is the kernel probe. The
 * default OS idle (2 hours) is longer than a crashed client's socket lives, so
 * a half-dead tunnel would hold two descriptors for hours; probing after
 * `INGRESS_PROXY_KEEPALIVE_MS` reclaims them without ever touching a live but
 * quiet stream. `setKeepAlive` is chainable on Bun 1.3.14 (verified: it neither
 * throws nor disturbs the byte flow).
 *
 * Keepalive alone is NOT enough for a tunnel that is abandoned before it ever
 * speaks: probing a LOOPBACK peer (the MITM hop) never fails, so a client that
 * opened a tunnel and vanished leaves both halves ESTABLISHED for the life of the
 * process — measured on a live install as ~200 dead pairs, ~87% of the process's
 * descriptors. `INGRESS_PROXY_ABANDONED_TUNNEL_MS` closes exactly that case and
 * nothing else: it fires only when NOT ONE byte crossed in either direction,
 * which a working tunnel never looks like (a TLS ClientHello or an HTTP request
 * arrives with the first flight).
 */
export function splice(a: net.Socket, b: net.Socket, opts: SpliceOptions = {}): void {
  const { tap, onActivity } = opts;
  /** Set by the first relayed chunk; disarms the abandoned-tunnel watchdog. */
  let spoke = false;
  /** Set by the first half-close; finishes a teardown `close` never starts. */
  let halfCloseReap: ReturnType<typeof setTimeout> | undefined;
  const abandoned = setTimeout(() => {
    if (spoke) return;
    // The client opened this tunnel and never sent a byte, and nothing came
    // back: both halves are dead weight. destroy() the pair so the descriptors
    // return to the OS now rather than at process exit.
    for (const s of [a, b]) {
      try {
        s.destroy();
      } catch {}
    }
  }, opts.abandonedTunnelMs ?? INGRESS_PROXY_ABANDONED_TUNNEL_MS);
  (abandoned as unknown as { unref?: () => void }).unref?.();
  const disable = (): void => {
    if (spoke) return;
    spoke = true;
    clearTimeout(abandoned);
  };
  /** A write into a socket the runtime already closed means the peer is gone. */
  const peerGone = (target: net.Socket): boolean =>
    target.destroyed === true || (target as unknown as { readyState?: string }).readyState === 'closed';

  a.on('data', (d: Buffer) => {
    disable();
    onActivity?.();
    tap?.('a2b', d);
    if (peerGone(b)) {
      try {
        a.destroy();
      } catch {}
      return;
    }
    if (!b.write(d)) {
      a.pause();
      b.once('drain', () => a.resume());
    }
  });
  b.on('data', (d: Buffer) => {
    disable();
    onActivity?.();
    tap?.('b2a', d);
    if (peerGone(a)) {
      try {
        b.destroy();
      } catch {}
      return;
    }
    if (!a.write(d)) {
      b.pause();
      a.once('drain', () => b.resume());
    }
  });
  a.on('close', () => {
    clearTimeout(abandoned);
    clearTimeout(halfCloseReap);
  });
  b.on('close', () => {
    clearTimeout(abandoned);
    clearTimeout(halfCloseReap);
  });
  a.on('end', () => {
    try {
      b.end();
    } catch {}
    scheduleHalfCloseReap();
  });
  b.on('end', () => {
    try {
      a.end();
    } catch {}
    scheduleHalfCloseReap();
  });
  a.on('error', () => {
    try {
      b.destroy();
    } catch {}
  });
  b.on('error', () => {
    try {
      a.destroy();
    } catch {}
  });
  // `destroy()` on one side emits `close` WITHOUT `error`, so the error
  // handlers above miss it. An abrupt local close would otherwise leave the
  // upstream half — and, for a MITM tunnel, the decrypted loopback socket —
  // open until the OS reaps it.
  // The socket is already fully closed here, so destroying the peer cannot cut
  // a live half-close short.
  a.on('close', () => {
    if (b.destroyed) return;
    try {
      b.destroy();
    } catch {}
  });
  b.on('close', () => {
    if (a.destroyed) return;
    try {
      a.destroy();
    } catch {}
  });
  /**
   * A half-close that never completes is a dead pair.
   *
   * `a.on('end')` + `b.end()` is the graceful path, but the `close` handlers
   * above are what actually destroy the peer, and Bun does not deliver `close`
   * for a CONNECT socket whose client process died — it delivers `end` only.
   * The peer therefore sits half-closed forever: measured on Windows/Bun 1.3.14
   * as one ESTABLISHED loopback PAIR per killed client, still there 12 s later
   * AND after the proxy handle was closed (a loopback origin never probes dead,
   * so keepalive cannot reap it). The bound is the same order as the admission
   * ledger's stale window: it exists to finish a teardown that has already
   * started, never to time out a live idle tunnel.
   */
  const scheduleHalfCloseReap = (): void => {
    if (halfCloseReap) return;
    halfCloseReap = setTimeout(() => {
      for (const s of [a, b]) {
        if (s.destroyed) continue;
        try {
          s.destroy();
        } catch {}
      }
    }, opts.halfCloseReapMs ?? INGRESS_PROXY_STALE_TUNNEL_MS);
    (halfCloseReap as unknown as { unref?: () => void }).unref?.();
  };
  a.resume();
  b.resume();
  for (const s of [a, b]) {
    try {
      s.setKeepAlive(true, INGRESS_PROXY_KEEPALIVE_MS);
    } catch {}
  }
}
