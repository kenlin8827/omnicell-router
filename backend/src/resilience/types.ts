import { ReasonParams, TierLevel } from '../types/router.js';

export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

// Runtime array + derived union: the sanitizer needs a membership list, and
// a const tuple keeps vocabulary and type from drifting apart.
export const ERROR_CATEGORIES = [
  'QUOTA_EXHAUSTED',      // out of balance / quota burned down / suspended for non-payment (HTTP 402, insufficient_quota)
  'AUTHENTICATION_ERROR', // API Key invalid or unauthorized (HTTP 401)
  'RATE_LIMITED',         // rate limit, TPM/RPM exceeded (HTTP 429) — a 5xx that states a wait stays SERVICE_UNAVAILABLE
  'SERVICE_UNAVAILABLE',  // upstream down, gateway timeout, connection refused (HTTP 500/502/503/504, ETIMEDOUT, ECONNREFUSED)
  'CLIENT_ERROR',         // request-fault 4xx: bad input, unsupported media type, context length (HTTP 400/415/422/...)
  'MANUAL',               // operator tripped the breaker from the console (deliberate takedown, not an auto-detected failure)
  'UNKNOWN',
] as const;

export type ErrorCategory = typeof ERROR_CATEGORIES[number];

export type NetworkFailureCause =
  | 'CONNECTION_RESET'       // connection reset/aborted: ECONNRESET, ECONNABORTED, socket hang up, EPIPE
  | 'NETWORK_TIMEOUT'        // timeout jitter: ETIMEDOUT, ESOCKETTIMEDOUT, HTTP 504 Gateway Timeout, AbortError
  | 'GATEWAY_ERROR'          // gateway temporarily unavailable: HTTP 502 Bad Gateway, HTTP 503 Service Unavailable, Cloudflare 520-524
  | 'RATE_LIMIT_BURST'       // transient throttle: 429 with Retry-After <= threshold (default 30s)
  | 'DNS_ERROR'              // transient DNS resolution jitter: EAI_AGAIN, ENOTFOUND
  | 'SERVER_INTERNAL_ERROR'  // upstream HTTP 500 internal error
  | 'HARD_FAILURE'           // 402 unpaid, 401 dead key, 400 bad params (never retry in place)
  | 'UNKNOWN';

/**
 * Blast radius of a trip once the failure is attributed
 * to one credential of a multi-credential provider.
 *  model_credential = (model × credential) only — per-model rate limit, uncertain errors
 *  provider_credential = (provider × credential) — one credential across every model of its provider; quota / dead key
 *  model            = this model for every credential — model-endpoint outage / 5xx
 *  provider         = every model × every credential of the provider — host-level
 *                     connection failure (DNS / TCP refused / TLS), credential- and
 *                     model-independent; travels WITHOUT credential attribution
 *                     (the provider is known from the model registration) and only
 *                     ever feeds the statistical ladder, never a hard trip.
 * Absent on a diagnosis means "model", the pre-chain-attribution semantics. The same
 * vocabulary serves manual (console/REST) trips: 'model' is the default scope.
 */
export type TripScope = 'model_credential' | 'provider_credential' | 'model' | 'provider';

/**
 * Machine-readable trip-reason vocabulary (the routing reasonCode convention).
 * Cause codes come from the error classifier; on a hard trip the snapshot
 * carries the cause code directly. Trigger codes (canary/consecutive/
 * rate_window) wrap a cause: its code rides along as `reasonParams.cause_code`
 * and its params are flattened into the same map, so the console renders the
 * inner template from the same vars. `detail` always carries the verbatim
 * English for unresolvable codes / free-form operator text.
 */
export const BREAKER_REASON_CODES = [
  'breaker.quota',        // 402 / insufficient_quota — cause
  'breaker.auth',         // 401 / invalid key — cause
  'breaker.rate_limit',   // 429 — cause
  'breaker.network',      // 5xx / timeout / jitter — cause
  'breaker.unknown',      // unclassified upstream error — cause
  'breaker.canary',       // HALF_OPEN probe failure — trigger
  'breaker.consecutive',  // consecutive-failure threshold — trigger
  'breaker.rate_window',  // sliding-window failure rate — trigger
  'breaker.manual',       // console/REST operator trip — trigger
] as const;

export type BreakerReasonCode = typeof BREAKER_REASON_CODES[number];

export interface ErrorDiagnosis {
  category: ErrorCategory;
  networkCause?: NetworkFailureCause; // fine-grained network jitter vs. hard failure reason
  statusCode?: number;
  isRetriable: boolean;               // eligible for failover to another candidate
  isInPlaceRetriable: boolean;        // safe to retry the SAME model in place to rescue the KV cache
  shouldTripBreaker: boolean;
  hardTrip: boolean; // trip the breaker immediately, no need to accumulate failures (e.g. 402 unpaid)
  /**
   * Cooldown FLOOR for the statistical trip path (breaker takes
   * max(minCooldownMs, computed ladder/rate cooldown)). Hard-trip lengths are
   * resolved by the manager gate from the trip.* rules — this field never
   * steers them (spec: Internal vocabulary refactor).
   */
  minCooldownMs?: number;
  reason: string;
  /** Machine-readable companion of `reason` (BreakerReasonCode cause codes) —
   *  the console localizes from it; `reason` stays the verbatim English for
   *  logs, gateway errors, and unknown-code fallback. */
  reasonCode?: BreakerReasonCode;
  reasonParams?: ReasonParams;
  retryAfterSeconds?: number;
  rawError?: any;
  /**
   * Set ONLY when the failure carried a credential
   * attribution (`UpstreamError.usedCredentialKeyHashPrefix`), i.e. the request ran
   * through a provider credential chain. Without it the breaker keeps the
   * model-level semantics it has always had (single-credential degeneracy).
   */
  tripScope?: TripScope;
  /** Credential-scope failures that mean "this credential is administratively bad" (dead key) — SUSPECT flag. */
  credentialSuspect?: boolean;

  /** The credential actually used (`UpstreamError.usedCredentialKeyHashPrefix`, stamped by
   *  `registry.execute`), carried on the diagnosis so the manager can attribute the failure
   *  even when the caller's selection prefix is absent (all-unhealthy / no-session paths). */
  usedKeyHashPrefix?: string;
}

/** Blast-radius override for one trip rule ('auto' = keep the classifier's diagnosed scope). */
export type BreakerScopeOverride = 'auto' | TripScope;

/**
 * Where one recorded failure's blast radius came from — the operator-facing
 * "why was this cooled".
 *
 * - `classifier` — the diagnosis' own `tripScope` (a plain 429 is `model_credential`, a
 *   quota/auth exhaustion is `credential`, a host-level outage is `provider`).
 * - `rule` — a `trip.<rule>.scope` override replaced the classifier's choice.
 * - `escalation` — a run of plain 429s on DISTINCT models widened the model-credential trip to
 *   the whole credential (`trip.rateLimit.escalate`).
 */
export type FailureScopeBasis = 'classifier' | 'rule' | 'escalation';

/** The blast radius one recorded failure resolved to, and what resolved it. */
export interface FailureAttribution {
  scope: TripScope;
  basis: FailureScopeBasis;
}

/** HALF_OPEN re-trip policy (spec rule #9): escalated backoff / reset to the initial ladder / optimistic close. */
export type OnCanaryFailureMode = 'backoff' | 'initial' | 'close';

// ─── circuitBreaker.rules — the configurable rule tree (spec v3) ────────────
// Every field is optional; UNSET means "fall back to the global knob / today's
// behavior", so a legacy config without `rules` behaves byte-for-byte as before.
// Cooldown floors are always `minCooldownMs` — "suggested" is banned from this
// vocabulary (the manager gate resolves durations; the diagnosis field is only
// a floor on the statistical path).

/** A counted error class: whether it is recorded at all, and the floor its trips inherit. */
export interface BreakerCountingClassRule {
  enabled?: boolean;
  minCooldownMs?: number;
}

export interface BreakerCountingConfig {
  serverErrors?: BreakerCountingClassRule;
  unknownErrors?: BreakerCountingClassRule;
  /** Countedness of 429 has NO toggle (the classifier always counts it); this owns only the no-Retry-After floor. */
  rateLimitErrors?: { minCooldownMs?: number };
  /** Request-fault 4xx (400/404-family/415/422/...): default OFF = non-penalizing CLIENT_ERROR. No cooldown param — the tripping rule's ladder applies. */
  clientErrors?: { enabled?: boolean };
}

export interface BreakerQuotaTripRule {
  enabled?: boolean;
  cooldownMs?: number; // default: quotaCooldownMs
  scope?: BreakerScopeOverride;
}

export interface BreakerAuthTripRule {
  enabled?: boolean;
  cooldownMs?: number; // default: quotaCooldownMs
  markSuspect?: boolean; // default true; false stops NEW SUSPECT flags only
  scope?: BreakerScopeOverride;
}

export interface BreakerRateLimitEscalationRule {
  enabled?: boolean; // OFF = a plain 429 stays model_credential-scoped forever
  distinctModels?: number; // distinct models of ONE credential that must throttle inside windowMs to widen the trip; default 3
  windowMs?: number; // observation window for the distinct-model count; default 120000
  cooldownMs?: number; // cooldown of the escalated provider-credential trip; default 60000, clamped to [1s, maxCooldownMs]
}

export interface BreakerRateLimitTripRule {
  enabled?: boolean; // OFF = long-Retry-After 429 downgrades to a counted statistical failure (NOT ignored)
  hardTripAboveMs?: number; // hard/counted boundary; default: retry.inplace.maxRateLimitWaitMs
  minCooldownMs?: number; // floor of the Retry-After-derived cooldown; default today's hardcoded 1000
  scope?: BreakerScopeOverride;
  escalate?: BreakerRateLimitEscalationRule;
}

export interface BreakerConsecutiveFailuresTripRule {
  enabled?: boolean;
  threshold?: number; // default: failureThreshold
  initialCooldownMs?: number; // default: initialCooldownMs
  cooldownMultiplier?: number; // default: cooldownMultiplier
  maxCooldownMs?: number; // default: maxCooldownMs
  scope?: BreakerScopeOverride;
}

export interface BreakerFailureRateTripRule {
  enabled?: boolean;
  windowSize?: number; // sizes the shared outcome ring buffer; default: slidingWindowSize
  failureRate?: number; // ratio 0..1; default: failureRateThreshold
  minCalls?: number; // rate evaluated only with >= this many recorded calls; default: windowSize, clamp <= windowSize
  cooldownMs?: number; // default: initialCooldownMs
  scope?: BreakerScopeOverride;
}

export interface BreakerTripConfig {
  quota?: BreakerQuotaTripRule;
  auth?: BreakerAuthTripRule;
  rateLimit?: BreakerRateLimitTripRule;
  consecutiveFailures?: BreakerConsecutiveFailuresTripRule;
  failureRate?: BreakerFailureRateTripRule;
}

export interface BreakerHalfOpenRecoveryConfig {
  maxProbes?: number; // trial budget AND the active-prober per-cycle budget; default: halfOpenMaxProbes, clamp >= 1
  successThreshold?: number; // successes required to CLOSE; default 1, clamp <= maxProbes
  maxWaitMs?: number; // cap on lingering in HALF_OPEN; default 0 = wait forever, expiry resolves via onCanaryFailure
}

export interface BreakerRecoveryConfig {
  onCanaryFailure?: OnCanaryFailureMode; // default 'backoff' (today); 'close' never applies to MANUAL breakers
  cooldownMultiplier?: number; // ladder factor for 'backoff'; default: cooldownMultiplier
  halfOpen?: BreakerHalfOpenRecoveryConfig;
}

export interface BreakerProviderRulesConfig {
  counting?: BreakerCountingConfig;
  trip?: BreakerTripConfig;
  recovery?: BreakerRecoveryConfig;
}

export interface BreakerRulesConfig extends BreakerProviderRulesConfig {
  /** Sparse per-provider overrides; absent fields fall back to the global rules/knobs. */
  byProvider?: Record<string, BreakerProviderRulesConfig>;
}

/** Fully-resolved effective ruleset (startup resolution per spec invariant 5): every parameter carries a concrete value. */
export interface ResolvedBreakerRules {
  shadow: boolean;
  counting: {
    serverErrors: { enabled: boolean; minCooldownMs: number };
    unknownErrors: { enabled: boolean; minCooldownMs: number };
    rateLimitErrors: { minCooldownMs: number };
    clientErrors: { enabled: boolean };
  };
  trip: {
    quota: { enabled: boolean; cooldownMs: number; scope: BreakerScopeOverride };
    auth: { enabled: boolean; cooldownMs: number; markSuspect: boolean; scope: BreakerScopeOverride };
    rateLimit: {
      enabled: boolean;
      hardTripAboveMs: number;
      minCooldownMs: number;
      scope: BreakerScopeOverride;
      escalate: { enabled: boolean; distinctModels: number; windowMs: number; cooldownMs: number };
    };
    consecutiveFailures: {
      enabled: boolean;
      threshold: number;
      initialCooldownMs: number;
      cooldownMultiplier: number;
      maxCooldownMs: number;
      scope: BreakerScopeOverride;
    };
    failureRate: {
      enabled: boolean;
      windowSize: number;
      failureRate: number;
      minCalls: number;
      cooldownMs: number;
      scope: BreakerScopeOverride;
    };
  };
  recovery: {
    onCanaryFailure: OnCanaryFailureMode;
    cooldownMultiplier: number;
    halfOpen: { maxProbes: number; successThreshold: number; maxWaitMs: number };
  };
}

/** Banner state of automatic tripping (five-switch predicate, spec "Zero-rule state"). */
export type AutomaticTrippingStatus = 'on' | 'partly_off' | 'all_off';

/** Guardrails-snapshot view of the effective ruleset for the UI banner. */
export interface BreakerRulesStatus {
  automatic: AutomaticTrippingStatus;
  shadow: boolean;
  rules: ResolvedBreakerRules;
  /** Effective rulesets for providers carrying a `rules.byProvider` entry. */
  byProvider?: Record<string, ResolvedBreakerRules>;
}

/** Intrinsic disposition the classifier assigns a class, before any rule override. */
export type ClassifierDisposition = 'hard_trip' | 'counted' | 'ignored';

/**
 * Read-only reference descriptor of the classifier's FIXED mapping — one entry
 * per auto-detected ErrorCategory (MANUAL is operator intent, not a class).
 * Single source of the behavioral facts the console's classifier-reference panel
 * renders: what a rule's `auto` scope resolves to, whether the class hard-trips /
 * counts / is ignored, and its conditional variants. The human-readable trigger
 * prose is sanctioned i18n copy keyed by `category`; THESE behavioral fields are
 * pinned to the real classify() output by classifier-taxonomy.test.ts (the
 * anti-drift guard). Static by design: independent of config — the rule tree
 * OVERRIDES these defaults, it never redefines the classifier's mapping.
 */
export interface ClassifierTaxonomyEntry {
  category: ErrorCategory;
  /** Default blast radius when attributed — what a rule's `auto` scope resolves to. */
  defaultScope: TripScope;
  /** Intrinsic disposition before rule overrides. */
  disposition: ClassifierDisposition;
  /** `counting.<class>.enabled` exists (false = always counted / hard-trip, no toggle). */
  countingToggle: boolean;
  /** Rule-tree key governing this class (cross-reference to the configurable blocks). */
  governedBy: string;
  /** Host-level connection failures widen to this scope (SERVICE_UNAVAILABLE → provider). */
  hostScope?: TripScope;
  /**
   * Throttle escalation widens to this scope once several distinct models of one
   * provider credential are throttled inside the window (RATE_LIMITED → provider_credential).
   * Wording never widens the radius.
   */
  providerCredentialScope?: TripScope;
  /** Hard-trips only above the 429 Retry-After boundary; counted otherwise (RATE_LIMITED). */
  conditionalHardTrip?: boolean;
  /** Flags the credential SUSPECT (AUTHENTICATION_ERROR). */
  marksSuspect?: boolean;
  /** Statuses of this category whose attributed radius is the MODEL, not model_credential. */
  modelScopeStatuses?: number[];
}

export interface CircuitBreakerPersistenceConfig {
  debounceMs?: number; // breaker-state file flush debounce; default 1000
}

export interface CircuitBreakerConfig {
  enabled?: boolean;
  failureThreshold?: number; // consecutive 5xx/outage failures before tripping (default: 3)
  slidingWindowSize?: number; // request sliding window size (default: 20)
  failureRateThreshold?: number; // error-rate threshold inside the window (default: 0.5 = 50%)
  initialCooldownMs?: number; // initial cooldown after the first trip (default: 30000 = 30s)
  maxCooldownMs?: number; // cooldown ceiling (default: 18000000 = 5h)
  cooldownMultiplier?: number; // backoff multiplier between trips (default: 2.0)
  quotaCooldownMs?: number; // cooldown for 402 / quota exhaustion (default: 43200000 = 12h)
  halfOpenMaxProbes?: number; // max concurrent HALF_OPEN probes (default: 1)
  activeProbing?: {
    enabled?: boolean;
    intervalMs?: number; // background liveness sweep interval (default: 60000 = 1min)
  };
  /**
   * Session↔credential affinity window. A session idle
   * past this window is re-selected as if new (the upstream prompt cache is
   * gone anyway, so the switch is free). Default 300000 = the Anthropic
   * cache TTL (5 min, 2026-03-06); OpenAI caches are load-dependent.
   */
  credentialAffinity?: {
    cacheTtlMs?: number;
  };
  /** Per-rule toggles/params (spec docs/design/circuit-breaker-rules-config.md); absent = today's behavior byte-for-byte. */
  rules?: BreakerRulesConfig;
  /** Shadow mode: rules evaluate and record fully (ladders, windows, snapshots), the gate verdict never denies. */
  shadow?: boolean;
  /** Breaker-memory flush policy (read by the boot path when constructing the BreakerStateStore). */
  persistence?: CircuitBreakerPersistenceConfig;
}

export interface CircuitBreakerSnapshot {
  modelId: string;
  provider: string;
  tier?: TierLevel;
  state: CircuitBreakerState;
  /**
   * Present on a TUPLE breaker snapshot (model × this credential's
   * display-safe keyHash prefix). `''` = the chain-less sentinel tuple (the
   * config-baked key). Absent on the DERIVED model fold.
   */
  keyHashPrefix?: string;
  /** Blast radius of the last trip delivered to this breaker: 'model_credential' | 'provider_credential' | 'model' | 'provider'. */
  scope?: TripScope;
  reason?: string;
  /** Trip trigger/cause code/params (BreakerReasonCode); absent = pre-code trip. */
  reasonCode?: BreakerReasonCode;
  reasonParams?: ReasonParams;
  category?: ErrorCategory;
  consecutiveFailures: number;
  totalRequests: number;
  totalSuccesses: number;
  totalFailures: number;
  lastFailureTime?: number;
  lastSuccessTime?: number;
  trippedAt?: number;
  cooldownUntil?: number;
  remainingCooldownMs: number;
  currentCooldownMs: number;
  halfOpenProbes: number;
  /** HALF_OPEN trial batch (spec rule #10): successes counted this episode; closes at recovery.halfOpen.successThreshold. */
  halfOpenSuccesses: number;
  /** When this HALF_OPEN episode began (0 = not in one); recovery.halfOpen.maxWaitMs expires from here. */
  halfOpenEnteredAt?: number;
}

/**
 * The persistence unit of one breaker:
 * every mutable field of the state machine (contrast the wire-contract
 * `CircuitBreakerSnapshot`, which derives display values and never carries
 * the sliding window). Identity fields (`modelId`/`provider`/`tier`/
 * `keyHashPrefix`) are self-description for the file only — on restore the
 * registry keeps the identity it resolved from the current config.
 */
export interface BreakerRecord {
  modelId: string;
  provider: string;
  tier?: TierLevel;
  /** Present on a model-credential record (same convention as the snapshot). */
  keyHashPrefix?: string;
  state: CircuitBreakerState;
  consecutiveFailures: number;
  totalRequests: number;
  totalSuccesses: number;
  /** Blast radius of the last trip ('model_credential' | 'provider_credential' | 'model' | 'provider') — the
   *  scope label the tuple breaker carries; restored by the manager so
   *  scope-symmetric recovery survives restarts. */
  scope?: TripScope;
  totalFailures: number;
  lastFailureTime: number;
  lastSuccessTime: number;
  trippedAt: number;
  cooldownUntil: number;
  currentCooldownMs: number;
  halfOpenProbes: number;
  /** HALF_OPEN trial-batch progress (spec rule #10 persistence; 0 outside a trial). */
  halfOpenSuccesses: number;
  /** Epoch ms the current/last HALF_OPEN episode began (0 = never). Restored HALF_OPEN re-triggers it to now. */
  halfOpenEnteredAt: number;
  /** Sliding-window ring buffer (true = success) — what makes rate trips survive. */
  outcomeWindow: boolean[];
  reason?: string;
  reasonCode?: BreakerReasonCode;
  reasonParams?: ReasonParams;
  category?: ErrorCategory;
}

/** One plain-429 throttle observation feeding provider-credential escalation. */
export interface ThrottleObservationRecord {
  provider: string;
  keyHashPrefix: string;
  modelId: string;
  atMs: number;
}

/** `<OCR_HOME>/breaker-state.<env>.json` payload shape (version 3). */
export interface BreakerStateFile {
  version: 3;
  savedAt: number;
  /** Model × credential tuple breakers (including '' sentinel for chain-less providers). */
  breakers: BreakerRecord[];
  /** Recent plain-429 observations per credential (short window, survives restart). */
  throttleObservations?: ThrottleObservationRecord[];
}

export type TierCrossPolicy = 'same_tier_only' | 'allow_escalate';

export type RetriableCauseConfig =
  | 'connection_reset'       // ECONNRESET, socket hang up, EPIPE
  | 'network_timeout'        // ETIMEDOUT, 408 Request Timeout, 504 Gateway Timeout
  | 'gateway_error'          // 502 Bad Gateway, 503 Service Unavailable, Cloudflare 520–524, 529 Overloaded
  | 'rate_limit_burst'       // transient 429 (Retry-After <= maxRateLimitWaitMs)
  | 'dns_error'              // transient EAI_AGAIN resolution jitter
  | 'server_internal_error'; // 500 Internal Server Error (transient server fault; retried in place by default)

export const DEFAULT_RETRIABLE_CAUSES: RetriableCauseConfig[] = [
  'connection_reset',
  'network_timeout',
  'gateway_error',
  'server_internal_error',
  'rate_limit_burst',
  'dns_error',
];

/** Every member of RetriableCauseConfig — the runtime validation set for
 *  operator-supplied `retry.inplace.retryOnCauses`. */
export const RETRIABLE_CAUSES: readonly RetriableCauseConfig[] = [
  ...DEFAULT_RETRIABLE_CAUSES,
  'server_internal_error',
];

export interface InPlaceRetryConfig {
  enabled?: boolean;
  maxAttempts?: number; // extra in-place attempts on ONE candidate = same model id + same credential (default: 2 — e.g. a transient 503 is retried twice with backoff; exact count for every candidate; retries never rotate the credential)
  backoffMs?: number; // base backoff, doubled per attempt (default: 200ms)
  jitterMs?: number; // default: 100ms
  retryOnCauses?: RetriableCauseConfig[]; // allowlist of failure causes that may trigger an in-place retry (default: high-frequency jitter causes, including 500)
  maxRateLimitWaitMs?: number; // longest stated wait we may sleep out in place, ms (default 30000ms; beyond that we fail over, or hand the wait back as Retry-After)
  budgetMs?: number; // wall-clock ceiling for the in-place ladder on ONE candidate, ms (default 2000ms): a failure that already cost more than this (a timeout) fails over instead of re-dialing in place
}

export interface FailoverRetryConfig {
  enabled?: boolean;
  /** Polling window for one request's failover chain, ms (default: 180000).
   *  Failover walks the healthy candidate chain until one succeeds or this
   *  window expires — there is no attempt-count cap. Like `totalBudgetMs`,
   *  the window only refuses to START another candidate. */
  windowMs?: number;
  tierCrossPolicy?: TierCrossPolicy; // 'same_tier_only' (strict) | 'allow_escalate' (may climb a tier to stay alive, never demotes)
  // Explicit models are NEVER covered by config failover: a named model
  // serves or errors. Per-request substitution is the CLIENT's call via
  // router_options.failover — there is deliberately no operator knob.
}

export interface RetryConfig {
  enabled?: boolean;
  inplace?: InPlaceRetryConfig;
  failover?: FailoverRetryConfig;
  /** Wall-clock ceiling for one request's whole retry chain, ms (default = one provider timeout). Only gates STARTING another candidate — the first dial always runs — and clamps each candidate's remaining in-place ladder. Combined with `failover.windowMs` (the earlier deadline wins). */
  totalBudgetMs?: number;
}

