/**
 * Migration v16 → v17 — `routing.effortFallback` (ADR-0011).
 *
 * v16 had one capability-matching direction: an unsupported thinking level was
 * always served by the highest declared rung at or below the ask. v17 adds the
 * operator policy `routing.effortFallback` (`down` | `up` | `nearest`, default
 * `down`). Nothing moves and nothing is renamed; the layout row is the whole
 * change, and a v16 file keeps every value it had.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V17` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v18 ships.
 */
import { SECTION_MOVES_V16, type DiskConfigV16 } from './v15-to-v16.js';
import type { EffortFallback } from '../../types/router.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v17 layout: the v16 moves plus the thinking-level fallback policy. */
export const SECTION_MOVES_V17: ReadonlyArray<SectionMove> = [
  ...SECTION_MOVES_V16,
  // The layout is an explicit whitelist: a path missing here is dropped by
  // `toRuntimeConfigWith` / `toDiskConfigWith` — never read, never persisted.
  ['routing.effortFallback', 'routing.effortFallback'],
];

/** Disk format of schemaVersion 17: v16 with the effort-fallback policy available. */
export type DiskConfigV17 = Omit<DiskConfigV16, 'routing'> & {
  routing?: NonNullable<DiskConfigV16['routing']> & { effortFallback?: EffortFallback };
};

export const migrationV16ToV17: Migration = {
  from: 16,
  to: 17,
  warn: [
    'schemaVersion 17 adds routing.effortFallback (down | up | nearest, default down): what an unsupported thinking level is served as — down keeps the ask a ceiling, up takes the nearest declared rung above it (falling back below only when nothing sits above), nearest takes the smallest absolute distance. An explicit `none` is never raised (ADR-0011)',
  ],
  // Nothing moved, so nothing to rewrite — identity is deliberate (v4→v5,
  // v7→v8, v8→v9, v10→v11, v11→v12 precedent): materialising an absent key on
  // files that never had one adds noise and breaks migrate-idempotence.
  migrate: (raw) => ({ ...raw }) as Record<string, unknown>,
};
