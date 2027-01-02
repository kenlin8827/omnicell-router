import { afterEach, describe, expect, test } from 'bun:test';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { MihomoClient } from '../../src/egress-proxy/mihomo-client.js';
import {
  acquireMihomoInfoLogLease,
  resetMihomoDnsCaptureState,
  startMihomoDnsCapture,
  stopMihomoDnsCapture,
} from '../../src/egress-proxy/mihomo-dns-capture.js';
import {
  findMatchedLiveRule,
  normalizeChainsOrder,
  parseMihomoMatchLogLine,
  parseMihomoUsingChain,
  parseRuleProbeTarget,
  probeMihomoRule,
} from '../../src/egress-proxy/mihomo-rule-probe.js';
import { mihomoAuthParts } from '../../src/egress-proxy/mihomo-auth.js';

describe('mihomo rule probe pure helpers', () => {
  test('parseRuleProbeTarget handles URLs, domains, host:port, IPv4, IPv6, and rejects invalid input', () => {
    expect(parseRuleProbeTarget('https://api.openai.com/v1/models')).toEqual({
      input: 'https://api.openai.com/v1/models',
      host: 'api.openai.com',
      port: 443,
      protocol: 'https',
      connectAuthority: 'api.openai.com:443',
    });
    expect(parseRuleProbeTarget('http://Example.COM:8080/health?ok=1')).toEqual({
      input: 'http://Example.COM:8080/health?ok=1',
      host: 'example.com',
      port: 8080,
      protocol: 'http',
      connectAuthority: 'example.com:8080',
    });
    expect(parseRuleProbeTarget('api.openai.com/v1/models')).toEqual({
      input: 'api.openai.com/v1/models',
      host: 'api.openai.com',
      port: 443,
      protocol: 'https',
      connectAuthority: 'api.openai.com:443',
    });
    expect(parseRuleProbeTarget('github.com')).toEqual({
      input: 'github.com',
      host: 'github.com',
      port: 443,
      protocol: 'https',
      connectAuthority: 'github.com:443',
    });
    expect(parseRuleProbeTarget('internal.local:8443')).toEqual({
      input: 'internal.local:8443',
      host: 'internal.local',
      port: 8443,
      protocol: 'https',
      connectAuthority: 'internal.local:8443',
    });
    expect(parseRuleProbeTarget('1.1.1.1')).toEqual({
      input: '1.1.1.1',
      host: '1.1.1.1',
      port: 443,
      protocol: 'https',
      connectAuthority: '1.1.1.1:443',
    });
    expect(parseRuleProbeTarget('[2001:db8::1]:8443')).toEqual({
      input: '[2001:db8::1]:8443',
      host: '2001:db8::1',
      port: 8443,
      protocol: 'https',
      connectAuthority: '[2001:db8::1]:8443',
    });
    expect(parseRuleProbeTarget('2001:db8::1')).toEqual({
      input: '2001:db8::1',
      host: '2001:db8::1',
      port: 443,
      protocol: 'https',
      connectAuthority: '[2001:db8::1]:443',
    });

    expect(parseRuleProbeTarget('')).toBeNull();
    expect(parseRuleProbeTarget('   ')).toBeNull();
    expect(parseRuleProbeTarget('ftp://example.com')).toBeNull();
    expect(parseRuleProbeTarget('https://user:pass@example.com')).toBeNull();
    expect(parseRuleProbeTarget('user:pass@example.com')).toBeNull();
    expect(parseRuleProbeTarget('example.com\r\nX-Injected: 1')).toBeNull();
    expect(parseRuleProbeTarget('example.com:99999')).toBeNull();
    expect(parseRuleProbeTarget('example.com:0')).toBeNull();
    expect(parseRuleProbeTarget('bad host name')).toBeNull();
    expect(parseRuleProbeTarget('[not-ipv6]:443')).toBeNull();
  });

  test('parseMihomoUsingChain peels nested brackets cleanly without splitting node names', () => {
    expect(parseMihomoUsingChain('DIRECT')).toEqual(['DIRECT']);
    expect(parseMihomoUsingChain('REJECT')).toEqual(['REJECT']);
    expect(parseMihomoUsingChain('PROXY[HK-01]')).toEqual(['PROXY', 'HK-01']);
    expect(parseMihomoUsingChain('PROXY[Japan [01]]')).toEqual(['PROXY', 'Japan [01]']);
    expect(parseMihomoUsingChain('AI[Asia[HK [IPLC] 01]]')).toEqual(['AI', 'Asia', 'HK [IPLC] 01']);
    expect(parseMihomoUsingChain('HK [IPLC] 01')).toEqual(['HK [IPLC] 01']);
  });

  test('parseMihomoMatchLogLine matches exact loopback source port and extracts rule/chain', () => {
    expect(parseMihomoMatchLogLine(
      '[TCP] 127.0.0.1:54321 --> api.openai.com:443 match DomainSuffix(openai.com) using PROXY[HK-01]',
      54321,
    )).toEqual({
      rule: 'DomainSuffix',
      rulePayload: 'openai.com',
      chains: ['PROXY', 'HK-01'],
    });
    expect(parseMihomoMatchLogLine(
      '[TCP] 127.0.0.1:54321 --> ads.example:443 match RuleSet(ads) using REJECT',
      54321,
    )).toEqual({
      rule: 'RuleSet',
      rulePayload: 'ads',
      chains: ['REJECT'],
    });
    expect(parseMihomoMatchLogLine(
      '[TCP] [::1]:54321 --> example.com:443 match Match using DIRECT',
      54321,
    )).toEqual({
      rule: 'Match',
      rulePayload: '',
      chains: ['DIRECT'],
    });
    expect(parseMihomoMatchLogLine(
      "[TCP] 127.0.0.1:54321 --> example.com:443 doesn't match any rule using DIRECT",
      54321,
    )).toEqual({
      rule: 'Match',
      rulePayload: '',
      chains: ['DIRECT'],
    });
    // Non-matching source port must be ignored.
    expect(parseMihomoMatchLogLine(
      '[TCP] 127.0.0.1:54322 --> api.openai.com:443 match DomainSuffix(openai.com) using PROXY[HK-01]',
      54321,
    )).toBeNull();
    expect(parseMihomoMatchLogLine(
      '[TCP] 127.0.0.1:543210 --> api.openai.com:443 match DomainSuffix(openai.com) using PROXY[HK-01]',
      54321,
    )).toBeNull();
  });

  test('normalizeChainsOrder reverses real mihomo leaf-first chains to top-group-first', () => {
    const proxies = {
      PROXY: { name: 'PROXY', type: 'Selector', all: ['Asia', 'DIRECT'] },
      Asia: { name: 'Asia', type: 'Selector', all: ['HK-01'] },
      'HK-01': { name: 'HK-01', type: 'Trojan' },
    };
    expect(normalizeChainsOrder(['HK-01', 'Asia', 'PROXY'], proxies, 'PROXY')).toEqual(['PROXY', 'Asia', 'HK-01']);
    expect(normalizeChainsOrder(['PROXY', 'Asia', 'HK-01'], proxies, 'PROXY')).toEqual(['PROXY', 'Asia', 'HK-01']);
    expect(normalizeChainsOrder(['DIRECT'], proxies, 'DIRECT')).toEqual(['DIRECT']);
    // No metadata and no rule hint: fall back to the documented source order.
    expect(normalizeChainsOrder(['HK-01', 'Asia', 'PROXY'], undefined, undefined, 'connections')).toEqual(['PROXY', 'Asia', 'HK-01']);
    expect(normalizeChainsOrder(['PROXY', 'Asia', 'HK-01'], undefined, undefined, 'logs')).toEqual(['PROXY', 'Asia', 'HK-01']);
  });

  test('findMatchedLiveRule maps normalized types and tracks system vs operator indices', () => {
    const liveRules = [
      { type: 'InName', payload: 'ocr-direct', proxy: 'DIRECT', system: true },
      { type: 'DomainSuffix', payload: 'openai.com', proxy: 'DIRECT', system: false },
      { type: 'DOMAIN-SUFFIX', payload: 'openai.com', proxy: 'AI', system: false },
      { type: 'Match', payload: '', proxy: 'PROXY', system: false },
    ];
    expect(findMatchedLiveRule(liveRules, 'DOMAIN-SUFFIX', 'openai.com', 'AI')).toEqual({
      index: 3,
      operatorIndex: 2,
      type: 'DOMAIN-SUFFIX',
      payload: 'openai.com',
      proxy: 'AI',
      system: false,
    });
    expect(findMatchedLiveRule(liveRules, 'InName', 'ocr-direct', 'DIRECT')).toEqual({
      index: 1,
      operatorIndex: null,
      type: 'InName',
      payload: 'ocr-direct',
      proxy: 'DIRECT',
      system: true,
    });
    expect(findMatchedLiveRule(liveRules, 'Match', '', 'PROXY')).toEqual({
      index: 4,
      operatorIndex: 3,
      type: 'Match',
      payload: '',
      proxy: 'PROXY',
      system: false,
    });
  });
});

describe('mihomo rule probe execution and log lease coordination', () => {
  const SECRET = 'probe-test-secret';
  const expectedAuth = (() => {
    const { username, password } = mihomoAuthParts(SECRET);
    return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  })();

  afterEach(() => {
    resetMihomoDnsCaptureState();
  });

  async function withMockServers(
    opts: {
      connectResponse: '200' | '502' | 'close';
      includeConnection: boolean;
      connectionDelayMs?: number;
      logLinesForPort?: (port: number) => string[];
      logDelayMs?: number;
      chainsOrder?: 'leaf-first' | 'group-first';
      routingMode?: 'rule' | 'global' | 'direct';
      rules?: Array<{ type: string; payload: string; proxy: string }>;
    },
    fn: (ctx: {
      client: MihomoClient;
      mixedPort: number;
      logLevels: string[];
      receivedAuth: string[];
    }) => Promise<void>,
  ) {
    const logLevels: string[] = [];
    const receivedAuth: string[] = [];
    let lastClientPort = 0;
    let lastConnectAt = 0;
    const logStreams = new Set<http.ServerResponse>();

    const proxyServer = net.createServer((socket) => {
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buf.subarray(0, end).toString('latin1');
        const authMatch = /^Proxy-Authorization:\s*(.+)$/im.exec(head);
        if (authMatch) receivedAuth.push(authMatch[1].trim());
        lastClientPort = socket.remotePort ?? 0;
        lastConnectAt = Date.now();
        const writeLogs = (): void => {
          if (opts.logLinesForPort && lastClientPort > 0) {
            for (const line of opts.logLinesForPort(lastClientPort)) {
              for (const stream of logStreams) {
                stream.write(`${JSON.stringify({ type: 'info', payload: line })}\n`);
              }
            }
          }
        };
        if (opts.logDelayMs && opts.logDelayMs > 0) {
          const timer = setTimeout(writeLogs, opts.logDelayMs);
          timer.unref?.();
        } else {
          writeLogs();
        }
        if (opts.connectResponse === '200') {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        } else if (opts.connectResponse === '502') {
          socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          socket.end();
        } else {
          socket.destroy();
        }
      });
    });

    const controller = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        if (req.headers.authorization !== `Bearer ${SECRET}`) {
          res.writeHead(401);
          res.end();
          return;
        }
        const url = req.url || '';
        if (url === '/configs' && req.method === 'PATCH') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (typeof body['log-level'] === 'string') logLevels.push(body['log-level']);
          res.writeHead(204);
          res.end();
          return;
        }
        if (url === '/configs' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ mode: opts.routingMode ?? 'rule' }));
          return;
        }
        if (url === '/rules' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            rules: opts.rules ?? [
              { type: 'DomainSuffix', payload: 'openai.com', proxy: 'PROXY' },
              { type: 'RuleSet', payload: 'ads', proxy: 'REJECT' },
              { type: 'Match', payload: '', proxy: 'DIRECT' },
            ],
          }));
          return;
        }
        if (url === '/proxies' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            proxies: {
              PROXY: { name: 'PROXY', type: 'Selector', now: 'HK-01', all: ['HK-01', 'DIRECT'] },
              'HK-01': { name: 'HK-01', type: 'Trojan' },
              DIRECT: { name: 'DIRECT', type: 'Direct' },
              REJECT: { name: 'REJECT', type: 'Reject' },
            },
          }));
          return;
        }
        if (url === '/connections' && req.method === 'GET') {
          const chains = opts.chainsOrder === 'leaf-first' ? ['HK-01', 'PROXY'] : ['PROXY', 'HK-01'];
          const registered = lastClientPort > 0
            && (!opts.connectionDelayMs || Date.now() - lastConnectAt >= opts.connectionDelayMs);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            downloadTotal: 0,
            uploadTotal: 0,
            connections: opts.includeConnection && registered
              ? [{
                id: 'c-1',
                metadata: {
                  host: 'api.openai.com',
                  network: 'tcp',
                  type: 'HTTP',
                  sourceIP: '127.0.0.1',
                  sourcePort: String(lastClientPort),
                  destinationIP: '104.18.6.192',
                  destinationPort: '443',
                },
                upload: 0,
                download: 0,
                start: '2026-12-26T00:00:00Z',
                chains,
                rule: 'DomainSuffix',
                rulePayload: 'openai.com',
              }]
              : [],
          }));
          return;
        }
        if (url.startsWith('/logs?')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.flushHeaders();
          logStreams.add(res);
          res.on('close', () => { logStreams.delete(res); });
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => controller.listen(0, '127.0.0.1', () => resolve()));
    const mixedPort = (proxyServer.address() as AddressInfo).port;
    const controllerPort = (controller.address() as AddressInfo).port;
    const client = new MihomoClient({ port: controllerPort, secret: SECRET });
    try {
      await fn({ client, mixedPort, logLevels, receivedAuth });
    } finally {
      for (const stream of logStreams) stream.end();
      logStreams.clear();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      await new Promise<void>((resolve) => controller.close(() => resolve()));
    }
  }

  test('reports connected verdict from /connections and normalizes leaf-first chains', async () => {
    await withMockServers(
      {
        connectResponse: '200',
        includeConnection: true,
        chainsOrder: 'leaf-first',
      },
      async ({ client, mixedPort, logLevels, receivedAuth }) => {
        const target = parseRuleProbeTarget('https://api.openai.com/v1/models')!;
        const result = await probeMihomoRule({ target, client, mixedPort, secret: SECRET, timeoutMs: 2000 });
        expect(receivedAuth).toEqual([expectedAuth]);
        expect(result.outcome).toBe('connected');
        expect(result.reachable).toBe(true);
        expect(typeof result.ms).toBe('number');
        expect(result.rule).toBe('DomainSuffix');
        expect(result.rulePayload).toBe('openai.com');
        expect(result.chains).toEqual(['PROXY', 'HK-01']);
        expect(result.destinationIP).toBe('104.18.6.192');
        expect(result.verdictSource).toBe('connections');
        expect(result.matchedRule).toEqual({
          index: 1,
          operatorIndex: 1,
          type: 'DomainSuffix',
          payload: 'openai.com',
          proxy: 'PROXY',
          system: false,
        });
        expect(logLevels).toEqual(['info', 'warning']);
      },
    );
  });

  test('waits for late /connections registration after CONNECT 200 (real core registers after answering)', async () => {
    await withMockServers(
      {
        connectResponse: '200',
        includeConnection: true,
        connectionDelayMs: 350,
        chainsOrder: 'leaf-first',
      },
      async ({ client, mixedPort }) => {
        const target = parseRuleProbeTarget('api.openai.com')!;
        const result = await probeMihomoRule({ target, client, mixedPort, secret: SECRET, timeoutMs: 2000 });
        expect(result.outcome).toBe('connected');
        expect(result.verdictSource).toBe('connections');
        expect(result.rule).toBe('DomainSuffix');
        expect(result.rulePayload).toBe('openai.com');
        expect(result.chains).toEqual(['PROXY', 'HK-01']);
      },
    );
  });

  test('captures a delayed /logs verdict line instead of giving up at 250ms', async () => {
    await withMockServers(
      {
        connectResponse: '502',
        includeConnection: false,
        logDelayMs: 400,
        logLinesForPort: (p) => [`[TCP] 127.0.0.1:${p} --> ads.example:443 match RuleSet(ads) using REJECT`],
      },
      async ({ client, mixedPort }) => {
        const target = parseRuleProbeTarget('ads.example')!;
        const result = await probeMihomoRule({ target, client, mixedPort, secret: SECRET, timeoutMs: 2500 });
        expect(result.outcome).toBe('rejected');
        expect(result.verdictSource).toBe('logs');
        expect(result.rulePayload).toBe('ads');
        expect(result.chains).toEqual(['REJECT']);
      },
    );
  });

  test('captures REJECT verdict from /logs stream when /connections misses it', async () => {
    await withMockServers(
      {
        connectResponse: '502',
        includeConnection: false,
        logLinesForPort: (p) => [`[TCP] 127.0.0.1:${p} --> ads.example:443 match RuleSet(ads) using REJECT`],
      },
      async ({ client, mixedPort }) => {
        const target = parseRuleProbeTarget('ads.example')!;
        const result = await probeMihomoRule({ target, client, mixedPort, secret: SECRET, timeoutMs: 2000 });
        expect(result.outcome).toBe('rejected');
        expect(result.reachable).toBe(false);
        expect(result.error).toBeUndefined();
        expect(result.rule).toBe('RuleSet');
        expect(result.rulePayload).toBe('ads');
        expect(result.chains).toEqual(['REJECT']);
        expect(result.verdictSource).toBe('logs');
        expect(result.matchedRule?.operatorIndex).toBe(2);
      },
    );
  });

  test('reports unreachable with rule verdict when proxy returns 502 for a proxied rule', async () => {
    await withMockServers(
      {
        connectResponse: '502',
        includeConnection: false,
        logLinesForPort: (p) => [`[TCP] 127.0.0.1:${p} --> api.openai.com:443 match DomainSuffix(openai.com) using PROXY[HK-01]`],
      },
      async ({ client, mixedPort }) => {
        const target = parseRuleProbeTarget('api.openai.com')!;
        const result = await probeMihomoRule({ target, client, mixedPort, secret: SECRET, timeoutMs: 2000 });
        expect(result.outcome).toBe('unreachable');
        expect(result.reachable).toBe(false);
        expect(result.error).toBe('proxy-502');
        expect(result.rule).toBe('DomainSuffix');
        expect(result.chains).toEqual(['PROXY', 'HK-01']);
        expect(result.verdictSource).toBe('logs');
      },
    );
  });

  test('coordinates info log lease with active DNS debug capture without downgrading', async () => {
    const levels: string[] = [];
    const controller = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        if (req.url === '/configs' && req.method === 'PATCH') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (typeof body['log-level'] === 'string') levels.push(body['log-level']);
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => controller.listen(0, '127.0.0.1', () => resolve()));
    const controllerPort = (controller.address() as AddressInfo).port;
    const client = new MihomoClient({ port: controllerPort, secret: SECRET });
    try {
      await startMihomoDnsCapture(client);
      const release = await acquireMihomoInfoLogLease(client);
      await release();
      expect(levels).toEqual(['debug']);

      // Overlapping: DNS stops while info lease is still held -> drop to info, then warning.
      const release2 = await acquireMihomoInfoLogLease(client);
      await stopMihomoDnsCapture();
      expect(levels).toEqual(['debug', 'info']);
      await release2();
      expect(levels).toEqual(['debug', 'info', 'warning']);
    } finally {
      await new Promise<void>((resolve) => controller.close(() => resolve()));
    }
  });
});
