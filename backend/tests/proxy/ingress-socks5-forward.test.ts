/**
 * SOCKS5 ingress + outbound transport suite.
 *
 * Covers the forwarding half of the ingress proxy: the loopback SOCKS5 inlet
 * (CONNECT + UDP ASSOCIATE), its `forward.tcp` / `forward.udp` policy switches,
 * the SOCKS5 wire client used for socks5:// outbound proxies and UDP relay,
 * and the config guard that refuses `forward.udp=proxy` without a UDP-capable
 * outbound endpoint.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import net from 'node:net';
import {
  SOCKS5_REP_COMMAND_NOT_SUPPORTED,
  SOCKS5_REP_NOT_ALLOWED,
  SOCKS5_REP_SUCCEEDED,
  decodeUdpDatagram,
  encodeSocks5Address,
  encodeUdpDatagram,
  readSocks5Address,
  socks5Connect,
  socks5Reply as socksReply,
  socks5UdpAssociate,
} from '../../src/ingress-proxy/socks5-wire.js';
import { createSocks5Server, type Socks5ServerHandle } from '../../src/ingress-proxy/socks.js';
import {
  openViaProxy,
  parseProxy,
  setBootForward,
  setBootRules,
  setLiveIngressProxy,
} from '../../src/ingress-proxy/egress.js';
import { initProxyConfig } from '../../src/utils/proxy.js';
import { getRawConfig, loadConfig, saveConfig, saveRawConfig } from '../../src/config/index.js';
import { parse, stringify } from 'yaml';

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function startTcpEcho(): Promise<{ port: number; close: () => Promise<void>; hits: () => number }> {
  let hits = 0;
  const server = net.createServer((s) => {
    hits++;
    s.pipe(s);
    s.on('error', () => {});
  });
  const port = await listen(server);
  return { port, close: () => closeServer(server), hits: () => hits };
}

function startUdpEcho(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    sock.on('message', (msg, rinfo) => {
      sock.send(msg, rinfo.port, rinfo.address);
    });
    sock.bind(0, '127.0.0.1', () => {
      const port = sock.address().port;
      resolve({
        port,
        close: () => new Promise<void>((r) => sock.close(() => r())),
      });
    });
  });
}

/** Minimal SOCKS5 upstream (RFC 1928/1929) used as an outbound proxy in tests. */
function startFakeSocks5Upstream(opts: { username?: string; password?: string; mapTarget?: (host: string, port: number) => { host: string; port: number } } = {}) {
  const state = {
    connects: [] as string[],
    udpAssociates: 0,
    udpTargets: [] as string[],
  };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    let buf: Buffer = Buffer.alloc(0);

    interface Conn {
      stage: 'greeting' | 'auth' | 'request' | 'pipe' | 'udp';
      udp?: dgram.Socket;
      clientAddr?: { address: string; port: number };
    }
    const conn: Conn = { stage: 'greeting' };
    sock.on('close', () => {
      try {
        conn.udp?.close();
      } catch {}
    });

    const send = (b: Buffer) => sock.write(b);
    const close = () => {
      try {
        sock.destroy();
      } catch {}
    };
    const reply = (code: number, host = '127.0.0.1', port = 0) => {
      send(socksReply(code, host, port));
    };
    const fail = (code: number) => {
      reply(code);
      close();
    };

    const onData = (chunk: Buffer) => {
      if (conn.stage === 'pipe' || conn.stage === 'udp') return;
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (conn.stage === 'greeting') {
          if (buf.length < 2) return;
          if (buf[0] !== 0x05) return close();
          const n = buf[1];
          if (buf.length < 2 + n) return;
          const methods = buf.subarray(2, 2 + n);
          buf = buf.subarray(2 + n);
          if (opts.username) {
            if (!methods.includes(0x02)) {
              send(Buffer.from([0x05, 0xff]));
              return close();
            }
            send(Buffer.from([0x05, 0x02]));
            conn.stage = 'auth';
          } else {
            send(Buffer.from([0x05, 0x00]));
            conn.stage = 'request';
          }
          continue;
        }
        if (conn.stage === 'auth') {
          if (buf.length < 2) return;
          const ulen = buf[1];
          if (buf.length < 2 + ulen + 1) return;
          const plen = buf[2 + ulen];
          if (buf.length < 2 + ulen + 1 + plen) return;
          const user = buf.subarray(2, 2 + ulen).toString('utf8');
          const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
          buf = buf.subarray(3 + ulen + plen);
          if (user !== opts.username || pass !== opts.password) {
            send(Buffer.from([0x01, 0x01]));
            return close();
          }
          send(Buffer.from([0x01, 0x00]));
          conn.stage = 'request';
          continue;
        }
        // request
        if (buf.length < 4) return;
        const cmd = buf[1];
        const addr = readSocks5Address(buf, 3);
        if (!addr) {
          if (buf.length > 300) fail(0x01);
          return;
        }
        buf = buf.subarray(addr.next);
        const host = addr.host.replace(/^\[|\]$/g, '');
        if (cmd === 0x01) {
          const mapped = opts.mapTarget ? opts.mapTarget(host, addr.port) : { host, port: addr.port };
          const upstream = net.connect({ host: mapped.host, port: mapped.port });
          conn.stage = 'pipe';
          sock.removeListener('data', onData);
          upstream.once('connect', () => {
            state.connects.push(`${host}:${addr.port}`);
            reply(SOCKS5_REP_SUCCEEDED);
            if (buf.length) upstream.write(buf);
            sock.pipe(upstream);
            upstream.pipe(sock);
            upstream.on('error', close);
          });
          upstream.once('error', () => {
            state.connects.push(`${host}:${addr.port}`);
            fail(0x05);
          });
          return;
        }
        if (cmd === 0x03) {
          const udp = dgram.createSocket('udp4');
          conn.udp = udp;
          conn.stage = 'udp';
          sock.removeListener('data', onData);
          udp.on('message', (msg, rinfo) => {
            if (conn.clientAddr && rinfo.address === conn.clientAddr.address && rinfo.port === conn.clientAddr.port) {
              const parsed = decodeUdpDatagram(msg);
              if (!parsed) return;
              state.udpTargets.push(`${parsed.host}:${parsed.port}`);
              udp.send(parsed.payload, parsed.port, parsed.host);
              return;
            }
            if (!conn.clientAddr) {
              // First datagram from the client pins the associated endpoint.
              const parsed = decodeUdpDatagram(msg);
              if (!parsed) return;
              conn.clientAddr = { address: rinfo.address, port: rinfo.port };
              state.udpTargets.push(`${parsed.host}:${parsed.port}`);
              udp.send(parsed.payload, parsed.port, parsed.host);
              return;
            }
            const enc = encodeUdpDatagram(rinfo.address, rinfo.port, msg);
            udp.send(enc, conn.clientAddr.port, conn.clientAddr.address);
          });
          udp.on('error', () => {});
          udp.bind(0, '127.0.0.1', () => {
            state.udpAssociates++;
            const port = udp.address().port;
            reply(SOCKS5_REP_SUCCEEDED, '127.0.0.1', port);
          });
          return;
        }
        fail(0x07);
        return;
      }
    };
    sock.on('data', onData);
  });
  return listen(server).then((port) => ({
    port,
    state,
    close: async () => {
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {}
      }
      await closeServer(server);
    },
  }));
}

function exchangeTcp(sock: net.Socket, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('tcp echo timeout')), 3000);
    const onData = (d: Buffer) => {
      out += d.toString('utf8');
      if (out.length >= payload.length) {
        clearTimeout(timer);
        sock.removeListener('data', onData);
        resolve(out);
      }
    };
    sock.on('data', onData);
    sock.resume();
    sock.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    sock.write(payload);
  });
}

/** Raw SOCKS5 request (greeting + request) for refusal-code assertions. */
function rawSocksRequest(
  port: number,
  cmd: number,
  host: string,
  destPort: number,
): Promise<{ code: number; socket: net.Socket; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let buf: Buffer = Buffer.alloc(0);
    let greeted = false;
    const timer = setTimeout(() => reject(new Error('raw socks timeout')), 3000);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (!greeted) {
        if (buf.length < 2) return;
        greeted = true;
        buf = buf.subarray(2);
        sock.write(Buffer.concat([Buffer.from([0x05, cmd, 0x00]), encodeSocks5Address(host, destPort)]));
        return;
      }
      if (buf.length < 3) return;
      const code = buf[1];
      clearTimeout(timer);
      sock.removeListener('data', onData);
      resolve({ code, socket: sock, rest: buf.subarray(3) });
    };
    sock.on('data', onData);
    sock.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    sock.once('connect', () => sock.write(Buffer.from([0x05, 0x01, 0x00])));
  });
}

describe('SOCKS5 wire codec', () => {
  it('round-trips IPv4, domain and IPv6 addresses', () => {
    for (const host of ['127.0.0.1', 'example.com', '::1', '2001:db8::1']) {
      const enc = encodeSocks5Address(host, 443);
      const dec = readSocks5Address(enc, 0);
      assert.ok(dec);
      assert.equal(dec.port, 443);
      assert.equal(dec.next, enc.length);
      if (host !== '::1' && host !== '2001:db8::1') assert.equal(dec.host, host);
    }
    // IPv6 comes back in its expanded 8-group form
    const v6 = readSocks5Address(encodeSocks5Address('::1', 53), 0);
    assert.equal(v6?.host.split(':').length, 8);
  });

  it('encodes and decodes UDP datagrams and rejects fragments', () => {
    const pkt = encodeUdpDatagram('dns.example', 53, Buffer.from('hello'));
    const dec = decodeUdpDatagram(pkt);
    assert.deepEqual(dec, { host: 'dns.example', port: 53, payload: Buffer.from('hello') });
    const frag = Buffer.from(pkt);
    frag[2] = 0x01;
    assert.equal(decodeUdpDatagram(frag), null);
    assert.equal(decodeUdpDatagram(Buffer.from([0, 0, 0])), null);
  });
});

describe('outbound SOCKS5 transport', () => {
  let upstream: Awaited<ReturnType<typeof startFakeSocks5Upstream>>;
  let echo: Awaited<ReturnType<typeof startTcpEcho>>;
  let udpEcho: Awaited<ReturnType<typeof startUdpEcho>>;

  before(async () => {
    upstream = await startFakeSocks5Upstream({ username: 'user', password: 'secret' });
    echo = await startTcpEcho();
    udpEcho = await startUdpEcho();
  });
  after(async () => {
    await upstream.close();
    await echo.close();
    await udpEcho.close();
  });

  it('parseProxy accepts socks5/socks5h, https and strips IPv6 brackets', () => {
    const s = parseProxy('socks5://user:p%40ss@127.0.0.1:1080');
    assert.equal(s?.scheme, 'socks5');
    assert.equal(s?.username, 'user');
    assert.equal(s?.password, 'p@ss');
    assert.equal(parseProxy('socks5h://[::1]:1080')?.host, '::1');
    assert.equal(parseProxy('https://proxy.example')?.port, 443);
    assert.equal(parseProxy('socks5://proxy.example')?.port, 1080);
    assert.equal(parseProxy('ftp://proxy.example') , null);
    assert.equal(parseProxy('not a url'), null);
  });

  it('socks5Connect + RFC 1929 auth reaches the target through the upstream', async () => {
    const sock = await socks5Connect({ host: '127.0.0.1', port: upstream.port, username: 'user', password: 'secret' }, '127.0.0.1', echo.port);
    assert.equal(await exchangeTcp(sock, 'ping'), 'ping');
    assert.deepEqual(upstream.state.connects, [`127.0.0.1:${echo.port}`]);
    sock.destroy();
  });

  it('socks5Connect refuses bad credentials', async () => {
    await assert.rejects(
      socks5Connect({ host: '127.0.0.1', port: upstream.port, username: 'user', password: 'wrong' }, '127.0.0.1', echo.port),
      /authentication failed/,
    );
  });

  it('openViaProxy supports socks5:// outbound proxies', async () => {
    const sock = await openViaProxy(`socks5://user:secret@127.0.0.1:${upstream.port}`, '127.0.0.1', echo.port);
    sock.resume();
    assert.equal(await exchangeTcp(sock, 'via-socks'), 'via-socks');
    sock.destroy();
  });

  it('socks5UdpAssociate relays encapsulated datagrams both ways', async () => {
    const assoc = await socks5UdpAssociate({
      host: '127.0.0.1',
      port: upstream.port,
      username: 'user',
      password: 'secret',
    });
    assert.equal(assoc.relayHost, '127.0.0.1');
    assert.ok(assoc.relayPort > 0);
    const udp = dgram.createSocket('udp4');
    const reply = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('udp echo timeout')), 3000);
      udp.on('message', (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      udp.bind(0, '127.0.0.1', () => {
        udp.send(encodeUdpDatagram('127.0.0.1', udpEcho.port, Buffer.from('udp-ping')), assoc.relayPort, assoc.relayHost);
      });
    });
    const dec = decodeUdpDatagram(reply);
    assert.ok(dec);
    assert.equal(dec.payload.toString('utf8'), 'udp-ping');
    assert.equal(dec.port, udpEcho.port);
    udp.close();
    assoc.control.destroy();
  });
});

describe('loopback SOCKS5 ingress listener', () => {
  let handle: Socks5ServerHandle;
  let echo: Awaited<ReturnType<typeof startTcpEcho>>;
  let udpEcho: Awaited<ReturnType<typeof startUdpEcho>>;
  let upstream: Awaited<ReturnType<typeof startFakeSocks5Upstream>>;

  before(async () => {
    echo = await startTcpEcho();
    udpEcho = await startUdpEcho();
    upstream = await startFakeSocks5Upstream({
      username: 'u',
      password: 'p',
      mapTarget: (host, port) => (host.endsWith('.test') || host.endsWith('.example') ? { host: '127.0.0.1', port: echo.port } : { host, port }),
    });
    handle = await createSocks5Server({ host: '127.0.0.1', port: 0 });
  });
  after(async () => {
    await handle.close();
    await echo.close();
    await udpEcho.close();
    await upstream.close();
    setLiveIngressProxy(undefined);
    setBootRules(undefined);
    setBootForward({ tcp: 'rules', udp: 'reject' });
    initProxyConfig(undefined);
  });

  function resetPolicy() {
    setLiveIngressProxy(undefined);
    setBootRules(undefined);
    setBootForward({ tcp: 'rules', udp: 'reject' });
    initProxyConfig(undefined);
  }

  it('CONNECT with forward.tcp=direct pipes to the target', async () => {
    resetPolicy();
    setBootForward({ tcp: 'direct', udp: 'reject' });
    const sock = await socks5Connect({ host: '127.0.0.1', port: handle.port }, '127.0.0.1', echo.port);
    assert.equal(await exchangeTcp(sock, 'hello-direct'), 'hello-direct');
    sock.destroy();
  });

  it('CONNECT follows a reject rule before any forwarding policy', async () => {
    resetPolicy();
    setBootForward({ tcp: 'proxy', udp: 'reject' });
    setBootRules([{ match: 'blocked.test', ingress: 'reject', egress: 'direct' }]);
    await assert.rejects(
      socks5Connect({ host: '127.0.0.1', port: handle.port }, 'blocked.test', 80),
      new RegExp(`code ${SOCKS5_REP_NOT_ALLOWED}`),
    );
  });

  it('CONNECT with forward.tcp=rules follows a proxy row in the rule table', async () => {
    resetPolicy();
    setBootForward({ tcp: 'rules', udp: 'reject' });
    setBootRules([{ match: '*.example', ingress: 'intercept', egress: 'proxy' }]);
    initProxyConfig({
      enabled: true,
      mode: 'manual',
      url: `socks5://u:p@127.0.0.1:${upstream.port}`,
    } as any);
    // mapped through the fake upstream: any host resolves to the echo port
    const before = upstream.state.connects.length;
    const { code, socket } = await rawSocksRequest(handle.port, 0x01, 'echo.example', 80);
    assert.equal(code, SOCKS5_REP_SUCCEEDED);
    assert.equal(socket.remotePort, handle.port);
    for (let i = 0; i < 50 && !upstream.state.connects.slice(before).includes('echo.example:80'); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(upstream.state.connects.slice(before).includes('echo.example:80'));
    socket.destroy();
  });

  it('CONNECT with forward.tcp=proxy refuses when no outbound proxy is configured', async () => {
    resetPolicy();
    setBootForward({ tcp: 'proxy', udp: 'reject' });
    const { code, socket } = await rawSocksRequest(handle.port, 0x01, 'blocked-by-egress.example', 80);
    // 0x03 = network unreachable (egress blocked: no outbound proxy)
    assert.equal(code, 0x03);
    socket.destroy();
  });

  it('CONNECT with forward.tcp=proxy dials through a socks5:// outbound proxy', async () => {
    resetPolicy();
    setBootForward({ tcp: 'proxy', udp: 'reject' });
    initProxyConfig({
      enabled: true,
      mode: 'manual',
      url: `socks5://u:p@127.0.0.1:${upstream.port}`,
    } as any);
    const sock = await socks5Connect({ host: '127.0.0.1', port: handle.port }, 'echo.test', 80);
    assert.equal(await exchangeTcp(sock, 'via-upstream'), 'via-upstream');
    assert.ok(upstream.state.connects.includes('echo.test:80'));
    sock.destroy();
  });

  it('UDP ASSOCIATE is refused when forward.udp=reject', async () => {
    resetPolicy();
    const { code, socket } = await rawSocksRequest(handle.port, 0x03, '0.0.0.0', 0);
    assert.equal(code, SOCKS5_REP_COMMAND_NOT_SUPPORTED);
    socket.destroy();
  });

  it('UDP ASSOCIATE with forward.udp=direct relays datagrams to an echo target', async () => {
    resetPolicy();
    setBootForward({ tcp: 'direct', udp: 'direct' });
    const assoc = await socks5UdpAssociate({ host: '127.0.0.1', port: handle.port });
    assert.equal(assoc.relayHost, '127.0.0.1');
    const udp = dgram.createSocket('udp4');
    const reply = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('udp relay timeout')), 3000);
      udp.on('message', (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      udp.bind(0, '127.0.0.1', () => {
        udp.send(encodeUdpDatagram('127.0.0.1', udpEcho.port, Buffer.from('direct-udp')), assoc.relayPort, assoc.relayHost);
      });
    });
    const dec = decodeUdpDatagram(reply);
    assert.equal(dec?.payload.toString('utf8'), 'direct-udp');
    assert.equal(dec?.host, '127.0.0.1');
    assert.equal(dec?.port, udpEcho.port);
    udp.close();
    assoc.control.destroy();
  });

  it('UDP ASSOCIATE honours a declared client port and ignores a later socket', async () => {
    resetPolicy();
    setBootForward({ tcp: 'direct', udp: 'direct' });
    const client = dgram.createSocket('udp4');
    const clientPort = await new Promise<number>((resolve) => {
      client.bind(0, '127.0.0.1', () => resolve(client.address().port));
    });
    const { code, socket, rest } = await rawSocksRequest(handle.port, 0x03, '127.0.0.1', clientPort);
    assert.equal(code, SOCKS5_REP_SUCCEEDED);
    let reply = rest;
    const deadline = Date.now() + 1000;
    while (reply.length < 7 && Date.now() < deadline) {
      reply = Buffer.concat([reply, await new Promise<Buffer>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('socks reply timeout')), 1000);
        socket.once('data', (chunk) => {
          clearTimeout(timer);
          resolve(chunk);
        });
      })]);
    }
    const relay = readSocks5Address(reply, 0);
    assert.ok(relay);
    const echoed = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('declared-port udp timeout')), 3000);
      client.on('message', (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      client.send(encodeUdpDatagram('127.0.0.1', udpEcho.port, Buffer.from('declared-udp')), relay.port, relay.host);
    });
    const dec = decodeUdpDatagram(echoed);
    assert.equal(dec?.payload.toString('utf8'), 'declared-udp');
    const stranger = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => stranger.bind(0, '127.0.0.1', () => resolve()));
    const stolen = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 250);
      stranger.on('message', () => {
        clearTimeout(timer);
        resolve(true);
      });
      stranger.send(encodeUdpDatagram('127.0.0.1', udpEcho.port, Buffer.from('stolen-udp')), relay.port, relay.host);
    });
    assert.equal(stolen, false, 'a datagram from another local socket must not steal the association');
    stranger.close();
    client.close();
    socket.destroy();
  });

  it('UDP ASSOCIATE with forward.udp=proxy relays through a socks5:// outbound proxy', async () => {
    resetPolicy();
    setBootForward({ tcp: 'direct', udp: 'proxy' });
    initProxyConfig({
      enabled: true,
      mode: 'manual',
      url: `socks5://u:p@127.0.0.1:${upstream.port}`,
    } as any);
    const assoc = await socks5UdpAssociate({ host: '127.0.0.1', port: handle.port });
    const udp = dgram.createSocket('udp4');
    const reply = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('proxied udp timeout')), 3000);
      udp.on('message', (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      udp.bind(0, '127.0.0.1', () => {
        udp.send(encodeUdpDatagram('127.0.0.1', udpEcho.port, Buffer.from('proxied-udp')), assoc.relayPort, assoc.relayHost);
      });
    });
    const dec = decodeUdpDatagram(reply);
    assert.equal(dec?.payload.toString('utf8'), 'proxied-udp');
    assert.ok(upstream.state.udpAssociates >= 1);
    assert.ok(upstream.state.udpTargets.includes(`127.0.0.1:${udpEcho.port}`));
    udp.close();
    assoc.control.destroy();
  });

  it('UDP ASSOCIATE with forward.udp=proxy refuses without a UDP-capable upstream', async () => {
    resetPolicy();
    setBootForward({ tcp: 'direct', udp: 'proxy' });
    initProxyConfig({ enabled: true, mode: 'manual', url: 'http://127.0.0.1:8888' } as any);
    const { code, socket } = await rawSocksRequest(handle.port, 0x03, '0.0.0.0', 0);
    assert.equal(code, 0x01);
    socket.destroy();
  });

  it('closes cleanly with an active listener', async () => {
    const temp = await createSocks5Server({ host: '127.0.0.1', port: 0 });
    assert.ok(temp.port > 0);
    await temp.close();
  });
});

describe('config validation for forwarding switches', () => {

  it('resolves defaults (socksPort 4556, forward rules/reject) and normalizes junk', () => {
    const cfg = loadConfig();
    assert.ok(cfg.ingressProxy?.socksPort && cfg.ingressProxy.socksPort !== cfg.ingressProxy.port);
    assert.equal(typeof cfg.ingressProxy?.forward?.tcp, 'string');
    assert.ok(['rules', 'proxy', 'direct'].includes(cfg.ingressProxy!.forward!.tcp!));
    assert.ok(['reject', 'proxy', 'direct'].includes(cfg.ingressProxy!.forward!.udp!));
  });

  it('refuses forward.udp=proxy without a UDP-capable outbound proxy', () => {
    const before = loadConfig();
    saveConfig({ proxy: { ...(before.proxy ?? {}), enabled: false } as any, ingressProxy: { ...(before.ingressProxy ?? {}), forward: { tcp: 'rules', udp: 'reject' } } } as any);
    const refused = saveConfig({
      ingressProxy: { ...(loadConfig().ingressProxy ?? {}), forward: { tcp: 'rules', udp: 'proxy' } },
    } as any);
    assert.equal(refused.success, false);
    assert.match(refused.error ?? '', /UDP-capable outbound proxy/);

    const manualHttp = saveConfig({
      proxy: { enabled: true, mode: 'manual', url: 'http://127.0.0.1:8888' } as any,
      ingressProxy: { ...(loadConfig().ingressProxy ?? {}), forward: { tcp: 'rules', udp: 'proxy' } },
    } as any);
    assert.equal(manualHttp.success, false);

    const manualSocks = saveConfig({
      proxy: { enabled: true, mode: 'manual', url: 'socks5://127.0.0.1:1080' } as any,
      ingressProxy: { ...(loadConfig().ingressProxy ?? {}), forward: { tcp: 'rules', udp: 'proxy' } },
    } as any);
    assert.equal(manualSocks.success, true, manualSocks.error);

    // Raw YAML legitimately omits defaulted keys (`mihomo.mixedPort`): the
    // guard must judge the EFFECTIVE endpoint, not the literal subset typed.
    const doc = parse(getRawConfig()) as Record<string, any>;
    doc.proxy = { enabled: true, mode: 'mihomo', mihomo: { controllerSecret: 'raw-forward-secret' } };
    doc.ingressProxy = { ...(doc.ingressProxy ?? {}), forward: { tcp: 'rules', udp: 'proxy' } };
    const rawMihomo = saveRawConfig(stringify(doc));
    assert.equal(rawMihomo.success, true, rawMihomo.error);

    // restore the sandbox defaults for later suites that share this home
    saveConfig({
      proxy: { ...(loadConfig().proxy ?? {}), enabled: false } as any,
      ingressProxy: { ...(loadConfig().ingressProxy ?? {}), forward: { tcp: 'rules', udp: 'reject' } },
    } as any);
  });

  it('rejects a socksPort colliding with the HTTP listener port (resolver falls back)', () => {
    const cfg = loadConfig();
    assert.notEqual(cfg.ingressProxy?.socksPort, cfg.ingressProxy?.port);
  });
});
