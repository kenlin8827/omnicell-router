import '../helpers/sandbox-home.js';
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config/index.js';
import { migrateConfig, toDiskConfig, toRuntimeConfig, SCHEMA_VERSION } from '../../src/config/schema.js';
import { currentYaml } from '../helpers/current-config.js';

/**
 * `ops.sessionSnapshots` (ADR-0038, schemaVersion 11).
 *
 * The knob exists only if its disk path is a LAYOUT ROW — `toDiskConfig` /
 * `toRuntimeConfig` iterate only the bound table, so a section that is not a
 * row round-trips to nothing (a console value that never reloads, a hand-edit
 * that does nothing). These pin the row, the defaults, the numeric clamps, and
 * the identity chain that carries a v10 file to the current schema.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-snapshot-cfg-'));
afterAll(() => {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
      return;
    } catch {
      /* Windows may hold handles briefly */
    }
  }
});

function load(yaml: string): ReturnType<typeof loadConfig> {
  const p = path.join(sandbox, `c-${Math.random().toString(36).slice(2)}.yaml`);
  fs.writeFileSync(p, currentYaml(yaml), 'utf8');
  return loadConfig(p);
}

describe('sessionSnapshots config', () => {
  it('defaults to ON with the shipped caps when absent', () => {
    const c = load('client:\n  port: 3999\n');
    expect(c.sessionSnapshots).toMatchObject({ enabled: true, retentionDays: 30, maxTotalMB: 1024, maxTurnMB: 8 });
  });

  it('an explicit false still disables it (operator opt-out)', () => {
    const c = load('ops:\n  sessionSnapshots:\n    enabled: false\n');
    expect(c.sessionSnapshots?.enabled).toBe(false);
  });

  it('round-trips a saved section through disk and runtime', () => {
    const disk = toDiskConfig({
      sessionSnapshots: { enabled: true, retentionDays: 14, maxTotalMB: 256, maxTurnMB: 4 },
    }) as Record<string, unknown>;
    // The section lands under the grouped ops tree, not at the top level.
    expect((disk.ops as Record<string, unknown>).sessionSnapshots).toEqual({
      enabled: true,
      retentionDays: 14,
      maxTotalMB: 256,
      maxTurnMB: 4,
    });
    expect('sessionSnapshots' in disk).toBe(false);
    const back = toRuntimeConfig(disk as never) as Record<string, unknown>;
    expect(back.sessionSnapshots).toMatchObject({ enabled: true, retentionDays: 14, maxTotalMB: 256, maxTurnMB: 4 });
  });

  it('clamps a non-positive numeric cap up to 1 (never seals every session)', () => {
    const c = load('ops:\n  sessionSnapshots:\n    retentionDays: -5\n    maxTotalMB: 0\n    maxTurnMB: -1\n');
    expect(c.sessionSnapshots?.retentionDays).toBe(1);
    expect(c.sessionSnapshots?.maxTotalMB).toBe(1);
    expect(c.sessionSnapshots?.maxTurnMB).toBe(1);
  });

  it('migrates a v10 file to the current schema with an identity chain (no key loss)', () => {
    const r = migrateConfig({
      schemaVersion: 10,
      client: { port: 3000 },
      ops: { requestCapture: { enabled: true } },
    });
    expect(r.tooNew).toBe(false);
    expect(r.disk.schemaVersion).toBe(SCHEMA_VERSION);
    // Nothing moved or dropped.
    expect((r.disk as Record<string, unknown>).client).toEqual({ port: 3000 });
    expect((r.disk.ops as Record<string, unknown>).requestCapture).toEqual({ enabled: true });
  });
});
