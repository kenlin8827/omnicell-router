import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CanonicalRequest, InputItem, MessageItem, OutputItem } from '../ir/types.js';
import { RoutingDecision, SessionLookupType, TierLevel, TierModelConfig, TIER_RANK } from '../types/router.js';
import { SessionConfig } from '../config/types.js';
import { renameWithRetry } from '../utils/atomic-write.js';
import { classifyTurnBoundary, type TurnAssignment } from '../capture/turn-boundary.js';

/**
 * RESERVED session-id namespace for the gateway's OWN loopback calls
 * (console description/README translation, translation-chain probe). The
 * gateway pins a fixed per-purpose id (`ocr-internal:translation`, …) via
 * `router_options.session_id` so internal calls share one session instead of
 * minting a fresh `cold_start` session per call. The marker IS the id, so it
 * survives restarts: persisted traces key on sessionId and the admin
 * sessions endpoint re-derives `internal` from the prefix on BOTH live and
 * reconstructed rows. External clients must not use this prefix — it is a
 * claim of "this row is gateway-internal noise", honored by the admin
 * filter, not an enforced restriction (see ADR-0015).
 */
export const INTERNAL_SESSION_PREFIX = 'ocr-internal:';

/** Gateway-internal loopback session rows are hidden from the console by default. */
export function isInternalSessionId(id: string): boolean {
  return id.startsWith(INTERNAL_SESSION_PREFIX);
}

export interface ConversationSession {
  id: string;
  maxTier: TierLevel;
  pinnedModel: string;
  pinnedProvider: string;
  createdAt: number;
  lastActiveAt: number;
  requestCount: number;
  historyTiers: TierLevel[];
  /** Birth metadata — attached once on the first turn, immutable afterwards. */
  origin?: {
    wire?: string;
    lookupType?: SessionLookupType;
    clientIp?: string;
  };
  /** First ~200 chars of the first user message (UI identification aid). */
  firstUserMessage?: string;
  /**
   * Session↔credential affinity binding (sha256 key-hash
   * prefix, Decision 5 identity; display-safe, never key material). Written
   * once by the first successful routed turn, overwritten only by a FORCED
   * failover (bound pair breaker OPEN / credential SUSPECT / stale prefix). A binding
   * older than the affinity window (circuitBreaker.credentialAffinity.cacheTtlMs,
   * read against lastActiveAt) is treated ABSENT at selection — lazy expiry,
   * no timer, and independent of the session ttlSeconds machinery.
   */
  boundKeyHashPrefix?: string;
  /** Epoch ms of the bind/rebind (observability; expiry reads lastActiveAt). */
  boundAt?: number;
}

export interface SessionResolveResult {
  sessionId: string;
  lookupType: SessionLookupType;
}

/**
 * A client-minted conversation id — Cursor's agent-wire `conversation_id`
 * (carried to the gateway as `router_options.client_ref`) — bound to a gateway
 * session as an ALIAS.
 *
 * Deliberately NOT the session id itself (ADR-0002 §1, "client conversation
 * refs"): the gateway id is what the ratchet, pins, traces and the snapshot key
 * on, while a client id may appear on some wires and not others (Cursor's agent
 * wire carries one, its inference wire and plain chat-completions do not). The
 * alias answers only "which gateway session is this client conversation", and
 * content anchors still outrank it on a conflict.
 */
export interface ClientConversationRef {
  /** Client family, lowercase (`cursor`, `claude`, …). */
  kind: string;
  /** The client's own conversation id, verbatim (bounded, display-safe). */
  id: string;
}

/**
 * Client identity inputs for zero-header resolution. Deliberately NOT the
 * transport IP: on a local gateway every conversation shares `127.0.0.1`/`::1`
 * (the address adds no discrimination, and IPv4/IPv6 flapping actively broke
 * re-anchoring). The API-key identity (`sk-ocr-*` entry id) is the stable
 * per-application anchor; key-less transports (MITM tunnel, master key) pass no
 * `keyId` and their conversation keys simply scope to '' (content-only).
 */
export interface SessionIdentity {
  keyId?: string;
  headers?: Record<string, string | string[] | undefined>;
  /**
   * Resolved client conversation ref. The orchestrator resolves it once
   * (`SessionManager.clientRefOf`) and hands the SAME value to the resolver
   * and the trace; when omitted the resolver derives it from the request body
   * (`router_options.client_ref`) — the in-process plugin channel, never an
   * HTTP header (the Cursor host path has no request at all).
   */
  clientRef?: ClientConversationRef;
}

// Memory/safety bounds — intentionally NOT config-exposed: they tune memory,
// not product behavior.
const TAIL_WINDOW = 8;             // messages per registered tail window
const MAX_CHAIN_PROBES = 32;       // assistant boundaries examined per resolve
const MAX_TAIL_PROBES = 256;       // window probes examined per resolve
const MAX_CHAIN_ENTRIES = 200_000; // global FIFO caps
const MAX_TAIL_ENTRIES = 100_000;
const MAX_CONVKEY_ENTRIES = 50_000;
const MAX_BYPASS_ENTRIES = 10_000; // combo turn counters — aligns with the default session capacity
const MAX_CLIENTREF_ENTRIES = 50_000; // client conversation refs -> session ids
const MAX_TURN_COUNTER_ENTRIES = 10_000; // (sessionId) -> write-time turn high-water
const CANDIDATE_CAP = 3;           // sessions a single conversation key may claim
const ANCHOR_HEX = 20;             // anchor digest length
const CONVERSATION_KEY_HEX = 24;   // conversation-key digest length
const PERSIST_SAVE_DEBOUNCE_MS = 2_000;

/**
 * Session Monotonic Ratchet Manager
 *
 * Core Objectives:
 * 1. Eliminate mid-conversation model downgrades caused by short follow-up questions
 *    ("thanks", "fix this line") to prevent intellectual degradation.
 * 2. Protect upstream Provider KV Prompt Caching from being invalidated due to model thrashing,
 *    maximizing FinOps cost savings (80%-95%).
 * 3. Support zero-header session tracking for standard clients via layered
 *    identity resolution (see resolveSessionId).
 *
 * Zero-header identity resolution (in priority order):
 *   1. Explicit header / router_options.session_id.
 *   2. Embedded client session UUID — Claude Code sends metadata.user_id as
 *      either the legacy string "user_{hash}_account_{uuid}_session_{uuid}"
 *      or the 2.x JSON payload {"device_id":...,"account_uuid":...,
 *      "session_id":"<uuid>"}; the inner UUID is a client-minted conversation
 *      id that survives gateway restarts for free. Both shapes share the cc_
 *      prefix (same conversation-uuid namespace). NOTE THE DISTINCTION: this is
 *      the ONLY user-field shape promoted to an id, and only because the value
 *      it extracts IS a per-conversation UUID — NOT a user identity. A user
 *      identifier (OpenAI end-user semantics) must never name a session; it is
 *      user-scoped while a session is conversation-scoped.
 *   3. REMOVED — bare request.user is user-scoped, not conversation-scoped.
 *      A constant value (Junie sends `user: "primary"`, its agent role) merged
 *      every conversation and every turn into one session. The value is never
 *      adopted as an id now; all other layers are content- or header-derived.
 *      `request_user` remains readable in historical traces only.
 *   4. Chain anchors — exact hash of the current history's head prefixes that
 *      end at an assistant message (turn 2+ fast path; also matches branched /
 *      regenerated histories sharing the head). Serialized in CANONICAL form
 *      (see serializeMessage): clients rewrite assistant bytes on resend
 *      (drop `type`, re-compact tool-call argument JSON), so raw-object hashing
 *      missed every tool-call boundary — a whole agent tool loop re-minted a
 *      fresh session every turn.
 *   5. Tail anchors — hashes of trailing windows (length 3..TAIL_WINDOW, always
 *      ending at an assistant message) of completed chains (clients that
 *      truncate old turns to fit their context window resend a registered
 *      suffix; the 3-message minimum keeps generic short exchanges from
 *      cross-matching unrelated conversations — see probeTailAnchors).
 *   6. Conversation key (turn 2+ only) — sha256(apiKey identity + FULL first
 *      user message). Reaches ONLY after the byte-exact anchors miss (a
 *      regenerated assistant rewrite), and rejoins its session ONLY
 *      when the key has exactly one candidate (unambiguous): content-derived
 *      identity outranks the client's claim, so an alias can never redirect a
 *      conversation whose opening the key still recognises. Two live sessions
 *      sharing a byte-identical first message make the key ambiguous → the
 *      client ref (step 7) disambiguates, else it splits (cold start) rather
 *      than false-merge. False split self-heals (the branches get their own
 *      anchors); false merge never does — so the split stays safe. This is
 *      keyed on the API-key identity (not the transport IP, which flaps between
 *      `127.0.0.1`/`::1` and adds nothing on a local gateway) and keeps a
 *      bounded newest-first candidate list instead of poisoning an ambiguous
 *      key. The earlier first-message-root-map design short-circuited turn-1
 *      shapes straight to mint and tombstoned the key on the first
 *      same-opening resend; combined with tool-call byte drift (below) every
 *      later turn fell through to the poisoned key and minted a fresh id —
 *      cascading one conversation into dozens of session ids. The full
 *      history is in ADR-0002.
 *   7. Client conversation ref — `router_options.client_ref`, the in-process
 *      plugin channel (Cursor's agent-wire `conversation_id`; that path has no
 *      HTTP request, so a header is not an option) bound to a gateway session
 *      as an ALIAS, keyed by (kind, API-key identity, id) so two tenants'
 *      identical strings never merge. Consulted only after the byte-exact
 *      anchors AND the conversation key missed (content still outranks the
 *      client's claim) or left the opening ambiguous — the alias is what
 *      survives assistant rewrites, truncated openings and client-side
 *      compaction, where both anchors and the key can miss. The mapping is
 *      one-way: the gateway id stays the identity, the client id is a foreign
 *      key the console shows beside it. A vendor `x-<app>-…-id` header is NOT
 *      an alias input — it already names the minted id (step 8), so header
 *      clients have no second namespace to map.
 *   8. Cold start — mint `sess_<16 random hex>` (64 bits: 21 chars, one console
 *      line; see mintColdStart) and claim the conversation key.
 *      A turn-1-shaped request that already carries a bound client ref
 *      re-attaches to it (a retry of the opening turn is the same conversation
 *      by the client's own claim); with no claim it ALWAYS mints a distinct id,
 *      preserving the no-false-merge guarantee. A vendor header is kept as the
 *      minted id's NAME (lookupType header_fallback) — the historical
 *      behaviour, and the same value the alias is bound under — never as a
 *      redirection of a session the anchors already hold. Values claiming the
 *      reserved `ocr-internal:` prefix or exceeding 200 chars are ignored
 *      (fall through to the next header / the random mint). Deterministic birth
 *      ids are rejected: they collide across conversations sharing boilerplate
 *      openings on a local gateway. Headerless splits self-heal from turn 2 when
 *      the branches get their own anchors.
 *
 * Anchors and conversation keys persist to disk when a `persistPath` is wired
 * (per-environment data dir): a gateway restart no longer splits non-
 * cooperating clients. Session objects themselves (ratchet tier, pins,
 * affinity bindings) stay in-memory — after restart the conversation
 * re-joins its id but state rebuilds fresh. Full summarization rewrites match
 * nothing and intentionally start a new session.
 */
export class SessionManager {
  private config: SessionConfig;
  private sessions = new Map<string, ConversationSession>();
  private chainAnchors = new Map<string, string>();  // 'C'-salted head-prefix hash -> sessionId
  private tailAnchors = new Map<string, string>();   // 'T'-salted trailing-window hash -> sessionId
  private convKeys = new Map<string, string[]>();    // conversation key -> candidate session ids, newest first
  private bypassTurns = new Map<string, number>();   // combo/bypass sessionId -> recorded request count (display-only)
  /**
   * Write-time turn high-water per session (ADR-0024 R2.3). This is the
   * ONLY runtime source of `turnIndex`; retained traces are a seed for a
   * missing/corrupt snapshot, never a fallback on the hot path.
   * OBSERVATIONAL: never keys rate-limit budgets, billing or quota.
   */
  private turnCounters = new Map<string, { highWater: number; lastMessageCount?: number }>();
  /** Alias key (kind, API-key identity, client conversation id) -> sessionId. */
  private clientRefs = new Map<string, string>();
  private readonly ttlMs: number;
  private readonly maxSessions: number;
  private readonly persistPath?: string;
  private dirty = false;
  private saveTimer?: ReturnType<typeof setTimeout>;

  constructor(config?: SessionConfig, persistPath?: string) {
    this.config = {
      enabled: config?.enabled ?? true,
      strategy: config?.strategy ?? 'monotonic',
      ttlSeconds: config?.ttlSeconds ?? 3600,
      maxSessions: config?.maxSessions ?? 10000,
    };
    this.ttlMs = (this.config.ttlSeconds || 3600) * 1000;
    this.maxSessions = this.config.maxSessions || 10000;
    this.persistPath = persistPath;
    if (persistPath) this.loadPersisted();
  }

  /**
   * Canonical per-message serialization. MUST stay byte-stable: anchor keys
   * are only ever compared against keys produced by this same function.
   *
   * CANONICAL — not raw-object — fidelity, on purpose. Tool results, ids and
   * names are still fully hashed (a pure tool-call assistant turn must never
   * serialize identically to a different one — lossy hashing gives two
   * distinct conversations identical anchor keys, the false-merge direction),
   * but the encoding of each field is normalized to what survives a client
   * round-trip:
   *   - `content`: null/undefined/'' collapse to ''; text parts join; other
   *     parts hash verbatim as JSON.
   *   - `tool_calls`: only (id, function.name, function.arguments) enter the
   *     key, and `arguments` is JSON-parsed then re-stringified compact —
   *     real harnesses strip `"type":"function"` and re-compact pretty JSON
   *     arguments on resend, so raw JSON.stringify of the whole object would
   *     miss every tool-call boundary on the next turn.
   */
  /**
   * PUBLIC on purpose: the snapshot message tree (ADR-0038 §8) derives node
   * identity from THIS canonical form, so two branches that share an ancestry
   * must collapse onto the same node ids it would produce. Exposing it keeps ONE
   * canonicalization instead of a second copy that could drift from the anchors.
   */
  public static serializeMessage(item: InputItem | OutputItem): string {
    if (item.type === 'message') {
      const name = 'name' in item ? item.name : undefined;
      // Exclude transport-level `cache` breakpoints: clients like Claude Code
      // slide cache_control forward on every turn.
      return `message:${item.role}:${name ?? ''}:${SessionManager.contentText(item.content)}`;
    }
    if (item.type === 'tool_call') {
      return `tool_call:${item.callId ?? item.id}\u0000${item.name}\u0000${SessionManager.canonicalToolArgs(item.arguments)}\u0000${item.signature ?? ''}`;
    }
    if (item.type === 'tool_result') {
      return `tool_result:${item.callId}:${SessionManager.contentText(item.content)}:${item.isError === true}`;
    }
    if (item.type === 'reasoning') {
      return `reasoning:${item.text ?? ''}:${JSON.stringify(item.summary ?? [])}:${item.signature ?? ''}:${item.encrypted ?? ''}`;
    }
    return `${item.type}:${JSON.stringify(item)}`;
  }

  private static contentText(content: MessageItem['content']): string {
    return content.map((part) => {
      if (part.type === 'text' || part.type === 'refusal') return `${part.type}:${part.text}`;
      // Strip transport-level cache breakpoints from non-text parts (image, file, audio)
      // so sliding cache_control across turns does not break multimodal session anchors.
      const { cache: _cache, ...rest } = part as typeof part & { cache?: unknown };
      return `${part.type}:${JSON.stringify(rest)}`;
    }).join(' ');
  }

  private static canonicalToolArgs(value: unknown): string {
    if (typeof value === 'string') {
      try { return JSON.stringify(JSON.parse(value)); } catch { return value.trim(); }
    }
    return value && typeof value === 'object' ? JSON.stringify(value) : '';
  }

  /** One canonical string per item: no content-tree clone on the request path. */
  public static serializeInput(input: readonly InputItem[]): string[] {
    // Exclude reasoning items: most clients omit prior reasoning on resend.
    return input
      .filter((item) => item.type !== 'reasoning')
      .map((item) => SessionManager.serializeMessage(item));
  }

  private static hashSerializedWindow(input: readonly string[], salt: string): string {
    const hash = crypto.createHash('sha256');
    hash.update(salt);
    for (const item of input) {
      hash.update(item);
      hash.update('\n---\n');
    }
    return hash.digest('hex').slice(0, ANCHOR_HEX);
  }

  public static hashWindow(input: readonly InputItem[], salt: string): string {
    return SessionManager.hashSerializedWindow(SessionManager.serializeInput(input), salt);
  }

  public static conversationKey(input: InputItem[], keyId?: string): string | null {
    const firstUser = input.find((item): item is MessageItem => item.type === 'message' && item.role === 'user');
    if (!firstUser) return null;
    const text = SessionManager.contentText(firstUser.content).trim();
    if (!text) return null;
    return crypto.createHash('sha256').update(`K\u0000${keyId ?? ''}\u0000${text}`)
      .digest('hex').slice(0, CONVERSATION_KEY_HEX);
  }

  private static assistantIndices(input: InputItem[]): number[] {
    const indices: number[] = [];
    for (let index = 0; index < input.length; index++) {
      const item = input[index]!;
      if ((item.type === 'message' && item.role === 'assistant') || item.type === 'tool_call' || item.type === 'reasoning') {
        indices.push(index);
      }
    }
    return indices;
  }

  /**
   * Extract a client-embedded conversation id from a user identifier string.
   * Recognizes both Claude Code identity payload shapes (metadata.user_id):
   *   1. Legacy convention — `user_{hex hash}_account_{uuid}_session_{uuid}`
   *      (the same extraction peer gateways perform for observability tooling).
   *   2. Claude Code 2.x JSON payload — `{"device_id":"<hex>","account_uuid":
   *      "<uuid or empty>","session_id":"<uuid>"}` (observed on
   *      claude-cli/2.1.211). The inner session_id lives in the SAME
   *      conversation-uuid namespace, so both shapes map onto the shared
   *      `cc_` prefix and one conversation keeps a single session id across
   *      client builds. Recognition mirrors the console's formatSessionId:
   *      any JSON object carrying a non-empty string session_id — an
   *      ordinary user-level id cannot accidentally look like that.
   * The whole shape must match: a loose "_session_" suffix match would
   * promote ordinary user-level ids that merely contain that marker to
   * session level, falsely merging every conversation of that user. False
   * exclusion is the safe direction — such ids fall through to a cold-start
   * mint, and the chain anchors re-acquire the conversation from turn 2
   * (self-healing false split). Bare user values are never an id at all now.
   */
  private static extractEmbeddedSessionId(user?: unknown): string | null {
    if (!user || typeof user !== 'string') return null;
    const trimmed = user.trim();
    const m = /^user_[0-9a-f]{8,64}_account_[0-9a-f-]{8,64}_session_([0-9a-f-]{8,64})$/i.exec(trimmed);
    if (m) return `cc_${m[1]}`;
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as { session_id?: unknown };
        if (parsed && typeof parsed === 'object' && typeof parsed.session_id === 'string' && parsed.session_id) {
          return `cc_${parsed.session_id}`;
        }
      } catch {
        /* not a JSON session payload — no embedded id */
      }
    }
    return null;
  }

  /** Generic vendor session header: `x-<app>-(session|conversation)-id`, any app segment. */
  private static readonly VENDOR_SESSION_HEADER_RE = /^x-[a-z0-9][a-z0-9-]*-(session|conversation)-id$/;

  /**
   * Length cap for a client-supplied vendor session id. The value persists
   * into the session snapshot and console rows verbatim; HTTP headers can
   * carry far more than any sane id. Generous (matches the title cap), so
   * real ids — `sess_*`, UUIDs, `conv_*`, thread slugs — never clip.
   */
  private static readonly VENDOR_SESSION_ID_MAX = 200;

  /**
   * Vendor-header probe (`header_fallback` naming only — NOT the client-ref
   * alias: a header-carrying client's session id IS the header value, so there
   * is no second namespace to map, while the body channel below covers wires
   * that have no HTTP headers at all). Returns the alphabetically first
   * matching header's value (array header → first entry), or null. The bare
   * explicit forms (`x-session-id`, `x-conversation-id`, `x-session-affinity`,
   * `session_id`, `session-id`, `conversation-id`) never match (the app
   * segment must be non-empty) — they are step 1's explicit_header territory.
   * Two namespace guards bind each value: a value
   * claiming the reserved `ocr-internal:` prefix (a gateway-internal row
   * marker — a client must not be able to hide its row from the console) or
   * exceeding `VENDOR_SESSION_ID_MAX` is skipped, falling through to the next
   * matching header, else to the random mint. Deterministic pick on the
   * lowercased name, so the same header set always resolves to the same claim
   * regardless of arrival order.
   */
  private static vendorSessionHeader(
    headers?: Record<string, string | string[] | undefined>
  ): string | null {
    if (!headers) return null;
    const hits = Object.entries(headers)
      .map(([name, value]) => ({ lower: name.toLowerCase(), value }))
      .sort((a, b) => (a.lower < b.lower ? -1 : a.lower > b.lower ? 1 : 0));
    for (const hit of hits) {
      if (!SessionManager.VENDOR_SESSION_HEADER_RE.test(hit.lower)) continue;
      const id = (Array.isArray(hit.value) ? hit.value[0] : hit.value)?.trim();
      if (id && !id.startsWith(INTERNAL_SESSION_PREFIX) && id.length <= SessionManager.VENDOR_SESSION_ID_MAX) {
        return id;
      }
    }
    return null;
  }

  /**
   * Validate a client conversation ref from the request body
   * (`router_options.client_ref`) — the in-process plugin channel, where no
   * HTTP header exists. Returns null on any shape the gateway refuses to
   * persist verbatim (non-string id, reserved prefix, over-long, empty).
   */
  public static normalizeClientRef(raw: unknown): ClientConversationRef | null {
    if (!raw || typeof raw !== 'object') return null;
    const rec = raw as { kind?: unknown; id?: unknown };
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id || id.length > SessionManager.VENDOR_SESSION_ID_MAX || id.startsWith(INTERNAL_SESSION_PREFIX)) {
      return null;
    }
    const kindRaw = typeof rec.kind === 'string' ? rec.kind.trim().toLowerCase() : '';
    const kind = /^[a-z0-9][a-z0-9_-]{0,23}$/.test(kindRaw) ? kindRaw : 'client';
    return { kind, id };
  }

  /**
   * The ONE derivation of "which client conversation is this request":
   * `router_options.client_ref` — the in-process plugin channel (the Cursor
   * host path has no HTTP request at all). The orchestrator resolves it once and
   * hands the same value to the resolver and the trace, so the console's alias
   * and the session it names can never disagree.
   */
  /**
   * Header names that carry a client conversation id, in precedence order.
   * Every entry is conversation-scoped on the clients that emit it, and none
   * is reachable by the vendor probe: `x-session-id` (explicit contract,
   * console, billion-context proxy — proven 1:1 in the capture archive),
   * `x-conversation-id` (same explicit namespace, backward compatibility),
   * `x-session-affinity` (pi chat on a non-OpenRouter endpoint and the
   * Anthropic path — an affinity key only works per-conversation; the probe
   * regex needs a trailing `-id`, so this spelling is never claimed twice),
   * `session_id` (pi's openai-format id on the chat and Responses HTTP paths;
   * underscore, so the hyphen-only probe can never match it), then the legacy
   * `session-id` / `conversation-id`.
   */
  private static readonly EXPLICIT_SESSION_HEADERS = [
    'x-session-id',
    'x-conversation-id',
    'x-session-affinity',
    'session_id',
    'session-id',
    'conversation-id',
  ] as const;

  /** Trimmed first entry of a possibly-array header value, else ''. */
  private static headerValue(raw: string | string[] | undefined): string {
    const id = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    return id ?? '';
  }

  /**
   * Caller-supplied conversation id. Reads the explicit header list and
   * nothing else: no mint, no anchor, no session-manager write. Archive code
   * uses this when it needs a file name and the request is not a conversation.
   *
   * A blank value falls through to the next name — a truthy-but-empty header
   * must never mask a real id later in the list. `session-id` is skipped when
   * it equals the request's `x-client-request-id`: pi's Codex Responses
   * websocket path stamps both with the PER-REQUEST id, so that pair is a
   * correlation id, not a conversation id (a legitimate client never names a
   * conversation after its own per-request id).
   */
  public static explicitSessionId(
    headers?: Record<string, string | string[] | undefined>
  ): string | undefined {
    if (!headers) return undefined;
    const requestId = SessionManager.headerValue(headers['x-client-request-id']);
    for (const name of SessionManager.EXPLICIT_SESSION_HEADERS) {
      const id = SessionManager.headerValue(headers[name]);
      if (!id) continue;
      if (name === 'session-id' && requestId && id === requestId) continue;
      return id;
    }
    return undefined;
  }

  public static clientRefOf(request: CanonicalRequest): ClientConversationRef | null {
    return SessionManager.normalizeClientRef(request.routerOptions?.clientRef);
  }

  /**
   * Seamless Session Resolver — see the class doc for the full priority list.
   * Resolves the client conversation ref once, then binds whatever session won
   * to it (the alias follows reality; it never drives a redirect the content
   * evidence contradicts).
   */
  public resolveSessionId(
    request: CanonicalRequest,
    identity?: SessionIdentity
  ): SessionResolveResult {
    const clientRef = identity?.clientRef ?? SessionManager.clientRefOf(request);
    const resolved = this.resolveIdentity(request, identity, clientRef);
    if (clientRef) this.bindClientRef(clientRef, identity?.keyId, resolved.sessionId);
    return resolved;
  }

  private resolveIdentity(
    request: CanonicalRequest,
    identity: SessionIdentity | undefined,
    clientRef: ClientConversationRef | null
  ): SessionResolveResult {
    // 1. Explicit header. The same reader names an archive file when a
    // surface is not a conversation and must not mint one.
    const explicit = SessionManager.explicitSessionId(identity?.headers);
    if (explicit) return { sessionId: explicit, lookupType: 'explicit_header' };

    if (request.routerOptions?.sessionId) {
      return { sessionId: request.routerOptions.sessionId.trim(), lookupType: 'explicit_header' };
    }

    // 2. Embedded client session UUID (Claude Code metadata.user_id). The ONLY
    // user-field shape that is an id — the extracted value is a conversation
    // UUID, not a user identity. Bare user values are never an id (step 3).
    const embedded = SessionManager.extractEmbeddedSessionId(request.user);
    if (embedded) {
      return { sessionId: embedded, lookupType: 'embedded_user_id' };
    }

    // 3. (REMOVED) Bare request.user is deliberately NOT an identity. It is the
    // OpenAI end-user field — user-scoped, not conversation-scoped — and clients
    // send constants (Junie: `user: "primary"`), which collapsed every
    // conversation into one session. Content anchors / conv key below own turn
    // 2+; an unmatched turn 1 cold-starts. `request_user` survives only as a
    // readable value in traces written before this layer was removed.

    const messages = request.input;
    const priorHistory = messages.slice(0, -1);
    const key = SessionManager.conversationKey(messages, identity?.keyId);
    // Vendor header: names an otherwise-minted cold start (historical
    // behaviour) — never an alias, see vendorSessionHeader.
    const vendorHeader = SessionManager.vendorSessionHeader(identity?.headers);
    const aliasKey = clientRef ? SessionManager.clientRefKey(clientRef, identity?.keyId) : null;
    const alias = aliasKey ? this.clientRefs.get(aliasKey) : undefined;

    // Cold start: nothing to anchor on — either a literal turn 1 (single
    // message) or harness turn 1 ([system, user]: no completed exchange yet).
    // A bound client ref re-attaches (a resend of the opening turn is the same
    // conversation by the client's own claim); with no claim it ALWAYS mints a
    // distinct id (two conversations sharing a byte-identical first message
    // must not false-merge — the split self-heals from turn 2 when the
    // branches get their own anchors).
    if (messages.length < 2 || SessionManager.assistantIndices(priorHistory).length === 0) {
      if (alias) {
        if (key) this.claimConvKey(key, alias);
        return { sessionId: alias, lookupType: 'client_ref' };
      }
      return this.mintColdStart(key, vendorHeader);
    }

    // 4/5. Byte-exact anchor evidence (turn 2+ fast paths). Anchors carry the
    // strongest evidence, so they outrank the client-ref alias on a conflict.
    const anchor = this.probeChainAnchors(priorHistory) ?? this.probeTailAnchors(priorHistory);
    if (anchor) {
      // Keep the conversation-key claim in sync: a client whose history is
      // truncated NEXT turn (first message gone) re-anchors through this fresh
      // key against the same session even if the window probes miss.
      if (key) this.claimConvKey(key, anchor.sessionId);
      return anchor;
    }

    // 6. Conversation key (turn 2+, content evidence already missed). Rejoin
    // ONLY when the key is unambiguous (single candidate): content-derived
    // identity outranks the client's claim. Two live sessions under one key =
    // an ambiguous opening, which the alias below may disambiguate.
    if (key) {
      const candidates = this.convKeys.get(key);
      if (candidates && candidates.length === 1) {
        return { sessionId: candidates[0], lookupType: 'conversation_key' };
      }
    }

    // 7. Client conversation ref — the client's own claim, consulted only
    // after every content signal missed (rewritten assistant bytes, truncated
    // opening, client-side compaction) or left the opening ambiguous.
    if (alias) {
      if (key) this.claimConvKey(key, alias);
      return { sessionId: alias, lookupType: 'client_ref' };
    }

    // 8. Nothing to anchor on: fresh mint + claim.
    return this.mintColdStart(key, vendorHeader);
  }

  private probeChainAnchors(priorHistory: any[]): SessionResolveResult | null {
    const boundaries = SessionManager.assistantIndices(priorHistory);
    let probes = 0;
    for (let b = boundaries.length - 1; b >= 0 && probes < MAX_CHAIN_PROBES; b--, probes++) {
      const hash = SessionManager.hashWindow(priorHistory.slice(0, boundaries[b] + 1), 'C');
      const hit = this.chainAnchors.get(hash);
      if (hit) return { sessionId: hit, lookupType: 'prefix_chain' };
    }
    return null;
  }

  private probeTailAnchors(priorHistory: any[]): SessionResolveResult | null {
    const boundaries = SessionManager.assistantIndices(priorHistory);
    let probes = 0;
    for (let b = boundaries.length - 1; b >= 0 && probes < MAX_TAIL_PROBES; b--) {
      const end = boundaries[b];
      const startMin = Math.max(0, end - TAIL_WINDOW + 1);
      // Windows are length >= 3 and always end at the boundary, so a probe
      // key always carries an assistant message PLUS a distinguishing third
      // message. Length-2 windows ([user, assistant]) are location-free keys
      // whose content can be byte-identical across conversations of the same
      // harness (generic exchanges like "continue" / "ok") — a false-merge
      // vector. The extra message flips that failure into a conversation-key
      // continuation (same-app same-opening merge is the accepted policy).
      for (let s = end - 2; s >= startMin && probes < MAX_TAIL_PROBES; s--, probes++) {
        const hash = SessionManager.hashWindow(priorHistory.slice(s, end + 1), 'T');
        const hit = this.tailAnchors.get(hash);
        if (hit) return { sessionId: hit, lookupType: 'tail_anchor' };
      }
    }
    return null;
  }

  /**
   * Mint a fresh session id — the vendor header's value when present
   * (deterministic per conversation, so a turn-1-shaped resend from the same
   * harness conversation re-attaches instead of splitting; distinct
   * conversations never share the header value, so the no-false-merge
   * guarantee holds) — else random entropy. The conversation key is claimed
   * either way so later turns re-anchor through content alone (retries,
   * regenerated assistant bytes). The claim rides BOTH mint call sites
   * (turn-1 start and the conversation-key ambiguity re-mint): a well-behaved
   * client re-attaches to its own id instead of churning to a random one; a
   * per-turn junk value only renames that mint, and the anchors re-acquire the
   * conversation from the next turn.
   *
   * Entropy: 64 random bits (16 hex) — 21 characters with the `sess_` prefix,
   * i.e. one console line in a mono cell (the previous 96-bit id was 29
   * characters and wrapped mid-string in the session table). 64 bits is plenty
   * for a local gateway: the birthday bound at 100k sessions is ~2.7e-10, and
   * the live-map retry below removes even that against ids this process minted.
   * Ids are opaque and persist as-is, so older 24-hex ids keep working; the
   * shape is only what `crypto.randomBytes` produces for NEW sessions.
   */
  private mintColdStart(key: string | null, vendorHeader?: string | null): SessionResolveResult {
    let sessionId = '';
    if (vendorHeader) {
      sessionId = vendorHeader;
    } else {
      do {
        sessionId = 'sess_' + crypto.randomBytes(8).toString('hex');
      } while (this.sessions.has(sessionId));
    }
    if (key) this.claimConvKey(key, sessionId);
    return { sessionId, lookupType: vendorHeader ? 'header_fallback' : 'cold_start' };
  }

  /**
   * Claim a conversation key for a session: newest-first, bounded to
   * CANDIDATE_CAP entries, deduped. No tombstone semantics — ambiguity keeps
   * a small candidate list instead of poisoning the key, because the
   * byte-exact anchors disambiguate live and a poisoned key cascaded whole
   * tool loops into per-turn mints.
   */
  private claimConvKey(key: string, sessionId: string): void {
    if (!this.config.enabled || this.config.strategy === 'stateless') return;
    const list = this.convKeys.get(key);
    if (list && list[0] === sessionId) return; // already the head claim — no churn
    const next = [sessionId, ...(list ?? []).filter(s => s !== sessionId)].slice(0, CANDIDATE_CAP);
    this.setBounded(this.convKeys, key, next, MAX_CONVKEY_ENTRIES);
    this.markDirty();
  }

  /**
   * Alias key: client family + API-key identity + the client's own id. The
   * key identity is part of the key ON PURPOSE — two applications (or two
   * tenants behind one gateway) that mint the same conversation string must
   * never resolve to one session.
   */
  private static clientRefKey(ref: ClientConversationRef, keyId?: string): string {
    return `${ref.kind}\u0000${keyId ?? ''}\u0000${ref.id}`;
  }

  /**
   * Bind a client conversation ref to the session that just served it. Last
   * write wins, so when content evidence moves a conversation (anchors outrank
   * the claim) the alias follows instead of fighting it — the alias is a
   * by-product of resolution, never an input that redirects one.
   */
  private bindClientRef(ref: ClientConversationRef, keyId: string | undefined, sessionId: string): void {
    if (!this.config.enabled || this.config.strategy === 'stateless') return;
    const aliasKey = SessionManager.clientRefKey(ref, keyId);
    if (this.clientRefs.get(aliasKey) === sessionId) return;
    this.setBounded(this.clientRefs, aliasKey, sessionId, MAX_CLIENTREF_ENTRIES);
    this.markDirty();
  }

  /** FIFO-bounded map set (Map preserves insertion order). */
  private setBounded<V>(map: Map<string, V>, key: string, value: V, cap: number): void {
    if (map.has(key)) map.delete(key); // refresh insertion order
    map.set(key, value);
    while (map.size > cap) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  /**
   * True when a ratchet call actually persists a per-session model pin.
   * `applyRatchet` still resolves a representative model in the stateless /
   * disabled branch, but that representative is thrown away with the dummy
   * session — callers must not let it consume a rotation pick.
   */
  public pinsModels(): boolean {
    return this.config.enabled && this.config.strategy !== 'stateless';
  }

  /**
   * Applies the Monotonic Session Ratchet policy.
   *
   * - Upgrade (T_proposed > T_session): Allowed. Upgrades tier and pins new model instance.
   * - Downgrade (T_proposed <= T_session): Blocked. Enforces historical peak tier and reuses pinned model.
   */
  public applyRatchet(
    sessionId: string,
    proposedDecision: RoutingDecision,
    resolveModelForTier: (tier: TierLevel) => TierModelConfig,
    opts?: { allowIntercept?: boolean }
  ): {
    finalDecision: RoutingDecision;
    session: ConversationSession;
    ratchetApplied: boolean;
  } {
    this.cleanupExpiredSessions();

    if (!this.config.enabled || this.config.strategy === 'stateless') {
      const dummyModel = resolveModelForTier(proposedDecision.targetTier);
      return {
        finalDecision: proposedDecision,
        session: {
          id: sessionId,
          maxTier: proposedDecision.targetTier,
          pinnedModel: dummyModel.id,
          pinnedProvider: dummyModel.provider,
          createdAt: Date.now(),
          lastActiveAt: Date.now(),
          requestCount: 1,
          historyTiers: [proposedDecision.targetTier],
        },
        ratchetApplied: false,
      };
    }

    const now = Date.now();
    let session = this.sessions.get(sessionId);

    // 1. Initialize new session
    if (!session) {
      const initialModel = resolveModelForTier(proposedDecision.targetTier);
      session = {
        id: sessionId,
        maxTier: proposedDecision.targetTier,
        pinnedModel: initialModel.id,
        pinnedProvider: initialModel.provider,
        createdAt: now,
        lastActiveAt: now,
        requestCount: 1,
        historyTiers: [proposedDecision.targetTier],
      };
      this.sessions.set(sessionId, session);

      return {
        finalDecision: proposedDecision,
        session,
        ratchetApplied: false,
      };
    }

    // 2. Existing session handling
    const currentMaxRank = TIER_RANK[session.maxTier] || 2;
    const proposedRank = TIER_RANK[proposedDecision.targetTier] || 2;

    // Explicit-user-choice mode (allowIntercept=false): the turn is recorded
    // and a higher proposed tier still escalates the ceiling, but the session
    // NEVER rewrites the proposed tier (no sticky lock, no downgrade
    // interception) — the client named exactly what to run.
    const intercept = opts?.allowIntercept !== false;

    if (this.config.strategy === 'sticky') {
      session.requestCount++;
      session.lastActiveAt = now;
      session.historyTiers.push(session.maxTier);

      if (!intercept) {
        return { finalDecision: proposedDecision, session, ratchetApplied: false };
      }

      return {
        finalDecision: {
          ...proposedDecision,
          targetTier: session.maxTier,
          reason: `[Session Sticky] Kept this conversation at ${session.maxTier} (model: ${session.pinnedModel})`,
          // Session rewrites overwrite code+params so post-rewrite traces
          // carry the session.* vocabulary, not the pre-rewrite layer code.
          // Pre-existing params (directive attribution etc.) merge through.
          reasonCode: 'session.sticky',
          reasonParams: { ...(proposedDecision.reasonParams ?? {}), tier: session.maxTier, model: session.pinnedModel },
        },
        session,
        ratchetApplied: proposedDecision.targetTier !== session.maxTier,
      };
    }

    // 3. Monotonic Ratchet strategy
    if (proposedRank > currentMaxRank) {
      // 3A. Escalation triggered (e.g. lite -> plus or plus -> pro)
      const oldTier = session.maxTier;
      session.maxTier = proposedDecision.targetTier;
      const upgradedModel = resolveModelForTier(session.maxTier);
      session.pinnedModel = upgradedModel.id;
      session.pinnedProvider = upgradedModel.provider;
      session.requestCount++;
      session.lastActiveAt = now;
      session.historyTiers.push(session.maxTier);

      return {
        finalDecision: {
          ...proposedDecision,
          reason: `[Session Escalated: ${oldTier} -> ${session.maxTier}] ${proposedDecision.reason}`,
          reasonCode: 'session.escalated',
          reasonParams: { ...(proposedDecision.reasonParams ?? {}), from: oldTier, to: session.maxTier },
        },
        session,
        ratchetApplied: true,
      };
    } else {
      // 3B. Downgrade intercepted
      const isDowngradeAttempt = proposedRank < currentMaxRank;
      session.requestCount++;
      session.lastActiveAt = now;
      session.historyTiers.push(session.maxTier);

      if (!intercept) {
        return { finalDecision: proposedDecision, session, ratchetApplied: false };
      }

      const ratchetReason = isDowngradeAttempt
        ? `[Session Monotonic Ratchet] Kept this conversation at its peak ${session.maxTier} (model: ${session.pinnedModel}); this turn asked for ${proposedDecision.targetTier}`
        : `[Session Preserved] Kept this conversation at ${session.maxTier} (model: ${session.pinnedModel})`;

      return {
        finalDecision: {
          ...proposedDecision,
          targetTier: session.maxTier,
          reason: ratchetReason,
          reasonCode: isDowngradeAttempt ? 'session.ratchet' : 'session.preserved',
          reasonParams: isDowngradeAttempt
            ? { ...(proposedDecision.reasonParams ?? {}), from: session.maxTier, to: proposedDecision.targetTier }
            : { ...(proposedDecision.reasonParams ?? {}), tier: session.maxTier },
        },
        session,
        ratchetApplied: isDowngradeAttempt,
      };
    }
  }

  /**
   * Register anchors from the pre-compression serialized request plus the
   * served output items. The caller serializes once; no message/content tree is
   * cloned or re-serialized for the full chain on the completion path.
   */
  public registerCompletedTurn(
    sessionId: string,
    requestItems: readonly string[],
    assistant: readonly OutputItem[],
  ): void {
    if (!this.config.enabled || this.config.strategy === 'stateless') return;

    try {
      const chain = [
        ...requestItems,
        ...assistant
          .filter((item) => item.type !== 'reasoning')
          .map((item) => SessionManager.serializeMessage(item)),
      ];
      const isAssistantBoundary = (item: string | undefined): boolean =>
        item !== undefined && (
          item.startsWith('message:assistant:') ||
          item.startsWith('tool_call:')
        );

      const hasher = crypto.createHash('sha256');
      hasher.update('C');
      for (const item of chain) {
        hasher.update(item);
        hasher.update('\n---\n');
        if (isAssistantBoundary(item)) {
          const digest = hasher.copy().digest('hex').slice(0, ANCHOR_HEX);
          this.setBounded(this.chainAnchors, digest, sessionId, MAX_CHAIN_ENTRIES);
        }
      }

      const tail = chain.slice(-TAIL_WINDOW);
      for (let end = 0; end < tail.length; end++) {
        if (!isAssistantBoundary(tail[end])) continue;
        const startMin = Math.max(0, end - TAIL_WINDOW + 1);
        for (let start = end - 2; start >= startMin; start--) {
          const hash = SessionManager.hashSerializedWindow(tail.slice(start, end + 1), 'T');
          this.setBounded(this.tailAnchors, hash, sessionId, MAX_TAIL_ENTRIES);
        }
      }

      this.markDirty();
      const session = this.sessions.get(sessionId);
      if (session) session.lastActiveAt = Date.now();
    } catch {
      // Session tracking must never break routing.
    }
  }

  /**
   * Attach birth metadata to a session. First write wins — origin is
   * immutable, exactly like the session id it describes. Later calls with
   * different values are ignored (no metadata drift).
   */
  public attachOrigin(
    sessionId: string,
    origin: { wire?: string; lookupType?: SessionLookupType },
    clientIp?: string,
    firstUserMessage?: string
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.origin) return;
    session.origin = { ...origin, ...(clientIp ? { clientIp } : {}) };
    if (firstUserMessage && !session.firstUserMessage) {
      session.firstUserMessage = firstUserMessage.slice(0, 200);
    }
  }

  /**
   * Bind a session to one credential credential.
   * First-write-wins (like attachOrigin): selection NEVER re-balances a live
   * binding; only `rebindCredential` (forced failover) may overwrite it. Expired
   * bindings are overwritten by a forced rebind too (the stale value must not
   * outlive the credential it names).
   * @returns true when this call created the binding.
   */
  public bindCredential(sessionId: string, keyHashPrefix: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.boundKeyHashPrefix) return false;
    session.boundKeyHashPrefix = keyHashPrefix;
    session.boundAt = Date.now();
    return true;
  }

  /**
   * FORCED credential move (bound pair breaker OPEN / credential SUSPECT / stale prefix).
   * Never called for balancing — the caller only rebinds after the new
   * credential actually served (switching is forced failover).
   */
  public rebindCredential(sessionId: string, keyHashPrefix: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.boundKeyHashPrefix = keyHashPrefix;
    session.boundAt = Date.now();
    return true;
  }

  public getSession(sessionId: string): ConversationSession | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * Record a bypass (combo) turn and return its per-session sequence number.
   *
   * Bypass mode never calls applyRatchet — the combo composition IS the
   * decision, so no session entity is minted and no pin/tier state is
   * touched. Turn NUMBERING, though, is pure observability: without a
   * counter every combo turn reads `getSession() → undefined + 1` and the
   * console's request-detail table stamps every row #1. Persisted with the
   * anchors snapshot so numbering survives restarts (the live session
   * entities intentionally rebuild fresh — see loadPersisted).
   */
  /**
   * Allocate the request's write-time turn identity (ADR-0024 R2.1-R2.3).
   * Called ONCE at the inbound admission gate, after the final session
   * binding and before execution. Re-entries, failover hops, internal
   * retries and the Layer-2 decision exchange copy the returned value; they never
   * call this again.
   *
   * `seed` is `max(turnIndex)` over retained traces for this session, used
   * ONLY when the snapshot has no counter for it. The boundary rule is
   * structural (message roles / content parts), never display text.
   */
  public allocateTurnIndex(
    sessionId: string,
    messages: Parameters<typeof classifyTurnBoundary>[0],
    seed = 0
  ): TurnAssignment {
    const state = this.turnCounters.get(sessionId) ?? { highWater: Math.max(0, seed) };
    const verdict = classifyTurnBoundary(messages, state.lastMessageCount);
    if (verdict.isPromptStart) state.highWater += 1;
    // A continuation always belongs to a turn. If a session opens with one
    // (no preceding prompt in the retained window), start its sequence at 1
    // rather than leaking a second meaning for `null`.
    if (verdict.turnDecision !== 'no_prompt' && state.highWater === 0) state.highWater = 1;
    state.lastMessageCount = verdict.messageCount;
    this.setBounded(this.turnCounters, sessionId, state, MAX_TURN_COUNTER_ENTRIES);
    this.markDirty();
    return {
      turnIndex: verdict.turnDecision === 'no_prompt' ? null : state.highWater,
      isPromptStart: verdict.isPromptStart,
      turnDecision: verdict.turnDecision,
      messageCount: verdict.messageCount,
    };
  }

  /** Seed helper: highest `turnIndex` retained for a session (0 when none). */
  public turnHighWaterOf(sessionId: string): number {
    return this.turnCounters.get(sessionId)?.highWater ?? 0;
  }

  public recordBypassTurn(sessionId: string): number {
    const next = (this.bypassTurns.get(sessionId) ?? 0) + 1;
    this.setBounded(this.bypassTurns, sessionId, next, MAX_BYPASS_ENTRIES);
    this.markDirty();
    return next;
  }

  public getAllSessions(): ConversationSession[] {
    return Array.from(this.sessions.values());
  }

  public deleteSession(sessionId: string): boolean {
    const existed = this.sessions.delete(sessionId);
    this.bypassTurns.delete(sessionId);
    this.turnCounters.delete(sessionId);
    // Purge anchor keys pointing at the deleted session. Scans are O(map) but
    // deletes are rare (manual UI delete / eviction at maxSessions capacity).
    for (const map of [this.chainAnchors, this.tailAnchors]) {
      for (const [hash, sessId] of map.entries()) {
        if (sessId === sessionId) map.delete(hash);
      }
    }
    for (const [key, list] of this.convKeys.entries()) {
      const kept = list.filter(s => s !== sessionId);
      if (kept.length === 0) this.convKeys.delete(key);
      else if (kept.length !== list.length) this.convKeys.set(key, kept);
    }
    for (const [aliasKey, boundId] of this.clientRefs.entries()) {
      if (boundId === sessionId) this.clientRefs.delete(aliasKey);
    }
    this.markDirty();
    return existed;
  }

  /**
   * Dynamically re-pins a session onto a replacement model instance when the
   * pinned model is evicted (Session-Pin Eviction: circuit-breaker outage or
   * config removal — see the orchestrator 4B seam).
   */
  public repinModel(sessionId: string, newModel: TierModelConfig): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.pinnedModel = newModel.id;
    session.pinnedProvider = newModel.provider;
    return true;
  }

  /**
   * Bulk sibling of `deleteSession`: EVERY session-keyed map goes, not just
   * the ones that hold routing state. `bypassTurns` / `turnCounters` are
   * keyed by sessionId too — leaving them behind would (a) keep counters for
   * sessions that no longer exist in memory, (b) write those orphans into the
   * `v: 3` snapshot on the next flush so "clear" does not survive as a clean
   * state file, and (c) hand a stale request count / turn high-water to any
   * session that re-mints the same id (a Responses `previous_response_id`
   * chain rebinds its parent's sessionId after a clear).
   */
  public clear(): void {
    this.sessions.clear();
    this.chainAnchors.clear();
    this.tailAnchors.clear();
    this.convKeys.clear();
    this.clientRefs.clear();
    this.bypassTurns.clear();
    this.turnCounters.clear();
    this.markDirty();
  }

  private cleanupExpiredSessions(): void {
    const now = Date.now();
    if (this.sessions.size < this.maxSessions) return;

    // 1. Evict expired sessions
    for (const [id, session] of this.sessions.entries()) {
      if (now - session.lastActiveAt > this.ttlMs) {
        this.deleteSession(id);
      }
    }

    // 2. If still at or exceeding capacity, evict oldest by lastActiveAt (LRU)
    if (this.sessions.size >= this.maxSessions) {
      const sorted = Array.from(this.sessions.values()).sort(
        (a, b) => a.lastActiveAt - b.lastActiveAt
      );
      const overflowCount = this.sessions.size - this.maxSessions + 1;
      const toRemove = sorted.slice(0, Math.max(1, overflowCount));
      for (const s of toRemove) {
        this.deleteSession(s.id);
      }
    }
  }

  /* ------------------------------------------------------------ persist */

  /**
   * Load anchors + conversation keys + client-ref aliases + bypass request
   * counters + turn high-water counters written by a previous run.
   * Fail-open: a broken/missing file starts empty; a capture or persistence
   * problem must never break routing.
   *
   * `v: 1` / `v: 2` snapshots load their maps and simply start with no
   * aliases / no turn counters — both are additive continuity, never a
   * migration gate. `v: 3` adds `turnCounters`; every flush writes v3.
   */
  private loadPersisted(): void {
    if (!this.persistPath) return;
    try {
      const raw = fs.readFileSync(this.persistPath, 'utf8');
      const data = JSON.parse(raw);
      if (data?.v !== 1 && data?.v !== 2 && data?.v !== 3) return;
      if (data.chainAnchors && typeof data.chainAnchors === 'object') {
        for (const [k, v] of Object.entries(data.chainAnchors)) {
          if (typeof k === 'string' && typeof v === 'string') this.setBounded(this.chainAnchors, k, v, MAX_CHAIN_ENTRIES);
        }
      }
      if (data.tailAnchors && typeof data.tailAnchors === 'object') {
        for (const [k, v] of Object.entries(data.tailAnchors)) {
          if (typeof k === 'string' && typeof v === 'string') this.setBounded(this.tailAnchors, k, v, MAX_TAIL_ENTRIES);
        }
      }
      if (data.convKeys && typeof data.convKeys === 'object') {
        for (const [k, v] of Object.entries(data.convKeys)) {
          if (typeof k === 'string' && Array.isArray(v)) {
            const list = v.filter((s: unknown) => typeof s === 'string').slice(0, CANDIDATE_CAP);
            if (list.length) this.setBounded(this.convKeys, k, list, MAX_CONVKEY_ENTRIES);
          }
        }
      }
      if (data.bypassTurns && typeof data.bypassTurns === 'object') {
        for (const [k, v] of Object.entries(data.bypassTurns)) {
          if (typeof k === 'string' && typeof v === 'number' && Number.isInteger(v) && v >= 1) {
            this.setBounded(this.bypassTurns, k, v, MAX_BYPASS_ENTRIES);
          }
        }
      }
      if (data.clientRefs && typeof data.clientRefs === 'object') {
        for (const [k, v] of Object.entries(data.clientRefs)) {
          if (typeof k === 'string' && typeof v === 'string') {
            this.setBounded(this.clientRefs, k, v, MAX_CLIENTREF_ENTRIES);
          }
        }
      }
      if (data.turnCounters && typeof data.turnCounters === 'object') {
        for (const [k, v] of Object.entries(data.turnCounters)) {
          const c = v as { highWater?: unknown; lastMessageCount?: unknown };
          if (typeof k === 'string' && typeof c?.highWater === 'number' &&
            Number.isInteger(c.highWater) && c.highWater >= 0) {
            this.setBounded(this.turnCounters, k, {
              highWater: c.highWater,
              ...(typeof c.lastMessageCount === 'number' ? { lastMessageCount: c.lastMessageCount } : {}),
            }, MAX_TURN_COUNTER_ENTRIES);
          }
        }
      }
    } catch {
      // Missing / corrupt snapshot — start empty.
    }
  }

  private markDirty(): void {
    if (!this.persistPath) return;
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.flushPersist();
    }, PERSIST_SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  /**
   * Write the snapshot synchronously (atomic tmp+rename). Debounced by
   * markDirty; wired to the process shutdown/exit hooks and exposed for
   * deterministic tests. Never throws — disk failure is fail-open by contract.
   *
   * Scale ceiling (documented, not yet a problem at local-gateway volume): the
   * write is a FULL synchronous serialization of the five anchor/key/counter/
   * alias maps, which are FIFO-capped at 510k combined entries; anchor keys are
   * pruned only on `deleteSession`, and TTL eviction runs only at session
   * capacity, so under sustained heavy agent traffic the maps grow toward their
   * caps and each debounced flush costs more (sub-second at the cap). Upgrade
   * path when that is reached: prune anchors for sessions absent past the TTL
   * inside flush, or switch to `fs.promises` async tmp+rename.

   */
  public flushPersist(): void {
    if (!this.persistPath || !this.dirty) return;
    this.dirty = false;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    try {
      const data = {
        v: 3,
        savedAt: Date.now(),
        chainAnchors: Object.fromEntries(this.chainAnchors),
        tailAnchors: Object.fromEntries(this.tailAnchors),
        convKeys: Object.fromEntries(this.convKeys),
        bypassTurns: Object.fromEntries(this.bypassTurns),
        clientRefs: Object.fromEntries(this.clientRefs),
        turnCounters: Object.fromEntries(this.turnCounters),
      };
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const tmp = `${this.persistPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
      renameWithRetry(tmp, this.persistPath);
    } catch {
      // Fail-open: persistence is best-effort continuity, never a hot-path error.
    }
  }
}
