/** Console /tiers overview helpers. Membership is the live pool projection
 *  (ADR-0003): a model may sit in several rungs, or in none. */

export const BOARD_TIERS = ['lite', 'plus', 'pro', 'ultra'] as const;
export type BoardTier = (typeof BOARD_TIERS)[number];

export interface PoolLike {
  pool: { id: string }[];
}

export interface MatrixRow {
  id: string;
  /** 1-based chain position in that rung's live pool; absent = not a member. */
  ranks: Partial<Record<BoardTier, number>>;
  tiers: BoardTier[];
}

export interface AdjacentDiff {
  added: string[];
  removed: string[];
}

const PREV_TIER: Record<BoardTier, BoardTier | null> = {
  lite: null,
  plus: 'lite',
  pro: 'plus',
  ultra: 'pro',
};

export function previousTier(tier: BoardTier): BoardTier | null {
  return PREV_TIER[tier];
}

export function poolIds(pool: PoolLike | undefined): string[] {
  return (pool?.pool ?? []).map((m) => m.id);
}

export function rankInPool(pool: PoolLike | undefined, id: string): number | undefined {
  const idx = (pool?.pool ?? []).findIndex((m) => m.id === id);
  return idx >= 0 ? idx + 1 : undefined;
}

export function membershipOf(id: string, pools: Partial<Record<BoardTier, PoolLike>>): BoardTier[] {
  return BOARD_TIERS.filter((tier) => rankInPool(pools[tier], id) !== undefined);
}

export function matrixRows(
  modelIds: string[],
  pools: Partial<Record<BoardTier, PoolLike>>,
): MatrixRow[] {
  const seen = new Set<string>();
  const rows: MatrixRow[] = [];
  for (const id of modelIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const ranks: Partial<Record<BoardTier, number>> = {};
    const tiers: BoardTier[] = [];
    for (const tier of BOARD_TIERS) {
      const rank = rankInPool(pools[tier], id);
      if (rank !== undefined) {
        ranks[tier] = rank;
        tiers.push(tier);
      }
    }
    rows.push({ id, ranks, tiers });
  }
  rows.sort((a, b) => a.id.localeCompare(b.id));
  return rows;
}

export function adjacentDiff(
  prev: PoolLike | undefined,
  next: PoolLike | undefined,
): AdjacentDiff {
  const prevSet = new Set(poolIds(prev));
  const nextSet = new Set(poolIds(next));
  return {
    added: poolIds(next).filter((id) => !prevSet.has(id)),
    removed: poolIds(prev).filter((id) => !nextSet.has(id)),
  };
}

export function unpooledIds(
  modelIds: string[],
  pools: Partial<Record<BoardTier, PoolLike>>,
  excludedIds: Iterable<string> = [],
): string[] {
  const excluded = new Set(excludedIds);
  return matrixRows(modelIds, pools)
    .filter((row) => row.tiers.length === 0 && !excluded.has(row.id))
    .map((row) => row.id);
}

export function physicalModelIds(
  models: { id: string; kind?: string; owned_by?: string }[],
): string[] {
  return models
    .filter((m) => {
      if (m.kind === 'model') return true;
      if (m.kind) return false;
      return Boolean(m.id) && m.owned_by !== 'omnicell-router' && m.id.includes('/');
    })
    .map((m) => m.id);
}
