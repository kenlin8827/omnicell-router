/**
 * Migration v20 → v21 — operator knobs for the two conversation-continuity
 * stores (`ops.responsesChain` and `ops.nativeChain`, ADR-0062 §8 / §10).
 *
 * Persistence for both stores is already active by default; v21 exposes their
 * retention windows, resident-memory caps and GB-scale disk budgets so an
 * operator running hundreds of concurrent agent sessions can tune them in
 * `config.yaml` with full round-trip fidelity.
 *
 * The step MOVES NOTHING and RENAMES NOTHING: `migrate` is the identity
 * (matching the v10→v11 `ops.sessionSnapshots` precedent). Adding the layout
 * rows binds both sections in `toDiskConfigWith` / `toRuntimeConfigWith`.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V21` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v22 ships.
 */
import { SECTION_MOVES_V20, type DiskConfigV20 } from './v19-to-v20.js';
import type { NativeChainConfig, ResponsesChainConfig } from '../types.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v21 layout: the v20 moves plus the two chain-state store sections. */
export const SECTION_MOVES_V21: ReadonlyArray<SectionMove> = [
  ...SECTION_MOVES_V20,
  ['ops.responsesChain', 'responsesChain'],
  ['ops.nativeChain', 'nativeChain'],
];

/** Disk format of schemaVersion 21: v20 with `ops.responsesChain` and `ops.nativeChain` available. */
export type DiskConfigV21 = DiskConfigV20 & {
  ops?: DiskConfigV20['ops'] & {
    responsesChain?: ResponsesChainConfig;
    nativeChain?: NativeChainConfig;
  };
};

export const migrationV20ToV21: Migration = {
  from: 20,
  to: 21,
  warn: [
    'schemaVersion 21 adds ops.responsesChain and ops.nativeChain (always active, sized for 100-256+ concurrent sessions; ADR-0062): retention windows, resident-memory caps and 4 GiB disk budgets for the Responses previous_response_id tree and cross-protocol native-chain snapshots',
  ],
  migrate: (raw) => ({ ...raw }) as Record<string, unknown>,
};
