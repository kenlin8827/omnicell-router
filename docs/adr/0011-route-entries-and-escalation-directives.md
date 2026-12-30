# ADR-0011: Route-entry Experience Table and Explicit Escalation Directives

## Status

Implemented — 2026-10-21. **Revised 2026-12**: the automatic repeated-prompt escalation ladder
(`retry-escalation.ts`, `SessionRetryState`, the `correction` write-back, the
`routeEntries.escalateOnRetry` knob) was deleted and replaced by the explicit `@ocr-*` directive
surface described in §4–§6. The experience table's lookup scope is unchanged; §2 now excludes
session-ratchet rewrites from the `judge_confident` write. Routing cascade =
ADR-0001; sessions/ratchet = ADR-0002; routing-judge effort = ADR-0012; entry-mode autonomy =
ADR-0014. **Amended 2026-12-25**: §1–§3 — a learned row is scoped to the criteria variant it was
earned under (ADR-0001 §4a): one row per (prompt, variant), a lookup serves only the resolved
variant, and a human row answers every variant.

## Context

The retired local classifier and the learning flywheel are gone (ADR-0001), so the gateway keeps memory in exactly
one place: a per-prompt experience table. That part works — a recurring developer prompt is
served at the tier that served it well, without paying for a routing-judge call.

The first revision also added an automatic escalation ladder: a re-sent identical prompt was
read as "this answer wasn't good enough" and climbed effort → tier. In production that heuristic
carried four defects that no amount of tuning removed, because they are semantic, not
parametric:

1. **Repeat ≠ dissatisfaction.** Regenerate ("give me another version"), a double-send, and a
   client-side retry button all produce byte-identical repeats. None of them necessarily wants a
   more expensive model, and the gateway pays for the guess in real money.
2. **The signal's scope did not match the effect's scope.** The user expressed an opinion about
   ONE answer; the tier step rode the ratchet, so it became a session-wide ceiling. Every later,
   unrelated question was billed at the escalated tier.
3. **The length floor was language-blind.** `≥20 characters` is ~3 English words but a whole
   Chinese sentence, so a typical correction in the product's primary language ("still not right,
   do it again") was silently filtered as noise.
4. **The `correction` write-back used the weakest evidence for the strongest write.** "The next
   message had a different prompt" cannot distinguish acceptance from abandonment from ordinary
   conversation flow, yet it wrote a `confidence: 1.0` row that outranked `judge_confident`.

Explicit control fixes all four by construction: the user states the intent, the effect is
scoped to the turn, and nothing is inferred.

## Decision

### 1. RouteEntry — one row per normalized prompt

`{ promptHash, tier, effort?, source, confidence, sessions[≤20 LRU], hitCount, createdAt,
updatedAt, snippet?, criteriaProfile? }`, persisted whole-file at `<envRoot>/data/route-entries.json` (2s debounced
save; a crash loses at most the debounce window; file `version: 2`). `promptHash` = sha256 prefix
(16 hex) of the whitespace-collapsed prompt. Directives are scrubbed out of the chain BEFORE
hashing (§4), so a directive-bearing turn hashes exactly like its directive-free twin. `snippet` =
first 200 chars, display/edit aid only, gated by `routeEntries.snippetEnabled` (default ON — same
default-visible + explicit-opt-out stance as session `attachOrigin`; the flag gates NEW snippets
and never deletes stored ones). Storage bound: `maxEntries` (default 5000 rows), LRU eviction by
`updatedAt` — **human rows are exempt** (operator intent outranks capacity pressure).

**A learned row is keyed by (prompt, criteria variant).** The judge that earns a `judge_confident`
row read one ladder (ADR-0001 §4a), and its confidence is confidence in THAT ladder — so the row
lives at `promptHash#criteriaProfile` and a lookup serves it only while the request resolves to
that variant. One prompt may hold several learned rows (one per variant — an install on
`routing.auto.workProfile: auto` resolves the variant per request); they coexist instead of
overwriting each other, and switching the work mode stops serving the other variant's judgments
without deleting them (switching back serves them again). A `human` row lives at the plain
`promptHash`, carries no variant, and answers every one of them — operator intent is a decision
about the prompt, not about a ladder. Rows written before §4a existed are STORED as `balanced` rows
(that was the only ladder then) but flagged `legacyVariant`, and a flagged row still answers another
variant as a weaker prior: it predates the ladder question, so refusing it would silently discard a
gateway's whole accumulated experience on upgrade. The flag clears the moment a producer rewrites the
row under a variant (that IS a judgment about that ladder), and a human row never carries one. An
unknown variant value degrades to `balanced`. Loading a file also re-asserts the write invariants: a
prompt with a human row keeps none of its learned rows (a leftover would be a console phantom that
can never hit), and two rows competing for one (prompt, variant) key keep the newer `updatedAt`. The
console shows each row's scope (`criteriaProfile` is absent on a human row).

### 2. Write whitelist — two producers, nothing else

- `judge_confident`: a routing-judge tier at/above 0.85 confidence, recorded POST-success with the
  tier that ACTUALLY served (failover/cascade truth beats intent). Only an ADOPTED judge
  (`decisionSource: 'judge_prior'`) writes; a judge answer that was not adopted never
  does. Schema-cascade turns are skipped — the lite lead owns those tier outcomes. When the
  adopted judge also decided the effort (ADR-0012), the SERVED `actualEffort` rides the same write.
  A turn whose tier was REWRITTEN by the session ratchet is skipped too: a downgrade intercept,
  or the sticky strategy holding its peak, makes the served tier SESSION evidence, not evidence
  about this prompt. Persisting that ceiling under the prompt hash would seed every future
  conversation with one conversation's peak. A monotonic UPGRADE keeps the judge's own proposed
  tier and remains writable. The write lands in the namespace of the resolved criteria variant the
  judge read (`criteriaProfile`, ADR-0001 §4a) and never creates a row while a human row exists
  for the prompt — it could never be served.
- `human`: a console edit. Confidence 1.0 and IMMUNE to automatic rewrite — operator intent
  outranks observed evidence; delete the row instead. It replaces the prompt's learned rows (the
  human row answers every variant, so they could never be hit again) and carries no variant of
  its own.

Priority: `human > judge_confident` — structural: a human row sits at the prompt's plain key and
a learned row at `promptHash#variant`, and a lookup checks the human row first. Rows persisted by
the retired `correction` producer (and by the pre-rename `l2_confident` source) are folded into
`judge_confident` at load and keyed as `balanced` (they are ordinary learned routes now; no dead
source label survives on the console).

**Directives never write back.** A manual override is a decision, not statistical experience —
baking it into the table would turn one user's one-off cost decision into everyone's routing.
Enforced at the `judge_confident` write gate: a turn whose directive CHANGED an axis skips the
write entirely (a no-op directive changed nothing, so its ordinary observation stays learnable).

### 3. Cascade position — lookup before the judge and policy

`explicit rules → experience lookup → routing judge (prior) → auto policy (judge adoption >
default plus tier) → session ratchet → directive`. Numeric layer names are
retired; provenance is `decisionSource`. An entry hit short-circuits the judge and the policy
(the table IS a prior judgment; `decisionSource: 'route_entry'`, reasonCode `entry.hit`) and
applies the entry's `effort` unless the client sent an explicit one. The lookup is variant-scoped
(§1): the resolved criteria variant (ADR-0001 §4a) selects which learned row may hit, so a row
earned under another ladder is a miss — the judge decides under the current ladder and writes
that variant's row — while a human row answers every variant. Explicit choices
(`force_tier` — including mode-forced ones, named models, combos) skip the table entirely.

Lookup itself stays on every primary turn, not only a session's first prompt: recurring later
prompts ("run the tests", "fix the lint error") can still skip the judge. The ratchet makes a
lower entry a no-op and forbids the downgrade, while a higher entry can only raise the turn — the
same monotonic bound every automatic producer obeys (§6). Tool-loop continuations never consult
it (`isPrimary` is false), and a directive-only turn carries no prompt identity at all.

A judge answer is adopted only at/above the confidence floor and inside
`routing.auto.allowedTiers`; otherwise the default plus tier answers. There is no learned policy
(ADR-0001 §2b).

### 4. `@ocr-*` directives — vocabulary and the scrub contract

Two forms per axis, one configurable namespace (`<prefix><suffix>`):

| token (default prefix) | effect |
| --- | --- |
| `@ocr-tier-up` | tier + 1 for this turn |
| `@ocr-tier-down` | tier − 1 for this turn |
| `@ocr-effort-up` | effort + 1 for this turn |
| `@ocr-effort-down` | effort − 1 for this turn |
| `@ocr-tier-lite` / `@ocr-tier-plus` / `@ocr-tier-pro` / `@ocr-tier-ultra` | PIN the turn to that tier |
| `@ocr-effort-none` … `@ocr-effort-max` (7 levels) | PIN the turn to that thinking level |
| `@ocr-continue` | NO axis effect — continue the previous reply |

STEP is relative to what the turn would otherwise have served. PIN names the destination
outright — and that is the form the session ceiling makes necessary: the ratchet bounds AUTOMATIC
escalation per session (ADR-0002/ADR-0014), so "I know I want ultra, now" must be expressible in
one token instead of counting `-up` presses (which still works: steps net out, so two `-up` equal
`tier-ultra` unless a clip intervenes). Both forms share one property: they act on the turn,
never on the session.

A PIN is a manual override, so it may point BELOW the automatic decision — that is an explicit
downgrade, legal only on user instruction (section 6), and ledgered with `direction: 'down'` so
the console can show whose judgement landed. When a pin and steps share an axis, the LAST pin
wins and the steps are recorded as `ignoredSteps` / `ignoredCause: 'pin_wins'` — never silently
dropped. A pinned effort is written as the turn's absolute ASK, verbatim; the SERVING model then
translates it through its own `effortMap` and capability-clamps it exactly like a client's explicit
`reasoning_effort` (degraded-or-equal by default; see the fallback policy in section 6) — the serving ladder is not known when the directive is
applied, so the capability truth is routing-time, surfaced as `reasoningDegraded` /
`X-OCR-Thinking-Degraded`, never a pre-pick guess.

`@ocr-continue` sits outside the axes: a content-level token with NO tier/effort effect — its
entire semantics are the scrub plus the directive-only drop (below). Alone on the last user
message the turn continues the previous assistant reply at the unchanged level; the ledger
marks it `axis: 'continue'` so a promptless turn stays auditable.

**The namespace is configurable** (`directives.prefix`, default `@ocr-`). `ocr` is a common
industry acronym: an OCR-domain prompt may legitimately say `@ocr-pipeline` or `@ocr-v2`, and a
reserved namespace that collides with the customer's own domain vocabulary cannot be mitigated by
wording alone — it has to be relocatable without a code change. Validation is a closed shape —
`@` + lower-case slug + a trailing separator (`-`, `_`, `.`, `:`), 3–32 chars — so
`<prefix><suffix>` stays unambiguous; anything else falls back to the default at load (a bad
value must never silently widen or narrow what the gateway rewrites). Tokens are matched with a
word-character left boundary, so ordinary prose that merely CONTAINS the substring
(`alice@ocr-corp.com`) is outside the namespace. Relocating the prefix turns previously written
tokens into ordinary text (they are no longer scrubbed) and costs exactly one prompt-cache miss.
`directives.enabled: false` is a kill switch: no scrub AND no effect — the tokens then travel as
plain text. Both keys are hot-applied on console save (`pipeline/directive-gate.ts`).

Both contracts are unconditional and stateless (`pipeline/directives.ts`):

**SCRUB — every request, every message.** Every `<prefix>…` token is removed from EVERY role
(system / developer / user / assistant / tool) and every text part; a line that became blank only
because of the removal is dropped; a **user** message left with no content at all is dropped
(system / assistant / tool messages survive even when fully emptied). The
upstream-facing payload must be byte-equivalent to one that never carried a directive, so the
vendor never sees a reserved word and the prefix cache stays stable across turns. Unknown
`@ocr-*` tokens are scrubbed too (a typo must not leak) and reported to the ledger. The scrubbed
chain is what feeds hashing, snippets, traces and session identity. Capture stores a separately scrubbed projection of the original client-protocol envelope, never the IR snapshot, so observability does not rewrite the client's protocol.

A message left with nothing but directives ("just continue") is dropped entirely; the chain then
ends on the previous assistant turn, which IS the continue semantic. Such a turn carries no prompt
identity of its own, so it can neither hit nor rewrite an experience row.

**APPLY — positional.** Only the LAST client-authored `user` message may act, and only for THAT
turn. This is what makes repeat sends idempotent: clients resend the whole history every turn, so
an effect read from any earlier message would re-escalate on every request. Tool results,
assistant text and system prompts are scrubbed but NEVER effective — otherwise a fetched web page
could force tier upgrades (cost amplification). Multiple tokens on one axis net out in order
(`up` then `down` = 0).

Operator-facing syntax reference: `docs/design/directives.md`.

### 5. Directive scope, clamps and precedence

- **Tier** is applied AFTER the session ratchet: a directive is a per-turn overlay, so it never
  raises `session.maxTier` and never re-pins the session (the turn is the signal's scope). On a
  directive tier turn the session pin is deliberately not followed, otherwise the directive would
  be a no-op for every established session.
- **Effort** baseline = the effective ask in play at that point — the client's own value, else the
  experience-table hit / adopted-judge injection, else the served model's `defaultEffort`. A STEP is
  therefore relative to what the turn WOULD have served (the same symmetry as the tier axis, which
  steps from the post-ratchet decision, not from an absolute tier), and it is range-clamped against
  the pre-pick model's declared ladder (up-steps treat the ladder as a range, down-steps
  degrade-or-equal). A PIN is the raw ask: the serving model maps it (`effortMap` first) and
  capability-clamps it exactly like a client field. Either result is written before model matching
  so an effort-aware pick can honour it; provenance becomes `effortSource: 'directive'`.
- Clamps: tier ∈ [lite, ultra], effort ∈ [none, max]. Clipped steps are reported as
  `clamped: true` in the ledger. A pin cannot be out of range (the vocabulary *is* the range); its
  capability handling is the serving plane's, reported as `reasoningDegraded`.
- Pin vs step on one axis: the pin wins, the ignored steps are counted (`ignoredSteps`), and both
  forms may coexist in one message.
- Precedence (high → low): client-explicit `model` / `force_tier` / combo → `@ocr-*` directive →
  adopted judge (tier, and effort above the floor) → default plus tier →
  experience table. An explicit client choice outranks a directive
  (`directive_ignored {cause: 'explicit_choice'}`).
- A tier directive outranks every automatic tier-raiser for that turn: when it applies (any pin,
  or a step that moved the tier) the context-overflow escalation tail, the lite-lead
  schema-validation cascade (5A/5B), and cross-tier capability walks
  (`findCapableModelsAcrossTiers`) stay off, so the chosen tier is served or fails honestly
  instead of being overridden.
- A directive-only prompt that would leave the chain with no user message at all is a loud 400.

### 6. Automatic machinery never steps down

Tier: a judge adoption and the experience table may only RAISE a turn
above the default plus tier (the existing monotonic ratchet, ADR-0002/ADR-0014). Downgrading is reserved
for the explicit directive levers. Rationale is
asymmetric harm: an over-served turn costs money (visible, bounded, reversible), an under-served
turn costs answer quality silently. A prompt-level judge deciding "this is not worth that much money"
needs budget and priority context it structurally does not have — that is a policy call, and
policies belong to the operator and the user.

No automatic mechanism may serve below the default plus tier. The retired
tier-selection learning policy was the one historical exception (a finalized-observation
ledger the operator enabled); schema v16 (ADR-0001 §2b) deleted it with its ledger,
so a plain auto turn can only ever serve `plus` or higher. The session ratchet still
blocks a mid-session automatic downgrade.

Effort keeps one bounded exception: `judge.effortDecision` may assign a level below the model's
`defaultEffort`, but never below `judge.effortFloor` (default `low`). The effort question is only
asked when the client omitted the field, so a client-explicit ask is never overridden at all, and
the orchestrator injects the answer only when the judge's tier was ADOPTED (a prior-only judge
does not set effort). A floor clamp is ledgered as `effort_change`. Effort has no session state
and never invalidates a prompt-prefix cache, which is why it is safe to bind this way and a tier
downgrade is not.

**Capability matching is a policy, not a silent assumption.** A serving model's declared ladder
often omits the requested rung. `routing.effortFallback` decides what is served then: `down`
(default) takes the highest declared level at/below the ask — the ask is a CEILING, the historical
degraded-or-equal contract; `up` takes the nearest declared level above the ask and falls back to
the highest below only when nothing sits above (ceil-else-floor); `nearest` takes the smallest
absolute rank distance, a tie going to the lower rung. An explicit `none` is never raised (thinking
off is a request, not a mismatched rung); the always-think floor (ADR-0035) still applies.
`up`/`nearest` spend MORE thinking than the client asked for, so they are opt-in and the serve is
still reported honestly through `actualEffort` / `X-OCR-Thinking-Actual` (`degraded` stays false
for an upward serve). The policy feeds both selection (`bestEffortMatch`) and the serving clamp
(`resolveServedEffort`, directive steps).

### 7. Config and the ledger

`routeEntries: { enabled (default true), snippetEnabled (default true), maxEntries (default 5000) }`
— hot-applied on every console save. The retired `escalateOnRetry` key is stripped at load so it
cannot round-trip into a saved config. `directives: { enabled (default true), prefix (default
`@ocr-`) }` — validated at load by `resolveDirectivePrefix` and hot-applied through
`pipeline/directive-gate.ts`, because the namespace is a per-request scrub contract and a stale
copy would silently stop scrubbing the namespace the operator just changed.
`judge: { …, effortDecision, effortFloor }` at runtime (materialized as `routing.judge` on disk,
schema v14); `routing.effortFallback` (schema v17) is read per request, so a console save is hot.

The `routing-ledger` (`<envRoot>/data/routing-ledger.jsonl`, append-only, prompt HASHES only,
64 MB cap + one warn) records: `entry_hit`, `entry_write`, `directive_applied` (axis, mode
`pin`/`step`, token, direction, from/to, delta, clamped, ignoredSteps), `directive_ignored`
(cause), `directive_unknown` (token), `effort_change`
(judge floor clamp). Pure observability — never read back for routing.

## Consequences

- Escalation is now deterministic, idempotent and auditable: one token in, one step out, for one
  turn. Re-sending the same history five times produces five identical turns.
- Removed with the heuristic: the three-condition detector, the A3 capability jump, the
  `correction` write-back (and its sticky priority), the shadow-mode knob, and the two
  length-based skip paths. `SessionRetryState` / `recordTurnOutcome` are gone; sessions no longer
  carry retry bookkeeping.
- Cost control stays explicit: automatic upward pressure is the ratchet plus an adopted judge;
  there is no automatic downward movement, so the per-turn downward levers are the explicit
  directives (and the session TTL).
- Known edge: a client whose own protocol swallows `@ocr-*` (e.g. it strips markup from outgoing
  text) simply never triggers a directive — it degrades to plain routing, never to a wrong one.
- Tests: `directives` (scrub/apply pure functions, prefix validation/relocation, pin semantics
  and pin-over-step precedence), `route-entries` (store semantics), `route-escalation-e2e`
  (orchestrator integration: per-turn scope, idempotence, injection defence, explicit-choice
  precedence, relocated prefix and the `enabled: false` kill switch, absolute pins including a
  pin below the ratchet ceiling, ledger).
