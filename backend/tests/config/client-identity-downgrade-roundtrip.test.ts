/**
 * Outbound client identity across a DOWNGRADE round trip (ADR-0052 + ADR-0016 §2).
 *
 * v18 has no row for `upstream.clientIdentity`, so a downgrade CLEARS the
 * section by construction: an older build meets a v19 file, keeps it as
 * `config.yaml.v19` and swaps in the v18 shadow. "Will an operator who
 * downgraded and upgraded again still get their policy?" is the question this
 * file answers — for the shipped defaults, for an operator's own values, for an
 * explicitly disabled policy, and for the case where nothing at all survives.
 *
 * The downgrade is not faked by editing `schemaVersion`: `simulateOldBuildBoot`
 * reproduces what an older build's `restoreSupportedSnapshot` does on disk
 * (preserve the newer file as its own version's snapshot, swap in the newest
 * snapshot it can read), so the round trip exercises the real recovery path.
 */
import '../helpers/sandbox-home.js';
import { beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import {
  configSnapshotPath,
  ensureDefaultConfigFile,
  getConfigPath,
  saveRawConfig,
  upgradeConfigFile,
} from '../../src/config/index.js';
import { projectDiskToPreviousVersion, SCHEMA_VERSION } from '../../src/config/schema.js';

const cfgPath = getConfigPath();
const OLD = SCHEMA_VERSION - 1;

const SHIPPED = { stripRequestHeaders: ['x-anthropic-*'], appendRequestHeaders: [] };

function reset(): void {
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  for (const entry of fs.readdirSync(path.dirname(cfgPath))) {
    if (entry.startsWith('config.yaml')) fs.rmSync(path.join(path.dirname(cfgPath), entry), { force: true });
  }
}

function readDisk(file = cfgPath): Record<string, any> {
  return parse(fs.readFileSync(file, 'utf8')) as Record<string, any>;
}

function section(file = cfgPath): unknown {
  return readDisk(file)?.upstream?.clientIdentity;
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

/** The "this install has no usable identity policy" boot warnings. */
function holeWarnings(warnings: string[]): string[] {
  return warnings.filter((w) => w.includes('is absent') || w.includes('is not a mapping'));
}

/** A current build's boot: template + upgrade + downgrade shadow. */
function bootCurrentBuild(): void {
  ensureDefaultConfigFile();
  captureWarnings(() => upgradeConfigFile());
}

/**
 * An OLDER build's boot (`restoreSupportedSnapshot`): the live file is newer
 * than it understands, so it keeps that file as its own version's snapshot and
 * swaps in the newest snapshot it can read.
 */
function simulateOldBuildBoot(): void {
  const fileVersion = readDisk().schemaVersion;
  if (fileVersion <= OLD) return;
  for (let v = OLD; v >= 0; v--) {
    const candidate = configSnapshotPath(v);
    if (!fs.existsSync(candidate)) continue;
    let snapshot: unknown;
    try {
      snapshot = parse(fs.readFileSync(candidate, 'utf8'));
    } catch {
      continue;
    }
    if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) continue;
    if ((snapshot as Record<string, unknown>).schemaVersion !== v) continue;
    fs.copyFileSync(cfgPath, configSnapshotPath(fileVersion));
    fs.copyFileSync(candidate, cfgPath);
    return;
  }
  throw new Error('no snapshot an older build could read — it would refuse to boot');
}

/** An operator saving on the OLD build: v18 layout, so the section cannot exist. */
function simulateOldBuildSave(patch: (disk: Record<string, any>) => void): void {
  const disk = readDisk();
  patch(disk);
  fs.writeFileSync(cfgPath, stringify({ schemaVersion: OLD, ...disk }), 'utf8');
}

beforeEach(reset);

describe('client identity survives a downgrade → upgrade round trip', () => {
  it('the shipped defaults come back after a downgrade clears them', () => {
    bootCurrentBuild();
    expect(section()).toEqual(SHIPPED);
    // The v18 shadow cannot express the section — that IS the clearing.
    expect(projectDiskToPreviousVersion(readDisk())?.dropped).toEqual(['upstream.clientIdentity']);

    simulateOldBuildBoot();
    expect(readDisk().schemaVersion).toBe(OLD);
    expect(section()).toBeUndefined();
    expect(section(configSnapshotPath(SCHEMA_VERSION))).toEqual(SHIPPED);

    const { result, warnings } = captureWarnings(() => upgradeConfigFile());
    expect(result.migrated).toBe(true);
    expect(result.fromVersion).toBe(OLD);
    expect(section()).toEqual(SHIPPED);
    // Restored from the preserved newer file, not silently re-defaulted.
    expect(warnings.some((w) => w.includes('carried upstream.clientIdentity forward'))).toBe(true);
    expect(holeWarnings(warnings)).toEqual([]);
  });

  it("an operator's own values win over the shipped defaults", () => {
    bootCurrentBuild();
    const custom = {
      stripRequestHeaders: ['x-anthropic-*', 'x-custom-*'],
      appendRequestHeaders: ['X-IDE-Type: WorkBuddy'],
    };
    expect(
      saveRawConfig(
        `schemaVersion: ${SCHEMA_VERSION}\nupstream:\n  clientIdentity:\n    stripRequestHeaders:\n      - x-anthropic-*\n      - x-custom-*\n    appendRequestHeaders:\n      - "X-IDE-Type: WorkBuddy"\n`
      ).success
    ).toBe(true);
    expect(section()).toEqual(custom);

    simulateOldBuildBoot();
    // Editing on the old build cannot reintroduce the section — v18 has no row.
    simulateOldBuildSave((disk) => {
      disk.client = { ...(disk.client ?? {}), port: 4002 };
    });
    expect(readDisk().schemaVersion).toBe(OLD);
    expect(section()).toBeUndefined();

    captureWarnings(() => upgradeConfigFile());
    expect(section()).toEqual(custom);
    expect(readDisk().client?.port).toBe(4002);
  });

  it('an explicitly disabled policy is NOT resurrected by the upgrade', () => {
    bootCurrentBuild();
    expect(
      saveRawConfig(
        `schemaVersion: ${SCHEMA_VERSION}\nupstream:\n  clientIdentity:\n    stripRequestHeaders: []\n    appendRequestHeaders: []\n`
      ).success
    ).toBe(true);

    simulateOldBuildBoot();
    const { warnings } = captureWarnings(() => upgradeConfigFile());

    expect(section()).toEqual({ stripRequestHeaders: [], appendRequestHeaders: [] });
    expect(holeWarnings(warnings)).toEqual([]);
  });

  it('materialises the defaults when nothing at all survived the downgrade', () => {
    bootCurrentBuild();
    simulateOldBuildBoot();
    // The preserved newer file is gone too — a genuinely empty slate.
    fs.rmSync(configSnapshotPath(SCHEMA_VERSION), { force: true });
    expect(section()).toBeUndefined();

    const { result, warnings } = captureWarnings(() => upgradeConfigFile());

    expect(result.migrated).toBe(true);
    expect(section()).toEqual(SHIPPED);
    expect(warnings.some((w) => w.includes('carried upstream.clientIdentity forward'))).toBe(false);
    expect(holeWarnings(warnings)).toEqual([]);
  });

  it('falls back to the shipped defaults when the preserved file never had the section', () => {
    // A v19 file whose section was deleted before the downgrade: carry-forward
    // has nothing to restore, so the migration's materialisation is the answer.
    fs.writeFileSync(cfgPath, stringify({ schemaVersion: SCHEMA_VERSION, client: { port: 4000 } }), 'utf8');
    const projected = projectDiskToPreviousVersion(readDisk());
    fs.writeFileSync(configSnapshotPath(OLD), stringify(projected!.disk), 'utf8');
    fs.copyFileSync(cfgPath, configSnapshotPath(SCHEMA_VERSION));
    expect(section(configSnapshotPath(SCHEMA_VERSION))).toBeUndefined();

    simulateOldBuildBoot();
    const { warnings } = captureWarnings(() => upgradeConfigFile());

    expect(section()).toEqual(SHIPPED);
    expect(warnings.some((w) => w.includes('carried upstream.clientIdentity forward'))).toBe(false);
  });
});
