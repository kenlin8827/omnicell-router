/**
 * Migration v24 → v25 — the decision surface's candidate chain (ADR-0008 §7).
 *
 * v25 adds ONE optional key, `protocol.systemone.timeoutMs`: the WHOLE-chain
 * budget for `POST /v1/systemone` when the resolved name stands for more than one
 * model. Unset means the gateway's inbound request bound, and the surface clamps a
 * typed value into 250–900000 ms — a typo degrades to a bounded chain instead of
 * refusing the file, which is why no cleaner here (or in `loadConfig`) touches it.
 *
 * The same version also records that `protocol.systemone.defaultModel` accepts a
 * combo id or a tier alias, not only a registered model: the surface resolves the
 * name through the shared decider cascade and dials candidates in order until one
 * answers, so the value now names a CHAIN. Nothing moves and nothing is renamed:
 * both keys ride the existing `['protocol.systemone', 'systemone']` layout row
 * (added at v1), so the layout table is unchanged and a v24 file keeps every value
 * it had.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V25` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v26 ships.
 */
import { SECTION_MOVES_V24, type DiskConfigV24 } from './v23-to-v24.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v25 layout: unchanged from v24 — both keys ride the `protocol.systemone` node. */
export const SECTION_MOVES_V25: ReadonlyArray<SectionMove> = SECTION_MOVES_V24;

/** Disk format of schemaVersion 25: v24, with `protocol.systemone.timeoutMs` available.
 *  (`SystemoneSurfaceConfig` is the node type at every version, so the shape needs no
 *  re-declaration — what changed is which keys inside it are meaningful.) */
export type DiskConfigV25 = DiskConfigV24;

export const migrationV24ToV25: Migration = {
  from: 24,
  to: 25,
  warn: [
    'schemaVersion 25 adds protocol.systemone.timeoutMs (whole-chain budget for /v1/systemone, default = the inbound request bound) and widens protocol.systemone.defaultModel to accept a combo id or a tier alias: the surface now dials candidates in order until one answers (ADR-0008 §7). No value changes on upgrade — an absent key is never materialised',
  ],
  // Identity is deliberate (v12→v13, v22→v23, v23→v24 precedent): an absent nested
  // key must not be materialised on files that never had one, so the step stays
  // idempotent and the surface resolves the default itself.
  migrate: (raw) => ({ ...raw }) as Record<string, unknown>,
};
