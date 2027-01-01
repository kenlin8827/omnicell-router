import path from 'node:path';
import type { CanonicalRequest, CanonicalResponse, StreamEvent, InputItem, MessageItem } from '../ir/types.js';
import { EffortSource, ExecutionResult, ReasoningEffort, EFFORT_LADDER, RoutingDecision, TierLevel, TIER_RANK, COST_MODE_TIER_CEILING, clampTierToCeiling, matchEffortToSupport, effortFromThinkingBudget, modelSupportsEfforts, type EffortMap, type CriteriaProfile } from '../types/router.js';
import { ModelRegistration, RouterConfig } from '../config/types.js';
import { PromptOptimizer } from './prompt-optimizer.js';
import { repairToolCallPairing } from './tool-pairing.js';
import { applyCompression, compressionTraceOf, type CompressionTrace } from '../compression/index.js';
import { compactCrossProtocolContext, crossProtocolContextBudget, estimateInputTokens, usesGatewayContextBudget } from '../compression/cross-protocol.js';
import { RouterEngine, routingModeForceTier } from '../router/index.js';
import { declaresJsonContract, hasToolsOrSchema, prefixBytesOf } from '../router/request-traits.js';
import {
  capabilitySkipCode,
  degradeUnsupportedMediaForModel,
  evaluateModelCapability,
  extractRequestCapabilities,
  filterCapableModels,
  formatCapabilityList,
  isMediaOnlyMismatch,
  mergeCapabilities,
  type CapabilityAtom,
  type RequestCapabilities,
} from '../router/capability-match.js';
import {
  getRouteEntryStore,
  routeEntriesGate,
  promptHashOf,
  normalizePrompt,
  JUDGE_CONFIDENT_THRESHOLD,
} from '../router/route-entries.js';
import { scanDirectives, scrubWireDirectives, applyTierDirectives, applyEffortDirectives, type DirectiveScan } from './directives.js';
import { directivesGate } from './directive-gate.js';
import { streamingPosture } from './streaming-posture.js';
import {
  DEFAULT_FAILOVER_WINDOW_MS,
  DEFAULT_INPLACE_RETRY_BACKOFF_MS,
  DEFAULT_INPLACE_RETRY_BUDGET_MS,
  DEFAULT_INPLACE_RETRY_JITTER_MS,
  DEFAULT_INPLACE_RETRY_MAX_ATTEMPTS,
  DEFAULT_RETRY_TOTAL_BUDGET_MS,
  DEFAULT_JUDGE_ADOPT_THRESHOLD,
  DEFAULT_JUDGE_EFFORT_FLOOR,
  DEFAULT_ROUTING_CAPABILITY_MEDIA_FALLBACK,
  DEFAULT_ROUTING_CAPABILITY_PIN_SWITCH,
  DEFAULT_ROUTING_EFFORT_FALLBACK,
  TRACE_RING_CAPACITY,
} from '../config/defaults.js';
import { appendRoutingLedger } from '../router/routing-ledger.js';
import { SchemaAssertion } from '../validator/schema-assertion.js';
import { FallbackContextBuilder } from '../validator/parser.js';
import { ProviderRegistry, type AttemptEgress } from '../providers/registry.js';
import { resolveModel } from '../providers/model-resolution.js';
import { pickDialWire, pickDialWireDecision, type StructuralSkip } from '../providers/dial-wire.js';
import type { WireKind } from '../providers/wire.js';
import { applyEffortMap } from '../providers/member-match.js';
import { comparePriceBucket } from '../providers/price-order.js';
import { FinOpsTracker } from '../metrics/finops-tracker.js';
import { protocolForWire } from '../providers/vocabulary.js';
import { canonicalProtocol } from '../providers/protocol.js';
import { IrUnsupportedError } from '../ir/errors.js';
import { withDialContext } from '../ir/validate.js';
import { clampMaxOutputTokens, fitAnthropicMaxTokens } from '../ir/generation-limit.js';
import { planSystemPlacement, systemPlacementFor } from '../ir/system-placement.js';
import { planCacheMarkers } from '../ir/cache-markers.js';
import { degradedToolResultParts } from '../ir/adapters/tool-error.js';
import { stripSignedResponseForChat, droppedPortableChatTools, foldedReasoningSummaries } from '../ir/portable-chat-compat.js';
import { streamErrorHttpStatus } from '../ir/stream-error-classification.js';
import { stripForeignSignatureResponse } from '../ir/signature-issuer.js';
import { stripResponsesControlsForNonResponses } from '../ir/responses-controls.js';
import { stripForeignOpaqueState } from '../ir/opaque-state.js';
import { NativeChainStore } from '../native-chain/store.js';
import { attachNativeChain } from '../native-chain/chain.js';
import { copyInputItems, draftFromResponse } from '../native-chain/visible.js';
import { nativeChainCanonicalJson, nativeChainEnabled, nativeChainScopeOf, sha256Hex } from '../native-chain/scope.js';
import type {
  NativeChainNode,
  NativeChainOutcome,
  NativeChainResult,
  NativeChainScope,
} from '../native-chain/types.js';
import { isCompactionTrigger } from '../session/resp-store.js';

import { computeRequestCost } from '../metrics/request-cost.js';
import {
  getRateLimiter,
  credentialSubject,
  credentialModelSubject,
  apiKeySubject,
  UPSTREAM_THROTTLE_DEFAULT_COOLDOWN_MS,
  formatLimitState,
  type Countable,
} from '../ratelimit/rate-limiter.js';

/**
 * A cap-override decision pending ledger emission (orchestrator pool gate):
 * recorded only AFTER the breaker gate confirms the call actually proceeds.
 */
interface ForcedPassRecord {
  subject: string;
  rule: string;
  limitedBy: Countable;
  limit: number;
  used: number;
  retryAfterMs: number;
  /** Always present at construction (limitSubject existing implies limitPrefix) —
   *  optional only because TS cannot see that derivation link. */
  keyHashPrefix?: string;
  note: string;
  noteCode: RateLimitNoteCode;
}
import { recordRateLimitEvent, type RateLimitNoteCode } from '../ratelimit/event-log.js';
import { NO_TURN, turnFamilyOf, hasUserPromptWithoutTrailingToolResult, type TurnIdentity } from '../capture/turn-boundary.js';
import { isCompactionHandover } from '../capture/compaction-handover.js';
import {
  CLIENT_HINT_HEADER,
  CLIENT_IDENTITY_HEADERS,
  clientFamiliesOf,
  clientFamilyOf,
  UNKNOWN_CLIENT_FAMILY_ID,
} from '../utils/client-families.js';
import { resolveCriteriaProfile } from '../router/work-profile.js';

/**
 * One inbound request's identity plus its WRITE-TIME turn boundary. `turn` is
 * allocated once, after the final session binding and before the first event;
 * every capture/emitter/trace consumer copies the same object.
 */
interface RequestIdentity {
  requestId: string;
  clientRequestId?: string;
  turn: TurnIdentity;
}
import { classifyRequestPurpose, type RequestPurposeVerdict } from '../session/session-purpose.js';
import { SessionManager, SessionResolveResult, UTILITY_SESSION_PREFIX, type ConversationSession } from '../session/session-manager.js';
import { getEnvPaths } from '../config/env.js';
import { TraceTracker } from '../trace/tracker.js';
import { CaptureRecorder } from '../capture/recorder.js';
import type { CaptureKeyIdentity } from '../capture/recorder.js';
import { SessionSnapshotStore } from '../snapshot/store.js';
import { snapshotRequestViewOf } from '../snapshot/view.js';
import { UpstreamEventContext } from '../observability/upstream-events.js';
import type { StreamRelay, StreamRoutingFacts } from '../utils/stream-relay.js';
import { emitClientRequest, captureKeyIdentity, setClientExchangeContext, type CaptureClientRequest, type ClientExchangeContext } from '../observability/http-exchange.js';
import { resolveClientRequestId, mintRequestId } from '../observability/request-identity.js';
import { getWarnThrottle } from '../observability/warn-throttle.js';
import { recordFailureEvent } from '../observability/failure-events.js';
import { DIAGNOSTIC_ERROR_BODY_MAX_CHARS, redactUpstreamBody } from '../observability/upstream-body-redaction.js';
import { displayPromptText, firstDisplayText } from '../utils/client-envelope.js';
import { harnessProfileOf, type HarnessProfile } from '../utils/harness-profiles.js';
import {
  ActiveHealthProber,
  CircuitBreakerManager,
  ClientAbortedError,
  DEFAULT_MAX_RATE_LIMIT_WAIT_MS,
  ErrorClassifier,
  UpstreamError,
  isContextLengthExceededError,
} from '../resilience/index.js';
import type { FailureAttribution } from '../resilience/index.js';
import { retryAfterFromError } from '../utils/retry-after.js';
import { ModelAccessConfig, isModelAllowed, isModelAllowedInTiers } from '../auth/model-access.js';
import {
  DEFAULT_CREDENTIAL_AFFINITY_CACHE_TTL_MS,
  selectCredential,
  type CredentialSelection,
} from './credential-selection.js';


/**
 * Opaque-state restore plan produced for one candidate attempt. Only the
 * candidate that actually serves the turn is committed to the native-chain
 * store (after the final served candidate is selected).
 */
interface CandidateNativeChainPlan {
  scope: NativeChainScope;
  baseRevision: number;
  baseIncarnation?: number;
  baseNodes: NativeChainNode[];
  outcome: NativeChainOutcome;
  reason?: string;
  restoredItems: number;
  droppedNativeItems: number;
  committedCandidates: boolean;
  principalHash: string;
  sessionId: string;
}

export interface ProcessContext {
  clientIp?: string;
  headers?: Record<string, string | string[] | undefined>;
  /** Inbound wire that produced this request — recorded as session birth metadata. */
  wire?: 'openai-chat' | 'anthropic-messages' | 'openai-responses' | 'google-gemini';
  /**
   * Per-key model access policy (from the validated client API key). When set,
   * every candidate model entering the execution pool is filtered through it —
   * this is what keeps `auto` routing, tier escalation and failover from ever
   * serving a model the key is not allowed to use. Undefined = unrestricted.
   */
  modelAccess?: ModelAccessConfig;
  /**
   * Raw Fastify request, used by the capture pipeline to record the inbound
   * request event (method / url / sanitized headers / body) synchronously
   * at process() entry — independent of any response. Optional so legacy
   * callers and unit tests can pass plain headers without a request object.
   */
  fastifyRequest?: import('fastify').FastifyRequest;
  /**
   * Transport observation for non-Fastify entry points (the MITM
   * ingress-proxy interceptor): the ORIGINAL client request line + headers.
   * Ignored when `fastifyRequest` is present; recorded into the capture's
   * inbound http-exchange exactly like the Fastify transport.
   */
  clientRequest?: CaptureClientRequest;
  /**
   * In-process key identity for entry points that authenticate OUTSIDE the
   * Fastify preHandler (gateway-driven completions bound to a console-picked
   * API key). Capture, trace and rate-limit attribution read it first;
   * Fastify and MITM transports leave it undefined and resolve from the request.
   * `id` + `name` only — the token never reaches this context.
   */
  clientKey?: CaptureKeyIdentity;
  /**
   * Hands the client-exchange context to entry points with no Fastify
   * response lifecycle (the MITM interceptor), so THEY can finalize the
   * capture's client-response event when the raw response finishes.
   * Fastify paths finalize inside the Fastify transport adapter's terminal
   * sends instead and never provide this callback.
   */
  onClientExchange?: (ctx: ClientExchangeContext) => void;
  /**
   * The response SHAPE the surface actually writes (client `stream === true`
   * after the C-3 normalization, or `streaming.client.mode: always`). The
   * surface owns that decision — the orchestrator only records it on the
   * trace's request block, so the console can tag the inbound side without
   * re-deriving the posture. Absent on non-chat entry points = not streamed.
   */
  clientStream?: boolean;
  /**
   * Parsed client-protocol body, used only for the inbound capture event.
   * Session identity and execution keep using the scrubbed IR snapshot.
   */
  clientBody?: unknown;
  /**
   * Surface-owned retention policy for the protocol-native chain snapshot.
   * A retention veto (Responses `store:false`) or a gateway-owned previous
   * response chain disables snapshot use for the turn.
   */
  nativeChain?: { retention?: boolean; previousResponseId?: boolean };
  /**
   * Transport's own "the client is gone" probe (ADR-0040). The gateway keeps
   * draining the upstream after a client disconnect (the response is already
   * committed), so a turn can COMPLETE upstream while nobody received it. This
   * probe lets the snapshot plane record such a turn as `aborted` instead of
   * `completed`, so a half-delivered answer is never presented as finished to a
   * later reader or another client. Absent = the transport has no such signal
   * (in-process/tests), which reads as "client still there".
   */
  isClientGone?: () => boolean;
  /**
   * STICKY variant of {@link isClientGone} (ADR-0040): "did the client leave at
   * some point DURING this turn". Read after the upstream drained, where a
   * currently-closed socket can no longer tell a mid-stream departure from a
   * keep-alive teardown. When present it is authoritative for the snapshot
   * outcome; otherwise `isClientGone` is used.
   */
  didClientLeave?: () => boolean;
  /**
   * Client abort signal (client disconnect → cancel upstream). When the client
   * leaves, the turn's upstream dial is ABORTED instead of drained: providers
   * stop generating when the connection closes, so tearing it down is the
   * API-level cancel that keeps long-reasoning spend bounded. An aborted turn
   * never retries, never fails over, never records breaker failures — the
   * provider did not fail, and re-dialing would re-spend on an answer nobody
   * reads. Zero accounting: an aborted turn records usage {0,0} by design
   * (ADR-0057 §5 — the snapshot plane records the conversation fact, not a
   * billing fact), and the usage block on the success path is unreachable.
   * Absent = the transport
   * offers no signal and the legacy drain-for-usage behavior applies.
   */
  signal?: AbortSignal;
}

/** Key attribution: the in-process binding wins, else the request's authInfo. */
const keyIdentityOf = (ctx?: ProcessContext): CaptureKeyIdentity | undefined =>
  ctx?.clientKey ?? captureKeyIdentity(ctx?.fastifyRequest ?? ctx?.clientRequest);

/**
 * A pause shorter than this reads as normal streaming rhythm; at or above it
 * the screen is visibly frozen. Defines what the stall ratio counts.
 */
const PERCEIVED_STALL_MS = 1000;

/**
 * Accumulate-only relay for `streaming.upstream.mode: stream` on a turn whose
 * client wants JSON. The executor pool drains the upstream SSE body through
 * it, the registry accumulates the chunks into one `CanonicalResponse`,
 * and the surface then sends that JSON. Nothing reaches the client, so
 * `committed` is permanently false: in-place retries and failover stay legal
 * (re-issuing upstream duplicates no output the client has seen).
 */
/**
 * Upstream status code carried on an arbitrary thrown error, if any — `in`
 * narrowing instead of an unchecked cast, since `lastError` is untyped.
 */
function statusCodeOf(err: unknown): number | undefined {
  if (err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number') {
    return err.statusCode;
  }
  return undefined;
}

/** The wait the upstream STATED on the failing call, if it named one. */
function retryAfterSecondsOf(err: unknown): number | undefined {
  return retryAfterFromError(err);
}

/**
 * Gateway-authored error for an exhausted candidate pool. The upstream
 * verdict (402/401/429/5xx) is the GATEWAY's routing state, never the
 * client's problem: agent clients auto-retry 429 but hard-stop on 402, so
 * forwarding an upstream "insufficient balance" wastes models that are
 * still healthy. Two shapes:
 *   - `remaining` non-empty → status 429 when the failure class is
 *     routing-fixable (the client's own backoff retry re-peeks the pool and
 *     lands on a healthy model); other classes keep their truthful status
 *     (a 400 is the request's fault — retries cannot fix it);
 *   - `remaining` empty → truthful status, operator-directed message
 *     (breaker cooldowns are 12h for quota — retrying now cannot help).
 * `remaining` is computed by the caller with a FRESH peek, so trips that
 * happened during the run itself are counted.
 */
function routeExhaustedError(
  routeLabel: string,
  failoverPath: string[],
  lastErr: unknown,
  remaining: ModelRegistration[],
  earliestWaitSeconds?: number,
  suppressRetryAfter = false
): Error {
  const attemptedPath = failoverPath.join(' → ') || 'none attempted';
  const lastMsg = lastErr instanceof Error ? lastErr.message : 'unknown';
  if (remaining.length > 0) {
    const status = statusCodeOf(lastErr) ?? 0;
    const routingFixable = [401, 402, 429].includes(status) || status >= 500;
    return Object.assign(
      new Error(
        `Route exhausted after ${failoverPath.length} candidate(s) on ${routeLabel} (${attemptedPath}) — last upstream error: ${lastMsg}. ${remaining.length} model(s) on this route are still available; a retry routes to one of them automatically.`
      ),
      { statusCode: routingFixable ? 429 : (statusCodeOf(lastErr) ?? 502) }
    );
  }
  const status = statusCodeOf(lastErr) ?? 502;
  const statedWait = suppressRetryAfter ? undefined : (earliestWaitSeconds ?? retryAfterSecondsOf(lastErr));
  return Object.assign(
    new Error(
      `No model on ${routeLabel} could serve this request (tried: ${attemptedPath}) — last upstream error: ${lastMsg}. If models are cooling down, clear the cooldowns in the console breaker panel or add credentials; otherwise check the upstream error above.`
    ),
    {
      statusCode: status,
      // Hand the upstream's own wait to the client instead of discarding it: an
      // agent loop that receives `Retry-After` sleeps exactly that long and
      // retries, which is how a request survives a queue longer than our
      // in-place budget WITHOUT the gateway pinning a socket for it. Only when
      // nothing else is left (`remaining` empty) — with a healthy alternative
      // the retry should go NOW, and a 30 s header would delay a call that
      // could already succeed. RFC 9110 §10.2.3 scopes the field to 503/429.
      ...(statedWait !== undefined && (status === 429 || status === 503)
        ? { retryAfterSeconds: statedWait }
        : {}),
    }
  );
}

const UPSTREAM_SINK_RELAY: StreamRelay = {
  stageRouting: () => { },
  onChunk: () => { },
  get committed() {
    return false;
  },
};

/**
 * True when a streamed chunk puts something on the user's screen: assistant
 * text, a tool-call fragment, or reasoning/thinking text. Role-only openers,
 * finish_reason frames and the trailing usage frame leave the screen unchanged,
 * so they must NOT count as progress — otherwise a silent 8-second pause
 * between two real chunks would be papered over by the frames arriving inside
 * it, which is precisely the stall time this metric exists to expose.
 *
 * Reasoning counts because the relay forwards it VERBATIM (stream-relay.ts —
 * "thinking still streams to the client"). Leaving it out charged a reasoning
 * model's whole thinking phase as one giant pause, so the figure measured the
 * effort setting instead of a freeze. Both wire spellings are accepted: the
 * OpenAI-compatible `reasoning_content` convention the catalog declares, and
 * OpenRouter's plain `reasoning` string delta.
 */
function hasVisibleOutput(event: StreamEvent): boolean {
  if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
    return event.text.length > 0;
  }
  if (event.type === 'response.reasoning.delta' || event.type === 'response.reasoning_summary.delta') {
    return event.text.length > 0;
  }
  if (event.type === 'response.function_call.arguments.delta') return event.argumentsDelta.length > 0;
  return event.type === 'response.output_item.added' && event.item.type === 'tool_call';
}

function responseMessageText(response: CanonicalResponse | null | undefined): string {
  if (!response) return '';
  return response.output.map((item) => item.type === 'message'
    ? item.content.map((part) => part.type === 'text' || part.type === 'refusal' ? part.text : '').join('')
    : '').join('');
}

function messageText(message: MessageItem | undefined): string {
  if (!message) return '';
  return message.content.map((part) =>
    part.type === 'text' || part.type === 'refusal' ? part.text : ''
  ).filter(Boolean).join(' ');
}

function lastUserMessage(input: readonly InputItem[]): MessageItem | undefined {
  for (let index = input.length - 1; index >= 0; index--) {
    const item = input[index]!;
    if (item.type === 'message' && item.role === 'user') return item;
  }
  return undefined;
}

const effortOf = (request: CanonicalRequest): ReasoningEffort | undefined => request.reasoning?.effort;

function setEffort(request: CanonicalRequest, effort: ReasoningEffort): void {
  request.reasoning = { ...request.reasoning, effort };
}

/**
 * Has the model's registration EXPLICITLY declared "no level control"? That is
 * `supportedReasoningEfforts: []` — the shape `effortLadderFor` emits for a
 * catalog toggle / always-on row. It is deliberately distinct from `undefined`
 * (nothing declared — the legacy "model handles effort internally" case, which
 * still clamps to `none`). A level the model cannot honour is never sent for a
 * declared-empty model, so writing `'none'` back would put a positive
 * thinking-off on the wire that no client asked for.
 */
function isDeclaredNoControl(supported: readonly ReasoningEffort[] | undefined): boolean {
  return Array.isArray(supported) && supported.length === 0;
}

/**
 * The model DECLARES a level table that does not include `none`. Thinking-off
 * is then INEXPRESSIBLE for it: the official APIs answer HTTP 400 to
 * `reasoning_effort: 'none'` / `thinkingBudget: 0` on such models (OpenAI
 * documents this for `gpt-5` / `gpt-6-astra`; Gemini forbids disabling
 * thinking on 3.x+), and the vendor's own default governs instead. So `none`
 * must never reach the wire — the honest move is to OMIT the field.
 *
 * Distinct from the other two shapes: `[]` = no level control at all;
 * `undefined` = nothing declared (the legacy clamp to `none` still applies).
 */
function declaresLadderWithoutNone(supported: readonly ReasoningEffort[] | undefined): boolean {
  return Array.isArray(supported) && supported.length > 0 && !supported.includes('none');
}

/**
 * Pull a non-sensitive subset of inbound headers for the trace's
 * `clientHeaders` field. Three categories:
 *   - user-agent / accept-language — client fingerprint.
 *   - clientRequestId (x-request-id / x-trace-id / x-correlation-id /
 *     request-id / traceparent) — the caller's correlation value, NOT a
 *     credential and never a key. Authorization / x-api-key / cookies /
 *     anything else are intentionally omitted (raw headers carry API keys).
 *     Fastify surfaces headers as
 * `string | string[] | undefined`; arrays collapse to their first value to
 * keep the field scalar. Returns undefined when nothing matched so the
 * trace stays compact for the common no-headers path.
 */

/**
 * Pull the upstream target host from an inbound header map. On the MITM
 * ingress-proxy path this is the ORIGINAL destination (the API host the
 * client dialed — `clientRequest.headers.host` survives TLS termination),
 * which pins bare-name model resolution to the right provider. The native
 * /v1 path is deliberately excluded from this call: there `headers.host` is
 * whatever the client SENT, so a forged Host must not steer resolution.
 * Handles Fastify's `string | string[] | undefined` header surface and case
 * variants.
 */
function pickHeaderHost(
  headers?: Record<string, string | string[] | undefined>
): string | undefined {
  if (!headers) return undefined;
  const raw = headers.host ?? headers.Host;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw[0];
  return undefined;
}

/**
 * First string value of an inbound header (Fastify's surface allows arrays
 * and both case spellings). Display path only — nothing here steers routing.
 */
function pickHeaderValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const raw = headers[name] ?? headers[name.toLowerCase()];
  const v = Array.isArray(raw) ? raw[0] : raw;
  const s = typeof v === 'string' ? v.trim() : '';
  return s || undefined;
}

/**
 * Self-declared client identity for family classification: `x-ocr-client`
 * wins; otherwise the vendor IDE identity header (`CLIENT_IDENTITY_HEADERS`)
 * whose value the family table recognizes — WorkBuddy's agent CLI strips the
 * User-Agent from its model fetch but sends `X-IDE-Type` / `X-IDE-Name` on
 * every call. A value the table does not recognize is kept as the last resort
 * (the fingerprint layer then falls back to the User-Agent). Display-only,
 * never an identity (ADR-0002).
 */
function clientHintOf(
  headers: Record<string, string | string[] | undefined> | undefined
): string | undefined {
  const declared = pickHeaderValue(headers, CLIENT_HINT_HEADER);
  if (declared) return declared;
  let fallback: string | undefined;
  for (const name of CLIENT_IDENTITY_HEADERS) {
    const value = pickHeaderValue(headers, name);
    if (!value) continue;
    if (clientFamilyOf(value).id !== UNKNOWN_CLIENT_FAMILY_ID) return value;
    fallback ??= value;
  }
  return fallback;
}

/**
 * Self-declared human prompt (envelope layer 0): a client that KNOWS which
 * bytes are the human turn states them here instead of asking the gateway to
 * infer it from markup. Adopted verbatim, so a harness whose envelope shape
 * is unguessable is still titled correctly without a profile.
 *
 * Display-only and spoofable by whoever sends it — the value never reaches
 * routing, capture bodies or the upstream request, so the cost of a forged
 * header is one wrong session title.
 */
const PROMPT_HINT_HEADER = 'x-ocr-prompt-hint';

/**
 * Envelope resolution inputs for ONE request: the harness profile scoped from
 * the User-Agent (ADR-0025's vocabulary rung) and the self-declared prompt
 * (the declared-prompt rung, authoritative). Resolved once per request on the
 * display path.
 */
interface EnvelopeHints {
  readonly profile?: HarnessProfile;
  readonly declaredPrompt?: string;
}

/** Display cap every identification aid uses (title, per-turn summary, snippet). */
const DISPLAY_CAP_CHARS = 200;

/** Clip to the display cap with an ellipsis (already-normalized input). */
function clipDisplayText(text: string): string {
  return text.length <= DISPLAY_CAP_CHARS ? text : text.slice(0, DISPLAY_CAP_CHARS - 1) + '…';
}

function envelopeHintsOf(
  headers: Record<string, string | string[] | undefined> | undefined
): EnvelopeHints {
  const declared = pickHeaderValue(headers, PROMPT_HINT_HEADER);
  return {
    profile: harnessProfileOf(pickHeaderValue(headers, 'user-agent')),
    // Declared text is the human's own words: whitespace is flattened for the
    // one-line surfaces, never stripped of markup or truncated mid-tag.
    declaredPrompt: declared ? clipDisplayText(declared.replace(/\s+/g, ' ').trim()) || undefined : undefined,
  };
}

/**
 * Non-sensitive client-identification subset of the inbound headers. The
 * self-declared hint is read because a browser webview strips a script-set
 * `User-Agent` on `fetch` (the hint identifies the console playground), and
 * WorkBuddy's agent CLI strips the UA from its model fetch (the hint is its
 * `X-IDE-Type` / `X-IDE-Name` identity) — see `utils/client-families.ts`.
 * Display-only: the family it produces is never an identity or routing input
 * (ADR-0002).
 */
function extractClientHeaders(
  headers?: Record<string, string | string[] | undefined>
): { userAgent?: string; acceptLanguage?: string; clientRequestId?: string; clientHint?: string } | undefined {
  if (!headers) return undefined;
  const pick = (key: string): string | undefined => {
    const v = headers[key] ?? headers[key.toLowerCase()];
    if (v === undefined) return undefined;
    if (Array.isArray(v)) return v[0];
    return v;
  };
  const ua = pick('user-agent');
  const al = pick('accept-language');
  const rid = resolveClientRequestId({ headers }).clientRequestId;
  const hint = clientHintOf(headers);
  if (ua === undefined && al === undefined && rid === undefined && hint === undefined) return undefined;
  return {
    ...(ua !== undefined ? { userAgent: ua } : {}),
    ...(al !== undefined ? { acceptLanguage: al } : {}),
    ...(rid !== undefined ? { clientRequestId: rid } : {}),
    ...(hint !== undefined ? { clientHint: hint } : {}),
  };
}

/**
 * Trace-scope id for a helper call that could not attach to an existing
 * conversation. Request-scoped by construction: it never joins the session
 * map, the snapshot tree or the ratchet.
 */
function utilitySession(requestId: string): SessionResolveResult {
  const id = `${UTILITY_SESSION_PREFIX}${requestId.replace(/^req_/, '')}`;
  return { sessionId: id, lookupType: 'request_scope', rootSessionId: id, agentRole: 'main' };
}

export class PipelineOrchestrator {
  private config: RouterConfig;
  private registry: ProviderRegistry;
  private tracker: FinOpsTracker;
  private sessionManager: SessionManager;
  private traceTracker: TraceTracker;
  private captureRecorder: CaptureRecorder;
  private snapshotStore: SessionSnapshotStore;
  private nativeChainStore: NativeChainStore;
  private healthProber?: ActiveHealthProber;

  constructor(
    config: RouterConfig,
    registry: ProviderRegistry,
    tracker: FinOpsTracker,
    sessionManager?: SessionManager
  ) {
    this.config = config;
    this.registry = registry;
    this.tracker = tracker;
    // Session continuity state (anchors + conversation keys) rides a
    // per-environment snapshot so a gateway restart no longer splits
    // zero-header clients. The file holds content hashes only — no plaintext.
    this.sessionManager =
      sessionManager ||
      new SessionManager(config.session, path.join(getEnvPaths().dataDir, 'sessions.json'));
    this.traceTracker = new TraceTracker(TRACE_RING_CAPACITY, config.tracePersist);
    this.captureRecorder = new CaptureRecorder(config.requestCapture);
    // Session-snapshot handoff plane (ADR-0038) — separate from capture: an
    // incremental, semantic transcript written for conversation MOVES, not a
    // byte-faithful debug log.
    this.snapshotStore = new SessionSnapshotStore(config.sessionSnapshots);
    const nc = config.nativeChain;
    this.nativeChainStore = new NativeChainStore({
      ...(nc?.ttlDays !== undefined ? { ttlMs: nc.ttlDays * 24 * 60 * 60 * 1000 } : {}),
      ...(nc?.maxTotalMB !== undefined ? { maxTotalBytes: nc.maxTotalMB * 1024 * 1024 } : {}),
      ...(nc?.maxMemoryMB !== undefined ? { maxMemoryBytes: nc.maxMemoryMB * 1024 * 1024 } : {}),
      ...(nc?.memorySessions !== undefined ? { memorySessions: nc.memorySessions } : {}),
      ...(nc?.maxDiskSessions !== undefined ? { maxDiskSessions: nc.maxDiskSessions } : {}),
      ...(nc?.maxSessionMB !== undefined ? { maxSessionBytes: nc.maxSessionMB * 1024 * 1024 } : {}),
      ...(nc?.maxScopeMB !== undefined ? { maxScopeBytes: nc.maxScopeMB * 1024 * 1024 } : {}),
      ...(nc?.maxScopeNodes !== undefined ? { maxScopeNodes: nc.maxScopeNodes } : {}),
    });

    if (config.circuitBreaker?.activeProbing?.enabled) {
      this.healthProber = new ActiveHealthProber(
        this.registry.getCircuitBreakerManager(),
        {
          getModel: (modelId) => this.registry.getModel(modelId),
          getCredentialChain: (name) => this.registry.getCredentialChain(name),
          // Registry.execute's 5th positional argument is `relay`; the prober
          // contract's 5th is the probe AbortSignal. Forward explicitly.
          execute: (request, model, upstreamEventContext, credentialKeyHashPrefix, signal) =>
            this.registry.execute(
              request,
              model,
              upstreamEventContext as UpstreamEventContext | undefined,
              credentialKeyHashPrefix,
              undefined,
              undefined,
              undefined,
              signal
            ),
        },
        config.circuitBreaker.activeProbing.intervalMs
      );
    }
  }

  public getTracker(): FinOpsTracker {
    return this.tracker;
  }

  public getSessionManager(): SessionManager {
    return this.sessionManager;
  }

  public getTraceTracker(): TraceTracker {
    return this.traceTracker;
  }

  public getCaptureRecorder(): CaptureRecorder {
    return this.captureRecorder;
  }

  public getSnapshotStore(): SessionSnapshotStore {
    return this.snapshotStore;
  }

  public getNativeChainStore(): NativeChainStore {
    return this.nativeChainStore;
  }

  public getRegistry(): ProviderRegistry {
    return this.registry;
  }

  public getCircuitBreakerManager(): CircuitBreakerManager {
    return this.registry.getCircuitBreakerManager();
  }

  /**
   * The pool a model serves from, derived from its HOME tier — the single-tier
   * question "is this pinned model still config-intended?". A model with no
   * home tier serves from NO pool (empty list): every pool filters it out, so
   * a pin on it is config-evicted and falls through to the ordinary
   * replacement path. Callers must not treat the empty list as "tier down";
   * that judgement belongs to `getModelForTier`.
   */
  private poolOfHomedModel(model: ModelRegistration): ModelRegistration[] {
    return model.tier ? this.registry.getCandidateModelsForTier(model.tier, false) : [];
  }

  /**
   * Auto-request routing with the experience table in front of the judge
   * (ADR-0011): an entry hit short-circuits the judge entirely — the table IS a
   * prior judgment. Explicit request tiers (`forceTier`) and the global
   * routing mode's tier pin (`modeTier`) skip the table: both are
   * deterministic decisions by definition. A table miss falls through to the
   * judge, then the plus default tier (ADR-0001 §2b).
   *
   * `context.criteriaProfile` (ADR-0001 §4a) scopes the LEARNED rows this
   * lookup may hit: a judge-learned row belongs to the variant that earned it
   * and is served only while the request resolves to that variant, so
   * switching `routing.auto.workProfile` stops serving judgments made under
   * another ladder instead of replaying them (the judge's decision cache is
   * namespaced per variant for the same reason). A `human` row carries no
   * variant and answers every one of them.
   */
  private async routeAutoDecision(
    request: CanonicalRequest,
    decisionCapture: UpstreamEventContext | undefined,
    sessionId: string,
    promptHash: string | undefined,
    modeTier: TierLevel | undefined,
    context: {
      isPrimary: boolean;
      turnIndex: number | null;
      sessionTier?: TierLevel;
      /** Resolved judge criteria variant (ADR-0001 §4a). */
      criteriaProfile: CriteriaProfile;
    },
  ): Promise<RoutingDecision> {
    const gate = routeEntriesGate();
    if (
      context.isPrimary &&
      gate.enabled !== false &&
      promptHash &&
      !request.routerOptions?.forceTier &&
      !modeTier
    ) {
      const entry = getRouteEntryStore().hit(promptHash, sessionId, context.criteriaProfile);
      if (entry) {
        // The entry's effort is part of the experience; a client-explicit
        // effort always outranks it.
        if (entry.effort && effortOf(request) === undefined) {
          setEffort(request, entry.effort);
        }
        appendRoutingLedger({
          kind: 'entry_hit',
          sessionId,
          promptHash,
          detail: {
            tier: entry.tier,
            source: entry.source,
            hits: entry.hitCount,
            ...(entry.criteriaProfile ? { criteriaProfile: entry.criteriaProfile } : {}),
          },
        });
        return {
          targetTier: entry.tier,
          confidence: entry.confidence,
          reason: `Experience table hit — this prompt previously served at ${entry.tier}`,
          reasonCode: 'entry.hit',
          reasonParams: {
            tier: entry.tier,
            source: entry.source,
            hits: entry.hitCount,
            ...(entry.criteriaProfile ? { criteriaProfile: entry.criteriaProfile } : {}),
          },
          needsSchemaValidation: declaresJsonContract(request),
          isPrimary: true,
          decisionSource: 'route_entry',
        };
      }
    }
    return RouterEngine.routeAsync(
      request,
      this.config.judge,
      this.registry,
      this.config.systemone?.defaultModel,
      // Archive label for the decision wire, present only while capture is on.
      // The conversation id itself is `sessionId` above; the decision exchange
      // copies it onto events and does not own the session.
      decisionCapture,
      // Failure attribution: judge wire failures land in the failure_events
      // ledger tagged with THIS conversation, whatever the capture switch.
      sessionId,
      modeTier,
      this.config.routing,
      {
        isPrimary: context.isPrimary,
        turnIndex: context.turnIndex,
        sessionTier: context.sessionTier,
        judgeAdoptThreshold: this.config.judge?.adoptThreshold,
        criteriaProfile: context.criteriaProfile,
      },
    );
  }

  public startProber(): void {
    if (this.healthProber) this.healthProber.start();
  }

  public stopProber(): void {
    if (this.healthProber) this.healthProber.stop();
  }

  /** The health prober's CLAMPED sweep interval (0 when probing is off). */
  public getProberIntervalMs(): number {
    return this.healthProber?.getIntervalMs() ?? 0;
  }

  /** One-shot allocation of the write-time turn identity (ADR-0024). */
  private allocateTurn(sessionId: string, request: CanonicalRequest, keyId?: string): TurnIdentity {
    // Retained traces seed the counter for sessions that predate the scoped
    // snapshot; the scoped counter itself is authoritative once present.
    const seed = this.traceTracker
      .getTracesBySession(sessionId)
      .reduce((max, t) => Math.max(max, t.turnIndex ?? 0), 0);
    // The boundary baseline is per conversation STREAM, identified by the
    // declared instructions: one session id carries interleaved streams (title
    // namer, security monitor, the agent loop) whose message counts are
    // unrelated, and one shared baseline let a 2-message side call reset the
    // agent's count (ADR-0024 amendment).
    const a = this.sessionManager.allocateTurnIndex(
      sessionId, request.input, seed, keyId, turnFamilyOf(request),
    );
    return {
      turnIndex: a.turnIndex,
      isPromptStart: a.isPromptStart,
      turnDecision: a.turnDecision,
    };
  }

  /**
   * Public entry point. The admission gate scrubs the chain once, resolves
   * the conversation and allocates its turn, before anything else. The rest
   * of the pipeline uses that scrubbed request and that session. Capture,
   * when on, copies the id into the audit log. When it is off, no context
   * is built and no event is written. Captured headers are sanitized
   * (credential values masked in observability/http-exchange.ts).
   */
  public async process(
    request: CanonicalRequest,
    context?: ProcessContext,
    /**
     * Progressive-output relay (see utils/stream-relay). Offered by a transport
     * that can flush SSE bytes as they arrive. The orchestrator USES it only
     * where streaming is legal — same candidate pool, no schema-assertion
     * cascade, a wire with a streaming executor, mock mode off — and silently
     * leaves it unused otherwise, which is always safe because nothing has been
     * written to the client before the first forwarded chunk.
     */
    relay?: StreamRelay
  ): Promise<ExecutionResult> {
    const captureEnabled = this.captureRecorder.isEnabled();

    // Request identity (ADR-0021), minted ONCE per request:
    //   - `requestId` — the record key / console row id (ours);
    //   - `clientRequestId` — the caller's correlation value (optional, may
    //     repeat across requests; correlation only, never a key).
    // Headers come from the transport that owns the transport: the Fastify transport
    // reads its own request, the MITM transport the original clientRequest headers,
    // then plain `headers` (in-process/test callers).
    const admissionHeaders =
      context?.headers ?? context?.clientRequest?.headers ?? context?.fastifyRequest?.headers;
    const clientRequest = admissionHeaders ? resolveClientRequestId({ headers: admissionHeaders }) : {};
    const turnIdentity: RequestIdentity = {
      requestId: mintRequestId(),
      ...(clientRequest.clientRequestId ? { clientRequestId: clientRequest.clientRequestId } : {}),
      turn: NO_TURN,
    };

    // Conversation identity is the admission gate's job. Cold-start ids carry
    // fresh entropy, so this resolve is the only one for the request;
    // processInternal reuses it. Capture copies the id onto events and does
    // not resolve a second one.
    const gate = directivesGate();
    const normalizedMessages = PromptOptimizer.normalizeMessages(request);
    const snapshotScan = scanDirectives(
      normalizedMessages,
      gate.enabled ? gate.prefix : null,
      request.instructions,
    );
    if (
      snapshotScan.droppedMessages > 0 &&
      !snapshotScan.input.some((item) => item.type === 'message' && item.role === 'user')
    ) {
      throw Object.assign(
        new Error(`Empty prompt — ${gate.prefix}* directives were the only content in the request`),
        { statusCode: 400 }
      );
    }
    const snapshotRequest: CanonicalRequest = {
      ...request,
      input: snapshotScan.input,
      ...(request.instructions !== undefined ? { instructions: snapshotScan.instructions } : {}),
    };
    // A name the gateway will not serve is not a conversation. These throws
    // happen before the session resolve, so a 404 or a policy 403 does not
    // allocate a turn or claim a session.
    const addressed = this.resolveAddressedModel(snapshotRequest, context);
    const keyIdentity = keyIdentityOf(context);
    const admissionRef = SessionManager.clientRefOf(snapshotRequest);
    // Helper calls (compaction, titles, classification) are not conversation
    // turns: they may attach to an EXISTING session for trace correlation but
    // never mint one, allocate a turn, touch the ratchet or bind credentials.
    // The family is resolved ONCE here and reused for both the purpose
    // templates and the routing judge's criteria variant (ADR-0001 §4a) — two
    // readings of one fingerprint must never disagree.
    const clientFamily = clientFamiliesOf([{
      hint: clientHintOf(admissionHeaders),
      userAgent: pickHeaderValue(admissionHeaders, 'user-agent'),
    }])[0]?.id;
    const purpose = classifyRequestPurpose(
      snapshotRequest,
      admissionHeaders,
      clientFamily
    );
    const preResolvedSession = purpose.stateful
      ? this.sessionManager.resolveSessionId(snapshotRequest, {
        keyId: keyIdentity?.id,
        headers: admissionHeaders,
        clientRef: admissionRef ?? undefined,
      })
      : this.sessionManager.resolveExistingSessionId(snapshotRequest, {
        keyId: keyIdentity?.id,
        headers: admissionHeaders,
        clientRef: admissionRef ?? undefined,
      }) ?? utilitySession(turnIdentity.requestId);
    const admissionSessionId = preResolvedSession.sessionId;
    // ADR-0024: one turn boundary, after the session is bound, before any
    // event. Retries, failover and the decision exchange copy it. A helper
    // call has no turn.
    turnIdentity.turn = purpose.stateful
      ? this.allocateTurn(admissionSessionId, snapshotRequest, preResolvedSession.keyId)
      : NO_TURN;

    let upstreamEventContext: UpstreamEventContext | undefined;
    if (captureEnabled) {
      // Content-addressed regroup key for the archive only. Not a session id.
      const conversationKey = SessionManager.conversationKey(
        snapshotRequest.input || [],
        keyIdentity?.id
      ) ?? undefined;
      // CLIENT REQUEST event fires synchronously here — independent of any
      // response. Even if the upstream call hangs / times out / the handler
      // throws, the client request event is already on disk.
      // (CLIENT RESPONSE event is emitted by the transport adapter that
      // owns this exchange: the Fastify transport finalizes at its terminal send
      // using the ctx attached back onto req; the MITM interceptor uses the
      // ctx handed to it via onClientExchange.)
      const clientExchangeCtx = emitClientRequest({
        recorder: this.captureRecorder,
        req: context?.fastifyRequest ?? context?.clientRequest,
        apiKey: keyIdentity,
        body: scrubWireDirectives(
          context?.clientBody ?? snapshotRequest,
          gate.enabled ? gate.prefix : null
        ),
        sessionId: admissionSessionId,
        clientRequestId: turnIdentity.clientRequestId,
        requestId: turnIdentity.requestId,
        model: request.model || 'auto',
        conversationKey,
        turn: turnIdentity.turn,
      });
      if (context?.fastifyRequest) {
        setClientExchangeContext(context.fastifyRequest, clientExchangeCtx);
      } else if (context?.onClientExchange) {
        context.onClientExchange(clientExchangeCtx);
      }
      upstreamEventContext = new UpstreamEventContext({
        recorder: this.captureRecorder,
        sessionId: admissionSessionId,
        clientRequestId: turnIdentity.clientRequestId,
        requestId: turnIdentity.requestId,
        model: request.model || 'auto',
        // Key attribution: the Fastify transport carries authInfo (attached by the
        // auth preHandler); MITM / master-key transports resolve to undefined and
        // their events simply omit the field — same as before this existed.
        apiKey: keyIdentity,
        conversationKey,
        turn: turnIdentity.turn,
      });
    }

    // Provider call transport (streaming.upstream.mode — ADR-0008 §1):
    //   buffered → never hand a relay to the executor pool (the historical
    //              `streaming.enabled: false` rollback);
    //   stream   → hand the wire a relay even when the CLIENT wants JSON, so
    //              the upstream SSE reader runs and the accumulator builds the
    //              response. The sink never writes a byte, so `committed` stays
    //              false and retries/failover remain legal;
    //   follow   → the client's own relay (or none) — historical behavior.
    const upstreamRelay = this.resolveUpstreamRelay(relay);
    try {
      return await this.processInternal(
        snapshotRequest,
        snapshotScan,
        addressed,
        context,
        preResolvedSession,
        upstreamEventContext,
        turnIdentity,
        purpose,
        upstreamRelay,
        clientFamily
      );
    } catch (err) {
      // ABORT SEAM (ADR-0040): the request threw before the success path could
      // record it. Record it as terminated with its reason so the transcript does
      // not silently lose where a conversation was interrupted. `processInternal`
      // records on the success path itself, so this only fires on a throw.
      if (this.snapshotStore.isEnabled() && purpose.stateful) {
        const committed = upstreamRelay?.committed === true;
        const clientGone = this.isClientAborted(context);
        const outcome = committed ? 'aborted' : 'failed';
        const reason: 'client-abort' | 'upstream-error' | 'client-native-error' = clientGone
          ? 'client-abort'
          : statusCodeOf(err) !== undefined && statusCodeOf(err)! < 500 && statusCodeOf(err)! >= 400
            ? 'client-native-error'
            : 'upstream-error';
        this.snapshotStore.recordTurn({
          sessionId: admissionSessionId,
          apiKeyId: keyIdentity?.id ?? '',
          turnIndex: turnIdentity.turn.turnIndex,
          requestId: turnIdentity.requestId,
          ts: Date.now(),
          servedModel: '',
          outcome,
          abortReason: reason,
          request: snapshotRequestViewOf(snapshotRequest),
          response: {
            status: outcome === 'aborted' ? 'incomplete' : 'failed',
            reason,
            // A committed abort already streamed a fragment to the client; that
            // fragment is NOT this turn's output (the pipeline never got it back
            // on this path), so the stored output is empty and `partialChars`
            // stays 0 — the console says "interrupted" from `outcome`, not from
            // a fabricated fragment.
            output: [],
            usage: { inputTokens: 0, outputTokens: 0 },
            partialChars: committed ? undefined : 0,
          },
        });
      }
      throw err;
    }
  }

  /**
   * Did the CLIENT disconnect for this request? Best-effort, from the transport's
   * socket state: `destroyed` on the raw request with the readable side not
   * ended is the signature of a peer that hung up mid-response. Absent transport
   * (in-process callers / tests) always reads as "not gone" — the turn is then
   * attributed to the upstream, which is the honest default when we cannot tell.
   */
  private isClientAborted(context?: ProcessContext): boolean {
    try {
      if (context?.isClientGone?.() === true) return true;
      // The abort signal IS the disconnect fact when the transport owns a
      // controller for it (it aborts only on a client leave, never on its own
      // timeouts — those have their own error paths).
      if (context?.signal?.aborted === true) return true;
      const raw = context?.fastifyRequest?.raw;
      return raw !== undefined && raw.destroyed === true && raw.readableEnded === false;
    } catch {
      return false;
    }
  }

  /**
   * Apply `streaming.upstream.mode` to the surface-supplied relay. The sink
   * relay is a module constant: it carries no per-request state (it forwards
   * nothing and never commits), so one instance serves every accumulated
   * turn.
   */
  private resolveUpstreamRelay(relay: StreamRelay | undefined): StreamRelay | undefined {
    const mode = streamingPosture().upstream;
    if (mode === 'buffered') return undefined;
    if (relay) return relay;
    return mode === 'stream' ? UPSTREAM_SINK_RELAY : undefined;
  }

  /**
   * Names the model the client addressed — the execution-side consumer of
   * `resolveModel` (the pure, draw-free ladder lives there, shared with
   * every other reader). Applies the mutations the name implies (forceTier,
   * variant rewrite + effort pin) and enforces the key's model policy for an
   * explicitly named model. Does not resolve a session.
   */
  private resolveAddressedModel(
    request: CanonicalRequest,
    context: ProcessContext | undefined,
  ): { explicitModel?: ModelRegistration; variantUsed?: string; comboId?: string; isAutoRoute: boolean } {
    let explicitModel: ModelRegistration | undefined;
    let variantUsed: string | undefined;
    const upstreamHost = pickHeaderHost(context?.clientRequest?.headers);
    const resolved = resolveModel(request.model, this.registry, {
      // Provider pinning reads ONLY the MITM transport's clientRequest headers:
      // after TLS termination its `host` is the ORIGINAL host the client
      // dialed. The native /v1 path passes nothing because its `Host` header
      // is client-controlled.
      upstreamHost,
    });
    if (resolved.kind === 'error') {
      throw Object.assign(new Error(resolved.message), { statusCode: resolved.statusCode });
    }
    switch (resolved.kind) {
      case 'tier':
        request.routerOptions = { ...request.routerOptions, forceTier: resolved.tier };
        break;
      case 'registered':
        // Exact-model pass-through: route to exactly this model — not merely
        // its tier. Resilience is preserved (same-model retry + credential
        // re-spread); the model itself is never substituted (ADR-0014).
        explicitModel = resolved.model;
        request.routerOptions = { ...request.routerOptions, forceTier: resolved.model.tier };
        break;
      case 'legacy': {
        // Bare upstream name: prefer the first policy-admissible hit when
        // multiple providers expose the same upstream name (preserving the
        // existing 403 error message when none is allowed).
        let chosen = resolved.model;
        if (
          context?.modelAccess &&
          !isModelAllowedInTiers(chosen.id, context.modelAccess, this.registry.tiersOf(chosen))
        ) {
          const hits = this.registry.getModelsByUpstreamName(request.model.trim(), upstreamHost);
          const allowedHit = hits.find((hit) =>
            isModelAllowedInTiers(hit.id, context.modelAccess, this.registry.tiersOf(hit))
          );
          if (allowedHit) chosen = allowedHit;
        }
        explicitModel = chosen;
        request.routerOptions = { ...request.routerOptions, forceTier: chosen.tier };
        break;
      }
      case 'variant':
        // Variant request: route to the BASE model exactly and pin the
        // variant's effort as if the client had asked for that level. The
        // variant choice outranks any client-sent `reasoning_effort`.
        explicitModel = resolved.model;
        variantUsed = resolved.variantId;
        setEffort(request, resolved.effort);
        request.model = resolved.model.id;
        request.routerOptions = { ...request.routerOptions, forceTier: resolved.model.tier };
        break;
      case 'combo':
      case 'auto':
      case 'unresolved':
        break;
    }
    const origin = request.responsesCompactionOrigin;
    if (origin && (resolved.kind === 'auto' || resolved.kind === 'tier')) {
      explicitModel = this.registry.getModel(origin.model);
      if (!explicitModel || (resolved.kind === 'tier' && !this.registry.tiersOf(explicitModel).includes(resolved.tier))) {
        throw new IrUnsupportedError('compaction_origin', 'The original Responses deployment is unavailable for this route.');
      }
    }
    const comboId = resolved.kind === 'combo' ? resolved.comboId : undefined;

    // An explicitly named model outside the key's model policy fails loud
    // here (HTTP routes entry-check this too; direct orchestrator callers
    // might not). The model's FULL membership set is passed so TIER-level
    // entries match the execution pool filter.
    if (
      explicitModel &&
      context?.modelAccess &&
      !isModelAllowedInTiers(explicitModel.id, context.modelAccess, this.registry.tiersOf(explicitModel))
    ) {
      throw Object.assign(
        new Error(`API key model policy denies model '${explicitModel.id}'`),
        { statusCode: 403 }
      );
    }
    return {
      explicitModel,
      variantUsed,
      comboId,
      isAutoRoute: resolved.kind === 'auto' || resolved.kind === 'unresolved',
    };
  }

  /**
   * Routing and execution after admission. The request is already scrubbed,
   * the addressed model is already accepted, and the session and turn
   * already exist. A rejected request never reaches this function.
   */
  private async processInternal(
    request: CanonicalRequest,
    directiveScan: DirectiveScan,
    addressed: { explicitModel?: ModelRegistration; variantUsed?: string; comboId?: string; isAutoRoute: boolean },
    context: ProcessContext | undefined,
    preResolvedSession: SessionResolveResult,
    upstreamEventContext: UpstreamEventContext | undefined,
    turnIdentity: RequestIdentity,
    purpose: RequestPurposeVerdict,
    relay?: StreamRelay,
    /** Resolved client family id — the routing judge's criteria HINT (ADR-0001 §4a). */
    clientFamily?: string
  ): Promise<ExecutionResult> {
    const clientRequestId = turnIdentity.clientRequestId;
    const requestId = turnIdentity.requestId;
    const startTime = Date.now();

    // Admission already scrubbed this request (ADR-0011). Routing mutates the copy.
    const normalizedRequest = request;
    const directivePrefix = directivesGate().prefix;

    const { explicitModel, variantUsed, comboId } = addressed;

    // 1B. Global routing mode (config.routing.mode) — cost/quality pin the tier
    // for auto/tier-alias requests; explicit client choices always win. The pin
    // rides as a dedicated routing input, NOT `routerOptions.forceTier`:
    // `forceTier` is the CLIENT-authored contract (never cascaded, never
    // escaped), while a mode pin is server policy and still gains the
    // structured-output quality floor (ADR-0001 §1–§2).
    const modeTier = routingModeForceTier(
      addressed.isAutoRoute ? 'auto' : normalizedRequest.model,
      normalizedRequest.routerOptions,
      this.config.routing?.mode
    );
    // cost mode's failure policy: 'to_fallback_tier' (default) lets a failing
    // LITE lead escalate, but every escalation target is clamped to the shared
    // COST_MODE_TIER_CEILING (plus); 'never' is a hard lite pin. Read per
    // request so the knob hot-applies like the rest of `routing`.
    const costEscalation =
      this.config.routing?.costEscalation === 'never' ? 'never' : 'to_fallback_tier';
    // Cost mode's tier-INTERIOR policy (ADR-0001 §2): inside every pool this
    // request touches, the cheapest priced member leads and the failover chain
    // walks ascending price. Smart/quality keep the operator's declared order
    // (weights ARE the quality statement; price-sorting pro would turn quality
    // mode into "cheapest pro"). Server policy only: explicit models, client
    // forceTier and tier aliases resolve modeTier undefined, so a client's
    // choice is never price-redirected.
    const costOrder = modeTier === 'lite';

    // 2. The admission gate resolved this conversation and allocated its turn.
    // clientRef is read again only so the trace row names the ref that was bound.
    const clientRef = SessionManager.clientRefOf(normalizedRequest);
    const sessionId = preResolvedSession.sessionId;
    // Scoped operations (ratchet, pins, turn counters, credential affinity)
    // must carry the id's API-key scope; the external id alone is ambiguous.
    const sessionKeyId = preResolvedSession.keyId;
    const requestTurn = turnIdentity.turn;

    // 2B. Snapshot canonical strings before pairing/compression. Session
    // anchors must describe the bytes the client sent, not a compressed or
    // repaired upstream projection. Serialization avoids a deep content clone.
    const fingerprintItems = SessionManager.serializeInput(normalizedRequest.input);
    const epochItems = SessionManager.serializeEpochInput(normalizedRequest.input);
    const epochRequestDigest = SessionManager.epochPrefixDigest(epochItems);
    const compressionEpoch = SessionManager.epochIdentityDigest(epochItems);
    const canTriggerEpochReset = hasUserPromptWithoutTrailingToolResult(normalizedRequest.input);

    // Resolve session-interaction mode before routing so a monotonic session
    // seeing a brand-new content epoch (client compaction or fresh topic on a
    // reused session id) re-evaluates tier from scratch instead of short-
    // circuiting as a continuation or staying locked at the old peak.
    const sessionMode: 'ratchet' | 'explicit' | 'bypass' | 'stateless' = !purpose.stateful
      ? 'stateless'
      : comboId
        ? 'bypass'
        : explicitModel || normalizedRequest.routerOptions?.forceTier || modeTier
          ? 'explicit'
          : 'ratchet';
    const capabilityEpochRevision = this.sessionManager.capabilityEpochRevision(sessionId, sessionKeyId);
    const isCapabilityEpochReset =
      purpose.stateful &&
      !comboId &&
      !explicitModel &&
      canTriggerEpochReset &&
      this.sessionManager.isContentEpochNew(sessionId, epochItems, sessionKeyId);
    const shouldResetRatchet = sessionMode === 'ratchet' && isCapabilityEpochReset;
    const turnCaps = extractRequestCapabilities(normalizedRequest);
    const priorEpochCaps: readonly CapabilityAtom[] | undefined =
      purpose.stateful && !comboId && !explicitModel && !isCapabilityEpochReset
        ? this.sessionManager.getSession(sessionId, sessionKeyId)?.requiredCapabilities
        : undefined;
    const effectiveCaps = mergeCapabilities(turnCaps, priorEpochCaps);
    // Cleared for a turn whose tier directive applied (below): ADR-0011 §5
    // precedence puts a manual tier choice above automatic cross-tier walks.
    let capabilityEscalationAllowed =
      !explicitModel &&
      !comboId &&
      !normalizedRequest.routerOptions?.forceTier &&
      (modeTier === undefined || (modeTier === 'lite' && costEscalation !== 'never')) &&
      (this.config.retry?.failover?.tierCrossPolicy ?? 'allow_escalate') === 'allow_escalate';
    const capabilityMaxTier: TierLevel | undefined =
      modeTier === 'lite' ? COST_MODE_TIER_CEILING : undefined;
    const capabilityAllowedTiers: readonly TierLevel[] | undefined =
      this.config.routing?.auto?.allowedTiers;
    const wireAdmits = !this.registry.isMockMode
      ? (model: ModelRegistration) =>
          pickDialWireDecision(
            model.protocols ?? (model.wire ? [model.wire] : undefined),
            context?.wire,
            normalizedRequest,
            model,
          ).admitted !== false
      : undefined;
    const findCapableForPool = (startTier: TierLevel) => {
      const healthyFound = this.registry.findCapableModelsAcrossTiers(startTier, effectiveCaps, {
        healthyOnly: true,
        costOrder,
        maxTier: capabilityMaxTier,
        allowedTiers: capabilityAllowedTiers,
        sameTierOnly: !capabilityEscalationAllowed,
        modelAccess: context?.modelAccess,
      });
      if (healthyFound?.escalated) {
        const sameTierAny = this.registry.findCapableModelsAcrossTiers(startTier, effectiveCaps, {
          healthyOnly: false,
          costOrder,
          sameTierOnly: true,
          modelAccess: context?.modelAccess,
        });
        if (sameTierAny) return sameTierAny;
      }
      return healthyFound;
    };
    const isBareAuto =
      addressed.isAutoRoute ||
      !normalizedRequest.model?.trim() ||
      normalizedRequest.model.trim() === 'auto';
    const admittedByModelAccess = (m: ModelRegistration, fallbackTier: TierLevel): boolean => {
      const policy = context?.modelAccess;
      if (!policy) return true;
      const tiers = this.registry.tiersOf(m);
      return tiers.length > 0
        ? isModelAllowedInTiers(m.id, policy, tiers)
        : isModelAllowed(m.id, policy, fallbackTier);
    };
    const widenBareAutoPool = (targetTier: TierLevel): ModelRegistration[] => {
      const policy = context?.modelAccess;
      if (!policy) return [];
      const rank = TIER_RANK;
      const targetRank = rank[targetTier] ?? 9;
      const allowedTierSet =
        capabilityAllowedTiers && capabilityAllowedTiers.length > 0
          ? new Set<TierLevel>(capabilityAllowedTiers)
          : undefined;
      const tiersForSort = (m: ModelRegistration): readonly TierLevel[] => {
        const claimed = this.registry.tiersOf(m) as readonly TierLevel[];
        if (claimed.length > 0) return claimed;
        return m.tier ? [m.tier] : [];
      };
      const minDist = (m: ModelRegistration): number => {
        const ts = tiersForSort(m);
        if (ts.length === 0) return Number.MAX_SAFE_INTEGER;
        let best = Number.MAX_SAFE_INTEGER;
        for (const t of ts) {
          const d = Math.abs((rank[t] ?? 9) - targetRank);
          if (d < best) best = d;
        }
        return best;
      };
      const minRank = (m: ModelRegistration): number => {
        const ts = tiersForSort(m);
        if (ts.length === 0) return Number.MAX_SAFE_INTEGER;
        let best = Number.MAX_SAFE_INTEGER;
        for (const t of ts) {
          const r = rank[t] ?? Number.MAX_SAFE_INTEGER;
          if (r < best) best = r;
        }
        return best;
      };
      const inAllowedSet = (m: ModelRegistration): number => {
        if (!allowedTierSet) return 0;
        const ts = tiersForSort(m);
        return ts.some((t) => allowedTierSet.has(t)) ? 0 : 1;
      };
      const isPooled = (m: ModelRegistration): number =>
        this.registry.tiersOf(m).length > 0 || m.tier !== undefined ? 0 : 1;
      const isHealthy = (m: ModelRegistration): number =>
        this.registry.modelAvailable(m).available ? 0 : 1;

      return this.registry
        .getAllModels()
        .filter(
          (m) =>
            m.wire !== 'systemone' &&
            !this.registry.isExcludedByTierPolicy(m) &&
            isModelAllowedInTiers(m.id, policy, this.registry.tiersOf(m)),
        )
        .sort(
          (a, b) =>
            inAllowedSet(a) - inAllowedSet(b) ||
            isPooled(a) - isPooled(b) ||
            isHealthy(a) - isHealthy(b) ||
            (costOrder ? comparePriceBucket(a, b) : 0) ||
            minDist(a) - minDist(b) ||
            minRank(a) - minRank(b),
        );
    };
    const pickTierRepresentative = (tier: TierLevel, consumePick: boolean): ModelRegistration => {
      if (!context?.modelAccess) {
        if (!consumePick) {
          const pool = this.registry.getCandidateModelsForTier(tier, true, { costOrder, capabilities: effectiveCaps });
          if (pool.length > 0) return pool[0];
          const anyPool = this.registry.getCandidateModelsForTier(tier, false, { costOrder, capabilities: effectiveCaps });
          if (anyPool.length > 0) return anyPool[0];
        }
        return this.registry.getModelForTier(tier, true, costOrder, effectiveCaps);
      }
      for (const healthyOnly of [true, false]) {
        const candidates = this.registry
          .getCandidateModelsForTier(tier, healthyOnly, { costOrder })
          .filter((m) => admittedByModelAccess(m, tier));
        if (candidates.length === 0) continue;
        const filtered = filterCapableModels(candidates, effectiveCaps);
        const slice =
          filtered.primaryPool.length > 0
            ? filtered.primaryPool
            : !effectiveCaps.hasHardRequirements
              ? candidates
              : filtered.eligible;
        if (slice.length > 0) {
          return consumePick
            ? this.registry.pickLeader(tier, slice, costOrder, effectiveCaps.fingerprint || undefined)
            : slice[0]!;
        }
      }
      if (isBareAuto && !explicitModel && !comboId) {
        const widened = widenBareAutoPool(tier);
        if (widened.length > 0) {
          const wf = filterCapableModels(widened, effectiveCaps);
          return (wf.primaryPool[0] ?? wf.eligible[0] ?? widened[0])!;
        }
      }
      return this.registry.getModelForTier(tier, true, costOrder, effectiveCaps);
    };
    const compactionHandoverPrompt =
      requestTurn.turnDecision === 'compaction_handover' ||
      (shouldResetRatchet && isCompactionHandover(normalizedRequest.input));

    // Native-chain snapshot source of truth: the client-visible chain exactly
    // as it arrived (after directive scrubbing, before tool-pair repair and
    // candidate compression). Cross-protocol snapshots only; same-protocol
    // traffic keeps its opaque state on the wire.
    const nativeClientInput = copyInputItems(normalizedRequest.input);
    const nativePrincipalHash = sha256Hex(
      `principal:${keyIdentityOf(context)?.id ?? preResolvedSession.keyId ?? 'anonymous'}`
    );
    const nativeDisabledReason = !purpose.stateful
      ? 'helper_request'
      : !context?.wire
        ? 'no_inbound_wire'
        : context.nativeChain?.previousResponseId || normalizedRequest.previousResponseId
          ? 'previous_response_id'
          : context.nativeChain?.retention === false
            ? 'store_false'
            : normalizedRequest.store === false
              ? 'store_false'
              : normalizedRequest.contextManagement
                ? 'context_management'
                : normalizedRequest.responsesCompact || normalizedRequest.input.some(isCompactionTrigger)
                  ? 'compaction_request'
                  : !sessionId
                    ? 'no_session'
                    : undefined;
    const nativeChainAllowed = nativeDisabledReason === undefined;

    // 2B'. Freeze the PRE-compression request for the snapshot handoff plane
    // (ADR-0038): the client-visible request before any candidate-only repair
    // or compression. A private clone the snapshot store owns — null when the
    // plane is off, so a disabled feature costs nothing on the hot path. Tool
    // pairing is applied per candidate and never enters this frozen view.
    const snapshotRequest = this.snapshotStore.isEnabled()
      ? snapshotRequestViewOf(normalizedRequest)
      : undefined;
    // Guards the ONE snapshot write for this request: the success path (§8B) and
    // the abort seam in `process()` are mutually exclusive. `process()` records an
    // `aborted`/`failed` record when this function THROWS (ADR-0040); the success
    // path records `completed` here. `snapshotRecorded` is set only by the success
    // path, which is why the abort seam can safely assume "a throw means nothing
    // was recorded yet".
    let snapshotRecorded = false;

    // 2C. Route-entry experience (ADR-0011). One normalized prompt hash feeds
    // the experience-table lookup and write. Directives were scrubbed above, so
    // a directive-bearing turn hashes exactly like its directive-free twin —
    // no double rows, no prefix drift.
    const routeGate = routeEntriesGate();
    const routeEntriesOn = routeGate.enabled !== false && purpose.stateful;
    const lastUserText = messageText(lastUserMessage(normalizedRequest.input)).trim();
    const normalizedPrompt = normalizePrompt(lastUserText);
    // A directive-only ("just continue") turn carries no prompt of its own:
    // hashing the previous user message would attribute this turn's outcome to
    // the OLD prompt and let it rewrite that prompt's experience row.
    // Compaction hand-over resumes open with client summary boilerplate, so
    // skip global route-entries lookup and write-back for them as well.
    const promptHash =
      routeEntriesOn && normalizedPrompt && !directiveScan.lastUserDropped && !compactionHandoverPrompt
        ? promptHashOf(normalizedPrompt)
        : undefined;

    // 2D. Directive audit: tokens outside the known vocabulary never act, but
    // they must not vanish silently either (a typo reads as "nothing
    // happened" otherwise). Known-but-inapplicable directives are ledgered
    // where their applicability is decided (the explicit-choice gate below).
    const directiveActions = directiveScan.effective.map((h) => h.action);
    for (const unk of directiveScan.unknown) {
      appendRoutingLedger({
        kind: 'directive_unknown',
        sessionId,
        promptHash,
        detail: { token: unk.token, role: unk.role },
      });
    }

    // 3. Automatic router (explicit choices -> experience table -> judge ->
    // plus default tier).
    // Combo requests bypass the judge entirely: the combo id IS the
    // explicit routing decision; targetTier here is a placeholder — the
    // executed member's real tier overwrites it after the pool run.
    //
    // ADR-0012 honesty snapshot: the CLIENT's wire value is captured before
    // ANY gateway injection (routeAutoDecision's entry hit, the judge
    // injection below, the `@ocr-effort-*` directive, model defaultEffort). The
    // local `requestedEffort` read later is the EFFECTIVE ask the machinery
    // served against; `effortSource` says whose ask it was.
    const clientEffort = effortOf(normalizedRequest);
    const turnIndex = requestTurn.turnIndex;
    const isPrimaryTurn = (requestTurn.isPromptStart || shouldResetRatchet) && turnIndex !== null;
    const sessionTier = shouldResetRatchet
      ? undefined
      : this.sessionManager.getSession(sessionId, sessionKeyId)?.maxTier;
    // ADR-0001 §4a: which criteria ladder the judge's tier question carries.
    // Resolved HERE because only this scope has both facts — the client family
    // (`process()` resolved it once) and the request shape (`turnCaps`). It
    // changes criteria TEXT only: the default tier, the adoption floor,
    // `allowedTiers` and every explicit choice above stay exactly as they were.
    const criteriaProfile = resolveCriteriaProfile(this.config.routing?.auto?.workProfile, {
      clientFamily,
      needsTools: turnCaps.needsTools,
    });
    const initialDecision: RoutingDecision = comboId
      ? {
        targetTier: 'plus',
        confidence: 1.0,
        reason: `Using custom combo '${comboId}' — your chosen models, no automatic routing`,
        reasonCode: 'combo',
        reasonParams: { combo: comboId },
        needsSchemaValidation: false,
        isPrimary: isPrimaryTurn,
        decisionSource: 'combo',
      }
      : await this.routeAutoDecision(normalizedRequest, upstreamEventContext, sessionId, promptHash, modeTier, {
        isPrimary: isPrimaryTurn,
        turnIndex,
        sessionTier,
        criteriaProfile,
      });

    // Explicit-model honesty: the engine's 'forced' code here reflects the
    // forceTier address resolution INJECTED from the named model's registration
    // (full id / variant / bare name) — the client named a model, not a tier.
    // The global mode pin never writes `forceTier` (it rides `modeTier` and
    // emits reasonCode 'mode'), so this rename stays client-authored only.
    // A dedicated code keeps the trace truthful: `tier` stays in params for
    // tooltips, but the console template carries no {tier} slot, so no tier
    // badge is ever inferred from a registration-table lookup.
    if (explicitModel && initialDecision.reasonCode === 'forced') {
      initialDecision.reasonCode = 'explicit.model';
      initialDecision.reason = `Explicit model '${explicitModel.id}' — routed to the named model, no tier judgment`;
      initialDecision.reasonParams = { model: explicitModel.id, ...(explicitModel.tier ? { tier: explicitModel.tier } : {}) };
    }

    // ADR-0012 §1 + ADR-0011 floor: judge-decided effort joins the request
    // exactly like a route-entry hit — only into an omitted field (the
    // judge is only ASKED when the client omitted it, so the guard is
    // belt-and-braces), and it is floored at `judge.effortFloor`.
    // Automatic machinery never strips thinking below that on its own; the
    // only lever below the floor is the user's own explicit effort request
    // (client field or directive).
    if (
      !comboId &&
      initialDecision.effort &&
      effortOf(normalizedRequest) === undefined &&
      (initialDecision.decisionSource === 'judge_prior' ||
        (initialDecision.decisionSource === 'default' &&
          (initialDecision.effortConfidence ?? 0) >=
            (this.config.judge?.adoptThreshold ?? DEFAULT_JUDGE_ADOPT_THRESHOLD)))
    ) {
      const floor = this.config.judge?.effortFloor ?? DEFAULT_JUDGE_EFFORT_FLOOR;
      const floorRank = EFFORT_LADDER.indexOf(floor);
      const servedEffort =
        EFFORT_LADDER.indexOf(initialDecision.effort) < floorRank ? floor : initialDecision.effort;
      setEffort(normalizedRequest, servedEffort);
      initialDecision.reasonParams = {
        ...(initialDecision.reasonParams ?? {}),
        effort: servedEffort,
        ...(initialDecision.effortConfidence !== undefined ? { effortConfidence: initialDecision.effortConfidence } : {}),
      };
      if (servedEffort !== initialDecision.effort) {
        // Floor clamp is the one silent-quality-loss risk in the judge effort
        // path — ledger it so the operator can see whose judgement landed.
        appendRoutingLedger({
          kind: 'effort_change',
          sessionId,
          promptHash,
          detail: {
            source: 'judge',
            baseline: 'floor',
            from: initialDecision.effort,
            to: servedEffort,
            floor,
          },
        });
      }
    }

    // Provenance (ADR-0012 §2): whoever first filled the field after the
    // snapshot owns the ask. The entry hit mutates the request INSIDE
    // routeAutoDecision; the judge injection lands just above.
    // Directive and model-default writes re-attribute at their own sites below.
    let effortSource: EffortSource | undefined =
      clientEffort !== undefined
        ? 'client'
        : effortOf(normalizedRequest) !== undefined
          ? initialDecision.decisionSource === 'route_entry'
            ? 'entry'
            : 'judge'
          : undefined;

    // 4. Apply Monotonic Session Ratchet — sessionMode was resolved before
    // routing (step 2B):
    // - 'ratchet'  : auto routing — full monotonic ratchet (upgrade allowed,
    //                downgrade intercepted, pin honored; released on new content epoch)
    // - 'explicit' : a client-authored choice — a named model, a forced tier
    //                (tier aliases / `router_options.forceTier`), or the global
    //                mode's tier pin (`modeTier`). Turn recorded, a higher
    //                proposal still escalates the ceiling, but the session
    //                NEVER rewrites the proposal and the pin is neither
    //                read nor followed — a forced lite must serve lite even
    //                mid-conversation at a plus peak (ADR-0014).
    // - 'bypass'   : combo — no pin read/write, no ceiling raise, the combo
    //                composition IS the decision
    // - 'stateless': a helper call (title / compaction / classification) —
    //                never a conversation turn: no ratchet, no pin, no
    //                credential binding, no experience-table write.
    let decision: RoutingDecision;
    let deferredResetModelId: string | undefined;
    let deferredEscalation: { tier: TierLevel; modelId: string; provider: string } | undefined;
    let deferredHistoryTier: TierLevel | undefined;
    let ratchetTouchedAt: number | undefined;
    let ratchetBornThisTurn = false;
    let wasPlaceholderSnapshot: ConversationSession | undefined;
    let ratchetApplied = false;
    let ratchetRewroteTier = false;
    let sessionRequestCount: number;
    const priorSessionActiveAt = this.sessionManager.getSession(sessionId, sessionKeyId)?.lastActiveAt;
    if (sessionMode === 'stateless') {
      decision = {
        ...initialDecision,
        sessionId,
        sessionRatchetApplied: false,
        sessionLookupType: preResolvedSession.lookupType,
      };
      sessionRequestCount = 0;
    } else if (sessionMode === 'bypass') {
      decision = { ...initialDecision, sessionId, sessionRatchetApplied: false, sessionLookupType: preResolvedSession.lookupType };
      // Bypass never mints a session entity, so getSession reads undefined
      // every turn and stamped every combo request #1 in the console's
      // request-detail table. Dedicated counter instead — display-only
      // bookkeeping, no pin/tier state (ADR-0002).
      sessionRequestCount = this.sessionManager.recordBypassTurn(sessionId, sessionKeyId);
    } else {
      // The birth pin IS served: ratchet turns serve it, and a forced-tier
      // turn follows a same-tier pin for KV affinity (below), so its pick is
      // real and may advance the strategy cursor. Only the stateless /
      // disabled branch throws its representative away — it must not consume
      // a pick, because the per-request chain head takes the one pick then.
      const ratchetConsumesPick = this.sessionManager.pinsModels();
      const ratchetResult = this.sessionManager.applyRatchet(
        sessionId,
        initialDecision,
        // Tier representative for session bookkeeping (pin birth). An
        // explicitly named model IS the representative of its own turn —
        // consulting the pool for it would hard-throw in a pool-less
        // deployment where no member list claims any registered model, even
        // though the request itself is directly callable by design. Bare
        // `auto` keeps resolving through the pool (its empty-pool throw is
        // the honest "add tier members" answer).
        // The representative also honours the request's `costOrder`: a cost-mode
        // session must be BORN on its cheapest member, since the birth pin is
        // what every later turn follows by KV affinity (ADR-0001 §2).
        (tier) => {
          if (explicitModel) return explicitModel;
          const found = effectiveCaps.hasHardRequirements
            ? findCapableForPool(tier)
            : null;
          if (found) {
            if (!ratchetConsumesPick) return found.primaryPool[0];
            return this.registry.pickLeader(found.tier, found.primaryPool, costOrder, effectiveCaps.fingerprint);
          }
          return pickTierRepresentative(tier, ratchetConsumesPick);
        },
        {
          allowIntercept: sessionMode === 'ratchet',
          resetRatchet: shouldResetRatchet,
          deferResetCommit: shouldResetRatchet,
          deferEscalationCommit: true,
          epochRequestDigest,
          keyId: sessionKeyId,
          parentSessionId: preResolvedSession.parentSessionId,
          rootSessionId: preResolvedSession.rootSessionId,
          agentId: preResolvedSession.agentId,
          parentAgentId: preResolvedSession.parentAgentId,
          agentRole: preResolvedSession.agentRole,
          ...(shouldResetRatchet ? { requiredCapabilities: undefined } : {}),
        }
      );
      decision = ratchetResult.finalDecision;
      deferredResetModelId = ratchetResult.deferredReset?.modelId;
      deferredEscalation = ratchetResult.deferredEscalation;
      deferredHistoryTier = ratchetResult.deferredHistoryTier;
      ratchetTouchedAt = ratchetResult.session.lastActiveAt;
      ratchetBornThisTurn = ratchetResult.bornThisTurn === true;
      wasPlaceholderSnapshot = ratchetResult.wasPlaceholderSnapshot;
      decision.sessionId = sessionId;
      decision.sessionRatchetApplied = ratchetResult.ratchetApplied;
      decision.sessionLookupType = preResolvedSession.lookupType;
      ratchetApplied = ratchetResult.ratchetApplied;
      // A rewrite (downgrade intercept, or sticky keeping its peak) makes the
      // served tier SESSION evidence, not this prompt's evidence: it must never
      // become a global RouteEntry row. A monotonic upgrade keeps the judge's
      // own proposed tier, so it stays writable.
      ratchetRewroteTier =
        ratchetResult.ratchetApplied &&
        ratchetResult.finalDecision.targetTier !== initialDecision.targetTier;
      sessionRequestCount = ratchetResult.session.requestCount;
      if (ratchetResult.ratchetReset) {
        appendRoutingLedger({
          kind: 'ratchet_reset',
          sessionId,
          promptHash,
          detail: {
            from: ratchetResult.finalDecision.reasonParams?.from,
            to: ratchetResult.finalDecision.reasonParams?.to,
            ...(ratchetResult.finalDecision.reasonParams?.fromModel
              ? { fromModel: ratchetResult.finalDecision.reasonParams.fromModel }
              : {}),
            ...(ratchetResult.finalDecision.reasonParams?.toModel
              ? { toModel: ratchetResult.finalDecision.reasonParams.toModel }
              : {}),
            ...(ratchetResult.finalDecision.reasonParams?.fromCapabilities !== undefined
              ? { fromCapabilities: ratchetResult.finalDecision.reasonParams.fromCapabilities }
              : {}),
            ...(ratchetResult.finalDecision.reasonParams?.toCapabilities !== undefined
              ? { toCapabilities: ratchetResult.finalDecision.reasonParams.toCapabilities }
              : {}),
          },
        });
      }
    }

    // Traces already recorded for this session (this turn's trace is written
    // in step 8). Read once: the birth title is re-stamped from them, and the
    // per-turn prompt summary needs the previous message count.
    const prevTraces = this.traceTracker.getTracesBySession(sessionId);

    // Envelope resolution inputs (display only): the harness vocabulary scoped
    // from this request's User-Agent and any self-declared prompt. Headers come
    // from whichever transport owns the exchange — same precedence as the trace
    // identity below (Fastify request, MITM client request, plain headers) —
    // and the result is resolved ONCE here for the title, the per-turn summary
    // and the route snippet.
    const envelopeHints = envelopeHintsOf(
      (context?.fastifyRequest?.headers ??
        context?.clientRequest?.headers ??
        context?.headers) as Record<string, string | string[] | undefined> | undefined
    );

    // Session title: the FIRST user message carrying human text, flattened and
    // capped like the capture preview (array content is joined, never dropped —
    // a multimodal opening message must still name the session). Client
    // metadata envelopes are skipped, not quoted: Cursor's agent opens with a
    // standalone `<timestamp>` message or a whole `<user_info>`/`<rules>`/…
    // context bundle, which would otherwise title the session with a clock
    // reading or an OS banner; Claude Code MIXES `<system-reminder>` + a
    // `/clear` record with the human prompt in ONE message (see
    // utils/client-envelope.ts for the four rules and
    // utils/harness-profiles.ts for the scoped vocabulary). Strict runs
    // first so an unrecognized envelope never outranks a later human turn in
    // the same request; only when the whole request carries no recognized
    // human text does the permissive pass keep a tag-only message (a prompt
    // that is itself markup) rather than naming the session nothing. Once
    // written, every later turn copies the birth value verbatim, so the trace
    // ring can evict the birth trace without blanking the console title.
    // Written to two places from this ONE value: the live entity
    // (attachOrigin, below) and the trace (step 8) — a row rebuilt from traces
    // alone has no entity at all.
    const firstUserSummary =
      // A declared prompt (layer 0) is authoritative and outranks inference on
      // every later turn too — but the frozen birth value still wins, because
      // the title is a birth attribute.
      prevTraces[0]?.request.firstUserSummary ??
      envelopeHints.declaredPrompt ??
      (() => {
        const userTexts: string[] = [];
        for (const item of normalizedRequest.input) {
          if (item.type !== 'message' || item.role !== 'user') continue;
          const raw = messageText(item);
          if (raw) userTexts.push(raw);
        }
        // Strict-then-permissive pass lives in the normalizer, shared with the
        // capture-session preview (one derivation, three surfaces).
        return firstDisplayText(userTexts, DISPLAY_CAP_CHARS, { profile: envelopeHints.profile });
      })();

    // Birth metadata: attach once per session (first-write-wins inside the
    // manager), recording the inbound wire, the layer that resolved the id,
    // the client ip and the first-message snippet for UI identification.
    if (purpose.stateful) {
      const bornSession = this.sessionManager.getSession(sessionId, sessionKeyId);
      if (bornSession && bornSession.requestCount === 1) {
        this.sessionManager.attachOrigin(
          sessionId,
          { wire: context?.wire, lookupType: preResolvedSession.lookupType },
          context?.clientIp,
          firstUserSummary,
          sessionKeyId
        );
      }
    }

    // 4A. Directives (`<prefix>tier-up` / `<prefix>tier-down`, ADR-0011
    // rewrite) — TIER axis. Deliberately
    // AFTER the ratchet: a directive is a per-turn override, so it must never
    // raise `session.maxTier` or re-pin the session (the turn is the signal's
    // scope). It is also the ONLY legal automatic-path downgrade. Explicit
    // client choices (named model / forced tier / combo) outrank a directive —
    // the client already decided — and say so in the ledger.
    // A directive is a per-turn USER override. It outranks SERVER policy (the
    // global mode tier pin) but never a client-authored choice (named model /
    // forced tier / combo). A mode-pin turn stays classified `explicit` for
    // ratchet/pin purposes (a cost pin must not be dragged up by the session
    // high-water mark, ADR-0014), yet its directive axes still apply —
    // otherwise cost/quality mode silently swallows the user's tier/effort
    // directives (ADR-0011).
    const modePinnedTurn =
      modeTier !== undefined &&
      !explicitModel &&
      !comboId &&
      normalizedRequest.routerOptions?.forceTier === undefined;
    const directivesApplicable = sessionMode === 'ratchet' || modePinnedTurn;
    const switchDirectiveApplicable =
      directivesApplicable ||
      (sessionMode === 'explicit' &&
        !explicitModel &&
        !comboId &&
        Boolean(normalizedRequest.routerOptions?.forceTier));
    const ignoredTokens = directiveScan.effective
      .filter((h) => !directivesApplicable && !(switchDirectiveApplicable && h.action === 'switch'))
      .map((h) => h.token);
    if (ignoredTokens.length > 0) {
      appendRoutingLedger({
        kind: 'directive_ignored',
        sessionId,
        promptHash,
        detail: { cause: 'explicit_choice', sessionMode, tokens: ignoredTokens },
      });
    }
    // `@ocr-continue` (ADR-0011 §4): a content-level directive with NO axis
    // overlay — its entire effect is the directive-only drop upstream (the
    // turn continues the previous assistant reply at the unchanged tier and
    // effort). Ledger it so a promptless turn stays auditable.
    if (directivesApplicable && directiveActions.includes('continue')) {
      appendRoutingLedger({
        kind: 'directive_applied',
        sessionId,
        promptHash,
        detail: { axis: 'continue', token: `${directivePrefix}continue`, changed: false },
      });
    }
    // `@ocr-switch` (ADR-0064): approves migrating a pinned session model when
    // newly introduced capabilities are unsupported by the current pin — applies
    // to every stateful pool pin (smart, global cost/quality, and forceTier).
    const switchApproved = switchDirectiveApplicable && directiveActions.includes('switch');
    if (switchApproved) {
      appendRoutingLedger({
        kind: 'directive_applied',
        sessionId,
        promptHash,
        detail: { axis: 'capability', token: `${directivePrefix}switch`, changed: true },
      });
    }
    let tierDirectiveChanged = false;
    let tierDirectiveManual = false;
    let effortDirectiveChanged = false;
    if (directivesApplicable) {
      const tierDirective = applyTierDirectives(directiveActions, decision.targetTier);
      if (tierDirective.applied) {
        const from = decision.targetTier;
        const suffix = tierDirective.suffix ?? (tierDirective.delta > 0 ? 'tier-up' : 'tier-down');
        const token = `${directivePrefix}${suffix}`;
        decision.targetTier = tierDirective.tier;
        tierDirectiveChanged = tierDirective.changed;
        tierDirectiveManual = tierDirective.pinned || tierDirective.changed;
        if (tierDirective.changed) {
          decision.reasonCode = tierDirective.pinned
            ? 'directive.tier_set'
            : tierDirective.delta > 0
              ? 'directive.tier_up'
              : 'directive.tier_down';
          decision.reason = `Directive ${token} — tier ${from} → ${tierDirective.tier}`;
          decision.reasonParams = {
            ...(decision.reasonParams ?? {}),
            directive: tierDirective.pinned ? 'tier_set' : tierDirective.delta > 0 ? 'tier_up' : 'tier_down',
            token,
            direction: tierDirective.direction,
            from,
            to: tierDirective.tier,
            ...(tierDirective.clamped ? { clamped: true } : {}),
          };
        }
        appendRoutingLedger({
          kind: 'directive_applied',
          sessionId,
          promptHash,
          detail: {
            axis: 'tier',
            mode: tierDirective.pinned ? 'pin' : 'step',
            token,
            direction: tierDirective.direction,
            from,
            to: tierDirective.tier,
            delta: tierDirective.delta,
            changed: tierDirective.changed,
            clamped: tierDirective.clamped,
            ...(tierDirective.ignoredSteps > 0
              ? { ignoredSteps: tierDirective.ignoredSteps, ignoredCause: 'pin_wins' }
              : {}),
          },
        });
      }
    }

    // ADR-0011 §5 precedence: an applied tier directive (a pin, or a step that
    // moved the tier) outranks automatic routing machinery for this turn —
    // context-overflow escalation, the schema cascade and cross-tier
    // capability walks all stay off below.
    if (tierDirectiveManual) capabilityEscalationAllowed = false;

    let actualTier = decision.targetTier;

    // 4B. Session-Pin Eviction (ratchet mode only — explicit/combo requests
    // have no session pin): when the pinned model is evicted by config intent
    // or by health, hard-switch the session onto a healthy actualTier landing
    // (with write-back). Two orthogonal forces — see the inline contract.
    const cbManager = this.registry.getCircuitBreakerManager();
    let preferredModel: ModelRegistration | null = null;
    let pendingRepinModel: ModelRegistration | undefined;
    let capabilityMigrationPending = false;
    // A tier directive moves THIS turn off the session pin on purpose: the pin
    // belongs to the session's baseline (and to the ratchet, which this
    // overlay bypasses), while the directive asks for a different tier right
    // now. Following the pin here would silently serve the old tier and make
    // `@ocr-tier-up/-down` a no-op for every established session. Skipping the
    // block also skips pin eviction/repin for this single turn — the pin is
    // re-evaluated on the next, non-directive turn.
    if (sessionMode === 'ratchet' && !tierDirectiveChanged) {
      const pinnedId =
        deferredResetModelId ??
        deferredEscalation?.modelId ??
        this.sessionManager.getSession(sessionId, sessionKeyId)?.pinnedModel;
      preferredModel = pinnedId ? this.registry.getModel(pinnedId) ?? null : null;
      // Session-pin eviction — the unified hard-switch seam. A pin is evicted
      // by exactly two orthogonal forces, checked here (before pool assembly)
      // so every execution branch (direct AND the lite-lead cascade below,
      // which ignores the pin for its own turn) inherits the repaired binding:
      //   CONFIG (operator intent): the model no longer joins the pool its
      //   live member lists give it — the id is gone from the registry
      //   (removed from config.models; the unresolvable-pin / zombie case,
      //   which pre-fix silently re-fell back through the getModelForTier
      //   head below every turn without ever writing the pin back), it reads
      //   `unclaimed` (no tier member list claims it any more), or the global
      //   denylist (tiers.exclude) vetoes it. A model MOVED to another tier is
      //   NOT evicted: the new tier's member list claims it, so it still joins
      //   that pool (multi-membership included — eviction fires only when NO
      //   pool claims the id).
      //   Hand-configured models (no autoTier stamp) never move
      //   — member-list edits never evict them; only the denylist or a registry
      //   removal can. Checked with healthyOnly=false so health never
      //   masquerades as config intent (and vice versa below).
      //   HEALTH (runtime reality, model CAPABILITY view —
      //   registry.modelHealthView): evict ONLY at 'unavailable' — every
      //   credential tuple out of service
      //   as hard-OPEN / credential-SUSPECT / operator-DISABLED, so a full
      //   credential takedown evicts the pin even though the model stays
      //   configured. PARTIAL disablement is not eviction: the credential
      //   dimension handles it (FORCED rebind in credential-selection).
      //   'recovering' (a canary trial in flight — slot free OR busy) is
      //   NEVER eviction: the peek view pool filters use reads a busy canary
      //   as unavailable, and moving a pin off a model one probe from
      //   closing back would burn its KV cache with no switch-back. The view
      //   folds shadow the way the verdict contract does — a shadowed
      //   automatic trip still SERVES (accounting only), so it never reads
      //   out; MANUAL trips and takedowns stay verbatim. The landing guard
      //   below intentionally keeps the stricter-on-entry peek
      //   read: leave a pin only when it is really gone, and never land a
      //   session on a model that cannot serve now.
      const configEvicted =
        pinnedId !== undefined &&
        (preferredModel === null ||
          !this.poolOfHomedModel(preferredModel).some((m) => m.id === pinnedId));
      const healthEvicted = preferredModel !== null && this.registry.modelHealthView(preferredModel) === 'unavailable';
      const pinCapVerdict =
        preferredModel !== null && effectiveCaps.hasHardRequirements
          ? evaluateModelCapability(preferredModel, effectiveCaps)
          : null;
      const capabilityEvicted = pinCapVerdict?.status === 'unsupported';
      if (pinnedId && (configEvicted || healthEvicted || capabilityEvicted)) {
        const switchWireAdmits = (model: ModelRegistration) =>
          pickDialWireDecision(
            model.protocols ?? (model.wire ? [model.wire] : undefined),
            context?.wire,
            normalizedRequest,
            model,
          ).admitted !== false;
        const capableFound = effectiveCaps.hasHardRequirements
          ? (() => {
              const healthy = this.registry.findCapableModelsAcrossTiers(actualTier, effectiveCaps, {
                healthyOnly: true,
                costOrder,
                maxTier: capabilityMaxTier,
                allowedTiers: capabilityAllowedTiers,
                sameTierOnly: !capabilityEscalationAllowed,
                modelAccess: context?.modelAccess,
                admits: switchWireAdmits,
              });
              if (healthy?.escalated && !capabilityEvicted) {
                const sameTierAny = this.registry.findCapableModelsAcrossTiers(actualTier, effectiveCaps, {
                  healthyOnly: false,
                  costOrder,
                  sameTierOnly: true,
                  modelAccess: context?.modelAccess,
                  admits: switchWireAdmits,
                });
                if (sameTierAny) return sameTierAny;
              }
              return healthy;
            })()
          : null;
        if (!configEvicted && !healthEvicted && capabilityEvicted) {
          // Pure capability mismatch: if no capable model exists anywhere in the
          // allowed pools, keep the current pin so media placeholder fallback
          // (or clean 400 refusal) applies without falsely asking for @ocr-switch.
          if (capableFound && capableFound.primaryPool.length > 0) {
            const pinSwitchPolicy =
              this.config.routing?.capabilityPinSwitch ?? DEFAULT_ROUTING_CAPABILITY_PIN_SWITCH;
            const requiresConfirm =
              pinSwitchPolicy === 'confirm' && isPrimaryTurn && !switchApproved;
            if (requiresConfirm) {
              const missingLabel = formatCapabilityList(pinCapVerdict!.missing);
              const suggestions = capableFound.primaryPool.slice(0, 3).map((m) => m.id).join(', ');
              const wireForErr = pickDialWire(
                preferredModel!.protocols ?? (preferredModel!.wire ? [preferredModel!.wire] : undefined),
                context?.wire,
                normalizedRequest,
                preferredModel!,
              );
              throw new IrUnsupportedError(
                'capability_switch_required',
                `Pinned session model '${pinnedId}' does not support ${missingLabel}. Available capable model(s): ${suggestions}. Switching will reset the prompt cache — resend with '${directivePrefix}switch' to migrate this session, or remove the unsupported attachment to continue on '${pinnedId}'.`,
                wireForErr,
              );
            }
            const replacement = this.registry.pickLeader(
              capableFound.tier,
              capableFound.primaryPool,
              costOrder,
              effectiveCaps.fingerprint,
            );
            if (
              replacement &&
              replacement.id !== pinnedId &&
              this.registry.modelAvailable(replacement).available
            ) {
              capabilityMigrationPending = true;
              preferredModel = replacement;
              actualTier = capableFound.tier;
              decision.reasonParams = {
                ...(decision.reasonParams ?? {}),
                repin: 'capability',
                repinFrom: pinnedId,
                repinTo: replacement.id,
                repinMissing: pinCapVerdict!.missing.join(','),
                ...(switchApproved ? { directive: 'switch', token: `${directivePrefix}switch` } : {}),
              };
            }
          }
        } else {
          const healthyReplacement = capableFound
            ? this.registry.pickLeader(capableFound.tier, capableFound.primaryPool, costOrder, effectiveCaps.fingerprint)
            : this.registry.getModelForTier(actualTier, true, costOrder, effectiveCaps);
          // Guard: getModelForTier degrades across tiers when the whole tier is
          // down — a cross-tier landing is legitimate (the registry logs it with
          // reason=empty-pool) and repinModel moves the model pin only, never
          // maxTier; landing onto a known-unhealthy model never is. When no
          // healthy landing exists the session keeps serving on the evicted pin
          // — safe fail: an emptied tier must not strand every bound session —
          // and the eviction is re-evaluated (and retried) next turn.
          if (
            healthyReplacement &&
            healthyReplacement.id !== pinnedId &&
            this.registry.modelAvailable(healthyReplacement).available
          ) {
            pendingRepinModel = healthyReplacement;
            if (capableFound?.escalated) {
              capabilityMigrationPending = true;
              actualTier = capableFound.tier;
            }
            preferredModel = healthyReplacement;
            decision.reasonParams = {
              ...(decision.reasonParams ?? {}),
              repin: configEvicted ? 'config' : 'health',
              repinFrom: pinnedId,
              repinTo: healthyReplacement.id,
            };
          }
        }
      }
    } else if (sessionMode === 'explicit' && !explicitModel && (normalizedRequest.routerOptions?.forceTier || modeTier)) {
      // Forced-tier turn (ADR-0014): the session pin is followed ONLY when it
      // lives in the forced tier — then following is pure KV affinity (the
      // pin IS a model of the tier the client forced, so serving it cannot
      // cross the contract). A pin in any other tier is neither followed nor
      // rewritten (a forced lite must not be dragged to a plus/ultra pin,
      // and the session's own pin state stays untouched for later auto
      // turns); a zombie id repairs to the forced tier's healthy head.
      const pinnedId = this.sessionManager.getSession(sessionId, sessionKeyId)?.pinnedModel;
      preferredModel = pinnedId ? this.registry.getModel(pinnedId) ?? null : null;
      // Follow gates: a same-tier pin (pure KV affinity — serving it cannot
      // cross the contract), a pin with NO home tier (nothing to compare
      // against, so the affinity argument does not apply and eviction decides
      // its fate), the EMPTY-tier degraded landing (the pin IS the model
      // getModelForTier degrades to), or a zombie id (repair to the forced
      // tier's healthy head). Anything else — a pin homed in another tier
      // while the forced pool has members — is neither followed nor
      // rewritten (ADR-0014).
      const tierPool = this.registry.getCandidateModelsForTier(actualTier, false, { costOrder });
      const degradeLanding =
        preferredModel !== null &&
        tierPool.length === 0 &&
        this.registry.getModelForTier(actualTier, true, costOrder).id === preferredModel.id;
      const unhomed =
        preferredModel !== null && preferredModel.tier === undefined;
      const excludedByPolicy =
        preferredModel !== null && this.registry.isExcludedByTierPolicy(preferredModel);
      const inForcedTierPool =
        preferredModel !== null &&
        tierPool.some((m) => m.id === preferredModel!.id) &&
        (!costOrder || comparePriceBucket(preferredModel, tierPool[0]!) <= 0);
      if (
        pinnedId &&
        (preferredModel === null ||
          unhomed ||
          excludedByPolicy ||
          inForcedTierPool ||
          degradeLanding)
      ) {
        const configEvicted =
          preferredModel === null ||
          !this.poolOfHomedModel(preferredModel).some((m) => m.id === pinnedId);
        const healthEvicted =
          preferredModel !== null && this.registry.modelHealthView(preferredModel) === 'unavailable';
        const pinCapVerdict =
          preferredModel !== null && effectiveCaps.hasHardRequirements
            ? evaluateModelCapability(preferredModel, effectiveCaps)
            : null;
        const capabilityEvicted = pinCapVerdict?.status === 'unsupported';
        if (configEvicted || healthEvicted || capabilityEvicted) {
          const sameTierFound = effectiveCaps.hasHardRequirements
            ? this.registry.findCapableModelsAcrossTiers(actualTier, effectiveCaps, {
                healthyOnly: true,
                costOrder,
                sameTierOnly: true,
                modelAccess: context?.modelAccess,
                admits: (model) => pickDialWireDecision(
                  model.protocols ?? (model.wire ? [model.wire] : undefined), context?.wire, normalizedRequest, model,
                ).admitted !== false,
              })
            : null;
          // Forced-tier contracts never escape their tier: if no capable model
          // lives in this tier on a pure capability mismatch, keep the pin so
          // media fallback / 400 handles it honestly.
          if (!configEvicted && !healthEvicted && capabilityEvicted && sameTierFound) {
            const pinSwitchPolicy =
              this.config.routing?.capabilityPinSwitch ?? DEFAULT_ROUTING_CAPABILITY_PIN_SWITCH;
            const requiresConfirm =
              pinSwitchPolicy === 'confirm' && isPrimaryTurn && !switchApproved;
            if (requiresConfirm) {
              const missingLabel = formatCapabilityList(pinCapVerdict!.missing);
              const suggestions = sameTierFound.primaryPool.slice(0, 3).map((m) => m.id).join(', ');
              const wireForErr = pickDialWire(
                preferredModel!.protocols ?? (preferredModel!.wire ? [preferredModel!.wire] : undefined),
                context?.wire,
                normalizedRequest,
                preferredModel!,
              );
              throw new IrUnsupportedError(
                'capability_switch_required',
                `Pinned session model '${pinnedId}' does not support ${missingLabel}. Available capable model(s): ${suggestions}. Switching will reset the prompt cache — resend with '${directivePrefix}switch' to migrate this session, or remove the unsupported attachment to continue on '${pinnedId}'.`,
                wireForErr,
              );
            }
          }
          if (configEvicted || healthEvicted || sameTierFound) {
            const healthyReplacement = sameTierFound
              ? this.registry.pickLeader(actualTier, sameTierFound.primaryPool, costOrder, effectiveCaps.fingerprint)
              : this.registry.getModelForTier(actualTier, true, costOrder, effectiveCaps);
            if (
              healthyReplacement &&
              healthyReplacement.id !== pinnedId &&
              this.registry.modelAvailable(healthyReplacement).available
            ) {
              if (configEvicted || healthEvicted) {
                pendingRepinModel = healthyReplacement;
              } else {
                capabilityMigrationPending = true;
              }
              preferredModel = healthyReplacement;
              decision.reasonParams = {
                ...(decision.reasonParams ?? {}),
                repin: configEvicted ? 'config' : healthEvicted ? 'health' : 'capability',
                repinFrom: pinnedId,
                repinTo: healthyReplacement.id,
                ...(!configEvicted && !healthEvicted && pinCapVerdict
                  ? { repinMissing: pinCapVerdict.missing.join(',') }
                  : {}),
                ...(!configEvicted && !healthEvicted && switchApproved
                  ? { directive: 'switch', token: `${directivePrefix}switch` }
                  : {}),
              };
            }
          }
        }
      } else {
        preferredModel = null; // pin outside the forced tier — never followed
      }
    }

    let finalResponse!: CanonicalResponse;
    // Pre-execution placeholder for the effort machinery below. Placeholder
    // resolution must not consult the tier pool when the request already
    // carries its own model: a combo is the sanctioned way to address
    // pool-less models, and an explicitly named model stays directly
    // callable by design — when no member list claims any registered model the
    // tier lookup hard-throws and would kill both (and the placeholder is
    // overwritten by the executed member after the pool run regardless).
    // The combo's first resolved member is the honestest combo placeholder;
    // the zero-member case fails fast above, so index 0 exists whenever
    // comboId is set. Bare `auto` still resolves through the pool — its
    // empty-pool throw is the honest "add members on the /tiers page" answer.
    // One strategy pick for the no-pin auto path (stateless / disabled
    // sessions): the same model leads the serving chain below (the direct
    // path reuses `autoLeader`), so the cursor advances exactly once per
    // request and effort prep sees the model that will actually serve. A
    // session pin (preferredModel) and combos resolve without touching this
    // cursor.
    //
    // The lite-lead cascade below picks its OWN leader per tier, so this
    // pre-execution draw must be skipped when the cascade will decide the
    // route: a round here would advance the cursor for a model the request
    // never serves, and the placeholder is discarded anyway. Hoisting the
    // cascade predicate keeps the two sites from ever disagreeing.
    const configuredEscalateTier = this.config.fallback?.escalateTier || 'plus';
    const escalateTier =
      modeTier === 'lite'
        ? clampTierToCeiling(configuredEscalateTier, COST_MODE_TIER_CEILING)
        : configuredEscalateTier;
    const cascadeEligible =
      decision.needsSchemaValidation &&
      this.config.fallback.enabled &&
      !request.routerOptions?.disableFallback &&
      !explicitModel &&
      !comboId &&
      !normalizedRequest.routerOptions?.forceTier &&
      // A tier directive is the user's tier choice for this turn: neither the
      // 5A lite probe nor the 5B escalation may override it (ADR-0011 §5).
      !tierDirectiveManual &&
      // Never downgrade a turn already routed above the escalation target
      // (e.g. Judge/RouteEntry/ratchet chose pro or ultra while escalateTier is plus).
      TIER_RANK[actualTier] <= TIER_RANK[escalateTier] &&
      // A mode pin may gain the structured-output floor only from the lite
      // lead: quality mode is pinned to pro, and a lite-first cascade would
      // downgrade it. Smart (no modeTier) keeps the original behaviour. A
      // 'never' cost-escalation policy refuses the escalation outright.
      (modeTier === undefined || (modeTier === 'lite' && costEscalation !== 'never'));
    const autoLeader: ModelRegistration | null =
      preferredModel || comboId || explicitModel || cascadeEligible
        ? null
        : (() => {
            if (effectiveCaps.hasHardRequirements) {
              const found = findCapableForPool(actualTier);
              if (found) {
                actualTier = found.tier;
                return this.registry.pickLeader(found.tier, found.primaryPool, costOrder, effectiveCaps.fingerprint);
              }
            }
            return pickTierRepresentative(actualTier, true);
          })();
    let actualModel: ModelRegistration =
      preferredModel ||
      (comboId ? this.registry.resolveCombo(comboId)[0] : undefined) ||
      explicitModel ||
      autoLeader ||
      this.registry.getCandidateModelsForTier(actualTier, true, { costOrder, capabilities: effectiveCaps })[0] ||
      this.registry.getCandidateModelsForTier(actualTier, false, { costOrder, capabilities: effectiveCaps })[0] ||
      this.registry.getModelForTier(actualTier, true, costOrder, effectiveCaps);

    // Reasoning-effort matching. `requestedEffort` is the
    // literal value the client sent (undefined if the field was omitted —
    // distinct from `'none'`, which is the client EXPLICITLY asking for no
    // thinking). `actualEffort` is what we actually served: undefined when the
    // client didn't ask at all, `'none'` for explicit no-thinking, or the
    // (translated, possibly downgraded) level. Member rules' inline
    // `effortMap` applies per model — `effortMap[requested] ?? requested`,
    // then capability-clamped; `none` participates too (a none→high rule
    // makes no-effort requests think). The written-back value is what the
    // provider builders construct the upstream payload from; `reasoningDegraded`
    // is surfaced via `X-OCR-Thinking-Actual` / `X-OCR-Thinking-Degraded`.
    // Model-default effort pin: the client omitted `reasoning_effort`
    // entirely (explicit values — 'none' included — always win) and the
    // selected model declares a default → pin it as the requested level so
    // every downstream step (effort matching, payload thinking block,
    // X-OCR-Thinking-* observability) treats it as a normal request.
    // A native token budget (Anthropic `thinking.budget_tokens`, Responses
    // `reasoning.max_tokens`) has no OpenAI-chat spelling. On wires without a
    // native budget field, translate it to the equivalent ladder level BEFORE
    // the default pin / effort matching below, so capability clamps and the
    // X-OCR-Thinking-* headers see it; the budget itself stays on the request
    // for wires that consume it natively.
    // Prefer-native dial (same pickDialWire registry.execute uses) — effort
    // prep and X-OCR-Protocol must name the wire THIS attempt will dial, not
    // protocols[0] / the boot primary alone.
    const servedWire = pickDialWire(
      actualModel.protocols ?? (actualModel.wire ? [actualModel.wire] : undefined),
      context?.wire,
      normalizedRequest,
    );
    const budgetTokens = normalizedRequest.reasoning?.budgetTokens;
    if (
      effortOf(normalizedRequest) === undefined &&
      typeof budgetTokens === 'number' &&
      budgetTokens > 0 &&
      servedWire !== 'anthropic-messages' &&
      servedWire !== 'google-gemini' &&
      servedWire !== 'openai-responses'
    ) {
      setEffort(normalizedRequest, effortFromThinkingBudget(budgetTokens));
    }
    if (effortOf(normalizedRequest) === undefined && actualModel.defaultEffort) {
      setEffort(normalizedRequest, actualModel.defaultEffort);
      effortSource = 'default'; // ADR-0012: the model pin owns the ask
    }

    // Effort directives (`<prefix>effort-up` / `<prefix>effort-down`,
    // ADR-0011 rewrite) — EFFORT axis.
    // Baseline = the effective ask already in play (client value, else the
    // entry/judge injection, else the model default pinned just above), so the
    // step is relative to what this turn WOULD have served — symmetric with the
    // tier axis, which steps from the post-ratchet decision. Capability handling
    // belongs to the SERVING model, exactly like a client field: a STEP is
    // range-clamped against the pre-pick model's declared ladder, while a PIN
    // is written here as the raw ask and translated (effortMap) + clamped by
    // the pipeline below — clamping a pin here would bypass a `high->xhigh`
    // map and read an arbitrary pool head. Runs BEFORE the effort matching so a
    // model pick can honour a raised level. Per-turn: it writes the request
    // for this call only and never records session state.
    if (directivesApplicable) {
      // An EXPLICIT empty support set (a toggle model: `[]` from
      // effortLadderFor) must stay `[]` here — applyEffortDirectives reads it
      // as "no level control, directives are a no-op". modelSupportsEfforts
      // collapses `[]` to undefined (the registry's "cannot serve a mapped
      // level" rule), which would silently re-enable directives on toggle
      // models, so the empty declaration is preserved before the resolution.
      const declared = actualModel.supportedReasoningEfforts;
      const supportedEfforts =
        declared && declared.length === 0
          ? declared
          : modelSupportsEfforts(declared, actualModel.supportsReasoningEffort, actualModel.reasoningDisableable);
      const before = effortOf(normalizedRequest);
      const effortDirective = applyEffortDirectives(
        directiveActions,
        before,
        supportedEfforts,
        actualModel.reasoningDisableable === false,
        this.config.routing?.effortFallback ?? DEFAULT_ROUTING_EFFORT_FALLBACK
      );
      effortDirectiveChanged = effortDirective.changed;
      if (effortDirective.applied) {
        const suffix = effortDirective.suffix ?? (effortDirective.delta > 0 ? 'effort-up' : 'effort-down');
        const token = `${directivePrefix}${suffix}`;
        if (effortDirective.changed && effortDirective.effort) {
          setEffort(normalizedRequest, effortDirective.effort);
          effortSource = 'directive'; // the user's own instruction owns the ask
          decision.reasonParams = {
            ...(decision.reasonParams ?? {}),
            effort: effortDirective.effort,
            ...(tierDirectiveChanged
              ? {}
              : {
                // A tier directive is the headline reason of its turn; the
                // effort overlay only takes the headline slot when it is the
                // only directive present (otherwise from/to would collide).
                token,
                direction: effortDirective.direction,
                from: before ?? '—',
                to: effortDirective.effort,
              }),
          };
          if (!tierDirectiveChanged) {
            decision.reasonCode = effortDirective.pinned
              ? 'directive.effort_set'
              : effortDirective.delta > 0
                ? 'directive.effort_up'
                : 'directive.effort_down';
            decision.reason = `Directive ${token} — thinking level ${before ?? '—'} → ${effortDirective.effort}`;
          }
        }
        appendRoutingLedger({
          kind: 'directive_applied',
          sessionId,
          promptHash,
          detail: {
            axis: 'effort',
            mode: effortDirective.pinned ? 'pin' : 'step',
            token,
            direction: effortDirective.direction,
            from: before,
            to: effortDirective.effort,
            delta: effortDirective.delta,
            changed: effortDirective.changed,
            clamped: effortDirective.clamped,
            model: actualModel.id,
            ...(effortDirective.ignoredSteps > 0
              ? { ignoredSteps: effortDirective.ignoredSteps, ignoredCause: 'pin_wins' }
              : {}),
          },
        });
      }
    }
    const requestedEffort: ReasoningEffort | undefined = effortOf(normalizedRequest);
    let actualEffort: ReasoningEffort | undefined;
    let reasoningDegraded = false;
    // Tier-cross policy, resolved here (before the effort pick) so a
    // `same_tier_only` deployment OR a client-forced tier forbids the
    // effort-aware pick from leaving its tier. Reused verbatim below for the
    // cross-tier escalation tail.
    const tierCrossPolicy = this.config.retry?.failover?.tierCrossPolicy ?? 'allow_escalate';
    const sameTierEffortPick =
      tierCrossPolicy !== 'allow_escalate' ||
      normalizedRequest.routerOptions?.forceTier !== undefined ||
      tierDirectiveManual ||
      (modeTier === 'lite' && costEscalation === 'never');
    const effortPickOpts = {
      allowedTiers: capabilityAllowedTiers,
      modelAccess: context?.modelAccess,
      admits: wireAdmits,
    };
    const effortPick = (() => {
      // Skip effort-based pick when the request is an explicit model choice
      // OR a combo — both are pinned by the caller and must not be re-routed
      // (the preferredModel branch below still translates/clamps THEIR map).
      // NOTE: an explicit choice leaves preferredModel null (pins are a
      // ratchet-mode concept) — explicitModel must be checked here too, or
      // the pick consults the tier pool and hard-throws in a pool-less
      // deployment where nothing is classified.
      if (preferredModel || explicitModel || comboId) return null;
      if (requestedEffort === undefined || requestedEffort === 'none') {
        // No explicit level asked — still engage when a member rule
        // maps `none` to a real level (e.g. none→high) — the pick becomes
        // effort-aware. Otherwise leave the default tier pick alone.
        const mapped = this.registry.pickModelForEffort(
          actualTier,
          'none',
          true,
          costOrder,
          modeTier === 'lite' ? COST_MODE_TIER_CEILING : undefined,
          sameTierEffortPick,
          effectiveCaps,
          effortPickOpts,
        );
        return mapped && mapped.actualEffort !== 'none' ? mapped : null;
      }
      return this.registry.pickModelForEffort(
        actualTier,
        requestedEffort,
        true,
        costOrder,
        modeTier === 'lite' ? COST_MODE_TIER_CEILING : undefined,
        sameTierEffortPick,
        effectiveCaps,
        effortPickOpts,
      );
    })();
    if (effortPick) {
      actualModel = effortPick.model;
      if (effortPick.tier !== actualTier) {
        actualTier = effortPick.tier;
      }
      actualEffort = effortPick.actualEffort;
      reasoningDegraded = effortPick.degraded;
      // Write the resolved effort back so provider builders construct the
      // correct upstream payload (Anthropic budget_tokens, Gemini
      // thinkingBudget, Responses thinkingEffort, etc.).
      if (actualEffort !== undefined && actualEffort !== requestedEffort) {
        setEffort(normalizedRequest, actualEffort);
      }
    } else if (preferredModel) {
      // Explicit model choice / session pin: never re-route, but translate by
      // the model's pool effortMap first (none included), then clamp to what
      // it can serve and write back the truth.
      const supported = modelSupportsEfforts(
        preferredModel.supportedReasoningEfforts,
        preferredModel.supportsReasoningEffort,
        preferredModel.reasoningDisableable
      ) ?? [];
      const alwaysThink = preferredModel.reasoningDisableable === false;
      // ADR-0035: an always-think model with a declared ladder never serves
      // `none`, even for an explicit none ask or an effortMap→none translation.
      const forbidsNone = alwaysThink && supported.length > 0;
      const target = applyEffortMap(this.registry.effortMapFor(preferredModel, actualTier), requestedEffort ?? 'none');
      if (target === 'none' && !forbidsNone) {
        actualEffort = requestedEffort; // nothing in play — mirror exactly
      } else if (
        // The always-think clamp (below) owns a disableable:false model whose
        // ladder has no `none`: its declared rung is the honest floor, never an
        // omission. Only the two NO-RUNG-TO-CLAMP-TO shapes route here.
        !(preferredModel.reasoningDisableable === false && supported.length > 0) &&
        ((isDeclaredNoControl(preferredModel.supportedReasoningEfforts) && target !== 'none') ||
          (target === 'none' && requestedEffort !== undefined && declaresLadderWithoutNone(preferredModel.supportedReasoningEfforts)))
      ) {
        // Two shapes where the ask is NOT a level the model can honour, and the
        // honest serve is "send nothing, let the vendor decide" rather than a
        // rewritten `none` (which is a positive thinking-off on the chat wire,
        // or an HTTP 400 on models whose table omits `none`):
        //  - EXPLICITLY declared no level control (`supportedReasoningEfforts: []`
        //    — a toggle / always-on catalog row);
        //  - a declared table WITHOUT `none` (OpenAI `gpt-5`/`gpt-6-astra`,
        //    Gemini 3.x — `none` is inexpressible, `400` otherwise).
        // (An UNDECLARED support set — `undefined` — is the legacy "model
        // handles effort internally" case and still clamps to `none` below.)
        actualEffort = target === 'none' ? undefined : requestedEffort;
        reasoningDegraded = requestedEffort !== undefined && requestedEffort !== 'none';
      } else {
        let recomputed = matchEffortToSupport(target, supported, alwaysThink, this.config.routing?.effortFallback ?? DEFAULT_ROUTING_EFFORT_FALLBACK);
        // Same contradictory-data rule as resolveServedEffort: an empty resolved
        // ladder on an always-think model never rewrites to the forbidden `none`.
        if (recomputed === 'none' && alwaysThink && supported.length === 0) recomputed = target;
        actualEffort = recomputed;
        reasoningDegraded =
          EFFORT_LADDER.indexOf(recomputed) < EFFORT_LADDER.indexOf(requestedEffort ?? 'none');
        if (recomputed !== requestedEffort) {
          setEffort(normalizedRequest, recomputed);
        }
      }
    } else {
      // No effort in play (no pick and no pinned model): mirror the client.
      actualEffort = requestedEffort;
    }
    let fallbackOccurred = false;
    let fallbackReason: string | undefined = undefined;
    let failoverOccurred = false;
    let failoverAttempts = 1;
    let failoverPath: string[] = [];
    let inplaceRetries = 0;
    // Candidates that could not even ENCODE this request (a verdict about the
    // pair wire × request shape, never a failed attempt): reported on the trace
    // so a chain member that stood down is explained, ADR-0033 amendment.
    let structuralSkips: StructuralSkip[] = [];
    let degradedMediaParts = 0;
    let degradedMediaKinds: string[] = [];
    // the credential (keyHash prefix) that actually served;
    // undefined = legacy no-prefix path (chain-less provider or single key).
    let servedCredentialPrefix: string | undefined = undefined;
    // Streaming decode timing of the committed attempt (pool stamps, converted
    // to ttftMs/genMs below). Two relay-less turns remain: the cascade's lite
    // lead (its output may be discarded wholesale on assertion failure, so no
    // byte may commit) and lite-success cascade turns — their timing stays
    // undefined and the console renders '—'. The escalation call's response IS
    // the final answer (no re-assertion follows), so it streams exactly like
    // the direct path and stamps timing the same way.
    let poolTiming: { firstChunkAt: number; streamEndAt: number; stalledMs?: number } | undefined = undefined;
    // Upstream transport of the SERVED attempt (registry-reported; ADR-0008
    // §1). Buffered by construction on the cascade's lite lead (it is never
    // given a relay) and whenever `streaming.upstream.mode` is `buffered`.
    let upstreamStream: 'sse' | 'buffered' | undefined = undefined;
    // Outbound egress of the SERVED attempt (ADR-0018). Resolved at the dial
    // (see executeCandidatePool), never at trace time — the proxy config
    // hot-applies, so a read after a long stream can describe a different
    // dial. undefined = unknown (plugin transport / mock), never direct.
    let servedEgress: AttemptEgress | undefined = undefined;
    let servedNativeChainPlan: CandidateNativeChainPlan | undefined;
    let servedCompression: CompressionTrace | undefined;

    // 5. Execution with Cascading Fallback & Schema Assertion
    // (lite-lead cascade is skipped for explicit model choices, combos AND
    // client-forced tiers — the client named exactly what to run. A forced
    // tier is a contract in BOTH directions: no lite-lead downgrade of a
    // forced plus/pro/ultra, no plus escape of a forced lite. A MODE pin is
    // server policy, not a client contract: cost mode (lite) still earns the
    // structured-output floor, while quality mode (pro) never takes a lite
    // lead. A session pin does NOT skip the cascade: the structured-output
    // probe is a cost decision and each route it serves draws its own leader.
    // ADR-0014.)
    const retryConfig = this.config.retry;
    const requestDeadlineAt =
      Date.now() + (retryConfig?.totalBudgetMs ?? DEFAULT_RETRY_TOTAL_BUDGET_MS);
    const failoverEnabled = retryConfig?.enabled !== false && retryConfig?.failover?.enabled !== false;
    // Failover walks the healthy candidate chain within a time window instead
    // of stopping at an attempt count: POSITIVE_INFINITY means "no attempt cap
    // — the pool deadline is the bound". When failover is off the cap stays 1
    // (head only); an explicit named model keeps its own one-model chain below.
    const failoverAttemptCap = failoverEnabled ? Number.POSITIVE_INFINITY : 1;
    const failoverWindowMs =
      typeof retryConfig?.failover?.windowMs === 'number' &&
      Number.isFinite(retryConfig.failover.windowMs) &&
      retryConfig.failover.windowMs > 0
        ? retryConfig.failover.windowMs
        : DEFAULT_FAILOVER_WINDOW_MS;
    // Shared failover window for this request: ONE deadline for the cascade's
    // lite-lead probe pool (5A), its escalation pool (5B) and the direct pool,
    // clamped by the outer `retry.totalBudgetMs` ceiling. Like the budget, the
    // window only refuses to START another candidate.
    const failoverDeadlineAt = Math.min(requestDeadlineAt, Date.now() + failoverWindowMs);
    // `tierCrossPolicy` and `escalateTier` were hoisted above (effort pick &
    // cascade eligibility share one source of truth).

    try {
    if (cascadeEligible) {
      // 5A: Lite Tier lead - Deploy Lite Tier first with resilience
      const rawLitePool = this.registry.getCandidateModelsForTier('lite', true, { costOrder });
      const rawLiteAll =
        rawLitePool.length > 0 ? rawLitePool : this.registry.getCandidateModelsForTier('lite', false, { costOrder });
      const liteFiltered = filterCapableModels(rawLiteAll, effectiveCaps);
      const litePreSkips: StructuralSkip[] = liteFiltered.skipped.map(({ model: m, missing }) => ({
        model: m.id,
        wire: m.wire ?? 'openai-chat',
        code: capabilitySkipCode(missing),
        message: `Model '${m.id}' does not support ${formatCapabilityList(missing)}.`,
      }));
      const liteChainInput = liteFiltered.eligible.length > 0 ? liteFiltered.eligible : rawLiteAll;
      const liteResult = await this.executeCandidatePool(
        normalizedRequest,
        {
          chain: this.registry.orderChain(
            'lite',
            liteChainInput,
            costOrder,
            effectiveCaps.fingerprint || undefined,
          ),
          tier: 'lite',
          allowEscalate: false,
          allowContextOverflowSkip: tierCrossPolicy === 'allow_escalate',
          escalateTier,
          attemptCap: failoverAttemptCap,
          modelAccess: context?.modelAccess,
          capabilities: turnCaps,
          capabilitySearch: undefined,
          prePoolSkips: litePreSkips,
          // 5A is a probe: never placeholder-degrade media here, so 5B can
          // escalate to a genuinely capable model in `escalateTier`.
          disableMediaFallback: true,
          requestedEffort,
          sessionId,
          sessionKeyId,
          sessionLastActiveAt: priorSessionActiveAt,
          requestId,
          bindAffinity: sessionMode !== 'stateless',
          nativeChain: {
            clientInput: nativeClientInput,
            principalHash: nativePrincipalHash,
            allowed: nativeChainAllowed,
            ...(nativeDisabledReason ? { disabledReason: nativeDisabledReason } : {}),
          },
          compressionEpoch: compressionEpoch ?? undefined,
          inboundWire: context?.wire,
          signal: context?.signal,
          poolDeadlineAt: failoverDeadlineAt,
        },
        upstreamEventContext
      );

      let liteRes: CanonicalResponse | null = null;
      let assertionPassed = false;
      let assertionError = '';

      if (liteResult.success && liteResult.response) {
        liteRes = liteResult.response;
        const content = responseMessageText(liteRes);

        // Local static AST / Schema assertion (Zero extra LLM cost!)
        const validation = SchemaAssertion.validate(content, normalizedRequest.text?.format);
        if (validation.valid) {
          assertionPassed = true;
          finalResponse = liteRes;
          actualTier = liteResult.tierUsed ?? 'lite';
          actualModel = liteResult.modelUsed!;
          // Same post-execution recompute as the direct path — lite failover
          // may have served a model whose translation/capability differs from
          // the tier-pick prediction (helper: map → clamp → mirror).
          {
            const r = this.resolveServedEffort(actualModel, requestedEffort, actualTier, budgetTokens);
            actualEffort = r.actualEffort;
            reasoningDegraded = r.degraded;
          }
          failoverOccurred = liteResult.failoverOccurred;
          failoverAttempts = liteResult.failoverAttempts;
          failoverPath = liteResult.failoverPath;
          structuralSkips = liteResult.structuralSkips ?? [];
          degradedMediaParts = liteResult.degradedMediaParts ?? 0;
          degradedMediaKinds = liteResult.degradedMediaKinds ?? [];
          inplaceRetries += liteResult.inplaceRetries;
          servedCredentialPrefix = liteResult.servedCredentialPrefix;
          upstreamStream = liteResult.transport;
          servedEgress = liteResult.egress;
          servedNativeChainPlan = liteResult.nativeChainPlan;
          servedCompression = liteResult.compression;
        } else {
          assertionError = validation.error || 'Schema validation assertion failed';
          // Record 5A's real token spend immediately so a failed assertion (or
          // a subsequent 5B error) never drops lite-tier usage accounting.
          if (liteRes.usage) {
            const liteCached = PromptOptimizer.extractCachedTokens(liteRes.usage);
            this.tracker.recordTokenSpend({
              inputTokens: liteRes.usage.inputTokens ?? 0,
              cachedTokens: liteCached,
              outputTokens: liteRes.usage.outputTokens ?? 0,
              reasoningTokens: liteRes.usage.reasoningTokens ?? 0,
            });
            const liteModel = liteResult.modelUsed;
            if (liteModel) {
              const liteRlUsage = {
                tokens: (liteRes.usage.inputTokens ?? 0) + (liteRes.usage.outputTokens ?? 0),
                costUsd: liteRes.usage.vendorCostUsd ?? computeRequestCost(liteRes.usage, liteModel.pricing),
              };
              const rl = getRateLimiter();
              const clientKeyId = keyIdentityOf(context)?.id;
              if (clientKeyId) rl.recordUsage(apiKeySubject(clientKeyId), liteRlUsage);
              const litePrefix =
                liteResult.servedCredentialPrefix ??
                this.registry.getCredentialChain(liteModel.provider)?.[0]?.keyHashPrefix;
              if (litePrefix) rl.recordUsage(credentialSubject(liteModel.provider, litePrefix), liteRlUsage);
            }
          }
        }
      } else if (liteResult.clientAborted) {
        // CLIENT ABORT on the lite lead: not assertion evidence — escalating
        // would treat a dead client's turn as a lead failure (fallbackReason
        // pollution, a second pool walk). Rethrow the exempt typed error.
        throw new ClientAbortedError(liteResult.lastError);
      } else {
        assertionError = `Lite Tier Execution Error: ${liteResult.lastError?.message}`;
      }

      // 5B: Plus fallback - If Lite Tier failed assertion or execution, silent escalation
      if (!assertionPassed) {
        fallbackOccurred = true;
        fallbackReason = assertionError;
        // The shared request window already spent by the lite lead must not
        // grant the escalation pool a fresh exempt first dial: a pool's first
        // candidate skips the deadline so a request always gets one attempt,
        // but this request's first dial already ran in 5A. Only a lite failure
        // with NO response is gated — a fast schema-assertion failure still
        // escalates as designed (the window bounds failover, not the cascade's
        // schema second stage).
        if (liteRes === null && (liteResult.poolDeadlineHit === true || Date.now() >= failoverDeadlineAt)) {
          const liteErr = liteResult.lastError;
          if (liteErr instanceof IrUnsupportedError) throw liteErr;
          throw routeExhaustedError(
            `tier 'lite'`,
            liteResult.failoverPath,
            liteErr,
            [],
            liteResult.earliestRetryAfterSeconds,
            true
          );
        }
        // Cost mode never spends above its ceiling; other modes honor the
        // operator's configured target unchanged. `escalateTier` was resolved
        // above from `fallback.escalateTier` (ceiling-clamped in cost mode).
        // Never inject an empty assistant message or error context when 5A
        // produced no output or when `fallback.injectErrorContext === false`.
        const failedContent = responseMessageText(liteRes);
        const shouldInjectErrorContext =
          this.config.fallback?.injectErrorContext !== false &&
          liteRes !== null &&
          failedContent.trim().length > 0;
        const fallbackReq = shouldInjectErrorContext
          ? FallbackContextBuilder.buildEscalationRequest(
              normalizedRequest,
              failedContent,
              assertionError,
              normalizedRequest.model,
              { preserveGeneration: true }
            )
          : normalizedRequest;

        const plusHealthy = this.registry.getCandidateModelsForTier(escalateTier, true, { costOrder });
        // Health fallback parity with 5A and the direct pool: when every
        // escalation-tier candidate is breaker-open the full pool enters the
        // chain so executeCandidatePool force-tries its last candidate instead
        // of declaring the cascade exhausted with an empty chain.
        let plusRaw =
          plusHealthy.length > 0
            ? plusHealthy
            : this.registry.getCandidateModelsForTier(escalateTier, false, { costOrder });
        if (
          context?.modelAccess &&
          isBareAuto &&
          !explicitModel &&
          !comboId &&
          !plusRaw.some((m) => admittedByModelAccess(m, escalateTier))
        ) {
          const widenedPlus = widenBareAutoPool(escalateTier);
          if (widenedPlus.length > 0) plusRaw = widenedPlus;
        }
        const plusFiltered = filterCapableModels(plusRaw, effectiveCaps);
        const plusPreSkips: StructuralSkip[] = [...(liteResult.structuralSkips ?? [])];
        for (const { model: m, missing } of plusFiltered.skipped) {
          if (plusPreSkips.some((existing) => existing.model === m.id)) continue;
          plusPreSkips.push({
            model: m.id,
            wire: m.wire ?? 'openai-chat',
            code: capabilitySkipCode(missing),
            message: `Model '${m.id}' does not support ${formatCapabilityList(missing)}.`,
          });
        }
        const plusResult = await this.executeCandidatePool(
          fallbackReq,
          {
            chain: this.registry.orderChain(
              escalateTier,
              plusFiltered.eligible.length > 0
                ? [...plusFiltered.eligible, ...plusFiltered.skipped.filter(({ missing }) => isMediaOnlyMismatch(missing)).map(({ model }) => model)]
                : plusRaw,
              costOrder,
              effectiveCaps.fingerprint || undefined,
            ),
            tier: escalateTier,
            allowEscalate: false,
            attemptCap: failoverAttemptCap,
            modelAccess: context?.modelAccess,
            capabilities: turnCaps,
            capabilitySearch: capabilityEscalationAllowed && effectiveCaps.hasHardRequirements
              ? { requirements: effectiveCaps, maxTier: capabilityMaxTier, allowedTiers: capabilityAllowedTiers }
              : undefined,
            prePoolSkips: plusPreSkips,
            requestedEffort,
            sessionId,
            sessionKeyId,
            sessionLastActiveAt: liteRes !== null ? undefined : priorSessionActiveAt,
            requestId,
            bindAffinity: sessionMode !== 'stateless',
            nativeChain: {
              clientInput: nativeClientInput,
              principalHash: nativePrincipalHash,
              allowed: nativeChainAllowed,
              ...(nativeDisabledReason ? { disabledReason: nativeDisabledReason } : {}),
            },
            compressionEpoch: compressionEpoch ?? undefined,
            // The escalation response is final (no re-assertion below), so it
            // streams under the same commit-point contract as the direct path.
            relay,
            streamRouting: {
              decisionSource: decision.decisionSource,
              sessionId,
              sessionRatchetApplied: ratchetApplied,
              sessionLookupType: preResolvedSession.lookupType,
              requestId,
              requestedEffort,
              variantUsed,
            },
            inboundWire: context?.wire,
            signal: context?.signal,
            poolDeadlineAt: failoverDeadlineAt,
          },
          upstreamEventContext
        );

        if (!plusResult.success || !plusResult.response) {
          // CLIENT ABORT on the escalation pool: exhaustion framing would
          // misattribute the turn; the typed error keeps the abort seam and
          // the breaker paths blind to it.
          if (plusResult.clientAborted) {
            throw new ClientAbortedError(plusResult.lastError);
          }
          if (plusResult.policyDenied) {
            throw Object.assign(
              new Error(`API key model policy denies every '${escalateTier}' candidate model for fallback`),
              { statusCode: 403 }
            );
          }
          const escErr = plusResult.lastError;
          if (escErr instanceof IrUnsupportedError) throw escErr;
          const accessPolicy = context?.modelAccess;
          const escRemaining = this.registry
            .getCandidateModelsForTier(escalateTier, true, { costOrder })
            .filter(
              (m) =>
                !plusResult.failoverPath.includes(m.id) &&
                !plusResult.structuralSkips?.some((skip) => skip.model === m.id) &&
                (!accessPolicy || isModelAllowedInTiers(m.id, accessPolicy, this.registry.tiersOf(m))),
            );
          throw routeExhaustedError(
            `escalation tier '${escalateTier}'`,
            plusResult.failoverPath,
            escErr,
            escRemaining,
            plusResult.earliestRetryAfterSeconds,
            plusResult.poolDeadlineHit === true || plusResult.earliestWaitExpired === true
          );
        }

        finalResponse = plusResult.response;
        actualTier = plusResult.tierUsed ?? escalateTier;
        actualModel = plusResult.modelUsed!;
        // Recompute effort against the actually-served model (same contract
        // as the direct path).
        {
          const r = this.resolveServedEffort(actualModel, requestedEffort, actualTier, budgetTokens);
          actualEffort = r.actualEffort;
          reasoningDegraded = r.degraded;
        }
        failoverOccurred = plusResult.failoverOccurred;
        failoverAttempts = plusResult.failoverAttempts;
        failoverPath = plusResult.failoverPath;
        structuralSkips = plusResult.structuralSkips ?? [];
        degradedMediaParts = plusResult.degradedMediaParts ?? 0;
        degradedMediaKinds = plusResult.degradedMediaKinds ?? [];
        inplaceRetries += plusResult.inplaceRetries;
        servedCredentialPrefix = plusResult.servedCredentialPrefix;
        poolTiming = plusResult.timing;
        upstreamStream = plusResult.transport;
        servedEgress = plusResult.egress;
        servedNativeChainPlan = plusResult.nativeChainPlan;
        servedCompression = plusResult.compression;
      }
    } else {
      // Unified candidate-chain resolution for the direct path. One shape for
      // all entry modes: chain[0] = leader, rest = failover order; escalation
      // and attempt-cap are explicit policy fields (see executeCandidatePool).
      let chain: ModelRegistration[];
      let attemptCap: number;
      let allowEscalate: boolean;
      let poolLabel: string | undefined;
      let accessTierMode: 'pool' | 'member-home' = 'pool';
      let prePoolSkips: StructuralSkip[] = [];

      if (comboId) {
        // Combo: the configured member list IS the chain — leader chosen by
        // the combo's selection strategy (registry.pickComboLeader, breaker-
        // aware), the rest follow config order. No cross-tier escalation: the
        // user's composition is authoritative. Cap = full chain length (the
        // full chain is walked; the pool window bounds the walk).
        const members = this.registry.resolveCombo(comboId);
        const comboFiltered = filterCapableModels(members, effectiveCaps);
        prePoolSkips = comboFiltered.skipped.map(({ model: m, missing }) => ({
          model: m.id,
          wire: m.wire ?? 'openai-chat',
          code: capabilitySkipCode(missing),
          message: `Model '${m.id}' does not support ${formatCapabilityList(missing)}.`,
        }));
        const usable = comboFiltered.eligible.length > 0
          ? [...comboFiltered.eligible, ...comboFiltered.skipped.filter(({ missing }) => isMediaOnlyMismatch(missing)).map(({ model }) => model)]
          : members;
        const primarySlice = comboFiltered.primaryPool.length > 0 ? comboFiltered.primaryPool : usable;
        const leader =
          primarySlice.length > 0
            ? this.registry.pickComboLeader(comboId, primarySlice, effectiveCaps.fingerprint || undefined)
            : undefined;
        chain = leader ? [leader, ...usable.filter(m => m.id !== leader.id)] : usable;
        attemptCap = Math.max(1, chain.length);
        allowEscalate = false;
        poolLabel = `combo '${comboId}'`;
        // Members are decided by their own home tier for model access / effort
        // translation — the composition spans tiers by design.
        accessTierMode = 'member-home';
      } else {
        // Explicit: the named model serves — the chain is [explicitModel] ONLY.
        // Cross-model substitution of a named model is a fidelity breach (the
        // OpenAI wire serves the named model or errors); in-place same-model
        // retry and credential re-spread stay unconditional. A client that
        // WANTS substitution opts in per request via router_options.failover.
        const explicitFailover =
          explicitModel && normalizedRequest.routerOptions?.failover === true;
        const head = explicitModel ?? preferredModel;
        if (explicitModel && !explicitFailover) {
          // The named model IS the contract: a one-model chain, no
          // substitution (ADR-0014). No pool is built at all — nothing to
          // fail over to.
          chain = [explicitModel];
          attemptCap = 1;
        } else {
          // Auto (or an explicit request that opted in via
          // router_options.failover): the tier pool (peek-filtered; fall back
          // to the full pool when everything is tripped — the loop force-tries
          // the last candidate) follows the head, so KV-cache affinity is
          // preserved on the first candidate.
          let rawPool = this.registry.getCandidateModelsForTier(actualTier, true, { costOrder });
          if (rawPool.length === 0) rawPool = this.registry.getCandidateModelsForTier(actualTier, false, { costOrder });
          let poolFiltered = filterCapableModels(rawPool, effectiveCaps);
          if (poolFiltered.eligible.length === 0 && capabilityEscalationAllowed && !explicitModel) {
            const found = this.registry.findCapableModelsAcrossTiers(actualTier, effectiveCaps, {
              healthyOnly: true,
              costOrder,
              maxTier: capabilityMaxTier,
              allowedTiers: capabilityAllowedTiers,
              sameTierOnly: false,
              modelAccess: context?.modelAccess,
            });
            if (found) {
              actualTier = found.tier;
              rawPool = found.pool;
              poolFiltered = filterCapableModels(rawPool, effectiveCaps);
            }
          }
          prePoolSkips = poolFiltered.skipped.map(({ model: m, missing }) => ({
            model: m.id,
            wire: m.wire ?? 'openai-chat',
            code: capabilitySkipCode(missing),
            message: `Model '${m.id}' does not support ${formatCapabilityList(missing)}.`,
          }));
          let pool = poolFiltered.eligible.length > 0
            ? [...poolFiltered.eligible, ...poolFiltered.skipped.filter(({ missing }) => isMediaOnlyMismatch(missing)).map(({ model }) => model)]
            : rawPool;
          // Bare-auto under a model-access policy: the judge may land in a
          // tier that holds no admissible model (allow: none whitelisted in that
          // tier; deny: every model of that tier tier-denied) — widen the pool
          // to every allowed model across tiers (chosen tier first, then by
          // tier proximity) instead of failing with a policy 403. "auto"
          // promises SOME allowed model, not a specific tier.
          const accessPolicy = context?.modelAccess;
          if (accessPolicy && isBareAuto && !explicitModel && !comboId) {
            const allowedInTier = pool.filter((m) => admittedByModelAccess(m, actualTier));
            if (allowedInTier.length > 0) {
              pool = allowedInTier;
            } else {
              const widened = widenBareAutoPool(actualTier);
              if (widened.length > 0) {
                const wf = filterCapableModels(widened, effectiveCaps);
                pool = wf.eligible.length > 0
                  ? [...wf.eligible, ...wf.skipped.filter(({ missing }) => isMediaOnlyMismatch(missing)).map(({ model }) => model)]
                  : widened;
                prePoolSkips = wf.skipped.map(({ model: m, missing }) => ({
                  model: m.id,
                  wire: m.wire ?? 'openai-chat',
                  code: capabilitySkipCode(missing),
                  message: `Model '${m.id}' does not support ${formatCapabilityList(missing)}.`,
                }));
              }
            }
          }
          if (head) {
            chain = [head, ...pool.filter(m => m.id !== head.id)];
          } else if (pool.length === 0) {
            chain = pool;
          } else {
            const early = autoLeader;
            const effortHead =
              effortPick && effortPick.model.id !== early?.id ? effortPick.model : undefined;
            const primaryCandidates = filterCapableModels(pool, effectiveCaps).primaryPool;
            const leaderSlice = primaryCandidates.length > 0 ? primaryCandidates : pool;
            const leader =
              effortHead ??
              (early && leaderSlice.some(m => m.id === early.id)
                ? early
                : this.registry.pickLeader(actualTier, leaderSlice, costOrder, effectiveCaps.fingerprint || undefined));
            chain = [leader, ...pool.filter(m => m.id !== leader.id)];
          }
          // Auto walks within the failover window (no attempt cap); an
          // explicit opt-in is bounded by its own chain length. Cross-tier
          // escalation is an AUTO-routing policy — forced tiers never escape
          // their tier.
          attemptCap = explicitModel ? Math.max(1, chain.length) : failoverAttemptCap;
        }
        allowEscalate =
          !explicitModel &&
          !normalizedRequest.routerOptions?.forceTier &&
          (modeTier === undefined || (modeTier === 'lite' && costEscalation !== 'never')) &&
          tierCrossPolicy === 'allow_escalate' &&
          // A tier directive's manual choice never escalates (ADR-0011 §5).
          !tierDirectiveManual &&
          actualTier === 'lite';
      }

      // Standard Direct Model Execution with Multi-Model Failover & Circuit Breaker
      const execResult = await this.executeCandidatePool(
        normalizedRequest,
        {
          chain,
          tier: actualTier,
          accessTierMode,
          comboEffortMaps: comboId ? this.registry.comboEffortMaps(comboId) : undefined,
          allowEscalate,
          escalateTier,
          costOrder,
          attemptCap,
          label: poolLabel,
          modelAccess: context?.modelAccess,
          capabilities: turnCaps,
          capabilitySearch: capabilityEscalationAllowed && effectiveCaps.hasHardRequirements
            ? { requirements: effectiveCaps, maxTier: capabilityMaxTier, allowedTiers: capabilityAllowedTiers }
            : undefined,
          prePoolSkips,
          requestedEffort,
          sessionId,
          sessionKeyId,
          sessionLastActiveAt: priorSessionActiveAt,
          requestId,
          bindAffinity: sessionMode !== 'stateless',
          nativeChain: {
            clientInput: nativeClientInput,
            principalHash: nativePrincipalHash,
            allowed: nativeChainAllowed,
            ...(nativeDisabledReason ? { disabledReason: nativeDisabledReason } : {}),
          },
          compressionEpoch: compressionEpoch ?? undefined,
          // Streaming here and on the cascade's escalation call (whose response
          // is final). The cascade's LITE lead stays relay-less: it must inspect
          // the full `message.content` before its verdict, and that verdict can
          // re-ask the whole turn on a bigger tier — relaying it would commit
          // output the cascade is about to throw away.
          relay,
          streamRouting: {
            decisionSource: decision.decisionSource,
            sessionId,
            sessionRatchetApplied: ratchetApplied,
            sessionLookupType: preResolvedSession.lookupType,
            requestId,
            requestedEffort,
            variantUsed,
          },
          inboundWire: context?.wire,
          signal: context?.signal,
          poolDeadlineAt: failoverDeadlineAt,
        },
        upstreamEventContext
      );

      if (!execResult.success || !execResult.response) {
        // CLIENT ABORT: the pool stopped on the abort signal, not on upstream
        // evidence. Route-exhaustion framing here would misattribute the turn
        // (and the cascade would treat it as a lead failure to escalate);
        // ClientAbortedError carries breakerExempt, so the abort seam records
        // `client-abort` and no breaker/ledger path sees a model failure.
        if (execResult.clientAborted) {
          throw new ClientAbortedError(execResult.lastError);
        }
        if (execResult.policyDenied) {
          throw Object.assign(
            new Error(
              `API key model policy (${context?.modelAccess?.mode}) admits no candidate model for this request`
            ),
            { statusCode: 403 }
          );
        }
        if (explicitModel && chain.length === 1) {
          // An explicit chain that exhausted without a substitute (failover
          // off — the default) must fail LOUD and name the model: the client
          // asked for exactly this model and deserves to know it did not
          // serve, not a generic tier-level message (mirrors policyDenied).
          const lastErr = execResult.lastError;
          const message = `Explicit model '${explicitModel.id}' did not serve the request (a named model is never substituted; opt in per request with router_options.failover to allow tier-pool failover). Last error: ${lastErr?.message ?? 'unknown'}`;
          if (lastErr instanceof IrUnsupportedError) {
            // Preserve the IrUnsupportedError instance and protocol so surface
            // `streamError` / `executionError` guards keep seeing the real type.
            const code = lastErr.code === 'context_length_exceeded' ? lastErr.code : 'unsupported_parameter';
            const wrapped = new IrUnsupportedError(code, message, lastErr.protocol);
            const preservedStatus = statusCodeOf(lastErr);
            if (preservedStatus !== undefined && preservedStatus !== wrapped.statusCode) {
              Object.assign(wrapped, { statusCode: preservedStatus });
            }
            throw wrapped;
          }
          // The stated wait survives the synthesized error too: RFC 9110
          // §10.2.3 names 503 and 429 as Retry-After carriers, and the client
          // sleeping the upstream's own number is how a long queue is survived
          // without the gateway pinning a socket (same rule as the exhausted
          // pool message below).
          const namedStatus = statusCodeOf(lastErr) ?? 502;
          const namedWait =
            execResult.poolDeadlineHit === true || execResult.earliestWaitExpired === true
              ? undefined
              : (execResult.earliestRetryAfterSeconds ?? retryAfterSecondsOf(lastErr));
          throw Object.assign(new Error(message), {
            statusCode: namedStatus,
            ...(namedWait !== undefined && (namedStatus === 429 || namedStatus === 503)
              ? { retryAfterSeconds: namedWait }
              : {}),
          });
        }
        // Pool exhausted with a non-policy failure. The upstream verdict is
        // the GATEWAY's routing state, never the client's problem: agent
        // clients auto-retry 429 but hard-stop on 402, so a forwarded
        // "insufficient balance" wastes models that are still healthy.
        // Two gateway-authored shapes:
        //   - untried healthy models remain  → 429: the client's own backoff
        //     retry re-peeks the pool and lands on one of them, no user
        //     action needed (only routing-fixable classes remap — a 400 is
        //     the request's fault and retries cannot fix it);
        //   - every candidate is cooling down → keep the truthful status,
        //     say what the operator must do (console breaker panel /
        //     credentials).
        // Remaining = the executed CHAIN (covers combo member lists that span
        // tiers, where a tier-peek would read the wrong pool) minus the
        // attempted path, gated by the non-consuming per-model breaker peek —
        // so trips that happened during this very run are counted — and by
        // the key's model-access policy, which the pool filter applied
        // inside executeCandidatePool.
        const lastErr = execResult.lastError;
        if (lastErr instanceof IrUnsupportedError) throw lastErr;
        const accessPolicy = context?.modelAccess;
        const remaining = chain.filter(
          (m) =>
            !execResult.failoverPath.includes(m.id) &&
            !execResult.structuralSkips?.some((skip) => skip.model === m.id) &&
            this.getCircuitBreakerManager().isAvailable(m.id) &&
            (!accessPolicy || isModelAllowedInTiers(m.id, accessPolicy, this.registry.tiersOf(m))),
        );
        throw routeExhaustedError(
          comboId ? `combo '${comboId}'` : `tier '${actualTier}'`,
          execResult.failoverPath,
          lastErr,
          remaining,
          execResult.earliestRetryAfterSeconds,
          execResult.poolDeadlineHit === true || execResult.earliestWaitExpired === true
        );
      }

      finalResponse = execResult.response;
      actualModel = execResult.modelUsed!;
      actualTier = execResult.tierUsed!;
      poolTiming = execResult.timing;
      upstreamStream = execResult.transport;
      servedEgress = execResult.egress;
      // Recompute `actualEffort` against the model that ACTUALLY served the
      // request — failover may have shifted to a different model than the
      // one `pickModelForEffort` originally picked, with a different effort
      // translation/ceiling. The header / ExecutionResult must reflect reality.
      {
        const r = this.resolveServedEffort(actualModel, requestedEffort, actualTier, budgetTokens, execResult.effortMap);
        actualEffort = r.actualEffort;
        reasoningDegraded = r.degraded;
      }
      // The pool owns the failover verdict: a leader that was attempted and
      // rejected shifts the served model, and the direct path must report that
      // exactly like the cascade leads do (gate-skipped candidates are NOT
      // failovers — they were never attempted).
      failoverOccurred = execResult.failoverOccurred;
      failoverAttempts = execResult.failoverAttempts;
      failoverPath = execResult.failoverPath;
      structuralSkips = execResult.structuralSkips ?? [];
      degradedMediaParts = execResult.degradedMediaParts ?? 0;
      degradedMediaKinds = execResult.degradedMediaKinds ?? [];
      inplaceRetries = execResult.inplaceRetries;
      servedCredentialPrefix = execResult.servedCredentialPrefix;
      servedNativeChainPlan = execResult.nativeChainPlan;
      servedCompression = execResult.compression;

      // Explicit-mode pin write-back: when the explicitly named model itself
      // served the request at the session's current ceiling tier, migrate the
      // session pin onto it — keeps the pin coherent with actually-used
      // models (KV-cache locality) without ever rewriting the client's choice.
      if (
        explicitModel &&
        execResult.modelUsed?.id === explicitModel.id &&
        sessionMode === 'explicit'
      ) {
        const sess = this.sessionManager.getSession(sessionId, sessionKeyId);
        if (sess && sess.maxTier === explicitModel.tier && sess.pinnedModel !== explicitModel.id) {
          this.sessionManager.repinModel(sessionId, explicitModel, sessionKeyId);
        }
      }
    }
    } catch (execErr) {
      if (ratchetBornThisTurn) {
        this.sessionManager.discardUnservedBirth(sessionId, sessionKeyId, wasPlaceholderSnapshot);
      } else if (purpose.stateful && sessionMode !== 'stateless' && sessionMode !== 'bypass') {
        this.sessionManager.rollbackUnservedTurn(sessionId, priorSessionActiveAt, ratchetTouchedAt, sessionKeyId);
      }
      throw execErr;
    }

    // 6. Post-Turn Registration: Register completed turn prefix fingerprint for zero-header tracking
    // Uses the PRE-compression snapshot (see 2B): clients always resend
    // uncompressed bytes, so the chain must be indexed on original content.
    // The assistant echo keeps tool_calls — the canonical serializer absorbs
    // the client's resend drift (dropped `type`, re-compacted argument JSON),
    // and a content-only registration made every tool-call boundary of an
    // agent loop unmatchable.
    // Credential affinity needs nothing here: executeCandidatePool already
    // persisted the bind/rebind right after the successful call (this point
    // would only ever see a still-unbound session when no multi-credential chain
    // was in play — nothing to bind).
    if (purpose.stateful) {
      if (ratchetBornThisTurn && !comboId && !explicitModel) {
        const birthTier =
          !cascadeEligible || fallbackOccurred || TIER_RANK[actualTier] > TIER_RANK[decision.targetTier]
            ? actualTier
            : decision.targetTier;
        const birthModelId =
          !cascadeEligible || fallbackOccurred
            ? actualModel.id
            : (preferredModel?.id ?? actualModel.id);
        const birthProvider =
          !cascadeEligible || fallbackOccurred
            ? actualModel.provider
            : (preferredModel?.provider ?? actualModel.provider);
        this.sessionManager.finalizeSessionBirth(
          sessionId, birthTier, birthModelId, birthProvider, sessionKeyId,
        );
      } else if (deferredEscalation) {
        const escTier =
          sessionMode === 'ratchet' && TIER_RANK[actualTier] > TIER_RANK[deferredEscalation.tier]
            ? actualTier
            : deferredEscalation.tier;
        const escModelId =
          !cascadeEligible || fallbackOccurred
            ? actualModel.id
            : (preferredModel?.id ?? deferredEscalation.modelId);
        const escProvider =
          !cascadeEligible || fallbackOccurred
            ? actualModel.provider
            : (preferredModel?.provider ?? deferredEscalation.provider);
        this.sessionManager.commitRatchetEscalation(
          sessionId, escTier, escModelId, escProvider, sessionKeyId,
        );
      } else {
        if (deferredHistoryTier) {
          this.sessionManager.commitTurnHistory(sessionId, deferredHistoryTier, sessionKeyId);
        }
        if (pendingRepinModel && !shouldResetRatchet) {
          this.sessionManager.repinModel(sessionId, pendingRepinModel, sessionKeyId);
        }
      }
      const ownsCapabilityEpoch = !comboId && !explicitModel && this.sessionManager.claimCapabilityEpoch(
        sessionId, capabilityEpochRevision, isCapabilityEpochReset, sessionKeyId,
      );
      if (ownsCapabilityEpoch && capabilityMigrationPending && degradedMediaParts === 0 &&
          evaluateModelCapability(actualModel, effectiveCaps).status !== 'unsupported') {
        this.sessionManager.migrateSessionForCapability(
          sessionId, actualModel, actualTier, [], sessionKeyId,
        );
      }
      if (ownsCapabilityEpoch) {
        const degradedSet = new Set<string>(degradedMediaKinds);
        const satisfiedTurnCaps = turnCaps.all.filter((cap) => !degradedSet.has(cap));
        if (isCapabilityEpochReset) {
          if (shouldResetRatchet) {
            this.sessionManager.commitRatchetReset(
              sessionId, actualTier, actualModel.id, actualModel.provider, sessionKeyId,
            );
          }
          this.sessionManager.setSessionCapabilities(sessionId, satisfiedTurnCaps, sessionKeyId);
        } else if (degradedSet.size > 0) {
          const existingCaps = this.sessionManager.getSession(sessionId, sessionKeyId)?.requiredCapabilities ?? [];
          const reconciled = [...existingCaps, ...satisfiedTurnCaps].filter((cap) => !degradedSet.has(cap));
          this.sessionManager.setSessionCapabilities(sessionId, reconciled, sessionKeyId);
        } else if (satisfiedTurnCaps.length > 0) {
          this.sessionManager.updateSessionCapabilities(sessionId, satisfiedTurnCaps, sessionKeyId);
        }
      }
      const commitEpochDigest =
        ownsCapabilityEpoch ||
        ((comboId || explicitModel) &&
          this.sessionManager.capabilityEpochRevision(sessionId, sessionKeyId) === capabilityEpochRevision);
      this.sessionManager.registerCompletedTurn(
        sessionId,
        fingerprintItems,
        finalResponse.output,
        sessionKeyId,
        commitEpochDigest ? epochRequestDigest : null,
      );
    }
    // 7. Post-turn observability
    const latencyMs = Date.now() - startTime;

    // Streaming decode timing (industry TTFT/TPS split), from the committed
    // attempt's stamps: ttftMs = process start → first forwarded chunk (the
    // user-perceived time to first token — routing, queueing, prefill AND any
    // failed attempt that preceded the commit all belong here), genMs = first
    // chunk → fully drained stream (the decode window that console decode-TPS
    // divides by). Both undefined when the turn never streamed (buffered
    // execution, relay off, or a relay whose wire had no streaming executor).
    const ttftMs = poolTiming ? poolTiming.firstChunkAt - startTime : undefined;
    const genMs = poolTiming ? poolTiming.streamEndAt - poolTiming.firstChunkAt : undefined;
    // Perceived stall ratio numerator: total time the committed stream spent
    // frozen in gaps of ≥ PERCEIVED_STALL_MS. Carried straight through —
    // measured, not derived, so there is no second definition to drift from.
    // The session divides the summed value by its summed decode windows
    // (stallRatio).
    const stalledMs = poolTiming?.stalledMs;

    // Thinking-level observability. Two cases that warrant a warn:
    //   1. Client asked for thinking but the actually-served model can't do
    //      thinking at all — payload builder silently dropped the fields.
    //   2. Client asked for `requested` effort but the served model can only
    //      reach `actualEffort` (downgraded). This is by design (per
    //      operator policy 2026-10), but a separate warn + response header
    //      keeps the client honest about what they got.
    // `wantsThinking` = the client actually wants the model to think, which
    // means they sent a real level (low..max) or an explicit `max_thinking_tokens`.
    // `'none'` is a real effort value meaning "no thinking" — NOT a request
    // for thinking that the model failed to honor. An omitted field is also
    // not a request for thinking (model uses its own default).
    const servedEffort = effortOf(normalizedRequest);
    const wantsThinking =
      (servedEffort != null && servedEffort !== 'none') ||
      (typeof budgetTokens === 'number' && budgetTokens > 0);
    // 5-level default: `none` is a client toggle, not a capability.
    const modelEfforts = modelSupportsEfforts(
      actualModel.supportedReasoningEfforts,
      actualModel.supportsReasoningEffort,
      actualModel.reasoningDisableable
    ) ?? [];
    const supportsAnyThinking = modelEfforts.some((e) => e !== 'none');
    // Both warn paths go through the dedup + rate-limit warn throttle: at
    // QPS a misconfigured pool would otherwise print one warn per request.
    // Key = (condition, model, requested-effort) so operators can pin the
    // exact (model × asked-effort) tuple from a single line, and repeat
    // counts fold into the first line so persistent misconfig is visible
    // without becoming noise.
    const throttle = getWarnThrottle();
    if (wantsThinking && !supportsAnyThinking) {
      const key = `no-capability|${actualModel.id}|${actualModel.wire ?? 'openai-chat'}`;
      throttle.warn(
        key,
        `[ocr] thinking-level request served by '${actualModel.id}' (${actualModel.wire ?? 'openai-chat'} wire) — ` +
        `model has no thinking-effort capability, thinking controls were silently dropped.`
      );
    }
    if (
      reasoningDegraded &&
      requestedEffort !== undefined &&
      actualEffort !== undefined &&
      requestedEffort !== actualEffort
    ) {
      const requestedRank = EFFORT_LADDER.indexOf(requestedEffort);
      const actualRank = EFFORT_LADDER.indexOf(actualEffort);
      const gap = requestedRank - actualRank;
      const key = `downgrade|${actualModel.id}|${requestedEffort}->${actualEffort}`;
      throttle.warn(
        key,
        `[ocr] thinking effort downgraded: client requested '${requestedEffort}', ` +
        `served '${actualEffort}' on model '${actualModel.id}' (gap=${gap} levels, ` +
        `model supports [${modelEfforts.join(', ') || 'none'}])`
      );
    }

    const usage = finalResponse.usage;
    const cachedTokens = PromptOptimizer.extractCachedTokens(usage);
    // Stripped-signature count (ADR-0033 amendment): each surface strips
    // opaque signed/encrypted fields its wire cannot carry before the strict
    // encoder sees them — chat strips every signature it renders, while
    // Anthropic/Responses strip foreign-issued blobs (and drop unreachable tool
    // call signatures) per the issuer rule. Counted HERE with the same pure
    // rules over the same canonical response so the trace and the X-OCR header
    // report exactly what the surface strips. The response is NOT mutated:
    // capture/history keep the signatures for same-provider replay.
    const strippedSignatures =
      context?.wire === 'openai-chat'
        ? stripSignedResponseForChat(finalResponse).stripped || undefined
        : context?.wire === 'anthropic-messages'
          ? stripForeignSignatureResponse(finalResponse, 'anthropic-messages', { dropOpaqueReasoning: true }).stripped || undefined
          : context?.wire === 'openai-responses'
            ? stripForeignSignatureResponse(finalResponse, 'openai-responses').stripped || undefined
            : context?.wire === 'google-gemini'
              ? stripForeignSignatureResponse(finalResponse, 'google-gemini', { dropOpaqueReasoning: true }).stripped || undefined
              : undefined;
    // Protocol-native chain snapshot commit (ADR-0062). Only the served
    // candidate's restore plan is committed; the upstream response node is
    // captured from the raw canonical output BEFORE any surface stripping, so
    // opaque state stays available to the target protocol on later turns.
    const actualProtocol = protocolForWire(actualModel.wire ?? 'openai-chat');
    let nativeChainResult: NativeChainResult | undefined;
    if (servedNativeChainPlan) {
      const plan = servedNativeChainPlan;
      const baseResult: NativeChainResult = {
        outcome: plan.outcome,
        protocol: plan.scope.protocol,
        ...(plan.reason ? { reason: plan.reason } : {}),
        ...(plan.restoredItems > 0 ? { restoredItems: plan.restoredItems } : {}),
        ...(plan.droppedNativeItems > 0 ? { droppedNativeItems: plan.droppedNativeItems } : {}),
      };
      const clientAbortedBeforeCommit = context?.didClientLeave
        ? context.didClientLeave()
        : context?.isClientGone?.() === true || context?.signal?.aborted === true;
      if (!plan.committedCandidates || plan.outcome === 'failed') {
        nativeChainResult = baseResult;
      } else if (clientAbortedBeforeCommit) {
        nativeChainResult = { ...baseResult, reason: baseResult.reason ?? 'client_aborted', committed: false };
      } else if (finalResponse!.status !== 'completed') {
        nativeChainResult = { ...baseResult, reason: baseResult.reason ?? `response_${finalResponse!.status}`, committed: false };
      } else {
        const responseDraft = draftFromResponse(finalResponse!.output ?? [], context!.wire!, Date.now(), actualProtocol);
        if (!responseDraft) {
          nativeChainResult = { ...baseResult, outcome: 'failed', reason: 'response_projection_failed', committed: false };
        } else {
          try {
            const commit = this.nativeChainStore.commit({
              principalHash: plan.principalHash,
              sessionId: plan.sessionId,
              scope: plan.scope,
              baseRevision: plan.baseRevision,
              ...(plan.baseIncarnation !== undefined ? { baseIncarnation: plan.baseIncarnation } : {}),
              baseNodes: plan.baseNodes,
              responseDraft,
            });
            nativeChainResult = {
              ...baseResult,
              committed: commit.committed,
              ...(commit.committed && commit.cleanupScopes > 0 ? { cleanupScopes: commit.cleanupScopes } : {}),
              ...(!commit.committed && commit.reason
                ? { reason: baseResult.reason ? `${baseResult.reason}:${commit.reason}` : `commit_${commit.reason}` }
                : {}),
            };
          } catch (error) {
            throttle.warn(
              'native-chain-commit',
              `[ocr] native chain commit failed: ${error instanceof Error ? error.message : String(error)}`
            );
            nativeChainResult = { ...baseResult, committed: false, reason: 'commit_error' };
          }
        }
      }
    } else if (context?.wire && nativeChainEnabled(context.wire, actualProtocol)) {
      nativeChainResult = {
        outcome: 'disabled',
        protocol: actualProtocol,
        ...(nativeDisabledReason ? { reason: nativeDisabledReason } : {}),
      };
    }
    this.tracker.record({
      tier: actualTier,
      fallbackOccurred,
      inputTokens: usage?.inputTokens ?? 0,
      cachedTokens,
      outputTokens: usage?.outputTokens ?? 0,
      reasoningTokens: usage?.reasoningTokens ?? 0,
      latencyMs,
    });

    // 7b. Sliding-window accounting (ratelimit engine). A completed
    // generation is ONE terminal fact recorded exactly here — success is the
    // only path that produces usage, and the request slots were already
    // consumed at the gates (inbound: auth preHandler, outbound: dispatch
    // above), so failed turns carry usage: 0 without a second ledger write.
    // Cached tokens are included in input; reasoning tokens in output.
    const rlUsage = {
      tokens: (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0),
      // A vendor-reported committed cost (plugin wires whose upstream bills
      // itself, e.g. qoder credits) is the invoice; the catalog table is only
      // an estimate and exists as the fallback for wires that report none.
      costUsd: usage?.vendorCostUsd ?? computeRequestCost(usage, actualModel.pricing),
    };
    let usageCredentialPrefix: string | undefined;
    {
      const rl = getRateLimiter();
      const clientKeyId = keyIdentityOf(context)?.id;
      if (clientKeyId) rl.recordUsage(apiKeySubject(clientKeyId), rlUsage);
      // The credential that SERVED (same default-credential degeneracy as the pool gate,
      // so single-credential providers carry usage too). `servedUsagePrefix`
      // also feeds the trace record below (execution.credentialKeyHashPrefix):
      // one credential attribution, two consumers (ratelimit subject + quota
      // pairing).
      const servedUsagePrefix =
        servedCredentialPrefix ?? this.registry.getCredentialChain(actualModel.provider)?.[0]?.keyHashPrefix;
      if (servedUsagePrefix) rl.recordUsage(credentialSubject(actualModel.provider, servedUsagePrefix), rlUsage);
      usageCredentialPrefix = servedUsagePrefix;
    }

    // 7B. Experience-table write (ADR-0011) — post-success only: a failed turn
    // leaves no trace, so only served truth is learned. The judge_confident write
    // records what ACTUALLY served (failover/cascade truth), skipping
    // schema-cascade turns where the lite lead owns the tier decision.
    // Directives deliberately write NOTHING back: a manual override is an
    // operator/user decision, not statistical experience to bake into routing.
    // A NO-OP directive changed nothing, so the ordinary observation stays
    // learnable; a directive that CHANGED an axis skips the write entirely.
    // A session-ratchet REWRITE is also skipped: persisting the session ceiling
    // under a prompt hash would turn one conversation's peak into every future
    // conversation's starting tier (ADR-0011 §2). A monotonic upgrade still
    // writes the judge's own tier.
    if (routeEntriesOn && promptHash) {
      const entryStore = getRouteEntryStore();
      if (
        decision.decisionSource === 'judge_prior' &&
        (decision.confidence ?? 0) >= JUDGE_CONFIDENT_THRESHOLD &&
        !decision.needsSchemaValidation &&
        !tierDirectiveChanged &&
        !effortDirectiveChanged &&
        !ratchetRewroteTier &&
        (decision.priorSignal === undefined || decision.priorSignal.tier === decision.targetTier) &&
        actualTier === decision.targetTier
      ) {
        entryStore.upsert(
          {
            promptHash,
            tier: actualTier,
            effort: effortSource === 'judge' ? requestedEffort : undefined,
            source: 'judge_confident',
            confidence: decision.confidence,
            // ADR-0001 §4a / ADR-0011 §1: the variant the judge read is the
            // row's scope — the write lands under (promptHash, variant) and
            // only a request resolving to that variant can hit it.
            criteriaProfile,
            // Display aid only: client metadata envelopes (Cursor's
            // `<timestamp>`, Claude Code's `<system-reminder>`) are dropped so
            // the snippet names the prompt, not a clock reading or harness
            // boilerplate — same 200-char display-aid precedent as the session
            // attachOrigin, same harness profile as the title.
            snippet:
              routeGate.snippetEnabled === false
                ? undefined
                : (envelopeHints.declaredPrompt ??
                  (lastUserText
                    ? clipDisplayText(
                      displayPromptText(lastUserText, { profile: envelopeHints.profile })
                    ) || undefined
                    : undefined)),
          },
          sessionId
        );
        appendRoutingLedger({
          kind: 'entry_write',
          sessionId,
          promptHash,
          detail: { source: 'judge_confident', tier: actualTier, confidence: decision.confidence, criteriaProfile },
        });
      }
    }
    // 8. Session Trajectory Recording. The record is keyed by its own
    // `requestId` (ADR-0021); the caller's `clientRequestId` is stored beside
    // it as correlation only, because a caller may reuse one value for every
    // request of a conversation.

    // Display-only prompt text. The write-time boundary decides whether this
    // request opened a turn; a tool-result continuation carries the previous
    // prompt in its history and must not render a duplicate header. Text is
    // never consulted to DECIDE that boundary — `isPromptStart` is.
    const lastUserTextForSummary = messageText(lastUserMessage(normalizedRequest.input));
    // ADR-0051: one placement plan for the observability pair below — the SAME
    // boundary the encoders consume, so a trace row cannot disagree with the
    // payload that went out.
    const systemPlanForTrace = planSystemPlacement(normalizedRequest.input);
    // Fixed-prefix size (instructions + tool definitions) for the console's
    // overhead advisory. Reported, never acted on: `prefixBytesOf` explains why
    // the gateway hands these bytes to every model unchanged.
    const prefixBytes = prefixBytesOf(normalizedRequest);
    const droppedToolDefs = droppedPortableChatTools(normalizedRequest, servedWire);
    const requestedMaxOutputTokens = normalizedRequest.generation?.maxOutputTokens;
    const outputCap = actualModel.maxOutputTokens;
    const clampedMaxOutputTokens = typeof requestedMaxOutputTokens === 'number' &&
      typeof outputCap === 'number' &&
      outputCap > 0 &&
      requestedMaxOutputTokens > outputCap
      ? { requested: requestedMaxOutputTokens, applied: outputCap }
      : undefined;
    // Anthropic wire only: thinking headroom can force the budget to shrink or
    // drop under the served model's output cap. Reported independently from
    // `maxOutputTokensClamped` (the two events can happen together).
    const thinkingBudgetAdjusted = servedWire === 'anthropic-messages'
      ? fitAnthropicMaxTokens(normalizedRequest, outputCap).adjustment
      : undefined;
    const foldedSummaryItems = foldedReasoningSummaries(normalizedRequest, servedWire);
    const userPromptSummary = requestTurn.isPromptStart
      ? (envelopeHints.declaredPrompt ??
        clipDisplayText(displayPromptText(lastUserTextForSummary, { profile: envelopeHints.profile })))
      : '';

    this.traceTracker.record({
      requestId,
      ...(clientRequestId ? { clientRequestId } : {}),
      sessionId,
      ...(preResolvedSession.agentRole === 'subagent'
        ? {
          sessionTree: {
            ...(preResolvedSession.parentSessionId
              ? { parentSessionId: preResolvedSession.parentSessionId }
              : {}),
            rootSessionId: preResolvedSession.rootSessionId,
            ...(preResolvedSession.agentId ? { agentId: preResolvedSession.agentId } : {}),
            agentRole: 'subagent' as const,
          },
        }
        : {}),
      requestNumber: sessionRequestCount,
      turnIndex: requestTurn.turnIndex,
      isPromptStart: requestTurn.isPromptStart,
      turnDecision: requestTurn.turnDecision,
      timestamp: startTime,
      // Key attribution on the lightweight session trajectory as well (works
      // even with capture disabled): which application's key drove this turn.
      apiKey: keyIdentityOf(context),
      request: {
        model: request.model || 'auto',
        userPromptSummary,
        ...(firstUserSummary ? { firstUserSummary } : {}),
        messageCount: normalizedRequest.input.length,
        hasSystemPrompt: Boolean(normalizedRequest.instructions)
          || normalizedRequest.input.some((item) => item.type === 'message' && (item.role === 'system' || item.role === 'developer')),
        hasToolsOrSchema: hasToolsOrSchema(normalizedRequest),
        // Bytes of the repeated prefix this request carried; `0` is a measured
        // zero, absent means the trace predates the fields.
        systemPromptBytes: prefixBytes.systemBytes,
        toolsSchemaBytes: prefixBytes.toolsBytes,
        // Compression stages that ACTUALLY ran on the served candidate, so
        // savings and fail-open skips stay measurable per request.
        ...(servedCompression ? { compression: servedCompression } : {}),
        // ADR-0053: counted against the wire that actually served, on the same IR the
        // encoder received, so the reported number describes this response and not a
        // candidate that was planned and skipped.
        droppedCacheMarkers: planCacheMarkers(normalizedRequest, servedWire).dropped,
        // Output-token ask lowered to the served model's declared catalog cap
        // (never silent: the requested and applied values ride the trace).
        ...(clampedMaxOutputTokens ? { maxOutputTokensClamped: clampedMaxOutputTokens } : {}),
        ...(thinkingBudgetAdjusted ? { thinkingBudgetAdjusted } : {}),
        // ADR-0054 §4: non-text tool_result parts the served wire's text-only tool
        // slot replaced with a `[<kind> omitted]` placeholder, on the same IR the
        // encoder received, so a lossy degradation is countable and never silent.
        degradedToolResultParts: degradedToolResultParts(normalizedRequest, servedWire, actualModel),
        ...(degradedMediaParts > 0 ? { degradedMediaParts, degradedMediaKinds } : {}),
        // Portable Chat wires drop hosted/builtin and custom tool definitions they
        // cannot carry; count and names are stamped on the served wire so the loss
        // is visible on the trace and the session console.
        droppedToolDefs: droppedToolDefs.length,
        ...(droppedToolDefs.length > 0 ? { droppedTools: droppedToolDefs } : {}),
        // Reasoning history items whose prompt-bearing `summary[]` the served
        // wire folded into the item text (ADR-0033 amendment, portable projection).
        foldedReasoningSummaries: foldedSummaryItems,
        // Response shape actually written to the client (surface-owned: the
        // C-3-normalized ask, or `client.mode: always` forcing SSE).
        clientStream: context?.clientStream === true,
        // Inbound protocol surface the client addressed (chat / anthropic /
        // responses / gemini) — the console's protocol column reads it directly.
        inboundWire: context?.wire as 'openai-chat' | 'anthropic-messages' | 'openai-responses' | 'google-gemini' | undefined,
        clientHeaders: extractClientHeaders(context?.headers),
        ...(clientRef ? { clientRef } : {}),
        // ADR-0051: how many instructions arrived mid-conversation, and which
        // placement regime the served wire put them under. Counted on the
        // normalized inbound IR, so it names what the client sent even when the
        // encoder folded it away.
        midConversationSystemCount: systemPlanForTrace.midConversation.length,
        midConversationSystemPlacement: systemPlanForTrace.midConversation.length === 0 && systemPlanForTrace.expired.length > 0
          ? 'clear-at-expired'
          : systemPlacementFor(servedWire, actualModel.compatibility),
      },
      routing: {
        targetTier: actualTier,
        confidence: decision.confidence,
        reason: decision.reason,
        reasonCode: decision.reasonCode,
        reasonParams: decision.reasonParams,
        sessionRatchetApplied: ratchetApplied,
        sessionLookupType: preResolvedSession.lookupType,
        decisionSource: decision.decisionSource,
        isPrimary: decision.isPrimary,
        priorSignal: decision.priorSignal,
      },
      execution: {
        modelUsed: actualModel.id,
        provider: actualModel.provider,
        credentialKeyHashPrefix: usageCredentialPrefix,
        tierUsed: actualTier,
        latencyMs,
        // OUTBOUND protocol wire the served attempt ran on (distinct from the
        // inbound surface unless the turn is a passthrough).
        wireKind: actualModel.wire,
        ttftMs,
        genMs,
        stalledMs,
        fallbackOccurred,
        // Provider call transport of the served attempt — the OUTBOUND stream
        // tag (ADR-0008 §1). 'sse' with clientStream:false is the accumulate
        // mode: the gateway read a stream and answered in JSON.
        upstreamStream,
        // Outbound egress of the served attempt (ADR-0018 vocabulary), as
        // resolved at the dial. Absent = unknown (legacy row / plugin-owned
        // transport / mock), never read as direct.
        ...(servedEgress
          ? {
              egress: servedEgress.mode,
              ...(servedEgress.mode === 'proxy' ? { egressProxy: servedEgress.origin } : {}),
            }
          : {}),
        fallbackReason,
        failoverOccurred,
        failoverAttempts,
        failoverPath,
        // Members of the chain this turn could not even encode — reported apart
        // from failover because nothing was dialed on them (ADR-0033 amendment).
        ...(structuralSkips.length > 0 ? { structuralSkips } : {}),
        inplaceRetries,
        // Thinking-effort observability — the same values ExecutionResult
        // carries onto the X-OCR-Thinking-* headers; recorded per turn so
        // the console's session detail can show requested vs served levels.
        // effortSource attributes the ask to its author (ADR-0012).
        requestedEffort,
        actualEffort,
        reasoningDegraded,
        effortSource,
        ...(strippedSignatures ? { strippedSignatures } : {}),
        ...(nativeChainResult ? { nativeChain: nativeChainResult } : {}),
      },
      finops: {
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        cachedTokens,
        costUsd: rlUsage.costUsd,
        ...((actualModel.provider === 'opencode' || actualModel.provider === 'opencode-go') &&
          usage?.openCodeBalanceCostUsd !== undefined
          ? { openCodeBalanceCostUsd: usage.openCodeBalanceCostUsd }
          : {}),
      },
    });

    // 8B. Snapshot handoff plane (ADR-0038 / ADR-0040). Same seam as the trace,
    // so the two observation planes name the same turn identically; the canonical
    // response is only co-scoped with the ids HERE, which is why the store cannot
    // be fed from the transport's serialized bytes. Fail-open inside `recordTurn`.
    if (purpose.stateful && snapshotRequest && !snapshotRecorded) {
      snapshotRecorded = true;
      // A COMPLETED upstream request over a client that had already gone away is
      // NOT a completed conversation record: the response was drained into a dead
      // socket. Record it as `aborted` so a later reader (or a handoff) never
      // believes the model's full answer reached anyone (ADR-0040). The STICKY
      // probe is preferred — by this point `isClientGone` may read "dead" even
      // for a clean turn (socket torn down after a full send).
      const clientGoneBeforeWrite = context?.didClientLeave
        ? context.didClientLeave()
        : context?.isClientGone?.() === true;
      this.snapshotStore.recordTurn({
        sessionId,
        apiKeyId: keyIdentityOf(context)?.id ?? '',
        turnIndex: requestTurn.turnIndex,
        requestId,
        ts: startTime,
        servedModel: actualModel.id,
        ...(clientGoneBeforeWrite
          ? { outcome: 'aborted' as const, abortReason: 'client-abort' as const }
          : {}),
        request: snapshotRequest,
        response: {
          status: finalResponse!.status,
          ...(finalResponse!.reason ? { reason: finalResponse!.reason } : {}),
          output: finalResponse!.output ?? [],
          usage: finalResponse!.usage,
        },
      });
    }

    const breakerState = cbManager.getSnapshot(actualModel.id)?.state ?? 'CLOSED';
    // additive keys only — older readers keep reading
    // breakerState alone: when the turn ran in model-credential mode, expose the serving
    // credential's breaker snapshot and the model's availability aggregate.
    const scopedBreakerSnap = servedCredentialPrefix ? cbManager.getModelCredentialBreaker(actualModel.id, servedCredentialPrefix)?.getSnapshot() : undefined;
    const modelAvailability = servedCredentialPrefix ? this.registry.modelAvailable(actualModel) : undefined;

    return {
      response: finalResponse!,
      tierUsed: actualTier,
      modelUsed: actualModel.id,
      decisionSource: decision.decisionSource,
      isPrimary: decision.isPrimary ?? isPrimaryTurn,
      priorSignal: decision.priorSignal,
      protocolUsed: protocolForWire(actualModel.wire ?? 'openai-chat'),
      responsesCompactionOrigin: finalResponse!.responsesCompactionOrigin,
      fallbackOccurred,
      fallbackReason,
      failoverOccurred,
      failoverAttempts,
      failoverPath,
      ...(structuralSkips.length > 0 ? { structuralSkips } : {}),
      ...(degradedMediaParts > 0 ? { degradedMediaParts, degradedMediaKinds } : {}),
      inplaceRetries,
      breakerState,
      servedCredentialPrefix,
      scopedBreakerSnap,
      modelAvailability,
      sessionId,
      sessionRatchetApplied: ratchetApplied,
      sessionLookupType: preResolvedSession.lookupType,
      requestId,
      latencyMs,
      ttftMs,
      genMs,
      stalledMs,
      clientStream: context?.clientStream === true,
      upstreamStream,
      // Reasoning-effort observability — server.ts reads these to set
      // X-OCR-Thinking-{Requested,Actual,Degraded} headers so the client
      // can see whether they got the level they asked for.
      requestedEffort,
      actualEffort,
      reasoningDegraded,
      effortSource,
      // Variant observability — route handlers read this to set the
      // X-OCR-Variant header (sibling `base-variant` / `base#variant`).
      variantUsed,
      ...(strippedSignatures ? { strippedSignatures } : {}),
      ...(nativeChainResult ? { nativeChain: nativeChainResult } : {}),
    };
  }

  /**
   * Post-execution contract: translate the client ask through the
   * SERVED model's effort translation for the pool it served from
   * (`none` included), clamp to its declared capability, and mirror the
   * client exactly when nothing is in play. `degraded` compares the final
   * value against what the client asked (`undefined` / `'none'` count as the
   * none level).
   */
  private wireConsumesBudgetNatively(wire?: string): boolean {
    return wire === 'anthropic-messages' || wire === 'google-gemini' || wire === 'openai-responses';
  }

  private resolveServedEffort(
    model: ModelRegistration,
    requestedEffort: ReasoningEffort | undefined,
    servedTier: TierLevel,
    budgetTokens?: number,
    /** Execution-time translation (e.g. a served member's own table) — when the
     *  serving path already resolved one, it MUST be reused rather than
     *  re-derived from the pool, because a directly-addressed combo has no
     *  pool to re-derive from (ADR-0003). */
    effortMapOverride?: EffortMap,
  ): { actualEffort: ReasoningEffort | undefined; degraded: boolean } {
    const effectiveRequested =
      requestedEffort ??
      (typeof budgetTokens === 'number' && budgetTokens > 0 && !this.wireConsumesBudgetNatively(model.wire)
        ? effortFromThinkingBudget(budgetTokens)
        : undefined);
    const ask = effectiveRequested ?? 'none';
    const target = applyEffortMap(effortMapOverride ?? this.registry.effortMapFor(model, servedTier), ask);
    const supported = modelSupportsEfforts(model.supportedReasoningEfforts, model.supportsReasoningEffort, model.reasoningDisableable) ?? [];
    const alwaysThink = model.reasoningDisableable === false;
    // EXPLICITLY declared no level control (`supportedReasoningEfforts: []`) or a
    // declared table WITHOUT `none`: a level the model cannot honour was never
    // sent (the wire omits it), so the honest account is "nothing in play", not
    // a rewritten `none`. Reporting `none` would claim a thinking-off the
    // gateway never requested — and on a table without `none` that field would
    // 400 (official: OpenAI `gpt-5`/`gpt-6-astra`, Gemini 3.x). An UNDECLARED
    // set (`undefined`) keeps the legacy clamp below.
    if (
      // A disableable:false model with a declared ladder clamps to its rung
      // (below) — never an omission. Only the no-rung shapes are handled here.
      !(alwaysThink && supported.length > 0) &&
      ((isDeclaredNoControl(model.supportedReasoningEfforts) && target !== 'none') ||
        (target === 'none' && effectiveRequested !== undefined && declaresLadderWithoutNone(model.supportedReasoningEfforts)))
    ) {
      // A level the model cannot honour was never sent (the wire omits it), so
      // the honest account is "nothing in play", not a rewritten `none`.
      // Reporting `none` would claim a thinking-off the gateway never
      // requested — and on a table without `none` that field would 400.
      const explicitlyAsked = effectiveRequested !== undefined;
      return { actualEffort: undefined, degraded: explicitlyAsked };
    }
    // ADR-0035 absolute withholding: an always-think model with a declared
    // ladder can NEVER serve `none` — not even for an explicit client none-ask
    // or an effortMap that translates to none. It clamps to its lowest rung.
    const forbidsNone = alwaysThink && supported.length > 0;
    if (target === 'none' && ask === 'none' && !forbidsNone) return { actualEffort: effectiveRequested, degraded: false };
    // `matchEffortToSupport` carries the always-think floor: a below-floor ask
    // on a model whose vendor forbids thinking-off serves its lowest declared
    // rung, never the `none` that earns a 400 (ADR-0035).
    let actual = target === 'none' && !forbidsNone ? 'none' : matchEffortToSupport(target, supported, alwaysThink, this.config.routing?.effortFallback ?? DEFAULT_ROUTING_EFFORT_FALLBACK);
    // Contradictory data: the vendor says always-think but the resolved ladder
    // is EMPTY (e.g. an operator override of only `none`, stripped to []).
    // There is no declared rung to clamp to; minting `none` would write the
    // forbidden thinking-off. Mirror the ask instead and let the vendor's own
    // wire-side clamp / replay be the net — never rewrite to `none` here.
    if (actual === 'none' && alwaysThink && supported.length === 0) {
      actual = ask;
    }
    return {
      actualEffort: actual,
      degraded: EFFORT_LADDER.indexOf(actual) < EFFORT_LADDER.indexOf(ask),
    };
  }

  /**
   * Resilient candidate-chain executor — the single
   * execution path shared by ALL entry modes (auto / explicit model / combo /
   * schema-assertion cascade). Callers resolve a candidate chain + policy
   * fields; this function only runs the loop.
   *
   * Chain contract: chain[0] is the leader (pinned model / explicit model /
   * combo leader), the rest follow failover order. When `allowEscalate` is
   * set (auto lite-tier only), the resolved escalation-tier models (see
   * `escalateTier`) are appended as a cross-tier escalation tail — Strict
   * Anti-Downgrade: plus chains never get lite models appended.
   *
   * Two-Tier Cost-Aware Resilience Architecture:
   * 1. In-Place Retry (Preserve Upstream KV Prompt Cache, Prevent 10x Cost Invalidation):
   *    Transient 5xx / timeouts trigger a fast in-place retry on the SAME candidate model
   *    with backoff + jitter. If the transient blip recovers, 100% of KV cache is retained!
   *    Hard errors (402 Quota Exhausted, 401 Auth) skip in-place retry instantly (0 wasted retries).
   *
   * 2. Hierarchical Failover: proceed across the chain while an untried
   *    candidate remains; the LAST candidate is always force-tried (a breaker
   *    rejection costs nothing upstream — when the whole chain is down this is
   *    the last-resort attempt). `attemptCap` is finite only where a cap is
   *    policy: 1 when failover is disabled, the full chain length for
   *    combo/opt-in chains. Auto routing passes POSITIVE_INFINITY — the shared
   *    failover window (`retry.failover.windowMs`, default 180 s) bounds the
   *    walk, skipping unavailable (breaker-open) candidates.
   *
   * Breaker gate: canExecuteScoped() here is the ONLY probe-consuming check in
   * the request path — every selection/filtering site uses the non-consuming
   * peek, so HALF_OPEN canary quota is never starved by lookups. Without a
   * selected credential the gate degenerates to the old model-level canExecute.
   *
   * each candidate is served through
   * the session's bound credential (keep while healthy), a FORCED failover
   * move (rebind persisted only after the new credential serves), or the
   * deterministic new-session spread. Only chain-less providers (no credential
   * chain registered) keep the baked-key no-prefix path; a single-credential
   * chain selects its real credential/prefix like any other chain.
   */
  private async executeCandidatePool(
    request: CanonicalRequest,
    opts: {
      chain: ModelRegistration[];
      tier: TierLevel;
      /**
       * How each chain entry derives its model-access tier and effort
       * translation: 'pool' (default) = every entry is decided against THIS
       * tier — virtual tier-alias access rules apply pool-wide and the pool's
       * claiming rule supplies the effortMap. 'member-home' = each member is
       * decided by its OWN home tier with its home translation (combo chains:
       * the composition spans tiers by design).
       */
      accessTierMode?: 'pool' | 'member-home';
      /**
       * The directly-addressed combo's PER-MEMBER effort tables, keyed by
       * member model id (ADR-0003). Each candidate looks up its OWN table;
       * a member with no table falls back to the per-candidate translation
       * from `accessTierMode` (its home tier). Only meaningful on a combo
       * chain — never a block-wide table.
       */
      comboEffortMaps?: ReadonlyMap<string, EffortMap>;
      /**
       * The tier the cross-tier escalation tail appends when `allowEscalate`
       * is set (default COST_MODE_TIER_CEILING). The caller resolves it once —
       * `fallback.escalateTier` in smart/quality, clamped to the ceiling in
       * cost mode — so the tail never hardcodes 'plus' (ADR-0001 §2).
       */
      escalateTier?: TierLevel;
      allowEscalate: boolean;
      /**
       * Cost mode's tier-INTERIOR policy for the cross-tier escalation tail
       * below (ADR-0001 §2): the tail walks ascending price instead of the
       * operator's declared weight order. Only the server-side cost pin sets
       * it — an explicit model, a client `forceTier` or a tier alias never
       * reaches this pool with it, so a client's choice is never
       * price-redirected. Absent = declared order (smart / quality).
       */
      costOrder?: boolean;
      attemptCap: number;
      label?: string;
      /** Per-key model access policy — candidates outside it are dropped before the loop. */
      modelAccess?: ModelAccessConfig;
      /** Pre-extracted capability requirements (wire-agnostic gate, ADR-0064). */
      capabilities?: RequestCapabilities;
      /** Search higher permitted tiers after structural refusals, before media fallback. */
      capabilitySearch?: { requirements: RequestCapabilities; maxTier?: TierLevel; allowedTiers?: readonly TierLevel[] };
      /** Candidates already excluded during pool construction, merged into trace `structuralSkips`. */
      prePoolSkips?: StructuralSkip[];
      /** Disable pass-2 media placeholder fallback (used by 5A cascade probe so 5B runs first). */
      disableMediaFallback?: boolean;
      /**
       * Permit gateway/upstream context-length skips on a lite lead even when
       * `allowEscalate` is false (used by 5A so 5B owns the single escalation dial).
       */
      allowContextOverflowSkip?: boolean;
      /**
       * Pre-turn session `lastActiveAt` captured before `applyRatchet` refreshes
       * it, so `credentialAffinity.cacheTtlMs` measures actual idle time.
       */
      sessionLastActiveAt?: number;
      /**
       * The client's ORIGINAL effort ask (undefined = omitted).
       * Each candidate serves through its own effortMap translated from this
       * value and clamped by its declared capability — the request copy
       * executed per candidate carries exactly what gets sent upstream.
       */
      requestedEffort?: ReasoningEffort;
      /**
       * Conversation session for credential affinity. Every
       * orchestrator request path passes it; absent or `bindAffinity: false`
       * still selects deterministically from the real credential chain.
       */
      sessionId?: string;
      /** API-key scope of `sessionId`; absent for gateway-minted global ids. */
      sessionKeyId?: string;
      /**
       * Gateway request id — deterministic seed for stateless/no-bind
       * credential selection (never persisted to session affinity).
       */
      requestId?: string;
      /** False for helper calls: trace under the session, bind nothing. */
      bindAffinity?: boolean;
      /**
       * Progressive-output relay from `process()`, already gated for
       * eligibility (config switch, non-assertion path). Present = the client
       * may receive upstream frames as they arrive.
       */
      relay?: StreamRelay;
      /**
       * Routing facts staged to the relay for each candidate attempt, so the
       * transport can flush the X-OCR routing headers with the first forwarded
       * chunk (the candidate is only known inside the pool).
       */
      streamRouting?: StreamRoutingFacts;
      /** Inbound client surface protocol for prefer-native dial. */
      inboundWire?: string;
      /** Frozen client-visible chain and policy for protocol-native snapshots. */
      nativeChain?: {
        clientInput: InputItem[];
        principalHash: string;
        allowed: boolean;
        disabledReason?: string;
      };
      /** Request-epoch digest used in the keyed headroom compression session. */
      compressionEpoch?: string;
      /**
       * Client abort signal. Aborted = the pool stops immediately: no breaker
       * record, no in-place retry, no failover (a re-dial would re-spend on a
       * dead client's turn — the cost reason the upstream is cancelled at all).
       */
      signal?: AbortSignal;
      /**
       * Request-level chain deadline (epoch ms). Passed by `process()` so a
       * lite → plus cascade shares ONE deadline instead of resetting the
       * failover window / `retry.totalBudgetMs` ceiling per pool: the earlier of
       * `now + totalBudgetMs` and `now + retry.failover.windowMs`.
       */
      poolDeadlineAt?: number;
    },
    upstreamEventContext?: UpstreamEventContext
  ): Promise<{
    success: boolean;
    response?: CanonicalResponse;
    modelUsed?: ModelRegistration;
    tierUsed?: TierLevel;
    failoverOccurred: boolean;
    failoverAttempts: number;
    failoverPath: string[];
    inplaceRetries: number;
    lastError?: any;
    /** Minimum remaining wait (seconds) across exhausted 429/503 candidates that stated Retry-After. */
    earliestRetryAfterSeconds?: number;
    /** True when the candidate loop stopped because `poolDeadlineAt` elapsed. */
    poolDeadlineHit?: boolean;
    /** True when the earliest tracked 429/503 wait already expired before exhaustion. */
    earliestWaitExpired?: boolean;
    /** True when the key's model policy left zero admissible candidates. */
    policyDenied?: boolean;
    /**
     * Candidates skipped WITHOUT spending an attempt because the dialed wire can
     * never encode this request. They are absent from `failoverPath` and from
     * `failoverAttempts` on purpose (ADR-0033 amendment: a structural refusal is
     * a verdict about the pair wire × request shape, so retrying cannot change
     * it and it must not shrink a combo's finite attempt budget). Callers exclude
     * them from the "still available" set.
     */
    structuralSkips?: StructuralSkip[];
    /** Media parts replaced with honest placeholders when no capable model existed (ADR-0064). */
    degradedMediaParts?: number;
    /** Capability atoms degraded to placeholders (e.g. `input:image`, `input:pdf`). */
    degradedMediaKinds?: string[];
    /**
     * The turn ended because the CLIENT aborted: the upstream was cancelled for
     * cost safety, no breaker record was made and no retry/failover ran. The
     * caller (snapshot plane) uses this to attribute the turn instead of
     * reading it as an upstream failure. No `response` is carried even though
     * the accumulator may hold partial events — the abort seam (ADR-0040)
     * already decided what the transport surfaces.
     */
    clientAborted?: boolean;
    /** Display-safe keyHash prefix of the credential that served (undefined = baked-key path). */
    servedCredentialPrefix?: string;
    /** Native-chain restore plan produced for the served attempt. */
    nativeChainPlan?: CandidateNativeChainPlan;
    /** Compression stages that ran on the served candidate. */
    compression?: CompressionTrace;
    /**
     * Wall-clock stamps (epoch ms) of the committed attempt's stream, present
     * only when that attempt streamed through the relay: firstChunkAt = first
     * forwarded chunk, streamEndAt = stream fully drained, stalledMs = the time
     * spent in gaps of ≥1 s between visible-output chunks (the perceived
     * stall-ratio numerator). The orchestrator converts them into the trace's
     * ttftMs/genMs/stalledMs.
     */
    timing?: { firstChunkAt: number; streamEndAt: number; stalledMs?: number };
    /**
     * Transport the SERVED attempt used: `'sse'` = the upstream SSE reader
     * ran (whether or not frames also reached the client), `'buffered'` = one
     * buffered provider call. Registry-reported, never inferred from timing.
     */
    transport?: 'sse' | 'buffered';
    /**
     * Outbound egress of the SERVED attempt, resolved immediately before its
     * dial (the proxy config hot-applies, so trace-time resolution could
     * describe a different dial). Undefined = unknown: the transport does not
     * report a dial base (plugin executor) or nothing was dialed (mock).
     */
    egress?: AttemptEgress;
    /**
     * The thinking-level translation that ACTUALLY applied to the served
     * candidate (a served member's own table, or the serving pool's claiming-rule
     * table). Post-execution effort accounting MUST reuse this instead of
     * re-deriving it — a directly-addressed combo has no pool to re-derive
     * from (ADR-0003).
     */
    effortMap?: EffortMap;
  }> {
    const { tier, allowEscalate, attemptCap, label } = opts;
    const cbManager = this.registry.getCircuitBreakerManager();
    const retryConfig = this.config.retry;
    const inplaceConfig = retryConfig?.inplace;

    const inplaceEnabled = retryConfig?.enabled !== false && inplaceConfig?.enabled !== false;
    const maxInplaceAttempts = inplaceEnabled
      ? (inplaceConfig?.maxAttempts ?? DEFAULT_INPLACE_RETRY_MAX_ATTEMPTS)
      : 0;
    const backoffMs = inplaceConfig?.backoffMs ?? DEFAULT_INPLACE_RETRY_BACKOFF_MS;
    const jitterMs = inplaceConfig?.jitterMs ?? DEFAULT_INPLACE_RETRY_JITTER_MS;

    // CHAIN DEADLINE (`retry.totalBudgetMs` clamped by `retry.failover.windowMs`):
    // a ceiling on the whole chain of candidates this pool may dial, measured
    // from its first dial. A provider timeout bounds ONE attempt, and walking
    // the healthy candidate chain multiplied it into an unbounded client wait.
    // The first dial is never gated — a budget below one attempt would refuse
    // every request — so the deadline only refuses to START another candidate,
    // and it clamps what is left of each candidate's in-place ladder (see
    // `inplaceRetryBudgetMs`).
    const failoverWindowMs =
      typeof retryConfig?.failover?.windowMs === 'number' &&
      Number.isFinite(retryConfig.failover.windowMs) &&
      retryConfig.failover.windowMs > 0
        ? retryConfig.failover.windowMs
        : DEFAULT_FAILOVER_WINDOW_MS;
    const poolDeadlineAt =
      opts.poolDeadlineAt ??
      (Date.now() + Math.min(retryConfig?.totalBudgetMs ?? DEFAULT_RETRY_TOTAL_BUDGET_MS, failoverWindowMs));

    // 1. Candidate list = resolved chain (+ cross-tier escalation tail when allowed),
    //    filtered through the key's model-access policy. This is the enforcement
    //    choke point: auto routing, explicit models, combos, schema-assertion
    //    escalation and failover all execute through this pool, so filtering here
    //    covers every entry mode — including tier escalation into denied models.
    //    Each entry carries its ACCESS tier (pool tier vs member home tier, see
    //    accessTierMode) and the effort translation that applies to it — a model
    //    holding membership in several tiers translates per serving pool.
    //    `member-home` on a model with NO home tier (it serves from no pool)
    //    falls back to the EXECUTION tier: the candidate is being tried from
    //    this chain, so this chain's tier is the only tier that truthfully
    //    describes the attempt.
    const accessTierOf = (m: ModelRegistration): TierLevel =>
      opts.accessTierMode === 'member-home' ? (m.tier ?? tier) : tier;
    let candidateList = opts.chain.map((m) => ({
      model: m,
      accessTier: accessTierOf(m),
      // A directly-addressed combo's PER-MEMBER table wins for its own member;
      // a member with no table (or a non-combo chain) falls back to its home
      // tier's translation.
      effortMap: opts.comboEffortMaps?.get(m.id) ?? this.registry.effortMapFor(m, accessTierOf(m)),
    }));
    if (allowEscalate && (!opts.capabilities?.hasHardRequirements ||
        ((!opts.capabilitySearch?.allowedTiers || opts.capabilitySearch.allowedTiers.includes(opts.escalateTier ?? COST_MODE_TIER_CEILING)) &&
         (!opts.capabilitySearch?.maxTier || TIER_RANK[opts.escalateTier ?? COST_MODE_TIER_CEILING] <= TIER_RANK[opts.capabilitySearch.maxTier])))) {
      // The escalation target is resolved by the caller (`fallback.escalateTier`
      // in smart/quality, clamped to COST_MODE_TIER_CEILING in cost mode); the
      // ceiling is only the default. `accessTier` and the effort translation
      // follow the tier the model is actually being tried from.
      const tailTier = opts.escalateTier ?? COST_MODE_TIER_CEILING;
      // Health fallback parity with the tier pools above: an all-tripped
      // escalation tier still enters the chain so the loop's last-candidate
      // force-try rule applies instead of silently dropping escalation.
      const tailHealthy = this.registry.getCandidateModelsForTier(tailTier, true, { costOrder: opts.costOrder === true });
      const tailPool = tailHealthy.length > 0
        ? tailHealthy
        : this.registry.getCandidateModelsForTier(tailTier, false, { costOrder: opts.costOrder === true });
      for (const m of tailPool) {
        if (!candidateList.some(c => c.model.id === m.id))
          candidateList.push({ model: m, accessTier: tailTier, effortMap: this.registry.effortMapFor(m, tailTier) });
      }
    }
    const capabilitySearchIds = new Set<string>();
    if (opts.capabilitySearch) {
      for (const nextTier of ['lite', 'plus', 'pro', 'ultra'] as const) {
        if (TIER_RANK[nextTier] <= TIER_RANK[tier]) continue;
        if (opts.capabilitySearch.maxTier && TIER_RANK[nextTier] > TIER_RANK[opts.capabilitySearch.maxTier]) continue;
        if (opts.capabilitySearch.allowedTiers && !opts.capabilitySearch.allowedTiers.includes(nextTier)) continue;
        const models = this.registry.getCandidateModelsForTier(nextTier, true, { costOrder: opts.costOrder === true });
        for (const m of filterCapableModels(models, opts.capabilitySearch.requirements).eligible) {
          if (candidateList.some((entry) => entry.model.id === m.id)) continue;
          capabilitySearchIds.add(m.id);
          candidateList.push({ model: m, accessTier: nextTier, effortMap: this.registry.effortMapFor(m, nextTier) });
        }
      }
    }
    if (opts.modelAccess) {
      candidateList = candidateList.filter((e) => {
        const tiers = this.registry.tiersOf(e.model);
        return tiers.length > 0
          ? isModelAllowedInTiers(e.model.id, opts.modelAccess, tiers)
          : isModelAllowed(e.model.id, opts.modelAccess, e.accessTier);
      });
      if (candidateList.length === 0) {
        return {
          success: false,
          failoverOccurred: false,
          failoverAttempts: 0,
          failoverPath: [],
          inplaceRetries: 0,
          structuralSkips: [],
          lastError: new Error(
            `API key model policy (${opts.modelAccess.mode}) admits none of the ${opts.label ? ` '${opts.label}'` : ` tier '${tier}'`} candidate models`
          ),
          policyDenied: true,
        };
      }
    }

    let lastError: any = null;
    // Preserve the most recent real upstream failure separately from local
    // synthetic skip errors (all-disabled / local rate-limiter skip), and
    // track the earliest recovery deadline across waitable 429/503 failures.
    let lastUpstreamError: any = null;
    let earliestWaitUntilMs: number | undefined;
    let poolDeadlineHit = false;
    const recordPoolWait = (err: unknown, status: number | undefined, statedSeconds: number | undefined): void => {
      if (err) lastUpstreamError = err;
      if (statedSeconds !== undefined && (status === 429 || status === 503)) {
        const until = Date.now() + statedSeconds * 1000;
        if (earliestWaitUntilMs === undefined || until < earliestWaitUntilMs) {
          earliestWaitUntilMs = until;
        }
      }
    };
    const earliestWaitSeconds = (): { seconds: number | undefined; expired: boolean } => {
      if (poolDeadlineHit || earliestWaitUntilMs === undefined) {
        return { seconds: undefined, expired: false };
      }
      const remainingMs = earliestWaitUntilMs - Date.now();
      if (remainingMs <= 0) return { seconds: undefined, expired: true };
      // Whole seconds rounded UP: the deadline was recorded at an earlier
      // millisecond than this read, so exact remaining time on a stated 60 s
      // wait is 59.999 — handing that back would break the contract that the
      // client sees the upstream's own whole number ("hands the SAME
      // Retry-After back") and the header renderer already ceils.
      return { seconds: Math.ceil(remainingMs / 1000), expired: false };
    };
    let failoverAttempts = 0;
    let totalInplaceRetries = 0;
    const failoverPath: string[] = [];
    const structuralSkips: StructuralSkip[] = [...(opts.prePoolSkips ?? [])];
    const pushStructuralSkip = (skip: StructuralSkip): void => {
      if (!structuralSkips.some((existing) => existing.model === skip.model)) {
        structuralSkips.push(skip);
      }
    };
    const mediaSkipCandidates: Array<{
      candidate: ModelRegistration;
      dialWire: WireKind;
      candidateAccessTier: TierLevel;
      candidateEffortMap?: EffortMap;
    }> = [];
    const pushMediaSkipCandidate = (entry: {
      candidate: ModelRegistration;
      dialWire: WireKind;
      candidateAccessTier: TierLevel;
      candidateEffortMap?: EffortMap;
    }): void => {
      if (!mediaSkipCandidates.some((existing) => existing.candidate.id === entry.candidate.id)) {
        mediaSkipCandidates.push(entry);
      }
    };
    let degradedMediaParts = 0;
    let degradedMediaKinds: string[] = [];

    // the affinity session is resolved once (live map
    // object; a bind persisted by THIS call only happens right before the
    // success return, so candidates never read a mid-turn move).
    const affinitySession = opts.sessionId && opts.bindAffinity !== false
      ? this.sessionManager.getSession(opts.sessionId, opts.sessionKeyId)
      : undefined;
    const affinityWindowMs =
      this.config.circuitBreaker?.credentialAffinity?.cacheTtlMs ?? DEFAULT_CREDENTIAL_AFFINITY_CACHE_TTL_MS;
    const compressionConfigFingerprint = sha256Hex(nativeChainCanonicalJson(this.config.compression ?? null));

    // Serving-deployment fingerprint of the previous turn in this session.
    // Opaque signatures / encrypted blobs are only replayable to the EXACT
    // deployment that minted them; a same-protocol model/provider/endpoint switch
    // must strip them rather than relay bytes the new backend cannot verify.
    let lastServedDeployment: string | undefined;
    if (opts.sessionId) {
      const sess = this.sessionManager.getSession(opts.sessionId, opts.sessionKeyId);
      lastServedDeployment = typeof sess?.lastServedDeployment === 'string' ? sess.lastServedDeployment : undefined;
    }
    let firstCandidateDeployment: string | undefined;
    const MEDIA_REFUSAL_CODES = new Set([
      'image_part',
      'audio_part',
      'video_part',
      'file_part',
      'output_modality',
      'audio_output',
    ]);
    const mediaFallbackPolicy =
      this.config.routing?.capabilityMediaFallback ?? DEFAULT_ROUTING_CAPABILITY_MEDIA_FALLBACK;

    let primaryPoolAdmitted = false;
    let admittedCapabilityTier: TierLevel | undefined;

    for (let pass = 0; pass < 2; pass++) {
      const allowMediaDegrade = pass === 1;
      if (allowMediaDegrade) {
        if (
          opts.disableMediaFallback === true ||
          failoverAttempts > 0 ||
          mediaFallbackPolicy === 'refuse' ||
          mediaSkipCandidates.length === 0
        ) {
          break;
        }
      }
      const passList = allowMediaDegrade
        ? mediaSkipCandidates.map((entry) => ({
            model: entry.candidate,
            accessTier: entry.candidateAccessTier,
            effortMap: entry.candidateEffortMap,
          }))
        : candidateList;
      let lastPrimaryIndex = -1;
      if (!allowMediaDegrade) {
        for (let i = passList.length - 1; i >= 0; i--) {
          if (!capabilitySearchIds.has(passList[i].model.id)) {
            lastPrimaryIndex = i;
            break;
          }
        }
      }

      for (let ci = 0; ci < passList.length; ci++) {
      const { model: candidate, accessTier: candidateAccessTier, effortMap: candidateEffortMap } = passList[ci];
      if (!allowMediaDegrade && capabilitySearchIds.has(candidate.id)) {
        if (primaryPoolAdmitted) continue;
        if (admittedCapabilityTier !== undefined && TIER_RANK[candidateAccessTier] > TIER_RANK[admittedCapabilityTier]) {
          continue;
        }
      }
      degradedMediaParts = 0;
      degradedMediaKinds = [];
      // A lite candidate may hand an over-window request to the escalation
      // tail (plus under the cost ceiling). Only auto/cost lite-lead chains
      // set allowEscalate (or allowContextOverflowSkip on 5A); explicit models,
      // forceTier, costEscalation:'never' and a tier directive stay pinned.
      const contextEscalationAllowed =
        (opts.allowEscalate || opts.allowContextOverflowSkip === true) &&
        opts.tier === 'lite' &&
        candidateAccessTier === 'lite' &&
        TIER_RANK[opts.escalateTier ?? COST_MODE_TIER_CEILING] > TIER_RANK.lite;

      if (failoverAttempts >= attemptCap) {
        break;
      }

      // CHAIN DEADLINE: the previous candidates already spent the request's
      // retry budget, so another candidate is no longer worth starting — its
      // dial would land past the ceiling the operator set. `failoverAttempts
      // === 0` is the one attempt that never needs permission.
      if (failoverAttempts > 0 && Date.now() >= poolDeadlineAt) {
        poolDeadlineHit = true;
        break;
      }

      // CLIENT ABORT between candidates: the signal may fire while the pool is
      // between attempts (previous candidate failed for a real upstream reason,
      // loop is about to dial the next one). Dialing now would re-spend on a
      // dead client's turn — for a local model that is a GPU slot held and
      // burned for output nobody reads. Exit silently: no error synthesis (the
      // abort is not a failure), the caller attributes via the pool result's
      // `clientAborted` (set from `opts.signal` below) or the abort seam.
      // Read through a helper: a direct `opts.signal?.aborted` comparison in
      // the catch block below gets control-flow-narrowed by this early return,
      // hiding the sleep-window re-check after the in-place backoff.
      const clientSignalAborted = () => opts.signal?.aborted === true;
      if (clientSignalAborted()) {
        return {
          success: false,
          failoverOccurred: failoverAttempts > 1,
          failoverAttempts,
          failoverPath,
          inplaceRetries: totalInplaceRetries,
          structuralSkips,
          lastError,
          clientAborted: true,
        };
      }

      // Choose the outbound wire ONCE per candidate. A failover candidate
      // checks the ORIGINAL request first; transformations below only shape
      // this candidate's private copy, never re-negotiating the wire.
      const protocols = candidate.protocols ?? (candidate.wire ? [candidate.wire] : undefined);
      const dialPick = pickDialWireDecision(protocols, opts.inboundWire, request, candidate);
      const dialWire = dialPick.wire;
      let effectiveBaseReq = request;

      if (allowMediaDegrade) {
        const degraded = degradeUnsupportedMediaForModel(request, candidate, dialWire, mediaFallbackPolicy);
        if (!degraded.canServe || degraded.degradedParts === 0) {
          continue;
        }
        const recheck = pickDialWireDecision([dialWire], undefined, degraded.request, candidate);
        if (recheck.admitted === false && recheck.refusal) {
          lastError ??= withDialContext(recheck.refusal, { modelId: candidate.id, dialWire, protocols });
          continue;
        }
        effectiveBaseReq = degraded.request;
        degradedMediaParts = degraded.degradedParts;
        degradedMediaKinds = degraded.degradedKinds;
      } else if (!this.registry.isMockMode && opts.capabilities?.hasHardRequirements) {
        // Wire-agnostic model capability gate (covers plugin wires too, ADR-0064).
        const verdict = evaluateModelCapability(candidate, opts.capabilities);
        if (verdict.status === 'unsupported') {
          const code = capabilitySkipCode(verdict.missing);
          const msg = `Model '${candidate.id}' does not support ${formatCapabilityList(verdict.missing)}.`;
          const refusal = withDialContext(new IrUnsupportedError(code, msg, dialWire), {
            modelId: candidate.id,
            dialWire,
            protocols,
          });
          pushStructuralSkip({ model: candidate.id, wire: dialWire, code: refusal.code, message: refusal.message });
          if (isMediaOnlyMismatch(verdict.missing)) {
            pushMediaSkipCandidate({ candidate, dialWire, candidateAccessTier, candidateEffortMap });
          }
          lastError ??= refusal;
          continue;
        }
      }

      const dialCandidate: ModelRegistration =
        dialWire === candidate.wire ? candidate : { ...candidate, wire: dialWire };
      const compactionOrigin = effectiveBaseReq.responsesCompactionOrigin;
      if (compactionOrigin && (dialWire !== 'openai-responses' ||
        candidate.id !== compactionOrigin.model || candidate.provider !== compactionOrigin.provider ||
        candidate.upstreamModel !== compactionOrigin.upstreamModel ||
        (compactionOrigin.endpointFingerprint !== undefined &&
          this.registry.compactionEndpointFingerprint(dialCandidate) !== compactionOrigin.endpointFingerprint))) {
        lastError ??= new IrUnsupportedError('compaction_origin', 'Encrypted compaction state requires its original Responses deployment. Resend readable history to switch deployments.', dialWire);
        continue;
      }

      // Every transformation below mutates only this candidate's clone.
      let candidateReq = structuredClone(effectiveBaseReq);
      candidateReq = clampMaxOutputTokens(candidateReq, candidate.maxOutputTokens).request;

      if (dialWire !== 'openai-responses') {
        candidateReq = stripResponsesControlsForNonResponses(candidateReq);
      }

      // Repair unmatched/duplicate tool results on this candidate copy only;
      // the frozen client chain and native snapshot never see the synthesis.
      const pairing = repairToolCallPairing(candidateReq.input);
      if (pairing.input !== candidateReq.input) {
        console.log(
          `[pipeline:tool-pairing] repaired history: ${pairing.synthesized} missing repl${pairing.synthesized === 1 ? 'y' : 'ies'}, ` +
          `${pairing.duplicates} duplicate repl${pairing.duplicates === 1 ? 'y' : 'ies'}, ` +
          `${pairing.orphans} orphan repl${pairing.orphans === 1 ? 'y' : 'ies'}`
        );
        candidateReq = { ...candidateReq, input: pairing.input };
      }

      // Per-candidate credential selection (Decision 7). The chain belongs to
      // the CANDIDATE's provider — a model failover that crosses providers
      // re-spreads on the new chain. Selection happens before the headroom key
      // and native-chain scope are derived from the credential that will run.
      const pinnedPrefix = compactionOrigin?.credentialPrefix;
      const credentialChain = this.registry.getCredentialChain(candidate.provider);
      const pinnedCredential = pinnedPrefix ? credentialChain?.find(key => key.keyHashPrefix === pinnedPrefix) : undefined;
      if (pinnedPrefix && (
        !pinnedCredential ||
        cbManager.isDisabled(candidate.id, pinnedPrefix) ||
        cbManager.isSuspect(candidate.id, pinnedPrefix)
      )) {
        lastError ??= new IrUnsupportedError('compaction_origin', 'The original compaction credential is unavailable. Resend readable history to switch credentials.', dialWire);
        continue;
      }
      const selection: CredentialSelection = pinnedCredential
        ? { credential: pinnedCredential, forcedMove: false }
        : selectCredential(
          affinitySession,
          candidate,
          credentialChain,
          cbManager,
          {
            // Stateless / no-bind requests still select through the real chain
            // (never the baked-key sentinel); the request id seeds the spread.
            sessionId: opts.sessionId && opts.bindAffinity !== false
              ? opts.sessionId
              : (opts.requestId ?? 'stateless'),
            affinityWindowMs,
            lastActiveAt: opts.sessionLastActiveAt,
            spreadCapped: (prefix) =>
              !getRateLimiter().peek(credentialSubject(candidate.provider, prefix)).allowed ||
              !getRateLimiter().peek(credentialModelSubject(candidate.provider, prefix, candidate.id)).allowed,
            onSpreadCapped: (prefix) => {
              // Both the credential subject (operator window rules + a
              // provider-credential-wide 429) and the credential × model subject (a
              // model-scoped 429) shape the spread; the denying one is what the
              // event names.
              const credential = credentialSubject(candidate.provider, prefix);
              const modelCredential = credentialModelSubject(candidate.provider, prefix, candidate.id);
              const subject = !getRateLimiter().peek(credential).allowed ? credential : modelCredential;
              const verdict = getRateLimiter().peek(subject);
              if (verdict.allowed) return;
              recordRateLimitEvent({
                direction: 'outbound',
                kind: 'shaped',
                subject,
                rule: verdict.rule,
                limitedBy: verdict.limitedBy,
                limit: verdict.limit,
                used: verdict.used,
                retryAfterMs: verdict.retryAfterMs,
                provider: candidate.provider,
                keyHashPrefix: prefix,
                note: 'spread selection',
                noteCode: 'spread',
              });
            },
          }
        );
      let credentialPrefix = selection.credential?.keyHashPrefix;

      if (selection.reason === 'all-disabled') {
        lastError = new Error(
          `Every credential of provider '${candidate.provider}' is disabled — taking one down requires re-enabling it in the console`
        );
        continue;
      }
      if (selection.reason === 'all-unhealthy') {
        // Every credential is breaker-out / SUSPECT. Stay on a REAL prefix so
        // attribution and the gate stay honest; the gate below decides whether
        // the last-resort OPEN bypass applies (never for disabled/SUSPECT or
        // exhausted half-open quota).
        const fallback = credentialChain?.find(
          (c) =>
            !cbManager.isDisabled(candidate.id, c.keyHashPrefix) &&
            !cbManager.isSuspect(candidate.id, c.keyHashPrefix)
        );
        if (!fallback) {
          lastError = new Error(
            `Every credential of provider '${candidate.provider}' is disabled or suspect — no last-resort credential is available`
          );
          continue;
        }
        credentialPrefix = fallback.keyHashPrefix;
      }

      const limitPrefix =
        credentialPrefix ?? this.registry.getCredentialChain(candidate.provider)?.[0]?.keyHashPrefix;
      if (compactionOrigin && (limitPrefix !== compactionOrigin.credentialPrefix ||
        (compactionOrigin.credentialFingerprint !== undefined &&
          this.registry.compactionCredentialFingerprint(candidate.provider, limitPrefix) !== compactionOrigin.credentialFingerprint))) {
        lastError ??= new IrUnsupportedError('compaction_origin', 'Encrypted compaction state requires its original credential. Resend readable history to switch credentials.', dialWire);
        continue;
      }

      const targetProtocol = protocolForWire(dialWire);
      const crossProtocol = Boolean(opts.inboundWire && nativeChainEnabled(opts.inboundWire, targetProtocol));
      // A wire change strips opaque state even when the target cannot snapshot
      // natively (plugin wires never do): its Chat contract still gates signed
      // state a foreign carrier minted (e.g. Gemini thoughtSignature).
      const wireChanged = Boolean(
        opts.inboundWire && canonicalProtocol(opts.inboundWire) !== canonicalProtocol(targetProtocol),
      );
      const nativeScope = nativeChainScopeOf({
        protocol: targetProtocol,
        model: candidate.id,
        provider: candidate.provider,
        upstreamModel: candidate.upstreamModel,
        endpointFingerprint: this.registry.compactionEndpointFingerprint(dialCandidate),
        credentialFingerprint: this.registry.compactionCredentialFingerprint(candidate.provider, limitPrefix),
        credentialPrefix: limitPrefix,
      });
      firstCandidateDeployment ??= nativeScope.scopeId;
      const deploymentChanged = Boolean(
        (lastServedDeployment && lastServedDeployment !== nativeScope.scopeId) ||
        ((failoverAttempts > 0 || structuralSkips.length > 0) && firstCandidateDeployment !== nativeScope.scopeId),
      );
      // Headroom memo identity is a hash over stable, tenant-scoped inputs —
      // never the raw session id and never anything credential-bearing.
      const headroomSessionKey = sha256Hex(nativeChainCanonicalJson({
        principalHash: opts.nativeChain?.principalHash ?? sha256Hex('principal:anonymous'),
        sessionId: opts.sessionId ?? '',
        scopeId: nativeScope.scopeId,
        compressionConfigFingerprint,
        epoch: opts.compressionEpoch ?? '',
      }));

      // Gateway compression runs once on this candidate copy in the frozen
      // order rtk -> headroom -> caveman; neither the client chain nor the
      // native snapshot is rewritten by it. Client `instructions` and
      // system/developer items stay verbatim because projection marks only
      // plain-text message/tool-result items writable.
      const compressionOutcome = await applyCompression(candidateReq, this.config.compression, headroomSessionKey, {
        protectRecentTail: true,
      });
      const candidateCompression = compressionTraceOf(compressionOutcome);

      // Context-budget compaction runs after the gateway pass and reuses its
      // rtk/headroom results instead of compressing a second time.
      if (!this.registry.isMockMode && usesGatewayContextBudget(candidateReq, dialWire)) {
        // Non-Responses wires stripped `contextManagement` above so the control
        // never leaks onto their wire, but the client's `compact_threshold`
        // still governs the gateway's cross-protocol budget.
        const budgetRequest = request.contextManagement && !candidateReq.contextManagement
          ? { ...candidateReq, contextManagement: request.contextManagement }
          : candidateReq;
        const contextBudget = crossProtocolContextBudget(budgetRequest, candidate);
        try {
          candidateReq = await compactCrossProtocolContext(
            candidateReq, contextBudget, this.config.compression, candidate.upstreamModel, dialWire,
            headroomSessionKey, { skipInternalCompression: true },
          );
        } catch (error) {
          if (!(error instanceof IrUnsupportedError)) throw error;
          const refusal = withDialContext(error, { modelId: candidate.id, dialWire, protocols });
          pushStructuralSkip({ model: candidate.id, wire: dialWire, code: refusal.code, message: refusal.message });
          lastError ??= refusal;
          continue;
        }
      }

      // Wires outside the gateway context-budget pass (plugin wires, native
      // Responses context management) still have a hard model window. When a
      // lite candidate is known to be too small for the request, skip it
      // without dialing so the escalation tail can serve it. Wires inside the
      // pass already compacted or structurally skipped above; compression is
      // attempted first so a fitting lite candidate stays cheap.
      if (
        contextEscalationAllowed &&
        !this.registry.isMockMode &&
        !usesGatewayContextBudget(candidateReq, dialWire) &&
        typeof candidate.contextWindow === 'number' &&
        candidate.contextWindow > 0
      ) {
        // Ignore the client's compaction threshold here: this check is the
        // model's real window, not the client's preferred compaction point.
        const budgetRequest = candidateReq.contextManagement
          ? { ...candidateReq, contextManagement: undefined }
          : candidateReq;
        const contextBudget = crossProtocolContextBudget(budgetRequest, candidate);
        if (estimateInputTokens(candidateReq) > contextBudget) {
          const refusal = withDialContext(
            new IrUnsupportedError(
              'context_length_exceeded',
              `The request exceeds the estimated ${contextBudget}-token input budget of model '${candidate.id}' (${candidate.contextWindow} context window).`,
              dialWire,
            ),
            { modelId: candidate.id, dialWire, protocols },
          );
          pushStructuralSkip({ model: candidate.id, wire: dialWire, code: refusal.code, message: refusal.message });
          lastError ??= refusal;
          continue;
        }
      }

      // Cross-protocol / failover boundary: strip opaque fields the target
      // wire cannot verify. Target-native opaque state is restored from the
      // native snapshot after the structural check below.
      if (wireChanged || failoverAttempts > 0 || structuralSkips.length > 0 || deploymentChanged) {
        const strippedInput = stripForeignOpaqueState(candidateReq.input, targetProtocol, { deploymentChanged });
        if (strippedInput !== candidateReq.input) {
          candidateReq = { ...candidateReq, input: strippedInput };
        }
      }

      // Structural check before native attachment: a candidate this wire can
      // never encode is skipped without spending an attempt or attaching state.
      if (!this.registry.isMockMode) {
        const preAttachScan = pickDialWireDecision([dialWire], undefined, candidateReq, candidate);
        if (preAttachScan.admitted === false && preAttachScan.refusal) {
          const refusal = withDialContext(preAttachScan.refusal, { modelId: candidate.id, dialWire, protocols });
          pushStructuralSkip({ model: candidate.id, wire: dialWire, code: refusal.code, message: refusal.message });
          if (!allowMediaDegrade && MEDIA_REFUSAL_CODES.has(refusal.code)) {
            pushMediaSkipCandidate({ candidate, dialWire, candidateAccessTier, candidateEffortMap });
          }
          lastError ??= refusal;
          continue;
        }
      }

      // Native-chain restoration runs LAST before the strict gate. Alignment
      // fails closed (drops/rebases on any mismatch); storage is fail-open;
      // only the served candidate's plan is committed later.
      let candidateNativeChainPlan: CandidateNativeChainPlan | undefined;
      if (crossProtocol && opts.nativeChain?.allowed && opts.sessionId) {
        const principalHash = opts.nativeChain.principalHash;
        const sessionId = opts.sessionId;
        const inboundWire = opts.inboundWire!;
        try {
          const read = this.nativeChainStore.read({
            principalHash,
            sessionId,
            scopeId: nativeScope.scopeId,
          });
          const attach = attachNativeChain({
            inboundWire,
            targetProtocol,
            clientInput: opts.nativeChain.clientInput,
            snapshot: read.snapshot,
            candidateInput: candidateReq.input,
          });
          candidateReq = { ...candidateReq, input: attach.input };
          if (dialWire === 'openai-responses' && attach.committedCandidates) {
            const include = [...(candidateReq.include ?? [])];
            if (!include.includes('reasoning.encrypted_content')) include.push('reasoning.encrypted_content');
            candidateReq = { ...candidateReq, include };
          }
          candidateNativeChainPlan = {
            scope: nativeScope,
            baseRevision: read.revision,
            baseIncarnation: read.incarnation,
            baseNodes: attach.baseNodes,
            outcome: attach.outcome,
            ...(attach.reason ? { reason: attach.reason } : {}),
            restoredItems: attach.restoredItems,
            droppedNativeItems: attach.droppedNativeItems,
            committedCandidates: attach.committedCandidates,
            principalHash,
            sessionId,
          };
        } catch (error) {
          getWarnThrottle().warn(
            'native-chain-attach',
            `[ocr] native chain attach failed: ${error instanceof Error ? error.message : String(error)}`
          );
          candidateNativeChainPlan = {
            scope: nativeScope,
            baseRevision: 0,
            baseIncarnation: 0,
            baseNodes: [],
            outcome: 'failed',
            reason: 'attach_error',
            restoredItems: 0,
            droppedNativeItems: 0,
            committedCandidates: false,
            principalHash,
            sessionId,
          };
        }
      }

      // Strict gate AFTER native attachment: the chosen wire must admit the
      // final payload including restored opaque state. A refusal is a
      // structural skip, never a model failure.
      if (!this.registry.isMockMode) {
        const strictScan = pickDialWireDecision([dialWire], undefined, candidateReq, candidate);
        if (strictScan.admitted === false && strictScan.refusal) {
          const refusal = withDialContext(strictScan.refusal, { modelId: candidate.id, dialWire, protocols });
          pushStructuralSkip({ model: candidate.id, wire: dialWire, code: refusal.code, message: refusal.message });
          if (!allowMediaDegrade && MEDIA_REFUSAL_CODES.has(refusal.code)) {
            pushMediaSkipCandidate({ candidate, dialWire, candidateAccessTier, candidateEffortMap });
          }
          lastError ??= refusal;
          continue;
        }
      }

      // Record that at least one candidate cleared wire and capability checks
      // before health/rate-limit gates, keeping breaker-OPEN primary pools from
      // leaking into higher capabilitySearch tiers while still allowing
      // failover across multiple models in the admitted capabilitySearch tier.
      if (!allowMediaDegrade) {
        if (!capabilitySearchIds.has(candidate.id)) {
          primaryPoolAdmitted = true;
        } else if (admittedCapabilityTier === undefined) {
          admittedCapabilityTier = candidateAccessTier;
        }
      }
      let lastPoolIndex = passList.length - 1;
      if (!allowMediaDegrade) {
        if (!capabilitySearchIds.has(candidate.id)) {
          lastPoolIndex = lastPrimaryIndex >= 0 ? lastPrimaryIndex : passList.length - 1;
        } else if (admittedCapabilityTier !== undefined) {
          for (let i = passList.length - 1; i >= 0; i--) {
            if (passList[i].accessTier === admittedCapabilityTier) {
              lastPoolIndex = i;
              break;
            }
          }
        }
      }

      // Outbound sliding-window gate (`credentials:` overlay) — evaluated
      // BEFORE the breaker gate so an at-cap credential never burns a
      // half-open canary. NON-CONSUMING peek: the slot is taken only after
      // every gate above has admitted the call.
      const limitSubject = limitPrefix ? credentialSubject(candidate.provider, limitPrefix) : undefined;
      // A plain 429 names one model's window, so its shaping cooldown lives on
      // the model-credential subject (`credential:<provider>:<prefix>#<model>`) and the same
      // credential's other models stay admissible. Both subjects are peeked
      // here; whichever denies is the one an event names.
      const modelCredentialLimitSubject = limitPrefix
        ? credentialModelSubject(candidate.provider, limitPrefix, candidate.id)
        : undefined;
      let forcedPass: ForcedPassRecord | undefined;
      if (limitSubject && modelCredentialLimitSubject) {
        const credentialCap = getRateLimiter().peek(limitSubject);
        const cap = credentialCap.allowed ? getRateLimiter().peek(modelCredentialLimitSubject) : credentialCap;
        const cappedSubject = credentialCap.allowed ? modelCredentialLimitSubject : limitSubject;
        const keepBound = selection.credential !== undefined && selection.bind === undefined;
        if (!cap.allowed && !keepBound && ci < lastPoolIndex) {
          recordRateLimitEvent({
            direction: 'outbound',
            kind: 'skipped',
            subject: cappedSubject,
            rule: cap.rule,
            limitedBy: cap.limitedBy,
            limit: cap.limit,
            used: cap.used,
            retryAfterMs: cap.retryAfterMs,
            provider: candidate.provider,
            keyHashPrefix: limitPrefix,
            model: candidate.id,
            note: 'failover to next candidate',
            noteCode: 'failover',
          });
          lastError = new Error(
            `Credential '${limitPrefix}' rate-limited (${cap.rule}, ${formatLimitState(cap)}, retry in ${Math.ceil(cap.retryAfterMs / 1000)}s)`
          );
          continue;
        }
        if (!cap.allowed) {
          forcedPass = {
            subject: cappedSubject,
            rule: cap.rule,
            limitedBy: cap.limitedBy,
            limit: cap.limit,
            used: cap.used,
            retryAfterMs: cap.retryAfterMs,
            keyHashPrefix: limitPrefix,
            note: keepBound ? 'keep-bound session' : 'last candidate',
            noteCode: keepBound ? 'keep-bound' : 'last-candidate',
          };
        }
      }

      // Execution gate — drop an unavailable candidate while an untried one
      // remains after it. Last-resort bypass is structured: only a breaker
      // deniedBy 'open' may be forced on the last candidate; operator
      // disabled / automatic suspect / exhausted half-open quota never run.
      const check = cbManager.canExecuteScoped(candidate.id, credentialPrefix);
      if (!check.allowed) {
        lastError ??= new Error(
          `Model '${candidate.id}' is unavailable (${check.deniedBy ?? 'breaker'}${check.reasonCode ? `: ${check.reasonCode}` : ''})`
        );
        const isLastCandidate = ci >= lastPoolIndex;
        if (!isLastCandidate || check.deniedBy !== 'open') continue;
      }

      failoverAttempts++;
      failoverPath.push(candidate.id);

      if (limitSubject) getRateLimiter().dispatch(limitSubject);
      if (forcedPass) {
        recordRateLimitEvent({
          direction: 'outbound',
          kind: 'forced',
          subject: forcedPass.subject,
          rule: forcedPass.rule,
          limitedBy: forcedPass.limitedBy,
          limit: forcedPass.limit,
          used: forcedPass.used,
          retryAfterMs: forcedPass.retryAfterMs,
          provider: candidate.provider,
          keyHashPrefix: forcedPass.keyHashPrefix,
          model: candidate.id,
          note: forcedPass.note,
          noteCode: forcedPass.noteCode,
        });
      }

      // Per-candidate effort translation. Each chain member serves through ITS
      // OWN effortMap (`none` included), clamped by its declared capability —
      // the request copy carries exactly what gets sent.
      {
        const budgetAsk =
          opts.requestedEffort === undefined &&
          typeof candidateReq.reasoning?.budgetTokens === 'number' &&
          candidateReq.reasoning.budgetTokens > 0 &&
          !this.wireConsumesBudgetNatively(dialCandidate.wire)
            ? effortFromThinkingBudget(candidateReq.reasoning.budgetTokens)
            : undefined;
        const ask = opts.requestedEffort ?? budgetAsk ?? 'none';
        const target = applyEffortMap(candidateEffortMap, ask);
        const supported = modelSupportsEfforts(
          candidate.supportedReasoningEfforts,
          candidate.supportsReasoningEffort,
          candidate.reasoningDisableable
        ) ?? [];
        const candidateAlwaysThink = candidate.reasoningDisableable === false;
        const forbidsNone = candidateAlwaysThink && supported.length > 0;
        if (
          !(candidateAlwaysThink && supported.length > 0) &&
          ((isDeclaredNoControl(candidate.supportedReasoningEfforts) && target !== 'none') ||
            (target === 'none' && opts.requestedEffort !== undefined && declaresLadderWithoutNone(candidate.supportedReasoningEfforts)))
        ) {
          if (effortOf(candidateReq) !== undefined) {
            candidateReq = { ...candidateReq, reasoning: { ...candidateReq.reasoning, effort: undefined } };
          }
        } else if (!(target === 'none' && ask === 'none') || forbidsNone) {
          let candidateEffort = target === 'none' && !forbidsNone ? 'none' : matchEffortToSupport(target, supported, candidateAlwaysThink, this.config.routing?.effortFallback ?? DEFAULT_ROUTING_EFFORT_FALLBACK);
          if (candidateEffort === 'none' && candidateAlwaysThink && supported.length === 0) {
            candidateEffort = ask;
          }
          if (candidateEffort !== effortOf(candidateReq)) {
            candidateReq = {
              ...candidateReq,
              reasoning: { ...candidateReq.reasoning, effort: candidateEffort },
            };
          }
        }
      }

      // Stage this attempt's routing facts BEFORE the call: a relay that gets
      // bytes flushes them with the first forwarded chunk, and only an attempt
      // that actually proceeds can commit any (earlier attempts never got that
      // far, and each later attempt simply overwrites the staged set).
      if (opts.relay) {
        opts.relay.stageRouting({
          ...opts.streamRouting,
          modelUsed: dialCandidate.id,
          tierUsed: candidateAccessTier,
          protocolUsed: protocolForWire(dialCandidate.wire ?? 'openai-chat'),
          ...(degradedMediaParts > 0 ? { degradedMediaParts, degradedMediaKinds } : {}),
        });
      }

      // In-place retry loop on the SAME candidate model
      let candidateSucceeded = false;
      let candidateResponse: CanonicalResponse | undefined = undefined;
      // Streaming decode timing, per candidate attempt: `firstChunkAt` stamps
      // the first chunk THIS attempt forwards, `streamEndAt` when
      // registry.execute resolves — the SSE body is fully drained by then.
      // The variables need no per-retry reset: any forwarded content chunk has
      // already committed the caller's relay, so a failure after that returns
      // before an in-place retry could run — a retrying attempt always starts
      // with both stamps unset. The wrapper delegates to the caller's relay
      // verbatim; the `committed` getter stays on the ORIGINAL relay (the
      // bytes-to-client boundary).
      let firstChunkAt: number | undefined;
      let streamEndAt: number | undefined;
      // Perceived stall bookkeeping: the stream's own cadence, not its
      // average. Only chunks that carry VISIBLE output advance `lastVisibleAt`
      // — answer text, tool-call fragments AND reasoning/thinking deltas (all
      // forwarded to the client). A role-only opener, a finish_reason frame or
      // the trailing usage frame produces nothing on the user's screen, so
      // treating them as progress would hide exactly the pause this metric
      // exists to catch — and counting thinking as silence would invent one.
      // Every gap ≥ PERCEIVED_STALL_MS is ADDED UP: the session-level figure
      // is a share of the decode window, which keeps repeated stutters and one
      // long freeze on the same scale (a single maximum cannot).
      let lastVisibleAt: number | undefined;
      let stalledMs: number | undefined;
      // Transport the served attempt actually used (registry-reported, once
      // per attempt). Reset per attempt: a retry re-issues with a fresh tag.
      let transport: 'sse' | 'buffered' | undefined;
      // Outbound egress resolved at THIS attempt's dial (AttemptEgress).
      let attemptEgress: AttemptEgress | undefined;
      const timingRelay: StreamRelay | undefined = opts.relay
        ? {
          stageRouting: (facts) => opts.relay!.stageRouting(facts),
          onTransport: (kind) => {
            transport = kind;
            opts.relay!.onTransport?.(kind);
          },
          onChunk: (chunk) => {
            const now = Date.now();
            firstChunkAt ??= now;
            if (hasVisibleOutput(chunk)) {
              if (lastVisibleAt !== undefined) {
                const gap = now - lastVisibleAt;
                // The first measured gap proves this turn HAS a stream
                // cadence: 0 means "measured and smooth", undefined stays
                // reserved for fewer than two output chunks.
                stalledMs ??= 0;
                if (gap >= PERCEIVED_STALL_MS) stalledMs += gap;
              }
              lastVisibleAt = now;
            }
            return opts.relay!.onChunk(chunk);
          },
          get committed() {
            return opts.relay!.committed;
          },
        }
        : undefined;

      // Is there anything left to fail over TO? Exclude trailing entries that
      // will be skipped because `failoverAttempts` is already > 0 (capability
      // search entries), and check the failover cap and chain deadline.
      let hasLaterReachable = false;
      if (failoverAttempts < attemptCap && Date.now() < poolDeadlineAt) {
        for (let ni = ci + 1; ni < passList.length; ni++) {
          const later = passList[ni].model;
          if (!allowMediaDegrade && capabilitySearchIds.has(later.id)) {
            if (primaryPoolAdmitted) continue;
            if (admittedCapabilityTier !== undefined && TIER_RANK[passList[ni].accessTier] > TIER_RANK[admittedCapabilityTier]) {
              continue;
            }
          }
          hasLaterReachable = true;
          break;
        }
      }
      const hasAlternativeCandidate = hasLaterReachable;
      // In-place retry count is EXACT for every candidate (no last-hope
      // widening): `maxInplaceAttempts === 0` means off, otherwise the
      // operator's configured count (default 2). The pool deadline still
      // clamps each attempt in the ladder below.
      const inplaceAttemptLimit = maxInplaceAttempts;
      // Wall-clock budget for the ladder on THIS candidate, from its first
      // dial. An attempt count alone says nothing about how long the FAILED
      // dial took: `network_timeout` is in-place retriable and the provider cap
      // is half an hour, so an attempt-count-only rule re-pays that half hour
      // before a cheaper candidate is ever tried. A guess is cheap only while
      // the attempt was cheap.
      const inplaceStartedAt = Date.now();
      let statedWaitSleptMs = 0;
      const inplaceRetryBudgetMs = Math.min(
        this.config.retry?.inplace?.budgetMs ?? DEFAULT_INPLACE_RETRY_BUDGET_MS,
        // Never outlive the chain deadline: a late candidate cannot retry in
        // place past the ceiling the request as a whole may not cross.
        Math.max(0, poolDeadlineAt - Date.now())
      );

      for (let attempt = 0; attempt <= inplaceAttemptLimit; attempt++) {
        try {
          // Resolve egress at the dial: the proxy config hot-applies, so a
          // read at trace time could describe a different dial than this one.
          attemptEgress = this.registry.egressFor(candidate);
          candidateResponse = await this.registry.execute(
            candidateReq,
            dialCandidate,
            upstreamEventContext,
            credentialPrefix,
            timingRelay,
            opts.sessionId,
            opts.inboundWire,
            opts.signal,
          );
          if (firstChunkAt !== undefined) streamEndAt = Date.now();
          if (candidateResponse.status === 'failed') {
            // In-band stream failure (HTTP 200 SSE carrying error/response.failed):
            // never record breaker success or bind session affinity for a failed turn.
            const streamErr = new UpstreamError({
              message: candidateResponse.error?.message || candidateResponse.reason || 'Upstream stream failed.',
              status: streamErrorHttpStatus(candidateResponse.error?.code),
              provider: candidate.provider,
              modelId: candidate.id,
            });
            if (credentialPrefix) {
              (streamErr as { usedCredentialKeyHashPrefix?: string }).usedCredentialKeyHashPrefix = credentialPrefix;
            }
            const diagnosis = ErrorClassifier.classify(
              streamErr,
              candidate.id,
              candidate.provider,
              this.config.circuitBreaker,
              this.config.retry
            );
            const attribution = cbManager.recordFailureScoped(
              candidate.id,
              diagnosis,
              candidate.provider,
              credentialPrefix,
              this.registry.getCredentialChain(candidate.provider)?.map((c) => c.keyHashPrefix)
            );
            if (diagnosis.category === 'RATE_LIMITED' && limitSubject && modelCredentialLimitSubject) {
              const target = attribution?.scope === 'provider_credential' ? limitSubject : modelCredentialLimitSubject;
              getRateLimiter().penalize(target, UPSTREAM_THROTTLE_DEFAULT_COOLDOWN_MS);
            }
            recordFailureEvent({
              model: candidate.id,
              provider: candidate.provider,
              keyHashPrefix: credentialPrefix ?? diagnosis.usedKeyHashPrefix,
              errorClass: diagnosis.category,
              status: diagnosis.statusCode,
              message: redactUpstreamBody(streamErr.message, {
                maxChars: DIAGNOSTIC_ERROR_BODY_MAX_CHARS,
              }),
              role: 'serving',
              sessionId: opts.sessionId,
              tripScope: attribution?.scope,
              tripBasis: attribution?.basis,
            });
          } else {
            // Scope-aware success: undefined prefix degenerates to the exact
            // model recordSuccess of the pre-P3 path.
            cbManager.recordSuccessScoped(candidate.id, credentialPrefix, candidate.provider);
          }
          candidateSucceeded = true;
          break; // successfully executed on this candidate!
        } catch (err: any) {
          lastError = err;
          // CLIENT ABORT short-circuit (cost safety): the client left and the
          // upstream was cancelled. The provider never failed — recording the
          // error would cool a healthy model — and neither an in-place retry
          // nor a failover is legal: both re-dial a generation nobody will
          // read. The commit-point return below stops the pool; when nothing
          // was committed yet (abort before the first byte) the plain
          // non-retriable return serves. The pool result carries
          // `clientAborted` so the snapshot plane can attribute the turn.
          const clientAborted =
            err instanceof ClientAbortedError ||
            (clientSignalAborted() && !(err instanceof UpstreamError && err.status !== undefined));
          const diagnosis = ErrorClassifier.classify(
            err,
            candidate.id,
            candidate.provider,
            this.config.circuitBreaker,
            this.config.retry
          );
          // Breaker accounting is per logical request, NOT per in-place
          // attempt: a retried attempt that eventually succeeds leaves no
          // failure on the breaker, and an abandoned candidate records
          // exactly one failure. Counting every attempt let a single request
          // burn the whole trip threshold by itself (retry amplification).
          // The final attempt's diagnosis is the one recorded — it carries
          // the same registry-stamped usedCredentialKeyHashPrefix
          // (tripScope + credentialSuspect + usedKeyHashPrefix); the manager
          // attributes from `credentialPrefix` OR that stamp, so a
          // credential-fault error cools its credential even when selection
          // returned no prefix (all-unhealthy / no-session): the manager then
          // attributes from the diagnosis stamp itself. Only a chain-less
          // provider (no stamp at all) stays on the sentinel tuple.
          // A committed attempt can never actually in-place retry (the commit
          // check below returns first), so `committed` belongs in this
          // condition: without it a mid-stream CONNECTION_RESET on a streamed
          // turn would skip BOTH the retry and the record — zero breaker
          // evidence from clients dying mid-body on a dying upstream.
          // Single source for BOTH the recording decision above and the step-2
          // retry decision below — the committed check at the commit point
          // returns first, so the two can never disagree.
          //
          // A wait the provider STATED is honored only while it fits the
          // in-place budget — the same boundary the classifier applies to a 429
          // (`retry.inplace.maxRateLimitWaitMs`). An endpoint asking for longer
          // than we would ever hold a client request for must not be slept out
          // here: that failure is recorded like a long 429 and fails over.
          // Folding it into THIS condition (not a `break` inside step 2) keeps
          // it on the recording path — a bare break would drop breaker evidence.
          const hasStatedWait = diagnosis.retryAfterSeconds !== undefined;
          const statedWaitMs = hasStatedWait ? diagnosis.retryAfterSeconds! * 1000 : 0;
          const inplaceWaitBudgetMs =
            this.config.retry?.inplace?.maxRateLimitWaitMs ?? DEFAULT_MAX_RATE_LIMIT_WAIT_MS;
          // Exponential backoff ladder off `backoffMs` + jitter: attempt 0
          // sleeps the base, each further retry doubles it (the default count
          // of 2 reaches the second rung). Hammering a dying endpoint on a
          // fixed cadence buys nothing.
          const guessedSleepMs = backoffMs * 2 ** attempt + Math.random() * jitterMs;
          const sleepMs = Math.max(guessedSleepMs, statedWaitMs);
          // Budget gate. A wait the provider STATED is bounded by both
          // `inplaceWaitBudgetMs` and the overall chain deadline `poolDeadlineAt`
          // so a late 429 `Retry-After: 30` cannot blow past `retry.totalBudgetMs`.
          const nowMs = Date.now();
          const spentMs = Math.max(0, nowMs - inplaceStartedAt - statedWaitSleptMs);
          const fitsChainDeadline = nowMs + sleepMs <= poolDeadlineAt;
          const withinBudget =
            fitsChainDeadline &&
            (hasStatedWait
              ? spentMs < inplaceRetryBudgetMs
              : spentMs + guessedSleepMs <= inplaceRetryBudgetMs);
          // BARE 429 ON THE LAST HOPE. The classifier keeps
          // `isInPlaceRetriable` false for a throttle verdict with no stated
          // wait (`isShortBurst` requires one): a candidate that HAS an
          // alternative should switch models whether or not the provider named
          // a wait. When this candidate is the whole chain — a pinned model, or
          // the tail after the failover budget was spent — there is nothing to
          // switch TO, and handing 429 back means the client re-sends the same
          // prompt a few ms later as a fresh request (another throttle hit).
          // So the last hope may spend one bounded guess instead, on the
          // operator's `rate_limit_burst` allowlist and the same budget gate.
          const bareRateLimitLastHope =
            !hasAlternativeCandidate &&
            !diagnosis.isInPlaceRetriable &&
            diagnosis.category === 'RATE_LIMITED' &&
            !hasStatedWait &&
            ErrorClassifier.isCauseRetriableInPlace('rate_limit_burst', this.config.retry);
          const willRetryInPlace =
            (diagnosis.isInPlaceRetriable || bareRateLimitLastHope) &&
            attempt < inplaceAttemptLimit &&
            !opts.relay?.committed &&
            statedWaitMs <= inplaceWaitBudgetMs &&
            withinBudget;
          // An upstream context-window refusal on a lite-lead attempt is a
          // routing fact (this request does not fit this tier), not upstream
          // health evidence: hand it to the escalation tail like a gateway-side
          // context skip. Never after the relay committed (no second copy) and
          // never on an explicit/forced/costEscalation:'never'/tier-directive
          // pin (their allowEscalate is false).
          const contextOverflowEscalation =
            contextEscalationAllowed &&
            !clientAborted &&
            !opts.relay?.committed &&
            isContextLengthExceededError(err);
          // Operator-state errors are not upstream evidence (ADR-0038 §3): a
          // local run that is stopped on purpose answers `local_run_inactive`,
          // and recording it would turn a deliberate action into a breaker
          // cooldown for a model that never failed. A client abort is the same
          // class of non-evidence (and ClientAbortedError carries its own
          // breakerExempt flag — the `clientAborted` disjunct covers the case
          // where the signal aborted but the thrown error is not the typed one).
          const breakerExempt =
            (err as { breakerExempt?: unknown })?.breakerExempt === true ||
            clientAborted ||
            contextOverflowEscalation;
          // Blast radius the breaker applied (ADR-0004) — carried into the failure
          // ledger so the console can say WHY a model or credential was cooled
          // rather than only showing the error class. Absent when the attempt
          // never reached the breaker (retried in place / exempt).
          let attribution: FailureAttribution | undefined;
          if (!willRetryInPlace && !breakerExempt) {
            attribution = cbManager.recordFailureScoped(
              candidate.id,
              diagnosis,
              candidate.provider,
              credentialPrefix,
              this.registry.getCredentialChain(candidate.provider)?.map((c) => c.keyHashPrefix)
            );
          }

          // Rate-limit penalize stays upstream-evidence-only (a client abort is
          // not a credential fault). Failure-ledger emission is skipped for the
          // same reason: the attempt is a client fact, not a serving failure.
          // Only the quota class (429) reaches here — a 5xx that states a wait is
          // an outage and cools the model, not the credential that dialed it.
          if (!clientAborted && !contextOverflowEscalation) {
            // Only record the upstream failure / earliest wait when we are not
            // about to absorb it with an in-place retry (and always on commit).
            if (!willRetryInPlace) {
              recordPoolWait(err, diagnosis.statusCode, diagnosis.retryAfterSeconds);
            }
            // Do not penalize a bare (no-Retry-After) last-hope 429 that is
            // retrying in place — a 200ms success must not leave a 60s default
            // shaping cooldown on the model-credential subject. A stated-RA 429 retried in place
            // still feeds shaping with the provider's own wait.
            if (!(willRetryInPlace && bareRateLimitLastHope) && diagnosis.category === 'RATE_LIMITED' && limitSubject && modelCredentialLimitSubject) {
              // Plain model_credential 429s cool only the model-credential subject; when breaker
              // escalation or a rule override widens the trip to `provider_credential`,
              // mirror that blast radius on the credential shaping subject.
              const target = attribution?.scope === 'provider_credential' ? limitSubject : modelCredentialLimitSubject;
              getRateLimiter().penalize(
                target,
                // `!== undefined`: a stated `0` is "retry now", not "no wait
                // stated" — it must not select the long default cooldown.
                // RateLimiter.penalize applies its own UPSTREAM_THROTTLE_MIN_COOLDOWN_MS floor.
                diagnosis.retryAfterSeconds !== undefined
                  ? diagnosis.retryAfterSeconds * 1000
                  : UPSTREAM_THROTTLE_DEFAULT_COOLDOWN_MS
              );
            }

            // Failure-ledger emission (serving role): the attempt's error-classifier
            // verdict is in hand — record the failed call regardless of whether
            // a later candidate rescues the turn (failover outcome is routing;
            // a failed call is fact). Repeats coalesce in the ledger, so a 429
            // storm lands as one growing row instead of hundreds.
            recordFailureEvent({
              model: candidate.id,
              provider: candidate.provider,
              // Model-credential attribution: the credential this call actually ran on — the
              // selector's prefix, else the registry stamp on the error (a
              // selection that degenerated to the default credential still attributes).
              keyHashPrefix: credentialPrefix ?? diagnosis.usedKeyHashPrefix,
              errorClass: diagnosis.category,
              status: diagnosis.statusCode,
              // Belt-and-suspenders: UpstreamError paths already redact, but
              // non-Upstream errors can still carry echoed secrets in message.
              // Use the diagnostic cap (not the 600-char summary cap) so the
              // ledger keeps the complete upstream error for troubleshooting.
              message: redactUpstreamBody(err?.message ?? String(err), {
                maxChars: DIAGNOSTIC_ERROR_BODY_MAX_CHARS,
              }),
              role: 'serving',
              sessionId: opts.sessionId,
              tripScope: attribution?.scope,
              tripBasis: attribution?.basis,
            });
          }

          // CLIENT ABORT — stop the pool immediately, before the commit-point
          // check: no retry, no failover, no further candidate. Bytes may or
          // may not have been committed; either way re-dialing is wasted spend.
          if (clientAborted) {
            return {
              success: false,
              failoverOccurred: failoverAttempts > 1,
              failoverAttempts,
              failoverPath,
              inplaceRetries: totalInplaceRetries,
              structuralSkips,
              lastError: err,
              clientAborted: true,
            };
          }

          // COMMIT POINT: bytes already reached the client on this attempt.
          // Neither an in-place retry nor a failover is legal any more — either
          // re-issues the generation, and the client would consume a second copy
          // of a turn it has already seen part of. Stop the pool here; the
          // transport closes the SSE stream without [DONE] (see StreamRelay).
          if (opts.relay?.committed) {
            return {
              success: false,
              failoverOccurred: failoverAttempts > 1,
              failoverAttempts,
              failoverPath,
              inplaceRetries: totalInplaceRetries,
              structuralSkips,
              lastError: err,
            };
          }

          // Context-window overflow on a lite-lead attempt: treat it as a
          // structural skip, not a failed dial, so the escalation tail is
          // reachable even with fallback disabled and a plus success is not
          // reported as failover noise. The skip stays in structuralSkips.
          if (contextOverflowEscalation) {
            const refusal = withDialContext(
              new IrUnsupportedError(
                'context_length_exceeded',
                err?.message ? String(err.message) : 'The request exceeds the model context window.',
                dialWire,
              ),
              { modelId: candidate.id, dialWire, protocols },
            );
            pushStructuralSkip({ model: candidate.id, wire: dialWire, code: refusal.code, message: refusal.message });
            lastError = refusal;
            failoverAttempts = Math.max(0, failoverAttempts - 1);
            if (failoverPath[failoverPath.length - 1] === candidate.id) failoverPath.pop();
            break;
          }

          // 1. Client error (400 Bad Request, context length exceeded) -> NEVER retriable, fail immediately
          if (!diagnosis.isRetriable) {
            return {
              success: false,
              failoverOccurred: false,
              failoverAttempts,
              failoverPath,
              inplaceRetries: totalInplaceRetries,
              structuralSkips,
              lastError: err,
            };
          }

          // 2. Can we in-place retry on the SAME candidate model to preserve KV Cache?
          if (willRetryInPlace) {
            // `sleepMs` was already computed above as max(guessedSleepMs, statedWaitMs)
            // and bounded by both `inplaceWaitBudgetMs` and `poolDeadlineAt`.
            // The backoff can run for seconds, so a client abort must interrupt
            // the sleep ITSELF — checking only afterwards would sleep its way
            // into a re-dial on a dead client's turn.
            await new Promise<void>(resolve => {
              let timer: ReturnType<typeof setTimeout> | undefined;
              const finish = () => {
                if (timer !== undefined) clearTimeout(timer);
                opts.signal?.removeEventListener('abort', finish);
                resolve();
              };
              if (opts.signal?.aborted) {
                finish();
                return;
              }
              timer = setTimeout(finish, sleepMs);
              opts.signal?.addEventListener('abort', finish, { once: true });
            });
            if (clientSignalAborted()) {
              return {
                success: false,
                failoverOccurred: failoverAttempts > 1,
                failoverAttempts,
                failoverPath,
                inplaceRetries: totalInplaceRetries,
                structuralSkips,
                lastError: err,
                clientAborted: true,
              };
            }
            if (hasStatedWait && statedWaitMs >= guessedSleepMs) {
              statedWaitSleptMs += statedWaitMs;
            }
            totalInplaceRetries++;
            continue; // retry in-place on this model!
          }

          // 3. In-place retry not applicable (402, long 429, excluded cause, or maxAttempts reached)
          // Break out of in-place loop to failover to next candidate model!
          break;
        }
      }

      if (candidateSucceeded && candidateResponse) {
        if (candidateResponse.status !== 'failed') {
          if (opts.sessionId) {
            const sess = this.sessionManager.getSession(opts.sessionId, opts.sessionKeyId);
            if (sess) sess.lastServedDeployment = nativeScope.scopeId;
          }
          // Decision 7 persistence point — the affinity mutation is written ONLY
          // after the chosen credential actually served (a speculative bind/rebind
          // would strand the session on an credential that never answered):
          //   forced=false -> first-write-wins bind of a fresh session
          //   forced=true  -> rebind after a FORCED failover move (bound model-credential breaker
          //                   OPEN/SUSPECT, expired window, or stale prefix).
          if (opts.sessionId && opts.bindAffinity !== false && selection.bind) {
            if (selection.bind.forced) {
              this.sessionManager.rebindCredential(
                opts.sessionId,
                selection.bind.keyHashPrefix,
                opts.sessionKeyId
              );
            } else {
              this.sessionManager.bindCredential(
                opts.sessionId,
                selection.bind.keyHashPrefix,
                opts.sessionKeyId
              );
            }
          }
        }
        // The provider published its real wire body through the capture sink
        // before returning — captureOut.upstreamRequest holds the SUCCESSFUL
        // attempt's payload (last write wins across retries).
        const finalSkips = allowMediaDegrade
          ? structuralSkips.filter((skip) => skip.model !== candidate.id)
          : structuralSkips;
        return {
          success: true,
          response: candidateResponse,
          modelUsed: dialCandidate,
          tierUsed: candidateAccessTier,
          failoverOccurred: failoverAttempts > 1,
          failoverAttempts,
          failoverPath,
          inplaceRetries: totalInplaceRetries,
          structuralSkips: finalSkips,
          ...(degradedMediaParts > 0 ? { degradedMediaParts, degradedMediaKinds } : {}),
          servedCredentialPrefix: credentialPrefix,
          timing:
            firstChunkAt !== undefined && streamEndAt !== undefined
              ? { firstChunkAt, streamEndAt, stalledMs }
              : undefined,
          // Served-attempt transport tag. `opts.relay` absent = the executor
          // was never given a relay, so the buffered call is certain.
          transport: opts.relay ? transport : 'buffered',
          // Served-attempt egress, resolved at the dial by this pool.
          egress: attemptEgress,
          // The translation that actually applied to the served candidate.
          effortMap: candidateEffortMap,
          ...(candidateNativeChainPlan ? { nativeChainPlan: candidateNativeChainPlan } : {}),
          ...(candidateCompression ? { compression: candidateCompression } : {}),
        };
      }
      }
    }

    // Pool exhausted — record the request that was actually sent to the last
    // attempted candidate (all candidates receive the same request), so failed
    // turns still carry the outbound view for debugging. Zero-attempt failures
    // (empty pool / every candidate skipped by breaker) never wrote anything
    // upstream, so no snapshot is recorded for them.
    const finalError = lastUpstreamError || lastError || new Error(`No available models for ${label ?? `tier '${tier}'`}`);
    const earliestWait = earliestWaitSeconds();
    return {
      success: false,
      failoverOccurred: failoverAttempts > 1,
      failoverAttempts,
      failoverPath,
      inplaceRetries: totalInplaceRetries,
      structuralSkips,
      lastError: finalError,
      ...(earliestWait.seconds !== undefined ? { earliestRetryAfterSeconds: earliestWait.seconds } : {}),
      ...(poolDeadlineHit ? { poolDeadlineHit: true } : {}),
      ...(earliestWait.expired ? { earliestWaitExpired: true } : {}),
    };
  }
}

