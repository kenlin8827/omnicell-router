/**
 * Loopback SOCKS5 ingress listener (CONNECT + UDP ASSOCIATE).
 *
 * Why it exists: the HTTP ingress proxy (server.ts) only carries TCP and can
 * only accept HTTP-shaped TCP. Raw TCP that is not HTTP and UDP (QUIC,
 * game/voice, DNS-over-UDP) need a transport that keeps the same admission
 * gates, rule table and outbound policy. This listener is that transport:
 *
 *   tcp CONNECT     → rule admission → `ingressProxy.forward.tcp` policy
 *   udp ASSOCIATE   → `ingressProxy.forward.udp` policy (reject/proxy/direct)
 *
 * Both feed the SAME egress resolvers as the HTTP ingress (`egress.ts`), and
 * both are loopback-only with no credential (same ADR-0008 §3 contract as the
 * HTTP listener: non-loopback binds are refused at start).
 *
 * It is also what system-proxy mode's OS SOCKS setting points at, and what
 * TUN capture hands UDP to (mihomo socks5 outbound → this listener).
 */
import dgram from 'node:dgram';
import net from 'node:net';
import type { IngressProxyConfig } from '../config/types.js';
import { recordProxyConnect, recordProxyTunnel } from './access-log.js';
import {
  currentForwardConfig,
  isRuleRejected,
  openViaProxy,
  parseProxy,
  resolveConnectEgress,
  resolveUdpEgress,
  type UdpEgress,
} from './egress.js';
import {
  SOCKS5_REP_ADDRESS_TYPE_NOT_SUPPORTED,
  SOCKS5_REP_COMMAND_NOT_SUPPORTED,
  SOCKS5_REP_CONNECTION_REFUSED,
  SOCKS5_REP_GENERAL_FAILURE,
  SOCKS5_REP_HOST_UNREACHABLE,
  SOCKS5_REP_NETWORK_UNREACHABLE,
  SOCKS5_REP_NOT_ALLOWED,
  SOCKS5_REP_SUCCEEDED,
  decodeUdpDatagram,
  encodeUdpDatagram,
  readSocks5Address,
  socks5Reply,
  socks5UdpAssociate,
} from './socks5-wire.js';

export interface Socks5ServerDeps {
  host: string;
  port: number;
  liveIngressProxy?: () => IngressProxyConfig | undefined;
  log?: (msg: string) => void;
}

export interface Socks5ServerHandle {
  port: number;
  activeConnections(): number;
  close(): Promise<void>;
}

function normalizeHost(host: string): string {
  return (host || '').trim().replace(/^\[|\]$/g, '');
}

function mappedAddress(addr: string | undefined): string {
  if (!addr) return '';
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}

function sameUdpEndpoint(
  rinfo: { address: string; port: number },
  client: { address: string; port: number },
): boolean {
  return mappedAddress(rinfo.address) === mappedAddress(client.address) && rinfo.port === client.port;
}

function formatConnectHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/**
 * Start the loopback SOCKS5 listener. Resolves once bound; startup bind
 * failures reject (the caller surfaces the same failure path as the HTTP
 * listener).
 */
export async function createSocks5Server(deps: Socks5ServerDeps): Promise<Socks5ServerHandle> {
  const log = deps.log ?? (() => {});
  const active = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    active.add(socket);
    socket.on('close', () => active.delete(socket));
    socket.on('error', () => {
      try {
        socket.destroy();
      } catch {}
    });
    handleClient(socket);
  });

  function handleClient(socket: net.Socket): void {
    let buf: Buffer = Buffer.alloc(0);
    let phase: 'greeting' | 'request' | 'done' = 'greeting';

    const fail = (code: number): void => {
      phase = 'done';
      socket.removeListener('data', onData);
      try {
        socket.setTimeout(0);
      } catch {}
      try {
        socket.end(socks5Reply(code));
      } catch {}
    };

    const onData = (chunk: Buffer): void => {
      if (phase === 'done') return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      pump();
    };

    const pump = (): void => {
      if (phase === 'greeting') {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05) {
          phase = 'done';
          socket.destroy();
          return;
        }
        const nmethods = buf[1];
        if (buf.length < 2 + nmethods) return;
        const methods = buf.subarray(2, 2 + nmethods);
        buf = buf.subarray(2 + nmethods);
        if (!methods.includes(0x00)) {
          phase = 'done';
          socket.removeListener('data', onData);
          socket.end(Buffer.from([0x05, 0xff]));
          return;
        }
        socket.write(Buffer.from([0x05, 0x00]));
        phase = 'request';
      }
      if (phase !== 'request') return;
      if (buf.length < 4) return;
      if (buf[0] !== 0x05) {
        phase = 'done';
        socket.destroy();
        return;
      }
      const cmd = buf[1];
      const atyp = buf[3];
      let headerLen: number;
      if (atyp === 0x01) headerLen = 4 + 4 + 2;
      else if (atyp === 0x04) headerLen = 4 + 16 + 2;
      else if (atyp === 0x03) {
        if (buf.length < 5) return;
        headerLen = 5 + buf[4] + 2;
      } else {
        fail(SOCKS5_REP_ADDRESS_TYPE_NOT_SUPPORTED);
        return;
      }
      if (buf.length < headerLen) return;
      const addr = readSocks5Address(buf, 3);
      if (!addr) {
        fail(SOCKS5_REP_GENERAL_FAILURE);
        return;
      }
      const rest = buf.subarray(addr.next);
      buf = Buffer.alloc(0);
      phase = 'done';
      socket.removeListener('data', onData);
      try {
        socket.setTimeout(0);
      } catch {}
      const host = normalizeHost(addr.host);
      const port = addr.port;
      if (cmd === 0x01) {
        if (rest.length) socket.unshift(rest);
        void handleConnect(socket, host, port);
        return;
      }
      if (cmd === 0x03) {
        void handleUdpAssociate(socket, host, port);
        return;
      }
      fail(SOCKS5_REP_COMMAND_NOT_SUPPORTED);
    };

    socket.on('data', onData);
    // The handshake is tiny; a client that never finishes it must not hold a
    // socket forever (10s, not a policy timeout).
    socket.setTimeout(10_000, () => {
      if (phase !== 'done') socket.destroy();
      else socket.setTimeout(0);
    });
  }

  async function handleConnect(socket: net.Socket, host: string, port: number): Promise<void> {
    const started = Date.now();
    const display = `${formatConnectHost(host)}:${port}`;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      socket.end(socks5Reply(SOCKS5_REP_GENERAL_FAILURE));
      return;
    }
    if (isRuleRejected(host)) {
      log(`socks5 reject CONNECT ${display} (rule)`);
      recordProxyConnect({ host, port, note: 'socks5 connect (rejected by rule)' });
      socket.end(socks5Reply(SOCKS5_REP_NOT_ALLOWED));
      return;
    }
    const egress = resolveConnectEgress(host);
    if (egress.via === 'blocked') {
      log(`socks5 refuse CONNECT ${display} (egress unavailable, no outbound proxy)`);
      recordProxyConnect({ host, port, note: 'socks5 connect (egress unavailable, no outbound proxy)' });
      socket.end(socks5Reply(SOCKS5_REP_NETWORK_UNREACHABLE));
      return;
    }
    const mode = currentForwardConfig().tcp;
    let upstream: net.Socket;
    try {
      if (egress.via === 'proxy') {
        upstream = await openViaProxy(egress.url, host, port);
      } else if (egress.via === 'direct' && egress.bypassUrl) {
        upstream = await openViaProxy(egress.bypassUrl, host, port);
      } else {
        upstream = await new Promise<net.Socket>((resolve, reject) => {
          const s = net.connect({ host, port });
          const timer = setTimeout(() => {
            s.destroy();
            reject(Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' }));
          }, 15_000);
          s.once('connect', () => {
            clearTimeout(timer);
            resolve(s);
          });
          s.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
      }
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      const replyCode =
        code === 'ECONNREFUSED'
          ? SOCKS5_REP_CONNECTION_REFUSED
          : code === 'ENETUNREACH'
            ? SOCKS5_REP_NETWORK_UNREACHABLE
            : code === 'EHOSTUNREACH'
              ? SOCKS5_REP_HOST_UNREACHABLE
              : SOCKS5_REP_GENERAL_FAILURE;
      log(`socks5 tunnel failed for ${display}: ${(err as Error)?.message || err}`);
      recordProxyConnect({
        host,
        port,
        note: `socks5 connect (tunnel failed: ${(err as { code?: string })?.code || (err as Error)?.message || err})`,
      });
      try {
        socket.end(socks5Reply(replyCode));
      } catch {}
      return;
    }

    const via =
      egress.via === 'proxy'
        ? egress.url.startsWith('socks5') ? 'socks5 proxy' : 'outbound proxy'
        : egress.via === 'direct' && egress.bypassUrl
          ? 'direct (tun bypass)'
          : 'direct';
    log(`socks5 tunnel ${display} (${mode === 'rules' ? 'rules' : mode} → ${via})`);
    recordProxyConnect({ host, port, note: `socks5 connect (${via})` });
    let reqBytes = 0;
    let respBytes = 0;
    let closed = false;
    const finish = (note: string): void => {
      if (closed) return;
      closed = true;
      recordProxyTunnel({ host, port, note, reqBytes, respBytes, durationMs: Date.now() - started });
    };
    try {
      socket.write(socks5Reply(SOCKS5_REP_SUCCEEDED, '127.0.0.1', 0));
      socket.on('data', (d) => {
        reqBytes += d.length;
      });
      upstream.on('data', (d) => {
        respBytes += d.length;
      });
      socket.pipe(upstream);
      upstream.pipe(socket);
      upstream.on('close', () => finish('socks5 tunnel closed'));
      upstream.on('error', (err) => {
        finish(`socks5 tunnel error: ${(err as { code?: string })?.code || err}`);
        try {
          socket.destroy();
        } catch {}
      });
      socket.on('error', () => {
        try {
          upstream.destroy();
        } catch {}
      });
      socket.on('close', () => {
        try {
          upstream.destroy();
        } catch {}
      });
    } catch (err) {
      upstream.destroy();
      try {
        socket.destroy();
      } catch {}
      finish(`socks5 tunnel failed: ${(err as Error)?.message || err}`);
    }
  }

  async function handleUdpAssociate(socket: net.Socket, _host: string, port: number): Promise<void> {
    const policy: UdpEgress = resolveUdpEgress();
    if (policy.via === 'reject') {
      log('socks5 UDP ASSOCIATE refused (forward.udp = reject)');
      recordProxyConnect({ host: 'udp', port: 0, note: 'socks5 udp associate (refused: forward.udp=reject)' });
      socket.end(socks5Reply(SOCKS5_REP_COMMAND_NOT_SUPPORTED));
      return;
    }
    if (policy.via === 'blocked') {
      log('socks5 UDP ASSOCIATE refused (forward.udp = proxy, but no UDP-capable outbound proxy)');
      recordProxyConnect({ host: 'udp', port: 0, note: 'socks5 udp associate (no UDP-capable outbound proxy)' });
      socket.end(socks5Reply(SOCKS5_REP_GENERAL_FAILURE));
      return;
    }

    let upstreamControl: net.Socket | undefined;
    let relayHost: string | undefined;
    let relayPort = 0;
    const upstreamUrl =
      policy.via === 'proxy' ? policy.url : policy.via === 'direct' ? policy.bypassUrl : undefined;
    if (upstreamUrl) {
      const p = parseProxy(upstreamUrl);
      if (!p || p.scheme !== 'socks5') {
        socket.end(socks5Reply(SOCKS5_REP_GENERAL_FAILURE));
        return;
      }
      try {
        const assoc = await socks5UdpAssociate({
          host: p.host,
          port: p.port,
          ...(p.username ? { username: p.username } : {}),
          ...(p.password ? { password: p.password } : {}),
        });
        upstreamControl = assoc.control;
        relayHost = assoc.relayHost;
        relayPort = assoc.relayPort;
        // The upstream controls the lifetime of the association; a dropped
        // control connection tears down the relay (RFC 1928 §7).
        upstreamControl.on('error', () => {});
        upstreamControl.on('close', () => {
          try {
            socket.destroy();
          } catch {}
        });
      } catch (err) {
        log(`socks5 udp associate upstream failed: ${(err as Error)?.message || err}`);
        recordProxyConnect({ host: 'udp', port: 0, note: 'socks5 udp associate (upstream failed)' });
        socket.end(socks5Reply(SOCKS5_REP_GENERAL_FAILURE));
        return;
      }
    }
    const viaLabel =
      policy.via === 'proxy' ? 'proxy' : upstreamUrl ? 'direct (tun bypass)' : 'direct';
    log(`socks5 udp associate accepted (${viaLabel})`);
    recordProxyConnect({ host: 'udp', port: 0, note: `socks5 udp associate (${viaLabel})` });

    // Relay socket: bound to loopback on the family of the relay it speaks to.
    // A direct relay with only an IPv4 socket cannot reach IPv6 remotes; that
    // is the only unsupported direct case (proxy mode follows relayHost).
    const family = relayHost && net.isIPv6(relayHost) ? 6 : 4;
    const bindAddr = family === 6 ? '::1' : '127.0.0.1';
    const udp = dgram.createSocket(family === 6 ? 'udp6' : 'udp4');
    const peerAddress = mappedAddress(socket.remoteAddress) || bindAddr;
    // RFC 1928 §7: DST.ADDR/DST.PORT is the endpoint the client will send from.
    // Port 0 means "unknown yet" and the first datagram from the TCP peer pins
    // it. A non-zero declared port is honoured immediately; replies never go to
    // a later datagram that arrived from a different local socket.
    let clientAddr: { address: string; port: number } | null =
      Number.isInteger(port) && port > 0 ? { address: peerAddress, port } : null;
    let closed = false;

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      try {
        udp.close();
      } catch {}
      try {
        upstreamControl?.destroy();
      } catch {}
    };
    socket.on('error', cleanup);
    socket.on('close', cleanup);
    socket.on('end', cleanup);
    udp.on('error', (err) => {
      log(`socks5 udp socket error: ${(err as Error)?.message || err}`);
      cleanup();
      try {
        socket.destroy();
      } catch {}
    });

    udp.on('message', (msg, rinfo) => {
      if (upstreamUrl) {
        // Upstream relay reply already carries a SOCKS5 UDP header — relay it
        // verbatim to the client endpoint established by its first datagram.
        if (rinfo.port === relayPort) {
          if (clientAddr) {
            udp.send(msg, clientAddr.port, clientAddr.address, (err) => {
              if (err) log(`socks5 udp reply to client failed: ${err.message}`);
            });
          }
          return;
        }
        // Pin once. A later datagram from another local socket must not steal
        // the association and receive the upstream replies.
        if (clientAddr && !sameUdpEndpoint(rinfo, clientAddr)) return;
        if (!clientAddr) {
          if (mappedAddress(rinfo.address) !== peerAddress) return;
          clientAddr = { address: mappedAddress(rinfo.address), port: rinfo.port };
        }
        const parsed = decodeUdpDatagram(msg);
        if (!parsed) return;
        const host = normalizeHost(parsed.host);
        if (!Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) return;
        if (isRuleRejected(host)) return;
        if (!relayHost) return;
        const encapsulated = encodeUdpDatagram(host, parsed.port, parsed.payload);
        udp.send(encapsulated, relayPort, relayHost, (err) => {
          if (err) log(`socks5 udp upstream send failed: ${err.message}`);
        });
        return;
      }
      // Direct mode: one association serves one client endpoint. The first
      // valid encapsulated datagram pins that endpoint; anything arriving from
      // any other source is a remote peer's reply and gets re-encapsulated
      // back. This stays correct for a loopback TARGET too (its reply shares
      // 127.0.0.1 but not the client's ephemeral port).
      if (clientAddr && !sameUdpEndpoint(rinfo, clientAddr)) {
        // A second local client speaks SOCKS5 UDP framing. A remote peer's
        // reply is the raw payload, so only the raw form is relayed back.
        if (decodeUdpDatagram(msg)) return;
        const reply = encodeUdpDatagram(rinfo.address, rinfo.port, msg);
        udp.send(reply, clientAddr.port, clientAddr.address, (err) => {
          if (err) log(`socks5 udp direct reply failed: ${err.message}`);
        });
        return;
      }
      const parsed = decodeUdpDatagram(msg);
      if (!parsed) return;
      const host = normalizeHost(parsed.host);
      if (!Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) return;
      if (isRuleRejected(host)) return;
      if (!clientAddr) {
        if (mappedAddress(rinfo.address) !== peerAddress) return;
        clientAddr = { address: mappedAddress(rinfo.address), port: rinfo.port };
      }
      udp.send(parsed.payload, parsed.port, host, (err) => {
        if (err) log(`socks5 udp direct send failed: ${err.message}`);
      });
      return;
    });

    udp.bind(0, bindAddr, () => {
      const bound = udp.address();
      try {
        socket.write(socks5Reply(SOCKS5_REP_SUCCEEDED, bindAddr, bound.port));
      } catch {
        cleanup();
      }
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(deps.port, deps.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const bound = server.address();
  const boundPort = typeof bound === 'object' && bound ? bound.port : deps.port;

  return {
    port: boundPort,
    activeConnections: () => active.size,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of active) {
          try {
            s.destroy();
          } catch {}
        }
        server.close(() => resolve());
      }),
  };
}
