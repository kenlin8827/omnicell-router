/** Schema v25 consolidates model egress decisions into one table (ADR-0022). */
import { SECTION_MOVES_V24, type DiskConfigV24 } from './v23-to-v24.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

export const SECTION_MOVES_V25: ReadonlyArray<SectionMove> = SECTION_MOVES_V24;
export type DiskConfigV25 = DiskConfigV24;

// Frozen copy of v24's list cleaning and precedence. Later changes to the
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

export const migrationV24ToV25: Migration = {
  from: 24,
  to: 25,
  warn: ['schemaVersion 25 consolidates model proxy rules into upstream.proxy.modelRules; direct rules retain precedence'],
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
