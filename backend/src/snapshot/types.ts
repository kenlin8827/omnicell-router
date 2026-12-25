/**
 * Session snapshot — the conversation HANDOFF plane (ADR-0038).
 *
 * One record per completed model request, written at the same seam that
 * records the trace (a user turn with a tool loop appends one record per
 * request, all stamped with the same turnIndex). The record is the model's
 * own view of that request: the canonical request as the
 * provider call would have seen it (post admission-scrub, PRE-compression) and
 * the canonical response. That is deliberately NOT the capture archive — the
 * archive is a byte-faithful DEBUG plane on a 7-day clock, while this plane is
 * incremental, semantic and meant to survive long enough to move a conversation
 * to another instance.
 *
 * WHY THE WHOLE REQUEST SHAPE IS STORED, not just text: a conversation cannot
 * be replayed without the system prompt(s) (`instructions` AND system/developer
 * items inside `input`), the tool DEFINITIONS (`tools` / `toolChoice` /
 * `parallelToolCalls` / `text`), the reasoning signatures (`ReasoningItem`'s
 * opaque `signature` / `encrypted`), and the tool call/result correlation ids.
 * Dropping any of those produces a conversation that either fails upstream with
 * a 400 or — worse — silently changes semantics. See ADR-0033 (canonical IR),
 * ADR-0008 §"wire fidelity" (why the client body is not the IR), and the
 * prompt/cache integrity gates in AGENTS.md.
 *
 * WHAT IS DELIBERATELY DROPPED: carrier cache controls (`cache_control`,
 * `prompt_cache_key`, `cache` breakpoints). A KV prefix cache is keyed by
 * bytes AND by the serving provider/account; it can never hit on a different
 * instance, and carrying stale breakpoints into a handoff only invites a
 * misleading hit rate. The same reasoning as `carrierExtensions: false` on a
 * generic OpenAI-compatible upstream.
 */
import type {
  CanonicalResponse,
  ContentPart,
  GenerationParams,
  InputItem,
  OutputItem,
  TextConfig,
  ToolChoice,
  ToolDef,
  Usage,
} from '../ir/types.js';

/** Version rides on the data, like CAPTURE_SCHEMA — never on the directory name. */
export const SNAPSHOT_SCHEMA = 1;

/**
 * How one request's record TERMINATED (ADR-0040).
 *
 * `completed` is the ONLY outcome whose output may be treated as a trustworthy
 * history prefix. The others are recorded rather than dropped (the user needs to
 * see where a conversation was interrupted), but they are never replayed as if
 * the model had finished: a half-streamed answer is not something the model
 * said, and handing it on would make the next client believe it had.
 */
export type SnapshotTurnOutcome = 'completed' | 'aborted' | 'failed';

/**
 * Why a record did not complete.
 * - `client-abort`     — the client disconnected mid-stream (user pressed stop).
 * - `upstream-error`   — the provider call failed after bytes had already been
 *                        forwarded, so retrying would duplicate output.
 * - `client-native-error` — the client rejected/failed the request itself.
 */
export type SnapshotAbortReason = 'client-abort' | 'upstream-error' | 'client-native-error';

/** Envelope format id for a portable session handoff bundle. */
export const SNAPSHOT_BUNDLE_FORMAT = 'ocr-session';
export const SNAPSHOT_BUNDLE_VERSION = 1;
export const SNAPSHOT_BUNDLE_SUFFIX = '.ocr_session.zip';

/**
 * A media payload that was offloaded out of a turn.
 *
 * Base64 payloads live on disk once per distinct payload (`media/<sha256>.<ext>`)
 * and the turn references them by digest, so a 20-turn agent loop that resends
 * the same screenshot stores it once instead of 20 times. `data` fields in the
 * stored JSON carry `SNAPSHOT_MEDIA_REF_PREFIX + <sha256>.<ext>` instead of the
 * base64 bytes; a reader rehydrates them.
 */
export interface SnapshotMediaEntry {
  /** Full sha256 of the raw bytes — also the file stem. */
  sha256: string;
  /** File extension (`png`, `pdf`, …; `bin` when the media type is unknown). */
  ext: string;
  /** Declared media type, verbatim from the part (`image/png`, …). */
  mediaType: string;
  /** Raw byte length, for a reader's size display and cap checks. */
  bytes: number;
}

/** Prefix of a `data` value that points at an offloaded payload. */
export const SNAPSHOT_MEDIA_REF_PREFIX = 'ocr-snapshot-media:';

/** The request half — what the provider call was asked. */
export interface SnapshotRequestView {
  model: string;
  /** System instructions carried outside the message list (Responses/Anthropic `system`). */
  instructions?: string;
  /** Full canonical input, system/developer messages and tool items included. */
  input: InputItem[];
  tools?: ToolDef[];
  toolChoice?: ToolChoice;
  parallelToolCalls?: boolean;
  generation?: GenerationParams;
  text?: TextConfig;
  /** Reasoning request (effort/budget) — replaying it keeps the resumed turn equivalent. */
  reasoning?: { effort?: string; budgetTokens?: number };
}

/** The response half — what the model produced. */
export interface SnapshotResponseView {
  status: CanonicalResponse['status'];
  reason?: string;
  output: OutputItem[];
  usage?: Usage;
  /**
   * Set when the wire stopped early: how many characters had reached the client
   * before it ended (ADR-0040). A reader uses this to say "interrupted after N
   * chars" instead of presenting the fragment as a finished answer.
   */
  partialChars?: number;
}

/** One turn. `turnIndex: null` is first-class — a prompt-less helper request. */
export interface SnapshotTurn {
  /** Local ownership evidence. Never exported in handoff transcripts. */
  ownerHash?: string;
  schema: typeof SNAPSHOT_SCHEMA;
  kind: 'turn';
  /**
   * Gateway session id, repeated on every line so the file is SELF-DESCRIBING
   * (the file NAME is a sanitized/hashed form and cannot be reversed). Same
   * discipline as a capture event naming its own `sessionId`.
   */
  sessionId: string;
  /** Write-time turn ordinal (ADR-0024). Copied, never re-derived. */
  turnIndex: number | null;
  /**
   * How the turn TERMINATED (ADR-0040). `completed` is the only state whose
   * output is a trustworthy history prefix; the others carry partial or no
   * output and must never be replayed as if the model had finished.
   */
  outcome: SnapshotTurnOutcome;
  /** Why it did not complete (`aborted` / `failed` only). */
  abortReason?: SnapshotAbortReason;
  /** The request that produced it — the console/detail join key (ADR-0021). */
  requestId: string;
  /** Opening timestamp of the turn's request, epoch ms. */
  ts: number;
  /** Model registered id that actually served it. */
  servedModel: string;
  request: SnapshotRequestView;
  response: SnapshotResponseView;
  /** Distinct offloaded payloads referenced by this record, keyed by `sha256.ext`. */
  media?: Record<string, SnapshotMediaEntry>;
}

/**
 * Terminal marker: this session's transcript can no longer be completed.
 *
 * The store never writes a PARTIAL record. When one request's record would
 * exceed the per-request budget it writes this marker and stops appending,
 * because a truncated conversation is not a degraded conversation — it is a
 * WRONG one
 * (a replayed history missing a tool result is refused upstream, and a
 * replayed history missing prose silently changes what the model was told).
 * Directory-wide pressure is the retention sweep's job (delete whole sessions
 * oldest-first), never a marker. Export refuses on this marker rather than
 * shipping a broken transcript.
 */
export interface SnapshotIncompleteMarker {
  ownerHash?: string;
  schema: typeof SNAPSHOT_SCHEMA;
  kind: 'incomplete';
  reason: 'turn-cap';
  /** Turn ordinal that could not be stored (`null` = the request had none). */
  turnIndex: number | null;
  requestId: string;
  ts: number;
  /** Bytes of the turn that was refused, for the operator's diagnosis. */
  refusedBytes: number;
  limitBytes: number;
}

export type SnapshotLine = SnapshotTurn | SnapshotIncompleteMarker;

/** Rehydrated transcript of one session, as served by the admin API. */
export interface SessionSnapshot {
  sessionId: string;
  schema: typeof SNAPSHOT_SCHEMA;
  createdAt: number;
  updatedAt: number;
  turns: SnapshotTurn[];
  /** Present when the session stopped being completable; export is refused. */
  incomplete?: Omit<SnapshotIncompleteMarker, 'schema' | 'kind'>;
}

/**
 * What a client (or a handoff tool) needs to CONTINUE this conversation: the
 * accumulated canonical history plus the settings the last turn was served
 * with. The gateway never replays it — the client resends its own full history
 * on its own wire — so this is a transport-neutral handoff payload, not a
 * request the gateway will execute.
 */
export interface SessionResumeView {
  sessionId: string;
  model: string;
  instructions?: string;
  input: InputItem[];
  tools?: ToolDef[];
  toolChoice?: ToolChoice;
  parallelToolCalls?: boolean;
  /** Turns folded into `input` (the history length, for a client's sanity check). */
  turns: number;
  /**
   * Offloaded media referenced by `input`, so a consumer knows to fetch
   * `<sha256>.<ext>` from the bundle's `media/` before sending.
   */
  media?: Record<string, SnapshotMediaEntry>;
}

/** Manifest carried in a portable bundle (`manifest.json`). */
export interface SnapshotBundleManifest {
  format: typeof SNAPSHOT_BUNDLE_FORMAT;
  version: typeof SNAPSHOT_BUNDLE_VERSION;
  schema: typeof SNAPSHOT_SCHEMA;
  sessionId: string;
  exportedAt: string;
  appVersion: string;
  turns: number;
  media: number;
  /** `sha256:<hex>` per payload entry, verified before anything is written. */
  checksums: Record<string, string>;
}

/** A `data` value that is a media reference rather than base64 bytes. */
export function mediaRefOf(part: ContentPart): string | null {
  const source = (part as { source?: { data?: unknown } }).source;
  const data = source && typeof source.data === 'string' ? source.data : undefined;
  return data && data.startsWith(SNAPSHOT_MEDIA_REF_PREFIX) ? data.slice(SNAPSHOT_MEDIA_REF_PREFIX.length) : null;
}
