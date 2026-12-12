# ADR-0035 — One Catalog-Def Contract For Every Model-Service Plugin

- Status: Accepted (implemented)
- Date: 2026-11-21

## Context

A model-service plugin (`-models` half, ADR-0017) answers one question for the
gateway: *what is this vendor model?* The answer is a models.dev-shaped model def
written into `<ocrHome>/providers.json`, and the gateway reads it for routing,
capability badges, the effort ladder, and the console catalog. Each plugin used
to build that def by hand, in its own `xxxCatalogToDef`.

Two plugins, two answers, one of them wrong:

- `workbuddy-models` published `reasoningOptions` from the vendor's own effort
  table, and documented *why* a level-less `toggle` is unsafe.
- `qoder-models` wrote `reasoningOptions: [{type:'toggle'}]` for **every**
  reasoning model, justified in a comment as "the catalog publishes no tier
  table, and the gateway must never CLAIM a level ladder it has no evidence for".

That comment was false. The qoder catalog row carries the table:

```json
"thinking_config": {
  "disabled": {},
  "enabled": { "efforts": { "high": {"is_default": true}, "low": {}, "max": {} },
               "is_default": true }
}
```

The plugin dropped the field, wrote a toggle, and the toggle was worse than
nothing. `effortLadderFor` (`backend/src/providers/boot-direct.ts`) resolves a
level-less toggle to `[]`, and `matchEffortToSupport` (`backend/src/types/router.ts`)
returns `candidates[0] ?? 'none'` — so **every** requested effort level collapsed
to `none`. A client asking GLM-5.4 for `high` silently got the cheapest depth.
On the models whose vendor forbids turning thinking off (`thinking_config` with
an `enabled` block and no `disabled` block), `none` is not merely cheapest but
rejected: HTTP 400, upstream code `1210`
(`该模型始终思考，不支持关闭思考；请使用 low、high 或 max` — "this model always
thinks and cannot turn thinking off; use low, high or max").

The failure was silent by construction: no client error on the models that
tolerate `none`, just a wrong depth and a wrong bill; a 400 only on the models
that refuse it. Nothing in the gateway could detect it, because the gateway was
told "this model has no explicit level control" and behaved correctly given that
lie.

## Decision

**1. One mapper, and no plugin hand-builds a def.** `toOcrDef` in
`backend/src/plugins/catalog-def.ts` turns a normalized `VendorCapabilities`
into the def the pull engine writes. Plugins translate their vendor's
vocabulary into `VendorCapabilities` and nothing else. A plugin that wants to
diverge must change the contract, where every other plugin and the shared test
suite see it.

**2. An effort table is the only level declaration.** `{type:'effort',values}`
is emitted from a declared table (or a single pinned gear, as a one-value
table). A bare `{type:'toggle'}` is emitted **only** when the vendor declares
on/off and no levels — that is the one case where it is true. A model whose
vendor forbids thinking-off is marked `disableable: false`, which withholds
`none` from its ladder so the router can never request it. The withholding is
absolute: even a contradictory vendor table whose only level is `none` yields
the boolean alone (no ladder), never a fallback that re-publishes the stripped
`none` — the fallback would re-open the exact refusal this rule exists to
prevent. The fact also travels ON the def as `reasoningDisableable: false`:
the boot ladder (`effortLadderFor`) and every routing resolution
(`modelSupportsEfforts`, the orchestrator clamps, the System One decision
pin) strip `none` from the resolved set — a bare reasoning boolean expands to
the full ladder INCLUDING `none`, so without the carried fact an always-think
model with no table would still be offered thinking-off and reproduce the
refusal. When such a model must serve a fixed choice and the ask sits BELOW its
declared floor, the serve lands on its lowest declared rung (`matchEffortToSupport`
third argument), never on the `none` the vendor rejects — the flag is the ONLY
thing that may answer below an ask. Routing is exempt: an unreachable ask makes
the candidate SKIPPED there, because choosing a model is not a promise to serve
one. A vendor that says
"it reasons" and publishes no table yields the boolean alone: no invented
ladder, and no toggle that would erase the client's level.

**3. Nothing is invented.** `tool_call`, `temperature`, `structured_output`,
`limit.input` and `cost` are omitted unless the vendor declared them. A wrong
`true` makes the gateway send a parameter the upstream rejects; a wrong `false`
hides a capability the model has. `undefined` means "not stated" and stays
unstated.

**3a. A DECLARED but empty `reasoning_options` is not "nothing stated".**
models.dev requires `reasoning_options` whenever `reasoning: true`, and an
EMPTY array is a real declaration: "always-on, the caller has no level control"
(971 rows in the live catalog, MiniMax M2 among them). Folding `[]` into
`undefined` is the same class of mistake as the qoder toggle: the legacy boolean
expansion then advertises the whole seven-level ladder, every ask is "downgraded"
onto a rung the model never named, and `none` is sent to a model that refuses it.
`effortLadderFor` therefore resolves a declared `[]` to `[]` (no level control),
while a genuinely absent field keeps the documented boolean expansion. The
distinction lives on the normalizer: `Array.isArray(reasoning_options)` is kept
verbatim, `[]` included.

**3b. The on/off fact is DERIVED from the catalog declaration when no plugin
states it.** models.dev states "off exists" in two shapes: a bare `toggle` row
(no effort table beside it), or an effort table containing `none`. The
always-think fact is ONE shape: an effort table WITHOUT `none` and WITHOUT a
`toggle` (a `budget` beside the table does not cancel it — 2,873 rows: OpenAI
`gpt-5` / `gpt-6-astra`, Gemini 3.x). `catalogDisableable` reads that,
`buildDirectPool` threads the result onto the registration exactly like a
plugin-declared `reasoningDisableable: false`, and the withholding holds at
every resolution. A `toggle` beside an effort table is the catalog's way of
saying "off is a separate control": the resolver restores the `none` rung from
it, so a client's explicit off reaches the wire instead of silently collapsing
(580 rows, `claude-opus-5` among them).

A `budget_tokens` row's `min` decides on/off ONLY when there is no effort table
to judge. There `min` is the window's lower bound, so `min > 0` means a zero
budget is out of range and the model ALWAYS thinks (Anthropic claude's native
shape, Gemini 2.5 Pro `min: 128`); `min` absent or ≤ 0 means zero is legal and
off exists (Gemini 2.5 Flash `min: 0`, Alibaba `toggle + budget`). But `min`
**beside an effort table** is a relay's thinking-ON floor, not the off fact —
reading it as "always thinks" clamped real off-asks up to `low` on the 162 rows
that carry `effort:[low..max] + budget_min:1024` (the claude-opus relays), a
silent capability LOSS. So the table shape decides there, and `min` is ignored.

**3c. A `budget_tokens` row is a CONTROL, mapped onto the ladder.**
models.dev publishes models whose *native* reasoning control is a token window
with no level table — Gemini 2.5 (Pro `{min:128,max:32768}`; Flash
`[{toggle},{budget,min:0,max:24576}]`), Anthropic `claude-haiku` (`budget`),
many Alibaba rows. The user genuinely controls depth there, so the window maps
onto the ladder, and the ladder stays INSIDE the window on the ends that are
HARD:
- `max` is hard on EVERY shape — a rung whose `EFFORT_TO_BUDGET` estimate
  exceeds the ceiling is one the vendor rejects (`max` 65536 on a `{max:63999}`
  relay), so it is trimmed even when a table sits beside the budget;
- for a BUDGET-ONLY row, `min > 0` is also hard — zero is out of range, so
  `none` is forbidden, and every rung must map to a budget ≥ `min` (a `none`
  ask would otherwise clamp to `minimal` = 512 under a `min: 1024`, a budget the
  vendor rejects: measured 135 rows);
- for a TABLE + budget row, the TABLE is the authority for `none` (it spells off
  as a level) and for the offered levels, so `min` does NOT trim a `none` the
  table declared; a rung whose estimate sits below `min` is still a legal
  request (the adapter raises the budget to the floor; the estimate is an
  abstraction, not the field value).

`none` survives a positive `min` only when a `toggle` or the table says off
exists, because "off" is a DISABLED block, not a tiny budget. The level ask then
becomes a concrete `thinkingBudget` / `thinking.budget_tokens` on the
native-budget wire. Every surviving rung is a budget the model accepts, so
nothing is invented. (Three earlier revisions were wrong and the live-catalog
audits that caught them are why this rule exists: one resolved budget rows to
`[]` and discarded a real control; the next omitted the `min` floor and would
have sent a below-floor budget on a `none` ask for 135 rows; the next over-trimmed
`none` on table+budget rows where the table had declared it.)

**3c-bis. A `max_thinking_tokens` below the vendor floor is raised, not
forwarded.** The same "below-floor budget = HTTP 400" fact binds the
client-supplied budget path, not only the ladder: Anthropic rejects
`thinking.budget_tokens < 1024` whatever produced it. `canonicalToAnthropicPayload`
therefore applies `Math.max(1024, budget)` to the EXPLICIT budget as well, so a
client sending `max_thinking_tokens: 500` is served `1024` instead of earning a
400. (This path predates the models.dev work; it is recorded here because it is
the same failure family and the same fix — never emit a budget the vendor
rejects.)

**3e. A level a model does not declare must never reach its wire.** The
official APIs reject a level the model's own table omits: OpenAI returns HTTP
400 for `reasoning_effort: 'none'` on `gpt-5` / `gpt-6-astra` (their tables
stop at `minimal`), and Gemini forbids disabling thinking on 3.x+
(`thinkingBudget: 0` → 400). So a `none` ask on a model whose declared table
lacks `none` is resolved to "nothing sent" — the request carries no effort
field and the vendor's default governs, reported as served-nothing and
degraded (2,873 catalog rows). This is distinct from the three neighbouring
cases the resolver keeps apart:

| declared support set | a `none` ask resolves to | why |
| --- | --- | --- |
| contains `none` | `none` | off is a real level |
| omits `none`, model NOT always-think | omit the field | `none` would 400 (OpenAI/Gemini) |
| omits `none`, `reasoningDisableable: false` | its lowest rung | ADR-0035: clamp, never omit — the model must think |
| `[]` (no level control) | omit the field | the level was never a control |

An UNDECLARED support set (`undefined`, the legacy "handles effort internally"
case) keeps the documented clamp to `none`.

**3g. An upstream that does not read `reasoning_effort` is made controllable by
declaration, not by guessing.** The generic `openai-chat` wire is a single
contract, but the long tail of OpenAI-compatible hosts spells thinking its own
way: DeepSeek uses `thinking.type` / `enable_thinking`, Qwen `enable_thinking`,
several others a bare boolean. Forwarding OpenAI's `reasoning_effort` there is
either ignored (the client thinks it set a level and did not) or a 400. The def
therefore carries two per-model escape hatches, consumed at boot and applied on
the outbound body:

| def field | effect |
| --- | --- |
| `compatibility.reasoningField` | the request field the host ACTUALLY reads. The chat executor translates `reasoning_effort` into it — a boolean family (`enable_thinking`, `thinking.enabled`) maps `none` → `false` and every real level → `true`; the on/off STATE enum `thinking.type` (DeepSeek, Kimi) maps `none` → `'disabled'` and every real level → `'enabled'` (it rejects effort tokens); any other path (`reasoning.effort`, …) gets the level token, written as a nested object when dotted. `reasoning_effort` is then NOT sent. |
| `compatibility.suppressReasoningEffort` | drops the field entirely for a host that rejects it (the request still runs; the host's default governs). |
| `body` | extra request-body fields, merged LAST so an operator can override anything the wire produced. |

`ModelRegistration` (not `ProviderConfig`) carries these, because the console
writes them onto the MODEL def (`bodyToModelDef`); reading them off the provider
node was the write-only dead-field bug this rule fixes. With no declaration the
wire is byte-identical to the previous behaviour, so an existing definition is
unaffected.

**3f. Two published representations, ONE deliberately wider.** The gateway
publishes the effort fact twice, and they are NOT byte-identical by design:

| representation | shape | who reads it |
| --- | --- | --- |
| models.dev block (`/v1/catalog.json`, `/v1/models` `metadata`) | the source's `reasoning_options`, verbatim | generic models.dev / OpenAI-compatible consumers |
| internal ladder (`supportedEfforts`, routing) | the gateway's 7-level `EFFORT_LADDER` | the router, `X-OCR-Thinking-*`, gateway-plugin `catalog()` |

The internal ladder is strictly WIDER in exactly two shape classes, because
models.dev has no field to spell them:

- a **bare `toggle`** — the block says "off exists" (the toggle), but the ladder
  is `[]` (no levels). Both agree off exists; `none` is still served.
- a **budget whose `min` is absent or 0** — the block reads as a budget window
  with no `none`, but routing reads `min` and serves `none` (zero is legal).

Every other shape agrees on "is off offered" (verified against all 7,797 live
rows). The divergence is pinned in
`backend/tests/opencode/catalog-block-parity.test.ts` so it can never grow
silently: a future change that makes a third class diverge, or that makes the
two representations disagree where they should not, fails there.

**3d. A model has exactly one `type` — the models.dev enum, spelled `type`.**
An embedding or ASR row declares `output: ['text']`, so a modality-only filter
admits it to a text wire. The catalog therefore keeps models.dev's own field
`type` (enum `CatalogModelType`, copied verbatim from `ModelTypeV2Values`:
`chat, image, video, embedding, reranking, decision, transcription, speech,
realtime, extraction, audio`) and `buildDirectPool` reads it through
`isTextModelType()`. Only `chat`, or the field's DOCUMENTED default (an absent
value), joins the text routing pool. An UNKNOWN type is excluded too
(`unknown_model_type`): source drift or a future models.dev type can never
silently enter the text pool.

ONE vocabulary, deliberately: `type` is the upstream spelling, the stored field
and the console's word. (`modelsDevBlock` does NOT publish it — that block carries
the capability bits only; a consumer needing the type reads the catalog record.)
A dual-use model (a Gemini `*-image` that also answers text) is opted into the
pool by an OVERRIDE (`OverrideEntry.type = 'chat'`) — the only editing plane for
admission — never by inference.

The console's Models list surfaces this: a `type` filter offers only the types
actually present (never a dead enum value), and a non-chat row carries a `type`
badge explaining why it is out of the pool. `/api/admin/opencode/models` serves
the catalog AGGREGATE (which is where `type` lives) and honours `?type=`.

models.dev never models a single model as multi-typed, so `type` stays a
SCALAR. In the v2 schema `ModelV2.type` is a REQUIRED single `ModelTypeV2`
(`packages/core/src/schema-v2.ts`), and the only `types: z.array(ModelTypeV2)`
in that file belongs to `ProviderIndexEntryV2` — a PROVIDER-level summary of
which kinds a host carries (`model_count`, `types`), not a per-model capability
set. Multi-capability is expressed per model through `modalities` and
`capabilities`; that is why admission gates on the single type and the field is
NOT turned into an array (doing so would conflate provider coverage with model
identity, and a multi-valued set cannot answer "is the PRIMARY use chat?" without
a fragile ordering convention). The split matters in practice: in the current
9,793-model snapshot 219 non-`chat` rows declare `output: ['text']`, but 146 of
them are embedding/transcription/realtime/reranking — admitting on modality
would route chat traffic to encoders and ASR models.

**4. `attachment` and `modalities.input` are one fact, and the modality
vocabulary is the full models.dev one.** `text | image | audio | video | pdf`
for input, `text | image | audio` for output. `attachment` is the vision
boolean specifically, so a pdf-only row declares `modalities` without
`attachment`. A text-only row declares neither block — restating that text works
is not a capability claim.

**5. Vendor vocabulary OCR cannot express yet is kept verbatim under `vendor`.**
It is never read by routing; it exists so a later field can be promoted without
re-pulling every model.

**6. A declared table is re-ordered by the gateway's own ladder, never by the
vendor's key order.** Vendors publish `efforts` as an unordered OBJECT
(`{"high":…,"low":…,"max":…}`), so the key order carries no meaning. The mapper
sorts the kept values against `EFFORT_LADDER` before emitting them, because the
console renders the list verbatim and a `defaultEffort` read out of an
arbitrarily-ordered list appears to sit at the wrong end of the ladder.
`normalizeEfforts` also drops any level the gateway ladder cannot name, rather
than leaking an unroutable string into `supportedReasoningEfforts`.

## Who reads the def

The contract only earns its keep if the fields reach a consumer. The current
consumers of the fields the mapper emits:

| Def field | Consumer |
| --- | --- |
| `reasoningOptions` | `effortLadderFor` (`providers/boot-direct.ts`) → `matchEffortToSupport` (`types/router.ts`) → the wire's effort parameter |
| `defaultEffort` | tier/entry effort defaults and the console's pre-selected level |
| `attachment` | console capability badge (`routes/console.ts`), `providers/virtual-meta.ts` |
| `modalities.input` | client agent assignment (`cli/clients/model-meta.ts`) |
| `limit` / `cost` | context headroom and the console's capability view (`providers/virtual-meta.ts`); `cost` also derives `pricing` and the cache-support hint (`providers/boot-direct.ts`). Price never decides tier membership |
| `disabled` | routing-pool exclusion |

The modality vocabulary is deliberately wider than its consumers: `audio`,
`video` and `pdf` have **no consumer today** (`model-meta.ts` inspects only
`image`). The contract is allowed to carry them so the day a plugin declares one
the fact is recorded rather than lost, but declaring them does **not** buy
admission control yet. Do not read the vocabulary's existence as a promise that
the capability is acted on.

## Consequences

- The rules are pinned in `backend/tests/plugins/catalog-def-contract.test.ts`,
  one `describe` per rule, run once for the shared mapper rather than
  re-implemented per plugin.
- `qoder-models` stops sending `reasoning_effort: 'none'` to models that refuse
  it, so the 400/1210 disappears at the source. Its `1210` replay
  (`effortClampTarget` / `clampThinkingOn` in `provider.ts`) is demoted to a
  safety net for an unmapped model or a newly-refusing upstream, not the
  primary defence. Both callers share one implementation: the stream loop and
  the console probe. The probe builds its body from the model's REAL def
  (`capabilities.reasoning` derived from the provider def, not a hardcoded
  `isReasoning: false`), so "Test" exercises the same wire the router does —
  a green probe means the inference path is green, and a red one is the real
  refusal rather than a probe-only artifact.
- Requested effort levels actually reach the wire again: a client asking for
  `high` gets `high`, and the console shows the vendor's real table.
- A future plugin cannot reintroduce the bug quietly: it has no def to build.
- `qoder-models`' `auto` / `fast` rows publish `is_reasoning: true` with
  `thinking_config: null` — routing aliases with no level declaration. They
  carry the boolean and no `reasoningOptions`, which is the honest answer and
  the documented boolean expansion, not a toggle.
- The models.dev source is held to the SAME contract (`3a`–`3e`): an always-on
  row advertises no levels, a table without `none` never receives a `none` ask,
  a `toggle` beside a table restores the `none` rung, a budget row maps its
  window onto the ladder (never an invented rung, never a discarded control),
  and a non-`chat` `type` never enters the text pool.

## Amendment — the models.dev source is a declaration too (2026-12-01)

The original contract guarded the PLUGIN path (`toOcrDef`) but the boot ladder
(`effortLadderFor`) treated a models.dev row's declaration as advisory. Measured
against the live `api.json` (7,797 reasoning rows), these statements were being
misread and one field dropped:

| models.dev statement | rows | old resolution | now |
| --- | --- | --- | --- |
| `reasoning_options: []` (always-on) | 971 | full 7-level ladder | `[]` (no control) |
| effort table without `none` (model rejects `none`) | 2873 | `none` sent verbatim | `none` ask ⇒ omit the field |
| `toggle` beside an effort table (off is a toggle) | 580 | `none` lost | `none` restored |
| effort table + budget `min: 1024` (relay, off ALLOWED) | 162 | `min>0` read as always-think, off clamped up to `low` | `min` ignored; off honoured |
| budget-only / toggle+budget (native reasoning window) | 336 | invented 7-level ladder | window mapped onto the ladder (`max` caps, `min` gates `none`) |
| `type: embedding \| speech \| …` on a `text`-output row | 415 | admitted to the text pool | excluded |

`catalogDisableable` is the one reader of the derived on/off fact (from the
table SHAPE, or from `budget.min` only when no table exists); `effortLadderFor`
and `buildDirectPool` both take it from there so the boot ladder and the
registration can never disagree, and the frontend mirror
(`frontend/src/lib/effort.ts`) repeats the same rules so the edit dialog offers
exactly what routing would serve.

## Alternatives rejected

- **Per-plugin mappers with a shared doc.** That is what existed; a doc did not
  stop the drift, because the drift was invisible until a bill or a 400 exposed
  it.
- **Have plugins import the mapper from the backend at runtime, types only.**
  Plugins are bundled self-contained (`pack.ts` inlines relative imports), so a
  relative runtime import is fine — but a plugin must not reach into arbitrary
  backend modules. `catalog-def.ts` is deliberately dependency-free apart from
  the `EFFORT_LADDER` constant it must agree with.
- **Infer the ladder by probing the vendor.** Probed live across 11 models × 7
  levels: the accepted set matches `thinking_config` exactly, and
  `reasoning_content` length is not a usable tier signal (GLM-5.4 returned
  exactly 1147 reasoning characters at every level). Probing would add a
  credential-bearing request per model to learn what the catalog already says.