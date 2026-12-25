/**
 * Subscription proxy-node catalogue for operator-authored groups (ADR-0022).
 *
 * mihomo cannot name a provider's individual nodes in a group's `proxies:`
 * list, so a group that picks individual subscription nodes is rendered as
 * `use: [providerId]` plus a group-level `filter` regex. This module owns the
 * node-name validation shared by the config sanitizer, the renderer and the
 * console catalogue, and extracts node identities from the subscription
 * document the core already cached.
 */
import { parse } from 'yaml';

/** Longest node name accepted in a group pick — also bounds the filter regex. */
const SUBSCRIPTION_NODE_NAME_MAX = 256;

export interface MihomoSubscriptionProxyNode {
  name: string;
  type?: string;
}

/**
 * Canonical node name for group membership: `undefined` for anything empty,
 * too long, whitespace-only, or carrying a control character. Otherwise the
 * name is returned VERBATIM — trimming would stop the anchored filter regex
 * from matching the node name the core loaded from the provider.
 */
export function cleanSubscriptionNodeName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (!raw.trim() || raw.length > SUBSCRIPTION_NODE_NAME_MAX) return undefined;
  // One line, printable: the name lands in a generated filter regex.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return undefined;
  return raw;
}

/** Extract node identities from a Clash-style subscription document (`proxies:`). */
export function parseSubscriptionProxyNodes(text: string): MihomoSubscriptionProxyNode[] {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch {
    return [];
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return [];
  if (!('proxies' in doc)) return [];
  const list = doc.proxies;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: MihomoSubscriptionProxyNode[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const name = cleanSubscriptionNodeName(rec.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const type = typeof rec.type === 'string' ? rec.type.trim().slice(0, 32) : '';
    out.push({ name, ...(type ? { type } : {}) });
  }
  return out;
}
