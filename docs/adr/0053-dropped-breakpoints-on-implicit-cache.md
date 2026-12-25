# ADR-0053 — An Unplaceable Cache Breakpoint or Key Is Dropped

- Status: Accepted (implemented) — amended 2026-12-25: a request-level cache key is also dropped on a wire with no key-addressed cache
- Date: 2026-12 (amended 2026-12-25)
- Related: ADR-0002 (session identity from the body `prompt_cache_key`), ADR-0033 (vendor-neutral canonical IR), ADR-0052 (declared cache breakpoints on Responses), ADR-0054 (an unrepresentable shape is a tested decision), `docs/design/protocol-matrix.md` §4

## §0 Scope

A client declares a cache control: a prefix-cache breakpoint or a request-level
cache key. Some carriers have a slot for it (Anthropic's `cache_control`,
Responses' `prompt_cache_breakpoint` / `prompt_cache_key`), some have no slot
because they cache the whole prefix automatically (Gemini's implicit
`cachedContent`, and Responses for the tool-definition slot it does not model),
and some have no key-addressed cache at all (`anthropic-messages` and
`google-gemini`). This record decides what happens to a declared control on the
second and third kinds: it is **dropped** — left off the wire, counted on the
trace, and never refused — when, and only when, dropping it costs nothing.
It does not decide caching policy for an upstream that bills differently, does not
add a breakpoint or key slot anywhere, and does not touch the usage accounting that
ADR-0033 already pins.

## §1 The defect: a redundant or unusable field refused as if it were impossible

The original implementation refused every foreign control as if the target had no
representation for it. That refusal is right when something is LOST: Chat has no
prefix cache of its own, so a dropped breakpoint there means the client pays twice,
and a wire WITH a key-addressed cache would change which entry a dropped key
reaches. It is wrong when the carrier cannot use the control and dropping it leaves
no reachable behaviour behind:

- Gemini refused every marker (`cache_item_breakpoint`, and until the 2026-12-25
  amendment, `cache_key`) while `usageMetadata.cachedContentTokenCount` showed it
  caching automatically.
- Production replay of session `06999470-fa86-4383-bf26-545cead9210b` counted
  54 `cache_part_breakpoint` + 212 `cache_item_breakpoint` refusals from
  Anthropic-shaped requests before ADR-0052 mapped the part/item slots; the
  remainder that Responses still refused was the tool-definition slot
  (`cache_tool_breakpoint`), which has no field there — and Responses caches that
  prefix automatically too.
- The 2026-12-25 production incident: an OpenAI-shaped client sent
  `prompt_cache_key` (OMP/pi use it as the session identity) to
  `minimax-coding-plan/DeepSeek-Flash`, whose only declared protocol is
  `anthropic-messages`. The gate refused `cache.key` with
  `unsupported_parameter` even though Anthropic has no key-addressed cache slot:
  the key had nowhere to go and steered nothing, so its refusal cost the client
  the entire request to protect a hint the wire could not use.

A refusal is the honest answer only when something is LOST. When nothing is lost,
the refusal converts a harmless request into a 400 the client cannot act on, and
the client has no way to know that the control was redundant or unusable rather
than fatal.

## §2 The decision: a third tier, not a new refusal and not a translation

`validateCache` currently takes `supported: boolean` and refuses when it is false.
The tier becomes three-valued:

| Tier | Meaning | Wire effect |
|---|---|---|
| `native` | the carrier has a slot at this position | the control is emitted at the same token boundary |
| `dropped` | the carrier has no slot, and dropping the control costs nothing: it either caches the prefix automatically (breakpoint) or has no key-addressed cache to steer (key) | the control is DROPPED and counted; the request is admitted |
| `none` | the carrier would cache a different prefix, needs the control (or none exists), or owns a lifetime the drop would shorten | refused with the existing code |

Dropping is **not** `translate`: nothing is invented on the wire, no field appears
that the carrier does not define, and the encoded body is byte-identical to the
same request without the control. That byte identity is the acceptance criterion —
it is what makes the tier a no-op rather than a silent promise.

A dropped control is a claim that the drop costs nothing, so the wire declares it
per kind in `cacheDroppable`, never by making `cache` non-empty. Exactly two cases
qualify: a breakpoint on a wire that caches the whole stable prefix by itself, and
a request-level cache key on a wire with no key-addressed cache to steer. A
lifetime (`retention` / `ttl`) and an unmodelled control (`options`) never qualify:
dropping a lifetime silently shortens a cache the client paid for, and an
unmodelled field is not a boundary hint.

Dropping is counted, never silent: the trace carries the number of dropped
controls per request, the session aggregate sums it into a SUM + COUNT pair
(`droppedCacheMarkers` / `droppedCacheTurns`), and `/sessions` renders it as its
own `Cache markers` row — because the client is never told, so the operator would
otherwise learn it from a bill. It is the one tier that earns a console row, and the
reason is the PRICE: a hint the client paid to place and the gateway dropped, which nobody
reports back to it. The companion verdict ADR-0051 §6 records
(`midConversationSystemPlacement`) stays on the request trace alone, because a position
verdict costs nothing and is read by looking at one request — a session-list row for it
would be surface that answers no question an operator asks. `0` / `0` renders nothing at all: a session that
never carried a marker must not read as "0 dropped". The console half was NOT part
of the first implementation; it was added when the closing audit found three
documents promising it while `frontend/src` did not name the field once.
Counting also keeps the tier honest: a control that is dropped on every request of
this session is evidence that the client is talking to a carrier that did not need
to be asked.

## §3 What it does NOT do — and why that is load-bearing

**`capabilitiesFor('google-gemini').cache` stays `{}` and `cacheDroppable` carries
the dropped kinds instead.** Routing must not be allowed to choose a wire because
it declares caching: that would reorder the operator's declared wire list, which
ADR-0033's amendment and ADR-0054 both forbid, and it would turn a dropped control
into a routing preference. Anthropic's `cache` stays breakpoint-only and its
`cacheDroppable` carries only `key: true`. No wire declares a fake native slot to
avoid a refusal: the tier lives beside the `cache` object as a per-wire fact about
HOW a foreign control is treated, not as a claim that the wire takes it natively.

This also keeps the topK-shaped mistake out: a capability that is "true because the
carrier caches anyway" is not the same statement as "the carrier accepts this
field", and merging the two would make the table lie in the other direction.

## §4 Refusal codes this retires — and the rows the implementation corrected

Shipped in the implementing commit, together with their ADR-0054 ledger rows:

- `cache_item_breakpoint` — no longer refused on Gemini or Responses, where the tier is `dropped`. The code
  survives as the verdict label in `planCacheMarkers` and as the encoder-side refusal for a position an
  adapter genuinely cannot encode.
- `cache_tool_breakpoint` — no longer refused on Responses, where the tier is `dropped`. The code stays as the
  verdict label and as the gate refusal for a carrier that cannot express tool breakpoints.
- `cache_part_breakpoint` on `google-gemini` — not refused there either (tier `dropped`); other carriers keep
  their check.

Rows the implementation corrected, kept here rather than silently dropped because a
decision that changes under contact with the code has to say so:

- **`cache_key` is dropped on wires with no key-addressed cache, and native on wires that have one (amended 2026-12-25).**
  The original implementation read a client cache key as an ADDRESS and therefore
  kept `key` off the drop ladder on every wire (`cache-markers.ts` resolved it to
  `none` unconditionally). That was half right: on `openai-chat` and
  `openai-responses`, a key does name which cache entry the prefix lives in, so
  dropping it would change reachability and it stays `native`, never dropped. On
  Anthropic (breakpoint-only cache) and Gemini (implicit prefix cache), there is no
  key-addressed cache entry the key could name or steer: dropping it changes no
  address the wire could honour, no prefix byte and no boundary. Both wires now
  declare `cacheDroppable: { key: true }`, `planCacheMarkers` resolves `key` through
  the same `cacheTierFor` ladder as every other kind, and `cache_key` is retired
  from the census refusals. The inbound key still lives in canonical IR and request
  capture and still feeds gateway session identity (`session-manager.ts` reads
  `request.cache.key`), so the session survives the outbound drop and the trace
  count makes it visible.
- **`cache_retention` is refused on `anthropic-messages` AND `google-gemini`.** The census
  case that carries every marker site at once surfaced the Anthropic side: Anthropic keeps cache
  lifetime PER MARKER (`cache_control.ttl`) and has no request-level retention
  field, so a request-wide window has nowhere to go — and unlike a boundary, a
  lifetime is not redundant when dropped, it is a shorter cache than the client
  paid for. The Gemini side is the same shape with the opposite surface: Gemini
  caches implicitly with NO lifetime control at all, so the window has nowhere to
  land there either, and dropping it would silently shorten how long the prefix
  stays cached. Responses keeps `retention` native; Chat strips it with the other
  carrier extensions. Breakpoint KINDS on Gemini are a different fact: the wire
  caches the stable prefix on its own, so those stay dropped — a boundary the
  carrier already honours is redundant, a lifetime never is.

Everything else stands: `cache_ttl` on Responses stays refused, `cache.options` stays
refused on Anthropic and Gemini (not modelled and not declared droppable, pinned by
the `responses-prompt-cache-options` census case and its `cache_options` ledger row),
and every marker on Chat keeps its passthrough because Chat is a passthrough carrier
rather than an implicitly-caching one. The ADR-0054 census row `cache_key` is retired;
`responses-prompt-cache-key` keeps its retention window beside the key and now
reports `cache_retention` on Anthropic/Gemini because the key itself is admitted.

## §5 Acceptance

Deterministic, at the IR level plus a local mock Anthropic upstream for the
incident's outbound wire, because no directory in this repo has a credential for a
Responses or Gemini upstream (ADR-0054 §1 measured that: zero of them):

1. `pickDialWireDecision(['google-gemini'], 'anthropic-messages', requestWithMarker).admitted === true`
   — the marker no longer makes the only candidate wire unreachable. Pinned in
   `backend/tests/providers/dial-wire.test.ts`, together with `droppedCacheMarkers`
   being present on that pick and ABSENT on the inbound-match short circuit (no scan
   ran, so "unknown" must never read as "zero dropped"). The same file pins the
   incident pair: `pickDialWireDecision(['anthropic-messages'], 'openai-responses', requestWithKey)`
   is admitted with `droppedCacheMarkers: 1` (and Gemini likewise), while Chat and
   Responses report no drop for the same key.
2. The encoded body is BYTE-IDENTICAL to the body of the same request with the
   dropped control removed — `backend/tests/ir/cache-dropped.test.ts` (breakpoints
   on Gemini/Responses, and now `cache.key` on both Anthropic and Gemini, from both
   OpenAI inbound readers) and `backend/tests/ir/ir-conformance.test.ts`. This is the
   whole decision in one assertion, and it is the reason the adapters did not have
   to change: dropping is a GATE verdict about a control the encoder already ignored.
3. The dropped count appears on the dial result and on the trace
   (`trace.request.droppedCacheMarkers`), computed against the wire that actually
   served — `backend/tests/pipeline/structural-skip.test.ts` proves the end-to-end
   shape: a cache-marked request reaches the first chain member instead of standing
   it down and reports `1` dropped. Its incident regression starts on both OpenAI
   inbound wires (`responsesRequestToIR` / `chatRequestToIR` with `prompt_cache_key`),
   routes to an Anthropic-only model on the buffered AND streaming paths, keeps the
   key out of the upstream body, keeps `trace.sessionId` equal to the key, and
   reports `1` per turn plus the session aggregate sum.
4. The set of controls that no wire refuses is a recorded decision:
   `every-cache-marker-at-once` and `responses-prompt-cache-key` in
   `backend/tests/fixtures/ir/prod-encodability-census.json` pin each wire's verdict
   (ADR-0054); Chat and Responses keep `prompt_cache_key` native, including the
   generic OpenAI-compatible Chat path (`ir-conformance`, `cache-dropped`,
   `provider-tools`).
5. Not asserted, on purpose: that the dropped breakpoint survives, that
   `capabilitiesFor('google-gemini').cache` became non-empty, that a
   `cachedContents` resource was created, or that a `cache.key` survives on a wire
   with no key-addressed cache. Any of those would be inventing a capability the
   carrier does not have.

## §6 Reopen conditions

- A host appears that claims `google-gemini` or `openai-responses` but does NOT
  cache automatically. The tier is a statement about the carrier family, so a
  counter-example reopens it for that host, not for the family.
- A carrier starts declaring an explicit breakpoint slot. Then the breakpoint
  tier becomes `native` and this record stops applying to it.
- A carrier that had no key-addressed cache starts offering one. Then `key` becomes
  `native` there and this record stops applying to it.
- Dropping a key or breakpoint starts masking a real cost difference — measurable
  as an operator reporting that a client's control stopped mattering on a carrier
  whose cache is prefix-based but not automatic, or that cache misses appeared
  because a client relied on the key to steer entries on the target wire.

## Sequence

Implemented as step S8 of the ADR-0052/0053 backlog, after the ADR-0050 window was
found to be avoidable: the tier touches `ir/validate.ts` and `ir/capabilities.ts`,
but `ir/adapters/*` needed NO change at all — the adapters already ignored a marker
they could not place, so the whole decision is a gate verdict plus a count. The
implementing commit ships `ir/cache-markers.ts` (the one place the tier is
resolved), the `cacheDroppable` field, `planCacheMarkers`, the trace field, the
flipped census rows, the amended assertions in `ir-conformance`,
`ir-review-fixes`, `prod-replay-system-placement`, `dial-wire` and
`pipeline/structural-skip`, and this record's move to `Accepted (implemented)`.

Amendment (2026-12-25): the production 400 on `anthropic-messages` (`cache.key`)
moved `key` onto the drop ladder only where no key-addressed cache exists:
`cacheDroppable.key` on Anthropic and Gemini, `planCacheMarkers` using
`cacheTierFor` for every request-level kind, and the amended tests
(`cache-dropped`, `ir-conformance`, `encodability-census` + fixture, `dial-wire`,
`structural-skip`). Adapters again needed no change: Anthropic and Gemini never
read `ir.cache.key`, so the encoded body stays byte-identical, while Chat and
Responses still emit `prompt_cache_key` natively. Docs synced in the same pass:
this ADR and its zh-CN mirror, the ADR indexes, ADR-0008, `protocol-matrix`,
`AGENTS.md` and `protocol-conversion-gates`.
