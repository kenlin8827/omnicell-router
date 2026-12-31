# Protocol-conversion hard acceptance gates

Five measurable criteria. A conversion that regresses any of them is a bug even
when the request still succeeds — the breach is silent (no client error, no test
failure) and expensive. The two invariants these gates measure — prompt integrity
and cache integrity — are detailed below in `## Prompt integrity` and
`## Cache integrity`.

## 1. Cache is not lost and the cache-hit rate does not drop

Every cache carrier, control and usage field survives the canonical hop (see
`## Cache integrity` below), and the prefix stays
byte-identical and position-stable, so the upstream's cache-hit rate never falls
because of the conversion. A control the target wire cannot use is dropped only
where dropping is free (ADR-0053): a breakpoint on an automatic-prefix-cache
carrier, or a request-level cache key on a carrier with no key-addressed cache
(`anthropic-messages`, `google-gemini`), counted on
`trace.request.droppedCacheMarkers` and byte-identical on the wire. The key stays
native on `openai-chat` / `openai-responses`; lifetimes (`cache_retention`,
`cache_ttl`) and unmodelled controls (`cache.options`) still fail the gate where no
slot exists.

## 2. Compression stays effective

Any compression the gateway applies still reduces the payload while preserving
semantics — never trading compression for a prompt-integrity, tool-definition or
cache-prefix loss.

- Compressible text excludes `cache` / `signature` / annotated / logprobs parts
  (`isCompressibleText` in
  [`compression/compressible.ts`](../../backend/src/compression/compressible.ts));
  rtk, headroom and the context-budget pass share this guard, and an item-level
  cache breakpoint skips the whole item.
  The protected recent tail treats tool results as user-side turns and keeps
  tool-call/result groups on the same side of the boundary.
- Caveman appends and never reorders the existing prefix.
- Headroom projects only the compressible head into a read-only Chat view
  (`buildHeadroomProjection` in
  [`compression/index.ts`](../../backend/src/compression/index.ts)). Only plain
  user/assistant/tool-result text without cache, signature, annotations,
  logprobs, error status or non-text parts is writable; instructions and
  system/developer items are projected for context but never rewritten, and
  opaque state, cache controls, tool metadata and multimodal parts stay
  byte-identical on the canonical candidate. Non-Chat items (`item_reference`,
  extension, compaction) are never sent to the sidecar, and opaque context
  disables the headroom pass.
- Headroom forwards `sessionId` in session mode so older turns replay
  byte-identically; the key uses a stable conversation-root epoch (not the
  per-turn request digest) and is hashed from tenant/session/scope/config
  inputs. Any sidecar error/timeout/malformed reply fails open leaving request
  bytes unchanged.
- Lossy tool summaries are explicitly marked.
- Compression outcomes are observable: `trace.request.compression` records RTK
  bytes/rewrite kinds, headroom token reduction and session-prefix replay,
  caveman level, and `headroomSkippedReason` on fail-open; session aggregation
  sums stage runs, savings and skip reasons so a degraded pass is never hidden
  behind a successful response
  (`backend/tests/pipeline/compression-observability.test.ts`).

## 3. Reasoning / thinking chain is not lost and converts

Every reasoning carrier (`thinking` blocks, reasoning items, reasoning summaries,
`reasoning_content`, signatures / encrypted content) maps across surfaces and
round-trips. An item with no faithful target is refused, never silently dropped,
and signed reasoning replay keeps its refusal rule on the request direction.
Plain reasoning text with no encrypted blob is a faithful Responses
`reasoning_text` item and is replayed on both the buffered and streaming
encoders; dropping it is the DeepSeek thinking-mode continuation 400.
`encrypted_content` rides along when native-chain restore kept it.

## 4. Tool chain is not lost and converts

Tool definitions (`name`, `description`, `parameters`, `strict`), `tool_choice`,
`parallel_tool_calls`, assistant `tool_calls`, tool results, and streamed
tool-call deltas (including markup recovery) survive in both directions. Call and
result ids stay paired end to end; an id or schema the target cannot express is
refused or explicitly mapped, never silently dropped. Historical non-object
`tool_call.arguments` (such as Responses `custom_tool_call` freeform input or
malformed/double-encoded arguments from a prior turn) are normalized on inbound
without double-encoding and projected onto object-typed outbound wires
(`anthropic-messages`, `google-gemini`) via `ir/adapters/tool-arguments.ts`
(lossless unwrap for double-encoded objects; deterministic `{ input: raw }` /
`{ raw }` wrapper otherwise), while fresh response-plane tool calls keep strict
`tool_arguments` validation (ADR-0054 §4). A foreign tool-call signature (Gemini
`thoughtSignature`) is opaque carrier state, not prompt content: on any wire
change the candidate boundary strips it when the target cannot verify it (every
non-Gemini wire, including Chat-shaped plugin wires), while the call name and
arguments stay verbatim and the native Gemini wire keeps the signature.

## 5. Streaming lifecycle matches the buffered path

A streamed request stays streamed (never buffered then replayed) and emits the
same content, reasoning and tool-call deltas, usage and terminal event
(`finish_reason` / `stop_reason`, error) as the buffered path; stop reasons map
faithfully, and mid-stream upstream failure is surfaced, never turned into a
truncated success.

Every error or refusal reaches the client in the CALL surface's own envelope
(`executionError`) — an upstream status is honored only when it is an integer in
400–599 (otherwise the surface's server-error status: 500, or 502
`upstream_error` on Responses), and `IrUnsupportedError` maps to
`unsupported_parameter`. A 429 or 503 terminal that carries a stated wait also
ships `Retry-After` (`max(1, ceil(statedSeconds))`), derived from the upstream
error's parsed `retryAfterSeconds` (via `utils/retry-after.ts`, falling back to
`err.headers['retry-after']`) rather than scraped from message text; no
`RateLimit-*` rides with it (`surfaces/retry-after-headers.ts`). Once a stream
has committed bytes, a failure is delivered in-stream — never as a JSON error
body and never followed by `[DONE]`.

A mid-stream failure keeps the canonical CODE and its wire type on every outbound
wire (classified once in `ir/stream-error-classification.ts`), never flattened
into a generic server-error shape: Anthropic `error.type` and Gemini
`error.status` are derived from the canonical code
(`invalid_request_error` / `rate_limit_error` / `authentication_error` /
`permission_error` / `not_found_error` / `request_too_large` / `overloaded_error` /
`api_error`; `INVALID_ARGUMENT` / `PERMISSION_DENIED` / `NOT_FOUND` /
`RESOURCE_EXHAUSTED` / `UNAUTHENTICATED` / `FAILED_PRECONDITION` / `UNAVAILABLE` /
`DEADLINE_EXCEEDED` / `INTERNAL`), chat as an `{ error: { message, type, code } }`
frame; an unknown code keeps the wire's server-error fallback. Inbound, an
upstream error frame is never folded into an empty chunk (chat
`data: {"error":{…}}` and Gemini `{"error":{…}}` yield the failure, never a
synthetic `response.created`; numeric error codes normalize to strings), and
once a terminal failure frame was emitted the encoder emits nothing further — no
synthesized `finish_reason: content_filter` or `finishReason: OTHER`, and no
`[DONE]` (all three encoders check one `terminal` latch at the top of `encode()`,
and `chatSurface.streamEnd` / `anthropicSurface.streamEnd` /
`responsesSurface.streamEnd` forward `response.failed` with `error` intact). All
four stream decoders (`ChatStreamDecoder`, `AnthropicMessagesStreamDecoder`,
`OpenAIResponsesStreamDecoder`, `GoogleGeminiStreamDecoder`) drop every frame
after `terminalSent` at the top of `push()`. An in-band `status === 'failed'`
response never records breaker success, never binds session credential affinity
or `lastServedDeployment`, and is never persisted to `RespStore`; instead, the
orchestrator classifies `streamErrorHttpStatus(error.code)` and records the
failure on the breaker and failure-events ledger.

## Prompt integrity

The model must see exactly the prompt the client sent:

- Every `system` / `developer` message is preserved. Multiple blocks are JOINED
  (`\n\n`), never overwritten; content-part arrays are flattened to their text,
  never `JSON.stringify`-ed into the prompt (see the system-text join in
  `ir/adapters/anthropic-messages.ts` and `ir/adapters/google-gemini.ts`, and `contentText` in
  `protocols/chat-compat.ts`).
- Tool definitions survive with `strict`, `parameters`, `description`; `tool_choice`,
  `parallel_tool_calls`, `response_format` / `text.format`, history (`tool_calls`,
  tool results, `refusal`, reasoning) all convert. Losing tool definitions collapses
  every agent loop. Schema dialect is one matrix-level layer (`ir/schema-dialect.ts`)
  canonicalized at ingress, not left to the target: every surface canonicalizes
  Gemini's uppercase `type` enum (`OBJECT`, `STRING`, …) to JSON Schema,
  Protobuf-stringified numeric constraints (`"maxItems": "12"`, …) to numbers, and
  OpenAPI `nullable` to a JSON Schema type union (`type: ['string', 'null']`) for
  both tool parameters and response-format schemas; egress projects via
  `wireSchemaFor(schema, protocol)` (JSON Schema wires receive canonical JSON
  Schema, Gemini receives its OpenAPI 3.0 subset), while property names and
  literal values stay byte-identical (each uncanonicalized form reaching an
  Anthropic endpoint is a `400 invalid params`).
- Params with no faithful target representation are rejected with
  `400 unsupported_parameter`, never silently dropped (see
  `IrUnsupportedError` and each surface's `executionError`).
- Regression surface: `backend/tests/surfaces/responses.test.ts`, `providers/provider-tools.test.ts`,
  `surfaces/surface-responses.test.ts`, `providers/anthropic-wire.test.ts`,
  `surfaces/surface-gemini.test.ts`, `ir/chat-compat.test.ts`, `ir/schema-dialect.test.ts`.

## Cache integrity

Cache hits are money, and a lost marker/usage field is invisible:

- Usage accounting maps cached tokens from EVERY carrier to
  `usage.prompt_tokens_details.cached_tokens`: chat (`prompt_tokens_details`),
  Anthropic (`cache_read_input_tokens`), Responses (`input_tokens_details`),
  Gemini (`cachedContentTokenCount`). Add the mapping when adding a carrier.
- Client cache controls survive the canonical hop: Anthropic `cache_control`
  (system message, content parts, tool definitions), Responses `prompt_cache_key`,
  `prompt_cache_retention`, `prompt_cache_options`, `prompt_cache_breakpoint`.
  They live on the canonical types (`CacheControl`, `ChatMessage.cache_control`,
  `ChatMessageContentPart.cache_control` / `prompt_cache_breakpoint`,
  `Tool.function.cache_control`) and are translated, never dropped, by a carrier
  that declares the axis — an Anthropic `cache_control` renders as a Responses
  `prompt_cache_breakpoint` at the SAME position (the content part for a part
  marker, the `function_call` / `function_call_output` / `message` item for an
  item marker — never the previous item's last text part, which caches a shorter
  prefix than the client asked for), a `ttl` or an unknown marker kind is refused
  (`cache_ttl` / `cache_part_breakpoint`), and the design record is ADR-0052. A
  carrier that cannot express the axis refuses by default: see `capabilities.ts`
  `cache`. A wire may instead declare in `cacheDroppable` that dropping a kind is
  provably free (ADR-0053, amended 2026-12-25; `ir/cache-markers.ts` is the only
  place the tier is resolved): the control is then DROPPED — removed from the wire,
  counted on `trace.request.droppedCacheMarkers`, never refused, byte-identical
  output — and never translated. Two cases qualify, per kind: a breakpoint on a
  carrier that caches the whole stable prefix on its own, and a request-level cache
  `key` on a carrier with no key-addressed cache (`anthropic-messages`,
  `google-gemini`). `key` stays `native` on `openai-chat` / `openai-responses`,
  which address cache entries by key, and is never dropped there. A `ttl`/`retention`
  lifetime and unmodelled `options` are never dropped — a lifetime is not a boundary
  hint and its drop is not free — and a kind in neither `cache` nor `cacheDroppable`
  still refuses. The wire declares droppable kinds in `cacheDroppable`, never by
  making `cache` non-empty.
- Carrier-specific cache fields MUST be stripped before reaching a generic
  OpenAI-compatible upstream (`irToChatRequest(..., { carrierExtensions: false })`,
  which sets `stripCarrierExtensions` on `assertCanonicalRequestSupported`) —
  strict servers 400 on unknown fields. The built-in chat provider and the
  plugin chat bridge both pass that flag.
- Prefix stability is part of the gate: system blocks are emitted in a
  deterministic order with a stable joined separator, and a merged system
  message keeps a client-declared breakpoint.
- **Position** is part of the prefix: an instruction the client sent after the
  first user turn stays at its own index on every wire with a mid-conversation slot
  (`openai-chat`, `anthropic-messages`, `openai-responses`), and is folded with
  a documented opt-out (`compatibility.foldMidConversationSystem`) only where the wire
  has ONE prompt slot (`google-gemini` `systemInstruction`). Hoisting a
  turn-scoped rule to the head is silent, irreversible for the rest of the session, and
  was the ADR-0051 defect; `ir/system-placement.ts:planSystemPlacement` is the ONLY
  place the boundary is computed, and a `clear_at` instruction that has already expired
  is withheld on every wire, folded ones included.
- The prefix is MEASURED, never edited. `router/request-traits.ts:prefixBytesOf` reports the
  instruction and tool-definition bytes a request carried onto
  `trace.request.systemPromptBytes` / `toolsSchemaBytes`, and the console turns the session
  aggregate into an advisory past 25 % (bytes ÷ 3.6, always labelled `≈` — the gateway has
  no tokenizer). Pruning unused tool definitions, re-compacting a schema or trimming a
  compaction hand-over note would buy a fraction of a bill already 92 % cached and would
  break both clauses above; those levers belong to the CLIENT (unused MCP servers, skills
  and monitors; context window; compaction rhythm), and they are documented in
  `docs/design/prefix-overhead.md`. The aggregate is a SUM plus a COUNT of the traces that
  reported one, so `0 / 0` means unmeasured, never zero overhead.
- Streaming and buffered paths are ONE accounting plane: the SSE encoder exposes
  the same usage fields as the JSON encoder (Anthropic
  `cache_read_input_tokens` on `message_start`, chat's trailing `usage` frame,
  Responses `input_tokens_details` on the terminal event), and relayed upstream
  chunks forward `usage` intact. A field present on only one path is a bug —
  Claude Code always streams.

## Prompt-integrity details

Request- and output-shape clauses refining `## Prompt integrity` above:

- Generation controls (`max_tokens` / `max_completion_tokens`, `stop`,
  `temperature`, `top_p`, effort / thinking budget per
  [`ir/generation-limit.ts`](../../backend/src/ir/generation-limit.ts)) map
  faithfully or are refused.
- Multimodal content parts (text, image, audio, video, document/file, inline data URLs,
  citations, `document.context`, `source.type: "content"`) survive in order with their types;
  model-level capabilities (`ModelRegistration.modalities` and `compatibility`) gate wire features
  via `resolveEffectiveCapabilities` (ADR-0063), cross-vendor `file_id` references refuse with
  `foreign_file_id`, Anthropic document citation configuration refuses on foreign wires with
  `document_citations`, base64 media payloads count toward stream accumulator limits, and
  base64/media offload uses the ONE table in
  [`ir/media.ts`](../../backend/src/ir/media.ts).
- Gemini native tool-result conversion refuses text following media with `tool_result_order`,
  because its response object precedes its media-only parts and cannot preserve that ordering.
- Gemini request controls stay complete across wires: `safetySettings`, `imageConfig`, and
  non-trivial `speechConfig` refuse on foreign wires (only a bare
  `prebuiltVoiceConfig.voiceName` bridges via `audioOutput.voice`), `includeThoughts` is an
  output-shaping preference replayed on the Gemini wire and projected away on foreign wires
  (`gemini.include_thoughts`), unknown `responseModalities` refuse with `output_modality`, and
  `responseLogprobs` / `logprobs` map onto canonical `logprobs` / `topLogprobs`. On output
  (buffered and streaming alike),
  `MAX_TOKENS` / content-filter stop reasons outrank `tool_calls`, encrypted reasoning is
  refused on both paths, and `blockReason` preserves `responseId` while omitting `candidates`
  only when every candidate output is empty.

## Server-side state mapping

When a protocol pair cannot preserve one of the gates statically, server-side
state mapping (in-memory cache backed by disk persistence, surviving restart) may
carry facts that have no wire slot — tool-definition identity, tool-call / result
id pairings, reasoning signatures / ids (issuer-tagged, see
[`ir/signature-issuer.ts`](../../backend/src/ir/signature-issuer.ts)),
cache-breakpoint positions, compression metadata.

Current homes are:

- the Responses conversation tree
  ([`session/resp-store.ts`](../../backend/src/session/resp-store.ts) — canonical
  input/output nodes, versioned `v` field, bounded node count / age / bytes,
  pinned live chains, fail-open recovery log);
- the session snapshot store
  ([`snapshot/store.ts`](../../backend/src/snapshot/store.ts) — append-only JSONL
  per session under `<env>/snapshots/`, content-addressed media via
  [`ir/media.ts`](../../backend/src/ir/media.ts), retention + total-byte caps,
  fail-open writes);
- the native-chain snapshot store
  ([`native-chain/store.ts`](../../backend/src/native-chain/store.ts) — bounded
  per-principal/session/scope protocol-native upstream chain snapshots under
  `<env>/data/native-chain/`, restoring opaque reasoning, encrypted content and
  tool-call signatures at lossy cross-protocol boundaries through deterministic
  visible-chain alignment; fail-closed alignment, fail-open storage, LRU + TTL +
  byte caps, cascade-deleted with the session; ADR-0062).

Session deletion checks the recovery index and reconciles cold transcript and native-chain
ownership before removing data from these stores. The preview and delete endpoints share
the regression cases in `backend/tests/session/subagent-delete-cascade.test.ts`.

The first and third homes never overlap for one request: a `previous_response_id`
request is carried by the Responses tree (which stores raw, issuer-tagged upstream
output), every other cross-protocol request by the native-chain snapshot
(ADR-0062 §10). Both ship tuned for 100–256+ concurrent sessions (`ops.responsesChain`
and `ops.nativeChain`, 4 GiB disk budgets with bounded resident-memory caps). The
tree's failure is a hard `previous_response_not_found`, so its retention is
session-scoped (never per node), pins up to 256 active chains in memory, evicts
whole sessions least-recently-active first, and protects sessions active within
24 h; the snapshot's failure only rebases. `GET /api/admin/chain-state` exposes both.

Small durable ledgers follow the KV layers of
[ADR-0061](../adr/0061-kv-state-store-layers.md) (`utils/atomic-write.ts`
`renameWithRetry` / `writeFileAtomic`, `kv/json-store.ts`).

It is a bridge, never a substitute for the wire contract:

- a per-session store keys by the gateway session id through the ONE sanitizer
  (`sessionFileName` in
  [`utils/session-file.ts`](../../backend/src/utils/session-file.ts)); never a
  second naming scheme. The Responses chain log is one shared append log
  (`<env>/data/responses-chain.jsonl`) keyed by response node id, with
  `sessionId` carried on each node;
- versioned schema stamped on the data (never a root rename), append-only or
  tmp+rename so a crash cannot corrupt committed records, and a missing/corrupt
  record loads as a miss — never a crash on the hot path;
- bounded (TTL / age + node / byte caps or FIFO caps), and never stores
  credential material;
- deterministic: the same inputs derive the same mapping, so a replay after
  restart produces the same prompt bytes — it never rewrites the prefix it exists
  to preserve.

## Observability

Every fold, refusal and drop a gate allows is recorded on the trace with its code
(e.g. `droppedCacheMarkers`, `foldMidConversationSystem`, the
`ThinkingBudgetAdjustment` report) so a breach is measurable, never invisible.

## Regression surface per gate

- **Cache**:
  [`cache-integrity.test.ts`](../../backend/tests/ir/cache-integrity.test.ts),
  [`cache-dropped.test.ts`](../../backend/tests/ir/cache-dropped.test.ts),
  [`responses-cache.test.ts`](../../backend/tests/ir/responses-cache.test.ts),
  [`dial-wire.test.ts`](../../backend/tests/providers/dial-wire.test.ts),
  [`structural-skip.test.ts`](../../backend/tests/pipeline/structural-skip.test.ts),
  [`encodability-census.test.ts`](../../backend/tests/ir/encodability-census.test.ts),
  [`ir-conformance.test.ts`](../../backend/tests/ir/ir-conformance.test.ts)
- **Compression**:
  [`compression-integrity.test.ts`](../../backend/tests/ir/compression-integrity.test.ts),
  [`context-budget.test.ts`](../../backend/tests/pipeline/context-budget.test.ts)
- **Reasoning**:
  [`surface-gemini.test.ts`](../../backend/tests/surfaces/surface-gemini.test.ts) (explicit safety settings and thought visibility across wires),
  [`signature-issuer.test.ts`](../../backend/tests/ir/signature-issuer.test.ts),
  [`native-chain.test.ts`](../../backend/tests/native-chain/native-chain.test.ts),
  [`native-chain-store.test.ts`](../../backend/tests/native-chain/native-chain-store.test.ts),
  [`native-chain-e2e.test.ts`](../../backend/tests/pipeline/native-chain-e2e.test.ts),
  [`ir-gates.test.ts`](../../backend/tests/ir/ir-gates.test.ts),
  [`model-switch-hardening.test.ts`](../../backend/tests/ir/model-switch-hardening.test.ts)
- **Tool chain**:
  [`provider-tools.test.ts`](../../backend/tests/providers/provider-tools.test.ts),
  [`plugin-chat-boundary.test.ts`](../../backend/tests/providers/plugin-chat-boundary.test.ts),
  [`tool-identity.test.ts`](../../backend/tests/ir/tool-identity.test.ts),
  [`tool-pairing.test.ts`](../../backend/tests/pipeline/tool-pairing.test.ts),
  [`ir-conformance.test.ts`](../../backend/tests/ir/ir-conformance.test.ts),
  [`encodability-census.test.ts`](../../backend/tests/ir/encodability-census.test.ts),
  [`model-switch-hardening.test.ts`](../../backend/tests/ir/model-switch-hardening.test.ts)
- **Streaming**:
  [`streaming-end-to-end.test.ts`](../../backend/tests/surfaces/streaming-end-to-end.test.ts),
  [`streaming-relay.test.ts`](../../backend/tests/surfaces/streaming-relay.test.ts),
  [`stream-error-fidelity.test.ts`](../../backend/tests/ir/stream-error-fidelity.test.ts)
- **Envelopes and placement**:
  [`surface-contract.test.ts`](../../backend/tests/surfaces/surface-contract.test.ts),
  [`retry-after-headers.test.ts`](../../backend/tests/surfaces/retry-after-headers.test.ts),
  [`retry-after-terminal.test.ts`](../../backend/tests/surfaces/retry-after-terminal.test.ts),
  [`system-placement.test.ts`](../../backend/tests/ir/system-placement.test.ts),
  [`generation-limit.test.ts`](../../backend/tests/ir/generation-limit.test.ts),
  [`portable-chat-compat.test.ts`](../../backend/tests/ir/portable-chat-compat.test.ts),
  [`chat-compat.test.ts`](../../backend/tests/ir/chat-compat.test.ts),
  [`multimodal-integrity.test.ts`](../../backend/tests/ir/multimodal-integrity.test.ts),
  [`capability-match.test.ts`](../../backend/tests/router/capability-match.test.ts),
  [`capability-routing.test.ts`](../../backend/tests/pipeline/capability-routing.test.ts)
- **Decision chain (`/v1/systemone`)**:
  [`systemone.test.ts`](../../backend/tests/providers/systemone.test.ts) (`System One: decision candidate chain` — a dead head hands the decision to its successor, a combo or tier alias walks in order, an explicitly named model stays single unless the request opts into `failover`, the chain budget stops the walk instead of hanging the caller, a model the key may not use is never dialled, and an IR refusal such as `context_length_exceeded` is returned instead of laundered through the rest of the chain),
  [`systemone-native-wire.test.ts`](../../backend/tests/providers/systemone-native-wire.test.ts) (the gateway's own chain opt-in never reaches the vendor payload),
  [`systemone-retry-after.test.ts`](../../backend/tests/providers/systemone-retry-after.test.ts) (upstream `Retry-After` survives converted and native System One calls, and chain exhaustion never leaks a wait from a non-retryable error or a deadline timeout),
  [`judge-systemone.test.ts`](../../backend/tests/router/judge-systemone.test.ts) (the routing judge's walk over the same resolver, one budget, per-candidate decision cache)

## Before touching protocol conversion

Before touching protocol conversion, the canonical IR (`backend/src/ir/`), surface↔wire adapters, streaming event lifecycle, or tool-call markup recovery — query ADR-0033 (vendor-neutral canonical IR), ADR-0034 (scoped DeepSeek-v4 / opencode zen markup recovery), `docs/design/protocol-matrix.md`, and this document's acceptance gates. Portable Chat projection is owned by `ir/portable-chat-compat.ts` (`degradePortableChatRequest` — folds a reasoning item's `summary[]` into `text`, drops Responses-only output-shaping controls, degrades non-function tools — applied by the executors, the compressor, the plugin Chat bridge and the dial-wire second chance `admitsAfterPortableProjection`), and the output-direction fold `foldReasoningSummaryResponse` / `foldReasoningSummaryEvent` runs at the chat and Anthropic surfaces before signed-item stripping (ADR-0033 amendment). The strict gate (`capabilities.ts` / `validate.ts`) is never widened, and signed reasoning replay stays a refusal on the request direction. 
