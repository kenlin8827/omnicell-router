import { RUNTIME_ORDER } from '../runtime/metadata.js';

/**
 * ONE display/sort order for every runtime this build lists — the Clients page's one-click roster
 * and the harness artifact rail share it, so the two surfaces can never disagree about which
 * product comes first. The order IS the global runtime metadata table's `RUNTIME_ORDER`
 * (`CLIENT_RUNTIME_ORDER` in product-list order, then the extra runtimes, then `universal`); there
 * is no second ranking list to drift.
 *
 * Package client ids (cursor-proxy, opencode-gateway, …) rank via their manifest's `clientRank`,
 * not this table — core never string-references a package hook id (ADR-0027). `universal` is not
 * a product: it is skipped here because the rail pins it first by id. A runtime absent from the
 * catalog sorts after every ranked one (the host catalog breaks the tie).
 */
const RANK = new Map<string, number>();
for (const id of RUNTIME_ORDER) {
  if (id === 'universal') continue;
  RANK.set(id, RANK.size + 1);
}

/** Sort key for an unranked runtime — after every catalog row. */
export const POPULARITY_UNRANKED = RANK.size + 1;

/** 1 = first in the catalog. Unknown ids (and `universal`) return `POPULARITY_UNRANKED`. */
export function popularityRank(id: string): number {
  return RANK.get(id) ?? POPULARITY_UNRANKED;
}
