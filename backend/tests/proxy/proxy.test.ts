import { describe, expect, test, beforeEach, beforeAll, afterAll } from 'bun:test';
import { initProxyConfig, isLoopbackUrl, redactProxyUrl, resolveEgress, resolveProxyUrl, proxiedFetch, directFetch, fetchViaProxy } from '../../src/utils/proxy.js';
import { setTunDirectProxyUrlForTests, setTunUpstreamProxyUrlForTests } from '../../src/ingress-proxy/global-tun.js';
import { sanitizeProxyConfig } from '../../src/config/index.js';
import { PRIMARY_PROXY_TARGET } from '../../src/config/defaults.js';
import { ProxyConfig } from '../../src/config/types.js';
import { parse } from 'yaml';
import { renderMihomoConfig } from '../../src/egress-proxy/mihomo-config.js';
import { mihomoMixedAuthEntry, mihomoMixedProxyEndpoint, mihomoRouteAuthEntry, mihomoRouteProxyEndpoint } from '../../src/egress-proxy/mihomo-auth.js';

describe('isLoopbackUrl', () => {
  test('matches loopback hosts', () => {
    expect(isLoopbackUrl('http://localhost:49374/api')).toBe(true);
    expect(isLoopbackUrl('http://127.0.0.1:3000/v1')).toBe(true);
    expect(isLoopbackUrl('http://127.0.0.55:3000/v1')).toBe(true);
    expect(isLoopbackUrl('http://[::1]:3000/v1')).toBe(true);
    expect(isLoopbackUrl('http://app.localhost/v1')).toBe(true);
  });

  test('does not match public hosts (and tolerates garbage)', () => {
    expect(isLoopbackUrl('https://api.anthropic.com/v1/messages')).toBe(false);
    expect(isLoopbackUrl('https://openrouter.ai/api/v1/models')).toBe(false);
    expect(isLoopbackUrl('http://192.168.1.10:11434')).toBe(false);
    expect(isLoopbackUrl('not a url')).toBe(false);
  });
});

describe('mode-independent primary route', () => {
  test('the same primary target resolves to the URL primary and the Mihomo main group', () => {
    const caller = { provider: 'openai', model: 'gpt-test' };
    const routes = [{ pattern: 'openai/*', endpoint: PRIMARY_PROXY_TARGET }];
    initProxyConfig({ enabled: true, mode: 'url', endpoints: [
      { id: 'main', name: 'Office', url: 'http://main:8080', primary: true },
    ], routes } as ProxyConfig);
    const url = resolveEgress('https://api.openai.com/v1/x', caller);
    expect(url.mode === 'proxy' && url.url).toBe('http://main:8080');
    initProxyConfig({ enabled: true, mode: 'mihomo', routes,
      mihomo: { mixedPort: 7890, controllerPort: 9090, controllerSecret: 'secret', selectedGroup: 'MAIN' },
    } as ProxyConfig);
    const core = resolveEgress('https://api.openai.com/v1/x', caller);
    expect(core.mode === 'proxy' && core.url).toBe(mihomoRouteProxyEndpoint(7890, 'secret', 'MAIN').url);
    const rendered = renderMihomoConfig({ mixedPort: 7890, controllerPort: 9090, secret: 'secret', group: 'MAIN', routeGroups: [PRIMARY_PROXY_TARGET] });
    const doc = parse(rendered.yaml) as { authentication: string[]; rules: string[] };
    const credential = mihomoRouteAuthEntry('secret', 'MAIN');
    expect(doc.authentication).toContain(credential);
    expect(doc.rules).toContain(`IN-USER,${credential.split(':')[0]},MAIN`);
  });
});

describe('mihomo route targets resolve against the RENDERED groups', () => {
  const caller = { provider: 'openai', model: 'gpt-test' };

  test('an enabled custom group authenticates as that group', () => {
    initProxyConfig({
      enabled: true,
      mode: 'mihomo',
      routes: [{ pattern: 'openai/*', endpoint: 'Live' }],
      mihomo: {
        mixedPort: 7890, controllerPort: 9090, controllerSecret: 'secret', selectedGroup: 'MAIN',
        subscriptions: [{ id: 'sub-on', name: 'On', url: 'https://example.com/on' }],
        groups: [{ name: 'Live', type: 'select', use: ['sub-on'] }],
      },
    } as ProxyConfig);
    const verdict = resolveEgress('https://api.openai.com/v1/x', caller);
    expect(verdict.mode === 'proxy' && verdict.url).toBe(mihomoRouteProxyEndpoint(7890, 'secret', 'Live').url);
  });

  test('a group whose providers all come from disabled subscriptions is pruned by the renderer, so the route falls back to the mixed port', () => {
    initProxyConfig({
      enabled: true,
      mode: 'mihomo',
      routes: [{ pattern: 'openai/*', endpoint: 'Pruned' }],
      mihomo: {
        mixedPort: 7890, controllerPort: 9090, controllerSecret: 'secret', selectedGroup: 'MAIN',
        subscriptions: [{ id: 'sub-off', name: 'Off', url: 'https://example.com/off', enabled: false }],
        groups: [{ name: 'Pruned', type: 'select', use: ['sub-off'] }],
      },
    } as ProxyConfig);
    const verdict = resolveEgress('https://api.openai.com/v1/x', caller);
    expect(verdict.mode === 'proxy' && verdict.url).toBe(mihomoMixedProxyEndpoint(7890, 'secret').url);
  });
});

describe('resolveEgress verdict', () => {
  const anthropicCall = { provider: 'anthropic', model: 'claude-3-5-haiku-20241022' };

  beforeEach(() => initProxyConfig(undefined));

  test('every direct path names its cause (no silent `undefined`)', () => {
    expect(resolveEgress('https://api.anthropic.com/v1/messages', anthropicCall)).toEqual({
      mode: 'direct',
      reason: 'disabled',
    });
    initProxyConfig({ enabled: true, url: 'http://proxy:8080' } as ProxyConfig);
    expect(resolveEgress('https://api.anthropic.com/v1/messages', anthropicCall)).toEqual({
      mode: 'direct',
      reason: 'unlisted',
    });
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['other/*'] } as ProxyConfig);
    expect(resolveEgress('https://api.anthropic.com/v1/messages', anthropicCall)).toEqual({
      mode: 'direct',
      reason: 'unlisted',
    });
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['*'] } as ProxyConfig);
    expect(resolveEgress('https://api.anthropic.com/v1/messages')).toEqual({ mode: 'direct', reason: 'no-target' });
    expect(resolveEgress('http://127.0.0.1:11434/v1/chat', anthropicCall)).toEqual({
      mode: 'direct',
      reason: 'loopback',
    });
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['*'], excludes: ['anthropic/*'] } as ProxyConfig);
    expect(
      resolveEgress('https://api.anthropic.com/v1/messages', { provider: 'anthropic', model: 'claude-opus-4' })
    ).toEqual({ mode: 'direct', reason: 'exclude' });
  });

  test('a matched split answers the dialable endpoint and its display origin', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['anthropic/*'] } as ProxyConfig);
    expect(resolveEgress('https://api.anthropic.com/v1/messages', anthropicCall)).toEqual({
      mode: 'proxy',
      url: 'http://proxy:8080',
      origin: 'http://proxy:8080',
      reason: 'include',
    });
  });

  test('a credentialed endpoint never hides its credential in origin', () => {
    initProxyConfig({ enabled: true, url: 'http://user:pw@proxy:8080', includes: ['*'] } as ProxyConfig);
    const verdict = resolveEgress('https://api.anthropic.com/v1/messages', anthropicCall);
    expect(verdict.mode).toBe('proxy');
    if (verdict.mode !== 'proxy') throw new Error('unreachable');
    expect(verdict.url).toContain('pw');
    expect(verdict.origin).toBe('http://proxy:8080');
  });

  test('a SOCKS5 manual endpoint is accepted and its origin never leaks credentials', () => {
    initProxyConfig({ enabled: true, url: 'socks5://alice:secret@127.0.0.1:1080', includes: ['anthropic/*'] } as ProxyConfig);
    expect(resolveEgress('https://api.anthropic.com/v1/messages', anthropicCall)).toEqual({
      mode: 'proxy',
      url: 'socks5://alice:secret@127.0.0.1:1080',
      origin: 'socks5://127.0.0.1:1080',
      reason: 'include',
    });
    expect(redactProxyUrl('socks5://alice:secret@127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080');
    expect(redactProxyUrl('socks5h://[::1]:1080')).toBe('socks5h://[::1]:1080');
  });

  test('an unset endpoint is a misconfiguration, not an include verdict', () => {
    // `enabled` with no URL and no mihomo port: the split matched, but there is
    // nowhere to dial, so the answer is direct — and it is NOT reported as
    // `include`, which would tell a caller it holds a proxy it does not.
    initProxyConfig({ enabled: true, includes: ['*'] } as ProxyConfig);
    expect(resolveEgress('https://api.anthropic.com/v1/messages', anthropicCall)).toEqual({
      mode: 'direct',
      reason: 'no-endpoint',
      // The include DID match, so the operator demanded the proxy; `wantsProxy`
      // carries that intent even though there is no egress to report.
      wantsProxy: true,
    });
  });

  test('resolveProxyUrl is the projection of the verdict (one resolver, no drift)', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['anthropic/*'] } as ProxyConfig);
    const verdict = resolveEgress('https://api.anthropic.com/v1/messages', anthropicCall);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBe(
      verdict.mode === 'proxy' ? verdict.url : undefined
    );
  });

  describe('the plugin-level mode (ADR-0022 amendment)', () => {
    test("omitting it -- or 'inherit' -- reproduces the split exactly", () => {
      initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['other/*'] } as ProxyConfig);
      const follow = resolveEgress('https://api.anthropic.com/v1/messages', anthropicCall);
      expect(follow).toEqual({ mode: 'direct', reason: 'unlisted' });
      expect(resolveEgress('https://api.anthropic.com/v1/messages', anthropicCall, 'inherit')).toEqual(follow);
    });

    test("'proxy' reaches the operator's endpoint even when no include names the caller", () => {
      initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['other/*'] } as ProxyConfig);
      expect(resolveEgress('https://api.anthropic.com/v1/messages', anthropicCall, 'proxy')).toEqual({
        mode: 'proxy',
        url: 'http://proxy:8080',
        origin: 'http://proxy:8080',
        reason: 'plugin',
      });
    });

    test("'direct' goes direct and says the plugin decided it", () => {
      initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['anthropic/*'] } as ProxyConfig);
      expect(resolveEgress('https://api.anthropic.com/v1/messages', anthropicCall, 'direct')).toEqual({
        mode: 'direct',
        reason: 'plugin',
      });
    });

    test("'proxy' with no usable endpoint is a refusal, not a fallback", () => {
      // Direct dialing here would put the operator's real address on traffic
      // they asked to proxy. `wantsProxy` marks the demand for report-only
      // callers; `proxiedFetch` turns it into a 502.
      initProxyConfig(undefined);
      expect(resolveEgress('https://api.anthropic.com/v1/messages', anthropicCall, 'proxy')).toEqual({
        mode: 'direct',
        reason: 'no-endpoint',
        wantsProxy: true,
      });
      initProxyConfig({ enabled: false, url: 'http://proxy:8080', includes: ['*'] } as ProxyConfig);
      expect(resolveEgress('https://api.anthropic.com/v1/messages', anthropicCall, 'proxy').reason).toBe('no-endpoint');
    });

    test('loopback keeps its cycle guard whatever the mode says', () => {
      initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['*'] } as ProxyConfig);
      expect(resolveEgress('http://127.0.0.1:11434/v1/chat', anthropicCall, 'proxy')).toEqual({
        mode: 'direct',
        reason: 'loopback',
      });
    });
  });
});

describe('resolveProxyUrl', () => {
  const anthropicCall = { provider: 'anthropic', model: 'claude-3-5-haiku-20241022' };
  const deepseekCall = { provider: 'deepseek', model: 'deepseek-chat' };
  const openaiCall = { provider: 'openai', model: 'gpt-4o-mini' };

  beforeEach(() => initProxyConfig(undefined));

  test('no config / no url configured = direct', () => {
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBeUndefined();
    initProxyConfig({});
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBeUndefined();
    initProxyConfig({ url: '  ' });
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages')).toBeUndefined();
  });

  test('include allowlist applies to model calls; unlisted infra syncs stay direct', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['*'] } as ProxyConfig);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBe('http://proxy:8080');
    expect(resolveProxyUrl('https://api.deepseek.com/v1/chat/completions', deepseekCall)).toBe('http://proxy:8080');
    // No provider/model target to match against: `*` still can't authorize it.
    expect(resolveProxyUrl('https://models.dev/api.json')).toBeUndefined();
  });

  test('proxy is OFF by default (enabled unset/false), even with url configured', () => {
    initProxyConfig({ url: 'http://proxy:8080' } as ProxyConfig);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBeUndefined();
    expect(resolveProxyUrl('https://models.dev/api.json')).toBeUndefined();
    initProxyConfig({ enabled: false, url: 'http://proxy:8080' } as ProxyConfig);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBeUndefined();
  });

  test('enabled=true with NO include rules is direct (nothing configured, nothing proxied)', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy:8080' } as ProxyConfig);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBeUndefined();
    expect(resolveProxyUrl('https://models.dev/api.json')).toBeUndefined();
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: [] } as ProxyConfig);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBeUndefined();
    // A call with no provider/model target (catalog/logo sync) is direct too.
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['anthropic/*'] } as ProxyConfig);
    expect(resolveProxyUrl('https://models.dev/api.json')).toBeUndefined();
  });

  test('loopback targets are never proxied even with a global proxy', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy:8080' } as ProxyConfig);
    expect(resolveProxyUrl('http://127.0.0.1:49374/api/provider')).toBeUndefined();
    expect(resolveProxyUrl('http://localhost:11434/v1/chat/completions', { provider: 'ollama', model: 'llama3' })).toBeUndefined();
  });

  test('provider-level pattern (provider/*) matches every model of that provider', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['anthropic/*'] } as ProxyConfig);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBe('http://proxy:8080');
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', { provider: 'anthropic', model: 'claude-opus-4' })).toBe('http://proxy:8080');
    expect(resolveProxyUrl('https://api.deepseek.com/v1/chat/completions', deepseekCall)).toBeUndefined();
  });

  test('model-level patterns: */model-* across providers and bare model-* on the id', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['*/claude-*'] } as ProxyConfig);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBe('http://proxy:8080');
    expect(resolveProxyUrl('https://api.deepseek.com/v1/chat/completions', deepseekCall)).toBeUndefined();

    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['claude-*'] } as ProxyConfig);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBe('http://proxy:8080');
  });

  test('bare provider name (no wildcard) works via composite substring', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['anthropic'] } as ProxyConfig);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBe('http://proxy:8080');
    expect(resolveProxyUrl('https://api.deepseek.com/v1/chat/completions', deepseekCall)).toBeUndefined();
  });

  test('excludes force direct even when an include rule matches', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['*'], excludes: ['deepseek/*', 'gpt-4o-mini'] } as ProxyConfig);
    expect(resolveProxyUrl('https://api.deepseek.com/v1/chat/completions', deepseekCall)).toBeUndefined();
    expect(resolveProxyUrl('https://api.openai.com/v1/chat/completions', openaiCall)).toBeUndefined();
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBe('http://proxy:8080');
  });

  test('both lists set: excludes checked first, includes gate the rest', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['anthropic/*'], excludes: ['*/claude-opus-*'] } as ProxyConfig);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', { provider: 'anthropic', model: 'claude-3-5-haiku' })).toBe('http://proxy:8080');
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', { provider: 'anthropic', model: 'claude-opus-4-1' })).toBeUndefined();
    expect(resolveProxyUrl('https://api.openai.com/v1/chat/completions', openaiCall)).toBeUndefined();
  });

  test('non-empty includes list sends unlisted infra calls (catalog sync) direct', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['anthropic/*'] } as ProxyConfig);
    expect(resolveProxyUrl('https://models.dev/api.json')).toBeUndefined();
    expect(resolveProxyUrl('https://openrouter.ai/api/v1/models')).toBeUndefined();
  });

  test('excludes alone proxy nothing — the include allowlist is the gate', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', excludes: ['deepseek/*'] } as ProxyConfig);
    expect(resolveProxyUrl('https://models.dev/api.json')).toBeUndefined();
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBeUndefined();
  });

  test('routing judge participates via its own provider/model', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['openrouter/*'] } as ProxyConfig);
    expect(resolveProxyUrl('https://openrouter.ai/api/v1/chat/completions', { provider: 'openrouter', model: 'mistral-7b' })).toBe('http://proxy:8080');
    // The routing judge rides the native System One wire, not a vendor SDK call.
    expect(resolveProxyUrl('https://api.typesafe.ai/v1/systemone', { provider: 'typesafe', model: 'typesafe/jev' })).toBeUndefined();
  });

  test('invalid proxy.url falls back to direct (warn, never throw)', () => {
    initProxyConfig({ enabled: true, url: 'not a url' } as ProxyConfig);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBeUndefined();
    initProxyConfig({ enabled: true, url: 'ftp://127.0.0.1:1080' } as ProxyConfig);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBeUndefined();
  });

  test('mihomo mode uses the loopback mixed port and still honors includes, excludes and loopback', () => {
    initProxyConfig({
      enabled: true,
      mode: 'mihomo',
      url: 'http://proxy.example:8080',
      includes: ['anthropic/*', 'openrouter/*'],
      mihomo: { mixedPort: 7897, controllerPort: 9097 },
      excludes: ['deepseek/*'],
    } as ProxyConfig);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBe('http://127.0.0.1:7897');
    expect(resolveProxyUrl('https://api.deepseek.com/v1/chat/completions', deepseekCall)).toBeUndefined();
    expect(resolveProxyUrl('https://example.test/v1/chat', { provider: 'other', model: 'x' })).toBeUndefined();
    expect(resolveProxyUrl('http://127.0.0.1:9097/proxies')).toBeUndefined();
  });

  test('manual mode is unchanged when mode is omitted', () => {
    initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['anthropic/*'] } as ProxyConfig);
    expect(resolveProxyUrl('https://api.anthropic.com/v1/messages', anthropicCall)).toBe('http://proxy:8080');
    expect(resolveProxyUrl('https://api.deepseek.com/v1/chat/completions', deepseekCall)).toBeUndefined();
  });

  /**
   * A model-less call (quota read, catalog pull, sign-in exchange) carries only
   * `{ provider }` — there is no model dimension to match against. `provider/*`
   * is the natural way to write "everything under this provider", and before
   * the `provider/` target existed it matched inference ONLY, silently leaving
   * the same provider's quota and sign-in traffic direct. These cases pin the
   * whole-provider reading without weakening the model-scoped one.
   */
  describe('provider-scoped patterns reach model-less calls', () => {
    test('`provider/*` matches a call that has only a provider', () => {
      initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['qoder-work/*'] } as ProxyConfig);
      expect(resolveProxyUrl('https://openapi.qoder.sh/api/v2/quota/usage', { provider: 'qoder-work' })).toBe(
        'http://proxy:8080'
      );
      // ...and still matches the model-carrying form of the same provider.
      expect(
        resolveProxyUrl('https://openapi.qoder.sh/algo', { provider: 'qoder-work', model: 'kimi-k2' })
      ).toBe('http://proxy:8080');
    });

    test('a bare `provider` (no `/`) also matches a model-less call', () => {
      initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['workbuddy'] } as ProxyConfig);
      expect(resolveProxyUrl('https://api.workbuddy.example/v3/config', { provider: 'workbuddy' })).toBe(
        'http://proxy:8080'
      );
    });

    test('a MODEL-scoped pattern never matches a model-less call', () => {
      // There is no model to test, so requiring one to match would be a guess.
      // `workbuddy/gpt-*` proxying the whole provider would be a regression.
      initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['workbuddy/gpt-*'] } as ProxyConfig);
      expect(resolveProxyUrl('https://api.workbuddy.example/v3/config', { provider: 'workbuddy' })).toBeUndefined();
      expect(
        resolveProxyUrl('https://api.workbuddy.example/v1/chat', { provider: 'workbuddy', model: 'gpt-5' })
      ).toBe('http://proxy:8080');
      expect(
        resolveProxyUrl('https://api.workbuddy.example/v1/chat', { provider: 'workbuddy', model: 'claude-sonnet-4' })
      ).toBeUndefined();
    });

    test('a sibling provider with the same prefix is still excluded', () => {
      // `qoder-work/*` must not swallow `qoder-work-cn`: the prefix target is
      // `qoder-work/`, and `qoder-work-cn/` does not equal it.
      initProxyConfig({ enabled: true, url: 'http://proxy:8080', includes: ['qoder-work/*'] } as ProxyConfig);
      expect(resolveProxyUrl('https://openapi.qoder.com.cn/api/v2/quota/usage', { provider: 'qoder-work-cn' })).toBeUndefined();
    });

    test('excludes still win for a model-less call', () => {
      initProxyConfig({
        enabled: true,
        url: 'http://proxy:8080',
        includes: ['*'],
        excludes: ['qoder-work'],
      } as ProxyConfig);
      expect(resolveProxyUrl('https://openapi.qoder.sh/api/v2/quota/usage', { provider: 'qoder-work' })).toBeUndefined();
    });
  });
});

describe('TUN-safe gateway fetch', () => {
  const originalFetch = globalThis.fetch;
  let seenProxy: string | undefined;

  beforeEach(() => {
    seenProxy = undefined;
    globalThis.fetch = (async (_input: any, init?: any) => {
      seenProxy = init?.proxy;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    setTunDirectProxyUrlForTests('http://ocr:pw@127.0.0.1:4666');
    setTunUpstreamProxyUrlForTests('http://ocr:pw@127.0.0.1:4667');
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
    setTunDirectProxyUrlForTests(undefined);
    setTunUpstreamProxyUrlForTests(undefined);
  });

  test('a direct gateway call uses the sealed DIRECT listener', async () => {
    await directFetch('http://example.test/resource');
    expect(seenProxy).toBe('http://ocr:pw@127.0.0.1:4666');
  });

  test('a remote manual proxy first hop is rewritten to the sealed upstream listener', async () => {
    await fetchViaProxy('http://example.test/resource', {}, 'http://user:pw@remote-proxy.test:8080');
    expect(seenProxy).toBe('http://ocr:pw@127.0.0.1:4667');
  });

  test('loopback stays on a literal local dial', async () => {
    await directFetch('http://127.0.0.1:4555/health');
    expect(seenProxy).toBeUndefined();
  });

  test('a missing upstream listener refuses instead of dialing the remote proxy', async () => {
    setTunUpstreamProxyUrlForTests(null);
    await expect(fetchViaProxy('http://example.test', {}, 'http://remote-proxy.test:8080')).rejects.toThrow(/sealed upstream/);
    expect(seenProxy).toBeUndefined();
  });
});

describe('proxiedFetch against an authenticated mock proxy', () => {
  const EXPECTED = 'Basic ' + Buffer.from('alice:secret').toString('base64');
  let listener: any;
  let seen: Array<{ firstLine: string; auth: string | null }> = [];

  beforeAll(() => {
    listener = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data(socket: any, data: any) {
          const text = data.toString('utf8');
          const firstLine = text.split('\r\n')[0] || '';
          const auth = /proxy-authorization:\s*(.*)/i.exec(text)?.[1]?.trim() || null;
          seen.push({ firstLine, auth });
          if (firstLine.startsWith('CONNECT')) {
            socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
            setTimeout(() => socket.end(), 200);
          } else if (/^(GET|POST)/.test(firstLine)) {
            socket.write(
              auth === EXPECTED
                ? 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 16\r\nConnection: close\r\n\r\n{"proxied":true}'
                : 'HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
            );
          }
        },
      },
    });
  });

  afterAll(() => listener?.stop(true));
  beforeEach(() => initProxyConfig(undefined));

  test('user:pass@ in proxy.url → Proxy-Authorization sent, proxied response passes through', async () => {
    initProxyConfig({ enabled: true, url: `http://alice:secret@127.0.0.1:${listener.port}`, includes: ['*'] } as ProxyConfig);
    const res = await proxiedFetch('http://192.0.2.1:9/x', {}, { provider: 'fixture', model: 'm' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ proxied: true });
    expect(seen.at(-1)!.auth).toBe(EXPECTED);
  });

  test('no credentials → upstream 407 surfaces to the caller', async () => {
    initProxyConfig({ enabled: true, url: `http://127.0.0.1:${listener.port}`, includes: ['*'] } as ProxyConfig);
    const res = await proxiedFetch('http://192.0.2.1:9/x', {}, { provider: 'fixture', model: 'm' });
    expect(res.status).toBe(407);
  });

  test('CONNECT (https target) carries Proxy-Authorization too', async () => {
    initProxyConfig({ enabled: true, url: `http://alice:secret@127.0.0.1:${listener.port}`, includes: ['*'] } as ProxyConfig);
    await proxiedFetch('https://192.0.2.1:9/x', { signal: AbortSignal.timeout(4000) }, { provider: 'fixture', model: 'm' }).catch(() => undefined);
    expect(seen.some(s => s.firstLine.startsWith('CONNECT') && s.auth === EXPECTED)).toBe(true);
  });
});

// ADR-0022 amendment 2026-12-28: manual multi-endpoint + per-model routes.
// These are pure resolver/sanitizer unit tests — no network. The config domain
// is independent of mihomo (endpoints/routes never feed the core config), and
// each endpoint carries its own credentials in the URL userinfo.
describe('proxy.endpoints / proxy.routes (ADR-0022 amendment)', () => {
  beforeEach(() => initProxyConfig(undefined));
  const anthropic = { provider: 'anthropic', model: 'claude-opus-4' };
  const openai = { provider: 'openai', model: 'gpt-4o' };

  describe('sanitizeEndpoints', () => {
    test('absent/empty/junk → undefined so legacy proxy.url round-trips', () => {
      expect(sanitizeProxyConfig({ enabled: true, url: 'http://p:8080' }).endpoints).toBeUndefined();
      expect(sanitizeProxyConfig({ enabled: true, endpoints: [] }).endpoints).toBeUndefined();
      expect(sanitizeProxyConfig({ enabled: true, endpoints: [{ id: 'bad id!', name: 'x', url: 'http://p' }] }).endpoints).toBeUndefined();
    });

    test('drops duplicate ids, duplicate names and bad-scheme urls', () => {
      const out = sanitizeProxyConfig({
        endpoints: [
          { id: 'a', name: 'alpha', url: 'http://a:8080' },
          { id: 'a', name: 'dup-id', url: 'http://b:8080' }, // dup id → drop
          { id: 'c', name: 'alpha', url: 'http://c:8080' }, // dup name → drop
          { id: 'd', name: 'delta', url: 'ftp://d:21' },     // bad scheme → drop
          { id: 'e', name: 'echo', url: 'socks5://e:1080' },
        ],
      }).endpoints!;
      expect(out.map((e) => e.name)).toEqual(['alpha', 'echo']);
    });

    // Shared namespace (ADR-0022 amendment): `proxy.routes[].endpoint` is one
    // token across modes, so one name — any case — must never name two rows.
    test('name dedupe is case-insensitive: one token can never name two endpoints', () => {
      const out = sanitizeProxyConfig({
        endpoints: [
          { id: 'a', name: 'Tokyo', url: 'http://a:8080' },
          { id: 'b', name: 'tokyo', url: 'http://b:8080' },   // same token, other case → drop
          { id: 'c', name: 'TOKYO', url: 'http://c:8080' },   // ditto
          { id: 'd', name: 'Tokyo-2', url: 'http://d:8080' }, // distinct token → keep
        ],
      }).endpoints!;
      expect(out.map((e) => e.name)).toEqual(['Tokyo', 'Tokyo-2']);
    });

    // The charset is a WRITE gate (console routes). Loading a config that
    // already has a free-form name on disk must stay a no-op, otherwise an
    // operator's existing rows would silently vanish on the next read.
    test('legacy out-of-charset names survive a load untouched (grandfathered)', () => {
      const out = sanitizeProxyConfig({
        endpoints: [
          { id: 'a', name: '东京出口', url: 'http://a:8080' },
          { id: 'b', name: 'Bad Name!', url: 'http://b:8080' },
        ],
      }).endpoints!;
      expect(out.map((e) => e.name)).toEqual(['东京出口', 'Bad Name!']);
      expect(out.filter((e) => e.primary).map((e) => e.name)).toEqual(['东京出口']);
    });

    test('exactly one primary: first marked wins; if none marked, first row', () => {
      const firstMarked = sanitizeProxyConfig({
        endpoints: [
          { id: 'a', name: 'alpha', url: 'http://a:8080', primary: true },
          { id: 'b', name: 'beta', url: 'http://b:8080', primary: true },
        ],
      }).endpoints!;
      expect(firstMarked.filter((e) => e.primary).map((e) => e.name)).toEqual(['alpha']);

      const noneMarked = sanitizeProxyConfig({
        endpoints: [
          { id: 'a', name: 'alpha', url: 'http://a:8080' },
          { id: 'b', name: 'beta', url: 'http://b:8080' },
        ],
      }).endpoints!;
      expect(noneMarked.filter((e) => e.primary).map((e) => e.name)).toEqual(['alpha']);
    });
  });

  describe('model rule conversion', () => {
    test('drops invalid routes and preserves effective route order', () => {
      expect(sanitizeProxyConfig({ routes: [] }).modelRules).toEqual([]);
      const out = sanitizeProxyConfig({
        routes: [
          { pattern: 'anthropic/*', endpoint: 'alpha' },
          { pattern: '', endpoint: 'beta' },
          { pattern: 'openai/*', endpoint: '' },
          { pattern: 'anthropic/*', endpoint: 'alpha' }, // dup → drop
          { pattern: 'anthropic/*', endpoint: 'beta' },  // same pattern, diff endpoint → keep
        ],
      }).modelRules!;
      expect(out).toEqual([
        { pattern: 'anthropic/*', egress: 'proxy', endpoint: 'alpha' },
        { pattern: 'anthropic/*', egress: 'proxy', endpoint: 'beta' },
      ]);
    });
  });

  describe('resolveEgress with endpoints + routes', () => {
    const endpoints = (cfg: ProxyConfig) => initProxyConfig(cfg);

    test('a plain include resolves to the primary endpoint (endpoints supersede proxy.url)', () => {
      endpoints({
        enabled: true,
        url: 'http://legacy:8080',
        endpoints: [
          { id: 'a', name: 'alpha', url: 'http://alpha:8080', primary: true },
          { id: 'b', name: 'beta', url: 'http://beta:8080' },
        ],
        includes: ['anthropic/*'],
      } as ProxyConfig);
      expect(resolveEgress('https://api.anthropic.com/v1/x', anthropic)).toEqual({
        mode: 'proxy', url: 'http://alpha:8080', origin: 'http://alpha:8080', reason: 'include',
      });
    });

    test('a route hit authorizes the proxy AND refines to the NAMED endpoint', () => {
      endpoints({
        enabled: true,
        endpoints: [
          { id: 'a', name: 'alpha', url: 'http://alpha:8080', primary: true },
          { id: 'b', name: 'beta', url: 'socks5://beta:1080' },
        ],
        routes: [{ pattern: 'openai/*', endpoint: 'beta' }],
      } as ProxyConfig);
      expect(resolveEgress('https://api.openai.com/v1/x', openai)).toEqual({
        mode: 'proxy', url: 'socks5://beta:1080', origin: 'socks5://beta:1080', reason: 'include',
      });
    });

    // Route-target matching is case-insensitive in url mode too, mirroring
    // `mihomoGroupEndpoint`, so the same route token means the same thing in
    // both modes (shared namespace, ADR-0022 amendment).
    test('a route target matches its endpoint name case-INSENSITIVELY', () => {
      endpoints({
        enabled: true,
        endpoints: [
          { id: 'a', name: 'Alpha', url: 'http://alpha:8080', primary: true },
          { id: 'b', name: 'Beta-One', url: 'http://beta:8080' },
        ],
        routes: [{ pattern: 'openai/*', endpoint: 'BETA-ONE' }],
      } as ProxyConfig);
      expect(resolveEgress('https://api.openai.com/v1/x', openai)).toEqual({
        mode: 'proxy', url: 'http://beta:8080', origin: 'http://beta:8080', reason: 'include',
      });
    });

    test('a grandfathered CJK endpoint name still resolves at dial time', () => {
      endpoints({
        enabled: true,
        endpoints: [
          { id: 'a', name: '东京出口', url: 'http://tokyo:8080', primary: true },
        ],
        routes: [{ pattern: 'openai/*', endpoint: '东京出口' }],
      } as unknown as ProxyConfig);
      expect(resolveEgress('https://api.openai.com/v1/x', openai)).toEqual({
        mode: 'proxy', url: 'http://tokyo:8080', origin: 'http://tokyo:8080', reason: 'include',
      });
    });

    test('a route hit counts as an include-match even when includes is empty', () => {
      endpoints({
        enabled: true,
        endpoints: [{ id: 'a', name: 'alpha', url: 'http://alpha:8080', primary: true }],
        routes: [{ pattern: 'openai/*', endpoint: 'alpha' }],
      } as ProxyConfig);
      expect(resolveEgress('https://api.openai.com/v1/x', openai).mode).toBe('proxy');
      // a non-matching caller is unlisted (routes is the only list)
      expect(resolveEgress('https://api.anthropic.com/v1/x', anthropic)).toEqual({ mode: 'direct', reason: 'unlisted' });
    });

    test('a route with a dangling endpoint name falls back to the primary', () => {
      endpoints({
        enabled: true,
        endpoints: [{ id: 'a', name: 'alpha', url: 'http://alpha:8080', primary: true }],
        routes: [{ pattern: 'openai/*', endpoint: 'ghost' }], // no such endpoint
      } as ProxyConfig);
      expect(resolveEgress('https://api.openai.com/v1/x', openai)).toEqual({
        mode: 'proxy', url: 'http://alpha:8080', origin: 'http://alpha:8080', reason: 'include',
      });
    });

    test('excludes win over a route (route never overrides a force-direct)', () => {
      endpoints({
        enabled: true,
        endpoints: [{ id: 'a', name: 'alpha', url: 'http://alpha:8080', primary: true }],
        routes: [{ pattern: 'openai/*', endpoint: 'alpha' }],
        excludes: ['openai/*'],
      } as ProxyConfig);
      expect(resolveEgress('https://api.openai.com/v1/x', openai)).toEqual({ mode: 'direct', reason: 'exclude' });
    });

    test('per-endpoint credentials survive into the verdict url, origin stays clean', () => {
      endpoints({
        enabled: true,
        endpoints: [
          { id: 'a', name: 'alpha', url: 'http://alice:pw-a@alpha:8080', primary: true },
          { id: 'b', name: 'beta', url: 'socks5://bob:pw-b@beta:1080' },
        ],
        includes: ['anthropic/*'],
        routes: [{ pattern: 'openai/*', endpoint: 'beta' }],
      } as ProxyConfig);
      const v = resolveEgress('https://api.openai.com/v1/x', openai);
      expect(v.mode).toBe('proxy');
      if (v.mode !== 'proxy') throw new Error('unreachable');
      expect(v.url).toBe('socks5://bob:pw-b@beta:1080'); // credential reaches the dialer
      expect(v.origin).toBe('socks5://beta:1080');         // display form strips userinfo
      // primary endpoint keeps its OWN credential distinct
      const p = resolveEgress('https://api.anthropic.com/v1/x', anthropic);
      if (p.mode !== 'proxy') throw new Error('unreachable');
      expect(p.url).toBe('http://alice:pw-a@alpha:8080');
    });
  });

  describe('mihomo-mode route targets ride the mixed port with per-group credentials', () => {
    const secret = 'controller-secret-value';
    const mihomo = {
      enabled: true,
      mixedPort: 7890,
      controllerPort: 9090,
      controllerSecret: secret,
      selectedGroup: 'MAIN',
      // A renderable group: the renderer prunes an empty group, and the route
      // resolver follows the rendered set (shared `resolveRenderableGroups`).
      groups: [{ name: 'Asia', type: 'select', proxies: ['DIRECT'] }],
    };
    const mihomoCfg = {
      enabled: true,
      mode: 'mihomo',
      mihomo,
      routes: [
        { pattern: 'openai/*', endpoint: 'asia' },
        { pattern: 'anthropic/*', endpoint: 'PROXY' },
      ],
    } as unknown as ProxyConfig;

    test('a custom group name resolves case-insensitively to the per-group route credential', () => {
      initProxyConfig(mihomoCfg);
      expect(resolveEgress('https://api.openai.com/v1/x', openai)).toEqual({
        mode: 'proxy',
        url: mihomoRouteProxyEndpoint(7890, secret, 'Asia').url,
        origin: 'http://127.0.0.1:7890',
        reason: 'include',
      });
    });

    test('the same Unicode route target resolves in both modes', () => {
      const name = '🇯🇵 东京 / Japan #1';
      const routes = [{ pattern: 'openai/*', endpoint: name }];
      initProxyConfig({ enabled: true, mode: 'url', endpoints: [
        { id: 'tokyo', name, url: 'http://127.0.0.1:8080', primary: true },
      ], routes } as ProxyConfig);
      const urlMode = resolveEgress('https://api.openai.com/v1/x', openai);
      expect(urlMode.mode === 'proxy' && urlMode.url).toBe('http://127.0.0.1:8080');
      initProxyConfig({ ...mihomoCfg, mihomo: { ...mihomo, groups: [{ name, type: 'select', proxies: ['DIRECT'] }] }, routes } as unknown as ProxyConfig);
      const coreMode = resolveEgress('https://api.openai.com/v1/x', openai);
      expect(coreMode.mode === 'proxy' && coreMode.url).toBe(mihomoRouteProxyEndpoint(7890, secret, name).url);
    });

    test('symbolic PROXY and the main group name both ride the main-group route user', () => {
      const expected = `http://${mihomoRouteAuthEntry(secret, 'MAIN')}@127.0.0.1:7890`;
      initProxyConfig(mihomoCfg);
      const symbolic = resolveEgress('https://api.anthropic.com/v1/x', anthropic);
      expect(symbolic.mode === 'proxy' && symbolic.url).toBe(expected);
      initProxyConfig({ ...mihomoCfg, routes: [{ pattern: 'anthropic/*', endpoint: 'main' }] } as unknown as ProxyConfig);
      const byName = resolveEgress('https://api.anthropic.com/v1/x', anthropic);
      expect(byName.mode === 'proxy' && byName.url).toBe(expected);
    });

    test('a plain include keeps the base mixed credential; a dangling group falls back to it too', () => {
      initProxyConfig({
        ...mihomoCfg,
        includes: ['anthropic/*'],
        routes: [{ pattern: 'openai/*', endpoint: 'GONE' }],
      } as unknown as ProxyConfig);
      const base = `http://${mihomoMixedAuthEntry(secret)}@127.0.0.1:7890`;
      const plain = resolveEgress('https://api.anthropic.com/v1/x', anthropic);
      expect(plain.mode === 'proxy' && plain.url).toBe(base);
      const dangling = resolveEgress('https://api.openai.com/v1/x', openai);
      expect(dangling.mode === 'proxy' && dangling.url).toBe(base);
    });

    test('renderer and resolver derive the same credential from the same secret + group', () => {
      // Credential parity: the verdict's userinfo must be an authentication
      // entry the generated core config actually declares for that group.
      const rendered = renderMihomoConfig({
        mixedPort: 7890,
        controllerPort: 9090,
        secret,
        group: 'MAIN',
        manualNodes: [{ id: 'n1', name: 'HK', type: 'trojan', server: 'h.example', port: 443, password: 'p' }],
        groups: [{ name: 'Asia', type: 'select', proxies: ['HK'] }],
        routeGroups: ['asia', 'PROXY'],
      });
      const doc = parse(rendered.yaml) as { authentication: string[]; rules: string[] };
      initProxyConfig(mihomoCfg);
      for (const [target, caller] of [['Asia', openai], ['MAIN', anthropic]] as const) {
        const v = resolveEgress(`https://api.${caller.provider}.com/v1/x`, caller);
        if (v.mode !== 'proxy') throw new Error('expected a proxy verdict');
        const cred = v.url.slice('http://'.length, v.url.lastIndexOf('@'));
        expect(doc.authentication).toContain(cred);
        expect(doc.rules).toContain(`IN-USER,${cred.split(':')[0]},${target}`);
      }
    });

    test('an unusable mixed port refuses the dial instead of silently going direct', () => {
      initProxyConfig({ ...mihomoCfg, mihomo: { ...mihomo, mixedPort: 9090 } } as unknown as ProxyConfig);
      expect(resolveEgress('https://api.openai.com/v1/x', openai)).toEqual({
        mode: 'direct', reason: 'no-endpoint', wantsProxy: true,
      });
    });
  });
});
