import type { ModelEgressRule } from './types.js';

/** Normalize a model rule table without changing its evaluation order. */
export function sanitizeModelEgressRules(value: unknown): ModelEgressRule[] {
  if (!Array.isArray(value)) return [];
  const result: ModelEgressRule[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const pattern = typeof row.pattern === 'string' ? row.pattern.trim() : '';
    if (!pattern || (row.egress !== 'direct' && row.egress !== 'proxy')) continue;
    const endpoint = typeof row.endpoint === 'string' ? row.endpoint.trim() : '';
    result.push({ pattern, egress: row.egress, ...(row.egress === 'proxy' && endpoint ? { endpoint } : {}) });
  }
  return result;
}

/** Convert the pre-v28 proxy lists in their actual precedence order. */
export function modelRulesFromLists(proxy: Record<string, unknown>): ModelEgressRule[] {
  const rows: unknown[] = [];
  if (Array.isArray(proxy.excludes)) {
    for (const pattern of proxy.excludes) rows.push({ pattern, egress: 'direct' });
  }
  if (Array.isArray(proxy.routes)) {
    const seen = new Set<string>();
    let count = 0;
    for (const item of proxy.routes) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      const pattern = typeof row.pattern === 'string' ? row.pattern.trim() : '';
      const endpoint = typeof row.endpoint === 'string' ? row.endpoint.trim() : '';
      const key = `${pattern}\u0000${endpoint}`;
      if (!pattern || !endpoint || seen.has(key)) continue;
      if (count >= 256) break;
      seen.add(key);
      count++;
      rows.push({ pattern, egress: 'proxy', endpoint });
    }
  }
  if (Array.isArray(proxy.includes)) {
    for (const pattern of proxy.includes) rows.push({ pattern, egress: 'proxy' });
  }
  return sanitizeModelEgressRules(rows);
}
