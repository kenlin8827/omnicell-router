import '../helpers/sandbox-home.js';
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, saveConfig } from '../../src/config/index.js';
import { migrateConfig, toDiskConfig, toRuntimeConfig, SCHEMA_VERSION } from '../../src/config/schema.js';
import { YAML_FIELD_COMMENTS_EN } from '../../src/config/comments-en.js';
import { YAML_FIELD_COMMENTS_ZH } from '../../src/config/comments-zh.js';
import { DEFAULT_SYSTEMONE_CHAIN_TIMEOUT_MS, SYSTEMONE_CHAIN_TIMEOUT_MAX_MS, SYSTEMONE_CHAIN_TIMEOUT_MIN_MS } from '../../src/config/defaults.js';
import type { RouterConfig } from '../../src/config/types.js';
import { currentYaml } from '../helpers/current-config.js';

/**
 * schemaVersion 25 — `protocol.systemone.timeoutMs` (ADR-0008 §7).
 *
 * The whole-chain budget of the decision surface only exists if it survives BOTH
 * boundaries: the layout whitelist (the disk↔runtime expanders iterate ONLY listed
 * paths — the key rides the `['protocol.systemone', 'systemone']` row added at v1, so
 * a missing row would drop it silently in both directions) and the read side, where an
 * ABSENT key must stay absent so the surface can resolve the default from the inbound
 * request bound instead of a value the operator never wrote. These cases pin the row,
 * the absence, the identity migration, the save/reload round trip and the en/zh
 * comment-row parity.
 *
 * Deliberately NOT here: value sanitizing. A typo is degraded by
 * `surfaces/decision-pipeline.ts:systemoneChainBudgetMs()` at the point of use (that
 * helper is what the chain and the console probe read), because the knob writes nothing
 * back to disk — see `providers/systemone-probe.test.ts` for the clamp/junk cases.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-sysone-budget-'));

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

function load(yaml: string): ReturnType<typeof loadConfig> {
  const p = path.join(sandbox, `cfg-${Math.random().toString(36).slice(2)}.yaml`);
  fs.writeFileSync(p, currentYaml(yaml), 'utf8');
  return loadConfig(p);
}

describe('protocol.systemone.timeoutMs — schema v25', () => {
  it('leaves the surface node absent when the config never had one', () => {
    expect(load('client:\n  port: 3000\n').systemone).toBeUndefined();
  });

  it('leaves the key absent when only defaultModel is set (never invents a budget)', () => {
    const c = load('protocol:\n  systemone:\n    defaultModel: plus\n');
    expect(c.systemone?.defaultModel).toBe('plus');
    expect(c.systemone?.timeoutMs).toBeUndefined();
  });

  it('honours an explicit whole-chain budget read off protocol.systemone', () => {
    expect(load('protocol:\n  systemone:\n    timeoutMs: 45000\n').systemone?.timeoutMs).toBe(45000);
    expect(load('protocol:\n  systemone:\n    timeoutMs: 250\n').systemone?.timeoutMs).toBe(250);
  });

  it('keeps defaultModel and timeoutMs side by side', () => {
    const c = load('protocol:\n  systemone:\n    defaultModel: ui-demo\n    timeoutMs: 60000\n');
    expect(c.systemone?.defaultModel).toBe('ui-demo');
    expect(c.systemone?.timeoutMs).toBe(60000);
  });

  it('survives the runtime → disk → runtime round-trip (the layout row carries it)', () => {
    const disk = toDiskConfig({
      systemone: { defaultModel: 'plus', timeoutMs: 30000 },
    } as unknown as RouterConfig) as Record<string, unknown>;
    const protocol = disk.protocol as { systemone?: { defaultModel?: string; timeoutMs?: number } };
    expect(protocol.systemone?.timeoutMs).toBe(30000);
    expect(protocol.systemone?.defaultModel).toBe('plus');
    // The disk shape keeps the GROUP spelling, never the runtime flat node.
    expect(disk.systemone).toBeUndefined();

    const flat = toRuntimeConfig(disk) as RouterConfig;
    expect(flat.systemone?.timeoutMs).toBe(30000);
  });

  it('migrates a v24 file to v25 (identity) and is idempotent', () => {
    const migrated = migrateConfig({
      schemaVersion: 24,
      client: { port: 3999 },
      protocol: { systemone: { defaultModel: 'ui-demo' } },
    });
    expect(migrated.fromVersion).toBe(24);
    expect(migrated.disk.schemaVersion).toBe(SCHEMA_VERSION);
    expect((migrated.disk as Record<string, unknown>).protocol).toEqual({
      systemone: { defaultModel: 'ui-demo' },
    });
    expect(migrated.warnings.some((w) => w.includes('protocol.systemone.timeoutMs'))).toBe(true);

    const twice = migrateConfig(migrated.disk);
    expect(twice.fromVersion).toBe(SCHEMA_VERSION);
    expect(twice.disk).toEqual(migrated.disk);
  });

  it('never materialises a protocol.systemone section on a file that had none', () => {
    const migrated = migrateConfig({ schemaVersion: 24, client: { port: 3999 } });
    const protocol = (migrated.disk as Record<string, unknown>).protocol as
      | { systemone?: Record<string, unknown> }
      | undefined;
    expect(protocol === undefined || !('systemone' in protocol)).toBe(true);
  });

  it('persists through saveConfig and reloads from disk', () => {
    const before = loadConfig().systemone;
    saveConfig({ systemone: { ...(before ?? {}), defaultModel: 'plus', timeoutMs: 41000 } } as unknown as RouterConfig);
    try {
      const c = loadConfig();
      expect(c.systemone?.timeoutMs).toBe(41000);
      expect(c.systemone?.defaultModel).toBe('plus');
    } finally {
      saveConfig({ systemone: before } as unknown as RouterConfig);
    }
    expect(loadConfig().systemone?.timeoutMs).toBeUndefined();
  });

  it('ships a default inside the clamp range the surface resolves against', () => {
    expect(DEFAULT_SYSTEMONE_CHAIN_TIMEOUT_MS).toBeGreaterThanOrEqual(SYSTEMONE_CHAIN_TIMEOUT_MIN_MS);
    expect(DEFAULT_SYSTEMONE_CHAIN_TIMEOUT_MS).toBeLessThanOrEqual(SYSTEMONE_CHAIN_TIMEOUT_MAX_MS);
  });

  it('declares the comment row in BOTH dictionaries at the same position (no drift twin)', () => {
    const en = Object.keys(YAML_FIELD_COMMENTS_EN);
    const zh = Object.keys(YAML_FIELD_COMMENTS_ZH);
    expect(en.indexOf('systemone.timeoutMs')).toBe(en.indexOf('systemone.defaultModel') + 1);
    expect(zh.indexOf('systemone.timeoutMs')).toBe(en.indexOf('systemone.timeoutMs'));
    expect(YAML_FIELD_COMMENTS_ZH['systemone.timeoutMs']).not.toBe(YAML_FIELD_COMMENTS_EN['systemone.timeoutMs']);
  });
});
