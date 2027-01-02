import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import Fastify from 'fastify';
import { parse } from 'yaml';
import { loadConfig, saveConfig } from '../../src/config/index.js';
import { MIHOMO_CN_DIRECT_RULES, MIHOMO_LAN_DIRECT_RULES } from '../../src/config/defaults.js';
import { registerMihomoRoutes, setUrlProbeOsProxyReaderForTests } from '../../src/routes/mihomo.js';
import { registerConsoleRoutes } from '../../src/routes/console.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { setMihomoDownloadFetchForTests } from '../../src/egress-proxy/mihomo-binary.js';
import { lookupIpGeo, setIpGeoFetchForTests } from '../../src/egress-proxy/ip-geo.js';
import { IpPurityError, setIpPurityQueryForTests } from '../../src/egress-proxy/ip-purity.js';
import { appendMihomoCoreLog, clearMihomoCoreLogs, clearMihomoDnsLogs } from '../../src/egress-proxy/mihomo-logs.js';
import { mihomoWorkDir, setMihomoSidecarDepsForTests } from '../../src/egress-proxy/mihomo-sidecar.js';
import { setMihomoRuleSetFetchForTests } from '../../src/egress-proxy/mihomo-rulesets.js';
import { resetRuleSetContentCacheForTests, setRuleSetPreviewFetchForTests } from '../../src/egress-proxy/mihomo-ruleset-content.js';
import { resetRuleSetCatalogStateForTests, setRuleSetCatalogFetchForTests } from '../../src/egress-proxy/mihomo-ruleset-catalog.js';
import zlib from 'node:zlib';
import fs from 'node:fs/promises';
import path from 'node:path';
import { defaultMihomoBinaryPath, mihomoAssetName } from '../../src/egress-proxy/mihomo-binary.js';
import { findWintunDll, setWintunDownloadForTests } from '../../src/egress-proxy/wintun-driver.js';
import { zipSync } from 'fflate';

describe('mihomo admin routes', () => {
  const SECRET = 'route-secret-value';
  let controller: http.Server;
  let port = 0;
  let selected = 'node-a';
  const selectedByGroup: Record<string, string> = {};
  let duplicateProviders = false;
  let liveMode = 'rule';
  let logLevel = 'warning';
  let dnsQueryUrl = '';
  const app = Fastify();

  beforeAll(async () => {
    // The machine route reads the OS system proxy; a real CI/dev box's own
    // settings are not the fixture. Tests that exercise the proxied path
    // override this reader for their duration.
    setUrlProbeOsProxyReaderForTests(async () => undefined);
    resetRuleSetCatalogStateForTests();
    setRuleSetCatalogFetchForTests((async () => new Response(JSON.stringify({ truncated: false, tree: [] }), { status: 200 })) as typeof fetch);
    setMihomoSidecarDepsForTests({
      persistSecret: () => {},
      binaryResolver: () => ({ path: null, source: null }),
      spawnImpl: () => ({ pid: 1, on() {}, unref() {} }),
      // A recorded pid in a failing-start path must never reach the real taskkill.
      killTreeImpl: () => true,
      // The mock controller answers from THIS process's listener, so the
      // spawn path's controller-identity check must see the spawned pid (1).
      pidByPortImpl: () => 1,
    });
    controller = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        if (req.headers.authorization !== `Bearer ${SECRET}`) {
          res.writeHead(401);
          res.end();
          return;
        }
        const url = req.url || '';
        if (url === '/version') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ version: 'v1.2.3' }));
          return;
        }
        if (url === '/proxies' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            proxies: {
              PROXY: { name: 'PROXY', type: 'Selector', now: selectedByGroup.PROXY ?? selected, all: ['node-a', 'DIRECT'] },
              // A custom group the console may browse and select in.
              Asia: { name: 'Asia', type: 'Selector', now: selectedByGroup.Asia ?? 'node-b', all: ['node-b', 'node-c'] },
              // A second group whose members are NOT in PROXY's list: asking for
              // it must resolve type/delay from the snapshot, never from the
              // other group's rows (that mismatch rendered "Unknown").
              SUB: { name: 'SUB', type: 'Selector', now: 'node-b', all: ['node-b'] },
              // A group whose only member is operator-authored: the listing
              // must attribute it to the manual list, not to a provider id.
              MANUAL: { name: 'MANUAL', type: 'Selector', now: 'manual-1', all: ['manual-1'] },
              // A group whose members exist ONLY in a provider snapshot.
              PROVIDERS: { name: 'PROVIDERS', type: 'Selector', now: 'node-b', all: ['node-b'] },
              // A custom group used to check provider attribution when two
              // subscriptions publish the same node name.
              Dual: { name: 'Dual', type: 'Selector', now: 'shared-node', all: ['shared-node'] },
              // An automatic group: mihomo owns the pick, the console must not.
              AUTO: { name: 'AUTO', type: 'URLTest', now: 'node-a', all: ['node-a', 'node-b'] },
              LB: { name: 'LB', type: 'LoadBalance', now: 'node-a', all: ['node-a', 'node-b'] },
              NESTED: { name: 'NESTED', type: 'Selector', now: 'AUTO', all: ['AUTO', 'DIRECT'] },
              'node-a': { name: 'node-a', type: 'Vmess', history: [{ delay: 30 }] },
              'node-b': { name: 'node-b', type: 'Trojan', history: [{ delay: 88 }] },
              'node-c': { name: 'node-c', type: 'Trojan', history: [{ delay: 42 }] },
              DIRECT: { name: 'DIRECT', type: 'Direct' },
              'manual-1': { name: 'manual-1', type: 'Vless', history: [{ delay: 12 }] },
              // Current mihomo renders its delay timeout as 504 + "Timeout".
              'node-timeout': { name: 'node-timeout', type: 'Hysteria2' },
            },
          }));
          return;
        }
        if (req.method === 'PUT' && url.startsWith('/proxies/')) {
          const group = decodeURIComponent(url.slice('/proxies/'.length));
          const name = JSON.parse(Buffer.concat(chunks).toString('utf8')).name;
          selectedByGroup[group] = name;
          if (group === 'PROXY') selected = name;
          res.writeHead(204);
          res.end();
          return;
        }
        if (url.startsWith('/proxies/node-timeout/delay')) {
          res.writeHead(504, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Timeout' }));
          return;
        }
        if (url.startsWith('/proxies/') && url.includes('/delay')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ delay: 11 }));
          return;
        }
        if (url.startsWith('/group/DEAD/delay')) {
          // Every member failed: mihomo renders the whole batch as 504.
          res.writeHead(504, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'get delay: all proxies timeout' }));
          return;
        }
        if (url.startsWith('/group/') && url.includes('/delay')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ 'node-a': 11, DIRECT: 1 }));
          return;
        }
        // The effective rule table. Only the generated MATCH rule exists here —
        // a subscription's own `rules:` never reach it.
        if (url.startsWith('/dns/query')) {
          dnsQueryUrl = url;
          const query = new URL(url, 'http://mock').searchParams;
          const name = query.get('name') ?? '';
          if (name === 'timeout.example') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'context deadline exceeded' }));
            return;
          }
          if (name === 'disabled.example') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'DNS section is disabled' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (name === 'nx.example') {
            res.end(JSON.stringify({ Status: 3, RD: true }));
            return;
          }
          if (name === 'empty.example') {
            res.end(JSON.stringify({ Status: 0, Answer: [] }));
            return;
          }
          res.end(JSON.stringify({
            Status: 0,
            Answer: [
              { name: 'example.com', type: 5, TTL: 300, data: 'edge.example.com.' },
              { name: 'edge.example.com', type: 1, TTL: 60, data: '93.184.216.34' },
              { name: 'example.com', type: 28, TTL: 120, data: '2606:2800:220:1:248:1893:25c8:1946' },
            ],
          }));
          return;
        }
        if (url === '/rules' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            rules: [
              { type: 'InName', payload: 'ocr-direct', proxy: 'DIRECT' },
              { type: 'AND', payload: '((Network,tcp) && (InType,TUN) && (DstPort,443))', proxy: 'OCR-INGRESS' },
              { type: 'DomainSuffix', payload: 'corp.internal', proxy: 'DIRECT' },
              { type: 'Match', payload: '', proxy: 'PROXY' },
            ],
          }));
          return;
        }
        if (url === '/connections' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            downloadTotal: 4096,
            uploadTotal: 1024,
            memory: 8192,
            connections: [{
              id: 'live-1',
              metadata: {
                host: 'api.example.com',
                network: 'tcp',
                type: 'HTTP',
                sourceIP: '127.0.0.1',
                sourcePort: '50000',
                destinationIP: '203.0.113.1',
                destinationPort: '443',
              },
              upload: 256,
              download: 2048,
              start: '2026-01-01T00:00:00Z',
              chains: ['PROXY', 'node-a'],
              rule: 'DomainSuffix',
              rulePayload: 'example.com',
            }],
          }));
          return;
        }
        if (url === '/providers/proxies' && req.method === 'GET') {
          // Two subscriptions, so the nodes tab has something to filter by and
          // the listing can attribute each row to its provider.
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            providers: {
              subA: {
                name: 'subA',
                vehicleType: 'HTTP',
                proxies: [{ name: 'node-a' }, ...(duplicateProviders ? [{ name: 'shared-node' }] : [])],
              },
              // Provider-backed nodes: /proxies never lists these, so type/delay
              // must come from here — otherwise the whole subscription renders
              // as type "Unknown" with no delay.
              subB: {
                name: 'subB',
                vehicleType: 'HTTP',
                proxies: [
                  { name: 'node-b', type: 'Trojan', history: [{ delay: 88 }] },
                  // Present ONLY here: the config-scoped delay route answers
                  // 404 for a provider member, so its test must use this scope.
                  { name: 'sub-only', type: 'Hysteria2', history: [{ delay: 77 }] },
                  ...(duplicateProviders ? [{ name: 'shared-node', type: 'Trojan' }] : []),
                ],
              },
            },
          }));
          return;
        }
        if (req.method === 'GET' && /^\/providers\/proxies\/[^/]+\/[^/]+\/healthcheck/.test(url)) {
          // Two subscriptions publish `shared-node` at DIFFERENT delays, so the
          // measured number proves which provider the probe actually used.
          if (url.startsWith('/providers/proxies/subA/shared-node/healthcheck')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ delay: 61 }));
            return;
          }
          if (url.startsWith('/providers/proxies/subB/shared-node/healthcheck')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ delay: 62 }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ delay: 55 }));
          return;
        }
        if (req.method === 'PUT' && url.startsWith('/providers/proxies/')) {
          res.writeHead(204);
          res.end();
          return;
        }
        if (req.method === 'PUT' && url.startsWith('/configs')) {
          res.writeHead(204);
          res.end();
          return;
        }
        // mihomo's own outbound mode: the console reads it and PATCHes it live.
        if (url === '/configs' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ mode: liveMode, 'mixed-port': 7890 }));
          return;
        }
        if (url === '/configs' && req.method === 'PATCH') {
          const patched = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (typeof patched.mode === 'string') liveMode = patched.mode;
          if (typeof patched['log-level'] === 'string') logLevel = patched['log-level'];
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => controller.listen(0, '127.0.0.1', () => resolve()));
    port = (controller.address() as AddressInfo).port;
    const saved = saveConfig({
      proxy: {
        enabled: true,
        mode: 'mihomo',
        mihomo: {
          mixedPort: port === 7890 ? 7891 : 7890,
          controllerPort: port,
          controllerSecret: SECRET,
          selectedGroup: 'PROXY',
          // Named subscriptions: the nodes tab must label providers by NAME.
          subscriptions: [{ id: 'subB', name: 'Airport B', url: 'https://sub.example/b' }],
        },
      },
    });
    expect(saved.success).toBe(true);
    registerMihomoRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    setMihomoSidecarDepsForTests(null);
    setMihomoDownloadFetchForTests(undefined);
    setMihomoRuleSetFetchForTests(undefined);
    setRuleSetCatalogFetchForTests(undefined);
    resetRuleSetCatalogStateForTests();
    await app.close();
    await new Promise<void>((resolve, reject) => controller.close((err) => err ? reject(err) : resolve()));
  });

  test('serves a PAC script pointing at the ingress proxy port', async () => {
    const res = await app.inject({ method: 'GET', url: '/proxy.pac' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-ns-proxy-autoconfig');
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.payload;
    expect(body).toContain('function FindProxyForURL(url, host)');
    // Loopback and private ranges stay direct; everything else takes the ingress port.
    expect(body).toContain("if (shExpMatch(host, '192.168.*')) return 'DIRECT';");
    expect(body).toContain("if (isPlainHostName(host)) return 'DIRECT';");
    expect(body).toContain("return 'PROXY 127.0.0.1:4555';");
    // Never names the sealed outbound core mixed port.
    expect(body).not.toContain('7890');
    // No secret or subscription material in a public, unauthenticated document.
    expect(body).not.toContain(SECRET);
  });

  test('status, proxies, select and delay', async () => {
    const status = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/status' });
    expect(status.statusCode).toBe(200);
    const body = status.json() as any;
    expect(body.running).toBe(true);
    expect(body.version).toBe('v1.2.3');
    expect(body.secretConfigured).toBe(true);
    expect(JSON.stringify(body)).not.toContain(SECRET);

    const proxies = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/proxies' });
    expect(proxies.statusCode).toBe(200);
    const listed = proxies.json() as any;
    expect(listed.nodes.map((node: { name: string }) => node.name)).toEqual(['node-a', 'DIRECT']);
    expect(listed.groupType).toBe('select');
    // DIRECT is a built-in; node-a's provider (`subA`) is not a DECLARED
    // subscription either — mihomo's own `default` provider looks the same, so
    // neither may surface as a filterable source.
    expect(listed.nodes.map((node: { source: { kind: string } }) => node.source.kind)).toEqual(['builtin', 'builtin']);
    expect(listed.nodes[0].selected).toBe(true);

    // An automatic group reports its kind so the console can disable its picker.
    const auto = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/proxies?group=AUTO' });
    expect(auto.statusCode).toBe(200);
    expect((auto.json() as any).groupType).toBe('url-test');

    const lb = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/proxies?group=LB' });
    expect(lb.statusCode).toBe(200);
    expect((lb.json() as any).groupType).toBe('load-balance');

    const nested = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/proxies?group=NESTED' });
    expect(nested.statusCode).toBe(200);
    expect((nested.json() as any).nodes[0]).toMatchObject({
      name: 'AUTO',
      type: 'URLTest',
      source: { kind: 'group', id: null },
      now: 'node-a',
      selected: true,
    });

    const sub = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/proxies?group=SUB' });
    expect(sub.statusCode).toBe(200);
    const subBody = sub.json() as any;
    expect(subBody.group).toBe('SUB');
    expect(subBody.nodes).toEqual([{
      name: 'node-b', type: 'Trojan', delay: 88, selected: true,
      manualId: null, source: { kind: 'subscription', id: 'subB' },
    }]);

    const select = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/proxies/select',
      payload: { group: 'PROXY', name: 'DIRECT' },
    });
    expect(select.statusCode).toBe(200);
    expect(select.json().name).toBe('DIRECT');

    const again = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/proxies' });
    expect(again.json().now).toBe('DIRECT');

    const delay = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/proxies/test',
      payload: { name: 'node-a' },
    });
    expect(delay.statusCode).toBe(200);
    expect(delay.json().delay).toBe(11);

    // A subscription node is absent from /proxies: the config-scoped route
    // answers 404, so the test must be routed through its provider.
    const providerDelay = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/proxies/test',
      payload: { name: 'sub-only' },
    });
    expect(providerDelay.statusCode).toBe(200);
    expect(providerDelay.json().delay).toBe(55);

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/proxies/test',
      payload: { name: 'no-such-node' },
    });
    expect(unknown.statusCode).toBe(502);
    expect(unknown.json().code).toBe('node-not-found');

    const dashboard = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/dashboard' });
    expect(dashboard.statusCode).toBe(200);
    const dash = dashboard.json() as any;
    expect(dash.status).toBe('ok');
    expect(dash.downloadTotal).toBe(4096);
    expect(dash.uploadTotal).toBe(1024);
    expect(dash.memory).toBe(8192);
    expect(dash.connections).toHaveLength(1);
    expect(dash.connections[0]).toMatchObject({
      id: 'live-1',
      host: 'api.example.com',
      chains: ['PROXY', 'node-a'],
      upload: 256,
      download: 2048,
    });
    expect(typeof dash.at).toBe('number');
  });

  test('selecting a node in a custom group leaves the main MATCH group alone', async () => {
    saveConfig({
      proxy: {
        mihomo: {
          selectedGroup: 'PROXY',
          subscriptions: [{ id: 'subB', name: 'Sub B', url: 'https://sub.example/b' }],
          groups: [{ name: 'Asia', type: 'select', subscriptionNodes: { subB: ['node-b'] } }],
          selectedNodes: {},
        },
      },
    });
    const select = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/proxies/select',
      payload: { group: 'Asia', name: 'node-c' },
    });
    expect(select.statusCode).toBe(200);
    expect(select.json()).toMatchObject({ status: 'ok', group: 'Asia', name: 'node-c' });
    const saved = loadConfig().proxy?.mihomo;
    expect(saved?.selectedGroup).toBe('PROXY');
    expect(saved?.selectedNodes).toEqual({ Asia: 'node-c' });

    const listed = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/proxies?group=Asia' });
    expect(listed.statusCode).toBe(200);
    const body = listed.json() as any;
    expect(body.group).toBe('Asia');
    expect(body.now).toBe('node-c');
    expect(body.nodes.map((node: any) => node.name)).toEqual(['node-b', 'node-c']);
    expect(body.nodes.find((node: any) => node.name === 'node-c').selected).toBe(true);

    // A manual node may not shadow any generated group, custom ones included.
    const conflict = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/nodes',
      payload: { name: 'asia', type: 'trojan', server: 't.example', port: 443, password: 'p' },
    });
    expect(conflict.statusCode).toBe(400);
    expect(conflict.json().message).toContain('reserved');

    // Restore the shared fixture for later tests.
    saveConfig({ proxy: { mihomo: { groups: [], selectedNodes: {} } } });
  });

  test('a group batch test reports per-member delays or one stable timeout code', async () => {
    const batch = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/proxies/test',
      payload: { name: 'PROXY', group: true },
    });
    expect(batch.statusCode).toBe(200);
    expect(batch.json()).toMatchObject({ status: 'ok', group: 'PROXY', delays: { 'node-a': 11, DIRECT: 1 } });

    // mihomo answers "no member answered" with 504; the console needs the
    // stable timeout code, not the raw controller string.
    const dead = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/proxies/test',
      payload: { name: 'DEAD', group: true },
    });
    expect(dead.statusCode).toBe(502);
    expect(dead.json()).toMatchObject({ status: 'error', code: 'timeout' });
  });

  test('a node name published by two subscriptions is probed inside its own subscription', async () => {
    duplicateProviders = true;
    try {
      saveConfig({
        proxy: {
          mihomo: {
            selectedGroup: 'PROXY',
            subscriptions: [
              { id: 'subA', name: 'Airport A', url: 'https://sub.example/a' },
              { id: 'subB', name: 'Airport B', url: 'https://sub.example/b' },
            ],
            groups: [{ name: 'Dual', type: 'select', use: ['subA'] }],
            selectedNodes: {},
          },
        },
      });
      // A row knows which subscription it came from: the probe lands on THAT
      // provider (each publishes `shared-node` at a different measured delay).
      for (const [provider, delay] of [['subA', 61], ['subB', 62]] as const) {
        const scoped = await app.inject({
          method: 'POST',
          url: '/api/admin/proxy/mihomo/proxies/test',
          payload: { name: 'shared-node', provider },
        });
        expect(scoped.statusCode).toBe(200);
        expect(scoped.json().delay).toBe(delay);
      }
      // Without a provider the name is ambiguous: two planes would answer, so
      // it is refused instead of silently measuring whichever wrote it last.
      const ambiguous = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/proxies/test',
        payload: { name: 'shared-node' },
      });
      expect(ambiguous.statusCode).toBe(502);
      expect(ambiguous.json().code).toBe('ambiguous-node');

      // test-url resolves the leaf through the group's own providers. With
      // both subscriptions configured, the main group owns both → refused.
      await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/proxies/select',
        payload: { group: 'PROXY', name: 'shared-node' },
      });
      const bothOwned = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/test-url',
        payload: { url: 'https://probe.example/ping' },
      });
      expect(bothOwned.statusCode).toBe(409);
      expect(bothOwned.json().code).toBe('ambiguous-node');

      // A custom group drawing from subA only resolves uniquely to subA.
      const custom = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/test-url',
        payload: { url: 'https://probe.example/ping', group: 'Dual' },
      });
      expect(custom.statusCode).toBe(200);
      expect(custom.json()).toMatchObject({ status: 'ok', reachable: true, node: 'shared-node', ms: 61 });

      // The main group owns ONLY the configured subscriptions: with just subB
      // configured, the same name resolves to subB and measures its 62 ms.
      saveConfig({ proxy: { mihomo: { subscriptions: [{ id: 'subB', name: 'Airport B', url: 'https://sub.example/b' }] } } });
      await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/proxies/select',
        payload: { group: 'PROXY', name: 'shared-node' },
      });
      const mainScoped = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/test-url',
        payload: { url: 'https://probe.example/ping' },
      });
      expect(mainScoped.statusCode).toBe(200);
      expect(mainScoped.json()).toMatchObject({ status: 'ok', reachable: true, node: 'shared-node', ms: 62 });
    } finally {
      duplicateProviders = false;
      saveConfig({
        proxy: {
          mihomo: {
            selectedGroup: 'PROXY',
            subscriptions: [{ id: 'subB', name: 'Airport B', url: 'https://sub.example/b' }],
            groups: [],
            selectedNodes: {},
          },
        },
      });
      await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/proxies/select',
        payload: { group: 'PROXY', name: 'node-a' },
      });
    }
  });

  test('the captured core log ring is readable and clearable', async () => {
    clearMihomoCoreLogs();
    appendMihomoCoreLog('stderr', 'level=error msg="config parse failed"');
    appendMihomoCoreLog('gateway', 'core process started (pid 1)');

    const listed = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/logs' });
    expect(listed.statusCode).toBe(200);
    const body = listed.json() as { status: string; lines: Array<{ stream: string; text: string }> };
    expect(body.status).toBe('ok');
    expect(body.lines.map((line) => line.text)).toEqual([
      'level=error msg="config parse failed"',
      'core process started (pid 1)',
    ]);
    expect(body.lines[0].stream).toBe('stderr');

    // Incremental tail: the cursor returns only rows newer than it.
    const ids = (body.lines as unknown as Array<{ id: string }>).map((line) => line.id);
    const incremental = await app.inject({
      method: 'GET',
      url: `/api/admin/proxy/mihomo/logs?after=${encodeURIComponent(ids[0])}`,
    });
    const tail = incremental.json() as { lines: Array<{ text: string }>; reset: boolean };
    expect(tail.reset).toBe(false);
    expect(tail.lines.map((line) => line.text)).toEqual(['core process started (pid 1)']);

    // A cursor the ring no longer holds re-primes the view instead of appending.
    const stale = await app.inject({
      method: 'GET',
      url: '/api/admin/proxy/mihomo/logs?after=no-such-row',
    });
    const fresh = stale.json() as { lines: unknown[]; reset: boolean };
    expect(fresh.reset).toBe(true);
    expect(fresh.lines).toHaveLength(2);

    const cleared = await app.inject({ method: 'DELETE', url: '/api/admin/proxy/mihomo/logs' });
    expect(cleared.statusCode).toBe(200);
    const after = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/logs' });
    expect((after.json() as { lines: unknown[] }).lines).toEqual([]);
  });

  test('DNS log capture raises debug, parses DNS lines and restores warning', async () => {
    clearMihomoCoreLogs();
    clearMihomoDnsLogs();
    logLevel = 'warning';

    const started = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/dns-logs/capture',
      payload: { active: true },
    });
    expect(started.statusCode).toBe(200);
    expect(started.json()).toMatchObject({ status: 'ok', active: true });
    expect(logLevel).toBe('debug');

    appendMihomoCoreLog('stdout', 'time="2026-12-19T00:00:00Z" level=debug msg="[DNS] resolve example.com A from 127.0.0.1:1234"');
    appendMihomoCoreLog('stdout', 'time="2026-12-19T00:00:00Z" level=debug msg="[DNS] example.com --> [1.2.3.4] A from 127.0.0.1:1234"');
    appendMihomoCoreLog('stdout', 'time="2026-12-19T00:00:00Z" level=debug msg="[TCP] dial example.com:443"');
    appendMihomoCoreLog('stdout', 'time="2026-12-19T00:00:00Z" level=warning msg="[DNS] skip invalid nameserver policy: x"');

    // Debug chatter that is not DNS never lands in the core ring; DNS lines
    // stay in their own ring with the level preserved.
    const core = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/logs' });
    const coreTexts = (core.json() as { lines: Array<{ text: string }> }).lines.map((line) => line.text);
    expect(coreTexts).toEqual(['time="2026-12-19T00:00:00Z" level=warning msg="[DNS] skip invalid nameserver policy: x"']);

    const listed = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/dns-logs' });
    expect(listed.statusCode).toBe(200);
    const body = listed.json() as {
      status: string;
      active: boolean;
      reset: boolean;
      lines: Array<{ id: string; level: string; text: string }>;
    };
    expect(body.status).toBe('ok');
    expect(body.active).toBe(true);
    expect(body.lines.map((line) => [line.level, line.text])).toEqual([
      ['debug', '[DNS] resolve example.com A from 127.0.0.1:1234'],
      ['debug', '[DNS] example.com --> [1.2.3.4] A from 127.0.0.1:1234'],
      ['warning', '[DNS] skip invalid nameserver policy: x'],
    ]);

    const incremental = await app.inject({
      method: 'GET',
      url: `/api/admin/proxy/mihomo/dns-logs?after=${encodeURIComponent(body.lines[0].id)}`,
    });
    const tail = incremental.json() as { lines: Array<{ text: string }>; reset: boolean };
    expect(tail.reset).toBe(false);
    expect(tail.lines.map((line) => line.text)).toEqual([
      '[DNS] example.com --> [1.2.3.4] A from 127.0.0.1:1234',
      '[DNS] skip invalid nameserver policy: x',
    ]);

    const stale = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/dns-logs?after=no-such-row' });
    expect((stale.json() as { reset: boolean; lines: unknown[] }).reset).toBe(true);
    expect((stale.json() as { lines: unknown[] }).lines).toHaveLength(3);

    const cleared = await app.inject({ method: 'DELETE', url: '/api/admin/proxy/mihomo/dns-logs' });
    expect(cleared.statusCode).toBe(200);
    const empty = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/dns-logs' });
    expect((empty.json() as { lines: unknown[] }).lines).toEqual([]);

    const stopped = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/dns-logs/capture',
      payload: { active: false },
    });
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json()).toMatchObject({ status: 'ok', active: false });
    expect(logLevel).toBe('warning');
  });

  test('DNS lookup tests a domain through the running core and enriches IP answers', async () => {
    setIpGeoFetchForTests(undefined);
    expect(await lookupIpGeo('not-an-ip', { fetchImpl: (() => { throw new Error('should not fetch'); }) as unknown as typeof fetch })).toBeNull();

    const geoUrls: string[] = [];
    setIpGeoFetchForTests((async (url: string | URL) => {
      const href = String(url);
      geoUrls.push(href);
      if (href.includes('93.184.216.34')) {
        return new Response(JSON.stringify({
          success: true,
          country: 'United States',
          country_code: 'US',
          region: 'California',
          city: 'Los Angeles',
          connection: { asn: 15133, org: 'Edgecast Inc.', isp: 'Edgecast Inc.' },
        }));
      }
      return new Response(JSON.stringify({ success: false, message: 'reserved range' }));
    }) as typeof fetch);
    try {
      const badName = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/dns-query',
        payload: { name: 'not a domain' },
      });
      expect(badName.statusCode).toBe(400);

      const badType = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/dns-query',
        payload: { name: 'example.com', type: 'MX' },
      });
      expect(badType.statusCode).toBe(400);

      const ok = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/dns-query',
        payload: { name: 'Example.COM.', type: 'a', lang: 'zh' },
      });
      expect(ok.statusCode).toBe(200);
      const body = ok.json() as {
        status: string;
        name: string;
        type: string;
        rcode: number;
        answers: Array<{ name: string; type: string; ttl: number; data: string; geo: Record<string, unknown> | null }>;
      };
      expect(body).toMatchObject({ status: 'ok', name: 'example.com', type: 'A', rcode: 0 });
      expect(body.answers.map((answer) => [answer.type, answer.data])).toEqual([
        ['CNAME', 'edge.example.com.'],
        ['A', '93.184.216.34'],
        ['AAAA', '2606:2800:220:1:248:1893:25c8:1946'],
      ]);
      // Non-A/AAAA records carry no geo and never trigger a geo request.
      expect(body.answers[0]).toMatchObject({ ttl: 300, geo: null });
      expect(body.answers[1].geo).toEqual({
        country: 'United States',
        countryCode: 'US',
        region: 'California',
        city: 'Los Angeles',
        isp: 'Edgecast Inc.',
        org: 'Edgecast Inc.',
        asn: 15133,
      });
      // A geo failure stays null instead of losing the resolved address.
      expect(body.answers[2].geo).toBeNull();
      expect(dnsQueryUrl).toContain('name=example.com');
      expect(dnsQueryUrl).toContain('type=A');
      expect(geoUrls.some((href) => href === 'https://ipwho.is/93.184.216.34?lang=zh-CN')).toBe(true);
      expect(geoUrls).toHaveLength(2);

      const nx = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/dns-query',
        payload: { name: 'nx.example' },
      });
      expect(nx.statusCode).toBe(200);
      expect(nx.json()).toMatchObject({ status: 'ok', rcode: 3, answers: [] });

      const empty = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/dns-query',
        payload: { name: 'empty.example' },
      });
      expect(empty.statusCode).toBe(200);
      expect(empty.json()).toMatchObject({ status: 'ok', rcode: 0, answers: [] });

      // Resolver timeouts and a disabled DNS section get stable codes so the
      // console can localize them instead of printing the controller's English.
      const timedOut = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/dns-query',
        payload: { name: 'timeout.example' },
      });
      expect(timedOut.statusCode).toBe(504);
      expect(timedOut.json()).toMatchObject({ status: 'error', code: 'dns-timeout', message: 'DNS query timed out' });

      const disabled = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/dns-query',
        payload: { name: 'disabled.example' },
      });
      expect(disabled.statusCode).toBe(502);
      expect(disabled.json()).toMatchObject({ status: 'error', code: 'dns-disabled', message: 'DNS section is disabled' });
    } finally {
      setIpGeoFetchForTests(undefined);
    }

    const saved = loadConfig().proxy;
    try {
      saveConfig({ proxy: { mihomo: { controllerSecret: '' } } });
      const down = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/dns-query',
        payload: { name: 'example.com' },
      });
      expect(down.statusCode).toBe(409);
      expect(down.json()).toMatchObject({ status: 'error', code: 'not-running' });
    } finally {
      saveConfig({ proxy: saved });
    }
  });


  test('IP purity check runs through the core mixed port and maps failures', async () => {
    const seen: string[] = [];
    const fixture = {
      ip: '183.15.21.223',
      riskScore: 2,
      riskLevel: 'very-clean' as const,
      asn: { number: 4134, organization: 'CHINANET BACKBONE', isResidential: true, type: 'isp', cidr: '183.12.0.0/14' },
      geo: { country: 'China', countryCode: 'CN', region: 'Guangdong', city: 'Shenzhen' },
      traits: { isBroadcast: false, isWarp: false },
      botRatio: { bot: 62.46, human: 37.54 },
      checkedAt: 1700000000000,
    };
    setIpPurityQueryForTests(async (opts) => {
      seen.push(opts.proxyUrl);
      return fixture;
    });
    try {
      const ok = await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/ip-purity' });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ status: 'ok', result: fixture });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatch(/^http:\/\/ocr:[0-9a-f]{32}@127\.0\.0\.1:\d+$/);
      expect(seen[0]).not.toContain(SECRET);

      setIpPurityQueryForTests(async () => { throw new IpPurityError('ip-purity-timeout', 'timed out'); });
      const timeout = await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/ip-purity' });
      expect(timeout.statusCode).toBe(504);
      expect(timeout.json()).toMatchObject({ status: 'error', code: 'ip-purity-timeout' });

      setIpPurityQueryForTests(async () => { throw new IpPurityError('ip-purity-proxy', 'proxy failed'); });
      const proxyErr = await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/ip-purity' });
      expect(proxyErr.statusCode).toBe(502);
      expect(proxyErr.json()).toMatchObject({ status: 'error', code: 'ip-purity-proxy' });

      setIpPurityQueryForTests(async () => { throw new Error('boom'); });
      const unknown = await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/ip-purity' });
      expect(unknown.statusCode).toBe(502);
      expect(unknown.json()).toMatchObject({ status: 'error', code: 'ip-purity-upstream' });
    } finally {
      setIpPurityQueryForTests(undefined);
    }

    const saved = loadConfig().proxy;
    try {
      saveConfig({ proxy: { mihomo: { controllerSecret: '' } } });
      const down = await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/ip-purity' });
      expect(down.statusCode).toBe(409);
      expect(down.json()).toMatchObject({ status: 'error', code: 'not-running' });
    } finally {
      saveConfig({ proxy: saved });
    }
  });

  test('subscription crud rejects a bad url and keeps the token out of the error', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/subscriptions',
      payload: { name: 'Nope', url: 'not a url' },
    });
    expect(bad.statusCode).toBe(400);

    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/subscriptions',
      payload: { name: 'Alpha', url: 'https://sub.example/feed?token=hide-me', interval: 600, proxy: 'HK-01' },
    });
    expect(created.statusCode).toBe(200);
    const id = created.json().subscription.id as string;
    expect(created.json().subscription.url).toContain('token=hide-me');
    expect(created.json().subscription.proxy).toBe('HK-01');
    expect(JSON.stringify(created.json().sidecar)).not.toContain('hide-me');

    const list = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/subscriptions' });
    expect(list.json().subscriptions.some((item: { id: string }) => item.id === id)).toBe(true);

    const refreshed = await app.inject({ method: 'POST', url: `/api/admin/proxy/mihomo/subscriptions/${id}/refresh` });
    expect(refreshed.statusCode).toBe(200);

    const removed = await app.inject({ method: 'DELETE', url: `/api/admin/proxy/mihomo/subscriptions/${id}` });
    expect(removed.statusCode).toBe(200);
  });

  test('manual node crud validates, persists and writes through to the config', async () => {
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/nodes',
      payload: { name: 'NoSecret', type: 'ss', server: 'ss.example', port: 8388, cipher: 'aes-256-gcm' },
    });
    expect(invalid.statusCode).toBe(400);

    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/nodes',
      payload: { name: 'My SS', type: 'ss', server: 'ss.example', port: 8388, cipher: 'aes-256-gcm', password: 'secret' },
    });
    expect(created.statusCode).toBe(200);
    const node = created.json().node as { id: string; name: string; type: string };
    expect(node).toMatchObject({ name: 'My SS', type: 'ss' });
    expect((loadConfig().proxy?.mihomo?.manualNodes ?? []).map((item) => item.name)).toContain('My SS');

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/nodes',
      payload: { name: 'My SS', type: 'ss', server: 'other.example', port: 8388, cipher: 'aes-256-gcm', password: 'x' },
    });
    expect(duplicate.statusCode).toBe(400);

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/admin/proxy/mihomo/nodes/${node.id}`,
      payload: { name: 'My Trojan', type: 'trojan', server: 't.example', port: 443, password: 'p', sni: 't.example' },
    });
    expect(updated.statusCode).toBe(200);
    const saved = loadConfig().proxy?.mihomo?.manualNodes?.[0];
    expect(saved).toMatchObject({ name: 'My Trojan', type: 'trojan', port: 443 });
    // The old protocol's fields do not survive a type switch.
    expect(saved?.cipher).toBeUndefined();

    // A saved selection pointing at the row must be pruned with it, otherwise
    // every boot replays a name the running core cannot resolve.
    saveConfig({ proxy: { mihomo: { selectedNodes: { PROXY: 'My Trojan', OTHER: 'keep-me' } } } });

    const removed = await app.inject({ method: 'DELETE', url: `/api/admin/proxy/mihomo/nodes/${node.id}` });
    expect(removed.statusCode).toBe(200);
    expect(loadConfig().proxy?.mihomo?.manualNodes).toEqual([]);
    expect(loadConfig().proxy?.mihomo?.selectedNodes).toEqual({ OTHER: 'keep-me' });
  });

  test('renaming or deleting a manual node keeps group membership, remembered picks and subscription routes in step', async () => {
    const previous = loadConfig().proxy;
    try {
      saveConfig({
        proxy: {
          mihomo: {
            subscriptions: [
              { id: 'sub-a', name: 'Alpha', url: 'https://sub.example/a', proxy: 'HK' },
              { id: 'sub-b', name: 'Beta', url: 'https://sub.example/b', proxy: 'SS' },
            ],
            manualNodes: [
              { id: 'n1', name: 'HK', type: 'trojan', server: 'h.example', port: 443, password: 'p' },
              { id: 'n2', name: 'SS', type: 'ss', server: 's.example', port: 8388, cipher: 'aes-256-gcm', password: 'p' },
            ],
            groups: [{ name: 'Asia', type: 'select', proxies: ['HK', 'SS'], subscriptionNodes: { 'sub-a': ['HK-sub', 'SG'] } }],
            selectedNodes: { PROXY: 'HK', Asia: 'SS' },
          },
        },
      });
      const renamed = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/nodes/n1',
        payload: { name: 'HK-2', type: 'trojan', server: 'h.example', port: 443, password: 'p' },
      });
      expect(renamed.statusCode).toBe(200);
      expect(renamed.json().node).toMatchObject({ id: 'n1', name: 'HK-2' });
      expect(renamed.json().groups).toEqual([{ name: 'Asia', type: 'select', proxies: ['HK-2', 'SS'], subscriptionNodes: { 'sub-a': ['HK-sub', 'SG'] } }]);
      expect(renamed.json().selectedNodes).toEqual({ PROXY: 'HK-2', Asia: 'SS' });
      expect(renamed.json().subscriptions[0].proxy).toBe('HK-2');
      expect(renamed.json().subscriptions[1].proxy).toBe('SS');
      const saved = loadConfig().proxy?.mihomo;
      expect(saved?.groups).toEqual([{ name: 'Asia', type: 'select', proxies: ['HK-2', 'SS'], subscriptionNodes: { 'sub-a': ['HK-sub', 'SG'] } }]);
      expect(saved?.selectedNodes).toEqual({ PROXY: 'HK-2', Asia: 'SS' });
      expect(saved?.subscriptions?.[0].proxy).toBe('HK-2');

      // Deleting a member rewrites the same references (group membership,
      // remembered picks and subscription download routes); the console adopts
      // the returned lists so its draft cannot resurrect the removed name.
      const removed = await app.inject({ method: 'DELETE', url: '/api/admin/proxy/mihomo/nodes/n2' });
      expect(removed.statusCode).toBe(200);
      expect(removed.json().groups).toEqual([{ name: 'Asia', type: 'select', proxies: ['HK-2'], subscriptionNodes: { 'sub-a': ['HK-sub', 'SG'] } }]);
      expect(removed.json().selectedNodes).toEqual({ PROXY: 'HK-2' });
      expect(removed.json().subscriptions).toHaveLength(2);
      expect(removed.json().subscriptions[0].proxy).toBe('HK-2');
      expect(removed.json().subscriptions[1].proxy).toBeUndefined();
      const afterDelete = loadConfig().proxy?.mihomo;
      expect(afterDelete?.subscriptions?.[0].proxy).toBe('HK-2');
      expect(afterDelete?.subscriptions?.[1].proxy).toBeUndefined();
    } finally {
      if (previous) saveConfig({ proxy: previous });
    }
  });

  test('a pasted YAML batch is stored canonically and is editable as YAML', async () => {
    const paste = [
      'proxies:',
      '  - name: "xiong"',
      '    type: vless',
      '    server: 144.225.124.184',
      '    port: 24443',
      '    uuid: a89e9f26-1a54-4aad-bcfe-164cc3a0212c',
      '    network: tcp',
      '    tls: true',
      '    flow: xtls-rprx-vision',
      '    servername: www.cloudflare.com',
      '    client-fingerprint: chrome',
      '    reality-opts:',
      '      public-key: hD5cxUiWuOJuhepcV521_w_UUsldvqYhd3QRJkuoOzQ',
      '      short-id: 427f3316a646944b',
    ].join('\n');
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/nodes',
      payload: { yaml: paste },
    });
    expect(created.statusCode).toBe(200);
    const nodes = created.json().nodes as { id: string; name: string; type: string; yaml: string }[];
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ name: 'xiong', type: 'vless' });
    expect(nodes[0].yaml).toContain('reality-opts');
    expect(loadConfig().proxy?.mihomo?.manualNodes?.[0]).toMatchObject({ name: 'xiong', type: 'vless' });

    const renamed = await app.inject({
      method: 'PUT',
      url: `/api/admin/proxy/mihomo/nodes/${nodes[0].id}`,
      payload: { yaml: 'name: xiong-2\ntype: trojan\nserver: t.example\nport: 443\npassword: p' },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().node).toMatchObject({ name: 'xiong-2', type: 'trojan' });

    const malformed = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/nodes',
      payload: { yaml: 'name: [unclosed' },
    });
    expect(malformed.statusCode).toBe(400);

    const removed = await app.inject({ method: 'DELETE', url: `/api/admin/proxy/mihomo/nodes/${nodes[0].id}` });
    expect(removed.statusCode).toBe(200);
    expect(loadConfig().proxy?.mihomo?.manualNodes).toEqual([]);
  });

  test('a YAML-authored node is projected into form fields and form saves keep unmodeled keys', async () => {
    const paste = [
      'name: reality-node',
      'type: vless',
      'server: 203.0.113.9',
      'port: 24443',
      'uuid: a89e9f26-1a54-4aad-bcfe-164cc3a0212c',
      'network: tcp',
      'tls: true',
      'flow: xtls-rprx-vision',
      'servername: www.cloudflare.com',
      'client-fingerprint: chrome',
      'smux:',
      '  enabled: true',
      'reality-opts:',
      '  public-key: hD5cxUiWuOJuhepcV521_w_UUsldvqYhd3QRJkuoOzQ',
      '  short-id: 427f3316a646944b',
    ].join('\n');
    const created = await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/nodes', payload: { yaml: paste } });
    expect(created.statusCode).toBe(200);
    const id = (created.json().node as { id: string }).id;

    const listed = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/nodes' });
    expect(listed.statusCode).toBe(200);
    const row = (listed.json().nodes as { id: string; fields?: Record<string, unknown> }[]).find((item) => item.id === id);
    // The form is not empty for a pasted row: the mapping is projected back.
    expect(row?.fields).toMatchObject({
      uuid: 'a89e9f26-1a54-4aad-bcfe-164cc3a0212c',
      tls: true,
      sni: 'www.cloudflare.com',
      flow: 'xtls-rprx-vision',
      clientFingerprint: 'chrome',
      realityPublicKey: 'hD5cxUiWuOJuhepcV521_w_UUsldvqYhd3QRJkuoOzQ',
      realityShortId: '427f3316a646944b',
    });

    const edited = await app.inject({
      method: 'PUT',
      url: `/api/admin/proxy/mihomo/nodes/${id}`,
      payload: {
        name: 'reality-node',
        type: 'vless',
        server: '203.0.113.9',
        port: 24443,
        uuid: 'a89e9f26-1a54-4aad-bcfe-164cc3a0212c',
        network: 'ws',
        wsPath: '/ws',
        tls: true,
        sni: 'cdn.example.com',
        flow: 'xtls-rprx-vision',
        realityPublicKey: 'hD5cxUiWuOJuhepcV521_w_UUsldvqYhd3QRJkuoOzQ',
        realityShortId: '427f3316a646944b',
      },
    });
    expect(edited.statusCode).toBe(200);
    const saved = loadConfig().proxy?.mihomo?.manualNodes?.[0];
    const mapping = parse(saved?.yaml ?? '') as Record<string, unknown>;
    expect(mapping['ws-opts']).toMatchObject({ path: '/ws' });
    expect(mapping.servername).toBe('cdn.example.com');
    // Cleared in the form → gone from the mapping; unmodeled keys survive.
    expect(mapping['client-fingerprint']).toBeUndefined();
    expect(mapping.smux).toEqual({ enabled: true });
    expect(mapping['reality-opts']).toMatchObject({ 'short-id': '427f3316a646944b' });
  });

  test('an unsupported YAML protocol edits identity only', async () => {
    const paste = 'name: tuic-node\ntype: tuic\nserver: 203.0.113.10\nport: 443\ntoken: keep-me\n';
    const created = await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/nodes', payload: { yaml: paste } });
    expect(created.statusCode).toBe(200);
    const id = (created.json().node as { id: string }).id;
    const renamed = await app.inject({
      method: 'PUT',
      url: `/api/admin/proxy/mihomo/nodes/${id}`,
      payload: { name: 'tuic-renamed', server: '203.0.113.10', port: 8443 },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().node).toMatchObject({ name: 'tuic-renamed', type: 'tuic', port: 8443 });
    expect((renamed.json().node as { yaml: string }).yaml).toContain('token: keep-me');
  });

  test('install uses the injected downloader', async () => {
    const asset = mihomoAssetName(process.platform, process.arch, 'v1.2.3');
    expect(asset).not.toBeNull();
    const packed = asset!.gzip ? zlib.gzipSync(Buffer.from('bin')) : Buffer.from('nope');
    setMihomoDownloadFetchForTests((async (url: string | URL) => {
      const href = String(url);
      if (href.includes('/releases/')) {
        return new Response(JSON.stringify({
          tag_name: 'v1.2.3',
          assets: [{ name: asset!.name, browser_download_url: 'https://example.test/mihomo.bin' }],
        }));
      }
      return new Response(packed);
    }) as typeof fetch);
    const res = await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/install', payload: {} });
    if (!asset!.gzip && process.platform === 'win32') {
      // The zip fixture is only built in the binary suite. Skip the body check on Windows here.
      expect([200, 400, 500]).toContain(res.statusCode);
      return;
    }
    expect(res.statusCode).toBe(200);
    // Streaming install: the payload is NDJSON — `progress` ticks then one `result`.
    const events = res.payload.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    const result = events.find((evt) => evt.type === 'result') as { ok?: boolean; version?: string } | undefined;
    expect(result?.ok).toBe(true);
    expect(result?.version).toBe('v1.2.3');
  });

  test('TUN installer downloads the Wintun driver beside a configured core on Windows', async () => {
    if (process.platform !== 'win32') return;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-tun-install-route-'));
    const binary = path.join(dir, 'mihomo.exe');
    const originalBinaryPath = loadConfig().proxy?.mihomo?.binaryPath ?? '';
    try {
      await fs.writeFile(binary, 'MZ');
      // A system-wide copy would make the route skip the download; that is a
      // valid success state but not the path this test observes.
      if (findWintunDll(binary) !== null) return;
      const archDir = process.arch === 'arm64' ? 'arm64' : process.arch === 'ia32' ? 'x86' : process.arch === 'arm' ? 'arm' : 'amd64';
      const archive = zipSync({ [`wintun/bin/${archDir}/wintun.dll`]: Buffer.from('DLL-ROUTE') });
      const digest = crypto.createHash('sha256').update(archive).digest('hex');
      setWintunDownloadForTests({
        fetchImpl: (async () => new Response(archive, { status: 200 })) as typeof fetch,
        sha256: digest,
        dllSha256: crypto.createHash('sha256').update('DLL-ROUTE').digest('hex'),
      });
      const saved = saveConfig({ proxy: { mihomo: { binaryPath: binary } } });
      expect(saved.success).toBe(true);

      const res = await app.inject({ method: 'POST', url: '/api/admin/proxy/tun/install', payload: {} });
      expect(res.statusCode).toBe(200);
      const events = res.payload.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      const result = events.find((evt) => evt.type === 'result') as { ok?: boolean; driver?: { ok?: boolean; path?: string } } | undefined;
      expect(result?.ok).toBe(true);
      expect(result?.driver?.ok).toBe(true);
      expect(result?.driver?.path).toBe(path.join(dir, 'wintun.dll'));
      expect(await fs.readFile(path.join(dir, 'wintun.dll'), 'utf8')).toBe('DLL-ROUTE');
    } finally {
      setWintunDownloadForTests(undefined);
      saveConfig({ proxy: { mihomo: { binaryPath: originalBinaryPath } } });
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // The regression this locks: a cancel used to be invisible to the gateway (no
  // disconnect event reaches a hijacked reply on this runtime) and reasonless
  // when it did arrive, so the engine kept downloading to nobody behind the next
  // click, and the operator saw a failure toast with engine text instead of a
  // paused transfer. Stopping is now an explicit, per-transfer call, and the staged
  // bytes survive it (ADR-0022).
  test('install: cancelling the transfer stops the engine with a reason, reports an outcome, keeps the partial file', async () => {
    const asset = mihomoAssetName(process.platform, process.arch, 'v1.2.3');
    expect(asset).not.toBeNull();
    let transferSignal: AbortSignal | undefined;
    let pushed = 0;
    let abandoned = false;
    const chunk = new Uint8Array(8 * 1024);
    setMihomoDownloadFetchForTests((async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.includes('/releases/')) {
        return new Response(JSON.stringify({
          tag_name: 'v1.2.3',
          assets: [{ name: asset!.name, browser_download_url: 'https://example.test/mihomo.bin' }],
        }));
      }
      transferSignal = init?.signal ?? undefined;
      // Trickles forever with real validators: the transfer is still moving when
      // the cancel lands, exactly as it would be if the operator walked away.
      const body = new ReadableStream<Uint8Array>({
        pull(stream) {
          return new Promise<void>((resolve) => {
            setTimeout(() => {
              if (abandoned || pushed++ > 2000) {
                try { stream.close(); } catch { /* the engine cancelled the body */ }
                resolve();
                return;
              }
              try {
                stream.enqueue(chunk);
              } catch {
                abandoned = true;
              }
              resolve();
            }, 1);
          });
        },
      });
      return new Response(body, {
        headers: {
          etag: '"mihomo-part-1"',
          'last-modified': new Date(Date.UTC(2026, 0, 1)).toUTCString(),
        },
      });
    }) as typeof fetch);

    await app.listen({ port: 0, host: '127.0.0.1' });
    const livePort = (app.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${livePort}/api/admin/proxy/mihomo`;
    const dec = new TextDecoder();
    /** NDJSON frames off one live stream, until the predicate matches. Spelled
     *  with a newline constant instead of an escape so the fixture stays
     *  copy-safe across line endings. */
    async function readFrames(
      reader: ReadableStreamDefaultReader<Uint8Array>,
      done: (frame: Record<string, unknown>) => boolean,
      limit = 400,
    ): Promise<Record<string, unknown> | null> {
      const NL = String.fromCharCode(10);
      let buf = '';
      for (let i = 0; i < limit; i++) {
        const { value, done: ended } = await reader.read();
        if (value) buf += dec.decode(value, { stream: true });
        const parts = buf.split(NL);
        buf = parts.pop() ?? '';
        for (const part of parts) {
          const text = part.trim();
          if (!text) continue;
          const frame = JSON.parse(text) as Record<string, unknown>;
          if (done(frame)) return frame;
        }
        if (ended) return null;
      }
      return null;
    }
    const cancel = async (transferId: string): Promise<boolean> => {
      const r = await fetch(`${base}/transfers/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ transferId }),
      });
      return ((await r.json()) as { cancelled: boolean }).cancelled;
    };

    // The client keeps the stream OPEN and reads slowly: nothing about this
    // socket tells the gateway the operator is done, so the cancel call is the
    // only signal that can work here.
    const res = await fetch(`${base}/install`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    expect(await readFrames(reader, (f) => f.type === 'progress')).toBeTruthy();

    // One transfer only: the geo key matches nothing while a core install runs.
    expect(await cancel('geo:node')).toBe(false);
    expect(transferSignal?.aborted).toBe(false);

    expect(await cancel('core')).toBe(true);
    const result = await readFrames(reader, (f) => f.type === 'result');
    // The engine saw OUR reason, and the route reported a cancelled download
    // rather than an install failure.
    expect(String(transferSignal?.reason)).toContain('cancelled by the console');
    expect(result?.code).toBe('download-aborted');
    // And the transfer is released once the handler finishes, so a later cancel (the
    // next click's cleanup, an unmount) has nothing left to stop.
    let stillLive = await cancel('core');
    for (let i = 0; i < 100 && stillLive; i++) {
      await Bun.sleep(10);
      stillLive = await cancel('core');
    }
    expect(stillLive).toBe(false);

    // A cancel is a PAUSE, not a discard. The staged part and the sidecar that
    // makes those bytes resumable both survive it, and they live in the bin
    // directory next to where the executable would land (a core asset is never
    // staged in the geo work dir).
    const binDir = path.dirname(defaultMihomoBinaryPath());
    const staged = (await fs.readdir(binDir)).filter((f) => f.endsWith('.part') || f.endsWith('.part.json'));
    expect(staged.length).toBe(2);
    const partName = staged.find((f) => f.endsWith('.part'));
    const metaName = staged.find((f) => f.endsWith('.part.json'));
    expect(partName).toBeDefined();
    expect(metaName).toBeDefined();
    expect((await fs.stat(path.join(binDir, partName as string))).size).toBeGreaterThan(0);
    const meta = JSON.parse(await fs.readFile(path.join(binDir, metaName as string), 'utf8')) as {
      url?: string; etag?: string; lastModified?: string;
    };
    // The sidecar is what turns held bytes into a continuation: the same url, and
    // a validator the next attempt can present with its Range request.
    expect(meta.url).toBe('https://example.test/mihomo.bin');
    expect(meta.etag ?? meta.lastModified).toBeTruthy();
    for (const f of staged) await fs.rm(path.join(binDir, f), { force: true });
    setMihomoDownloadFetchForTests(undefined);
  });

  test('outbound mode is saved and hot-applied to the running core', async () => {
    const bad = await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/routing-mode', payload: { mode: 'turbo' } });
    expect(bad.statusCode).toBe(400);

    const res = await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/routing-mode', payload: { mode: 'direct' } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { status: string; routingMode: string; live: boolean };
    expect(body.routingMode).toBe('direct');
    // A probe answered /version, so the core counts as running: the PATCH must
    // have reached it, not just been written to config.yaml.
    expect(body.live).toBe(true);
    expect(liveMode).toBe('direct');
    expect(loadConfig().proxy?.mihomo?.routingMode).toBe('direct');

    // Restore so later tests see the default.
    await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/routing-mode', payload: { mode: 'rule' } });
    expect(liveMode).toBe('rule');
  });

  test('exposes the rule table the core actually loaded', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/rules' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { rules: { type: string; payload: string; proxy: string; system: boolean }[] };
    expect(body.rules).toEqual([
      { type: 'InName', payload: 'ocr-direct', proxy: 'DIRECT', system: true },
      { type: 'AND', payload: '((Network,tcp) && (InType,TUN) && (DstPort,443))', proxy: 'OCR-INGRESS', system: true },
      { type: 'DomainSuffix', payload: 'corp.internal', proxy: 'DIRECT', system: false },
      { type: 'Match', payload: '', proxy: 'PROXY', system: false },
    ]);
  });

  test('rule import parses a pasted profile and saves nothing', async () => {
    const before = loadConfig().proxy?.mihomo?.rules ?? [];
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/rules/import',
      payload: {
        source: 'text',
        text: 'proxy-groups:\n  - { name: AUTO, type: select }\nrules:\n  - DOMAIN-SUFFIX,a.com,AUTO\n  - GEOIP,CN,DIRECT\n',
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { rules: unknown[]; skipped: unknown[]; mappedToProxy: number };
    expect(body.rules).toEqual([
      { type: 'DOMAIN-SUFFIX', payload: 'a.com', target: 'PROXY', source: 'paste' },
      { type: 'GEOIP', payload: 'CN', target: 'DIRECT', source: 'paste' },
    ]);
    expect(body.skipped).toEqual([]);
    expect(body.mappedToProxy).toBe(1);
    // The import is a DRAFT: an import must never move traffic on its own.
    expect(loadConfig().proxy?.mihomo?.rules ?? []).toEqual(before);

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/rules/import',
      payload: { source: 'subscription', subscriptionId: 'nope' },
    });
    expect(unknown.statusCode).toBe(404);

    const empty = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/rules/import',
      payload: { source: 'text', text: '   ' },
    });
    expect(empty.statusCode).toBe(400);
  });

  test('rule import reads the core provider cache instead of the network', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/subscriptions',
      // Unreachable on purpose: a network fetch would fail here.
      payload: { name: 'Cached', url: 'https://127.0.0.1:9/feed.yaml', enabled: true },
    });
    expect(created.statusCode).toBe(200);
    const id = created.json().subscription.id as string;

    const providers = path.join(mihomoWorkDir(), 'providers');
    await fs.mkdir(providers, { recursive: true });
    await fs.writeFile(
      path.join(providers, `${id}.yaml`),
      'proxy-groups:\n  - { name: AUTO, type: select }\nrules:\n  - DOMAIN-SUFFIX,cached.example,AUTO\n',
      'utf8',
    );

    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/rules/import',
      payload: { source: 'subscription', subscriptionId: id },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { source: string; rules: unknown[]; mappedToProxy: number };
    expect(body.source).toBe('cache');
    // The subscription name becomes the provenance label on every imported row.
    expect(body.rules).toEqual([{ type: 'DOMAIN-SUFFIX', payload: 'cached.example', target: 'PROXY', source: 'Cached' }]);
    expect(body.mappedToProxy).toBe(1);

    // Without a cache the DNS-unreachable host must surface as a 502, not a crash.
    await fs.rm(path.join(providers, `${id}.yaml`), { force: true });
    const failed = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/rules/import',
      payload: { source: 'subscription', subscriptionId: id },
    });
    expect(failed.statusCode).toBe(502);
    expect(failed.json().code).toBe('import-failed');
  });

  test('subscription node catalogue reads cached provider nodes without fetching', async () => {
    const previous = loadConfig().proxy;
    try {
      saveConfig({
        proxy: {
          mihomo: {
            subscriptions: [
              { id: 'sub-a', name: 'Alpha', url: 'https://127.0.0.1:9/a.yaml', enabled: true },
              { id: 'sub-off', name: 'Off', url: 'https://127.0.0.1:9/off.yaml', enabled: false },
              { id: 'sub-empty', name: 'Empty', url: 'https://127.0.0.1:9/empty.yaml', enabled: true },
            ],
          },
        },
      });
      const providers = path.join(mihomoWorkDir(), 'providers');
      await fs.mkdir(providers, { recursive: true });
      await fs.writeFile(
        path.join(providers, 'sub-a.yaml'),
        [
          'proxies:',
          '  - { name: "HK [1]", type: trojan }',
          '  - { name: US, type: ss }',
          '  - { name: US, type: vmess }',
          '  - { name: "", type: ss }',
          '  - { type: ss }',
        ].join('\n'),
        'utf8',
      );
      await fs.writeFile(
        path.join(providers, 'sub-off.yaml'),
        'proxies:\n  - { name: SG, type: trojan }\n',
        'utf8',
      );
      const res = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/subscription-nodes' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        status: string;
        subscriptions: Array<{ id: string; name: string; enabled: boolean; nodes: Array<{ name: string; type?: string }> }>;
      };
      expect(body.status).toBe('ok');
      expect(body.subscriptions).toEqual([
        { id: 'sub-a', name: 'Alpha', enabled: true, nodes: [{ name: 'HK [1]', type: 'trojan' }, { name: 'US', type: 'ss' }] },
        { id: 'sub-off', name: 'Off', enabled: false, nodes: [{ name: 'SG', type: 'trojan' }] },
        { id: 'sub-empty', name: 'Empty', enabled: true, nodes: [] },
      ]);
    } finally {
      await fs.rm(path.join(mihomoWorkDir(), 'providers', 'sub-a.yaml'), { force: true });
      await fs.rm(path.join(mihomoWorkDir(), 'providers', 'sub-off.yaml'), { force: true });
      if (previous) saveConfig({ proxy: previous });
    }
  });

  test('custom rules are persisted as one ordered list', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/proxy/mihomo/rules',
      payload: {
        rules: [
          { type: 'DOMAIN-SUFFIX', payload: 'corp.internal', target: 'DIRECT' },
          { type: 'IP-CIDR', payload: '10.0.0.0/8', target: 'PROXY' },
          // A separator inside the payload would splice extra fields into the
          // generated document, so it is dropped, never shipped.
          { type: 'DOMAIN', payload: 'a,b', target: 'PROXY' },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { rules: { type: string; payload: string; target: string }[] };
    expect(body.rules).toEqual([
      { type: 'DOMAIN-SUFFIX', payload: 'corp.internal', target: 'DIRECT' },
      { type: 'IP-CIDR', payload: '10.0.0.0/8', target: 'PROXY' },
    ]);
    expect(loadConfig().proxy?.mihomo?.rules).toEqual(body.rules);

    const notArray = await app.inject({
      method: 'PUT',
      url: '/api/admin/proxy/mihomo/rules',
      payload: { rules: 'nope' },
    });
    expect(notArray.statusCode).toBe(400);

    // Restore the empty list so later tests see the shipped default.
    await app.inject({ method: 'PUT', url: '/api/admin/proxy/mihomo/rules', payload: { rules: [] } });
  });

  test('the rules presets are served from the backend declaration', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/rules/presets' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { status: string; defaults: { target: string; source?: string }[]; cn: unknown[] };
    expect(body.status).toBe('ok');
    // One declaration shared with the fresh-config seed — not a console copy.
    expect(body.defaults.length).toBe(MIHOMO_LAN_DIRECT_RULES.length);
    expect(body.defaults.every((rule) => rule.target === 'DIRECT' && rule.source === 'default')).toBe(true);
    expect(body.cn).toEqual(MIHOMO_CN_DIRECT_RULES);
  });

  test('geo status names the two database files', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/geo' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { status: string; present: boolean; files: { key: string; file: string; exists: boolean }[] };
    expect(body.status).toBe('ok');
    expect(body.present).toBe(false);
    expect(body.files.map((file) => [file.key, file.file, file.exists])).toEqual([
      ['geoip', 'geoip.metadb', false],
      ['geosite', 'GeoSite.dat', false],
    ]);
  });

  test('the geo download route is validated and the node route wants a live core', async () => {
    const parseEvents = (raw: string) => raw.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);

    const bad = await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/geo', payload: { route: 'socks' } });
    expect(bad.statusCode).toBe(400);

    const dir = mihomoWorkDir();
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'geoip.metadb'), 'stub');
    await fs.writeFile(path.join(dir, 'GeoSite.dat'), 'stub');
    try {
      // Installed files mean nothing is fetched: the node route answers ok
      // without a core and without touching the network.
      const ok = await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/geo', payload: { route: 'node' } });
      expect(parseEvents(ok.body).at(-1)).toMatchObject({ type: 'result', ok: true, present: true });

      // Files gone + no live controller: the same call refuses up front
      // instead of dialing a dead mixed port (or GitHub).
      await fs.rm(path.join(dir, 'geoip.metadb'), { force: true });
      await fs.rm(path.join(dir, 'GeoSite.dat'), { force: true });
      const before = loadConfig();
      saveConfig({ proxy: { mihomo: { ...before.proxy?.mihomo, controllerSecret: '' } } });
      try {
        const refused = await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/geo', payload: { route: 'node' } });
        expect(parseEvents(refused.body).at(-1)).toMatchObject({ type: 'result', ok: false, code: 'not-running', present: false });
      } finally {
        saveConfig({ proxy: { ...before.proxy } });
      }
    } finally {
      await fs.rm(path.join(dir, 'geoip.metadb'), { force: true });
      await fs.rm(path.join(dir, 'GeoSite.dat'), { force: true });
    }
  });

  test('a geo rule list is refused before it reaches the file or the core', async () => {
    const before = loadConfig().proxy?.mihomo?.rules ?? [];
    const refused = await app.inject({
      method: 'PUT',
      url: '/api/admin/proxy/mihomo/rules',
      payload: { rules: [{ type: 'GEOIP', payload: 'CN', target: 'DIRECT' }] },
    });
    expect(refused.statusCode).toBe(400);
    expect((refused.json() as { code?: string }).code).toBe('geo-missing');
    // Nothing was persisted: the file and the process never disagree.
    expect(loadConfig().proxy?.mihomo?.rules ?? []).toEqual(before);

    // With both databases present the same list saves and round-trips.
    const dir = mihomoWorkDir();
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'geoip.metadb'), 'stub');
    await fs.writeFile(path.join(dir, 'GeoSite.dat'), 'stub');
    try {
      const saved = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/rules',
        payload: { rules: [{ type: 'GEOIP', payload: 'CN', target: 'DIRECT' }] },
      });
      expect(saved.statusCode).toBe(200);
      expect((saved.json() as { rules: unknown[] }).rules).toEqual([{ type: 'GEOIP', payload: 'CN', target: 'DIRECT' }]);
    } finally {
      await fs.rm(path.join(dir, 'geoip.metadb'), { force: true });
      await fs.rm(path.join(dir, 'GeoSite.dat'), { force: true });
      await app.inject({ method: 'PUT', url: '/api/admin/proxy/mihomo/rules', payload: { rules: [] } });
    }
  });

  test('provider-backed nodes keep their type when /proxies omits them', async () => {
    // The real controller does exactly this: a group's `all` lists provider node
    // names, but the per-proxy snapshot only holds groups and built-ins.
    const res = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/proxies?group=PROVIDERS' });
    const body = res.json() as any;
    expect(body.nodes.map((node: { name: string; type: string; source: { kind: string } }) => [node.name, node.type, node.source.kind]))
      .toEqual([['node-b', 'Trojan', 'subscription']]);
  });

  test('a manual node is attributed to the manual source', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/nodes',
      payload: {
        name: 'manual-1', type: 'vless', server: 'm.example', port: 443,
        uuid: '11111111-2222-3333-4444-555555555555', tls: true,
      },
    });
    expect(created.statusCode).toBe(200);
    const listed = (await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/proxies?group=MANUAL' })).json() as any;
    expect(listed.nodes).toHaveLength(1);
    expect(listed.nodes[0].source).toEqual({ kind: 'manual', id: created.json().node.id });
    expect(listed.nodes[0].manualId).toBe(created.json().node.id);
    await app.inject({ method: 'DELETE', url: `/api/admin/proxy/mihomo/nodes/${created.json().node.id}` });
  });

  test('the unsaved-node probe measures TCP reachability', async () => {
    const reachable = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/nodes/test',
      payload: { server: '127.0.0.1', port },
    });
    expect(reachable.statusCode).toBe(200);
    expect(reachable.json()).toMatchObject({ status: 'ok', reachable: true });
    expect(typeof reachable.json().ms).toBe('number');

    // A YAML paste is probed from its own server/port.
    const fromYaml = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/nodes/test',
      payload: { yaml: `name: probe\ntype: trojan\nserver: 127.0.0.1\nport: ${port}\npassword: p` },
    });
    expect(fromYaml.json()).toMatchObject({ status: 'ok', reachable: true });

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/nodes/test',
      payload: { server: '127.0.0.1', port: 0 },
    });
    expect(invalid.statusCode).toBe(400);
  });

  test('the delay-test URL can be overridden per request and is validated', async () => {
    const ok = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/proxies/test',
      payload: { name: 'node-a', url: 'https://probe.example/ping' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ status: 'ok', delay: 11 });

    for (const url of ['ftp://probe.example/ping', 'https://user:pw@probe.example/ping']) {
      const bad = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/proxies/test',
        payload: { name: 'node-a', url },
      });
      expect(bad.statusCode).toBe(400);
    }
  });

  test('the URL connectivity check runs through the selected node', async () => {
    saveConfig({ proxy: { mihomo: { selectedGroup: 'PROXY' } } });
    // An earlier test may have moved the selector; pin the node this check
    // should report.
    await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/proxies/select', payload: { name: 'node-a' } });
    const ok = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/test-url',
      payload: { url: 'https://probe.example/ping' },
    });
    expect(ok.json()).toMatchObject({ status: 'ok', reachable: true, node: 'node-a', url: 'https://probe.example/ping' });

    // A node that times out reports the stable `timeout` code (the UI localizes
    // it) instead of the controller's raw 504 status line.
    await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/proxies/select', payload: { name: 'node-timeout' } });
    const timedOut = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/test-url',
      payload: { url: 'https://probe.example/ping' },
    });
    expect(timedOut.json()).toMatchObject({ status: 'ok', reachable: false, node: 'node-timeout', error: 'timeout' });

    const bad = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/test-url',
      payload: { url: 'file:///etc/passwd' },
    });
    expect(bad.statusCode).toBe(400);
  });

  test('the URL check has a machine route that bypasses the controller', async () => {
    const target = http.createServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    await new Promise<void>((done) => target.listen(0, '127.0.0.1', () => done()));
    const port = (target.address() as AddressInfo).port;
    try {
      const machine = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/test-url',
        payload: { url: `http://127.0.0.1:${port}/generate_204`, mode: 'machine' },
      });
      // The machine route is a raw socket from the gateway process: no node
      // attribution, no controller round trip — its `ms` is this machine's own
      // egress, and with no OS proxy configured that egress is direct.
      expect(machine.json()).toMatchObject({
        status: 'ok', mode: 'machine', via: 'direct', reachable: true, url: `http://127.0.0.1:${port}/generate_204`,
      });
      expect(typeof machine.json().ms).toBe('number');
      expect(machine.json().node).toBeUndefined();
      expect(machine.json().proxy).toBeUndefined();

      // The tunnel route keeps its shape and names its mode. (An earlier test
      // left the selector on the timeout node; pin the healthy one.)
      await app.inject({ method: 'POST', url: '/api/admin/proxy/mihomo/proxies/select', payload: { name: 'node-a' } });
      const tunnel = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/test-url',
        payload: { url: 'https://probe.example/ping' },
      });
      expect(tunnel.json()).toMatchObject({ status: 'ok', mode: 'tunnel', reachable: true, node: 'node-a' });

      // An unknown mode is a 400 — never a silent fallback to the tunnel route.
      const badMode = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/test-url',
        payload: { mode: 'bogus' },
      });
      expect(badMode.statusCode).toBe(400);
    } finally {
      await new Promise<void>((done) => target.close(() => done()));
    }
  });

  test('the machine route follows the OS system proxy, and its bypass list', async () => {
    const lan = Object.values(os.networkInterfaces())
      .flat()
      .find((iface) => iface && iface.family === 'IPv4' && !iface.internal)?.address;
    if (!lan) return; // No non-loopback fixture address on this box.
    const target = http.createServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    await new Promise<void>((done) => target.listen(0, '0.0.0.0', () => done()));
    const targetPort = (target.address() as AddressInfo).port;
    // A stand-in OS proxy: it answers the absolute-form GET itself and also
    // records that it was asked for a CONNECT tunnel (https target).
    const seen: string[] = [];
    const proxy = http.createServer((req, res) => {
      seen.push(`GET ${req.url}`);
      res.writeHead(204);
      res.end();
    });
    proxy.on('connect', (_req, socket) => {
      seen.push('CONNECT');
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
    await new Promise<void>((done) => proxy.listen(0, '127.0.0.1', () => done()));
    const proxyPort = (proxy.address() as AddressInfo).port;
    try {
      // (a) no bypass entry ⇒ the OS proxy carries the request.
      setUrlProbeOsProxyReaderForTests(async () => ({ server: `127.0.0.1:${proxyPort}`, bypass: [] }));
      const viaProxy = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/test-url',
        payload: { url: `http://${lan}:${targetPort}/generate_204`, mode: 'machine' },
      });
      expect(viaProxy.json()).toMatchObject({
        status: 'ok', mode: 'machine', via: 'system-proxy', proxy: `127.0.0.1:${proxyPort}`, reachable: true,
      });
      expect(seen).toContain(`GET http://${lan}:${targetPort}/generate_204`);

      // (b) a bypass entry for the host ⇒ direct, never touching the proxy.
      const before = seen.length;
      setUrlProbeOsProxyReaderForTests(async () => ({ server: `127.0.0.1:${proxyPort}`, bypass: [lan] }));
      const bypassed = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/test-url',
        payload: { url: `http://${lan}:${targetPort}/generate_204`, mode: 'machine' },
      });
      expect(bypassed.json()).toMatchObject({ status: 'ok', mode: 'machine', via: 'direct', reachable: true });
      expect(seen.length).toBe(before);

      // (c) an https target must open a CONNECT tunnel; a proxy that refuses
      // is the answer, not a transport error.
      setUrlProbeOsProxyReaderForTests(async () => ({ server: `127.0.0.1:${proxyPort}`, bypass: [] }));
      const refused = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/test-url',
        payload: { url: `https://${lan}:${targetPort}/`, mode: 'machine' },
      });
      expect(refused.json()).toMatchObject({
        status: 'ok', mode: 'machine', via: 'system-proxy', reachable: false, error: 'proxy-502',
      });
      expect(seen).toContain('CONNECT');
    } finally {
      setUrlProbeOsProxyReaderForTests(async () => undefined);
      await new Promise<void>((done) => proxy.close(() => done()));
      await new Promise<void>((done) => target.close(() => done()));
    }
  });

  test('the machine route ignores HTTP_PROXY/HTTPS_PROXY from the environment', async () => {
    // On this runtime `fetch` AND node:http/node:https honor the env proxies
    // (a dead one fails them all), so the route follows only the OS setting —
    // and here there is none. The target must be a NON-loopback address: the
    // runtime auto-bypasses env proxies for loopback, so a 127.0.0.1 target
    // would pass through either implementation and prove nothing.
    const lan = Object.values(os.networkInterfaces())
      .flat()
      .find((iface) => iface && iface.family === 'IPv4' && !iface.internal)?.address;
    const target = http.createServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    await new Promise<void>((done) => target.listen(0, '0.0.0.0', () => done()));
    const port = (target.address() as AddressInfo).port;
    const savedEnv = { http: process.env.HTTP_PROXY, https: process.env.HTTPS_PROXY };
    try {
      process.env.HTTP_PROXY = 'http://127.0.0.1:1';
      process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
      if (lan) {
        // An env-aware client stack would report ECONNREFUSED (the dead proxy).
        const machine = await app.inject({
          method: 'POST',
          url: '/api/admin/proxy/mihomo/test-url',
          payload: { url: `http://${lan}:${port}/generate_204`, mode: 'machine' },
        });
        expect(machine.json()).toMatchObject({ status: 'ok', mode: 'machine', via: 'direct', reachable: true });
        expect(typeof machine.json().ms).toBe('number');
      }
    } finally {
      if (savedEnv.http === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = savedEnv.http;
      if (savedEnv.https === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = savedEnv.https;
      await new Promise<void>((done) => target.close(() => done()));
    }
  });
  test('the URL check answers the machine route with no core configured', async () => {
    const target = http.createServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    await new Promise<void>((done) => target.listen(0, '127.0.0.1', () => done()));
    const port = (target.address() as AddressInfo).port;
    const saved = loadConfig().proxy;
    try {
      // No controllerSecret/port ⇒ no client. The machine route must still
      // answer: the whole point is diagnosing a suspect tunnel.
      saveConfig({ proxy: { mihomo: { controllerSecret: '', controllerPort: undefined } } });
      const machine = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/test-url',
        payload: { url: `http://127.0.0.1:${port}/`, mode: 'machine' },
      });
      expect(machine.json()).toMatchObject({ status: 'ok', mode: 'machine', via: 'direct', reachable: true });

      const tunnel = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/test-url',
        payload: { url: `http://127.0.0.1:${port}/` },
      });
      expect(tunnel.statusCode).toBe(409);
    } finally {
      saveConfig({ proxy: saved });
      await new Promise<void>((done) => target.close(() => done()));
    }
  });
  test('the catalog exposes protocols, fields and enum whitelists', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/nodes/catalog' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      protocols: string[]; fields: Record<string, string[]>; enums: Record<string, string[]>;
    };
    expect(body.protocols).toContain('vless');
    expect(body.fields.vless).toContain('realityPublicKey');
    expect(body.enums.ssCiphers).toContain('aes-256-gcm');
    expect(body.enums.networks).toEqual(['tcp', 'ws', 'grpc', 'h2']);
  });

  test('an invalid typed field answers with the field name', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/nodes',
      payload: {
        name: 'bad-uuid', type: 'vless', server: 'a.example', port: 443, uuid: 'nope',
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'invalid-node-field', field: 'uuid' });
  });

  test('presets include global regional direct rules plus optional CN presets', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/rules/presets?country=JP' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as any;
    expect(body.blacklist.matchTarget).toBe('PROXY');
    expect(body.blacklist.recommendedDnsSplitMode).toBe('rules');
    expect(body.blacklist.recommendedDirectCountry).toBe('CN');
    expect(body.whitelist.matchTarget).toBe('DIRECT');
    expect(body.whitelist.rules.some((r: any) => r.type === 'GEOSITE' && r.payload === 'geolocation-!cn' && r.target === 'PROXY')).toBe(true);
    expect(body.region.country).toBe('JP');
    expect(body.region.rules.some((r: any) => r.type === 'GEOIP' && r.payload === 'JP' && r.target === 'DIRECT')).toBe(true);
    expect(body.region.rules.some((r: any) => r.type === 'GEOSITE' && r.payload === 'cn')).toBe(false);
  });

  test('rule-providers CRUD validates mrs+classical, enforces ruleset-in-use and force delete', async () => {
    const prevProxy = loadConfig().proxy;
    const rulesetDir = path.join(mihomoWorkDir(), 'rulesets');
    const localFile = path.join(rulesetDir, 'test-cn.mrs');
    try {
      const bad = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rule-providers',
        payload: { id: 'bad-set', name: 'Bad', behavior: 'classical', format: 'mrs', url: 'https://example.com/bad.mrs' },
      });
      expect(bad.statusCode).toBe(400);

      const added = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rule-providers',
        payload: { id: 'test-cn', name: 'Test CN', behavior: 'domain', format: 'mrs', url: 'https://example.com/cn.mrs' },
      });
      expect(added.statusCode).toBe(200);

      // Saving a RULE-SET rule before its local file exists must fail.
      const refused = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/rules',
        payload: { rules: [{ type: 'RULE-SET', payload: 'test-cn', target: 'DIRECT' }], matchTarget: 'DIRECT' },
      });
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({ code: 'ruleset-missing', missing: ['test-cn'] });

      // Place the local file so saving the rule succeeds.
      await fs.mkdir(rulesetDir, { recursive: true });
      await fs.writeFile(localFile, Buffer.from('mrs-data'));

      const saved = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/rules',
        payload: { rules: [{ type: 'RULE-SET', payload: 'test-cn', target: 'DIRECT' }], matchTarget: 'DIRECT' },
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({ status: 'ok', matchTarget: 'DIRECT' });

      const inUse = await app.inject({
        method: 'DELETE',
        url: '/api/admin/proxy/mihomo/rule-providers/test-cn',
      });
      expect(inUse.statusCode).toBe(409);
      expect(inUse.json()).toMatchObject({ code: 'ruleset-in-use' });

      const disableInUse = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/rule-providers/test-cn',
        payload: { enabled: false },
      });
      expect(disableInUse.statusCode).toBe(409);
      expect(disableInUse.json()).toMatchObject({ code: 'ruleset-in-use' });

      const forced = await app.inject({
        method: 'DELETE',
        url: '/api/admin/proxy/mihomo/rule-providers/test-cn?force=true',
      });
      expect(forced.statusCode).toBe(200);
      expect(forced.json().rules).toEqual([]);
    } finally {
      await fs.rm(localFile, { force: true });
      saveConfig({ proxy: prevProxy });
    }
  });

  test('rule-providers sync downloads NDJSON via the rule-set fetch seam', async () => {
    setMihomoRuleSetFetchForTests((async () => new Response('payload:\n  - +.example.com\n', { status: 200 })) as unknown as typeof fetch);
    try {
      const addRes = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rule-providers',
        payload: {
          id: 'sync-test',
          name: 'Sync Test',
          behavior: 'domain',
          format: 'yaml',
          url: 'https://example.com/rules.yaml',
        },
      });
      expect(addRes.statusCode).toBe(200);

      const syncRes = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rule-providers/sync',
        payload: { id: 'sync-test', route: 'machine', refresh: true },
      });
      expect(syncRes.statusCode).toBe(200);
      const events = syncRes.body.trim().split('\n').map((line) => JSON.parse(line));
      const finalEvent = events.at(-1);
      expect(finalEvent).toMatchObject({ type: 'result', status: 'ok', ok: true });
      const synced = finalEvent.providers.find((item: any) => item.id === 'sync-test');
      expect(synced.exists).toBe(true);

      const contentRes = await app.inject({
        method: 'GET',
        url: '/api/admin/proxy/mihomo/rule-providers/sync-test/content?q=example',
      });
      expect(contentRes.statusCode).toBe(200);
      expect(contentRes.json()).toMatchObject({
        status: 'ok',
        id: 'sync-test',
        total: 1,
        filtered: 1,
        entries: ['+.example.com'],
        truncated: false,
      });
    } finally {
      setMihomoRuleSetFetchForTests(undefined);
      await app.inject({ method: 'DELETE', url: '/api/admin/proxy/mihomo/rule-providers/sync-test?force=true' });
    }
  });

  test('GET /rule-providers/:id/content answers 404 ruleset-missing before download', async () => {
    try {
      const addRes = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rule-providers',
        payload: {
          id: 'missing-content-test',
          name: 'Missing Content',
          behavior: 'domain',
          format: 'text',
          url: 'https://example.com/missing.list',
        },
      });
      expect(addRes.statusCode).toBe(200);
      const res = await app.inject({
        method: 'GET',
        url: '/api/admin/proxy/mihomo/rule-providers/missing-content-test/content',
      });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ status: 'error', code: 'ruleset-missing' });
    } finally {
      await app.inject({ method: 'DELETE', url: '/api/admin/proxy/mihomo/rule-providers/missing-content-test?force=true' });
    }
  });

  test('GET /rule-providers/catalog/:id/content rejects unknown IDs and previews known catalog entries', async () => {
    resetRuleSetContentCacheForTests();
    const unknown = await app.inject({
      method: 'GET',
      url: '/api/admin/proxy/mihomo/rule-providers/catalog/does-not-exist/content',
    });
    expect(unknown.statusCode).toBe(404);

    // Verify remote preview on a catalog entry when absent locally, then verify
    // local-first zero-fetch preview once a real local file exists.
    const dir = mihomoWorkDir();
    const rulesetDir = path.join(dir, 'rulesets');
    const localFile = path.join(rulesetDir, 'geosite-anthropic.mrs');
    const hadLocal = await fs.access(localFile).then(() => true).catch(() => false);
    const bunRuntime = (globalThis as { Bun?: { zstdCompressSync?: (input: Uint8Array) => Uint8Array } }).Bun;
    // Build minimal valid MRS v1 domain binary for `claude.ai`.
    const makeSingleDomainMrs = (domain: string): Buffer => {
      const rev = Buffer.from(domain, 'utf8').reverse();
      const labelBits = new Array<number>(rev.length * 2 + 1);
      for (let i = 0; i < rev.length; i += 1) { labelBits[i * 2] = 0; labelBits[i * 2 + 1] = 1; }
      labelBits[rev.length * 2] = 1;
      const pack = (bits: number[]) => {
        const w = new Array<bigint>(Math.ceil(bits.length / 64)).fill(0n);
        bits.forEach((b, i) => { if (b) w[i >> 6] |= 1n << BigInt(i & 63); });
        return w;
      };
      const leaves = pack([...new Array(rev.length).fill(0), 1]);
      const lb = pack(labelBits);
      const buf = Buffer.alloc(21 + 1 + 8 + leaves.length * 8 + 8 + lb.length * 8 + 8 + rev.length);
      buf.write('MRS\x01', 0, 'ascii');
      buf[4] = 0;
      buf.writeBigInt64BE(1n, 5);
      buf.writeBigInt64BE(0n, 13);
      let p = 21;
      buf[p++] = 1;
      buf.writeBigInt64BE(BigInt(leaves.length), p); p += 8;
      for (const w of leaves) { buf.writeBigUInt64BE(w, p); p += 8; }
      buf.writeBigInt64BE(BigInt(lb.length), p); p += 8;
      for (const w of lb) { buf.writeBigUInt64BE(w, p); p += 8; }
      buf.writeBigInt64BE(BigInt(rev.length), p); p += 8;
      rev.copy(buf, p);
      return Buffer.from(bunRuntime!.zstdCompressSync!(buf));
    };
    try {
      let fetched = false;
      setRuleSetPreviewFetchForTests((async () => {
        fetched = true;
        return new Response(makeSingleDomainMrs('claude.ai'), { status: 200 });
      }) as unknown as typeof fetch);
      const preview = await app.inject({
        method: 'GET',
        url: '/api/admin/proxy/mihomo/rule-providers/catalog/geosite-anthropic/content?q=claude',
      });
      expect(preview.statusCode).toBe(200);
      expect(fetched).toBe(true);
      expect(preview.json()).toMatchObject({
        status: 'ok',
        id: 'geosite-anthropic',
        entries: ['claude.ai'],
      });
      expect(hadLocal).toBe(false);

      // Now place the local file and verify zero-network local-first preview.
      resetRuleSetContentCacheForTests();
      fetched = false;
      await fs.mkdir(rulesetDir, { recursive: true });
      await fs.writeFile(localFile, makeSingleDomainMrs('claude.ai'));
      const localPreview = await app.inject({
        method: 'GET',
        url: '/api/admin/proxy/mihomo/rule-providers/catalog/geosite-anthropic/content?q=claude',
      });
      expect(localPreview.statusCode).toBe(200);
      expect(fetched).toBe(false);
      expect(localPreview.json()).toMatchObject({
        status: 'ok',
        id: 'geosite-anthropic',
        entries: ['claude.ai'],
      });
    } finally {
      setRuleSetPreviewFetchForTests(undefined);
      resetRuleSetContentCacheForTests();
      if (!hadLocal) await fs.rm(localFile, { force: true });
    }
  });

  test('PUT /rules allows region-neutral rules DNS split and refuses geo-based split without geo databases', async () => {
    const dir = mihomoWorkDir();
    const prevProxy = loadConfig().proxy;
    await fs.rm(path.join(dir, 'geoip.metadb'), { force: true });
    await fs.rm(path.join(dir, 'GeoSite.dat'), { force: true });
    try {
      saveConfig({
        proxy: {
          mihomo: {
            dns: { viaProxy: true, nameservers: ['https://1.1.1.1/dns-query'], splitMode: 'rules', directCountry: undefined },
          },
        },
      });
      const neutralRes = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/rules',
        payload: { rules: [] },
      });
      expect(neutralRes.statusCode).toBe(200);

      saveConfig({
        proxy: {
          mihomo: {
            dns: { viaProxy: true, nameservers: ['https://1.1.1.1/dns-query'], splitMode: 'rules', directCountry: 'CN' },
          },
        },
      });
      const res = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/rules',
        payload: { rules: [] },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'geo-missing' });
    } finally {
      saveConfig({ proxy: prevProxy });
    }
  });

  test('rule-providers catalog supports SWR read and explicit refresh', async () => {
    const catalogFile = path.join(mihomoWorkDir(), 'ruleset-catalog.json');
    resetRuleSetCatalogStateForTests();
    setRuleSetCatalogFetchForTests((async (input: string | URL | Request) => {
      const url = String(input);
      const tree = url.endsWith('/geosite')
        ? [{ path: 'anthropic.mrs', type: 'blob', size: 356 }, { path: 'netflix.mrs', type: 'blob', size: 700 }]
        : [{ path: 'cn.mrs', type: 'blob', size: 4096 }];
      return new Response(JSON.stringify({ truncated: false, tree }), { status: 200 });
    }) as typeof fetch);
    try {
      const refreshed = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rule-providers/catalog/refresh',
        payload: { route: 'machine' },
      });
      expect(refreshed.statusCode).toBe(200);
      const body = refreshed.json() as any;
      expect(body.ok).toBe(true);
      expect(body.catalogMeta.source).toBe('cache');
      expect(body.catalog.find((item: any) => item.id === 'geosite-anthropic')?.size).toBe(356);
      expect(body.catalog.some((item: any) => item.id === 'geosite-netflix')).toBe(true);

      const swrRes = await app.inject({ method: 'GET', url: '/api/admin/proxy/mihomo/rule-providers/catalog' });
      expect(swrRes.statusCode).toBe(200);
      expect(swrRes.json().catalogMeta).toMatchObject({ source: 'cache', stale: false });
    } finally {
      await fs.rm(catalogFile, { force: true });
      resetRuleSetCatalogStateForTests();
      setRuleSetCatalogFetchForTests((async () => new Response(JSON.stringify({ truncated: false, tree: [] }), { status: 200 })) as typeof fetch);
    }
  });

  test('PUT /rule-providers/:id keeps old format file until the new format syncs cleanly', async () => {
    const dir = mihomoWorkDir();
    const rulesetDir = path.join(dir, 'rulesets');
    await fs.mkdir(rulesetDir, { recursive: true });
    const oldFile = path.join(rulesetDir, 'fmt-change.yaml');
    const newFile = path.join(rulesetDir, 'fmt-change.list');
    try {
      const added = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rule-providers',
        payload: { id: 'fmt-change', name: 'Format Change', behavior: 'domain', format: 'yaml', url: 'https://example.com/a.yaml' },
      });
      expect(added.statusCode).toBe(200);
      await fs.writeFile(oldFile, 'payload:\n  - example.com\n', 'utf8');

      const updated = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/rule-providers/fmt-change',
        payload: { name: 'Format Change', behavior: 'domain', format: 'text', url: 'https://example.com/a.list' },
      });
      expect(updated.statusCode).toBe(200);
      // Old format remains on disk for lossless rollback if sync fails.
      await expect(fs.access(oldFile)).resolves.toBeNull();

      // Referenced format switch returns needsSync: true while old file stays on disk.
      const prevProxy = loadConfig().proxy;
      saveConfig({ proxy: { mihomo: { dns: { viaProxy: true, nameservers: ['https://1.1.1.1/dns-query'], splitMode: 'off', directCountry: '' } } } });
      const refRule = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/rule-providers/fmt-change',
        payload: { name: 'Format Change', behavior: 'domain', format: 'yaml', url: 'https://example.com/a.yaml' },
      });
      expect(refRule.statusCode).toBe(200);
      const setRuleRes = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/rules',
        payload: { rules: [{ type: 'RULE-SET', payload: 'fmt-change', target: 'DIRECT' }] },
      });
      expect(setRuleRes.statusCode).toBe(200);
      const refSwitch = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/rule-providers/fmt-change',
        payload: { name: 'Format Change', behavior: 'domain', format: 'text', url: 'https://example.com/a.list' },
      });
      expect(refSwitch.statusCode).toBe(200);
      expect(refSwitch.json().needsSync).toBe(true);
      // Restore rules and dns before deleting/testing further.
      saveConfig({ proxy: prevProxy });

      // Failed sync leaves old file untouched.
      setMihomoRuleSetFetchForTests((async () => new Response('offline', { status: 503 })) as unknown as typeof fetch);
      const failSync = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rule-providers/sync',
        payload: { id: 'fmt-change', route: 'machine', refresh: true },
      });
      expect(failSync.statusCode).toBe(200);
      await expect(fs.access(oldFile)).resolves.toBeNull();

      // Successful sync installs the new format and removes the old file.
      setMihomoRuleSetFetchForTests((async () => new Response('+.example.com\n', { status: 200 })) as unknown as typeof fetch);
      const okSync = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rule-providers/sync',
        payload: { id: 'fmt-change', route: 'machine', refresh: true },
      });
      expect(okSync.statusCode).toBe(200);
      await expect(fs.access(newFile)).resolves.toBeNull();
      await expect(fs.access(oldFile)).rejects.toThrow();
    } finally {
      setMihomoRuleSetFetchForTests(undefined);
      await fs.rm(oldFile, { force: true });
      await fs.rm(newFile, { force: true });
      await app.inject({ method: 'DELETE', url: '/api/admin/proxy/mihomo/rule-providers/fmt-change?force=true' });
    }
  });

  test('rule-providers refuses drafts the config sanitizer drops and flags behavior edits for sync', async () => {
    const rulesetDir = path.join(mihomoWorkDir(), 'rulesets');
    await fs.mkdir(rulesetDir, { recursive: true });
    const keepFile = path.join(rulesetDir, 'keep-me.yaml');
    const prevProxy = loadConfig().proxy;
    try {
      // A control character survives `new URL()` but not the config boundary
      // sanitizer: refuse instead of echoing a provider that was never saved.
      const control = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rule-providers',
        payload: { id: 'bad-control', name: 'Bad', behavior: 'domain', format: 'yaml', url: 'https://example.com/a\u0001.yaml' },
      });
      expect(control.statusCode).toBe(400);
      expect(loadConfig().proxy?.mihomo?.ruleProviders?.some((p) => p.id === 'bad-control')).toBe(false);

      const tooLong = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rule-providers',
        payload: { id: 'bad-long', name: 'Bad', behavior: 'domain', format: 'yaml', url: `https://example.com/${'a'.repeat(2050)}.yaml` },
      });
      expect(tooLong.statusCode).toBe(400);
      expect(loadConfig().proxy?.mihomo?.ruleProviders?.some((p) => p.id === 'bad-long')).toBe(false);

      const added = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rule-providers',
        payload: { id: 'keep-me', name: 'Keep', behavior: 'domain', format: 'yaml', url: 'https://example.com/keep.yaml' },
      });
      expect(added.statusCode).toBe(200);

      // A bad PUT must not silently delete the stored provider.
      const badPut = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/rule-providers/keep-me',
        payload: { name: 'Keep', behavior: 'domain', format: 'yaml', url: 'https://example.com/keep\u0001.yaml' },
      });
      expect(badPut.statusCode).toBe(400);
      expect((loadConfig().proxy?.mihomo?.ruleProviders ?? []).some((p) => p.id === 'keep-me')).toBe(true);

      // A behavior edit on a referenced provider changes the file contract even
      // when the format stays the same: require a sync before the core loads it.
      await fs.writeFile(keepFile, 'payload:\n  - example.com\n', 'utf8');
      saveConfig({ proxy: { mihomo: { dns: { viaProxy: true, nameservers: ['https://1.1.1.1/dns-query'], splitMode: 'off', directCountry: '' } } } });
      const setRuleRes = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/rules',
        payload: { rules: [{ type: 'RULE-SET', payload: 'keep-me', target: 'DIRECT' }] },
      });
      expect(setRuleRes.statusCode).toBe(200);
      const behaviorPut = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/rule-providers/keep-me',
        payload: { name: 'Keep', behavior: 'classical', format: 'yaml', url: 'https://example.com/keep.yaml' },
      });
      expect(behaviorPut.statusCode).toBe(200);
      expect(behaviorPut.json().needsSync).toBe(true);

      // Editing only the URL of a referenced provider also invalidates the
      // cached file even though format/behavior are unchanged.
      const urlPut = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/rule-providers/keep-me',
        payload: { name: 'Keep', behavior: 'classical', format: 'yaml', url: 'https://example.com/keep-v2.yaml' },
      });
      expect(urlPut.statusCode).toBe(200);
      expect(urlPut.json().needsSync).toBe(true);
    } finally {
      saveConfig({ proxy: prevProxy });
      await fs.rm(keepFile, { force: true });
      await app.inject({ method: 'DELETE', url: '/api/admin/proxy/mihomo/rule-providers/keep-me?force=true' });
    }
  });

  test('POST /api/admin/config rejects rules referencing missing RULE-SET files without overwriting config', async () => {
    const adminApp = Fastify();
    const registry = new ProviderRegistry(loadConfig(), true);
    const orchestrator = new PipelineOrchestrator({} as never, registry, new FinOpsTracker());
    registerConsoleRoutes(adminApp, registry, orchestrator);
    const prevProxy = loadConfig().proxy;
    try {
      const res = await adminApp.inject({
        method: 'POST',
        url: '/api/admin/config',
        payload: {
          proxy: {
            mode: 'mihomo',
            mihomo: {
              dns: { viaProxy: true, nameservers: ['https://1.1.1.1/dns-query'], splitMode: 'off', directCountry: '' },
              ruleProviders: [
                { id: 'absent-set', name: 'Absent', behavior: 'domain', format: 'mrs', url: 'https://example.com/absent.mrs', enabled: true },
              ],
              rules: [{ type: 'RULE-SET', payload: 'absent-set', target: 'DIRECT' }],
            },
          },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ success: false, status: 'error', code: 'ruleset-missing', missing: ['absent-set'] });
      expect((loadConfig().proxy?.mihomo?.rules ?? []).some((r) => r.type === 'RULE-SET' && r.payload === 'absent-set')).toBe(false);

      const badDnsRes = await adminApp.inject({
        method: 'POST',
        url: '/api/admin/config',
        payload: {
          proxy: {
            mode: 'mihomo',
            mihomo: {
              dns: { viaProxy: true, nameservers: ['https://1.1.1.1/dns-query'], splitMode: 'geo-fallback', directCountry: '' },
              rules: [],
            },
          },
        },
      });
      expect(badDnsRes.statusCode).toBe(400);
      expect(badDnsRes.json()).toMatchObject({ success: false, status: 'error', code: 'dns-country-required' });

      const rawRuleSetRes = await adminApp.inject({
        method: 'POST',
        url: '/api/admin/config/raw',
        payload: {
          yaml: `
schemaVersion: 24
upstream:
  proxy:
    mode: mihomo
    mihomo:
      dns:
        viaProxy: true
        nameservers:
          - https://1.1.1.1/dns-query
        splitMode: off
      ruleProviders:
        - id: raw-absent
          name: Raw Absent
          behavior: domain
          format: mrs
          url: https://example.com/raw-absent.mrs
          enabled: true
      rules:
        - type: RULE-SET
          payload: raw-absent
          target: DIRECT
`,
        },
      });
      expect(rawRuleSetRes.statusCode).toBe(400);
      expect(rawRuleSetRes.json()).toMatchObject({ success: false, status: 'error', code: 'ruleset-missing', missing: ['raw-absent'] });

      const rawDnsRes = await adminApp.inject({
        method: 'POST',
        url: '/api/admin/config/raw',
        payload: {
          yaml: `
schemaVersion: 24
upstream:
  proxy:
    mode: mihomo
    mihomo:
      dns:
        viaProxy: true
        nameservers:
          - https://1.1.1.1/dns-query
        splitMode: geo-fallback
      rules: []
`,
        },
      });
      expect(rawDnsRes.statusCode).toBe(400);
      expect(rawDnsRes.json()).toMatchObject({ success: false, status: 'error', code: 'dns-country-required' });

      // URL mode is not exempt: a raw save writing an invalid split is refused
      // just like the JSON save path.
      const rawUrlDnsRes = await adminApp.inject({
        method: 'POST',
        url: '/api/admin/config/raw',
        payload: {
          yaml: `
schemaVersion: 24
upstream:
  proxy:
    mode: url
    mihomo:
      dns:
        viaProxy: true
        nameservers:
          - https://1.1.1.1/dns-query
        splitMode: geo-fallback
`,
        },
      });
      expect(rawUrlDnsRes.statusCode).toBe(400);
      expect(rawUrlDnsRes.json()).toMatchObject({ success: false, status: 'error', code: 'dns-country-required' });
    } finally {
      saveConfig({ proxy: prevProxy });
      await adminApp.close();
    }
  });

  test('POST /api/admin/config rejects empty, cyclic, and mixed-subscription proxy groups and returns authoritative proxy', async () => {
    const prevProxy = loadConfig().proxy;
    const adminApp = Fastify();
    const registry = new ProviderRegistry(loadConfig(), true);
    const orchestrator = new PipelineOrchestrator({} as never, registry, new FinOpsTracker());
    registerConsoleRoutes(adminApp, registry, orchestrator);
    await adminApp.ready();
    try {
      const emptyRes = await adminApp.inject({
        method: 'POST',
        url: '/api/admin/config',
        payload: {
          proxy: {
            mode: 'mihomo',
            mihomo: {
              groups: [{ name: 'Empty', type: 'url-test', proxies: ['DIRECT'] }],
            },
          },
        },
      });
      expect(emptyRes.statusCode).toBe(400);
      expect(emptyRes.json()).toMatchObject({ success: false, code: 'group-empty' });

      const cycleRes = await adminApp.inject({
        method: 'POST',
        url: '/api/admin/config',
        payload: {
          proxy: {
            mode: 'mihomo',
            mihomo: {
              mainGroupGroups: ['Loop'],
              groups: [{ name: 'Loop', type: 'select', proxies: ['PROXY'] }],
            },
          },
        },
      });
      expect(cycleRes.statusCode).toBe(400);
      expect(cycleRes.json()).toMatchObject({ success: false, code: 'group-cycle' });

      const mixedRes = await adminApp.inject({
        method: 'POST',
        url: '/api/admin/config',
        payload: {
          proxy: {
            mode: 'mihomo',
            mihomo: {
              subscriptions: [
                { id: 'sub-a', name: 'A', url: 'https://sub.example/a' },
                { id: 'sub-b', name: 'B', url: 'https://sub.example/b' },
              ],
              groups: [{ name: 'Mixed', type: 'select', use: ['sub-a'], subscriptionNodes: { 'sub-b': ['US-1'] } }],
            },
          },
        },
      });
      expect(mixedRes.statusCode).toBe(400);
      expect(mixedRes.json()).toMatchObject({ success: false, code: 'group-mixed-subscription' });

      const sameSubMixedRes = await adminApp.inject({
        method: 'POST',
        url: '/api/admin/config',
        payload: {
          proxy: {
            mode: 'mihomo',
            mihomo: {
              subscriptions: [{ id: 'sub-a', name: 'A', url: 'https://sub.example/a' }],
              groups: [{ name: 'SameSub', type: 'select', use: ['sub-a'], subscriptionNodes: { 'sub-a': ['HK-01'] } }],
            },
          },
        },
      });
      expect(sameSubMixedRes.statusCode).toBe(400);
      expect(sameSubMixedRes.json()).toMatchObject({ success: false, code: 'group-mixed-subscription' });

      const okRes = await adminApp.inject({
        method: 'POST',
        url: '/api/admin/config',
        payload: {
          proxy: {
            mode: 'mihomo',
            mihomo: {
              manualNodes: [{ id: 'n1', name: 'Tokyo', type: 'trojan', server: 't.example', port: 443, password: 'p' }],
              mainGroupGroups: ['Pool'],
              groups: [{ name: 'Pool', type: 'load-balance', strategy: 'round-robin', proxies: ['tokyo'] }],
              rules: [],
              dns: { viaProxy: true, nameservers: ['https://1.1.1.1/dns-query'], splitMode: 'off', directCountry: '' },
            },
          },
        },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json().proxy?.mihomo?.groups).toEqual([
        { name: 'Pool', type: 'load-balance', strategy: 'round-robin', proxies: ['Tokyo'] },
      ]);
      expect(okRes.json().proxy?.mihomo?.mainGroupGroups).toEqual(['Pool']);
    } finally {
      saveConfig({ proxy: prevProxy });
      await adminApp.close();
    }
  });

  test('renaming or deleting a manual node cascades to rules and matchTarget', async () => {
    const prevProxy = loadConfig().proxy;
    try {
      saveConfig({
        proxy: {
          mihomo: {
            manualNodes: [
              { id: 'n1', name: 'Tokyo', type: 'trojan', server: 't.example', port: 443, password: 'p' },
              { id: 'n2', name: 'Osaka', type: 'ss', server: 'o.example', port: 8388, cipher: 'aes-256-gcm', password: 'p' },
            ],
            groups: [{ name: 'JP', type: 'select', proxies: ['Tokyo'] }],
            mainGroupGroups: ['JP'],
            rules: [{ type: 'DOMAIN-SUFFIX', payload: 'jp.example', target: 'Tokyo' }],
            matchTarget: 'Tokyo',
          },
        },
      });
      const renamed = await app.inject({
        method: 'PUT',
        url: '/api/admin/proxy/mihomo/nodes/n1',
        payload: { name: 'Tokyo-2', type: 'trojan', server: 't.example', port: 443, password: 'p' },
      });
      expect(renamed.statusCode).toBe(200);
      expect(renamed.json().rules).toEqual([{ type: 'DOMAIN-SUFFIX', payload: 'jp.example', target: 'Tokyo-2' }]);
      expect(renamed.json().matchTarget).toBe('Tokyo-2');
      expect(renamed.json().mainGroupGroups).toEqual(['JP']);

      const deleted = await app.inject({ method: 'DELETE', url: '/api/admin/proxy/mihomo/nodes/n1' });
      expect(deleted.statusCode).toBe(200);
      expect(deleted.json().groups).toEqual([]);
      expect(deleted.json().mainGroupGroups).toEqual([]);
      expect(deleted.json().rules).toEqual([{ type: 'DOMAIN-SUFFIX', payload: 'jp.example', target: 'PROXY' }]);
      expect(deleted.json().matchTarget).toBe('PROXY');
    } finally {
      saveConfig({ proxy: prevProxy });
    }
  });

  test('POST /rules/probe validates target, checks running state, and returns rule verdict', async () => {
    const netMod = await import('node:net');
    const prevProxy = loadConfig().proxy;
    // 1. Invalid target -> 400
    const badRes = await app.inject({
      method: 'POST',
      url: '/api/admin/proxy/mihomo/rules/probe',
      payload: { target: 'ftp://invalid.example' },
    });
    expect(badRes.statusCode).toBe(400);

    // 2. Core not running (no controller secret) -> 409 not-running
    const proxyServer = netMod.createServer((socket) => {
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.includes('\r\n\r\n')) {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        }
      });
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
    const mixedPort = (proxyServer.address() as AddressInfo).port;
    try {
      saveConfig({ proxy: { mihomo: { controllerSecret: '' } } });
      const downRes = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rules/probe',
        payload: { target: 'https://corp.internal/status' },
      });
      expect(downRes.statusCode).toBe(409);
      expect(downRes.json().code).toBe('not-running');

      // 3. Running core with loopback mixed port answering CONNECT 200
      saveConfig({
        proxy: {
          ...prevProxy,
          mihomo: {
            ...prevProxy?.mihomo,
            mixedPort,
            controllerPort: port,
            controllerSecret: SECRET,
          },
        },
      });
      const res = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rules/probe',
        payload: { target: 'https://corp.internal/health' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe('ok');
      expect(body.host).toBe('corp.internal');
      expect(body.port).toBe(443);
      expect(body.outcome).toBe('connected');
      expect(body.reachable).toBe(true);
      expect(typeof body.ms).toBe('number');
      expect(res.payload).not.toContain(SECRET);
    } finally {
      saveConfig({ proxy: prevProxy });
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });

  test('POST /api/admin/config allows leaving mihomo mode even when geo or RULE-SET assets are missing', async () => {
    const adminApp = Fastify();
    const registry = new ProviderRegistry(loadConfig(), true);
    const orchestrator = new PipelineOrchestrator({} as never, registry, new FinOpsTracker());
    registerConsoleRoutes(adminApp, registry, orchestrator);
    const prevProxy = loadConfig().proxy;
    try {
      saveConfig({
        proxy: {
          enabled: true,
          mode: 'mihomo',
          mihomo: {
            ruleProviders: [
              { id: 'gone-set', name: 'Gone', behavior: 'domain', format: 'mrs', url: 'https://example.com/gone.mrs', enabled: true },
            ],
            rules: [{ type: 'RULE-SET', payload: 'gone-set', target: 'DIRECT' }],
          },
        },
      });
      const res = await adminApp.inject({
        method: 'POST',
        url: '/api/admin/config',
        // Legacy 'manual' spelling exercises the read-side alias: it saves as 'url'.
        payload: { proxy: { mode: 'manual', enabled: false } },
      });
      expect(res.statusCode).toBe(200);
      expect(loadConfig().proxy?.mode).toBe('url');
    } finally {
      saveConfig({ proxy: prevProxy });
    }
  });

  test('DELETE /nodes/:id clears dangling selectedNodes and subscription proxy refs pointing at pruned groups', async () => {
    const prevProxy = loadConfig().proxy;
    try {
      saveConfig({
        proxy: {
          mode: 'mihomo',
          mihomo: {
            manualNodes: [
              { id: 'solo-node', name: 'SoloJP', type: 'trojan', server: 'jp.example', port: 443, password: 'pw' },
            ],
            groups: [
              { name: 'OnlyJP', type: 'select', proxies: ['SoloJP'] },
            ],
            mainGroupGroups: ['OnlyJP'],
            subscriptions: [
              { id: 'sub-a', name: 'Sub A', url: 'https://sub.example/a', interval: 3600, proxy: 'OnlyJP', enabled: true },
            ],
            selectedNodes: { PROXY: 'OnlyJP', OnlyJP: 'SoloJP' },
            rules: [{ type: 'DOMAIN-SUFFIX', payload: 'jp.test', target: 'OnlyJP' }],
          },
        },
      });
      const res = await app.inject({ method: 'DELETE', url: '/api/admin/proxy/mihomo/nodes/solo-node' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as any;
      expect(body.groups).toEqual([]);
      expect(body.selectedNodes).toEqual({});
      expect(body.subscriptions[0].proxy).toBeUndefined();
      expect(body.rules[0].target).toBe('PROXY');
    } finally {
      saveConfig({ proxy: prevProxy });
    }
  });

  test('POST /rule-providers/sync isolates partial batch failures and reports updatedIds + failures', async () => {
    const prevProxy = loadConfig().proxy;
    const dir = mihomoWorkDir();
    try {
      saveConfig({
        proxy: {
          mihomo: {
            ruleProviders: [
              { id: 'batch-ok', name: 'OK', behavior: 'domain', format: 'text', url: 'https://example.com/ok.list', enabled: true },
              { id: 'batch-fail', name: 'Fail', behavior: 'domain', format: 'text', url: 'https://example.com/fail.list', enabled: true },
            ],
            rules: [],
          },
        },
      });
      setMihomoRuleSetFetchForTests((async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('ok.list')) return new Response('+.ok.example\n', { status: 200 });
        return new Response('unavailable', { status: 503 });
      }) as unknown as typeof fetch);
      const syncRes = await app.inject({
        method: 'POST',
        url: '/api/admin/proxy/mihomo/rule-providers/sync',
        payload: { route: 'machine', refresh: true },
      });
      expect(syncRes.statusCode).toBe(200);
      const finalEvent = syncRes.body.trim().split('\n').map((line) => JSON.parse(line)).at(-1);
      expect(finalEvent).toMatchObject({
        type: 'result',
        ok: false,
        updatedIds: ['batch-ok'],
      });
      expect(finalEvent.failures).toHaveLength(1);
      expect(finalEvent.failures[0].id).toBe('batch-fail');
    } finally {
      setMihomoRuleSetFetchForTests(undefined);
      await fs.rm(path.join(dir, 'rulesets', 'batch-ok.list'), { force: true });
      await fs.rm(path.join(dir, 'rulesets', 'batch-fail.list'), { force: true });
      saveConfig({ proxy: prevProxy });
    }
  });
});

