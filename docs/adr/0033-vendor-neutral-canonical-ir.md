# ADR-0033 — A vendor-neutral canonical IR between protocol surfaces and wires

- Status: Accepted (implemented)
- Date: 2026-11-18; completed 2026-11-19
- Supersedes: the "canonical chat chain" wording of ADR-0008 §9

## Context

ADR-0008 standardized every conversion on `ChatCompletionRequest`. That was a
pragmatic bridge, not a neutral model: chat has no typed items, no item
lifecycle, no signed reasoning, no multi-part tool results, and no neutral
cache-control object. The old chain consequently dropped Anthropic documents,
signed/redacted thinking and multimodal tool results, flattened Responses typed
items, and needed carrier-specific patches on a Chat-shaped intermediate.

A gateway whose product is conversion cannot use one vendor's API shape as its
semantic model. The model must sit above all of them.

## Decision

1. **Canonical IR is the single semantic model.** It lives in
   `backend/src/ir/` and uses item semantics rather than Chat message semantics:
   - `instructions` is first-class and separate from conversation `input[]`;
   - typed `input[]` / `output[]` items (`message`, `tool_call`, `tool_result`,
     `reasoning`, `item_reference`, `extension`) preserve item ids, status and
     ordering;
   - typed content parts (`text`, `image`, `file`, `audio`, `refusal`,
     `extension`) preserve media sources, citations, signatures and cache
     breakpoints;
   - tools are a typed union: `function`, `custom`, `builtin` and `extension`;
     `tool_choice` includes Responses `allowed_tools`;
   - tool calls keep both item `id` and correlation `callId`; on the response
     plane, malformed argument JSON fails at a target that requires an object
     (`anthropic-messages`, `google-gemini`) instead of being rewritten into
     fabricated executable arguments, while historical request-plane replay on
     object-typed wires (`ir/adapters/tool-arguments.ts`) losslessly unwraps
     double-encoded JSON objects and deterministically wraps remaining
     non-object payloads (`{ input: raw }` for Responses `custom_tool_call`,
     `{ raw }` otherwise) so cross-model switching and error-recovery histories
     stay cache-stable and never deadlock with a gate/encoder divergence (ADR-0054 §4).
     Carriers without item ids (Chat, Anthropic, Gemini) put the tool-call id in
     both slots, and the Responses wire rejects a `function_call` / `custom_tool_call`
     item id that does not start with `fc_` / `ctc_` ("Expected an ID that begins
     with 'fc'", param `input[n].id`). The Responses adapters therefore derive the
     item id from the incoming tool-call id deterministically
     (`responsesToolItemId`); `call_id` keeps the string it was given whenever it is
     already inside its own field budget AND the shared id charset `[A-Za-z0-9_-]`
     (the shape and the length are two rules, and a charset-only test would let a
     120-character id through), and is otherwise replaced by a deterministic
     `call_`-prefixed SHA-256 digest (`responsesCallId`, budget
     `RESPONSES_CALL_ID_MAX_LEN`) because upstream Responses APIs field-validate that
     string's length and answer 400 on an over-long one — a client id arriving from
     another carrier (chat owns `tool_calls[].id`, and a plugin agent loop re-injects
     the id a PREVIOUS upstream minted) is not ours to shape. Neither derivation may
     sanitize or truncate the ORIGINAL: the same history must yield the same id on
     every turn, or the replayed prompt prefix turns over and the upstream prompt
     cache misses, and two ids that share a prefix must never merge onto one
     correlation id. The projection exists on the OUTBOUND REQUEST ONLY, on the
     `call_id` field —
     canonical state, the session store a `store: true` chain replays, and the recorded
     canonical response
     keep the original id (the archive of the UPSTREAM request records what was actually
     sent, which is the rendered form), because a digest handed back to a client would meet the
     original in the next turn's history, pair as an orphan, and let pairing repair
     overwrite the client's real tool result with a synthetic "cancelled" placeholder.
     Buffered and streamed encoders share both derivations so an emitted item never
     changes id between `output_item.added` and the terminal response, and an item id that
     already carries its item-type prefix passes through unchanged;
     A tool call whose upstream supplied NO id (a lenient OpenAI-compatible server returns
     `tool_calls[]` without one) is given ONE minted anchor that fills both its item id and
     its `call_id`: never the digest of an empty string — that is a CONSTANT, so every
     unlabelled call in one response collapsed onto a single item id a client cannot tell
     apart — and never an empty `call_id`, which no reply can name and which the request-side
     budget then refuses when the client replays it. The mint's prefix follows the item
     TYPE (`fc_` / `ctc_` for a tool call, `msg_` / `rs_` / `item_` for the rest), an
     `extension` item's name is read from its own payload before anything is minted so the
     buffered and streamed paths cannot disagree, and the extension passthrough is a COPY —
     writing a minted name into the payload would stamp it into the recorded upstream item;
     the anchor is minted in CANONICAL state by the reader, from ONE namespace shared by every
     adapter (`ir/tool-identity.ts`), because canonical state is what the session store records,
     what capture archives and what every carrier renders from — a name invented later, at
     wire-render time, would leave the stored turn unnamed and the next turn of a `store: true`
     chain would be refused by this gateway's own gate. A stream path reads one item MORE THAN
     ONCE (`output_item.added`, then `output_item.done`, and the accumulator lets the later frame
     replace the earlier one), so an inbound stream decoder remembers the name it minted for that
     output index; without that memo the anchor handed to the client mid-stream is not the anchor
     its tool result pairs against. Minting lives on the RESPONSE plane only: the request plane
     copies the name the client wrote, empty or not, because a harness resends its whole history
     every turn and a name invented while reading it changes the outbound prefix bytes on each
     resend — the same cache gate above. A correlation named by NOTHING is therefore refused at
     the outbound gate (`tool_call_id`) rather than renamed;
   - reasoning text, summary parts, signatures and encrypted content are
     distinct fields — text is never relabelled as a summary;
   - generation, structured-output, reasoning, cache, stateful-request and
     attribution controls have explicit canonical fields;
   - usage retains cached input, cache writes, reasoning, audio and prediction
     token breakdowns;
   - streaming uses a vendor-neutral item lifecycle (`StreamEvent`), including
     text/refusal/reasoning/summary completion and terminal status events.

2. **Every northbound surface parses directly into IR.** Chat Completions,
   Responses, Anthropic Messages and path-addressed Gemini `generateContent`
   retain their external wire contracts. Gemini is also an OUTBOUND provider
   protocol. System One remains a separate decision protocol, not a chat item
   model.

3. **Every southbound provider consumes and returns IR.** OpenAI Chat, OpenAI
   Responses, Anthropic Messages and Gemini `generateContent` have independent
   adapters. The orchestrator, router, session history, RespStore, usage
   accounting and surface encoders never require a Chat intermediate.

   Chat remains only at explicit boundaries: the Chat surface/provider adapter,
   the versioned plugin Chat contract, the external Headroom API, legacy disk
   migration, and tests that deliberately exercise those boundaries.

   Physical layout matches that rule: vendor-neutral stream helpers live in
   `ir/stream.ts` (`createEventAccumulator`, `canonicalResponseToEvents`); Chat
   SSE codecs live in `ir/adapters/openai-chat-stream.ts` beside `adapters/openai-chat.ts`.
   Endpoint-scoped tool-markup recovery (ADR-0034) lives under `providers/`,
   not in the IR core.

4. **Vendor knowledge is namespaced and loss is visible.** Carrier-owned data
   lives in `VendorBag` or an `extension` item/part. Same-carrier conversion may
   replay it. A foreign opaque item, unsupported media source, tool kind,
   citation, signature or cache control throws `IrUnsupportedError` and maps to
   `400 unsupported_parameter`; it is never blanked or JSON-stringified into a
   different meaning. Gemini grounding/logprob response metadata is retained as
   opaque extension output until a faithful target mapping exists.
   Explicit Gemini `safetySettings`, `thinkingConfig.includeThoughts`,
   `imageConfig`, and non-trivial `speechConfig` travel in the request's Gemini
   vendor data. The Gemini wire replays them for buffered and streaming requests,
   including a thought-output choice supplied without a thinking budget.
   `thinkingConfig.includeThoughts` is an OUTPUT-SHAPING preference (it selects
   whether the response shows thought summaries, never prompt content): foreign
   wires drop it at the portable boundary (`gemini.include_thoughts`), and the
   Gemini surface still renders upstream reasoning as thought parts. Other
   Gemini controls refuse on foreign wires (`safety_settings`, `image_config`,
   `speech_config`); only a bare
   `speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName` bridges losslessly
   through `audioOutput.voice` to audio-capable Chat. Unknown
   `responseModalities` entries refuse with `output_modality`, and
   `responseLogprobs` / `logprobs` map onto canonical `logprobs` / `topLogprobs`
   (refused where the target wire has no slot).

5. **One capability gate runs before payload rendering.** Each southbound
   adapter calls `assertCanonicalRequestSupported` against the executable
   matrix in `ir/capabilities.ts`. The matrix covers content and source kinds,
   tools, structured output, reasoning, tool-result error status, state,
   generation, attribution and cache breakpoints. Client-only `stream_options`
   is consumed by the northbound Chat encoder and is not misreported as an
   upstream capability. A portable Chat wire is NOT a capability of that
   matrix: its canonical request is projected at ONE shared portable-Chat
   boundary (`degradePortableChatRequest(ir, protocol)` in
   `ir/portable-chat-compat.ts`, applied by the `openai-chat`, Responses,
   Anthropic and Gemini executors, the compressor, the plugin Chat bridge and
   the dial-wire scan) before the SAME strict gate runs. That boundary is
   target-aware: it folds a reasoning item's `summary` into the item text a wire
   without structured summaries already renders (prompt-bearing content is
   folded, NEVER dropped), keeps target-native controls and tool kinds, and
   drops output-shaping preferences the target cannot carry (`text.verbosity`,
   `reasoning.summary`, `reasoning.include`, the Responses `include` list, and
   Gemini `thinkingConfig.includeThoughts` on every non-Gemini wire). Every
   other unrepresentable feature still fails visibly, so the portable boundary
   never widens the four core protocols or the canonical IR.

6. **Payloads are explicit whitelists.** No provider spreads a client request
   into an upstream body. Generic OpenAI-compatible Chat still strips
   carrier-only cache markers at its boundary, as required by the cache
   integrity gate; this is a deliberate adapter policy, not a second canonical
   model or a growing cross-protocol conversion chain.

7. **Streaming capabilities are honest.** All four built-in providers — OpenAI
   Chat, Responses, Anthropic and Gemini — decode native upstream SSE into IR
   events. A JSON upstream response remains a supported fallback and is expanded
   through the same canonical event and terminal-status semantics as a buffered
   call. The client and upstream streaming axes are independent: a JSON client
   may drain native upstream SSE into one response, while an SSE client may
   receive events synthesized from a buffered upstream call. Responses item ids
   allocated while streaming are reused by item-completion events and the
   terminal response.

8. **Conversion work and buffering are bounded.** Each boundary parses or renders
   once; streaming relays events incrementally. One unterminated SSE frame and
   accumulated semantic text are each capped at 32 MiB, raw streamed-upstream
   capture is capped at 256 KiB independently of semantic deltas, and client
   writes await drain instead of building an unbounded slow-client queue. Early
   iterator exit cancels the upstream body; normal client disconnect accounting
   still drains terminal usage. No all-pairs converter matrix or repeated Chat
   round-trip remains in the core path. The conformance and resource suites
   cover long context, high-frequency deltas, oversized frames, cancellation,
   timeout and backpressure; `bun run bench:ir` records machine-specific latency
   and heap measurements without a fragile universal timing threshold.

## Naming

- **Protocol id = wire id** (stored, console, plugin manifest `protocol`,
  internal executor key — ONE vocabulary, ADR amendment 2026-11-19 / 2026-11-20):
  `openai-chat`, `openai-responses`, `anthropic-messages`,
  `google-gemini`, `systemone`, plus any protocol id a model-service plugin
  declares (bare protocol name, never an SDK npm package). A `WireKind` value
  IS its protocol id — there is no second "short wire" spelling. The plugin
  half of this list is DERIVED from the loaded plugin manifests, not enumerated
  here — see below.
- **Legacy input aliases** (read-only, never emitted): the retired ids
  `openai-compatible` / `openai` / `responses` / `anthropic` / `google` and inbound surfaces
  `chat` / `responses` are normalized by `providers/protocol.ts` at every read
  boundary (`wireFor`, `protocolForWire`, probe, dispatch traces, `trace/persist.ts` replay), so archives
  and defs authored before the rename keep routing and display identically.
  No stored data is rewritten.
- **Unambiguous display** (ADR amendment 2026-11-20): the console renders the
  full canonical ids (`openai-chat`, `openai-responses`, `anthropic-messages`,
  `google-gemini`, `systemone`) everywhere — badges, tooltips, and editing forms —
  eliminating any ambiguity with short names (`chat`/`responses`/`messages`).
- **IR types**: `CanonicalRequest`, `CanonicalResponse`, `InputItem`,
  `OutputItem`, `StreamEvent`.

> Amended 2026-11-20: renamed `openai-compatible` to `openai-chat` so every
> built-in protocol follows the `<vendor>-<api>` naming shape (`openai-chat`,
> `openai-responses`, `anthropic-messages`, `google-gemini`), and dropped the
> short badge alias table (`chat`/`responses`/`messages`/`gemini`) so console
> badges are unambiguous; `openai-compatible` remains a read-only input alias.

## Amendment (2026-12) — the wire vocabulary is registry-driven

The plugin host is the ONE authority on which wires exist: a model-service
manifest declares `wires: []`, and `getModelServicePlugin(wire)` matches a
loaded plugin's `PluginView.wires`. Everywhere that used to answer "is this a
plugin protocol?" by naming vendors was wrong in the same way — a plugin
protocol nobody named fell through to the OpenAI-compatible chat wire and the
resulting `400` was blamed on the upstream.

- `backend/src/providers/plugin-wires.ts` is the bridge: the host PUSHES the
  claimed wire set at the tail of every registry rebuild (`claimPluginWires`),
  every decision point ASKS (`isPluginWire`). No core file enumerates a plugin
  protocol; a new plugin protocol needs no core edit.
- Consumers and what they now derive: `wireFor` (`providers/wire.ts`) resolves a
  plugin wire to itself and only after the core shapes (a plugin never annexes a
  core wire); `DispatchingProvider` (`providers/executors/dispatch.ts`) and
  `ProviderRegistry` (`providers/registry.ts`) build the plugin executor from the
  registry and leave the wire UNSET when the plugin is absent, so dispatch fails
  by wire id instead of routing to a chat executor; the console vocabulary
  (`providers/vocabulary.ts`) appends plugin wires only while an installed plugin
  claims them; `CLIENT_PACKAGE_FALLBACK` (`opencode/credentials/def-materialize.ts`)
  substitutes `openai-chat` for EVERY plugin wire (a vendored transport has
  no client SDK segment by definition) instead of listing vendors.
- `WireKind` / `ProbeKind` / `ProviderConfig.type` / `ModelRegistration.wire` are
  therefore open: core literals for readers, plugin ids as `string & {}`. A
  closed enum here is a drift twin of the plugin registry.
- Bootstrap floor: `NATIVE_WIRES` in `plugin-wires.ts` (`qoder`, `workbuddy`) is
  an IDENTITY list, not a dispatch table — an OCR-native protocol id IS its own
  wire and a def carrying one must resolve to it even while the plugin is absent
  (the def may predate the install; the wire is decided at boot, long before a
  missing executor could raise its own error).

## Implementation state

- The core execution and observation path is IR-only; the old route-level Chat
  converter libraries and Chat chunk accumulator are deleted.
- Responses continuation nodes store canonical input/output items (`v: 2`);
  Chat conversion exists only when replaying legacy recovery records.
- `backend/tests/ir/ir-conformance.test.ts` pins cross-protocol ordering, tool and
  media fidelity, reasoning, cache controls, usage, explicit failures, stream
  lifecycle/id stability and bounded conversion work.
- `backend/tests/ir/ir-matrix.test.ts` executes 16 request, 16 buffered-response,
  64 streaming and 9 posture combinations. Golden sanitized stream fixtures,
  compression/cache integrity and resource-boundary suites are listed in
  `docs/design/protocol-matrix.md`.
- `bun run test:live` is the explicit opt-in real-account contract entry point;
  it is excluded from the hermetic suite and skipped setup is never evidence of
  provider compatibility. `bun run bench:ir` supplies the local performance baseline.
- ADR-0008 §9 now states the IR invariants instead of a canonical Chat chain.

## Consequences

- More explicit types and adapters replace implicit loss and pair-wise patches.
- Every new carrier must declare capabilities and pass the conformance corpus.
- “Buffered upstream with synthesized client SSE” is not described as native
  provider streaming.
- Unsupported vendor dialects are not silently accepted: a faithful mapping must
  be implemented, or the conversion must fail visibly.

## Amendment — prefer-native southbound dial from `protocols[]`

OCR-owned models carry `protocols: string[]` (ADR-0010). Northbound conversion into Canonical IR is unchanged. Southbound dial selection is request-scoped:

1. Resolve the model's ordered protocol set (model override → catalog model → provider def → catalog provider).
2. If the inbound surface protocol id is in that set, dial it (same-carrier fidelity; no cross-wire conversion loss for that attempt).
3. Otherwise try each remaining id in declaration order; the first wire for which `assertCanonicalRequestSupported` admits the request wins (capability escalate).
   A request replaying a failed tool result (`tool_result.isError`) prefers a
   wire whose `toolResultError` tier is `'field'` before this scan: the
   lossless carrier wins the escalation even when an in-band chat-family wire
   is declared first.
4. If none admit, try the first wire with an unknown verdict. If all refuse, report the refusal for `protocols[0]`.

One attempt still speaks exactly one wire. Multi-protocol is a dial set, not a parallel fan-out. Plugin wires and `systemone` participate when listed; they are never invented by the dialer.

## Amendment — a structural refusal is reported apart from failover

The verdict `assertCanonicalRequestSupported` returns is a fact about the PAIR
(candidate's dialed wire × this request shape). Retrying the same candidate
cannot change it, so the candidate pool treats it differently from a failed
attempt:

- The refused candidate is stood down **without spending a failover slot**: no
  `failoverAttempts` increment, no `failoverPath` entry, no outbound limiter
  slot, and no circuit-breaker probe (the structural check runs before the consuming breaker gate
  precisely so a doomed candidate never burns a half-open trial). A three-member
  combo whose first member's wire cannot carry the request therefore still has
  three attempts' worth of chain left, not two.
- The refusal is recorded on `structuralSkips[]` (`{ model, wire, code, message }`,
  absent when empty) so the trace and the console state WHY a chain member never
  served, instead of leaving it indistinguishable from a member that was never
  reached.
- `failoverPath` keeps its meaning: members that were actually dialed and
  rejected. "Remaining / still available" math subtracts both sets.
- When EVERY candidate is refused structurally, the pool fails with the gate's
  own error — model id, declared `protocols[]`, and the unsupported feature — so
  the client sees the same refusal an attempted dial would have produced. A
  generic "no available models" would hide the actual cause. A later skip
  preserves the last upstream failure when a dial was attempted.
- Two families of refusal stay attempt-bound even though they look structural,
  because a later step of the same attempt removes exactly the offending field:
  `reasoning_signature` (the cross-protocol signature strip runs once the chain
  has failed over) and the cache-breakpoint codes a generic Chat dial strips
  (`carrierExtensions: false`). The scan therefore runs with the dialing
  executor's own strip policy — a wire that strips a marker is not a wire that
  cannot encode the request.
- An UNKNOWN verdict (inbound-match short circuit, plugin/decision wire the
  capability matrix does not describe, or a non-gate throw) never authorises a
  skip: only a typed `IrUnsupportedError` from the gate itself does.
- The console reads the same field off the trace (`execution.structuralSkips`) and
  renders it on the turn's model cell, apart from the failover path: "stood down"
  and "tried and rejected" are different events, and a chain that silently loses a
  member is indistinguishable from a slow one without it.

## Amendment — the declaration order is never re-ordered for fidelity

`pickDialWireDecision` used to run a fidelity pass BEFORE the declaration-order
scan: a request replaying a failed tool result (`tool_result.isError`) preferred a
wire whose error tier is the lossless `field`, so opening the in-band Chat tier
could not silently demote traffic a declared Anthropic wire would have carried
losslessly. That pass is removed. It bought nothing the scan did not already buy
and it cost the prefix cache:

- It overrode a wire that ADMITTED the request. The tier is a degenerate
  preference, not a refusal: Chat answers `toolResultError: 'inband'` and renders
  the `[tool error] ` marker, so the request was servable on the wire the
  operator declared first — and it was moved anyway.
- The property flips mid-session. One failed tool call re-ordered the dial set
  for that turn; the next turn replays a history without the marker and the order
  snaps back. Every prompt byte after the history's first difference changes both
  times, so a session that was hitting its prefix cache cold-starts it twice for
  no gain.
- "Rescue" already has a home: the scan skips a REFUSING wire and keeps going. A
  chain that reaches an error-carrying wire therefore still lands on it, while a
  chain whose first wire admits the request never moves. `field` is reached
  exactly when it is the only tier left, which is the moment it is worth
  something.

The rule this leaves is the one that was always implied: **a wire is chosen by
what it CANNOT do, never by what it does better.** Declared order is the routing
contract; fidelity decides only whether a member is skipped. Once the refusal
ledger (ADR-0054) moves `openai-responses` off `toolResultError: 'none'`, no core
wire refuses an error-marked tool result at all, and the skip path exists purely
for genuine structural gaps.

## Amendment — portable Chat drops non-function tool definitions (2026-12-18)

Responses clients such as Codex and ChatGPT Desktop send hosted/builtin tools
(`web_search`) and custom freeform tools (`apply_patch`) on every turn. A
model whose only wire is the portable `openai-chat` contract used to fail the
whole turn at the gate with `400 unsupported_parameter`. The portable Chat
boundary now has ONE shared degradation rule (`ir/portable-chat-compat.ts`,
`degradePortableChatTools`), applied by the `openai-chat` executor, the plugin
Chat bridge and the dial-wire scan: builtin and custom tool DEFINITIONS are
dropped, function tools and their schemas survive, `tool_choice` references to
a dropped tool are removed (and a choice left with no tools is dropped), and
the canonical request — capture, history, session state — is untouched. The
loss is counted on `trace.request.droppedToolDefs` and named on
`trace.request.droppedTools` (`DroppedToolDef[]`: `{ type: 'builtin' | 'custom',
name }`), so a successful response never hides the loss. Session aggregates
carry `droppedToolDefs`, `droppedToolTurns` and a per-tool grouped
`droppedTools` list; the console surfaces the count and tool names on session
rows, cards, the session summary and each request row in session observation.

The strict gate itself is not widened: `assertCanonicalRequestSupported` and
the direct `irToChatRequest` adapter still refuse builtin/custom tools on
`openai-chat`. Degradation is a boundary policy, like the plugin compat fold,
not a capability of the protocol matrix. Dial selection still runs its strict
admission pass first, so a model that also declares a wire which can carry the
request (`openai-responses`) keeps serving it; degraded chat is chosen only
when no declared wire strictly admits the request. Foreign extension tool
definitions, signed reasoning and cache markers remain explicit refusals. This
is a deliberate, narrow exception to point 4's "never blanked" rule for tool
definitions on the portable Chat boundary: the upstream cannot represent those
tool kinds at all, dropping them lets ordinary function tools and the
conversation continue, and the trace records what was lost.

## Amendment — the Chat surface strips signed items on the output direction (2026-12-20)

A chat-surface client served by a responses-wire model died mid-stream with
`400 unsupported_parameter: Signed or encrypted reasoning replay` as soon as
the upstream emitted a reasoning item carrying an opaque `signature` /
`encrypted` blob (or a signed tool call). The tokens are dead weight on this
wire BY CONSTRUCTION: the request-direction gate refuses the same fields, so a
chat client can never replay them — killing an otherwise perfect answer over
data the client cannot use is the worse failure.

The chat surface boundary (`surfaces/chat.ts`, via
`stripSignedOutputItemsForChat` / `stripSignedResponseForChat` in
`ir/portable-chat-compat.ts`) now strips the opaque field on the OUTPUT
direction only: reasoning text/summary keep flowing as `reasoning_content`, a
signed tool call keeps its name and arguments, and an opaque-only reasoning
item with nothing renderable is dropped. The canonical response is copied,
never mutated — capture, history and same-provider replay keep the signatures
intact (prompt integrity). The loss is never silent: the count rides
`ExecutionResult.strippedSignatures`, `trace.execution.strippedSignatures` and
the `X-OCR-Stripped-Signatures` header (buffered reply and the trailing
`ocr-summary` frame alike). Session aggregates mirror it as
`strippedSignatures` / `strippedSignatureTurns`, and the session console
renders a row when a turn stripped one.

What stays strict, deliberately: the REQUEST direction (a client replaying a
signature to a chat wire is still refused with `reasoning_signature`), the raw
`ChatEventEncoder` / `irToChatResponse` gates (the stripping happens before
them, at the surface), and every other unrepresentable output feature. This
supersedes the output-direction half of the 2026-12-18 amendment's closing
sentence — "signed reasoning" remains an explicit refusal on the request
direction only.

## Amendment — reasoning summaries fold on the portable Chat boundary, both directions (2026-12-21)

A Responses-surface client (Codex) served by a model whose only declared wire
is `openai-chat` (e.g. `deepseek/deepseek-flash`) failed the whole turn with
`400 unsupported_parameter: Unsupported on outbound protocol 'openai-chat':
Structured reasoning summaries` as soon as the conversation history replayed a
`reasoning` item carrying a `summary[]` array — the same fold the plugin Chat
bridge already performed, missing on the built-in executor path, so a session
could never recover on its own.

The shared portable-Chat boundary (`ir/portable-chat-compat.ts`) now owns that
projection for BOTH paths: `degradePortableChatRequest` folds a reasoning
item's `summary[]` into the item text (one deterministic `\n` join,
`REASONING_PART_JOIN`, the slot the Chat wire renders as `reasoning_content`), drops `include`,
`text.verbosity`, `reasoning.summary` and `reasoning.include`, and runs the
existing non-function tool degradation. The dial-wire scan keeps the strict
pass first and gives the portable wires one second chance
(`admitsAfterPortableProjection`): a model declaring a wire that strictly
admits the request (`openai-responses`) still wins, and a plugin wire keeps
its own boundary. The canonical request (capture, history, session state) is
never mutated.

On the OUTPUT direction, `foldReasoningSummaryResponse` /
`foldReasoningSummaryEvent` fold a reasoning item's `summary` into the
reasoning text at the chat and Anthropic surfaces before the existing signed-
item stripping runs (the Responses surface renders summaries natively and is
untouched) — a summary-only reasoning item becomes ordinary
`reasoning_content` / `thinking`, never an in-band error.

The loss is counted: `trace.request.foldedReasoningSummaries`, and session
aggregates `foldedReasoningSummaries` / `foldedReasoningSummaryTurns`. The
gate is NOT widened: `capabilities.ts`, `validate.ts` and
`irToChatRequest` still refuse `reasoning.summary` and every other
unrepresentable feature; signed/encrypted reasoning replay remains an
explicit refusal on the portable request direction.

## Amendment — max output tokens clamp to the target model's catalog limit (2026-12-21)

A client asks with its own model row's budget: the Antigravity gateway plugin
forwards `gemini-4-neon-high`'s `maxOutputTokens = 262144`, the tier resolves
to a physical model whose catalog row declares `limit.output = 131072`, and
the upstream rejects the whole turn with `400 ... Range of max_tokens should
be [1, 131072]` instead of serving a shorter answer. `limit.output` now rides
the model registration as `ModelRegistration.maxOutputTokens`
(`providers/boot-direct.ts` reads `catModel.limit.output`, falling back to the
provider def's `limit.output`), and one shared helper
(`ir/generation-limit.ts:clampMaxOutputTokens`) lowers
`generation.maxOutputTokens` to the candidate's declared limit when the ask is
larger. It is applied at BOTH the orchestrator's per-candidate dispatch (before
any context-budget derivation so every derived request, the compaction reserve
and the effort ladder inherit the clamped ask) AND the provider registry's
execute entry — the single chokepoint every dial passes through — so SystemOne
decision calls and any direct execution are covered too. It only ever lowers:
an ask within the limit, or a model whose catalog row declares no
`limit.output`, leaves the request byte-identical.

The bound is enforced on every wire that can re-raise the ask: the Anthropic
adapter clamps `max_tokens` (including the thinking `budget + 1024` headroom;
when the client omits `max_tokens`, it uses the served model's declared
`limit.output` first and falls back to 4096 only when the registration declares
no output limit, so a client omission is never silently capped at 4096 below a
larger model capacity; the Anthropic inbound adapter likewise leaves a missing
`max_tokens` absent from canonical IR rather than inventing a limit that would
pollute cross-protocol routing. The adapter shrinks `thinking.budget_tokens`
with the cap and drops thinking when the cap cannot fit Anthropic's 1024-token
floor), and the
OpenAI-Chat executor clamps operator `body` overrides (`max_tokens` /
`max_completion_tokens`) after they merge. The clamp is visible rather than
silent: `trace.request.maxOutputTokensClamped = { requested, applied }` records
the clamp when one happened and is absent otherwise (optional trace field, no
schema bump, no response header). This is a bound to the model's OWN declared
capacity — the ceiling the client already sees in the projected catalog — not
a dropped parameter; the strict capability gate and the
`400 unsupported_parameter` refusal surface are untouched.

The Anthropic thinking fit is ONE pure helper
(`ir/generation-limit.ts:fitAnthropicMaxTokens`) shared by the adapter and the
trace, so the reported fit can never drift from the wire bytes: when the cap
shrinks or drops `thinking.budget_tokens`, `trace.request.thinkingBudgetAdjusted
= { requested, applied?, dropped }` records it independently of
`maxOutputTokensClamped` (both can occur on the same request). The projected
catalog (`surfaces/gateway-catalog.ts`, `providers/virtual-meta.ts`) publishes
the effective output cap with the registration's `maxOutputTokens` taking
precedence over the catalog `limit.output` (concrete ids as well as tier/auto
and combo envelopes), and `registrySignature` includes `maxOutputTokens` so a
cap change rebuilds the projection.

## Amendment — opaque signatures carry the issuer that minted them (2026-12-21)

The `signature` field of a reasoning item, and of a tool call, is not one
thing: it is four mutually unreadable opaque formats (Anthropic's thinking
signature, Gemini's `thoughtSignature`, plus `encrypted` holding either
Anthropic's redacted blob or OpenAI's `encrypted_content`). Until now the IR
kept only the bytes and the field name, so each boundary guessed provenance
from the field name alone. That guess is wrong in both directions: an
Anthropic signature was echoed to Gemini as a `thoughtSignature`, an
Anthropic redacted blob was sent to Responses as `encrypted_content`, and an
OpenAI blob was rendered back as an Anthropic `redacted_thinking` block.

- `SignatureIssuer = 'anthropic' | 'openai' | 'google'` joins `ProtocolId` in
  `ir/types.ts`, and `ReasoningItem.issuer?` / `ToolCallItem.issuer?` carry
  it. The three replayable protocols map to their issuer in
  `ir/signature-issuer.ts` (`PROTOCOL_ISSUER`, `signatureIssuerOf`).
- Ingress stamps the issuer **only when opaque bytes are actually present**.
  A bare `thinking` block, or a reasoning item with neither `signature` nor
  `encrypted`, states no provenance and gets no issuer. Absent issuer = unknown
  provenance: the older field-name rules (Anthropic `signature` on Responses,
  `encrypted` on Gemini) still decide alone, so recorded history and
  hand-built canonical state keep working.
- The request gate refuses any **stated** mismatch before the encoder runs:
  - `ir/validate.ts` reports `reasoning_signature` or `tool_call_signature` with
  the hint from `foreignSignatureMessage` (`<issuer> signature is not
  replayable to <protocol>`). The issuer rule itself adds no flag (a signature's
  issuer is provenance): the later 2026-12-22 amendment adds
  `capabilities.toolCallSignature` because `reasoningSignature` describes
  thinking blocks only, not signed tool calls.
- Encoders repeat the check (`reasoningToWire`, `reasoningStart`, the Gemini
  reasoning/tool-call branches, the Responses reasoning/tool-call branches) so
  a caller that skips the gate cannot leak bytes either.
- Northbound paths drop the issuer together with the bytes it belongs to:
  `stripSignedOutputItemsForChat` destructures `issuer` out with `signature`
  and `encrypted`, and the Anthropic-shaped handoff transcript only carries a
  `thinkingSignature` whose issuer is Anthropic (or unknown).
  `session/session-manager.ts` folds the issuer into its serialization keys so
  two formats never collapse into one entry.
- Out of scope here: the **part-level** `signature` (Gemini's `thoughtSignature`
  on a `ContentPart`) carries no issuer. Cross-protocol replay of part-level
  signatures is owned by the native-chain snapshot design (Amendment below,
  ADR-0062); on the direct request direction the field rule
  (`content_signature`, ADR-0033 body) remains the gate.

## Amendment — output-plane issuer stripping and conversion-gate fixes (2026-12-22)

The protocol-conversion gate audit closed four silent gaps on the response and
request planes:

- **Tool-call signatures have their own capability.** `reasoningSignature`
  describes thinking blocks; a signed tool call was previously admitted on
  Anthropic and Responses because those carriers have signed reasoning.
  `capabilities.toolCallSignature` is `true` only for `google-gemini` (its
  `thoughtSignature` on a call). The issuer check still fires first, so a stated
  foreign mismatch keeps `Foreign tool-call signatures`; an own or unknown
  signature on a carrier without the slot fails `Signed tool-call replay`.
- **Anthropic and Responses output planes strip foreign bytes too.**
  `ir/signature-issuer.ts` now owns
  `stripForeignOutputSignatures` / `stripForeignSignatureResponse` /
  `stripForeignSignatureEvent`: a reasoning item whose stated issuer is not the
  serving carrier loses `signature` / `encrypted` / `issuer`, and any
  tool-call signature the carrier cannot carry is stripped. Anthropic drops a
  reasoning item that has nothing renderable left; Responses keeps the empty
  item so streamed and buffered output indices stay identical. The canonical
  response is copied, never mutated (capture/history keep the signatures), and
  `pipeline/orchestrator.ts` counts `strippedSignatures` with the same surface
  rule.
- **Stop reasons map faithfully on both paths.** Anthropic's
  `model_context_window_exceeded` maps to canonical `length` in buffered and
  streamed decoders; Gemini's `BLOCKLIST` / `SPII` / `IMAGE_SAFETY` join the
  content-filter set through one shared `googleFinishReason`; Responses
  preserves a specific `incomplete_details.reason` (e.g.
  `model_context_window_exceeded`) through shared decode/encode helpers
  (`responsesIncompleteReason` / `responseIncompleteDetailReason`) instead of
  collapsing it to `length`; only canonical `length` maps back to
  `max_output_tokens`. The Anthropic output request keeps
  `output_config.format`'s `name`,
  `description` and `strict` alongside `schema`.
- **Strict response formats are gated by carrier.**
  `capabilities.responseFormatStrict` (`false` on `google-gemini`, which has no
  strict slot) makes `text.format.json_schema.strict: true` refuse
  `response_format_strict` before any encoder drops the flag; Chat, Responses
  and Anthropic keep it.

## Amendment — protocol-native chain snapshots (2026-12-22)

Opaque upstream state lost at a cross-protocol boundary (reasoning signatures,
encrypted content, tool-call signatures and any other protocol-native opaque
field) is now carried by protocol-native upstream chain snapshots rather than a
surface-visible anchor bundle. The complete design, persistence and lifecycle
contract lives in [ADR-0062](0062-native-chain-snapshot.md); this amendment
replaces the earlier ad-hoc opaque-field replay with the protocol-native chain
snapshot design.


## Amendment — schema dialect layer across the protocol matrix (2026-12-31)

Canonical IR holds JSON Schema (draft 2020-12); each wire has its own schema
dialect, and `ir/schema-dialect.ts` owns both boundaries for all four surfaces:

- Ingress canonicalization (`canonicalJsonSchema`): every surface canonicalizes
  function tool `parameters`/`input_schema` and the response-format schema
  before it enters IR. Gemini's Schema is the OpenAPI 3.0 subset rendered by
  ProtoJSON — uppercase `type` enum names (`OBJECT` → `object`), int64
  constraints serialized as strings (`"maxItems": "12"` → `12`), and
  OpenAPI-only `nullable` (folded into a JSON Schema type union
  `type: ['string', 'null']`, or a `{ type: 'null' }` union branch under
  `anyOf`/`oneOf`). Only schema keywords are walked; property names and literal
  values (`enum`, `const`, `default`) stay byte-identical, and the pass is
  idempotent on canonical JSON Schema.
- Egress projection (`wireSchemaFor`): OpenAI Chat, OpenAI Responses and
  Anthropic Messages receive canonical JSON Schema untouched; Gemini receives
  its OpenAPI 3.0 schema subset (local `$ref` resolved, null unions folded into
  `nullable`, `const` → `enum`, unsupported keywords dropped).

Outbound wires therefore always receive a schema their validator accepts
(MiniMax's Anthropic endpoint 400s `invalid params (2013)` on uppercase types or
stringified integer constraints); non-schema keys are preserved on JSON Schema
wires (prompt integrity — the gateway never prunes a client's schema).
