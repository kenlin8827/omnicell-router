import type { CanonicalRequest, RouterOptions } from '../ir/types.js';
import type { CriteriaProfile, DecisionSource, RoutingDecision, TierLevel } from '../types/router.js';
import { RoutingJudge } from './judge.js';
import { declaresJsonContract } from './request-traits.js';
import type { JudgeConfig, RoutingConfig, RoutingMode } from '../config/types.js';
import { tierFromVirtualEntry } from '../auth/model-access.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { UpstreamEventContext } from '../providers/base.js';
import { decideAutoTier, type JudgePrior } from './auto-policy.js';

export function routingModeForceTier(
  model: string | undefined,
  routerOptions: RouterOptions | undefined,
  mode: RoutingMode | undefined,
): TierLevel | undefined {
  if (!mode || mode === 'smart' || routerOptions?.forceTier) return undefined;
  const trimmed = model?.trim();
  if (trimmed && trimmed !== 'auto' && tierFromVirtualEntry(trimmed) === '') return undefined;
  return mode === 'cost' ? 'lite' : 'pro';
}

/**
 * Turn-scoped routing context. `isPrimary` is FALSE for every HTTP request of a
 * user-prompt turn after its first one (tool loop, continuation): those must
 * never re-classify or re-roll the tier, because a mid-turn model swap throws
 * away the provider's KV cache and surprises the user mid-answer.
 */
export interface AutoRouteContext {
  isPrimary: boolean;
  turnIndex: number | null;
  /** Session ceiling, used by a continuation when it must name a tier. */
  sessionTier?: TierLevel;
  /** Judge adoption floor (`judge.adoptThreshold`). */
  judgeAdoptThreshold?: number;
  /**
   * RESOLVED criteria variant for the judge call (ADR-0001 §4a). Absent = the
   * neutral `balanced` ladder. The caller resolves `routing.auto.workProfile`
   * (`router/work-profile.ts`) — the engine never classifies, because only the
   * caller has the client family and the request shape.
   */
  criteriaProfile?: CriteriaProfile;
}

export class RouterEngine {
  public static async routeAsync(
    request: CanonicalRequest,
    judgeConfig?: JudgeConfig,
    registry?: ProviderRegistry,
    systemoneDefaultModel?: string,
    decisionCapture?: UpstreamEventContext,
    sessionId?: string,
    // The global routing mode's tier pin (`routing.mode`), resolved by the
    // orchestrator in 1B. It rides as its own input rather than being written
    // into `routerOptions.forceTier`: `forceTier` is the CLIENT-authored
    // contract (never cascaded, never escaped), while a mode pin is the
    // server's policy and MAY still gain the structured-output quality floor
    // (ADR-0001 §1–§2).
    modeTier?: TierLevel,
    routing?: RoutingConfig,
    context: AutoRouteContext = { isPrimary: true, turnIndex: null },
  ): Promise<RoutingDecision> {
    const needsSchemaValidation = declaresJsonContract(request);
    const isPrimary = context.isPrimary;
    if (request.routerOptions?.forceTier) {
      const forced = request.routerOptions.forceTier;
      return {
        targetTier: forced, confidence: 1, reason: `Pinned to ${forced} by request settings`,
        reasonCode: 'forced', reasonParams: { tier: forced }, needsSchemaValidation,
        isPrimary: isPrimary, decisionSource: 'forced',
      };
    }
    // A continuation keeps the session pin; it never re-classifies, re-rolls
    // or changes tier for the rest of the user's turn — including when an
    // operator flips the global mode mid-loop. Only the client's own
    // forceTier above may name a different tier for THIS request.
    if (isPrimary === false) {
      const tier = context.sessionTier ?? 'plus';
      return {
        targetTier: tier,
        confidence: 1,
        reason: 'Continuation of the current turn - the session pin is reused, never re-classified',
        reasonCode: 'session.continuation',
        needsSchemaValidation,
        isPrimary: false,
        decisionSource: 'session_pinned',
      };
    }
    if (modeTier) {
      return {
        targetTier: modeTier,
        confidence: 1,
        reason: `Pinned to ${modeTier} by the global routing mode`,
        reasonCode: 'mode',
        reasonParams: { mode: modeTier === 'lite' ? 'cost' : 'quality', tier: modeTier },
        needsSchemaValidation,
        isPrimary: isPrimary, decisionSource: 'mode',
      };
    }

    // The judge is a hint, not an oracle. It is called only on the primary
    // HTTP request of a turn; its tier answer is adopted when confident,
    // otherwise the default plus tier answers (no evidence ledger).
    let judge: JudgePrior | undefined;
    let effort: RoutingDecision['effort'];
    let effortConfidence: number | undefined;
    /** Which criteria variant actually answered — provenance for the trace. */
    let judgeCriteriaProfile: CriteriaProfile | undefined;
    let judgeReasonParams: RoutingDecision['reasonParams'];
    if (judgeConfig?.enabled && registry) {
      const result = await RoutingJudge.evaluate(
        request, judgeConfig, registry, systemoneDefaultModel, decisionCapture, sessionId,
        context.criteriaProfile ?? 'balanced',
      );
      if (result) {
        judge = {
          tier: result.targetTier,
          confidence: result.confidence,
          reason: result.reason,
          reasonCode: result.reasonCode,
        };
        effort = result.effort;
        effortConfidence = result.effortConfidence;
        judgeCriteriaProfile = result.criteriaProfile;
        judgeReasonParams = result.reasonParams;
      }
    }

    const decision = decideAutoTier({
      routing,
      judge,
      judgeAdoptThreshold: context.judgeAdoptThreshold,
    });
    const source: DecisionSource = decision.policy;
    // Preserve judge `reasonParams` (`model`, `tier`, `effort`, `cached`, and
    // non-balanced `criteriaProfile`) when the judge answer is adopted. On a
    // non-adopted `auto.default` decision, carry ONLY non-balanced
    // `criteriaProfile` so rejected judge fields never leak onto the default.
    const reasonParams =
      decision.policy === 'judge_prior'
        ? (judgeReasonParams
          ? {
              ...judgeReasonParams,
              ...(decision.targetTier !== judge?.tier ? { tier: decision.targetTier } : {}),
              ...(judgeCriteriaProfile && judgeCriteriaProfile !== 'balanced'
                ? { criteriaProfile: judgeCriteriaProfile }
                : {}),
            }
          : judgeCriteriaProfile && judgeCriteriaProfile !== 'balanced'
            ? { criteriaProfile: judgeCriteriaProfile }
            : undefined)
        : judgeCriteriaProfile && judgeCriteriaProfile !== 'balanced'
          ? { criteriaProfile: judgeCriteriaProfile }
          : undefined;
    return {
      targetTier: decision.targetTier,
      confidence: decision.confidence,
      reason: decision.reason,
      reasonCode: decision.reasonCode,
      ...(reasonParams ? { reasonParams } : {}),
      needsSchemaValidation,
      isPrimary: true,
      decisionSource: source,
      priorSignal: judge ? { tier: judge.tier, confidence: judge.confidence } : undefined,
      effort,
      effortConfidence,
    };
  }
}
