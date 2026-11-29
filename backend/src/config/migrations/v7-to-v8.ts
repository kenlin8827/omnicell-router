/**
 * Migration v7 → v8 — a combo MEMBER can carry its own thinking-level
 * translation (ADR-0003).
 *
 * schemaVersion 7 let a TIER MEMBER RULE declare `effortMap` (client-requested
 * → upstream value), but a combo member ref — the other composition surface —
 * had no such table, so a directly-addressed combo could only inherit each
 * member's home tier translation. v8 adds `routing.combos[].models[].effortMap`
 * (`ComboModelRef.effortMap`), ONE table per model, because a composition may
 * mix models with different ladders — a single block-wide table would flatten
 * them. Resolution by serving context: a `combo:<id>` ref rule inside a tier
 * lets the REF RULE win block-wide and the member table fill in; a
 * directly-addressed combo uses the member table and falls back to that
 * member's home tier. Never a key-wise merge, and it never influences which
 * member serves.
 *
 * The step MOVES NOTHING and RENAMES NOTHING: `migrate` is the identity.
 * `routing.combos` is already a v1 layout row and the new key is nested inside
 * that section, so it round-trips untouched; bumping `SCHEMA_VERSION` is what
 * makes a saved file declare the layout it was written under (the same reason
 * v5 added `client.bodyLimits` and v6 added `client.autoResyncFollowCatalogs`
 * without moving a section). No v7 key disappears, so a v7 file keeps every
 * value it had.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain v0→…→v7→v8→… only appends. schema.ts binds `SECTION_MOVES_V8` as the
 * CURRENT layout (see LATEST_LAYOUT there) — bump that pointer when v9 ships.
 */
import { SECTION_MOVES_V7, type DiskConfigV7 } from './v6-to-v7.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v8 layout: identical to v7 (the section paths did not move). */
export const SECTION_MOVES_V8: ReadonlyArray<SectionMove> = SECTION_MOVES_V7;

/** Disk format of schemaVersion 8: v7 plus an optional per-member `effortMap` (shape-only; no rewrite). */
export type DiskConfigV8 = DiskConfigV7;

export const migrationV7ToV8: Migration = {
  from: 7,
  to: 8,
  warn: [
    'schemaVersion 8 adds routing.combos[].models[].effortMap: each combo member may declare its own thinking-level translation; a tier `combo:<id>` ref rule still wins block-wide, and a directly-addressed combo falls back to that member home tier (ADR-0003)',
  ],
  // Nothing moved, so nothing to rewrite. The identity is deliberate: reading
  // the tree to "helpfully" materialise an `effortMap` on combo members that never had
  // one would add noise the writer does not need and break the
  // migrate-idempotence contract the migration tests pin.
  migrate: (raw) => ({ ...raw }) as Record<string, unknown>,
};
