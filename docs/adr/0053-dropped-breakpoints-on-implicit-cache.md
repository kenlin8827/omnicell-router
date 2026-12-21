# ADR-0053 — A Breakpoint on an Implicitly-Caching Carrier Is Dropped

- Status: Accepted (implemented) — the capability table, the gate, the dial scan, the trace field and the ADR-0054 ledger changed in one commit
- Date: 2026-12
- Related: ADR-0033 (vendor-neutral canonical IR), ADR-0052 (declared cache breakpoints on Responses), ADR-0054 (an unrepresentable shape is a tested decision), `docs/design/protocol-matrix.md` §4

## §0 Scope

A client declares a prefix-cache breakpoint. Some carriers have a slot for it
(Anthropic's `cache_control`, Responses' `prompt_cache_breakpoint`), some have no
slot because they cache the whole prefix automatically (Gemini's implicit
`cachedContent`, and Responses for the tool-definition slot it does not model).
This record decides what happens to a declared breakpoint on the SECOND kind: it
is **dropped** — left off the wire, counted on the trace, and never refused.
It does not decide caching policy for an upstream that bills differently, does not
add a breakpoint slot anywhere, and does not touch the usage accounting that
ADR-0033 already pins.

## §1 The defect: a redundant field refused as if it were impossible

Today every foreign breakpoint is refused. That refusal is right when the carrier
would cache a DIFFERENT prefix without it (Chat has no prefix cache of its own: a
dropped marker there means the client pays twice). It is wrong when the carrier
caches the whole prefix anyway, because the marker asks for nothing the carrier is
not already doing:

- Gemini refuses every marker (`cache_item_breakpoint`, `cache_key`) while
  `usageMetadata.cachedContentTokenCount` shows it caching automatically.
- Production replay of session `06999470-fa86-4383-bf26-545cead9210b` counted
  54 `cache_part_breakpoint` + 212 `cache_item_breakpoint` refusals from
  Anthropic-shaped requests before ADR-0052 mapped the part/item slots; the
  remainder that Responses still refuses is the tool-definition slot
  (`cache_tool_breakpoint`), which has no field there — and Responses caches that
  prefix automatically too.

A refusal is the honest answer only when something is LOST. When nothing is lost,
the refusal converts a harmless request into a 400 the client cannot act on, and
the client has no way to know that the marker was redundant rather than fatal.

## §2 The decision: a third tier, not a new refusal and not a translation

`validateCache` currently takes `supported: boolean` and refuses when it is false.
The tier becomes three-valued:

| Tier | Meaning | Wire effect |
|---|---|---|
| `native` | the carrier has a slot at this position | the marker is emitted at the same token boundary |
| `dropped` | the carrier has no slot because it caches the prefix automatically | the marker is DROPPED and counted; the request is admitted |
| `none` | the carrier would cache a different prefix (or none) | refused with the existing code |

Dropping is **not** `translate`: nothing is invented on the wire, no field appears
that the carrier does not define, and the encoded body is byte-identical to the
same request without the marker. That byte identity is the acceptance criterion —
it is what makes the tier a no-op rather than a silent promise.

Dropping is counted, never silent: the trace carries the number of dropped
breakpoints per request, the session aggregate sums it into a SUM + COUNT pair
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
Counting also keeps the tier honest: a marker that is dropped on every request of
this session is evidence that the client is talking to a carrier that did not need
to be asked.

## §3 What it does NOT do — and why that is load-bearing

**`capabilitiesFor('google-gemini').cache` stays `{}`.** Routing must not be
allowed to choose a wire because it declares caching: that would reorder the
operator's declared wire list, which ADR-0033's amendment and ADR-0054 both
forbid, and it would turn a dropped marker into a routing preference. The
tier lives beside the `cache` object as a per-wire fact about HOW a foreign marker
is treated, not as a claim that the wire takes breakpoints.

This also keeps the topK-shaped mistake out: a capability that is "true because the
carrier caches anyway" is not the same statement as "the carrier accepts this
field", and merging the two would make the table lie in the other direction.

## §4 Refusal codes this retires — and the two the implementation corrected

Shipped in the implementing commit, together with their ADR-0054 ledger rows:

- `cache_item_breakpoint` — no longer refused on Gemini or Responses, where the tier is `dropped`. The code
  survives as the verdict label in `planCacheMarkers` and as the encoder-side refusal for a position an
  adapter genuinely cannot encode.
- `cache_tool_breakpoint` — no longer refused on Responses, where the tier is `dropped`. The code stays as the
  verdict label and as the gate refusal for a carrier that cannot express tool breakpoints.
- `cache_part_breakpoint` on `google-gemini` — not refused there either (tier `dropped`); other carriers keep
  their check.

Two rows in the proposal were wrong, and the census found both. They are recorded
here rather than silently dropped, because a decision that changes under contact
with the code has to say so:

- **`cache_key` is NOT dropped, on any wire.** The proposal read a client cache
  key as one more boundary hint. It is not: a key is an ADDRESS — it names which
  cache entry this request's prefix lives in. Drop means "dropping this costs
  nothing", and an address whose drop cannot be reasoned about is exactly the case
  where the tier has no evidence. So `key` stays off the drop ladder even on a
  wire that caches implicitly (`cache-markers.ts` resolves it to `none`
  unconditionally), and `cache_key` stays `permanent` on `anthropic-messages` and
  `google-gemini`. Dropping `part`/`item`/`tool` markers is safe because the
  boundary they name still exists byte-for-byte; nothing about an address is
  preserved by the prefix.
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

Everything else stands: `cache_ttl` on Responses stays refused, and every marker on
Chat keeps its passthrough because Chat is a passthrough carrier rather than an
implicitly-caching one.

## §5 Acceptance

Deterministic, at the IR level, because no directory in this repo has a credential
for a Responses or Gemini upstream (ADR-0054 §1 measured that: zero of them):

1. `pickDialWireDecision(['google-gemini'], 'anthropic-messages', requestWithMarker).admitted === true`
   — the marker no longer makes the only candidate wire unreachable. Pinned in
   `backend/tests/providers/dial-wire.test.ts`, together with `droppedCacheMarkers`
   being present on that pick and ABSENT on the inbound-match short circuit (no scan
   ran, so "unknown" must never read as "zero dropped").
2. The encoded Gemini body is BYTE-IDENTICAL to the body of the same request with
   the marker removed — `backend/tests/ir/cache-dropped.test.ts`. This is the whole
   decision in one assertion, and it is the reason the adapters did not have to
   change: dropping is a GATE verdict about a marker the encoder already ignored.
3. The dropped count appears on the dial result and on the trace
   (`trace.request.droppedCacheMarkers`), computed against the wire that actually
   served — `backend/tests/pipeline/structural-skip.test.ts` proves the end-to-end
   shape: a cache-marked request now reaches the first chain member instead of
   standing it down, and reports `1` dropped.
4. The set of markers that no wire refuses is a recorded decision:
   `every-cache-marker-at-once` in `backend/tests/fixtures/ir/prod-encodability-census.json`
   carries a marker at every site and pins each wire's verdict (ADR-0054).
5. Not asserted, on purpose: that the marker survives, that
   `capabilitiesFor('google-gemini').cache` became non-empty, or that a
   `cachedContents` resource was created. Any of those would be inventing a
   capability the carrier does not have.

## §6 Reopen conditions

- A host appears that claims `google-gemini` or `openai-responses` but does NOT
  cache automatically. The tier is a statement about the carrier family, so a
  counter-example reopens it for that host, not for the family.
- A carrier starts declaring an explicit breakpoint slot. Then the tier becomes
  `native` and this record stops applying to it.
- Dropping starts masking a real cost difference — measurable as an operator
  reporting that a client's marker placement stopped mattering on a carrier whose
  cache is prefix-based but not automatic.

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
