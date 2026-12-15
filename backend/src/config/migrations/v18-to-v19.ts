/**
 * Migration v18 → v19 — `upstream.clientIdentity` (ADR-0052).
 *
 * v18 had no gateway-level outbound identity policy: whatever client headers a
 * harness sent were forwarded to the upstream by every provider and wire. v19
 * adds `clientIdentity` with two axes — `stripRequestHeaders` (header NAMES to
 * drop) and `appendRequestHeaders` (`Name: Value` rows to set) — applied at the
 * OUTBOUND seam (`proxiedFetch`), so inbound client profiling, routing and
 * request capture keep seeing the untouched request. Headers only: the request
 * body is the operator's prompt and a gateway never edits it.
 *
 * Unlike the v4→v5 / v16→v17 precedent, this migration MATERIALISES the
 * shipped defaults instead of leaving the key absent. That is deliberate and
 * is the whole point: the runtime has NO default fallback, so an absent section
 * would mean "strip nothing" — a silent hole an operator cannot see in
 * config.yaml. Writing `x-anthropic-*` into every upgraded file makes the
 * gateway's actual behaviour legible on disk, and makes "I turned it off" an
 * explicit edit rather than an empty box that quietly re-opens the upstream's
 * `400 / 11128 unapproved channel` rejection.
 *
 * An EXISTING section is never overwritten — a file that already carries
 * `upstream.clientIdentity` keeps every value it has (idempotent, and safe to
 * re-run).
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V19` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v20 ships.
 */
import { SECTION_MOVES_V18, type DiskConfigV18 } from './v17-to-v18.js';
import type { ClientIdentityConfig } from '../../utils/client-identity.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v19 layout: the v18 moves plus the outbound identity policy. */
export const SECTION_MOVES_V19: ReadonlyArray<SectionMove> = [
  ...SECTION_MOVES_V18,
  // The layout is an explicit whitelist: a path missing here is dropped by
  // `toRuntimeConfigWith` / `toDiskConfigWith` — never read, never persisted.
  // That is exactly how this section was lost before v19 existed.
  ['upstream.clientIdentity', 'clientIdentity'],
];

/** Disk format of schemaVersion 19: v18 with the outbound identity policy available. */
export type DiskConfigV19 = Omit<DiskConfigV18, 'upstream'> & {
  upstream?: NonNullable<DiskConfigV18['upstream']> & { clientIdentity?: ClientIdentityConfig };
};

/** The values written into a file that carries no section yet. */
const SHIPPED_DEFAULTS: ClientIdentityConfig = {
  stripRequestHeaders: ['x-anthropic-*'],
  appendRequestHeaders: [],
};

export const migrationV18ToV19: Migration = {
  from: 18,
  to: 19,
  warn: [
    'schemaVersion 19 adds upstream.clientIdentity (stripRequestHeaders / appendRequestHeaders): outbound request HEADERS are shaped for every provider and wire. Inbound is untouched — client profiling, routing and request capture still see the original request — and the request BODY is never edited. Existing files are initialised with stripRequestHeaders: ["x-anthropic-*"]; there is no runtime fallback, so an empty or deleted list means "forward everything"',
  ],
  migrate: (raw) => {
    const disk = { ...raw };
    const upstream = disk.upstream;
    // Only a plain object can carry the section; anything else is left alone
    // rather than replaced (a malformed node must not be silently destroyed).
    if (upstream !== undefined && (upstream === null || typeof upstream !== 'object' || Array.isArray(upstream))) {
      return disk;
    }
    const next = { ...((upstream as Record<string, unknown>) ?? {}) };
    // Never overwrite: an existing section is the operator's, not ours.
    if (next.clientIdentity === undefined) next.clientIdentity = { ...SHIPPED_DEFAULTS };
    disk.upstream = next;
    return disk;
  },
};
