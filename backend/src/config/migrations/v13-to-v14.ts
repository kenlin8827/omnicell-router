/**
 * Migration v13 → v14 — the routing judge replaces the numbered decision
 * layers (ADR-0001).
 *
 * v13 kept the optional decision model under `routing.classifier.layer2`.
 * That numbering described an implementation ladder, not a user
 * concept, and the wrapper existed only to hold one child. v14 makes the judge
 * a first-class section: `routing.judge`, flat, with the same knobs. A file
 * that still carries `routing.classifier.layer2` is moved once; retired
 * classifier keys are dropped (they had no reader).
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V14` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v15 ships.
 */
import { SECTION_MOVES_V13, type DiskConfigV13 } from './v12-to-v13.js';
import type { JudgeConfig } from '../types.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v14 layout: v13 without the classifier wrapper, with `routing.judge`. */
export const SECTION_MOVES_V14: ReadonlyArray<SectionMove> = [
  ...SECTION_MOVES_V13.filter(([disk]) => disk !== 'routing.classifier'),
  ['routing.judge', 'judge'],
];

/** Disk format of schemaVersion 14: v13 with the judge section replacing the classifier wrapper. */
export type DiskConfigV14 = Omit<DiskConfigV13, 'classifier'> & {
  routing?: Omit<NonNullable<DiskConfigV13['routing']>, 'classifier'> & {
    judge?: JudgeConfig;
  };
};

export const migrationV13ToV14: Migration = {
  from: 13,
  to: 14,
  warn: [
    'schemaVersion 14 renames routing.classifier.layer2 to routing.judge (ADR-0001): the judge is the optional registered-model tier/effort decision, not a numbered layer. A saved classifier.layer2 block is moved on read; numeric layer vocabulary is gone',
  ],
  migrate: (raw) => {
    const disk = { ...raw };
    const routing = disk.routing;
    if (routing && typeof routing === 'object' && !Array.isArray(routing)) {
      const next = { ...(routing as Record<string, unknown>) };
      const classifier = next.classifier;
      if (next.judge === undefined && classifier && typeof classifier === 'object' && !Array.isArray(classifier)) {
        const layer2 = (classifier as Record<string, unknown>).layer2;
        if (layer2 && typeof layer2 === 'object' && !Array.isArray(layer2)) {
          next.judge = layer2;
        }
      }
      delete next.classifier;
      disk.routing = next;
    }
    return disk;
  },
};
