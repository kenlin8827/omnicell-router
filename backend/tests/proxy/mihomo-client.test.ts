import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MihomoClient, MihomoControllerError } from '../../src/egress-proxy/mihomo-client.js';

describe('MihomoClient', () => {
  const SECRET = 'unit-test-secret';
  let server: http.Server;
  let basePort = 0;
  let duplicateNode = false;
  const seen: Array<{ method: string; url: string; auth: string | undefined; body: string }> = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk as Buffer));
      req.on('end', () => {
        const auth = req.headers.authorization;
        seen.push({ method: req.method || '', url: req.url || '', auth, body: Buffer.concat(chunks).toString('utf8') });
        if (auth !== `Bearer ${SECRET}`) {
          res.writeHead(401);
          res.end('no');
          return;
        }
        if (req.url === '/version') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ meta: true, version: 'v1.19.15' }));
          return;
        }
        if (req.url === '/proxies' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            proxies: {
              PROXY: { name: 'PROXY', type: 'Selector', now: 'node-a', all: ['node-a', 'DIRECT'] },
              'node-a': { name: 'node-a', type: 'Shadowsocks', history: [{ delay: 42 }] },
              'node-dead': { name: 'node-dead', type: 'Shadowsocks', history: [{ delay: 0 }] },
              'node-timeout': { name: 'node-timeout', type: 'Shadowsocks' },
              'node-request-timeout': { name: 'node-request-timeout', type: 'Shadowsocks' },
              DIRECT: { name: 'DIRECT', type: 'Direct' },
            },
          }));
          return;
        }
        if (req.method === 'PUT' && req.url === '/proxies/PROXY') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.url?.startsWith('/proxies/node-a/delay')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ delay: 17 }));
          return;
        }
        if (req.url?.startsWith('/proxies/node-dead/delay')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ delay: 0 }));
          return;
        }
        if (req.url?.startsWith('/proxies/node-timeout/delay')) {
          // Current mihomo renders its ctx timeout as 504 + a message.
          res.writeHead(504, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Timeout' }));
          return;
        }
        if (req.url?.startsWith('/proxies/node-request-timeout/delay')) {
          // Older builds/forks answer 408 instead; both are the same failure.
          res.writeHead(408, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Timeout' }));
          return;
        }
        if (req.url?.startsWith('/group/PROXY/delay')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ 'node-a': 17, DIRECT: 0 }));
          return;
        }
        if (req.url?.startsWith('/group/DEAD/delay')) {
          // Every member failed: mihomo renders the whole batch as 504.
          res.writeHead(504, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'get delay: all proxies timeout' }));
          return;
        }
        if (req.url?.startsWith('/group/SLOW/delay')) {
          // Forks that answer the request-timeout status instead.
          res.writeHead(408, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Timeout' }));
          return;
        }
        if (req.url === '/providers/proxies' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            providers: {
              alpha: {
                name: 'alpha',
                vehicleType: 'HTTP',
                updatedAt: '2026-01-01T00:00:00Z',
                // A provider member: absent from /proxies on purpose — mihomo
                // only registers config proxies and groups there.
                proxies: [
                  { name: 'sub-node', type: 'Hysteria2', history: [{ delay: 88 }] },
                  ...(duplicateNode ? [{ name: 'shared-node' }] : []),
                  {},
                ],
              },
              // Never fetched: Go marshals the zero time as year 0001.
              beta: {
                name: 'beta',
                vehicleType: 'HTTP',
                updatedAt: '0001-01-01T00:00:00Z',
                proxies: duplicateNode ? [{ name: 'shared-node' }] : [],
              },
            },
          }));
          return;
        }
        if (req.url?.startsWith('/providers/proxies/alpha/sub-node/healthcheck')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ delay: 88 }));
          return;
        }
        if (req.url?.startsWith('/providers/proxies/alpha/shared-node/healthcheck')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ delay: 61 }));
          return;
        }
        if (req.url?.startsWith('/providers/proxies/beta/shared-node/healthcheck')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ delay: 62 }));
          return;
        }
        if (req.method === 'PUT' && req.url === '/providers/proxies/alpha') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.url === '/connections' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            downloadTotal: 2048,
            uploadTotal: 512,
            memory: 4096,
            connections: [
              {
                id: 'conn-1',
                metadata: {
                  network: 'tcp',
                  type: 'HTTP',
                  sourceIP: '127.0.0.1',
                  sourcePort: 51000,
                  destinationIP: '203.0.113.7',
                  destinationPort: '443',
                  host: 'api.example.com',
                  processPath: 'C:/Apps/client.exe',
                },
                upload: 100,
                download: 900,
                start: '2026-01-01T00:00:00Z',
                chains: ['PROXY', 'node-a'],
                rule: 'DomainSuffix',
                rulePayload: 'example.com',
              },
              {
                id: 'conn-2',
                metadata: { sniffHost: 'sniffed.example.net' },
                chains: ['DIRECT', 42],
              },
              null,
            ],
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    basePort = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  });

  test('sends the bearer token and reads proxies, delay, providers', async () => {
    const client = new MihomoClient({ port: basePort, secret: SECRET });
    expect(await client.version()).toBe('v1.19.15');
    const snap = await client.proxies();
    expect(snap.proxies.PROXY.now).toBe('node-a');
    expect(snap.proxies['node-a'].delay).toBe(42);
    expect(snap.proxies['node-dead'].delay).toBeNull();
    await client.select('PROXY', 'node-a');
    expect(await client.delay('node-a')).toBe(17);
    const providers = await client.providers();
    expect(providers[0]).toMatchObject({ name: 'alpha', nodeCount: 2, updatedAt: '2026-01-01T00:00:00Z' });
    expect(await client.groupDelay('PROXY')).toEqual({ 'node-a': 17 });
    // A whole-batch failure is the same failed test the single route reports,
    // not a controller fault: both statuses normalize to the stable timeout code.
    await expect(client.groupDelay('DEAD')).rejects.toMatchObject({ code: 'timeout', status: 504 });
    await expect(client.groupDelay('SLOW')).rejects.toMatchObject({ code: 'timeout', status: 408 });
    await client.refreshProvider('alpha');
    expect(seen.every((call) => call.auth === `Bearer ${SECRET}`)).toBe(true);
    const select = seen.find((call) => call.url === '/proxies/PROXY');
    expect(select?.body).toBe(JSON.stringify({ name: 'node-a' }));
    await client.delay('node-a', 5000, 'https://probe.example/ping');
    const probe = seen.filter((call) => call.url.startsWith('/proxies/node-a/delay')).pop();
    expect(probe?.url).toContain(encodeURIComponent('https://probe.example/ping'));
    // Provider members are absent from /proxies; the provider scope owns them.
    expect(await client.delay('sub-node')).toBe(88);
    const providerProbe = seen.filter((call) => call.url.startsWith('/providers/proxies/alpha/sub-node/healthcheck')).pop();
    expect(providerProbe?.url).toContain('timeout=5000');
    // A name neither the proxy map nor a provider knows is a 404, not a test.
    await expect(client.delay('ghost-node')).rejects.toMatchObject({ code: 'node-not-found', status: 404 });
    // A failed delay test has no measurement: 0 must not read as a round trip.
    await expect(client.delay('node-dead')).rejects.toMatchObject({ code: 'delay-missing' });
    // A timeout is a failed test, not a controller fault — mihomo reports it
    // as 504, older builds as 408; both normalize to the same code.
    await expect(client.delay('node-timeout')).rejects.toMatchObject({ code: 'timeout', status: 504 });
    await expect(client.delay('node-request-timeout')).rejects.toMatchObject({ code: 'timeout', status: 408 });
  });

  test('a node name in two providers is probed in the provider the caller names', async () => {
    duplicateNode = true;
    try {
      const client = new MihomoClient({ port: basePort, secret: SECRET });
      expect(await client.providersOwning('sub-node')).toEqual(['alpha']);
      expect(await client.providersOwning('shared-node')).toEqual(['alpha', 'beta']);
      // Ambiguous without a provider: measuring whichever provider won the
      // flat name lookup would report another subscription's node.
      await expect(client.delay('shared-node')).rejects.toMatchObject({ code: 'ambiguous-node', status: 409 });
      expect(await client.delay('shared-node', 5000, 'https://probe.example/ping', 'beta')).toBe(62);
      expect(await client.delay('shared-node', 5000, 'https://probe.example/ping', 'alpha')).toBe(61);
      const last = seen.filter((call) => call.url.includes('/shared-node/healthcheck')).pop();
      expect(last?.url.startsWith('/providers/proxies/alpha/shared-node/healthcheck')).toBe(true);
      // A provider id that does not publish the name cannot steer the probe.
      expect(await client.delay('sub-node', 5000, undefined, 'beta')).toBe(88);
    } finally {
      duplicateNode = false;
    }
  });

  test('reads the live connections snapshot and drops malformed rows', async () => {
    const client = new MihomoClient({ port: basePort, secret: SECRET });
    const snap = await client.connections();
    expect(snap.downloadTotal).toBe(2048);
    expect(snap.uploadTotal).toBe(512);
    expect(snap.memory).toBe(4096);
    expect(snap.connections).toHaveLength(2);
    expect(snap.connections[0]).toEqual({
      id: 'conn-1',
      host: 'api.example.com',
      network: 'tcp',
      type: 'HTTP',
      sourceIP: '127.0.0.1',
      sourcePort: '51000',
      destinationIP: '203.0.113.7',
      destinationPort: '443',
      upload: 100,
      download: 900,
      start: '2026-01-01T00:00:00Z',
      chains: ['PROXY', 'node-a'],
      rule: 'DomainSuffix',
      rulePayload: 'example.com',
      processPath: 'C:/Apps/client.exe',
    });
    // Missing numbers default to 0 and non-string chain members are dropped.
    expect(snap.connections[1]).toMatchObject({
      host: 'sniffed.example.net',
      upload: 0,
      download: 0,
      chains: ['DIRECT'],
      rule: '',
      rulePayload: '',
    });
  });

  test('a wrong secret is an unauthorized error and the message does not contain it', async () => {
    const client = new MihomoClient({ port: basePort, secret: 'wrong-secret-value' });
    try {
      await client.version();
      throw new Error('expected rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(MihomoControllerError);
      const failure = err as MihomoControllerError;
      expect(failure.code).toBe('unauthorized');
      expect(failure.message).not.toContain('wrong-secret-value');
    }
  });
});
