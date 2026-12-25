/**
 * Migration v23 → v24 — the routing judge's criteria variant (ADR-0001 §4a).
 *
 * v24 adds ONE optional key, `routing.auto.workProfile`
 * (`auto` | `coding` | `general`, default `auto`): which criteria ladder the
 * routing judge's tier question carries. It selects judge TEXT only, plus
 * which learned route rows are a prior (a learned row is keyed on prompt ×
 * resolved variant, ADR-0011 §1, while a human row answers every variant) —
 * the default plus tier, the adoption floor, `allowedTiers`, a client tier
 * pin, the routing-mode pin, a combo and the cost ceiling are untouched by it.
 *
 * Nothing moves and nothing is renamed: the key rides the existing
 * `['routing.auto', 'routing.auto']` layout row (added at v13), so the layout
 * table is unchanged and a v23 file keeps every value it had.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V24` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v25 ships.
 */
import { SECTION_MOVES_V23, type DiskConfigV23 } from './v22-to-v23.js';
import type { RoutingAutoConfig } from '../types.js';
import type { WorkProfile } from '../../types/router.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v24 layout: unchanged from v23 — the variant rides inside `routing.auto`. */
export const SECTION_MOVES_V24: ReadonlyArray<SectionMove> = SECTION_MOVES_V23;

/** Disk format of schemaVersion 24: v23 with `routing.auto.workProfile` available. */
export type DiskConfigV24 = Omit<DiskConfigV23, 'routing'> & {
  routing?: NonNullable<DiskConfigV23['routing']> & {
    auto?: RoutingAutoConfig & { workProfile?: WorkProfile };
  };
};

export const migrationV23ToV24: Migration = {
  from: 23,
  to: 24,
  warn: [
    'schemaVersion 24 adds routing.auto.workProfile (auto | coding | general, default auto) — it selects which criteria variant the routing judge reads (ADR-0001 §4a); it never changes the default tier, the adoption floor or any explicit routing choice',
  ],
  // Identity is deliberate (v12→v13, v22→v23 precedent): an absent nested key
  // must not be materialised on files that never had one, so the step stays
  // idempotent and loadConfig's sanitizer fills the default.
  migrate: (raw) => ({ ...raw }) as Record<string, unknown>,
};
