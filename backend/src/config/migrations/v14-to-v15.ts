/**
 * Migration v14 → v15 — the deterministic starter is retired (ADR-0001 §2b).
 *
 * v14 kept `routing.auto.starter` (a boolean) to switch between two behaviors:
 *   - `true` (default): a deterministic rule table answered every auto turn
 *     before learning, and a judge answer had to clear `judge.adoptThreshold`.
 *   - `false`: the rule table was bypassed and the judge answer was adopted at
 *     ANY confidence.
 *
 * The rule table never carried routing information: in `smart` mode it always
 * returned `plus`, its `cost`/`quality` branches were unreachable (the mode pin
 * is resolved upstream), and three structural buckets returned the same tier.
 * It is replaced by a hardcoded default tier, so the key has no successor.
 *
 * `starter: false` had a real effect — full judge adoption — and is migrated
 * to its exact equivalent: `judge.adoptThreshold: 0` (the adoption gate is
 * `confidence >= threshold`, and the default tier is plus either way). An explicit
 * `adoptThreshold` the old flag had been ignoring is overwritten, which is the
 * behavior the file actually produced.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V15` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v16 ships.
 */
import { SECTION_MOVES_V14, type DiskConfigV14 } from './v13-to-v14.js';
import type { TierLevel } from '../../types/router.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v15 layout: unchanged section paths; `routing.auto` loses the starter flag. */
export const SECTION_MOVES_V15: ReadonlyArray<SectionMove> = [...SECTION_MOVES_V14];

/** Disk format of schemaVersion 15: v14 without `routing.auto.starter`. */
export type DiskConfigV15 = Omit<DiskConfigV14, 'routing'> & {
  routing?: Omit<NonNullable<DiskConfigV14['routing']>, 'auto'> & {
    auto?: { allowedTiers?: TierLevel[] };
  };
};

export const migrationV14ToV15: Migration = {
  from: 14,
  to: 15,
  warn: [
    'schemaVersion 15 retires routing.auto.starter (ADR-0001 §2b): every auto turn without learned evidence serves the default plus tier, so the rule table is gone. `starter: false` is migrated to judge.adoptThreshold: 0 — the behavior it actually produced (adopt the judge at any confidence). `starter: true` is dropped; the default behaves identically',
  ],
  migrate: (raw) => {
    const disk = { ...raw };
    const routing = disk.routing;
    if (!routing || typeof routing !== 'object' || Array.isArray(routing)) return disk;
    const next = { ...(routing as Record<string, unknown>) };
    const auto = next.auto;
    if (!auto || typeof auto !== 'object' || Array.isArray(auto)) {
      delete next.auto;
      disk.routing = next;
      return disk;
    }
    const autoNext = { ...(auto as Record<string, unknown>) };
    if (autoNext.starter === false) {
      const judge = next.judge && typeof next.judge === 'object' && !Array.isArray(next.judge)
        ? { ...(next.judge as Record<string, unknown>) }
        : {};
      judge.adoptThreshold = 0;
      next.judge = judge;
    }
    delete autoNext.starter;
    if (Object.keys(autoNext).length > 0) next.auto = autoNext;
    else delete next.auto;
    disk.routing = next;
    return disk;
  },
};
