import '../helpers/sandbox-home.js';
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { getConfigPath, loadConfig, saveConfig } from '../../src/config/index.js';
import type { ComboConfig, ComboModelRef, RouterConfig } from '../../src/config/types.js';
import { currentYaml } from '../helpers/current-config.js';

/**
 * ONE combo member's `effortMap` is a translation table, so it is a TRUST
 * BOUNDARY on both config edges (ADR-0003): only EFFORT_LADDER → EFFORT_LADDER
 * pairs may survive, and an empty result must read as passthrough
 * (`undefined`), never as a table (`{}`). Each member carries its OWN table —
 * a combo-level `effortMap` is stale input and must be dropped. A hand-edited
 * YAML on load and a hand-built PUT / stale console tab on save must both be
 * clamped by `sanitizeCombos`; without these tests deleting the sanitizer
 * fails nothing.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-combo-effortmap-'));

afterAll(() => {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
      return;
    } catch {
      /* Windows can hold a temp dir busy right after YAML writes — retry, never fail the file. */
    }
  }
});

function load(yaml: string): RouterConfig {
  const p = path.join(sandbox, `cfg-${Math.random().toString(36).slice(2)}.yaml`);
  fs.writeFileSync(p, currentYaml(yaml), 'utf8');
  return loadConfig(p);
}

/** The member entry at `idx` read as an object (string entries carry no table). */
const memberAt = (combo: ComboConfig | undefined, idx: number): ComboModelRef | undefined => {
  const entry = combo?.models[idx];
  return entry && typeof entry === 'object' ? entry : undefined;
};

/** Raw on-disk member `effortMap` (undefined for a bare string member). */
const diskMemberMap = (combo: Record<string, unknown> | undefined, idx: number): unknown => {
  const models = combo?.models as unknown[] | undefined;
  const m = models?.[idx];
  return m && typeof m === 'object' ? (m as Record<string, unknown>).effortMap : undefined;
};

describe('routing.combos[].models[].effortMap — trust boundary', () => {
  it('drops out-of-ladder keys/values on load; an all-invalid table becomes undefined', () => {
    const c = load(`
routing:
  combos:
    - id: c1
      models:
        - { id: p/a, effortMap: { none: high, low: nope, bad: high, high: minimal } }
        - p/b
    - id: c2
      models:
        - { id: p/b, effortMap: { bogus: high } }
`);
    // Valid pairs survive; the bogus KEY and the bogus VALUE are both dropped.
    expect(memberAt(c.combos?.[0], 0)?.effortMap).toEqual({ none: 'high', high: 'minimal' });
    // A bare-string member carries no table at all.
    expect(typeof c.combos?.[0].models[1]).toBe('string');
    // An empty table reads as passthrough, never `{}`.
    expect(memberAt(c.combos?.[1], 0)?.effortMap).toBeUndefined();
  });

  it('drops a stale combo-level effortMap on load (per-model only)', () => {
    const c = load(`
routing:
  combos:
    - id: c1
      models: [p/a]
      effortMap: { none: high }
`);
    expect('effortMap' in (c.combos?.[0] ?? {})).toBe(false);
    expect(typeof c.combos?.[0].models[0]).toBe('string');
  });

  it('sanitizes a hand-built save before it reaches disk and omits an empty table', () => {
    const cfgPath = getConfigPath();
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, currentYaml('client:\n  port: 4713\n  apiKeys: []\n'), 'utf8');

    // Deliberately out-of-contract input: exercises the save-boundary clamp,
    // including a stale combo-level table that must be dropped.
    const malformed = [
      {
        id: 'c1',
        models: [{ id: 'p/a', effortMap: { none: 'high', low: 'nope', bad: 'high' } }],
        effortMap: { none: 'max' },
      },
      { id: 'c2', models: [{ id: 'p/b', effortMap: { bogus: 'high' } }] },
    ] as unknown as ComboConfig[];
    expect(saveConfig({ combos: malformed }).success).toBe(true);

    const disk = parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    const routing = disk.routing as Record<string, unknown> | undefined;
    const combos = routing?.combos as Array<Record<string, unknown>> | undefined;
    expect(diskMemberMap(combos?.[0], 0)).toEqual({ none: 'high' });
    // The combo-level table is gone — only the member keeps a table.
    expect('effortMap' in (combos?.[0] ?? {})).toBe(false);
    // The empty map is OMITTED from disk — `{}` would reload as a table, not passthrough.
    expect(diskMemberMap(combos?.[1], 0)).toBeUndefined();

    // The runtime read agrees with what routing will see.
    const reloaded = loadConfig(cfgPath);
    expect(memberAt(reloaded.combos?.[0], 0)?.effortMap).toEqual({ none: 'high' });
    expect(memberAt(reloaded.combos?.[1], 0)?.effortMap).toBeUndefined();
  });
});
