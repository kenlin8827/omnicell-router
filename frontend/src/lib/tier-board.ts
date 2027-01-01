/** Console /tiers overview helpers. Membership is the live pool projection
 *  (ADR-0003): a model may sit in several rungs, or in none. */

export const BOARD_TIERS = ['lite', 'plus', 'pro', 'ultra'] as const;
export type BoardTier = (typeof BOARD_TIERS)[number];

/** Tier display vocabulary shared by every console surface: compact badge label,
 *  badge color class, and hover descriptor. One table per tier — never re-declare
 *  a tier→label/color map per page. */
export const TIER_LABEL: Record<BoardTier, string> = {
  lite: 'sessions.tierNameLite',
  plus: 'sessions.tierNamePlus',
  pro: 'sessions.tierNamePro',
  ultra: 'sessions.tierNameUltra',
};
export const TIER_BADGE: Record<BoardTier, string> = {
  lite: 'badge-success',
  plus: 'badge-info',
  pro: 'badge-warning',
  ultra: 'badge-amber',
};
// Hover tooltip restores the descriptor dropped from the compact badge
// (reuses the tier-policy page's own vocabulary — one source per tier name).
export const TIER_FULL_LABEL: Record<BoardTier, string> = {
  lite: 'tierPolicy.tierLite',
  plus: 'tierPolicy.tierPlus',
  pro: 'tierPolicy.tierPro',
  ultra: 'tierPolicy.tierUltra',
};
export function isBoardTier(value: string | undefined | null): value is BoardTier {
  return value === 'lite' || value === 'plus' || value === 'pro' || value === 'ultra';
}

export interface PoolLike {
  pool: { id: string }[];
  /** Claimed by a rule but kept out of the pool (global denylist). */
  excluded?: { id: string }[];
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

/** How a model's rung membership came to be:
 *  - `manual` — a `tiers.overrides` entry pins its auto rungs by hand, or it
 *    only sits in manual rungs' member lists;
 *  - `auto` — the declared policy put it in at least one auto rung;
 *  - `unassigned` — no pool claims it. */
export type AssignmentStatus = 'auto' | 'manual' | 'unassigned';

export function assignmentStatus(
  memberTiers: readonly BoardTier[],
  autoTiers: readonly BoardTier[],
  overridden: boolean,
): AssignmentStatus {
  if (overridden) return 'manual';
  if (memberTiers.some((tier) => autoTiers.includes(tier))) return 'auto';
  return memberTiers.length > 0 ? 'manual' : 'unassigned';
}

/** `tiers.overrides` key for a model — ids match case-insensitively (as the
 *  backend resolves them), so an entry is never silently duplicated or missed. */
export function overrideKeyOf(overrides: Record<string, unknown>, id: string): string | undefined {
  const lower = id.toLowerCase();
  return Object.keys(overrides).find((key) => key.toLowerCase() === lower);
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

/** `tiers.overrides` after ticking (`next: true`) or unticking one rung for a
 *  model on an AUTO rung. `tickedAuto` is every AUTO rung whose live pool
 *  holds the model right now; the entry becomes exactly those rungs with
 *  `tier` added or removed, in `BOARD_TIERS` order, keeping an existing key's
 *  spelling. `[]` is the legal "in no auto rung" pin. */
export function overridesAfterTick(
  overrides: Record<string, BoardTier[]>,
  modelId: string,
  tier: BoardTier,
  next: boolean,
  tickedAuto: readonly BoardTier[],
): Record<string, BoardTier[]> {
  const key = overrideKeyOf(overrides, modelId) ?? modelId;
  const ticked = next ? [...tickedAuto, tier] : tickedAuto.filter((x) => x !== tier);
  return { ...overrides, [key]: BOARD_TIERS.filter((x) => ticked.includes(x)) };
}
