import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parse } from 'yaml';
import { loadConfig, defaultConfigYaml } from '../../src/config/index.js';
import { resolveTierMembers } from '../../src/providers/member-match.js';
import type { TierLevel } from '../../src/types/router.js';
import { currentYaml } from '../helpers/current-config.js';

/**
 * Lock for "the shipped member lists stay empty — auto membership does not
 * write generated ids into members".
 *
 *   1. DEFAULT_CONFIG.tiers = per-rung membershipMode auto over four empty tier shells
 *      and defaultConfigYaml() ships exactly that;
 *   2. loadConfig() falls back to those shells when the file has NO
 *      `tiers:` section (absent or null) — deleting the section gets the
 *      auto defaults back on the next load;
 *   3. an explicit `tiers: {}` stays `{}`, and a file that carries
 *      `members` keeps its committed lists UNTOUCHED (whole-object
 *      replacement, never merged).
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-tiers-template-'));
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

function writeConfig(name: string, content: string): string {
  const p = path.join(sandbox, name);
  fs.writeFileSync(p, currentYaml(content), 'utf8');
  return p;
}

const TIERS = ['lite', 'plus', 'pro', 'ultra'] as const;

describe('defaultConfigYaml — the template ships EMPTY member lists', () => {
  it('ships auto mode over 4 empty tier shells (lite/plus/pro/ultra; configured=false)', () => {
    const doc = parse(defaultConfigYaml()) as any;
    expect(doc.routing.tiers.membershipMode).toBeUndefined();
    expect(Object.keys(doc.routing.tiers)).toEqual([...TIERS]);
    for (const t of TIERS) expect(doc.routing.tiers[t]).toEqual({ membershipMode: 'auto' });
    const resolved = resolveTierMembers(doc.routing.tiers);
    expect(resolved.configured).toBe(false);
    for (const t of TIERS) expect(resolved.tiers[t]).toEqual([]);
  });

  it('the generated template round-trips through loadConfig still pool-less', () => {
    // Simulates first run: ensureDefaultConfigFile() writes defaultConfigYaml()
    // to disk, the gateway then boots on loadConfig() of that file.
    const p = writeConfig('fresh.yaml', defaultConfigYaml());
    const resolved = resolveTierMembers(loadConfig(p).tiers);
    expect(resolved.configured).toBe(false);
    for (const t of TIERS) expect(resolved.tiers[t]).toEqual([]);
  });
});

describe('Responses persistence config', () => {
  it('omits the retired opt-out from templates and runtime config', () => {
    expect(parse(defaultConfigYaml()).protocol?.responses).toBeUndefined();
    const config = writeConfig('retired-responses.yaml', 'protocol:\n  responses:\n    persist: false\n');
    expect('responses' in loadConfig(config)).toBe(false);
  });
});

describe('loadConfig tiers fallback — absent section restores the empty shells', () => {
  it('no `tiers:` section at all → four empty shells, no members anywhere', () => {
    const p = writeConfig('no-tiers.yaml', 'schemaVersion: 3\nclient:\n  port: 3999\n  host: 127.0.0.1\n');
    const cfg = loadConfig(p);
    expect(cfg.tiers?.membershipMode).toBeUndefined();
    expect(Object.keys(cfg.tiers ?? {})).toEqual([...TIERS]);
    for (const t of TIERS) {
      expect(cfg.tiers?.[t]?.membershipMode).toBe('auto');
      expect(cfg.tiers?.[t]?.members).toBeUndefined();
    }
    expect(resolveTierMembers(cfg.tiers).configured).toBe(false);
  });

  it('`tiers:` written empty (null value) → empty shells too', () => {
    const p = writeConfig('null-tiers.yaml', 'schemaVersion: 3\nclient:\n  port: 3999\nrouting:\n  tiers:\n');
    const cfg = loadConfig(p);
    expect(cfg.tiers?.membershipMode).toBeUndefined();
    expect(Object.keys(cfg.tiers ?? {})).toEqual([...TIERS]);
    for (const t of TIERS) expect(cfg.tiers?.[t]?.membershipMode).toBe('auto');
    expect(resolveTierMembers(cfg.tiers).configured).toBe(false);
    for (const t of TIERS) expect(resolveTierMembers(cfg.tiers).tiers[t]).toEqual([]);
  });

  it('explicit `tiers: {}` stays {} — no members anywhere (boot warns, does not seed)', () => {
    const p = writeConfig('empty-tiers.yaml', 'schemaVersion: 3\nclient:\n  port: 3999\nrouting:\n  tiers: {}\n');
    const cfg = loadConfig(p);
    expect(cfg.tiers).toEqual({});
    expect(resolveTierMembers(cfg.tiers).configured).toBe(false);
    for (const t of TIERS) expect(resolveTierMembers(cfg.tiers).tiers[t]).toEqual([]);
  });

  it('committed member lists are never merged with or replaced by the template', () => {
    const p = writeConfig(
      'mine.yaml',
      ['schemaVersion: 3', 'client:', '  port: 3999', 'routing:', '  tiers:', '    lite:', '      members:', '        - pattern: "mine/*"', '    pro:', '      members:', '        - pattern: "other/thing"', ''].join('\n')
    );
    const cfg = loadConfig(p);
    expect(cfg.tiers?.lite?.members).toEqual([{ pattern: 'mine/*' }]);
    expect(cfg.tiers?.pro?.members).toEqual([{ pattern: 'other/thing' }]);
    expect(cfg.tiers?.plus?.members).toBeUndefined(); // untouched: absent, NOT backfilled
    expect(cfg.tiers?.ultra?.members).toBeUndefined();
  });
});
