/**
 * Migration v12 → v13 — the routing judge replaces the numbered decision
 * layers, and automatic routing loses its rule table and learning layer
 * (ADR-0001, ADR-0001 §2b).
 *
 * v12 kept the optional decision model under `routing.classifier.layer2` and
 * answered every auto turn through a deterministic starter ladder plus an
 * optional tier-selection learning ledger. v13 makes the judge a first-class
 * `routing.judge` section (moving a saved `layer2` block once and dropping the
 * retired classifier wrapper), retires `routing.auto.starter` in favour of the
 * hardcoded plus default, and removes the learning layer
 * (`routing.learning`, `routing.judge.priorWeight`, `data/routing.db`).
 *
 * The starter/learning design never shipped: v13 was authored as four
 * consecutive development steps (add starter+learning, rename classifier,
 * retire starter, retire learning), so they are squashed into this single hop
 * per ADR-0016's unreleased-step rule. A saved `starter: false` still migrates
 * to its exact old behaviour — `judge.adoptThreshold: 0` (adopt the judge at
 * any confidence) — and overwrites an explicit threshold the flag had been
 * ignoring, exactly as the intermediate steps did.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V13` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v14 ships.
 */
import { SECTION_MOVES_V12, type DiskConfigV12 } from './v11-to-v12.js';
import type { JudgeConfig, RoutingAutoConfig } from '../types.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

type DiskRoutingV12 = NonNullable<DiskConfigV12['routing']>;

/**
 * THE v13 layout: the v12 moves without the classifier wrapper, plus
 * `routing.auto.allowedTiers` and the flat `routing.judge`. `routing.learning`
 * is never part of the layout — the learning layer never shipped.
 */
export const SECTION_MOVES_V13: ReadonlyArray<SectionMove> = [
  ...SECTION_MOVES_V12.filter(([disk]) => disk !== 'routing.classifier'),
  // The layout is an explicit whitelist: a section missing here is dropped by
  // `toRuntimeConfigWith` / `toDiskConfigWith` — never read, never persisted.
  ['routing.auto', 'routing.auto'],
  ['routing.judge', 'judge'],
];

/** Disk format of schemaVersion 13: v12 with the judge section and auto policy, no learning. */
export type DiskConfigV13 = Omit<DiskConfigV12, 'routing'> & {
  routing?: Omit<DiskRoutingV12, 'classifier'> & {
    auto?: RoutingAutoConfig;
    judge?: JudgeConfig;
  };
};

export const migrationV12ToV13: Migration = {
  from: 12,
  to: 13,
  warn: [
    'schemaVersion 13 replaces routing.classifier.layer2 with the flat routing.judge (ADR-0001) and retires the router\'s automatic policy layers (ADR-0001 §2b): routing.auto keeps only allowedTiers, a saved `starter: false` becomes judge.adoptThreshold: 0 (the behavior it actually produced), and routing.learning, routing.judge.priorWeight and data/routing.db are gone. Auto turns without a judge adoption serve the plus default tier',
  ],
  migrate: (raw) => {
    const disk = { ...raw };
    const routing = disk.routing;
    if (routing && typeof routing === 'object' && !Array.isArray(routing)) {
      const next = { ...(routing as Record<string, unknown>) };

      // Retired classifier wrapper: a saved layer2 block moves to the flat
      // judge; every other classifier key had no reader.
      const classifier = next.classifier;
      if (next.judge === undefined && classifier && typeof classifier === 'object' && !Array.isArray(classifier)) {
        const layer2 = (classifier as Record<string, unknown>).layer2;
        if (layer2 && typeof layer2 === 'object' && !Array.isArray(layer2)) {
          next.judge = layer2;
        }
      }
      delete next.classifier;

      // Retired starter ladder: `false` meant full judge adoption, which only
      // exists as the adoption threshold. The flag is gone either way; an
      // `auto` block with nothing else in it disappears.
      const auto = next.auto;
      if (auto && typeof auto === 'object' && !Array.isArray(auto)) {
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
      } else {
        delete next.auto;
      }

      // The learning layer never shipped; drop it and its judge hint.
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
