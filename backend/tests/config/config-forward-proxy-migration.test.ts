import '../helpers/sandbox-home.js';
import { describe, it, expect } from 'bun:test';
import { migrateConfig, SCHEMA_VERSION } from '../../src/config/schema.js';

/**
 * schemaVersion 10 — `forwardProxy.requireCredential` is retired (ADR-0008 §3)
 * and the section itself is RENAMED to `ingressProxy`.
 *
 * The inbound proxy authenticates nobody, so the switch has no meaning. This
 * pins the three things a hand-edited file can get wrong: the retired key must
 * not survive, the section must arrive under its new name, and a file that
 * never had either must migrate unchanged (the idempotence contract the whole
 * chain relies on).
 */

describe('schemaVersion 10: requireCredential retirement + the ingressProxy rename', () => {
  it('drops the retired switch, renames the section, and leaves every other key alone', () => {
    const { disk, fromVersion } = migrateConfig({
      schemaVersion: 9,
      forwardProxy: { enabled: true, port: 4555, requireCredential: true, intercept: 'claims' },
    });
    expect(fromVersion).toBe(9);
    expect(disk.schemaVersion).toBe(SCHEMA_VERSION);
    // The OLD spelling must be gone in both senses: no retired key, no old name.
    expect('forwardProxy' in disk).toBe(false);
    const fp = disk.ingressProxy as unknown as Record<string, unknown>;
    expect(fp).toBeDefined();
    expect('requireCredential' in fp).toBe(false);
    expect(fp.enabled).toBe(true);
    expect(fp.port).toBe(4555);
    expect(fp.intercept).toBe('claims');
  });

  it('migrates a file without the retired key as the identity (idempotent re-migration)', () => {
    const first = migrateConfig({ schemaVersion: 7, forwardProxy: { enabled: true } });
    const second = migrateConfig(first.disk);
    expect(second.fromVersion).toBe(SCHEMA_VERSION);
    expect(JSON.stringify(second.disk)).toBe(JSON.stringify(first.disk));
    // The rename happened exactly once: a re-migration must not need it again.
    expect('forwardProxy' in second.disk).toBe(false);
    expect(second.disk.ingressProxy).toEqual({ enabled: true });
  });
});
