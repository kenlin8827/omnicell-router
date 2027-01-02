/**
 * Config disk-format schema evolution (ADR-0016).
 *
 * The config.yaml ON-DISK format is versioned (`schemaVersion`, first key) and
 * grouped; the RUNTIME `RouterConfig` stays FLAT (every consumer reads
 * `config.tiers`, `config.retry`, … — grouping is a disk concern only).
 *
 * FILE LAYOUT (version-specific knowledge lives in the version's file):
 *   - `migrations/v0-to-v1.ts`, `v1-to-v2.ts`, … EACH owns the COMPLETE
 *     knowledge of its target version: the layout table
 *     (`SECTION_MOVES_V<n>`), the disk type (`DiskConfigV<n>`), and the
 *     migration transform. FROZEN after release — the chain only appends.
 *   - `layout.ts`: version-agnostic mechanics (path get/set, bidirectional
 *     expansion, disk→runtime path translation for the comment annotator).
 *   - THIS file: the chain machinery only — assemble `MIGRATIONS` in order,
 *     bind the LATEST layout as the current one, and expose
 *     `migrateConfig` (strict one-step-at-a-time walk) plus the
 *     current-version writers/readers used by config/index.ts.
 *
 * Evolution rules (binding):
 *   - Upgrade walks the chain strictly one step at a time (never skipping
 *     versions); the final skeleton is the composition of all steps.
 *   - Business clamping (junk → default, ms floors, …) stays in loadConfig's
 *     value cleaners — migrations move shapes, never enforce semantics.
 *   - Writers ALWAYS emit the current version (a save upgrades the file).
 *     There is no inverse migration: the previous version's shadow file is a
 *     forward-only layout PROJECTION of the current shape through that
 *     version's own layout table (`projectDiskToPreviousVersion`), plus any
 *     narrow value back-projection a migration step declares for a token it
 *     renamed (`Migration.projectBack`).
 *   - A file authored against a NEWER schema than this build takes the boot
 *     recovery path first (`upgradeConfigFile` restores the newest per-version
 *     snapshot this build can read and keeps the newer file); with no such
 *     snapshot it refuses to load (fail-safe: defaults + one warn — the same
 *     "upgrade OCR" contract as the env-container import gate). `migrateConfig`
 *     itself never interprets a newer file.
 */
import { legacySurfaceWarnings, migrationV0ToV1, SECTION_MOVES_V1 } from './migrations/v0-to-v1.js';
import { migrationV1ToV2, SECTION_MOVES_V2 } from './migrations/v1-to-v2.js';
import { migrationV2ToV3, SECTION_MOVES_V3 } from './migrations/v2-to-v3.js';
import { migrationV3ToV4, SECTION_MOVES_V4 } from './migrations/v3-to-v4.js';
import { migrationV4ToV5, SECTION_MOVES_V5 } from './migrations/v4-to-v5.js';
import { migrationV5ToV6, SECTION_MOVES_V6 } from './migrations/v5-to-v6.js';
import { migrationV6ToV7, SECTION_MOVES_V7 } from './migrations/v6-to-v7.js';
import { migrationV7ToV8, SECTION_MOVES_V8 } from './migrations/v7-to-v8.js';
import { migrationV8ToV9, SECTION_MOVES_V9 } from './migrations/v8-to-v9.js';
import { migrationV9ToV10, SECTION_MOVES_V10 } from './migrations/v9-to-v10.js';
import { migrationV10ToV11, SECTION_MOVES_V11 } from './migrations/v10-to-v11.js';
import { migrationV11ToV12, SECTION_MOVES_V12 } from './migrations/v11-to-v12.js';
import { migrationV12ToV13, SECTION_MOVES_V13 } from './migrations/v12-to-v13.js';
import { migrationV13ToV14, SECTION_MOVES_V14 } from './migrations/v13-to-v14.js';
import { migrationV14ToV15, SECTION_MOVES_V15 } from './migrations/v14-to-v15.js';
import { migrationV15ToV16, SECTION_MOVES_V16 } from './migrations/v15-to-v16.js';
import { migrationV16ToV17, SECTION_MOVES_V17 } from './migrations/v16-to-v17.js';
import { migrationV17ToV18, SECTION_MOVES_V18 } from './migrations/v17-to-v18.js';
import { migrationV18ToV19, SECTION_MOVES_V19 } from './migrations/v18-to-v19.js';
import { migrationV19ToV20, SECTION_MOVES_V20 } from './migrations/v19-to-v20.js';
import { migrationV20ToV21, SECTION_MOVES_V21 } from './migrations/v20-to-v21.js';
import { migrationV21ToV22, SECTION_MOVES_V22 } from './migrations/v21-to-v22.js';
import { migrationV22ToV23, SECTION_MOVES_V23 } from './migrations/v22-to-v23.js';
import { migrationV23ToV24, SECTION_MOVES_V24 } from './migrations/v23-to-v24.js';
import { migrationV24ToV25, SECTION_MOVES_V25 } from './migrations/v24-to-v25.js';
import { migrationV25ToV26, SECTION_MOVES_V26 } from './migrations/v25-to-v26.js';
import { migrationV26ToV27, SECTION_MOVES_V27 } from './migrations/v26-to-v27.js';
import { migrationV27ToV28, SECTION_MOVES_V28, type DiskConfigV28 } from './migrations/v27-to-v28.js';
import {
  getPath,
  setPath,
  toDiskConfigWith,
  toRuntimeConfigWith,
  toRuntimePathWith,
  type SectionMove,
} from './layout.js';
import type { RouterConfig } from './types.js';

export const SCHEMA_VERSION = 28;

/** The current disk type — re-exported from the LATEST version's file. */
export type DiskConfig = DiskConfigV28;

/**
 * The CURRENT layout pointer. Bump to `SECTION_MOVES_V<n>` when the newest
 * migration file ships — the single edit a new version makes here.
 */
const LATEST_LAYOUT: ReadonlyArray<SectionMove> = SECTION_MOVES_V28;

/**
 * Per-version layout tables, indexed by the version they describe (v0 has
 * none — it was the pre-grouping flat shape). Every table stays exported by
 * its frozen migration file, so the current build can PROJECT its disk shape
 * back to the previous version without an inverse migration: the downgrade
 * shadow writes `config.yaml.v<current-1>` from the CURRENT runtime values
 * through the previous table. A step that renamed a value token may also
 * declare `projectBack` to restore the token the previous build reads; layout
 * projection never becomes a full inverse migration.
 */
const LAYOUT_BY_VERSION: ReadonlyArray<ReadonlyArray<SectionMove> | undefined> = [
  undefined,
  SECTION_MOVES_V1,
  SECTION_MOVES_V2,
  SECTION_MOVES_V3,
  SECTION_MOVES_V4,
  SECTION_MOVES_V5,
  SECTION_MOVES_V6,
  SECTION_MOVES_V7,
  SECTION_MOVES_V8,
  SECTION_MOVES_V9,
  SECTION_MOVES_V10,
  SECTION_MOVES_V11,
  SECTION_MOVES_V12,
  SECTION_MOVES_V13,
  SECTION_MOVES_V14,
  SECTION_MOVES_V15,
  SECTION_MOVES_V16,
  SECTION_MOVES_V17,
  SECTION_MOVES_V18,
  SECTION_MOVES_V19,
  SECTION_MOVES_V20,
  SECTION_MOVES_V21,
  SECTION_MOVES_V22,
  SECTION_MOVES_V23,
  SECTION_MOVES_V24,
  SECTION_MOVES_V25,
  SECTION_MOVES_V26,
  SECTION_MOVES_V27,
  SECTION_MOVES_V28,
];

/**
 * True when every value a v28 mihomo section carries is expressible in the
 * v27 reader (ADR-0016 amendment 2026-12-29). A v27 build drops `groups`,
 * `mainGroupGroups`, `ruleProviders` and `matchTarget`, collapses
 * `groupType: 'load-balance'` to `select`, drops `RULE-SET` rules, rewrites an
 * unknown rule target to `PROXY`, and ignores DNS `splitMode` / `directCountry`
 * — each of those silently changes the egress, so such a config gets no v27
 * shadow.
 */
function mihomoExpressibleInV27(mihomo: Record<string, unknown>): boolean {
  const nonempty = (value: unknown) => Array.isArray(value) && value.length > 0;
  if (nonempty(mihomo.groups) || nonempty(mihomo.mainGroupGroups) || nonempty(mihomo.ruleProviders)) return false;
  if (mihomo.groupType === 'load-balance') return false;
  if (typeof mihomo.matchTarget === 'string' && mihomo.matchTarget.trim() && mihomo.matchTarget.trim() !== 'PROXY') return false;
  const rules = Array.isArray(mihomo.rules) ? mihomo.rules : [];
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) continue;
    const row = rule as Record<string, unknown>;
    const type = typeof row.type === 'string' ? row.type.trim().toUpperCase() : '';
    if (type === 'RULE-SET') return false;
    const target = typeof row.target === 'string' ? row.target.trim() : '';
    if (target && target !== 'PROXY' && target !== 'DIRECT' && target !== 'REJECT') return false;
  }
  const dns = mihomo.dns;
  if (dns && typeof dns === 'object' && !Array.isArray(dns)) {
    const d = dns as Record<string, unknown>;
    const splitMode = typeof d.splitMode === 'string' ? d.splitMode.trim() : '';
    if (splitMode && splitMode !== 'off') return false;
    const directCountry = typeof d.directCountry === 'string' ? d.directCountry.trim() : '';
    if (directCountry) return false;
  }
  return true;
}

export interface PreviousVersionProjection {
  version: number;
  /** Disk shape at `version`, `schemaVersion` first key included. */
  disk: Record<string, unknown>;
  /** Disk paths of the current layout the previous version cannot express. */
  dropped: string[];
}

/**
 * Project a CURRENT-version disk shape back to the immediately previous
 * schema (ADR-0016 §2). Round-trips through the runtime flat shape, so the
 * previous version's own layout table decides which paths survive; a narrow
 * step-owned `projectBack` hook restores renamed value tokens the previous
 * build's reader understands. Returns null when there is no previous schema
 * (v1).
 */
export function projectDiskToPreviousVersion(disk: Record<string, unknown>): PreviousVersionProjection | null {
  const version = SCHEMA_VERSION - 1;
  const moves = LAYOUT_BY_VERSION[version];
  if (!moves) return null;
  // v27 cannot express modelRules, hostRules or named endpoints. Labeling these v27
  // would make an old build silently pick a different egress.
  // Keep the real v27 snapshot instead of inventing an inverse migration.
  const proxy = getPath(disk, 'upstream.proxy');
  if (version === 27 && proxy && typeof proxy === 'object' && !Array.isArray(proxy)) {
    const row = proxy as Record<string, unknown>;
    const nonempty = (value: unknown) => Array.isArray(value) && value.length > 0;
    if (nonempty(row.modelRules) || nonempty(row.hostRules) || nonempty(row.endpoints) || nonempty(row.routes)) return null;
    // A current table explicitly overrides old list fields, even if it is
    // empty. A v27 reader would instead apply those fields.
    if ('modelRules' in row && (nonempty(row.includes) || nonempty(row.excludes))) return null;
    const mihomo = row.mihomo;
    if (mihomo && typeof mihomo === 'object' && !Array.isArray(mihomo)) {
      const section = mihomo as Record<string, unknown>;
      if (row.mode === 'url' && section.enabled === true) return null;
      if (!mihomoExpressibleInV27(section)) return null;
    }
  }
  const flat = toRuntimeConfigWith(LATEST_LAYOUT, disk);
  const projected = toDiskConfigWith(moves, flat);
  const projectedDisk: Record<string, unknown> = { schemaVersion: version, ...projected };
  const step = MIGRATIONS.find((m) => m.from === version);
  const diskWithValues: Record<string, unknown> = step?.projectBack ? step.projectBack(projectedDisk) : projectedDisk;
  const expressible = new Set(moves.map(([diskPath]) => diskPath));
  return {
    version,
    disk: { schemaVersion: version, ...diskWithValues },
    dropped: LATEST_LAYOUT.map(([diskPath]) => diskPath).filter((p) => !expressible.has(p)),
  };
}

/**
 * Carry-forward for a round trip (ADR-0016 §2): when a file from the
 * IMMEDIATE predecessor is upgraded, any current-layout path that version's
 * table has no row for could not have been edited there, so its value is
 * taken from `config.yaml.v<current>` — the file kept when the newer build was
 * last replaced by this one. A deeper source version is deliberately NOT
 * carried: its layout differs semantically (v12's `classifier` vs v13's
 * `judge`), and the migration already chose the right values.
 */
export function carryForwardFromPreviousSnapshot(
  disk: Record<string, unknown>,
  sourceVersion: number,
  snapshot: Record<string, unknown>,
): string[] {
  if (sourceVersion !== SCHEMA_VERSION - 1) return [];
  const source = LAYOUT_BY_VERSION[sourceVersion];
  if (!source) return [];
  const expressible = new Set(source.map(([diskPath]) => diskPath));
  const carried: string[] = [];
  for (const [diskPath] of LATEST_LAYOUT) {
    if (expressible.has(diskPath)) continue;
    const value = getPath(snapshot, diskPath);
    if (value === undefined) continue;
    setPath(disk, diskPath, value);
    carried.push(diskPath);
  }
  return carried;
}

export interface Migration {
  from: number;
  to: number;
  /** Deprecation notices emitted once per process when this step runs. */
  warn: string[];
  /** Pure disk-shape transform. Frozen after release. */
  migrate: (disk: Record<string, unknown>) => Record<string, unknown>;
  /**
   * Optional value back-projection for the downgrade shadow (ADR-0016 §2):
   * map a token this step renamed back to the spelling the previous build
   * reads. Pure and step-owned; shape stays the layout table's job.
   */
  projectBack?: (disk: Record<string, unknown>) => Record<string, unknown>;
}

/**
 * The evolution chain — assembled IN ORDER from the per-version files.
 * v0 = a config.yaml without `schemaVersion` (every file authored before
 * ADR-0016 — the legacy FLAT runtime-shaped layout).
 */
const MIGRATIONS: ReadonlyArray<Migration> = [
  migrationV0ToV1,
  migrationV1ToV2,
  migrationV2ToV3,
  migrationV3ToV4,
  migrationV4ToV5,
  migrationV5ToV6,
  migrationV6ToV7,
  migrationV7ToV8,
  migrationV8ToV9,
  migrationV9ToV10,
  migrationV10ToV11,
  migrationV11ToV12,
  migrationV12ToV13,
  migrationV13ToV14,
  migrationV14ToV15,
  migrationV15ToV16,
  migrationV16ToV17,
  migrationV17ToV18,
  migrationV18ToV19,
  migrationV19ToV20,
  migrationV20ToV21,
  migrationV21ToV22,
  migrationV22ToV23,
  migrationV23ToV24,
  migrationV24ToV25,
  migrationV25ToV26,
  migrationV26ToV27,
  migrationV27ToV28,
];

/** Runtime flat config → current-version disk shape. */
export function toDiskConfig(flat: Partial<RouterConfig> & Record<string, unknown>): Omit<DiskConfig, 'schemaVersion'> {
  return toDiskConfigWith(LATEST_LAYOUT, flat) as Omit<DiskConfig, 'schemaVersion'>;
}

/** Current-version disk shape → runtime flat config. */
export function toRuntimeConfig(disk: DiskConfig): Record<string, unknown> {
  return toRuntimeConfigWith(LATEST_LAYOUT, disk as unknown as Record<string, unknown>);
}

/** Current-version disk field path → runtime flat field path (comment annotator). */
export function toRuntimePath(diskPath: string): string {
  return toRuntimePathWith(LATEST_LAYOUT, diskPath);
}

export interface MigrationResult {
  disk: DiskConfig;
  fromVersion: number;
  warnings: string[];
  /** File targets a newer schema than this build — refuse (fail-safe). */
  tooNew: boolean;
}

/** Parse ANY-version config object into the current disk version. */
export function migrateConfig(raw: unknown): MigrationResult {
  const obj = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const declared = obj.schemaVersion;
  const version = typeof declared === 'number' && Number.isInteger(declared) && declared >= 0 ? declared : 0;
  if (version > SCHEMA_VERSION) {
    return {
      disk: { schemaVersion: SCHEMA_VERSION },
      fromVersion: version,
      warnings: [],
      tooNew: true,
    };
  }
  let disk: Record<string, unknown> = { ...obj };
  const warnings: string[] = [];
  // v0-only, PRE-migration: retired hand-written surfaces vanish in the v0
  // regroup — surface them once instead of dropping silently (the v0 step
  // owns the wording).
  if (version === 0) warnings.push(...legacySurfaceWarnings(disk));
  let cur = version;
  while (cur < SCHEMA_VERSION) {
    const step = MIGRATIONS.find((m) => m.from === cur);
    if (!step) break; // unreachable for a contiguous chain; guards future gaps
    disk = step.migrate(disk);
    warnings.push(...step.warn);
    cur = step.to;
  }
  // The chain machinery owns the version stamp: each migration file returns
  // the pure layout shape for its target version.
  disk.schemaVersion = SCHEMA_VERSION;
  return { disk: disk as unknown as DiskConfig, fromVersion: version, warnings, tooNew: false };
}
