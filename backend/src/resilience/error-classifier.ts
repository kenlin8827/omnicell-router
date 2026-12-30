import {
  ErrorDiagnosis,
  CircuitBreakerConfig,
  ClassifierTaxonomyEntry,
  NetworkFailureCause,
  RetriableCauseConfig,
  RetryConfig,
  TripScope,
  DEFAULT_RETRIABLE_CAUSES,
} from './types.js';
import {
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  DEFAULT_MAX_RATE_LIMIT_WAIT_MS,
  RATE_LIMIT_MIN_COOLDOWN_MS,
  RATE_LIMIT_NO_RETRY_AFTER_CAP_MS,
} from './circuit-breaker.js';
import { extractRetryAfterHeader, parseRetryAfterSeconds } from '../utils/retry-after.js';

/**
 * Whether an upstream/transport refusal is a context-window overflow. Providers
 * word the same 400 differently (OpenAI's `context_length_exceeded`, Anthropic's
 * "prompt is too long", Google's "input token count exceeds…"), so the match
 * uses the structured code when present and otherwise only status-bounded
 * context-length phrases. It never matches auth/quota/throttle statuses.
 */
export function isContextLengthExceededError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as {
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
    errorBody?: unknown;
  };
  if (e.code === 'context_length_exceeded') return true;
  const status = typeof e.status === 'number'
    ? e.status
    : typeof e.statusCode === 'number'
      ? e.statusCode
      : undefined;
  if (status !== undefined &&
    (status < 400 || status >= 500 || status === 401 || status === 402 || status === 403 || status === 429)) {
    return false;
  }
  const text = [e.message, e.errorBody]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n')
    .toLowerCase();
  if (!text) return false;
  return /context[_\s-]?length|context window|context limit|maximum context|prompt (?:is )?too long|input (?:is )?too long|too many tokens|token count.{0,60}(?:exceed|limit|maximum)|exceeds?.{0,60}(?:maximum|max).{0,30}tokens/.test(text);
}

export class UpstreamError extends Error {
  public status?: number;
  public errorBody?: string;
  public provider?: string;
  public modelId?: string;
  public retryAfterSeconds?: number;
  /**
   * Alias of `status`: every surface's `executionError` and the orchestrator's
   * explicit-model wrapper read `err.statusCode` — without this alias an
   * upstream 4xx loses its status here and collapses to the 502 fallback,
   * which retry-happy harness clients then treat as retryable.
   */
  get statusCode(): number | undefined {
    return this.status;
  }
  /**
   * Display-safe sha256 prefix of the credential that was
   * actually used when this failure happened. Stamped centrally by
   * `ProviderRegistry.execute` (attribution seam for the model-credential breaker);
   * executors never set it, constructors never receive it.
   */
  public usedCredentialKeyHashPrefix?: string;

  constructor(options: {
    message: string;
    status?: number;
    errorBody?: string;
    provider?: string;
    modelId?: string;
    retryAfterSeconds?: number;
  }) {
    super(options.message);
    this.name = 'UpstreamError';
    this.status = options.status;
    this.errorBody = options.errorBody;
    this.provider = options.provider;
    this.modelId = options.modelId;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

/**
 * The CLIENT aborted the turn (closed the connection before the answer
 * completed) and the gateway cancelled the upstream dial because of it. This
 * is not upstream evidence: the provider never failed, so recording it would
 * cool a healthy model, and retrying it would re-spend tokens on an answer
 * nobody will read (the cost-safety reason the dial is cancelled at all).
 * Carries `breakerExempt` so any resilience path that still sees it — including
 * the classifier's callers that check the flag before recording — treats it as
 * operator/client state, never model health (same pattern as the ADR-0038
 * operator-state errors).
 */
export class ClientAbortedError extends Error {
  readonly breakerExempt = true as const;
  constructor(cause?: unknown) {
    super('Client aborted the request — upstream call cancelled', { cause });
    this.name = 'ClientAbortedError';
  }
}

/**
 * Permanent 5xx: the server understood the request but refuses or cannot
 * implement it on this candidate. Re-dialing the same candidate would repeat
 * the same deterministic failure, so these are failover-only, never in-place
 * retries.
 */
const PERMANENT_SERVER_STATUSES: ReadonlySet<number> = new Set([501, 505, 506, 507, 508, 510, 511]);

/**
 * No 5xx is ever reclassified as a throttle here, and there is deliberately no
 * table of "retry directives" to do it with. HTTP 503 means the endpoint is
 * unavailable (RFC 9110 §15.6.4), and borrowing the 429 class for it is
 * structural, not cosmetic: RATE_LIMITED is model_credential/provider_credential-scoped and
 * hard-trips on a stated wait, while SERVICE_UNAVAILABLE is model-scoped, stays
 * a counted 5xx under the operator's `counting.serverErrors.enabled` toggle;
 * transient 5xx keep their in-place retry (`gateway_error` /
 * `server_internal_error` / `network_timeout`), while permanent 5xx are
 * failover-only. A wait that a 5xx does state is
 * honored as a cooldown FLOOR inside SERVICE_UNAVAILABLE
 * (`circuit-breaker-manager.ts`), never as a class change.
 */

export class ErrorClassifier {
  /**
   * Whether the operator's allowlist admits this failure cause for an in-place
   * retry. Single source for the classifier's own gate and for the pool's
   * last-hope exception (a bare 429, where there is no alternative candidate to
   * fail over to).
   */
  public static isCauseRetriableInPlace(
    cause: RetriableCauseConfig,
    retryConfig?: RetryConfig
  ): boolean {
    if (retryConfig?.enabled === false || retryConfig?.inplace?.enabled === false) {
      return false;
    }
    const allowed = retryConfig?.inplace?.retryOnCauses || DEFAULT_RETRIABLE_CAUSES;
    return allowed.includes(cause);
  }

  /**
   * Industrial-grade LLM upstream error classification & diagnosis engine.
   * Categorizes errors into actionable resilience decisions:
   * - Hard Trip (e.g. 402 Quota Exhausted / 401 Auth)
   * - Fine-grained Network Jitter (Timeout, Connection Reset, 5xx, DNS)
   * - In-place retriable check to preserve upstream KV cache
   * - Transient backoff (429 Rate limit burst)
   * - Non-penalizing pass-through (request-fault 4xx: 400/415/422/... — the
   *   request is wrong, the upstream is healthy; counting it would cool a
   *   healthy model on a deterministic error)
   *
   * The attribution layer adds a blast-radius annotation (`tripScope`) to every
   * diagnosis that is attributable to ONE credential of a provider chain. A
   * diagnosis without attribution carries no `tripScope` at all, so chain-less
   * providers keep the model-level trip semantics they have always had. The
   * ONE exception is the host-level connection failure (DNS / TCP refused /
   * TLS): its radius is the PROVIDER — credential- and model-independent — so
   * it travels with or without attribution (the provider is known from the
   * model registration, and the fan-out only ever feeds the statistical
   * ladder, never a hard trip).
   */
  public static classify(
    error: any,
    modelId: string,
    provider: string,
    circuitConfig?: CircuitBreakerConfig,
    retryConfig?: RetryConfig
  ): ErrorDiagnosis {
    const quotaCooldown = circuitConfig?.quotaCooldownMs || DEFAULT_CIRCUIT_BREAKER_CONFIG.quotaCooldownMs;
    const defaultInitialCooldown = circuitConfig?.initialCooldownMs || DEFAULT_CIRCUIT_BREAKER_CONFIG.initialCooldownMs;
    const maxRateLimitWaitMs = retryConfig?.inplace?.maxRateLimitWaitMs ?? DEFAULT_MAX_RATE_LIMIT_WAIT_MS;

    // attribution seam. `ProviderRegistry.execute` stamps
    // the credential actually used onto the thrown error. No stamp means the
    // provider has no credential chain, so there is no model-credential space to scope a
    // trip into: the diagnosis stays model-level.
    const usedAttribution: string | undefined =
      typeof error?.usedCredentialKeyHashPrefix === 'string' ? error.usedCredentialKeyHashPrefix : undefined;
    // Blast radius only travels with attribution (`cp-failfast`: silently
    // scoping a chain-less trip would cool credentials nobody asked about).
    const scoped = (tripScope: TripScope, credentialSuspect = false): Partial<ErrorDiagnosis> =>
      usedAttribution === undefined
        ? {}
        : credentialSuspect
          ? { tripScope, credentialSuspect: true, usedKeyHashPrefix: usedAttribution }
          : { tripScope, usedKeyHashPrefix: usedAttribution };
    // Host-level radius: travels WITHOUT attribution — the provider is known
    // from the model registration, and the fan-out covers every credential
    // (sentinel tuples included), so no chain-less degeneracy applies.
    const hostScoped = (): Partial<ErrorDiagnosis> =>
      usedAttribution === undefined
        ? { tripScope: 'provider' }
        : { tripScope: 'provider', usedKeyHashPrefix: usedAttribution };

    // Helper: checks if this failure cause is whitelisted for in-place retry
    const isCauseInPlaceRetriable = (cause: RetriableCauseConfig): boolean =>
      ErrorClassifier.isCauseRetriableInPlace(cause, retryConfig);

    // Extract status code
    let statusCode: number | undefined = undefined;
    if (error?.status && typeof error.status === 'number') {
      statusCode = error.status;
    } else if (error?.statusCode && typeof error.statusCode === 'number') {
      statusCode = error.statusCode;
    }
    // What the TRANSPORT declared, captured before the regex below can
    // synthesize a status out of body text: a payload containing `"code": 503`
    // must not turn a wording match into a server error.
    const declaredStatus = statusCode;

    // Extract raw text message / error body
    const rawMessage = (error?.message || '').toString();
    const rawBody = (error?.errorBody || error?.body || error?.responseBody || '').toString();
    const combinedText = `${rawMessage} ${rawBody}`.toLowerCase();

    // If status code not directly on error object, try parsing from status pattern in message
    if (!statusCode) {
      const match = combinedText.match(/\bstatus\s*[:=]?\s*(\d{3})\b/) ||
                    combinedText.match(/\b\[\s*(\d{3})\s*\]/) ||
                    combinedText.match(/\bcode\s*[:=]?\s*(\d{3})\b/);
      if (match) {
        statusCode = parseInt(match[1], 10);
      }
    }

    // Extract retry-after header if present. `!== undefined`, never truthiness:
    // a stated `0` (or an HTTP-date already past) means "retry now" and is a
    // DIFFERENT fact from "no wait stated" — the latter selects the much longer
    // statistical cooldown below. Always sanitize numeric values too so NaN /
    // Infinity / negative values from a plugin caller can never poison downstream
    // cooldown math.
    let retryAfterSeconds: number | undefined =
      error?.retryAfterSeconds !== undefined
        ? parseRetryAfterSeconds(error.retryAfterSeconds)
        : undefined;
    if (retryAfterSeconds === undefined && error?.headers) {
      const ra = extractRetryAfterHeader(error.headers);
      if (ra !== undefined) retryAfterSeconds = parseRetryAfterSeconds(ra);
    }

    // -------------------------------------------------------------
    // 1. QUOTA_EXHAUSTED (out of balance / quota burned down / suspended for non-payment)
    // -------------------------------------------------------------
    const isQuotaPattern =
      statusCode === 402 ||
      combinedText.includes('insufficient_quota') ||
      combinedText.includes('quota_exceeded') ||
      combinedText.includes('exceeded_current_quota') ||
      combinedText.includes('allocated quota exceeded') ||
      combinedText.includes('credit_expired') ||
      combinedText.includes('billing_not_active') ||
      combinedText.includes('balance_exhausted') ||
      combinedText.includes('out_of_credits') ||
      combinedText.includes('has exceeded its quota') ||
      combinedText.includes('payment_required') ||
      combinedText.includes('credential_deactivated') ||
      combinedText.includes('insufficient balance') ||
      combinedText.includes('balance is insufficient') ||
      combinedText.includes('insufficient_balance') ||
      combinedText.includes('insufficient credit') ||
      // `arrear` covers arrears / arrearage (Alibaba DashScope answers a 400 with
      // the bare code `Arrearage`): an account in arrears fails every model.
      combinedText.includes('arrear') ||
      // Credential-budget ceilings that name MONEY or a spend cap rather than a
      // time window: the subject of the sentence is the account/key, so the blast
      // radius is the provider credential (a key that ran out of money fails every model).
      // OpenAI returns `billing_hard_limit_reached` on a 429 for an org spend cap,
      // Anthropic returns "credit balance is too low" on a 400, and CN vendors
      // answer 429 with Chinese "insufficient balance" wording — all three used
      // to fall through to RATE_LIMITED/CLIENT_ERROR and cooled nothing at all.
      combinedText.includes('billing_hard_limit_reached') ||
      combinedText.includes('billing hard limit') ||
      combinedText.includes('credit balance is too low') ||
      // Chinese quota-plan ceiling wording (CJK marker literals live in the
      // includes below as match data only — the classifier's combined text is
      // lowercased and CJK passes through unchanged). Deliberately broad: any
      // CN upstream error naming "quota/credit" or the rolling-session cap in
      // its failure text is a ceiling burn for THIS credential, and QUOTA routes
      // to another model rather than hard-cooling on the same key.
      combinedText.includes('额度') ||
      combinedText.includes('余额不足') ||
      combinedText.includes('欠费') ||
      combinedText.includes('会话频控');

    if (isQuotaPattern) {
      return {
        category: 'QUOTA_EXHAUSTED',
        networkCause: 'HARD_FAILURE',
        statusCode: statusCode || 402,
        isRetriable: true, // Retriable by falling back to ANOTHER model in the pool!
        isInPlaceRetriable: false, // 402 will NEVER succeed on the same model
        shouldTripBreaker: true,
        hardTrip: true, // Immediate circuit trip!
        // Hard-trip LENGTH is resolved by the manager gate from trip.quota.cooldownMs
        // (default: the quotaCooldownMs knob echoed here); this field is only the
        // statistical-path floor and is not consulted on the hard path.
        minCooldownMs: quotaCooldown,
        reason: `Quota or balance exhausted for model '${modelId}' (Provider: ${provider})`,
        reasonCode: 'breaker.quota',
        reasonParams: { model: modelId, provider },
        // Provider-credential-wide burn: every model this credential can reach is out of
        // budget. No SUSPECT mark — quota resets, a dead key does not.
        ...scoped('provider_credential'),
        rawError: error,
      };
    }

    // -------------------------------------------------------------
    // 2. AUTHENTICATION_ERROR (invalid key / unauthorized)
    // -------------------------------------------------------------
    const isAuthPattern =
      statusCode === 401 ||
      combinedText.includes('invalid_api_key') ||
      combinedText.includes('invalid api key') ||
      combinedText.includes('invalid x-api-key') ||
      combinedText.includes('api key not valid') ||
      combinedText.includes('incorrect api key') ||
      combinedText.includes('unauthorized') ||
      combinedText.includes('authentication_error');

    if (isAuthPattern) {
      return {
        category: 'AUTHENTICATION_ERROR',
        networkCause: 'HARD_FAILURE',
        statusCode: statusCode || 401,
        isRetriable: true, // Retriable by failing over to another provider/model
        isInPlaceRetriable: false,
        shouldTripBreaker: true,
        hardTrip: true, // Immediate circuit trip!
        // Echoes the global knob; the manager gate resolves the hard-trip length
        // from trip.auth.cooldownMs — this field never steers it.
        minCooldownMs: quotaCooldown,
        reason: `Invalid API key or unauthorized for model '${modelId}' (Provider: ${provider})`,
        reasonCode: 'breaker.auth',
        reasonParams: { model: modelId, provider },
        // A rejected key is administrative, not a cooldown: the credential goes
        // SUSPECT (never auto-returns) and every model it can reach is out.
        ...scoped('provider_credential', true),
        rawError: error,
      };
    }

    // -------------------------------------------------------------
    // 3. RATE_LIMITED (HTTP 429 throttling)
    // -------------------------------------------------------------
    // A transport-declared 5xx never enters this class by WORDING. The class is
    // model_credential/provider_credential-scoped and hard-trips on a stated wait, so an outage body
    // that happens to say "too many requests" would cool ONE credential while the
    // endpoint is down, and would bypass the operator's
    // `counting.serverErrors.enabled` toggle that governs 5xx counting. An answer
    // with no declared status at all (a plugin wire that never carried one) keeps
    // the wording path, exactly as before.
    // A transport-declared 5xx NEVER enters RATE_LIMITED by wording: 5xx is an
    // outage, not a throttle. Likewise a declared non-429 4xx (e.g. HTTP 400
    // mentioning "rate_limit_tier" or "HTTPMethod") stays a client error —
    // wording never overrides a request fault. An answer with NO declared
    // status keeps wording authority even if its body quotes `(status 503)`.
    const declaredServerError =
      declaredStatus !== undefined && declaredStatus >= 500 && declaredStatus < 600;
    const declaredClientFault =
      declaredStatus !== undefined &&
      declaredStatus >= 400 &&
      declaredStatus < 500 &&
      declaredStatus !== 429;

    const isRateLimitPattern =
      statusCode === 429 ||
      (!declaredServerError &&
        !declaredClientFault &&
        (combinedText.includes('rate_limit') ||
          combinedText.includes('too many requests') ||
          combinedText.includes('tokens per minute') ||
          combinedText.includes('requests per minute') ||
          /\btpm\b/.test(combinedText) ||
          /\brpm\b/.test(combinedText)));

    if (isRateLimitPattern) {
      // Rule-agnostic defaults: the manager gate RE-DERIVES the hard/counted
      // boundary and the cooldown floor from trip.rateLimit params (invariant 1
      // — the prober calls classify() without config, so gating lives there).
      // The floors here read the same single-source constants as the resolver.
      const maxCooldownMs = circuitConfig?.maxCooldownMs || DEFAULT_CIRCUIT_BREAKER_CONFIG.maxCooldownMs;
      const cooldownMs = retryAfterSeconds !== undefined
        ? Math.max(RATE_LIMIT_MIN_COOLDOWN_MS, Math.min(retryAfterSeconds * 1000, maxCooldownMs))
        : Math.min(RATE_LIMIT_NO_RETRY_AFTER_CAP_MS, defaultInitialCooldown);

      const isShortBurst = Boolean(
        retryAfterSeconds !== undefined &&
        (retryAfterSeconds * 1000) <= maxRateLimitWaitMs
      );
      const networkCause: NetworkFailureCause = isShortBurst ? 'RATE_LIMIT_BURST' : 'UNKNOWN';
      const inPlaceAllowed = isShortBurst && isCauseInPlaceRetriable('rate_limit_burst');
      // The upstream gave an explicit wait LONGER than we would ever retry
      // in place — trust it and hard-trip for exactly that duration instead
      // of re-discovering the limit through the 3-strike threshold. 429
      // without Retry-After stays a soft statistical failure. shouldTripBreaker
      // stays unconditional: every 429 counts (countedness has no toggle).
      const hardTrip = retryAfterSeconds !== undefined && !isShortBurst;
      // Wording NEVER decides the blast radius. A time-window phrase ("daily
      // limit", "per day") reads the same whether the upstream caps THIS MODEL's
      // day or the whole key's, so trusting it widened a model-scoped cap into a
      // credential hard-trip for the full stated wait (and only for the English
      // wording). Under-cool rather than over-cool: every plain 429 cools the
      // model × credential tuple it was observed on, and the CREDENTIAL radius
      // is reached empirically by `considerThrottleEscalation` (several distinct
      // models of one credential throttled inside the window — evidence, not
      // vocabulary). A single-model credential loses nothing: credential and
      // model_credential scope cover the same rows.

      // The status the answer actually carried rides on the diagnosis instead of
      // a hardcoded 429: when the WORDING (not the status) selected this class,
      // the failure ledger / quota events must still record what the upstream
      // said.
      const effectiveStatus = statusCode ?? 429;
      return {
        category: 'RATE_LIMITED',
        networkCause,
        statusCode: effectiveStatus,
        isRetriable: true,
        isInPlaceRetriable: inPlaceAllowed,
        shouldTripBreaker: true,
        hardTrip,
        minCooldownMs: cooldownMs,
        retryAfterSeconds,
        reason: `Rate limit (${effectiveStatus}) on model '${modelId}' (Retry-After: ${retryAfterSeconds ?? 'unknown'}s, InPlace: ${inPlaceAllowed}, HardTrip: ${hardTrip})`,
        reasonCode: 'breaker.rate_limit',
        reasonParams: { model: modelId, status: effectiveStatus, retry_after: retryAfterSeconds ?? 'unknown' },
        ...scoped('model_credential'),
        rawError: error,
      };
    }

    // -------------------------------------------------------------
    // 3b. GATEWAY-SIDE EGRESS REFUSAL (provider demanded the proxy, none usable)
    // Not an upstream fact at all: no socket was opened, the operator's
    // `proxy.includes` matched this provider and the machine has no endpoint to
    // dial. Counting it would cool a HEALTHY model — and every credential on it —
    // because someone mistyped `proxy.url`; retrying in place is pointless too
    // (the verdict is resolved from config, not from the exchange). Failover to
    // another candidate stays allowed: the include is provider/model-scoped, so a
    // sibling may legitimately go direct or use a different route.
    //
    // Recognized by CLASS, not by wording: `OutboundEgressRefusedError` is
    // constructed by the provider axle itself, so a message edit can never turn
    // this into a counted upstream failure (or a silent reclassification).
    // -------------------------------------------------------------
    const egressRefusal =
      error?.code === 'outbound_egress_refused' ||
      /Outbound proxy: this provider is routed through the proxy/i.test(rawMessage);
    if (egressRefusal) {
      return {
        category: 'CLIENT_ERROR',
        networkCause: 'HARD_FAILURE',
        statusCode: 502,
        isRetriable: true,
        isInPlaceRetriable: false,
        shouldTripBreaker: false,
        hardTrip: false,
        reason: `Outbound egress refused (gateway config, not upstream): ${rawMessage.slice(0, 200)}`,
        rawError: error,
      };
    }

    // -------------------------------------------------------------
    // 4. CLIENT_ERROR (request-fault 4xx — never penalizes upstream health!)
    // The STATUS is the signal, no wording allowlist: 400 bad params, 415
    // unsupported media type, 413 payload too large, 422 unprocessable
    // entity, ... all repeat identically on every retry, so counting them
    // would cool a HEALTHY upstream on a deterministic request fault (the
    // 415 false-trip). 401/402/429 already returned above (dedicated
    // classes); the exceptions below stay counted evidence:
    //   403      — permission signal about this (model, credential) tuple
    //   404/410  — dead model address: the tuple truly cannot serve, and
    //              failover (isRetriable) routes around it
    //   408/425  — transient server-side waits, handled with the 5xx class
    // -------------------------------------------------------------
    const isRequestFault4xx =
      statusCode !== undefined &&
      statusCode >= 400 &&
      statusCode < 500 &&
      statusCode !== 403 &&
      statusCode !== 404 &&
      statusCode !== 408 &&
      statusCode !== 410 &&
      statusCode !== 425;

    if (isRequestFault4xx) {
      return {
        category: 'CLIENT_ERROR',
        networkCause: 'HARD_FAILURE',
        statusCode,
        isRetriable: false, // The request itself is at fault — another model gets the same fault
        isInPlaceRetriable: false,
        shouldTripBreaker: false, // Never trip the breaker for a request fault!
        hardTrip: false,
        reason: `Client request fault (HTTP ${statusCode}): ${rawMessage.slice(0, 200)}`,
        rawError: error,
      };
    }

    // -------------------------------------------------------------
    // 5. SERVICE_UNAVAILABLE (upstream outage / 5xx / network timeout / ETIMEDOUT)
    // 408/425 are transient server-side waits (not request faults); TLS
    // handshake failures are host-level connection failures.
    // -------------------------------------------------------------
    const isServerUnavailable =
      (statusCode !== undefined && statusCode >= 500 && statusCode < 600) ||
      statusCode === 408 ||
      statusCode === 425 ||
      combinedText.includes('etimedout') ||
      combinedText.includes('esockettimedout') ||
      // Bun surfaces a fetch deadline/abort as a TimeoutError whose message is
      // "The operation timed out." — the word "timeout" never appears (the 'd '
      // breaks the substring), so it must be matched by its own phrase.
      combinedText.includes('timed out') ||
      combinedText.includes('econnrefused') ||
      combinedText.includes('econnreset') ||
      combinedText.includes('econnaborted') ||
      combinedText.includes('socket hang up') ||
      combinedText.includes('epipe') ||
      combinedText.includes('fetch failed') ||
      combinedText.includes('aborted') ||
      combinedText.includes('aborterror') ||
      combinedText.includes('network error') ||
      combinedText.includes('service unavailable') ||
      combinedText.includes('bad gateway') ||
      combinedText.includes('gateway timeout') ||
      combinedText.includes('overloaded') ||
      combinedText.includes('cloudflare') ||
      combinedText.includes('certificate') ||
      combinedText.includes('err_tls') ||
      combinedText.includes('ssl routines') ||
      combinedText.includes('self-signed') ||
      combinedText.includes('self signed') ||
      combinedText.includes('eai_again') ||
      combinedText.includes('enotfound');

    if (isServerUnavailable) {
      let networkCause: NetworkFailureCause = 'GATEWAY_ERROR';
      let causeKey: RetriableCauseConfig = 'gateway_error';

      // Dissect specific network failure cause:
      if (
        combinedText.includes('econnreset') ||
        combinedText.includes('econnaborted') ||
        combinedText.includes('socket hang up') ||
        combinedText.includes('epipe') ||
        combinedText.includes('und_err_socket')
      ) {
        networkCause = 'CONNECTION_RESET';
        causeKey = 'connection_reset';
      } else if (
        statusCode === 504 ||
        statusCode === 408 ||
        combinedText.includes('etimedout') ||
        combinedText.includes('esockettimedout') ||
        combinedText.includes('timed out') || // Bun TimeoutError wording (see isServerUnavailable)
        combinedText.includes('aborterror') ||
        combinedText.includes('gateway timeout') ||
        (combinedText.includes('timeout') && !combinedText.includes('rate'))
      ) {
        networkCause = 'NETWORK_TIMEOUT';
        causeKey = 'network_timeout';
      } else if (
        combinedText.includes('eai_again') ||
        combinedText.includes('enotfound')
      ) {
        networkCause = 'DNS_ERROR';
        causeKey = 'dns_error';
      } else if (
        statusCode === 500 ||
        combinedText.includes('internal server error')
      ) {
        networkCause = 'SERVER_INTERNAL_ERROR';
        causeKey = 'server_internal_error';
      } else {
        networkCause = 'GATEWAY_ERROR';
        causeKey = 'gateway_error';
      }

      // Permanent 5xx (501/505/.../511) are deterministic on this candidate:
      // they may fail over, but never burn the in-place ladder on a re-dial.
      const inPlaceAllowed =
        isCauseInPlaceRetriable(causeKey) &&
        !(statusCode !== undefined && PERMANENT_SERVER_STATUSES.has(statusCode));

      // Host-level connection failure: the provider's baseUrl itself is
      // unreachable (DNS / TCP refused / TLS handshake), so EVERY model behind
      // it is equally down, on every credential. Wider than model, but still
      // only statistical evidence — one DNS blip must never hard-trip a whole
      // provider (the ladder's threshold absorbs single blips).
      const hostLevelFailure =
        networkCause === 'DNS_ERROR' ||
        combinedText.includes('econnrefused') ||
        combinedText.includes('certificate') ||
        combinedText.includes('err_tls') ||
        combinedText.includes('ssl routines') ||
        combinedText.includes('self-signed') ||
        combinedText.includes('self signed');

      return {
        category: 'SERVICE_UNAVAILABLE',
        networkCause,
        statusCode: statusCode || 503,
        isRetriable: true,
        isInPlaceRetriable: inPlaceAllowed,
        shouldTripBreaker: true,
        hardTrip: false,
        minCooldownMs: defaultInitialCooldown,
        // A stated wait keeps this class whatever status carried it — 503 is an
        // unavailable endpoint, and the 408/425 that state one have the endpoint
        // (or the client's own upload) as their radius, not one credential — but
        // the number the provider gave must not evaporate: the in-place sleep
        // reads `retryAfterSeconds` and waits what was asked, and the manager
        // turns it into a cooldown floor instead of a class change.
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        reason: `Upstream network jitter [${networkCause}, status ${statusCode || 'N/A'}]: ${rawMessage.slice(0, 150)}`,
        reasonCode: 'breaker.network',
        reasonParams: { cause: networkCause, status: statusCode || 'N/A', message: rawMessage.slice(0, 150) },
        // Key-independent: the upstream itself is failing. Model-endpoint
        // evidence (5xx / timeout / reset) cools this model on every credential;
        // host-level evidence cools the whole provider.
        ...(hostLevelFailure ? hostScoped() : scoped('model')),
        rawError: error,
      };
    }

    // -------------------------------------------------------------
    // 6. UNKNOWN / Generic Error — counted, model_credential-scoped. Deliberately still
    // here: 403 (permission) and 404/410 (dead model address) are REAL "this
    // model × credential cannot serve" signals — cooling the tuple lets selection route
    // around them — but they never widen to provider_credential/model: another model
    // may serve fine on the same key. Everything else is unclassifiable.
    // -------------------------------------------------------------
    const addressFault = statusCode === 404 || statusCode === 410;
    const reason =
      statusCode === 403
        ? `Forbidden (403) for model '${modelId}' (Provider: ${provider}): ${rawMessage.slice(0, 150)}`
        : addressFault
          ? `Model address not found (${statusCode}) for '${modelId}' (Provider: ${provider}): ${rawMessage.slice(0, 150)}`
          : `Unknown upstream error: ${rawMessage.slice(0, 150)}`;
    return {
      category: 'UNKNOWN',
      networkCause: 'UNKNOWN',
      statusCode,
      isRetriable: true,
      isInPlaceRetriable: false,
      shouldTripBreaker: true,
      hardTrip: false,
      minCooldownMs: defaultInitialCooldown,
      reason,
      reasonCode: 'breaker.unknown',
      reasonParams: { message: rawMessage.slice(0, 150) },
      // Decision 6 last bullet: an UNCLASSIFIED failure cools only its own
      // model × credential tuple ("under-cool rather than over-cool; retry naturally validates
      // siblings"). A real outage still reaches every tuple of the model
      // through SERVICE_UNAVAILABLE above, which is where network causes land.
      ...scoped('model_credential'),
      rawError: error,
    };
  }
}

/**
 * The classifier's fixed disposition table — the read-only reference the console
 * renders at /admin/breaker-rules (ADR-0004 §1). Co-located with classify() so a
 * behavior edit and its descriptor move together; classifier-taxonomy.test.ts
 * pins EVERY entry to the real classify() output (the anti-drift guard — this is
 * a summary of behavior, never a second implementation of it). Order = evaluation
 * precedence: 401/402/429 are claimed before the request-fault 4xx bucket, which
 * is claimed before 5xx/network, which is claimed before the UNKNOWN fallback.
 *
 * `defaultScope` is the radius a rule's `auto` resolves to WHEN ATTRIBUTED; a
 * chain-less diagnosis carries no tripScope and degenerates to the model sentinel
 * (the host-level provider exception travels with or without attribution).
 */
export const CLASSIFIER_TAXONOMY: readonly ClassifierTaxonomyEntry[] = [
  {
    category: 'QUOTA_EXHAUSTED',
    defaultScope: 'provider_credential',
    disposition: 'hard_trip',
    countingToggle: false,
    governedBy: 'trip.quota',
  },
  {
    category: 'AUTHENTICATION_ERROR',
    defaultScope: 'provider_credential',
    disposition: 'hard_trip',
    countingToggle: false,
    governedBy: 'trip.auth',
    marksSuspect: true,
  },
  {
    category: 'RATE_LIMITED',
    defaultScope: 'model_credential',
    disposition: 'counted',
    countingToggle: false,
    governedBy: 'trip.rateLimit',
    providerCredentialScope: 'provider_credential',
    conditionalHardTrip: true,
  },
  {
    category: 'CLIENT_ERROR',
    defaultScope: 'model',
    disposition: 'ignored',
    countingToggle: true,
    governedBy: 'counting.clientErrors',
  },
  {
    category: 'SERVICE_UNAVAILABLE',
    defaultScope: 'model',
    disposition: 'counted',
    countingToggle: true,
    governedBy: 'counting.serverErrors',
    hostScope: 'provider',
  },
  {
    category: 'UNKNOWN',
    defaultScope: 'model_credential',
    disposition: 'counted',
    countingToggle: true,
    governedBy: 'counting.unknownErrors',
  },
];


