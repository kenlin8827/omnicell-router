import type { CanonicalRequest } from './types.js';
import { EFFORT_TO_BUDGET, type ReasoningEffort } from '../types/router.js';

/** A request's output-token ask lowered to the served model's declared cap. */
export interface MaxOutputTokenClamp {
  requested: number;
  applied: number;
}

/** Anthropic wire: the thinking budget lowered or dropped to fit the model cap. */
export interface ThinkingBudgetAdjustment {
  requested: number;
  applied?: number;
  dropped: boolean;
}

/** Effective Anthropic `max_tokens` and optional thinking budget after the cap fit. */
export interface AnthropicMaxTokensFit {
  maxOutputTokens: number;
  thinkingBudget?: number;
  adjustment?: ThinkingBudgetAdjustment;
}

const ANTHROPIC_DEFAULT_MAX_TOKENS = 4096;
const ANTHROPIC_MIN_THINKING_BUDGET = 1024;
const ANTHROPIC_THINKING_HEADROOM = 1024;

/**
 * Resolve the Anthropic wire's effective `max_tokens` and thinking budget in
 * one pure place so the encoder and the trace report the SAME fit.
 *
 * Anthropic enforces a 1024-token minimum for `thinking.budget_tokens` and
 * requires `budget_tokens` strictly below `max_tokens`; thinking headroom
 * (`budget + 1024`) must never raise the ask back above the model's declared
 * output cap. When the cap forces the budget below the 1024 floor, thinking is
 * dropped rather than forwarded invalid.
 */
export function fitAnthropicMaxTokens(
  request: CanonicalRequest,
  maxOutputTokens: number | undefined,
): AnthropicMaxTokensFit {
  let maxTokens = request.generation?.maxOutputTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS;
  let thinkingBudget: number | undefined;
  const effort = request.reasoning?.effort;
  const explicitBudget = request.reasoning?.budgetTokens !== undefined && request.reasoning.budgetTokens > 0
    ? request.reasoning.budgetTokens
    : undefined;
  if ((effort && effort !== 'none') || explicitBudget !== undefined) {
    const budget = Math.max(
      ANTHROPIC_MIN_THINKING_BUDGET,
      explicitBudget ?? EFFORT_TO_BUDGET[effort as ReasoningEffort],
    );
    if (budget > 0) {
      maxTokens = Math.max(maxTokens, budget + ANTHROPIC_THINKING_HEADROOM);
      thinkingBudget = budget;
    }
  }
  let adjustment: ThinkingBudgetAdjustment | undefined;
  const cap = maxOutputTokens;
  if (typeof cap === 'number' && Number.isFinite(cap) && cap > 0 && maxTokens > cap) {
    maxTokens = cap;
    if (thinkingBudget !== undefined) {
      const fitted = cap - ANTHROPIC_THINKING_HEADROOM;
      if (fitted >= ANTHROPIC_MIN_THINKING_BUDGET) {
        // Only ever LOWER the budget to fit the cap; a client budget already within
        // the fitted ceiling is an upper bound and must not be raised (that would
        // silently change thinking volume and billing).
        if (thinkingBudget > fitted) {
          adjustment = { requested: thinkingBudget, applied: fitted, dropped: false };
          thinkingBudget = fitted;
        }
      } else {
        adjustment = { requested: thinkingBudget, dropped: true };
        thinkingBudget = undefined;
      }
    }
  }
  return {
    maxOutputTokens: maxTokens,
    ...(thinkingBudget !== undefined ? { thinkingBudget } : {}),
    ...(adjustment ? { adjustment } : {}),
  };
}

/**
 * Lower `generation.maxOutputTokens` to the candidate model's declared
 * `limit.output`. The cap is an upper bound on a generation, so tightening it
 * preserves the request's meaning (a client asking for "up to N tokens" is
 * still answered within its ask) where forwarding an oversized value makes the
 * upstream reject the whole turn with 400. Only lowers, never raises; an
 * undeclared or non-positive cap leaves the request byte-identical.
 */
export function clampMaxOutputTokens(
  request: CanonicalRequest,
  maxOutputTokens: number | undefined,
): { request: CanonicalRequest; clamped?: MaxOutputTokenClamp } {
  if (typeof maxOutputTokens !== 'number' || !Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) {
    return { request };
  }
  const requested = request.generation?.maxOutputTokens;
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= maxOutputTokens) {
    return { request };
  }
  return {
    request: {
      ...request,
      generation: { ...(request.generation ?? {}), maxOutputTokens },
    },
    clamped: { requested, applied: maxOutputTokens },
  };
}
