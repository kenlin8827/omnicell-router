import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CanonicalRequest, InputItem, MessageItem, OutputItem } from '../ir/types.js';
import type { CapabilityAtom } from '../router/capability-match.js';
import { RoutingDecision, SessionLookupType, TierLevel, TierModelConfig, TIER_RANK } from '../types/router.js';
import { SessionConfig } from '../config/types.js';
import { renameWithRetry } from '../utils/atomic-write.js';
import { classifyTurnBoundary, NO_INSTRUCTIONS_FAMILY, type TurnAssignment } from '../capture/turn-boundary.js';
import { isCompactionHandover } from '../capture/compaction-handover.js';
import { canonicalToolArgs } from '../ir/tool-identity.js';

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

/** Request-scoped utility ids (`sess_util_<request>`) have no session entity. */
export const UTILITY_SESSION_PREFIX = 'sess_util_';
export function isUtilitySessionId(id: string): boolean {
  return id.startsWith(UTILITY_SESSION_PREFIX);
}

export type SessionAgentRole = 'main' | 'subagent';

export interface ConversationSession {
  id: string;
  /** API-key scope the id was adopted under. Gateway-minted ids also carry the
   *  sending key's scope; undefined only for unauthenticated or pre-scoping
   *  legacy sessions. */
  keyId?: string;
  maxTier: TierLevel;
  pinnedModel: string;
  pinnedProvider: string;
  createdAt: number;
  lastActiveAt: number;
  requestCount: number;
  historyTiers: TierLevel[];
  /** `main` for an ordinary conversation; `subagent` for a
   *  gen_ai.agent.id-scoped child session. */
  agentRole: SessionAgentRole;
  /** Parent conversation id for a subagent session. Undefined for a root. */
  parentSessionId?: string;
  /** Root conversation id: `id` for a main session, the parent's root for a child. */
  rootSessionId: string;
  /** `gen_ai.agent.id` that owns a subagent session. */
  agentId?: string;
  /** The parent session's agent id, when the parent is itself a subagent. */
  parentAgentId?: string;
  /** True until the first routed turn initializes this row. A child may
   *  arrive before its parent; the placeholder keeps the tree link durable. */
  placeholder?: boolean;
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
   * failover (bound model-credential breaker OPEN / credential SUSPECT / stale prefix). A binding
   * older than the affinity window (circuitBreaker.credentialAffinity.cacheTtlMs,
   * read against lastActiveAt) is treated ABSENT at selection — lazy expiry,
   * no timer, and independent of the session ttlSeconds machinery.
   */
  boundKeyHashPrefix?: string;
  /** Epoch ms of the bind/rebind (observability; expiry reads lastActiveAt). */
  boundAt?: number;
  /** Recent canonical content-epoch prefix hashes (FIFO cap RECENT_PREFIX_CAP, in-memory only). */
  recentPrefixes?: string[];
  /** Native-chain scopeId of the deployment that served the last completed turn. */
  lastServedDeployment?: string;
  /**
   * Capabilities latched for the current content epoch (ADR-0064), symmetric
   * with `maxTier`. Prevents health/config evictions or tier upgrades from
   * silently dropping back to an incapable model while images/audio/etc. remain
   * in the conversation; resets on client compaction (`resetRatchet === true`).
   */
  requiredCapabilities?: CapabilityAtom[];
  /** Revision of the last successfully completed capability epoch. */
  capabilityEpochRevision?: number;
}

export interface SessionResolveResult {
  sessionId: string;
  lookupType: SessionLookupType;
  /** Authenticated application for both adopted and gateway-minted ids. */
  keyId?: string;
  parentSessionId?: string;
  rootSessionId?: string;
  agentId?: string;
  parentAgentId?: string;
  agentRole: SessionAgentRole;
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

/**
 * One session's write-time turn bookkeeping: a per-session high-water mark
 * (so `turnIndex` stays monotone within a session id) plus a message-count
 * baseline per conversation STREAM — one client session id carries several
 * interleaved streams, each with its own sequence (ADR-0024 amendment).
 */
export interface TurnCounterState {
  highWater: number;
  /** Message-count baseline per conversation stream (`turnFamilyKey`). */
  cursors: Map<string, number>;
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
/** Message-count cursors retained per session: one per conversation stream. */
const MAX_TURN_FAMILY_CURSORS = 32;
const CANDIDATE_CAP = 3;           // sessions a single conversation key may claim
const RECENT_PREFIX_CAP = 10;      // recent content-epoch prefixes retained per session
const ANCHOR_HEX = 20;             // anchor digest length
const CONVERSATION_KEY_HEX = 24;   // conversation-key digest length
const PERSIST_SAVE_DEBOUNCE_MS = 2_000;
const MAX_SESSION_ALIAS_ENTRIES = 50_000; // divergent id -> reconciled session
const MAX_SESSION_ID_CHARS = 200;
/** The harnesses that name a subagent on the wire, and the header each one
 *  uses. A request carrying one runs in its own child session; `main` is the
 *  absence of all of them. Ordered most-specific first. Grok's
 *  `x-grok-agent-id` is a per-request agent instance, NOT a branch marker: a
 *  Grok subagent is a session of its own (its `x-grok-session-id` differs),
 *  and reading the agent header would turn every Grok turn into a child. */
const AGENT_ID_HEADERS = [
  'x-ocr-agent-id',
  'x-claude-code-agent-id',   // Claude Code Task / background agents
  'x-session-agent-id',
  'x-agent-id',
] as const;

/** Parent declarations that are NOT the request's own conversation id.
 *  `x-codex-parent-thread-id` is the Codex thread a subagent was spawned
 *  from; `x-grok-conv-id` is NOT here: Grok sends it beside the session id
 *  (equal on a turn, different on the post-turn summary), not as a parent;
 *  OpenCode emits both `x-opencode-parent-session-id` and the generic
 *  `x-parent-session-id` for its subagents; dsh names the direct creator.
 *  Affinity headers are handled separately: pi uses one as the ONLY
 *  conversation id, while OpenCode sends its own id beside the affinity. */
const PARENT_SESSION_HEADERS = [
  'x-codex-parent-thread-id',
  'x-opencode-parent-session-id',
  'x-parent-session-id',
  'x-deepseek-harness-subagent-parent-session-id',
] as const;

/** Parent AGENT (not session) declaration: Claude Code names the spawning
 *  agent so a nested branch can be attributed without guessing; Copilot does
 *  the same for its task tree. */
const PARENT_AGENT_HEADERS = ['x-claude-code-parent-agent-id', 'x-parent-agent-id'] as const;


/** Headers that are LINKS (parent/agent/affinity), never a session's own name.
 *  The vendor probe must not mint a session under a parent id. */
const LINK_HEADERS = new Set<string>([
  ...PARENT_SESSION_HEADERS,
  ...PARENT_AGENT_HEADERS,
  ...AGENT_ID_HEADERS,
  'x-session-affinity',
  'x-opencode-session',
]);
/** A parent hint may arrive as a body field too (plugin / in-process
 *  channels), never as a user identifier. */
const MAX_PARENT_ID_CHARS = 200;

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
   *
   * `highWater` stays PER SESSION, so `turnIndex` remains monotonic within a
   * session id. `cursors` is the boundary baseline, and it is per conversation
   * STREAM (see `turnFamilyKey`): one session id carries several interleaved
   * streams, and a single shared baseline let a 2-message monitor call reset
   * the count for a 200-message agent loop (ADR-0024 amendment).
   * OBSERVATIONAL: never keys rate-limit budgets, billing or quota.
   */
  private turnCounters = new Map<string, TurnCounterState>();
  /** Alias key (kind, API-key identity, client conversation id) -> scoped sessionId. */
  private clientRefs = new Map<string, string>();
  /**
   * Divergent client claims already reconciled: scoped loser id -> scoped
   * winner id. Consulted BEFORE any client-supplied id is adopted, so a later
   * request carrying only the loser attaches to the winner instead of
   * cold-starting a split.
   */
  private sessionAliases = new Map<string, string>();
  private ttlMs: number;
  private maxSessions: number;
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
   * Hot-apply updated session settings without discarding live anchors or
   * turn counters.
   */
  public applyConfig(config?: Partial<SessionConfig>): void {
    this.config = {
      enabled: config?.enabled ?? this.config.enabled,
      strategy: config?.strategy ?? this.config.strategy,
      ttlSeconds: config?.ttlSeconds ?? this.config.ttlSeconds,
      maxSessions: config?.maxSessions ?? this.config.maxSessions,
    };
    this.ttlMs = (this.config.ttlSeconds || 3600) * 1000;
    this.maxSessions = this.config.maxSessions || 10000;
    this.cleanupExpiredSessions();
  }

  private isSessionExpired(session: ConversationSession, now = Date.now()): boolean {
    return !session.placeholder && this.ttlMs > 0 && now - session.lastActiveAt > this.ttlMs;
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
      return `tool_call:${item.callId ?? item.id}\u0000${item.name}\u0000${canonicalToolArgs(item.arguments)}\u0000${item.signature ?? ''}\u0000${item.issuer ?? ''}`;
    }
    if (item.type === 'tool_result') {
      return `tool_result:${item.callId}:${SessionManager.contentText(item.content)}:${item.isError === true}`;
    }
    if (item.type === 'reasoning') {
      return `reasoning:${item.text ?? ''}:${JSON.stringify(item.summary ?? [])}:${item.signature ?? ''}:${item.encrypted ?? ''}:${item.issuer ?? ''}`;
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

  /** One canonical string per item: no content-tree clone on the request path. */
  public static serializeInput(input: readonly InputItem[]): string[] {
    // Exclude reasoning items: most clients omit prior reasoning on resend.
    return input
      .filter((item) => item.type !== 'reasoning')
      .map((item) => SessionManager.serializeMessage(item));
  }

  /**
   * Canonical content-epoch representation for prefix-change detection.
   * Deliberately coarser than anchor serialization so benign per-turn drifts
   * (dynamic system/developer prompts, sliding cache breakpoints, omitted
   * reasoning, re-serialized tool args, and in-place tool_result micro-
   * compaction) stay on the same epoch while full compaction / topic resets
   * miss and release the monotonic ratchet.
   */
  private static serializeEpochItem(item: InputItem | OutputItem): string | null {
    if (item.type === 'reasoning') return null;
    if (item.type === 'message') {
      if (item.role === 'system' || item.role === 'developer') return null;
      if (
        item.role === 'assistant' &&
        item.content.every((part) => (part.type === 'text' || part.type === 'refusal') && part.text.length === 0)
      ) {
        return null;
      }
      return SessionManager.serializeMessage(item);
    }
    if (item.type === 'tool_call') {
      return `tool_call:${item.callId ?? item.id}\u0000${item.name}`;
    }
    if (item.type === 'tool_result') {
      return `tool_result:${item.callId}`;
    }
    if (item.type === 'compaction') {
      const blob = item.encrypted_content ?? JSON.stringify(item.payload ?? {});
      const blobHash = crypto.createHash('sha256').update(blob).digest('hex').slice(0, 16);
      return `compaction:${item.id ?? ''}:${blobHash}`;
    }
    return SessionManager.serializeMessage(item);
  }

  /** Sequence of non-empty epoch tokens for a request input or response output. */
  public static serializeEpochInput(items: readonly (InputItem | OutputItem)[]): string[] {
    const out: string[] = [];
    for (const item of items) {
      const serialized = SessionManager.serializeEpochItem(item);
      if (serialized !== null) out.push(serialized);
    }
    return out;
  }

  /** Compute the full content-epoch digest for an epoch item list. */
  public static hashEpochPrefix(epochItems: readonly string[]): string | null {
    if (epochItems.length === 0) return null;
    return SessionManager.hashSerializedWindow(epochItems, 'E');
  }

  /**
   * Compute the canonical completed-turn epoch prefix digest for a request's
   * serialized epoch items.
   *
   * Uses the client's own canonicalized request items (never `response.output`)
   * so cross-protocol / multi-block response-vs-resend differences (e.g.
   * Anthropic multi-text-block outputs merged by `itemsFromMessage` on resend)
   * can never trigger false resets once Turn 1 ages out of the 10-slot FIFO.
   *
   * When the request ends with trailing `user` message(s) preceded by earlier
   * conversation items (assistant/tool/compaction), hashes the finalized prefix
   * ending right before that trailing `user` run — so transient per-turn
   * metadata stripped from the previous turn's user message on the next turn
   * also stays on the same epoch. When the request contains only user messages
   * (Turn 1, Codex `[env_ctx, task]`, fresh compaction summary), hashes the
   * full request so a leading wrapper alone is never recorded as a hit.
   */
  public static epochPrefixDigest(epochItems: readonly string[]): string | null {
    if (epochItems.length === 0) return null;
    let end = epochItems.length;
    while (end > 0 && epochItems[end - 1]!.startsWith('message:user:')) {
      end -= 1;
    }
    const target = end > 0 ? epochItems.slice(0, end) : epochItems;
    return SessionManager.hashEpochPrefix(target);
  }

  /**
   * Stable conversation identity for long-lived caches (headroom session mode).
   * Anchored to the first finalized conversation item so ordinary turns keep
   * the same key while a compaction hand-over or fresh topic root rotates it.
   */
  public static epochIdentityDigest(epochItems: readonly string[]): string | null {
    if (epochItems.length === 0) return null;
    return SessionManager.hashEpochPrefix(epochItems.slice(0, 1));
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
      if (LINK_HEADERS.has(hit.lower)) continue;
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
   * Header names that carry a client's OWN conversation id, in precedence
   * order. Every entry is conversation-scoped on the harness that emits it:
   * `x-opencode-session-id` (OpenCode's own id; it must outrank the generic
   * `x-session-id`, which OpenCode also sends as its stripped AFFINITY value —
   * on a child that is the parent, so the generic header would claim the
   * parent's conversation), `x-session-id` (explicit contract / zcode / pi),
   * `x-conversation-id` (Codebuddy / WorkBuddy and backward compatibility),
   * `x-claude-code-session-id` (Claude Code; subagents SHARE it and add an
   * agent id), `x-grok-session-id` (Grok Build's own conversation; its
   * `x-grok-conv-id` is sent beside it, not as a parent), `x-task-id` (Cline
   * task), `x-deepseek-harness-session-id`, `agent-session-id` (goose),
   * `x-agent-task-id` (Copilot task), `x-mavis-session-id` (mcode),
   * `session_id` + `thread-id` + `conversation_id` (Codex / pi / Zed / OMP
   * OpenAI and Responses wires), then the legacy hyphen spellings. The affinity pair
   * (`x-session-affinity` / `x-opencode-session`) is NOT here: pi uses one as
   * its only id, while OpenCode sends one beside its own id; see `affinityOf`.
   */
  private static readonly EXPLICIT_SESSION_HEADERS = [
    'x-opencode-session-id',
    'x-session-id',
    'x-conversation-id',
    'x-claude-code-session-id',
    'x-grok-session-id',
    'x-task-id',
    'x-deepseek-harness-session-id',
    'agent-session-id',
    'x-agent-task-id',
    'x-mavis-session-id',
    'session_id',
    'session-id',
    'thread-id',
    'conversation_id',
    'conversation-id',
  ] as const;

  /** Affinity headers: pi's only id; OpenCode also sends one, but its own id
   *  wins first. Never read as a parent link (see resolveIdentity). */
  private static readonly AFFINITY_HEADERS = ['x-session-affinity', 'x-opencode-session'] as const;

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
   * conversation after its own per-request id). Affinity is the last resort:
   * pi's chat wire has no other id, while OpenCode's is its own id minus `ses_`.
   */
  public static explicitSessionId(
    headers?: Record<string, string | string[] | undefined>
  ): string | undefined {
    const own = SessionManager.conversationHeader(headers);
    if (own) return own;
    return headers ? SessionManager.affinityOf(headers) : undefined;
  }

  /** The client's OWN conversation id; affinity is a separate last-resort fallback. */
  private static conversationHeader(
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
    const resolved = this.resolveIdentity(request, identity, clientRef, true)
      ?? this.mintColdStart(
        SessionManager.conversationKey(request.input, identity?.keyId),
        SessionManager.vendorSessionHeader(identity?.headers),
        identity?.keyId
      );
    if (clientRef) {
      this.bindClientRef(clientRef, identity?.keyId, resolved);
    }
    return resolved;
  }

  /**
   * Utility requests must never mint or claim a session. This resolves only an
   * EXISTING conversation the helper belongs to — a client claim / affinity id
   * attaches only when its session is live, and the content ladder only
   * through persisted evidence; `null` means the trace gets a request-scoped
   * utility id instead.
   */
  public resolveExistingSessionId(
    request: CanonicalRequest,
    identity?: SessionIdentity
  ): SessionResolveResult | null {
    const clientRef = identity?.clientRef ?? SessionManager.clientRefOf(request);
    return this.resolveIdentity(request, identity, clientRef, false);
  }

  private resolveIdentity(
    request: CanonicalRequest,
    identity: SessionIdentity | undefined,
    clientRef: ClientConversationRef | null,
    allowMint: boolean
  ): SessionResolveResult | null {
    const keyId = identity?.keyId;
    const agentId = SessionManager.agentIdOf(request, identity?.headers);
    const parentAgentId = SessionManager.parentAgentOf(request, identity?.headers);
    /**
     * The parent a child branch declared on the wire. Affinity is NOT a parent
     * hint: OpenCode's affinity strips the `ses_` prefix from its OWN id, and
     * OMP's OpenCode-backend header can carry a shared cache key, so reading it
     * as a parent would turn every main request into a branch. OpenCode names
     * its parent explicitly; pi's affinity is its only id (fallback below).
     */
    const declaredParent = SessionManager.parentSessionOf(request, identity?.headers);
    const parentClientRef = SessionManager.parentClientRefOf(request);
    const resolvedParentRef = !declaredParent && parentClientRef
      ? this.clientRefHit(parentClientRef, keyId)
      : undefined;
    // dsh names the branch CLASS on its own header even when it has no creator
    // id to send; in-process gateway plugins declare the same fact through
    // `router_options.agent_role: 'subagent'`. That is a role fact, not a
    // session name, so it never invents a fake parent placeholder.
    const declaredSubagent = SessionManager.declaredSubagentOf(request, identity?.headers);
    const affinity = SessionManager.affinityOf(identity?.headers);
    const parentSessionId = declaredParent ?? (resolvedParentRef ? SessionManager.externalIdOf(resolvedParentRef) : undefined);
    const vendorHeader = SessionManager.vendorSessionHeader(identity?.headers);
    const branch = (base: SessionResolveResult): SessionResolveResult | null =>
      this.withAgent(base, agentId, allowMint, parentSessionId, parentAgentId, declaredSubagent);

    // Client-supplied ids are claims, not truth. Every claim goes through the
    // same validation and through the divergence alias table BEFORE adoption
    // (H1: a loser header must never cold-start before the alias is read).
    const claims = this.clientClaims(request, identity, keyId);
    if (claims.length > 0) {
      // Utility requests (allowMint=false) adopt a claim only when it names a
      // LIVE conversation: a fresh request id (OMP stamps every helper call
      // with one) would otherwise trace under an id no turn ever served and
      // the console reconstructs a phantom session row from it. Unmatched
      // claims fall through to the content ladder, which can still resolve an
      // existing conversation by its persisted evidence.
      const usable = allowMint
        ? claims
        : claims.filter((claim) => this.sessions.has(SessionManager.scopedSessionKey(claim.keyId, claim.id)));
      if (usable.length > 0) {
        const winner = this.reconcileClaims(usable, keyId);
        return branch(this.resultFromScoped(
          SessionManager.scopedSessionKey(winner.keyId, winner.id),
          winner.lookupType
        ));
      }
    }

    // pi names its ONLY conversation through affinity. A client that also
    // names its own id resolves above, and a child declares its parent
    // explicitly, so affinity is never adopted as a branch's base.
    if (!vendorHeader && affinity) {
      const adopted = SessionManager.validAdoptedId(affinity, false);
      if (adopted) {
        const redirected = this.aliasHit(adopted, keyId);
        const scoped = redirected ?? SessionManager.scopedSessionKey(keyId, adopted);
        // Same existence rule as client claims: a utility request attaches to
        // an affinity id only when that conversation is live.
        if (allowMint || this.sessions.has(scoped)) {
          const base = redirected
            ? this.resultFromScoped(redirected, 'explicit_header')
            : {
              sessionId: adopted,
              lookupType: 'explicit_header' as const,
              ...(keyId ? { keyId } : {}),
              rootSessionId: adopted,
              agentRole: 'main' as const,
            };
          return branch(base);
        }
      }
    }

    // Content ladder: no usable client claim.
    const messages = request.input;
    const priorHistory = messages.slice(0, -1);
    const key = SessionManager.conversationKey(messages, keyId);
    // Vendor header: names an otherwise-minted cold start (historical
    // behaviour) — never an alias, see vendorSessionHeader.
    const alias = clientRef ? this.clientRefHit(clientRef, keyId) : undefined;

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
        return branch(this.resultFromScoped(alias, 'client_ref'));
      }
      if (!allowMint) return null;
      return branch(this.mintColdStart(key, vendorHeader, keyId));
    }

    // 4/5. Byte-exact anchor evidence (turn 2+ fast paths). Anchors carry the
    // strongest evidence, so they outrank the client-ref alias on a conflict.
    const anchor = this.probeChainAnchors(priorHistory, keyId) ?? this.probeTailAnchors(priorHistory, keyId);
    if (anchor) {
      // Keep the conversation-key claim in sync: a client whose history is
      // truncated NEXT turn (first message gone) re-anchors through this fresh
      // key against the same session even if the window probes miss.
      if (key) this.claimConvKey(key, SessionManager.scopedSessionKey(anchor.keyId, anchor.sessionId));
      return branch(anchor);
    }

    // 6. Conversation key (turn 2+, content evidence already missed). Rejoin
    // ONLY when the key is unambiguous (single candidate): content-derived
    // identity outranks the client's claim. Two live sessions under one key =
    // an ambiguous opening, which the alias below may disambiguate.
    if (key) {
      // A candidate naming no principal is a LEGACY row (written before
      // per-key scoping): unattributable, so it still answers this request.
      const candidates = this.convKeys.get(key)?.filter(id => {
        const owner = SessionManager.keyIdOf(id);
        return owner === undefined || owner === keyId;
      });
      if (candidates && candidates.length === 1) {
        return branch(this.resultFromScoped(candidates[0], 'conversation_key'));
      }
    }

    // 7. Client conversation ref — the client's own claim, consulted only
    // after every content signal missed (rewritten assistant bytes, truncated
    // opening, client-side compaction) or left the opening ambiguous.
    if (alias) {
      if (key) this.claimConvKey(key, alias);
      return branch(this.resultFromScoped(alias, 'client_ref'));
    }

    // 8. Nothing to anchor on: fresh mint + claim.
    if (!allowMint) return null;
    return branch(this.mintColdStart(key, vendorHeader, keyId));
  }

  private clientClaims(
    request: CanonicalRequest,
    identity: SessionIdentity | undefined,
    keyId: string | undefined
  ): Array<{ id: string; lookupType: SessionLookupType; keyId?: string }> {
    const candidates: Array<{ id: string; lookupType: SessionLookupType; allowInternal: boolean }> = [];
    const explicit = SessionManager.conversationHeader(identity?.headers);
    if (explicit) candidates.push({ id: explicit, lookupType: 'explicit_header', allowInternal: false });
    const body = request.routerOptions?.sessionId?.trim();
    if (body) candidates.push({ id: body, lookupType: 'explicit_header', allowInternal: true });
    const embedded = SessionManager.extractEmbeddedSessionId(request.user);
    if (embedded) candidates.push({ id: embedded, lookupType: 'embedded_user_id', allowInternal: false });
    // OMP names no conversation header: its only stable per-conversation id is
    // the body prompt cache key (`promptCacheKey ?? sessionId`), which forks
    // inherit and compaction replaces. Lowest priority, so a real header wins.
    const cacheKey = request.cache?.key?.trim();
    if (cacheKey) candidates.push({ id: cacheKey, lookupType: 'explicit_header', allowInternal: false });

    const claims: Array<{ id: string; lookupType: SessionLookupType; keyId?: string }> = [];
    for (const candidate of candidates) {
      const id = SessionManager.validAdoptedId(candidate.id, candidate.allowInternal);
      if (!id) continue;
      const redirected = this.aliasHit(id, keyId);
      claims.push({
        id: redirected ? SessionManager.externalIdOf(redirected) : id,
        lookupType: redirected ? 'explicit_header' : candidate.lookupType,
        keyId: redirected ? SessionManager.keyIdOf(redirected) : keyId,
      });
    }
    return claims;
  }

  /**
   * Divergent header/body ids are ONE conversation. Prefer a claim that already
   * names a live session; otherwise the header (first claim) wins. Every loser
   * is bound to the winner so a later request carrying only the loser cannot
   * split it. No new session is minted here.
   */
  private reconcileClaims(
    claims: Array<{ id: string; lookupType: SessionLookupType; keyId?: string }>,
    keyId: string | undefined
  ): { id: string; lookupType: SessionLookupType; keyId?: string } {
    const unique = new Map<string, { id: string; lookupType: SessionLookupType; keyId?: string }>();
    for (const claim of claims) {
      const scoped = SessionManager.scopedSessionKey(claim.keyId, claim.id);
      if (!unique.has(scoped)) unique.set(scoped, claim);
    }
    const list = [...unique.values()];
    if (list.length === 1) return list[0];

    const existing = list.filter((claim) => this.sessions.has(SessionManager.scopedSessionKey(claim.keyId, claim.id)));
    const winner = existing.length === 1 ? existing[0] : list[0];
    const winnerScoped = SessionManager.scopedSessionKey(winner.keyId, winner.id);
    for (const claim of list) {
      if (claim === winner) continue;
      // Never write a scoped alias pointing at an unscoped legacy winner:
      // `aliasHit` and `loadPersisted` drop scope mismatches.
      const aliasScope = winner.keyId === undefined ? undefined : (claim.keyId ?? keyId);
      this.setBounded(
        this.sessionAliases,
        SessionManager.scopedSessionKey(aliasScope, claim.id),
        winnerScoped,
        MAX_SESSION_ALIAS_ENTRIES
      );
    }
    this.markDirty();
    return winner;
  }

  /**
   * A subagent branch of `base`. The gateway derives a deterministic child id
   * only when the client named the PARENT session plus an agent (Claude Code
   * Task/background agents). A client that names the child thread itself
   * (Codex `session_id`, OpenCode's child id beside
   * `x-opencode-parent-session-id`, dsh's session id beside its creator) keeps
   * that id; the parent link is recorded, so the branch folds under its parent
   * in the console. A dsh child may carry only its class header
   * (`x-deepseek-harness-session-type: subagent`) with no creator id; the
   * session is then marked as a branch with itself as root, which is the truth
   * the wire states.
   *
   * A base that is already a branch is returned untouched: an anchor or claim
   * that found the child session must never re-derive a grandchild from the
   * child's own id.
   */
  private withAgent(
    base: SessionResolveResult,
    agentId: string | undefined,
    allowMint: boolean,
    parentSessionId?: string,
    parentAgentId?: string,
    declaredSubagent = false
  ): SessionResolveResult | null {
    if (base.agentRole === 'subagent' || base.parentSessionId) return base;
    const parentHint = parentSessionId && parentSessionId !== base.sessionId ? parentSessionId : undefined;
    if (!agentId && !parentHint && !declaredSubagent) return base;
    if (!allowMint) {
      const baseExists =
        Boolean(this.findSession(base.sessionId, base.keyId)) ||
        base.lookupType === 'client_ref' ||
        base.lookupType === 'prefix_chain' ||
        base.lookupType === 'tail_anchor' ||
        base.lookupType === 'conversation_key';
      if (parentHint) {
        if (!baseExists) return null;
        const parent = this.findSession(parentHint, base.keyId);
        return {
          ...base,
          parentSessionId: parentHint,
          rootSessionId: parent?.rootSessionId ?? parentHint,
          ...(agentId ? { agentId } : {}),
          ...(parent?.agentId ?? parentAgentId ? { parentAgentId: parent?.agentId ?? parentAgentId } : {}),
          agentRole: 'subagent',
        };
      }
      if (declaredSubagent) {
        return baseExists
          ? { ...base, agentRole: 'subagent', ...(agentId ? { agentId } : {}) }
          : null;
      }
      // A helper may still ATTACH to a branch that already exists: the
      // derivation is deterministic, so a lookup never invents an id.
      if (!agentId) return null;
      const derived = SessionManager.subagentSessionId(base.sessionId, agentId, base.keyId);
      const existing = this.findSession(derived, base.keyId);
      return existing
        ? this.resultFromScoped(SessionManager.scopedSessionKey(existing.keyId, existing.id), 'agent_scope')
        : null;
    }
    if (declaredSubagent && !parentHint) {
      // The client already owns a distinct child session and declared its
      // subagent role, but no known parent session exists in this gateway
      // (e.g. parent relayed upstream). Mark it as a subagent directly — never
      // treat the child's own id as a parent placeholder and derive a second id.
      return {
        ...base,
        rootSessionId: base.rootSessionId ?? base.sessionId,
        ...(agentId ? { agentId } : {}),
        agentRole: 'subagent',
      };
    }

    const parentId = parentHint ?? base.sessionId;
    const parentKeyId = base.keyId;
    const parent = this.findSession(parentId, parentKeyId);
    const rootSessionId = parent?.rootSessionId ?? parentId;
    this.ensurePlaceholder(parentId, parentKeyId, rootSessionId);

    const clientNamedChild = parentHint !== undefined;
    const childId = clientNamedChild
      ? base.sessionId
      : SessionManager.subagentSessionId(parentId, agentId ?? 'subagent', parentKeyId);
    return {
      sessionId: childId,
      lookupType: clientNamedChild ? base.lookupType : 'agent_scope',
      ...(parentKeyId ? { keyId: parentKeyId } : {}),
      parentSessionId: parentId,
      rootSessionId,
      ...(agentId ? { agentId } : {}),
      ...(parent?.agentId ?? parentAgentId ? { parentAgentId: parent?.agentId ?? parentAgentId } : {}),
      agentRole: 'subagent',
    };
  }

  private ensurePlaceholder(sessionId: string, keyId: string | undefined, rootSessionId: string): void {
    const scoped = SessionManager.scopedSessionKey(keyId, sessionId);
    if (this.sessions.has(scoped)) return;
    const now = Date.now();
    this.sessions.set(scoped, {
      id: sessionId,
      ...(keyId ? { keyId } : {}),
      maxTier: 'lite',
      pinnedModel: '',
      pinnedProvider: '',
      createdAt: now,
      lastActiveAt: now,
      requestCount: 0,
      historyTiers: [],
      agentRole: 'main',
      rootSessionId,
      placeholder: true,
    });
    this.markDirty();
  }

  private resultFromScoped(scopedKey: string, lookupType: SessionLookupType): SessionResolveResult {
    const session = this.sessions.get(scopedKey);
    const sessionId = session?.id ?? SessionManager.externalIdOf(scopedKey);
    const keyId = session?.keyId ?? SessionManager.keyIdOf(scopedKey);
    return {
      sessionId,
      lookupType,
      ...(keyId ? { keyId } : {}),
      ...(session?.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
      rootSessionId: session?.rootSessionId ?? sessionId,
      ...(session?.agentId ? { agentId: session.agentId } : {}),
      ...(session?.parentAgentId ? { parentAgentId: session.parentAgentId } : {}),
      agentRole: session?.agentRole ?? 'main',
    };
  }

  private findSession(sessionId: string, keyId?: string): ConversationSession | undefined {
    const scoped = SessionManager.scopedSessionKey(keyId, sessionId);
    const session = this.sessions.get(scoped);
    if (session && this.isSessionExpired(session)) {
      this.sessions.delete(scoped);
      this.markDirty();
      return undefined;
    }
    return session;
  }

  /** Console lookups have no principal. Never pick an arbitrary same-name session. */
  public adminSession(sessionId: string): ConversationSession | undefined {
    const matches = this.getAllSessions().filter(s => s.id === sessionId);
    return matches.length === 1 ? matches[0] : undefined;
  }

  private static scopedSessionKey(keyId: string | undefined, sessionId: string): string {
    return keyId ? `${keyId}\u0000${sessionId}` : sessionId;
  }

  private static externalIdOf(scopedKey: string): string {
    const idx = scopedKey.indexOf('\u0000');
    return idx >= 0 ? scopedKey.slice(idx + 1) : scopedKey;
  }

  private static keyIdOf(scopedKey: string): string | undefined {
    const idx = scopedKey.indexOf('\u0000');
    return idx > 0 ? scopedKey.slice(0, idx) : undefined;
  }

  private static validAdoptedId(id: string, allowInternal: boolean): string | undefined {
    const value = id.trim();
    if (!value || value.length > MAX_SESSION_ID_CHARS) return undefined;
    // A utility id is request-scoped: it names no conversation and must never
    // be adopted back as one (the response header echoes it to the client).
    if (isUtilitySessionId(value)) return undefined;
    if (!allowInternal && isInternalSessionId(value)) return undefined;
    // Reject control characters and NUL (the scope separator). Everything
    // printable is accepted: vendor ids are opaque strings, not slugs.
    if (/[\u0000-\u001f\u007f]/.test(value)) return undefined;
    return value;
  }

  private static agentIdOf(
    request: CanonicalRequest,
    headers?: Record<string, string | string[] | undefined>
  ): string | undefined {
    const body = request.routerOptions?.agentId
      ?? (typeof request.metadata?.agent_id === 'string' ? request.metadata.agent_id : undefined);
    const fromBody = SessionManager.normalizeParentId(body);
    if (fromBody) return fromBody;
    if (!headers) return undefined;
    for (const name of AGENT_ID_HEADERS) {
      const value = SessionManager.normalizeParentId(SessionManager.headerValue(headers[name]));
      if (value) return value;
    }
    return undefined;
  }

  /** Affinity: pi's only id; OpenCode/OMP fallback id (never a parent link). */
  private static affinityOf(
    headers?: Record<string, string | string[] | undefined>
  ): string | undefined {
    if (!headers) return undefined;
    for (const name of SessionManager.AFFINITY_HEADERS) {
      const value = SessionManager.normalizeParentId(SessionManager.headerValue(headers[name]));
      if (value) return value;
    }
    return undefined;
  }

  /**
   * Parent conversation declared on the wire or in the body. Codex names the
   * spawning thread, OpenCode its child's parent, dsh its direct creator. A
   * value equal to the base session is a no-op in `withAgent`.
   */
  private static parentSessionOf(
    request: CanonicalRequest,
    headers?: Record<string, string | string[] | undefined>
  ): string | undefined {
    const body = request.routerOptions?.parentSessionId
      ?? (typeof request.metadata?.parent_session_id === 'string' ? request.metadata.parent_session_id : undefined);
    const fromBody = SessionManager.normalizeParentId(body);
    if (fromBody) return fromBody;
    if (!headers) return undefined;
    for (const name of PARENT_SESSION_HEADERS) {
      const value = SessionManager.normalizeParentId(SessionManager.headerValue(headers[name]));
      if (value) return value;
    }
    // Codex's turn-metadata envelope carries the whole thread tree; the
    // compatibility header mirrors only a bounded subset, so read the JSON
    // when the dedicated parent header is absent.
    const metadata = SessionManager.normalizeParentId(SessionManager.codexParentThread(headers));
    if (metadata) return metadata;
    return undefined;
  }

  /** Client-minted ref of a spawning parent conversation (`router_options.parent_client_ref`). */
  private static parentClientRefOf(request: CanonicalRequest): ClientConversationRef | null {
    return SessionManager.normalizeClientRef(request.routerOptions?.parentClientRef);
  }

  /** Branch class declared without requiring a creator id (dsh header or plugin `router_options.agent_role`). */
  private static declaredSubagentOf(
    request: CanonicalRequest,
    headers?: Record<string, string | string[] | undefined>
  ): boolean {
    if (request.routerOptions?.agentRole === 'subagent') return true;
    if (!headers) return false;
    return SessionManager.headerValue(
      headers['x-deepseek-harness-session-type']
    ).toLowerCase() === 'subagent';
  }

  /** Parent AGENT id (Claude Code nested branches). */
  private static parentAgentOf(
    request: CanonicalRequest,
    headers?: Record<string, string | string[] | undefined>
  ): string | undefined {
    const body = request.routerOptions?.parentAgentId
      ?? (typeof request.metadata?.parent_agent_id === 'string' ? request.metadata.parent_agent_id : undefined);
    const fromBody = SessionManager.normalizeParentId(body);
    if (fromBody) return fromBody;
    if (!headers) return undefined;
    for (const name of PARENT_AGENT_HEADERS) {
      const value = SessionManager.normalizeParentId(SessionManager.headerValue(headers[name]));
      if (value) return value;
    }
    return undefined;
  }

  /** Codex `x-codex-turn-metadata`: the parent/fork source thread. */
  private static codexParentThread(
    headers: Record<string, string | string[] | undefined>
  ): string | undefined {
    const raw = headers['x-codex-turn-metadata'];
    const text = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    if (!text || text.length > 4096) return undefined;
    try {
      const metadata = JSON.parse(text) as Record<string, unknown>;
      if (typeof metadata.parent_thread_id === 'string') return metadata.parent_thread_id;
      if (typeof metadata.forked_from_thread_id === 'string') return metadata.forked_from_thread_id;
    } catch {
      // A malformed envelope is not a session claim.
    }
    return undefined;
  }

  /** Validate an id that is a LINK, never a minted session name. */
  private static normalizeParentId(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const value = raw.trim();
    if (!value || value.length > MAX_PARENT_ID_CHARS) return undefined;
    if (isInternalSessionId(value) || isUtilitySessionId(value)) return undefined;
    if (/[\u0000-\u001f\u007f]/.test(value)) return undefined;
    return value;
  }

  private static subagentSessionId(parentId: string, agentId: string, keyId?: string): string {
    const digest = crypto.createHash('sha256')
      .update(`A\u0000${keyId ?? ''}\u0000${parentId}\u0000${agentId}`)
      .digest('hex')
      .slice(0, 16);
    return `sess_${digest}`;
  }

  /**
   * Client-ref binding for this principal, else the LEGACY (principal-less)
   * binding written before per-key scoping. A binding that names a DIFFERENT
   * principal never answers.
   */
  private clientRefHit(ref: ClientConversationRef, keyId?: string): string | undefined {
    const scoped = this.clientRefs.get(SessionManager.clientRefKey(ref, keyId));
    if (scoped) return SessionManager.keyIdOf(scoped) === keyId ? scoped : undefined;
    const legacy = this.clientRefs.get(SessionManager.clientRefKey(ref, undefined));
    return legacy && SessionManager.keyIdOf(legacy) === undefined ? legacy : undefined;
  }

  /** Alias redirect for this principal, else the LEGACY (principal-less) one. */
  private aliasHit(sessionId: string, keyId?: string): string | undefined {
    const scoped = this.sessionAliases.get(SessionManager.scopedSessionKey(keyId, sessionId));
    if (scoped) return SessionManager.keyIdOf(scoped) === keyId ? scoped : undefined;
    const legacy = this.sessionAliases.get(sessionId);
    return legacy && SessionManager.keyIdOf(legacy) === undefined ? legacy : undefined;
  }

  /**
   * Anchor lookup for one content hash. The scoped key is authoritative; the
   * unscoped key is the LEGACY namespace (written before per-key scoping, and
   * still used by a request that carries no principal) and answers only when
   * the session it names carries no principal either — an entry that names a
   * DIFFERENT principal never answers.
   */
  private anchorHit(map: Map<string, string>, hash: string, keyId?: string): string | undefined {
    const scoped = map.get(SessionManager.scopedSessionKey(keyId, hash));
    if (scoped) return SessionManager.keyIdOf(scoped) === keyId ? scoped : undefined;
    const legacy = map.get(hash);
    return legacy && SessionManager.keyIdOf(legacy) === undefined ? legacy : undefined;
  }

  private probeChainAnchors(priorHistory: any[], keyId?: string): SessionResolveResult | null {
    const boundaries = SessionManager.assistantIndices(priorHistory);
    let probes = 0;
    for (let b = boundaries.length - 1; b >= 0 && probes < MAX_CHAIN_PROBES; b--, probes++) {
      const hash = SessionManager.hashWindow(priorHistory.slice(0, boundaries[b] + 1), 'C');
      const hit = this.anchorHit(this.chainAnchors, hash, keyId);
      if (hit) return this.resultFromScoped(hit, 'prefix_chain');
    }
    return null;
  }

  private probeTailAnchors(priorHistory: any[], keyId?: string): SessionResolveResult | null {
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
        const hit = this.anchorHit(this.tailAnchors, hash, keyId);
        if (hit) return this.resultFromScoped(hit, 'tail_anchor');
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
    * the live-map retry below removes even that against ids this process minted
    * — under ANY principal, because the console resolves a session by its
    * external id alone and an id two principals share reads as ambiguous.
    * Ids are opaque and persist as-is, so older 24-hex ids keep working; the
    * shape is only what `crypto.randomBytes` produces for NEW sessions.
    */
  /** A minted id must stay unique across principals (the console resolves by external id alone). */
  private externalIdInUse(sessionId: string): boolean {
    for (const key of this.sessions.keys()) {
      if (SessionManager.externalIdOf(key) === sessionId) return true;
    }
    return false;
  }

  private mintColdStart(
    key: string | null,
    vendorHeader: string | null | undefined,
    keyId?: string
  ): SessionResolveResult {
    let sessionId = '';
    if (vendorHeader) {
      sessionId = vendorHeader;
    } else {
      do {
        sessionId = 'sess_' + crypto.randomBytes(8).toString('hex');
      } while (this.sessions.has(SessionManager.scopedSessionKey(keyId, sessionId)) || this.externalIdInUse(sessionId));
    }
    // Randomness makes the id unique, but the sending application still owns
    // its content anchors, client references and routing state.
    const scope = keyId;
    const scoped = SessionManager.scopedSessionKey(scope, sessionId);
    if (key) this.claimConvKey(key, scoped);
    return {
      sessionId,
      lookupType: vendorHeader ? 'header_fallback' : 'cold_start',
      ...(scope ? { keyId: scope } : {}),
      rootSessionId: sessionId,
      agentRole: 'main',
    };
  }

  /**
   * Claim a conversation key for a session: newest-first, bounded to
   * CANDIDATE_CAP entries, deduped. No tombstone semantics — ambiguity keeps
   * a small candidate list instead of poisoning the key, because the
   * byte-exact anchors disambiguate live and a poisoned key cascaded whole
   * tool loops into per-turn mints.
   */
  private claimConvKey(key: string, scopedSessionId: string): void {
    if (!this.config.enabled || this.config.strategy === 'stateless') return;
    const list = this.convKeys.get(key);
    if (list && list[0] === scopedSessionId) return; // already the head claim — no churn
    const next = [scopedSessionId, ...(list ?? []).filter(s => s !== scopedSessionId)].slice(0, CANDIDATE_CAP);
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
  private bindClientRef(
    ref: ClientConversationRef,
    keyId: string | undefined,
    session: SessionResolveResult
  ): void {
    if (!this.config.enabled || this.config.strategy === 'stateless') return;
    // Key the binding by the target session's own scope so an authenticated
    // turn attaching to an unscoped legacy session never writes a poisoned
    // scoped->unscoped entry that `clientRefHit` and `loadPersisted` discard.
    const scope = session.keyId === undefined ? undefined : keyId;
    const aliasKey = SessionManager.clientRefKey(ref, scope);
    const scoped = SessionManager.scopedSessionKey(session.keyId, session.sessionId);
    if (this.clientRefs.get(aliasKey) === scoped) return;
    this.setBounded(this.clientRefs, aliasKey, scoped, MAX_CLIENTREF_ENTRIES);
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
   * Append an epoch prefix digest using strict FIFO (up to RECENT_PREFIX_CAP).
   * Deliberately does NOT refresh existing entries on hit so opening-turn
   * prefixes age out after 10 completed turns even when a harness preserves
   * an initial wrapper/task message across compaction.
   */
  private recordEpochPrefix(session: ConversationSession, digest: string | null | undefined): void {
    if (!digest) return;
    if (!session.recentPrefixes) session.recentPrefixes = [];
    if (session.recentPrefixes.includes(digest)) return;
    session.recentPrefixes.push(digest);
    while (session.recentPrefixes.length > RECENT_PREFIX_CAP) {
      session.recentPrefixes.shift();
    }
  }

  /**
   * True when an active `monotonic` session sees a request whose content-epoch
   * prefixes miss EVERY digest in `session.recentPrefixes` (indicating a client
   * compaction or fresh conversation topic where prior KV cache is invalid).
   */
  public isContentEpochNew(
    sessionId: string,
    epochItems: readonly string[],
    keyId?: string,
  ): boolean {
    if (!this.config.enabled || this.config.strategy !== 'monotonic') return false;
    if (epochItems.length === 0) return false;
    const scopedKey = SessionManager.scopedSessionKey(keyId, sessionId);
    const session = this.sessions.get(scopedKey);
    if (session && this.isSessionExpired(session)) {
      this.sessions.delete(scopedKey);
      this.markDirty();
      return false;
    }
    if (!session || session.placeholder || !session.recentPrefixes?.length) return false;

    const known = new Set(session.recentPrefixes);
    const hasher = crypto.createHash('sha256');
    hasher.update('E');
    for (const item of epochItems) {
      hasher.update(item);
      hasher.update('\n---\n');
      const digest = hasher.copy().digest('hex').slice(0, ANCHOR_HEX);
      if (known.has(digest)) return false;
    }
    return true;
  }

  /**
   * Applies the Monotonic Session Ratchet policy.
   *
   * - Upgrade (T_proposed > T_session): Allowed. Upgrades tier and pins new model instance.
   * - Downgrade (T_proposed <= T_session): Blocked. Enforces historical peak tier and reuses pinned model.
   * - New content epoch (`resetRatchet` in monotonic mode): Releases the ceiling and re-pins to the proposed tier.
   */
  private static normalizeCapList(list?: readonly CapabilityAtom[]): CapabilityAtom[] | undefined {
    if (!list || list.length === 0) return undefined;
    const unique = [...new Set(list)].sort();
    return unique.length > 0 ? unique : undefined;
  }

  public applyRatchet(
    sessionId: string,
    proposedDecision: RoutingDecision,
    resolveModelForTier: (tier: TierLevel) => TierModelConfig,
    opts?: {
      allowIntercept?: boolean;
      resetRatchet?: boolean;
      deferResetCommit?: boolean;
      deferEscalationCommit?: boolean;
      epochRequestDigest?: string | null;
      keyId?: string;
      parentSessionId?: string;
      rootSessionId?: string;
      agentId?: string;
      parentAgentId?: string;
      agentRole?: SessionAgentRole;
      requiredCapabilities?: readonly CapabilityAtom[];
    }
  ): {
    finalDecision: RoutingDecision;
    session: ConversationSession;
    ratchetApplied: boolean;
    ratchetReset?: boolean;
    bornThisTurn?: boolean;
    wasPlaceholderSnapshot?: ConversationSession;
    deferredReset?: { tier: TierLevel; modelId: string; provider: string };
    deferredEscalation?: { tier: TierLevel; modelId: string; provider: string };
    deferredHistoryTier?: TierLevel;
  } {
    this.cleanupExpiredSessions();
    const scope = opts?.keyId;
    const scopedKey = SessionManager.scopedSessionKey(scope, sessionId);

    if (!this.config.enabled || this.config.strategy === 'stateless') {
      const dummyModel = resolveModelForTier(proposedDecision.targetTier);
      return {
        finalDecision: proposedDecision,
        session: {
          id: sessionId,
          ...(scope ? { keyId: scope } : {}),
          maxTier: proposedDecision.targetTier,
          pinnedModel: dummyModel.id,
          pinnedProvider: dummyModel.provider,
          createdAt: Date.now(),
          lastActiveAt: Date.now(),
          requestCount: 1,
          historyTiers: [proposedDecision.targetTier],
          agentRole: opts?.agentRole ?? 'main',
          rootSessionId: opts?.rootSessionId ?? sessionId,
          ...(opts?.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
          ...(opts?.agentId ? { agentId: opts.agentId } : {}),
          ...(opts?.parentAgentId ? { parentAgentId: opts.parentAgentId } : {}),
        },
        ratchetApplied: false,
      };
    }

    const now = Date.now();
    let session = this.sessions.get(scopedKey);
    const tree = {
      ...(scope ? { keyId: scope } : {}),
      agentRole: opts?.agentRole ?? 'main',
      rootSessionId: opts?.rootSessionId ?? session?.rootSessionId ?? sessionId,
      ...(opts?.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
      ...(opts?.agentId ? { agentId: opts.agentId } : {}),
      ...(opts?.parentAgentId ? { parentAgentId: opts.parentAgentId } : {}),
    };

    // 1. Initialize a new session (or promote a placeholder created when a
    // child arrived before its parent). A placeholder carried no routing
    // state, so this is the FIRST turn, not a ratchet decision.
    if (!session || session.placeholder) {
      const wasPlaceholderSnapshot = session?.placeholder ? { ...session } : undefined;
      const initialModel = resolveModelForTier(proposedDecision.targetTier);
      const createdAt = session?.createdAt ?? now;
      const initialCaps = SessionManager.normalizeCapList(opts?.requiredCapabilities);
      session = {
        id: sessionId,
        ...tree,
        maxTier: proposedDecision.targetTier,
        pinnedModel: initialModel.id,
        pinnedProvider: initialModel.provider,
        createdAt,
        lastActiveAt: now,
        requestCount: 1,
        historyTiers: [proposedDecision.targetTier],
        ...(initialCaps ? { requiredCapabilities: initialCaps } : {}),
      };
      this.recordEpochPrefix(session, opts?.epochRequestDigest);
      this.sessions.set(scopedKey, session);
      this.markDirty();

      return {
        finalDecision: proposedDecision,
        session,
        ratchetApplied: false,
        bornThisTurn: true,
        ...(wasPlaceholderSnapshot ? { wasPlaceholderSnapshot } : {}),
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
      const deferHistory = opts?.deferEscalationCommit === true;
      session.requestCount++;
      session.lastActiveAt = now;
      if (!deferHistory) {
        session.historyTiers.push(session.maxTier);
      }

      if (!intercept) {
        return {
          finalDecision: proposedDecision,
          session,
          ratchetApplied: false,
          ...(deferHistory ? { deferredHistoryTier: session.maxTier } : {}),
        };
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
        ...(deferHistory ? { deferredHistoryTier: session.maxTier } : {}),
      };
    }

    // 3. Monotonic Ratchet strategy — release ceiling & capability latch on new content epoch
    if (intercept && opts?.resetRatchet === true) {
      const oldTier = session.maxTier;
      const oldModel = session.pinnedModel;
      const oldCaps = SessionManager.normalizeCapList(session.requiredCapabilities) ?? [];
      const nextCaps = SessionManager.normalizeCapList(opts?.requiredCapabilities);
      const capsChanged = oldCaps.join(',') !== (nextCaps ?? []).join(',');
      const freshModel = resolveModelForTier(proposedDecision.targetTier);
      const deferReset = opts?.deferResetCommit === true;
      const deferredReset = deferReset
        ? { tier: proposedDecision.targetTier, modelId: freshModel.id, provider: freshModel.provider }
        : undefined;
      if (!deferReset) {
        session.maxTier = proposedDecision.targetTier;
        session.pinnedModel = freshModel.id;
        session.pinnedProvider = freshModel.provider;
        session.historyTiers.push(session.maxTier);
      }
      session.requestCount++;
      session.lastActiveAt = now;
      // The new prefix and capability latch (and tier/pin when `deferResetCommit`
      // is set) are committed only after the turn succeeds. A failed compaction
      // request must remain a new epoch when retried without mutating the pin.

      const targetTier = proposedDecision.targetTier;
      const capParams: Record<string, string> = capsChanged
        ? {
            fromCapabilities: oldCaps.join(','),
            toCapabilities: (nextCaps ?? []).join(','),
          }
        : {};

      if (proposedRank > currentMaxRank) {
        return {
          finalDecision: {
            ...proposedDecision,
            reason: `[Session Escalated: ${oldTier} -> ${targetTier}] ${proposedDecision.reason}`,
            reasonCode: 'session.escalated',
            reasonParams: { ...(proposedDecision.reasonParams ?? {}), from: oldTier, to: targetTier, ...capParams },
          },
          session,
          ratchetApplied: true,
          ratchetReset: false,
          ...(deferredReset ? { deferredReset } : {}),
        };
      }
      if (proposedRank < currentMaxRank || freshModel.id !== oldModel || capsChanged) {
        return {
          finalDecision: {
            ...proposedDecision,
            reason: `[Session Ratchet Reset: ${oldTier} -> ${targetTier}] ${proposedDecision.reason}`,
            reasonCode: 'session.ratchet_reset',
            reasonParams: {
              ...(proposedDecision.reasonParams ?? {}),
              from: oldTier,
              to: targetTier,
              ...(freshModel.id !== oldModel ? { fromModel: oldModel, toModel: freshModel.id } : {}),
              ...capParams,
            },
          },
          session,
          ratchetApplied: false,
          ratchetReset: true,
          ...(deferredReset ? { deferredReset } : {}),
        };
      }
      return {
        finalDecision: proposedDecision,
        session,
        ratchetApplied: false,
        ratchetReset: false,
        ...(deferredReset ? { deferredReset } : {}),
      };
    }

    if (proposedRank > currentMaxRank) {
      // 3A. Escalation triggered (e.g. lite -> plus or plus -> pro)
      const oldTier = session.maxTier;
      const upgradedModel = resolveModelForTier(proposedDecision.targetTier);
      const deferEscalation = opts?.deferEscalationCommit === true;
      const deferredEscalation = deferEscalation
        ? { tier: proposedDecision.targetTier, modelId: upgradedModel.id, provider: upgradedModel.provider }
        : undefined;
      if (!deferEscalation) {
        session.maxTier = proposedDecision.targetTier;
        session.pinnedModel = upgradedModel.id;
        session.pinnedProvider = upgradedModel.provider;
        session.historyTiers.push(session.maxTier);
      }
      session.requestCount++;
      session.lastActiveAt = now;

      return {
        finalDecision: {
          ...proposedDecision,
          reason: `[Session Escalated: ${oldTier} -> ${proposedDecision.targetTier}] ${proposedDecision.reason}`,
          reasonCode: 'session.escalated',
          reasonParams: { ...(proposedDecision.reasonParams ?? {}), from: oldTier, to: proposedDecision.targetTier },
        },
        session,
        ratchetApplied: true,
        ...(deferredEscalation ? { deferredEscalation } : {}),
      };
    } else {
      // 3B. Downgrade intercepted
      const isDowngradeAttempt = proposedRank < currentMaxRank;
      const deferHistory = opts?.deferEscalationCommit === true;
      session.requestCount++;
      session.lastActiveAt = now;
      if (!deferHistory) {
        session.historyTiers.push(session.maxTier);
      }

      if (!intercept) {
        return {
          finalDecision: proposedDecision,
          session,
          ratchetApplied: false,
          ...(deferHistory ? { deferredHistoryTier: session.maxTier } : {}),
        };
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
        ...(deferHistory ? { deferredHistoryTier: session.maxTier } : {}),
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
    keyId?: string,
    epochDigest?: string | null,
  ): void {
    if (!this.config.enabled || this.config.strategy === 'stateless') return;
    const scopedKey = SessionManager.scopedSessionKey(keyId, sessionId);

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
          this.setBounded(this.chainAnchors, SessionManager.scopedSessionKey(keyId, digest), scopedKey, MAX_CHAIN_ENTRIES);
        }
      }

      const tail = chain.slice(-TAIL_WINDOW);
      for (let end = 0; end < tail.length; end++) {
        if (!isAssistantBoundary(tail[end])) continue;
        const startMin = Math.max(0, end - TAIL_WINDOW + 1);
        for (let start = end - 2; start >= startMin; start--) {
          const hash = SessionManager.hashSerializedWindow(tail.slice(start, end + 1), 'T');
          this.setBounded(this.tailAnchors, SessionManager.scopedSessionKey(keyId, hash), scopedKey, MAX_TAIL_ENTRIES);
        }
      }

      this.markDirty();
      const session = this.sessions.get(scopedKey);
      if (session) {
        session.lastActiveAt = Date.now();
        if (!session.placeholder && epochDigest) {
          this.recordEpochPrefix(session, epochDigest);
        }
      }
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
    firstUserMessage?: string,
    keyId?: string,
  ): void {
    const session = this.getSession(sessionId, keyId);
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
  public bindCredential(sessionId: string, keyHashPrefix: string, keyId?: string): boolean {
    const session = this.getSession(sessionId, keyId);
    if (!session || session.boundKeyHashPrefix) return false;
    session.boundKeyHashPrefix = keyHashPrefix;
    session.boundAt = Date.now();
    return true;
  }

  /**
   * FORCED credential move (bound model-credential breaker OPEN / credential SUSPECT / stale prefix).
   * Never called for balancing — the caller only rebinds after the new
   * credential actually served (switching is forced failover).
   */
  public rebindCredential(sessionId: string, keyHashPrefix: string, keyId?: string): boolean {
    const session = this.getSession(sessionId, keyId);
    if (!session) return false;
    session.boundKeyHashPrefix = keyHashPrefix;
    session.boundAt = Date.now();
    return true;
  }

  public getSession(sessionId: string, keyId?: string): ConversationSession | undefined {
    return this.findSession(sessionId, keyId);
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
   * retries and the judge decision exchange copy the returned value; they never
   * call this again.
   *
   * `seed` is `max(turnIndex)` over retained traces for this session, used
   * ONLY when the snapshot has no counter for it. The boundary rule is
   * structural (message roles / content parts), never display text.
   *
   * `familyKey` names the conversation STREAM the message list belongs to
   * (`turnFamilyOf(request)`, which resolves declared instructions or the leading system
   * run), because one session id carries several
   * interleaved streams and each keeps its own baseline. The allocated
   * `turnIndex` stays per session: a shared, monotone sequence.
   */
  public allocateTurnIndex(
    sessionId: string,
    messages: Parameters<typeof classifyTurnBoundary>[0],
    seed = 0,
    keyId?: string,
    familyKey: string = NO_INSTRUCTIONS_FAMILY,
  ): TurnAssignment {
    const scopedKey = SessionManager.scopedSessionKey(keyId, sessionId);
    const state = this.turnCounters.get(scopedKey) ?? { highWater: Math.max(0, seed), cursors: new Map<string, number>() };
    const prevMessageCount = state.cursors.get(familyKey);
    const verdict = classifyTurnBoundary(messages, prevMessageCount);
    // A post-compaction RESUME re-sends a rewritten, drastically shorter history.
    // The shrink is the CLIENT's artifact, so it must not mint a turn: doing that
    // reported 32 turns for ~18 real prompts on a production session, 14 of them
    // compaction cycles. Recognition is deliberately narrow (a declared preamble
    // at the first user message, only consulted once the structural rule already
    // saw a shrink), and `isPromptStart` keeps the structural answer because it
    // feeds bandit attribution elsewhere.
    const handover = verdict.turnDecision === 'ambiguous_compaction' && isCompactionHandover(messages);
    if (verdict.isPromptStart && !handover) state.highWater += 1;
    // A continuation always belongs to a turn. If a session opens with one
    // (no preceding prompt in the retained window), start its sequence at 1
    // rather than leaking a second meaning for `null`.
    if (verdict.turnDecision !== 'no_prompt' && state.highWater === 0) state.highWater = 1;
    // `no_prompt` is not a boundary decision, so it must not move the baseline:
    // a request with no user message says nothing about how far the stream got.
    if (verdict.turnDecision !== 'no_prompt') {
      // Re-insert to keep the map LRU-ordered: `set` on an existing key leaves its
      // insertion position alone, so a plain `set` made this FIFO and evicted the stream
      // that was used MOST (the agent loop) before the ones used least (title namer,
      // monitor). The evicted stream then re-baselined on its next request and read as a
      // fresh prompt — the turn inflation this cursor exists to prevent.
      state.cursors.delete(familyKey);
      state.cursors.set(familyKey, verdict.messageCount);
      while (state.cursors.size > MAX_TURN_FAMILY_CURSORS) {
        const oldest = state.cursors.keys().next();
        if (oldest.done) break;
        state.cursors.delete(oldest.value);
      }
    }
    this.setBounded(this.turnCounters, scopedKey, state, MAX_TURN_COUNTER_ENTRIES);
    this.markDirty();
    return {
      turnIndex: verdict.turnDecision === 'no_prompt' ? null : state.highWater,
      isPromptStart: verdict.isPromptStart,
      turnDecision: handover ? 'compaction_handover' : verdict.turnDecision,
      messageCount: verdict.messageCount,
    };
  }

  /** Seed helper: highest `turnIndex` retained for a session (0 when none). */
  public turnHighWaterOf(sessionId: string, keyId?: string): number {
    return this.turnCounters.get(SessionManager.scopedSessionKey(keyId, sessionId))?.highWater ?? 0;
  }

  public recordBypassTurn(sessionId: string, keyId?: string): number {
    const scopedKey = SessionManager.scopedSessionKey(keyId, sessionId);
    const next = (this.bypassTurns.get(scopedKey) ?? 0) + 1;
    this.setBounded(this.bypassTurns, scopedKey, next, MAX_BYPASS_ENTRIES);
    this.markDirty();
    return next;
  }

  public getAllSessions(): ConversationSession[] {
    const now = Date.now();
    let evicted = false;
    for (const [scopedKey, session] of this.sessions.entries()) {
      if (this.isSessionExpired(session, now)) {
        this.sessions.delete(scopedKey);
        evicted = true;
      }
    }
    if (evicted) this.markDirty();
    return Array.from(this.sessions.values());
  }

  public deleteSession(sessionId: string, keyId?: string): boolean {
    const scopedKeys = keyId
      ? [SessionManager.scopedSessionKey(keyId, sessionId)]
      : this.scopedKeysOf(sessionId);
    let existed = false;
    for (const scopedKey of scopedKeys) {
      if (this.deleteScopedSession(scopedKey)) existed = true;
    }
    this.markDirty();
    return existed;
  }

  /** Only an entry that POSITIVELY names another principal blocks a delete. */
  public hasOtherOwner(sessionId: string, keyId: string): boolean {
    return this.scopedKeysOf(sessionId).some(key => {
      const owner = SessionManager.keyIdOf(key);
      return owner !== undefined && owner !== keyId;
    });
  }

  /** Every scoped key that names this external session id, across all maps. */
  private scopedKeysOf(sessionId: string): string[] {
    const keys = new Set<string>();
    const add = (key: string): void => {
      if (SessionManager.externalIdOf(key) === sessionId) keys.add(key);
    };
    for (const key of this.sessions.keys()) add(key);
    for (const key of this.bypassTurns.keys()) add(key);
    for (const key of this.turnCounters.keys()) add(key);
    for (const value of this.chainAnchors.values()) add(value);
    for (const value of this.tailAnchors.values()) add(value);
    for (const list of this.convKeys.values()) for (const value of list) add(value);
    for (const value of this.clientRefs.values()) add(value);
    for (const [loser, winner] of this.sessionAliases) {
      add(loser);
      add(winner);
    }
    return [...keys];
  }

  private deleteScopedSession(scopedKey: string): boolean {
    const existed = this.sessions.delete(scopedKey);
    this.bypassTurns.delete(scopedKey);
    this.turnCounters.delete(scopedKey);
    // Purge every index that points at the deleted session. Scans are O(map)
    // but deletes are rare (manual UI delete / eviction at maxSessions capacity).
    for (const map of [this.chainAnchors, this.tailAnchors]) {
      for (const [hash, bound] of map.entries()) {
        if (bound === scopedKey) map.delete(hash);
      }
    }
    for (const [key, list] of this.convKeys.entries()) {
      const kept = list.filter(s => s !== scopedKey);
      if (kept.length === 0) this.convKeys.delete(key);
      else if (kept.length !== list.length) this.convKeys.set(key, kept);
    }
    for (const [aliasKey, boundId] of this.clientRefs.entries()) {
      if (boundId === scopedKey) this.clientRefs.delete(aliasKey);
    }
    for (const [loser, winner] of this.sessionAliases.entries()) {
      if (loser === scopedKey || winner === scopedKey) this.sessionAliases.delete(loser);
    }
    return existed;
  }

  /**
   * Dynamically re-pins a session onto a replacement model instance when the
   * pinned model is evicted (Session-Pin Eviction: circuit-breaker outage or
   * config removal — see the orchestrator 4B seam).
   */
  public repinModel(
    sessionId: string,
    newModel: TierModelConfig,
    keyId?: string,
    requiredCapabilities?: readonly CapabilityAtom[],
  ): boolean {
    const session = this.getSession(sessionId, keyId);
    if (!session) return false;
    session.pinnedModel = newModel.id;
    session.pinnedProvider = newModel.provider;
    if (requiredCapabilities !== undefined) {
      const next = SessionManager.normalizeCapList(requiredCapabilities);
      const prevKey = (session.requiredCapabilities ?? []).join(',');
      const nextKey = (next ?? []).join(',');
      if (next) session.requiredCapabilities = next;
      else delete session.requiredCapabilities;
      if (prevKey !== nextKey) this.markDirty();
    }
    return true;
  }

  /**
   * Replace (or clear) the session's current-epoch capability latch after a
   * turn is actually served (used on epoch resets and degraded-media cleanup).
   */
  public setSessionCapabilities(
    sessionId: string,
    capabilities: readonly CapabilityAtom[] | undefined,
    keyId?: string,
  ): boolean {
    const session = this.getSession(sessionId, keyId);
    if (!session) return false;
    const next = SessionManager.normalizeCapList(capabilities);
    const prevKey = (session.requiredCapabilities ?? []).join(',');
    const nextKey = (next ?? []).join(',');
    if (prevKey === nextKey) return true;
    if (next) session.requiredCapabilities = next;
    else delete session.requiredCapabilities;
    this.markDirty();
    return true;
  }

  /** Commit a deferred compaction reset after the turn succeeded and claimed its epoch. */
  public commitRatchetReset(
    sessionId: string,
    tier: TierLevel,
    modelId: string,
    provider: string,
    keyId?: string,
  ): void {
    const session = this.getSession(sessionId, keyId);
    if (!session) return;
    session.maxTier = tier;
    session.pinnedModel = modelId;
    session.pinnedProvider = provider;
    session.lastActiveAt = Date.now();
    session.historyTiers.push(tier);
    this.markDirty();
  }

  /**
   * Align a newly born session's pin (and ceiling when raised) to the model
   * that actually served Turn 1 and built the KV cache.
   */
  public finalizeSessionBirth(
    sessionId: string,
    tier: TierLevel,
    modelId: string,
    provider: string,
    keyId?: string,
  ): void {
    const session = this.getSession(sessionId, keyId);
    if (!session) return;
    session.pinnedModel = modelId;
    session.pinnedProvider = provider;
    if ((TIER_RANK[tier] ?? 0) > (TIER_RANK[session.maxTier] ?? 0)) {
      session.maxTier = tier;
      session.historyTiers = [tier];
    }
    this.markDirty();
  }

  /**
   * Roll back an unserved Turn-1 session entity so a failed initial turn never
   * leaves a poisoned maxTier/pinnedModel in memory.
   */
  public discardUnservedBirth(
    sessionId: string,
    keyId?: string,
    restorePlaceholder?: ConversationSession,
  ): void {
    const scopedKey = SessionManager.scopedSessionKey(keyId, sessionId);
    if (restorePlaceholder) {
      this.sessions.set(scopedKey, restorePlaceholder);
    } else {
      this.sessions.delete(scopedKey);
    }
    this.markDirty();
  }

  /** Commit a deferred monotonic escalation after the turn actually succeeded. */
  public commitRatchetEscalation(
    sessionId: string,
    tier: TierLevel,
    modelId: string,
    provider: string,
    keyId?: string,
  ): void {
    const session = this.getSession(sessionId, keyId);
    if (!session) return;
    session.maxTier = tier;
    session.pinnedModel = modelId;
    session.pinnedProvider = provider;
    session.lastActiveAt = Date.now();
    session.historyTiers.push(tier);
    this.markDirty();
  }

  /** Record history tier for a non-escalating turn after execution succeeded. */
  public commitTurnHistory(sessionId: string, tier: TierLevel, keyId?: string): void {
    const session = this.getSession(sessionId, keyId);
    if (!session) return;
    session.historyTiers.push(tier);
    this.markDirty();
  }

  /** Revert pre-execution turn counter bump when Step 5 failed on an existing session. */
  public rollbackUnservedTurn(
    sessionId: string,
    priorLastActiveAt: number | undefined,
    touchedAt: number | undefined,
    keyId?: string,
  ): void {
    const scopedKey = SessionManager.scopedSessionKey(keyId, sessionId);
    const session = this.sessions.get(scopedKey);
    if (!session || session.placeholder) return;
    session.requestCount = Math.max(1, session.requestCount - 1);
    if (priorLastActiveAt !== undefined && touchedAt !== undefined && session.lastActiveAt === touchedAt) {
      session.lastActiveAt = priorLastActiveAt;
    }
    this.markDirty();
  }

  public capabilityEpochRevision(sessionId: string, keyId?: string): number {
    return this.getSession(sessionId, keyId)?.capabilityEpochRevision ?? 0;
  }

  /** Reject a completion that started before another turn committed a new epoch. */
  public claimCapabilityEpoch(sessionId: string, expected: number, reset: boolean, keyId?: string): boolean {
    const session = this.getSession(sessionId, keyId);
    if (!session || (session.capabilityEpochRevision ?? 0) !== expected) return false;
    if (reset) {
      session.capabilityEpochRevision = expected + 1;
      this.markDirty();
    }
    return true;
  }

  /**
   * Union newly served capabilities into the session's current-epoch latch
   * (called only after a turn is approved/executed, never on a rejected 400).
   */
  public updateSessionCapabilities(
    sessionId: string,
    capabilities: readonly CapabilityAtom[],
    keyId?: string,
  ): boolean {
    const session = this.getSession(sessionId, keyId);
    if (!session) return false;
    const prevKey = (session.requiredCapabilities ?? []).join(',');
    const merged = SessionManager.normalizeCapList([
      ...(session.requiredCapabilities ?? []),
      ...capabilities,
    ]);
    const nextKey = (merged ?? []).join(',');
    if (merged) session.requiredCapabilities = merged;
    if (prevKey !== nextKey) this.markDirty();
    return true;
  }

  /**
   * Migrate a pinned session after capability incompatibility is resolved
   * (auto mode, `@ocr-switch` approval, or unattended agent continuation).
   * Raises `maxTier` only when the replacement lives in a higher tier.
   */
  public migrateSessionForCapability(
    sessionId: string,
    newModel: TierModelConfig,
    newTier: TierLevel | undefined,
    requiredCapabilities: readonly CapabilityAtom[],
    keyId?: string,
  ): boolean {
    const session = this.getSession(sessionId, keyId);
    if (!session) return false;
    session.pinnedModel = newModel.id;
    session.pinnedProvider = newModel.provider;
    if (newTier && (TIER_RANK[newTier] ?? 0) > (TIER_RANK[session.maxTier] ?? 0)) {
      session.maxTier = newTier;
    }
    const prevKey = (session.requiredCapabilities ?? []).join(',');
    const next = SessionManager.normalizeCapList([
      ...(session.requiredCapabilities ?? []),
      ...requiredCapabilities,
    ]);
    const nextKey = (next ?? []).join(',');
    if (next) session.requiredCapabilities = next;
    if (prevKey !== nextKey) this.markDirty();
    return true;
  }

  /**
   * Bulk sibling of `deleteSession`: EVERY session-keyed map goes, not just
   * the ones that hold routing state. `bypassTurns` / `turnCounters` are
   * keyed by sessionId too — leaving them behind would (a) keep counters for
   * sessions that no longer exist in memory, (b) write those orphans into the
   * snapshot on the next flush so "clear" does not survive as a clean state
   * file, and (c) hand a stale request count / turn high-water to any
   * session that re-mints the same id (a Responses `previous_response_id`
   * chain rebinds its parent's sessionId after a clear).
   */
  public clear(): void {
    this.sessions.clear();
    this.chainAnchors.clear();
    this.tailAnchors.clear();
    this.convKeys.clear();
    this.clientRefs.clear();
    this.sessionAliases.clear();
    this.bypassTurns.clear();
    this.turnCounters.clear();
    this.markDirty();
  }

  private cleanupExpiredSessions(): void {
    const now = Date.now();
    // 1. Always expire idle live routing state even below maxSessions, while
    //    keeping persisted identity anchors and turn counters intact (matching
    //    gateway-restart semantics when a conversation resumes later).
    let evicted = false;
    for (const [scopedKey, session] of this.sessions.entries()) {
      if (this.isSessionExpired(session, now)) {
        this.sessions.delete(scopedKey);
        evicted = true;
      }
    }
    if (evicted) this.markDirty();
    if (this.sessions.size < this.maxSessions) return;

    // 2. If still at or exceeding capacity, evict oldest by lastActiveAt (LRU)
    const sorted = Array.from(this.sessions.entries()).sort(
      (a, b) => a[1].lastActiveAt - b[1].lastActiveAt
    );
    const overflowCount = this.sessions.size - this.maxSessions + 1;
    const toRemove = sorted.slice(0, Math.max(1, overflowCount));
    for (const [scopedKey] of toRemove) {
      this.deleteScopedSession(scopedKey);
    }
  }

  /* ------------------------------------------------------------ persist */

  /**
   * Load anchors + conversation keys + client-ref aliases + session aliases +
   * bypass request counters + turn high-water counters written by a previous
   * run. Fail-open: a broken/missing file starts empty; a capture or
   * persistence problem must never break routing.
   *
   * `v: 1` / `v: 2` / `v: 3` snapshots load their maps; v3 has no session
   * aliases, v1/v2 also have no client refs / turn counters. Every flush now
   * writes v4.
   */
  private loadPersisted(): void {
    if (!this.persistPath) return;
    try {
      const raw = fs.readFileSync(this.persistPath, 'utf8');
      const data = JSON.parse(raw);
      if (data?.v !== 1 && data?.v !== 2 && data?.v !== 3 && data?.v !== 4) return;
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
            if (k.split('\u0000')[1] === (SessionManager.keyIdOf(v) ?? '')) {
              this.setBounded(this.clientRefs, k, v, MAX_CLIENTREF_ENTRIES);
            }
          }
        }
      }
      if (data.sessionAliases && typeof data.sessionAliases === 'object') {
        for (const [k, v] of Object.entries(data.sessionAliases)) {
          if (typeof k === 'string' && typeof v === 'string') {
            if (SessionManager.keyIdOf(k) === SessionManager.keyIdOf(v)) {
              this.setBounded(this.sessionAliases, k, v, MAX_SESSION_ALIAS_ENTRIES);
            }
          }
        }
      }
      if (data.turnCounters && typeof data.turnCounters === 'object') {
        for (const [k, v] of Object.entries(data.turnCounters)) {
          const c = v as { highWater?: unknown; cursors?: unknown; lastMessageCount?: unknown };
          if (typeof k === 'string' && typeof c?.highWater === 'number' &&
            Number.isInteger(c.highWater) && c.highWater >= 0) {
            const cursors = new Map<string, number>();
            const persisted = c.cursors && typeof c.cursors === 'object' ? Object.entries(c.cursors) : [];
            for (const [family, count] of persisted) {
              if (typeof count === 'number' && Number.isInteger(count) && count >= 0) {
                cursors.set(family, count);
              }
            }
            // A snapshot written before per-stream cursors existed carries one
            // scalar baseline. It is applied to the stream that reports no
            // declared instructions, which is where the pre-amendment writer
            // would have put it too.
            if (typeof c.lastMessageCount === 'number' && Number.isInteger(c.lastMessageCount) &&
              c.lastMessageCount >= 0) {
              cursors.set(NO_INSTRUCTIONS_FAMILY, c.lastMessageCount);
            }
            this.setBounded(this.turnCounters, k, { highWater: c.highWater, cursors }, MAX_TURN_COUNTER_ENTRIES);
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
        v: 4,
        savedAt: Date.now(),
        chainAnchors: Object.fromEntries(this.chainAnchors),
        tailAnchors: Object.fromEntries(this.tailAnchors),
        convKeys: Object.fromEntries(this.convKeys),
        bypassTurns: Object.fromEntries(this.bypassTurns),
        clientRefs: Object.fromEntries(this.clientRefs),
        sessionAliases: Object.fromEntries(this.sessionAliases),
        turnCounters: Object.fromEntries(
          [...this.turnCounters].map(([k, v]) => [k, { highWater: v.highWater, cursors: Object.fromEntries(v.cursors) }]),
        ),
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
