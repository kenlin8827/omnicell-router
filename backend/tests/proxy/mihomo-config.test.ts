import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { loadConfig, mergeProxyConfig, sanitizeProxyConfig } from '../../src/config/index.js';
import { DEFAULT_MIHOMO_CONTROLLER_PORT, DEFAULT_MIHOMO_DNS_NAMESERVERS, DEFAULT_MIHOMO_GROUP, DEFAULT_MIHOMO_MIXED_PORT, DEFAULT_MIHOMO_TEST_URL, MIHOMO_LAN_DIRECT_RULES } from '../../src/config/defaults.js';
import { isGatewayRouteRule, isGatewayTunRule, manualNodeFields, manualNodeMapping, mihomoConfigSummary, redactSubscriptionUrl, renderMihomoConfig } from '../../src/egress-proxy/mihomo-config.js';
import { MIHOMO_ROUTE_USER_PREFIX, MIHOMO_TUN_UPSTREAM_USER_PREFIX, mihomoMixedAuthEntry, mihomoMixedProxyEndpoint, mihomoRouteAuthEntry, mihomoRouteAuthParts, mihomoRouteProxyEndpoint, mihomoTunUpstreamAuthParts } from '../../src/egress-proxy/mihomo-auth.js';
import { currentYaml } from '../helpers/current-config.js';

describe('sanitizeProxyConfig', () => {
  test('an old file without mode stays url and gains mihomo defaults', () => {
    const proxy = sanitizeProxyConfig({ enabled: true, url: 'http://127.0.0.1:7890' });
    expect(proxy.mode).toBe('url');
    expect(proxy.enabled).toBe(true);
    expect(proxy.url).toBe('http://127.0.0.1:7890');
    expect(proxy.mihomo?.mixedPort).toBe(DEFAULT_MIHOMO_MIXED_PORT);
    expect(proxy.mihomo?.controllerPort).toBe(DEFAULT_MIHOMO_CONTROLLER_PORT);
    expect(proxy.mihomo?.selectedGroup).toBe(DEFAULT_MIHOMO_GROUP);
    expect(proxy.mihomo?.enabled).toBe(false);
    expect(proxy.mihomo?.subscriptions).toEqual([]);
  });

  test('explicit url wins over mihomo.enabled; the legacy manual spelling reads as url', () => {
    const proxy = sanitizeProxyConfig({ mode: 'url', mihomo: { enabled: true, mixedPort: 1 } });
    expect(proxy.mode).toBe('url');
    expect(proxy.mihomo?.enabled).toBe(false);
    expect(proxy.mihomo?.mixedPort).toBe(1);
    // Legacy alias: a stored 'manual' normalizes to 'url' on read (no migration).
    const legacy = sanitizeProxyConfig({ mode: 'manual', mihomo: { enabled: true } });
    expect(legacy.mode).toBe('url');
    expect(legacy.mihomo?.enabled).toBe(false);
  });

  test('mihomo.enabled with no mode selects mihomo, and junk subscriptions are dropped', () => {
    const proxy = sanitizeProxyConfig({
      mihomo: {
        enabled: true,
        subscriptions: [
          { id: 'good', name: 'Good', url: 'https://example.com/sub?token=secret' },
          { id: 'bad id', name: 'Nope', url: 'https://example.com/x' },
          { id: 'ftp', name: 'Ftp', url: 'ftp://example.com/x' },
          { id: 'good', name: 'Dup', url: 'https://example.com/other' },
        ],
      },
    });
    expect(proxy.mode).toBe('mihomo');
    expect(proxy.mihomo?.subscriptions?.map((item) => item.id)).toEqual(['good']);
    expect(proxy.mihomo?.subscriptions?.[0].url).toContain('token=secret');
  });

  test('a subscription download proxy is kept trimmed and dropped when blank', () => {
    const kept = sanitizeProxyConfig({
      mihomo: { subscriptions: [{ id: 'sub', name: 'Sub', url: 'https://example.com/sub', proxy: '  HK-01  ' }] },
    }).mihomo?.subscriptions?.[0];
    expect(kept?.proxy).toBe('HK-01');

    // Absence and an empty string are the same state: follow the rule set.
    const blank = sanitizeProxyConfig({
      mihomo: { subscriptions: [{ id: 'sub', name: 'Sub', url: 'https://example.com/sub', proxy: '   ' }] },
    }).mihomo?.subscriptions?.[0];
    expect(blank).not.toHaveProperty('proxy');
  });

  test('a current file without mihomo keys loads the defaults', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-mihomo-cfg-'));
    const file = path.join(dir, 'config.yaml');
    fs.writeFileSync(file, currentYaml('schemaVersion: 3\nclient:\n  port: 3999\n  host: 127.0.0.1\nupstream:\n  proxy:\n    enabled: true\n    url: http://10.0.0.8:8888\n'));
    const cfg = loadConfig(file);
    expect(cfg.proxy?.mode).toBe('url');
    expect(cfg.proxy?.enabled).toBe(true);
    expect(cfg.proxy?.url).toBe('http://10.0.0.8:8888');
    expect(cfg.proxy?.mihomo?.mixedPort).toBe(DEFAULT_MIHOMO_MIXED_PORT);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('manual node form mapping', () => {
  test('renders form-owned protocol options and projects them back', () => {
    const base = { id: 'n1', name: 'n1', server: 'a.example', port: 443 };
    const vless = {
      ...base,
      type: 'vless',
      uuid: 'a89e9f26-1a54-4aad-bcfe-164cc3a0212c',
      network: 'grpc' as const,
      grpcServiceName: 'svc',
      tls: true,
      sni: 'a.example',
      flow: 'xtls-rprx-vision',
      realityPublicKey: 'hD5cxUiWuOJuhepcV521_w_UUsldvqYhd3QRJkuoOzQ',
      realityShortId: '427f3316a646944b',
      alpn: ['h2'],
      clientFingerprint: 'chrome',
      udp: true,
      skipCertVerify: true,
    };
    const mapping = manualNodeMapping(vless);
    expect(mapping).toMatchObject({
      'grpc-opts': { 'grpc-service-name': 'svc' },
      'reality-opts': {
        'public-key': 'hD5cxUiWuOJuhepcV521_w_UUsldvqYhd3QRJkuoOzQ',
        'short-id': '427f3316a646944b',
      },
      alpn: ['h2'],
      'client-fingerprint': 'chrome',
      'skip-cert-verify': true,
      udp: true,
    });
    expect(manualNodeFields(mapping)).toMatchObject({
      network: 'grpc',
      grpcServiceName: 'svc',
      sni: 'a.example',
      realityPublicKey: 'hD5cxUiWuOJuhepcV521_w_UUsldvqYhd3QRJkuoOzQ',
      realityShortId: '427f3316a646944b',
      alpn: ['h2'],
      clientFingerprint: 'chrome',
      udp: true,
      skipCertVerify: true,
    });

    const ss = manualNodeMapping({
      ...base, type: 'ss', cipher: 'aes-256-gcm', password: 'p',
      plugin: 'obfs', pluginMode: 'tls', pluginHost: 'h.example',
    });
    expect(ss['plugin-opts']).toEqual({ mode: 'tls', host: 'h.example' });
    expect(manualNodeFields(ss)).toMatchObject({ plugin: 'obfs', pluginMode: 'tls', pluginHost: 'h.example' });

    const hy = manualNodeMapping({
      ...base, type: 'hysteria2', password: 'p',
      obfs: 'salamander', obfsPassword: 'x', up: '10 Mbps', down: '50 Mbps',
    });
    expect(hy).toMatchObject({ obfs: 'salamander', 'obfs-password': 'x', up: '10 Mbps', down: '50 Mbps' });
    expect(manualNodeFields(hy)).toMatchObject({ obfs: 'salamander', obfsPassword: 'x', up: '10 Mbps', down: '50 Mbps' });
  });
});

describe('renderMihomoConfig', () => {
  const secret = 'controller-secret-value';

  test('writes the mixed port, loopback controller, provider and MATCH rule', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      subscriptions: [
        { id: 'alpha', name: 'Alpha', url: 'https://sub.example/a?token=hide-me', interval: 600, enabled: true },
        { id: 'beta', name: 'Beta', url: 'https://sub.example/b', enabled: false },
      ],
    });
    const doc = parse(rendered.yaml) as any;
    expect(doc['mixed-port']).toBe(7890);
    expect(doc['allow-lan']).toBe(false);
    expect(doc['bind-address']).toBe('127.0.0.1');
    // Default outbound mode, and the sanitizer must not drop a stored one.
    expect(doc.mode).toBe('rule');
    expect(parse(renderMihomoConfig({ mixedPort: 7890, controllerPort: 9090, secret, routingMode: 'direct' }).yaml)).toMatchObject({ mode: 'direct' });
    // TUN capture forces rule mode: global/direct bypasses the redirect rules.
    expect(parse(renderMihomoConfig({ mixedPort: 7890, controllerPort: 9090, secret, routingMode: 'global', tun: { ingressPort: 4555, directPort: 4666 } }).yaml)).toMatchObject({ mode: 'rule' });
    expect(sanitizeProxyConfig({ mihomo: { routingMode: 'direct' } }).mihomo?.routingMode).toBe('direct');
    expect(sanitizeProxyConfig({ mihomo: { routingMode: 'turbo' } }).mihomo?.routingMode).toBe('rule');
    expect(doc['external-controller']).toBe('127.0.0.1:9090');
    expect(doc.secret).toBe(secret);
    // The mixed port is sealed: one derived credential, never the controller secret itself.
    expect(doc.authentication).toEqual([mihomoMixedAuthEntry(secret)]);
    expect(doc.authentication[0].startsWith('ocr:')).toBe(true);
    expect(doc.authentication[0]).not.toContain(secret);
    const endpoint = mihomoMixedProxyEndpoint(7890, secret);
    expect(endpoint.url).toBe(`http://${mihomoMixedAuthEntry(secret)}@127.0.0.1:7890`);
    expect(endpoint.origin).toBe('http://127.0.0.1:7890');
    expect(mihomoMixedProxyEndpoint(7890, '').url).toBe('http://127.0.0.1:7890');
    expect(doc['proxy-providers'].alpha.url).toContain('token=hide-me');
    expect(doc['proxy-providers'].beta).toBeUndefined();
    expect(doc['proxy-groups'][0].name).toBe('PROXY');
    expect(doc['proxy-groups'][0].use).toEqual(['alpha']);
    expect(doc.rules).toEqual(['MATCH,PROXY']);
    expect(rendered.providerNames).toEqual(['alpha']);
  });

  test('a subscription can force its download through a named proxy', () => {
    type RenderedProviders = { 'proxy-providers': Record<string, { proxy?: string }> };
    const doc = parse(renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      subscriptions: [
        { id: 'alpha', name: 'Alpha', url: 'https://sub.example/a', proxy: 'HK-01' },
        { id: 'beta', name: 'Beta', url: 'https://sub.example/b' },
      ],
    }).yaml) as RenderedProviders;
    expect(doc['proxy-providers'].alpha.proxy).toBe('HK-01');
    // Absent stays absent: emitting DIRECT would bypass the operator's rules.
    expect(doc['proxy-providers'].beta).not.toHaveProperty('proxy');
  });

  test('an automatic group carries the test url and never a DIRECT member', () => {
    const subs = [{ id: 'alpha', name: 'Alpha', url: 'https://sub.example/a' }];
    const auto = parse(renderMihomoConfig({ mixedPort: 7890, controllerPort: 9090, secret, groupType: 'url-test', groupInterval: 900, groupTolerance: 120, subscriptions: subs }).yaml) as any;
    expect(auto['proxy-groups'][0]).toMatchObject({ name: 'PROXY', type: 'url-test', interval: 900, tolerance: 120 });
    // The automatic group reuses the shipped health-check URL instead of
    // carrying a second copy that could drift from it.
    expect(auto['proxy-groups'][0].url).toBe(DEFAULT_MIHOMO_TEST_URL);
    // A manual selector keeps DIRECT; an automatic one must not, or a ~0 ms
    // direct route would win every cycle and bypass the tunnel.
    expect(auto['proxy-groups'][0].proxies).toBeUndefined();
    expect(auto['proxy-groups'][0].use).toEqual(['alpha']);

    const fallback = parse(renderMihomoConfig({ mixedPort: 7890, controllerPort: 9090, secret, groupType: 'fallback', subscriptions: subs }).yaml) as any;
    // The interval is the failure-detection window; the shipped default is a
    // minute, NOT mihomo's five. The provider health-check carries the same
    // cadence (it is disabled, but the literal 300 it used to carry was a
    // drift twin of the default).
    expect(fallback['proxy-groups'][0]).toMatchObject({ type: 'fallback', interval: 60 });
    expect(fallback['proxy-providers'].alpha['health-check'].interval).toBe(60);
    // `tolerance` is a url-test knob only; sending it to `fallback` is config noise.
    expect(fallback['proxy-groups'][0].tolerance).toBeUndefined();

    // Without an override the automatic group still gets the shipped default,
    // and a hand-built input is clamped to the same bounds the loader enforces.
    type RenderedGroups = { 'proxy-groups': Array<{ interval?: number }> };
    const autoDefault = parse(renderMihomoConfig({ mixedPort: 7890, controllerPort: 9090, secret, groupType: 'url-test', subscriptions: subs }).yaml) as RenderedGroups;
    expect(autoDefault['proxy-groups'][0].interval).toBe(60);
    const clamped = parse(renderMihomoConfig({ mixedPort: 7890, controllerPort: 9090, secret, groupType: 'url-test', groupInterval: 1, subscriptions: subs }).yaml) as RenderedGroups;
    expect(clamped['proxy-groups'][0].interval).toBe(30);

    expect((parse(renderMihomoConfig({ mixedPort: 7890, controllerPort: 9090, secret, subscriptions: subs }).yaml) as any)['proxy-groups'][0].proxies).toEqual(['DIRECT']);
  });

  test('group fields are whitelisted and clamped on load', () => {
    const cleaned = sanitizeProxyConfig({ mihomo: { groupType: 'url-test', groupInterval: 5, groupTolerance: 99999 } }).mihomo;
    expect(cleaned?.groupType).toBe('url-test');
    expect(cleaned?.groupInterval).toBe(30); // below MIHOMO_GROUP_INTERVAL_MIN_SEC → floored
    expect(cleaned?.groupTolerance).toBe(5000); // above the ms ceiling → clamped
    const junk = sanitizeProxyConfig({ mihomo: { groupType: 'chaos', groupInterval: 'soon' } }).mihomo;
    expect(junk?.groupType).toBe('select');
    // Junk and absence both stay absent: the renderer owns the default, so a
    // shipped-default change is not frozen into an existing file.
    expect(junk?.groupInterval).toBeUndefined();
    expect(sanitizeProxyConfig({ mihomo: {} }).mihomo?.groupInterval).toBeUndefined();
    // A remembered pick is manual-only. Under an automatic group the core owns
    // the choice; carrying the entry would let the boot restore pin the group
    // (mihomo's Set outranks its own delay ordering) and freeze auto-switching.
    const autoPick = sanitizeProxyConfig({ mihomo: { groupType: 'url-test', selectedNodes: { PROXY: 'node-b', OTHER: 'keep-me' } } }).mihomo;
    expect(autoPick?.selectedNodes).toEqual({ OTHER: 'keep-me' });
    const manualPick = sanitizeProxyConfig({ mihomo: { selectedNodes: { PROXY: 'node-b' } } }).mihomo;
    expect(manualPick?.selectedNodes).toEqual({ PROXY: 'node-b' });
  });

  test('custom proxy groups keep valid members and drop collisions and empty rows', () => {
    const cleaned = sanitizeProxyConfig({
      mihomo: {
        subscriptions: [
          { id: 'sub-a', name: 'A', url: 'https://sub.example/a' },
          { id: 'sub-off', name: 'Off', url: 'https://sub.example/off', enabled: false },
        ],
        manualNodes: [
          { id: 'n1', name: 'HK', type: 'trojan', server: 'h.example', port: 443, password: 'p' },
          { id: 'n2', name: 'SS', type: 'ss', server: 's.example', port: 8388, cipher: 'aes-256-gcm', password: 'p' },
        ],
        groups: [
          {
            name: 'Asia',
            type: 'select',
            subscriptionNodes: {
              'sub-a': ['HK', 'HK', 'US', '', 'bad\nname'],
              'sub-off': ['HK'],
              missing: ['Nope'],
              'sub-a-x': ['HK'],
            },
            proxies: ['hk', 'DIRECT', 'DIRECT', 'missing'],
          },
          { name: 'Auto', type: 'url-test', subscriptionNodes: { 'sub-a': ['JP'], missing: ['JP'] }, proxies: ['HK', 'DIRECT'] },
          { name: 'Fallback', type: 'fallback', proxies: ['SS'] },
          { name: 'Asia', type: 'select', proxies: ['HK'] },
          { name: 'Bad,Name', type: 'select', proxies: ['HK'] },
          { name: 'DIRECT', type: 'select', proxies: ['HK'] },
          { name: 'HK', type: 'select', proxies: ['SS'] },
          { name: 'sub-a', type: 'select', subscriptionNodes: { 'sub-a': ['HK'] } },
          { name: 'OffOnly', type: 'select', subscriptionNodes: { 'sub-off': ['HK'], missing: ['Nope'] }, proxies: ['nope'] },
          { name: 'Empty', type: 'select', subscriptionNodes: { missing: ['Nope'] }, proxies: ['nope'] },
        ],
      },
    }).mihomo;
    expect(cleaned?.manualNodes?.map((node) => node.name)).toEqual(['HK', 'SS']);
    expect(cleaned?.groups).toEqual([
      { name: 'Asia', type: 'select', proxies: ['HK', 'DIRECT'], subscriptionNodes: { 'sub-a': ['HK', 'US'], 'sub-off': ['HK'] } },
      { name: 'Auto', type: 'url-test', proxies: ['HK'], subscriptionNodes: { 'sub-a': ['JP'] } },
      { name: 'Fallback', type: 'fallback', proxies: ['SS'] },
      { name: 'OffOnly', type: 'select', subscriptionNodes: { 'sub-off': ['HK'] } },
    ]);
  });

  test('rules target custom groups and automatic groups lose remembered picks', () => {
    const cleaned = sanitizeProxyConfig({
      mihomo: {
        manualNodes: [
          { id: 'n1', name: 'HK', type: 'trojan', server: 'h.example', port: 443, password: 'p' },
        ],
        groups: [
          { name: 'Asia', type: 'select', proxies: ['HK'] },
          { name: 'Auto', type: 'url-test', proxies: ['HK'] },
        ],
        selectedNodes: { PROXY: 'HK', Asia: 'HK', Auto: 'HK' },
        rules: [
          { type: 'DOMAIN-SUFFIX', payload: 'a.example', target: 'asia' },
          { type: 'DOMAIN-SUFFIX', payload: 'b.example', target: 'AUTO' },
          { type: 'DOMAIN-SUFFIX', payload: 'c.example', target: 'GONE' },
          { type: 'DOMAIN-SUFFIX', payload: 'd.example', target: 'proxy' },
        ],
      },
    }).mihomo;
    expect(cleaned?.groups?.map((group) => group.name)).toEqual(['Asia', 'Auto']);
    expect(cleaned?.selectedNodes).toEqual({ PROXY: 'HK', Asia: 'HK' });
    expect(cleaned?.rules?.map((rule) => rule.target)).toEqual(['Asia', 'Auto', 'PROXY', 'PROXY']);
  });


  test('the log summary never contains the secret or the subscription query', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      subscriptions: [{ id: 'alpha', name: 'Alpha', url: 'https://user:token@sub.example/a?token=hide-me' }],
    });
    const summary = mihomoConfigSummary(rendered, { mixedPort: 7890, controllerPort: 9090 });
    expect(summary).not.toContain(secret);
    expect(summary).not.toContain('hide-me');
    expect(summary).toContain('providers=1');
    expect(redactSubscriptionUrl('https://user:token@sub.example/a?token=hide-me')).toBe('https://sub.example/a');
  });

  test('custom rules render before the MATCH catch-all, targets stay symbolic', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      group: 'TUNNEL',
      rules: [
        { type: 'DOMAIN-SUFFIX', payload: 'cn.example', target: 'DIRECT' },
        { type: 'IP-CIDR', payload: '10.0.0.0/8', target: 'PROXY' },
        { type: 'DOMAIN-KEYWORD', payload: 'ads', target: 'REJECT' },
      ],
    });
    const doc = parse(rendered.yaml) as { rules: string[] };
    expect(doc.rules).toEqual([
      'DOMAIN-SUFFIX,cn.example,DIRECT',
      // PROXY is a symbolic target resolved against the live group name.
      'IP-CIDR,10.0.0.0/8,TUNNEL,no-resolve',
      'DOMAIN-KEYWORD,ads,REJECT',
      'MATCH,TUNNEL',
    ]);
  });

  test('route groups render a derived IN-USER layer with per-group credentials (ADR-0022 amendment)', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      group: 'MAIN',
      subscriptions: [{ id: 'alpha', name: 'Alpha', url: 'https://sub.example/a' }],
      groups: [{ name: 'Asia', type: 'select', subscriptionNodes: { alpha: ['HK'] } }],
      rules: [{ type: 'DOMAIN-SUFFIX', payload: 'a.example', target: 'DIRECT' }],
      routeGroups: ['PROXY', 'main', 'asia', 'Asia', 'GONE', '', 'Bad,Name'],
    });
    const doc = parse(rendered.yaml) as any;
    // Symbolic PROXY and the main group's own name dedupe into one rule; custom
    // names resolve case-insensitively; dangling/unencodable names are skipped.
    // The layer sits ahead of operator rules so a routed model wins over hosts.
    expect(doc.rules).toEqual([
      `IN-USER,${mihomoRouteAuthParts(secret, 'MAIN').username},MAIN`,
      `IN-USER,${mihomoRouteAuthParts(secret, 'Asia').username},Asia`,
      'DOMAIN-SUFFIX,a.example,DIRECT',
      'MATCH,MAIN',
    ]);
    expect(doc.authentication).toEqual([
      mihomoMixedAuthEntry(secret),
      mihomoRouteAuthEntry(secret, 'MAIN'),
      mihomoRouteAuthEntry(secret, 'Asia'),
    ]);
    for (const entry of doc.authentication) expect(entry).not.toContain(secret);
    // Same loopback port, different credential: no extra listener is generated.
    expect(doc.listeners).toBeUndefined();
    const endpoint = mihomoRouteProxyEndpoint(7890, secret, 'Asia');
    expect(endpoint.url).toBe(`http://${mihomoRouteAuthEntry(secret, 'Asia')}@127.0.0.1:7890`);
    expect(endpoint.origin).toBe('http://127.0.0.1:7890');
    expect(mihomoRouteProxyEndpoint(7890, '', 'Asia').url).toBe('http://127.0.0.1:7890');
    // The live rule table groups these apart from operator-authored rules.
    expect(isGatewayRouteRule({ type: 'IN-USER', payload: `${MIHOMO_ROUTE_USER_PREFIX}Asia` })).toBe(true);
    expect(isGatewayRouteRule({ type: 'InUser', payload: ` ${MIHOMO_ROUTE_USER_PREFIX}Asia` })).toBe(true);
    expect(isGatewayRouteRule({ type: 'IN-USER', payload: 'someone-else' })).toBe(false);
    expect(isGatewayRouteRule({ type: 'DOMAIN', payload: `${MIHOMO_ROUTE_USER_PREFIX}Asia` })).toBe(false);
    // Per-URL TUN upstream listener users ride `IN-USER` too and are gateway-injected.
    const tunUser = mihomoTunUpstreamAuthParts(secret, 'http://remote-proxy.example:1080').username;
    expect(tunUser.startsWith(MIHOMO_TUN_UPSTREAM_USER_PREFIX)).toBe(true);
    expect(isGatewayTunRule({ type: 'InUser', payload: `${tunUser},OCR-UPSTREAM` })).toBe(true);
    expect(isGatewayTunRule({ type: 'IN-USER', payload: ` ${tunUser},OCR-UPSTREAM-2` })).toBe(true);
    expect(isGatewayTunRule({ type: 'InName', payload: 'ocr-upstream' })).toBe(true);
    expect(isGatewayTunRule({ type: 'InUser', payload: 'someone-else,OCR-UPSTREAM' })).toBe(false);
  });

  test('Unicode group names survive sanitizing, rendering and route credentials', () => {
    const name = '🇯🇵 东京 / Japan #1';
    const cleaned = sanitizeProxyConfig({ mode: 'mihomo', mihomo: {
      selectedGroup: name,
      groups: [{ name: '香港 线路', type: 'select', proxies: ['DIRECT'] }],
      matchTarget: '香港 线路',
    } });
    expect(cleaned.mihomo?.selectedGroup).toBe(name);
    expect(cleaned.mihomo?.groups?.[0]?.name).toBe('香港 线路');
    const rendered = renderMihomoConfig({ mixedPort: 7890, controllerPort: 9090, secret,
      group: name, routeGroups: [name],
    });
    const doc = parse(rendered.yaml) as any;
    const credentials = mihomoRouteAuthParts(secret, name);
    expect(credentials.username).toMatch(/^ocr-route-[a-f0-9]{64}$/);
    expect(doc.rules).toContain(`IN-USER,${credentials.username},${name}`);
    expect(doc.rules).toContain(`MATCH,${name}`);
    expect(doc.authentication).toContain(mihomoRouteAuthEntry(secret, name));
    expect(new URL(mihomoRouteProxyEndpoint(7890, secret, name).url).username).toBe(credentials.username);
  });

  test('the route layer sits after TUN rules and ahead of operator rules', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      tun: { ingressPort: 4555, directPort: 4666 },
      rules: [{ type: 'DOMAIN', payload: 'x.example', target: 'DIRECT' }],
      routeGroups: ['PROXY'],
    });
    const doc = parse(rendered.yaml) as any;
    expect(doc.rules).toEqual([
      'IN-NAME,ocr-direct,DIRECT',
      'AND,((NETWORK,UDP),(IN-TYPE,TUN)),REJECT',
      'IN-TYPE,TUN,OCR-INGRESS',
      `IN-USER,${mihomoRouteAuthParts(secret, 'PROXY').username},PROXY`,
      'DOMAIN,x.example,DIRECT',
      'MATCH,PROXY',
    ]);
  });

  test('custom rules are whitelisted: unknown types, bad targets and separators are dropped', () => {
    const cleaned = sanitizeProxyConfig({
      mihomo: {
        rules: [
          { type: 'domain-suffix', payload: ' a.example ', target: 'direct' },
          { type: 'GEOIP', payload: 'CN', target: 'DIRECT' },
          { type: 'geosite', payload: 'cn', target: 'direct' },
          { type: 'RULE-SET', payload: 'ads', target: 'REJECT' },
          { type: 'UNKNOWN-TYPE', payload: 'x.example', target: 'PROXY' },
          { type: 'DOMAIN', payload: 'x.example,DIRECT', target: 'PROXY' },
          { type: 'DOMAIN', payload: '', target: 'PROXY' },
          { type: 'DOMAIN', payload: 'y.example', target: 'BOGUS' },
        ],
      },
    }).mihomo;
    expect(cleaned?.rules).toEqual([
      { type: 'DOMAIN-SUFFIX', payload: 'a.example', target: 'DIRECT' },
      { type: 'GEOIP', payload: 'CN', target: 'DIRECT' },
      { type: 'GEOSITE', payload: 'cn', target: 'DIRECT' },
      { type: 'RULE-SET', payload: 'ads', target: 'REJECT' },
      { type: 'DOMAIN', payload: 'y.example', target: 'PROXY' },
    ]);
  });

  test('custom groups render after the main group and resolve rule targets', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      subscriptions: [{ id: 'alpha', name: 'Alpha', url: 'https://sub.example/a' }],
      manualNodes: [
        { id: 'n1', name: 'HK', type: 'trojan', server: 'h.example', port: 443, password: 'p' },
        { id: 'n2', name: 'SS', type: 'ss', server: 's.example', port: 8388, cipher: 'aes-256-gcm', password: 'p' },
      ],
      groups: [
        { name: 'Asia', type: 'select', subscriptionNodes: { alpha: ['HK', 'US'] }, proxies: ['HK', 'DIRECT', 'SS'] },
        { name: 'Auto', type: 'url-test', subscriptionNodes: { alpha: ['JP'] }, proxies: ['DIRECT', 'SS'] },
        { name: 'Fallback', type: 'fallback', proxies: ['HK'] },
      ],
      rules: [
        { type: 'DOMAIN-SUFFIX', payload: 'a.example', target: 'asia' },
        { type: 'DOMAIN-SUFFIX', payload: 'b.example', target: 'AUTO' },
        { type: 'DOMAIN-SUFFIX', payload: 'c.example', target: 'missing' },
        { type: 'DOMAIN-SUFFIX', payload: 'd.example', target: 'PROXY' },
      ],
    });
    const doc = parse(rendered.yaml) as any;
    expect(doc['proxy-groups'].map((group: any) => group.name)).toEqual(['PROXY', 'Asia', 'Auto', 'Fallback']);
    expect(doc['proxy-groups'][1]).toEqual({ name: 'Asia', type: 'select', use: ['alpha'], filter: '^HK$`^US$', proxies: ['HK', 'DIRECT', 'SS'] });
    expect(doc['proxy-groups'][2]).toMatchObject({
      name: 'Auto', type: 'url-test', use: ['alpha'], filter: '^JP$', proxies: ['SS'],
      url: DEFAULT_MIHOMO_TEST_URL, interval: 60, tolerance: 50,
    });
    expect(doc['proxy-groups'][3]).toMatchObject({ name: 'Fallback', type: 'fallback', proxies: ['HK'] });
    expect(doc['proxy-groups'][3].tolerance).toBeUndefined();
    expect(doc.rules).toEqual([
      'DOMAIN-SUFFIX,a.example,Asia',
      'DOMAIN-SUFFIX,b.example,Auto',
      'DOMAIN-SUFFIX,c.example,PROXY',
      'DOMAIN-SUFFIX,d.example,PROXY',
      'MATCH,PROXY',
    ]);
  });

  test('a disabled subscription keeps its group membership in config but is left out of the generated group', () => {
    const cleaned = sanitizeProxyConfig({
      mihomo: {
        subscriptions: [
          { id: 'alpha', name: 'Alpha', url: 'https://sub.example/a' },
          { id: 'off', name: 'Off', url: 'https://sub.example/off', enabled: false },
        ],
        groups: [
          { name: 'OffOnly', type: 'select', subscriptionNodes: { off: ['HK'] } },
          { name: 'Mixed', type: 'select', subscriptionNodes: { alpha: ['HK'], off: ['SG'] } },
        ],
        rules: [{ type: 'DOMAIN-SUFFIX', payload: 'a.example', target: 'OffOnly' }],
      },
    }).mihomo;
    expect(cleaned?.groups).toEqual([
      { name: 'OffOnly', type: 'select', subscriptionNodes: { off: ['HK'] } },
      { name: 'Mixed', type: 'select', subscriptionNodes: { alpha: ['HK'], off: ['SG'] } },
    ]);
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      subscriptions: cleaned?.subscriptions,
      groups: cleaned?.groups,
      rules: cleaned?.rules,
    });
    const doc = parse(rendered.yaml) as { 'proxy-groups': Array<{ name: string; use?: string[]; filter?: string }>; rules: string[] };
    expect(doc['proxy-groups'].map((group) => group.name)).toEqual(['PROXY', 'Mixed']);
    expect(doc['proxy-groups'][1].use).toEqual(['alpha']);
    expect(doc['proxy-groups'][1].filter).toBe('^HK$');
    expect(doc.rules).toContain('DOMAIN-SUFFIX,a.example,PROXY');
  });

  test('custom groups on the render boundary drop colliding names and dangling members', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      subscriptions: [{ id: 'alpha', name: 'Alpha', url: 'https://sub.example/a' }],
      manualNodes: [{ id: 'n1', name: 'HK', type: 'trojan', server: 'h.example', port: 443, password: 'p' }],
      groups: [
        { name: 'HK', type: 'select', proxies: ['HK'] },
        { name: 'Gone', type: 'select', subscriptionNodes: { missing: ['X'] }, proxies: ['nope'] },
        { name: 'Valid', type: 'select', subscriptionNodes: { alpha: ['Node-X'] }, proxies: ['HK', 'nope', 'DIRECT'] },
      ],
    });
    const doc = parse(rendered.yaml) as any;
    expect(doc['proxy-groups'].map((group: any) => group.name)).toEqual(['PROXY', 'Valid']);
    expect(doc['proxy-groups'][1]).toEqual({ name: 'Valid', type: 'select', use: ['alpha'], filter: '^Node-X$', proxies: ['HK', 'DIRECT'] });
  });

  test('subscription node pick filters escape regex metacharacters and backticks', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      subscriptions: [{ id: 'alpha', name: 'Alpha', url: 'https://sub.example/a' }],
      groups: [{ name: 'Esc', type: 'select', subscriptionNodes: { alpha: ['HK [1]+(a).b`c$'] } }],
    });
    const doc = parse(rendered.yaml) as { 'proxy-groups': Array<{ name: string; filter?: string }> };
    expect(doc['proxy-groups'][1].filter).toBe(String.raw`^HK \[1\]\+\(a\)\.b\x60c\$$`);
  });

  test('operator group filters escape backticks (mihomo splits filters on them)', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      subscriptions: [{ id: 'alpha', name: 'Alpha', url: 'https://sub.example/a' }],
      groups: [{ name: 'Esc', type: 'select', use: ['alpha'], filter: 'HK`JP', excludeFilter: 'x`y' }],
    });
    const doc = parse(rendered.yaml) as { 'proxy-groups': Array<{ name: string; filter?: string; 'exclude-filter'?: string }> };
    expect(doc['proxy-groups'][1].filter).toBe(String.raw`HK\x60JP`);
    expect(doc['proxy-groups'][1]['exclude-filter']).toBe(String.raw`x\x60y`);
  });


  test('an ABSENT rules key seeds the LAN baseline; an explicit list never reseeds', () => {
    const seeded = sanitizeProxyConfig({ mihomo: { mixedPort: 7890 } }).mihomo?.rules ?? [];
    expect(seeded.length).toBe(MIHOMO_LAN_DIRECT_RULES.length);
    expect(seeded.every((rule) => rule.target === 'DIRECT' && rule.source === 'default')).toBe(true);
    expect(seeded.map((rule) => rule.payload)).toEqual(MIHOMO_LAN_DIRECT_RULES.map((rule) => rule.payload));
    // The seed is per-read copies, not the shared constant: an edit in one
    // window must not mutate the declaration every later load reads.
    expect(seeded[0]).not.toBe(MIHOMO_LAN_DIRECT_RULES[0]);
    // An explicitly empty list (the console after deleting every row) is
    // authoritative — deleted defaults do not come back on the next read.
    expect(sanitizeProxyConfig({ mihomo: { rules: [] } }).mihomo?.rules).toEqual([]);
  });

  test('geo rules render with the casing mihomo expects and no no-resolve', () => {
    const doc = parse(renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      rules: [
        { type: 'GEOIP', payload: 'cn', target: 'DIRECT' },
        { type: 'GEOSITE', payload: 'CN', target: 'PROXY' },
      ],
    }).yaml) as { rules: string[] };
    expect(doc.rules).toEqual([
      'GEOIP,CN,DIRECT',
      'GEOSITE,cn,PROXY',
      'MATCH,PROXY',
    ]);
  });

  test('a rule provenance label keeps printable characters and drops the rest', () => {
    const rules = sanitizeProxyConfig({
      mihomo: {
        rules: [
          { type: 'DOMAIN', payload: 'a.example', target: 'PROXY', source: 'Air-Port' },
          { type: 'DOMAIN', payload: 'b.example', target: 'PROXY', source: 'bad\nlabel' },
        ],
      },
    }).mihomo?.rules ?? [];
    expect(rules.map((rule) => rule.source)).toEqual(['Air-Port', 'bad label']);
  });

  test('refuses a missing secret and a port collision', () => {
    expect(() => renderMihomoConfig({ mixedPort: 1, controllerPort: 2, secret: '' })).toThrow();
    expect(() => renderMihomoConfig({ mixedPort: 9, controllerPort: 9, secret: 'x' })).toThrow(/differ/);
  });

  test('manual nodes render into proxies and join the group', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      subscriptions: [{ id: 'alpha', name: 'Alpha', url: 'https://sub.example/a' }],
      manualNodes: [
        {
          id: 'n1', name: 'HK', type: 'vmess', server: 'h.example', port: 443,
          uuid: '11111111-2222-3333-4444-555555555555', alterId: 0,
          network: 'ws', tls: true, sni: 'sni.example', wsPath: '/ws', wsHost: 'cdn.example',
        },
        {
          id: 'n2', name: 'SS', type: 'ss', server: 's.example', port: 8388,
          cipher: 'aes-256-gcm', password: 'secret',
        },
      ],
    });
    const doc = parse(rendered.yaml) as any;
    expect(doc.proxies).toEqual([
      {
        name: 'HK', type: 'vmess', server: 'h.example', port: 443,
        uuid: '11111111-2222-3333-4444-555555555555', alterId: 0, cipher: 'auto',
        network: 'ws', 'ws-opts': { path: '/ws', headers: { Host: 'cdn.example' } },
        tls: true, servername: 'sni.example',
      },
      { name: 'SS', type: 'ss', server: 's.example', port: 8388, cipher: 'aes-256-gcm', password: 'secret' },
    ]);
    // Providers and manual nodes share the selector; DIRECT stays last.
    expect(doc['proxy-groups'][0].use).toEqual(['alpha']);
    expect(doc['proxy-groups'][0].proxies).toEqual(['HK', 'SS', 'DIRECT']);

    // An automatic group can still choose a manual node, but never DIRECT.
    const auto = parse(renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      groupType: 'url-test',
      manualNodes: [{ id: 'n1', name: 'HK', type: 'trojan', server: 'h.example', port: 443, password: 'p' }],
    }).yaml) as any;
    expect(auto['proxy-groups'][0].proxies).toEqual(['HK']);
    expect(auto['proxy-groups'][0].proxies).not.toContain('DIRECT');
  });

  test('manual nodes are whitelisted by protocol and name', () => {
    const cleaned = sanitizeProxyConfig({
      mihomo: {
        manualNodes: [
          {
            id: 'n1', name: 'HK', type: 'vmess', server: 'h.example', port: 443,
            uuid: '11111111-2222-3333-4444-555555555555', network: 'ws', tls: true,
            wsPath: '/ws', wsHost: 'cdn.example',
            // Wrong-protocol residue must not reach the generated config.
            cipher: 'aes-256-gcm', password: 'stale',
          },
          { id: 'n2', name: 'SS', type: 'ss', server: 's.example', port: 8388, cipher: 'aes-256-gcm', password: 'secret' },
          // Unknown cipher, missing uuid, reserved name, bad port, duplicate name.
          { id: 'n3', name: 'BadCipher', type: 'ss', server: 'x.example', port: 1, cipher: 'rc4', password: 'x' },
          { id: 'n4', name: 'NoUuid', type: 'vless', server: 'x.example', port: 443 },
          { id: 'n5', name: 'DIRECT', type: 'trojan', server: 'x.example', port: 443, password: 'x' },
          { id: 'n6', name: 'BadPort', type: 'trojan', server: 'x.example', port: 70000, password: 'x' },
          { id: 'n7', name: 'SS', type: 'trojan', server: 'x.example', port: 443, password: 'x' },
        ],
      },
    }).mihomo?.manualNodes ?? [];
    expect(cleaned.map((node) => node.name)).toEqual(['HK', 'SS']);
    expect(cleaned[0]).toMatchObject({
      type: 'vmess',
      uuid: '11111111-2222-3333-4444-555555555555',
      network: 'ws',
      tls: true,
      wsPath: '/ws',
      wsHost: 'cdn.example',
    });
    expect(cleaned[0].password).toBeUndefined();
    expect(cleaned[1]).toMatchObject({ cipher: 'aes-256-gcm', password: 'secret' });
  });

  test('a raw YAML node keeps options the console does not model', () => {
    const pasted = stringify({
      name: 'xiong',
      type: 'vless',
      server: '144.225.124.184',
      port: 24443,
      uuid: 'a89e9f26-1a54-4aad-bcfe-164cc3a1333',
      network: 'tcp',
      tls: true,
      flow: 'xtls-rprx-vision',
      servername: 'www.cloudflare.com',
      'client-fingerprint': 'chrome',
      'reality-opts': { 'public-key': 'hD5cxUiWuOJuhepcV521_w_UUsldvqYhd3QRJkuoOzQ', 'short-id': '427f3316a646944b' },
    });
    const cleaned = sanitizeProxyConfig({ mihomo: { manualNodes: [{ id: 'n1', yaml: pasted }] } }).mihomo?.manualNodes ?? [];
    expect(cleaned).toHaveLength(1);
    expect(cleaned[0]).toMatchObject({
      name: 'xiong', type: 'vless', server: '144.225.124.184', port: 24443,
    });
    expect(cleaned[0].yaml).toContain('reality-opts');

    const doc = parse(renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      manualNodes: cleaned,
    }).yaml) as any;
    expect(doc.proxies[0]).toMatchObject({
      name: 'xiong',
      type: 'vless',
      port: 24443,
      'client-fingerprint': 'chrome',
      'reality-opts': { 'public-key': 'hD5cxUiWuOJuhepcV521_w_UUsldvqYhd3QRJkuoOzQ', 'short-id': '427f3316a646944b' },
    });
  });

  test('a pasted mapping of a whitelisted protocol still needs its credentials', () => {
    const ss = (extra: Record<string, unknown>) => stringify({ name: 'ss-node', type: 'ss', server: 's.example', port: 8388, ...extra });
    const cleaned = sanitizeProxyConfig({
      mihomo: {
        manualNodes: [
          // No cipher/password: the core would reject the whole generated file.
          { id: 'n1', yaml: ss({}) },
          { id: 'n2', yaml: ss({ cipher: 'aes-256-gcm', password: 'p' }) },
          // A protocol outside the whitelist owns its options: identity only.
          { id: 'n3', yaml: stringify({ name: 'tuic-node', type: 'tuic', server: 't.example', port: 443, uuid: 'u' }) },
        ],
      },
    }).mihomo?.manualNodes ?? [];
    expect(cleaned.map((node) => node.id)).toEqual(['n2', 'n3']);
  });

  test('DNS defaults are leak-safe and custom resolvers are validated', () => {
    const defaults = sanitizeProxyConfig({ mihomo: {} }).mihomo?.dns;
    expect(defaults).toEqual({ viaProxy: true, nameservers: DEFAULT_MIHOMO_DNS_NAMESERVERS });

    const cleaned = sanitizeProxyConfig({
      mihomo: {
        dns: {
          viaProxy: false,
          nameservers: [
            'https://1.1.1.1/dns-query',
            '1.1.1.1',
            'https://1.1.1.1/dns-query',
            'system',
            'tls://8.8.8.8',
            'udp://9.9.9.9:53',
            'tcp://[2606:4700:4700::1111]:53',
            '2606:4700:4700::1111',
            // Hostnames would need a bootstrap resolver — refused.
            'dns.google',
            'https://dns.google/dns-query',
            // The renderer appends the outbound fragment itself.
            'https://1.1.1.1/dns-query#PROXY',
            'https://user:pw@1.1.1.1/dns-query',
            'https://1.1.1.1/dns-query?x=1',
            'ftp://1.1.1.1',
            'not a server',
          ],
        },
      },
    });
    expect(cleaned.mihomo?.dns).toEqual({
      viaProxy: false,
      nameservers: [
        'https://1.1.1.1/dns-query',
        '1.1.1.1',
        'system',
        'tls://8.8.8.8',
        'udp://9.9.9.9:53',
        'tcp://[2606:4700:4700::1111]:53',
        '2606:4700:4700::1111',
      ],
    });

    // An all-invalid list falls back to the encrypted defaults, never to none.
    expect(sanitizeProxyConfig({ mihomo: { dns: { nameservers: ['dns.google', '', 42] } } }).mihomo?.dns?.nameservers)
      .toEqual(DEFAULT_MIHOMO_DNS_NAMESERVERS);
  });

  test('the delay-test URL is validated and rendered', () => {
    expect(sanitizeProxyConfig({ mihomo: {} }).mihomo?.testUrl).toBe(DEFAULT_MIHOMO_TEST_URL);
    let cleaned = sanitizeProxyConfig({ mihomo: { testUrl: 'https://probe.example/ping' } });
    expect(cleaned.mihomo?.testUrl).toBe('https://probe.example/ping');
    for (const bad of ['ftp://probe.example/ping', 'https://user:pw@probe.example/ping', 'not a url']) {
      cleaned = sanitizeProxyConfig({ mihomo: { testUrl: bad } });
      expect(cleaned.mihomo?.testUrl).toBe(DEFAULT_MIHOMO_TEST_URL);
    }

    const doc = parse(renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      groupType: 'url-test',
      testUrl: 'https://probe.example/ping',
      subscriptions: [{ id: 'alpha', name: 'Alpha', url: 'https://sub.example/a' }],
    }).yaml) as any;
    expect(doc['proxy-groups'][0].url).toBe('https://probe.example/ping');
    expect(doc['proxy-providers'].alpha['health-check'].url).toBe('https://probe.example/ping');
  });

  test('renders the TUN capture layer with a sealed direct listener and ingress rule', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      subscriptions: [{ id: 'alpha', name: 'Alpha', url: 'https://sub.example/a' }],
      manualNodes: [{ id: 'n1', name: 'Node A', yaml: stringify({ name: 'Node A', type: 'ss', server: 'n.example', port: 8388, cipher: 'aes-256-gcm', password: 'p' }) }],
      tun: { ingressPort: 4555, directPort: 4666 },
    });
    expect(rendered.tun).toEqual({ ingressProxyName: 'OCR-INGRESS', directListenerName: 'ocr-direct' });
    const doc = parse(rendered.yaml) as any;
    expect(doc.tun).toMatchObject({
      enable: true,
      stack: 'gvisor',
      'auto-route': true,
      'auto-detect-interface': true,
      'dns-hijack': ['any:53', 'tcp://any:53'],
    });
    expect(doc.ipv6).toBe(true);
    expect(doc.dns).toMatchObject({
      enable: true,
      ipv6: true,
      'enhanced-mode': 'fake-ip',
      'fake-ip-range6': 'fc00::/18',
      nameserver: DEFAULT_MIHOMO_DNS_NAMESERVERS.map((s) => `${s}#${rendered.group}`),
      'direct-nameserver': ['system'],
      'proxy-server-nameserver': ['system'],
      'nameserver-policy': {
        '+.lan': 'system',
        '+.local': 'system',
        localhost: 'system',
        '+.localhost': 'system',
      },
    });
    expect(doc.sniffer.enable).toBe(true);
    expect(doc.listeners).toHaveLength(1);
    const listener = doc.listeners[0];
    expect(listener).toMatchObject({ name: 'ocr-direct', type: 'mixed', port: 4666, listen: '127.0.0.1', udp: true });
    const [credUser, credPassword] = mihomoMixedAuthEntry(secret).split(':');
    expect(listener.users).toEqual([{ username: credUser, password: credPassword }]);
    expect(doc.proxies).toContainEqual({ name: 'OCR-INGRESS', type: 'http', server: '127.0.0.1', port: 4555 });
    expect(doc.rules.slice(0, 4)).toEqual([
      'IN-NAME,ocr-direct,DIRECT',
      'AND,((NETWORK,UDP),(IN-TYPE,TUN)),REJECT',
      'IN-TYPE,TUN,OCR-INGRESS',
      `MATCH,${rendered.group}`,
    ]);
    expect(mihomoConfigSummary(rendered, { mixedPort: 7890, controllerPort: 9090 })).toContain('tun=on');
    expect(mihomoConfigSummary(rendered, { mixedPort: 7890, controllerPort: 9090 })).not.toContain(secret);
  });

  test('TUN manual upstream uses a sealed mixed listener and an endpoint-scoped DIRECT backstop', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      tun: {
        ingressPort: 4555,
        directPort: 4666,
        upstreamPort: 4667,
        upstreamUrl: 'socks5h://alice:secret@remote-proxy.example:1080',
        socksPort: 4556,
        udpForward: 'proxy',
      },
    });
    expect(rendered.tun).toMatchObject({
      upstreamProxyName: 'OCR-UPSTREAM',
      upstreamListenerName: 'ocr-upstream',
    });
    const doc = parse(rendered.yaml) as any;
    expect(doc.tun['route-exclude-address']).toEqual(['127.0.0.0/8', '::1/128']);
    expect(doc.dns['fake-ip-filter']).toContain('remote-proxy.example');
    // Real DNS rides the TUN upstream proxy, and the upstream hostname itself
    // stays on the system resolver (bootstrapping the outbound).
    expect(doc.dns.nameserver).toEqual(DEFAULT_MIHOMO_DNS_NAMESERVERS.map((s) => `${s}#OCR-UPSTREAM`));
    expect(doc.dns['nameserver-policy']['remote-proxy.example']).toBe('system');
    expect(doc.listeners).toHaveLength(2);
    expect(doc.listeners[1]).toMatchObject({
      name: 'ocr-upstream',
      type: 'mixed',
      port: 4667,
      listen: '127.0.0.1',
      udp: true,
    });
    expect(doc.proxies).toContainEqual({
      name: 'OCR-UPSTREAM',
      type: 'socks5',
      server: 'remote-proxy.example',
      port: 1080,
      username: 'alice',
      password: 'secret',
      udp: true,
    });
    expect(doc.rules.slice(0, 9)).toEqual([
      'IN-NAME,ocr-direct,DIRECT',
      expect.stringMatching(/^IN-USER,ocr-upstream-[0-9a-f]+,OCR-UPSTREAM$/),
      'AND,((NETWORK,UDP),(IN-NAME,ocr-upstream)),OCR-UPSTREAM',
      'IN-NAME,ocr-upstream,REJECT',
      'AND,((IN-TYPE,TUN),(DOMAIN,remote-proxy.example),(DST-PORT,1080)),DIRECT',
      'AND,((NETWORK,UDP),(IN-TYPE,TUN)),OCR-SOCKS',
      'AND,((NETWORK,TCP),(IN-TYPE,TUN),(DST-PORT,80)),OCR-INGRESS',
      'AND,((NETWORK,TCP),(IN-TYPE,TUN),(DST-PORT,443)),OCR-INGRESS',
      'AND,((NETWORK,TCP),(IN-TYPE,TUN)),OCR-SOCKS',
    ]);

    const literal = parse(renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      tun: {
        ingressPort: 4555,
        directPort: 4666,
        upstreamPort: 4667,
        upstreamUrl: 'http://192.0.2.10:8080',
      },
    }).yaml) as any;
    expect(literal.rules).toContain('AND,((IN-TYPE,TUN),(IP-CIDR,192.0.2.10/32),(DST-PORT,8080)),DIRECT');
    expect(literal.dns['fake-ip-filter']).not.toContain('192.0.2.10');
  });

  test('TUN upstream users select distinct URL outbounds and protect each hostname', () => {
    const first = 'http://alice:secret@first.example:8080';
    const second = 'socks5://bob:secret@second.example:1080';
    const doc = parse(renderMihomoConfig({ mixedPort: 7890, controllerPort: 9090, secret,
      tun: { ingressPort: 4555, directPort: 4666, upstreamPort: 4667, upstreamUrls: [first, second] },
    }).yaml) as any;
    const listener = doc.listeners.find((item: any) => item.name === 'ocr-upstream');
    expect(listener.users).toHaveLength(3);
    expect(listener.users[0].username).not.toBe(listener.users[1].username);
    expect(doc.rules).toContain(`IN-USER,${listener.users[0].username},OCR-UPSTREAM`);
    expect(doc.rules).toContain(`IN-USER,${listener.users[1].username},OCR-UPSTREAM-2`);
    expect(doc.rules).toContain('IN-NAME,ocr-upstream,REJECT');
    expect(doc.proxies).toContainEqual(expect.objectContaining({ name: 'OCR-UPSTREAM', server: 'first.example' }));
    expect(doc.proxies).toContainEqual(expect.objectContaining({ name: 'OCR-UPSTREAM-2', server: 'second.example', udp: true }));
    expect(doc.dns['fake-ip-filter']).toContain('first.example');
    expect(doc.dns['fake-ip-filter']).toContain('second.example');
    expect(JSON.stringify(listener)).not.toContain('alice');
    expect(JSON.stringify(listener)).not.toContain('secret@');
  });

  test('TUN upstreamUrl rejects a hostname containing a comma', () => {
    expect(() => renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      tun: { ingressPort: 4555, directPort: 4666, upstreamPort: 4667, upstreamUrl: 'http://a,b.example:8080' },
    })).toThrow(/comma/);
  });

  test('TUN proxy name avoids collisions with operator nodes and the group', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      group: 'OCR-INGRESS',
      manualNodes: [{ id: 'n1', name: 'OCR-INGRESS', yaml: stringify({ name: 'OCR-INGRESS', type: 'ss', server: 'n.example', port: 8388, cipher: 'aes-256-gcm', password: 'p' }) }],
      tun: { ingressPort: 4555, directPort: 4666 },
    });
    expect(rendered.tun?.ingressProxyName).toBe('OCR-INGRESS-2');
    const doc = parse(rendered.yaml) as any;
    expect(doc.rules).toContain('IN-TYPE,TUN,OCR-INGRESS-2');
    expect(doc.proxies).toContainEqual({ name: 'OCR-INGRESS-2', type: 'http', server: '127.0.0.1', port: 4555 });
  });

  test('TUN proxy name avoids a differently-cased custom group name', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      subscriptions: [{ id: 'alpha', name: 'Alpha', url: 'https://sub.example/a' }],
      groups: [{ name: 'ocr-ingress', type: 'select', subscriptionNodes: { alpha: ['Node-X'] } }],
      tun: { ingressPort: 4555, directPort: 4666 },
    });
    expect(rendered.tun?.ingressProxyName).toBe('OCR-INGRESS-2');
    const doc = parse(rendered.yaml) as any;
    expect(doc.rules).toContain('IN-TYPE,TUN,OCR-INGRESS-2');
  });


  test('TUN rendering refuses colliding ports and unsafe listener names', () => {
    const base = { mixedPort: 7890, controllerPort: 9090, secret };
    expect(() => renderMihomoConfig({ ...base, tun: { ingressPort: 7890, directPort: 4666 } })).toThrow(/must all differ/);
    expect(() => renderMihomoConfig({ ...base, tun: { ingressPort: 4555, directPort: 9090 } })).toThrow(/must all differ/);
    expect(() => renderMihomoConfig({ ...base, tun: { ingressPort: 4555, directPort: 4555 } })).toThrow(/must all differ/);
    expect(() => renderMihomoConfig({ ...base, tun: { ingressPort: 4555, directPort: 4666, directListenerName: 'a,REJECT' } })).toThrow();
    expect(() => renderMihomoConfig({ ...base, tun: { ingressPort: 4555, directPort: 4666, directListenerName: 'ocr-upstream' } })).toThrow(/collides/);
    expect(() => renderMihomoConfig({ ...base, tun: { ingressPort: 4555, directPort: 4666, upstreamUrl: 'http://proxy.example:8080' } })).toThrow(/upstreamPort/);
    expect(() => renderMihomoConfig({ ...base, tun: { ingressPort: 4555, directPort: 4666, upstreamPort: 4555 } })).toThrow(/must all differ/);
    const withRule = renderMihomoConfig({
      ...base,
      rules: [{ type: 'DOMAIN', payload: 'example.com', target: 'DIRECT' }],
      tun: { ingressPort: 4555, directPort: 4666 },
    });
    const doc = parse(withRule.yaml) as any;
    expect(doc.rules).toEqual([
      'IN-NAME,ocr-direct,DIRECT',
      'AND,((NETWORK,UDP),(IN-TYPE,TUN)),REJECT',
      'IN-TYPE,TUN,OCR-INGRESS',
      'DOMAIN,example.com,DIRECT',
      `MATCH,${withRule.group}`,
    ]);
  });

  test('TUN with a SOCKS5 outlet routes raw TCP and UDP to the OCR SOCKS5 inlet', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      tun: { ingressPort: 4555, directPort: 4666, socksPort: 4556, udpForward: 'proxy' },
    });
    expect(rendered.tun).toEqual({
      ingressProxyName: 'OCR-INGRESS',
      directListenerName: 'ocr-direct',
      socksProxyName: 'OCR-SOCKS',
    });
    const doc = parse(rendered.yaml) as any;
    expect(doc.proxies).toContainEqual({
      name: 'OCR-SOCKS',
      type: 'socks5',
      server: '127.0.0.1',
      port: 4556,
      udp: true,
    });
    expect(doc.rules.slice(0, 5)).toEqual([
      'IN-NAME,ocr-direct,DIRECT',
      'AND,((NETWORK,UDP),(IN-TYPE,TUN)),OCR-SOCKS',
      'AND,((NETWORK,TCP),(IN-TYPE,TUN),(DST-PORT,80)),OCR-INGRESS',
      'AND,((NETWORK,TCP),(IN-TYPE,TUN),(DST-PORT,443)),OCR-INGRESS',
      'AND,((NETWORK,TCP),(IN-TYPE,TUN)),OCR-SOCKS',
    ]);
    // The sealed direct listener is mixed so direct UDP can bypass TUN too.
    expect(doc.listeners[0]).toMatchObject({ name: 'ocr-direct', type: 'mixed', udp: true });
  });

  test('TUN with UDP rejected still routes raw TCP to SOCKS5 when a socksPort is given', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      tun: { ingressPort: 4555, directPort: 4666, socksPort: 4556, udpForward: 'reject' },
    });
    const doc = parse(rendered.yaml) as any;
    expect(doc.rules).toContain('AND,((NETWORK,UDP),(IN-TYPE,TUN)),REJECT');
    expect(doc.rules).toContain('AND,((NETWORK,TCP),(IN-TYPE,TUN)),OCR-SOCKS');
  });

  test('TUN refuses a SOCKS5 port that collides with any other generated port', () => {
    const base = { mixedPort: 7890, controllerPort: 9090, secret };
    expect(() =>
      renderMihomoConfig({ ...base, tun: { ingressPort: 4555, directPort: 4666, socksPort: 7890 } }),
    ).toThrow(/must all differ/);
    expect(() =>
      renderMihomoConfig({ ...base, tun: { ingressPort: 4555, directPort: 4666, socksPort: 4666 } }),
    ).toThrow(/must all differ/);
    expect(() =>
      renderMihomoConfig({ ...base, tun: { ingressPort: 4555, directPort: 4666, udpForward: 'proxy' } }),
    ).toThrow(/socksPort/);
  });

  test('without TUN the generated file has no capture fields', () => {
    const rendered = renderMihomoConfig({ mixedPort: 7890, controllerPort: 9090, secret });
    const doc = parse(rendered.yaml) as any;
    expect(rendered.tun).toBeUndefined();
    expect(doc.ipv6).toBe(false);
    expect('tun' in doc).toBe(false);
    expect('listeners' in doc).toBe(false);
    expect('sniffer' in doc).toBe(false);
    // Non-TUN configs still pin the core's own resolutions to the encrypted
    // upstream through the group instead of mihomo's built-in defaults.
    expect(doc.dns).toEqual({
      enable: true,
      ipv6: false,
      nameserver: DEFAULT_MIHOMO_DNS_NAMESERVERS.map((s) => `${s}#${rendered.group}`),
      'direct-nameserver': ['system'],
      'proxy-server-nameserver': ['system'],
      'nameserver-policy': {
        '+.lan': 'system',
        '+.local': 'system',
        localhost: 'system',
        '+.localhost': 'system',
      },
    });
    expect(doc.proxies).toBeUndefined();
    expect(doc.rules).toEqual([`MATCH,${rendered.group}`]);
    expect(mihomoConfigSummary(rendered, { mixedPort: 7890, controllerPort: 9090 })).not.toContain('tun=on');
  });

  test('DNS settings toggle proxy routing and allow an explicit system resolver', () => {
    const direct = parse(renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      dns: { viaProxy: false, nameservers: ['1.1.1.1', 'system'] },
    }).yaml) as any;
    expect(direct.dns.nameserver).toEqual(['1.1.1.1', 'system']);

    const viaProxy = parse(renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      dns: { viaProxy: true, nameservers: ['system', 'tls://8.8.8.8'] },
    }).yaml) as any;
    // `system` cannot carry a `#proxy` fragment; the explicit do-not-append rule
    // keeps it as the OS resolver while the encrypted entry rides the group.
    expect(viaProxy.dns.nameserver).toEqual(['system', 'tls://8.8.8.8#PROXY']);
  });

  test('a DIRECT dial resolves on the OS resolver in both modes — a dead encrypted upstream never takes a TUN machine offline', () => {
    // The incident (2026-12-27): the group sat on DIRECT and 1.1.1.1 / 8.8.8.8
    // were unreachable from the local network, so `nameserver` — the only
    // resolver in the file — answered nothing. Under TUN every connection's
    // real resolution failed, including the gateway's sealed direct egress.
    const withoutTun = parse(renderMihomoConfig({ mixedPort: 7890, controllerPort: 9090, secret }).yaml) as any;
    expect(withoutTun.dns['direct-nameserver']).toEqual(['system']);
    // Same rule in TUN, and for every DNS setting: leak protection is the
    // `nameserver` list; the DIRECT resolver is what keeps direct traffic up.
    for (const dns of [undefined, { viaProxy: true, nameservers: DEFAULT_MIHOMO_DNS_NAMESERVERS }, { viaProxy: false, nameservers: ['223.5.5.5'] }]) {
      const tun = parse(renderMihomoConfig({ mixedPort: 7890, controllerPort: 9090, secret, dns, tun: { ingressPort: 4555, directPort: 4666 } }).yaml) as any;
      expect(tun.dns['direct-nameserver']).toEqual(['system']);
      expect(tun.dns['enhanced-mode']).toBe('fake-ip');
    }
  });

  test('supports configurable matchTarget and select groups referencing PROXY', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      group: 'MAIN',
      groups: [
        { name: 'FINAL', type: 'select', proxies: ['PROXY', 'DIRECT'] },
        { name: 'AUTO', type: 'url-test', proxies: ['PROXY', 'DIRECT'] },
      ],
      rules: [
        { type: 'GEOIP', payload: 'private', target: 'DIRECT' },
        { type: 'GEOIP', payload: 'cn', target: 'DIRECT' },
      ],
      matchTarget: 'FINAL',
    });
    const doc = parse(rendered.yaml) as any;
    const finalGroup = doc['proxy-groups'].find((g: any) => g.name === 'FINAL');
    expect(finalGroup).toMatchObject({ type: 'select', proxies: ['MAIN', 'DIRECT'] });
    // Automatic group rejects both PROXY and DIRECT, so it is dropped when empty.
    expect(doc['proxy-groups'].find((g: any) => g.name === 'AUTO')).toBeUndefined();
    expect(doc.rules).toEqual([
      'GEOIP,PRIVATE,DIRECT,no-resolve',
      'GEOIP,CN,DIRECT',
      'MATCH,FINAL',
    ]);

    const directFallback = parse(renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      matchTarget: 'DIRECT',
    }).yaml) as any;
    expect(directFallback.rules).toEqual(['MATCH,DIRECT']);

    const mergedReset = mergeProxyConfig(
      { mihomo: { matchTarget: 'DIRECT' } },
      { mihomo: { matchTarget: 'PROXY' } },
    );
    expect(mergedReset.mihomo?.matchTarget).toBe('PROXY');
  });

  test('renders region-neutral rules and geo-fallback DNS split policies with #DIRECT', () => {
    // Pure `rules` mode with no `directCountry` stays region-neutral (no geosite entries).
    const neutral = parse(renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      dns: { splitMode: 'rules' },
    }).yaml) as any;
    expect(neutral.dns['respect-rules']).toBe(true);
    expect(neutral.dns['direct-nameserver']).toEqual(['system']);
    expect(neutral.dns['nameserver-policy']['geosite:cn']).toBeUndefined();
    expect(neutral.dns['nameserver-policy']['geosite:private']).toBeUndefined();

    // `rules` mode scoped to CN adds geosite:cn and #DIRECT.
    const cnRules = parse(renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      dns: { splitMode: 'rules', directCountry: 'CN', directNameservers: ['https://223.5.5.5/dns-query', 'system'] },
    }).yaml) as any;
    expect(cnRules.dns['respect-rules']).toBe(true);
    expect(cnRules.dns['direct-nameserver']).toEqual(['https://223.5.5.5/dns-query#DIRECT', 'system']);
    expect(cnRules.dns['nameserver-policy']['geosite:private']).toBe('system');
    expect(cnRules.dns['nameserver-policy']['geosite:cn']).toEqual(['https://223.5.5.5/dns-query#DIRECT', 'system']);

    // `geo-fallback` for JP does not include CN-specific gfw/cn geosite policies.
    const jpFallback = parse(renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      dns: { splitMode: 'geo-fallback', directCountry: 'JP', directNameservers: ['1.1.1.1'] },
    }).yaml) as any;
    expect(jpFallback.dns.nameserver).toEqual(['1.1.1.1#DIRECT']);
    expect(jpFallback.dns['fallback-filter']).toMatchObject({ geoip: true, 'geoip-code': 'JP' });
    expect(jpFallback.dns['fallback-filter'].geosite).toBeUndefined();
    expect(jpFallback.dns['nameserver-policy']['geosite:geolocation-!cn']).toBeUndefined();

    // `geo-fallback` for CN routes CN geosite policies and gfw via nameserver-policy (avoiding deprecated fallback-filter.geosite).
    const cnFallback = parse(renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      dns: { splitMode: 'geo-fallback', directCountry: 'CN', directNameservers: ['223.5.5.5'] },
    }).yaml) as any;
    expect(cnFallback.dns.nameserver).toEqual(['223.5.5.5#DIRECT']);
    expect(cnFallback.dns.fallback).toEqual(DEFAULT_MIHOMO_DNS_NAMESERVERS.map((s) => `${s}#PROXY`));
    expect(cnFallback.dns['fallback-filter']).toMatchObject({ geoip: true, 'geoip-code': 'CN' });
    expect(cnFallback.dns['fallback-filter'].geosite).toBeUndefined();
    expect(cnFallback.dns['nameserver-policy']['geosite:gfw']).toEqual(
      DEFAULT_MIHOMO_DNS_NAMESERVERS.map((s) => `${s}#PROXY`),
    );
    expect(cnFallback.dns['nameserver-policy']['geosite:geolocation-!cn']).toEqual(
      DEFAULT_MIHOMO_DNS_NAMESERVERS.map((s) => `${s}#PROXY`),
    );

    // Retired `cn-direct` / `cn-fallback` aliases normalize to region-neutral fields.
    const cnDirectAlias = sanitizeProxyConfig({ mihomo: { dns: { splitMode: 'cn-direct' as any } } }).mihomo?.dns;
    expect(cnDirectAlias?.splitMode).toBe('rules');
    expect(cnDirectAlias?.directCountry).toBe('CN');
    const cnFallbackAlias = sanitizeProxyConfig({ mihomo: { dns: { splitMode: 'cn-fallback' as any } } }).mihomo?.dns;
    expect(cnFallbackAlias?.splitMode).toBe('geo-fallback');
    expect(cnFallbackAlias?.directCountry).toBe('CN');
  });

  test('renders offline type:file rule-providers only for referenced enabled providers', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      ruleProviders: [
        { id: 'geosite-cn', name: 'CN', behavior: 'domain', format: 'mrs', url: 'https://example.com/cn.mrs', enabled: true },
        { id: 'unused', name: 'Unused', behavior: 'domain', format: 'mrs', url: 'https://example.com/u.mrs', enabled: true },
        { id: 'disabled-set', name: 'Off', behavior: 'domain', format: 'mrs', url: 'https://example.com/d.mrs', enabled: false },
        { id: 'bad-mrs', name: 'Bad', behavior: 'classical', format: 'mrs', url: 'https://example.com/b.mrs', enabled: true },
      ],
      rules: [
        { type: 'RULE-SET', payload: 'geosite-cn', target: 'DIRECT' },
        { type: 'RULE-SET', payload: 'disabled-set', target: 'DIRECT' },
        { type: 'RULE-SET', payload: 'bad-mrs', target: 'DIRECT' },
      ],
    });
    const doc = parse(rendered.yaml) as any;
    expect(doc['rule-providers']).toEqual({
      'geosite-cn': {
        type: 'file',
        behavior: 'domain',
        format: 'mrs',
        path: './rulesets/geosite-cn.mrs',
      },
    });
    expect(doc.rules).toEqual(['RULE-SET,geosite-cn,DIRECT', 'MATCH,PROXY']);
  });

  test('supports DAG custom group nesting, rejects select inside auto groups, and breaks cycles', () => {
    const cleaned = sanitizeProxyConfig({
      mihomo: {
        manualNodes: [
          { id: 'n1', name: 'HK', type: 'trojan', server: 'h.example', port: 443, password: 'p' },
          { id: 'n2', name: 'US', type: 'ss', server: 'u.example', port: 8388, cipher: 'aes-256-gcm', password: 'p' },
        ],
        mainGroupGroups: ['AutoUS', 'SelectSub'],
        groups: [
          { name: 'SelectSub', type: 'select', proxies: ['HK', 'REJECT', 'AutoUS'] },
          { name: 'AutoUS', type: 'url-test', proxies: ['US', 'SelectSub', 'DIRECT', 'REJECT', 'PROXY'] },
          { name: 'LBPool', type: 'load-balance', strategy: 'round-robin', proxies: ['AutoUS', 'US'] },
        ],
        selectedNodes: { PROXY: 'HK', SelectSub: 'AutoUS', AutoUS: 'US', LBPool: 'US' },
      },
    }).mihomo;
    // The default main group is `select`, so both AutoUS and SelectSub are kept.
    expect(cleaned?.mainGroupGroups).toEqual(['AutoUS', 'SelectSub']);
    expect(cleaned?.groups).toEqual([
      { name: 'SelectSub', type: 'select', proxies: ['HK', 'REJECT', 'AutoUS'] },
      { name: 'AutoUS', type: 'url-test', proxies: ['US'] },
      { name: 'LBPool', type: 'load-balance', strategy: 'round-robin', proxies: ['AutoUS', 'US'] },
    ]);
    // Load-balance pins are dropped just like url-test/fallback.
    expect(cleaned?.selectedNodes).toEqual({ PROXY: 'HK', SelectSub: 'AutoUS' });

    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      group: 'MAIN',
      groupType: 'url-test',
      mainGroupGroups: ['AutoUS', 'SelectSub'],
      manualNodes: cleaned?.manualNodes,
      groups: cleaned?.groups,
    });
    const doc = parse(rendered.yaml) as any;
    expect(doc['proxy-groups'][0]).toMatchObject({ name: 'MAIN', type: 'url-test', proxies: ['AutoUS', 'HK', 'US'] });
    expect(doc['proxy-groups'].find((g: any) => g.name === 'LBPool')).toMatchObject({
      type: 'load-balance',
      strategy: 'round-robin',
      proxies: ['AutoUS', 'US'],
      interval: 60,
    });

    // Cycle breaking: A -> B -> C -> A drops the closing edge C -> A, and PROXY -> FINAL -> PROXY drops FINAL -> PROXY.
    const cyclic = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      mainGroupGroups: ['FINAL'],
      manualNodes: [{ id: 'n1', name: 'HK', type: 'trojan', server: 'h.example', port: 443, password: 'p' }],
      groups: [
        { name: 'FINAL', type: 'select', proxies: ['PROXY', 'DIRECT'] },
        { name: 'A', type: 'select', proxies: ['B', 'HK'] },
        { name: 'B', type: 'select', proxies: ['C'] },
        { name: 'C', type: 'select', proxies: ['A', 'HK'] },
      ],
    });
    const cyclicDoc = parse(cyclic.yaml) as any;
    expect(cyclicDoc['proxy-groups'].find((g: any) => g.name === 'FINAL').proxies).toEqual(['DIRECT']);
    expect(cyclicDoc['proxy-groups'].find((g: any) => g.name === 'C').proxies).toEqual(['HK']);
  });

  test('fixpoint pruning drops nested group chains backed only by disabled subscriptions', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      subscriptions: [
        { id: 'off', name: 'Off', url: 'https://sub.example/off', enabled: false },
        { id: 'on', name: 'On', url: 'https://sub.example/on', enabled: true },
      ],
      groups: [
        { name: 'DeadLeaf', type: 'select', use: ['off'] },
        { name: 'DeadParent', type: 'select', proxies: ['DeadLeaf'] },
        { name: 'Live', type: 'url-test', use: ['on'], filter: '(?i)HK|Hong Kong', excludeFilter: '(?i)Expire|Traffic' },
      ],
      rules: [
        { type: 'DOMAIN-SUFFIX', payload: 'dead.example', target: 'DeadParent' },
        { type: 'DOMAIN-SUFFIX', payload: 'live.example', target: 'Live' },
      ],
    });
    const doc = parse(rendered.yaml) as any;
    expect(doc['proxy-groups'].map((g: any) => g.name)).toEqual(['PROXY', 'Live']);
    expect(doc['proxy-groups'][1]).toMatchObject({
      name: 'Live',
      type: 'url-test',
      use: ['on'],
      filter: '(?i)HK|Hong Kong',
      'exclude-filter': '(?i)Expire|Traffic',
    });
    expect(doc.rules).toEqual([
      'DOMAIN-SUFFIX,dead.example,PROXY',
      'DOMAIN-SUFFIX,live.example,Live',
      'MATCH,PROXY',
    ]);
  });

  test('supports load-balance main group and manual-node rule/matchTarget targets', () => {
    const cleaned = sanitizeProxyConfig({
      mihomo: {
        groupType: 'load-balance',
        groupStrategy: 'round-robin',
        manualNodes: [
          { id: 'n1', name: 'Tokyo', type: 'trojan', server: 't.example', port: 443, password: 'p' },
        ],
        rules: [
          { type: 'DOMAIN-SUFFIX', payload: 'direct-node.example', target: 'tokyo' },
          { type: 'DOMAIN-SUFFIX', payload: 'unknown-sub.example', target: 'SubOnlyNode' },
        ],
        matchTarget: 'tokyo',
      },
    }).mihomo;
    expect(cleaned?.groupType).toBe('load-balance');
    expect(cleaned?.groupStrategy).toBe('round-robin');
    expect(cleaned?.rules?.map((r) => r.target)).toEqual(['Tokyo', 'PROXY']);
    expect(cleaned?.matchTarget).toBe('Tokyo');

    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      groupType: cleaned?.groupType,
      groupStrategy: cleaned?.groupStrategy,
      manualNodes: cleaned?.manualNodes,
      rules: cleaned?.rules,
      matchTarget: cleaned?.matchTarget,
    });
    const doc = parse(rendered.yaml) as any;
    expect(doc['proxy-groups'][0]).toMatchObject({
      name: 'PROXY',
      type: 'load-balance',
      strategy: 'round-robin',
      proxies: ['Tokyo'],
    });
    expect(doc.rules).toEqual([
      'DOMAIN-SUFFIX,direct-node.example,Tokyo',
      'DOMAIN-SUFFIX,unknown-sub.example,PROXY',
      'MATCH,Tokyo',
    ]);
  });

  test('falls back empty automatic main group to select DIRECT and trims RULE-SET payload', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret,
      groupType: 'url-test',
      subscriptions: [],
      manualNodes: [],
      ruleProviders: [
        { id: 'geosite-cn', name: 'CN', behavior: 'domain', format: 'mrs', url: 'https://example.com/cn.mrs', enabled: true },
      ],
      rules: [
        { type: 'RULE-SET', payload: ' geosite-cn ', target: 'DIRECT' },
      ],
    });
    const doc = parse(rendered.yaml) as any;
    expect(doc['proxy-groups'][0]).toEqual({
      name: 'PROXY',
      type: 'select',
      proxies: ['DIRECT'],
    });
    expect(doc['rule-providers']['geosite-cn']).toBeDefined();
    expect(doc.rules).toEqual(['RULE-SET,geosite-cn,DIRECT', 'MATCH,PROXY']);
  });
});
