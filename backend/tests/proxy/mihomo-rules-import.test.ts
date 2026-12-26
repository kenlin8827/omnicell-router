/**
 * Subscription rule import (ADR-0022): targets are FLATTENED onto the gateway's
 * single group and unsupported types are dropped WITH A COUNT — the two things
 * that make an import auditable instead of a silent egress change.
 */
import { describe, expect, test } from 'bun:test';
import { importRulesFromText, importRulesFromYaml } from '../../src/egress-proxy/mihomo-rules-import.js';

const SUBSCRIPTION = `
proxies:
  - { name: hk-01, type: vless, server: example.com, port: 443 }
proxy-groups:
  - { name: 🚀 节点选择, type: select, proxies: [hk-01] }
  - { name: 🇭🇰 香港, type: url-test, proxies: [hk-01] }
rules:
  - DOMAIN-SUFFIX,google.com,🚀 节点选择
  - DOMAIN-SUFFIX,apple.com,🇭🇰 香港
  - DOMAIN-SUFFIX,corp.internal,DIRECT
  - DOMAIN-KEYWORD,ads,REJECT
  - GEOIP,CN,DIRECT
  - GEOSITE,netflix,🚀 节点选择
  - RULE-SET,rules/ads.yaml,REJECT
  - MATCH,🚀 节点选择
  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve
  - DOMAIN,bad,payload,DIRECT
  - DOMAIN-SUFFIX,dup,DIRECT
  - DOMAIN-SUFFIX,dup,DIRECT
`;

describe('subscription rule import', () => {
  test('subscription group targets are flattened to PROXY and counted', () => {
    const result = importRulesFromYaml(SUBSCRIPTION);
    expect(result.rules).toEqual([
      { type: 'DOMAIN-SUFFIX', payload: 'google.com', target: 'PROXY' },
      { type: 'DOMAIN-SUFFIX', payload: 'apple.com', target: 'PROXY' },
      { type: 'DOMAIN-SUFFIX', payload: 'corp.internal', target: 'DIRECT' },
      { type: 'DOMAIN-KEYWORD', payload: 'ads', target: 'REJECT' },
      // GEOIP/GEOSITE import like any whitelisted type; the geo databases are
      // an explicit download and the save route refuses the list without them.
      { type: 'GEOIP', payload: 'CN', target: 'DIRECT' },
      { type: 'GEOSITE', payload: 'netflix', target: 'PROXY' },
      { type: 'IP-CIDR', payload: '192.168.0.0/16', target: 'DIRECT' },
      { type: 'DOMAIN-SUFFIX', payload: 'dup', target: 'DIRECT' },
    ]);
    // Three group targets (not DIRECT/REJECT) became PROXY.
    expect(result.mappedToProxy).toBe(3);
    expect(result.total).toBe(12);
  });

  test('unsupported types and unpairable rows are reported, never shipped', () => {
    const result = importRulesFromYaml(SUBSCRIPTION);
    const byReason = Object.fromEntries(result.skipped.map(entry => [entry.reason, entry.count]));
    expect(byReason.GEOIP).toBeUndefined();
    expect(byReason.GEOSITE).toBeUndefined();
    expect(byReason['RULE-SET']).toBe(1);
    expect(byReason.LOGICAL).toBeUndefined();
    expect(result.matchTarget).toBe('PROXY');
    // `DOMAIN,bad,payload,DIRECT` carries a separator inside the payload.
    expect(byReason.DOMAIN).toBe(1);
    // The duplicate collapsed instead of being counted as a skip.
    expect(result.rules.filter(rule => rule.payload === 'dup')).toHaveLength(1);
  });

  test('an unknown target is dropped when mapping is switched off', () => {
    const text = `
proxy-groups:
  - { name: AUTO, type: url-test, proxies: [] }
rules:
  - DOMAIN-SUFFIX,a.com,GLOBAL
  - DOMAIN-SUFFIX,b.com,AUTO
`;
    const mapped = importRulesFromYaml(text);
    expect(mapped.rules.map(rule => rule.target)).toEqual(['PROXY', 'PROXY']);

    const strict = importRulesFromYaml(text, { mapUnknownTarget: false });
    expect(strict.rules).toEqual([{ type: 'DOMAIN-SUFFIX', payload: 'b.com', target: 'PROXY' }]);
    expect(strict.skipped).toEqual([{ reason: 'unknown-target', count: 1 }]);
  });

  test('a subscription without rules and an unparsable document both answer empty', () => {
    const none = importRulesFromYaml('proxies: []\n');
    expect(none).toEqual({ rules: [], skipped: [], total: 0, mappedToProxy: 0 });

    const broken = importRulesFromYaml('rules: [unclosed\n\t:');
    expect(broken.rules).toEqual([]);
    expect(broken.skipped).toEqual([{ reason: 'unparsable', count: 1 }]);
  });
});

describe('pasted rule text import', () => {
  test('bare rule lines import one per line', () => {
    const result = importRulesFromText('DOMAIN-SUFFIX,example.com,DIRECT');
    expect(result.rules).toEqual([{ type: 'DOMAIN-SUFFIX', payload: 'example.com', target: 'DIRECT' }]);
    expect(result.total).toBe(1);
    expect(result.skipped).toEqual([]);
  });

  test('blank lines, comments and list markers are ignored', () => {
    const result = importRulesFromText(
      '# comment\n\n- DOMAIN-SUFFIX,a.com,DIRECT\nDOMAIN-KEYWORD,ads,REJECT\n',
      { sourceLabel: 'paste' },
    );
    expect(result.rules).toEqual([
      { type: 'DOMAIN-SUFFIX', payload: 'a.com', target: 'DIRECT', source: 'paste' },
      { type: 'DOMAIN-KEYWORD', payload: 'ads', target: 'REJECT', source: 'paste' },
    ]);
    expect(result.total).toBe(2);
  });

  test('a pasted full Clash document still resolves proxy-groups', () => {
    const result = importRulesFromText(`
proxy-groups:
  - { name: AUTO, type: url-test, proxies: [] }
rules:
  - DOMAIN-SUFFIX,a.com,AUTO
`);
    expect(result.rules).toEqual([{ type: 'DOMAIN-SUFFIX', payload: 'a.com', target: 'PROXY' }]);
    expect(result.mappedToProxy).toBe(1);
    expect(result.total).toBe(1);
  });

  test('imports RULE-SET rows only when the provider id is known', () => {
    const text = `
rules:
  - RULE-SET,geosite-cn,DIRECT
  - RULE-SET,unknown-set,PROXY
  - MATCH,DIRECT
`;
    const result = importRulesFromYaml(text, { knownRuleProviders: new Set(['geosite-cn']) });
    expect(result.rules).toEqual([{ type: 'RULE-SET', payload: 'geosite-cn', target: 'DIRECT' }]);
    expect(result.matchTarget).toBe('DIRECT');
    expect(Object.fromEntries(result.skipped.map(s => [s.reason, s.count]))).toEqual({
      'RULE-SET': 1,
    });
  });

  test('counts empty MATCH rows and nested logical rules separately', () => {
    const result = importRulesFromYaml(`
rules:
  - MATCH,
  - AND,((DOMAIN,a.com),(NETWORK,UDP)),REJECT
`);
    expect(result.matchTarget).toBeUndefined();
    expect(Object.fromEntries(result.skipped.map(s => [s.reason, s.count]))).toEqual({
      MATCH: 1,
      LOGICAL: 1,
    });
  });
});
