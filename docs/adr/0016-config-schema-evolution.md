# ADR-0016: Config Schema Evolution — Versioned Grouped Disk Format

Date: 2026-10-28 (amended 2026-12-25, 2026-12-29)
Status: Accepted
Governs: `backend/src/config/schema.ts`, `backend/src/config/migrations/*`, the
config read/write paths in `backend/src/config/index.ts`, boot upgrade in
`backend/src/index.ts`.

## Context

The config.yaml top level grew to ~33 flat sections with no semantic
grouping: `fallback` and `retry.failover` are the same execution-layer
concern living at different depths, `proxy` vs `forwardProxy` don't say
which direction they face, and there was no way to evolve the disk format
without ad-hoc key sniffing at load time. Every future schema change would
have re-opened the "how do we detect and convert old files" question.

## Decision

### 1. The disk format is versioned and grouped; the runtime stays flat

`config.yaml` carries `schemaVersion` as its first key and nests every
section into exactly one of six semantic groups — each section has a unique
home, no misc drawer:

| Group | Meaning | Sections |
|---|---|---|
| `client` | Client entry surface — how requests enter | `port`, `host`, `webAuth`, `apiKeys`, `rateLimit`, `forwardProxy` |
| `protocol` | Protocol surface — which wire the gateway speaks | `systemone`, `responses` |
| `routing` | Traffic-orchestration surface — which model serves | `strategy`, `tiers`, `classifier`, `session`, `directives`, `routeEntries`, `combos`, `modelProfiles`, `profileMemory` |
| `upstream` | Upstream-connection surface — how upstreams are reached | `proxy`, `credentials`, `streaming`, `compression` |
| `resilience` | Failure-recovery surface — what happens when a call fails | `circuitBreaker`, `retry` (`inplace` / `failover` / `escalation`) |
| `ops` | Operations surface — observability, data sources, internal facilities | `requestCapture`, `tracePersist`, `logging`, `catalog`, `quota`, `quotaProbes`, `opencode`, `defaultModels` |

The table above is the v1 grouping as decided here. Schema v2 (ADR-0031) dropped
`routing.modelProfiles`. Schema v3 (ADR-0008 §1) split the single
`upstream.streaming.enabled` flag into the two posture axes
`streaming.client.mode` / `streaming.upstream.mode`; the `upstream.streaming`
section itself did not move, so `SECTION_MOVES_V3` is the v2 table verbatim.
Schema v4 renames the console form-memory value
`routing.profileMemory.*.modelMode: none` to `default` (the tab always
rendered as "Default" — no concrete models are added, the adapter's
virtual-entry block applies); no section moved either, so `SECTION_MOVES_V4`
is the v3 table verbatim. Schema v5 (ADR-0008) materializes
`client.bodyLimits` without moving anything; schema v6 adds
`client.autoResyncFollowCatalogs`, likewise. Schema v7 (ADR-0003) folds the
old weighted selection VALUES into `weighted_round_robin` (the weighted RANDOM
draw and the bursty weighted-slot `round_robin` are both retired for smooth
weighted round-robin; the new equal-turn `round_robin` is an explicit choice)
and moves nothing. Schema v8 (ADR-0003) adds `routing.combos[].models[].effortMap`
— each combo member may declare its own thinking-level translation; the step
is a pure identity (`migrate` returns the raw object) because a nested key
already round-trips through the runtime flatten/unflatten, and materialising
empty maps would break migrate-idempotence. No section moves either, so
`SECTION_MOVES_V8` is the v7 table verbatim. Schema v9 (ADR-0001 §2) adds the
`routing.costEscalation` disk row — another pure identity (`migrate` returns the
raw object): the step exists ONLY so the layout table carries the row, because
`toDiskConfigWith` / `toRuntimeConfigWith` iterate whitelisted paths and a
row-less key is silently dropped in both directions (never saved, never loaded).
No section moves, so `SECTION_MOVES_V9` is the v8 table plus that one row.
Schema v10 (ADR-0008 §3) RETIRES `ingressProxy.requireCredential` — the inbound
proxy authenticates nobody — so its step is the first one that is NOT an
identity: it deletes the key from `forwardProxy` and emits a one-shot warning
(the absence turns a credential-gated listener into an open one, so it cannot be
a silent shrink). It adds no disk path, but it RENAMES one: the `forwardProxy`
section becomes `ingressProxy` (see the amendment below), so `SECTION_MOVES_V10`
is the v9 table with that one row retargeted. Schema v11 (ADR-0038) adds
`ops.sessionSnapshots`; schema v12 (ADR-0048) adds the top-level `github`
section; schema v13 (ADR-0001 §2b) adds `routing.auto` and `routing.learning`.
Those three steps move nothing — identity transforms, the layout row is the
whole change. Schema v14 (ADR-0001) replaces `routing.classifier.layer2` with
the flat `routing.judge`, MOVES the old `layer2` block and drops the retired
classifier wrapper. Schema v15 (ADR-0001 §2b) retires `routing.auto.starter`:
no section moves (`SECTION_MOVES_V15` equals the v14 table), and a saved
`starter: false` becomes `judge.adoptThreshold: 0`. Schema v16 (ADR-0001 §2b)
retires the tier-selection learning layer: `routing.learning` and
`routing.judge.priorWeight` are dropped (the layout loses its `routing.learning`
row, so `SECTION_MOVES_V16` is the v15 table minus that row), and
`data/routing.db` is no longer read. Schema v17 (ADR-0011) adds the
`routing.effortFallback` disk row — another identity step (the layout row is the
whole change). Schema v18 (ADR-0008 §8) retires `protocol.responses.persist`:
the step deletes the retired key (`SECTION_MOVES_V18` is the v17 table minus
that row). Schema v19 (ADR-0052) adds `upstream.clientIdentity` — the step
materialises the shipped outbound header defaults into files without the
section — so the layout gains its row and becomes
`migrations/v18-to-v19.ts`. Schema v20 (ADR-0022) materialises the leak-safe
`proxy.mihomo.dns` defaults when the `dns` key is absent (existing or partial
operator blocks are untouched; nested keys ride the existing `upstream.proxy`
row, so the layout is unchanged). Schema v21 (ADR-0062) adds
`ops.responsesChain` and `ops.nativeChain`. Schema v22 (ADR-0003) adds
`routing.tiers.<tier>.membershipMode` (`auto` | `manual`) on each rung:
curated member lists keep every omitted rung manual, still-empty pools become
auto, and an explicit `routing.tiers: {}` stays a manual empty-pool choice;
nested keys ride the existing `routing.tiers` row, so the layout is unchanged.
Schema v23 (ADR-0064) adds the two capability-routing policies
`routing.capabilityPinSwitch` / `routing.capabilityMediaFallback` — identity
steps, the layout rows are the whole change. Schema v24 (ADR-0001 §4a) adds
`routing.auto.workProfile` (`auto` | `coding` | `general`): the nested key rides
the existing `routing.auto` row (added at v13), so the step is another pure
identity (`migrate` returns the raw object — an absent key must stay absent so
the step stays idempotent, and `loadConfig`'s sanitizer fills the default) and
adds NO layout row: `SECTION_MOVES_V24` is the v23 table verbatim, exactly like
v20 and v22. Schema v25 (ADR-0008 §7) adds `protocol.systemone.timeoutMs` — the whole-chain
budget of the decision surface — and records that `protocol.systemone.defaultModel` may now name
a combo or a tier alias (the surface walks the candidates it expands to). Both keys ride the
existing `['protocol.systemone', 'systemone']` row from v1, so this is another pure identity step
with NO layout row: `SECTION_MOVES_V25` is the v24 table verbatim. Schema v26
retires `retry.failover.maxAttempts` in favor of `retry.failover.windowMs`;
schema v27 renames the breaker trip-scope tokens `'pair'` to `'model_credential'`
and `'credential'` to `'provider_credential'` in `circuitBreaker.rules.trip.*.scope`
(including any `rules.byProvider.*.trip.*.scope` node present in the file; grouped
and pre-v1 flat shapes). Schema v28 (ADR-0022) consolidates model egress decisions
into `upstream.proxy.modelRules`; the table rides the existing `upstream.proxy`
row, so this step adds no layout row either. None of these steps changes the
layout, and the current layout is `migrations/v27-to-v28.ts` (ADR-0004 §3).

The runtime `RouterConfig` object is UNCHANGED and stays flat: consumers
keep reading `config.tiers`, `config.retry`, `config.fallback`. Grouping
exists only between disk and runtime through ONE declarative mapping table
(`SECTION_MOVES` in `schema.ts`) used by both directions.

### 2. Strict runtime, migration only at boot and at save points

- **`loadConfig` never migrates.** It asserts `schemaVersion === current`;
  anything else takes the same lenient tier as a syntactically broken file
  (built-in defaults + one warn). The runtime has zero legacy tolerance.
- **`upgradeConfigFile()` runs once at gateway boot** (before the first
  `loadConfig`): a file older than the current version is migrated and
  REWRITTEN IN PLACE, with the pre-upgrade bytes kept as BOTH
  `config.yaml.bak` and the per-version snapshot `config.yaml.v<old>`; the
  change list is warned once. After boot, the disk file IS the current schema.
  A file NEWER than this build is a downgrade, not corruption: boot restores
  the newest `config.yaml.v<n>` snapshot with `n <= SCHEMA_VERSION` (a
  candidate must parse and declare the version its filename names), keeps the
  newer file as `config.yaml.v<newer>` so a later upgrade can still reach it,
  and warns that changes made on the newer build are not in the restored file;
  the one-version shadow (below) narrows that loss to the fields the older
  schema cannot express.
  With no recoverable snapshot the boot still fails ("upgrade OCR") — an older
  build cannot invent a newer schema's semantics, so this is a restore, never
  a silent load of a newer file.
- **The downgrade shadow is refreshed on every write.** After a successful
  save (and once at boot) the current build also rewrites
  `config.yaml.v<SCHEMA_VERSION - 1>` as a projection of the current disk
  shape through the PREVIOUS version's layout table
  (`projectDiskToPreviousVersion`): layout stays a forward-only projection,
  not an inverse migration, while a migration step may declare a narrow
  value back-projection (`Migration.projectBack`) for a token the step
  renamed (v27: `model_credential` → `pair`, `provider_credential` → `credential`) so the older build's reader
  keeps the operator's scope choice. A one-version downgrade
  therefore restores the config the operator last saved, not the bytes
  captured at upgrade time; a path the older layout does not list cannot
  enter that file, and its value stays in the newer file and its own snapshot.
  Each build maintains the shadow for ITS immediate predecessor only, so the
  guarantee is one version deep (which is what a rollout rollback needs);
  deeper jumps fall back to the older snapshots. Upgrading back from that
  immediate predecessor carries the paths its layout could not express out of
  `config.yaml.v<current>` (the file kept when the newer build was replaced),
  so a downgrade/upgrade round trip keeps the newer-only settings as they
  were; a deeper source version is never carried, because its layout differs
  semantically and the migration already chose those values.
- **Every writer emits the current version** — `saveConfig`,
  `defaultConfigYaml()`, and the raw-YAML editor save (which migrates an
  older draft; a newer draft is refused). A save upgrades the file and never
  down-migrates it. `saveConfig` also snapshots the previous file to
  `config.yaml.bak` on every write (best effort, one generation): a console
  save must never be the only copy of the config it replaced.

### 3. One migration script per version step, chained strictly

`backend/src/config/migrations/v0-to-v1.ts`, `v1-to-v2.ts`, … each export a
frozen `{ from, to, warn, migrate }` step; `MIGRATIONS` in `schema.ts`
assembles them IN ORDER. `migrateConfig` walks the chain one step at a time
(`while cur < SCHEMA_VERSION: find(from === cur)`), never skipping versions
— the final skeleton is the composition of all steps.

Binding rules:
- A released migration file is FROZEN forever; evolution appends new files,
  never edits old ones. Frozen fixtures in `backend/tests/fixtures/` +
  `backend/tests/config/config-migration.test.ts` anchor each step's transform.
- Migration steps are PURE shape transforms. Business clamping (junk →
  default, ms floors) stays in `loadConfig`'s value cleaners — trust-boundary
  validation never mixes into migration.
- Unmapped/retired keys vanish at migration (they are not in the mapping
  table) and can never re-persist; `migrateConfig` warns once about retired
  hand-written surfaces (ADR-0010) found in the pre-migration v0 parse, so
  the boot upgrade says so instead of dropping them silently.

### 4. The v0 → v1 step (this ADR's enactment)

v0 = every pre-ADR-0016 file (flat, no `schemaVersion`). The step:
1. regroups all flat sections into the six groups;
2. renames `routing.mode` → `routing.strategy` (collides with the new group
   key), `clientProfileMemory` → `routing.profileMemory` (the `client.`
   prefix is redundant inside `routing`), `fallback` →
   `resilience.retry.escalation` (the third stage of the retry pipeline
   finally sits next to its siblings);
3. renames `adminApiKey` → `adminKey` (disk: `client.adminKey`; env lever
   `ROUTER_API_KEY` stays a legacy fallback for the new `OCR_ADMIN_KEY`):
   the master key keeps its job — full `/v1/*` access (never metered) and
   the programmatic Bearer path for `/api/admin/*` when webAuth is active —
   it just gets a name that matches what it does.

`env-archive` redaction keeps guarding `adminApiKey` in raw (possibly v0)
config bytes: the name is retired, the secret shape is not.

## Consequences

- Future schema changes are additive: write the next migration file, bump
  `SCHEMA_VERSION`, add frozen fixtures. No load-time heuristics ever return.
- The YAML comment annotator is GONE — superseded by the zero-comment disk
  format amendment below: the dictionaries render in the console instead,
  keyed by the same runtime paths, so comment table and mapping table cannot
  drift apart (`toRuntimePath()` logic now lives client-side in YamlPage).

## Amendment (same day): zero-comment disk format

The per-field YAML comments originally planned for `config.yaml` are
RESCINDED. Writing comments into the file proved fragile (re-annotation
accumulated duplicate header comments on every pass) and coupled the disk
format to the operator's language.

New contract: **config.yaml carries values only** — `schemaVersion` first,
then the six groups, zero comments anywhere. The zh-CN and en comment
dictionaries live in `backend/src/config/comments-zh.ts` /
`comments-en.ts` (RUNTIME-path keyed) are rendered dynamically by the
console's Config File page: a side panel shows the documentation for the
key under the cursor in the current UI language, following language
switches instantly. The editor additionally renders each documented key's
comment INLINE as read-only ghost text after the key line (CodeMirror
widget decorations — never document text, never savable), truncated at
120 chars with the full text in the side panel. The disk format never
changes with language; a save never rewrites comments; there is no
re-annotate endpoint.

- The console visual pages are unaffected: `saveConfig` still accepts the
  flat runtime shape; grouping is internal to the config module.

## Amendment — the inbound proxy section is renamed to `ingressProxy` (2026-12)

The section that was `client.forwardProxy` on disk (runtime key `forwardProxy`)
is now `client.ingressProxy` (runtime `ingressProxy`). Nothing about its values
changed; the name now says which direction the listener faces and pairs with
the outbound path vocabulary (`egressProxyFor`, ADR-0022) without either name
claiming the other's plane (ADR-0027 owns the plane breakdown).

How the chain absorbed it, and why no step was inserted:

- `SECTION_MOVES_V10` in `v9-to-v10.ts` rewrites the ONE row of the v1 table,
  so the CURRENT layout maps the new disk key. The v0→v1 table stays frozen
  and still names `client.forwardProxy` — rewriting a shipped step would change
  what an already-written file migrates to, which is exactly what the "the chain
  only appends" rule forbids.
- `migrationV9ToV10.migrate()` performs the move (both the flat pre-v1 spelling
  and the grouped `client.` one) and still retires `requireCredential` in the
  same pass. It is idempotent: a re-run finds no old key and returns the tree
  unchanged.
- `ForwardProxyConfig` is NOT kept as a type alias: `v0-to-v1.ts` is frozen against
  the TRANSFORM, not a type spelling, so it types its old disk key with
  `IngressProxyConfig` directly — keeping a second name for one type would be
  drift. New code uses `IngressProxyConfig`.
- `schemaVersion` did not gain a step: version 10 had not been released, so the
  rename rides in the step that already existed for the `requireCredential`
  retirement.

The industry term is untouched: "inbound ingress proxy" stays the prose wording
(as opposed to a reverse proxy), and `backend/src/ingress-proxy/` keeps its name
because it is the implementation module rather than contract. The console routes
did move with the rest of the surface — `/api/admin/proxy/ingress/*` — a small
blast radius (two routes, console-only callers) worth paying for one vocabulary.

## Amendment (2026-12-29) — v28 model rule downgrade safety

Version 28 consolidates model egress rules into `upstream.proxy.modelRules`
(ADR-0022). Version 27 does not understand that field, and its model rule
arrays cannot express every v28 target or named URL endpoint. A projection that
labels the new table as version 27 would make the older gateway silently ignore
rules or use a different endpoint. For a nonempty model rule or endpoint table,
v28 therefore does not
refresh or fabricate a v27 downgrade shadow. It keeps any genuine earlier
snapshot and logs that a downgrade may restore stale configuration; if no
readable snapshot exists, the existing downgrade refusal applies. Empty tables
without conflicting pre-v28 fields can use the ordinary projection. The same
guard applies to URL mode combined with `mihomo.enabled: true`: v27 does not
recognize the `url` spelling and would infer Mihomo mode from that flag.
The same guard covers the mihomo fields v27 cannot express: custom `groups` or
`mainGroupGroups`, `groupType: 'load-balance'`, `ruleProviders`, a `matchTarget`
other than `PROXY`, a rule of type `RULE-SET` or one targeting a custom group or
manual node, and DNS `splitMode` (other than `off`) or `directCountry`. v27
drops or rewrites each of those, so a non-default value suppresses the shadow
the same way.
This exception preserves the no-inverse-migration rule. Operators must review
the restored configuration after a downgrade.
