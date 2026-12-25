import '../helpers/sandbox-home.js';
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, saveConfig } from '../../src/config/index.js';
import { migrateConfig, toDiskConfig, toRuntimeConfig, SCHEMA_VERSION } from '../../src/config/schema.js';
import { currentYaml } from '../helpers/current-config.js';

/**
 * schemaVersion 24 — `routing.auto.workProfile` (ADR-0001 §4a).
 *
 * The knob only exists if it survives BOTH boundaries: the layout whitelist
 * (the disk↔runtime expanders iterate ONLY listed paths, and this key rides the
 * existing `routing.auto` row) and the value sanitizer (junk must degrade to
 * the shipped default, never pin a ladder the operator did not choose). These
 * cases pin the row, the default, the read-side normalizer, the identity
 * migration and the save/reload round trip.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-work-profile-'));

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

describe('routing.auto.workProfile — schema v24', () => {
  it('defaults to auto when the key is absent', () => {
    const c = load('routing:\n  strategy: smart\n');
    expect(c.routing?.auto?.workProfile).toBe('auto');
  });

  it('defaults to auto when routing.auto itself is absent', () => {
    const c = load('client:\n  port: 3000\n');
    expect(c.routing?.auto?.workProfile).toBe('auto');
  });

  it('honours an explicit coding / general / auto', () => {
    expect(load('routing:\n  auto:\n    workProfile: coding\n').routing?.auto?.workProfile).toBe('coding');
    expect(load('routing:\n  auto:\n    workProfile: general\n').routing?.auto?.workProfile).toBe('general');
    expect(load('routing:\n  auto:\n    workProfile: auto\n').routing?.auto?.workProfile).toBe('auto');
  });

  it('normalizes junk to the default instead of pinning a ladder', () => {
    for (const junk of ['balanced', 'CODING', 'work', 'true', '42']) {
      const c = load(`routing:\n  auto:\n    workProfile: ${junk}\n`);
      expect(c.routing?.auto?.workProfile).toBe('auto');
    }
  });

  it('keeps allowedTiers and workProfile side by side', () => {
    const c = load('routing:\n  auto:\n    allowedTiers: [plus, pro]\n    workProfile: coding\n');
    expect(c.routing?.auto?.allowedTiers).toEqual(['plus', 'pro']);
    expect(c.routing?.auto?.workProfile).toBe('coding');
  });

  it('survives the runtime → disk → runtime round-trip (the layout row carries it)', () => {
    const disk = toDiskConfig({
      routing: { mode: 'smart', auto: { allowedTiers: ['pro'], workProfile: 'general' } },
    } as any) as any;
    expect(disk.routing?.auto?.workProfile).toBe('general');
    expect(disk.routing?.auto?.allowedTiers).toEqual(['pro']);
    // The disk shape keeps the group spelling, never the runtime `mode`.
    expect(disk.routing?.mode).toBeUndefined();

    const flat = toRuntimeConfig(disk) as any;
    expect(flat.routing?.auto?.workProfile).toBe('general');
  });

  it('migrates a v23 file to v24 (identity) and is idempotent', () => {
    const migrated = migrateConfig({
      schemaVersion: 23,
      client: { port: 3999 },
      routing: { strategy: 'smart', auto: { allowedTiers: ['pro'] } },
    });
    expect(migrated.fromVersion).toBe(23);
    expect(migrated.disk.schemaVersion).toBe(SCHEMA_VERSION);
    expect((migrated.disk as any).routing?.auto).toEqual({ allowedTiers: ['pro'] });
    expect(migrated.warnings.some((w) => w.includes('routing.auto.workProfile'))).toBe(true);

    const twice = migrateConfig(migrated.disk);
    expect(twice.fromVersion).toBe(SCHEMA_VERSION);
    expect(twice.disk).toEqual(migrated.disk);
  });

  it('never materialises a routing.auto section on a file that had none', () => {
    const migrated = migrateConfig({ schemaVersion: 23, client: { port: 3999 } });
    const routing = (migrated.disk as any).routing;
    expect(routing === undefined || 'auto' in routing === false).toBe(true);
  });

  it('persists through saveConfig and reloads from disk', () => {
    const before = loadConfig().routing;
    saveConfig({ routing: { ...before, auto: { ...(before?.auto ?? {}), workProfile: 'coding' } } } as any);
    try {
      const c = loadConfig();
      expect(c.routing?.auto?.workProfile).toBe('coding');
    } finally {
      saveConfig({ routing: before } as any);
    }
    expect(loadConfig().routing?.auto?.workProfile).toBe('auto');
  });

  it('rejects a junk value at the WRITE boundary too (a stale console tab cannot pin a ladder)', () => {
    const before = loadConfig().routing;
    saveConfig({ routing: { ...before, auto: { workProfile: 'nonsense' } } } as any);
    try {
      expect(loadConfig().routing?.auto?.workProfile).toBe('auto');
    } finally {
      saveConfig({ routing: before } as any);
    }
  });
});