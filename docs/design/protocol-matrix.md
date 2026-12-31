# Canonical IR protocol and execution matrix

Status: implemented for the built-in protocols listed here. The executable tests and `ir/capabilities.ts` are the source of truth; this document explains their dimensions rather than maintaining a second hand-written list of every case.

## 1. Conversion coverage

Northbound: OpenAI Chat Completions (`openai-chat`), OpenAI Responses (`openai-responses`), Anthropic Messages (`anthropic-messages`), and the path-addressed Google Gemini surface (`google-gemini`; route `/v1beta/models/*`, `<model>` single-segment or raw/percent-encoded multi-segment `provider/model`, `:generateContent` / `:streamGenerateContent`, `alt=sse`). Southbound: those same four protocols. Every hop is `client protocol -> Canonical IR -> provider protocol`; responses and streams take the reverse path through the same IR.

| Dimension | Exhaustive set | Cases | Executable proof |
| --- | --- | ---: | --- |
| Request conversion | 4 northbound × 4 southbound | 16 | `backend/tests/ir/ir-matrix.test.ts` |
| Buffered response conversion | 4 southbound × 4 northbound | 16 | `backend/tests/ir/ir-matrix.test.ts` |
| Streaming conversion | 4 client protocols × 4 upstream protocols × 2 client shapes (JSON/SSE) × 2 upstream shapes (buffered/native) | 64 | `backend/tests/ir/ir-matrix.test.ts` |
| Streaming posture | client `allow/deny/always` × upstream `follow/stream/buffered` | 9 | `backend/tests/ir/ir-matrix.test.ts` |
| Native-chain continuity | 4 client protocols × 4 upstream protocols across core, tool-call, instruction, tool-definition and compression matrices | 16 per matrix | `backend/tests/pipeline/native-chain-e2e.test.ts` and `backend/tests/surfaces/surface-gemini.test.ts` |
| Native transport and JSON fallback | four provider implementations | all | `backend/tests/providers/provider-native-streams.test.ts` |
| Sanitized persisted stream corpus | Chat/Responses/Anthropic/Gemini golden JSON | 4 | `backend/tests/ir/ir-golden-fixtures.test.ts` and `backend/tests/fixtures/ir/` |
| Sanitized production-session replay (mid-conversation system) | Anthropic input → Chat/Responses/Anthropic/Gemini, mock only (no provider, no HTTP client) | 9 | `backend/tests/ir/prod-replay-system-placement.test.ts` and `backend/tests/fixtures/ir/prod-mid-system-replay.json` |

The common fixtures contain semantics every target can express: instructions, ordered conversation input, function definitions and calls, tool results, assistant text, terminal status and cached usage. They do not imply every vendor feature is portable. Feature-specific negative cases prove that an unsupported mapping fails explicitly instead of disappearing.

## 2. Capability and fidelity dimensions

`backend/src/ir/capabilities.ts` is the executable feature matrix. `ir-gates.test.ts`, `ir-conformance.test.ts`, `cache-integrity.test.ts` and protocol surface suites cover both positive mappings and rejection paths.

| Dimension | Chat | Responses | Anthropic | Gemini |
| --- | --- | --- | --- | --- |
| Native upstream SSE | Yes | Yes | Yes | Yes |
| Buffered JSON / stream-request JSON fallback | Yes | Yes | Yes | Yes |
| Content parts | text, image, refusal (model-gated `file`, `input_audio`, `audio` output; `VideoPart`/foreign `file_id` skipped) | text, image, file, refusal (model-gated `input_audio`; cross-protocol `image_generation_call`) | text, image, file (`document.context`, `citations`, `source.type: "content"` expanded cross-protocol) | text, image, file, audio, video (inbound + output `inlineData`/`fileData`; `functionResponse.parts` gated by `multimodalToolResult`) |
| Tool definitions | function only (portable) | function, custom, builtin | function | function |
| Structured output | JSON object/schema | JSON object/schema | JSON schema mapping | JSON object/schema |
| Reasoning controls | effort mapping | effort, budget, summary, signatures | budget, signatures | budget, thought signatures |
| Tool-result error status | in-band text prefix (`[tool error] `) | in-band text prefix (`[tool error] `) | `is_error` field | `error` key in `functionResponse` |
| Tool-result content parts | text-only slot: non-text parts degrade in band to `[<kind> omitted]` (lossless-first dial prefers native wire on same model) | native (`input_text` / `input_image` / `input_file`) | native (content blocks) | text-only on legacy models; native `functionResponse.parts` when `compatibility.multimodalToolResult` is true (auto-inferred for `gemini-3*`) |
| Multiple candidates | Yes | No | No | Yes |
| Response annotations | No | Yes | Yes | opaque carrier extension only |
| Request cache controls | key plus carrier-owned breakpoints; generic upstream strips foreign markers | key, retention, options, part/item breakpoint | system/part/tool/item `cache_control`; per-marker `ttl`; request-level retention refused | none advertised |
| Item references / stateful upstream | No | Yes | No | No |

Additional gates cover media source kind, strict tool schemas, **strict response formats** (`responseFormatStrict`; Gemini has no strict slot), allowed tool choice, parallel tool calls, generation fields, verbosity, logprobs, service tier, attribution, metadata, item references and stream options. `toolCallSignature` is true only on Gemini; the issuer rule still rejects foreign tool-call signatures before that capability check. Opaque same-carrier extensions may round-trip; a foreign opaque item/part or an unrepresentable load-bearing feature raises `unsupported_parameter`. The client-visible `error.message` names the feature, the dialed outbound protocol, the model and its declared `protocols[]` when dialed through the registry, and a short fix hint — never a bare "Protocol cannot…" line. No adapter stringifies unknown content into the prompt or silently discards signed reasoning, citations, tool definitions or usage details.

**Portable Chat boundary projection.** Plugin compat and portable-wire portability are not capabilities of the protocol matrix. ONE shared projection (`degradePortableChatRequest` in `ir/portable-chat-compat.ts`) runs at the portable Chat boundary — applied by the `openai-chat` executor, the Anthropic/Gemini executors, the compressor, the plugin Chat bridge (`toPluginChatRequest`) and the dial-wire scan — before the SAME strict gate runs: a reasoning item's `summary` is folded into the item text that already renders into `reasoning_content` / `thinking` (prompt-bearing content is never dropped), output-shaping preferences the portable contract cannot carry (`text.verbosity`, `reasoning.summary`, `reasoning.include`, the Responses `include` list) are dropped instead of failing the request, and builtin/custom tool definitions are dropped while function tools survive. The dial-wire scan keeps the strict admission pass first and gives a portable wire (`openai-chat`, `anthropic-messages`, `google-gemini`) one second chance via `admitsAfterPortableProjection`, so a model that declares a wire strictly admitting the request (e.g. `openai-responses`) still wins. Every other unrepresentable REQUEST feature (foreign extension tool definitions, signed reasoning replay, cache markers) still reaches the gate and fails visibly, so the four core protocols and the canonical IR are never widened. The loss is counted on `trace.request.foldedReasoningSummaries` and the session aggregates `foldedReasoningSummaries` / `foldedReasoningSummaryTurns`. (Signed items and reasoning summaries on the OUTPUT direction are a different story: see the two bullets below.)

**Chat tool kinds.** `openai-chat` advertises **function** tools only. That id is OCR's portable OpenAI-compatible Chat Completions contract (Xiaomi / DeepSeek / Kimi-style endpoints). OpenAI Platform Chat Completions added `type:"custom"` (freeform / Lark-or-regex grammar) in 2025-08; that dialect is **not** part of the generic `openai-chat` wire, because flipping the global matrix would forward OpenAI-only payloads to compat upstreams that reject or filter them. Responses keeps `custom` and `builtin`. The strict gate and adapters still refuse those kinds when called directly. The portable-Chat **boundary** (`degradePortableChatTools`, shared by the `openai-chat` executor, the plugin Chat bridge and the dial-wire scan) instead degrades a client request that cannot be served otherwise: builtin/hosted and custom tool definitions are dropped, function tools and their schemas survive, tool-choice references to a dropped tool are removed (and a choice left with no tools is dropped), and the canonical request seen by capture and history is untouched. `trace.request.droppedToolDefs` counts the definitions a served request lost and `trace.request.droppedTools` lists them as `{ type, name }`; session aggregates expose `droppedToolDefs` / `droppedToolTurns` / `droppedTools`, and the session console shows the count and tool names. This is why Codex / ChatGPT Desktop traffic (Responses `web_search` and `apply_patch`) works against a chat-only upstream; when a model also declares a wire that strictly admits the request (for example `openai-responses`), that wire still wins over degraded chat. Foreign extension tool definitions, signed reasoning replay and cache markers remain explicit refusals **on the request direction**.

**Chat output-direction signed-item stripping (ADR-0033 amendment).** A chat client can neither render nor replay an opaque reasoning `signature` / `encrypted` blob or a signed tool call — the request-direction gate refuses them, so on this wire the tokens are dead weight BY CONSTRUCTION. Refusing the whole turn mid-stream over them kills an otherwise perfect answer (the historical `Signed or encrypted reasoning replay` error on chat-surface clients served by responses-wire models). The chat surface boundary (`surfaces/chat.ts` → `stripSignedOutputItemsForChat` / `stripSignedResponseForChat` in `ir/portable-chat-compat.ts`) therefore strips the opaque field on the OUTPUT direction: reasoning text/summary keep flowing as `reasoning_content`, a signed tool call keeps its name and arguments, and an opaque-only reasoning item with nothing renderable is dropped. This is never silent: the count rides `ExecutionResult.strippedSignatures`, the trace's `execution.strippedSignatures` and the `X-OCR-Stripped-Signatures` header (and the trailing `ocr-summary` frame); session aggregates carry `strippedSignatures` / `strippedSignatureTurns`, and the session console renders a row when any turn stripped one. The canonical response is copied, never mutated — capture, history and same-provider replay keep the signatures intact — and the REQUEST direction stays strict: a client that replays a signature to a chat wire is still refused (`reasoning_signature`). The raw `ChatEventEncoder` stays strict too; the stripping happens BEFORE it, at the surface boundary only.

**Output-direction issuer stripping on Anthropic and Responses (ADR-0033 amendment).** A foreign-issued reasoning signature / encrypted blob is never handed to a client of another carrier — the next turn would either fail the request gate or send bytes the backend cannot verify. `stripForeignOutputSignatures` / `stripForeignSignatureResponse` / `stripForeignSignatureEvent` strip those bytes at the Anthropic and Responses surfaces (Anthropic drops an opaque-only item; Responses keeps the empty reasoning item so output indices match between streamed and buffered paths), while own-issuer and unknown-provenance signatures stay and the canonical response is never mutated. The same count rides `strippedSignatures` / `X-OCR-Stripped-Signatures`.

**Chat / Anthropic output-direction reasoning-summary folding (ADR-0033 amendment).** A reasoning item's structured `summary[]` has no field on the `openai-chat` or `anthropic-messages` output contract, and refusing it mid-stream killed an otherwise perfect answer for Responses clients served by chat-only models (`deepseek/deepseek-flash` and peers). At the chat and Anthropic surface boundaries `foldReasoningSummaryResponse` / `foldReasoningSummaryEvent` fold the `summary[]` parts into the reasoning text (`reasoning_content` / `thinking`) BEFORE the signed-item strip runs — a summary-only item becomes ordinary reasoning text, never an in-band error. The `openai-responses` surface renders summaries natively and is untouched; `trace.request.foldedReasoningSummaries` records the request-direction fold.

**Tool-result error status.** `tool_result.isError` is a tiered capability
(`toolResultError: 'field' | 'inband' | 'none'` in `capabilities.ts`). Anthropic
owns the lossless `is_error` field. Chat-family wires (openai-chat, systemone,
every plugin wire) re-encode the status in-band: the rendered tool message text
carries the single-sourced `[tool error] ` prefix (`ir/adapters/tool-error.ts`),
and Gemini renders an error-shaped `functionResponse` (`{ error: <text> }`) that
never lands in the `{result:'ok'}` fallback. The canonical IR and reverse
adapters are untouched — the encoding exists only on the southbound rendered
wire, so a chat client that echoes the marker still replays a plain result.
Responses has no lossless field either, and no vendor convention to imitate, so
it re-encodes in band too: `function_call_output.output` carries the same
`[tool error] ` prefix. ADR-0054 §1 retired the `tool_result_error` refusal after
it cost 96 requests in one production session — a failed tool result is ordinary
agent traffic, not a shape worth failing a turn over. Dial selection honors the
DECLARATION order, and the error tier is not a tie-breaker over it: a wire that
admits the request keeps the dial even when a later wire would carry the
failed-tool flag losslessly, because swapping carriers mid-session rewrites the
rendered prompt and cold-starts the prefix cache in both directions — the flip
fires once when a tool fails and again when the next turn replays a history
without it. No core wire answers `'none'` any more, so the tier changes no dial
today; a wire at that tier is skipped by the declaration-order scan exactly like
any other structural refusal, and the `field` tier buys no rescue privilege
beyond it.

**Tool-result content parts.** `toolResultContent: 'native' | 'text-only'` is
the SLOT fact. The OUTBOUND Anthropic `tool_result` content blocks and Responses
`function_call_output.output` parts are native; Chat (`role:"tool"` message
text) and Gemini (`functionResponse.response`, a text/JSON Struct) are
text-only. The distinction is about the outbound slot only, never about the
ingress protocol: the 2026-12-15 production 400s arrived on the ANTHROPIC
protocol (a `/v1/messages` `tool_result` carrying an image, and a `document`
block becoming an IR `file` part, routed to a text-only outbound wire), where
the slot-blind wire-level gate admitted the image while the chat/Gemini
encoders refused ("Chat tool messages carry text only"), and the document was
stopped at the gate as `file_part` (ADR-0054 §4 amendment). On a text-only slot
every non-text part degrades in band to a `[<kind> omitted]` placeholder
(`toolResultOmittedMarker` in `ir/adapters/tool-error.ts`, e.g. `[image omitted]`,
`[file omitted]`, `[audio omitted]`), composing with the `[tool error] ` prefix
on a failed result, instead of failing the request; gate admission is
slot-scoped to match — on a text-only tool-result slot the gate admits EVERY
non-text part (any kind, regardless of the wire-level `parts` / `sources` /
extension table) because the encoder replaces the part wholesale, while a plain
(non-`tool_result`) message part keeps the wire-level checks (`file` on chat
still refuses `file_part`). The canonical IR and reverse adapters never see the
placeholder, and the count of replaced parts is stamped on
`trace.request.degradedToolResultParts` (summed per session as
`degradedToolResultParts` / `degradedToolResultTurns`) so a lossy degradation is
measurable. The portable-Chat tool-definition drop is recorded the same way:
`trace.request.droppedToolDefs` keeps the count and `trace.request.droppedTools`
lists the dropped `{ type, name }` entries, while the session aggregates carry
`droppedToolDefs`, `droppedToolTurns` and the grouped `droppedTools` list for
the console's session rows, cards, summary and per-request detail.

**Mid-conversation system instructions.** A `system` / `developer` item sent AFTER the first user turn is turn-scoped, not prompt-level, and keeps its index (ADR-0051). The boundary is computed in exactly one place, `ir/system-placement.ts:planSystemPlacement` → `{ leading, midConversation, expired }`, where the cut is the first `user` message or `tool_result`; `prompt-optimizer.ts:normalizeMessages` may only front-load items from the `leading` bucket; `compression/index.ts:buildHeadroomProjection` projects that bucket as non-writable context and writes back only marked plain-text items by index, so system/developer instructions are never rewritten. `capabilities.ts:midConversationSystem` is the per-protocol fact — `openai-chat` renders a real in-place `system` message and `anthropic-messages` a standalone mid-conversation `{role:'system'}` turn (relaying the vendor `clear_at`, and deriving the `mid-conversation-system-2026-04-07` / `mid-conversation-system-clear-at-2026-08-21` beta tokens from the ENCODED payload, never a config table), `openai-responses` renders an `input` message item whose `role` is `system`/`developer` at the client's own index (the carrier already emits one whenever an item-level cache breakpoint must ride it), while `google-gemini` (`systemInstruction`) has ONE prompt slot and therefore keeps a documented fold that only merges plain-text items, so a client breakpoint is never re-anchored onto rewritten text. `compatibility.foldMidConversationSystem` (provider and model scope, default off, read only by `systemPlacementFor`) is the operator opt-out for a chat-compat host that 400s on `system` at index > 0; an unplaceable instruction is folded rather than refused, because Claude Code sticky-rejects the whole beta family on a refusal and a 400 would also disable `mid-conversation-tool-changes-2026-07-01`, `inline-tools` and `tool_reference`. An item whose scope has already passed (`clearAt: 'next_user_message'` with a later user OR tool turn) is withheld on every wire, folded ones included — folding an expired rule is precisely the permanence the client asked to remove. `clear_at_least` belongs to `context-management-2025-06-27` and is out of scope here.

**Tool correlation identity.** No carrier owns the SHAPE of a tool correlation id: a chat client controls `tool_calls[].id`, and the cursor-gateway plugin's agent loop (a gitignored tree outside this source) re-injects the id a PREVIOUS upstream minted, so a cascade that starts on a verbose provider and lands on a Responses one replays a string the new upstream never issued. Strict Responses upstreams field-validate it and answer 400. The outbound REQUEST side therefore renders `call_id` through one deterministic map (`responsesCallId`, budget `RESPONSES_CALL_ID_MAX_LEN`): an id already inside the charset and length budget leaves BYTE-IDENTICAL — carriers keying on the `call_` / `toolu_` shape keep seeing it — and anything else becomes `call_` plus a SHA-256 digest shortened to fit the budget (59 hex = 236 bits), so the shape survives too. The map is a projection (`f(f(x)) === f(x)`), so a client replaying an id the gateway already rewrote gets the same name again and a call cannot drift from its result across turns; determinism is also what keeps the replayed prefix cacheable. Truncation is deliberately not the fallback — ids sharing a prefix would silently merge two calls onto one correlation id, with no error on any side — and whitespace is hashed rather than stripped for the same reason. An empty correlation id on a tool RESULT raises `unsupported_parameter` with machine code `tool_call_id` rather than being minted a placeholder every unlabelled call would share — a tool CALL with an empty `call_id` is not refused, because it has an item id to fall back to and the two are one anchor on every id-less carrier. Minting lives on the RESPONSE plane only. The request plane copies the name the client wrote, empty or not: a harness resends its whole history every turn, so a name invented while READING a client body would differ on each resend and the outbound prefix would change bytes every turn — a cold cache the client can neither see nor fix. Refusing a nameless pair is therefore the honest verdict for data that cannot round-trip, and it is a deliberate change from forwarding `""` to an upstream that rejects it later and less clearly. The map exists ONLY where the budget is enforced, on the `call_id` field: canonical state, the session store a `store: true` chain replays, and the recorded canonical response keep the original id, and the outbound RESPONSE side renders `call_id` verbatim — a digest handed back to a client would meet the original in its next-turn history, pair as an orphan, and let pairing repair overwrite the client's real tool result with a synthetic "cancelled" placeholder. What the archive of the UPSTREAM request shows is the RENDERED form, since that is what was sent. Item `id` is a SEPARATE map (`responsesToolItemId`) with its own, narrower budget: `RESPONSES_TOOL_ITEM_ID_MAX_LEN` bounds the id BODY, and the `fc_` / `ctc_` item-type prefix that `call_id` does not carry is added in front of it (a digested item id is therefore 48 hex + 3 = 51 characters). A tool call whose upstream supplied NO id is named where the upstream response is READ, in canonical state (`mintToolCallId`: `call_` plus 24 hex, the namespace `syntheticId` already uses), so the reader, the session store a `store: true` chain replays, the recorded canonical response and every outbound carrier carry ONE name for it; the wire side only fills the slot of a node stored before that rule existed. Minting at render time instead would hand the client an anchor the stored turn never had, and the next turn of a `store: true` chain would then be refused by this gateway's own `tool_call_id` gate — a request the client did nothing wrong with. That anchor fills BOTH `id` and `call_id`, because the digest of an empty string is a constant that merged every id-less call onto one name, and the streaming encoder caches it per item index so `output_item.added`, `output_item.done` and the terminal response never name the same item differently. The inbound stream decoders hold the same rule: a Responses `function_call` that arrives unnamed is READ once per lifecycle frame, so `OpenAIResponsesStreamDecoder` remembers the name it minted for that output index and `output_item.done` cannot replace the anchor the client was handed mid-stream; the Anthropic and Gemini stream paths name an unnamed call the way their buffered paths do, in the same namespace. An `extension` item keeps its name INSIDE its payload, so the encoder reads the payload id before minting (`msg_` / `rs_` / `item_` by type, `fc_` / `ctc_` for a tool call), and the passthrough is a COPY so a minted name is never stamped into the recorded upstream payload.

## 3. Streaming, backpressure and terminal semantics

| Concern | Contract |
| --- | --- |
| Client JSON + native upstream SSE | Drain upstream events into one IR response; send one JSON response. No client byte is committed, so retry/failover remains legal. |
| Client SSE + buffered upstream | Expand the final IR response into canonical events and encode the client's native SSE lifecycle. |
| Client SSE + native upstream SSE | Decode once upstream, relay each IR event, encode once for the client. The registry accumulates the same event objects for usage/accounting. |
| Slow client | Both node transports await `drain`; production does not enqueue an unbounded frame history. |
| Cancellation | Early iterator exit cancels the upstream body. Normal disconnect handling still drains terminal usage where the relay contract requires it. |
| Commit point | After headers/first SSE byte, do not retry or append a JSON error terminal; emit a protocol-native SSE error frame preserving the canonical code (protected by a top-of-encode terminal latch) and close without `[DONE]` or a synthetic `finish_reason`. |
| Total/idle timeouts | Defaults: buffered 30 min; stream total 60 min; stream idle 5 min. Provider config can override them. |
| Semantic accumulation | 32 MiB character cap across accumulated text/tool/reasoning data. |
| SSE parser | 32 MiB cap for one unterminated frame/data payload; a large network chunk containing complete small frames is valid. |
| Raw stream capture | 256 KiB cap, independent of semantic event delivery. |

## 4. Cache accounting and request controls

| Carrier | Cached-input usage source | Other retained usage |
| --- | --- | --- |
| Chat | `usage.prompt_tokens_details.cached_tokens` | reasoning, audio and prediction token details |
| Responses | `usage.input_tokens_details.cached_tokens` | reasoning, audio and prediction token details |
| Anthropic | `cache_read_input_tokens` | cache creation total and 5m/1h buckets |
| Gemini | `usageMetadata.cachedContentTokenCount` | reasoning/thought token count |

Buffered and native-stream paths map these into `CanonicalResponse.usage.cachedInputTokens`; both JSON and SSE northbound encoders expose their carrier's equivalent. Prompt-cache keys, retention/options and client cache breakpoints remain on canonical request types. A carrier with the slot consumes a control natively; a control it cannot use is dropped per ADR-0053 when dropping is free (breakpoints on implicit-cache wires, `cache.key` on wires with no key-addressed cache) and refused otherwise (lifetimes, unmodelled options). Generic OpenAI-compatible upstreams strip foreign carrier extensions before rendering while keeping `prompt_cache_key`.

A breakpoint a client DECLARED is translated, never narrowed, when the target declares the slot (ADR-0052): Anthropic's `cache_control` becomes Responses' `prompt_cache_breakpoint` on the same position — the content part for a part marker, the `function_call` / `function_call_output` / `message` item for an item marker, so the cached prefix is exactly the one the client asked for. A per-breakpoint `ttl` and an unknown marker kind are refused (`cache_ttl`, `cache_part_breakpoint`) rather than narrowed — and the ttl refusal is TIER-INDEPENDENT: a wire that drops boundaries does not get to swallow a lifetime too, because a drop is argued in bytes and a lifetime is priced in time. A system-prompt marker rides the kind that names it (`system_breakpoint`): it is PLACED natively where the wire has a slot (Anthropic `system[].cache_control`, the merged chat `system` message), refused where the wire has neither slot nor implicit cache, and **dropped** where the carrier caches the whole prefix automatically (Responses, Gemini) — the fold with the instruction text is an implementation detail of the slot, never the verdict. A declared breakpoint or request-level cache key on a wire that cannot use it is dropped when dropping it is free (ADR-0053, amended 2026-12-25): left off the wire and
counted on `trace.request.droppedCacheMarkers`, never refused. Two cases qualify, and the encoded body stays byte-identical to the same request without the control (`tests/ir/cache-dropped.test.ts`): a breakpoint on a carrier that caches the whole prefix automatically (Responses, Gemini), and `cache.key` on a carrier with no key-addressed cache (`anthropic-messages`, `google-gemini`) — there the inbound `prompt_cache_key` still feeds gateway session identity and capture, but it has no cache entry to steer on the outbound wire. `openai-chat` and `openai-responses` address cache entries by key, so `cache.key` stays native there and is NEVER dropped. Each wire declares the dropped kinds in `capabilities.cacheDroppable`, never by making `cache` non-empty, so a
dropped control can never be mistaken for a slot a router could prefer. What stays refused because its drop is not free: a request-level LIFETIME (`cache_retention` — Anthropic has no request-level field and Gemini has no lifetime control at all, so the window has nowhere to land on either; `cache_ttl` on Responses) and an unmodelled control (`cache.options`) where the wire has no slot. The Responses READER recognizes the same item slot, so an item-level marker round-trips instead of vanishing before any gate can report it.

## 5. Compression pipeline

Compression runs before routing and upstream rendering; it never becomes a second execution IR.

| Stage | Mutation boundary | Integrity contract |
| --- | --- | --- |
| RTK | text parts of `tool_result` items only | Never rewrites assistant tool-call arguments, tool definitions, cache markers, signatures or extension parts. Deterministic transformations keep prefixes stable. Lossy compactors identify their marker. |
| Headroom | Optional external Chat `/v1/compress` projection | Projection/conversion failure, non-200, message-count mismatch and `compression_skipped` fail open to the original IR. Projection failure exposes `headroomSkippedReason`. |
| Caveman | appended system instructions only | Existing prefix stays ordered and unchanged; repeated injection is deterministic and idempotent. |

`backend/tests/ir/compression-integrity.test.ts` pins these rules together with capture order: the client side records the pre-compression client protocol body, while the upstream side records the actual post-compression provider payload.

Every stage that ran is recorded on `trace.request.compression` (RTK bytes saved and rewrite kinds, headroom token reduction and session-prefix replay, caveman level, and fail-open `headroomSkippedReason`) and summed into the session aggregate `compression`, which the session observation UI renders as a count with details on hover/expand so a skipped or degraded pass stays visible behind a successful response (`backend/tests/pipeline/compression-observability.test.ts`).

## 6. Capture fidelity

Capture stays on the two physical HTTP exchanges, not on the IR: client events retain the client protocol envelope and upstream events retain the actual provider wire body. Converting through IR therefore does not replace either protocol with a canonical debug payload.

“Raw wire” is an operational description, not a promise of byte-for-byte archival: JSON can be reserialized, configured directives are removed where the execution path removes them, credentials are redacted by default, and size caps/truncation apply. Upstream streamed-response raw capture is specifically capped at 256 KiB without truncating semantic deltas.

## 7. Verification entry points

- `bun run test` — hermetic isolated suite; no live provider calls.
- `bun run test -- ir-matrix ir-golden-fixtures provider-native-streams compression-integrity system-placement prod-replay-system-placement stream-resource-boundaries` — focused conversion/resource suite.
- `bun run bench:ir` — deterministic local baseline for four request renderers, four native decoders, long context, 10k deltas, the 64 streaming combinations, slow-client backpressure and concurrent heap use. Results are machine measurements, not portable CI timing thresholds.
- `bun --no-env-file scripts/test-isolated.ts ir/encodability-census` — the refusal ledger (ADR-0054): nineteen shapes × four core wires, asserting the admission verdict AND the refusal code match `tests/fixtures/ir/prod-encodability-census.json`, that every code owns an annotated row, and that no admitted pair fails in the encoder except a recorded divergence. Regenerate with `OCR_CENSUS_UPDATE=1`, then review and annotate the diff.
- `bun run test:live` — inert unless `OCR_LIVE_TEST=1` and `OCR_LIVE_PROVIDERS` are explicit. Each selected provider needs its own `OCR_LIVE_<PROTOCOL>_API_KEY` and `_MODEL`; optional `_BASE_URL`, `_TIMEOUT_MS` and Chat `_ORGANIZATION` are supported. It runs buffered/native-stream text and tool-call contracts, reports cached usage when returned, never prints credentials, and labels missing configuration `skipped`, not `pass`.

Live checks are not part of ordinary CI evidence until they have actually run against the relevant provider accounts and models.

## 8. Explicit boundaries and remaining work

- Gemini is available as both an upstream carrier and a gateway ingress surface: the path-addressed `/v1beta/models/*` route accepts `:generateContent` and `:streamGenerateContent` (case-insensitive, with `alt=sse` and body `stream` supported) for single- or multi-segment model ids (raw `provider/model` or percent-encoded `%2F`), and is registered in the surface table for detection and metering; a malformed `<model>:<action>` tail (empty segment, trailing slash) answers 400 `unsupported_parameter`. Other Gemini APIs (token counting, context-cache management) and explicit proxy forwarding outside the gateway protocol surfaces follow their own routing policy.
- Responses northbound Conversations, background execution/polling and automatic truncation are rejected explicitly; they are not implemented gateway features.
- Plugin model-service API v1 remains a versioned Chat executor boundary. A native plugin IR v2 contract is not claimed or implemented.
- System One is a decision protocol, not another chat item surface.
- A same-carrier opaque extension is not proof of portable cross-vendor semantics. New dialects need a faithful adapter mapping and conformance fixtures, or a visible rejection.
- Golden fixtures and local simulations prove gateway behavior; they do not replace live-account interoperability tests for every provider/model combination.
- A refusal is a DECISION with an owner, not prose: every refusal code the gate can raise on a core wire is recorded in `backend/tests/fixtures/ir/prod-encodability-census.json` with the wires that refuse it, a status (`temporary` = a gap claimed by a named ADR with a step, `permanent` = a fact about the protocol), a reason and an owning ADR (ADR-0054). The census is red on a new code with no row, on a row nothing produces, and on an admitted pair whose ENCODER still throws unless the divergence is recorded. It deliberately does not assert zero refusals — freezing today's gaps as the specification is what the ledger exists to prevent.
- OpenAI Platform Chat `custom` tools are deferred: encode/decode for that dialect belongs behind a **provider-scoped capability (default off)**, not on the global `OPENAI_CHAT` matrix. Until that ADR exists, routing custom/builtin agent traffic to Responses-capable upstreams keeps the full tool set; on a chat-only model the boundary drops the definitions it cannot carry (`droppedToolDefs` count and `droppedTools` list) instead of failing the whole turn; the session console surfaces the loss and the dropped tool names.
- Anthropic `clear_at_least` (`context-management-2025-06-27`) is not implemented; ADR-0051 covers only `clear_at: 'next_user_message'` on a mid-conversation instruction, and nothing in that record should be read as clearing tool results.
- A gate refusal is a fact about the pair (candidate's dialed wire × request shape), so the candidate pool stands the member down WITHOUT spending a failover slot and reports it on `structuralSkips[]` (`{ model, wire, code, message }`) instead of `failoverPath` (ADR-0033 §amendment). A pool where every member refuses fails with the gate's own error, naming the model and its `protocols[]`. Only the gate's typed `IrUnsupportedError` authorises a skip — an inbound-match short circuit, an undescribed plugin wire, or any other throw stays attempt-bound, and so do `reasoning_signature` plus the cache-breakpoint codes a generic Chat dial strips (`carrierExtensions: false`), because a later step of that same attempt removes exactly the offending field. The scan therefore runs with the dialing executor's own strip policy, and for a portable wire (`openai-chat`, `anthropic-messages`, `google-gemini`) with the shared portable projection too (`admitsAfterPortableProjection` → `degradePortableChatRequest`), so a `reasoning.summary` / verbosity / Responses-`include` history item is never mistaken for a structural skip.
