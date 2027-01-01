import type { RoutingConfig } from '../config/types.js';
import { DEFAULT_JUDGE_ADOPT_THRESHOLD } from '../config/defaults.js';
import { TIER_RANK, type TierLevel } from '../types/router.js';

export interface JudgePrior {
  tier: TierLevel;
  confidence: number;
  reason?: string;
  reasonCode?: string;
}

export interface AutoPolicyDecision {
  targetTier: TierLevel;
  confidence: number;
  policy: 'default' | 'judge_prior';
  reason: string;
  reasonCode: string;
  judge?: { tier: TierLevel; confidence: number; adopted: boolean };
}

const TIERS: TierLevel[] = ['lite', 'plus', 'pro', 'ultra'];

/** The tier every auto turn serves until a judge answer clears the adoption bar. */
const DEFAULT_TIER: TierLevel = 'plus';

/**
 * The whole auto policy (ADR-0001 §1): an explicit decision never reaches this
 * function, and there is no evidence ledger. A judge answer serves its tier
 * only above `judge.adoptThreshold` AND inside `routing.auto.allowedTiers`;
 * every other turn serves the baseline tier — `plus`, or the lowest permitted
 * tier above it when `plus` is excluded. An explicit empty `allowedTiers`
 * permits nothing (no judge adoption).
 */
export function decideAutoTier(input: {
  routing?: RoutingConfig;
  judge?: JudgePrior;
  /** Judge adoption floor (`judge.adoptThreshold`). */
  judgeAdoptThreshold?: number;
}): AutoPolicyDecision {
  const { routing, judge } = input;
  const adoptThreshold = input.judgeAdoptThreshold ?? DEFAULT_JUDGE_ADOPT_THRESHOLD;
  const configuredAllowed = routing?.auto?.allowedTiers;
  // An explicit empty list means "no judge adoption" (config/index.ts keeps
  // it); only an omitted key falls back to all four tiers.
  const allowed = new Set<TierLevel>(configuredAllowed ?? TIERS);
  const baselineTier: TierLevel = allowed.has(DEFAULT_TIER)
    ? DEFAULT_TIER
    : (TIERS.find((t) => TIER_RANK[t] > TIER_RANK[DEFAULT_TIER] && allowed.has(t))
        ?? TIERS.find((t) => allowed.has(t))
        ?? DEFAULT_TIER);
  const defaultDecision: AutoPolicyDecision = {
    targetTier: baselineTier,
    confidence: 0.6,
    policy: 'default',
    reason: baselineTier === DEFAULT_TIER
      ? 'No judge adoption - plus default tier'
      : `No judge adoption - ${baselineTier} baseline tier (allowedTiers)`,
    reasonCode: 'auto.default',
  };
  if (!judge) return defaultDecision;

  // ADR-0011 §6: automatic machinery never steps DOWN. A judge answer may
  // only raise a turn above the baseline tier, so a `lite` answer is traced
  // but never served. When `allowedTiers` excludes the judge's higher tier
  // (e.g. ultra manual-only with ['plus', 'pro']), clamp to the highest
  // allowed tier below it instead of dropping straight back to baseline.
  if (TIER_RANK[judge.tier] < TIER_RANK[DEFAULT_TIER] || judge.confidence < adoptThreshold) {
    return {
      ...defaultDecision,
      judge: { tier: judge.tier, confidence: judge.confidence, adopted: false },
    };
  }
  if (!allowed.has(judge.tier)) {
    const clamped = [...TIERS]
      .reverse()
      .find(
        (t) =>
          allowed.has(t) &&
          TIER_RANK[t] <= TIER_RANK[judge.tier] &&
          TIER_RANK[t] >= TIER_RANK[baselineTier]
      );
    if (!clamped || TIER_RANK[clamped] <= TIER_RANK[baselineTier]) {
      return {
        ...defaultDecision,
        judge: { tier: judge.tier, confidence: judge.confidence, adopted: false },
      };
    }
    return {
      targetTier: clamped,
      confidence: judge.confidence,
      policy: 'judge_prior',
      reason: `${judge.reason ?? `Judge chose ${judge.tier}`} (clamped to ${clamped} by allowedTiers)`,
      reasonCode: judge.reasonCode ?? 'judge.adopted',
      judge: { tier: judge.tier, confidence: judge.confidence, adopted: true },
    };
  }
  return {
    targetTier: judge.tier,
    confidence: judge.confidence,
    policy: 'judge_prior',
    reason: judge.reason ?? `Judge chose ${judge.tier}`,
    reasonCode: judge.reasonCode ?? 'judge.adopted',
    judge: { tier: judge.tier, confidence: judge.confidence, adopted: true },
  };
}
