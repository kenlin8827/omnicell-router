import '../helpers/sandbox-home.js';
import { beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { configSnapshotPath, getConfigPath, loadConfig, saveRawConfig, upgradeConfigFile } from '../../src/config/index.js';
import { migrateConfig, projectDiskToPreviousVersion, SCHEMA_VERSION } from '../../src/config/schema.js';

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

function breakerScopeOf(disk: unknown, rule: string): unknown {
  const resilience = asRecord(disk)?.resilience;
  const breaker = asRecord(asRecord(resilience)?.circuitBreaker);
  const rules = asRecord(breaker?.rules);
  const trip = asRecord(rules?.trip);
  return asRecord(trip?.[rule])?.scope;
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

  it('projects the current disk shape onto the previous schema', () => {
    const projected = projectDiskToPreviousVersion({
      schemaVersion: SCHEMA_VERSION,
      client: { port: 4001 },
      routing: { strategy: 'cost', effortFallback: 'up' },
    });

    expect(projected?.version).toBe(SCHEMA_VERSION - 1);
    expect(projected?.disk.schemaVersion).toBe(SCHEMA_VERSION - 1);
    expect(asRecord(projected?.disk.client)?.port).toBe(4001);
    expect(asRecord(projected?.disk.routing)?.strategy).toBe('cost');
    // v24 adds NO layout row — `routing.auto.workProfile` rides the existing
    // `routing.auto` row — so the predecessor expresses every current path and
    // projecting backward drops nothing.
    expect(projected?.dropped).toEqual([]);
    expect(asRecord(projected?.disk.routing)?.effortFallback).toBe('up');
  });

  it('keeps the actual v27 snapshot when model rules cannot be represented there', () => {
    const previous = `schemaVersion: ${SCHEMA_VERSION - 1}\nclient:\n  port: 4411\nupstream:\n  proxy:\n    includes: [vendor/*]\n`;
    writeSnapshot(SCHEMA_VERSION - 1, previous);
    const current = `schemaVersion: ${SCHEMA_VERSION}\nclient:\n  port: 4455\nupstream:\n  proxy:\n    modelRules:\n      - pattern: vendor/*\n        egress: proxy\n        endpoint: B\n`;
    writeConfig(current);
    expect(projectDiskToPreviousVersion(parse(current))).toBeNull();
    expect(saveRawConfig(current).success).toBe(true);
    expect(fs.readFileSync(configSnapshotPath(SCHEMA_VERSION - 1), 'utf8')).toBe(previous);
  });

  it('does not fabricate a previous-version snapshot for a new install with model rules', () => {
    const current = `schemaVersion: ${SCHEMA_VERSION}\nupstream:\n  proxy:\n    modelRules:\n      - pattern: vendor/*\n        egress: proxy\n`;
    writeConfig(current);
    expect(saveRawConfig(current).success).toBe(true);
    expect(fs.existsSync(configSnapshotPath(SCHEMA_VERSION - 1))).toBe(false);
  });

  it('does not project named endpoints or conflicting older fields into v27', () => {
    expect(projectDiskToPreviousVersion({ schemaVersion: SCHEMA_VERSION, upstream: { proxy: {
      url: 'http://old.example:8080', modelRules: [],
      endpoints: [{ id: 'main', name: 'main', url: 'http://new.example:8080', primary: true }],
    } } })).toBeNull();
    expect(projectDiskToPreviousVersion({ schemaVersion: SCHEMA_VERSION, upstream: { proxy: {
      modelRules: [], includes: ['vendor/*'],
    } } })).toBeNull();
    expect(projectDiskToPreviousVersion({ schemaVersion: SCHEMA_VERSION, upstream: { proxy: {
      hostRules: [{ pattern: 'api.openai.com', egress: 'proxy', endpoint: 'HK' }],
    } } })).toBeNull();
    expect(projectDiskToPreviousVersion({ schemaVersion: SCHEMA_VERSION, upstream: { proxy: {
      mode: 'url', mihomo: { enabled: true },
    } } })).toBeNull();
    expect(projectDiskToPreviousVersion({ schemaVersion: SCHEMA_VERSION, upstream: { proxy: {
      mode: 'url', mihomo: { enabled: false },
    } } })).not.toBeNull();
  });

  it('does not project v28-only mihomo features into v27', () => {
    const project = (mihomo: Record<string, unknown>) => projectDiskToPreviousVersion({
      schemaVersion: SCHEMA_VERSION,
      upstream: { proxy: { mode: 'mihomo', mihomo } },
    });
    // A plain select config with standard targets is expressible at v27.
    expect(project({
      groupType: 'select',
      matchTarget: 'PROXY',
      rules: [{ type: 'DOMAIN-SUFFIX', payload: 'example.com', target: 'DIRECT' }],
      dns: { splitMode: 'off', directCountry: '' },
    })).not.toBeNull();
    // Fields v27 drops or rewrites must not be labeled v27.
    expect(project({ groups: [{ name: 'Gaming', type: 'select', proxies: ['DIRECT'] }] })).toBeNull();
    expect(project({ mainGroupGroups: ['Gaming'] })).toBeNull();
    expect(project({
      ruleProviders: [{ id: 'p', name: 'P', behavior: 'domain', format: 'yaml', url: 'https://example.com/p.yaml' }],
    })).toBeNull();
    expect(project({ groupType: 'load-balance' })).toBeNull();
    expect(project({ matchTarget: 'DIRECT' })).toBeNull();
    expect(project({ rules: [{ type: 'RULE-SET', payload: 'p', target: 'DIRECT' }] })).toBeNull();
    expect(project({ rules: [{ type: 'DOMAIN-SUFFIX', payload: 'example.com', target: 'Gaming' }] })).toBeNull();
    expect(project({ dns: { splitMode: 'rules', directCountry: '' } })).toBeNull();
    expect(project({ dns: { splitMode: 'off', directCountry: 'CN' } })).toBeNull();
  });

  it('keeps model_credential and provider_credential trip scopes in the previous-version layout (renamed at v27)', () => {
    const projected = projectDiskToPreviousVersion({
      schemaVersion: SCHEMA_VERSION,
      resilience: {
        circuitBreaker: {
          rules: {
            trip: {
              quota: { enabled: true, scope: 'model_credential' },
              rateLimit: { scope: 'provider_credential' },
            },
          },
        },
      },
    });

    expect(projected?.disk.schemaVersion).toBe(SCHEMA_VERSION - 1);
    expect(breakerScopeOf(projected?.disk, 'quota')).toBe('model_credential');
    expect(breakerScopeOf(projected?.disk, 'rateLimit')).toBe('provider_credential');
  });

  it('writes model_credential and provider_credential trip scopes into the shadow and round-trips back through the migration', () => {
    writeConfig(
      `schemaVersion: ${SCHEMA_VERSION}\nresilience:\n  circuitBreaker:\n    rules:\n      trip:\n        quota:\n          enabled: true\n          scope: model_credential\n        auth:\n          enabled: true\n          scope: provider_credential\n`
    );

    const saved = saveRawConfig(fs.readFileSync(cfgPath, 'utf8'));
    expect(saved.success).toBe(true);
    const shadow = parse(fs.readFileSync(configSnapshotPath(SCHEMA_VERSION - 1), 'utf8'));
    expect(shadow.schemaVersion).toBe(SCHEMA_VERSION - 1);
    expect(breakerScopeOf(shadow, 'quota')).toBe('model_credential');
    expect(breakerScopeOf(shadow, 'auth')).toBe('provider_credential');
    const live = parse(fs.readFileSync(cfgPath, 'utf8'));
    expect(breakerScopeOf(live, 'quota')).toBe('model_credential');
    expect(breakerScopeOf(live, 'auth')).toBe('provider_credential');

    const migrated = migrateConfig(shadow);
    expect(migrated.disk.schemaVersion).toBe(SCHEMA_VERSION);
    expect(breakerScopeOf(migrated.disk, 'quota')).toBe('model_credential');
    expect(breakerScopeOf(migrated.disk, 'auth')).toBe('provider_credential');
  });

  it('refreshes the previous-version shadow on save, so a downgrade keeps recent edits', () => {
    writeConfig(`schemaVersion: ${SCHEMA_VERSION}\nclient:\n  port: 4455\nrouting:\n  effortFallback: up\n`);

    const saved = saveRawConfig(fs.readFileSync(cfgPath, 'utf8'));

    expect(saved.success).toBe(true);
    const shadow = readVersion(configSnapshotPath(SCHEMA_VERSION - 1));
    expect(shadow.schemaVersion).toBe(SCHEMA_VERSION - 1);
    expect(shadow.client?.port).toBe(4455);
    // The predecessor expresses the fallback policy, so the shadow keeps it.
    expect(shadow.routing?.effortFallback).toBe('up');

    // A newer build later wrote the live file; the older build restores the
    // SHADOW with the values saved above — not an upgrade-time capture — and
    // the restored file upgrades back without losing them.
    writeConfig(yamlFor(SCHEMA_VERSION + 1, 4999));
    const result = upgradeConfigFile();

    expect(result.recoveredFrom).toBe(SCHEMA_VERSION + 1);
    expect(loadConfig(cfgPath).port).toBe(4455);
    expect(readVersion(cfgPath).routing?.effortFallback).toBe('up');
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

  it('lets the immediate predecessor win every field it can express', () => {
    // What the newer build left behind when this one took over.
    writeSnapshot(
      SCHEMA_VERSION,
      `schemaVersion: ${SCHEMA_VERSION}\nrouting:\n  strategy: quality\n  effortFallback: up\n`
    );
    // The old build's file: v17 expresses both routing paths, so an absent
    // `effortFallback` there is the operator's latest word, not a gap.
    writeConfig(`schemaVersion: ${SCHEMA_VERSION - 1}\nclient:\n  port: 4333\nrouting:\n  strategy: cost\n`);

    const result = upgradeConfigFile();

    expect(result.migrated).toBe(true);
    const live = readVersion(cfgPath);
    expect(live.schemaVersion).toBe(SCHEMA_VERSION);
    expect(live.client?.port).toBe(4333);
    // Expressibly edited there -> the old build's newer choice wins.
    expect(live.routing?.strategy).toBe('cost');
    // v20 adds no layout path the predecessor lacks, so nothing is carried back.
    expect(live.routing?.effortFallback).toBeUndefined();
  });

  it('closes the full round trip: upgrade, edit on the new build, downgrade, edit, upgrade back', () => {
    // 1. A v16 install upgrades to the current schema.
    writeConfig(yamlFor(SCHEMA_VERSION - 1, 4000));
    upgradeConfigFile();
    expect(readVersion(cfgPath).schemaVersion).toBe(SCHEMA_VERSION);

    // 2. Editing on the newer build refreshes the v17 shadow on every save;
    //    the predecessor expresses the fallback policy, so it keeps it.
    expect(
      saveRawConfig(
        `schemaVersion: ${SCHEMA_VERSION}\nclient:\n  port: 4001\nrouting:\n  effortFallback: up\n`
      ).success
    ).toBe(true);
    const shadow = readVersion(configSnapshotPath(SCHEMA_VERSION - 1));
    expect(shadow.client?.port).toBe(4001);
    expect(shadow.routing?.effortFallback).toBe('up');

    // 3. Downgrade: the older build keeps the newer file as its version's
    //    snapshot (what restoreSupportedSnapshot does) and runs the fresh
    //    v17 shadow, where the operator changes the port and the strategy
    //    while the fallback policy survives (v17 can express it).
    fs.copyFileSync(cfgPath, configSnapshotPath(SCHEMA_VERSION));
    writeConfig(
      `schemaVersion: ${SCHEMA_VERSION - 1}\nclient:\n  port: 4002\nrouting:\n  strategy: cost\n  effortFallback: up\n`
    );

    // 4. Upgrade back: every field the predecessor expresses comes back with it.
    const result = upgradeConfigFile();

    expect(result.migrated).toBe(true);
    const back = readVersion(cfgPath);
    expect(back.schemaVersion).toBe(SCHEMA_VERSION);
    expect(back.client?.port).toBe(4002);
    expect(back.routing?.strategy).toBe('cost');
    expect(back.routing?.effortFallback).toBe('up');
  });

});
