# ADR-0049 — Engines Normalize, Differentiation Ships As Modules

- Status: Accepted (2026-12-09; Amended — Strata extracted to a package, see §A)
- Date: 2026-12-08
- Amended: 2026-12-09
- Amends: ADR-0045 (§4 registration is the extension point), ADR-0032 (plugins are optional), ADR-0036 (one contract integer; Amendment 5 opens its compatibility floor)
- Related: ADR-0043/0044/0046 (local runtime, provider, monitoring), ADR-0042 (environment preflight), ADR-0035 (one catalog-def contract)

## Amendment — 2026-12-14: one engine home under `engines/<id>`

All gateway-managed engine files live under `<ocrHome>/engines/<engineId>/`:
version/target builds, shared front-ends, data, caches and generated configs.
Shared state is a sibling of versioned builds, not a top-level directory in
the gateway home. Explicit operator paths outside the managed home stay valid.
This amends ADR-0045 §13's original top-level Strata layout.

An engine with an older layout declares `EngineDef.legacyHomeDirectory` (the
former directory basename). `registerEngine()` migrates it before publishing
the engine. Core owns the move and knows no vendor names. Strata declares
`strata`, Magnitude `magnitude`, and PolyStrata `poly-strata` (its registry id
is `poly-strata-engine`). llm.asm declares `llm-asm`; its official runtime is
`engines/llm-asm/official/`, and legacy fork artifacts move with the directory
without satisfying the official runtime marker. No host SDK change is needed.

The migration merges with existing versioned builds, rebases absolute paths
in local settings, model/engine registries, run records and managed generated
configs, and preserves external operator paths. It preflights conflicts and
JSON before moving anything, never overwrites colliding files, and refuses
while a recorded engine pid is alive. A pending marker makes an interrupted
move retryable; the old directory disappears only after metadata is written.
Failure surfaces through the existing plugin-load error instead of silently
starting a second empty installation. Package removal still retains engine data.

Regression surface: `backend/tests/local/engine-storage.test.ts`, Strata's
runtime/drafting/release suites and PolyStrata's front-end suite.

## Context

ADR-0045 unified the ENGINE FACE: six seams (catalog, version tags, download
+ unpack, launch gate, argv, operator form) that every engine answers through
one `EngineDef` + `EngineRuntime` contract, with no `engine === 'x'` branch in
the runner, the routes, the store or the console. What it left un-unified is
the LOADING FORM: built-in engines are in-process modules compiled into the
gateway, while the plugin system (ADR-0017/0027/0028) has three axes —
`model-service`, `client-gateway`, `client-adapter` — none of which can carry
an engine.

Two pressures meet here. External engines keep arriving (Magnitude: a Rust
MoE engine that streams experts across VRAM/RAM/SSD, family-whitelisted,
engine-owned placement, self-tuning kernels formed at download; after it,
whatever the next vendor ships). And the built-ins themselves still reach past
their module boundary at compile time: the Strata runtime imports core
resources (`ramBudgetBytes`, `resourcePlan`), settings (`resolveHfToken`),
paths (`getOcrHomeDir`) and config defaults — vendor knowledge with core
implementation details threaded through it.

The naive unification — ship llamacpp and Strata AS plugin zips — was
considered and rejected:

- **It violates ADR-0032.** Plugins are optional and never distributed: no
  release artifact carries a package zip, and `seed.ts` deliberately has no
  default staging source. Built-ins riding that tier would need an explicit
  amendment for a tier that gains nothing from it.
- **Boot order inverts.** Model-pool construction, `migrateModelNames` and
  meta scans run at boot before any plugin loads. A built-in engine behind a
  zip makes CORE functionality depend on a package load: a contract-stale zip
  would take local models down with it. A thing that must never be disabled
  must not be disableable.
- **It widens the host surface to every third-party package.** A packaged
  Strata cannot import `resources.js`/`settings.js`; those capabilities
  (RAM budgeting, the HF credential) would become GENERIC host injections,
  expanding the trust boundary ADR-0006 keeps narrow.

The genuine requirement is narrower: ONE normalized engine machine in core,
and each engine's vendor knowledge isolated behind the SAME contract, so that
"a built-in" and "a plugin engine" differ only in where their module is
loaded from — never in what the gateway asks them.

## Decision

### 1. Two planes: the machine is core, the differences are modules

Core owns the machine, once: the registry and the `/engines` catalog route,
the download/verify/unpack executor (`install.ts`), spawn supervision
(`runner.ts`, `runs.json`, pid identity, aux, port allocation), the model
store with `profiles[engineId]`, placement dispatch (gateway planner vs
engine `resolveCtx`), the tune scheduler with its measurement discipline
(`tune.ts`), the `local` provider and ADR-0046 counters, the HF token chain.

Each engine owns its differences, as ONE self-contained module behind the
same contract: `EngineDef` (catalog facts, `targets`, `matchAssets`,
`resolveRelease`/`listTags`, `recommendTarget`) plus `EngineRuntime`
(`serves`, `accepts`, `placement`, `spawnPlan`, `resolveCtx`, `profile`,
and the two new members of §3) plus, optionally, the ADR-0042
`environment()` preflight. A module must not import core implementation
modules; what it needs of the core is injected (§4).

### 2. Two loading forms, one registration seam

`registerEngine()` stays the only extension point. Two forms feed it:

- **Tree module** (`source: 'core'`): llamacpp and Strata remain in-tree,
  self-contained, registered at boot through the SAME seam a plugin uses.
  No zip, no `apiVersion` declaration, no package lifecycle. "Independent
  maintenance" for a built-in means the module boundary plus the contract —
  never distribution independence, which a lockstep-released engine does not
  need (same repo, same `version-sync.ts` version, same CI).
- **Package part** (`source: 'plugin'`): the fourth plugin axis
  `'local-engine'` (ADR-0017/0028 vocabulary: an axis is an independent
  capability a package may fill; a package may carry an engine part beside
  others under the ADR-0028 rules). The manifest part rejects `wires`,
  `hosts` and `egress` exactly as the client-adapter part does; its
  contribution is an `EngineDef` handed to `registerEngine()` at package
  load. Uninstall/disable follows the ordinary package lifecycle; the
  engine's INSTALL RECORDS (downloaded binaries under the engines root) are
  operator data and survive a package uninstall, the same way a
  client-gateway's auth artifact outlives its package.

`EngineId` as a closed union retires; ids are registry strings. `EngineDef`
gains a display-only `source: 'core' | 'plugin'` badge; nothing branches on
it — it is the console's origin chip, not a behavior switch.

### 3. Contract additions this ADR makes to `EngineRuntime`

- **`resolveModelId?(facts)` — the engine's served id for a registered
  model.** Built-ins never needed it: llama.cpp takes `--alias`, Strata takes
  `model_name`, both set inside `spawnPlan`, so `local/<name>` maps onto the
  served id invisibly. Magnitude's served ids are
  `local:<name>-<quant>:<hash>` (its own vocabulary, hash-anchored) and
  cannot be aliased at spawn; the gateway must translate. Absent = the spawn
  alias IS the mapping (today's behavior). The route layer consumes it; no
  core module learns an engine name.
- **`tune?` — whether the engine can be tuned, and how.** The tune machine
  (candidates = real launches, llama-bench discipline, winner written back to
  `profiles[engineId]`) is core and engine-agnostic. What varies per engine
  is the honest candidate SPACE:
  - absent → the default grid (ctx ladder × headroom; the drafting axis
    still requires the profile switch the engine declares). Today's behavior
    for both built-ins; they migrate onto this spelling unchanged.
  - `{ candidates(input) }` → the engine proposes the candidate set; core
    measures, compares with the noise-band tie policy, writes the winner.
    Every candidate remains a launch the gateway would accept anyway — the
    engine proposes, it does not measure.
  - `{ unsupportedReason }` → no tune; the console hides the entry and shows
    the ENGINE'S OWN sentence ("kernels are compiled per machine at
    download" — Magnitude's honest answer: its per-launch ctx is not
    operator-chosen, so the default grid would measure one configuration N
    times and call them candidates).

### 4. Host injection for package engines

A package engine receives the core capabilities it needs through a host
object (the `ModelServicePluginHost.fetch` precedent), never through
imports: `allocatePort()`, `ocrHome()`, engine-install record read/write,
build-job handles, GGUF meta as data. `EngineServeInput.meta` is already
data-in/data-out. Landing the injected surface bumps the contract once, and
the injected surface is part of that contract thereafter.

### 5. The fourth axis IS engine 3 — with a compatibility floor

`PLUGIN_ENGINE_VERSION` goes to **3** (ADR-0036 Amendment 5), and
`magnitude-engine` — the first package on the new axis — declares
`apiVersion: 3`. The original draft of this section left the integer at 2 on
the reasoning that a new axis is "purely additive". That reasoning was wrong
about what the integer NAMES: `createPlugin` gained a new branch (a
`local-engine` package receives the minimal host and returns
`PluginEntryResult.engine`), so the contract a package can DECLARE against
changed. An additive change to an EXISTING axis is not the same as no new
contract — a package written for engine 3 assumes the fourth axis exists, and
a gate with no number for that assumption cannot name it.

The bump is NOT a mass refusal. `MIN_SUPPORTED_PLUGIN_API` is pinned at **2**
and no longer welded to the ceiling: engine 3 implements everything engine 2
did (no method removed, no answer shape changed, the new axis reachable only
by a package that declares it), so all nine in-tree `apiVersion: 2` packages
keep loading byte-for-byte. Raising the integer and opening the floor are TWO
separate edits — the first names the new generation, the second says the old
one is still served. §4's host-injection surface, when it lands, changes the
EXISTING axes and will owe its own bump; this one is for the axis itself.

### 6. i18n travels with the module

`EngineFieldSpec` labels and `descriptionKey` currently point into core
locale tables, which a package cannot extend. Package engines declare
inline locale maps (the `warningLabels` precedent); the console prefers
inline text and falls back to the core key. Built-ins keep their keys.

## Consequences

- Engine 3 names the new generation; the floor at 2 keeps every existing
  package running. `magnitude-engine` is the only in-tree package declaring 3
  today, and no other `plugin.json` is touched by the bump.
- A third engine is one module plus one registration — now true for BOTH
  forms, which was the point ADR-0045 §4 aimed at.
- `plugins/magnitude-engine/` is the first package engine (id = directory
  name per ADR-0017 packaging rules; the ENGINE BINARIES are NOT package
  content — they download through `matchAssets`/`resolveRelease` into the
  core engines root, verified and unpacked by core).
- Boot never depends on a package load; the built-ins cannot be disabled by
  a bad zip, and the market's static catalog tables (the ADR-0045 §8
  premise: browsing must not depend on install state) stay in-tree with
  their engine.
- The regression guard widens: `engine-registry.test.ts` registers a stub
  PACKAGE engine (loaded through the plugin host) and asserts the full path
  — catalog visibility with the `source` badge, `serves` gating, `/plan`
  preview without disk writes, a real spawn through `startLocalRun`, tune
  refusal carrying `unsupportedReason` — beside the existing in-tree stub.
- Retired vocabulary: the closed `EngineId` union, the static
  `ENGINE_REGISTRY` initializer as the sole source, and the phrase
  "built-in plugin" (a built-in is a tree module; a plugin is optional and
  undistributed — the two words must not be welded).

## Amendment A (2026-12-09) — Strata ships as a package

The §2 "tree module" row listed Strata beside llama.cpp as the intended
loading form for both built-ins. Strata was extracted anyway, to a
`local-engine` package under `plugins/strata-engine/` — the same form the
external engines (Magnitude) use. What made this safe:

- The §1 rule held everywhere: the module reads core facts ONLY through the
  injected host (`plugins/strata-engine/src/host-ref.ts`); no packaged file
  imports a core implementation path. `ramBudgetBytes` / `resourcePlan` are
  the engine's OWN copy (`strata/resources.ts`), vendor knowledge after all.
- Boot order never inverts: `loadInstalledPlugins()` runs BEFORE
  `buildDirectPool()` and the model-name migration in the same boot block
  (ADR-0007's controlled sequence already gave plugins the earlier slot
  because model-service wires needed it). A contract-stale zip therefore
  cannot break pool construction — it registers no engine and the local
  models page states what is missing.
- llama.cpp stays a tree module (`source: 'core'`), the permissive fallback
  every model keeps behind any engine.

Distribution follows ADR-0032 verbatim, WITHOUT a distributed default: no
release carries the zip, no `OCR_BUNDLED_PLUGIN_SRC` staging exists for it.
The package is OPT-IN — the operator installs `strata-engine` from the
Plugins page (market registry entry, upload, or a dev tree). A gateway
without it is a gateway without the Strata engine, stated on the console;
llama.cpp still serves every GGUF the model store holds. Specialized
placement knowledge not arriving by default is the honest trade: an engine
that ships in-tree reaches production the release it lands in, one that
ships as a package reaches production when the operator installs it, and
the console names which world the operator is in.

Retired with the extraction: the `backend/src/local/strata/` tree module and
the `backend/src/local/strata-*.ts` sidecars (the engine's sources live in
the package); the i18n keys the console dictionaries carried for the
engine's own profile/setup/assets tables (the package declares its labels
inline); `scripts/gen-strata-index.ts` (moved into the package as
`gen-catalog.ts`). This tree does not wire `models:index`: the package is
no longer in-tree, and that script left with it. The `strata` profile key on
`InstalledModel.profiles` and the `strataFamily` wire fact keep their
spelling — they are operator data and engine-id-keyed, not engine code.
