import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, saveConfig } from '../../src/config/index.js';
import { registerRuntimeConfigRef } from '../../src/config/runtime.js';
import { initProxyConfig } from '../../src/utils/proxy.js';
import { createServer } from '../../src/server.js';
import { setIngressProxyStatus } from '../../src/ingress-proxy/status.js';
import {
  classifyPathCapture,
  parseProbeUrl,
  probeProxyPath,
} from '../../src/ingress-proxy/path-probe.js';
import type { GlobalProxyMode, GlobalProxyState, GlobalProxyStatus } from '../../src/ingress-proxy/global-proxy.js';
import type { IngressProxyConfig, ProxyConfig } from '../../src/config/types.js';

const gp = (mode: GlobalProxyMode, state: GlobalProxyState): GlobalProxyStatus => ({
  platform: 'linux',
  supported: true,
  mode,
  availableModes: ['system-proxy', 'tun'],
  state,
  caPath: '',
});

describe('parseProbeUrl', () => {
  it('defaults a bare host to https and normalizes host casing/trailing dot', () => {
    const bare = parseProbeUrl('Example.COM./v1');
    assert.equal(bare?.scheme, 'https');
    assert.equal(bare?.host, 'example.com');
    assert.equal(bare?.port, 443);
    assert.match(bare?.url ?? '', /^https:\/\/example\.com\.?\/v1$/);
    const http = parseProbeUrl('http://example.com:8080/a');
    assert.equal(http?.scheme, 'http');
    assert.equal(http?.port, 8080);
    assert.equal(http?.host, 'example.com');
    const ipv6 = parseProbeUrl('[::1]:3000');
    assert.equal(ipv6?.host, '::1');
    assert.equal(ipv6?.port, 3000);
  });

  it('rejects empty input, non-http schemes and bad ports', () => {
    assert.equal(parseProbeUrl(''), undefined);
    assert.equal(parseProbeUrl('   '), undefined);
    assert.equal(parseProbeUrl('ftp://example.com'), undefined);
    assert.equal(parseProbeUrl('http://'), undefined);
    assert.equal(parseProbeUrl('http://example.com:99999'), undefined);
  });
});

describe('classifyPathCapture', () => {
  it('never captures loopback, in either mode', () => {
    const tun = classifyPathCapture('localhost', 443, gp('tun', 'on'), []);
    assert.deepEqual(tun, { applies: false, reason: 'loopback', entry: 'http-ingress' });
    const sys = classifyPathCapture('127.0.0.1', 8080, gp('system-proxy', 'on'), []);
    assert.equal(sys.reason, 'loopback');
    assert.equal(sys.applies, false);
  });

  it('routes TUN HTTP/HTTPS ports to the HTTP ingress and other ports to the SOCKS5 inlet', () => {
    const http = classifyPathCapture('api.example.com', 443, gp('tun', 'on'), []);
    assert.deepEqual(http, { applies: true, reason: 'tun', entry: 'http-ingress' });
    const raw = classifyPathCapture('api.example.com', 8443, gp('tun', 'on'), []);
    assert.deepEqual(raw, { applies: true, reason: 'tun', entry: 'socks-inlet' });
    const eighty = classifyPathCapture('api.example.com', 80, gp('tun', 'on'), []);
    assert.equal(eighty.entry, 'http-ingress');
  });

  it('classifies system-proxy capture against the OS bypass list', () => {
    const on = classifyPathCapture('api.example.com', 443, gp('system-proxy', 'on'), []);
    assert.deepEqual(on, { applies: true, reason: 'system-proxy', entry: 'http-ingress' });
    const bypassed = classifyPathCapture('bypass.example.com', 443, gp('system-proxy', 'on'), ['*.bypass.example.com']);
    assert.deepEqual(bypassed, { applies: false, reason: 'system-proxy-bypass', entry: 'http-ingress' });
  });

  it('maps inactive TUN / system-proxy states to honest reasons', () => {
    assert.deepEqual(classifyPathCapture('a.test', 443, gp('tun', 'off'), []), {
      applies: false,
      reason: 'inactive',
      entry: 'http-ingress',
    });
    assert.equal(classifyPathCapture('a.test', 443, gp('tun', 'stale'), []).reason, 'stale');
    assert.equal(classifyPathCapture('a.test', 443, gp('system-proxy', 'external'), []).reason, 'external');
    assert.equal(classifyPathCapture('a.test', 443, gp('system-proxy', 'unsupported'), []).reason, 'unsupported');
    assert.equal(classifyPathCapture('a.test', 443, gp('system-proxy', 'off'), []).reason, 'inactive');
  });
});

describe('probeProxyPath', () => {
  const original = loadConfig();

  before(() => {
    setIngressProxyStatus({ running: true, port: 4555 });
  });

  after(() => {
    registerRuntimeConfigRef(undefined);
    initProxyConfig(undefined);
    setIngressProxyStatus({ running: false });
    const restore: Record<string, unknown> = {};
    if (original.ingressProxy) restore.ingressProxy = original.ingressProxy;
    if (original.proxy) restore.proxy = original.proxy;
    if (Object.keys(restore).length > 0) saveConfig(restore);
  });

  const install = (ingressProxy: IngressProxyConfig, proxy: ProxyConfig): void => {
    const cfg = loadConfig();
    cfg.ingressProxy = ingressProxy;
    cfg.proxy = proxy;
    registerRuntimeConfigRef(cfg);
    initProxyConfig(proxy);
  };

  it('explains a TUN-captured HTTPS URL through the same rule and egress resolvers', async () => {
    install(
      {
        enabled: true,
        port: 4555,
        socksPort: 4556,
        intercept: 'claims',
        forward: { tcp: 'rules', udp: 'reject' },
        rules: [
          { match: 'api.example.com', ingress: 'intercept', egress: 'proxy' },
          { match: '*', ingress: 'passthrough', egress: 'direct' },
        ],
      },
      { enabled: true, mode: 'manual', url: 'http://user:pass@127.0.0.1:7890' },
    );
    const outcome = await probeProxyPath('https://api.example.com/v1', {
      gp: gp('tun', 'on'),
      dns: { state: 'core', rcode: 0, answers: [{ name: 'api.example.com', type: 'A', ttl: 60, data: '1.2.3.4' }] },
    });
    assert.equal(outcome.status, 'ok');
    if (outcome.status !== 'ok') return;
    const r = outcome.result;
    assert.equal(r.host, 'api.example.com');
    assert.equal(r.port, 443);
    assert.deepEqual(
      { mode: r.capture.mode, state: r.capture.state, applies: r.capture.applies, reason: r.capture.reason, entry: r.capture.entry },
      { mode: 'tun', state: 'on', applies: true, reason: 'tun', entry: 'http-ingress' },
    );
    assert.deepEqual(r.capture.ingress, { port: 4555, socksPort: 4556, enabled: true, running: true });
    assert.deepEqual(r.capture.forward, { tcp: 'rules', udp: 'reject' });
    assert.equal(r.ingress.action, 'proxy');
    assert.equal(r.ingress.reason, 'rule');
    assert.equal(r.ingress.ruleIndex, 0);
    assert.deepEqual(r.dns, {
      state: 'core',
      rcode: 0,
      answers: [{ name: 'api.example.com', type: 'A', ttl: 60, data: '1.2.3.4' }],
    });
    assert.deepEqual(r.targetIps, ['1.2.3.4']);
    // The fixture keeps the legacy 'manual' spelling; the explainer reports
    // the normalized mode name ('url', ADR-0022 amendment 2026-12-28).
    assert.deepEqual(r.egress, { via: 'proxy', proxy: '127.0.0.1:7890', proxyMode: 'url' });
  });

  it('keeps the fake-ip first-layer DNS answer but resolves the real target through upstream resolvers', async () => {
    install(
      {
        enabled: true,
        port: 4555,
        socksPort: 4556,
        intercept: 'claims',
        forward: { tcp: 'rules', udp: 'reject' },
        rules: [{ match: 'fake.example.com', ingress: 'passthrough', egress: 'proxy' }],
      },
      { enabled: true, mode: 'manual', url: 'http://127.0.0.1:7890' },
    );
    const outcome = await probeProxyPath('https://fake.example.com/v1', {
      gp: gp('tun', 'on'),
      dns: {
        state: 'core',
        rcode: 0,
        answers: [{ name: 'fake.example.com', type: 'A', ttl: 1, data: '198.18.0.108' }],
      },
      targetBypassResolver: async (host) => {
        assert.equal(host, 'fake.example.com');
        return ['93.184.216.34'];
      },
    });
    assert.equal(outcome.status, 'ok');
    if (outcome.status !== 'ok') return;
    assert.equal(outcome.result.dns?.state, 'core');
    if (outcome.result.dns?.state === 'core') {
      assert.equal(outcome.result.dns.answers[0]?.data, '198.18.0.108');
    }
    assert.deepEqual(outcome.result.targetIps, ['93.184.216.34']);
  });

  it('never reports fake-ip addresses as target addresses, even when the bypass resolver only returns fake ones', async () => {
    install(
      {
        enabled: true,
        port: 4555,
        socksPort: 4556,
        intercept: 'claims',
        forward: { tcp: 'rules', udp: 'reject' },
        rules: [{ match: '*', ingress: 'passthrough', egress: 'direct' }],
      },
      { enabled: false, mode: 'manual', url: '' },
    );
    const outcome = await probeProxyPath('https://fake-only.example.com', {
      gp: gp('tun', 'on'),
      dns: {
        state: 'core',
        rcode: 0,
        answers: [{ name: 'fake-only.example.com', type: 'A', ttl: 1, data: '198.18.0.108' }],
      },
      targetBypassResolver: async () => ['198.18.0.200'],
    });
    assert.equal(outcome.status, 'ok');
    if (outcome.status !== 'ok') return;
    assert.deepEqual(outcome.result.targetIps, []);
  });

  it('prefers the core DNS query for real target addresses before the upstream fallback', async () => {
    install(
      {
        enabled: true,
        port: 4555,
        socksPort: 4556,
        intercept: 'claims',
        forward: { tcp: 'rules', udp: 'reject' },
        rules: [{ match: '*', ingress: 'passthrough', egress: 'proxy' }],
      },
      { enabled: true, mode: 'mihomo' },
    );
    const outcome = await probeProxyPath('https://core-real.example.com', {
      gp: gp('tun', 'on'),
      dns: {
        state: 'core',
        rcode: 0,
        answers: [{ name: 'core-real.example.com', type: 'A', ttl: 1, data: '198.18.0.108' }],
      },
      targetCoreResolver: async (host) => {
        assert.equal(host, 'core-real.example.com');
        return ['142.251.151.120'];
      },
      targetBypassResolver: async () => {
        throw new Error('upstream fallback should not run when the core answers');
      },
    });
    assert.equal(outcome.status, 'ok');
    if (outcome.status !== 'ok') return;
    assert.deepEqual(outcome.result.targetIps, ['142.251.151.120']);
  });

  it('falls back to upstream resolvers when the core DNS query yields only fake-ip addresses', async () => {
    install(
      {
        enabled: true,
        port: 4555,
        socksPort: 4556,
        intercept: 'claims',
        forward: { tcp: 'rules', udp: 'reject' },
        rules: [{ match: '*', ingress: 'passthrough', egress: 'proxy' }],
      },
      { enabled: true, mode: 'mihomo' },
    );
    const outcome = await probeProxyPath('https://core-fake.example.com', {
      gp: gp('tun', 'on'),
      dns: {
        state: 'core',
        rcode: 0,
        answers: [{ name: 'core-fake.example.com', type: 'A', ttl: 1, data: '198.18.0.108' }],
      },
      targetCoreResolver: async () => ['198.18.0.200'],
      targetBypassResolver: async () => ['93.184.216.34'],
    });
    assert.equal(outcome.status, 'ok');
    if (outcome.status !== 'ok') return;
    assert.deepEqual(outcome.result.targetIps, ['93.184.216.34']);
  });

  it('reports the SOCKS5 inlet and forward.tcp=proxy for non-HTTP ports under TUN', async () => {
    install(
      {
        enabled: true,
        port: 4555,
        socksPort: 4556,
        intercept: 'claims',
        forward: { tcp: 'proxy', udp: 'reject' },
        rules: [{ match: '*', ingress: 'passthrough', egress: 'direct' }],
      },
      { enabled: true, mode: 'manual', url: 'http://127.0.0.1:7890' },
    );
    const outcome = await probeProxyPath('ssh://not-http.example.com', { gp: gp('tun', 'on') });
    assert.equal(outcome.status, 'error', 'only http/https URLs are accepted');

    const raw = await probeProxyPath('https://203.0.113.10:8443', { gp: gp('tun', 'on') });
    assert.equal(raw.status, 'ok');
    if (raw.status !== 'ok') return;
    assert.equal(raw.result.port, 8443);
    assert.equal(raw.result.dns, null, 'an IP literal performs no DNS lookup');
    assert.deepEqual(raw.result.targetIps, ['203.0.113.10']);
    assert.equal(raw.result.capture.entry, 'socks-inlet');
    assert.equal(raw.result.ingress.action, 'direct');
    assert.equal(raw.result.egress.via, 'proxy', 'forward.tcp=proxy overrides the direct row for raw TCP');
  });

  it('reports a system-proxy bypass and keeps loopback/IP-literal paths free of DNS steps', async () => {
    install(
      {
        enabled: true,
        port: 4555,
        socksPort: 4556,
        intercept: 'claims',
        forward: { tcp: 'rules', udp: 'reject' },
        rules: [
          { match: 'bypass.example.com', ingress: 'intercept', egress: 'direct' },
          { match: '*', ingress: 'passthrough', egress: 'proxy' },
        ],
      },
      { enabled: true, mode: 'manual', url: 'http://127.0.0.1:7890' },
    );
    const bypassed = await probeProxyPath('https://bypass.example.com', { gp: gp('system-proxy', 'on'), targetIps: [] });
    assert.equal(bypassed.status, 'ok');
    if (bypassed.status !== 'ok') return;
    assert.equal(bypassed.result.capture.applies, false);
    assert.equal(bypassed.result.capture.reason, 'system-proxy-bypass');
    assert.equal(bypassed.result.dns, null);
    assert.equal(bypassed.result.ingress, null);
    assert.equal(bypassed.result.egress, null);

    const plain = await probeProxyPath('https://203.0.113.10/path', { gp: gp('tun', 'on') });
    assert.equal(plain.status, 'ok');
    if (plain.status !== 'ok') return;
    assert.equal(plain.result.dns, null);
    assert.deepEqual(plain.result.targetIps, ['203.0.113.10']);
    assert.equal(plain.result.ingress?.action, 'proxy');
    assert.equal(plain.result.ingress?.reason, 'fallback');

    const loop = await probeProxyPath('http://localhost:8080', { gp: gp('tun', 'on'), targetIps: [] });
    assert.equal(loop.status, 'ok');
    if (loop.status !== 'ok') return;
    assert.equal(loop.result.capture.reason, 'loopback');
    assert.equal(loop.result.dns, null);
    assert.equal(loop.result.ingress, null);
    assert.equal(loop.result.egress, null);
  });

  it('reports reject rows as blocked and proxy intent without an endpoint as blocked', async () => {
    install(
      {
        enabled: true,
        port: 4555,
        socksPort: 4556,
        intercept: 'claims',
        forward: { tcp: 'rules', udp: 'reject' },
        rules: [
          { match: 'blocked.example.com', ingress: 'reject', egress: 'direct' },
          { match: '*', ingress: 'passthrough', egress: 'proxy' },
        ],
      },
      { enabled: false, mode: 'manual', url: '' },
    );
    const rejected = await probeProxyPath('https://blocked.example.com', { gp: gp('system-proxy', 'on'), targetIps: [] });
    assert.equal(rejected.status, 'ok');
    if (rejected.status !== 'ok') return;
    assert.equal(rejected.result.ingress?.action, 'reject');
    assert.deepEqual(rejected.result.egress, { via: 'blocked', reason: 'rejected' });

    const noEndpoint = await probeProxyPath('https://proxy-intent.example.com', { gp: gp('system-proxy', 'on'), targetIps: [] });
    assert.equal(noEndpoint.status, 'ok');
    if (noEndpoint.status !== 'ok') return;
    assert.equal(noEndpoint.result.ingress?.action, 'proxy');
    assert.deepEqual(noEndpoint.result.egress, { via: 'blocked', reason: 'no-endpoint' });
  });

  it('stops at capture when Global Proxy is off or the ingress cannot accept traffic', async () => {
    install(
      {
        enabled: true,
        port: 4555,
        socksPort: 4556,
        intercept: 'claims',
        forward: { tcp: 'rules', udp: 'reject' },
        rules: [{ match: '*', ingress: 'passthrough', egress: 'proxy' }],
      },
      { enabled: true, mode: 'manual', url: 'http://127.0.0.1:7890' },
    );

    const off = await probeProxyPath('https://stopped.example.com/v1', { gp: gp('system-proxy', 'off'), targetIps: [] });
    assert.equal(off.status, 'ok');
    if (off.status !== 'ok') return;
    assert.equal(off.result.capture.applies, false);
    assert.equal(off.result.capture.reason, 'inactive');
    assert.equal(off.result.dns, null);
    assert.equal(off.result.ingress, null);
    assert.equal(off.result.egress, null);

    setIngressProxyStatus({ running: false, port: 4555 });
    try {
      const down = await probeProxyPath('https://stopped.example.com/v1', { gp: gp('system-proxy', 'on'), targetIps: [] });
      assert.equal(down.status, 'ok');
      if (down.status !== 'ok') return;
      assert.equal(down.result.capture.applies, true);
      assert.equal(down.result.capture.ingress.running, false);
      assert.equal(down.result.dns, null);
      assert.equal(down.result.ingress, null);
      assert.equal(down.result.egress, null);
    } finally {
      setIngressProxyStatus({ running: true, port: 4555 });
    }
  });

  it('stops at DNS when the TUN core query fails, before ingress rule and egress', async () => {
    install(
      {
        enabled: true,
        port: 4555,
        socksPort: 4556,
        intercept: 'claims',
        forward: { tcp: 'rules', udp: 'reject' },
        rules: [{ match: '*', ingress: 'passthrough', egress: 'proxy' }],
      },
      { enabled: true, mode: 'manual', url: 'http://127.0.0.1:7890' },
    );
    const r = await probeProxyPath('https://dnsfail.example.com', {
      gp: gp('tun', 'on'),
      dns: { state: 'core-error', code: 'dns-timeout' },
    });
    assert.equal(r.status, 'ok');
    if (r.status !== 'ok') return;
    assert.equal(r.result.capture.applies, true);
    assert.deepEqual(r.result.dns, { state: 'core-error', code: 'dns-timeout' });
    assert.deepEqual(r.result.targetIps, [], 'a failed core lookup does not fall back to a local answer');
    assert.equal(r.result.ingress, null);
    assert.equal(r.result.egress, null);
  });

  it('shows a real local DNS lookup under the system proxy and reports invalid URLs as errors', async () => {
    install(
      {
        enabled: true,
        port: 4555,
        socksPort: 4556,
        intercept: 'claims',
        forward: { tcp: 'rules', udp: 'reject' },
        rules: [{ match: '*', ingress: 'passthrough', egress: 'direct' }],
      },
      { enabled: false, mode: 'manual', url: '' },
    );
    const ok = await probeProxyPath('http://app-resolved.example.com', {
      gp: gp('system-proxy', 'on'),
      targetIps: ['198.51.100.7'],
    });
    assert.equal(ok.status, 'ok');
    if (ok.status !== 'ok') return;
    assert.deepEqual(ok.result.dns, { state: 'local', addresses: ['198.51.100.7'] });
    assert.deepEqual(ok.result.targetIps, ['198.51.100.7']);
    assert.equal(ok.result.ingress?.action, 'direct');
    assert.equal(ok.result.ingress?.tunnel, true);
    assert.equal(ok.result.egress?.via, 'direct');

    const bad = await probeProxyPath('not a url::');
    assert.deepEqual(bad, { status: 'error', code: 'invalid-url' });
  });
});

describe('POST /api/admin/proxy/path-probe', () => {
  const original = loadConfig();
  let app: Awaited<ReturnType<typeof createServer>>['app'] | undefined;

  before(async () => {
    saveConfig({
      ingressProxy: {
        enabled: true,
        intercept: 'claims',
        forward: { tcp: 'rules', udp: 'reject' },
        rules: [
          { match: 'probe.example.com', ingress: 'intercept', egress: 'proxy' },
          { match: '*', ingress: 'passthrough', egress: 'direct' },
        ],
      },
      proxy: { enabled: false, mode: 'manual', url: '' },
    });
    setIngressProxyStatus({ running: true, port: loadConfig().ingressProxy?.port ?? 4555 });
    initProxyConfig(loadConfig().proxy);
    const cfg = loadConfig();
    cfg.host = '127.0.0.1';
    cfg.webAuth = { enabled: false };
    app = createServer(cfg).app;
  });

  after(async () => {
    await app?.close();
    registerRuntimeConfigRef(undefined);
    initProxyConfig(undefined);
    setIngressProxyStatus({ running: false });
    const restore: Record<string, unknown> = {};
    if (original.ingressProxy) restore.ingressProxy = original.ingressProxy;
    if (original.proxy) restore.proxy = original.proxy;
    if (Object.keys(restore).length > 0) saveConfig(restore);
  });

  it('rejects an invalid or missing URL with 400 invalid-url', async () => {
    const res = await app!.inject({
      method: 'POST',
      url: '/api/admin/proxy/path-probe',
      payload: { url: 'ftp://example.com' },
    });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { status: 'error', code: 'invalid-url' });

    const missing = await app!.inject({ method: 'POST', url: '/api/admin/proxy/path-probe', payload: {} });
    assert.equal(missing.statusCode, 400);
    assert.equal(missing.json().code, 'invalid-url');
  });

  it('answers the rule decision, capture facts and egress for a valid URL', async () => {
    const res = await app!.inject({
      method: 'POST',
      url: '/api/admin/proxy/path-probe',
      payload: { url: 'http://probe.example.com/path' },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Record<string, any>;
    assert.equal(body.status, 'ok');
    assert.equal(body.host, 'probe.example.com');
    assert.equal(body.port, 80);
    assert.equal(body.scheme, 'http');
    assert.equal(body.capture.entry, 'http-ingress');
    assert.equal(typeof body.capture.ingress.socksPort, 'number');
    assert.deepEqual(body.capture.forward, { tcp: 'rules', udp: 'reject' });
    const downstream = body.capture.applies && body.capture.ingress.enabled && body.capture.ingress.running;
    if (downstream) {
      assert.equal(body.ingress.action, 'proxy');
      assert.equal(body.ingress.reason, 'rule');
      assert.equal(body.ingress.ruleIndex, 0);
      assert.deepEqual(body.egress, { via: 'blocked', reason: 'no-endpoint' });
      assert.ok(body.dns === null || body.dns.state === 'core' || body.dns.state === 'local' || body.dns.state === 'core-error');
    } else {
      assert.equal(body.dns, null);
      assert.equal(body.ingress, null);
      assert.equal(body.egress, null);
    }

    const direct = await app!.inject({
      method: 'POST',
      url: '/api/admin/proxy/path-probe',
      payload: { url: 'https://other.example.com' },
    });
    assert.equal(direct.statusCode, 200);
    const directBody = direct.json() as Record<string, any>;
    if (directBody.capture.applies && directBody.capture.ingress.enabled && directBody.capture.ingress.running) {
      assert.equal(directBody.ingress.action, 'direct');
      assert.equal(directBody.ingress.reason, 'fallback');
      assert.equal(directBody.egress.via, 'direct');
    } else {
      assert.equal(directBody.dns, null);
      assert.equal(directBody.ingress, null);
      assert.equal(directBody.egress, null);
    }
  });
});
