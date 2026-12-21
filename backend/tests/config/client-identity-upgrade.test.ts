/**
 * Outbound client identity: every way an install can end up WITHOUT the
 * section must be either materialised or made visible (ADR-0052).
 *
 * The runtime has no fallback, so "absent" means "forward every client
 * header". The v18→v19 migration materialises the shipped defaults; the cases
 * it cannot repair (a malformed `upstream` node, a file already at the current
 * schema, a non-mapping section) must at least WARN at boot — and must never
 * be silently rewritten, because "delete the key = strip nothing" is a
 * deliberate, documented operator state.
 */
import '../helpers/sandbox-home.js';
import { beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { defaultConfigYaml, ensureDefaultConfigFile, getConfigPath, upgradeConfigFile } from '../../src/config/index.js';
import { SCHEMA_VERSION } from '../../src/config/schema.js';

const cfgPath = getConfigPath();

function reset(): void {
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  for (const entry of fs.readdirSync(path.dirname(cfgPath))) {
    if (entry.startsWith('config.yaml')) fs.rmSync(path.join(path.dirname(cfgPath), entry), { force: true });
  }
}

function writeConfig(body: string): void {
  fs.writeFileSync(cfgPath, body, 'utf8');
}

function readDisk(): Record<string, any> {
  return parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, any>;
}

/** Run `fn` with console.warn captured. */
function captureWarnings<T>(fn: () => T): { result: T; warnings: string[] } {
  const warnings: string[] = [];
  const real = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    return { result: fn(), warnings };
  } finally {
    console.warn = real;
  }
}

/** The three "this install has no usable identity policy" boot warnings. */
function holeWarnings(warnings: string[]): string[] {
  return warnings.filter((w) => w.includes('is absent') || w.includes('is not a mapping'));
}

beforeEach(reset);

describe('client identity is materialised on a FRESH install', () => {
  it('the default template carries the shipped defaults', () => {
    const tpl = parse(defaultConfigYaml()) as Record<string, any>;
    expect(tpl.schemaVersion).toBe(SCHEMA_VERSION);
    expect(tpl.upstream.clientIdentity).toEqual({
      stripRequestHeaders: ['x-anthropic-*'],
      appendRequestHeaders: [],
    });
  });

  it('ensureDefaultConfigFile writes a file that already has the section', () => {
    const { created } = ensureDefaultConfigFile();
    expect(created).toBe(true);
    expect(readDisk().upstream.clientIdentity.stripRequestHeaders).toEqual(['x-anthropic-*']);
  });

  it('a fresh file never trips the boot warning', () => {
    ensureDefaultConfigFile();
    const { warnings } = captureWarnings(() => upgradeConfigFile());
    expect(holeWarnings(warnings)).toEqual([]);
  });
});

describe('client identity upgrade: v18 → v19', () => {
  it('materialises the section and does not warn about an absent one', () => {
    writeConfig('schemaVersion: 18\nclient:\n  port: 4000\nupstream:\n  proxy:\n    enabled: true\n');
    const { result, warnings } = captureWarnings(() => upgradeConfigFile());

    expect(result.migrated).toBe(true);
    expect(readDisk().upstream.clientIdentity).toEqual({
      stripRequestHeaders: ['x-anthropic-*'],
      appendRequestHeaders: [],
    });
    expect(warnings.filter((w) => w.includes('`upstream.clientIdentity` is absent'))).toEqual([]);
  });

  it('a malformed upstream node is preserved and reported, never silently dropped', () => {
    writeConfig('schemaVersion: 18\nclient:\n  port: 4000\nupstream: null\n');
    const { result, warnings } = captureWarnings(() => upgradeConfigFile());

    expect(result.migrated).toBe(true);
    const disk = readDisk();
    expect(disk.schemaVersion).toBe(SCHEMA_VERSION);
    expect(disk.upstream).toBeNull(); // the operator's node survives untouched
    expect(warnings.some((w) => w.includes('`upstream` is not a mapping'))).toBe(true);
  });
});

describe('client identity: an absent section on a CURRENT-version file', () => {
  it('is reported and NOT written back (an operator deletion is not undone)', () => {
    writeConfig(`schemaVersion: ${SCHEMA_VERSION}\nclient:\n  port: 4000\nupstream:\n  proxy:\n    enabled: true\n`);
    const before = fs.readFileSync(cfgPath, 'utf8');
    const { result, warnings } = captureWarnings(() => upgradeConfigFile());

    expect(result.migrated).toBe(false);
    expect(fs.readFileSync(cfgPath, 'utf8')).toBe(before);
    expect(warnings.some((w) => w.includes('`upstream.clientIdentity` is absent'))).toBe(true);
  });

  it('an explicitly EMPTY section is the deliberate "off" spelling and stays silent', () => {
    writeConfig(
      `schemaVersion: ${SCHEMA_VERSION}\nclient:\n  port: 4000\nupstream:\n  clientIdentity:\n    stripRequestHeaders: []\n    appendRequestHeaders: []\n`
    );
    const { warnings } = captureWarnings(() => upgradeConfigFile());
    expect(holeWarnings(warnings)).toEqual([]);
  });

  it('a non-mapping section is reported', () => {
    writeConfig(`schemaVersion: ${SCHEMA_VERSION}\nclient:\n  port: 4000\nupstream:\n  clientIdentity: nope\n`);
    const { warnings } = captureWarnings(() => upgradeConfigFile());
    expect(warnings.some((w) => w.includes('`upstream.clientIdentity` is not a mapping'))).toBe(true);
  });
});
