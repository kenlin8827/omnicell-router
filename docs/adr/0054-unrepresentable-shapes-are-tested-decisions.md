# ADR-0054 — An Unrepresentable Shape Is a Tested Decision

- Status: Accepted (implemented)
- Date: 2026-12
- Related: ADR-0033 (vendor-neutral canonical IR), ADR-0051 (mid-conversation system instructions), ADR-0052 (declared cache breakpoints on Responses), ADR-0053 (breakpoints dropped by an implicitly-caching carrier), ADR-0050 (Responses compaction fidelity), `docs/design/protocol-matrix.md` §2/§4/§5/§8

## §0 Scope

Every shape the canonical IR can carry, and every CORE wire it can be carried on,
has one of two outcomes: the wire takes it, or the gate refuses it with a code.
This record decides what happens to the SECOND outcome — it becomes a committed,
tested, owned decision instead of a sentence in prose that nobody re-reads. The
record does not decide which shapes should become portable: each of those is its
own decision (ADR-0051 §7 turns the Responses mid-conversation slot on; ADR-0053
drops breakpoints on an implicitly-caching carrier). It changes no encoder, adds
no client-visible field, and does not weaken a single gate.

## §1 The defect: a refusal with no owner

`docs/design/protocol-matrix.md:23` calls `backend/src/ir/capabilities.ts` "the
executable feature matrix". Nothing executed it. The table was a claim about the
codecs written by the same person who wrote the codecs, and it was checked by
neither — so it drifted in both directions:

- `OPENAI_RESPONSES` declares `midConversationSystem: false` (ADR-0051 §7 records
  that the encoder can carry the slot) and `toolResultError: 'none'` (its content
  path is lossless for the text and only the failure bit is lost).
- `openai-chat` ADMITS `cache.retention` after stripping carrier extensions, and
  then `irToChatRequest` refuses the very same field as `cache_retention`. The
  client gets an executor exception where a `400` with a machine code belongs.

The production cost of the gap is known and counted, from session
`06999470-fa86-4383-bf26-545cead9210b`: 96 requests refused as
`tool_result_error` on `openai-responses`, 51 as `generation_stop` on the same
wire, 54 + 212 cache-breakpoint refusals before ADR-0052, and 4 × 400 on
`extension_part` (the `tool_reference` shape, correctly refused). A refusal is a
DECISION; an undocumented decision is indistinguishable from a bug, which is why
the same three refusals were re-argued in every review of the quarter.

**§1 amendment — the flip landed.** `OPENAI_RESPONSES.toolResultError` is now
`'inband'`: `openai-responses` prefixes a failed `function_call_output.output` with
the single-sourced `[tool error] ` marker (`ir/adapters/tool-error.ts`), as its own
`input_text` part when the output carries non-text parts, so the failure bit survives
a carrier that has neither an `is_error` field nor a vendor convention to imitate. No
core wire answers `'none'` any more. The code stays in `capabilities.ts` as a tier a
plugin wire may declare, the `tool_result_error` row is GONE from `refusals[]`, and
`cases[]` keeps the `tool-result-error` shape with `null` on all four wires — that
null is what stops the refusal from being re-introduced by accident. Pinned by
`tests/ir/ir-conformance` (marker on the rendered output of Responses and Chat, the
rest of the payload unchanged) and `tests/providers/dial-wire` (the candidate is
admitted, never stood down).

## §2 The ledger

One fixture, `backend/tests/fixtures/ir/prod-encodability-census.json`, has three
parts:

- `cases[]` — `{ id, why, expected }`, the shapes worth pinning. `why` states the
  production fact that motivates the case (request counts, ADR, or the shape that
  produced a 400), because a case nobody can explain is a case nobody can retire.
- `refusals[]` — `{ code, wires, status, reason, adr }`, the REFUSAL LEDGER. Every
  code the census observes has exactly one row: it names the wires that refuse it,
  the status, why, and the record that owns it.
- `divergences[]` — `{ case, wire, code, reason }`, the places where ADMISSION
  says yes and the ENCODER still throws. See §4.

`expected[wire]` is `null` for admitted, or the `IrUnsupportedError.code` string
for refused — the exact code the client receives, not a paraphrase.

**Status vocabulary — two values, no third.** `temporary` is a capability gap that
a named ADR has claimed with a step ("ADR-0053 decides absorption; implementation
is S8"). `permanent` is a fact about the protocol itself, where no faithful target
representation exists and a promise cannot be made — `generation_stop` on
Responses, `tool_strict` on Gemini, `extension_part` on every foreign wire,
`tool_type` outside the OpenAI wires. A row that is neither is not a row: "we have
not decided" is expressed by not having the case, never by a `misc` status.
**No row is `temporary` today** — `audio_part` was the last one, and it was decided onto
`permanent` (model scope, §6), so the vocabulary survives for the next capability decision
rather than for a current row.

## §3 What the census asserts

`backend/tests/ir/encodability-census.test.ts` runs nineteen shapes against the
four core wires (the Chat dial carries the executor's own strip policy,
`stripCarrierExtensions`), and asserts:

1. **Parity** — for every case × wire the observed `(admitted, code)` equals the
   ledger entry. A change in either direction is red until the ledger changes with
   it, in the same commit.
2. **Ownership** — every refusal code in `cases[]` owns a `refusals[]` row and
   every `refusals[]` row is still observed. A code with no case is an untested
   promise; a row nothing produces is stale prose.
3. **Statement** — every row carries a status, a reason of at least 40 characters,
   and an ADR. The reason threshold is a lint against `"unsupported"`; the
   mechanism is what future readers need.
4. **Encodability with a recorded exception** — an admitted pair must either
   encode, or be a `divergences[]` row. A NEW gate/encoder disagreement is red; a
   RECORDED one must still be a disagreement (so the row cannot outlive its fix).
5. **Not zero** — the census deliberately does NOT assert "no refusals". Freezing
   today's gaps as the specification is the opposite of the point; the completion
   criterion for the current backlog is a separate, explicit number (ADR-0053's
   sequence ends with a zero-refusal re-run over the 372-body corpus, and that
   number is a claim about work done, not about this fixture).

Regeneration is manual: `OCR_CENSUS_UPDATE=1 bun --no-env-file
scripts/test-isolated.ts ir/encodability-census` rewrites the verdicts and collects
new codes. The diff is then REVIEWED and the new rows are annotated by hand (status
+ reason + ADR) before the commit — an auto-generated ledger nobody read is a
snapshot, not a decision.

## §4 Gate/encoder disagreement is the worst outcome

Admission saying "fine" and the codec then throwing is worse than any refusal in
this ledger: the failure arrives as an exception from inside the executor instead
of a `400` carrying a code the client can act on, and the archive shows a request
with no outbound body. The first census run recorded exactly one such divergence
(`responses-prompt-cache-key` × `openai-chat` = `cache_retention`) — and it was
WRONG: the test's `encode()` passed `stripCarrierExtensions`, an option
`irToChatRequest` never reads, so the census measured a chat wire stricter than any
executor dials. `providers/executors/openai-chat.ts` and the plugin chat bridge both
pass `carrierExtensions: false`, which the adapter turns into the gate's strip, and
with that option the shape admits. The row is deleted and the option is now a
named constant with its own assertion, because the lesson is the durable part: a
census that measures a policy no executor runs reports refusals no client can hit,
and a recorded exemption is worse than a missing one — it silently re-authorises the
next real divergence. The `divergences[]` array stays in the ledger for the same
reason it was built: a genuine gate/encoder split must have a row, and any new one
is red until it gets one.

One related hazard was NOT a divergence and never gets a row, because it was a
CRASH rather than a verdict: canonical `tool_call.id` is optional while
`responsesToolItemId` indexed it (`id.startsWith`), so a call carrying only a
`callId` died with `undefined is not an object` — a 500 out of a
malformed-but-parseable body, and the one outcome this ledger exists to rule out.
It is CLOSED in the encoder rather than at a minter: the item id is derived from
the correlation id the pair already shares (`responsesToolItemId(item.id || callId,
custom)`), and a call that names neither answers the SAME `tool_call_id` refusal
its sibling tool-RESULT shape already returned. `/tmp`-patching a minter was
rejected because every inbound carrier mints an `id` today
(`backend/src/providers/compat/tool-markup-recovery.ts:389` and `:779` set `id` and
`callId` together) — so the reachable hole was the TYPE, and the encoder is the one
projection point that closes it for every caller, present and future. Pinned by
`backend/tests/ir/ir-conformance.test.ts` ("derives an absent tool-call item id
from the correlation id instead of crashing").

**§4 amendment — tool-result media degrades in band (2026-12-15).** The
2026-12-15 production 400s arrived on the ANTHROPIC protocol: a Claude-protocol
client (`/v1/messages`) sent a `tool_result` carrying an image (a `document`/PDF
block in the same slot becomes an IR `file` part) and the request was routed to
a text-only outbound wire (a chat-shape member or Gemini). The wire-level,
slot-blind gate admitted the image part (`parts.image === true` is a wire-level
fact) while both the chat and Gemini encoders threw `tool_result_content` ("Chat
tool messages carry text only"), and a document part was stopped even earlier by
the same slot-blind gate with `file_part` — a live divergence of this exact
class, delivered to the client as an Anthropic-shaped 400. The fix is an in-band
degradation driven by a new SLOT fact, `toolResultContent: 'native' |
'text-only'` in `capabilities.ts`: the OUTBOUND Anthropic `tool_result` content
blocks and Responses `function_call_output.output` parts are native; the chat
`role:"tool"` message text and Gemini's text/JSON `functionResponse.response`
are text-only. "Native" is a fact about the outbound slot, never about the
ingress protocol — an Anthropic-protocol client routed to a text-only wire is
degraded exactly like any other client. A text-only slot replaces every
non-text part with `[<kind> omitted]` (`toolResultOmittedMarker` in
`ir/adapters/tool-error.ts` — `[image omitted]`, `[file omitted]`,
`[audio omitted]`, `[refusal omitted]`, `[extension omitted]`), never a
catch-all `[image omitted]` for every kind; the `[tool error] ` prefix composes
with it. Gate admission is SLOT-SCOPED to match: on a text-only tool-result slot
the gate admits EVERY non-text part — any kind, regardless of the wire-level
`parts` / `sources` / extension table — because the encoder replaces the part
wholesale before rendering. The wire-level `parts` table and `refusals[]` stay
unchanged; a plain (non-`tool_result`) message part keeps the wire-level checks
(a `file` part in a plain message on chat still refuses `file_part`). The
canonical IR and reverse adapters are untouched — the placeholder exists only on
the southbound rendered wire, and call/result pairing still correlates. The
degradation is COUNTED instead of silent:
`degradedToolResultParts(normalizedRequest, servedWire)` stamps
`trace.request.degradedToolResultParts`, which `TraceTracker.getSessionAggregates`
sums into `degradedToolResultParts` / `degradedToolResultTurns` for the session
console. Pinned by the `tool-result-media` and `tool-result-document` census
cases (all four wires `null`), `tests/ir/ir-chat` and `tests/ir/ir-gates`
(per-kind markers, error composition, native pass-through, counter values, an
Anthropic-protocol `tool_result` carrying image + document admitted through the
slot-scoped gate while a plain-message `file_part` still refuses) and
`tests/pipeline/structural-skip` (Gemini serves the request, and an
Anthropic-protocol ingress routed to a Chat member serves with `[image omitted]`
/ `[file omitted]` on the upstream body and the trace records the count).

**§4 amendment — historical non-object tool-call arguments wrap deterministically
on object-typed request wires (2026-12-25).** A replayed history can legitimately
carry a `tool_call.arguments` string that is not a JSON object — a Responses
`custom_tool_call` (such as Codex `apply_patch` freeform diff text) after
`degradePortableChatTools` dropped the `custom` tool definition, a prior turn's
truncated/malformed or non-object JSON call kept beside its error `tool_result`,
or a non-strict client that sent a serialized string inside `tool_use.input`. The
capability gate admitted all of these while the Anthropic and Gemini request
encoders threw `tool_arguments` ("Anthropic tool_use input requires a JSON object
string"), creating a live §4 gate/encoder divergence that permanently deadlocked
the session on model switch. One shared adapter module
(`ir/adapters/tool-arguments.ts`) closes the gap: inbound readers normalize tool
arguments to strings without double-encoding pre-serialized strings,
`toolCallArgumentsForRequestObject` unconditionally wraps Responses
`custom_tool_call` freeform input as `{ input: raw }`, passes ordinary
`function_call` JSON objects through byte-identically (unwrapping
double-encoded JSON objects and empty/`null` payloads losslessly), and
deterministically wraps remaining non-object historical payloads as `{ raw }` so
zero prompt bytes are lost and prefix cache bytes remain stable. Canonical IR is
untouched, string-typed wires (`openai-chat`, `openai-responses`) remain
byte-identical, and response-direction encoders (`canonicalToAnthropicResponse`,
`canonicalToGoogleResponseObject`, `GoogleGeminiEventEncoder`) keep strict
`tool_arguments` refusal for malformed fresh tool calls. Pinned by the
`custom-tool-call-history` and `non-object-tool-call-arguments` census cases (all
four wires `null`), `tests/ir/model-switch-hardening.test.ts`, and
`tests/ir/ir-conformance.test.ts`.

## §5 Why this is not a golden-byte snapshot

`ir-golden-fixtures.test.ts` pins BYTES for a small sanitized corpus, so a render
change is visible. This census pins VERDICTS. The two fail in different ways on
purpose: a byte change can be correct (ADR-0052 moved a breakpoint onto a larger
prefix), while a verdict change is always a decision about what the product
promises, and it must be argued in a record rather than noticed in a diff.

## §6 What this does NOT decide

- Which refused shapes become portable. ADR-0051 §7 (Responses mid system) and
  ADR-0053 (dropped breakpoints) have landed, `tool_result_error` was retired by
  the §1 amendment above, and non-text `tool_result` parts degrade in band for
  every ingress protocol by the §4 amendment. `audio_part` stays REFUSED (status `permanent`, model scope), and
  that is the decided answer rather than a waiting room: Chat Completions carries
  `input_audio` only on an audio-capable endpoint, which is a fact about a MODEL, while the
  encodability gate adjudicates a PROTOCOL. A per-model audio tier would turn a model fact
  into a wire promise and change what the gate is for; until a model-scope capability axis
  exists the refusal is the honest answer on all three wires, even though `google-gemini`
  accepts the part on its own capabilities.
- The text of the client-visible error. The gate keeps one message shape
  (`formatUnsupported`), and this record only pins the CODE.
- Plugin wires. A plugin wire is an alias of `OPENAI_CHAT`
  (`PLUGIN_CHAT = OPENAI_CHAT`), so the Chat column already covers it; plugin
  packages never add a column here. This is why a "new capability" is never a
  harmless local edit: `PLUGIN_CHAT = OPENAI_CHAT` makes it a global promise.
- Refusals on the RESPONSE plane (`assertCanonicalResponseSupported`,
  `assertCanonicalStreamEventSupported`). Same discipline applies, and the same
  fixture grows a `responseCases[]` section the first time a response-side refusal
  needs an owner.

## §7 Reopen conditions

- The gate grows a refusal code. The commit that adds the code adds the row — the
  census is red until it does, which is the whole point of asserting ownership.
- A `divergences[]` row survives two merges of the scale of ADR-0050. At that point
  the ledger is documenting a defect instead of scheduling it.
- A wire's declared tier is contradicted by its encoder (or vice versa). That is
  what this census exists to name, and recording it in a row is the minimum bar.

## Sequence

Ledger + census landed with this record. In the ADR-0050 working window, ADR-0051 §7's
Responses mid-system flip, `toolResultError: 'inband'` for Responses (§1 amendment) and
ADR-0053's absorption each landed, and each of those commits flipped its rows here in the
same diff. The error tier's last `'none'` wire is gone with that flip, and no rescue pass
had to be deleted: the tier never had one, because the generic declaration-order scan
already skipped a refusing wire — for this shape it is now the whole rule. `audio_part`
is the one shape refused on MODEL scope rather than protocol scope, which is why closing it
would need a new capability AXIS (per-model audio) and not an ADR edit; its census row owns
the refusal, permanently, until such an axis exists. The §4 amendment followed in the same
window: a `tool_result` carrying media admits on every core wire (the gate carve-out is
slot-scoped to a text-only tool-result slot, whatever ingress protocol produced it), the
text-only tool slots render `[<kind> omitted]` in band, the native slots pass the part
through, and the count rides `trace.request.degradedToolResultParts`.
