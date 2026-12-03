/**
 * Migration v10 → v11 — a config knob for the session-snapshot handoff store
 * (ADR-0038).
 *
 * schemaVersion 10 had no operator lever for persisting a semantic, turn-level
 * transcript that can be MOVED to another instance. v11 adds
 * `ops.sessionSnapshots`, default ON: this plane is the PREREQUISITE for the
 * console's message list/tree view and for handoff, so an off default would ship
 * a feature that looks unimplemented (contrast `requestCapture`, whose off
 * default costs only a log copy). The disk/privacy bound is its retention window
 * and size caps; an operator who wants nothing on disk disables it.
 *
 * The step MOVES NOTHING and RENAMES NOTHING: `migrate` is the identity. The
 * layout row is what makes the knob persist in BOTH directions — a disk path
 * absent from the table is silently dropped by `toDiskConfigWith` /
 * `toRuntimeConfigWith` (never written, never read, therefore never able to
 * re-persist), exactly the reason v5/v6/v8 added their knobs with an identity
 * transform. Bumping `SCHEMA_VERSION` is what makes a saved file declare the
 * layout it was written under. No v10 key disappears, so a v10 file keeps every
 * value it had.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain v0→…→v10→v11→… only appends. schema.ts binds `SECTION_MOVES_V11` as the
 * CURRENT layout (see LATEST_LAYOUT there) — bump that pointer when v12 ships.
 */
import { SECTION_MOVES_V10, type DiskConfigV10 } from './v9-to-v10.js';
import type { SessionSnapshotConfig } from '../types.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v11 layout: the v10 moves plus the session-snapshot store section. */
export const SECTION_MOVES_V11: ReadonlyArray<SectionMove> = [
  ...SECTION_MOVES_V10,
  ['ops.sessionSnapshots', 'sessionSnapshots'],
];

/** Disk format of schemaVersion 11: v10 with `ops.sessionSnapshots` available. */
export type DiskConfigV11 = DiskConfigV10 & {
  ops?: DiskConfigV10['ops'] & { sessionSnapshots?: SessionSnapshotConfig };
};

export const migrationV10ToV11: Migration = {
  from: 10,
  to: 11,
  warn: [
    'schemaVersion 11 adds ops.sessionSnapshots (default ON): a semantic, turn-level transcript store that can be exported as a portable bundle and handed to another instance (ADR-0038), and the prerequisite for the console message list/tree view. Set enabled: false to keep nothing on disk. Distinct from ops.requestCapture (a byte-faithful debug log, default off)',
  ],
  // Nothing moved, so nothing to rewrite — the identity is deliberate (v4→v5,
  // v5→v6, v7→v8, v8→v9 precedent): materialising an absent section on files
  // that never had one adds noise the writer does not need and breaks the
  // migrate-idempotence contract the migration tests pin.
  migrate: (raw) => ({ ...raw }) as Record<string, unknown>,
};
