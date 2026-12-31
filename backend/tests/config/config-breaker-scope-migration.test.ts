import '../helpers/sandbox-home.js';
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrateConfig, SCHEMA_VERSION } from '../../src/config/schema.js';
import { getConfigPath, loadConfig, saveConfig, saveRawConfig } from '../../src/config/index.js';
import type { RouterConfig } from '../../src/config/types.js';
import { parse } from 'yaml';
import { currentYaml } from '../helpers/current-config.js';

/**
 * schemaVersion 27 — breaker trip-scope `'pair'` is renamed to
 * `'model_credential'` and `'credential'` to `'provider_credential'` in
 * `circuitBreaker.rules.trip.*.scope` and
 * `circuitBreaker.rules.byProvider.*.trip.*.scope`.
 *
 * Pins: both the grouped `resilience.circuitBreaker` disk layout and the
 * pre-v1 flat `circuitBreaker` shape migrate; unrelated keys and absent scopes
 * are untouched (no key materialization); re-migration is the identity; and
 * `loadConfig` still accepts `'pair'` and `'credential'` as read-only runtime
 * input aliases.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-breaker-scope-v27-'));

afterAll(() => {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
      return;
    } catch {
      /* Windows busy temp — retry */
    }
  }
});

/** Read a nested plain-object path without casting the whole disk shape. */
function at(value: unknown, ...keys: string[]): unknown {
  let cur: unknown = value;
  for (const key of keys) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function load(yaml: string): RouterConfig {
  const p = path.join(sandbox, `cfg-${Math.random().toString(36).slice(2)}.yaml`);
  fs.writeFileSync(p, currentYaml(yaml), 'utf8');
  return loadConfig(p);
}

describe('schemaVersion 27: breaker trip scopes pair -> model_credential and credential -> provider_credential', () => {
  it('rewrites grouped resilience.circuitBreaker rules (trip and byProvider) and leaves other keys alone', () => {
    const { disk, fromVersion } = migrateConfig({
      schemaVersion: 26,
      resilience: {
        circuitBreaker: {
          enabled: true,
          rules: {
            trip: {
              quota: { enabled: true, scope: 'pair' },
              rateLimit: { scope: 'pair', escalate: { enabled: false } },
              auth: { scope: 'credential' },
            },
            byProvider: {
              p: { trip: { rateLimit: { scope: 'pair' } } },
              q: { trip: { quota: { scope: 'provider' } } },
              r: { trip: { auth: { scope: 'credential' } } },
            },
          },
        },
      },
      client: { port: 3999 },
    });
    expect(fromVersion).toBe(26);
    expect(disk.schemaVersion).toBe(SCHEMA_VERSION);
    const rules = ['resilience', 'circuitBreaker', 'rules'] as const;
    expect(at(disk, ...rules, 'trip', 'quota', 'scope')).toBe('model_credential');
    expect(at(disk, ...rules, 'trip', 'rateLimit', 'scope')).toBe('model_credential');
    expect(at(disk, ...rules, 'trip', 'auth', 'scope')).toBe('provider_credential');
    expect(at(disk, ...rules, 'byProvider', 'p', 'trip', 'rateLimit', 'scope')).toBe('model_credential');
    expect(at(disk, ...rules, 'byProvider', 'q', 'trip', 'quota', 'scope')).toBe('provider');
    expect(at(disk, ...rules, 'byProvider', 'r', 'trip', 'auth', 'scope')).toBe('provider_credential');
    expect(at(disk, ...rules, 'trip', 'quota', 'enabled')).toBe(true);
    expect(at(disk, 'client', 'port')).toBe(3999);
  });

  it('rewrites the flat pre-v1 circuitBreaker shape too', () => {
    const { disk } = migrateConfig({
      schemaVersion: 26,
      circuitBreaker: { rules: { trip: { quota: { scope: 'pair' }, auth: { scope: 'credential' } } } },
    });
    expect(at(disk, 'circuitBreaker', 'rules', 'trip', 'quota', 'scope')).toBe('model_credential');
    expect(at(disk, 'circuitBreaker', 'rules', 'trip', 'auth', 'scope')).toBe('provider_credential');
  });

  it('leaves files without legacy scope aliases untouched and does not materialize missing keys', () => {
    const first = migrateConfig({
      schemaVersion: 26,
      resilience: { circuitBreaker: { enabled: false, rules: { trip: { quota: { enabled: true } } } } },
    });
    expect(first.disk.schemaVersion).toBe(SCHEMA_VERSION);
    const rules = at(first.disk, 'resilience', 'circuitBreaker', 'rules');
    expect(at(rules, 'trip', 'quota')).toEqual({ enabled: true });
    expect(at(rules, 'byProvider')).toBeUndefined();
    expect(rules).not.toHaveProperty('trip.quota.scope');
    const second = migrateConfig(first.disk);
    expect(second.fromVersion).toBe(SCHEMA_VERSION);
    expect(JSON.stringify(second.disk)).toBe(JSON.stringify(first.disk));
  });

  it('a legacy-alias-scoped file re-migrates as the identity (idempotent)', () => {
    const first = migrateConfig({
      schemaVersion: 26,
      resilience: { circuitBreaker: { rules: { trip: { quota: { scope: 'pair' }, auth: { scope: 'credential' } } } } },
    });
    const second = migrateConfig(first.disk);
    expect(second.fromVersion).toBe(SCHEMA_VERSION);
    expect(JSON.stringify(second.disk)).toBe(JSON.stringify(first.disk));
  });

  it('loadConfig normalizes the read-only pair and credential aliases in circuitBreaker rules', () => {
    const c = load(
      [
        'resilience:',
        '  circuitBreaker:',
        '    rules:',
        '      trip:',
        '        quota:',
        '          scope: pair',
        '        auth:',
        '          scope: credential',
        '        consecutiveFailures:',
        '          scope: pair',
        '        failureRate:',
        '          scope: pair',
        '',
      ].join('\n')
    );
    expect(c.circuitBreaker?.rules?.trip?.quota.scope).toBe('model_credential');
    expect(c.circuitBreaker?.rules?.trip?.auth.scope).toBe('provider_credential');
    expect(c.circuitBreaker?.rules?.trip?.consecutiveFailures.scope).toBe('model_credential');
    expect(c.circuitBreaker?.rules?.trip?.failureRate.scope).toBe('model_credential');
  });

  it('saveConfig canonicalizes legacy trip scope aliases before writing the current-version file', () => {
    const cfgPath = getConfigPath();
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, currentYaml('resilience:\n  circuitBreaker:\n    enabled: true\n'), 'utf8');

    const saved = saveConfig({
      circuitBreaker: {
        enabled: true,
        rules: {
          trip: {
            quota: { enabled: true, scope: 'pair' },
            auth: { enabled: true, scope: 'credential' },
          },
        },
      },
    } as unknown as RouterConfig);

    expect(saved.success).toBe(true);
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const disk = parse(raw);
    expect(at(disk, 'resilience', 'circuitBreaker', 'rules', 'trip', 'quota', 'scope')).toBe('model_credential');
    expect(at(disk, 'resilience', 'circuitBreaker', 'rules', 'trip', 'auth', 'scope')).toBe('provider_credential');
    expect(raw).not.toMatch(/scope:\s*['"]?pair\b/);
    expect(raw).not.toMatch(/scope:\s*['"]?credential\b/);
  });

  it('saveRawConfig canonicalizes legacy scope aliases in a current-version draft instead of writing verbatim', () => {
    const cfgPath = getConfigPath();
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    const draft = currentYaml(
      [
        'resilience:',
        '  circuitBreaker:',
        '    rules:',
        '      trip:',
        '        quota:',
        '          enabled: true',
        '          scope: pair',
        '        auth:',
        '          enabled: true',
        '          scope: credential',
        '      byProvider:',
        '        p:',
        '          trip:',
        '            rateLimit:',
        '              scope: pair',
        '',
      ].join('\n')
    );

    expect(saveRawConfig(draft).success).toBe(true);
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const disk = parse(raw);
    expect(at(disk, 'resilience', 'circuitBreaker', 'rules', 'trip', 'quota', 'scope')).toBe('model_credential');
    expect(at(disk, 'resilience', 'circuitBreaker', 'rules', 'trip', 'auth', 'scope')).toBe('provider_credential');
    expect(
      at(disk, 'resilience', 'circuitBreaker', 'rules', 'byProvider', 'p', 'trip', 'rateLimit', 'scope')
    ).toBe('model_credential');
    expect(raw).not.toMatch(/scope:\s*['"]?pair\b/);
    expect(raw).not.toMatch(/scope:\s*['"]?credential\b/);
  });

  it('loadConfig preserves sparse rules.byProvider overrides and canonicalizes their scopes/clamps', () => {
    const c = load([
      'resilience:',
      '  circuitBreaker:',
      '    enabled: true',
      '    rules:',
      '      byProvider:',
      '        p:',
      '          trip:',
      '            quota:',
      '              enabled: false',
      '              scope: pair',
      '          recovery:',
      '            halfOpen:',
      '              maxProbes: 2',
      '              successThreshold: 5',
      '',
    ].join('\n'));
    const rules = c.circuitBreaker?.rules;
    expect(rules?.byProvider?.p?.trip?.quota?.enabled).toBe(false);
    expect(rules?.byProvider?.p?.trip?.quota?.scope).toBe('model_credential');
    expect(rules?.byProvider?.p?.trip?.auth).toBeUndefined();
    expect(rules?.byProvider?.p?.recovery?.halfOpen?.maxProbes).toBe(2);
    expect(rules?.byProvider?.p?.recovery?.halfOpen?.successThreshold).toBe(2);
  });

  it('saveConfig keeps rules.byProvider sparse and canonicalizes nested scope aliases', () => {
    const cfgPath = getConfigPath();
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, currentYaml('resilience:\n  circuitBreaker:\n    enabled: true\n'), 'utf8');

    const saved = saveConfig({
      circuitBreaker: {
        enabled: true,
        rules: {
          byProvider: {
            p: {
              trip: {
                quota: { enabled: false, scope: 'pair' },
                auth: { enabled: true, scope: 'credential' },
              },
            },
          },
        },
      },
    } as unknown as RouterConfig);

    expect(saved.success).toBe(true);
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const disk = parse(raw);
    expect(at(disk, 'resilience', 'circuitBreaker', 'rules', 'byProvider', 'p', 'trip', 'quota', 'enabled')).toBe(false);
    expect(at(disk, 'resilience', 'circuitBreaker', 'rules', 'byProvider', 'p', 'trip', 'quota', 'scope')).toBe('model_credential');
    expect(at(disk, 'resilience', 'circuitBreaker', 'rules', 'byProvider', 'p', 'trip', 'auth', 'scope')).toBe('provider_credential');
    expect(raw).not.toMatch(/scope:\s*['"]?pair\b/);
    expect(raw).not.toMatch(/scope:\s*['"]?credential\b/);
  });
});
