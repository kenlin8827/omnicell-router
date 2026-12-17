/**
 * Migration v15 → v16 — the tier-selection learning layer is retired (ADR-0001 §2b).
 *
 * v15 could learn a per-structural-bucket tier from finalized observations
 * (`routing.learning`, `data/routing.db`) and folded a judge hint in as
 * pseudo-observations (`routing.judge.priorWeight`). That layer is removed:
 * every auto turn without a judge adoption serves the hardcoded plus default
 * tier, so both keys have no reader. The transform drops them; every other
 * section is untouched.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends.
 */
import { SECTION_MOVES_V15, type DiskConfigV15 } from './v14-to-v15.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v16 layout: the v15 moves without the retired learning section. */
export const SECTION_MOVES_V16: ReadonlyArray<SectionMove> =
  SECTION_MOVES_V15.filter(([disk]) => disk !== 'routing.learning');

/** Disk format of schemaVersion 16: v15 without `routing.learning` / `routing.judge.priorWeight`. */
type DiskRoutingV15 = NonNullable<DiskConfigV15['routing']>;
type DiskJudgeV15 = NonNullable<DiskRoutingV15['judge']>;
export type DiskConfigV16 = Omit<DiskConfigV15, 'routing'> & {
  routing?: Omit<DiskRoutingV15, 'learning' | 'judge'> & {
    judge?: Omit<DiskJudgeV15, 'priorWeight'>;
  };
};

export const migrationV15ToV16: Migration = {
  from: 15,
  to: 16,
  warn: [
    'schemaVersion 16 retires the auto-routing learning layer (ADR-0001 §2b): routing.learning and routing.judge.priorWeight are removed, and data/routing.db is no longer read. Auto turns without a judge adoption serve the plus default tier; routing.auto.allowedTiers still constrains judge adoption',
  ],
  migrate: (raw) => {
    const disk = { ...raw };
    const routing = disk.routing;
    if (routing && typeof routing === 'object' && !Array.isArray(routing)) {
      const next = { ...(routing as Record<string, unknown>) };
      delete next.learning;
      const judge = next.judge;
      if (judge && typeof judge === 'object' && !Array.isArray(judge)) {
        const judgeNext = { ...(judge as Record<string, unknown>) };
        delete judgeNext.priorWeight;
        next.judge = judgeNext;
      }
      disk.routing = next;
    }
    return disk;
  },
};
