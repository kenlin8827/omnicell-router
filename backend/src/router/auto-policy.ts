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
 * every other turn serves the plus default tier.
 */
export function decideAutoTier(input: {
  routing?: RoutingConfig;
  judge?: JudgePrior;
  /** Judge adoption floor (`judge.adoptThreshold`). */
  judgeAdoptThreshold?: number;
}): AutoPolicyDecision {
  const { routing, judge } = input;
  const adoptThreshold = input.judgeAdoptThreshold ?? DEFAULT_JUDGE_ADOPT_THRESHOLD;
  const allowed = new Set<TierLevel>(routing?.auto?.allowedTiers ?? TIERS);
  const defaultDecision: AutoPolicyDecision = {
    targetTier: DEFAULT_TIER,
    confidence: 0.6,
    policy: 'default',
    reason: 'No judge adoption - plus default tier',
    reasonCode: 'auto.default',
  };
  if (!judge) return defaultDecision;

  // ADR-0011 §6: automatic machinery never steps DOWN. A judge answer may
  // only raise a turn above the default plus tier, so a `lite` answer is
  // traced but never served; `allowedTiers` then refuses a tier the operator
  // kept out (e.g. ultra manual-only). Health is checked by the caller when
  // resolving the chosen tier's pool.
  if (TIER_RANK[judge.tier] < TIER_RANK[DEFAULT_TIER] || !allowed.has(judge.tier) || judge.confidence < adoptThreshold) {
    return {
      ...defaultDecision,
      judge: { tier: judge.tier, confidence: judge.confidence, adopted: false },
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
