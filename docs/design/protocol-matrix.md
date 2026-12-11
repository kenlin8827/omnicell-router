# Canonical IR protocol and execution matrix

Status: implemented for the built-in protocols listed here. The executable tests and `ir/capabilities.ts` are the source of truth; this document explains their dimensions rather than maintaining a second hand-written list of every case.

## 1. Conversion coverage

Northbound: OpenAI Chat Completions (`openai-chat`), OpenAI Responses (`openai-responses`), Anthropic Messages (`anthropic-messages`). Southbound: those three plus Google Gemini `generateContent` (`google-gemini`). Every hop is `client protocol -> Canonical IR -> provider protocol`; responses and streams take the reverse path through the same IR.

| Dimension | Exhaustive set | Cases | Executable proof |
| --- | --- | ---: | --- |
| Request conversion | 3 northbound × 4 southbound | 12 | `backend/tests/ir/ir-matrix.test.ts` |
| Buffered response conversion | 4 southbound × 3 northbound | 12 | `backend/tests/ir/ir-matrix.test.ts` |
| Streaming conversion | 3 client protocols × 4 upstream protocols × 2 client shapes (JSON/SSE) × 2 upstream shapes (buffered/native) | 48 | `backend/tests/ir/ir-matrix.test.ts` |
| Streaming posture | client `allow/deny/always` × upstream `follow/stream/buffered` | 9 | `backend/tests/ir/ir-matrix.test.ts` |
| Native transport and JSON fallback | four provider implementations | all | `backend/tests/providers/provider-native-streams.test.ts` |
| Sanitized persisted stream corpus | Chat/Responses/Anthropic/Gemini golden JSON | 4 | `backend/tests/ir/ir-golden-fixtures.test.ts` and `backend/tests/fixtures/ir/` |

The common fixtures contain semantics every target can express: instructions, ordered conversation input, function definitions and calls, tool results, assistant text, terminal status and cached usage. They do not imply every vendor feature is portable. Feature-specific negative cases prove that an unsupported mapping fails explicitly instead of disappearing.

## 2. Capability and fidelity dimensions

`backend/src/ir/capabilities.ts` is the executable feature matrix. `ir-gates.test.ts`, `ir-conformance.test.ts`, `cache-integrity.test.ts` and protocol surface suites cover both positive mappings and rejection paths.

| Dimension | Chat | Responses | Anthropic | Gemini |
| --- | --- | --- | --- | --- |
| Native upstream SSE | Yes | Yes | Yes | Yes |
| Buffered JSON / stream-request JSON fallback | Yes | Yes | Yes | Yes |
| Content parts | text, image, refusal | text, image, file, refusal | text, image, file | text, image, file, audio |
| Tool definitions | function only (portable) | function, custom, builtin | function | function |
| Structured output | JSON object/schema | JSON object/schema | JSON schema mapping | JSON object/schema |
| Reasoning controls | effort mapping | effort, budget, summary, signatures | budget, signatures | budget, thought signatures |
| Tool-result error status | in-band text prefix (`[tool error] `) | refused — no lossless field or in-band convention | `is_error` field | `error` key in `functionResponse` |
| Multiple candidates | Yes | No | No | Yes |
| Response annotations | No | Yes | Yes | opaque carrier extension only |
| Request cache controls | key plus carrier-owned breakpoints; generic upstream strips foreign markers | key, retention, options, part breakpoint | part/tool/item `cache_control` | none advertised |
| Item references / stateful upstream | No | Yes | No | No |

Additional gates cover media source kind, strict tool schemas, allowed tool choice, parallel tool calls, generation fields, verbosity, logprobs, service tier, attribution, metadata, item references and stream options. Opaque same-carrier extensions may round-trip; a foreign opaque item/part or an unrepresentable load-bearing feature raises `unsupported_parameter`. The client-visible `error.message` names the feature, the dialed outbound protocol, the model and its declared `protocols[]` when dialed through the registry, and a short fix hint — never a bare "Protocol cannot…" line. No adapter stringifies unknown content into the prompt or silently discards signed reasoning, citations, tool definitions or usage details.

**Plugin Chat boundary degradation.** Plugin compat is not a capability of the protocol matrix. A plugin wire's canonical request is degraded at the plugin Chat boundary (`toPluginChatRequest`) before the SAME strict `openai-chat` gate runs: a reasoning item's `summary` is folded into the item text that already renders into `reasoning_content` (prompt-bearing content is never dropped), and output-shaping preferences the Chat contract cannot carry (`text.verbosity`, `reasoning.summary`, `reasoning.include`, the Responses `include` list) are dropped instead of failing the request. Every other unrepresentable feature (tool kinds, signed reasoning, cache markers) still reaches the gate and fails visibly, so the three core protocols and the canonical IR are never widened for a plugin.

**Chat tool kinds.** `openai-chat` advertises **function** tools only. That id is OCR's portable OpenAI-compatible Chat Completions contract (Xiaomi / DeepSeek / Kimi-style endpoints). OpenAI Platform Chat Completions added `type:"custom"` (freeform / Lark-or-regex grammar) in 2025-08; that dialect is **not** part of the generic `openai-chat` wire, because flipping the global matrix would forward OpenAI-only payloads to compat upstreams that reject or filter them. Responses keeps `custom` and `builtin`. Clients such as Codex that send Responses custom/builtin tools against a chat-compat or Anthropic-only model get an explicit `unsupported_parameter` naming `openai-responses` / `protocols[]` as the fix — never a silent rewrite into function calling.

**Tool-result error status.** `tool_result.isError` is a tiered capability
(`toolResultError: 'field' | 'inband' | 'none'` in `capabilities.ts`). Anthropic
owns the lossless `is_error` field. Chat-family wires (openai-chat, systemone,
every plugin wire) re-encode the status in-band: the rendered tool message text
carries the single-sourced `[tool error] ` prefix (`ir/adapters/tool-error.ts`),
and Gemini renders an error-shaped `functionResponse` (`{ error: <text> }`) that
never lands in the `{result:'ok'}` fallback. The canonical IR and reverse
adapters are untouched — the encoding exists only on the southbound rendered
wire, so a chat client that echoes the marker still replays a plain result.
Responses has neither a field nor a convention and refuses with
`tool_result_error`. Dial selection honors the tier: a request replaying a
failed tool result prefers a `field` wire before the declaration-order
escalation scan (`pickDialWire`), so opening the Chat tier never silently
demotes traffic a declared Anthropic wire would have carried losslessly.

**Tool correlation identity.** No carrier owns the SHAPE of a tool correlation id: a chat client controls `tool_calls[].id`, and the cursor-gateway plugin's agent loop (a gitignored tree outside this source) re-injects the id a PREVIOUS upstream minted, so a cascade that starts on a verbose provider and lands on a Responses one replays a string the new upstream never issued. Strict Responses upstreams field-validate it and answer 400. The outbound REQUEST side therefore renders `call_id` through one deterministic map (`responsesCallId`, budget `RESPONSES_CALL_ID_MAX_LEN`): an id already inside the charset and length budget leaves BYTE-IDENTICAL — carriers keying on the `call_` / `toolu_` shape keep seeing it — and anything else becomes `call_` plus a SHA-256 digest shortened to fit the budget (59 hex = 236 bits), so the shape survives too. The map is a projection (`f(f(x)) === f(x)`), so a client replaying an id the gateway already rewrote gets the same name again and a call cannot drift from its result across turns; determinism is also what keeps the replayed prefix cacheable. Truncation is deliberately not the fallback — ids sharing a prefix would silently merge two calls onto one correlation id, with no error on any side — and whitespace is hashed rather than stripped for the same reason. An empty correlation id on a tool RESULT raises `unsupported_parameter` with machine code `tool_call_id` rather than being minted a placeholder every unlabelled call would share — a tool CALL with an empty `call_id` is not refused, because it has an item id to fall back to and the two are one anchor on every id-less carrier. Minting lives on the RESPONSE plane only. The request plane copies the name the client wrote, empty or not: a harness resends its whole history every turn, so a name invented while READING a client body would differ on each resend and the outbound prefix would change bytes every turn — a cold cache the client can neither see nor fix. Refusing a nameless pair is therefore the honest verdict for data that cannot round-trip, and it is a deliberate change from forwarding `""` to an upstream that rejects it later and less clearly. The map exists ONLY where the budget is enforced, on the `call_id` field: canonical state, the session store a `store: true` chain replays, and the recorded canonical response keep the original id, and the outbound RESPONSE side renders `call_id` verbatim — a digest handed back to a client would meet the original in its next-turn history, pair as an orphan, and let pairing repair overwrite the client's real tool result with a synthetic "cancelled" placeholder. What the archive of the UPSTREAM request shows is the RENDERED form, since that is what was sent. Item `id` is a SEPARATE map (`responsesToolItemId`) with its own, narrower budget: `RESPONSES_TOOL_ITEM_ID_MAX_LEN` bounds the id BODY, and the `fc_` / `ctc_` item-type prefix that `call_id` does not carry is added in front of it (a digested item id is therefore 48 hex + 3 = 51 characters). A tool call whose upstream supplied NO id is named where the upstream response is READ, in canonical state (`mintToolCallId`: `call_` plus 24 hex, the namespace `syntheticId` already uses), so the reader, the session store a `store: true` chain replays, the recorded canonical response and every outbound carrier carry ONE name for it; the wire side only fills the slot of a node stored before that rule existed. Minting at render time instead would hand the client an anchor the stored turn never had, and the next turn of a `store: true` chain would then be refused by this gateway's own `tool_call_id` gate — a request the client did nothing wrong with. That anchor fills BOTH `id` and `call_id`, because the digest of an empty string is a constant that merged every id-less call onto one name, and the streaming encoder caches it per item index so `output_item.added`, `output_item.done` and the terminal response never name the same item differently. The inbound stream decoders hold the same rule: a Responses `function_call` that arrives unnamed is READ once per lifecycle frame, so `OpenAIResponsesStreamDecoder` remembers the name it minted for that output index and `output_item.done` cannot replace the anchor the client was handed mid-stream; the Anthropic and Gemini stream paths name an unnamed call the way their buffered paths do, in the same namespace. An `extension` item keeps its name INSIDE its payload, so the encoder reads the payload id before minting (`msg_` / `rs_` / `item_` by type, `fc_` / `ctc_` for a tool call), and the passthrough is a COPY so a minted name is never stamped into the recorded upstream payload.

## 3. Streaming, backpressure and terminal semantics

| Concern | Contract |
| --- | --- |
| Client JSON + native upstream SSE | Drain upstream events into one IR response; send one JSON response. No client byte is committed, so retry/failover remains legal. |
| Client SSE + buffered upstream | Expand the final IR response into canonical events and encode the client's native SSE lifecycle. |
| Client SSE + native upstream SSE | Decode once upstream, relay each IR event, encode once for the client. The registry accumulates the same event objects for usage/accounting. |
| Slow client | Both node transports await `drain`; production does not enqueue an unbounded frame history. |
| Cancellation | Early iterator exit cancels the upstream body. Normal disconnect handling still drains terminal usage where the relay contract requires it. |
| Commit point | After headers/first SSE byte, do not retry or append a JSON error terminal; close without a second terminal response. |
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

Buffered and native-stream paths map these into `CanonicalResponse.usage.cachedInputTokens`; both JSON and SSE northbound encoders expose their carrier's equivalent. Prompt-cache keys, retention/options and client cache breakpoints remain on canonical request types and are consumed only by carriers that declare support. Generic OpenAI-compatible upstreams strip foreign carrier extensions before rendering.

## 5. Compression pipeline

Compression runs before routing and upstream rendering; it never becomes a second execution IR.

| Stage | Mutation boundary | Integrity contract |
| --- | --- | --- |
| RTK | text parts of `tool_result` items only | Never rewrites assistant tool-call arguments, tool definitions, cache markers, signatures or extension parts. Deterministic transformations keep prefixes stable. Lossy compactors identify their marker. |
| Headroom | Optional external Chat `/v1/compress` projection | Projection/conversion failure, non-200, message-count mismatch and `compression_skipped` fail open to the original IR. Projection failure exposes `headroomSkippedReason`. |
| Caveman | appended system instructions only | Existing prefix stays ordered and unchanged; repeated injection is deterministic and idempotent. |

`backend/tests/ir/compression-integrity.test.ts` pins these rules together with capture order: the client side records the pre-compression client protocol body, while the upstream side records the actual post-compression provider payload.

## 6. Capture fidelity

Capture stays on the two physical HTTP exchanges, not on the IR: client events retain the client protocol envelope and upstream events retain the actual provider wire body. Converting through IR therefore does not replace either protocol with a canonical debug payload.

“Raw wire” is an operational description, not a promise of byte-for-byte archival: JSON can be reserialized, configured directives are removed where the execution path removes them, credentials are redacted by default, and size caps/truncation apply. Upstream streamed-response raw capture is specifically capped at 256 KiB without truncating semantic deltas.

## 7. Verification entry points

- `bun run test` — hermetic isolated suite; no live provider calls.
- `bun run test -- ir-matrix ir-golden-fixtures provider-native-streams compression-integrity stream-resource-boundaries` — focused conversion/resource suite.
- `bun run bench:ir` — deterministic local baseline for four request renderers, four native decoders, long context, 10k deltas, the 48 streaming combinations, slow-client backpressure and concurrent heap use. Results are machine measurements, not portable CI timing thresholds.
- `bun run test:live` — inert unless `OCR_LIVE_TEST=1` and `OCR_LIVE_PROVIDERS` are explicit. Each selected provider needs its own `OCR_LIVE_<PROTOCOL>_API_KEY` and `_MODEL`; optional `_BASE_URL`, `_TIMEOUT_MS` and Chat `_ORGANIZATION` are supported. It runs buffered/native-stream text and tool-call contracts, reports cached usage when returned, never prints credentials, and labels missing configuration `skipped`, not `pass`.

Live checks are not part of ordinary CI evidence until they have actually run against the relevant provider accounts and models.

## 8. Explicit boundaries and remaining work

- There is no Gemini northbound surface.
- Responses northbound Conversations, background execution/polling and automatic truncation are rejected explicitly; they are not implemented gateway features.
- Plugin model-service API v1 remains a versioned Chat executor boundary. A native plugin IR v2 contract is not claimed or implemented.
- System One is a decision protocol, not another chat item surface.
- A same-carrier opaque extension is not proof of portable cross-vendor semantics. New dialects need a faithful adapter mapping and conformance fixtures, or a visible rejection.
- Golden fixtures and local simulations prove gateway behavior; they do not replace live-account interoperability tests for every provider/model combination.
- OpenAI Platform Chat `custom` tools are deferred: encode/decode for that dialect belongs behind a **provider-scoped capability (default off)**, not on the global `OPENAI_CHAT` matrix. Until that ADR exists, route custom/builtin agent traffic to Responses-capable upstreams.
