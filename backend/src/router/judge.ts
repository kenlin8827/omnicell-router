import { randomUUID } from 'node:crypto';
import type { CanonicalRequest, Usage } from '../ir/types.js';
import { EFFORT_LADDER, ReasoningEffort, TierLevel, ReasonParams, type CriteriaProfile } from '../types/router.js';
import { JudgeConfig, ModelRegistration } from '../config/types.js';
import { DEFAULT_JUDGE_TIMEOUT_MS, JUDGE_MIN_ATTEMPT_MS } from '../config/defaults.js';
import { RoutingDecisionCache, type RoutingCacheStats } from './decision-cache.js';
import { ProviderRegistry } from '../providers/registry.js';
import { deciderCandidates } from '../providers/decider-candidates.js';
import { credentialSubject, getRateLimiter } from '../ratelimit/rate-limiter.js';
import { computeRequestCost } from '../metrics/request-cost.js';
import { UpstreamEventContext } from '../observability/upstream-events.js';
import { runSystemoneDecision } from '../protocols/systemone/decide.js';
import { SystemoneRequest, SystemoneResponse } from '../protocols/systemone/types.js';
import { captureDecision } from '../capture/decision-capture.js';
import { ErrorClassifier } from '../resilience/index.js';
import { recordFailureEvent } from '../observability/failure-events.js';
import { getWarnThrottle } from '../observability/warn-throttle.js';
import { buildJudgeInput } from './judge-input.js';
import {
  EFFORT_CRITERIA,
  EFFORT_INSTRUCTIONS,
  TIER_CRITERIA_BY_PROFILE,
  TIER_INSTRUCTIONS,
} from './judge-criteria.js';

export interface JudgeDecisionResult {
  targetTier: TierLevel;
  confidence: number;
  reason: string;
  reasonCode: string;
  reasonParams?: ReasonParams;
  provider: string;
  model: string;
  /** Which criteria variant answered (ADR-0001 §4a) — trace/dataset provenance. */
  criteriaProfile: CriteriaProfile;
  /**
   * judge-decided thinking level (ADR-0012) — present only when the
   * `effort` question was asked (effortDecision on + client omitted the
   * field) AND the answer parsed. A missing/garbled effort answer never
   * sinks a good tier decision (partial success).
   */
  effort?: ReasoningEffort;
  effortConfidence?: number;
  rawResponse?: any;
}

const TIERS: TierLevel[] = ['lite', 'plus', 'pro', 'ultra'];

/**
 * Routing judge: a decider CHAIN (registered model | combo members | tier-pool
 * head order | `systemone.defaultModel`) that answers the tier question.
 *
 * The judge speaks the gateway's OWN System One protocol —
 * there is no vendor SDK and no hand-rolled vendor wire here. One `choice`
 * question over the four-tier vocabulary; the same executor that serves
 * `POST /v1/systemone` serves this call — every model (including the judge
 * itself) answers through protocol conversion over the chat pool.
 *
 * Converted probabilities are self-reported estimates, NOT calibrated —
 * the `reason` records which upstream class answered so
 * a consumer reading a trace can tell the two apart.
 */
/**
 * Outcome of the judge's last real wire attempt (ADR-0011 observability):
 * the /auto page surfaces a failure until a later attempt succeeds. Cache
 * hits are NOT attempts and never overwrite this record.
 */
export interface JudgeLastOutcome {
  ts: number;
  modelId: string;
  ok: boolean;
  /** Timeout / upstream error / unparseable payload — human-readable, short. */
  error?: string;
  latencyMs?: number;
}

export class RoutingJudge {
  /**
   * Outcome of the LAST real wire attempt (console /auto surface). Cache
   * hits never touch it: a cached serve is not a wire attempt and must not
   * hide a persisting wire problem. In-memory only — a gateway restart
   * starts blank, and the first attempt after boot re-records it.
   */
  private static lastOutcome: JudgeLastOutcome | null = null;

  /** Console read accessor (GET /api/admin/decider/outcome). */
  public static getLastOutcome(): JudgeLastOutcome | null {
    return RoutingJudge.lastOutcome;
  }

  /** Stable label for the decision-cache key namespace. */
  private static readonly CACHE_SOURCE = 'systemone';

  /**
   * Cache-namespace split on the effortDecision gate (ADR-0012 §3) AND on the
   * criteria variant (ADR-0001 §4a): entries recorded with the effort question
   * in play must never be served to a caller running with it off (or vice
   * versa), and an answer produced under the coding criteria must never be
   * served to a request that would have read the general ones — the stored
   * answer set differs, so the namespace differs.
   *
   * The default (balanced) variant keeps the historical bare namespace, so a
   * gateway that never leaves it keeps exactly one key space.
   */
  private static cacheSource(askEffort: boolean, criteriaProfile: CriteriaProfile): string {
    const effort = askEffort ? '+effort' : '';
    const profile = criteriaProfile === 'balanced' ? '' : `+${criteriaProfile}`;
    return `${this.CACHE_SOURCE}${effort}${profile}`;
  }

  /** One-shot warnings: a misconfigured judge is a per-REQUEST condition, so
   *  a plain console.warn would flood the log once per uncached request. */
  private static warned = new Set<string>();

  private static warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(message);
  }

  // routing decision cache (LRU+TTL over judge results)
  private static decisionCache: RoutingDecisionCache | null = null;

  private static getDecisionCache(config?: JudgeConfig): RoutingDecisionCache {
    // Singleton instance; the console's knob changes (enabled/ttl/maxEntries)
    // hot-apply through applyConfig on every evaluate — no restart needed.
    if (!this.decisionCache) {
      this.decisionCache = new RoutingDecisionCache(config?.decisionCache);
    } else {
      this.decisionCache.applyConfig(config?.decisionCache);
    }
    return this.decisionCache;
  }

  public static getDecisionCacheStats(): RoutingCacheStats {
    return (this.decisionCache || new RoutingDecisionCache({ enabled: false })).getStats();
  }

  public static clearDecisionCache(): void {
    this.decisionCache?.clear();
  }

  /** Build the System One request that asks for a difficulty tier. */
  private static buildRequest(
    state: string,
    modelId: string,
    askEffort: boolean,
    criteriaProfile: CriteriaProfile,
  ): SystemoneRequest {
    const criteria: Record<string, string> = {};
    const criteriaTable = TIER_CRITERIA_BY_PROFILE[criteriaProfile] ?? TIER_CRITERIA_BY_PROFILE.balanced;
    for (const tier of TIERS) criteria[tier] = criteriaTable[tier];
    const questions: SystemoneRequest['questions'] = {
      tier: {
        type: 'choice',
        instructions: TIER_INSTRUCTIONS,
        criteria,
      },
    };
    if (askEffort) {
      // ADR-0012 §1: the SAME call also decides the thinking depth — a
      // choice over the full 7-level ladder, 'none' included (a legitimate
      // "do not think" judgment). Asked only for client-omitted requests.
      questions!.effort = {
        type: 'choice',
        instructions: EFFORT_INSTRUCTIONS,
        criteria: { ...EFFORT_CRITERIA },
      };
    }
    return {
      model: modelId,
      state,
      questions,
    };
  }

  private static toTier(answer: any): TierLevel | null {
    const choice = typeof answer?.choice === 'string' ? answer.choice.trim().toLowerCase() : '';
    return (TIERS as string[]).includes(choice) ? (choice as TierLevel) : null;
  }

  /**
   * Tolerant effort-answer parse: anything outside the 7-level ladder
   * (garbled choice, missing answer object) yields undefined — never an
   * error. A bad effort answer must not sink a good tier decision.
   */
  private static toEffort(answer: any): { effort: ReasoningEffort; confidence: number } | undefined {
    const choice = typeof answer?.choice === 'string' ? answer.choice.trim().toLowerCase() : '';
    if (!(EFFORT_LADDER as readonly string[]).includes(choice)) return undefined;
    const raw = answer?.confidence;
    const confidence = typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(1, Math.max(0, raw))
      : 0.9;
    return { effort: choice as ReasoningEffort, confidence };
  }

  /**
   * Evaluate request by walking the judge's decider candidates over the System
   * One protocol, all inside ONE deadline. Returns null on any miss — a
   * disabled judge, a name that resolves to no routable model, every candidate
   * failing, or the budget running out. All of it degrades gracefully to the
   * caller's default (plus default tier) rather than throwing; a single dead
   * candidate no longer ends the attempt, only the chain does.
   *
   * `decisionCapture` is the OUTER request's capture identity (the orchestrator
   * hands it through routeAsync when the capture master is on; undefined
   * otherwise). The judge-call gate is checked HERE, at judge entry, via the
   * recorder accessor (the single requestCapture.enabled master):
   * a false verdict passes undefined down the whole chain — today's silence,
   * zero behavior change when the flag is off.
   *
   * `criteriaProfile` is the RESOLVED criteria variant (ADR-0001 §4a) — the
   * caller resolves `routing.auto.workProfile` (router/work-profile.ts) because
   * only it has the client family and the request shape. Absent = the neutral
   * `balanced` ladder, which is what every pre-ADR caller and every
   * unclassifiable request reads.
   */
  public static async evaluate(
    request: CanonicalRequest,
    config: JudgeConfig | undefined,
    registry: ProviderRegistry,
    defaultModel?: string,
    decisionCapture?: UpstreamEventContext,
    /** Owning turn's conversation session — threaded by the orchestrator so
     *  judge failures attribute to the conversation that suffered them. */
    sessionId?: string,
    criteriaProfile: CriteriaProfile = 'balanced'
  ): Promise<JudgeDecisionResult | null> {
    if (!config?.enabled) return null;

    // One decider cascade for every decision-plane name (ADR-0001 §4,
    // `providers/decider-candidates.ts`): a registered id, a combo (its members
    // in config order), a bare tier alias (that rung's decision-surface pool)
    // or empty/`auto` (→ `systemone.defaultModel`). An empty chain is the only
    // configuration failure — say so ONCE instead of degrading silently forever,
    // this is exactly the upgrade path where a legacy `model: 'typesafe/jev'`
    // (never a registered id) leaves the routing judge permanently inert with no
    // trace anywhere.
    const requested = (config.model || '').trim();
    const candidates = deciderCandidates(registry, requested, { defaultModel });
    if (candidates.length === 0) {
      this.warnOnce(
        requested ? `missing:${requested}` : 'unconfigured',
        requested
          ? `[RoutingJudge] judge model '${requested}' resolves to no routable model (unknown id, a combo with no registered member, or a tier whose pool is unconfigured) — every judgment falls back to the plus default tier.`
          : '[RoutingJudge] enabled but no judge model resolves (judge.model and ' +
            'systemone.defaultModel are both unset) — every judgment falls back to the plus default tier.'
      );
      return null;
    }

    const askEffort = config.effortDecision === true && request.reasoning?.effort === undefined;
    const { state, cacheIdentity } = buildJudgeInput(request);

    const decisionCache = this.getDecisionCache(config);
    const timeoutMs = config.timeoutMs || DEFAULT_JUDGE_TIMEOUT_MS;
    const startedAt = Date.now();
    // The judge's own deadline wins over the upstream's: System One is a fast
    // decision surface, and a stale answer is worthless to a routing cascade.
    // Aborting at the deadline stops the work for real where the transport
    // allows it and at minimum suppresses the follow-up
    // repair call we would otherwise fire AFTER we stopped waiting.
    // ONE deadline for the WHOLE candidate chain (ADR-0001 §4): a candidate is
    // started only while the remaining budget can still deliver its answer, so
    // a chain costs no more wall-clock than the single model it replaced.
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, timeoutMs);
    });
    // Archive copy of the outer turn, present only while capture is on.
    // The copied sessionId labels the decision wire's events so they join
    // the routed turn. It is not passed to the executor as a conversation
    // binding: a routing decision is not the user's conversation.
    const decisionCaptureCtx: UpstreamEventContext | undefined =
      decisionCapture && decisionCapture.recorder.isEnabled()
        ? decisionCapture.withPurpose('judge')
        : undefined;

    try {
      for (let index = 0; index < candidates.length; index++) {
        const model = candidates[index].model;
        // Reuse a prior identical-context decision before calling out. The key
        // is checked per candidate, immediately ahead of that candidate's own
        // dial, so a fallback that once answered is replayed without spending
        // anything on the preferred model. The key is the rendered digest PLUS
        // the raw current ask: two requests whose truncated digest collides
        // must not share a decision when their actual current prompts differ.
        // The namespace also carries the criteria variant, so an answer produced
        // under one ladder is never served to a request that would have read
        // another.
        const cacheKey = RoutingDecisionCache.buildCacheKey(
          this.cacheSource(askEffort, criteriaProfile),
          model.id,
          cacheIdentity,
        );
        const cached = decisionCache.get(cacheKey);
        if (cached) {
          // Propagate the cached decision's code+params untouched; the cache hit
          // itself is only a flag in params (no separate cache-hit code). Copy the
          // params — never mutate the stored entry.
          return {
            targetTier: cached.targetTier as TierLevel,
            confidence: cached.confidence,
            reason: `[Decision Cache] ${cached.reason}`,
            reasonCode: cached.reasonCode,
            reasonParams: { ...cached.reasonParams, cached: true },
            provider: model.provider,
            model: model.id,
            criteriaProfile,
            effort: cached.effort as ReasoningEffort | undefined,
            effortConfidence: cached.effortConfidence,
          };
        }
        if (index > 0 && startedAt + timeoutMs - Date.now() < JUDGE_MIN_ATTEMPT_MS) break;

        const settled = await Promise.race([
          this.attemptCandidate(registry, {
            state,
            model,
            askEffort,
            criteriaProfile,
            startedAt,
            sessionId,
            cache: decisionCache,
            cacheKey,
            signal: controller.signal,
            upstreamEventContext: decisionCaptureCtx,
          }),
          deadline,
        ]);
        if (!settled) {
          // The shared deadline fired with no answer. An abandoned wire request
          // has no error object to classify, so it records as TIMEOUT, and the
          // abandoned attempt's own catch skips its row once the signal is
          // aborted — one abandoned call, one row.
          const error = `timeout after ${timeoutMs}ms`;
          recordFailureEvent({
            model: model.id,
            provider: model.provider,
            // Deadline rows carry no error object, hence no registry stamp: the
            // credential is unknown, so this row stays model-scope (absent
            // prefix) rather than guessing one.
            errorClass: 'TIMEOUT',
            message: error,
            role: 'judge',
            sessionId,
          });
          RoutingJudge.lastOutcome = { ts: Date.now(), modelId: model.id, ok: false, error };
          // Throttled warn over the formerly silent failure modes: a dead
          // judge used to produce nothing but a missing tier decision.
          getWarnThrottle().warn(
            `judge-wire:${model.id}`,
            `[ocr] judge wire call failed on ${model.id}: ${error}`
          );
          return null;
        }
        if (!settled.result) {
          // This candidate missed INSIDE the budget, so the chain still has
          // room for its successor: a dead decision model is now one failed
          // candidate, never the whole judge's verdict.
          RoutingJudge.lastOutcome = {
            ts: Date.now(),
            modelId: model.id,
            ok: false,
            error: settled.error,
          };
          getWarnThrottle().warn(
            `judge-wire:${model.id}`,
            `[ocr] judge wire call failed on ${model.id}: ${settled.error}`
          );
          continue;
        }
        RoutingJudge.lastOutcome = {
          ts: Date.now(),
          modelId: model.id,
          ok: true,
          latencyMs: Date.now() - startedAt,
        };
        // A serve by any candidate other than the preferred one is an operator
        // fact (the head of the chain is not answering), so it rides the trace:
        // `judgeAttempts` is absent on the ordinary single-candidate path, which
        // stays byte-identical, and the cached entry written inside the attempt
        // carries no such marker (a cache replay is not a fallback event).
        const result = settled.result;
        return index === 0
          ? result
          : { ...result, reasonParams: { ...result.reasonParams, judgeAttempts: index + 1 } };
      }
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * ONE judge dial against ONE candidate. The decision-cache write, the dataset
   * sink, the credential-plane usage record and the failure-ledger row all live
   * HERE so each wire attempt produces exactly one observation whoever consumes
   * it; the caller owns the shared deadline, the last-attempt record and the
   * choice of whether another candidate still fits the budget.
   *
   * An answer arriving after the caller aborted is still counted as spend (the
   * tokens left the building) but is never cached, never sampled and never
   * recorded as a failure — the deadline branch owns that observation.
   */
  private static async attemptCandidate(
    registry: ProviderRegistry,
    opts: {
      state: string;
      model: ModelRegistration;
      askEffort: boolean;
      criteriaProfile: CriteriaProfile;
      startedAt: number;
      sessionId?: string;
      cache: RoutingDecisionCache;
      cacheKey: string;
      signal: AbortSignal;
      upstreamEventContext?: UpstreamEventContext;
    }
  ): Promise<{ result: JudgeDecisionResult } | { result: null; error: string }> {
    const { state, model, askEffort, criteriaProfile, startedAt, sessionId, cache, cacheKey, signal, upstreamEventContext } = opts;
    const abandoned = () => signal.aborted;
    return runSystemoneDecision(
      registry,
      this.buildRequest(state, model.id, askEffort, criteriaProfile),
      model,
      { signal, upstreamEventContext, seed: randomUUID() }
    )
      .then((decision) => {
        const answer = (decision.response as any)?.answers?.tier;
        const tier = this.toTier(answer);
        if (!tier) {
          return { result: null, error: 'unparseable decision payload' };
        }
        // Partial success (ADR-0012 §1): the effort answer parses
        // tolerantly — a garbled/missing one never sinks a good tier.
        const effortAnswer = askEffort
          ? this.toEffort((decision.response as any)?.answers?.effort)
          : undefined;
        // A garbled or out-of-range confidence would flow verbatim into
        // RoutingDecision (where JSON.stringify(NaN) silently becomes null
        // on any serialized sink). The converted path is clamped by
        // convert.ts; this clamp mirrors it for hand-written payloads.
        const raw = answer?.confidence;
        const confidence = typeof raw === 'number' && Number.isFinite(raw)
          ? Math.min(1, Math.max(0, raw))
          : 0.9;
        // Calibration honesty (ADR-0001 §4): a vendor-calibrated native answer
        // is `judge.system_one`; a chat-model conversion stays `..._uncalibrated`.
        const reason =
          decision.upstreamKind === 'native'
            ? `System One model ${model.id} classified this as ${tier}`
            : `System One model ${model.id} classified this as ${tier} (self-reported, not yet calibrated)`;
        const reasonCode = decision.upstreamKind === 'native' ? 'judge.system_one' : 'judge.system_one_uncalibrated';
        // Opt-in dataset sink (judge.collectEnabled, gated inside
        // decision-capture): the decided pair is the raw material for distilling
        // a dedicated judge model. Recorded ONLY on the race-winner path — an
        // abandoned late result must not pollute the dataset with an answer
        // nobody consumed.
        this.recordDecisionUsage(model, decision.response.usage, decision.credentialKeyHashPrefix);
        if (!abandoned()) {
          captureDecision({
            model: model.id,
            provider: model.provider,
            upstreamKind: decision.upstreamKind,
            state,
            tier,
            confidence,
            criteriaProfile,
            latencyMs: Date.now() - startedAt,
          });
        }
        const result = {
          targetTier: tier,
          confidence,
          reason,
          reasonCode,
          // The variant rides the params only when it is NOT the default, so
          // the balanced path's decision shape stays byte-identical to the
          // pre-ADR one (an absent `criteriaProfile` reads as `balanced`).
          reasonParams: {
            model: model.id,
            tier,
            ...(effortAnswer ? { effort: effortAnswer.effort } : {}),
            ...(criteriaProfile === 'balanced' ? {} : { criteriaProfile }),
          },
          provider: model.provider,
          model: model.id,
          criteriaProfile,
          effort: effortAnswer?.effort,
          effortConfidence: effortAnswer?.confidence,
          rawResponse: decision.response,
        } satisfies JudgeDecisionResult;
        if (!abandoned()) {
          // Only an answer the caller can still use is worth replaying: a late
          // result from an abandoned attempt must not become a cached decision.
          cache.set(cacheKey, {
            targetTier: result.targetTier,
            confidence: result.confidence,
            reason: result.reason,
            reasonCode: result.reasonCode,
            reasonParams: result.reasonParams,
            effort: result.effort,
            effortConfidence: result.effortConfidence,
          });
        }
        return { result };
      })
      .catch((err: unknown) => {
        const error = err instanceof Error ? err.message : String(err);
        // Failure-ledger emission (judge role): the wire call itself failed.
        // A rejection landing after the deadline already fired the race is
        // skipped — the timeout branch owns that observation; recording both
        // would double-count one abandoned call.
        if (!abandoned()) {
          const diagnosis = ErrorClassifier.classify(err, model.id, model.provider);
          recordFailureEvent({
            model: model.id,
            provider: model.provider,
            keyHashPrefix: diagnosis.usedKeyHashPrefix,
            errorClass: diagnosis.category,
            status: diagnosis.statusCode,
            message: error,
            role: 'judge',
            sessionId,
          });
        }
        return { result: null, error };
      });
  }

  /**
   * The judge dial spent real upstream tokens, and the decision wire is the one
   * accounting plane the gateway owns: `registry.execute` records nothing for
   * these calls (the orchestrator's candidate pool is what feeds the sliding
   * window), so an unrecorded judge silently burns a credential's budget while
   * its owner watches an untouched window. CREDENTIAL plane only, never the
   * client api-key subject — a routing decision is gateway overhead, and
   * charging it to the caller would let gateway machinery trip that caller's own
   * limit. `recordUsage` is a no-op for a subject with no rule, so an install
   * that declared no credential budget behaves exactly as before.
   *
   * The prefix is the credential the admission gate actually admitted for the
   * dial (`decision.credentialKeyHashPrefix`), never a chain-head guess: a
   * multi-credential chain spreads its selection. An answer abandoned at the
   * deadline is still recorded — the tokens left the building either way.
   */
  private static recordDecisionUsage(
    model: ModelRegistration,
    usage: SystemoneResponse['usage'],
    keyHashPrefix: string | undefined
  ): void {
    const inputTokens = usage?.input_tokens ?? 0;
    const outputTokens = usage?.output_tokens ?? 0;
    if (!inputTokens && !outputTokens) return;
    if (!keyHashPrefix) return;
    getRateLimiter().recordUsage(credentialSubject(model.provider, keyHashPrefix), {
      tokens: inputTokens + outputTokens,
      costUsd: (usage?.vendorCostUsd as number | undefined) ??
        computeRequestCost({ inputTokens, outputTokens } as Usage, model.pricing),
    });
  }
}