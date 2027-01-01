# ADR-0014: Entry-Mode Autonomy — Tier & Effort Switching Matrix

- **Status**: Implemented
- **Amended 2026-12**: explicit models are NEVER cross-model substituted — the execution chain is the named model alone (in-place same-model retry and credential re-spread stay). Previously the chain was `[named, ...tier pool]` (silent in-tier substitution, e.g. qwen → glm). Per-request opt-in: `router_options.failover: true`. The old 'failover within its tier' contract contradicted this ADR's own rationale #1 (silent drift must fail loud) and is retired.
- **Date**: 2026-10-21
- **Related**: ADR-0001 (routing pipeline), ADR-0002 (sessions/ratchet), ADR-0003 (model addressing), ADR-0011 (escalation directives), ADR-0012 (routing-judge effort)

## Context

A gateway serves several entry modes on one wire: the `auto` cascade, the tier-forced aliases
(`lite/plus/pro/ultra`), the global routing-mode lever (`routing.mode: cost|quality`),
client-sent `router_options.force_tier`, explicitly named models (full id / `#variant` / bare
upstream name), and configured combos. Each mode carries a different client intent — but every
tier/effort mutation the gateway can perform (session ratchet, escalation directives, schema-assertion
cascade, cross-tier pool tail) must know WHICH intents authorize it. A 2026-10-21 audit found
three paths where a FORCED tier was silently crossed (details in §History); this ADR freezes the
corrected matrix as a contract.

## Decision — the autonomy matrix

| Entry mode | Tier may move by gateway judgment? | Effort may be inferred? | Session interaction |
| :--- | :--- | :--- | :--- |
| `auto` (bare alias) / unregistered names (resolve to `auto`, §1 step 7 of ADR-0003) | **YES** — full autonomy | YES (routing judge, entry table, `@ocr-*` directives) | `'ratchet'` — upgrade, downgrade interception, pin read/follow |
| Forced tier: tier alias (`lite`/`plus`/`pro`/`ultra`), `routing.mode` lever, `router_options.force_tier` | **NO** — the forced tier is a contract | NO inference (client value / variant pin / model spec only) | `'explicit'` — recorded, proposal NEVER rewritten downward; a forced tier ABOVE the peak is a sanctioned ceiling rise (re-pins the session, as any upgrade); at/below the peak the pin is followed only when it belongs to the forced tier's live `tierPool` (and its cheapest price bucket when `costOrder` is active), never by home-tier `m.tier` equality; a pin outside the pool is neither followed nor rewritten (untouched for later auto turns); policy-excluded (`tiers.exclude`) and zombie ids repair to the forced tier's healthy head; the empty-tier degraded landing still follows |
| Explicit model (full id / `#variant` / bare name) | **NO** — the named model serves or errors; NEVER substituted (no cross-model failover; in-place same-model retry and credential re-spread stay). A client may opt in per request via `router_options.failover: true` | NO inference (same as forced tier) | `'explicit'` — plus pin write-back when the named model served |
| Combo | **NO** — the composition is authoritative | NO | `'bypass'` — no session entity, no pin, no ceiling |

### What counts as a tier move (all gated to the auto family)

- **Monotonic session ratchet interception** — `session.sticky` / `session.ratchet` /
  `session.preserved` rewrites (session-manager `applyRatchet`, `allowIntercept`).
- **Escalation directives** — `directive.tier_up` / `directive.tier_down` /
  `directive.effort_up` / `directive.effort_down` (ADR-0011): applicable only to the auto family
  (`sessionMode === 'ratchet'`); an explicit client choice outranks them and they say so in the
  ledger. They are also the ONLY legal downgrade source.
- **Schema-assertion lite-lead cascade** — 5A/5B: lite first, assert, escalate to
  `fallback.escalateTier` on failure. Applies only to the auto family; both directions are tier
  moves (lite-lead serves BELOW a forced plus; the escalation call serves ABOVE a forced lite).
  Cascade eligibility skips the pre-execution auto draw, so each served stage draws exactly
  once, never for a model the request discards. A session pin does not suppress the cascade.
  Under a `cost` mode pin the escalation target is clamped DOWN to
  `COST_MODE_TIER_CEILING` (`plus`, ADR-0001 §2), and `routing.costEscalation: 'never'`
  refuses the lite lead outright.
- **Cross-tier pool escalation tail** — `executeCandidatePool({ allowEscalate })` appends plus
  candidates behind an exhausted lite chain. Applies only to the auto family
  (`!explicitModel ∧ !force_tier ∧ tierCrossPolicy='allow_escalate' ∧ tier='lite'`).
  Under a cost pin its append target is the clamped `plus` ceiling, and
  `routing.costEscalation: 'never'` suppresses the tail entirely (ADR-0001 §2).

### What is NOT autonomy (applies in every mode)

- **Capability clamps** — effort maps and `resolveServedEffort` translate the ask to what the
  serving model supports (`reasoningDegraded` honesty, ADR-0012). Translation, not judgment.
- **Model `defaultEffort`** — serving a model at its own declared default level (ADR-0012
  `effortSource: 'default'`) is the model's spec, not an inference about the request.
- **In-tier failover** — breaker-driven candidate walks never leave the tier pool; walk bounds
  per mode (auto: the shared failover window `retry.failover.windowMs`, default 180 s; combo: chain
  length; explicit: chain of ONE — a named model is never substituted, `router_options.failover` is
  the only per-request opt-in).

## Rationale

1. **A forced choice is a routing decision the client already made.** Silently crossing it is
   the same invisible billing/model drift the combo fail-fast contract exists to forbid
   (ADR-0003) — in BOTH directions: a forced plus must not be lite-led into cheaper models, and
   a forced lite must not escape into plus on an outage or a schema failure. Fail loud instead.
2. **The ratchet protects auto conversations, not client-authored choices.** A forced alias
   mid-conversation is a one-turn override: at or below the session peak it never downgrades
   or rewrites anything (a later bare `auto` turn still rides the peak); a forced tier ABOVE
   the peak is a sanctioned ceiling rise (re-pins like any upgrade).
3. **Observability stays honest.** Forced turns carry the `explicit.model` / `forced` reason
   vocabulary — never a tier-judgment code with a badge (ADR-0001 §4 explicit-model honesty).

## Implementation anchors

- `orchestrator.ts` §4A `directivesApplicable` (explicit-choice gate); `routeAutoDecision` entry gate (`!force_tier`);
  `RouterEngine.routeAsync` forced early-return (routing judge unreachable for forced tiers).
- `orchestrator.ts` §4 `sessionMode` resolution — `explicitModel || force_tier → 'explicit'`.
- `orchestrator.ts` §5 cascade gate (`!explicitModel ∧ !comboId ∧ !force_tier`);
  direct-path `allowEscalate` tail gate; combo `needsSchemaValidation: false`.
- `session-manager.ts` `applyRatchet({ allowIntercept })` — explicit mode records without
  rewriting; bypass never calls it.

## History

- 2026-10-21: audit found forced tiers crossed by the schema cascade (both directions), the
  plus pool tail, and ratchet interception; all three gates closed and
  `retry.test.ts` rewritten to encode the contract (auto entry-hit lite keeps the tail;
  forced lite fails loud).
- 2026-10-21: pin-follow refinement — a forced turn follows the session pin only within the
  forced tier's live `tierPool` (and cheapest price bucket when `costOrder` is active, never
  home-tier `m.tier` equality — KV affinity without dragging cost mode onto flagship pins),
  repairs policy-excluded (`tiers.exclude`) and zombie ids to the forced tier's healthy head,
  and keeps the empty-tier degrade landing; a pin outside that pool is neither followed nor
  rewritten (`pin-eviction.test.ts` cross-tier-move assertion updated accordingly).
- 2026-11-28: a cascade-eligible turn now SKIPS the pre-execution auto draw — previously the
  placeholder pick advanced the rotation cursor for a model the cascade then discarded, so a
  `round_robin` pool served every second draw (`cascade-single-draw.test.ts`).
