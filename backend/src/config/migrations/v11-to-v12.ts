/**
 * Migration v11 → v12 — operator mirrors for anonymous public GitHub reads
 * (ADR-0048).
 *
 * v11 had no way to route a blocked GitHub release lookup or asset through a
 * reachable mirror. v12 adds the `github.mirrors` list; EMPTY by default, because
 * a mirror is a regional workaround and shipping one would send every operator's
 * traffic through a third party. The step moves nothing and renames nothing:
 * the layout row is the whole change, and a v11 file keeps every value it had.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V12` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v13 ships.
 */
import { SECTION_MOVES_V11, type DiskConfigV11 } from './v10-to-v11.js';
import type { GitHubConfig } from '../types.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v12 layout: the v11 moves plus the anonymous GitHub mirror list. */
export const SECTION_MOVES_V12: ReadonlyArray<SectionMove> = [
  ...SECTION_MOVES_V11,
  ['github', 'github'],
];

/** Disk format of schemaVersion 12: v11 with the `github` section available. */
export type DiskConfigV12 = DiskConfigV11 & { github?: GitHubConfig };

export const migrationV11ToV12: Migration = {
  from: 11,
  to: 12,
  warn: [
    'schemaVersion 12 adds github.mirrors (empty by default, ADR-0048): ordered HTTPS prefixes or {url} templates for ANONYMOUS public GitHub reads. The origin stays the final fallback; authenticated requests never use a mirror. Regional workaround only — set it when github.com is blocked or slow',
  ],
  // Nothing moved, so nothing to rewrite — identity is deliberate (v4→v5,
  // v5→v6, v7→v8, v8→v9, v10→v11 precedent): materialising an absent list on
  // files that never had one adds noise and breaks migrate-idempotence.
  migrate: (raw) => ({ ...raw }) as Record<string, unknown>,
};
