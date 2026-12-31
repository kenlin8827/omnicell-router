import {
  BreakerReasonCode,
  BreakerRecord,
  BreakerRulesConfig,
  BreakerScopeOverride,
  CircuitBreakerConfig,
  CircuitBreakerSnapshot,
  CircuitBreakerState,
  ErrorCategory,
  ErrorDiagnosis,
  OnCanaryFailureMode,
  ResolvedBreakerRules,
  RetryConfig,
} from './types.js';
import { ReasonParams, TierLevel } from '../types/router.js';
import { DEFAULT_CREDENTIAL_AFFINITY_CACHE_TTL_MS } from '../pipeline/credential-selection.js';
import { DEFAULT_PROBE_INTERVAL_MS } from '../utils/probe-interval.js';

export const DEFAULT_CIRCUIT_BREAKER_CONFIG: Required<Omit<CircuitBreakerConfig, 'rules' | 'shadow' | 'persistence'>> = {
  enabled: true,
  failureThreshold: 3,
  slidingWindowSize: 20,
  failureRateThreshold: 0.5,
  initialCooldownMs: 30 * 1000, // 30s
  maxCooldownMs: 5 * 3600 * 1000, // 5 hours (handles multi-hour major outages)
  cooldownMultiplier: 2.0, // 30s -> 60s -> 120s -> 240s ...
  quotaCooldownMs: 12 * 3600 * 1000, // 12 hours for quota/balance exhaustion
  halfOpenMaxProbes: 1, // Only allow 1 canary request through
  activeProbing: {
    enabled: false,
    intervalMs: DEFAULT_PROBE_INTERVAL_MS,
  },
  // Carried like activeProbing (the breaker itself never probes): the
  // affinity window is read by the selection layer from RouterConfig.
  credentialAffinity: {
    cacheTtlMs: DEFAULT_CREDENTIAL_AFFINITY_CACHE_TTL_MS,
  },
};

/**
 * Longest stated wait the in-place retry path may sleep out
 * (`retry.inplace.maxRateLimitWaitMs` default), whoever stated it.
 * The breaker's hard/counted
 * boundary borrows it (trip.rateLimit.hardTripAboveMs default); the classifier
 * reads the same constant so the two sides can never drift apart.
 *
 * 30 s, not a sub-second courtesy: a vendor that NAMES its wait has told us the
 * request will succeed after it, and sleeping it out on the same credential and
 * the same model keeps the prompt prefix warm. Failing over instead pays a cold
 * prefill on another account for a wait we already knew the length of, and a
 * 2 s ceiling made every ordinary queue (30 s is a common admission-queue
 * interval) a user-visible error. The wait is bounded on purpose — past this
 * budget the answer goes back to the client as 429 + `Retry-After` so ITS retry
 * loop owns the delay, rather than pinning a gateway socket indefinitely
 * (ADR-0023).
 *
 * This is the OUTBOUND budget only. The inbound grace wait
 * (`DEFAULT_INBOUND_GRACE_MS` / `MAX_INBOUND_GRACE_MS`) stays sub-second: it
 * absorbs a burst on our own admission gate, where the client is already
 * holding a socket and the window reopen is ours to predict.
 */
export const DEFAULT_MAX_RATE_LIMIT_WAIT_MS = 30_000;

/** Floor of any Retry-After-derived rate-limit cooldown (a "retry now" header still costs 1s). */
export const RATE_LIMIT_MIN_COOLDOWN_MS = 1000;

/** Cap of the no-Retry-After rate-limit counted floor: min(this, initialCooldownMs). */
export const RATE_LIMIT_NO_RETRY_AFTER_CAP_MS = 60 * 1000;

/**
 * Escalation defaults for a plain (model_credential-scoped) 429
 * (`circuitBreaker.rules.trip.rateLimit.escalate`). A 429 names ONE model's
 * admission window, so the default trip stays on that model × credential tuple;
 * when the SAME credential answers plain 429s on this many DISTINCT models
 * inside the window, the throttle stops reading as one model's queue and starts
 * reading as the credential's own ceiling — the trip then widens to every model
 * that credential can serve, for a short cooldown that heals itself. Counting
 * distinct MODELS (not raw 429s) is what keeps one busy model from tripping the
 * whole credential.
 */
export const RATE_LIMIT_ESCALATION_DISTINCT_MODELS = 3;
export const RATE_LIMIT_ESCALATION_WINDOW_MS = 120_000;
export const RATE_LIMIT_ESCALATION_COOLDOWN_MS = 60_000;

/**
 * Startup resolution of the `circuitBreaker.rules` tree into one effective,
 * fully-populated `ResolvedBreakerRules` (spec invariant 5). Unset per-rule
 * params fall back to the global knob; enabled toggles default to today's
 * behavior (everything on, clientErrors off), so a legacy config without
 * `rules` resolves to exactly what the hardcoded pipeline did before.
 *
 * `retry` is consulted ONLY for `hardTripAboveMs`'s default (today's 429
 * boundary is borrowed from retry.inplace.maxRateLimitWaitMs) — the breaker
 * side never rewrites the retry-side in-place-retry decision.
 *
 * Clamps enforced here (and mirrored by the config sanitizer for saved YAML):
 *   maxProbes >= 1 (0 would starve the prober budget and pin HALF_OPEN),
 *   successThreshold <= maxProbes (an unsatisfiable threshold pins HALF_OPEN),
 *   minCalls <= windowSize (otherwise the rate rule can never evaluate).
 */
function mergeRuleOverride(base: unknown, override: unknown): unknown {
  if (base === null || typeof base !== 'object' || Array.isArray(base)) return override;
  if (override === null || typeof override !== 'object' || Array.isArray(override)) return base;
  const baseRec = base as Record<string, unknown>;
  const overrideRec = override as Record<string, unknown>;
  const out: Record<string, unknown> = { ...baseRec };
  for (const [key, value] of Object.entries(overrideRec)) {
    if (key === 'byProvider' || value === undefined) continue;
    const baseValue = baseRec[key];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      out[key] =
        baseValue !== null && typeof baseValue === 'object' && !Array.isArray(baseValue)
          ? mergeRuleOverride(baseValue, value)
          : value;
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Effective ruleset for `providerId` (or the global ruleset when omitted/its
 * override is absent). Provider entries are sparse: absent fields inherit the
 * global rules/knobs dynamically, then the same clamps apply.
 */
export function resolveBreakerRules(
  circuit?: CircuitBreakerConfig,
  retry?: RetryConfig,
  providerId?: string
): ResolvedBreakerRules {
  const d = DEFAULT_CIRCUIT_BREAKER_CONFIG;
  // Boundary values keep today's hardcoded numbers where no knob existed.
  const ms = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
  const int = (v: unknown, fallback: number): number => Math.floor(ms(v, fallback));
  const ratio = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : fallback;
  const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);
  // Read-only input aliases: normalize historical `'pair'` to `'model_credential'`
  // and `'credential'` to `'provider_credential'`.
  const scope = (v: unknown): BreakerScopeOverride => {
    if (v === 'pair') return 'model_credential';
    if (v === 'credential') return 'provider_credential';
    return v === 'auto' || v === 'model_credential' || v === 'provider_credential' || v === 'model' || v === 'provider'
      ? v
      : 'auto';
  };
  const mode = (v: unknown): OnCanaryFailureMode =>
    v === 'initial' || v === 'close' || v === 'backoff' ? (v as OnCanaryFailureMode) : 'backoff';

  const initial = ms(circuit?.initialCooldownMs, d.initialCooldownMs);
  const maxCooldown = ms(circuit?.maxCooldownMs, d.maxCooldownMs);
  const quota = ms(circuit?.quotaCooldownMs, d.quotaCooldownMs);
  const globalMultiplier = ms(circuit?.cooldownMultiplier, d.cooldownMultiplier);
  const globalWindow = Math.max(1, int(circuit?.slidingWindowSize, d.slidingWindowSize));

  const providerOverride = providerId ? circuit?.rules?.byProvider?.[providerId] : undefined;
  const rules = (
    providerOverride ? mergeRuleOverride(circuit?.rules, providerOverride) : circuit?.rules
  ) as BreakerRulesConfig | undefined;
  const counting = rules?.counting;
  const trip = rules?.trip;
  const halfOpen = rules?.recovery?.halfOpen;

  const maxProbes = Math.max(1, int(halfOpen?.maxProbes, int(circuit?.halfOpenMaxProbes, d.halfOpenMaxProbes)));
  const successThreshold = Math.min(Math.max(1, int(halfOpen?.successThreshold, 1)), maxProbes);
  const windowSize = Math.max(1, int(trip?.failureRate?.windowSize, globalWindow));
  const minCalls = Math.min(Math.max(0, int(trip?.failureRate?.minCalls, windowSize)), windowSize);

  return {
    shadow: bool(circuit?.shadow, false),
    counting: {
      serverErrors: {
        enabled: bool(counting?.serverErrors?.enabled, true),
        minCooldownMs: ms(counting?.serverErrors?.minCooldownMs, initial),
      },
      unknownErrors: {
        enabled: bool(counting?.unknownErrors?.enabled, true),
        minCooldownMs: ms(counting?.unknownErrors?.minCooldownMs, initial),
      },
      // No toggle (the classifier counts every 429); floor default = the
      // capped no-Retry-After wait for the case the header is absent.
      rateLimitErrors: {
        minCooldownMs: ms(
          counting?.rateLimitErrors?.minCooldownMs,
          Math.min(RATE_LIMIT_NO_RETRY_AFTER_CAP_MS, initial)
        ),
      },
      clientErrors: { enabled: bool(counting?.clientErrors?.enabled, false) },
    },
    trip: {
      quota: {
        enabled: bool(trip?.quota?.enabled, true),
        cooldownMs: ms(trip?.quota?.cooldownMs, quota),
        scope: scope(trip?.quota?.scope),
      },
      auth: {
        enabled: bool(trip?.auth?.enabled, true),
        cooldownMs: ms(trip?.auth?.cooldownMs, quota),
        markSuspect: bool(trip?.auth?.markSuspect, true),
        scope: scope(trip?.auth?.scope),
      },
      rateLimit: {
        enabled: bool(trip?.rateLimit?.enabled, true),
        hardTripAboveMs: ms(trip?.rateLimit?.hardTripAboveMs, retry?.inplace?.maxRateLimitWaitMs ?? DEFAULT_MAX_RATE_LIMIT_WAIT_MS),
        minCooldownMs: ms(trip?.rateLimit?.minCooldownMs, RATE_LIMIT_MIN_COOLDOWN_MS),
        scope: scope(trip?.rateLimit?.scope),
        escalate: {
          enabled: bool(trip?.rateLimit?.escalate?.enabled, true),
          distinctModels: Math.max(1, int(trip?.rateLimit?.escalate?.distinctModels, RATE_LIMIT_ESCALATION_DISTINCT_MODELS)),
          windowMs: Math.max(1, int(trip?.rateLimit?.escalate?.windowMs, RATE_LIMIT_ESCALATION_WINDOW_MS)),
          // Same [1s, maxCooldownMs] clamp every other hard trip carries.
          cooldownMs: Math.min(
            maxCooldown,
            Math.max(RATE_LIMIT_MIN_COOLDOWN_MS, ms(trip?.rateLimit?.escalate?.cooldownMs, RATE_LIMIT_ESCALATION_COOLDOWN_MS))
          ),
        },
      },
      consecutiveFailures: {
        enabled: bool(trip?.consecutiveFailures?.enabled, true),
        threshold: Math.max(1, int(trip?.consecutiveFailures?.threshold, ms(circuit?.failureThreshold, d.failureThreshold))),
        initialCooldownMs: ms(trip?.consecutiveFailures?.initialCooldownMs, initial),
        cooldownMultiplier: ms(trip?.consecutiveFailures?.cooldownMultiplier, globalMultiplier),
        maxCooldownMs: ms(trip?.consecutiveFailures?.maxCooldownMs, maxCooldown),
        scope: scope(trip?.consecutiveFailures?.scope),
      },
      failureRate: {
        enabled: bool(trip?.failureRate?.enabled, true),
        windowSize,
        failureRate: ratio(trip?.failureRate?.failureRate, circuit?.failureRateThreshold ?? d.failureRateThreshold),
        minCalls,
        cooldownMs: ms(trip?.failureRate?.cooldownMs, initial),
        scope: scope(trip?.failureRate?.scope),
      },
    },
    recovery: {
      onCanaryFailure: mode(rules?.recovery?.onCanaryFailure),
      cooldownMultiplier: ms(rules?.recovery?.cooldownMultiplier, globalMultiplier),
      halfOpen: { maxProbes, successThreshold, maxWaitMs: ms(halfOpen?.maxWaitMs, 0) },
    },
  };
}

/**
 * Resolve the raw `CircuitBreakerConfig` into the breaker's flat, fully-defaulted
 * config snapshot (constructor + `applyConfig` share this one shape).
 */
function resolveBreakerConfig(
  config?: CircuitBreakerConfig
): Required<Omit<CircuitBreakerConfig, 'rules' | 'shadow' | 'persistence'>> {
  return {
    enabled: config?.enabled ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.enabled,
    failureThreshold: config?.failureThreshold ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.failureThreshold,
    slidingWindowSize: config?.slidingWindowSize ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.slidingWindowSize,
    failureRateThreshold: config?.failureRateThreshold ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.failureRateThreshold,
    initialCooldownMs: config?.initialCooldownMs ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.initialCooldownMs,
    maxCooldownMs: config?.maxCooldownMs ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.maxCooldownMs,
    cooldownMultiplier: config?.cooldownMultiplier ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.cooldownMultiplier,
    quotaCooldownMs: config?.quotaCooldownMs ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.quotaCooldownMs,
    halfOpenMaxProbes: config?.halfOpenMaxProbes ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.halfOpenMaxProbes,
    activeProbing: {
      enabled: config?.activeProbing?.enabled ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.activeProbing.enabled,
      intervalMs: config?.activeProbing?.intervalMs ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.activeProbing.intervalMs,
    },
    credentialAffinity: {
      cacheTtlMs:
        config?.credentialAffinity?.cacheTtlMs ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.credentialAffinity.cacheTtlMs,
    },
  };
}

export class CircuitBreaker {
  public readonly modelId: string;
  public readonly provider: string;
  public readonly tier?: TierLevel;

  private config: Required<Omit<CircuitBreakerConfig, 'rules' | 'shadow' | 'persistence'>>;
  // Effective ruleset (resolved at construction; `applyConfig` swaps it — the
  // manager's hot-apply hands every breaker its own freshly-resolved object so
  // breaker and gate can never disagree, spec invariant 5/6).
  private rules: ResolvedBreakerRules;
  private state: CircuitBreakerState = 'CLOSED';
  private consecutiveFailures = 0;
  private totalRequests = 0;
  private totalSuccesses = 0;
  private totalFailures = 0;
  private lastFailureTime = 0;
  private lastSuccessTime = 0;
  private trippedAt = 0;
  private cooldownUntil = 0;
  private currentCooldownMs = 0;
  private halfOpenProbes = 0;
  // HALF_OPEN trial batch (spec rule #10): successes counted and the episode
  // start for the maxWaitMs clock.
  private halfOpenSuccesses = 0;
  private halfOpenEnteredAt = 0;
  private reason?: string;
  private reasonCode?: BreakerReasonCode;
  private reasonParams?: ReasonParams;
  private category?: ErrorCategory;

  // Sliding window ring buffer (true = success, false = failure)
  private outcomeWindow: boolean[] = [];

  // Injectable clock provider for high-speed time-travel unit testing
  private nowFn: () => number;

  constructor(
    modelId: string,
    provider: string,
    tier?: TierLevel,
    config?: CircuitBreakerConfig,
    nowFn: () => number = Date.now,
    rules?: ResolvedBreakerRules
  ) {
    this.modelId = modelId;
    this.provider = provider;
    this.tier = tier;
    this.nowFn = nowFn;
    // Direct constructions (tests, harnesses) that skip the manager get the
    // defaults, which resolve to exactly today's hardcoded behavior.
    this.rules = rules ?? resolveBreakerRules(config);
    this.config = resolveBreakerConfig(config);
    this.currentCooldownMs = this.rules.trip.consecutiveFailures.initialCooldownMs;
  }

  /**
   * Hot-apply a new config + resolved ruleset (spec invariant 6, hot-apply).
   * The swap touches NO state machine fields: the new rules govern from the
   * next decision point — OPEN cooldown timers keep running at their original
   * length, ladder positions, consecutive counts and HALF_OPEN trials are
   * preserved. A smaller `windowSize` immediately trims the ring to its last
   * N outcomes so stale samples cannot keep the rate rule alive. `rules` must
   * be the manager's freshly-resolved object so breaker and gate share one
   * ruleset reference.
   */
  public applyConfig(
    config: CircuitBreakerConfig | undefined,
    rules: ResolvedBreakerRules
  ): void {
    this.config = resolveBreakerConfig(config);
    this.rules = rules;
    this.outcomeWindow = this.outcomeWindow.slice(-rules.trip.failureRate.windowSize);
  }

  public getState(): CircuitBreakerState {
    return this.effectiveView(this.nowFn()).state;
  }

  /**
   * Check if requests are allowed to proceed through this model.
   * - CLOSED: Always allowed.
   * - OPEN: Blocked until cooldown expires. Once expired, transitions to HALF_OPEN.
   * - HALF_OPEN: Allows limited canary probe requests (up to recovery.halfOpen.maxProbes concurrently).
   * Shadow mode never denies an AUTOMATIC trip (accounting keeps running fully);
   * MANUAL trips are operator intent and always enforce.
   */
  public canExecute(): { allowed: boolean; reason?: string; transitioned?: boolean } {
    if (!this.config.enabled) {
      return { allowed: true, transitioned: false };
    }

    const transitioned = this.checkCooldownTransition();

    if (this.state === 'CLOSED') {
      return { allowed: true, transitioned };
    }

    if (this.state === 'HALF_OPEN') {
      const maxProbes = this.rules.recovery.halfOpen.maxProbes;
      if (this.halfOpenProbes < maxProbes) {
        this.halfOpenProbes++;
        return { ...this.verdict({ allowed: true }), transitioned };
      }
      return {
        ...this.verdict({
          allowed: false,
          reason: `Model '${this.modelId}' is in HALF_OPEN trial probe state; probe quota (${maxProbes}) reached.`,
        }),
        transitioned,
      };
    }

    // OPEN state: calculate remaining cooldown
    const now = this.nowFn();
    const remainingMs = Math.max(0, this.cooldownUntil - now);
    const remainingSec = Math.ceil(remainingMs / 1000);
    const remainingHours = (remainingMs / (3600 * 1000)).toFixed(1);

    return {
      ...this.verdict({
        allowed: false,
        reason: `Model '${this.modelId}' is OPEN (Tripped). Reason: ${this.reason || 'Service degradation'}. Cooldown remaining: ${remainingMs > 3600000 ? remainingHours + 'h' : remainingSec + 's'}.`,
      }),
      transitioned,
    };
  }

  /**
   * NON-CONSUMING availability check for selection/filtering ("dry checks"):
   * pool building, the eviction landing guard, leader picks, console
   * introspection. (Session-pin EVICTING itself reads the capability
   * `modelHealthView` — a busy canary must never move a pin.)
   * Identical state evaluation to canExecute() but NEVER takes a HALF_OPEN
   * probe slot — only the execution gate (canExecute, called immediately
   * before the upstream call) may consume the canary quota, otherwise
   * lookups starve a recovering model into a permanent HALF_OPEN.
   */
  public peekExecute(): { allowed: boolean; reason?: string } {
    if (!this.config.enabled) {
      return { allowed: true };
    }

    const view = this.effectiveView(this.nowFn());
    if (view.state === 'CLOSED') {
      return this.verdict({ allowed: true }, view.category);
    }

    if (view.state === 'HALF_OPEN') {
      const maxProbes = this.rules.recovery.halfOpen.maxProbes;
      if (view.halfOpenProbes < maxProbes) {
        return this.verdict({ allowed: true }, view.category);
      }
      return this.verdict({
        allowed: false,
        reason: `Model '${this.modelId}' is in HALF_OPEN trial probe state; probe quota (${maxProbes}) reached.`,
      }, view.category);
    }

    const remainingMs = view.remainingCooldownMs;
    const remainingSec = Math.ceil(remainingMs / 1000);
    const remainingHours = (remainingMs / (3600 * 1000)).toFixed(1);

    return this.verdict({
      allowed: false,
      reason: `Model '${this.modelId}' is OPEN (Tripped). Reason: ${view.reason || 'Service degradation'}. Cooldown remaining: ${remainingMs > 3600000 ? remainingHours + 'h' : remainingSec + 's'}.`,
    }, view.category);
  }

  /**
   * Shadow mode (circuitBreaker.shadow): the state machine ran its full
   * accounting above (slots consumed, ladders advanced, windows filled) — only
   * the verdict flips. MANUAL trips are operator intent, never shadowed
   * (DISABLED/SUSPECT gating lives in the manager and is likewise exempt).
   */
  private verdict(
    check: { allowed: boolean; reason?: string },
    category: ErrorCategory | undefined = this.category
  ): { allowed: boolean; reason?: string } {
    if (this.rules.shadow && category !== 'MANUAL') {
      return { allowed: true };
    }
    return check;
  }

  /**
   * Record a successful response.
   * In HALF_OPEN a success counts toward the trial batch; the circuit closes
   * only once recovery.halfOpen.successThreshold successes are in (default 1 =
   * today's canary-closes-on-first-success).
   */
  public recordSuccess(): void {
    // Only an elapsed OPEN cooldown materializes here: a success landing in
    // HALF_OPEN is the trial's answer and must be credited before any due
    // max-wait transition, or a slow probe that succeeded just past maxWaitMs
    // would re-OPEN the breaker instead of closing it.
    if (this.state === 'OPEN') this.checkCooldownTransition();
    const now = this.nowFn();
    this.totalRequests++;
    this.totalSuccesses++;
    this.lastSuccessTime = now;
    this.recordOutcome(true);

    if (this.state === 'HALF_OPEN') {
      this.halfOpenSuccesses++;
      if (this.halfOpenSuccesses >= this.rules.recovery.halfOpen.successThreshold) {
        this.closeAfterRecovery();
      } else {
        // Below the threshold the trial completed: release its CONCURRENT slot
        // so the batch can continue dispatching up to maxProbes in flight.
        // (With the default successThreshold=1 this branch is unreachable —
        // the first success closes, exactly today's canary semantics.)
        this.halfOpenProbes = Math.max(0, this.halfOpenProbes - 1);
      }
    } else if (this.state === 'CLOSED') {
      this.consecutiveFailures = 0;
    }
  }

  /** Full-recovery close: ladder + window reset empty, as today. */
  private closeAfterRecovery(): void {
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.halfOpenProbes = 0;
    this.halfOpenSuccesses = 0;
    this.halfOpenEnteredAt = 0;
    this.currentCooldownMs = this.rules.trip.consecutiveFailures.initialCooldownMs;
    this.reason = undefined;
    this.reasonCode = undefined;
    this.reasonParams = undefined;
    this.category = undefined;
    this.cooldownUntil = 0;
    this.trippedAt = 0;
    // Reset the sliding window EMPTY (same as manual reset): stale failures
    // from the outage would otherwise let one transient blip push the rate
    // back over the threshold right after recovery ("fixed, then instantly
    // broken again"). The canary's own success needs no slot — it is proven.
    this.outcomeWindow = [];
  }

  /**
   * Release a consumed HALF_OPEN probe slot for a NON-PENALTY outcome: the
   * probe request COMPLETED but is not evidence about upstream health
   * (disabled counting class / CLIENT_ERROR). Without the release the quota
   * stays exhausted and the breaker sticks in HALF_OPEN forever.
   */
  public releaseProbeSlot(): void {
    if (this.state === 'HALF_OPEN' && this.halfOpenProbes > 0) {
      this.halfOpenProbes--;
    }
  }

  /**
   * Record a failed response and decide whether to trip the breaker.
   * Rule gating (counting/toggles/hard durations) lives in the manager gate —
   * what reaches this method is an effective diagnosis plus, for hard trips,
   * a resolved duration via recordHardTrip(); the diagnosis NEVER steers a
   * hard-trip length through minCooldownMs.
   */
  public recordFailure(diagnosis: ErrorDiagnosis): void {
    if (!this.config.enabled) return;

    // Client errors (400, context length exceeded, content filter) are NOT upstream failures
    if (!diagnosis.shouldTripBreaker) {
      this.releaseProbeSlot();
      return;
    }

    // Already-OPEN breakers absorb no new evidence: traffic arriving during a
    // cooldown must not feed the consecutive/window ladders — it would both
    // re-trip instantly after a recovery close and grow the escalator during
    // a quiet outage. The OPEN state itself is the evidence.
    // Refresh the state machine first: a cooldown that already ELAPSED is not
    // "already OPEN" (no gate call may have happened since, e.g. right after a
    // persisted-state restore), and absorbing there would swallow the evidence
    // that should extend it.
    this.checkCooldownTransition();
    if (this.state === 'OPEN') return;

    this.countFailure();

    // 1. Hard Trip (direct-construction path; the production manager gate
    //    calls recordHardTrip with the rule-resolved duration instead).
    if (diagnosis.hardTrip) {
      this.trip(
        diagnosis.reason,
        diagnosis.category,
        this.hardTripCooldownMs(diagnosis),
        diagnosis.reasonCode,
        diagnosis.reasonParams
      );
      return;
    }

    // 2. Failure during HALF_OPEN canary trial: resolve through recovery.onCanaryFailure.
    if (this.state === 'HALF_OPEN') {
      this.resolveHalfOpenFailure(diagnosis);
      return;
    }

    // 3. Consecutive failure threshold check (trip.consecutiveFailures)
    const cf = this.rules.trip.consecutiveFailures;
    if (cf.enabled && this.consecutiveFailures >= cf.threshold) {
      const multiplierFactor = Math.max(0, this.consecutiveFailures - cf.threshold);
      const computedCooldown = Math.min(
        cf.initialCooldownMs * Math.pow(cf.cooldownMultiplier, multiplierFactor),
        cf.maxCooldownMs
      );
      this.currentCooldownMs = Math.max(diagnosis.minCooldownMs || 0, computedCooldown);
      this.trip(
        `Consecutive failure threshold reached (${this.consecutiveFailures}/${cf.threshold}): ${diagnosis.reason}`,
        diagnosis.category,
        this.currentCooldownMs,
        'breaker.consecutive',
        CircuitBreaker.wrappedParams(diagnosis, {
          count: this.consecutiveFailures,
          threshold: cf.threshold,
        })
      );
      return;
    }

    // 4. Sliding window failure rate check (trip.failureRate). The rate is
    //    evaluated only once minCalls recorded outcomes fill the shared window
    //    (default = windowSize, i.e. today's full-window-only behavior).
    const fr = this.rules.trip.failureRate;
    if (fr.enabled && this.outcomeWindow.length >= fr.minCalls) {
      const failedCount = this.outcomeWindow.filter(v => !v).length;
      const failureRate = failedCount / this.outcomeWindow.length;
      if (failureRate >= fr.failureRate) {
        this.currentCooldownMs = Math.max(diagnosis.minCooldownMs || 0, fr.cooldownMs);
        this.trip(
          `Sliding window failure rate exceeded (${(failureRate * 100).toFixed(0)}% >= ${(fr.failureRate * 100).toFixed(0)}%): ${diagnosis.reason}`,
          diagnosis.category,
          this.currentCooldownMs,
          'breaker.rate_window',
          CircuitBreaker.wrappedParams(diagnosis, {
            rate: Math.round(failureRate * 100),
            threshold: Math.round(fr.failureRate * 100),
          })
        );
      }
    }
  }

  /**
   * Count a failure as upstream evidence and hard-trip immediately for the
   * RULE-RESOLVED duration (trip.quota/auth.cooldownMs or the clamped
   * Retry-After) — resolved by the manager gate, never by the diagnosis.
   */
  public recordHardTrip(diagnosis: ErrorDiagnosis, cooldownMs: number): void {
    if (!this.config.enabled) return;
    if (!diagnosis.shouldTripBreaker) {
      this.releaseProbeSlot();
      return;
    }
    // Same OPEN absorption as recordFailure: a hard trip arriving mid-cooldown
    // must not shorten an escalated cooldown with a shorter rule duration
    // (e.g. a 60s Retry-After landing during a 10-minute escalated OPEN).
    // Same refresh too — an elapsed cooldown is not "already OPEN".
    this.checkCooldownTransition();
    if (this.state === 'OPEN') return;
    this.countFailure();
    this.trip(diagnosis.reason, diagnosis.category, cooldownMs, diagnosis.reasonCode, diagnosis.reasonParams);
  }

  private countFailure(): void {
    const now = this.nowFn();
    this.totalRequests++;
    this.totalFailures++;
    this.consecutiveFailures++;
    this.lastFailureTime = now;
    this.recordOutcome(false);
  }

  /**
   * Hard-trip length for the direct-caller branch above, from the resolved
   * rules by category. The global maxCooldownMs stays the Retry-After clamp
   * ceiling (spec: it caps any derived cooldown, not a per-rule knob); the
   * quota rule's resolved duration is the generic fallback for hard
   * diagnoses without a dedicated rule (the classifier never emits those).
   */
  private hardTripCooldownMs(diagnosis: ErrorDiagnosis): number {
    const t = this.rules.trip;
    switch (diagnosis.category) {
      case 'QUOTA_EXHAUSTED':
        return t.quota.cooldownMs;
      case 'AUTHENTICATION_ERROR':
        return t.auth.cooldownMs;
      case 'RATE_LIMITED': {
        const raMs = diagnosis.retryAfterSeconds !== undefined ? diagnosis.retryAfterSeconds * 1000 : 0;
        return Math.max(t.rateLimit.minCooldownMs, Math.min(raMs, this.config.maxCooldownMs));
      }
      default:
        return t.quota.cooldownMs;
    }
  }

  /**
   * Resolve a HALF_OPEN trial that did not reach successThreshold: a probe
   * failure or the maxWaitMs wait cap expiring. Both go through
   * recovery.onCanaryFailure.
   */
  private resolveHalfOpenFailure(diagnosis?: ErrorDiagnosis): void {
    const rec = this.rules.recovery;
    let mode = rec.onCanaryFailure;
    // Never defeat an operator takedown: MANUAL breakers ignore 'close'.
    if (mode === 'close' && this.category === 'MANUAL') {
      mode = 'backoff';
    }
    if (mode === 'close') {
      // Optimistic close — keep consecutiveFailures and currentCooldownMs so
      // the very next counted failure re-trips with the escalated ladder.
      this.state = 'CLOSED';
      this.halfOpenProbes = 0;
      this.halfOpenSuccesses = 0;
      this.halfOpenEnteredAt = 0;
      this.cooldownUntil = 0;
      this.trippedAt = 0;
      this.reason = undefined;
      this.reasonCode = undefined;
      this.reasonParams = undefined;
      this.category = undefined;
      return;
    }
    const cf = this.rules.trip.consecutiveFailures;
    this.currentCooldownMs =
      mode === 'initial'
        ? cf.initialCooldownMs // re-OPEN at the initial ladder rung
        : Math.min(this.currentCooldownMs * rec.cooldownMultiplier, cf.maxCooldownMs);

    if (diagnosis) {
      this.trip(
        `Canary probe failed: ${diagnosis.reason}`,
        diagnosis.category,
        this.currentCooldownMs,
        'breaker.canary',
        CircuitBreaker.wrappedParams(diagnosis, {})
      );
      return;
    }
    const reason = `Half-open wait limit exceeded (${rec.halfOpen.maxWaitMs}ms in HALF_OPEN, ${this.halfOpenSuccesses}/${rec.halfOpen.successThreshold} successes)`;
    this.trip(reason, this.category, this.currentCooldownMs, 'breaker.canary', {
      cause_code: this.reasonCode ?? '',
      detail: reason,
    });
  }

  /**
   * Immediately trip the circuit breaker into OPEN state
   */
  public trip(
    reason: string,
    category: ErrorCategory = 'SERVICE_UNAVAILABLE',
    cooldownMs: number,
    reasonCode?: BreakerReasonCode,
    reasonParams?: ReasonParams
  ): void {
    const safeCooldownMs =
      typeof cooldownMs === 'number' && Number.isFinite(cooldownMs) && cooldownMs >= 0
        ? cooldownMs
        : this.rules.trip.consecutiveFailures.initialCooldownMs;
    const now = this.nowFn();
    this.state = 'OPEN';
    this.trippedAt = now;
    this.cooldownUntil = now + safeCooldownMs;
    this.currentCooldownMs = safeCooldownMs;
    this.reason = reason;
    this.reasonCode = reasonCode;
    this.reasonParams = reasonParams;
    this.category = category;
    this.halfOpenProbes = 0;
    this.halfOpenSuccesses = 0;
    this.halfOpenEnteredAt = 0;
  }

  /**
   * Params for a wrapped trigger (canary/consecutive/rate_window): the inner
   * cause rides along as `cause_code` with its params flattened into the same
   * map, and `detail` keeps the verbatim English for unresolvable codes.
   */
  private static wrappedParams(diagnosis: ErrorDiagnosis, extra: ReasonParams): ReasonParams {
    const params: ReasonParams = {
      ...diagnosis.reasonParams,
      cause_code: diagnosis.reasonCode ?? '',
      detail: diagnosis.reason,
      ...extra,
    };
    return params;
  }

  /**
   * Manually reset the breaker to CLOSED state (e.g. after admin recharged quota)
   */
  public reset(): void {
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.currentCooldownMs = this.rules.trip.consecutiveFailures.initialCooldownMs;
    this.cooldownUntil = 0;
    this.trippedAt = 0;
    this.reason = undefined;
    this.reasonCode = undefined;
    this.reasonParams = undefined;
    this.category = undefined;
    this.halfOpenProbes = 0;
    this.halfOpenSuccesses = 0;
    this.halfOpenEnteredAt = 0;
    this.outcomeWindow = [];
  }

  /**
   * Return real-time observability snapshot
   */
  public getSnapshot(): CircuitBreakerSnapshot {
    const now = this.nowFn();
    const view = this.effectiveView(now);
    return {
      modelId: this.modelId,
      provider: this.provider,
      tier: this.tier,
      state: view.state,
      reason: view.reason,
      reasonCode: view.reasonCode,
      reasonParams: view.reasonParams,
      category: view.category,
      consecutiveFailures: this.consecutiveFailures,
      totalRequests: this.totalRequests,
      totalSuccesses: this.totalSuccesses,
      totalFailures: this.totalFailures,
      lastFailureTime: this.lastFailureTime || undefined,
      lastSuccessTime: this.lastSuccessTime || undefined,
      trippedAt: view.trippedAt || undefined,
      cooldownUntil: view.cooldownUntil || undefined,
      remainingCooldownMs: view.remainingCooldownMs,
      currentCooldownMs: view.currentCooldownMs,
      halfOpenProbes: view.halfOpenProbes,
      halfOpenSuccesses: view.halfOpenSuccesses,
      halfOpenEnteredAt: view.halfOpenEnteredAt || undefined,
    };
  }

  /**
   * The full mutable state for disk. Unlike
   * `getSnapshot()` this never transitions the machine and never derives
   * display values; it copies the raw fields verbatim so a restart resumes the
   * exact same cooldown/backoff/window position.
   */
  public toRecord(): BreakerRecord {
    const rec: BreakerRecord = {
      modelId: this.modelId,
      provider: this.provider,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      totalRequests: this.totalRequests,
      totalSuccesses: this.totalSuccesses,
      totalFailures: this.totalFailures,
      lastFailureTime: this.lastFailureTime,
      lastSuccessTime: this.lastSuccessTime,
      trippedAt: this.trippedAt,
      cooldownUntil: this.cooldownUntil,
      currentCooldownMs: this.currentCooldownMs,
      halfOpenProbes: this.halfOpenProbes,
      halfOpenSuccesses: this.halfOpenSuccesses,
      halfOpenEnteredAt: this.halfOpenEnteredAt,
      outcomeWindow: [...this.outcomeWindow],
    };
    if (this.tier) rec.tier = this.tier;
    if (this.reason !== undefined) rec.reason = this.reason;
    if (this.reasonCode !== undefined) rec.reasonCode = this.reasonCode;
    if (this.reasonParams !== undefined) rec.reasonParams = this.reasonParams;
    if (this.category !== undefined) rec.category = this.category;
    return rec;
  }

  /**
   * Hydrate mutable state from a persisted record (identity stays the
   * registry's — provider/tier come from the current config, not the file).
   * A record with an expired cooldown restores as OPEN and flips to HALF_OPEN
   * on the first gate check, exactly like a long-lived process would have.
   */
  public applyRecord(rec: BreakerRecord): void {
    this.state = rec.state;
    this.consecutiveFailures = rec.consecutiveFailures;
    this.totalRequests = rec.totalRequests;
    this.totalSuccesses = rec.totalSuccesses;
    this.totalFailures = rec.totalFailures;
    this.lastFailureTime = rec.lastFailureTime;
    this.lastSuccessTime = rec.lastSuccessTime;
    this.trippedAt = rec.trippedAt;
    // Wall-clock guard: the liveness invariant is remaining <= ladder
    // position. A clock jump BACKWARD while the gateway was off would
    // otherwise stretch the cooldown (12h quota + 24h rewind = 36h block).
    // A forward jump shortens it — fail-open, no persistence made that
    // better; known trade-off.
    this.cooldownUntil = Math.min(rec.cooldownUntil, this.nowFn() + rec.currentCooldownMs);
    this.currentCooldownMs = rec.currentCooldownMs;
    // A snapshot can be flushed while a canary is in flight (debounce timer or
    // shutdown flush landing between probe dispatch and its result), which would
    // restore HALF_OPEN with an exhausted quota — and the only exits from
    // HALF_OPEN are recordSuccess/recordFailure, which the gate would never let
    // happen. Refresh the whole trial batch on restore (probes AND successes,
    // spec rule #10): worst case one extra canary round. The maxWaitMs clock
    // re-activates from now too — the downtime must not consume the wait budget.
    this.halfOpenProbes = rec.state === 'HALF_OPEN' ? 0 : rec.halfOpenProbes;
    this.halfOpenSuccesses = rec.state === 'HALF_OPEN' ? 0 : rec.halfOpenSuccesses;
    this.halfOpenEnteredAt = rec.state === 'HALF_OPEN' ? this.nowFn() : rec.halfOpenEnteredAt;
    // Config windowSize change: the persisted slice re-fits the ring (invariant 5 note).
    this.outcomeWindow = rec.outcomeWindow.slice(-this.rules.trip.failureRate.windowSize);
    this.reason = rec.reason;
    this.reasonCode = rec.reasonCode;
    this.reasonParams = rec.reasonParams;
    this.category = rec.category;
  }

  /**
   * Pure effective-state fold used by EVERY read path (`getState`,
   * `peekExecute`, `getSnapshot`, `viewState`). An expired OPEN cooldown reads
   * as HALF_OPEN and an expired HALF_OPEN maxWait resolves to its would-be
   * state, but NOTHING mutates until a consuming gate or write materializes it.
   */
  private effectiveView(now: number): {
    state: CircuitBreakerState;
    halfOpenProbes: number;
    halfOpenSuccesses: number;
    halfOpenEnteredAt: number;
    trippedAt: number;
    cooldownUntil: number;
    currentCooldownMs: number;
    remainingCooldownMs: number;
    reason?: string;
    reasonCode?: BreakerReasonCode;
    reasonParams?: ReasonParams;
    category?: ErrorCategory;
  } {
    let state = this.state;
    let halfOpenProbes = this.halfOpenProbes;
    let halfOpenSuccesses = this.halfOpenSuccesses;
    let halfOpenEnteredAt = this.halfOpenEnteredAt;
    let trippedAt = this.trippedAt;
    let cooldownUntil = this.cooldownUntil;
    let currentCooldownMs = this.currentCooldownMs;
    let reason = this.reason;
    let reasonCode = this.reasonCode;
    let reasonParams = this.reasonParams;
    let category = this.category;

    if (state === 'OPEN' && now >= cooldownUntil) {
      state = 'HALF_OPEN';
      halfOpenProbes = 0;
      halfOpenSuccesses = 0;
      halfOpenEnteredAt = now;
    }
    if (state === 'HALF_OPEN') {
      const rec = this.rules.recovery;
      const ho = rec.halfOpen;
      if (ho.maxWaitMs > 0 && now - halfOpenEnteredAt >= ho.maxWaitMs) {
        let mode = rec.onCanaryFailure;
        if (mode === 'close' && category === 'MANUAL') mode = 'backoff';
        if (mode === 'close') {
          state = 'CLOSED';
          halfOpenProbes = 0;
          halfOpenSuccesses = 0;
          halfOpenEnteredAt = 0;
          cooldownUntil = 0;
          trippedAt = 0;
          reason = undefined;
          reasonCode = undefined;
          reasonParams = undefined;
          category = undefined;
        } else {
          if (mode === 'initial') {
            currentCooldownMs = this.rules.trip.consecutiveFailures.initialCooldownMs;
          } else {
            const cf = this.rules.trip.consecutiveFailures;
            currentCooldownMs = Math.min(currentCooldownMs * rec.cooldownMultiplier, cf.maxCooldownMs);
          }
          const why = `Half-open wait limit exceeded (${ho.maxWaitMs}ms in HALF_OPEN, ${halfOpenSuccesses}/${ho.successThreshold} successes)`;
          state = 'OPEN';
          halfOpenProbes = 0;
          halfOpenSuccesses = 0;
          halfOpenEnteredAt = 0;
          trippedAt = now;
          cooldownUntil = now + currentCooldownMs;
          reason = why;
          reasonCode = 'breaker.canary';
          reasonParams = { cause_code: this.reasonCode ?? '', detail: why };
        }
      }
    }
    return {
      state,
      halfOpenProbes,
      halfOpenSuccesses,
      halfOpenEnteredAt,
      trippedAt,
      cooldownUntil,
      currentCooldownMs,
      remainingCooldownMs: state === 'OPEN' ? Math.max(0, cooldownUntil - now) : 0,
      reason,
      reasonCode,
      reasonParams,
      category,
    };
  }

  /** Materialize a due transition. Returns true when state/cooldown changed. */
  private checkCooldownTransition(): boolean {
    const now = this.nowFn();
    if (this.state === 'OPEN') {
      if (now >= this.cooldownUntil) {
        this.state = 'HALF_OPEN';
        this.halfOpenProbes = 0;
        this.halfOpenSuccesses = 0;
        this.halfOpenEnteredAt = now;
        return true;
      }
      return false;
    }
    if (this.state === 'HALF_OPEN') {
      const ho = this.rules.recovery.halfOpen;
      // maxWaitMs (0 = wait forever): a trial that may not resolve on traffic
      // resolves through onCanaryFailure when a consuming gate or write checks.
      if (ho.maxWaitMs > 0 && now - this.halfOpenEnteredAt >= ho.maxWaitMs) {
        this.resolveHalfOpenFailure();
        return true;
      }
    }
    return false;
  }

  private recordOutcome(success: boolean): void {
    this.outcomeWindow.push(success);
    while (this.outcomeWindow.length > this.rules.trip.failureRate.windowSize) {
      this.outcomeWindow.shift();
    }
  }
}
