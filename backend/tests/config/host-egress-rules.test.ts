import { describe, expect, test } from 'bun:test';
import { mergeProxyConfig, sanitizeProxyConfig } from '../../src/config/index.js';
import { hostOfTarget, matchHostEgressRule } from '../../src/config/host-egress-rules.js';
import { renderMihomoConfig } from '../../src/egress-proxy/mihomo-config.js';
import { hostDialChoice, initProxyConfig, resolveEgress } from '../../src/utils/proxy.js';
import { resolveConnectEgressFrom, resolveDialEgressFrom } from '../../src/ingress-proxy/egress.js';

const vendor = { provider: 'vendor', model: 'chat' };

describe('host egress rules', () => {
  test('hostOfTarget extracts bare hostnames including IPv6 and ports', () => {
    expect(hostOfTarget('https://API.OpenAI.com:8443/v1/chat')).toBe('api.openai.com');
    expect(hostOfTarget('https://[2001:db8::1]:8443/v1')).toBe('2001:db8::1');
    expect(hostOfTarget('api.openai.com:443')).toBe('api.openai.com');
    expect(hostOfTarget('[2001:db8::1]:443')).toBe('2001:db8::1');
    expect(hostOfTarget('[::1]')).toBe('::1');
    expect(hostOfTarget('2001:db8:0:0:0:0:0:1')).toBe('2001:db8:0:0:0:0:0:1');
    expect(hostOfTarget('   ')).toBe('');
  });

  test('patterns without wildcards match the hostname exactly (no substring leaks)', () => {
    const rules = [
      { pattern: 'ai.com', egress: 'direct' as const },
      { pattern: 'api.openai.com', egress: 'proxy' as const, endpoint: 'HK' },
      { pattern: '*.anthropic.com', egress: 'proxy' as const, endpoint: 'US' },
    ];
    expect(matchHostEgressRule('ai.com', rules)).toEqual({ pattern: 'ai.com', egress: 'direct' });
    expect(matchHostEgressRule('api.openai.com', rules)).toEqual({ pattern: 'api.openai.com', egress: 'proxy', endpoint: 'HK' });
    expect(matchHostEgressRule('api.openai.com.evil.com', rules)).toBeUndefined();
    expect(matchHostEgressRule('api.anthropic.com', rules)).toEqual({ pattern: '*.anthropic.com', egress: 'proxy', endpoint: 'US' });
    expect(matchHostEgressRule('anthropic.com', rules)).toBeUndefined();
  });

  test('direct host rules win regardless of position; proxy rules match in stored order', () => {
    const rules = [
      { pattern: '*.example.com', egress: 'proxy' as const, endpoint: 'First' },
      { pattern: 'api.example.com', egress: 'proxy' as const, endpoint: 'Second' },
      { pattern: 'internal.example.com', egress: 'direct' as const },
    ];
    expect(matchHostEgressRule('internal.example.com', rules)).toEqual({ pattern: 'internal.example.com', egress: 'direct' });
    expect(matchHostEgressRule('api.example.com', rules)).toEqual({ pattern: '*.example.com', egress: 'proxy', endpoint: 'First' });
    expect(matchHostEgressRule('other.test', rules)).toBeUndefined();
  });

  test('a proxied model call follows the matching host group', () => {
    initProxyConfig({
      enabled: true, mode: 'url',
      endpoints: [
        { id: 'a', name: 'Main', url: 'http://main.example:8080', primary: true },
        { id: 'b', name: 'HK', url: 'http://hk.example:8080' },
      ],
      modelRules: [{ pattern: 'vendor/*', egress: 'proxy', endpoint: '@ocr,primary' }],
      hostRules: [{ pattern: 'api.openai.com', egress: 'proxy', endpoint: 'HK' }],
    });
    expect(resolveEgress('https://api.openai.com/v1/chat', vendor)).toMatchObject({ mode: 'proxy', origin: 'http://hk.example:8080' });
    expect(resolveEgress('https://api.anthropic.com/v1/messages', vendor)).toMatchObject({ mode: 'proxy', origin: 'http://main.example:8080' });
  });

  test('a host direct rule wins over a model proxy rule even when proxy is disabled', () => {
    initProxyConfig({
      enabled: false, mode: 'url', url: 'http://main.example:8080',
      modelRules: [{ pattern: 'vendor/*', egress: 'proxy' }],
      hostRules: [{ pattern: '*.internal.test', egress: 'direct' }],
    });
    expect(resolveEgress('https://models.internal.test/v1', vendor)).toEqual({ mode: 'direct', reason: 'host-exclude' });
    expect(resolveEgress('https://api.external.test/v1', vendor)).toEqual({ mode: 'direct', reason: 'no-endpoint', wantsProxy: true });
  });

  test('plugin explicit proxy demand honors both host direct and host proxy rules', () => {
    initProxyConfig({
      enabled: true, mode: 'url',
      endpoints: [
        { id: 'a', name: 'Main', url: 'http://main.example:8080', primary: true },
        { id: 'b', name: 'HK', url: 'http://hk.example:8080' },
      ],
      hostRules: [
        { pattern: '*.internal.test', egress: 'direct' },
        { pattern: 'api.openai.com', egress: 'proxy', endpoint: 'HK' },
      ],
    });
    expect(resolveEgress('https://auth.internal.test/token', undefined, 'proxy')).toEqual({ mode: 'direct', reason: 'host-exclude' });
    expect(resolveEgress('https://api.openai.com/v1/chat', undefined, 'proxy')).toMatchObject({
      mode: 'proxy', origin: 'http://hk.example:8080', reason: 'plugin',
    });
  });

  test('host rules do not proxy a model that the model table left direct', () => {
    initProxyConfig({
      enabled: true, mode: 'url', url: 'http://main.example:8080',
      modelRules: [],
      hostRules: [{ pattern: 'api.openai.com', egress: 'proxy', endpoint: 'HK' }],
    });
    expect(resolveEgress('https://api.openai.com/v1/chat', vendor)).toEqual({ mode: 'direct', reason: 'unlisted' });
  });

  test('sanitize keeps host rows and drops junk, and merge preserves sibling proxy fields', () => {
    const proxy = sanitizeProxyConfig({
      hostRules: [
        { pattern: ' api.openai.com ', egress: 'proxy', endpoint: ' HK ' },
        { pattern: ' internal.test ', egress: 'direct', endpoint: 'ignored' },
        { pattern: '', egress: 'proxy' },
        { pattern: 'bad', egress: 'maybe' },
      ],
    });
    expect(proxy.hostRules).toEqual([
      { pattern: 'api.openai.com', egress: 'proxy', endpoint: 'HK' },
      { pattern: 'internal.test', egress: 'direct' },
    ]);

    const merged = mergeProxyConfig(
      {
        enabled: true,
        mode: 'url',
        endpoints: [{ id: 'a', name: 'Main', url: 'http://main.example:8080', primary: true }],
        modelRules: [{ pattern: 'vendor/*', egress: 'proxy' }],
      },
      { hostRules: [{ pattern: 'api.openai.com', egress: 'proxy', endpoint: 'Main' }] },
    );
    expect(merged.modelRules).toEqual([{ pattern: 'vendor/*', egress: 'proxy' }]);
    expect(merged.endpoints).toHaveLength(1);
    expect(merged.hostRules).toEqual([{ pattern: 'api.openai.com', egress: 'proxy', endpoint: 'Main' }]);
  });

  test('an ingress proxy dial uses the host group or host direct override', () => {
    initProxyConfig({
      enabled: true, mode: 'mihomo',
      hostRules: [
        { pattern: 'api.openai.com', egress: 'proxy', endpoint: 'HK' },
        { pattern: 'direct.example.com', egress: 'direct' },
      ],
      mihomo: { mixedPort: 7890, controllerPort: 9090, controllerSecret: 'secret', groups: [{ name: 'HK', type: 'select', proxies: ['DIRECT'] }] },
    });
    const choice = hostDialChoice('api.openai.com');
    expect(choice.kind).toBe('proxy');
    if (choice.kind === 'proxy') expect(choice.url).toContain('ocr-route-');

    const dial = resolveDialEgressFrom('api.openai.com', { action: 'proxy', tunnel: true, reason: 'rule' },
      [{ match: 'api.openai.com', ingress: 'passthrough', egress: 'proxy' }]);
    expect(dial.via).toBe('proxy');
    if (dial.via === 'proxy') {
      expect(dial.url).toContain('ocr-route-');
      expect(dial.hostRule).toEqual({ pattern: 'api.openai.com', egress: 'proxy', target: 'HK' });
    }

    const autoDirect = resolveDialEgressFrom('direct.example.com', { action: 'auto', tunnel: true, reason: 'fallback' },
      [{ match: '*', ingress: 'passthrough', egress: 'auto' }]);
    expect(autoDirect).toEqual({ via: 'direct', hostRule: { pattern: 'direct.example.com', egress: 'direct' } });

    const tcpForced = resolveConnectEgressFrom('api.openai.com', { action: 'direct', tunnel: true, reason: 'fallback' }, [], 'proxy');
    expect(tcpForced.via).toBe('proxy');
    if (tcpForced.via === 'proxy') expect(tcpForced.url).toContain('ocr-route-');

    const tcpDirect = resolveConnectEgressFrom('api.openai.com', { action: 'proxy', tunnel: true, reason: 'rule' }, [], 'direct');
    expect(tcpDirect).toEqual({ via: 'direct' });
  });

  test('ingress auto stays direct when outbound proxy is disabled even with host proxy rules', () => {
    initProxyConfig({
      enabled: false, mode: 'url', url: 'http://main.example:8080',
      hostRules: [{ pattern: 'api.openai.com', egress: 'proxy' }],
    });
    const autoDial = resolveDialEgressFrom('api.openai.com', { action: 'auto', tunnel: true, reason: 'fallback' },
      [{ match: '*', ingress: 'passthrough', egress: 'auto' }]);
    expect(autoDial).toEqual({ via: 'direct' });
  });

  test('mihomo config renderer emits IN-USER auth and route rules for host-rule groups', () => {
    const rendered = renderMihomoConfig({
      mixedPort: 7890,
      controllerPort: 9090,
      secret: 'secret-token',
      groups: [{ name: 'HK', type: 'select', proxies: ['DIRECT'] }],
      routeGroups: ['HK'],
    });
    expect(rendered.yaml).toContain('IN-USER,ocr-route-');
    expect(rendered.yaml).toContain(',HK');
  });
});
