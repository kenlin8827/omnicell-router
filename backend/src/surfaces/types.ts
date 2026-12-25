import type { Readable } from 'node:stream';
import type { ModelAccessConfig } from '../config/types.js';
import type { ProcessContext } from '../pipeline/orchestrator.js';
import type { CanonicalRequest, StreamEvent } from '../ir/types.js';
import type { ExecutionResult } from '../types/router.js';

/**
 * Frozen protocol-surface type contract (architect deliverable, 2026-10-12).
 * This file defines the SHARED vocabulary of the surfaces/ domain; the step
 * sequence implements against it without re-deriving it. If a step needs a
 * shape not described here, that is a contract conflict — stop and report it,
 * do not widen the types locally.
 */

/**
 * Per-transport model-access gate. Discriminated union on `kind`:
 * - 'key'     — authenticated entry (Fastify routes): `enforce` is
 *               makeModelAccessGuard(registry)(req, reply, model); a denial
 *               has ALREADY been written as a 403 by the guard, callers only
 *               check the boolean and must NOT send another response.
 * - 'exempt'  — POLICY EXEMPTION (MITM ingress-proxy transport): the tunnel peer is
 *               authenticated by the CONNECT/TLS layer, not an API key, so
 *               every model passes and the capture's inbound request headers
 *               carry no key identity. `keyName`/`policy` pin the empty view
 *               as LITERAL types so consumers can never accidentally get a
 *               writable string/optional.
 * NOTE: 'exempt' entered the union together with the frozen 'key' member —
 * the union was defined whole up front precisely so the node-http (MITM)
 * transport never re-derives a divergent exemption shape.
 */
export type ModelAccessGate =
  | {
      kind: 'key';
      keyId?: string;
      keyName: string;
      policy: ModelAccessConfig | undefined;
      enforce(requestedModel: string): boolean;
    }
  | {
      kind: 'exempt';
      keyName: '';
      policy: undefined;
      enforce(requestedModel: string): true;
    };

/**
 * Transport-facing request/response context shared by every protocol
 * surface. The pipeline talks ONLY to this interface — Fastify reply and
 * node-http req/res are two implementations of the same terminal discipline.
 *
 * TERMINAL-SEND DISCIPLINE: exactly one sendJson OR one
 * beginSse → writeSseChunk* → endSse per request. Inside both terminal
 * points the adapter: (1) stashes the body into the capture exchange (when
 * one exists), (2) synchronously finalizes the client-response event —
 * live socket = real status code, isClientGone() = synthetic 499 (nginx
 * convention), behind the isEnabled gate + `responded` dedup. BOTH adapters
 * use the explicit finalize-inside-the-terminal form — the early Fastify
 * facade (stash/finalize living in server-level capture hooks) was replaced.
 */
export interface TransportContext {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly clientIp: string | undefined;
  readonly access: ModelAccessGate;
  /** Capture-only ProcessContext fields (node-http transport answers {} for capture=false surfaces). */
  captureProcessContext(): Pick<
    ProcessContext,
    'fastifyRequest' | 'clientRequest' | 'onClientExchange' | 'clientKey'
  >;
  sendJson(status: number, payload: unknown, headers?: Record<string, string>): void;
  /**
   * Raw upstream relay for a gateway plugin: ONE terminal send that pipes an
   * origin response to the client verbatim — status line, headers and body
   * bytes (JSON or SSE alike).
   * Callers pass hop-by-hop-stripped headers; the implementation owns the
   * capture side (per-chunk client-response stash + finalize), matching
   * sendJson/beginSse discipline.
   */
  relayUpstream(up: {
    statusCode: number;
    statusMessage?: string;
    headers: Record<string, string | string[] | undefined>;
    stream: Readable;
  }): void;
  beginSse(headers: Record<string, string>): void;
  /** A Promise applies transport backpressure; void keeps in-memory test sinks synchronous. */
  writeSseChunk(chunk: string): void | Promise<void>;
  endSse(): void;
  /**
   * Client-abort detection. Bun never fires req 'res''close'/'aborted'
   * reliably after the body is read (ingress-proxy.test.ts:360 documents the
   * verified runtime behavior) — adapters combine their own close-flag with
   * the socket's destroyed state; the pipeline uses this only as a fallback
   * signal, the terminal send itself is what finalizes capture.
   */
  isClientGone(): boolean;
  /**
   * STICKY "did the client leave during this turn" (ADR-0040). Unlike
   * `isClientGone` — which reports the CURRENT socket state and is read at the
   * terminal send — this must still answer YES after the upstream drained into a
   * socket the peer abandoned, so an interrupted turn is recorded as `aborted`
   * rather than `completed`. Optional: a transport with no such signal omits it.
   */
  didClientLeave?(): boolean;
  /**
   * Client-abort signal: the transport owns an AbortController per in-flight
   * turn and aborts it when the client disconnects before a complete response
   * (or the SSE watchdog declares the socket dead). The pipeline threads this
   * into the provider dials so the UPSTREAM connection is torn down — the
   * API-level cancel that stops provider-side generation and the spend.
   * Optional: a transport with no signal omits it (legacy drain behavior).
   */
  clientAbortSignal?(): AbortSignal | undefined;
  logError(err: unknown, message: string): void;
}

/**
 * Request-path context handed to `parse`. A wire that addresses its model IN
 * THE URL — the Gemini genai shape (`POST
 * /v1beta/models/<model>:generateContent`) or Bedrock Converse
 * (`POST /model/<id>/converse`) — has nothing model-shaped in the body, so
 * `body` alone cannot lower it to the canonical IR. The path is already known
 * to both transports (TransportContext.url), which is why the SECOND argument
 * carries it instead of widening the parse contract of every surface.
 *
 * On the MITM transport the request target may be absolute-form
 * (`http://host/v1/...`), exactly like detectSurface already tolerates; a
 * URL-addressed wire normalizes that itself.
 */
export interface SurfacePathContext {
  /** Authenticated application identity, never inferred from the request body. */
  readonly apiKeyId?: string;
  /** Request target with the query stripped, as the transport received it (never lowercased). */
  readonly path: string;
  /** Query without the leading '?', or '' when absent. */
  readonly query: string;
}

/** Parse outcome: exactly one of `request` (valid) or `error` (400 message) is set. */
export interface SurfaceParseResult {
  request?: CanonicalRequest;
  error?: string;
  /**
   * Stable machine code for the error envelope (`error.code`). Wires whose
   * `errorBody` ignores the argument (chat-completions) simply drop it; the
   * Responses wire carries it, so a client can branch on
   * `unsupported_parameter` / `previous_response_not_found` instead of prose.
   */
  errorCode?: string;
  state?: unknown;
}

/**
 * Per-turn framing context handed to a surface's `encodeChunk` for every
 * upstream chunk that is relayed to the client.
 */
export interface ChatChunkContext {
  /** Gateway-served model id every forwarded frame carries (never the upstream's own deployment name). */
  model: string;
  /** Client asked for the terminal usage frame (`stream_options.include_usage`). */
  includeUsage: boolean;
  /**
   * Opaque per-request surface state from `parse`. Wires that pre-mint ids for
   * their streamed lifecycle (responses: response_id / message item id) need
   * them at the FIRST upstream chunk, long before `afterResult` can run.
   * Chat wire ignores this.
   */
  state?: unknown;
}

/**
 * Inference-protocol surface (chat / anthropic / responses / gemini wires). `capture`
 * is a PROTOCOL-LEVEL POLICY encoded as a literal type, not a runtime flag:
 * surfaces that carry no client-request capture path make it structurally
 * impossible to hand the orchestrator a FastifyRequest-shaped context.
 */
export interface ChatSurface {
  readonly wire: 'openai-chat' | 'anthropic-messages' | 'openai-responses' | 'google-gemini';
  readonly exec: 'chat-pipeline';
  readonly capture: true;
  readonly routePath: string;
  readonly detectSuffix: string;
  /** URL-addressed wires (Gemini `/v1beta/models/<model>:action`) match concrete paths here; otherwise detectSuffix applies. */
  matchesPath?(path: string): boolean;
  readonly bufferedOnly?: true;
  /** The `model` field stays client-sent verbatim — resolution authority is the orchestrator's fork. */
  parse(body: unknown, pathCtx?: SurfacePathContext): SurfaceParseResult;
  encodeJson(result: ExecutionResult, state: unknown): unknown;
  encodeStream(result: ExecutionResult, state: unknown): string[];
  /**
   * Pass-through frame encoder for the streamed transport: ONE upstream chunk → one
   * SSE frame, or `null` to drop it. Present on a wire whose client protocol is
   * chunk-shaped end to end (`chat` and, since the relay lifecycle hooks,
   * `responses`); a surface without it keeps the buffered `encodeStream` path
   * even when its upstream could stream, because the pipeline only offers a
   * relay when the surface can encode chunks.
   */
  encodeChunk?(event: StreamEvent, ctx: ChatChunkContext): string | null;
  /** Runs BEFORE the first response byte on the buffered transport (responses: RespStore.append). */
  afterResult?(result: ExecutionResult, state: unknown): void;
  /**
   * Inbound contract for the protocol-native chain snapshot: whether this
   * request's response is retained and whether it continues a Responses
   * `previous_response_id` chain (owned by resp-store, not native-chain).
   */
  nativeChainPolicy?(state: unknown): { retention?: boolean; previousResponseId?: boolean };
  /**
   * Relay lifecycle for a wire that is NOT chat-chunk shaped but can still
   * forward upstream chunks. `streamStart` frames flush with the first byte;
   * `streamEnd` frames close the turn once the accumulated result exists.
   *
   * A surface with `afterResult` may only be handed a relay when it ALSO has
   * `streamStart`: the hook's state must be pre-minted at parse time so the
   * opening frame carries ids that `afterResult` will later persist. Wires
   * without a lifecycle keep the buffered SSE path untouched.
   */
  streamStart?(state: unknown, ctx: ChatChunkContext): string[];
  streamEnd?(result: ExecutionResult, state: unknown, ctx: ChatChunkContext): string[];
  /**
   * Optional per-attempt encoder reset invoked before a new candidate starts
   * streaming (only while the stream has NOT yet committed any wire bytes).
   * Prevents zero-byte events from a failed earlier candidate from leaking
   * state (sequence numbers, emitted item/signature keys, response ids,
   * deferred usage) into the next failover candidate.
   */
  resetStreamState?(state: unknown): void;
  /**
   * Optional in-band failure frame for an ALREADY COMMITTED SSE response
   * (headers and at least one chunk are on the wire, so no second HTTP
   * response and no retry is legal — ADR-0008 §1).
   *
   * Contract: return a frame to emit it (the pipeline writes it, then
   * `endSse`); return `null` to keep the bare close for failures this wire
   * cannot express. A throw is caught and logged, and `endSse` still runs
   * exactly once — a surface must never close the turn itself.
   */
  streamError?(err: unknown, state?: unknown): string | null;
  errorBody(status: number, message: string, code?: string): unknown;
  executionError(err: unknown): { status: number; body: unknown };
}

/**
 * Decision-protocol surface (/v1/systemone): single-shot JSON, capture
 * `true` like the chat family — the pipeline only emits when
 * `requestCapture.enabled` (the single master, default OFF — the privacy
 * opt-in) is true, and emission lives after
 * every gate. A captured surface request is FULL-CHAIN: client exchange
 * plus the upstream transport (the native vendor passthrough or the synthesized
 * conversion call, per the model's resolved wire — ADR-0008 §7;
 * no purpose tag — unambiguous within its own turn). FinOps/trace stay
 * excluded; the default-off path is
 * pinned zero-event by ingress-proxy-systemone.test.ts.
 */
export interface DecisionSurface {
  readonly wire: 'systemone';
  readonly exec: 'decision-pipeline';
  readonly capture: true;
  readonly routePath: '/v1/systemone';
  /** Wider than routePath on purpose — MITM path detection stays tiered. */
  readonly detectSuffix: '/systemone';
  errorBody(status: number, message: string, code?: string): unknown;
}

export type ProtocolSurface = ChatSurface | DecisionSurface;
