/**
 * Teardown tests for a proxied exchange whose CLIENT goes away (ADR-0018
 * Revision 6). The two leaks these pin were measured on Windows/Bun 1.3.14:
 *
 *  - a tunnel whose client died left the proxy→terminator hop ESTABLISHED
 *    forever, because Bun delivers `end` (not `close`) on the CONNECT socket and
 *    `splice` only destroyed the peer from a `close` handler;
 *  - an in-flight response left the origin socket ESTABLISHED forever,
 *    because on the MITM inner transport NOTHING is delivered when the client dies:
 *    no `req` 'aborted', no `res` 'close', no socket 'close', no write error —
 *    `res.socket` still reads `destroyed: false, readyState: 'open'` minutes
 *    later while the origin keeps producing. Only the wall-clock exchange cap
 *    can bound that exchange, which is what `maxExchangeMs` is.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { describe, it } from 'node:test';
import { CertMinter } from '../../src/ingress-proxy/ca.js';
import { createIngressProxyServer, openOriginCallCount } from '../../src/ingress-proxy/server.js';
import { ensureTestCa } from '../helpers/test-ca.js';

const CRLF = String.fromCharCode(13, 10);

function tmpCaDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-teardown-'));
}

/** Host resolution seam: every upstream dial lands on loopback. */
const toLoopback = ((_h: string, _o: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) =>
  cb(null, [{ address: '127.0.0.1', family: 4 }])) as unknown as tls.ConnectionOptions['lookup'];

/** A TLS origin that answers a request and then streams until the peer closes. */
function streamingOrigin(caDir: string, host: string): Promise<{ port: number; live: net.Socket[]; close(): Promise<void> }> {
  const ca = ensureTestCa(caDir);
  const leaf = new CertMinter(ca).get(host);
  const live: net.Socket[] = [];
  const server = tls.createServer({ key: leaf.key, cert: leaf.cert }, (s) => {
    live.push(s);
    s.on('error', () => {});
    let head = '';
    s.on('data', (d: Buffer) => {
      head += d.toString('latin1');
      if (!head.includes(`${CRLF}${CRLF}`)) return;
      head = '';
      s.write(`HTTP/1.1 200 OK${CRLF}Content-Type: text/event-stream${CRLF}Transfer-Encoding: chunked${CRLF}${CRLF}`);
      const timer = setInterval(() => {
        try {
          s.write(`6${CRLF}data:1${CRLF}`);
        } catch {
          clearInterval(timer);
        }
      }, 50);
      s.on('close', () => clearInterval(timer));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        live,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

/** CONNECT through the proxy, then TLS over the tunnel (a MITM'd HTTPS client). */
function openTunnel(proxyPort: number, target: string, caPem: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, '127.0.0.1', () =>
      sock.write(`CONNECT ${target} HTTP/1.1${CRLF}Host: ${target}${CRLF}${CRLF}`)
    );
    let buf = '';
    const onData = (d: Buffer): void => {
      buf += d.toString('latin1');
      if (!buf.includes(`${CRLF}${CRLF}`)) return;
      sock.removeListener('data', onData);
      const secure = tls.connect({ socket: sock, servername: target.split(':')[0]!, ca: caPem }, () => resolve(secure));
      secure.on('error', reject);
    };
    sock.on('data', onData);
    sock.on('error', reject);
  });
}

async function waitFor(predicate: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

describe('ingress-proxy: teardown of an abandoned exchange', () => {
  it('reclaims the origin call of a stream whose client vanished (wall-clock cap)', async () => {
    const caDir = tmpCaDir();
    const caPem = ensureTestCa(caDir).caCertPem;
    const origin = await streamingOrigin(caDir, 'cap.test');
    const handle = await createIngressProxyServer({
      port: 0,
      host: '127.0.0.1',
      caDir,
      interceptPosture: 'all',
      intercept: async () => false,
      upstreamTls: { ca: caPem, lookup: toLoopback },
      // The cap is what this test is about; keep the other bounds out of the way.
      maxExchangeMs: 200,
      abandonedTunnelMs: 10_000,
      halfCloseReapMs: 10_000,
    });

    const tunnel = await openTunnel(handle.port, `cap.test:${origin.port}`, caPem);
    tunnel.write(`GET /stream HTTP/1.1${CRLF}Host: cap.test${CRLF}${CRLF}`);
    await waitFor(() => origin.live.length === 1, 3000, 'the origin to accept the stream');
    // The client "dies": no FIN, no read of the rest.
    tunnel.destroy();
    // Assert on the PROXY's own bookkeeping: whether the peer observes its own
    // close is exactly the signal this runtime withholds (see the file header).
    await waitFor(() => openOriginCallCount() === 0, 3000, 'the origin call to be released');

    await origin.close();
    await handle.close();
  });

  it('reaches a clean teardown after a client half-close', async () => {
    const caDir = tmpCaDir();
    const caPem = ensureTestCa(caDir).caCertPem;
    const origin = await streamingOrigin(caDir, 'half.test');
    const handle = await createIngressProxyServer({
      port: 0,
      host: '127.0.0.1',
      caDir,
      interceptPosture: 'all',
      intercept: async () => false,
      upstreamTls: { ca: caPem, lookup: toLoopback },
      maxExchangeMs: 300,
      abandonedTunnelMs: 60_000,
      halfCloseReapMs: 200,
    });

    const tunnel = await openTunnel(handle.port, `half.test:${origin.port}`, caPem);
    tunnel.write(`GET /stream HTTP/1.1${CRLF}Host: half.test${CRLF}${CRLF}`);
    await waitFor(() => origin.live.length === 1, 3000, 'the origin to accept the stream');
    // Half-close: the client stops writing but never reads the rest — the shape
    // Bun reports with `end` only, so the hop used to stay ESTABLISHED forever.
    tunnel.end();
    // Assert on the PROXY's own bookkeeping: whether the peer observes its own
    // close is exactly the signal this runtime withholds (see the file header).
    await waitFor(() => openOriginCallCount() === 0, 3000, 'the origin call to be released');
    await waitFor(() => handle.activeConnections() === 0, 3000, 'no admission slot survives the teardown');

    await origin.close();
    await handle.close();
  });
});

test('the console status reports the counters the leak was invisible through', async () => {
  const { getIngressProxyStatus, setIngressProxyLiveCounters, setIngressProxyStatus } = await import(
    '../../src/ingress-proxy/status.js'
  );
  // A proxy that never started answers with its boot-time record only — no
  // counters, no exception: the console renders the same fields either way.
  setIngressProxyLiveCounters(null);
  setIngressProxyStatus({ running: false });
  assert.equal(getIngressProxyStatus().connections, undefined);
  // Once the listener exists the counters are READ LIVE, never cached: this is
  // the number an operator compares against `netstat` while a leak is suspected.
  setIngressProxyStatus({ running: true, port: 4555 });
  let connections = 7;
  setIngressProxyLiveCounters(() => ({ connections, originCalls: 3, maxConnections: 512 }));
  assert.equal(getIngressProxyStatus().connections, 7);
  assert.equal(getIngressProxyStatus().originCalls, 3);
  assert.equal(getIngressProxyStatus().maxConnections, 512);
  connections = 0;
  assert.equal(getIngressProxyStatus().connections, 0, 'a second read must reflect the current occupancy');
  setIngressProxyLiveCounters(null);
  setIngressProxyStatus({ running: false });
});

test('a plain exchange holds its slot only while it is in flight', async () => {
  // A plain (absolute-form) request arrives on a socket the HTTP server owns, and
  // on this runtime that socket has NO probeable handle: `_handle === null`,
  // `destroyed` stays false, and not one of close/end/error/timeout fires when the
  // client process dies. Releasing on socket-close therefore leaked a slot per
  // abandoned keep-alive connection (measured on a live install: 279 slots held
  // against 13 real sockets on the proxy port). The exchange is the unit.
  const origin = http.createServer((_q, r) => {
    setTimeout(() => {
      r.writeHead(200, { 'content-length': '2' });
      r.end('ok');
    }, 400);
  });
  await new Promise<void>((r) => origin.listen(0, '127.0.0.1', () => r()));
  const originPort = (origin.address() as net.AddressInfo).port;
  const handle = await createIngressProxyServer({
    port: 0,
    host: '127.0.0.1',
    caDir: tmpCaDir(),
    intercept: async () => false,
    maxConnections: 8,
    // the abandoned-exchange bound is the response exchange's wall clock; shrink it so
    // the test does not wait an hour for the ceiling
    maxExchangeMs: 1200,
    rules: [{ match: '*', ingress: 'passthrough', egress: 'direct' }],
  });
  try {
    // (1) in flight: the exchange holds a slot
    const inflight = net.connect(handle.port, '127.0.0.1');
    inflight.on('error', () => {});
    await new Promise<void>((r) => inflight.on('connect', () => r()));
    inflight.write(`GET http://127.0.0.1:${originPort}/ HTTP/1.1${CRLF}Host: 127.0.0.1:${originPort}${CRLF}${CRLF}`);
    await waitFor(() => handle.activeConnections() === 1, 2000, 'the in-flight exchange to hold a slot');
    // (2) the client vanishes mid-exchange: the slot comes back anyway
    inflight.destroy();
    await waitFor(() => handle.activeConnections() === 0, 4000, 'the abandoned exchange to give its slot back');
    // (3) a completed exchange on a KEEP-ALIVE socket releases the slot while the
    //     socket stays open — the socket-level release never fires here at all
    const keepAlive = net.connect(handle.port, '127.0.0.1');
    keepAlive.on('error', () => {});
    const body = new Promise<string>((resolve) => {
      let seen = '';
      keepAlive.on('data', (d) => {
        seen += d.toString();
        if (seen.includes('ok')) resolve(seen);
      });
    });
    await new Promise<void>((r) => keepAlive.on('connect', () => r()));
    keepAlive.write(`GET http://127.0.0.1:${originPort}/ HTTP/1.1${CRLF}Host: 127.0.0.1:${originPort}${CRLF}${CRLF}`);
    await body;
    await waitFor(() => handle.activeConnections() === 0, 2000, 'a finished keep-alive exchange to release its slot');
    assert.equal(keepAlive.destroyed, false, 'the connection itself is still open — only the slot went back');
    keepAlive.destroy();
  } finally {
    await handle.close();
    await new Promise<void>((r) => origin.close(() => r()));
  }
});
