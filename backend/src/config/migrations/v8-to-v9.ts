/**
 * Migration v8 → v9 (ADR-0001) — cost mode gets a failure-escalation lever.
 *
 * schemaVersion 8 pinned a `cost` routing mode to lite and let the
 * lite-first cascade / failover tail escalate to `plus` after a failure, but
 * there was no operator control over that policy and no way to hard-pin the
 * tier. v9 adds `routing.costEscalation` (`'to_fallback_tier' | 'never'`):
 * the soft default keeps the bounded escalation (capped at `plus`, never
 * preemptive) and `'never'` makes the lite pin hard. The ceiling itself lives
 * in `types/router.ts` (`COST_MODE_TIER_CEILING`) and is not a config knob.
 *
 * The step MOVES NOTHING and RENAMES NOTHING: `migrate` is the identity, for
 * the same reason v4→v5 (`client.bodyLimits`) and v5→v6
 * (`client.autoResyncFollowCatalogs`) were: the layout tables are frozen per
 * version and `toDiskConfigWith` / `toRuntimeConfigWith` iterate ONLY the rows
 * of the bound table — a new disk path that is not a row is silently dropped
 * in both directions (never persisted, never loaded, and therefore never able
 * to re-persist). Appending the row here is what makes the knob real; bumping
 * `SCHEMA_VERSION` is what makes a saved file declare the layout it was
 * written under. No v8 key disappears, so a v8 file keeps every value it had.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain v0→…→v8→v9→… only appends. schema.ts binds `SECTION_MOVES_V9` as the
 * CURRENT layout (see LATEST_LAYOUT there) — bump that pointer when v10 ships.
 */
import { SECTION_MOVES_V8, type DiskConfigV8 } from './v7-to-v8.js';
import type { CostEscalation } from '../types.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v9 layout: the v8 moves plus the cost-mode escalation lever. */
export const SECTION_MOVES_V9: ReadonlyArray<SectionMove> = [
  ...SECTION_MOVES_V8,
  ['routing.costEscalation', 'routing.costEscalation'],
];

/** Disk format of schemaVersion 9: v8 with `routing.costEscalation` available. */
export type DiskConfigV9 = Omit<DiskConfigV8, 'routing'> & {
  routing?: NonNullable<DiskConfigV8['routing']> & { costEscalation?: CostEscalation };
};

export const migrationV8ToV9: Migration = {
  from: 8,
  to: 9,
  warn: [
    "schemaVersion 9 adds routing.costEscalation (to_fallback_tier | never, default to_fallback_tier): cost mode's policy after a failing lite answer — bounded escalation to plus, or a hard lite pin (ADR-0001)",
  ],
  // Nothing moved, so nothing to rewrite. The identity is deliberate: reading
  // the tree to "helpfully" materialise `routing` on files that never had one
  // would add noise the writer does not need and break the
  // migrate-idempotence contract the migration tests pin.
  migrate: (raw) => ({ ...raw }) as Record<string, unknown>,
};
