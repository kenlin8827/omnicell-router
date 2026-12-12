/**
 * Migration v12 → v13 — learned auto-routing policy (ADR-0001 §2b).
 *
 * v12 auto routing was the starter ladder plus the optional routing-judge tier/effort decision.
 * v13 adds `routing.auto` and `routing.learning`, both optional on disk: the
 * loader fills the shipped defaults when they are absent, so this step moves
 * nothing and materialises nothing. It exists so a saved file declares the
 * schema whose semantics it was written under (ADR-0016) and so an operator
 * sees the new knobs once.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V13` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v14 ships.
 */
import { SECTION_MOVES_V12, type DiskConfigV12 } from './v11-to-v12.js';
import type { RoutingAutoConfig } from '../types.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v13 layout: the v12 moves plus the nested routing policy sections. */
export const SECTION_MOVES_V13: ReadonlyArray<SectionMove> = [
  ...SECTION_MOVES_V12,
  // The layout is an explicit whitelist: a section missing here is dropped by
  // `toRuntimeConfigWith` / `toDiskConfigWith` — never read, never re-persisted.
  ['routing.auto', 'routing.auto'],
  ['routing.learning', 'routing.learning'],
];

/** Disk format of schemaVersion 13: v12 with the optional routing policy sections. */
export type DiskConfigV13 = DiskConfigV12 & {
  routing?: DiskConfigV12['routing'] & {
    auto?: RoutingAutoConfig;
    /** Frozen v13 shape of the retired learning section (dropped at v16). */
    learning?: Record<string, unknown>;
  };
};

export const migrationV12ToV13: Migration = {
  from: 12,
  to: 13,
  warn: [
    'schemaVersion 13 adds routing.auto and routing.learning (ADR-0001 §2b): zero-config auto routing now uses a deterministic starter plus shadow-evaluated tier-selection learning. Defaults keep `mode: shadow` (record counterfactuals, never serve) and `learning.enabled: true`; set routing.learning.mode to off to disable the learning ledger',
  ],
  // Identity is deliberate (v4→v5, v5→v6, v7→v8, v8→v9, v10→v11, v11→v12
  // precedent): an absent nested section must not be materialised on files
  // that never had one. loadConfig fills the defaults.
  migrate: (raw) => ({ ...raw }) as Record<string, unknown>,
};
