# ADR-0041: Virtual-Model Context Windows — One Declared Table, Every Surface

## Status

Implemented — 2026-12-02.

Governs: `backend/src/providers/virtual-meta.ts` (`VIRTUAL_CONTEXT_WINDOWS`,
`AUTO_CONTEXT_WINDOW`, `virtualContextWindow`, `envelopeOf`),
`backend/src/providers/tier-auto-policy.ts` (`AUTO_PLUS_MIN_CONTEXT`,
`AUTO_PRO_MIN_CONTEXT`, `AUTO_ULTRA_MIN_CONTEXT`),
`backend/src/surfaces/gateway-catalog.ts` (`virtualCapabilities`),
`backend/src/server.ts` (`/v1/models` `metadata.limit.context`,
`/v1/catalog.json`), `backend/src/plugins/types.ts`
(`ClientAdapterHost.catalog?()`), `backend/src/plugins/host.ts`
(`buildClientAdapterHostSdk`), and the consumers in
`plugins/cursor-gateway/common/catalog.ts`,
`plugins/qoder-gateway` (`catalogForConfig`), and
`plugins/jetbrains-gateway` (`junie.ts` profiles / `adapter.ts` setup +
refresh).

## Context

The five virtual rows (`auto` + the `lite` / `plus` / `pro` / `ultra` tier
ladder) have no upstream model of their own, so every surface that publishes
their capabilities had to derive one. Until this ADR the rule was a SAFE MIN:
`Math.min(...contexts)` over whatever catalog records the current member set
returned. That is honest for a combo (any member overflowing breaks the
request) but wrong for a tier alias:

1. **The rung is a property, not a member statistic.** `ultra` means "the
   largest-context pool"; declaring it 200K because one member happens to be a
   200K model turns the rung into a lie, and the next catalog sync silently
   changes the published contract with no code change and no operator action.
2. **The number is consumed by CLIENT pickers, not by the router.** The router
   clamps per request; the number is what a vendor client sizes its compaction
   against. Cursor's converter hard-codes a 200K fallback, so a virtual row
   without a declared capability compacted a 1M-context pool at 200K early —
   verified bug, fixed by advertising the real fact.
3. **The min drifted per surface.** `/v1/models`, `/v1/catalog.json` and the
   host `GatewayCatalog.capabilities` all re-derived the envelope; any surface
   computing its own fallback would publish a different window for the same id.

## Decision

### The table (single source)

| Virtual row | Declared context window |
|---|---|
| `lite` | 128 000 |
| `plus` | 200 000 |
| `pro` | 400 000 |
| `ultra` | 1 000 000 |
| `auto` | 200 000 — the `plus` rung, declared from the table |

`VIRTUAL_CONTEXT_WINDOWS` in `backend/src/providers/virtual-meta.ts` is the
only declaration. `AUTO_CONTEXT_WINDOW` is derived from it
(`VIRTUAL_CONTEXT_WINDOWS.plus`), never typed as a second literal.
`virtualContextWindow(alias)` is the lookup every producing surface uses; no
surface re-declares a number.

### `auto` and cost-mode lite overflow

`auto`'s default smart path serves `plus`, and the judge only raises above it,
so its declared window is the `plus` rung (200K). Cost mode still pins `auto` to
`lite` so cheap simple requests are not overpriced; when an `auto`/cost
lite-lead request does not fit a lite candidate, the gateway escalates to the
bounded escalation tier (`plus` under `COST_MODE_TIER_CEILING`) instead of
serving a 128K window under a 200K declaration. Escalation applies only to the
auto lite-lead path (`allowEscalate`): a concrete explicit model, a client
`forceTier`, `costEscalation: 'never'`, or an applied tier directive (a pin, or
a step that moved the tier) is never substituted (ADR-0011 §5 precedence). A
tier directive also suppresses the lite-lead schema-validation cascade (5A/5B)
and cross-tier capability walks for that turn. The gateway attempts compression
first; a lite candidate whose known window (or gateway context budget) cannot
fit, or an upstream context-window refusal before any stream is committed,
becomes a structural skip and the escalation tail serves the request. The
escalation tail and the 5B cascade pool mirror the tier-pool health fallback:
when every model in the escalation tier is breaker-open the full pool enters the
chain so the pool's last-candidate force-try rule still attempts the escalation
tier instead of silently dropping it. Explicit pins keep their own tier/window
contract.

### Four rules

1. **Tier aliases and `auto` publish the DECLARED window; combos keep the safe
   MIN over members.** `tierAliasEnvelope` passes the declared window into
   `envelopeOf`, which prefers it over the member minimum. `comboEnvelope` is
   unchanged: a combo member set is a routing promise across arbitrary ids and
   an overflowing member really does break the request, so its window is the
   intersection's minimum. A rung with ZERO resolvable members still publishes
   its declared window: every surface lists the virtual rows unconditionally,
   so the number belongs to the rung — an empty row whose window vanished would
   change the contract the moment a member joined.
2. **A window is a contract, never a truncation guarantee.** The declared
   window is what the client will size against; it is not a claim that every
   member can serve it, and it is never enforced by truncating a request or by
   faking a `400`. A rung whose smallest member is below its declared window is
   an OPERATOR CONFIGURATION ERROR, surfaced by the console's pre-save tiers
   check (`POST /api/admin/tiers/check`, warning kind `windowBelowRung`, with
   the member id, its real window and the rung's declared window); the gateway
   still routes and clamps per request exactly as before, and the warning is
   advisory — saving is never blocked.
3. **Every capability surface reads the envelope; none re-derives.** One
   derived fact feeds all publishers: `/v1/models` (`metadata.limit.context`),
   `/v1/catalog.json`, the host `GatewayCatalog.capabilities`
   (`virtualCapabilities(env)`), and every gateway plugin through
   `host.catalog()`. A plugin that needs the window inside a client-adapter
   hook (the jetbrains Junie profiles, which store ONE `maxContextLength` per
   profile file) reads the same snapshot through the new OPTIONAL
   `ClientAdapterHost.catalog?()` seam — an additive seam, so
   `PLUGIN_ENGINE_VERSION` does not move and a hook on an older gateway falls
   back to its package default.
4. **The thinking ladder is not part of this table.** Virtual rows keep the
   existing "members exist → advertise the full ladder, clamp per request"
   rule (`virtualCapabilities`), because the gateway clamps and reports the
   served level on `X-OCR-Thinking-*`. Windows and efforts are separate facts
   and evolve separately.

### Per-plugin applicability

| Package | Window surface | Behaviour under this ADR |
|---|---|---|
| `cursor-gateway` | catalog projection: `context_token_limit` = the 200K default tier, `context_token_limit_for_max_mode` = the declared cap, `auto_context_max_tokens` = the cap | A declared window above 200K on a model that serves a max rung is published as the vendor's two-axis pair plus a `context` enum (`200k`…`1m`, the larger member `increases_model_cost`) and one `variants[]` row per (window, level) — large-tier rows `is_max_mode`, the pre-checked row flagged the default for both modes. Every row carries a value for EVERY declared parameter (the pre-checked row's `thinking_level` is the synthetic `default`, which the gateway's reader drops): the client heals a missing parameter to its first enum value before matching, so a row omitting one can never match and the click snaps back to the default row (the 1M window was unselectable for exactly that reason). At or below 200K, or with no max rung, one real window and no selector. |
| `qoder-gateway` | catalog projection: `max_input_tokens` = the declared cap, `context_config` = the vendor's window ladder | Consumes the envelope. `context_config` mirrors the vendor's product policy: 200K is the DEFAULT tier even on a 1M model, 400K / 1M are added when the cap serves them, the real cap is the top tier, and a model at or below 200K gets a single tier. A cap that rounds onto a ladder label keeps its raw count as the key, so no tier is silently overwritten. |
| `jetbrains-gateway` | Junie profile files: one `maxContextLength` per profile | `JunieModelEntry.maxContextLength` carries the declared window per id; `buildJunieProfiles` resolves operator `junieMaxContextLength` (force ONE value) → entry window → `128 000` fallback. Setup and model-surface refresh read `host.catalog?.()`. |
| `antigravity-gateway` | none — relabel-only aliases; the installed client resolves a compiled id/enum table and its 256K/512K/900K selector is hardcoded UI, never on the wire | N/A — nothing to publish. |
| `opencode` client sync | no window field in the materialized def | N/A. |

## Consequences

- One table changes every surface at once; adding or retuning a rung is one
  edit in `virtual-meta.ts` plus tests, not a sweep across producers.
- A virtual row's advertised window no longer fluctuates with the member set,
  so a client's compaction budget is stable across catalog syncs.
- The declared window can overstate what the current membership can serve.
  That is accepted deliberately (rule 2): the rung is the routing promise, the
  per-request clamp is the safety net, and a weak member is an operator
  configuration error to surface, not a number to hide behind.
- `auto` publishes 200K while cost mode still keeps small requests on lite; an
  over-window lite attempt becomes a structural skip to the escalation tail and
  the trace reports the actually served model and tier.
- The console client-setup context-window choices take their lite/plus/ultra
  values (128K = 128000, 200K, 1M) from the frontend mirror of
  `VIRTUAL_CONTEXT_WINDOWS`, not from re-typed binary literals; the unpicked
  client override default is the plus rung (200K), matching `auto` so the
  console's untouched picker cannot exceed the declared contract; a previously
  stored 256K default (262144) is normalized to it on read and when replayed
  by auto-resync. Virtual aliases
  resolve their declared windows even without a live registry (standalone CLI).
  Claude's fleet hint includes `auto`'s declared window when an auto slot is
  explicitly configured, and caps an oversized explicit hint at that 200K.
- The 200K DEFAULT tier is CLIENT product policy, not a gateway fact:
  `cursor-gateway` and `qoder-gateway` both publish it as the normal-mode window
  because their vendor catalogs do (Cursor's grok-4.7: 256K normal / 500K max;
  Qoder: 200K default even on a 1M model). The declared window always rides the
  max-mode / real-cap field, so the client can raise it, and the gateway still
  clamps per request.

## Alternatives rejected

- **Per-pool intersection.** Makes every rung as small as its worst member; a
  single small model added to `ultra` would silently halve the advertised
  window. Rejected: that is exactly the drift the table removes.
- **Safe-min everywhere (status quo for tiers).** Rejected as in Context.
- **A second per-surface constant table.** Rejected by the single-source rule;
  drift twins are identical today and divergent after the next edit.
- **Setting each client's own default.** Rejected: the client cannot know the
  pool; the gateway does.

## Regression surface

- `backend/tests/providers/virtual-context-windows.test.ts` — envelope windows
  for `auto` / `lite` / `plus` / `pro` / `ultra` (declared) and combos (safe
  min).
- `backend/tests/pipeline/context-escalation.test.ts` — cost-mode auto keeps
  lite for a fitting request, escalates gateway/upstream context overflow to
  plus, leaves explicit models, bare `lite`, `forceTier`, `costEscalation:
  'never'`, and applied tier directives (pin and moved step, smart and cost)
  unsubstituted, suppresses the schema cascade and capability escalation past a
  tier directive, and force-tries a breaker-open escalation target (direct tail
  and 5B cascade).
- `backend/tests/surfaces/gateway-catalog.test.ts` — virtual capabilities
  advertise the declared `contextWindow` (a `pro` row reports 400K, not a
  member's 1M).
- `backend/tests/opencode/jetbrains-junie.test.ts` — per-entry
  `maxContextLength`; operator override wins; fallback when absent.
- `backend/tests/routes/tiers-check-window.test.ts` — the `windowBelowRung`
  advisory: a member below its rung is reported, one at or above is not, and a
  member without a catalog window is "not stated" (no warning).
- `plugins/cursor-gateway/tests/catalog.test.ts` — the multi-window rule
  (the `200K` + declared-cap pair, the `context` enum and the per-(window,
  level) variant rows appear only when the cap is above 200K and the ladder has
  `max`; every variant carries a value for every declared parameter id; no
  fixture needs a table constant).
- `plugins/qoder-gateway/tests/catalog.test.ts` — the `context_config` ladder
  (200K default even on a 1M model, the real cap as the top tier, a single tier
  at or below 200K, and a cap that rounds onto a ladder label keeping its raw
  count so no tier is overwritten).
