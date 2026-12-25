# ADR-0012: Routing-Judge-Emitted Thinking Effort (Decision Completeness)

## Status

Implemented — 2026-10-21, amended 2026-12-12 (decision-cache identity appends the raw current prompt; judge input digest = ADR-0001 §4), amended 2026-12-25 (the prompt now STATES the tier/effort orthogonality, the neutral effort ladder is shared by all three criteria variants, and the cache namespace additionally splits on the resolved variant — ADR-0001 §4a). Scope: the routing judge's decision output grows from `{tier}` to `{tier, effort}`, and the trace/result contract gains effort provenance (`effortSource`). Routing cascade = ADR-0001; effort vocabulary and honesty rules = ADR-0003; experience table = ADR-0011; session ratchet = ADR-0002.

## Context

The auto-routing judge decided only WHERE a prompt goes (tier), never HOW DEEP the served model should think (effort) — half a decision: a prompt decided hard enough for the pro tier could still run at the provider's own default (frequently no thinking at all), silently wasting the routing decision. Meanwhile the effort vocabulary (ADR-0003) had exactly four ways to acquire a level, and all four — the client field, a route-entry hit, an `@ocr-effort-*` directive, the model's `defaultEffort` — inject by MUTATING `request.reasoning_effort` before the orchestrator reads it. The trace's `requestedEffort` therefore could not distinguish a client ask from a gateway decision: an honesty gap (the gateway's choice masqueraded as the client's).

Design constraints surfaced in review:

1. **Cost** — a judge-decided level spends thinking tokens the client never asked to spend; the feature must be opt-in.
2. **Cache hygiene** — the decision cache key (`provider::model::sha256(state + "\n---\n" + raw current prompt)`) must not resurrect judge effort after the operator turns the feature off.
3. **Feedback loop** — judge effort flows into the experience table via the existing `judge_confident` write-back; revision must be bidirectional or the table becomes a one-way cost ratchet.
4. **Degraded semantics** — `reasoningDegraded` compares served-rank against the EFFECTIVE ask; when the gateway authored the ask, the trace must still say so.

## Decision

### 1. The routing judge answers TWO questions in ONE call

System One `questions` is a map (`protocols/systemone/types.ts`): the routing judge now asks `tier` (existing) plus `effort` (a `choice` over the full 7-level `EFFORT_LADDER`, `none` included — "no thinking" is a legitimate judgment) in a single judge call — zero extra upstream latency, both native and converted paths iterate the whole map already. The effort question is asked ONLY when the client omitted `reasoning_effort`: an explicit client value is never second-guessed, and omitting the question keeps the answer space minimal. Effort-parse failure never sinks a good tier answer (partial success: tier kept, effort dropped).

The two questions are ORTHOGONAL axes, and the prompt states it (`EFFORT_INSTRUCTIONS`): tier picks how strong the answering model must be, effort how long it should deliberate on this particular ask — so a trivial ask can deserve a strong model at `none`, and a hard one a cheap model at `high`. The effort ladder stays ONE neutral ladder shared by every criteria variant: the profile (ADR-0001 §4a) selects the TIER ladder only — the judge's effort question and its ladder are identical under every variant. A learned row's served `effort` (ADR-0011 §2) rides that row, and a learned row is variant-scoped (ADR-0011 §1), so switching the work profile can select another row's effort (or miss the table and ask the judge again) but never re-asks the effort question with different criteria.

### 2. `effortSource` — the ask's provenance is a first-class fact

`EffortSource = 'client' | 'judge' | 'entry' | 'directive' | 'default'`. The orchestrator snapshots the client's wire value before any injection and attributes each later mutation to its site. The value rides `ExecutionResult.effortSource` (surfaced as `X-OCR-Thinking-Source`), `ExecutionTrace.execution.effortSource`, and the routing `reasonParams`. `requestedEffort` keeps its established meaning — the EFFECTIVE ask the effort machinery served against — while `effortSource` says WHOSE ask it was. `reasoningDegraded` = served-rank < effective-ask-rank regardless of source: a judge-decided level clamped by capability is degraded exactly like a client ask (ADR-0003 honesty rules apply to the gateway's own decisions too). The Thinking block is emitted whenever there is a serve to report: a `none` ask that was NOT served as `none` (an always-think floor or a member `effortMap` raised it) still reports the pair, so the floor is never silent on the wire.

### 3. Config gate — `judge.effortDecision` (default FALSE)

Judge-decided effort spends thinking tokens nobody explicitly ordered, so the feature is opt-in. The decision-cache namespace splits on the flag (`systemone` vs `systemone+effort`) and, since the criteria-profile amendment, on the resolved criteria variant as well (`systemone[+effort][+coding|+general]`; ADR-0001 §4a): toggling the gate — or reading the same state through a different tier ladder — can never resurrect a stale answer from a cache entry recorded under the other mode. The orchestrator injects the return only when the judge's tier was ADOPTED (`decisionSource: 'judge_prior'`); a judge answer that was not adopted contributes no effort. On disk the node is `routing.judge` (schema v14); the runtime reads `config.judge`.

### 4. Effort floats per turn — never ratcheted

The session ratchet pins TIER for model-identity coherence (ADR-0002); effort stays a per-turn judgment with no monotonic floor. A pro-pinned session asked a trivial follow-up is served by the pinned pro model at a low effort — coherence of WHO answers, freedom of HOW DEEP. Decision effort confidence is trace metadata only; it never feeds the ratchet, any directive outcome, or any threshold.

### 5. The experience table learns effort bidirectionally

The existing `judge_confident` write-back already records the served `actualEffort` (ADR-0011 §2) — with judge-decided effort in play, entries gain effort through that SAME path; no new writer is added to the whitelist. Same-source overwrite revises an entry DOWN as readily as up (a fresh confident judgment replaces a stale one), so the table cannot act as a one-way cost ratchet on judge error. A human edit remains the escape hatch (ADR-0011 §2). Two bounds apply to the automatic path since the ADR-0011 rewrite: `effortDecision` may assign a level below the model's `defaultEffort` but never below `judge.effortFloor` (default `low`, clamp ledgered as `effort_change`), and the automatic machinery never steps DOWN in tier — a downgrade is the user's explicit `@ocr-tier-down` only.

## Consequences

- `auto` + `effortDecision: true` = the gateway decides {where, how deep} per prompt; the console's Think column and the `X-OCR-Thinking-Source` header attribute every served level to its author.
- Default off = zero behavior or cost change without operator action; client-explicit requests are bit-identical in every mode.
- Graceful degradation: a judge that omits or garbles the effort answer yields `effort: undefined` — the turn behaves exactly as before this ADR.
- Tests: `judge-systemone` (dual-question contract, parse tolerance, cache namespace split), `judge-criteria` + `work-profile` (the variant namespace suffix and the neutral effort ladder), `reasoning-effort-e2e` (judge injection, client precedence, source attribution on the trace), `trace-persistence` (source survives the disk round-trip), `ocr-headers` (the new header).
