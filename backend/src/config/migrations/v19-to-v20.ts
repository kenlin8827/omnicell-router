/**
 * Migration v19 → v20 — materialise the leak-safe Clash DNS block (ADR-0022).
 *
 * v19 had no `proxy.mihomo.dns` key, so the generated core config relied on
 * `sanitizeProxyConfig` filling defaults in memory: the behavior was protected,
 * but a fresh or upgraded `config.yaml` did not show the DNS policy on disk.
 * v20 writes the shipped defaults (`viaProxy: true` plus the encrypted DoH
 * resolvers) whenever the exact `dns` key is absent, and copies the shipped
 * array so callers cannot share a mutable reference.
 *
 * An EXISTING `dns` entry is never overwritten or filled in — even a partial
 * or explicit "direct" block belongs to the operator, and the runtime cleaner
 * remains the fallback for hand-edited or invalid values. Malformed parents
 * (`upstream`, `upstream.proxy`, `upstream.proxy.mihomo`) are left untouched
 * rather than replaced. The step is idempotent and only creates missing
 * objects along the path when they are plain mappings.
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V20` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v21 ships.
 */
import { DEFAULT_MIHOMO_DNS_NAMESERVERS } from '../defaults.js';
import { SECTION_MOVES_V19, type DiskConfigV19 } from './v18-to-v19.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v20 layout: unchanged from v19 — `dns` rides inside `upstream.proxy`. */
export const SECTION_MOVES_V20: ReadonlyArray<SectionMove> = SECTION_MOVES_V19;

/** Disk format of schemaVersion 20: v19 with `proxy.mihomo.dns` materialised. */
export type DiskConfigV20 = DiskConfigV19;

const SHIPPED_DNS = {
  viaProxy: true,
  nameservers: [...DEFAULT_MIHOMO_DNS_NAMESERVERS],
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export const migrationV19ToV20: Migration = {
  from: 19,
  to: 20,
  warn: [
    'schemaVersion 20 materialises proxy.mihomo.dns with leak-safe defaults (viaProxy: true, encrypted DoH nameservers https://1.1.1.1/dns-query and https://8.8.8.8/dns-query) when the dns key is absent; an existing (including partial) dns block is left untouched',
  ],
  migrate: (raw) => {
    const disk = { ...raw };
    const upstreamRaw = disk.upstream;
    if (upstreamRaw !== undefined && !isPlainObject(upstreamRaw)) return disk;
    const upstream = { ...(upstreamRaw ?? {}) };
    const proxyRaw = upstream.proxy;
    if (proxyRaw !== undefined && !isPlainObject(proxyRaw)) return disk;
    const proxy = { ...(proxyRaw ?? {}) };
    const mihomoRaw = proxy.mihomo;
    if (mihomoRaw !== undefined && !isPlainObject(mihomoRaw)) return disk;
    const mihomo = { ...(mihomoRaw ?? {}) };
    if (mihomo.dns === undefined) {
      mihomo.dns = { viaProxy: SHIPPED_DNS.viaProxy, nameservers: [...SHIPPED_DNS.nameservers] };
    }
    proxy.mihomo = mihomo;
    upstream.proxy = proxy;
    disk.upstream = upstream;
    return disk;
  },
};
