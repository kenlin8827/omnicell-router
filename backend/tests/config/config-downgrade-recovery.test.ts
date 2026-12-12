import '../helpers/sandbox-home.js';
import { beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { configSnapshotPath, getConfigPath, loadConfig, saveRawConfig, upgradeConfigFile } from '../../src/config/index.js';
import { projectDiskToPreviousVersion, SCHEMA_VERSION } from '../../src/config/schema.js';

/**
 * Downgrade recovery (ADR-0016 §2): a config.yaml written by a NEWER build
 * must not brick an older install. Boot restores the newest per-version
 * snapshot it can read, preserves the newer file as that version's snapshot,
 * and only fails when nothing recoverable exists.
 */

const cfgPath = getConfigPath();
const NEWER = SCHEMA_VERSION + 1;

function yamlFor(version: number, port: number): string {
  return `schemaVersion: ${version}\nclient:\n  port: ${port}\n`;
}

function writeConfig(body: string): void {
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, body, 'utf8');
}

function writeSnapshot(version: number, body: string): void {
  fs.writeFileSync(configSnapshotPath(version), body, 'utf8');
}

function readVersion(file: string): {
  schemaVersion: number;
  client?: { port?: number };
  routing?: { effortFallback?: string; strategy?: string };
} {
  return parse(fs.readFileSync(file, 'utf8'));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

beforeEach(() => {
  for (const entry of fs.readdirSync(path.dirname(cfgPath))) {
    if (entry.startsWith('config.yaml')) fs.rmSync(path.join(path.dirname(cfgPath), entry), { force: true });
  }
});

describe('config downgrade recovery (ADR-0016)', () => {
  it('keeps the pre-upgrade bytes as a per-version snapshot', () => {
    writeConfig(yamlFor(SCHEMA_VERSION - 1, 4444));

    const result = upgradeConfigFile();

    expect(result.migrated).toBe(true);
    expect(result.fromVersion).toBe(SCHEMA_VERSION - 1);
    expect(result.recoveredFrom).toBeUndefined();
    const snapshot = readVersion(configSnapshotPath(SCHEMA_VERSION - 1));
    expect(snapshot.schemaVersion).toBe(SCHEMA_VERSION - 1);
    expect(snapshot.client?.port).toBe(4444);
    expect(readVersion(cfgPath).schemaVersion).toBe(SCHEMA_VERSION);
    expect(loadConfig(cfgPath).port).toBe(4444);
  });

  it('restores the newest supported snapshot when the file comes from a newer build', () => {
    writeConfig(yamlFor(NEWER, 4999));
    writeSnapshot(SCHEMA_VERSION, yamlFor(SCHEMA_VERSION, 4321));

    const result = upgradeConfigFile();

    expect(result.migrated).toBe(true);
    expect(result.recoveredFrom).toBe(NEWER);
    expect(result.fromVersion).toBe(SCHEMA_VERSION);
    const live = readVersion(cfgPath);
    expect(live.schemaVersion).toBe(SCHEMA_VERSION);
    expect(live.client?.port).toBe(4321);
    // The unreadable newer file survives as the snapshot for ITS version.
    const preserved = readVersion(configSnapshotPath(NEWER));
    expect(preserved.schemaVersion).toBe(NEWER);
    expect(preserved.client?.port).toBe(4999);
    expect(loadConfig(cfgPath).port).toBe(4321);
  });

  it('prefers the highest readable snapshot and skips corrupt or mislabelled ones', () => {
    writeConfig(yamlFor(NEWER, 4999));
    writeSnapshot(SCHEMA_VERSION - 2, yamlFor(SCHEMA_VERSION - 2, 4100));
    writeSnapshot(SCHEMA_VERSION - 1, yamlFor(SCHEMA_VERSION - 1, 4200));
    writeSnapshot(SCHEMA_VERSION - 3, 'client: [unterminated');
    // Declares a version that disagrees with its filename — never a source.
    writeSnapshot(SCHEMA_VERSION, yamlFor(NEWER, 5000));

    const result = upgradeConfigFile();

    expect(result.recoveredFrom).toBe(NEWER);
    expect(result.fromVersion).toBe(SCHEMA_VERSION - 1);
    expect(loadConfig(cfgPath).port).toBe(4200);
    expect(readVersion(cfgPath).schemaVersion).toBe(SCHEMA_VERSION);
    // The chosen snapshot is rewritten at its own version, and older snapshots
    // are never mutated.
    const rewritten = readVersion(configSnapshotPath(SCHEMA_VERSION - 1));
    expect(rewritten.schemaVersion).toBe(SCHEMA_VERSION - 1);
    expect(rewritten.client?.port).toBe(4200);
    const older = readVersion(configSnapshotPath(SCHEMA_VERSION - 2));
    expect(older.schemaVersion).toBe(SCHEMA_VERSION - 2);
    expect(older.client?.port).toBe(4100);
  });

  it('still refuses to boot with no recoverable snapshot', () => {
    writeConfig(yamlFor(NEWER, 4999));

    expect(() => upgradeConfigFile()).toThrow(/NEWER than this build/);

    const live = readVersion(cfgPath);
    expect(live.schemaVersion).toBe(NEWER);
    expect(live.client?.port).toBe(4999);
    expect(fs.existsSync(configSnapshotPath(NEWER))).toBe(false);
  });

  it('projects the current disk shape onto the previous schema, dropping unexpressible paths', () => {
    const projected = projectDiskToPreviousVersion({
      schemaVersion: SCHEMA_VERSION,
      client: { port: 4001 },
      routing: { strategy: 'cost', effortFallback: 'up' },
    });

    expect(projected?.version).toBe(SCHEMA_VERSION - 1);
    expect(projected?.disk.schemaVersion).toBe(SCHEMA_VERSION - 1);
    expect(asRecord(projected?.disk.client)?.port).toBe(4001);
    expect(asRecord(projected?.disk.routing)?.strategy).toBe('cost');
    // v17-only row: the v16 layout has no path for it, so it cannot leak in.
    expect(projected?.dropped).toContain('routing.effortFallback');
    expect(asRecord(projected?.disk.routing)?.effortFallback).toBeUndefined();
  });

  it('refreshes the previous-version shadow on save, so a downgrade keeps recent edits', () => {
    writeConfig(`schemaVersion: ${SCHEMA_VERSION}\nclient:\n  port: 4455\nrouting:\n  effortFallback: up\n`);

    const saved = saveRawConfig(fs.readFileSync(cfgPath, 'utf8'));

    expect(saved.success).toBe(true);
    const shadow = readVersion(configSnapshotPath(SCHEMA_VERSION - 1));
    expect(shadow.schemaVersion).toBe(SCHEMA_VERSION - 1);
    expect(shadow.client?.port).toBe(4455);
    expect(shadow.routing?.effortFallback).toBeUndefined();

    // A newer build later wrote the live file; the older build restores the
    // SHADOW with the value saved above — not an upgrade-time capture.
    writeConfig(yamlFor(SCHEMA_VERSION + 1, 4999));
    const result = upgradeConfigFile();

    expect(result.recoveredFrom).toBe(SCHEMA_VERSION + 1);
    expect(loadConfig(cfgPath).port).toBe(4455);
    expect(readVersion(configSnapshotPath(SCHEMA_VERSION + 1)).schemaVersion).toBe(SCHEMA_VERSION + 1);
  });

  it('materialises the intermediate version when an upgrade skips it', () => {
    writeConfig(yamlFor(SCHEMA_VERSION - 2, 4111));

    const result = upgradeConfigFile();

    expect(result.migrated).toBe(true);
    const shadow = readVersion(configSnapshotPath(SCHEMA_VERSION - 1));
    expect(shadow.schemaVersion).toBe(SCHEMA_VERSION - 1);
    expect(shadow.client?.port).toBe(4111);
    // The exact pre-upgrade bytes still live at their own version.
    expect(readVersion(configSnapshotPath(SCHEMA_VERSION - 2)).schemaVersion).toBe(SCHEMA_VERSION - 2);
    expect(readVersion(cfgPath).schemaVersion).toBe(SCHEMA_VERSION);
  });

  it('carries current-only fields back when the immediate predecessor upgrades', () => {
    // What the newer build left behind when this one took over.
    writeSnapshot(
      SCHEMA_VERSION,
      `schemaVersion: ${SCHEMA_VERSION}\nrouting:\n  strategy: quality\n  effortFallback: up\n`
    );
    // The old build's file: it can express `strategy` but not `effortFallback`.
    writeConfig(`schemaVersion: ${SCHEMA_VERSION - 1}\nclient:\n  port: 4333\nrouting:\n  strategy: cost\n`);

    const result = upgradeConfigFile();

    expect(result.migrated).toBe(true);
    const live = readVersion(cfgPath);
    expect(live.schemaVersion).toBe(SCHEMA_VERSION);
    expect(live.client?.port).toBe(4333);
    // Not expressible in v16 -> returned from the kept newer file.
    expect(live.routing?.effortFallback).toBe('up');
    // Expressible there -> the old build's newer choice wins.
    expect(live.routing?.strategy).toBe('cost');
  });

  it('closes the full round trip: upgrade, edit on the new build, downgrade, edit, upgrade back', () => {
    // 1. A v16 install upgrades to the current schema.
    writeConfig(yamlFor(SCHEMA_VERSION - 1, 4000));
    upgradeConfigFile();
    expect(readVersion(cfgPath).schemaVersion).toBe(SCHEMA_VERSION);

    // 2. Editing on the newer build refreshes the v16 shadow on every save,
    //    and the v17-only field is absent there because v16 cannot express it.
    expect(
      saveRawConfig(
        `schemaVersion: ${SCHEMA_VERSION}\nclient:\n  port: 4001\nrouting:\n  effortFallback: up\n`
      ).success
    ).toBe(true);
    const shadow = readVersion(configSnapshotPath(SCHEMA_VERSION - 1));
    expect(shadow.client?.port).toBe(4001);
    expect(shadow.routing?.effortFallback).toBeUndefined();

    // 3. Downgrade: the older build keeps the newer file as its version's
    //    snapshot (what restoreSupportedSnapshot does) and runs the fresh
    //    v16 shadow, where the operator changes the port and the strategy.
    fs.copyFileSync(cfgPath, configSnapshotPath(SCHEMA_VERSION));
    writeConfig(`schemaVersion: ${SCHEMA_VERSION - 1}\nclient:\n  port: 4002\nrouting:\n  strategy: cost\n`);

    // 4. Upgrade back: expressible edits win, the newer-only field returns.
    const result = upgradeConfigFile();

    expect(result.migrated).toBe(true);
    const back = readVersion(cfgPath);
    expect(back.schemaVersion).toBe(SCHEMA_VERSION);
    expect(back.client?.port).toBe(4002);
    expect(back.routing?.strategy).toBe('cost');
    expect(back.routing?.effortFallback).toBe('up');
  });

});
