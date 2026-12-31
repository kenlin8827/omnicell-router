import { ReasoningEffort, EffortSource, ReasonParams, TierLevel, type DecisionSource } from '../types/router.js';
import { getEnvPaths } from '../config/env.js';
import type { TracePersistConfig } from '../config/types.js';
import type { CaptureKeyIdentity } from '../capture/recorder.js';
import type { ClientConversationRef } from '../session/session-manager.js';
import { mintRequestId } from '../observability/request-identity.js';
import type { TurnDecision } from '../capture/turn-boundary.js';
import type { StructuralSkip } from '../providers/dial-wire.js';
import { openTraceStore, openUsageRollupStore, type TraceStore, type UsageRollupRow, type UsageRollupStore } from './persist.js';
import {
  DEFAULT_RETENTION_DAYS,
  DEFAULT_TRACE_PERSIST_MAX_TOTAL_MB,
  DEFAULT_USAGE_ROLLUP_RETENTION_DAYS,
  TRACE_RING_CAPACITY,
} from '../config/defaults.js';
import { percentile } from '../utils/percentile.js';
import { clientFamilyOfFingerprint, UNKNOWN_CLIENT_FAMILY_ID } from '../utils/client-families.js';
import type { CompressionTrace } from '../compression/index.js';

export interface DroppedToolDef {
  type: 'builtin' | 'custom';
  name: string;
}

export interface SessionCompressionSkipReason {
  reason: string;
  count: number;
}

export interface SessionCompressionSummary {
  /** Traces that reported a compression outcome; legacy traces contribute nothing. */
  turns: number;
  rtkTurns: number;
  rtkSavedBytes: number;
  headroomTurns: number;
  headroomSavedTokens: number;
  headroomReplayedTurns: number;
  skippedTurns: number;
  skippedReasons: SessionCompressionSkipReason[];
  cavemanTurns: number;
}

export interface SessionDroppedTool extends DroppedToolDef {
  count: number;
}

export interface SessionNativeChainReason {
  reason: string;
  count: number;
}

/**
 * Session aggregate of protocol-native chain snapshot activity (ADR-0062).
 * Legacy traces without `execution.nativeChain` contribute nothing; the summary
 * is still present with zero counts so readers never need a migration branch.
 */
export interface SessionNativeChainSummary {
  requests: number;
  initialized: number;
  attached: number;
  rebased: number;
  failed: number;
  disabled: number;
  restoredItems: number;
  droppedNativeItems: number;
  committed: number;
  cleanupScopes: number;
  reasons: SessionNativeChainReason[];
}

/**
 * One request's observation record — the console trace plane.
 *
 * Identity (ADR-0021): unqualified names ARE the gateway's own — this service
 * is the default namespace, so only foreign namespaces are prefixed.
 *   - `requestId` — names THIS request (unique, immutable, the store key and
 *     the console row identity);
 *   - `sessionId` — groups its turns into a conversation;
 *   - `clientRequestId` — the CALLER's correlation value: optional,
 *     repeatable, never a key. The caller's conversation alias rides
 *     `request.clientRef` (ADR-0002's clientRefs), not a second field here.
 * The wire-level values live in the capture archive; the trace plane holds no
 * generic "trace id" abstraction.
 */
export interface ExecutionTrace {
  requestId: string;
  /** Caller's correlation value (W3C trace-id / x-request-id …); may repeat. */
  clientRequestId?: string;
  /**
   * Gateway conversation entity id (ADR-0002) — groups this turn's siblings.
   * Under `header_fallback` its VALUE is adopted from a vendor header, so it
   * can coincide with a client string; it is still the resolved entity id.
   */
  sessionId: string;
  /**
   * Session-tree identity of a subagent branch: the parent conversation and
   * the `gen_ai.agent.id` that owns this session. Absent for a root session
   * and for traces written before the field existed, so reconstruction can
   * show the link after a restart without inventing one.
   */
  sessionTree?: {
    parentSessionId?: string;
    rootSessionId?: string;
    agentId?: string;
    agentRole?: 'main' | 'subagent';
  };
  requestNumber: number;
  /**
   * Write-time turn identity (ADR-0024): the immutable, session-scoped turn
   * ordinal and the structural verdict that allocated it. Copied verbatim
   * onto every capture event of this request; `turnIndex: null` means the
   * request carried no user prompt and belongs to no turn.
   */
  turnIndex: number | null;
  isPromptStart: boolean;
  turnDecision: TurnDecision;
  timestamp: number;
  /**
   * Client API-key identity (`config.apiKeys` entry) that authenticated this
   * turn — id + application name only, never the token value. Undefined for
   * master-key access, MITM-tunnel turns, and traces replayed from disk
   * before this field existed.
   */
  apiKey?: CaptureKeyIdentity;
  request: {
    model: string;
    /** Display-only prompt text, blank unless `isPromptStart` is true. It
     *  NEVER decides a turn boundary — `turnIndex` does. */
    userPromptSummary: string;
    /**
     * The session's FIRST user message — console session title. Unlike
     * `userPromptSummary` (blank on request continuations), this names the
     * whole conversation: it is
     * derived on the opening turn and then re-stamped verbatim on every later
     * trace, so the trace ring evicting the birth record cannot blank the
     * title, and a row rebuilt from traces alone — after a restart, or for a
     * combo/stateless session that never mints a live entity — is still named.
     * Absent on traces written before the field existed and when the opening
     * request carried no user text.
     */
    firstUserSummary?: string;
    messageCount: number;
    hasSystemPrompt: boolean;
    hasToolsOrSchema: boolean;
    /**
     * UTF-8 size of the FIXED PREFIX this request carried: its instruction text
     * (declared `instructions` plus every leading system
     * item, joined the way the encoders join it) and its serialized tool
     * definitions. Measured on the normalized inbound IR by `prefixBytesOf`.
     *
     * Observability only. The gateway relays these bytes unchanged — pruning an
     * unused tool definition or rewriting a schema would breach prompt integrity
     * and the stable-prefix rule of the cache gate — so their size exists to
     * SHOW an operator the repeated overhead, never to shrink it here. The
     * console divides them by a byte-per-token estimate and says so; the figures
     * are bytes, not tokens (`docs/design/prefix-overhead.md`).
     *
     * Forgiving forward-compat: absent on traces written before the fields
     * existed (and on internal calls that carry no request), where the session
     * aggregate reports the prefix as UNMEASURED instead of zero.
     */
    systemPromptBytes?: number;
    toolsSchemaBytes?: number;
    /**
     * Compression stages that actually ran on the served candidate: RTK tool
     * output savings, headroom token savings/replay, a fail-open headroom skip
     * reason, or caveman prompt injection. Absent when nothing ran or on legacy
     * traces; every lossy/fail-open outcome is recorded here so it is never
     * invisible behind a successful response.
     */
    compression?: CompressionTrace;
    /**
     * Cache controls the served wire ACCEPTED but could not use, so it dropped
     * them (ADR-0053). A breakpoint drops because the wire caches the stable
     * prefix implicitly (the drop costs no bytes); a request-level key drops
     * because the wire has no key-addressed cache to steer. Recorded so a
     * dropped control is never invisible.
     */
    droppedCacheMarkers?: number;
    /** Output-token ask lowered to the served model's declared catalog cap. */
    maxOutputTokensClamped?: { requested: number; applied: number };
    /** Anthropic wire only: thinking budget lowered or dropped to fit the served model's output cap. */
    thinkingBudgetAdjusted?: {
      /** Pre-fit budget (>= 1024). */
      requested: number;
      /** Fitted budget; absent when thinking was dropped. */
      applied?: number;
      dropped: boolean;
    };
    /**
     * Non-text tool_result parts the served wire degraded in band to a
     * `[<kind> omitted]` placeholder because its tool-result slot carries text
     * only (ADR-0054 §4 amendment: chat-family wires and Google Gemini).
     * Counted on the normalized IR against the wire that actually served, like
     * `droppedCacheMarkers`, so the attachment loss is visible to the operator
     * instead of vanishing inside an adapter. `0` when the wire carries
     * tool-result parts natively (Anthropic, Responses).
     */
    degradedToolResultParts?: number;
    /**
     * Media parts degraded to honest placeholders on the outbound copy when no
     * capable model existed anywhere in allowed pools (ADR-0064).
     */
    degradedMediaParts?: number;
    degradedMediaKinds?: string[];
    /**
     * Tool definitions the served portable-Chat wire dropped because it cannot
     * carry their kind (hosted/builtin and custom tools, ADR-0033 amendment).
     * Function tools always survive; the count keeps the loss visible on the
     * trace instead of letting a degraded agent request look ordinary.
     */
    droppedToolDefs?: number;
    /**
     * The dropped definitions themselves, in request order. Absent on traces
     * that dropped nothing or predate this field; the console lists these
     * names beside the count so an operator sees WHICH capability was lost.
     */
    droppedTools?: DroppedToolDef[];
    /**
     * Reasoning history items whose structured `summary[]` the served wire
     * folded into the item text because its contract has no summary field
     * (ADR-0033 amendment, portable projection). The summary is prompt-bearing,
     * so it was preserved — only its SHAPE changed; reported so the projection
     * is countable and never silent.
     */
    foldedReasoningSummaries?: number;
    /**
     * INBOUND stream tag: the response shape actually written to the client
     * (client `stream === true` after the C-3 normalization, or
     * `streaming.client.mode: always`). Forgiving forward-compat: traces
     * replayed from disk before this field existed deserialize as
     * `undefined`, which the console renders as no tag.
     */
    clientStream?: boolean;
    /**
     * INBOUND protocol id the client addressed (`openai-chat` =
     * chat/completions, `anthropic-messages`, `openai-responses`,
     * `google-gemini`). Legacy rows are normalized at the SQLite read boundary
     * (`persist.ts`). Absent on traces written before the field existed and on
     * internal calls that carry no surface.
     */
    inboundWire?: 'openai-chat' | 'anthropic-messages' | 'openai-responses' | 'google-gemini';
    /**
     * Non-sensitive subset of inbound request headers. Three categories:
     *   - userAgent / acceptLanguage: client fingerprint.
     *   - clientRequestId: the CALLER's correlation value (x-request-id /
     *     x-trace-id / x-correlation-id / request-id / traceparent) —
     *     correlation only, may repeat across requests, never a key. Lets
     *     console rows be joined with upstream logs / reverse proxies.
     * Authorization / x-api-key / cookies / any other credential-bearing
     * header are intentionally omitted. `undefined` when the inbound wire
     * did not expose headers (e.g. internal calls). Forgiving forward-
     * compat: traces replayed from disk before this field existed
     * deserialize with `clientHeaders === undefined`.
     */
    clientHeaders?: {
      userAgent?: string;
      acceptLanguage?: string;
      clientRequestId?: string;
      /**
       * Self-declared client id: `x-ocr-client`, e.g.
       * `OmniCellRouter-Playground/0.8.5`, else the vendor IDE identity header
       * (`x-ide-name` / `x-ide-type`). PREFERRED over `userAgent` when the
       * console classifies this trace's client family, because a browser
       * webview strips a script-set `User-Agent` on `fetch` (it sends its own
       * instead) and WorkBuddy's agent CLI strips the UA from its model fetch
       * (it sends its IDE identity headers instead). Display-only, never an
       * identity or routing input (ADR-0002).
       */
      clientHint?: string;
    };
    /**
     * Client-minted conversation id this turn carried (Cursor's agent-wire
     * `conversation_id`, a vendor `x-<app>-conversation-id`, …), resolved by
     * `SessionManager.clientRefOf`. The console shows it BESIDE the gateway
     * session id so an operator can correlate the two namespaces; it is also
     * what lets a trace-reconstructed row show both ids after a restart.
     * Forgiving forward-compat: absent on rows written before the field (or on
     * wires that carry no client id at all).
     */
    clientRef?: ClientConversationRef;
    /**
     * How many `system`/`developer` instructions arrived AFTER the first user
     * turn (ADR-0051). Counted on the normalized inbound IR, before any encoder
     * runs, so it describes what the client sent rather than what the wire
     * could carry. `0` is the ordinary case.
     */
    midConversationSystemCount?: number;
    /**
     * The placement regime this request's instructions were served under
     * (ADR-0051): `mid-conversation` = a mid-conversation instruction kept at its index,
     * `fold` = the outbound protocol has no mid slot (or the operator opted into
     * `compatibility.foldMidConversationSystem`) so it joined the head, and
     * `clear-at-expired` = an instruction whose `clear_at` scope had already
     * passed was withheld. Recorded so an operator can tell which regime a route
     * ran under without diffing payloads. Forgiving forward-compat: absent on
     * rows written before this field existed.
     */
    midConversationSystemPlacement?: 'mid-conversation' | 'fold' | 'clear-at-expired';
  };
  routing: {
    targetTier: TierLevel;
    confidence: number;
    reason: string;
    reasonCode?: string;
    reasonParams?: ReasonParams;
    sessionRatchetApplied: boolean;
    sessionLookupType?: string;
    decisionSource?: DecisionSource;
    isPrimary?: boolean;
    priorSignal?: { tier: TierLevel; confidence: number };
  };
  execution: {
    modelUsed: string;
    provider: string;
    // The provider's own call id (`x-request-id`) lives on the capture
    // archive's upstream-response event, where the wire is in hand — the
    // trace plane does not carry a second, unpopulated copy.
    /**
     * Display-safe sha256 prefix of the credential that SERVED this turn
     * (same default-credential degeneracy as the ratelimit credential subject, so a
     * single-credential provider carries attribution too). Quota tracking
     * aggregates per (provider × prefix) on this field. Forgiving
     * forward-compat: traces replayed from disk before this field existed
     * deserialize with `credentialKeyHashPrefix === undefined`.
     */
    credentialKeyHashPrefix?: string;
    tierUsed: TierLevel;
    latencyMs: number;
    /**
     * Time to first token, user-perceived: process start → the committed
     * attempt's first forwarded upstream chunk. Includes routing, queueing,
     * prefill AND any failed attempt that preceded the commit. Undefined for
     * turns that never streamed (buffered execution / relay off) — the
     * console renders '—' rather than inventing a number.
     */
    ttftMs?: number;
    /**
     * Decode window: first forwarded chunk → stream fully drained. The
     * denominator of the console's decode-TPS (output tokens ÷ genMs),
     * matching the industry split where throughput excludes TTFT. Undefined
     * alongside ttftMs for non-streamed turns.
     */
    genMs?: number;
    /**
     * OUTBOUND stream tag: the provider call of the served attempt
     * (`'sse'` = the upstream SSE reader ran, `'buffered'` = one buffered
     * call). `'sse'` with `clientStream: false` is accumulate mode
     * (`streaming.upstream.mode: stream` on a JSON client). Absent on traces
     * written before the tag existed and on mock execution.
     */
    upstreamStream?: 'sse' | 'buffered';
    /**
     * OUTBOUND protocol wire the served attempt executed on (the model's
     * resolved canonical protocol id: `openai-chat` / `anthropic-messages` /
     * `google-gemini` / `openai-responses` / plugin wire). Distinct from
     * `request.inboundWire` — the client's protocol and the provider's protocol
     * only coincide on a passthrough. Absent on traces written before the field
     * existed and on mock execution.
     */
    wireKind?: string;
    /**
     * Outbound egress of the SERVED attempt (ADR-0018 / ADR-0022): `direct` =
     * straight out of the machine, `proxy` = through the operator's outbound
     * proxy, whose redacted endpoint rides in `egressProxy`. Resolved at the
     * dial, never at trace time — the proxy config hot-applies, and a long
     * stream outlives a save. Absent = UNKNOWN (legacy rows, plugin-owned
     * transports, mock execution), never read as direct.
     */
    egress?: 'direct' | 'proxy';
    /** Redacted `scheme://host:port` of the outbound proxy; set only with `egress: 'proxy'`. */
    egressProxy?: string;
    /**
     * Perceived stall time: total time the committed attempt's stream spent in
     * gaps of ≥1 s between two consecutive chunks the client received with
     * visible output (answer text, tool-call fragments or reasoning/thinking
     * deltas). Measured at the relay, carried through verbatim. Undefined for
     * non-streamed turns and for streams with fewer than two such chunks;
     * `0` means a measured stream with no felt pause.
     */
    stalledMs?: number;
    fallbackOccurred: boolean;
    fallbackReason?: string;
    failoverOccurred?: boolean;
    failoverAttempts?: number;
    failoverPath?: string[];
    /**
     * Chain members the turn could not even encode — a verdict about the pair
     * wire × request shape, so they are NOT failover entries: nothing was dialed
     * and no attempt was spent (ADR-0033 amendment). Absent when empty.
     */
    structuralSkips?: StructuralSkip[];
    inplaceRetries?: number;
    /**
     * Thinking-effort observability (mirrors ExecutionResult):
     * `requestedEffort` = the level the client sent (undefined = the field
     * was omitted — distinct from the real 'none' value); `actualEffort` =
     * what the gateway actually served after effortMap translation +
     * capability clamp; `reasoningDegraded` = served-rank < asked-rank.
     * Forgiving forward-compat: traces replayed from disk before these
     * fields existed deserialize with all three undefined.
     */
    requestedEffort?: ReasoningEffort;
    actualEffort?: ReasoningEffort;
    reasoningDegraded?: boolean;
    /**
     * WHO authored the effective ask (ADR-0012): 'client' = the request's
     * own field; 'judge' / 'entry' / 'directive' / 'default' are gateway
     * decisions injected after the client value was snapshotted. Same
     * forward-compat rule as the siblings: absent on pre-field rows.
     */
    effortSource?: EffortSource;
    /**
     * Chat-boundary output-direction stripping (ADR-0033 amendment): how many
     * reasoning signature/encrypted blobs and signed tool calls the chat
     * surface stripped. Absent when nothing was stripped or the inbound was not
     * chat. Same forward-compat rule.
     */
    strippedSignatures?: number;
    /** Protocol-native upstream chain snapshot outcome (ADR-0062). */
    nativeChain?: import('../native-chain/types.js').NativeChainResult;
  };
  finops: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    /**
     * Actual USD cost of this request, booked at request time: the
     * vendor-reported committed cost when the wire reports one (plugin wires
     * whose upstream bills itself, e.g. qoder credits), otherwise the catalog
     * pricing that was current then. The only cost figure stored — derived
     * comparisons (baseline/savings) are intentionally not recorded.
     *
     * Absent when the serving model had NO known price: an unpriced model must
     * stay unpriceable all the way to the console, because writing 0 here would
     * read as "this request was free" and drag every aggregate toward a lie.
     */
    costUsd?: number;
    openCodeBalanceCostUsd?: number;
  };
}

/**
 * Per-credential (provider × served-credential) usage row — the credential-side
 * counterpart of KeyUsageRow. Quota tracking's aggregation base
 * (GROUP BY provider + keyHashPrefix); turns without credential
 * attribution are skipped, never pooled into an anonymous bucket.
 */
export interface ProviderCredentialUsageRow {
  provider: string;
  keyHashPrefix: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  /** Sum of reported OpenCode balance debits in the retained traces. */
  openCodeBalanceCostUsd?: number;
  /** Turns of this credential whose model carried no price (excluded from `costUsd`). */
  unpricedRequests: number;
}

/** Grouping axes supported by the usage aggregate. */
export const USAGE_GROUP_BYS = [
  'key',
  'model',
  'provider',
  'tier',
  'effort',
  'wire',
  'client',
  'egress',
] as const;

export type UsageGroupBy = (typeof USAGE_GROUP_BYS)[number];

/** True when a query-string value names a supported usage grouping axis. */
export function isUsageGroupBy(value: unknown): value is UsageGroupBy {
  return typeof value === 'string' && (USAGE_GROUP_BYS as readonly string[]).includes(value);
}

/** Query value that selects the unattributed (anonymous) API-key bucket. */
export const USAGE_ANONYMOUS_FILTER = '__anonymous__';

/**
 * Optional filters applied BEFORE aggregation. Every returned field (totals,
 * rows, keys, buckets) describes the same filtered population. Dimension
 * filters match the dimension's group id (the id on a returned row); missing
 * trace fields live in the explicit unknown group rather than being dropped.
 * `model` matches the provider-less model-axis id (merged across providers);
 * a full registered `provider/model` id is also accepted for legacy links and
 * pins that provider's model only.
 */
export interface UsageFilters {
  key?: string;
  model?: string;
  provider?: string;
  tier?: string;
  effort?: string;
  wire?: string;
  client?: string;
  egress?: string;
  session?: string;
}

/** Per-group (or per-API-key) usage row. */
export interface KeyUsageRow {
  id: string;
  name: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  latencyMsSum: number;
  /** Sum of the per-request actual costs (USD). */
  costUsd: number;
  /** Turns of this row whose model carried no price (excluded from costUsd). */
  unpricedRequests: number;
  /**
   * Output tokens summed over STREAMED turns only (genMs present) — the
   * numerator paired with genMsSum for the decode-TPS aggregate.
   */
  genOutputTokens: number;
  /** Summed decode window (ms) over the same streamed turns; 0 = no data. */
  genMsSum: number;
  /** Turns of this row that needed resilience (fallback or failover). */
  degradedRequests: number;
}

/** Generic group row returned under rows for every grouping axis. */
export type UsageRow = KeyUsageRow;

/** Per-series slice inside one time bucket (for stacked bar charts). */
export interface UsageBucketSegment {
  id: string;
  name: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

/** One series item in the window legend (for stacked bar charts). */
export interface UsageSeriesItem {
  id: string;
  name: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

/** One time-bucket of the windowed usage series (sparkline & stacked chart source). */
export interface UsageBucketRow {
  /** Epoch-ms start of the bucket, aligned to bucketMs (and tzOffsetMin when provided). */
  bucketStartMs: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Sum of execution.latencyMs over this bucket's requests. */
  latencyMsSum: number;
  /** Requests that needed resilience: fallbackOccurred or failoverOccurred. */
  degraded: number;
  /** Optional per-series split when `seriesBy` was requested, sorted by total tokens desc. */
  breakdown?: UsageBucketSegment[];
}

export interface UsageHeatmapDay {
  /** Local calendar date `YYYY-MM-DD` under the requested timezone offset. */
  date: string;
  /** Local midnight start (epoch ms, inclusive). */
  startMs: number;
  /** Next local midnight (epoch ms, exclusive). */
  endMs: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** `inputTokens + outputTokens` (cachedTokens is a subset of inputTokens). */
  totalTokens: number;
  costUsd: number;
}

export interface UsageHeatmapSummary {
  spanDays: number;
  tzOffsetMin: number;
  startDate: string;
  endDate: string;
  totalTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedTokens: number;
  totalRequests: number;
  dailyPeakTokens: number;
  dailyPeakDate: string | null;
  activeDays: number;
  days: UsageHeatmapDay[];
}

export interface UsageStatsSummary {
  totals: {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    avgLatencyMs: number;
    /** Cost of the requests that could be priced; see unpricedRequests. */
    costUsd: number;
    /**
     * Requests whose serving model carried no price, excluded from costUsd.
     * Non-zero means the total is a floor, not the window's real spend.
     */
    unpricedRequests: number;
    /** Same streamed-turns-only pairing as KeyUsageRow, window-wide. */
    genOutputTokens: number;
    genMsSum: number;
    /**
     * Windowed requests that needed resilience — a fallback inside the tier
     * chain or a failover across the endpoint chain. The closest honest
     * "error rate" the trace plane can offer: only served turns are recorded,
     * so a hard-failed request (no trace) is out of band here.
     */
    degradedRequests: number;
  };
  /** Grouping axis the rows array was produced for. */
  groupBy: UsageGroupBy;
  /** Rows for the selected grouping axis, sorted by inputTokens descending. */
  rows: UsageRow[];
  /**
   * Per-API-key rows (same population, API-key axis). Always present so
   * existing callers that read keys keep working regardless of groupBy.
   */
  keys: KeyUsageRow[];
  /**
   * Time series over the same window, oldest first. Present only when the
   * caller passed a positive bucketMs; empty buckets between the window
   * start (or the oldest matching trace) and the window end are filled with
   * zero rows so charts never collapse idle periods.
   */
  buckets?: UsageBucketRow[];
  /** Present when `seriesBy` was requested: legend items sorted by total tokens desc. */
  seriesBy?: UsageGroupBy;
  series?: UsageSeriesItem[];
  /** Distinct active group count per dimension over the same filtered window. */
  dimensionCounts: Record<UsageGroupBy, number>;
}

/**
 * Per-model slice of one session's recorded spend, as a trace-derived view —
 * never routing state. Emitted only when a session was served by MORE THAN ONE
 * model: a single-model session's total already says everything, and the
 * sessions list is polled, so the common case must not grow the payload.
 */
export interface SessionModelCostRow {
  /** Registered id exactly as served (`provider/model`, or a bare id for a hand-configured model). */
  model: string;
  /** Exchanges served by this model. */
  requests: number;
  /** Cost of this model's requests that could be priced; see {@link unpricedRequests}. */
  costUsd: number;
  /** Requests on this model whose price was unknown — excluded from `costUsd`. */
  unpricedRequests: number;
}

interface UsageAccumulator {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  latencyMsSum: number;
  costUsd: number;
  unpricedRequests: number;
  genOutputTokens: number;
  genMsSum: number;
  degradedRequests: number;
}

const UNKNOWN_USAGE_GROUP_ID = 'unknown';
const UNKNOWN_USAGE_GROUP_NAME = 'Unknown';

const createUsageAccumulator = (): UsageAccumulator => ({
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
  latencyMsSum: 0,
  costUsd: 0,
  unpricedRequests: 0,
  genOutputTokens: 0,
  genMsSum: 0,
  degradedRequests: 0,
});

/** Add one trace to any aggregate: totals, a group row, a key row or a bucket. */
function addUsageTrace(acc: UsageAccumulator, t: ExecutionTrace): void {
  const f = t.finops;
  acc.requests++;
  acc.inputTokens += f.inputTokens;
  acc.outputTokens += f.outputTokens;
  acc.cachedTokens += f.cachedTokens;
  acc.latencyMsSum += t.execution.latencyMs;
  // Skip unpriced requests rather than folding them in as 0: the sum then
  // answers "cost of what we could price", which is the honest figure.
  if (f.costUsd !== undefined) acc.costUsd += f.costUsd;
  else acc.unpricedRequests++;
  // Decode-TPS pairing: accumulate BOTH sides only when the turn streamed,
  // so the quotient never mixes a streamed numerator into a full-window
  // denominator (that would be the effective-rate confusion again).
  if (typeof t.execution.genMs === 'number') {
    acc.genOutputTokens += f.outputTokens;
    acc.genMsSum += t.execution.genMs;
  }
  if (t.execution.fallbackOccurred === true || t.execution.failoverOccurred === true) {
    acc.degradedRequests++;
  }
}

function finalizeUsageTotals(acc: UsageAccumulator): UsageStatsSummary['totals'] {
  return {
    requests: acc.requests,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cachedTokens: acc.cachedTokens,
    avgLatencyMs: acc.requests > 0 ? Math.round(acc.latencyMsSum / acc.requests) : 0,
    costUsd: Number(acc.costUsd.toFixed(6)),
    unpricedRequests: acc.unpricedRequests,
    genOutputTokens: acc.genOutputTokens,
    genMsSum: acc.genMsSum,
    degradedRequests: acc.degradedRequests,
  };
}

function finalizeUsageRow(acc: UsageAccumulator, id: string, name: string): UsageRow {
  return {
    id,
    name,
    requests: acc.requests,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cachedTokens: acc.cachedTokens,
    latencyMsSum: acc.latencyMsSum,
    costUsd: Number(acc.costUsd.toFixed(6)),
    unpricedRequests: acc.unpricedRequests,
    genOutputTokens: acc.genOutputTokens,
    genMsSum: acc.genMsSum,
    degradedRequests: acc.degradedRequests,
  };
}

function finalizeUsageBucket(
  bucketStartMs: number,
  acc: UsageAccumulator,
  breakdown?: UsageBucketSegment[],
): UsageBucketRow {
  return {
    bucketStartMs,
    requests: acc.requests,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cachedTokens: acc.cachedTokens,
    latencyMsSum: acc.latencyMsSum,
    degraded: acc.degradedRequests,
    ...(breakdown !== undefined ? { breakdown } : {}),
  };
}

function addUsageRollupRow(acc: UsageAccumulator, row: UsageRollupRow): void {
  acc.requests += row.requests;
  acc.inputTokens += row.inputTokens;
  acc.outputTokens += row.outputTokens;
  acc.cachedTokens += row.cachedTokens;
  acc.latencyMsSum += row.latencyMsSum;
  acc.costUsd += row.costUsd;
  acc.unpricedRequests += row.unpricedRequests;
  acc.genOutputTokens += row.genOutputTokens;
  acc.genMsSum += row.genMsSum;
  acc.degradedRequests += row.degradedRequests;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_USAGE_BUCKETS = 4000;

/** Clamp `tzOffsetMin` (JS `Date.getTimezoneOffset()` semantics: UTC - local). */
function normalizeTzOffsetMin(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return Math.max(-840, Math.min(840, Math.trunc(raw)));
}

/** Floor `ts` into its bucket aligned to local midnight/hour when `tzOffsetMin` is set. */
function alignBucketStart(ts: number, bucketMs: number, tzOffsetMin: number): number {
  const offsetMs = tzOffsetMin * 60_000;
  return Math.floor((ts - offsetMs) / bucketMs) * bucketMs + offsetMs;
}

/** Format an epoch ms as `YYYY-MM-DD` in the timezone defined by `tzOffsetMin`. */
function formatLocalDate(ts: number, tzOffsetMin: number): string {
  const shifted = new Date(ts - tzOffsetMin * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

const nonEmptyTraceValue = (value: string | undefined): string | undefined => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed.length > 0 ? trimmed : undefined;
};

/**
 * Model-axis id: the registered model key without the `${provider}/` prefix the
 * registry stamps on `execution.modelUsed`, so one upstream model served by
 * several providers aggregates into one model row while `provider` stays a
 * separate axis. Only the known provider segment is cut — model keys may
 * themselves contain '/' (e.g. `openrouter/anthropic/claude-sonnet` →
 * `anthropic/claude-sonnet`). Bare ids, mismatched prefixes and absent
 * providers pass through unchanged.
 */
function modelAxisId(model: string, provider: string | undefined): string {
  const p = nonEmptyTraceValue(provider);
  if (!p || p === UNKNOWN_USAGE_GROUP_ID) return model;
  const prefix = `${p}/`;
  return model.startsWith(prefix) ? model.slice(prefix.length) : model;
}

/** Resolve one trace to its (id, display name) pair on the selected axis. */
function usageGroupOf(t: ExecutionTrace, groupBy: UsageGroupBy): { id: string; name: string } {
  if (groupBy === 'key') {
    const id = t.apiKey?.id ?? '';
    return { id, name: t.apiKey?.name ?? 'Anonymous' };
  }
  if (groupBy === 'client') {
    const family = clientFamilyOfFingerprint({
      hint: t.request?.clientHeaders?.clientHint,
      userAgent: t.request?.clientHeaders?.userAgent,
    });
    if (!family || family.id === UNKNOWN_CLIENT_FAMILY_ID) {
      return { id: UNKNOWN_USAGE_GROUP_ID, name: UNKNOWN_USAGE_GROUP_NAME };
    }
    return { id: family.id, name: family.label };
  }
  let raw: string | undefined;
  if (groupBy === 'model') raw = t.execution.modelUsed;
  else if (groupBy === 'provider') raw = t.execution.provider;
  else if (groupBy === 'tier') raw = t.routing.targetTier;
  else if (groupBy === 'effort') raw = t.execution.actualEffort ?? t.execution.requestedEffort;
  else if (groupBy === 'wire') raw = t.request?.inboundWire;
  else if (groupBy === 'egress') raw = t.execution.egress;
  const rawId = nonEmptyTraceValue(raw) ?? UNKNOWN_USAGE_GROUP_ID;
  const id =
    groupBy === 'model' && rawId !== UNKNOWN_USAGE_GROUP_ID
      ? modelAxisId(rawId, t.execution.provider)
      : rawId;
  return { id, name: id === UNKNOWN_USAGE_GROUP_ID ? UNKNOWN_USAGE_GROUP_NAME : id };
}

const USAGE_DIMENSION_FILTERS: readonly [keyof Omit<UsageFilters, 'key' | 'session'>, UsageGroupBy][] = [
  ['model', 'model'],
  ['provider', 'provider'],
  ['tier', 'tier'],
  ['effort', 'effort'],
  ['wire', 'wire'],
  ['client', 'client'],
  ['egress', 'egress'],
];

/** One predicate for every filter, evaluated before any accumulation. */
function usageTraceMatchesFilters(t: ExecutionTrace, filters: UsageFilters | undefined): boolean {
  if (!filters) return true;
  if (filters.session !== undefined && t.sessionId !== filters.session) return false;
  if (filters.key !== undefined) {
    const keyId = t.apiKey?.id ?? '';
    const wanted = filters.key === USAGE_ANONYMOUS_FILTER ? '' : filters.key;
    if (keyId !== wanted) return false;
  }
  for (const [param, dim] of USAGE_DIMENSION_FILTERS) {
    const wanted = filters[param];
    if (wanted === undefined || wanted === '') continue;
    if (usageGroupOf(t, dim).id === wanted) continue;
    // Back-compat: a full registered id (`provider/model`) in a legacy link or
    // `modelId` deep link pins that provider's model instead of the merged axis.
    if (param === 'model') {
      const rawModel = nonEmptyTraceValue(t.execution.modelUsed) ?? UNKNOWN_USAGE_GROUP_ID;
      if (rawModel === wanted) continue;
    }
    return false;
  }
  return true;
}

/** Convert one ExecutionTrace into its normalized hourly rollup delta. */
function traceToRollupRow(t: ExecutionTrace): UsageRollupRow {
  const key = usageGroupOf(t, 'key');
  const client = usageGroupOf(t, 'client');
  const streamed = typeof t.execution.genMs === 'number';
  const degraded = t.execution.fallbackOccurred === true || t.execution.failoverOccurred === true;
  return {
    hourTs: Math.floor(t.timestamp / HOUR_MS) * HOUR_MS,
    apiKeyId: key.id,
    apiKeyName: key.name,
    // Persist the raw registered id; the model AXIS is normalized at read time
    // so historical rows and newly written rows share one grouping vocabulary.
    model: nonEmptyTraceValue(t.execution.modelUsed) ?? UNKNOWN_USAGE_GROUP_ID,
    provider: usageGroupOf(t, 'provider').id,
    tier: usageGroupOf(t, 'tier').id,
    effort: usageGroupOf(t, 'effort').id,
    wire: usageGroupOf(t, 'wire').id,
    clientId: client.id,
    clientName: client.name,
    egress: usageGroupOf(t, 'egress').id,
    requests: 1,
    inputTokens: t.finops.inputTokens,
    outputTokens: t.finops.outputTokens,
    cachedTokens: t.finops.cachedTokens,
    costUsd: t.finops.costUsd ?? 0,
    unpricedRequests: t.finops.costUsd === undefined ? 1 : 0,
    latencyMsSum: t.execution.latencyMs,
    genOutputTokens: streamed ? t.finops.outputTokens : 0,
    genMsSum: streamed ? t.execution.genMs! : 0,
    degradedRequests: degraded ? 1 : 0,
  };
}

function rollupGroupOf(row: UsageRollupRow, groupBy: UsageGroupBy): { id: string; name: string } {
  if (groupBy === 'key') return { id: row.apiKeyId, name: row.apiKeyName || 'Anonymous' };
  if (groupBy === 'client') {
    return {
      id: row.clientId,
      name: row.clientId === UNKNOWN_USAGE_GROUP_ID ? UNKNOWN_USAGE_GROUP_NAME : (row.clientName || row.clientId),
    };
  }
  const rawId =
    groupBy === 'model' ? row.model
    : groupBy === 'provider' ? row.provider
    : groupBy === 'tier' ? row.tier
    : groupBy === 'effort' ? row.effort
    : groupBy === 'wire' ? row.wire
    : row.egress;
  const id =
    groupBy === 'model' && rawId !== UNKNOWN_USAGE_GROUP_ID
      ? modelAxisId(rawId, row.provider)
      : rawId;
  return { id, name: id === UNKNOWN_USAGE_GROUP_ID ? UNKNOWN_USAGE_GROUP_NAME : id };
}

function rollupRowMatchesFilters(row: UsageRollupRow, filters: UsageFilters | undefined): boolean {
  if (!filters) return true;
  if (filters.session !== undefined) return false;
  if (filters.key !== undefined) {
    const wanted = filters.key === USAGE_ANONYMOUS_FILTER ? '' : filters.key;
    if (row.apiKeyId !== wanted) return false;
  }
  for (const [param, dim] of USAGE_DIMENSION_FILTERS) {
    const wanted = filters[param];
    if (wanted === undefined || wanted === '') continue;
    if (rollupGroupOf(row, dim).id === wanted) continue;
    // Same back-compat as the trace path: a legacy full id pins one provider.
    if (param === 'model' && row.model === wanted) continue;
    return false;
  }
  return true;
}

export class TraceTracker {
  private traces = new Map<string, ExecutionTrace>(); // requestId -> trace
  /** sessionId -> requestId[] — one entry per RECORD. */
  private sessionTraceIndex = new Map<string, string[]>();
  private traceOrder: string[] = []; // Ring buffer order for LRU eviction
  private readonly maxTraces: number;
  // Durable layer (optional): write-through SQLite + boot replay + aged sweep.
  private store?: TraceStore;
  private rollupStore?: UsageRollupStore;
  private storeWanted = false;
  private retentionDays = DEFAULT_RETENTION_DAYS;
  private rollupRetentionDays = DEFAULT_USAGE_ROLLUP_RETENTION_DAYS;
  private maxTotalBytes = DEFAULT_TRACE_PERSIST_MAX_TOTAL_MB * 1024 * 1024;
  private pending: ExecutionTrace[] = []; // recorded before the store finished opening
  /**
   * Store-backed session histories: sessions whose persisted rows lie outside
   * the ring window are loaded from SQLite on demand, so a restart never
   * hides history the store still holds. LRU by touch order and bounded to
   * `sessionHistoryBudget` entries (two ring windows) — a single session
   * larger than the budget is served but not cached. Entries are invalidated
   * by every write-side mutation: record appends, delete/clear/sweep drop.
   */
  private sessionHistoryCache = new Map<string, ExecutionTrace[]>();
  private sessionHistoryEntries = 0;
  private readonly sessionHistoryBudget: number;
  /**
   * Cached durable session roster (`store.listSessionIds()`). Refreshed by
   * record (new session), deleteBySession (drop one), and bulk invalidation
   * after sweep/clearAll — a stale roster would resurrect cleared sessions.
   */
  private storeSessionIds?: string[];
  private sweepTimer?: ReturnType<typeof setInterval>;
  /** Resolves once the persistent store is open and boot-replayed (or skipped). */
  readonly whenReady: Promise<void>;

  constructor(maxTraces = TRACE_RING_CAPACITY, persist?: TracePersistConfig) {
    this.maxTraces = maxTraces;
    this.sessionHistoryBudget = maxTraces * 2;
    this.storeWanted = Boolean(persist?.enabled);
    this.retentionDays = persist?.retentionDays ?? DEFAULT_RETENTION_DAYS;
    this.maxTotalBytes = (persist?.maxTotalMB ?? DEFAULT_TRACE_PERSIST_MAX_TOTAL_MB) * 1024 * 1024;
    this.whenReady = this.initPersist(persist).catch(() => {});
  }

  private async initPersist(persist?: TracePersistConfig): Promise<void> {
    if (!this.storeWanted) return;
    const dir = persist?.dir || getEnvPaths().tracesDir;
    const store = await openTraceStore(dir);
    if (!store) return; // runtime lacks bun:sqlite — memory-only mode
    this.store = store;
    // Boot replay: newest-last so the LRU ring keeps the most recent window.
    for (const t of store.loadRecent(this.maxTraces)) this.insertMemory(t);
    // Open the durable hourly rollup BEFORE flushing `pending` so the one-shot
    // backfill from `traces` never double-counts requests recorded during boot.
    const rollupStore = await openUsageRollupStore(dir, traceToRollupRow);
    if (rollupStore) this.rollupStore = rollupStore;
    for (const t of this.pending.splice(0)) {
      store.insert(t);
      this.rollupStore?.record(traceToRollupRow(t));
    }
    this.sweep();
    this.sweepTimer = setInterval(() => this.sweep(), 3_600_000);
    this.sweepTimer.unref?.();
  }

  /**
   * Record a new request trajectory entry (write-through to the durable
   * store when persistence is enabled).
   *
   * The record is keyed by its own `requestId`, so two requests that happen
   * to share a caller `clientRequestId` stay two records. A producer that
   * omitted the id (legacy/planted row) and a duplicate key (should be
   * impossible) both get a fresh id — this store NEVER overwrites one record
   * with another.
   */
  public record(trace: ExecutionTrace): void {
    if (!trace.requestId) trace.requestId = mintRequestId();
    if (this.traces.has(trace.requestId)) trace.requestId = mintRequestId();
    this.insertMemory(trace);
    this.appendToSessionHistory(trace);
    if (this.store) {
      this.store.insert(trace);
      this.rollupStore?.record(traceToRollupRow(trace));
    } else if (this.storeWanted) {
      // Store still opening — buffer and flush on ready (bounded like the ring).
      this.pending.push(trace);
      if (this.pending.length > this.maxTraces) this.pending.shift();
    }
    if (this.storeSessionIds && !this.storeSessionIds.includes(trace.sessionId)) {
      this.storeSessionIds.push(trace.sessionId);
    }
  }

  /**
   * Memory-only insert: LRU ring eviction + indexes. Used for boot replay.
   * Idempotent by `requestId` (a replayed/pending row that is already in the
   * ring replaces its own object instead of indexing twice).
   */
  private insertMemory(trace: ExecutionTrace): void {
    const existing = this.traces.get(trace.requestId);
    if (existing) {
      this.traces.set(trace.requestId, trace);
      return;
    }

    // 1. If buffer reached max capacity, evict oldest
    while (this.traceOrder.length >= this.maxTraces) {
      const oldestId = this.traceOrder.shift();
      if (!oldestId) break;
      const oldestTrace = this.traces.get(oldestId);
      if (oldestTrace) {
        const list = this.sessionTraceIndex.get(oldestTrace.sessionId);
        if (list) {
          const idx = list.indexOf(oldestId);
          if (idx !== -1) list.splice(idx, 1);
          if (list.length === 0) this.sessionTraceIndex.delete(oldestTrace.sessionId);
        }
        this.traces.delete(oldestId);
      }
    }

    // 2. Insert new trace
    this.traces.set(trace.requestId, trace);
    this.traceOrder.push(trace.requestId);

    // 3. Index by sessionId — one entry per request record.
    const sessionList = this.sessionTraceIndex.get(trace.sessionId) || [];
    sessionList.push(trace.requestId);
    this.sessionTraceIndex.set(trace.sessionId, sessionList);
  }

  /**
   * All traces of one session in chronological order. The ring is the hot
   * path; when the durable store holds history the ring did not replay (rows
   * beyond the boot replay window), the session is rebuilt from the store and
   * any ring-only record (a trace buffered while the store opened, or one
   * whose write failed open) is merged back in by request id. The rebuilt
   * list is cached with an LRU bound, so repeated console reads stay O(1).
   */
  public getTracesBySession(sessionId: string): ExecutionTrace[] {
    const ringTraces = this.ringTracesBySession(sessionId);
    if (!this.store) return ringTraces;
    const cached = this.sessionHistoryCache.get(sessionId);
    if (cached) {
      this.touchSessionHistory(sessionId, cached);
      return cached.slice();
    }
    const persisted = this.store.loadSession(sessionId);
    if (persisted.length === 0) return ringTraces; // unknown session, or the store failed open
    let traces = persisted;
    if (ringTraces.length > 0) {
      const seen = new Set(persisted.map(t => t.requestId));
      const extra = ringTraces.filter(t => !seen.has(t.requestId));
      if (extra.length > 0) traces = [...persisted, ...extra].sort((a, b) => a.timestamp - b.timestamp);
      // Reuse the ring's live object for rows it already holds: one object per
      // trace instead of a second parsed copy.
      traces = traces.map(t => this.traces.get(t.requestId) ?? t);
    }
    return this.cacheSessionHistory(sessionId, traces).slice();
  }

  /** Ring-only slice for a session (the pre-store / memory-only view). */
  private ringTracesBySession(sessionId: string): ExecutionTrace[] {
    const recordIds = this.sessionTraceIndex.get(sessionId) || [];
    return recordIds
      .map(id => this.traces.get(id))
      .filter((t): t is ExecutionTrace => Boolean(t));
  }

  /** Insert or replace one cached session history, evicting past the budget. */
  private cacheSessionHistory(sessionId: string, traces: ExecutionTrace[]): ExecutionTrace[] {
    if (traces.length > this.sessionHistoryBudget) return traces; // never thrash the cache for one huge session
    const existing = this.sessionHistoryCache.get(sessionId);
    if (existing) {
      this.sessionHistoryEntries -= existing.length;
      this.sessionHistoryCache.delete(sessionId);
    }
    this.sessionHistoryCache.set(sessionId, traces);
    this.sessionHistoryEntries += traces.length;
    this.evictSessionHistory();
    return traces;
  }

  /** Mark a cached session as most-recently-used (Map preserves insertion order). */
  private touchSessionHistory(sessionId: string, traces: ExecutionTrace[]): void {
    this.sessionHistoryCache.delete(sessionId);
    this.sessionHistoryCache.set(sessionId, traces);
  }

  /** Append a newly recorded trace to its cached history, keeping order and the budget. */
  private appendToSessionHistory(trace: ExecutionTrace): void {
    const cached = this.sessionHistoryCache.get(trace.sessionId);
    if (!cached) return;
    cached.push(trace);
    this.sessionHistoryEntries++;
    this.touchSessionHistory(trace.sessionId, cached);
    this.evictSessionHistory();
  }

  private evictSessionHistory(): void {
    while (this.sessionHistoryEntries > this.sessionHistoryBudget) {
      const oldest = this.sessionHistoryCache.keys().next();
      if (oldest.done) break;
      const traces = this.sessionHistoryCache.get(oldest.value);
      this.sessionHistoryCache.delete(oldest.value);
      this.sessionHistoryEntries -= traces?.length ?? 0;
    }
  }

  /** Drop one cached session (its rows changed) or every entry (bulk invalidation). */
  private dropSessionHistory(sessionId?: string): void {
    if (sessionId === undefined) {
      this.sessionHistoryCache.clear();
      this.sessionHistoryEntries = 0;
      return;
    }
    const cached = this.sessionHistoryCache.get(sessionId);
    if (!cached) return;
    this.sessionHistoryCache.delete(sessionId);
    this.sessionHistoryEntries -= cached.length;
  }

  /**
   * Visit the trace history a whole-history aggregate must see: one session's
   * full history when `sessionId` is given, else the durable store streamed
   * over `range` once it is open (rows recorded before the store opened are
   * still in `pending`, so the ring answers until they flush), else the ring.
   */
  private scanHistory(
    range: { sinceTs?: number; untilTs?: number },
    visit: (trace: ExecutionTrace) => void,
    sessionId?: string
  ): void {
    if (sessionId !== undefined) {
      for (const t of this.getTracesBySession(sessionId)) visit(t);
      return;
    }
    if (this.store && this.pending.length === 0) {
      this.store.scanTraces(range, visit);
      return;
    }
    for (const t of this.traces.values()) visit(t);
  }

  /** Exact lookup by the gateway-owned request id (ring first, then the durable store). */
  public getTrace(requestId: string): ExecutionTrace | undefined {
    return this.traces.get(requestId) ?? this.store?.loadTrace(requestId);
  }

  /**
   * Query recent traces with optional session filtering, model filtering
   * (exact match on `execution.modelUsed`, the resolved physical model id),
   * time-window filter (inclusive lower bound `sinceTs` on `trace.timestamp`,
   * epoch ms; exclusive upper bound `untilTs`) and pagination. `total` reflects
   * the filtered population and the page slice stays consistent with it. The
   * durable store answers the query when it is open (history beyond the
   * replay window survives a restart); until the records buffered while the
   * store opened are flushed, and in memory-only mode, the in-memory ring is
   * the source.
   */
  public getRecentTraces(options?: {
    sessionId?: string;
    modelId?: string;
    limit?: number;
    offset?: number;
    sinceTs?: number;
    untilTs?: number;
  }): { total: number; data: ExecutionTrace[] } {
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;
    const sinceTs = options?.sinceTs;
    const untilTs = options?.untilTs;

    if (this.store && this.pending.length === 0) {
      return this.store.queryTraces({
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options?.modelId ? { modelId: options.modelId } : {}),
        ...(sinceTs !== undefined ? { sinceTs } : {}),
        ...(untilTs !== undefined ? { untilTs } : {}),
        limit,
        offset,
      });
    }

    let recordIds: string[];
    if (options?.sessionId) {
      recordIds = [...(this.sessionTraceIndex.get(options.sessionId) || [])].reverse();
    } else {
      // Reverse order (most recent first)
      recordIds = [...this.traceOrder].reverse();
    }

    // Window filter: apply BEFORE pagination so `total` matches the
    // filtered set. `t.timestamp` is set by the orchestrator at record time.
    if (sinceTs !== undefined || untilTs !== undefined) {
      recordIds = recordIds.filter(id => {
        const t = this.traces.get(id);
        return t && (sinceTs === undefined || t.timestamp >= sinceTs) && (untilTs === undefined || t.timestamp < untilTs);
      });
    }

    // Model filter: same placement as the window filter — `total` and the
    // page slice must describe the model-scoped population.
    if (options?.modelId) {
      const modelId = options.modelId;
      recordIds = recordIds.filter(id => {
        const t = this.traces.get(id);
        return t ? t.execution.modelUsed === modelId : false;
      });
    }

    const total = recordIds.length;
    const pagedIds = recordIds.slice(offset, offset + limit);
    const data = pagedIds
      .map(id => this.traces.get(id))
      .filter((t): t is ExecutionTrace => Boolean(t));

    return { total, data };
  }

  /**
   * Aggregate raw token usage over the trace history (the durable store when
   * open, else the ring) or the durable hourly rollup when querying
   * hour-aligned windows without a session filter.
   * `sinceTs` (inclusive) and `untilTs` (exclusive) narrow the window;
   * `bucketMs` adds a zero-filled time-series; `seriesBy` adds per-bucket
   * breakdowns and a sorted window legend for stacked bar charts. The `model`
   * axis id is the registered model key without its provider prefix, so the
   * same upstream model served by several providers merges into one model row
   * (the rollup's raw `model` column is normalized on read, never rewritten).
   */
  public getUsageStats(options?: {
    sinceTs?: number;
    untilTs?: number;
    bucketMs?: number;
    groupBy?: UsageGroupBy;
    seriesBy?: UsageGroupBy;
    tzOffsetMin?: number;
    filters?: UsageFilters;
  }): UsageStatsSummary {
    const sinceTs = typeof options?.sinceTs === 'number' ? options.sinceTs : undefined;
    const untilTs = typeof options?.untilTs === 'number' ? options.untilTs : undefined;
    const bucketMs = typeof options?.bucketMs === 'number' && options.bucketMs > 0
      ? Math.floor(options.bucketMs)
      : undefined;
    const groupBy = options?.groupBy ?? 'key';
    const seriesBy = options?.seriesBy;
    const tzOffsetMin = normalizeTzOffsetMin(options?.tzOffsetMin);
    const filters = options?.filters;

    const useRollup =
      Boolean(this.rollupStore) &&
      !filters?.session &&
      (sinceTs === undefined || sinceTs % HOUR_MS === 0) &&
      (untilTs === undefined || untilTs % HOUR_MS === 0) &&
      (bucketMs === undefined || (bucketMs >= HOUR_MS && bucketMs % HOUR_MS === 0));

    const totalsAcc = createUsageAccumulator();
    const byKey = new Map<string, { name: string; acc: UsageAccumulator }>();
    const byGroup = new Map<string, { id: string; name: string; acc: UsageAccumulator }>();
    const byBucket = bucketMs !== undefined
      ? new Map<number, UsageAccumulator>()
      : undefined;
    const byBucketSeries = bucketMs !== undefined && seriesBy !== undefined
      ? new Map<number, Map<string, { id: string; name: string; acc: UsageAccumulator }>>()
      : undefined;
    const bySeriesTotal = seriesBy !== undefined
      ? new Map<string, { id: string; name: string; acc: UsageAccumulator }>()
      : undefined;
    const dimSets: Record<UsageGroupBy, Set<string>> = {
      key: new Set(),
      model: new Set(),
      provider: new Set(),
      tier: new Set(),
      effort: new Set(),
      wire: new Set(),
      client: new Set(),
      egress: new Set(),
    };

    // Oldest matching timestamp, so zero-filled rows can cover idle gaps.
    let oldestTs: number | undefined;

    const accumulateRecord = (
      ts: number,
      key: { id: string; name: string },
      group: { id: string; name: string },
      series: { id: string; name: string } | undefined,
      addTo: (acc: UsageAccumulator) => void,
    ) => {
      if (bucketMs !== undefined && (oldestTs === undefined || ts < oldestTs)) {
        oldestTs = ts;
      }
      addTo(totalsAcc);

      if (byBucket) {
        const start = alignBucketStart(ts, bucketMs!, tzOffsetMin);
        let acc = byBucket.get(start);
        if (!acc) {
          acc = createUsageAccumulator();
          byBucket.set(start, acc);
        }
        addTo(acc);

        if (byBucketSeries && series) {
          let segMap = byBucketSeries.get(start);
          if (!segMap) {
            segMap = new Map();
            byBucketSeries.set(start, segMap);
          }
          let segEntry = segMap.get(series.id);
          if (!segEntry) {
            segEntry = { id: series.id, name: series.name, acc: createUsageAccumulator() };
            segMap.set(series.id, segEntry);
          }
          addTo(segEntry.acc);
        }
      }

      if (bySeriesTotal && series) {
        let sEntry = bySeriesTotal.get(series.id);
        if (!sEntry) {
          sEntry = { id: series.id, name: series.name, acc: createUsageAccumulator() };
          bySeriesTotal.set(series.id, sEntry);
        }
        addTo(sEntry.acc);
      }

      let keyEntry = byKey.get(key.id);
      if (!keyEntry) {
        keyEntry = { name: key.name, acc: createUsageAccumulator() };
        byKey.set(key.id, keyEntry);
      }
      addTo(keyEntry.acc);

      let groupEntry = byGroup.get(group.id);
      if (!groupEntry) {
        groupEntry = { id: group.id, name: group.name, acc: createUsageAccumulator() };
        byGroup.set(group.id, groupEntry);
      }
      addTo(groupEntry.acc);
    };

    if (useRollup && this.rollupStore) {
      const rollupRows = this.rollupStore.queryRange(sinceTs, untilTs);
      for (const row of rollupRows) {
        if (!rollupRowMatchesFilters(row, filters)) continue;
        dimSets.key.add(row.apiKeyId);
        dimSets.model.add(modelAxisId(row.model, row.provider));
        dimSets.provider.add(row.provider);
        dimSets.tier.add(row.tier);
        dimSets.effort.add(row.effort);
        dimSets.wire.add(row.wire);
        dimSets.client.add(row.clientId);
        dimSets.egress.add(row.egress);
        accumulateRecord(
          row.hourTs,
          rollupGroupOf(row, 'key'),
          rollupGroupOf(row, groupBy),
          seriesBy ? rollupGroupOf(row, seriesBy) : undefined,
          (acc) => addUsageRollupRow(acc, row),
        );
      }
    } else {
      const visitTrace = (t: ExecutionTrace) => {
        if (sinceTs !== undefined && t.timestamp < sinceTs) return;
        if (untilTs !== undefined && t.timestamp >= untilTs) return;
        if (!usageTraceMatchesFilters(t, filters)) return;
        for (const dim of USAGE_GROUP_BYS) {
          dimSets[dim].add(usageGroupOf(t, dim).id);
        }
        accumulateRecord(
          t.timestamp,
          usageGroupOf(t, 'key'),
          usageGroupOf(t, groupBy),
          seriesBy ? usageGroupOf(t, seriesBy) : undefined,
          (acc) => addUsageTrace(acc, t),
        );
      };
      // A session filter, an unaligned window or a sub-hour bucket leaves the
      // rollup: the trace history answers instead of the ring window.
      this.scanHistory(
        {
          ...(sinceTs !== undefined ? { sinceTs } : {}),
          ...(untilTs !== undefined ? { untilTs } : {}),
        },
        visitTrace,
        filters?.session || undefined
      );
    }

    const buckets: UsageBucketRow[] | undefined = byBucket
      ? this.fillUsageBuckets(byBucket, byBucketSeries, bucketMs!, sinceTs, untilTs, oldestTs, tzOffsetMin)
      : undefined;

    const keys = [...byKey.entries()]
      .map(([id, entry]) => finalizeUsageRow(entry.acc, id, entry.name))
      .sort((a, b) => b.inputTokens - a.inputTokens || a.id.localeCompare(b.id));

    const rows = [...byGroup.values()]
      .map((entry) => finalizeUsageRow(entry.acc, entry.id, entry.name))
      .sort((a, b) => b.inputTokens - a.inputTokens || a.id.localeCompare(b.id));

    const series: UsageSeriesItem[] | undefined = bySeriesTotal
      ? [...bySeriesTotal.values()]
          .map((entry) => ({
            id: entry.id,
            name: entry.name,
            requests: entry.acc.requests,
            inputTokens: entry.acc.inputTokens,
            outputTokens: entry.acc.outputTokens,
            cachedTokens: entry.acc.cachedTokens,
          }))
          .sort(
            (a, b) =>
              b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
              b.requests - a.requests ||
              a.id.localeCompare(b.id),
          )
      : undefined;

    const dimensionCounts: Record<UsageGroupBy, number> = {
      key: dimSets.key.size,
      model: dimSets.model.size,
      provider: dimSets.provider.size,
      tier: dimSets.tier.size,
      effort: dimSets.effort.size,
      wire: dimSets.wire.size,
      client: dimSets.client.size,
      egress: dimSets.egress.size,
    };

    return {
      totals: finalizeUsageTotals(totalsAcc),
      groupBy,
      rows,
      keys,
      dimensionCounts,
      ...(buckets ? { buckets } : {}),
      ...(seriesBy ? { seriesBy, series: series ?? [] } : {}),
    };
  }

  /**
   * Build the calendar activity heatmap (daily totals across `spanDays`,
   * aligned to the caller's local timezone via `tzOffsetMin`). Reads the
   * durable hourly rollup when persistence is active so the heatmap spans up
   * to a full year; a session-filtered or rollup-less read falls back to the
   * trace history (that session's history when filtered, else the store, else
   * the ring).
   */
  public getUsageHeatmap(options?: {
    days?: number;
    tzOffsetMin?: number;
    filters?: UsageFilters;
    nowMs?: number;
  }): UsageHeatmapSummary {
    const rawDays = typeof options?.days === 'number' && Number.isFinite(options.days)
      ? Math.trunc(options.days)
      : 180;
    const spanDays = Math.max(7, Math.min(366, rawDays));
    const tzOffsetMin = normalizeTzOffsetMin(options?.tzOffsetMin);
    const filters = options?.filters;
    const nowMs = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();

    const todayStartMs = alignBucketStart(nowMs, DAY_MS, tzOffsetMin);
    const rangeStartMs = todayStartMs - (spanDays - 1) * DAY_MS;
    const rangeEndMs = todayStartMs + DAY_MS;

    const byDay = new Map<
      number,
      { requests: number; inputTokens: number; outputTokens: number; cachedTokens: number; costUsd: number }
    >();

    const bumpDay = (
      ts: number,
      requests: number,
      inputTokens: number,
      outputTokens: number,
      cachedTokens: number,
      costUsd: number,
    ) => {
      if (ts < rangeStartMs || ts >= rangeEndMs) return;
      const dayStart = alignBucketStart(ts, DAY_MS, tzOffsetMin);
      let entry = byDay.get(dayStart);
      if (!entry) {
        entry = { requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
        byDay.set(dayStart, entry);
      }
      entry.requests += requests;
      entry.inputTokens += inputTokens;
      entry.outputTokens += outputTokens;
      entry.cachedTokens += cachedTokens;
      entry.costUsd += costUsd;
    };

    if (this.rollupStore && !filters?.session) {
      const sinceHour = Math.floor(rangeStartMs / HOUR_MS) * HOUR_MS;
      const untilHour = Math.ceil(rangeEndMs / HOUR_MS) * HOUR_MS;
      for (const row of this.rollupStore.queryRange(sinceHour, untilHour)) {
        if (!rollupRowMatchesFilters(row, filters)) continue;
        bumpDay(row.hourTs, row.requests, row.inputTokens, row.outputTokens, row.cachedTokens, row.costUsd);
      }
    } else {
      // Session-filtered or rollup-less heatmap: the trace history answers
      // instead of the ring window.
      this.scanHistory(
        { sinceTs: rangeStartMs, untilTs: rangeEndMs },
        (t) => {
          if (t.timestamp < rangeStartMs || t.timestamp >= rangeEndMs) return;
          if (!usageTraceMatchesFilters(t, filters)) return;
          bumpDay(
            t.timestamp,
            1,
            t.finops.inputTokens,
            t.finops.outputTokens,
            t.finops.cachedTokens,
            t.finops.costUsd ?? 0,
          );
        },
        filters?.session || undefined
      );
    }

    const days: UsageHeatmapDay[] = [];
    let totalTokens = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCachedTokens = 0;
    let totalRequests = 0;
    let dailyPeakTokens = 0;
    let dailyPeakDate: string | null = null;
    let activeDays = 0;

    for (let dayStart = rangeStartMs; dayStart < rangeEndMs; dayStart += DAY_MS) {
      const entry = byDay.get(dayStart);
      const requests = entry?.requests ?? 0;
      const inputTokens = entry?.inputTokens ?? 0;
      const outputTokens = entry?.outputTokens ?? 0;
      const cachedTokens = entry?.cachedTokens ?? 0;
      const dayTotalTokens = inputTokens + outputTokens;
      const date = formatLocalDate(dayStart, tzOffsetMin);

      if (requests > 0 || dayTotalTokens > 0) {
        activeDays++;
      }
      if (dayTotalTokens > dailyPeakTokens) {
        dailyPeakTokens = dayTotalTokens;
        dailyPeakDate = date;
      }
      totalTokens += dayTotalTokens;
      totalInputTokens += inputTokens;
      totalOutputTokens += outputTokens;
      totalCachedTokens += cachedTokens;
      totalRequests += requests;

      days.push({
        date,
        startMs: dayStart,
        endMs: dayStart + DAY_MS,
        requests,
        inputTokens,
        outputTokens,
        cachedTokens,
        totalTokens: dayTotalTokens,
        costUsd: Number((entry?.costUsd ?? 0).toFixed(6)),
      });
    }

    return {
      spanDays,
      tzOffsetMin,
      startDate: days[0]?.date ?? formatLocalDate(rangeStartMs, tzOffsetMin),
      endDate: days[days.length - 1]?.date ?? formatLocalDate(todayStartMs, tzOffsetMin),
      totalTokens,
      totalInputTokens,
      totalOutputTokens,
      totalCachedTokens,
      totalRequests,
      dailyPeakTokens,
      dailyPeakDate,
      activeDays,
      days,
    };
  }

  /**
   * Materialize the bucket series oldest-first with ZERO-FILLED rows between
   * consecutive occupied buckets, so idle periods stay visible instead of
   * reading as missing data. When `untilTs` (exclusive upper bound) is given,
   * the series ends at the bucket containing `untilTs - 1`; otherwise it runs
   * through the bucket containing "now".
   */
  private fillUsageBuckets(
    byBucket: Map<number, UsageAccumulator>,
    byBucketSeries: Map<number, Map<string, { id: string; name: string; acc: UsageAccumulator }>> | undefined,
    bucketMs: number,
    sinceTs: number | undefined,
    untilTs: number | undefined,
    oldestTs: number | undefined,
    tzOffsetMin: number,
  ): UsageBucketRow[] {
    const endAnchor = untilTs !== undefined ? untilTs - 1 : Date.now();
    const endStart = alignBucketStart(endAnchor, bucketMs, tzOffsetMin);
    // Start anchor: the window edge when windowed (charts must show the full
    // requested span, not start at first traffic), else first traffic.
    const anchorRaw = sinceTs !== undefined && oldestTs !== undefined
      ? Math.min(sinceTs, oldestTs)
      : (sinceTs ?? oldestTs);
    let start = anchorRaw !== undefined
      ? alignBucketStart(anchorRaw, bucketMs, tzOffsetMin)
      : endStart;
    if (start > endStart) start = endStart;

    const maxStart = endStart - (MAX_USAGE_BUCKETS - 1) * bucketMs;
    if (start < maxStart) start = maxStart;

    const out: UsageBucketRow[] = [];
    for (let startMs = start; startMs <= endStart; startMs += bucketMs) {
      const acc = byBucket.get(startMs);
      let breakdown: UsageBucketSegment[] | undefined;
      if (byBucketSeries) {
        const segMap = byBucketSeries.get(startMs);
        breakdown = segMap
          ? [...segMap.values()]
              .map((entry) => ({
                id: entry.id,
                name: entry.name,
                requests: entry.acc.requests,
                inputTokens: entry.acc.inputTokens,
                outputTokens: entry.acc.outputTokens,
                cachedTokens: entry.acc.cachedTokens,
              }))
              .sort(
                (a, b) =>
                  b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
                  b.requests - a.requests ||
                  a.id.localeCompare(b.id),
              )
          : [];
      }
      out.push(
        acc
          ? finalizeUsageBucket(startMs, acc, breakdown)
          : {
              bucketStartMs: startMs,
              requests: 0,
              inputTokens: 0,
              outputTokens: 0,
              cachedTokens: 0,
              latencyMsSum: 0,
              degraded: 0,
              ...(breakdown !== undefined ? { breakdown } : {}),
            },
      );
    }
    return out;
  }

  /**
   * Aggregate raw token usage over the trace history (the durable store when
   * open, else the ring) grouped by the SERVED provider credential (provider
   * × keyHashPrefix) — the quota tracking foundation. Turns without credential
   * attribution (chain-less providers) are skipped: the per-credential view
   * only speaks for rows it can actually name. `sinceTs` narrows the window
   * the same way as getUsageStats.
   */
  public getProviderCredentialUsageStats(options?: { sinceTs?: number }): ProviderCredentialUsageRow[] {
    const sinceTs = typeof options?.sinceTs === 'number' ? options.sinceTs : undefined;
    const byCredential = new Map<string, ProviderCredentialUsageRow>();
    const visitTrace = (t: ExecutionTrace): void => {
      if (sinceTs !== undefined && t.timestamp < sinceTs) return;
      const prefix = t.execution.credentialKeyHashPrefix;
      if (!prefix) return;
      const id = `${t.execution.provider}#${prefix}`;
      let row = byCredential.get(id);
      if (!row) {
        row = {
          provider: t.execution.provider,
          keyHashPrefix: prefix,
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          costUsd: 0,
          unpricedRequests: 0,
        };
        byCredential.set(id, row);
      }
      row.requests++;
      row.inputTokens += t.finops.inputTokens;
      row.outputTokens += t.finops.outputTokens;
      row.cachedTokens += t.finops.cachedTokens;
      // Skip-and-count, same as the other two planes: an unpriced turn is
      // excluded from the sum (a floor, not a confident total) and counted.
      if (t.finops.costUsd !== undefined) row.costUsd = Number((row.costUsd + t.finops.costUsd).toFixed(6));
      else row.unpricedRequests++;
      if (t.finops.openCodeBalanceCostUsd !== undefined) {
        row.openCodeBalanceCostUsd = (row.openCodeBalanceCostUsd ?? 0) + t.finops.openCodeBalanceCostUsd;
      }
    };
    // Whole-history attribution: the durable trace history once the store is
    // open (a restart must not drop per-credential totals), else the ring.
    this.scanHistory(sinceTs !== undefined ? { sinceTs } : {}, visitTrace);
    return [...byCredential.values()].sort(
      (a, b) => a.provider.localeCompare(b.provider) || a.keyHashPrefix.localeCompare(b.keyHashPrefix)
    );
  }

  /**
   * Per-session aggregates for the console's session table, computed in one
   * pass over the session's chronological traces: request count, model
   * switches (adjacent modelUsed changes), cumulative token consumption
   * (input / output / cached), cumulative recorded cost, the summed
   * end-to-end latency, and the industry-standard serving pair accumulated
   * ONLY over streamed traces:
   *
   *   - `ttftP50Ms` / `ttftP95Ms` / `ttftSamples` — time to first token,
   *     reported as PERCENTILES. A mean is the wrong statistic for a latency
   *     distribution: one 30 s cold start would dominate a 20-turn session.
   *     This is what every published latency table reports (Artificial
   *     Analysis: median + P95; OpenRouter: P50).
   *   - `genOutputTokens` / `genMsSum` — output speed (tokens ÷ decode
   *     window). Kept as a numerator/denominator pair so the caller divides
   *     once and can never disagree with the precomputed value.
   *   - `stallRatio` — the share of the summed decode windows spent in felt
   *     pauses (gaps ≥1 s between visible-output chunks). TTFT says when the
   *     answer starts, the decode rate says how fast it flows on average, and
   *     neither can express a stream that runs at a healthy average while
   *     sitting frozen for seconds. A SHARE, not a maximum: repeated stutters
   *     and one long freeze land on the same scale, and answer length does not
   *     skew the figure.
   *
   * A session mixing streamed and buffered turns still yields pure
   * streamed-only figures, never a blended one.
   */
  public getSessionAggregates(sessionId: string): {
    traceCount: number;
    switchCount: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    /** Cost of the turns that COULD be priced; see {@link unpricedTurns}. */
    costUsd: number;
    /**
     * Turns whose model carried no price, hence excluded from `costUsd`.
     * Non-zero means the total is a floor, not the session's real spend.
     */
    unpricedTurns: number;
    /**
     * Per-model split of `requests` / `costUsd`, priced cost descending.
     * Present ONLY when the session served more than one model — a
     * single-model session omits it so the polled sessions list stays lean.
     */
    byModel?: SessionModelCostRow[];
    totalLatencyMs: number;
    genOutputTokens: number;
    genMsSum: number;
    /** Streamed turns that reported a ttftMs — the percentile sample size. */
    ttftSamples: number;
    /**
     * Share (0..1) of the summed decode windows spent in felt pauses — gaps
     * ≥1 s between visible-output chunks, summed per turn. Undefined when no
     * streamed turn produced two output chunks to measure a gap between.
     */
    stallRatio?: number;
    /** Median time to first token over those turns (undefined = never streamed). */
    ttftP50Ms?: number;
    /** 95th-percentile time to first token over the same turns. */
    ttftP95Ms?: number;
    /**
     * Latest turn's thinking-effort snapshot (with ADR-0012 provenance),
     * lifted from the chronologically last trace. Display-only: effort
     * floats per turn and is NEVER a session-level lock — the console shows
     * it as a tooltip sample, worded as "last turn". All four absent when
     * the session has no traces or the last trace predates the fields.
     */
    lastRequestedEffort?: ReasoningEffort;
    lastActualEffort?: ReasoningEffort;
    lastEffortSource?: EffortSource;
    lastReasoningDegraded?: boolean;
    /**
     * Sum of the per-request fixed-prefix bytes over the traces that reported
     * them, and how many traces that was. Kept as a SUM + COUNT pair rather than
     * a rate so the console divides over the SAME subset: a legacy trace without
     * the fields must not dilute a measured prefix, and `0` / `0` means
     * UNMEASURED (no trace ever reported), which is not the same statement as a
     * genuine zero-byte prefix.
     */
    fixedPrefixBytes: number;
    fixedPrefixTurns: number;
    fixedPrefixInputTokens: number;
    /**
     * Dropped cache controls: a client sent cache breakpoints or a request-level
     * cache key the served wire cannot use, so the gate DROPPED them (ADR-0053 —
     * dropped, never refused). Sum + count of the traces that reported one,
     * because the count is what makes the row honest: `0` / `0` means no control
     * was dropped, and the console renders nothing rather than "0 dropped" on a
     * session that never carried one.
     */
    droppedCacheMarkers: number;
    droppedCacheTurns: number;
    /**
     * Degraded tool-result media: non-text `tool_result` parts the served wire
     * replaced with a `[<kind> omitted]` placeholder (ADR-0054 §4 amendment).
     * Sum + count of the traces that degraded at least one, mirroring the
     * dropped-marker pair: `0` / `0` means no degradation happened, and the
     * console renders nothing rather than "0 omitted" on a session whose tool
     * results were plain text.
     */
    degradedToolResultParts: number;
    degradedToolResultTurns: number;
    /** Media parts degraded to honest placeholders when no capable model existed (ADR-0064). */
    degradedMediaParts: number;
    degradedMediaTurns: number;
    /**
     * Portable-Chat tool definitions the served wire dropped (builtin/custom,
     * ADR-0033 amendment). Sum/count pair like the degradations above, plus
     * the unique dropped tools with their occurrence counts so the console can
     * name what was lost instead of showing a bare number.
     */
    droppedToolDefs: number;
    droppedToolTurns: number;
    droppedTools: SessionDroppedTool[];
    /**
     * Signed reasoning / tool-call items the chat surface stripped on the
     * OUTPUT direction (ADR-0033 amendment): a chat client cannot replay
     * opaque signatures, so the surface removes them while keeping the answer
     * and tool arguments. Sum + count of the traces that stripped at least
     * one; `0` / `0` means nothing was stripped and the console renders
     * nothing.
     */
    strippedSignatures: number;
    strippedSignatureTurns: number;
    /**
     * Reasoning history items whose `summary[]` the served wire folded into the
     * item text (ADR-0033 amendment, portable projection). Sum + count of the
     * traces that folded at least one; `0` / `0` means nothing was folded.
     */
    foldedReasoningSummaries: number;
    foldedReasoningSummaryTurns: number;
    /** Protocol-native chain snapshot activity for this session (ADR-0062). */
    nativeChain: SessionNativeChainSummary;
    /** Gateway compression stage summary; legacy traces contribute nothing. */
    compression: SessionCompressionSummary;
  } {
    const traces = this.getTracesBySession(sessionId);
    let switchCount = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let costUsd = 0;
    let unpricedTurns = 0;
    let totalLatencyMs = 0;
    let genOutputTokens = 0;
    let genMsSum = 0;
    let stalledMsSum = 0;
    let stallWindowMs = 0;
    let fixedPrefixBytes = 0;
    let fixedPrefixTurns = 0;
    let fixedPrefixInputTokens = 0;
    let droppedCacheMarkers = 0;
    let droppedCacheTurns = 0;
    let degradedToolResultParts = 0;
    let degradedToolResultTurns = 0;
    let degradedMediaParts = 0;
    let degradedMediaTurns = 0;
    let droppedToolDefs = 0;
    let droppedToolTurns = 0;
    let strippedSignatures = 0;
    let strippedSignatureTurns = 0;
    let foldedReasoningSummaries = 0;
    let foldedReasoningSummaryTurns = 0;
    const droppedToolCounts = new Map<string, SessionDroppedTool>();
    const nativeChain: SessionNativeChainSummary = {
      requests: 0,
      initialized: 0,
      attached: 0,
      rebased: 0,
      failed: 0,
      disabled: 0,
      restoredItems: 0,
      droppedNativeItems: 0,
      committed: 0,
      cleanupScopes: 0,
      reasons: [],
    };
    const nativeChainReasonCounts = new Map<string, number>();
    const compression: SessionCompressionSummary = {
      turns: 0,
      rtkTurns: 0,
      rtkSavedBytes: 0,
      headroomTurns: 0,
      headroomSavedTokens: 0,
      headroomReplayedTurns: 0,
      skippedTurns: 0,
      skippedReasons: [],
      cavemanTurns: 0,
    };
    const compressionSkippedReasonCounts = new Map<string, number>();
    const ttftSamples: number[] = [];
    const byModelRows = new Map<string, SessionModelCostRow>();
    let prevModel: string | null = null;
    for (const t of traces) {
      // Helper calls (title, compaction, classification) share the session but
      // are not turns; their model must never fabricate a conversation switch.
      // Legacy traces predate `turnIndex` and stay counted (`!== null`).
      if (t.turnIndex !== null) {
        if (prevModel !== null && t.execution.modelUsed !== prevModel) switchCount++;
        prevModel = t.execution.modelUsed;
      }
      inputTokens += t.finops.inputTokens;
      outputTokens += t.finops.outputTokens;
      cachedTokens += t.finops.cachedTokens;
      if (t.finops.costUsd !== undefined) costUsd += t.finops.costUsd;
      else unpricedTurns++;
      let modelRow = byModelRows.get(t.execution.modelUsed);
      if (!modelRow) {
        modelRow = { model: t.execution.modelUsed, requests: 0, costUsd: 0, unpricedRequests: 0 };
        byModelRows.set(t.execution.modelUsed, modelRow);
      }
      modelRow.requests++;
      // Same skip-and-count semantics as the session total: an unpriced
      // request is excluded from the model's sum and counted, so neither
      // figure silently reads as confident.
      if (t.finops.costUsd !== undefined) modelRow.costUsd += t.finops.costUsd;
      else modelRow.unpricedRequests++;
      totalLatencyMs += t.execution.latencyMs;
      if (typeof t.execution.genMs === 'number') {
        genOutputTokens += t.finops.outputTokens;
        genMsSum += t.execution.genMs;
      }
      if (typeof t.execution.ttftMs === 'number') ttftSamples.push(t.execution.ttftMs);
      if (typeof t.execution.stalledMs === 'number' && typeof t.execution.genMs === 'number' && t.execution.genMs > 0) {
        stalledMsSum += t.execution.stalledMs;
        stallWindowMs += t.execution.genMs;
      }
      const prefixBytes = typeof t.request.systemPromptBytes === 'number' || typeof t.request.toolsSchemaBytes === 'number'
        ? (t.request.systemPromptBytes ?? 0) + (t.request.toolsSchemaBytes ?? 0)
        : null;
      if (prefixBytes !== null) {
        fixedPrefixBytes += prefixBytes;
        fixedPrefixTurns++;
        fixedPrefixInputTokens += t.finops.inputTokens;
      }
      if (typeof t.request.droppedCacheMarkers === 'number' && t.request.droppedCacheMarkers > 0) {
        droppedCacheMarkers += t.request.droppedCacheMarkers;
        droppedCacheTurns++;
      }
      if (typeof t.request.degradedToolResultParts === 'number' && t.request.degradedToolResultParts > 0) {
        degradedToolResultParts += t.request.degradedToolResultParts;
        degradedToolResultTurns++;
      }
      if (typeof t.request.degradedMediaParts === 'number' && t.request.degradedMediaParts > 0) {
        degradedMediaParts += t.request.degradedMediaParts;
        degradedMediaTurns++;
      }
      if (typeof t.execution.strippedSignatures === 'number' && t.execution.strippedSignatures > 0) {
        strippedSignatures += t.execution.strippedSignatures;
        strippedSignatureTurns++;
      }
      if (
        typeof t.request.foldedReasoningSummaries === 'number' &&
        t.request.foldedReasoningSummaries > 0
      ) {
        foldedReasoningSummaries += t.request.foldedReasoningSummaries;
        foldedReasoningSummaryTurns++;
      }
      const nc = t.execution.nativeChain;
      if (nc && typeof nc === 'object') {
        nativeChain.requests++;
        if (nc.outcome === 'initialized') nativeChain.initialized++;
        else if (nc.outcome === 'attached') nativeChain.attached++;
        else if (nc.outcome === 'rebased') nativeChain.rebased++;
        else if (nc.outcome === 'failed') nativeChain.failed++;
        else if (nc.outcome === 'disabled') nativeChain.disabled++;
        if (typeof nc.restoredItems === 'number' && nc.restoredItems > 0) {
          nativeChain.restoredItems += nc.restoredItems;
        }
        if (typeof nc.droppedNativeItems === 'number' && nc.droppedNativeItems > 0) {
          nativeChain.droppedNativeItems += nc.droppedNativeItems;
        }
        if (nc.committed === true) nativeChain.committed++;
        if (typeof nc.cleanupScopes === 'number' && nc.cleanupScopes > 0) {
          nativeChain.cleanupScopes += nc.cleanupScopes;
        }
        if (typeof nc.reason === 'string' && nc.reason) {
          nativeChainReasonCounts.set(nc.reason, (nativeChainReasonCounts.get(nc.reason) ?? 0) + 1);
        }
      }
      const compressionTrace = t.request.compression;
      if (compressionTrace && typeof compressionTrace === 'object') {
        compression.turns++;
        const rtk = compressionTrace.rtk;
        if (rtk && typeof rtk === 'object') {
          compression.rtkTurns++;
          if (typeof rtk.bytesBefore === 'number' && typeof rtk.bytesAfter === 'number') {
            compression.rtkSavedBytes += Math.max(0, rtk.bytesBefore - rtk.bytesAfter);
          }
        }
        const headroom = compressionTrace.headroom;
        if (headroom && typeof headroom === 'object') {
          compression.headroomTurns++;
          if (typeof headroom.tokensSaved === 'number' && headroom.tokensSaved > 0) {
            compression.headroomSavedTokens += headroom.tokensSaved;
          }
          if (headroom.sessionReplayed === true) compression.headroomReplayedTurns++;
        }
        if (typeof compressionTrace.headroomSkippedReason === 'string' && compressionTrace.headroomSkippedReason) {
          compression.skippedTurns++;
          const reason = compressionTrace.headroomSkippedReason;
          compressionSkippedReasonCounts.set(reason, (compressionSkippedReasonCounts.get(reason) ?? 0) + 1);
        }
        if (compressionTrace.caveman && typeof compressionTrace.caveman === 'object') {
          compression.cavemanTurns++;
        }
      }
      const droppedList = Array.isArray(t.request.droppedTools) ? t.request.droppedTools : undefined;
      const droppedCount = droppedList
        ? droppedList.length
        : typeof t.request.droppedToolDefs === 'number'
          ? t.request.droppedToolDefs
          : 0;
      if (droppedCount > 0) {
        droppedToolDefs += droppedCount;
        droppedToolTurns++;
        for (const tool of droppedList ?? []) {
          const key = `${tool.type}\u0000${tool.name}`;
          const existing = droppedToolCounts.get(key);
          if (existing) existing.count++;
          else droppedToolCounts.set(key, { type: tool.type, name: tool.name, count: 1 });
        }
      }
    }
    const last = traces[traces.length - 1];
    const byModel =
      byModelRows.size > 1
        ? [...byModelRows.values()]
            .map((r) => ({ ...r, costUsd: Number(r.costUsd.toFixed(6)) }))
            // Priced cost descending — "who ate the bill" order. Unpriced
            // models carry cost 0 and land last; ties break on the model id
            // by code unit (localeCompare collation varies by ICU build).
            .sort((a, b) => b.costUsd - a.costUsd || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
        : undefined;
    return {
      traceCount: traces.length,
      switchCount,
      inputTokens,
      outputTokens,
      cachedTokens,
      costUsd: Number(costUsd.toFixed(6)),
      unpricedTurns,
      byModel,
      totalLatencyMs,
      genOutputTokens,
      genMsSum,
      ttftSamples: ttftSamples.length,
      ttftP50Ms: percentile(ttftSamples, 0.5),
      ttftP95Ms: percentile(ttftSamples, 0.95),
      stallRatio: stallWindowMs > 0 ? stalledMsSum / stallWindowMs : undefined,
      lastRequestedEffort: last?.execution.requestedEffort,
      lastActualEffort: last?.execution.actualEffort,
      lastEffortSource: last?.execution.effortSource,
      lastReasoningDegraded: last?.execution.reasoningDegraded,
      fixedPrefixBytes,
      fixedPrefixTurns,
      fixedPrefixInputTokens,
      droppedCacheMarkers,
      droppedCacheTurns,
      degradedToolResultParts,
      degradedToolResultTurns,
      degradedMediaParts,
      degradedMediaTurns,
      droppedToolDefs,
      droppedToolTurns,
      strippedSignatures,
      strippedSignatureTurns,
      foldedReasoningSummaries,
      foldedReasoningSummaryTurns,
      nativeChain: {
        ...nativeChain,
        reasons: [...nativeChainReasonCounts.entries()]
          .map(([reason, count]) => ({ reason, count }))
          .sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0)),
      },
      compression: {
        ...compression,
        skippedReasons: [...compressionSkippedReasonCounts.entries()]
          .map(([reason, count]) => ({ reason, count }))
          .sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0)),
      },
      droppedTools: [...droppedToolCounts.values()].sort(
        (a, b) =>
          b.count - a.count ||
          (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
          (a.type < b.type ? -1 : a.type > b.type ? 1 : 0),
      ),
    };
  }

  /**
   * Remove traces for a specific session (memory + durable store), dropping
   * every cached view of it.
   */
  public deleteBySession(sessionId: string): void {
    const recordIds = this.sessionTraceIndex.get(sessionId) || [];
    for (const id of recordIds) {
      this.traces.delete(id);
      const idx = this.traceOrder.indexOf(id);
      if (idx !== -1) this.traceOrder.splice(idx, 1);
    }
    this.sessionTraceIndex.delete(sessionId);
    this.store?.deleteBySession(sessionId);
    this.dropSessionHistory(sessionId);
    if (this.storeSessionIds) this.storeSessionIds = this.storeSessionIds.filter(id => id !== sessionId);
  }

  /** Only a trace that POSITIVELY names another principal blocks a session delete. */
  public hasOtherOwner(sessionId: string, keyId: string): boolean {
    return this.getTracesBySession(sessionId).some(t => Boolean(t.apiKey?.id) && t.apiKey?.id !== keyId)
      || Boolean(this.store?.hasOtherOwner(sessionId, keyId));
  }

  /** Distinct non-empty `apiKey.id` values across memory and durable traces (throws on DB error). */
  public distinctOwners(sessionId: string): Set<string> {
    const owners = new Set<string>();
    for (const t of this.getTracesBySession(sessionId)) {
      if (t.apiKey?.id) owners.add(t.apiKey.id);
    }
    if (this.store) {
      for (const owner of this.store.distinctOwners(sessionId)) owners.add(owner);
    }
    return owners;
  }

  /** Whether this session exists in memory or in the durable trace store. */
  public hasSession(sessionId: string): boolean {
    return (this.sessionTraceIndex.get(sessionId)?.length ?? 0) > 0 || Boolean(this.store?.hasSession(sessionId));
  }

  /**
   * Distinct session ids known to the tracker: the ring's hot sessions plus
   * every session the durable store holds (including sessions whose traces
   * aged out of the ring replay window, so the console roster never shrinks
   * on restart).
   */
  public getSessionIds(): string[] {
    const ids = new Set<string>(this.sessionTraceIndex.keys());
    if (this.store) {
      if (!this.storeSessionIds) this.storeSessionIds = this.store.listSessionIds();
      for (const id of this.storeSessionIds) ids.add(id);
    }
    return [...ids];
  }

  public isPersisted(): boolean {
    return Boolean(this.store);
  }

  /**
   * Aged retention sweep: delete-by-age first, then oldest-first size trim.
   * Rows removed invalidate the cached roster and session histories — they
   * must stop being served the moment their rows are gone.
   */
  private sweep(): void {
    const deleted = this.store?.sweep(this.retentionDays * 86_400_000, this.maxTotalBytes) ?? 0;
    if (deleted > 0) {
      this.storeSessionIds = undefined;
      this.dropSessionHistory();
    }
    this.rollupStore?.sweep(this.rollupRetentionDays * 86_400_000);
  }

  public close(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    this.store?.close();
    this.store = undefined;
    this.rollupStore?.close();
    this.rollupStore = undefined;
  }

  /**
   * Clear all traces in memory (the ring and every cached session history).
   */
  public clear(): void {
    this.traces.clear();
    this.sessionTraceIndex.clear();
    this.traceOrder = [];
    this.dropSessionHistory();
  }

  /**
   * Clear every trace — in memory AND the durable store (console
   * "clear sessions"). Returns what was removed so the UI can confirm.
   */
  public clearAll(): { sessions: number; traces: number } {
    const stats = { sessions: this.sessionTraceIndex.size, traces: this.traces.size };
    this.clear();
    this.store?.clearAll();
    this.storeSessionIds = undefined;
    return stats;
  }
}
