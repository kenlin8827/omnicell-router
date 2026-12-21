import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import http from 'node:http';
import { createIngressProxyServer } from '../../src/ingress-proxy/server.js';
import { shouldRetryOriginAttempt } from '../../src/ingress-proxy/egress.js';
import { CertMinter, type CaMaterial } from '../../src/ingress-proxy/ca.js';
import { ensureTestCa } from '../helpers/test-ca.js';
import { initProxyConfig } from '../../src/utils/proxy.js';
import { setUpstreamTlsReader } from '../../src/ingress-proxy/upstream-tls.js';

/**
 * Origin-call retry. An outbound proxy (mihomo proxy core) closes freshly opened
 * tunnels; the relay must retry ONCE on a fresh tunnel, but only when nothing
 * was delivered to the origin — replaying a partially written request would
 * double-execute it.
 *
 * The first half pins the predicate; the second half drives a real failed
 * tunnel through a fake outbound proxy that drops its first CONNECT.
 */

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const toLoopback = ((_h: string, _o: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) =>
  cb(null, [{ address: '127.0.0.1', family: 4 }])) as unknown as tls.ConnectionOptions['lookup'];

describe('shouldRetryOriginAttempt', () => {
  it('retries a provably unsent call exactly once', () => {
    const err = { code: 'ERR_SOCKET_CLOSED' };
    assert.equal(shouldRetryOriginAttempt(err, { headersSent: false, sentBytes: 0, attempts: 0 }), true);
    assert.equal(shouldRetryOriginAttempt({ code: 'ECONNRESET' }, { headersSent: false, sentBytes: 0, attempts: 0 }), true);
  });

  it('retries the Bun tunnel-drop-mid-handshake code (misclassified as a cert error)', () => {
    // Bun 1.3.14 reports a tunnel dropped after the ClientHello as
    // UNKNOWN_CERTIFICATE_VERIFICATION_ERROR even under rejectUnauthorized:false;
    // it is a transport failure and the replay-safe retry must still fire.
    assert.equal(
      shouldRetryOriginAttempt({ code: 'UNKNOWN_CERTIFICATE_VERIFICATION_ERROR' }, { headersSent: false, sentBytes: 0, attempts: 0 }),
      true
    );
  });

  it('never replays a call that carried bytes or a response', () => {
    assert.equal(shouldRetryOriginAttempt({ code: 'ERR_SOCKET_CLOSED' }, { headersSent: false, sentBytes: 1, attempts: 0 }), false);
    assert.equal(shouldRetryOriginAttempt({ code: 'ERR_SOCKET_CLOSED' }, { headersSent: true, sentBytes: 0, attempts: 0 }), false);
  });

  it('gives up after one retry and ignores non-transport failures', () => {
    assert.equal(shouldRetryOriginAttempt({ code: 'ERR_SOCKET_CLOSED' }, { headersSent: false, sentBytes: 0, attempts: 1 }), false);
    assert.equal(shouldRetryOriginAttempt({ code: 'CERT_HAS_EXPIRED' }, { headersSent: false, sentBytes: 0, attempts: 0 }), false);
    assert.equal(shouldRetryOriginAttempt('boom', { headersSent: false, sentBytes: 0, attempts: 0 }), false);
  });
});

/** A fake outbound proxy: the first CONNECT is accepted, then dropped once the
 *  client body has had time to arrive (so a pump that starts too early has
 *  already consumed it — the exact mis-replay the retry must not do). */
function flakyProxy(dropFirst = true): Promise<{ port: number; connects: () => number; close: () => Promise<void> }> {
  let connects = 0;
  const srv = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  srv.on('connect', (req, socket) => {
    connects += 1;
    const [host, port] = String(req.url).split(':');
    if (dropFirst && connects === 1) {
      // Flush the 200, then let the origin's TLS ClientHello arrive on this
      // tunnel and drop it WITHOUT forwarding anything. Event-driven (not a
      // sleep): the drop lands exactly when the handshake starts, which is
      // after a mis-started pump would have consumed the client body.
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n', () => {
        socket.once('data', () => socket.destroy());
      });
      return;
    }
    // The authority is a fabricated name (the real origin listens on loopback
    // and the proxy reaches it through the `lookup` seam); the fake proxy must
    // not try to resolve it on its own.
    void host;
    const up = net.connect(Number(port), '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.pipe(up);
      up.pipe(socket);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      resolve({
        port,
        connects: () => connects,
        close: () =>
          new Promise((done) => {
            srv.close(() => done());
            // Safety net only: a lingering socket must not hang the suite.
            setTimeout(done, 300);
          }),
      });
    });
  });
}

function originServer(ca: CaMaterial): Promise<{ port: number; close: () => Promise<void> }> {
  const leaf = new CertMinter(ca).get('origin.retry.test');
  const srv = tls.createServer({ key: leaf.key, cert: leaf.cert }, (s) => {
    let buf = Buffer.alloc(0);
    let answered = false;
    s.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0 || answered) return;
      const head = buf.subarray(0, idx).toString('latin1');
      const m = /content-length:\s*(\d+)/i.exec(head);
      const want = m ? Number(m[1]) : 0;
      // Only answer once the WHOLE declared body arrived: a retry that lost
      // the request prefix leaves the origin waiting, and the client sees no
      // response instead of a plausible-looking partial answer.
      if (buf.length - (idx + 4) < want) return;
      answered = true;
      const payload = `safe:${String(want).padStart(8, '0')}`;
      s.end(
        `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`
      );
    });
    s.on('error', () => {});
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      resolve({
        port,
        close: () =>
          new Promise((done) => {
            try {
              srv.close(() => done());
            } catch {
              done();
            }
            // Safety net only: a lingering socket must not hang the suite.
            setTimeout(done, 300);
          }),
      });
    });
  });
}

describe('ingress-proxy: a dropped origin tunnel is retried once', () => {
  after(() => {
    initProxyConfig(undefined);
    setUpstreamTlsReader(() => undefined);
  });

  it('answers 200 with the WHOLE body when the first CONNECT dies before any byte', async () => {
    const ca = ensureTestCa(tmpDir('ocr-fp-retry-ca-'));
    const origin = await originServer(ca);
    const fake = await flakyProxy();
    initProxyConfig({ enabled: true, mode: 'manual', url: `http://127.0.0.1:${fake.port}` });
    setUpstreamTlsReader(() => ({ insecure: true }));
    const proxy = await createIngressProxyServer({
      port: 0,
      host: '127.0.0.1',
      caDir: tmpDir('ocr-fp-retry-ca-dir-'),
      rules: [{ match: '*', ingress: 'intercept', egress: 'proxy' }],
      interceptPosture: 'all',
      intercept: async () => false,
      upstreamTls: { lookup: toLoopback },
    });
    try {
      const sock = await new Promise<net.Socket>((resolve, reject) => {
        const s = net.connect(proxy.port, '127.0.0.1', () => {
          s.write(`CONNECT origin.retry.test:${origin.port} HTTP/1.1\r\nHost: origin.retry.test:${origin.port}\r\n\r\n`);
        });
        let buf = '';
        const onData = (d: Buffer): void => {
          buf += d.toString('latin1');
          if (buf.includes('\r\n\r\n')) {
            s.removeListener('data', onData);
            resolve(s);
          }
        };
        s.on('data', onData);
        s.on('error', reject);
      });
      const client = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const t = tls.connect({ socket: sock, servername: 'origin.retry.test', rejectUnauthorized: false }, () => resolve(t));
        t.on('error', reject);
      });
      // A body big enough that a retry which lost the already-consumed prefix
      // cannot be mistaken for a success: the origin only answers once the
      // whole declared Content-Length arrived.
      const body = 'a'.repeat(64 * 1024);
      const resp = await new Promise<string>((resolve, reject) => {
        client.write(
          `POST /v1internal:loadCodeAssist HTTP/1.1\r\nHost: origin.retry.test\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`
        );
        let buf = '';
        client.on('data', (d: Buffer) => (buf += d.toString()));
        client.on('end', () => resolve(buf));
        client.on('close', () => resolve(buf));
        client.on('error', reject);
        // Hang guard only: the awaited signal is `end`/`close`, never this.
        client.setTimeout(5000, () => client.destroy(new Error('origin never answered — the retried body was incomplete')));
      });
      client.destroy();
      assert.match(resp, /^HTTP\/1\.1 200/);
      assert.match(resp, new RegExp(`safe:${String(body.length).padStart(8, '0')}$`));
      assert.equal(fake.connects(), 2, 'one dropped tunnel, one healthy retry');
    } finally {
      await proxy.close();
      await fake.close();
      await origin.close();
    }
  });
});

async function openMitmClient(proxyPort: number, originPort: number): Promise<tls.TLSSocket> {
  const sock = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.connect(proxyPort, '127.0.0.1', () => {
      s.write(`CONNECT origin.retry.test:${originPort} HTTP/1.1\r\nHost: origin.retry.test:${originPort}\r\n\r\n`);
    });
    let buf = '';
    const onData = (d: Buffer): void => {
      buf += d.toString('latin1');
      if (buf.includes('\r\n\r\n')) {
        s.removeListener('data', onData);
        resolve(s);
      }
    };
    s.on('data', onData);
    s.on('error', reject);
  });
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    const client = tls.connect({ socket: sock, servername: 'origin.retry.test', rejectUnauthorized: false }, () => resolve(client));
    client.on('error', reject);
  });
}

function exchange(client: tls.TLSSocket): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    client.write('GET /relay-port HTTP/1.1\r\nHost: origin.retry.test\r\nConnection: close\r\n\r\n');
    let buf = '';
    client.on('data', (d: Buffer) => (buf += d.toString()));
    client.on('end', () => resolve(buf));
    client.on('close', () => resolve(buf));
    client.on('error', reject);
    client.setTimeout(5000, () => client.destroy(new Error('relay exchange timed out')));
  });
}

describe('ingress-proxy: loopback relay EADDRINUSE', () => {
  after(() => {
    initProxyConfig(undefined);
    setUpstreamTlsReader(() => undefined);
  });

  async function baseHarness(): Promise<{
    proxy: Awaited<ReturnType<typeof createIngressProxyServer>>;
    fake: Awaited<ReturnType<typeof flakyProxy>>;
    origin: Awaited<ReturnType<typeof originServer>>;
  }> {
    const ca = ensureTestCa(tmpDir('ocr-relay-listen-ca-'));
    const origin = await originServer(ca);
    const fake = await flakyProxy(false);
    initProxyConfig({ enabled: true, mode: 'manual', url: `http://127.0.0.1:${fake.port}` });
    setUpstreamTlsReader(() => ({ insecure: true }));
    const proxy = await createIngressProxyServer({
      port: 0,
      host: '127.0.0.1',
      caDir: tmpDir('ocr-relay-listen-ca-dir-'),
      rules: [{ match: '*', ingress: 'intercept', egress: 'proxy' }],
      interceptPosture: 'all',
      intercept: async () => false,
      upstreamTls: { lookup: toLoopback },
    });
    return { proxy, fake, origin };
  }

  async function harness(): Promise<Awaited<ReturnType<typeof baseHarness>> & { client: tls.TLSSocket }> {
    const base = await baseHarness();
    // Install the fault AFTER CONNECT and the per-host TLS terminator are live:
    // the next port-0 listener is exactly forwardSecureViaProxy's one-shot relay.
    const client = await openMitmClient(base.proxy.port, base.origin.port);
    return { ...base, client };
  }

  function injectListenFailures(
    failures: number,
    mode: 'throw' | 'emit' = 'throw',
    perServer = false
  ): { attempts: () => number; openListeners: () => number; restore: () => void } {
    const original = net.Server.prototype.listen as (this: net.Server, ...args: any[]) => net.Server;
    const servers = new Set<net.Server>();
    const serverAttempts = new Map<net.Server, number>();
    let attempts = 0;
    net.Server.prototype.listen = function (this: net.Server, ...args: any[]): net.Server {
      attempts += 1;
      servers.add(this);
      const thisServerAttempts = (serverAttempts.get(this) ?? 0) + 1;
      serverAttempts.set(this, thisServerAttempts);
      if ((perServer ? thisServerAttempts : attempts) <= failures) {
        const err = new Error('injected ephemeral-port collision') as NodeJS.ErrnoException;
        err.code = 'EADDRINUSE';
        err.address = '127.0.0.1';
        err.port = 0;
        if (mode === 'throw') throw err;
        queueMicrotask(() => this.emit('error', err));
        return this;
      }
      return original.apply(this, args);
    } as typeof net.Server.prototype.listen;
    return {
      attempts: () => attempts,
      openListeners: () => [...servers].filter((server) => server.listening).length,
      restore: () => {
        net.Server.prototype.listen = original;
      },
    };
  }

  it('retries a transient collision on the SAME proxy tunnel and preserves the response', async () => {
    const h = await harness();
    const fault = injectListenFailures(1);
    try {
      const resp = await exchange(h.client);
      assert.match(resp, /^HTTP\/1\.1 200/);
      assert.match(resp, /safe:00000000$/);
      assert.equal(fault.attempts(), 2, 'the failed bind is retried');
      assert.equal(h.fake.connects(), 1, 'a local bind collision must not redial the proxy');
      assert.equal(fault.openListeners(), 0, 'the one-shot relay is closed after the response');
    } finally {
      fault.restore();
      h.client.destroy();
      await h.proxy.close();
      await h.fake.close();
      await h.origin.close();
    }
  });

  it('keeps the proxy tunnel alive across an asynchronous bind error event', async () => {
    const h = await harness();
    const fault = injectListenFailures(1, 'emit');
    try {
      const resp = await exchange(h.client);
      assert.match(resp, /^HTTP\/1\.1 200/);
      assert.equal(fault.attempts(), 2, 'the error-event form is retried too');
      assert.equal(h.fake.connects(), 1, 'the healthy CONNECT tunnel survives the bind retry');
    } finally {
      fault.restore();
      h.client.destroy();
      await h.proxy.close();
      await h.fake.close();
      await h.origin.close();
    }
  });

  it('uses the LAST allowed attempt successfully after three consecutive collisions', async () => {
    const h = await harness();
    const fault = injectListenFailures(3);
    try {
      const resp = await exchange(h.client);
      assert.match(resp, /^HTTP\/1\.1 200/);
      assert.equal(fault.attempts(), 4);
      assert.equal(h.fake.connects(), 1, 'three local retries still reuse the same tunnel');
      assert.equal(fault.openListeners(), 0);
    } finally {
      fault.restore();
      h.client.destroy();
      await h.proxy.close();
      await h.fake.close();
      await h.origin.close();
    }
  });

  it('keeps 12 concurrent exchanges correct under one collision per relay', async () => {
    const h = await baseHarness();
    const clients = await Promise.all(
      Array.from({ length: 12 }, () => openMitmClient(h.proxy.port, h.origin.port))
    );
    const fault = injectListenFailures(1, 'throw', true);
    try {
      const responses = await Promise.all(clients.map(exchange));
      for (const resp of responses) assert.match(resp, /^HTTP\/1\.1 200/);
      assert.equal(fault.attempts(), 24, 'every relay fails once, then succeeds');
      assert.equal(h.fake.connects(), 12, 'one proxy tunnel per exchange, with zero retry amplification');
      assert.equal(fault.openListeners(), 0, 'all concurrent one-shot relays are reclaimed');
    } finally {
      fault.restore();
      for (const client of clients) client.destroy();
      await h.proxy.close();
      await h.fake.close();
      await h.origin.close();
    }
  });

  it('fails closed with a LOCAL relay error after bounded retries', async () => {
    const h = await harness();
    const fault = injectListenFailures(Number.MAX_SAFE_INTEGER);
    try {
      const resp = await exchange(h.client);
      assert.match(resp, /^HTTP\/1\.1 502/);
      assert.match(resp, /Ingress proxy: local relay listen failed \(EADDRINUSE\)/);
      assert.doesNotMatch(resp, /outbound proxy connection failed/);
      assert.equal(fault.attempts(), 4, 'ephemeral-port retries are bounded');
      assert.equal(h.fake.connects(), 1, 'no extra proxy connection is opened');
      assert.equal(fault.openListeners(), 0, 'failed listeners are closed after bounded retries');
    } finally {
      fault.restore();
      h.client.destroy();
      await h.proxy.close();
      await h.fake.close();
      await h.origin.close();
    }
  });

  it('also retries a transient per-host TLS terminator collision', async () => {
    const ca = ensureTestCa(tmpDir('ocr-terminator-listen-ca-'));
    const origin = await originServer(ca);
    const fake = await flakyProxy(false);
    initProxyConfig({ enabled: true, mode: 'manual', url: `http://127.0.0.1:${fake.port}` });
    setUpstreamTlsReader(() => ({ insecure: true }));
    const proxy = await createIngressProxyServer({
      port: 0,
      host: '127.0.0.1',
      caDir: tmpDir('ocr-terminator-listen-ca-dir-'),
      rules: [{ match: '*', ingress: 'intercept', egress: 'proxy' }],
      interceptPosture: 'all',
      intercept: async () => false,
      upstreamTls: { lookup: toLoopback },
    });
    // Unlike the relay tests, inject BEFORE CONNECT: this port-0 listener is
    // the per-host TLS terminator, not forwardSecureViaProxy's relay.
    const fault = injectListenFailures(1);
    let client: tls.TLSSocket | undefined;
    try {
      client = await openMitmClient(proxy.port, origin.port);
      const resp = await exchange(client);
      assert.match(resp, /^HTTP\/1\.1 200/);
      assert.equal(fault.attempts(), 3, 'two terminator attempts plus the normal relay bind');
      assert.equal(fake.connects(), 1, 'only the real request dials the proxy');
    } finally {
      fault.restore();
      client?.destroy();
      await proxy.close();
      await fake.close();
      await origin.close();
    }
  });
});
