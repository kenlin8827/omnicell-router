/**
 * Tier membership MODE — auto vs manual, resolved PER TIER (ADR-0003).
 *
 * `manual` keeps the historical contract: `tiers.<tier>.members` is the ONLY
 * pool source for that rung, and a new model does not join until a rule claims
 * it. `auto` ignores that rung's list at routing time and projects a declared,
 * inspectable policy. Disk `members` stay untouched while auto is on — that
 * dormant list IS the manual list. Switching a rung back to manual never
 * writes members: a dormant list on disk (globs, weights, effortMap, combo
 * refs intact) becomes that rung's manual list verbatim, and a rung with no
 * saved list stays empty until the membership map ticks models into it.
 *
 * An explicit `tiers: {}` is the operator's "no pools" choice and resolves
 * to manual even when the mode keys are absent. A leftover global
 * `tiers.membershipMode` (the unreleased v22 draft) is read once and folded
 * onto every rung that has no mode of its own.
 */
import type { TierLevel } from '../types/router.js';
import type { TierMemberRule, TiersConfig } from '../config/types.js';
import { MEMBER_TIER_ORDER } from './member-match.js';

export type TierMembershipMode = 'auto' | 'manual';

export const TIER_MEMBERSHIP_MODES: readonly TierMembershipMode[] = ['auto', 'manual'];

export function isTierMembershipMode(value: unknown): value is TierMembershipMode {
  return value === 'auto' || value === 'manual';
}

/** First present membershipMode that is neither `auto` nor `manual`. */
export function invalidMembershipModeError(tiers: TiersConfig | undefined): string | null {
  if (!tiers || typeof tiers !== 'object' || Array.isArray(tiers)) return null;
  if (tiers.membershipMode !== undefined && !isTierMembershipMode(tiers.membershipMode)) {
    return `tiers.membershipMode must be auto or manual (got ${JSON.stringify(tiers.membershipMode)})`;
  }
  for (const tier of MEMBER_TIER_ORDER) {
    const mode = tiers[tier]?.membershipMode;
    if (mode !== undefined && !isTierMembershipMode(mode)) {
      return `tiers.${tier}.membershipMode must be auto or manual (got ${JSON.stringify(mode)})`;
    }
  }
  return null;
}

/** True when `tiers` is the explicit empty object `{}` (no rung keys). */
export function isExplicitEmptyTiers(tiers: TiersConfig | undefined): boolean {
  if (!tiers || typeof tiers !== 'object' || Array.isArray(tiers)) return false;
  const keys = Object.keys(tiers);
  return keys.length === 0;
}

/** True when any rung already carries a non-empty member list. */
export function hasCommittedMembers(tiers: TiersConfig | undefined): boolean {
  if (!tiers) return false;
  for (const tier of MEMBER_TIER_ORDER) {
    const members = tiers[tier]?.members;
    if (Array.isArray(members) && members.length > 0) return true;
  }
  return false;
}

function preSplitGlobalMode(tiers: TiersConfig | undefined): TierMembershipMode | undefined {
  return isTierMembershipMode(tiers?.membershipMode) ? tiers.membershipMode : undefined;
}

/**
 * Resolve ONE rung's membership mode.
 *
 * Explicit per-tier mode wins. A leftover global mode applies to any rung
 * that has no mode of its own. When both are absent:
 * - `tiers: {}` stays manual (operator asked for no pools)
 * - any non-empty member list keeps EVERY omitted rung manual (a curated
 *   install does not silently auto-fill empty siblings)
 * - otherwise auto (fresh / still-empty pools)
 */
export function resolveTierMembershipMode(
  tiers: TiersConfig | undefined,
  tier: TierLevel,
): TierMembershipMode {
  const explicit = tiers?.[tier]?.membershipMode;
  if (isTierMembershipMode(explicit)) return explicit;
  // A present but unknown spelling must not fall through to auto. Manual
  // keeps the last curated list until the operator corrects the file.
  if (explicit !== undefined) return 'manual';
  const topLevelMode = preSplitGlobalMode(tiers);
  if (topLevelMode) return topLevelMode;
  if (tiers?.membershipMode !== undefined && !isTierMembershipMode(tiers.membershipMode)) return 'manual';
  if (isExplicitEmptyTiers(tiers)) return 'manual';
  if (hasCommittedMembers(tiers)) return 'manual';
  return 'auto';
}

export function isAutoTier(tiers: TiersConfig | undefined, tier: TierLevel): boolean {
  return resolveTierMembershipMode(tiers, tier) === 'auto';
}

export function hasAnyAutoTier(tiers: TiersConfig | undefined): boolean {
  return MEMBER_TIER_ORDER.some((tier) => isAutoTier(tiers, tier));
}

export function membershipModesOf(
  tiers: TiersConfig | undefined,
): Record<TierLevel, TierMembershipMode> {
  return {
    lite: resolveTierMembershipMode(tiers, 'lite'),
    plus: resolveTierMembershipMode(tiers, 'plus'),
    pro: resolveTierMembershipMode(tiers, 'pro'),
    ultra: resolveTierMembershipMode(tiers, 'ultra'),
  };
}

/**
 * Attach each rung's resolved mode and drop the leftover global key.
 * An explicit `{}` stays `{}` so the load path can still honour "no pools".
 * Missing rungs are materialised with their resolved mode so mixed configs
 * round-trip without a second inference pass.
 */
export function withResolvedMembershipMode(tiers: TiersConfig | undefined): TiersConfig {
  if (isExplicitEmptyTiers(tiers)) return tiers as TiersConfig;
  const next: TiersConfig = { ...(tiers ?? {}) };
  delete next.membershipMode;
  for (const tier of MEMBER_TIER_ORDER) {
    const policy = next[tier] ?? {};
    next[tier] = { ...policy, membershipMode: resolveTierMembershipMode(tiers, tier) };
  }
  return next;
}

/**
 * Expand a mutation base so a one-rung write cannot drop the other rungs.
 * Explicit `{}` is the operator's "no pools" choice: mutating it must start
 * from four manual shells, otherwise the omitted rungs would resolve to auto.
 */
export function materializeTiersForMutation(tiers: TiersConfig | undefined): TiersConfig {
  if (!tiers || isExplicitEmptyTiers(tiers)) {
    return withResolvedMembershipMode({
      lite: { membershipMode: 'manual' },
      plus: { membershipMode: 'manual' },
      pro: { membershipMode: 'manual' },
      ultra: { membershipMode: 'manual' },
    });
  }
  return withResolvedMembershipMode(tiers);
}

/**
 * Console `saveConfig` replaces the tiers object. A payload that names only
 * some rungs must keep the others from the current file; otherwise those
 * omitted rungs fall through to the auto default and pools change under the
 * operator. `{}` still means "no pools".
 */
export function completeTiersForWrite(
  incoming: TiersConfig,
  current: TiersConfig | undefined,
): TiersConfig {
  if (isExplicitEmptyTiers(incoming)) return {};
  const next: TiersConfig = { ...materializeTiersForMutation(current) };
  delete next.membershipMode;
  // Price-label fields (ADR-0003 §2): omitted = keep what is on disk (already
  // carried by the spread above); explicit null = reset to the factory preset.
  const rawIncoming = incoming as unknown as Record<string, unknown>;
  if (rawIncoming.priceLabels === null) delete next.priceLabels;
  else if (incoming.priceLabels !== undefined) next.priceLabels = incoming.priceLabels;
  // Same rule for per-model overrides: omitted = keep disk, explicit null = clear.
  if (rawIncoming.overrides === null) delete next.overrides;
  else if (incoming.overrides !== undefined) next.overrides = incoming.overrides;
  for (const tier of MEMBER_TIER_ORDER) {
    if (incoming[tier] === undefined) continue;
    const rung = { ...incoming[tier] } as Record<string, unknown>;
    // A rung patch that omits the mode keeps the mode already on file.
    // Resolving the omission against the other rungs would flip auto/manual
    // just because a sibling still has a member list.
    if (rung.membershipMode === undefined && next[tier]?.membershipMode) {
      rung.membershipMode = next[tier]?.membershipMode;
    }
    if (rung.autoPriceLabels === null) delete rung.autoPriceLabels;
    else if (rung.autoPriceLabels === undefined && next[tier]?.autoPriceLabels !== undefined) {
      rung.autoPriceLabels = next[tier]?.autoPriceLabels;
    }
    next[tier] = rung as NonNullable<TiersConfig[TierLevel]>;
  }
  if (incoming.exclude !== undefined) next.exclude = incoming.exclude;
  else delete next.exclude;
  return withResolvedMembershipMode(next);
}

/** Auto rungs take the generated rules; manual rungs keep their member lists. */
export function overlayMembershipRules(
  policies: TiersConfig | undefined,
  manual: Record<TierLevel, TierMemberRule[]>,
  auto: Record<TierLevel, TierMemberRule[]>,
): Record<TierLevel, TierMemberRule[]> {
  const out = { ...manual };
  for (const tier of MEMBER_TIER_ORDER) {
    if (isAutoTier(policies, tier)) out[tier] = auto[tier];
  }
  return out;
}
