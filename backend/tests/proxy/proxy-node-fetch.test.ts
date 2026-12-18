/**
 * Node's fetch ignores a `proxy` option. `nodeProxiedFetch` is the path
 * `proxiedFetch` uses when the process is not Bun: absolute-form HTTP, and
 * CONNECT + TLS for HTTPS. These tests call it directly so they exercise
 * that path even when the suite itself runs on Bun.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import forge from 'node-forge';
import { nodeProxiedFetch } from '../../src/utils/proxy-node.js';

function selfSigned(): { cert: string; key: string } {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const attrs = [{ name: 'commonName', value: 'example.test' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { cert: forge.pki.certificateToPem(cert), key: forge.pki.privateKeyToPem(keys.privateKey) };
}

describe('nodeProxiedFetch', () => {
  const EXPECTED = 'Basic ' + Buffer.from('alice:secret').toString('base64');
  let proxy: http.Server;
  let origin: https.Server;
  let proxyPort = 0;
  let originPort = 0;
  const seen: string[] = [];

  beforeAll(async () => {
    const tls = selfSigned();
    origin = https.createServer(tls, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ secure: true, path: req.url }));
    });
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', () => resolve()));
    originPort = (origin.address() as AddressInfo).port;

    proxy = http.createServer((req, res) => {
      seen.push(req.url || '');
      const auth = req.headers['proxy-authorization'];
      if (auth !== EXPECTED) {
        res.writeHead(407);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ proxied: true, url: req.url }));
    });
    proxy.on('connect', (req, socket, head) => {
      seen.push(`CONNECT ${req.url}`);
      const auth = req.headers['proxy-authorization'];
      if (auth !== EXPECTED) {
        socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        socket.end();
        return;
      }
      const upstream = net.connect(originPort, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upstream.write(head);
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()));
    proxyPort = (proxy.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => proxy.close((err) => err ? reject(err) : resolve()));
    await new Promise<void>((resolve, reject) => origin.close((err) => err ? reject(err) : resolve()));
  });

  const proxyUrl = () => `http://alice:secret@127.0.0.1:${proxyPort}`;

  test('HTTP absolute-form sends Proxy-Authorization and returns the body', async () => {
    const res = await nodeProxiedFetch('http://example.test/v1/models', { method: 'GET' }, proxyUrl());
    expect(res.status).toBe(200);
    const body = await res.json() as { proxied: boolean; url: string };
    expect(body.proxied).toBe(true);
    expect(body.url).toBe('http://example.test/v1/models');
  });

  test('HTTPS goes through CONNECT and reads the tunneled response', async () => {
    const res = await nodeProxiedFetch(
      'https://example.test/hello',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"n":1}' },
      proxyUrl(),
      { rejectUnauthorized: false },
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { secure: boolean; path: string };
    expect(body.secure).toBe(true);
    expect(body.path).toBe('/hello');
    expect(seen.some((line) => line.startsWith('CONNECT example.test:443'))).toBe(true);
  });

  test('a loopback target is not sent to the proxy', async () => {
    const before = seen.length;
    await expect(nodeProxiedFetch('http://127.0.0.1:1/', {}, proxyUrl())).rejects.toThrow();
    expect(seen.length).toBe(before);
  });
});

describe('nodeProxiedFetch over SOCKS5', () => {
  let socks: net.Server;
  let plain: http.Server;
  let secure: https.Server;
  let socksPort = 0;
  let plainPort = 0;
  let securePort = 0;
  const connects: string[] = [];
  const openSockets = new Set<net.Socket>();

  beforeAll(async () => {
    const tls = selfSigned();
    plain = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ plain: true, method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') }));
      });
    });
    await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', () => resolve()));
    plainPort = (plain.address() as AddressInfo).port;

    secure = https.createServer(tls, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ secure: true, path: req.url }));
    });
    await new Promise<void>((resolve) => secure.listen(0, '127.0.0.1', () => resolve()));
    securePort = (secure.address() as AddressInfo).port;

    socks = net.createServer((client) => {
      openSockets.add(client);
      client.on('close', () => openSockets.delete(client));
      client.on('error', () => undefined);
      let phase: 'greeting' | 'request' | 'tunnel' = 'greeting';
      let buf = Buffer.alloc(0);
      const onData = (chunk: Buffer): void => {
        if (phase === 'tunnel') return;
        buf = Buffer.concat([buf, chunk]);
        if (phase === 'greeting') {
          if (buf.length < 2) return;
          const methods = buf[1];
          if (buf.length < 2 + methods) return;
          buf = buf.subarray(2 + methods);
          client.write(Buffer.from([0x05, 0x00]));
          phase = 'request';
        }
        if (phase !== 'request') return;
        if (buf.length < 4) return;
        const atyp = buf[3];
        let host = '';
        let offset = 4;
        if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          offset = 8;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          host = buf.subarray(5, 5 + len).toString('utf8');
          offset = 5 + len;
        } else {
          client.destroy();
          return;
        }
        const port = buf.readUInt16BE(offset);
        const rest = buf.subarray(offset + 2);
        connects.push(`${host}:${port}`);
        phase = 'tunnel';
        client.removeListener('data', onData);
        const targetPort = port === 443 ? securePort : plainPort;
        const upstream = net.connect(targetPort, '127.0.0.1', () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (rest.length) upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        openSockets.add(upstream);
        upstream.on('close', () => openSockets.delete(upstream));
        upstream.on('error', () => client.destroy());
      };
      client.on('data', onData);
    });
    await new Promise<void>((resolve) => socks.listen(0, '127.0.0.1', () => resolve()));
    socksPort = (socks.address() as AddressInfo).port;
  });

  afterAll(async () => {
    for (const sock of openSockets) sock.destroy();
    await new Promise<void>((resolve, reject) => socks.close((err) => err ? reject(err) : resolve()));
    await new Promise<void>((resolve, reject) => plain.close((err) => err ? reject(err) : resolve()));
    await new Promise<void>((resolve, reject) => secure.close((err) => err ? reject(err) : resolve()));
  });

  test('plain HTTP uses CONNECT then origin-form HTTP/1.1 on the tunnel', async () => {
    const res = await nodeProxiedFetch(
      'http://example.test/plain?q=1',
      { method: 'POST', body: 'payload' },
      `socks5://127.0.0.1:${socksPort}`,
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { plain: boolean; method: string; url: string; body: string };
    expect(body).toEqual({ plain: true, method: 'POST', url: '/plain?q=1', body: 'payload' });
    expect(connects).toContain('example.test:80');
  });

  test('HTTPS runs TLS over the SOCKS5 tunnel', async () => {
    const res = await nodeProxiedFetch(
      'https://example.test/secure',
      { method: 'GET' },
      `socks5h://127.0.0.1:${socksPort}`,
      { rejectUnauthorized: false },
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { secure: boolean; path: string };
    expect(body).toEqual({ secure: true, path: '/secure' });
    expect(connects).toContain('example.test:443');
  });
});
