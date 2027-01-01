import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_QUOTA_DECLARATIONS } from '../../src/quota/declarations.js';
import { buildConfigEntry, probeCredential, runDslProbe } from '../../src/quota/engine.js';
import { MINIMAX_ADAPTER } from '../../src/quota/adapters/minimax.js';
import { quotaFetchFor } from '../../src/quota/transport.js';
import { initProxyConfig } from '../../src/utils/proxy.js';
import { setTunDirectProxyUrlForTests } from '../../src/ingress-proxy/global-tun.js';
import { QuotaSnapshotStore, setQuotaStoreForTests } from '../../src/quota/store.js';
import type { QuotaCodeAdapter } from '../../src/quota/types.js';

const originalFetch = globalThis.fetch;
const calls: { url: string; init: RequestInit & { proxy?: string } }[] = [];
const proxy = 'http://127.0.0.1:18888';
const namedProxy = 'http://127.0.0.1:18889';
const opts = (providerId: string) => ({ providerId, key: 'test-key', prefix: 'test' });

describe('quota provider egress', () => {
  beforeEach(() => {
    calls.length = 0;
    setTunDirectProxyUrlForTests(null);
    setQuotaStoreForTests(new QuotaSnapshotStore());
    globalThis.fetch = (async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response('{}', { status: 401 });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    initProxyConfig(undefined);
    setTunDirectProxyUrlForTests(undefined);
    setQuotaStoreForTests(null);
  });

  for (const entry of BUILTIN_QUOTA_DECLARATIONS) {
    it(`${entry.providerId} DSL follows provider rules and named destinations`, async () => {
      initProxyConfig({ enabled: true, url: proxy, modelRules: [
        { pattern: `${entry.providerId}/*`, egress: 'proxy', endpoint: 'quota' },
      ], endpoints: [
        { id: 'main', name: 'main', url: proxy, primary: true },
        { id: 'quota', name: 'quota', url: namedProxy },
      ] });
      await runDslProbe(entry, opts(entry.providerId));
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, entry.url);
      assert.equal(calls[0].init.proxy, namedProxy);
      assert.equal(new Headers(calls[0].init.headers).get('authorization'),
        entry.auth === 'bearer' ? 'Bearer test-key' : entry.auth === 'bearer-bare' ? 'test-key' : null);
    });
  }

  it('DeepSeek is direct with no rule, a model-only rule, or an overriding direct rule', async () => {
    const entry = BUILTIN_QUOTA_DECLARATIONS.find((row) => row.providerId === 'deepseek')!;
    for (const modelRules of [[],
      [{ pattern: 'deepseek/deepseek-chat', egress: 'proxy' as const }],
      [{ pattern: 'deepseek/*', egress: 'proxy' as const }, { pattern: 'deepseek/*', egress: 'direct' as const }],
    ]) {
      initProxyConfig({ enabled: true, url: proxy, modelRules });
      await runDslProbe(entry, opts('deepseek'));
      assert.equal(calls.at(-1)!.init.proxy, undefined);
    }
    assert.equal(calls.length, 3);
  });

  it('operator DSL entries follow the same provider rules', async () => {
    const built = buildConfigEntry('custom', 0, {
      url: '/quota', windows: { form: 'static', windows: [{ name: 'Credits', used: { path: 'used' } }] },
    }, 'https://custom.example/v1', []);
    assert.ok(built.entry);
    initProxyConfig({ enabled: true, url: proxy, modelRules: [{ pattern: 'custom/*', egress: 'proxy' }] });
    await runDslProbe(built.entry, opts('custom'));
    assert.equal(calls[0].init.proxy, proxy);
  });

  it('a proxy rule with the proxy disabled refuses before any DeepSeek dial', async () => {
    initProxyConfig({ enabled: false, url: proxy, modelRules: [{ pattern: 'deepseek/*', egress: 'proxy' }] });
    const entry = BUILTIN_QUOTA_DECLARATIONS.find((row) => row.providerId === 'deepseek')!;
    const result = await runDslProbe(entry, opts('deepseek'));
    assert.equal(result.outcome.ok, false);
    assert.match(result.http?.detail ?? '', /Outbound proxy/);
    assert.equal(calls.length, 0);
  });

  it('every MiniMax regional fallback URL follows its provider rule', async () => {
    globalThis.fetch = (async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response('{}', { status: 500 });
    }) as typeof fetch;
    for (const provider of MINIMAX_ADAPTER.providerIds) {
      calls.length = 0;
      initProxyConfig({ enabled: true, url: proxy, modelRules: [{ pattern: `${provider}/*`, egress: 'proxy' }] });
      await MINIMAX_ADAPTER.probe({ providerId: provider, key: 'test-key' });
      assert.ok(calls.length >= 2);
      assert.ok(calls.every((call) => call.init.proxy === proxy));
    }
  });

  for (const declaresOrigins of [false, true]) {
    it(`injects provider transport into an adapter (origins: ${declaresOrigins})`, async () => {
      initProxyConfig({ enabled: true, url: proxy, modelRules: [{ pattern: 'plugin/*', egress: 'proxy' }] });
      const adapter: QuotaCodeAdapter = {
        id: 'test-plugin', providerIds: ['plugin'],
        ...(declaresOrigins ? { egressOrigins: () => ['https://plugin.example'] } : {}),
        async probe(ctx) {
          assert.ok(ctx.fetchImpl);
          await ctx.fetchImpl('https://plugin.example/quota');
          return { ok: false, reason: 'auth' };
        },
      };
      await probeCredential({ kind: 'adapter', adapter }, opts('plugin'));
      assert.equal(calls[0].init.proxy, proxy);
    });
  }

  it('preserves adapter Request data, abort signals and partial init overrides', async () => {
    initProxyConfig({ enabled: true, url: proxy, modelRules: [{ pattern: 'plugin/*', egress: 'proxy' }] });
    const controller = new AbortController();
    const request = new Request('https://plugin.example/quota', {
      method: 'POST', body: 'quota-body', headers: { Authorization: 'Bearer test-key' }, signal: controller.signal,
    });
    const doFetch = quotaFetchFor('plugin');
    await doFetch(request, { redirect: 'manual' });
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(new TextDecoder().decode(calls[0].init.body as ArrayBuffer), 'quota-body');
    assert.equal(new Headers(calls[0].init.headers).get('authorization'), 'Bearer test-key');
    assert.equal(calls[0].init.redirect, 'manual');
    controller.abort();
    assert.equal(calls[0].init.signal?.aborted, true);
    assert.equal(request.bodyUsed, false);
  });
});
