import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIngressProxyServer } from '../../src/ingress-proxy/server.js';

/**
 * The admission cap must be SELF-HEALING (ADR-0018).
 *
 * On Bun 1.3.14 a client socket handed to an http.Server `'connect'` handler can
 * lose its fd without emitting `end`, `close` OR `error` on the JS object, so an
 * event-only counter drifts upward until the cap refuses EVERY new exchange
 * while the machine is idle — measured on a live install as 512 slots held by
 * ~460 dead entries (69% of proxy traffic refused), each dead entry holding a
 * second loopback descriptor because splice() only tore the pair down on
 * `close`. Three independent guarantees are pinned here:
 *
 *  1. a tunnel that never speaks a byte is closed on both sides (no orphan pair);
 *  2. a dead/silent entry is reclaimed instead of letting the cap wedge shut;
 *  3. a tunnel that HAS spoken is never reaped by (1) or (2) while the cap has
 *     headroom — a quiet protocol is legitimate (IMAP IDLE, sparse websockets).
 */

const RULES = [{ match: '*', ingress: 'passthrough' as const, egress: 'direct' as const }];

function tmpCaDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-fp-admission-cap-'));
}

/** A loopback origin the tunnels can splice to: echoes every byte back. */
function startEcho(): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve) => {
    const srv = net.createServer((s) => {
      s.on('error', () => {});
      s.pipe(s);
    });
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      resolve({ port, close: () => srv.close() });
    });
  });
}

/** Open a CONNECT tunnel; resolves once `200 Connection Established` arrives. */
function openTunnel(port: number, target: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    const onData = (d: Buffer): void => {
      buf += d.toString('latin1');
      if (buf.startsWith('HTTP/1.1 200')) {
        sock.removeListener('data', onData);
        resolve(sock);
        return;
      }
      if (buf.includes('\r\n\r\n')) {
        sock.removeListener('data', onData);
        sock.destroy();
        reject(new Error(`unexpected status: ${buf.split('\r\n')[0]}`));
      }
    };
    sock.on('connect', () => sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    sock.on('data', onData);
    sock.once('error', (err: Error) => reject(new Error(`socket error: ${err.message}`)));
    sock.once('close', () => reject(new Error('closed before 200 Connection Established')));
  });
}

/** The cap refuses by destroying the socket before any status line. */
function refused(port: number, target: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    const settle = (why?: string): void => {
      if (buf.startsWith('HTTP/1.1 200')) reject(new Error(why ?? 'admitted past the cap'));
      else resolve();
    };
    sock.on('connect', () => sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    sock.on('data', (d: Buffer) => {
      buf += d.toString('latin1');
    });
    sock.on('error', () => {});
    sock.on('close', () => settle());
    setTimeout(() => {
      sock.destroy();
      settle('admitted past the cap (still open after 1s)');
    }, 1000);
  });
}

async function waitFor(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

interface Harness {
  proxyPort: number;
  echoPort: number;
  active: () => number;
  close: () => Promise<void>;
}

async function harness(
  opts: {
    maxConnections: number;
    abandonedTunnelMs: number;
    staleTunnelMs: number;
  }
): Promise<Harness> {
  const echo = await startEcho();
  const handle = await createIngressProxyServer({
    port: 0,
    host: '127.0.0.1',
    caDir: tmpCaDir(),
    rules: RULES,
    intercept: async () => false,
    maxConnections: opts.maxConnections,
    admissionSweepMs: 20,
    abandonedTunnelMs: opts.abandonedTunnelMs,
    staleTunnelMs: opts.staleTunnelMs,
  });
  return {
    proxyPort: handle.port,
    echoPort: echo.port,
    active: () => handle.activeConnections(),
    close: async () => {
      await handle.close();
      echo.close();
    },
  };
}

describe('ingress-proxy: admission cap is self-healing', () => {
  it('releases the slot of a tunnel the client closed', async () => {
    const h = await harness({ maxConnections: 8, abandonedTunnelMs: 10_000, staleTunnelMs: 10_000 });
    try {
      const need = async (): Promise<void> => {
        const target = `127.0.0.1:${h.echoPort}`;
        const tunnel = await openTunnel(h.proxyPort, target);
        assert.equal(h.active(), 1, 'admission is counted before the 200');
        tunnel.destroy();
        await waitFor(() => h.active() === 0, 2000, 'the slot to come back');
      };
      await need();
    } finally {
      await h.close();
    }
  });

  it('refuses past the cap without consuming a slot, and frees slots on client close', async () => {
    // Two slots held by silent tunnels. The abandoned-tunnel bound is far away so
    // the watchdog cannot race the assertions below; the refusal itself must
    // leave the table untouched.
    const h = await harness({ maxConnections: 2, abandonedTunnelMs: 10_000, staleTunnelMs: 10_000 });
    try {
      const target = `127.0.0.1:${h.echoPort}`;
      const held = [await openTunnel(h.proxyPort, target), await openTunnel(h.proxyPort, target)];
      assert.equal(h.active(), 2);

      // Past the cap every new exchange is refused...
      await refused(h.proxyPort, target);
      assert.equal(h.active(), 2, 'a refusal must not consume a slot');

      // ...and a client that leaves releases its slot through the event path.
      for (const t of held) t.destroy();
      await waitFor(() => h.active() === 0, 3000, 'client closes to release both slots');

      // The wedge is gone: the next client is admitted immediately.
      const fresh = await openTunnel(h.proxyPort, target);
      assert.equal(h.active(), 1);
      fresh.destroy();
    } finally {
      await h.close();
    }
  });

  it('closes both halves of a tunnel that never spoke, so the cap cannot wedge', async () => {
    // The live failure shape: client sockets that lose their fd with NO
    // end/close/error event at all. Nothing here touches the client side — the
    // slot and the loopback pair come back from the proxy's own watchdog.
    // 2 s is wide enough that the second CONNECT can still land while the first
    // tunnel is silent, even with the suite running eight files in parallel.
    const h = await harness({ maxConnections: 2, abandonedTunnelMs: 2000, staleTunnelMs: 10_000 });
    try {
      const target = `127.0.0.1:${h.echoPort}`;
      const held = [await openTunnel(h.proxyPort, target), await openTunnel(h.proxyPort, target)];
      assert.equal(h.active(), 2);

      await waitFor(() => h.active() === 0, 6000, 'abandoned tunnels to be reaped');

      const fresh = await openTunnel(h.proxyPort, target);
      assert.equal(h.active(), 1);
      fresh.destroy();
      for (const t of held) t.destroy();
    } finally {
      await h.close();
    }
  });

  it('never reaps a tunnel that has spoken (a quiet protocol is legitimate)', async () => {
    const h = await harness({ maxConnections: 2, abandonedTunnelMs: 120, staleTunnelMs: 10_000 });
    try {
      const target = `127.0.0.1:${h.echoPort}`;
      const tunnel = await openTunnel(h.proxyPort, target);
      const echoed = new Promise<string>((resolve) => {
        tunnel.once('data', (d: Buffer) => resolve(d.toString('latin1')));
      });
      tunnel.write('ping');
      assert.equal(await echoed, 'ping', 'the tunnel is a working relay');

      // Well past the abandoned-tunnel bound it must still be admitted...
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(h.active(), 1, 'a tunnel that spoke is not abandoned');

      // ...and still carrying bytes.
      const again = new Promise<string>((resolve) => {
        tunnel.once('data', (d: Buffer) => resolve(d.toString('latin1')));
      });
      tunnel.write('pong');
      assert.equal(await again, 'pong');
      tunnel.destroy();
    } finally {
      await h.close();
    }
  });

  it('reclaims a silent entry under cap pressure instead of refusing a live client', async () => {
    // maxConnections 1, and the abandoned watchdog is far away: the ONLY way the
    // second client gets in is the pressure valve retiring the stale entry.
    const h = await harness({ maxConnections: 1, abandonedTunnelMs: 10_000, staleTunnelMs: 40 });
    try {
      const target = `127.0.0.1:${h.echoPort}`;
      const first = await openTunnel(h.proxyPort, target);
      first.write('a');
      await new Promise((r) => setTimeout(r, 120)); // longer than staleTunnelMs

      const closed = new Promise<boolean>((resolve) => {
        first.once('close', () => resolve(true));
        setTimeout(() => resolve(false), 2000);
      });

      const second = await openTunnel(h.proxyPort, target);
      assert.equal(h.active(), 1, 'the stale entry was retired, not added to');
      assert.equal(await closed, true, 'the stale entry was actually destroyed');
      second.destroy();
      first.destroy();
    } finally {
      await h.close();
    }
  });
});
