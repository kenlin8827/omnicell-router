import { describe, expect, test } from 'bun:test';
import { migrateConfig } from '../../src/config/schema.js';
import { sanitizeProxyConfig } from '../../src/config/index.js';
import { initProxyConfig, resolveEgress } from '../../src/utils/proxy.js';

describe('model egress rule migration', () => {
  test('preserves direct priority, route order, and plain include fallback', () => {
    const migrated = migrateConfig({ schemaVersion: 24, upstream: { proxy: {
      enabled: true, mode: 'url', url: 'http://main.example:8080',
      endpoints: [{ id: 'b', name: 'B', url: 'http://b.example:8080' }],
      excludes: ['vendor/private'],
      routes: [{ pattern: 'vendor/special', endpoint: 'B' }, { pattern: 'vendor/*', endpoint: 'missing' }],
      includes: ['vendor/*', 'other/*'],
    } } });
    const proxy = (migrated.disk as any).upstream.proxy;
    expect(proxy).not.toHaveProperty('includes');
    expect(proxy).not.toHaveProperty('excludes');
    expect(proxy).not.toHaveProperty('routes');
    expect(proxy.modelRules).toEqual([
      { pattern: 'vendor/private', egress: 'direct' },
      { pattern: 'vendor/special', egress: 'proxy', endpoint: 'B' },
      { pattern: 'vendor/*', egress: 'proxy', endpoint: 'missing' },
      { pattern: 'vendor/*', egress: 'proxy' },
      { pattern: 'other/*', egress: 'proxy' },
    ]);
    initProxyConfig(sanitizeProxyConfig(proxy));
    expect(resolveEgress('https://example.test', { provider: 'vendor', model: 'private' })).toEqual({ mode: 'direct', reason: 'exclude' });
    expect(resolveEgress('https://example.test', { provider: 'vendor', model: 'special' })).toMatchObject({ mode: 'proxy', origin: 'http://b.example:8080' });
    expect(resolveEgress('https://example.test', { provider: 'other', model: 'x' })).toMatchObject({ mode: 'proxy', origin: 'http://b.example:8080' });
  });

  test('a later direct rule overrides an earlier proxy rule even when disabled', () => {
    initProxyConfig({ enabled: false, modelRules: [
      { pattern: 'vendor/*', egress: 'proxy' },
      { pattern: 'vendor/private', egress: 'direct' },
    ] });
    expect(resolveEgress('https://example.test', { provider: 'vendor', model: 'private' })).toEqual({ mode: 'direct', reason: 'exclude' });
    expect(resolveEgress('https://example.test', { provider: 'vendor', model: 'public' })).toEqual({ mode: 'direct', reason: 'no-endpoint', wantsProxy: true });
  });

  test('migration preserves the v24 route bound and duplicate handling', () => {
    const routes = Array.from({ length: 257 }, (_, i) => ({ pattern: `vendor/m${i}`, endpoint: 'B' }));
    routes.splice(1, 0, { ...routes[0] });
    const migrated = migrateConfig({ schemaVersion: 24, upstream: { proxy: {
      routes, includes: ['other/*'], excludes: ['private/*'],
    } } });
    const rows = (migrated.disk as any).upstream.proxy.modelRules;
    expect(rows).toHaveLength(258);
    expect(rows[0]).toEqual({ pattern: 'private/*', egress: 'direct' });
    expect(rows[256]).toEqual({ pattern: 'vendor/m255', egress: 'proxy', endpoint: 'B' });
    expect(rows[257]).toEqual({ pattern: 'other/*', egress: 'proxy' });
  });

  test('a plain proxy rule retains the base mixed-port behavior after a mode switch', () => {
    initProxyConfig({ enabled: true, mode: 'mihomo', modelRules: [{ pattern: 'vendor/*', egress: 'proxy' }], mihomo: { mixedPort: 7890, controllerPort: 9090, controllerSecret: 'secret' } });
    const result = resolveEgress('https://example.test', { provider: 'vendor', model: 'm' });
    expect(result.mode).toBe('proxy');
    if (result.mode === 'proxy') expect(result.url).not.toContain('ocr-route-');
  });
});
