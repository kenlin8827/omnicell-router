import { describe, expect, it, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { defaultConfigYaml, loadConfig } from '../../src/config/index.js';
import { migrateConfig, SCHEMA_VERSION } from '../../src/config/schema.js';
import { completeTiersForWrite, invalidMembershipModeError, resolveTierMembershipMode } from '../../src/providers/tier-membership-mode.js';
import { currentYaml } from '../helpers/current-config.js';

/**
 * Schema v22 per-tier membershipMode: new installs default auto on every
 * rung; curated member lists stay manual on every rung; still-empty pools
 * become auto; explicit `tiers: {}` stays a manual empty-pool choice. Auto
 * never writes generated ids into members.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-membership-mode-'));
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

function writeConfig(name: string, content: string): string {
  const p = path.join(sandbox, name);
  fs.writeFileSync(p, currentYaml(content), 'utf8');
  return p;
}

describe('membershipMode defaults and v22 migration', () => {
  it('ships auto membership on each of the four empty member shells', () => {
    const doc = parse(defaultConfigYaml()) as any;
    expect(doc.routing.tiers.membershipMode).toBeUndefined();
    for (const tier of ['lite', 'plus', 'pro', 'ultra']) {
      expect(doc.routing.tiers[tier]?.membershipMode).toBe('auto');
      expect(doc.routing.tiers[tier]?.members).toBeUndefined();
    }
  });

  it('migrates a curated v21 file to manual on every rung and leaves members untouched', () => {
    const migrated = migrateConfig({
      schemaVersion: 21,
      routing: {
        tiers: {
          lite: { members: [{ pattern: 'acme/haiku' }] },
          plus: {},
          pro: {},
          ultra: {},
        },
      },
    });
    expect(migrated.disk.schemaVersion).toBe(SCHEMA_VERSION);
    const tiers = (migrated.disk as any).routing.tiers;
    expect(tiers.membershipMode).toBeUndefined();
    expect(tiers.lite.membershipMode).toBe('manual');
    expect(tiers.plus.membershipMode).toBe('manual');
    expect(tiers.lite.members).toEqual([{ pattern: 'acme/haiku' }]);
  });

  it('migrates a still-empty v21 file to auto on every rung without writing members', () => {
    const migrated = migrateConfig({
      schemaVersion: 21,
      routing: { tiers: { lite: {}, plus: {}, pro: {}, ultra: {} } },
    });
    const tiers = (migrated.disk as any).routing.tiers;
    expect(tiers.lite.membershipMode).toBe('auto');
    expect(tiers.ultra.membershipMode).toBe('auto');
    expect(tiers.lite.members).toBeUndefined();
  });

  it('keeps an explicit routing.tiers: {} as a manual empty-pool choice', () => {
    const migrated = migrateConfig({
      schemaVersion: 21,
      routing: { tiers: {} },
    });
    expect((migrated.disk as any).routing.tiers).toEqual({});
  });

  it('loadConfig resolves omitted mode: curated stays manual, empty shells become auto', () => {
    const curated = writeConfig(
      'curated.yaml',
      'routing:\n  tiers:\n    lite:\n      members:\n        - pattern: "mine/*"\n    plus: {}\n    pro: {}\n    ultra: {}\n',
    );
    expect(resolveTierMembershipMode(loadConfig(curated).tiers, 'lite')).toBe('manual');
    expect(resolveTierMembershipMode(loadConfig(curated).tiers, 'plus')).toBe('manual');
    expect(loadConfig(curated).tiers?.lite?.members).toEqual([{ pattern: 'mine/*' }]);

    const empty = writeConfig(
      'empty-shells.yaml',
      'routing:\n  tiers:\n    lite: {}\n    plus: {}\n    pro: {}\n    ultra: {}\n',
    );
    expect(loadConfig(empty).tiers?.lite?.membershipMode).toBe('auto');
    expect(loadConfig(empty).tiers?.lite?.members).toBeUndefined();
  });

  it('keeps an explicit per-tier mode and can mix auto with manual', () => {
    const mixed = writeConfig(
      'mixed.yaml',
      'routing:\n  tiers:\n    lite:\n      membershipMode: auto\n    plus:\n      membershipMode: manual\n      members:\n        - pattern: "mine/plus"\n    pro:\n      membershipMode: auto\n    ultra:\n      membershipMode: manual\n',
    );
    const tiers = loadConfig(mixed).tiers;
    expect(resolveTierMembershipMode(tiers, 'lite')).toBe('auto');
    expect(resolveTierMembershipMode(tiers, 'plus')).toBe('manual');
    expect(resolveTierMembershipMode(tiers, 'pro')).toBe('auto');
    expect(resolveTierMembershipMode(tiers, 'ultra')).toBe('manual');
  });

  it('keeps omitted rungs when a write names only one rung of an empty-pool config', () => {
    const next = completeTiersForWrite(
      { lite: { membershipMode: 'auto' } },
      {},
    );
    expect(next.lite?.membershipMode).toBe('auto');
    expect(next.plus?.membershipMode).toBe('manual');
    expect(next.pro?.membershipMode).toBe('manual');
    expect(next.ultra?.membershipMode).toBe('manual');
  });

  it('keeps the on-file mode when a rung patch omits membershipMode', () => {
    const next = completeTiersForWrite(
      { lite: { selection: 'priority' } },
      {
        lite: { membershipMode: 'auto' },
        plus: { membershipMode: 'manual', members: [{ pattern: 'acme/plus' }] },
        pro: { membershipMode: 'auto' },
        ultra: { membershipMode: 'manual' },
      },
    );
    expect(next.lite?.membershipMode).toBe('auto');
    expect(next.plus?.membershipMode).toBe('manual');
    expect(next.plus?.members).toEqual([{ pattern: 'acme/plus' }]);
  });

  it('keeps on-file price labels unless explicitly reset to null; omitted rung labels stay', () => {
    const disk = {
      priceLabels: [{ id: 'economy', maxInput: 1, maxOutput: 4 }, { id: 'flagship' }],
      lite: { membershipMode: 'auto' as const, autoPriceLabels: ['economy'] },
      plus: { membershipMode: 'auto' as const, autoPriceLabels: ['economy', 'free'] },
      pro: { membershipMode: 'auto' as const },
      ultra: { membershipMode: 'auto' as const },
    };
    const kept = completeTiersForWrite({ lite: { selection: 'priority' } } as any, disk);
    expect(kept.priceLabels).toEqual(disk.priceLabels);
    expect(kept.lite?.autoPriceLabels).toEqual(['economy']);
    expect(kept.plus?.autoPriceLabels).toEqual(['economy', 'free']);

    const reset = completeTiersForWrite(
      { priceLabels: null, lite: { autoPriceLabels: null } } as any,
      disk,
    );
    expect(reset.priceLabels).toBeUndefined();
    expect(reset.lite?.autoPriceLabels).toBeUndefined();
    expect(reset.plus?.autoPriceLabels).toEqual(['economy', 'free']);
  });

  it('keeps on-file overrides unless the write names them; null clears them', () => {
    const disk = { lite: { membershipMode: 'auto' as const }, overrides: { 'acme/one': ['lite' as const] } };
    expect(completeTiersForWrite({ lite: { selection: 'priority' } }, disk).overrides).toEqual(disk.overrides);
    expect(completeTiersForWrite({ overrides: { 'acme/two': ['pro'] } }, disk).overrides).toEqual({ 'acme/two': ['pro'] });
    expect(completeTiersForWrite({ overrides: null } as any, disk).overrides).toBeUndefined();
  });

  it('treats an unknown membershipMode as manual', () => {
    const broken = writeConfig(
      'bad-mode.yaml',
      'routing:\n  tiers:\n    lite:\n      membershipMode: auot\n    plus: {}\n    pro: {}\n    ultra: {}\n',
    );
    expect(resolveTierMembershipMode(loadConfig(broken).tiers, 'lite')).toBe('manual');
    expect(invalidMembershipModeError({ lite: { membershipMode: 'auot' as 'auto' } })).toContain('tiers.lite.membershipMode');
  });
});
