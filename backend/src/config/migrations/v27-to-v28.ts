/**
 * Migration v27 → v28 — model egress decisions become ONE table (ADR-0022).
 *
 * v28 consolidates the pre-v28 list fields `upstream.proxy.excludes`,
 * `upstream.proxy.routes` and `upstream.proxy.includes` into
 * `upstream.proxy.modelRules`. The layout table is unchanged: the new table
 * rides the existing `upstream.proxy` whole-node row, so a v27 file keeps every
 * value it had and is only rewritten into the single ordered list.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V28` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v29 ships.
 */
import { SECTION_MOVES_V27, type DiskConfigV27 } from './v26-to-v27.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v28 layout: unchanged from v27 — model rules ride the `upstream.proxy` node. */
export const SECTION_MOVES_V28: ReadonlyArray<SectionMove> = SECTION_MOVES_V27;

/** Disk format of schemaVersion 28: v27 with the proxy lists folded into
 *  `upstream.proxy.modelRules`. */
export type DiskConfigV28 = DiskConfigV27;

// Frozen copy of v27's list cleaning and precedence. Later changes to the
// current rule sanitizer must not change the result of this migration.
function convertLists(proxy: Record<string, unknown>): Array<Record<string, string>> {
  const out: Array<Record<string, string>> = [];
  const strings = (value: unknown): string[] => Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string').map(v => v.trim()).filter(Boolean)
    : [];
  for (const pattern of strings(proxy.excludes)) out.push({ pattern, egress: 'direct' });
  const seen = new Set<string>();
  let count = 0;
  if (Array.isArray(proxy.routes)) for (const item of proxy.routes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const pattern = typeof row.pattern === 'string' ? row.pattern.trim() : '';
    const endpoint = typeof row.endpoint === 'string' ? row.endpoint.trim() : '';
    const key = `${pattern}\u0000${endpoint}`;
    if (!pattern || !endpoint || seen.has(key)) continue;
    if (count >= 256) break;
    seen.add(key);
    count++;
    out.push({ pattern, egress: 'proxy', endpoint });
  }
  for (const pattern of strings(proxy.includes)) out.push({ pattern, egress: 'proxy' });
  return out;
}

export const migrationV27ToV28: Migration = {
  from: 27,
  to: 28,
  warn: ['schemaVersion 28 consolidates model proxy rules into upstream.proxy.modelRules; direct rules retain precedence'],
  migrate: (raw) => {
    const disk = { ...raw };
    const rawUpstream = disk.upstream;
    if (!rawUpstream || typeof rawUpstream !== 'object' || Array.isArray(rawUpstream)) return disk;
    const upstream = { ...rawUpstream as Record<string, unknown> };
    const rawProxy = upstream.proxy;
    if (!rawProxy || typeof rawProxy !== 'object' || Array.isArray(rawProxy)) return disk;
    const proxy = { ...rawProxy as Record<string, unknown> };
    if (!Array.isArray(proxy.modelRules)
      && ('excludes' in proxy || 'routes' in proxy || 'includes' in proxy)) {
      proxy.modelRules = convertLists(proxy);
    }
    delete proxy.excludes;
    delete proxy.includes;
    delete proxy.routes;
    upstream.proxy = proxy;
    disk.upstream = upstream;
    return disk;
  },
};
