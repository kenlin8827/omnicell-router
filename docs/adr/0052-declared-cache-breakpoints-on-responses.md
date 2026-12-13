# ADR-0052 — A Declared Cache Breakpoint Crosses Onto Responses

- Status: Accepted (implemented)
- Date: 2026-12-13
- Related: ADR-0033 (vendor-neutral canonical IR), ADR-0051 (mid-conversation system instructions), ADR-0009 (quota and cost vocabulary), ADR-0024 (schema versions)

## §0 Scope

A client that declares explicit prompt-cache breakpoints (Anthropic `cache_control`) can be
routed to a Responses upstream. This record decides what happens to those markers on that
hop: which ones are translated, where they land, and which ones are refused. It does NOT
restate the cache-integrity gate (ADR-0033 §cache), does not change Anthropic-to-Anthropic
or chat-to-chat behavior, and does not decide routing policy.

## §1 The defect, from production

Session `06999470-fa86-4383-bf26-545cead9210b` (Claude Code 2.1.325, from the same capture
as ADR-0051), replayed offline over its 356 unique client bodies:

| Dialed wire | Refusals before | Refusals after |
| :--- | ---: | ---: |
| `openai-responses` | 200 `cache_item_breakpoint` + 54 `cache_part_breakpoint` | **0** |

Claude Code marks the last tool call / tool result of nearly every request (358 system-prompt
markers, 278 `tool_call`, 252 `tool_result`, 210 message-part markers in the census). The old
gate understood Anthropic's marker shape only when the target ALSO spoke Anthropic
(`if (protocol === 'openai-responses' && cache.type && !cache.raw) fail(…)` with the hint
"Use a Responses prompt_cache breakpoint"), and the Responses encoder emitted a breakpoint
only from `part.cache.raw`. A marker typed `ephemeral` — which is what every Anthropic client
sends — therefore matched neither side: it could not be rendered, and the request died at the
gate. Zero of 356 requests encoded onto Responses.

That is a *cache-control* failure that presents as a *capability* failure, and it is exactly
the trade the cache-integrity gate forbids: the marker is load-bearing (it decides what is
cached), so dropping it silently is not an option, and refusing it makes a whole protocol
unreachable for the dominant client.

## §2 One marker, one position — the translation table

**Decision.** A declared breakpoint keeps its exact token position on Responses. A breakpoint
belongs to the **item that ends at the boundary** the client marked, so the marker rides that
wire item; it is never moved back onto the previous item's last text part.

| Canonical | Responses wire | Note |
| :--- | :--- | :--- |
| part marker (`content[i].cache`, `type: 'ephemeral'`) | `prompt_cache_breakpoint: {mode:'explicit'}` on that content part | unchanged position, unchanged shape |
| item marker (`tool_call`, `tool_result`, `message`) | `prompt_cache_breakpoint` on the wire item (`function_call`, `function_call_output`, `message`) | **new** — the item slot Responses declares for an explicit breakpoint |
| opaque marker (`cache.raw`) | passed through untouched | a Responses-native client's own marker is already in the target vocabulary |
| per-breakpoint `ttl` | refused, `cache_ttl` | Responses keeps lifetime at REQUEST level (`prompt_cache_retention`); a per-marker TTL would silently change it |
| unknown marker kind | refused, `cache_part_breakpoint`, hint names `ephemeral` | never invent a kind |
| system-prompt marker (`vendor.anthropic.systemCache`) | folds with the text it marks | `instructions` is one string with no breakpoint slot; this carrier caches the prefix automatically, and pinning the marker to the first item would cache a strictly LONGER prefix than declared |
| tool-definition marker | refused, `cache_tool_breakpoint` | no tool breakpoint slot; production traffic carries none |

Two reasons for the item slot over the "anchor on the last text part before it" alternative
that was implemented first and then rejected:

1. **Position is money.** An item marker on a `tool_result` means "cache through the tool
   output". Anchoring it on the previous message's text part caches a SHORTER prefix, so the
   tool output — the largest and most cache-worthy part of a coding transcript — is re-written
   every turn. A translation that quietly buys less cache than the client asked for is the
   same class of silent loss as dropping the marker.
2. **The marker must not fork the body shape.** Turning a string `function_call_output.output`
   into a content-part array only to have somewhere to put the marker would change the body
   sent to the vendor. The item slot adds one optional field and leaves the rest byte-identical.

## §3 The reader recognizes the slot the writer stamps

An encoder-only change would make round-trip lossy: a client that speaks Responses natively
gets its item-level marker read on the way IN, and today that read does not exist — the
marker is dropped before any gate sees it, which the gate cannot even report.

- `responsesInputToIR` reads `prompt_cache_breakpoint` from a `message`, `function_call`,
  `function_call_output` item into `item.cache = { raw }`.
- An item kind with no canonical `cache` slot (`item_reference`, `reasoning`) keeps the whole
  item verbatim as an `extension` payload instead of being narrowed and losing the marker. On
  the same carrier it round-trips byte-identically; on a different carrier the gate reports
  `extension_item` — visible, never silent.
- Regression pin: `tests/ir/responses-cache.test.ts` asserts
  `canonicalToResponsesPayload(responsesRequestToIR(payload), model)` equals `payload`.

## §4 What this does NOT fix

The same replay still fails on Responses for reasons that are genuinely unrepresentable, and
those stay refusals — a refusal is the correct answer, the defect was that a *representable*
marker was refused:

- `tool_result_error` (94 of 356): RETIRED by ADR-0054 §1 — Responses re-encodes the status
  in band (`[tool error] `, `ir/adapters/tool-error.ts`) exactly as the chat wires do, so the
  code is no longer in the refusal ledger.
- `cache_tool_breakpoint`, `cache_ttl`, unknown marker kinds: table above.
- Gemini keeps refusing every marker (`cache: {}` in `capabilities.ts`): `cachedContent` is a
  provisioned resource, not an in-prompt marker, so there is no position to translate to.

A structural refusal is reported on `structuralSkips[]` rather than burned as a failover
attempt (ADR-0033 §amendment), so an unrepresentable marker stands a member down and lets the
pool try a wire that can carry the request.
