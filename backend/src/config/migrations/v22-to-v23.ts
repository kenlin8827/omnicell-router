/**
 * Migration v22 → v23 — capability-aware routing policies (ADR-0064).
 *
 * Adds two operator policies under `routing`:
 *   - `routing.capabilityPinSwitch` (`confirm` | `auto`, default `confirm`)
 *   - `routing.capabilityMediaFallback` (`placeholder` | `history_only` | `refuse`, default `placeholder`)
 *
 * Nothing moves and nothing is renamed; the layout rows are the whole change,
 * and a v22 file keeps every value it had.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V23` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v24 ships.
 */
import { SECTION_MOVES_V22, type DiskConfigV22 } from './v21-to-v22.js';
import type { CapabilityMediaFallbackPolicy, CapabilityPinSwitchPolicy } from '../types.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v23 layout: v22 moves plus the two capability-routing policies. */
export const SECTION_MOVES_V23: ReadonlyArray<SectionMove> = [
  ...SECTION_MOVES_V22,
  ['routing.capabilityPinSwitch', 'routing.capabilityPinSwitch'],
  ['routing.capabilityMediaFallback', 'routing.capabilityMediaFallback'],
];

/** Disk format of schemaVersion 23: v22 with capability-routing policies available. */
export type DiskConfigV23 = Omit<DiskConfigV22, 'routing'> & {
  routing?: NonNullable<DiskConfigV22['routing']> & {
    capabilityPinSwitch?: CapabilityPinSwitchPolicy;
    capabilityMediaFallback?: CapabilityMediaFallbackPolicy;
  };
};

export const migrationV22ToV23: Migration = {
  from: 22,
  to: 23,
  warn: [
    'schemaVersion 23 adds routing.capabilityPinSwitch (confirm | auto, default confirm) and routing.capabilityMediaFallback (placeholder | history_only | refuse, default placeholder) for capability-aware routing (ADR-0064)',
  ],
  // Identity migration: leave absent keys absent so migrate remains idempotent.
  migrate: (raw) => ({ ...raw }) as Record<string, unknown>,
};
