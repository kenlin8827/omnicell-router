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
 * `'model_credential'` in `circuitBreaker.rules.trip.*.scope` and
 * `circuitBreaker.rules.byProvider.*.trip.*.scope`.
 *
 * Pins: both the grouped `resilience.circuitBreaker` disk layout and the
 * pre-v1 flat `circuitBreaker` shape migrate; unrelated keys and absent scopes
 * are untouched (no key materialization); re-migration is the identity; and
 * `loadConfig` still accepts `'pair'` as a read-only runtime input alias.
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

describe('schemaVersion 27: breaker trip scope pair -> model_credential', () => {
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
    expect(at(disk, ...rules, 'trip', 'auth', 'scope')).toBe('credential');
    expect(at(disk, ...rules, 'byProvider', 'p', 'trip', 'rateLimit', 'scope')).toBe('model_credential');
    expect(at(disk, ...rules, 'byProvider', 'q', 'trip', 'quota', 'scope')).toBe('provider');
    expect(at(disk, ...rules, 'trip', 'quota', 'enabled')).toBe(true);
    expect(at(disk, 'client', 'port')).toBe(3999);
  });

  it('rewrites the flat pre-v1 circuitBreaker shape too', () => {
    const { disk } = migrateConfig({
      schemaVersion: 26,
      circuitBreaker: { rules: { trip: { quota: { scope: 'pair' } } } },
    });
    expect(at(disk, 'circuitBreaker', 'rules', 'trip', 'quota', 'scope')).toBe('model_credential');
  });

  it('leaves files without pair scopes untouched and does not materialize missing keys', () => {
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

  it('a pair-scoped file re-migrates as the identity (idempotent)', () => {
    const first = migrateConfig({
      schemaVersion: 26,
      resilience: { circuitBreaker: { rules: { trip: { quota: { scope: 'pair' } } } } },
    });
    const second = migrateConfig(first.disk);
    expect(second.fromVersion).toBe(SCHEMA_VERSION);
    expect(JSON.stringify(second.disk)).toBe(JSON.stringify(first.disk));
  });

  it('loadConfig normalizes the read-only pair alias in circuitBreaker rules to model_credential', () => {
    const c = load(
      [
        'resilience:',
        '  circuitBreaker:',
        '    rules:',
        '      trip:',
        '        quota:',
        '          scope: pair',
        '        consecutiveFailures:',
        '          scope: pair',
        '        failureRate:',
        '          scope: pair',
        '',
      ].join('\n')
    );
    expect(c.circuitBreaker?.rules?.trip?.quota.scope).toBe('model_credential');
    expect(c.circuitBreaker?.rules?.trip?.consecutiveFailures.scope).toBe('model_credential');
    expect(c.circuitBreaker?.rules?.trip?.failureRate.scope).toBe('model_credential');
  });

  it('saveConfig canonicalizes a pair trip scope before writing the current-version file', () => {
    const cfgPath = getConfigPath();
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, currentYaml('resilience:\n  circuitBreaker:\n    enabled: true\n'), 'utf8');

    const saved = saveConfig({
      circuitBreaker: {
        enabled: true,
        rules: { trip: { quota: { enabled: true, scope: 'pair' } } },
      },
    } as unknown as RouterConfig);

    expect(saved.success).toBe(true);
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const disk = parse(raw);
    expect(at(disk, 'resilience', 'circuitBreaker', 'rules', 'trip', 'quota', 'scope')).toBe('model_credential');
    expect(raw).not.toMatch(/scope:\s*['"]?pair\b/);
  });

  it('saveRawConfig canonicalizes pair scopes in a current-version draft instead of writing verbatim', () => {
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
    expect(
      at(disk, 'resilience', 'circuitBreaker', 'rules', 'byProvider', 'p', 'trip', 'rateLimit', 'scope')
    ).toBe('model_credential');
    expect(raw).not.toMatch(/scope:\s*['"]?pair\b/);
  });
});
