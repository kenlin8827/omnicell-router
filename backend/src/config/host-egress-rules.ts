import type { HostEgressRule } from './types.js';
import { globMatch } from '../utils/glob.js';

/** Normalize a host rule table without changing its evaluation order. */
export function sanitizeHostEgressRules(value: unknown): HostEgressRule[] {
  if (!Array.isArray(value)) return [];
  const result: HostEgressRule[] = [];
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

/** Hostname of a dial target: a full URL, or a bare host / host:port. */
export function hostOfTarget(target: string): string {
  const trimmed = target.trim();
  if (!trimmed) return '';
  try {
    if (trimmed.includes('://')) {
      return new URL(trimmed).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    }
  } catch {
    /* Fall through to the bare-host spelling. */
  }
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(trimmed);
  if (bracketed) return bracketed[1].toLowerCase();
  const hostPort = /^([^:]+):\d+$/.exec(trimmed);
  if (hostPort) return hostPort[1].toLowerCase();
  return trimmed.toLowerCase();
}

function matchHostPattern(pattern: string, host: string): boolean {
  const p = pattern.trim().toLowerCase();
  if (!p) return false;
  if (!/[*?]/.test(p)) return host.toLowerCase() === p;
  return globMatch(p, host);
}

/**
 * Direct host rows win over every proxy row; proxy rows then match in stored
 * order. Patterns without wildcards match the hostname exactly; `*` and `?`
 * use anchored glob matching. No match leaves the caller's existing destination
 * unchanged.
 */
export function matchHostEgressRule(host: string, rules: readonly HostEgressRule[] | undefined): HostEgressRule | undefined {
  if (!host || !rules?.length) return undefined;
  const direct = rules.find((rule) => rule.egress === 'direct' && matchHostPattern(rule.pattern, host));
  if (direct) return direct;
  return rules.find((rule) => rule.egress === 'proxy' && matchHostPattern(rule.pattern, host));
}
