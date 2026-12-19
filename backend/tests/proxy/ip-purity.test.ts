import { describe, expect, test } from 'bun:test';
import {
  IpPurityError,
  buildIpPurityResult,
  queryIpPurity,
  riskLevelForScore,
} from '../../src/egress-proxy/ip-purity.js';

describe('ip purity normalization', () => {
  test('maps score thresholds to the site segments', () => {
    expect(riskLevelForScore(0)).toBe('very-clean');
    expect(riskLevelForScore(15)).toBe('very-clean');
    expect(riskLevelForScore(16)).toBe('clean');
    expect(riskLevelForScore(25)).toBe('clean');
    expect(riskLevelForScore(26)).toBe('neutral');
    expect(riskLevelForScore(40)).toBe('neutral');
    expect(riskLevelForScore(41)).toBe('light-risk');
    expect(riskLevelForScore(50)).toBe('light-risk');
    expect(riskLevelForScore(51)).toBe('medium-risk');
    expect(riskLevelForScore(70)).toBe('medium-risk');
    expect(riskLevelForScore(71)).toBe('high-risk');
    expect(riskLevelForScore(100)).toBe('high-risk');
  });

  test('builds the result from ippure payloads with MaxMind geo preferred', () => {
    const result = buildIpPurityResult({
      ip: '183.15.21.223',
      riskScore: 2,
      basic: {
        asn: {
          number: 4134,
          organization: 'CHINANET BACKBONE',
          is_residential: true,
          type: 'isp',
          domain: 'chinatelecom.com.cn',
          network: { cidr: '183.12.0.0/14', prefix: 14, range: '183.12.0.0-183.15.255.255' },
        },
        geo: {
          MaxMind: {
            country: 'China',
            country_code: 'CN',
            subdivisions: 'Guangdong',
            subdivisions_code: 'GD',
            city: 'Shenzhen',
            postal_code: '518000',
            time_zone: 'Asia/Shanghai',
          },
          'DB-IP': { country: 'Elsewhere', country_code: 'XX' },
        },
        traits: { is_broadcast: false, is_warp: false },
      },
      botclass: { bot: 62.460686, human: 37.539314 },
      checkedAt: 1700000000000,
    });
    expect(result).toEqual({
      ip: '183.15.21.223',
      riskScore: 2,
      riskLevel: 'very-clean',
      asn: {
        number: 4134,
        organization: 'CHINANET BACKBONE',
        isResidential: true,
        type: 'isp',
        domain: 'chinatelecom.com.cn',
        cidr: '183.12.0.0/14',
        prefix: 14,
        range: '183.12.0.0-183.15.255.255',
      },
      geo: {
        country: 'China',
        countryCode: 'CN',
        region: 'Guangdong',
        regionCode: 'GD',
        city: 'Shenzhen',
        postalCode: '518000',
        timeZone: 'Asia/Shanghai',
      },
      traits: { isBroadcast: false, isWarp: false },
      botRatio: { bot: 62.460686, human: 37.539314 },
      checkedAt: 1700000000000,
    });
  });

  test('falls back across geo providers and tolerates missing optional payloads', () => {
    const result = buildIpPurityResult({
      ip: '203.0.113.7',
      riskScore: 140,
      basic: {
        geo: { 'DB-IP': { country: 'Japan', country_code: 'JP', city: 'Tokyo' } },
        traits: { is_broadcast: true, is_warp: true },
      },
      checkedAt: 1700000000001,
    });
    expect(result.riskScore).toBe(100);
    expect(result.riskLevel).toBe('high-risk');
    expect(result.geo).toEqual({ country: 'Japan', countryCode: 'JP', city: 'Tokyo' });
    expect(result.asn).toBeUndefined();
    expect(result.botRatio).toBeUndefined();
    expect(result.traits).toEqual({ isBroadcast: true, isWarp: true });
  });

  test('rejects an unsupported proxy url before dialing', async () => {
    await expect(queryIpPurity({ proxyUrl: 'socks5://127.0.0.1:7890' }))
      .rejects.toBeInstanceOf(IpPurityError);
    await expect(queryIpPurity({ proxyUrl: 'not a url' }))
      .rejects.toMatchObject({ code: 'ip-purity-proxy' });
  });
});
