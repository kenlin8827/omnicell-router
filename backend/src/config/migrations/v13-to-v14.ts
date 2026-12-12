/**
 * Migration v13 → v14 — `routing.effortFallback` (ADR-0011).
 *
 * v13 had one capability-matching direction: an unsupported thinking level was
 * always served by the highest declared rung at or below the ask. v14 adds the
 * operator policy `routing.effortFallback` (`down` | `up` | `nearest`, default
 * `down`). Nothing moves and nothing is renamed; the layout row is the whole
 * change, and a v13 file keeps every value it had.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V14` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v15 ships.
 */
import { SECTION_MOVES_V13, type DiskConfigV13 } from './v12-to-v13.js';
import type { EffortFallback } from '../../types/router.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v14 layout: the v13 moves plus the thinking-level fallback policy. */
export const SECTION_MOVES_V14: ReadonlyArray<SectionMove> = [
  ...SECTION_MOVES_V13,
  // The layout is an explicit whitelist: a path missing here is dropped by
  // `toRuntimeConfigWith` / `toDiskConfigWith` — never read, never persisted.
  ['routing.effortFallback', 'routing.effortFallback'],
];

/** Disk format of schemaVersion 14: v13 with the effort-fallback policy available. */
export type DiskConfigV14 = Omit<DiskConfigV13, 'routing'> & {
  routing?: NonNullable<DiskConfigV13['routing']> & { effortFallback?: EffortFallback };
};

export const migrationV13ToV14: Migration = {
  from: 13,
  to: 14,
  warn: [
    'schemaVersion 14 adds routing.effortFallback (down | up | nearest, default down): what an unsupported thinking level is served as — down keeps the ask a ceiling, up takes the nearest declared rung above it (falling back below only when nothing sits above), nearest takes the smallest absolute distance. An explicit `none` is never raised (ADR-0011)',
  ],
  // Nothing moved, so nothing to rewrite — identity is deliberate (v4→v5,
  // v7→v8, v8→v9, v10→v11, v11→v12 precedent): materialising an absent key on
  // files that never had one adds noise and breaks migrate-idempotence.
  migrate: (raw) => ({ ...raw }) as Record<string, unknown>,
};
