import { describe, it, expect } from 'bun:test';
import net from 'node:net';
import { buildGatewayHostSdk } from '../../src/plugins/host.js';
import type { PluginManifest } from '../../src/plugins/types.js';
import { currentInterceptPosture, currentRules, setBootRules } from '../../src/ingress-proxy/egress.js';
import { initProxyConfig } from '../../src/utils/proxy.js';
import type { ProxyConfig } from '../../src/config/types.js';

/**
 * `ClientGatewayHost.fetchUpstream` shares the relay transport policy but owns
 * its own framing: a buffered plugin-initiated request must be bounded in SIZE
 * and TOTAL TIME, and a `secure: false` origin must not be dialed with TLS even
 * when the egress goes through a proxy.
 */

// buildGatewayHostSdk only reads the manifest id/schema; no validator runs here.
const manifest = { id: 'probe-gateway', name: 'probe-gateway', version: '0.0.0' } as unknown as PluginManifest;
const gateway = buildGatewayHostSdk(manifest, '/tmp');

describe('ClientGatewayHost.fetchUpstream', () => {
  it('refuses a response larger than the buffered cap instead of buffering forever', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return new Response('x'.repeat(9 * 1024 * 1024));
      },
    });
    try {
      const result = await gateway.fetchUpstream!({
        host: '127.0.0.1',
        port: server.port,
        path: '/oversized',
        secure: false,
        timeoutMs: 5_000,
      });
      expect(result.status).toBe(502);
      expect(result.error).toMatch(/exceed|too large/i);
      expect(result.body.length).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  it('treats timeoutMs as a total deadline, not a per-chunk idle timer', async () => {
    // Real timers are the behavior under test: the origin is a live HTTP
    // stream, so a deterministic clock cannot produce trickling chunks.
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return new Response(
          new ReadableStream({
            start(controller) {
              const chunk = new Uint8Array(16);
              const pump = (): void => {
                try {
                  controller.enqueue(chunk);
                } catch {
                  clearInterval(timer);
                }
              };
              const timer = setInterval(pump, 30);
              pump();
            },
          }),
        );
      },
    });
    try {
      const result = await Promise.race([
        gateway.fetchUpstream!({
          host: '127.0.0.1',
          port: server.port,
          path: '/trickle',
          secure: false,
          timeoutMs: 150,
        }),
        new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 2_000)),
      ]);
      expect(result).not.toBe('hung');
      if (result === 'hung') return;
      expect(result.status).toBe(504);
      expect(result.error).toMatch(/timeout/i);
    } finally {
      server.stop(true);
    }
  });

  it('dials a plaintext origin over the egress proxy without TLS', async () => {
    const origin = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return new Response('plain-ok', { headers: { 'content-type': 'text/plain' } });
      },
    });
    const proxy = net.createServer((client) => {
      let head = '';
      const onData = (chunk: Buffer) => {
        head += chunk.toString('latin1');
        const end = head.indexOf('\r\n\r\n');
        if (end === -1) return;
        client.off('data', onData);
        const target = /^CONNECT ([^ ]+)/i.exec(head)?.[1] ?? '';
        const port = Number(target.slice(target.lastIndexOf(':') + 1));
        const out = net.connect(port, '127.0.0.1', () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          client.pipe(out);
          out.pipe(client);
        });
        out.on('error', () => client.destroy());
        client.on('error', () => out.destroy());
      };
      client.on('data', onData);
    });
    const listening = Promise.withResolvers<void>();
    proxy.listen(0, '127.0.0.1', () => listening.resolve());
    await listening.promise;
    const proxyPort = (proxy.address() as net.AddressInfo).port;
    const prevRules = currentRules();
    const prevPosture = currentInterceptPosture();
    setBootRules([{ match: 'plain-upstream.test', ingress: 'passthrough', egress: 'proxy' }], 'claims');
    initProxyConfig({ enabled: true, url: `http://127.0.0.1:${proxyPort}` } as unknown as ProxyConfig);
    try {
      const result = await gateway.fetchUpstream!({
        host: 'plain-upstream.test',
        port: origin.port,
        path: '/plain',
        secure: false,
        timeoutMs: 3_000,
      });
      expect(result.status).toBe(200);
      expect(result.body.toString()).toBe('plain-ok');
      expect(result.via).toBe('proxy');
    } finally {
      initProxyConfig(undefined);
      setBootRules(prevRules, prevPosture);
      proxy.close();
      origin.stop(true);
    }
  });

  it('fails fast with 502 when the egress proxy tunnel resets mid-request', async () => {
    const proxy = net.createServer((client) => {
      let head = '';
      const onData = (chunk: Buffer) => {
        head += chunk.toString('latin1');
        const end = head.indexOf('\r\n\r\n');
        if (end === -1) return;
        client.off('data', onData);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        client.once('data', () => {
          setTimeout(() => client.destroy(), 30);
        });
      };
      client.on('data', onData);
      client.on('error', () => {});
    });
    const listening = Promise.withResolvers<void>();
    proxy.listen(0, '127.0.0.1', () => listening.resolve());
    await listening.promise;
    const proxyPort = (proxy.address() as net.AddressInfo).port;
    const prevRules = currentRules();
    const prevPosture = currentInterceptPosture();
    setBootRules([{ match: 'reset-upstream.test', ingress: 'passthrough', egress: 'proxy' }], 'claims');
    initProxyConfig({ enabled: true, url: `http://127.0.0.1:${proxyPort}` } as unknown as ProxyConfig);
    const startedAt = Date.now();
    try {
      const result = await gateway.fetchUpstream!({
        host: 'reset-upstream.test',
        port: 80,
        path: '/reset',
        secure: false,
        timeoutMs: 3_000,
      });
      const elapsed = Date.now() - startedAt;
      expect(elapsed).toBeLessThan(1_000);
      expect(result.status).toBe(502);
      expect(result.via).toBe('proxy');
      expect(result.error).toBeTruthy();
    } finally {
      initProxyConfig(undefined);
      setBootRules(prevRules, prevPosture);
      proxy.close();
    }
  });

  it('replaces caller Host header case-insensitively and keeps non-default port', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        return new Response(req.headers.get('host') ?? '', { headers: { 'content-type': 'text/plain' } });
      },
    });
    try {
      const result = await gateway.fetchUpstream!({
        host: '127.0.0.1',
        port: server.port,
        path: '/echo-host',
        headers: { Host: 'spoofed.example' },
        secure: false,
        timeoutMs: 3_000,
      });
      expect(result.status).toBe(200);
      expect(result.body.toString()).toBe(`127.0.0.1:${server.port}`);
    } finally {
      server.stop(true);
    }
  });

  it('bounds proxy CONNECT handshake by remaining timeoutMs', async () => {
    const sockets = new Set<net.Socket>();
    const blackholeProxy = net.createServer((client) => {
      sockets.add(client);
      client.on('close', () => sockets.delete(client));
      client.on('error', () => {});
      // Accept connection and never respond to CONNECT.
    });
    const listening = Promise.withResolvers<void>();
    blackholeProxy.listen(0, '127.0.0.1', () => listening.resolve());
    await listening.promise;
    const proxyPort = (blackholeProxy.address() as net.AddressInfo).port;
    const prevRules = currentRules();
    const prevPosture = currentInterceptPosture();
    setBootRules([{ match: 'blackhole-upstream.test', ingress: 'passthrough', egress: 'proxy' }], 'claims');
    initProxyConfig({ enabled: true, url: `http://127.0.0.1:${proxyPort}` } as unknown as ProxyConfig);
    const startedAt = Date.now();
    try {
      const result = await Promise.race([
        gateway.fetchUpstream!({
          host: 'blackhole-upstream.test',
          port: 443,
          path: '/hang',
          secure: true,
          timeoutMs: 150,
        }),
        new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 2_000)),
      ]);
      const elapsed = Date.now() - startedAt;
      expect(result).not.toBe('hung');
      if (result === 'hung') return;
      expect(elapsed).toBeLessThan(1_500);
      expect([502, 504]).toContain(result.status);
      expect(result.error).toBeTruthy();
    } finally {
      initProxyConfig(undefined);
      setBootRules(prevRules, prevPosture);
      for (const s of sockets) s.destroy();
      blackholeProxy.close();
    }
  });
});
