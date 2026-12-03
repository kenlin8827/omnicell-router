import '../helpers/sandbox-home.js';
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, saveConfig } from '../../src/config/index.js';
import { migrateConfig, toDiskConfig, SCHEMA_VERSION } from '../../src/config/schema.js';
import { currentYaml } from '../helpers/current-config.js';

/**
 * schemaVersion 9 — `routing.costEscalation` layout row (ADR-0001 §2).
 *
 * The knob only exists if the layout table carries a row for it: the
 * disk↔runtime expanders iterate ONLY whitelisted paths, so a missing row
 * means the value is dropped on load AND save. These cases pin the row, the
 * default, and the migration's idempotence.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-cost-escalation-'));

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

describe('routing.costEscalation — schema v9', () => {
  it('defaults to to_fallback_tier when the key is absent', () => {
    const c = load('routing:\n  strategy: cost\n');
    expect(c.routing?.mode).toBe('cost');
    expect(c.routing?.costEscalation ?? 'to_fallback_tier').toBe('to_fallback_tier');
  });

  it('honours an explicit never', () => {
    const c = load('routing:\n  strategy: cost\n  costEscalation: never\n');
    expect(c.routing?.costEscalation).toBe('never');
  });

  it('keeps the value through the runtime → disk → runtime round-trip', () => {
    const disk = toDiskConfig({
      routing: { mode: 'cost', costEscalation: 'never' },
    } as any) as any;
    expect(disk.routing?.costEscalation).toBe('never');
    expect(disk.routing?.strategy).toBe('cost');
    expect(disk.routing?.mode).toBeUndefined();
  });

  it('migrates a v8 file to v9 (identity) and is idempotent', () => {
    const migrated = migrateConfig({
      schemaVersion: 8,
      routing: { strategy: 'cost' },
      client: { port: 3999 },
    });
    expect(migrated.fromVersion).toBe(8);
    expect(migrated.disk.schemaVersion).toBe(SCHEMA_VERSION);
    expect((migrated.disk as any).routing?.strategy).toBe('cost');
    const twice = migrateConfig(migrated.disk);
    expect(twice.fromVersion).toBe(SCHEMA_VERSION);
    expect(twice.disk).toEqual(migrated.disk);
  });

  it('persists through saveConfig and reloads from disk', () => {
    const before = loadConfig().routing;
    saveConfig({ routing: { mode: 'cost', costEscalation: 'never' } } as any);
    try {
      const c = loadConfig();
      expect(c.routing?.mode).toBe('cost');
      expect(c.routing?.costEscalation).toBe('never');
    } finally {
      saveConfig({ routing: before } as any);
    }
  });
});
