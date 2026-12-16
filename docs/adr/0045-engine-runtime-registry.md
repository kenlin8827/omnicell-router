# ADR-0045 — Engines Register A Runtime, The Gateway Names None

- Status: Accepted (implemented)
- Date: 2026-11-26
- Amends: ADR-0044 §4 (the Strata profile is one instance of a general profile), ADR-0043 §6 (the run target set is open)

## Context

ADR-0044 made Strata a second run target. It did so the way a second case is
usually added: with the engine's name in every layer that had to behave
differently.

| Layer | The Strata branch it grew |
| --- | --- |
| `gguf.ts` | `engineSupportFor` hardcoded `['llamacpp']` for any GGUF, then appended `'strata'` when a private arch set matched **and** `opts.strataProfile` was true |
| `runner.ts` | `const isStrata = engine.id === 'strata'`, a profile preflight, a placement bypass, `buildSpawnPlan` returning a Strata argv, `visionPort` reserved up front, `servedNameFor` reading `model.strata.modelName` |
| `routes/local-models.ts` | `/plan` had an `if (engineId === 'strata')` branch with a `strata:` payload shaped by that engine's flags |
| `model-store.ts` | `InstalledModel.strata`, `setStrataProfile` |
| console | `StrataLaunchFields` with 15 hardcoded inputs, `choice.engine === 'strata'` in five places, a `strataFamily`-keyed badge |

Every one of those is correct for two engines and wrong for three. The next
engine — vLLM, SGLang, MLX, a second llama.cpp derivative — would have had to be
threaded through all five layers, and each branch would have to be found by
grepping a name. The `strataFamily` badge was already drifting: it encoded an
architecture list in the GGUF *parser*, a module whose only job is reading a
header.

There is a second, quieter problem. `InstalledModel` could hold exactly one
engine's launch profile. A model a release can be served by two engines needs
two, and "one field per engine" is the same mistake as "one branch per engine".

## Decision

### 1. An engine ships an `EngineRuntime`

`backend/src/local/engine-runtime.ts` is the contract. It asks four questions
and nothing else:

```ts
interface EngineRuntime {
  placement: 'gateway' | 'engine';       // who owns ctx / layer split
  accepts: { ngl; kv; spec; vision };  // which shared controls the argv reads
  serves(input): EngineServeVerdict;     // can you load THIS file, and if not why
  resolveCtx?(input): number;            // engine-owned placement only
  spawnPlan(facts, services): Promise<EngineSpawnSpec[] | { error }>;  // what we spawn
  profile?: EngineProfileSpec;           // what the operator must supply
}
```

`EngineSpawnSpec` is `{ key, cmd, args, cwd, aux, name?, port? }`. The engine's
own process is `aux: false`; a sidecar is `aux: true`, gets its own allocated port through
`services.allocatePort()`, and its death is reported rather than fatal. That
mechanism is general, but it is not a licence to invent a sidecar: an engine
whose images go through a stdin worker has no port to allocate (§7). The run
record stores `aux: Array<{ name, pid, port? }>` instead of
`visionPid`/`visionPort`.

`EngineProfileSpec` carries the schema the console renders (`groups` →
`fields` with i18n keys, kinds, bounds, `required`), the validator the routes
call, the path list the runner preflights, the `describe()` summary the plan
panel prints, and an optional `servedName()`.

Nothing in this module imports the runner, the routes or the model store. A
runtime is data in / data out and is unit-testable alone.

### 2. The gateway asks, never names

- `engineSupportFor(file, meta, profiles)` folds `runtime.serves()` over the
  registry. It holds no engine names. Its result carries a per-engine verdict
  (`serves`, `family`, `needsSetup`, `reason`), so the console explains a
  blocked engine with the engine's own words instead of a translated guess.
- `startLocalRun` gates on that verdict, preflights `profile.paths()`, resolves
  ctx/ngl through `placement` (gateway → `plan.ts`; engine → `resolveCtx`), and
  spawns `spawnPlan()`. `buildSpawnPlan` is async because a runtime may allocate ports.
- The console's command panel is the SAME resolution and the SAME `spawnPlan()`
  with `EngineRunFacts.preview` set (`previewLocalLaunch` → `/plan`'s `command`):
  the argv shown is the argv Start would spawn, with ctx/ngl already resolved.
  A preview must not write a derived input or reserve anything — Strata names
  the path `strataConfigPath()` would use instead of calling
  `writeStrataConfig`, so opening the panel never leaves a config the operator
  did not launch. What that file CONTAINS is still reported: the spec's
  `derived: [{ path, content }]` carries the exact bytes the launch would write
  (Strata's run config is the engine command line, so a `--config <file>` argv
  alone hides the real argv of `strata`), and the launch reports the path alone
  because it wrote the file. The port in a preview is the next free one; the
  launch re-allocates and may pick a different one.
- `/plan` answers `mode: 'declared'` with a generic `declaration: { argv,
  features }` — the engine's own summary — so no route knows what `--pack` is.
  The declaration may also carry the engine's own ESTIMATES
  (`estTokPerSec`, `firstLoadBytes` — Strata's load model: the dense half
  resident at VRAM bandwidth, `expertsUsed / experts` of the expert mass
  streamed per token): the console shows them on the same estimate cards as
  the planner's numbers, and `firstLoadBytes` is a FACT (eager bytes), never a
  display number — the console applies its own first-load rate.
- `/engines` returns `runtime: { placement, accepts, profile }` per row. The
  run console renders its controls and its whole profile form from that block;
  `accepts.ngl: false` hides the layer picker, `profile: null` hides the drawer
  section.
- Target recommendation moved onto `EngineDef.recommendTarget(detectSummary)`,
  so `detect.ts` only reports machine facts and the recommended map is keyed by
  whatever engines exist.

### 3. Profiles are keyed by engine, and migrate forward

`InstalledModel.profiles: Record<engineId, unknown>`. Reads go through
`profilesOf()`/`profileFor()`, which fold the legacy `strata` field in; the first
write moves the value into `profiles` and drops the legacy key. One model can
carry a profile per engine, which is what "served by two engines" actually
means. `setEngineProfile(id, engine, raw)` takes its validator from
`engine.runtime.profile.normalize` — the store never learns a field name.

### 4. Registration is the extension point

`registerEngine(def)` / `unregisterEngine(id)` mutate the live registry; every
consumer reads it. A third engine is therefore: one module exporting an
`EngineRuntime`, one catalog entry, nothing else. `engine-registry.test.ts`
registers a `.stub` engine at runtime and asserts gating, catalog exposure and a
real launch through `startLocalRun` — the regression guard for this ADR.

### 5. The adapter is the whole product surface, not just the runner

An engine reaches the operator through six seams, and every one of them is the
engine's own declared data. A name check left in ANY of them is a bug, because
that is where "flexible in theory, hardcoded in practice" hides:

| Seam | Who answers | Gateway codes |
|---|---|---|
| Catalog (name, repo, `descriptionKey`, binary names, build targets) | `EngineDef` | `/engines` maps it verbatim |
| Version tags | `resolveRelease` (one channel) or `listTags` (a stream) | one route, no id check |
| Download + unpack | `matchAssets` + `binaryNames` | `install.ts` walks the def |
| Launch gate | `runtime.serves()` | `engineSupportFor` folds the registry |
| argv + sidecars | `runtime.spawnPlan()` | `startLocalRun` spawns what it gets |
| Operator form | `runtime.profile` (`groups`/`fields`/`normalize`/`paths`/`describe`) | the console renders it |

The console is an adapter of the same kind: it names no engine either. Its run
form iterates `runtime.accepts` for the shared controls and
`runtime.profile.groups` for the engine's own inputs, and it takes card text from
`descriptionKey` and block reasons from the verdict. `EngineFieldSpec.kind`
therefore spans the wire shapes a profile can hold — `text`, `number`, `select`
(with literal option values), `boolean` and `list` (`string[]`) — so an engine
whose profile needs an enum, a toggle or an argv list ships the form as data.

Legacy compatibility is confined to two places and both are read paths:
`InstalledModel.profiles` folds the pre-ADR `strata` field in on read (and
migrates on first write), and the old `/models/:id/strata` routes remain as
aliases. No branch anywhere says "if this engine is X".

### 6. A family list is a HINT; a profile is an ASSERTION

The field case that forced this rule: `Swift-Qwen3.8-Flash-Next-…-00001-of-00002.gguf`
reports `general.architecture = qwen4exp` with 512 routed experts. Strata runs it —
the operator had been launching it by hand for weeks — but the curated arch list
did not contain `qwen4exp`, so the verdict said "not this family", the console
dropped Strata from the picker entirely, and a supported model looked unsupported.

An arch whitelist is always behind the vendor. It must therefore gate the
MESSAGE, never the existence of an option:

| File | Verdict |
|---|---|
| Not a GGUF | refuse (the engine loads GGUF shards) |
| Dense checkpoint (no routed experts) | refuse, and SAY it is dense — Strata is a MoE engine |
| MoE, workspace NOT resolvable on disk | `family: true` (documented arch) — still offered, reason names the missing artefact |
| MoE, undocumented arch, workspace resolvable | `serves: true` — the layout is the assertion, and the arch list only colours the badge |

The last row is the important one, and §8 moved it from the profile to the disk.
A complete run config cannot be guessed: it names a pack built for ONE model, so
its existence means someone already ran this model on this engine. What the
verdict asks is therefore "do the artefacts exist", not "did someone type a
path" — refusing on an arch string would be the gateway overriding the operator
with a worse-informed guess.

Because the answer now depends on the code rather than only on the file,
`InstalledModelMeta.scanVersion` (`META_SCAN_VERSION`) records the generation a
cached verdict was computed under; a bump re-derives cached rows once, so an
upgrade never leaves the console showing a verdict this build would no longer give.

### 7. The HTTP surface is not always the engine (field correction)

The first Strata profile modelled the engine's command line as gateway fields and
spawned `strata.exe … --port N`, then polled `N`. Both halves were wrong, and the
launch could never have worked:

- `strata.exe` parses argv itself and treats **any** unknown flag as fatal
  (`unknown argument: --port` → `usage()`, exit 2). It is a resident **stdin**
  worker: `--serve` makes it read `GEN <max_new> <ids>` / `GENI …` lines and
  stream `T <id>` back. There is no socket in it.
- The OpenAI/HTTP surface is `serve/server.py`, which owns `--port`/`--host`,
  spawns `strata … --serve` itself, and spawns the `strata-vision` encoder when
  its config has a `vision` block. `strata-vision.exe` is likewise not a server:
  it reads `ENC <image> <out>` lines from stdin.

The general rule this yields: **`spawnPlan()` spawns whatever exposes the endpoint the
gateway will talk to — which may be a launcher, not the model process.** For
Strata that is the vendor front-end, and its `strata-*.json` run config (pack,
native shard, PLE table, expert binary, MTP head, ctx, kv, pool workers, the CUDA
DLL dirs) is the engine command line. Re-typing those as gateway fields duplicated
the vendor's file and got `--port` and `--prefill` wrong, so the profile carries
only what the config does not — and §8 then removed even that by generating the
config itself.

Consequences visible in the console, all of them "no dead control":

| Knob | Why it is hidden for Strata |
|---|---|
| `-ngl` / layer bars | the engine's `--expert-cache` owns placement; `ngl` is `-1` |
| Flash Attention / KV Q8 | both live in the config's `args`; the front-end takes neither flag |
| ctx ladder | still offered: the picked ctx IS the config's `--max-context`, because the config is generated per launch (§8) |
| threaded/ngl preview | `/plan` answers `mode: 'declared'` with the front-end argv |

The declaration is not a re-statement of the profile: `describe()` and
`servedName()` answer from the same layout the launch uses, so the MTP / PLE /
Vision rows and the served `model_name` are what the engine will actually use.

### 8. Nobody types a directory: the config is generated (field correction)

The §7 profile still asked the operator for `root` and `config`. That was the
wrong ask, for a reason the operator put plainly: *the engine is ours, we know
Strata, we build the config*. Both halves are true, and neither needs a form.

- **The layout is discoverable.** A Strata workspace is
  `<ws>/Strata-main/serve/server.py` beside `<ws>/Strata-data/{packs,models,mtp}`,
  and a registry path already points inside it
  (`…/Strata-data/models/<MODEL>/shard-00001-of-00002.gguf`). The model file is
  the anchor: walk up for `serve/server.py`, find the sibling data root by the
  presence of `packs/` and `models/`, match the pack by the model's own folder
  name. Every step is a stat that must succeed.
- **The config is ours to write.** `strataEngineArgs` builds the engine command
  line from the resolved layout plus the run's resolved ctx, and
  `writeStrataConfig` puts it under `<home>/strata/configs/<pack>-ctx<N>.json`.
  `exe` is the INSTALLED binary from the engine record — the engine we installed
  is the engine that runs.

What the layout refuses to guess:

| Situation | Behaviour |
|---|---|
| two packs match equally | refuse, naming both — the wrong pack runs the wrong weights |
| no `serve/server.py` | refuse, naming the tree it looked for and where |
| no `.venv` interpreter | refuse, naming the interpreter |
| dense checkpoint | refuse (unchanged, inherited from the engine's own nature) |

The profile survives as OPTIONAL overrides for artefacts discovery cannot see
(`mtp`, `mmproj` — the installation facts moved to engine setup in §10, and
the pack override was dropped in §11) plus the two knobs that are genuinely
per-launch (`kv`, and `maxContext`, which since the 2026-12-07 ctx amendment
below is only the `auto` answer — the run page's ladder is the control). An
empty record is the normal
case, `needsSetup` is never set by this engine, and `serves()` no longer gates
on anything the operator must supply.

Two consequences elsewhere:

- `EngineProfileSpec.describe()` / `servedName()` take the model path
  (`EngineProfileWhere`) because an empty profile is a valid answer and the
  layout needs the anchor. A profile-shaped summary would have to invent it.
- `META_SCAN_VERSION` went to 3: a generation-2 row was cached under "no
  profile, no launch", a question this build no longer asks.

### 9. The pack is ours to BUILD too (2026-11-26)

§8 removed the config form; one refusal remained — "a built pack for this
model". That ask was wrong for the same reason §8's was: the packer is the
workspace's own tooling (`tools/iq_pack.py`), the gateway already resolves the
workspace, and the pack's output name is the vendor's own convention (the
model's folder, lowercased — the exact-name candidate `matchPack` tries
first). The operator never runs the packer by hand.

- **`EngineRuntime.build?` is the capability**, registry-native like
  everything else here: it returns spawn specs exactly as `spawnPlan()` does, minus ports
  — a build serves nothing. Strata's build is ONE step:
  `python tools/iq_pack.py --gguf <shard 1> --out packs/<model-folder-lower>`.
- **A build is NOT a run** (`local/build-jobs.ts`): no port, no health probe,
  no adoption, no restart budget. Build steps spawn in order, output streams into a
  per-job log ring, and the job ends `done` / `failed`. One active build per
  (model, engine) — two packers on one pack dir would interleave writes into a
  single weight set. Build and run logs share the runner's line sanitizer and
  pipe draining, so both drawers read identically.
- **Interruption safety is the packer's own contract, enforced on our side.**
  `iq_pack.py` publishes `native_experts.txt` LAST ("a pack without it is not
  finished"), and `looksLikePack` now REQUIRES it: a half-built pack — an
  interrupted build's residue — never matches and can never be served.
- **The verdict carries the offer.** `EngineServeVerdict.buildable` is set
  when the ONLY missing artefact is the pack (the workspace, the interpreter
  and the packer all resolve). A pack tie stays an operator decision, never a
  build trigger: building publishes under the exact-match name and would
  silently pick a winner. The console renders its build actions from the
  flag — a Pack button on the model row (import → pack → run), build-and-run
  on the run page — and names no engine.
- **Completion flips the gate.** A finished build rescans the model's meta
  (`rescanModelMeta`) — the verdicts are a function of the disk, and the pack
  is new disk state — so the console's next poll makes the engine launchable
  with no restart and no profile.

### 10. Installation facts are ENGINE setup, not per-model runtime (2026-11-26)

§8 left three overrides in the per-model profile that were never model facts:
`workspace`, `dataRoot`, `python` describe the INSTALLATION — one set per
machine, shared by every model. Kept per model, a discovery failure had to be
re-typed for every model; that is the wrong layer.

- **`EngineRuntime.setup?` is the contract** (`EngineSetupSpec`: intro +
  `EngineFieldSpec[]` + `normalize`), serialized on `/engines` rows like the
  profile spec, rendered generically on the engines page, stored under
  `engineSetup[engineId]` in `local-settings.json`. The settings route
  validates through the owning engine's `normalize` and knows no field names.
- **Resolution chain: setup → env (`STRATA_HOME`/`STRATA_DATA`) → discovery
  from the model path → binary anchor.** An explicit install path is operator
  intent, so it precedes discovery; a model inside another tree still resolves
  against its own tree when no setup names one.
- **The form pre-fills what discovery found (2026-11-26, amended).** A setup
  field may declare `picker: 'directory' | 'file'` (rendered with the
  server-side `FilePickerModal`) and the spec may ship
  `resolve(ctx): Record<string, string>` — the SAME discovery chain minus the
  model path and minus the stored overrides (a stale pin must not echo back
  as the discovered answer). The settings route exposes the result as
  `engineSetupResolved`; the console displays stored ?? resolved and saving
  pins the DISPLAYED values, so the path the operator sees is the path that
  runs. Emptying a field hands it back to discovery. A field whose resolved
  value FOLLOWS another setting (Strata's `python` ← the workspace's `.venv`)
  declares `derived: true`: its resolved value rides the placeholder as a
  ghost and is never pinned unedited — pinning a derived value only makes it
  stale when the field it follows moves.
- **The per-model profile drops the three keys.** `normalize` already drops
  unknown keys, so a stored `workspace`/`root` from an older build is ignored,
  not fatal. What stays per model is what is genuinely per model: the
  `mtp`/`mmproj` escape hatches and the launch tuning (`kv`, and `maxContext`
  as the `auto` answer since the 2026-12-07 ctx amendment below).
  The pack directory itself stays UNCONFIGURABLE (§9, hardened in §11): it is
  derived from the model's folder name under the data root, and the build
  publishes there.

### 11. The pack override is gone too (2026-11-26)

§8 left `pack` in the profile as the tie-breaker for two equally matching
packs. Rendered as a form field, it read as "configure your pack" to every
operator who would never see a tie — the one case it served is the once-ever
collision, and a field that exists for it makes the normal case look
incomplete. `StrataProfile.pack` is dropped:

- **Matching is the matcher's, building is the builder's, and that is all.**
  `resolveStrataLayout` calls `matchPack` unconditionally; a stored `pack` key
  from an older build is ignored by `normalize` like every other retired key.
- **A tie is broken on disk, not in a form.** The refusal still names both
  candidates and now also names the fix — rename or remove all but the pack
  built from this model. A pack path typed into a form was never a safe way to
  arbitrate provenance anyway: the choice belongs where the evidence is, in
  the packs directory itself.

### 12. The server.py contract, verified against its source (2026-11-26)

A review of the vendor front-end (`serve/server.py`, ~5000 lines) settled how
deep the integration may go. The findings, each with its consequence:

- **server.py is a SUPERVISOR, not a shim.** It owns the tokenizer, the chat
  template, request admission (FIFO + batch slots), the vision encoder, an
  engine restart budget (3 tries), and an engine-silence watchdog (300 s).
  Spawning `strata.exe` directly would mean reimplementing all of it — the
  exe is a stdin worker with no tokenizer and a zero-tolerance argv parser
  (any unknown flag exits 2). The gateway's own `autoRestart` stacks on top:
  server.py restarts the ENGINE, the runner restarts server.py.
- **The readiness contract holds by construction.** `StrataEngine.__init__`
  blocks until the engine prints `READY`, and only then does server.py bind
  its port. The runner's connect-based probe therefore reads a multi-minute
  cold load as connection-refused = `starting`, flipping to `ready` exactly
  when the server can answer; `LOCAL_RUN_READY_TIMEOUT_MS` (10 min) guards
  the window. **`--lazy` / `lazy_load` / `idle_unload_s` must never appear in
  a generated config**: they invert the contract (port before weights — a
  200 `/health` with `loaded:false` would mark the run ready while the first
  request blocks for minutes). The generator writes none of them.
- **`parallel` is the one concurrency knob, and it is a config key, not an
  engine flag.** `"parallel": N` (2-8) becomes the engine's `--batch N` inside
  server.py (`parallel_args()`); writing `--batch` into `args` would bypass
  the server's bookkeeping. It is exposed as an optional per-model profile
  field. The gateway deliberately computes NO recommended value: the vendor's
  rule (expert cache must hold ≥ half the experts beside the slots; slots ≤ a
  fifth of it; ≤ 4 slots — each ~0.56 GiB VRAM at 32K, 10-25% per-request
  cost when experts mostly stream from RAM) lives in the vendor's setup and
  evolves with it; the engine clamps any ask to what fits, so the field is
  safe at any value and empty (one at a time) stays the right default for
  single-card machines.
- **The launch drawer's `extraArgs` land on the ENGINE** (the config's
  `args`): they are for engine flags (`--pool-workers`, `--adapt-async`, …).
  A server-level flag typed there (`--gpu`, `--lazy`) reaches an exe that
  exits 2 on unknown arguments — the same footgun every engine's raw-argv
  field carries, documented rather than papered over.
- **`--gpu` / multi-GPU layer split stays unwired on purpose.** server.py
  accepts `gpu` (one card or a split list) and computes `layer_split`, but
  the right default for the machines this gateway sees is the one-card
  launch; a multi-GPU picker needs the detection plumbing first, and a
  half-fed `gpu` value is worse than none.

### 13. The layout is the gateway's, not a checkout beside the model (2026-11-27)

§8 walked up from the model file to a vendor tree
(`Strata-main/serve/server.py` beside `Strata-data`). That tree is a developer
checkout. A machine that only installed the engine has `strata.exe` and
`strata-vision.exe` under `<ocrHome>/engines/strata/<version>-<target>`, and
nothing else. The exe is still not an HTTP server (§7), so the install also
takes the release's control bundle.

- **Two directories, both under the gateway home.** `<ocrHome>/engines/strata/runtime`
  is the control bundle (`serve/server.py` and the Python it ships).
  `<ocrHome>/engines/strata/data` holds `packs/`, `models/` and `mtp/`, and is created
  when a launch needs it. Generated configs stay in `<ocrHome>/engines/strata/configs`.
  The model file stays wherever the registry put it. Pack matching is by the
  model's folder name, under our data directory.
- **The exe is the one this gateway installed.** A binary sitting inside the
  runtime tree is not a second engine and is never preferred.
- **The front-end adapts the drafter; the gateway only supplies a floor.**
  The generated config sets `drafting` to the operator's choice — `auto`
  (the default), `mtp`, `dflash2`, or `off` — and `backend` from the
  installed build (`rocm` is written `hip`). `off` also sets `mtp: false`.
  `dflash2` and `off` do not add `--mtp`. At start, `server.py`
  picks DFlash2, MTP or none from this GPU, this model file and whichever
  drafter is on disk, and it rewrites `--spec` when it picks DFlash2. A
  native IQ pack (`native_experts.txt`) still gets `--spec 4` in the
  generated args, because the engine exits 2 with no window at all. A pack
  that is not native does not. `--mtp` is added only when the choice is
  not `dflash2` or `off` and `<ocrHome>/engines/strata/data/mtp/rt` exists. An
  own-path (`gguf-inplace`) family has no such folder: its depth comes from the
  catalog's `--mtp N` (drafted from the block inside the file), and `off`
  withholds it there too — the spec switch answers the same question. "Drafting: MTP (the DFlash2 drafter
  isn't downloaded yet)" is that choice, not the refusal.
- **The DFlash2 drafter is fetched from the engines page, never at start.**
  The Strata card runs the control bundle's `strata drafting fetch` into
  `<ocrHome>/engines/strata/data`. `HF_ENDPOINT` is the mirror saved on local
  settings. The same card can stop the fetch; the partial file stays and the
  next fetch resumes it. The MTP draft layer is a different file and is not
  this fetch.
- **Cached verdicts rescan.** `META_SCAN_VERSION` is 7 (the number lives in
  `model-store.ts`; it has been bumped once per widening of the verdict gates,
  and the current generation covers: a ready-made pack's dense anchor, the
  projector scan reaching the catalog download's folders, and the `preparable`
  flag). A row scanned under an older generation could say `serves: true` off a
  checkout beside the model file, or never carry `buildable` for a pack that now
  lives under the gateway data directory. The models page reads `family` for
  compatibility, `buildable` for the Pack button, and `reason` for why a
  compatible model is not runnable yet. A generation is not a clock on the
  runtime directory: a row scanned before the control bundle existed keeps
  saying `serve/server.py` is missing. The next list re-resolves a family match
  that does not serve (`strataDiskStale`), and a finished engine install
  rescans the registry, so the Pack action appears without another generation
  bump.
- **The engines page shows those paths.** `setup.resolve` returns
  `runtime`, `data` and the interpreter (`runtime/python/python.exe`, else the
  directory's `.venv`) whether or not the files exist yet. An empty box that
  says "auto" hides the directory the install uses. A pin still overrides, and
  a pin that does not look like the thing it names is ignored. Clearing a
  field returns it to these directories.
- **The control bundle is a companion asset**, not part of the engine
  archive: `strata-control-<engineVer>-<os>-<arch>.zip` (Windows) or `.tar.gz`,
  unpacked into `engines/strata/runtime`. The engine archive still installs on its
  own; a release without the bundle leaves launch naming the missing
  front-end.

## Consequences

- Adding an engine touches: its own runtime module, its catalog entry, its i18n
  labels, its profile field descriptor. It does **not** touch the runner, the
  routes, the model store, `gguf.ts` or the console.
- The console's run form is now data-driven. A profile field that is not in a
  descriptor cannot be typed in; a field an operator hand-wrote and the console
  does not render survives a save untouched (the form clones the stored object
  and overlays only its own keys).
- Blocked engines speak for themselves. Their refusal is English text from the
  runtime, not a localized string — the trade is deliberate: a precise reason
  beats a wrong translation, and the same text lands in the run log.
- No shared shape names an engine. `strataFamily` was the last one: it is gone
  from `EngineSupport` and from newly written meta (the field survives as an
  optional, deprecated read for records cached before this ADR). Every family
  claim now lives in the per-engine verdict (`engines[id].family`), which is what
  the console reads.
- The layer planner is untouched and remains the only placement estimator; an
  `EngineRuntime` that declares `placement: 'engine'` is never given layer bars.
- A runtime may spawn a launcher rather than the model binary (§7). What it must
  never do is assume the two are the same process, or that an engine wants the
  gateway's `--port`.

## Amendment — 2026-11-26: capability switches and dropdown profile fields

- `EngineRunControls` gains `spec` and `vision`. They name CAPABILITIES (a
  speculative draft head, a vision sidecar), never mechanisms: the run console
  renders an auto/off switch for each, and the engine's profile owns how "off"
  is expressed. Strata's expression is the `'off'` sentinel on its `mtp` /
  `mmproj` profile keys — discovery is skipped, the launch runs text-only or
  draft-free, and the declaration chips follow. A console that writes the
  sentinel still names no engine: it writes the key the engine's own field
  descriptor declares.
- Profile fields render as dropdowns, never native `<select>`: a `select`
  field's options may carry `labelKey` (i18n) beside the literal label, and
  `customizable: true` appends a "custom…" entry that swaps the dropdown for
  the typed path input — the common case is a pick, the rare path override
  stays possible. A context is chosen on the run page's `CTX_LADDER` ladder and
  nowhere else — the drawer emits no `maxContext` row since the 2026-12-07 ctx
  amendment below (one control, one climb).

## Amendment — 2026-11-27: every engine that drafts names its own choices

The run console no longer paints one auto/off switch for every engine. It
renders the profile select whose label is `localModels.runSpec`, so the
choices are the engine's. Strata's are `auto` (empty), `mtp`, `dflash2`,
and `off`. llama.cpp's are the `--spec-type` values its installed build
prints, minus `none` (the empty choice is off). The console shows the
names from llama.cpp's speculative doc: small model, EAGLE-3, MTP, DFlash,
DFlash2, DSpark, LiliCorr, and the n-gram variants. EAGLE-3, DFlash,
DFlash2, DSpark, LiliCorr and the small model store `draftModel` and the
launch passes `-md`. MTP reads heads in the main file and does not.
`draft-dspine` is not in that build's list, so it is not offered. A
`draft-*` choice with no file is refused before spawn. Import, download,
and the Detect button (installed-models page and the run page) store `draftMatch` on the model. The installed-models row lists those names. n-gram
is always usable, MTP only when the file's metadata carries `nextn`, a
named drafter only when another installed GGUF shares the target's name,
and Strata's MTP / DFlash2 only when that artefact is already under the
gateway data directory. The draft select is ONE control: the engine marks that
field (`runPageOwned`) and the run page renders it (with the paired draft GGUF
beside it) while the launch drawer skips every field so marked — the console
filters on the flag, never on a field key or label, so two boxes for one stored
value cannot appear and a renamed field cannot break the filter. Every choice
the engine accepts stays in the list. Detect records what is on disk; it does not remove a choice. "No longer usable" is a PROFILE fact, never a scan fact: a `draft-*` type that needs a GGUF but has none on the profile is dropped, and a type this build does not offer is dropped — a draft GGUF kept outside the models root (a shared drafts folder, a hand-typed path) and a Strata mode whose layer has not been fetched yet both survive, because the picker's on-disk list answers what to OFFER, not what to keep. The vision projector path is stored on that model's profile for this engine, edited under the vision switch on the layouts that OFFER that row (a GGUF / ready pack, where the file is a `mmproj-*.gguf`); empty discovers one beside the model file or under the data models directory. The box ECHOES the projector the launch will actually pair with — the plan's `declaration.resolved.mmproj`, resolved the same way — so an empty override reads as "follows the model" instead of an empty box that looks like a mandatory pick; clearing the box hands control back to discovery. A shape family offers the switch ONLY — its projector is a catalog role artefact, not a choice (the 2026-12-07 vision amendment below). The first time
exactly one paired GGUF matches, llama.cpp's profile takes it; a later
Detect refreshes the list and does not overwrite a choice the operator
already made, except to drop a choice that is no longer usable.

## Amendment — 2026-11-28: the resource switch writes numbers; speed is measured

The run console's resource switch is no longer a preview-only input. It is the
vendor's own rule (`native-resources.mjs`), applied to the engine that takes it:
Strata's generated config gets `--vram-reserve-mib` and, in "leave room", the
`env` key `STRATA_RAM_KEEP_GIB` (the config's `env` block is what `server.py`
merges into the engine's environment). The floor is 1536 MiB on a display card
of 16 GB or less and 1024 above it (2048 with a GPU-side vision reader);
"leave room" additionally asks for a fifth of the card, capped at 1536 below
16 GB, and for a fifth of the RAM clamped to 5-8 GiB. A machine with no VRAM
reading counts as a display card, never as headless. The declaration panel
prints the reserve it will pass, so the switch and its effect are one screen.
The numbers live in `local/resources.ts`; the engine applies them, the gateway
invents none.

Beside the plan's ESTIMATE, the console offers a measured reading: one fixed
prompt (192 tokens) through the running engine's own OpenAI surface, the
engine's `usage.completion_tokens` over wall time. It is the engine's count,
not an estimate, and it is deliberately the same prompt for every model so two
readings compare.

"Tune" is that same reading applied to a small candidate set, not a settings
search (`local/tune.ts`): the current (ctx, resource mode), the other resource
mode at the same ctx, and up to two smaller contexts (a smaller KV cache hands
VRAM back to the expert cache). Each candidate is a full load, so the job is
cancellable and reports its index. The winner is SAVED where a plain launch
reads it — `maxContext` on the engine profile plus `resourceMode`, which the
run page seeds its switch from — and the model is left running with it. That
save is only real for an engine whose profile DECLARES those keys (Strata):
`setEngineProfile` runs the engine's own `normalize`, so a gateway-placement
engine (llama.cpp, whose ctx and resource mode come from the launch form) drops
them. The job therefore reports `persisted: false` and the console says so, instead of
claiming a save the next load would contradict. Separately, every successful
operator Start (and the tune's winner relaunch — never a mid-search candidate)
writes the submitted form onto `InstalledModel.launchDefaults[engineId]`: a
host-owned store, not an engine profile, so a gateway-placement engine that
keeps no ctx there still reopens the form where the last launch left it. The
run page seeds from an active run first, then from those defaults, then from
an engine profile's `resourceMode` when nothing else is set. The tuner never
edits an engine's own env tuning, never downloads, and never writes a run
config the vendor wrote.

## Amendment — 2026-11-28: the engine's own catalog is the download list

A "Strata tab" in the model market would have been a curated list, and a curated
list is the vendor's catalog restated badly: the pins it needs (a commit, a file
list, a size and a sha256 per file) are machine-readable already. The vendor
ships two catalogs, and only one of them is useful inside a gateway:

| Catalog | Where | Status |
|---|---|---|
| signed feed (`strata-feed.json`, Ed25519 `.sig`) | release assets | retired as a source (2026-12-06): the gateway reads the pinned archive table `strata-assets.ts` instead |
| the release's own tables (`FAMILIES`, `OWN_PATH_FAMILIES`, `MODELS`, `HF_REVISIONS`, `REPO_PINS`, `REV_PINS`) | `setup.py` in the control bundle | read at TABLE-GENERATION time into `strata-index.ts`, never at request time |

`EngineRuntime.catalog?()` is the extension point (the sixth seam of §5). The seam
originally answered by EXECUTING the installed control bundle with the bundle's
own interpreter, caching the result under the bundle's signature; that mechanism
is RETIRED (see the 2026-12-06 amendment above) because the first catalog read
could sit on a 63 MB download. The seam is now a synchronous memory read of the
committed table (`strata-index.ts`). No network source contributes a catalog row:
the pinned archive table (`strata-assets.ts`) supplies install artefacts (engine,
control and shape packages) and never model rows, and the vendor's signed feed is
no longer read at all (see the 2026-12-06 amendment below). Nothing is cached
under a bundle signature, nothing runs an interpreter, and no machine facts enter
the answer.
`EngineRuntime.drafter?` is the neighbouring declaration: `true` means the
engine runs on an optional drafter artefact the gateway can fetch for it, so the
console renders the engine card's drafter row (fed by the engine-agnostic
`/local-models/settings/drafter` routes) from the DECLARATION. It is not
`engine.id === '<id>'`: an engine-id branch in the console is the coupling
`registerEngine()` exists to remove, and a second engine with a drafter would
otherwise need a console edit.

The console is the other half: the probe (`POST /detect`) shells out to vendor
CLIs for seconds and WRITES its answer into the gateway's short-lived detect
cache, so the catalog read that follows reuses those machine facts instead of
probing a second time. The console remembers the probe, the engine and the table
at module scope (like its browsing place), paints from them on a revisit and
revalidates in the background — a tab that only appears after seconds of server
work is a tab the operator never sees appear.

- `GET /api/admin/local-models/engines/:id/catalog` returns the catalog or
  `null`. `EngineRuntimeInfo.catalog` tells the console whether to show a tab;
  the tab is labelled with the engine's own name from `/engines`, so the
  console still names no engine in code.
- `POST .../engines/:id/catalog/download` installs one entry:
  `downloadCatalogModel` fetches every pinned file AT THE PINNED COMMIT (the
  downloader gained a `revision`), verifies each against the engine's digest,
  and registers ONE row anchored at shard 1. A model installed this way is the
  vendor's artifact, not "the same repo name at `main`".
- A family's WEIGHTS LAYOUT is declared, not inferred, and the gateway carries one
  path per kind (`EngineCatalogLayout`): `gguf-pack` (the Flash-Next families
  pack pinned GGUFs with `iq_pack.py`), `gguf-inplace` (the engine reads the GGUF
  itself — Qwen3.6 — so the prepare step is `strata_tokenizer.py`, the launch is
  `--native <gguf> --mtp N` with the architecture on the config, and there is NO
  `--pack`), and `ready-pack` (the weights already ARE the engine's format, with a
  role per file: `pack` / `dense` / `ple` / `embd`). All three install from the
  engine's pinned files: a ready-made pack's repository IS its launch layout, so
  the download places each file at its repo-relative path and the launch names
  the roles (`--pack <pack> --native <dense> --native-dense-gguf <dense>
  --ple-gguf <ple> --embd-gguf <embd>`) instead of packing anything. The dense
  GGUF is the registry anchor, and it is dense BY DESIGN — the routed experts
  live in `pack/` — so the MoE header gate is bypassed for this layout only; the
  resolved role files are the assertion. The vision projector is the entry's own
  pin, resolved from the repo root beside the anchor (a ready pack keeps Qwen's
  vision tower unquantized, so it reads pictures through the same `mmproj` as
  every Flash-Next model) — the generic `mmproj-*.gguf` scan, which now also
  reaches the catalog download's `<owner>/<repo>` folders, is only the fallback
  for a family that names none. The layout is also a RUN ATTRIBUTE the
  console shows on every family header (packer argv, or arch + MTP depth, or the
  ready roles), so the badge names what the engine will do with these weights
  rather than whether they may be installed.

**2026-12-14 amendment — the fourth mechanism: `checkpoint`.** An engine that
converts a Hugging Face checkpoint with its own exporter declares
`layout: { kind: 'checkpoint' }`: the pinned files are `config.json`,
`tokenizer.json` and the safetensors shards (the index included when the repo
publishes one), the ANCHOR is `config.json` — which no launch reads; the
engine's build job (llm.asm: `export_weights.py`) derives the launch file
exactly as a `gguf-inplace` prepare derives one from its GGUF, and the
prepared-completion marker keeps the same identity discipline (every shard,
the config and the tokenizer bound the identity). The kind joins the same
vocabulary, so the install route, the transfer bar and the console header need
no engine branch; the pre-download Hub-compat evidence ignores it on purpose —
a checkpoint repo carries no GGUF, and its pinned file names prove nothing
about an arbitrary repository.

The pack args are the finding that made this an ADR amendment rather than a UI
change. §9's build passed only `--gguf` and `--out`, so packing an Unsloth or
Gyro set through the gateway produced a pack the vendor never validated:
`iq_pack.py` needs `--compat-bf16` for those families, and the Coder's launch
needs its own expert profile (`data/expert-profile-coder.bin`). `build()` now
appends the matching family's `pack_args`, and layout discovery prefers the
family's `packProfile` over the generic `data/expert-profile.bin`. Both are
looked up by the PINNED FILE NAME — a file the catalog does not know gets no
invented flags.

### The build is a CHAIN, and a catalog install is a decision (2026-11-28)

Three gaps the first catalog release left, each closed at the SEAM rather than
inside Strata, because each one is a fact about engines in general:

- **A build is a sequence with per-step completion tests.** `EngineSpawnSpec` gained
  `skipIf?: () => boolean` (evaluated immediately before the spawn) and
  `env?: Record<string, string>`; `executeBuildSteps` runs the chain in order and logs
  a satisfied step as `already present, skipped`. An engine declares "nothing
  that is already prepared is done again" per step instead of the gateway
  guessing from file names — which is what lets a build that only wants one
  optional artefact skip a 60 GB repack, and what lets a restart resume
  mid-chain.
- **"Works, but unfinished" is a first-class verdict.** `EngineServeVerdict`
  gained `preparable`: the model serves, and the engine can still derive
  something that makes it better (Strata: the MTP draft layer, ~2× decode, ~5 GB
  from the original checkpoint via `mtp_fetch.py` → `mtp_pack.py` →
  `mtp_rt.py`). `prepareAfterDownload` starts a build for `buildable` OR
  `preparable`, so a catalog install finishes the model it placed instead of
  leaving a silent difference in speed; the installed row's Pack action reads the
  same flag. An optional artefact never blocks a required one: a workspace
  without those tools yields no draft steps at all. The layer belongs to the
  Flash-Next families only — an own-path family (`qwen36`) drafts from the MTP
  block inside its own file, so the chain is not offered for it at all (it would
  spend ~5 GB on a drafter the launch never reads). A build whose every step is
  already satisfied refuses with `code: 'nothing-to-do'`, which the caller reads
  as "no work" rather than a failure, so no toast promises a preparation that
  will not happen.
- **A catalog entry carries what it NEEDS, and the gateway decides.** A model
  declares `requires?: string[]` (the machine vocabulary target
  recommendation already uses: `nvidia`) and `minEngine`;
  `catalogModelGate()` resolves both against this host and the INSTALLED engine,
  and the catalog read annotates the gated rows (`gates`). Every gate is a
  MESSAGE beside a download that stays offered — the 2026-12-08 amendment
  removed the download veto entirely (an engine couples to the PLATFORM; the
  weights are engine-agnostic bytes that another engine — llama.cpp on CPU — or
  another machine can use), and the runtime launch verdict is what keeps an
  incompatible size unlaunchable. An unknown requirement token still fails
  CLOSED for the LAUNCH — the field exists because the model breaks without it.
- **One anchor, resolved once.** `EngineCatalogModel.anchor` is computed by the
  catalog reader (a ready pack's dense half; shard 1 for everything else), so
  the install route and the console register and display the same transfer
  instead of each deriving it (the drift twin §11 warns about).
- **Shared bytes are linked, not downloaded twice.** An engine catalog routinely
  pins one file into several models (Strata's two NVFP4 repositories share a
  51 GB n-gram table and a 1.3 GB embedding; the vendor hard-links them). The
  gateway keeps a content index (`<modelsRoot>/catalog-files.json`, written only
  after a digest verified) and places a second copy with `linkSync`, falling
  back to a download when the filesystem refuses one. Both models stay
  independently removable — the inode survives either unlink — and an entry
  whose file vanished falls back to the network.

The regression surface is `backend/tests/local/strata-index.test.ts` (the committed
table's family list, id uniqueness, pins/sizes/digests, pack roles and the
no-machine-verdict rule), `backend/tests/local/strata-runtime.test.ts`
(a ready pack's role argv, its dense anchor, the draft chain after the pack and
the per-step skips), `backend/tests/local/build-jobs.test.ts` (a satisfied step
spawns nothing; a runnable model with no draft layer starts one),
`backend/tests/local/engines.test.ts` (the catalog gate and the real release
asset spellings), `backend/tests/local/catalog-dedupe.test.ts` (the content
index) and `backend/tests/local/fresh-install.test.ts` (a whole engine + front-end
install from a stubbed release, and the disk guard).

### A fresh machine is the real test (2026-11-28)

Everything above was developed against an installed engine. Auditing it as a
brand-new machine — empty OCR home, nothing downloaded — found five places where
the gateway silently depended on state this machine already had:

- **Release asset spellings are the vendor's, not ours.** The Linux CUDA build
  spells its tail `cuda12` (no duplicated `cuda-`) and may ship only a build
  variant (`cuda12-noavx2-experimental`); the front-end archive appears as both
  `strata-control-` (current) and `strata-terminal-` (the 0.1.69 line).
  `matchAssets` now matches on the leading variant token (accepting a
  `-<build variant>` suffix, exact spelling first, newest engine build first) and
  probes both front-end names. A GPU target recommendation that the CURRENT
  release cannot satisfy falls back to the first installable target instead of
  pointing the install button at a disabled chip.
- **The front-end may be wrapped in one folder.** `strata-terminal-` archives
  are rooted in a single directory (the vendor's own installer hoists exactly
  that case); the runtime checks `serve/server.py` at the ROOT of
  `<ocrHome>/engines/strata/runtime`. `hoistSingleRoot()` unwraps a sole directory only
  when it carries a bundle marker (`serve/`, `BUNDLE.json`, `VERSION`), so an
  archive that is already rooted is untouched.
- **Relative symlinks are relative to the LINK.** The shipped Python runtime is
  reached through `bin/python3 -> python3.12`; resolving that target against the
  archive root rewrote it to `../../python3.12` and no run could start on Linux
  or macOS. `extractTarGz` now keeps the link text, refuses absolute targets and
  any that escape the destination (skipped, never fatal).
- **Official browse = a BUILT-IN table, full stop.** The official market table is
  a static module,
  `strata-index.ts` (now inside the engine package `plugins/strata-engine/`, moved there by ADR-0049 Amendment A), generated from the vendor's own tables
  (the control archive's family dump and `docs/MODELS.md`) and committed with
  every file's repository, pinned 40-hex revision, size and SHA-256. A catalog
  read is therefore a memory read: no control-archive download, no Python
  interpreter, no SWR file, no in-flight promise and no "warming" state — the
  first visit cannot sit on "loading the engine catalog" behind a 63 MB
  transfer, which is exactly what a stalled body used to do. Install packages
  come from the sibling pinned table `strata-assets.ts` (engine / control /
  shape archives, each with its own tag and digest); the vendor's feed that
  used to name them is retired — see the 2026-12-06 amendment — and its `models`
  member was never populated anyway, so a model overlay that could never carry a
  row was never a seam. Hugging Face org scraping is **not** a
  catalog source either. A vendor release is picked up by regenerating the
  tables, and each table's own test pins the invariants (unique ids, a 40-hex
  revision per row, the anchor inside the file list, `downloadBytes` equal to
  the file sizes). `/catalog` answers `no-catalog` only when no table was
  shipped for the engine.
  **Refreshing it is one command, and its numbers are never typed by hand.**
  `plugins/strata-engine/gen-catalog.ts` reads every declared file at the row's PINNED
  revision (the Hub API at that revision; the LFS digest is the weights' own
  digest, and a small non-LFS file is hashed from its bytes) and rewrites
  `size`, `sha256` and the derived `downloadBytes`. A dry run reports drift,
  `--check` exits non-zero on it, and `--list <repo>@<rev>` prints a
  repository's tree to compose a new row. What the script will NOT decide is the
  vendor's own vocabulary — which files belong to a quant, which role each one
  plays, which revision to pin — because no API publishes that mapping and a
  runtime guess would install the wrong weights. A missing file, an unreadable
  small file or an anchor outside the row is an error, and nothing is written.
  Launch still uses `<ocrHome>/engines/strata/runtime`, landed by the ENGINE INSTALL's
  control companion (there is no separate control-browse download any more).
  `/catalog/download` answers `409 engine-not-installed`
when the general engine is absent; a shape family's download first installs the
family's own engine component (a `kind: 'shape'` row in `strata-assets.ts`, see
the amendment below) and only answers `409 shape-engine-required` when that
install fails. A
target whose `requires`
  the dependency probe reports missing is refused with
  `409 target-requirements-unmet` before the transfer, and the console disables
  that chip with the missing runtime named — a probe that never ran stays
  permissive (offline machines keep working).
- **Space is checked before bytes move.** `downloadCatalogModel` compares the
  bytes it still has to write (files already on disk or in the content index are
  not counted, so a resume is not refused) plus 1 GiB of headroom against the
  free space of the models volume, and answers `insufficient-disk` naming both
  numbers. An unpack failure that is really a Windows path-length problem gets
  the vendor's own advice appended (point `OCR_HOME` at a shorter folder).

`backend/tests/local/fresh-install.test.ts` proves the whole path against a
stubbed release: asset names in, engine installed, front-end hoisted into
`<ocrHome>/engines/strata/runtime`, and a launch resolving its workspace + interpreter
with only the PACK named as missing.


The tab lists each family as a COLLAPSED accordion row (title · by · variant
count · size range · readiness), and the accordion is SINGLE-OPEN: opening one
family folds the one that was open, so exactly one body is on screen. The
collapsed headers already carry each family's size range, so an expansion only
means "I am picking a size in this family" — one family at a time is the whole
comparison, and the list never turns into several pages of stacked size rows.
Collapsed is the default and nothing is persisted. A filter query opens its
FIRST surviving family so the sizes it matched are visible (an explicit click
still wins until the query changes), and clearing the query folds the accordion
back. The indicator LEADS the row
(chevron, accent when open) — on a collapsed accordion the left edge is where the
eye looks for "there is more" — and the right end carries the numbers instead of
a second arrow. Expanded bodies are plain rows inside the card, never a second
nested card: the body already is the container, and a row with its own border
reads as a floating box.

A size row carries the two figures an operator actually compares as MICRO-BADGES
on the name line, each with its icon (download · RAM) so the column reads without
labels: download bytes and the engine's planned system RAM. A per-host VRAM
estimate and a `fits` / `tight` / `spills` verdict were REMOVED with the
extractor: the committed table is machine-independent, no overlay exists, and a
badge whose source can never produce it is dead UI. The
machine's own numbers stay where they are measured — the plan preview and the run
page — and download is still gated per host by `requires` / `minEngine`, which the
table does declare.

The per-size copy and provenance are **hidden by default**. An expanded family isa comparison table — pick a size by its numbers — and a two-line description
under every row turned twelve sizes into a wall of 10px text whose own ellipsis
hid the end of each sentence. They stay reachable twice: the row's tooltip (copy,
`repo@commit`, engine floor, shard count) and the **`Show details`** toggle in the
toolbar, which renders them inline for an operator who is reading rather than
comparing. The label is a verb phrase, not a noun: the control carries a pressed
state, so "Details" read as a category while "Show details" says what the click
does. The same rule governs the family's paragraph: hidden by default, in the
header's tooltip, shown when the toggle is on. A refusal (`not installable here`)
is NOT detail — it explains why an action is missing, so it always renders.

Alignment is one system, not per-row nudging. The family header is a fixed-column
layout (indicator · title · by · flag · count) with a 44px floor, so every header
is the same height and its count is pinned to the card's inner right edge. The
body is inset by exactly the header's indicator column (10 + 16 + 8), so a size
row's NAME starts on the same x as the family title — children align with the
parent's LABEL, never with its disclosure arrow. A size row is a two-column grid
whose right edge is the header's, so the Download buttons form one column under
the family's size figures. The by-line is the only field allowed to truncate: it
is the one whose loss costs the operator nothing.

### Download is not "runnable": the prepare step runs itself (2026-11-28)

"Downloaded" and "can run" are different states, and leaving that gap implicit is
how a finished download turns into a Pack button nobody expected. A catalog
download therefore prepares the launch input ITSELF when the engine's verdict says
it is derivable (`buildable`): the route re-reads the header, asks
`engineSupportFor` for THIS engine's verdict, and starts the build job. The result
event carries `prepare: { status: 'started', jobId }` or
`{ status: 'refused', code, error }` — additive on the existing single result, so
the stream contract is unchanged.

The RETRY path is the existing one, deliberately: a failed build releases its
one-active-build slot and does NOT rescan (nothing on disk changed), so the model
stays `serves:false, buildable:true` — its Pack button is still there, and it
starts a fresh job. `build-jobs.test.ts` pins exactly that (fail → still
buildable → retry completes → serves flips true). A long pack that dies halfway is
therefore retried from the console, never by re-downloading.

Two consequences of the same rule:

- The in-place gate now requires the WHOLE tokenizer one complete run writes
  (`vocab.json`, `merges.txt`, `token_type.json`, `tokenizer.json`). The vendor's
  tool writes `vocab.json` FIRST, so an interrupted prepare left a directory that
  its own presence check accepts while the engine still lacked the rest — the
  first case where "looks prepared" and "is prepared" diverged.
- An UNREADABLE header is its own verdict. It used to answer "declares no routed
  experts (it is dense)", which sends the operator to look for a different model
  when the real cause is the FILE (shard 2 instead of shard 1, a truncated
  download). The two verdicts now ask for different fixes.

Auto-prepare is scoped to CATALOG downloads. A Hub-search download is an
arbitrary GGUF whose pack the vendor never validated, and starting a multi-hour
pack for one unasked is a different decision from finishing an official install;
that path keeps the manual Pack button.

## Amendment — 2026-12-06: llama.cpp auto matches Strata; the picker offers less

llama.cpp's empty `specType` is no longer "off". It is AUTO, the same shape as
Strata's absent `drafting`: `resolveLlamaDraft` / `pickLlamaAutoDraft` pick a
trained paired GGUF (DFlash2 → EAGLE-3 → DFlash → DSpark → LiliCorr → small
model) then MTP, and never n-gram. Explicit `off` disables drafting. The run
page's placeholder is therefore `runSpecAuto` for both engines, and Detect no
longer writes a choice into the profile on first scan — the match list is enough
for auto to resolve at launch (`draftMatch` rides `EngineRunFacts`).

The console filters the select to what `draftMatch.choices` says is on this
machine (n-gram variants collapse to one `ngram-simple` row; a currently
selected value always survives so a hand-typed path outside the models root is
not erased). The paired draft path shows as a one-line status; the path input
stays behind "Edit path". Estimated speed carries a note that draft
acceleration is not in that number — Measure is.

## Amendment — 2026-12-06: archive resolution is a PINNED TABLE; the vendor feed is gone

The install resolvers used to read `releases/latest/download/strata-feed.json`.
That read is one small JSON GET only in principle — GitHub answers it with a
redirect to `release-assets.githubusercontent.com`, so the round trip is
CONNECT + TLS + redirect + a second TLS connection + the body, and over the market's
outbound proxy (`localTransport`, ADR-0022) it failed often enough that shapes
were uninstallable on ordinary links. A read whose only job is to repeat three
asset-name lists also gave the gateway a second source of truth next to the
releases themselves, with its own failure taxonomy
(`timeout` / `refused` / `http` / `parse` / `network`), its own disk SWR cache,
its own `feed.local.json` escape hatch and its own 15 s deadline.

The replacement is the shape the catalog already took: a GENERATED table,
the engine package's `strata-assets.ts` (moved to `plugins/strata-engine/` by ADR-0049 Amendment A), one row per installable archive —
`(kind, shape, platform, variant) → version, tag, asset, size, sha256`.
`plugins/strata-engine/gen-catalog.ts` (the model table's generator) reads the GitHub
releases API, which returns `size` and `digest: sha256:…` per asset, keeps the
newest archive per key, and rewrites the table on `--write`; a dry run reports
drift and `--check` exits non-zero on it. Resolution is a memory read, so no
install and no availability row can hang on a vendor edge.

The two tables have independent sources, so `--assets` refreshes ONLY the
archive table and reads no Hub listing — a mirror that is down must not block a
release refresh (and a release sweep must not be the reason a hundred model-file
reads time out).

Three facts the table makes explicit that the feed obscured:

- **Each archive is addressed on its OWN tag** (`strataPackageUrl(row)`), never
  on the newest app tag. Engine 0.1.73 lives on v0.2.25 while the front-end
  0.1.75.2 lives on v0.2.28.
- **The digest is part of the row.** `ResolvedRelease.digests` carries the
  vendor's published sha256 per asset and the engine, companion and shape downloads
  all pass it into `downloadAssetToFile`, so a download is verified before it is
  unpacked. (The feed carried digests too, but the old resolver dropped them and
  installed unverified bytes.)
- **The console tag is the newest front-end release** (`strataReleaseTag()`),
  while an engine version is parsed from its matched asset name. The two were
  already independent; a table makes that a property rather than a coincidence
  of whichever package list arrived first.

`probeEngineAvailability` reads the same table through `resolveRelease`, so a
Strata availability row needs no network read at all. `strata-shapes.ts` matches
`kind === 'shape'` rows by normalized shape name (`q4-lite` ≡ `q4_lite`) +
platform + variant, so the archive spelling and the catalog component id agree
without a hand-written alias. `llama.cpp` is unaffected: its `resolveRelease`
still walks the release list under `ENGINE_RELEASE_TIMEOUT_MS` (25 s), which is
what that budget was for.

Deleted with the feed: `strata-control.ts` (online → disk SWR →
`feed.local.json`), `strata-feed-url.ts` and `strata-feed-swr.test.ts`. An
operator-maintained `feed.local.json` is no longer read — a private mirror is a
`--proxy` / `HF_ENDPOINT` concern for the GENERATOR, not a runtime override.

One load-time fact survives unchanged: Strata's `EngineDef.runtime` stays a
GETTER, because the `strata` module is in the cycle (`strata` → `strata-shapes` →
`engines` → `strata`) and reading `STRATA_RUNTIME` while the engine object
literal evaluates is a TDZ error whenever a `strata/*` module is the entry.

Regression surface: `backend/tests/local/engines.test.ts` (table resolution,
per-row digests, availability rows), `backend/tests/local/fresh-install.test.ts`
(a pinned row with a live digest through the whole install: engine archive on
one tag, front-end on another) and `backend/tests/local/strata-runtime.test.ts`.

## Amendment — 2026-12-06: shape engines are per-family COMPONENTS, installed beside the general engine

A shape family (Qwen4-35B-A3B, Hy4-Flash, Inkling-2-Mini, Ling-3.2-Air) is not
an option of `strata-engine`: each is compiled for one model geometry and
refuses a GGUF of another, and the vendor's own Control installs it as a
component at `<components>/shapes/<shape>/engine/<version>-<platform>-<backend>/`
beside `engine/`, never inside it. The gateway does the same under its own
home — `<ocrHome>/engines/strata/shapes/<component>/<version>-<target>/`,
recorded in `shape-components.json` and re-scanned from disk so an unpack that
never wrote state still counts. The catalog gate (`shape-engine-required`) reads
that set. The download route does NOT install it as a side effect of a model
click: a missing component refuses with that code and the console links to the
engine card that installs it (see the second 2026-12-07 amendment below).

The front-end is the OTHER piece a shape family needs, and it is not implied by
the general engine being absent: a shape binary is never spawned directly — the
Python front-end starts it as its child — so weights on a machine without it are
weights nothing can launch. The tree resolves from the same table's
`kind: 'control'` rows for this host and is installable from the engine card
like any other asset (`ensureControlBundle` is what that button runs); a present
tree is a no-op there, because the installer CLEARS its destination before
extracting and a reinstall must not delete a working front-end. The catalog
reports `front-end-required` when the tree is absent — for EVERY layout, not
only a shape family, because every Strata launch goes through it. A host the
table carries no control row for refuses by name (`unsupported-platform`) instead
of offering an archive it cannot run.

Installing is not the same as being launchable. The runner resolves a target
from `installed-engines.json`, and a shape component is deliberately NOT an
entry there — it is not the general engine, and the engine card's "installed"
state has to keep meaning exactly that. Without a second source a shape-only
machine would install successfully and then be told "strata is not installed".
The runtime therefore declares `launchTargets()`: one row per installed
component (`strata-hy4` → its target, directory, binaries and version), read
synchronously from the shape state. It is an extension point, not a Strata
branch — `/api/admin/local-models/engines` reports the rows BESIDE `installs`,
and the runner consults them ONLY when no install record exists: an install
whose binary is gone stays `binary-missing` instead of silently launching a
different target. Asked with a model, the engine answers only with that
model's geometry (`catalogFamilyFor`), so a machine holding two shape families
never offers the other family's component; asked by the console's engine list,
with no model, it answers every row. The picker is addressed by engine +
target, so a target appears ONCE (an install wins, the component rides the
tooltip) and the binary that actually runs is still resolved by the engine from
the model. A model still has to pass the engine's own `serves()` verdict first,
so the rows widen the picker, never the gate.

The SOURCE is the pinned archive table's `kind: 'shape'` rows in
`strata-assets.ts` (per-row `shape` / `platform` / `variant` / `asset` / `size` /
`sha256`), matched by the same target the general engine uses; each install is
digest-verified. The docs' `docs/data/release.json` is NOT a
source: it is a docs version pin that lists file NAMES only (no digest, no
signature) and mixes installers with every engine channel; its presence in a
checkout says nothing about what this machine can verify. `strata-dsv41` is
never offered — the vendor lists the name in `shape_engine.RESERVED`, its feed
member is frozen "for Strata 0.2.13 and earlier", and this Control's `retired.py`
says it does not read it.

Two vendor facts the gateway reads instead of guessing:

- **Each family's launch vocabulary is its own.** The table records the flags
  the family module declares (`strata-q4-lite`: `--native` / `--max-context`
  with `--ple-gguf` and a gated `--kv`; Hy4: `--native` / `--max-context` with
  `--engram`; Inkling: `--native` / `--max-context`; Ling-3.2: `--model` /
  `--ctx`), and the generated `args` use only what the family declared. An
  unknown flag ends these engines' start, so the pack template
  (`--pack` / `--expert-cache` / `--prefill`) is never written for them.
- **A shape family's weights come from its own repository.** The table's rows
  pin `strata-engine/<Family>-Strata` for the native builds (Qwen4-35B-A3B,
  Hy4-Flash, Inkling-2-Mini, Ling-3.2-Air) and name the publisher's own GGUF
  repository where the docs do (Inkling's GSQ build at ISTA-DASLab, its Unsloth
  UD build at `unsloth/Inkling-2-Mini-GGUF`). The build-to-file mapping is the
  vendor's `build_file()` / `files_of()`: a build the vendor does not publish
  (Hy4's GGUF quant names) is not offered, rather than anchored on its Engram
  sidecar, and a pack published as several PARTS is listed as those parts
  (Ling-3.2-Air's SQ-96 is `.strata.part-aa` + `.part-ab`) instead of a
  single-file name that never existed.

Regression surface: `backend/tests/local/strata-index.test.ts` (shape layout rows
present with their declared flags), `backend/tests/local/strata-runtime.test.ts`
(per-family argv, no pack template), `backend/tests/local/engines.test.ts`
(the gate clears only with the installed set, and reports the front-end before
the general engine), `backend/tests/local/strata-shapes.test.ts` (a component
and the front-end both resolve from the pinned table; a present front-end tree
is never re-extracted; an installed component is a launch row),
`backend/tests/local/engine-registry.test.ts` (a declared launch row stands in
for a missing install record, and no row at all is still a refusal).

## Amendment — 2026-12-07: the front-end and shape engines are ASSETS on the engine card

The install paths above could already fetch a shape component and the Python
front-end, but nothing on the engines page LISTED them. The consequence was the
same class of bug the table itself fixed: an asset that landed during a weight
download (the 61 MB control bundle a first shape install fetches before the
weights) sat on disk with no row, no version, no reinstall and no delete — and a
machine holding a stale or half-broken front-end had no console action that
could repair it. "Installed" on the engine card also stayed silent about the
fact that every Strata launch goes THROUGH a tree the card did not show.

The runtime therefore declares its parts, the same way it declares placement and
a profile:

- `assets?()` — one row per part, present or absent.
- `installAsset?(assetId, {signal, onEvent, detect})` — always a reinstall of
  the pinned archive; the console only offers it when something is missing or a
  newer build is pinned.
- `removeAsset?(assetId)` — delete what the gateway unpacked.

`EngineAsset` is the vocabulary: `id` (`front-end`, `shape:strata-hy4`) is
opaque to the console and echoed back verbatim, `kind` is `front-end` or
`shape`, `label` is an i18n KEY while `name` is a literal (a path or a component
id, never translated), `component` ties a shape row to the catalog gate it
clears, `installed` carries `{version?, target?, installDir, installedAt?,
managed}` and `offered` carries `{version, target?, bytes?}` from the pinned
table. `version` is absent for a tree the gateway did not unpack: an operator
checkout has no `.ocr-install.json`, and the console says "installed", not a
number it cannot know. The control bundle writes that record INSIDE the unpacked
tree (`<root>/.ocr-install.json`) because the installer clears its destination
before extracting — a version file anywhere else would outlive the tree it
describes.

`managed: false` is the operator's own workspace (the `engineSetup.strata`
pin). The gateway neither reinstalls nor deletes it: install answers
`{ok: true, fetched: false}` without a dial (unpacking a second tree the
launcher never reads would be a 60 MB download for nothing) and remove answers
`pinned-workspace`. Only a `managed` tree has Install/Update/Remove buttons.

The HTTP surface keeps the same shape as the engine install: `assets` rides
beside `installs` and `launchTargets` on `GET /engines`; install is `POST
/engines/:id/assets/install` on its OWN NDJSON stream (`asset:<engine>:<asset>`) so
its bytes never mix with the engine's, and the asset's id must be one the engine
declared (an unknown id is a stale page → 404, never passed through); remove is
`DELETE /engines/:id/assets/:asset`. Both actions are refused while a run of that
engine is live (`engineRunsLive` → 409 `asset-in-use`): a front-end is the
LAUNCHER, not `run.binary`, so a per-directory check cannot see it; deleting the
tree under a live run breaks it mid-flight, and the installer CLEARS its
destination before extracting, so a reinstall is just as destructive. A
successful install or remove re-derives the per-model verdicts
(`rescanInstalledModels`) for the same reason the engine install does.

One row per component, not per build directory: an operator manages "the hy4
engine", and a component installed for several targets reports the preferred
one. An installed component the pinned table no longer carries still gets a row
— otherwise it could only be removed by hand.

The progress line separates the prerequisite from the weights: a `prepare`
event (`{type:'prepare', prepare:'front-end'|'shape', asset, downloaded,
total}`) belonged to a PREREQUISITE archive. That event and the transfer store's
own slot for it are gone — the download no longer fetches a prerequisite at all
(see the next amendment); the only `prepare` left on a download result is the
post-download pack build.

Regression surface: `backend/tests/local/strata-shapes.test.ts` (a pinned
component is offered before it is installed; an installed one reports version,
target, directory and `managed`; removal deletes the tree and the state row;
the front-end row reports the version it unpacked; a pinned workspace claims no
version, refuses deletion and answers install without a dial),
`backend/tests/server/model-removal-guard.test.ts` (the card carries declared
assets, an undeclared id is refused before any work, a live run refuses both a
reinstall and a removal, and the files survive).

## Amendment — 2026-12-07: parts are installed in ONE place; a model click downloads weights only

The card could install every part, yet the catalog download STILL fetched the
front-end and the shape component as its own first steps. Two consequences, and
the operator named both: a 23 GB model click silently turned into a 23 GB + 61 MB
+ 445 MB operation the model row never announced, and the same part was then
reachable from two different buttons with two different progress surfaces. A
missing dependency also could not stay missing, so the "is this machine
launchable?" verdict never had a stable answer to show.

The rule is now the obvious one: **an engine's parts are installed on the engine
card and nowhere else.** `/catalog/download` downloads WEIGHTS, and the gates
travel with the catalog so the console can annotate a size before the click.

A gate is a MESSAGE, never a veto — and since the 2026-12-08 amendment, never a
download veto at all. The engine couples to the PLATFORM (its target table
decides what installs where); a model's compatibility with THIS host is the
runtime launch verdict's business, not the download button's. The weights are
engine-agnostic bytes — a GGUF row downloaded on a machine with no NVIDIA GPU
still runs under another engine (llama.cpp on CPU) or on another machine — so
refusing the transfer took away the expensive half for no protective gain:

- **A machine fact** — `needs-nvidia`, and `unknown-requirement`, where the
  catalog named something this build cannot verify (fail closed, for the
  LAUNCH) — rides the `gates` map as a note with no jump: nothing on any page
  installs a GPU. The download click is accepted.
- **A missing part, or a stale one** — `shape-engine-required`,
  `front-end-required`, `engine-not-installed`, `engine-too-old` — is a note
  WITH the jump: the weights do not need the part; only the LAUNCH does, and
  the runtime verdict (`engineRefusal`) is what keeps the model unlaunchable
  until the part is installed. Refusing here once made a 445 MB part a
  prerequisite for a 23 GB download that the part's absence never affected.

The market row renders both classes the same way — a NOTE beside a download
that stays offered. The note names exactly what is missing ("The Strata
front-end runtime (Python) is not installed", "The {component} shape engine is
not installed", "Missing the {engine} engine", the engine floor it needs), and
when a part was named the link (`localModels.catalogInstallDependency`)
navigates to `/local-engines?asset=<part>#engine-assets-<engineId>` — or, for a
gate about the ENGINE itself, `#engine-setup-<engineId>` where its target chips
and install/update button live. Note and link share ONE line with the download
control (the cell wraps only when the pane is narrow): the message is about the
launch, so it must not make that row taller than its neighbours beside a
comparison table. The consoles' routes carry no `/admin` prefix — the console
is served at the root (`/local-engines`), while `/api/admin/*` names the gateway
API. The engines page opens that card, scrolls to the
NAMED part's row rather than the top of its asset list, and rings both the
fieldset and that row — a bare "Install in Engines" button would leave the
operator guessing which part to install on a card that lists several.

`front-end-required` now applies to EVERY layout an engine that declares a
front-end can install, not only a shape pack. A general Strata family launches
through the same Python tree, so a gate that asked only the shape branch let a
general row download weights into a machine that could not start them. The
state itself comes from the engine's declaration (`assets()` → the row with
`kind: 'front-end'`), so this route holds no Strata-shaped path test; an engine
that declares no front-end asset answers `undefined` and the gate does not ask.

With the automatic transfers gone, the `prepare` download event and the transfer
store's separate prerequisite slot went with them: there is no prerequisite
archive left to count separately. A `prepare` on a download result now means
only the post-download pack build, which was always a different thing.

Regression surface: `backend/tests/local/engines.test.ts` (the gate reports
`front-end-required` for a general family too; the machine-fact codes are
pinned as GATE answers, not download verdicts),
`backend/tests/server/model-removal-guard.test.ts` (a machine fact annotates
the catalog read and the download click is ACCEPTED — it installs nothing,
because the nonexistent repo fails the transfer, not the gate; a missing part
is reported as a note by the catalog read, and installing it on the card
clears that same note).

## Amendment — 2026-12-06: browse is a BUILT-IN table, not a transfer

The market's first visit on a machine with no control tree said "loading the
engine catalog" and never left it. The cause was not the catalog read: the
control archive is 63 MB, the since-retired `prepareCatalog` seam materialized it
ON the request path
with no deadline, and `installArchiveToDest`'s reader awaited a socket that had
simply stopped delivering (measured: the `.part` sat at 16 MB, then 43 MB, with
zero further bytes). The HTTP response then never wrote a byte, so the console's
spinner was fed by a hung request — the failure looked like the console's, and
every later read queued behind the same promise.

The fix is architectural rather than a timeout: **the table is committed.**
the engine package's `strata-index.ts` (ADR-0049 Amendment A moved it into `plugins/strata-engine/`) carries every family the vendor's own tables
publish (the control archive's family dump and `docs/MODELS.md`), each model
pinned to a repository, a 40-hex revision, its file list, per-file size and
SHA-256, plus the launch layout and role assignments that install and start
read. `strataCatalog()` is then a memory read of that table; install packages
come from the sibling pinned table `strata-assets.ts` and no vendor feed is read
at all. What
the old path spent on a download and a subprocess is now a module import.

Four rules hold, and each one is a habit to keep rather than a flag:

- **A read never waits on a transfer.** `GET /engines/:id/catalog` answers from
  the table immediately. Nothing on that path downloads, spawns or mutates a
  promise the next reader could queue behind, so the console needs no "warming"
  poll and `EngineRuntime.catalogWarming?()` no longer exists as a seam. An
  engine that ships no table answers `no-catalog` on its first read, which is a
  stable answer the operator can act on.
- **A transfer that stops delivering FAILS.** `downloadAssetToFile`'s body pump
  carries `BODY_IDLE_TIMEOUT_MS` (30 s without a chunk) and answers
  `download-incomplete` with the `.part` intact, so the next attempt resumes
  from the bytes on disk. A deadline alone is not enough: it bounds the total,
  but the bytes already written are only worth anything if the next attempt asks
  for the tail.
- **A vendor release is picked up by REGENERATING the table, never by a request
  path that can hang.** The generator reads the vendor's tables, not a live
  socket; no runtime overlay exists, because no network package list is read at
  runtime and a member that cannot carry a row is not a seam to keep.
- **The table's integrity is enforced by its own test.** Unique family/model
  ids, a 40-hex revision on every model, the anchor inside the file list, every
  role declared by the family layout, and `downloadBytes` equal to the files
  plus the projector. A row that cannot install is a test failure, not a runtime
  surprise. Regeneration verified every pinned file against the Hugging Face API
  at its PINNED revision (a stale revision is legitimate — the vendor pins what
  it published — while a missing file, a wrong size or a wrong digest is not).

The console has two answers to phrase, and the backend names both: a table (it
renders) or `no-catalog` (this engine ships none in this build). There is no
third "unreachable" state on this tab, because no network read stands between
the operator and the table.

## Amendment — 2026-12-07: a fixable refusal is CODED and carries its jump

A model row and the run page used to render `EngineServeVerdict.reason`
verbatim. That sentence is English prose minted for logs, so a zh-CN console
showed English, and the sentence ended with advice ("install it on the Inference
Engines page") the operator had to act on by finding the page themselves. The
sentence was also about the wrong subject: `reason` described the generated run
config rather than the thing that was missing — Strata's Python front-end
runtime — which is exactly the confusion that sent the first bug report.

A refusal is now two facts, not one:

- `reason` stays the English prose every non-console reader uses (logs, tests,
  a console older than the code).
- `code` (+ `param` for a named part) is set ONLY when the refusal is cleared by
  installing a part the engines page lists — `front-end-required` and
  `shape-engine-required` today. The console localizes the CLASS
  (`localModels.engineVerdictFrontEnd` / `engineVerdictShape`, falling back to
  `reason` for an unknown code, the same rule installer errors follow) and
  renders `localModels.catalogInstallDependency` as a LINK to
  `/local-engines?asset=<part>#engine-assets-<engineId>` — the same target the
  model market's gates use, so one missing part has one destination everywhere.
  A refusal no page can clear (a dense file, an unreadable header, a pack the
  engine builds itself) carries no code and offers no link: a button that only
  changes the subject is worse than a sentence.

Verdicts are cached on the model record, so `META_SCAN_VERSION` moved to 8 — a
generation-7 row holds the same refusal as prose only and would render
untranslated with no jump.

Both pages now render a refusal as a STATE, not as one more dim metadata line:
an amber `AlertTriangle` opens the sentence (the mark the engines page and the
model market already use), and the installed-model chip that used to read
`Strata ?` carries that triangle instead — a bare question mark read as a
typo. The run page's "no engine installed" line takes the same mark, so every
blocker in the engine picker starts the same way.

A family verdict that refuses always carries `reason`, so the chip's fallback
tooltip had no reachable branch left — and its copy (`strataProfileMissing`)
still described the pre-amendment "the row names the missing file" state. The
key is deleted rather than kept as prose for a branch that cannot run.

The same pass closed a gate contradiction the code comment had already stated:
`serves()` refused every non-`.gguf` path before looking at the family, while
the shape branch directly below it exists precisely for a `.strata` anchor the
shape engine reads. A shape family whose anchor is a `.strata` pack was therefore
unservable. The GGUF guard now skips when the file's family layout IS
`shape-pack`; the role files and the shape binary remain the assertion.

Regression surface: `backend/tests/local/strata-runtime.test.ts` (the front-end
refusal is coded; a shape family with no component is coded and names the
component; a dense refusal is not coded),
`frontend/src/lib/local-engine-verdict.test.ts` (code → translated copy + jump,
unknown code → raw sentence and no jump).

## Amendment — 2026-12-07: a shape family's tokenizer is BUILT, not assumed

server.py owns the tokenizer (§12), and it refuses to start a `strata` run
without one: `the model's tokenizer is missing …/tokenizer/vocab.json; run setup
again`, exit 2. That gate is satisfied by the vendor's own `setup.py`, which the
gateway does not run — so the first shape-family launch failed three times in a
row on a model that "served" perfectly by every other measure. The gap was not
in the front-end or the layout; it was that nothing on this side ever produced
the directory the launch reads.

A shape pack's Section 0 carries the chat template but NOT the vocabulary, and
the vendors ship the vocabulary as ordinary Hugging Face files beside the
weights (`tokenizer.json`, `chat_template.jinja`). Two facts follow:

- **The catalog pins those files.** A shape family's sizes now declare the
  companion with role `tokenizer` (and `template` where the converter needs one),
  so an install fetches it with the weights and a REINSTALL of an existing row
  fetches only the bytes it is missing. The anchor is unchanged: the pack file
  is still what the launch names, and a companion is never an anchor.
- **The family declares how the converter is driven, not the engine.** Two
  vendored families need two different entry points (`inkling_tokenizer.py`
  takes the `.strata` file plus `--hf-json` and reads the template from Section
  0; `strata_tokenizer.py`'s CLI converts a GGUF only, so its `extract_hf` is
  called directly with the family's pre-tokenizer name). That declaration lives
  in the catalog layout as `tokenizer: { tool, via, pre? }` — the same rule as
  every other engine fact: the package decides, the engine executes. A new
  family adds a converter by adding data.

Layout resolution now treats the tokenizer as a launch precondition. A pack that
ships a complete `<pack>/tokenizer` still wins (nothing changes for those), and
otherwise the launch reads the per-model home `<data>/packs/<model folder>/
tokenizer` — one model, one prepared directory, whether the weights were packed,
read in place, or shipped as a `.strata` file. "Complete" is the vendor's own
done-test, `vocab.json` AND `chat_template.jinja`: a half-written directory is
the exact case that "looks prepared" while the engine still lacks the template.

A missing tokenizer is a refusal that carries `buildable` when the two inputs
`build()` needs are really on disk (the companion beside the weights, the
converter in the runtime), so download-auto-prepare (`prepareAfterDownload`) and
the console's Prepare button both act without a form. When the size's files carry
NO companion, the refusal says so instead of promising a reinstall: some
community GGUF rows are built from a repository that has no tokenizer at all,
and a fix that cannot work is worse than a plain statement (a hand-placed
`tokenizer.json` beside the weights still makes the row buildable).

`build()` gained the step this implies and lost one it never should have had: a
`shape-pack` build is a TOKENIZER-ONLY job — the packer must never run on a
`.strata` anchor, which the previous `kind !== 'ready-pack'` guard would have
done. `skipIf` is the same complete-directory test, so a finished build costs no
process and a failure stays `buildable` (the retry path above). The `hf` step's
driver script exits non-zero when the output directory is incomplete, so a silent
no-op cannot mark the job done.

Verdicts are cached, so `META_SCAN_VERSION` moved to 9 — a generation-8 row says
`serves: true` for a model whose launch exits 2, and `strataDiskStale` never
re-resolves a serving row.

Regression surface: `backend/tests/local/strata-runtime.test.ts` (the refusal
offers the build only with both inputs on disk; a size with no companion says
so; the build is one tokenizer step with the declared converter, driven through
its CLI or its module; a complete directory is `nothing-to-do`; the config names
the prepared directory), `backend/tests/local/strata-index.test.ts` (the
companions are pinned, with roles the family's layout declares).

## Amendment — 2026-12-07: a family's draft sidecar is a CATALOG FILE

A shape family's vocabulary is not the only thing its Section 0 lacks. Qwen4's
draft layer is a separate 375 MB `.strata` sidecar published in the same
repository, and the vendor's own launcher passes it as `--mtp <file> --spec 2`
on the `.strata` build (`STRATA_SPEC_ARGS`; measured 1.08–1.59× decode). The
gateway never wrote that pair: the general engine's `mtp/rt` FOLDER is the GGUF
build's drafter, so a `.strata` family had no drafting at all — a silent loss of
speed, not a failure, which is exactly the kind of gap a launch log cannot show.

The sidecar is therefore a pinned catalog file with role `mtp`, downloaded with
the weights (a reinstall fetches only the missing 375 MB). Three declarations
must agree, and the index test enforces all three: a file of role `mtp`, the
flags that name it (`--mtp` / `--spec` in the family's `ShapeEngineFlags`), and
`mtpSpec` — the vendor's own measured K for that build. `strataEngineArgs`
writes the pair only when the file resolved, so a family that publishes none
keeps its plain launch (an engine that does not take `--mtp` exits 2 on it), and
the console's `drafting: off` still removes it.

A missing sidecar is never a refusal: the launch is slower, not broken, so it is
absent from `missing` — the same rule the vendor applies by dropping the flag.

Not pinned, deliberately: Qwen4's `Vision.strata` (the standalone build sets
`STRATA_BUILD_FLAG_READY["vision"] = False` — the engine does not take `--vision`
yet, so the file would be dead weight) and the Q8_0 PLE table (a quality
choice that doubles the size rows; the Q4 table is what every row pins).

Regression surface: `backend/tests/local/strata-runtime.test.ts` (the argv
carries `--mtp <file> --spec 2` at the family's depth; `drafting: off` and a
missing file both drop it), `backend/tests/local/strata-index.test.ts` (a
sidecar without its flags or depth fails).

## Amendment — 2026-12-07: ONE engine id, FOUR layout ADAPTERS; capabilities are per MODEL

Strata is one engine id and will stay one: its `installed.json` key, its
`runs.json` rows, its provider registration and its card are keyed by `strata`,
and splitting it into `strata-gguf` / `strata-strata` would fork all four for a
fact that lives one layer down. What differs across the families is not WHICH
program runs (that was always `serve/server.py`) and not WHICH weights are read
(that was always the model file) — it is HOW the launch input is produced and
WHICH parameters the engine will accept for it. Those are four mechanisms, and
`EngineCatalogLayout.kind` already named them: a pack this gateway builds
(`gguf-pack`), the GGUF read in place on the engine's own path (`gguf-inplace`),
the engine's internal format already (`ready-pack`), and a vendor `.strata` pack
that needs its own compiled component (`shape-pack`).

That discrimination used to be re-tested at six places in one 2 000-line module
(`resolveStrataLayout`, `strataEngineArgs`, `serves`, `build`,
`canBuildDraftLayer`, `mtpChain`, `spawnPlan`), and the answers drifted: the run form
rendered one global capability table, so a shape family that takes no `--kv`
still offered the knob, and a family with no drafter still offered MTP /
DFlash2. A control that changes nothing is the defect ADR-0043's "preview ≠
launch" rule exists to prevent.

the engine's module tree (now inside `plugins/strata-engine/`, moved there by ADR-0049 Amendment A) is one module per responsibility — `helpers`
(disk + catalog facts), `registry` (the table), `adapters/*` (one mechanism
each), `config` (the generated run config), `profile` (the form + declared
summary), `assets`, `runtime` — behind `strata/index.ts`, which every caller and
test imports as `strata/index.js` (the old single `strata.ts` is gone; no
re-export shim keeps the retired spelling alive). `layout.kind` is matched
ONLY in `registry.ts`; an adapter answers for one kind:

```ts
interface StrataLayoutAdapter {
  kind: StrataLayoutKind;
  resolve(ctx): StrataLayoutResult;
  args(layout, family, opts): StrataArgPlan;      // argv + ctxFlag + kv
  weightsStep(ctx, jobId, prepared): StrataBuildStep | null;
  prepared(ctx): boolean;
  tokenizerStep(ctx, jobId): StrataBuildStep | null;
  drafts: { buildable(ctx): boolean; steps(ctx, jobId): EngineSpawnSpec[] };
  controls(family): EngineRunControls;
  fields(family): EngineFieldSpec[];
  configExtras(family, drafting): Record<string, unknown>;
}
```

The shared tail of the engine argv (the expert cache, `--spec` / `--mtp`, the
ctx flag, `--kv`, `--vram-reserve-mib`, extra args) stays in `registry.ts`'s
`strataEngineArgs`: a flag every mechanism writes does not belong to a
mechanism. A family difference is DATA on `layout` (`flags`, `roles`,
`component`, `packProfile`, `tokenizer`, `mtpSpec`), never a per-family branch.

### The contract grows a per-model answer

`EngineRuntime.acceptsFor?(input): EngineRunControls` and
`EngineProfileSpec.fieldsFor?(where): EngineProfileGroup[] | null` are
ADDITIONS, not replacements: `accepts` / `groups` remain the engine-card
default, an engine whose parameters do not vary simply omits the new members,
and its answer is the old one. The `/plan` declared response therefore carries
`accepts` (this model's) and, when the engine narrows it, `fields` (this model's
form groups); `/engines` keeps the static table. The console prefers the plan's
answer and falls back to the engine card — one code path, two sources, and no
client table of engine or family names.

The capability truth for Strata is now the adapter's:

- `kv` — a shape family reads its own `flags.kv` (Q4-lite takes `--kv`; Hy4 /
  Inkling / Ling-3.2 do not), the other three mechanisms take it.
- `vision` — a shape family only when its roles include `vision`; the other
  three discover a projector. Q4-lite gained the role on 2026-12-07 with the
  projector file its releases already shipped (see the tag section below), so
  the switch appears there too. The PATH row does not: a shape family's
  projector is a pinned role file, so `fieldsFor` offers the toggle alone (see
  the 2026-12-07 vision amendment).
- `spec` / `drafting` — only where a drafter exists (packed / ready: the
  general `mtp/rt` ladder incl. DFlash2; in-place: `off` only, the drafter is
  the block inside its own file; shape: `mtp` + `off` when the family publishes
  a sidecar).
- `ngl` / `kv` — false: the generated config owns the placement and the KV
  type (the profile's own `kv` select is the only KV control this engine has).

Regression surface: `backend/tests/local/strata-adapters.test.ts` (kind
dispatch, the capability truth table above, per-family field rows),
`backend/tests/local/strata-runtime.test.ts` (args / build steps / config per
kind, unchanged), `backend/tests/local/strata-shapes.test.ts`.

### A layout component is not a model

The same discrimination settles a second question that used to be answered by
extension alone: a ready-made pack anchors on its DENSE half, and that file is
a `.gguf` — so llama.cpp's `serves()` claimed it and the console offered a
launch that loads half a model (the experts live in `pack/experts.bin`): no
error, no warning, a quiet quality failure. A PLE table (`ple-fp8.gguf`) and a
family's pinned projector are `.gguf` files with the same problem.

The fact that settles it is the DECLARING catalog's role, never a filesystem
sniff inside another engine (an engine knows its own layout, not a neighbour's
directory conventions — and a readiness probe on every row would put a stat
call on the listing path). `layoutComponentFor(filePath)` in `engines.ts` folds
every launchable engine's `catalog()` once, memoised by the catalog OBJECT,
into a basename → `{ engineId, family, role }` map: a file whose role is not
`pack` (the anchor by definition — a shape family's `.strata` pack, or the GGUF
shard a `.gguf` layout reads in place) is a part of a model, and a pinned
`mmproj` is one too. `engineSupportFor` asks it once and refuses every engine
that did not declare the file, before that engine's own `serves()` runs; the
declaring engine still answers for itself. The aggregate fold keeps ZERO engine
names, so a newly registered engine inherits the rule.

`META_SCAN_VERSION` is bumped (9 → 10): `runnable` is cached on the registry
row and is what the row's Run button and badges read, so a generation-9 row
would keep llama.cpp listed for a dense half.

Regression surface: `backend/tests/local/gguf.test.ts` (`engineSupportFor`: a
pack's dense half and a PLE table are refused for every non-declaring engine,
the anchor of a shape family stays runnable, an unremarkable GGUF is untouched,
and the rule follows the catalog in force).

The module cycle is unchanged: `strata` → `strata-shapes` → `engines` →
`strata`, so `engines.ts` still reads `STRATA_RUNTIME` through a GETTER.

## Amendment — 2026-12-07: registry order is Strata first, llama.cpp second

§5 makes the console name no engine, and windowing a model's choices by
`serves()` already keeps an engine out when it cannot load the file. The
remaining question is which of several serving engines is the DEFAULT, and the
registry is the only lever for that: an explicitly ranked list would be a second
ranking system beside it.

For a MoE checkpoint both engines usually serve (`runnable = [strata,
llamacpp]` now, see `backend/tests/local/gguf.test.ts`). Strata only reaches
that list when its front-end runtime and layout resolve on disk — the operator
deliberately set it up — and it owns placement for exactly those models, so it
is the default; llama.cpp is the permissive fallback and sits SECOND. This also
keeps a ready-made pack's dense anchor from defaulting to llama.cpp, which would
load half a model quietly (§A "A layout component is not a model").

Nothing else changes: `engineSupportFor` still folds every engine's own
`serves()`, the console still iterates the catalog order, and no branch says
`engine === 'strata'`. Consequences worth naming:

- `/local-run` defaults to the Strata build when Strata serves the model, and
  the picker lists it above llama.cpp.
- Inside one engine, CPU builds are listed LAST: they can run anything but
  slowly, and the install list is sorted by target id, so `cpu` would otherwise
  lead the picker. GPU builds keep the engine's own target order.
- Installed Models' `runnable` badges render in registry order.
- The `/plan` and `POST /runs` fallbacks (`launchableEngines()[0]`) resolve to
  Strata; the former still prefers the first engine that SERVES the model, so a
  dense file keeps falling through to llama.cpp.
- `META_SCAN_VERSION` is bumped (10 → 11): `runnable` is cached on the registry
  row, and a generation-10 row would keep the old llama.cpp-first order the
  badges read.

Regression surface: `backend/tests/local/gguf.test.ts` (`runnable` is
`['strata', 'llamacpp']` for a MoE both engines serve).

## Amendment — 2026-12-07: a projector is a ROLE file; a reading is REMEMBERED; Tune searches the drafter

Three questions the run page could not answer for a `.strata` pack, and the one
rule each answer follows.

**Vision.** A shape family ships its projector beside the pack as
`<name>-Vision.strata` (Hy4, Inkling, Ling, Q4-lite), but the layout adapter
asked only the entry's per-model `mmproj` pin and then the generic
`mmproj-*.gguf` scan, neither of which can match a `.strata` file: a silent
text-only launch. `shapeRolePaths` now returns the family's `vision` role as
its own field, and WHICH PROGRAM the component ships decides how it is handed
over. A geometry-named binary (`strata-hy4`, `-inkling`, `-ling32`, and
q4-lite on NVIDIA/AMD) reads the projector itself — `--vision <file>` in its
own argv — and ships no encoder. The one exception is q4-lite on macOS: that
component ships the general `strata` program plus `strata-vision`, because its
`.strata` tiers are converted for Metal, and there the reader is the generated
config's `vision` block, exactly as for a GGUF pack. The program's NAME is the
fact, not the pack's extension: a shape engine would never spawn an encoder it
does not carry.

The projector question is answered in ONE place (`resolveMmproj`) for all four
adapters, in a fixed order:

1. `mmproj: 'off'` — the console's switch, which outranks everything;
2. the operator's TYPED `profile.mmproj`, when it is on disk — the layouts that
   OFFER that row (GGUF / ready packs, where several projector files may be
   legitimate, so discovery needs an override). A field that renders but is
   always shadowed by a catalog pin would be a dead control;
3. the entry's per-model `mmproj` pin;
4. the family's `vision` ROLE file;
5. discovery of an `mmproj-*.gguf`, and ONLY where a GGUF layout can read one.

A `shape-pack` layout deliberately SKIPS step 2 as well as step 5. Its projector
is a catalog role artefact with a pinned path and digest — the same class as the
pack and the drafter sidecar — and the engine reads nothing else: a `.gguf`
projector is unreadable by it, and a different `.strata` would be a reader that
does not match these weights. So the run form offers the SWITCH and no path
(`fieldsFor` omits `mmproj`), and the adapter ignores a stored value — including
one left behind by a profile saved before this rule — except for `off`. Reading
a value the launch would ignore, or obey wrongly, is the worse of the two: the
form and the launch answer the same question in the same way, and the operator's
recourse is the toggle.

Step 5 is `discover: false` for `shape-pack`. A shape engine cannot read a
`.gguf` projector at all, and the scan scores by filename tokens — so with a
second model's projector on the machine it silently paired the WRONG tower
(a shape launch was measured picking up `mmproj-Swift-MoE-BF16.gguf`). Wrong
vision is a quality bug that looks like a model bug, so "no projector" is the
correct answer instead. A typed path that is not on disk falls through the
order, but the launch still cannot silently use another file: `paths()` names
the layout's `mmproj`, so `profile-path-missing` refuses it before the launch.
A MISSING projector is never a refusal — it costs the capability, not the
launch. Q4-lite declared no `vision` role until 2026-12-07, when the projector
file its releases had shipped all along was finally listed in the catalog.

**Speed.** `estimateStrataRun` can only price a layout it can measure, and a
`.strata` pack has no header to read, so the card showed `—`. The honest answer
already existed — the Speed button measures the engine — it just was not
remembered: `InstalledModel.benchmarks[engineId]` (`ModelBenchmark`:
`tokPerSec`, `tokens`, `ms`, `ctx`, `headroom`, `at`) records the last reading
per engine, `benchmarkFor` reads it, and `recordModelBenchmark` writes it from
both paths that measure (the Speed route and a finished Tune). It is a HOST
fact, not a catalog fact: display-only, never read by routing or the planner,
and a header re-scan (`metaFor`) leaves it alone. `/plan` carries it as
`benchmark`, and the run page shows it under its own heading with the ctx it was
taken at — a reading from a different context is not a prediction for this one.

**Tuning.** `TuneAxes` opts into extra single-variable searches. `drafting`
adds ONE candidate at the baseline ctx/mode with the drafter switched off, so
the comparison prices what the drafter is actually buying; it is offered only
when the engine's own `fieldsFor` declares a `drafting` field with an `off`
option (a family whose drafter is mandatory has nothing to measure). *(The
search is generalised 2026-12-07 to any run-page-owned select offering `off` —
see "a reading is REPEATED…" below.)*
`parallel` is deliberately NOT an axis: its benefit is concurrency, and the
single-request benchmark would report roughly the same number either way — a
"search" that cannot see its own axis is worse than none. A candidate's axis
patch is TRANSIENT: `startLocalRun` takes `profileOverride` (never persisted on
the run record, so adoption and crash-respawn fall back to the stored profile)
and the registry is written only for the WINNER. Its reading lands in
`benchmarks` like a Speed measurement. The candidate cap moves 4 → 6 to leave
room for the axis.

An axis candidate must be one the launch will HONOUR. `spawnPlan` reads the profile
through the engine's own `normalize`, so a profile spec whose form offers `off`
but whose normalizer drops the key would measure the SAME configuration twice
and label the second one "drafting off" — a wrong answer the operator cannot
see through. `candidatesFor` therefore runs the patch through that same
normalizer and offers the candidate only when the value survives; a registered
engine that drifts that way gets a transcript line instead of a silent no-op.
"Already off" is read through the normalizer too — a stored legacy
`mtp: 'off'` folds into `drafting: 'off'`, and the raw blob would buy a second
full model load measuring the same thing.

Saving the winner is ALL-OR-NOTHING, and the claim must match the write:
`persisted` is true only when the normalizer keeps BOTH ctx and the resource
mode; otherwise nothing is written (a profile carrying one but not the other
claims a shape the tune never validated), `launchDefaults` still remembers the
pair, and the transcript names what could not be saved. The axis needs no such
check — the offer guard above already proved the normalizer keeps it.
*(Superseded 2026-12-07: the save keeps whatever the normalizer keeps — see "a
reading is REPEATED…" below.)*

The landing launch passes the winner's profile as `profileOverride`, so the run
left serving IS the candidate that measured fastest, not whatever the saved
profile happens to say. This binds exactly when the save was skipped but the
axis is storable (ctx/mode dropped, drafter choice kept): without the override
the live run would silently drop the switch the tune just proved faster while
the report claims it.

**Catalog gate facts.** The gate knew about installed shape components because a
core route imported `installedShapeComponents()` from `strata-shapes.ts`. The
fact belongs to the engine: `EngineRuntime.assets()` declares each part (`id`,
`kind`, `name`, `component`, `installed`), so `catalogModelGate` takes that table
(`assets`, typed `CatalogPartFacts` — a `Pick` of `EngineAsset`) and reads two
rows: the one whose `component` the layout names, and the one whose `kind` is
`front-end`. The ROUTE passes `assets: engine.runtime?.assets?.() ?? []`
unchanged. That also retires the last vendor word in core: the old
`ownBinary = layout.kind === 'shape-pack'` asked a mechanism NAME, while the
trigger is the component the layout declares (`component?: string`,
`launchedBy(layout)`) — a fifth mechanism participates by naming one, and no
branch here knows what a shape is.

Regression surface: `backend/tests/local/strata-runtime.test.ts` (the shape
projector role, `off` winning, a stored typed path being IGNORED for a shape
family, discovery NOT pairing a foreign projector, a missing role not refusing
the launch), `backend/tests/local/strata-adapters.test.ts` (every field the run
form offers survives `normalize`; a shape family offers the vision switch and no
projector path), `backend/tests/local/tune.test.ts` (the
drafter axis launching with the switch off, the axis doing nothing without an
`off` option, an engine whose normalizer drops the switch getting no axis
candidate and a transcript line, the winner's reading remembered on the row, a
winning axis surviving a profile that cannot keep ctx so the landing launch
still runs it), `backend/tests/local/engines.test.ts` (the gate asking the
engine's own asset table for an installed component and for the front-end).

## Amendment — 2026-12-07: capability badges are the ENGINE's declaration

§A made the RUN FORM per-model (`acceptsFor`), which answers "may the operator
turn this on" for the model in front of them. It does not answer the question
the Installed Models LIST asks — "what does this file do" — without opening a
run page per row. The list has no engine context of its own, so the answer
must come from the same verdict block it already caches: `EngineServeVerdict`
grows ONE optional member,

```ts
capabilities?: string[];   // open vocabulary; `vision` today
```

declared by the engine that claims the file, on the return site where it says
`serves: true`. It is a claim about THIS model, not about the engine in
general: Strata sets `['vision']` exactly when the layout `resolveMmproj`
already resolved carries a projector (`layout.mmproj` non-empty) — so the
`off` sentinel, a missing role file and a `discover: false` shape layout all
drop the tag with no second probe and no second source of truth. The console
folds the union across the engines whose verdict serves the row and names them
in the chip's tooltip; it holds a COPY table for tags it knows (`vision`) and
SKIPS a tag it does not, so a newer engine may declare more without an engine
edit or an engine-id branch. llama.cpp declares none: it never passes
`--mmproj`, and "the build could run an encoder" is not a fact about this
headline file.

Consequences worth naming:

- `LocalEngineVerdict` mirrors `capabilities` by the backend contract name; no
  derived flag is stored on `InstalledModelMeta` — the verdict block is the
  one place the fact lives.
- A model whose projector is missing shows NO vision chip. That is deliberate:
  the chip answers "image inputs are accepted by the launch this gateway will
  build", and a silent text-only fallback must not look capable.
- `META_SCAN_VERSION` is bumped (12 → 13): `engines` is cached on the registry
  row, and a generation-12 verdict predates the field the chips read.

Regression surface: `backend/tests/local/strata-runtime.test.ts` (a serving
verdict declares `vision`; the `off` sentinel removes it).

### The encoder is a BUILD companion, and it is now visible

A chip can only be honest if the thing it promises can actually launch. The
general `strata` program's vision sidecar needs `strata-vision` beside the server
binary: the front-end spawns it as a child when the generated config has a
`vision` block, and `buildStrataConfig` writes that block only when the file is
on disk. So a deleted — or never-extracted — encoder costs the feature with no
error and no refused launch: exactly the silent class this ADR keeps closing. A
geometry-named shape engine is not this case: it reads the projector itself
(`--vision <file>`), and its build ships no encoder to go missing.

`EngineDef.companionBinaries` declares it (`['strata-vision']` for Strata, absent
for llama.cpp, which has no encoder sidecar), and `missingCompanionBinaries` stats
beside the server binary at READ time — the same directory the adapters resolve
auxiliaries from — so the console's answer follows the disk rather than a stale
install record. Three consequences worth naming:

- General builds report it on their own build row (`installedEnginesFor` adds a
  derived `missing`, never written back); shape builds report it on their shape
  asset row, gated to components whose catalog family declares a `vision` role
  AND whose installed program is the general `strata` one. That is the only
  build that spawns an encoder; a geometry-named engine has none to miss, so
  flagging it would be an amber row the operator can never clear.
- The fix is the row's own reinstall: a reinstall wipes and re-extracts the
  archive, companions included. No new install path exists for one file.
- The capability CHIP still ignores it. The chip is a fact about the model's
  projector; the encoder is a fact about the installation, shared by every model
  that launch serves.

Regression surface: `backend/tests/local/engines.test.ts` (a declared companion
missing/present, an engine that declares none, a record with no binary),
`backend/tests/local/strata-shapes.test.ts` (a GGUF-pack vision family's shape
row reports the encoder; a `.strata` family and a component with no vision role
stay quiet).

### The use-case tag is DECLARED, the vision tag is DERIVED (2026-12-07)

The "Recommended" tab wore chat / code / vision / reasoning tags while the
engine's own catalog wore none, because the first tab's tags were hand-written
next to its curated list and the second had no place to put them. So the family
grows ONE declared field — `tags?: EngineCatalogTag[]`, `EngineCatalogTag =
'chat' | 'code' | 'reasoning'` — hand-curated copy beside `about`: "what this
family is FOR" is a judgement about a model line, not a fact any byte can state.

`vision` is deliberately NOT a member. It IS derivable — a pinned `mmproj` or a
`role: 'vision'` file — and deriving it is what keeps the badge from outrunning
the download set: the console reads the family's sizes, shows the tag when some
size carries a projector, and puts an eye badge on each size that actually does
(so the family-level claim stays inspectable per row). Both tabs now read the
same `CAT_KEY` / `CAT_TAG` tables, and the catalog tab carries the same pills,
filtered over the derived list (`filterCatalogFamilies`) on its own state axis.

Deriving the tag immediately exposed two rows whose COPY promised pictures while
their FILES carried no projector — the same silent class as the encoder above:

- `qwen4-35b-a3b` — the vendor repository ships `Qwen4-35B-A3B-Vision.strata`
  (893 MB; the vendor's SHA-256), but no row listed it and the family declared no
  `vision` role, so every .strata build launched text-only while the family's
  `about` said "reads pictures". Added to Compact / Balanced / Ultra and
  `vision` to the family roles (the test below requires the role once a file
  claims it).
- `ling-3.2-air` — the family declared the `vision` role but the row listed no
  file, so the run form's projector input resolved nothing: a control that
  matched the copy and changed nothing. Added `Ling-3.2-Air-Vision.strata`
  (869 MB). The same repository's MTP sidecar stays OUT of the download set:
  this engine is told about it through a config KEY (`ling32_mtp`), not the
  family's argv, and the table fetches a sidecar only where the family declares
  the argv spelling and depth — so the license line promising it "in the default
  download set" was copy for a file nothing downloaded, and is gone.

The generator stays the arbiter: `gen-strata-index.ts --check` re-reads every
pinned file at its revision (the four entries above were verified this way), so
a hand-typed size or digest cannot survive the next run.

Regression surface: `backend/tests/local/strata-index.test.ts` (a family whose
copy promises pictures must ship a projector in some size's files).

## Amendment — 2026-12-07: the code picks the words, the part picks the jump

The coded-refusal amendment above left two halves of one fact in core: a CLOSED
`EngineRefusalCode` union (`front-end-required` | `shape-engine-required`) and a
`param` string the console turned into a jump target (`shape:${param}`,
`'front-end'`). Both were Strata spelling written into a contract every engine
shares, so a fourth engine could be refused by the gateway and still render an
English sentence with no link — the console knew only the two codes that existed
when it shipped. The fields now split along the line they always had:

```ts
type EngineRefusalCode = string;              // open: an engine may mint one
interface EngineRefusalPart { asset: string; name: string }
```

- The CODE selects COPY. The console translates the two codes it has words for
  and renders a generic part sentence (`localModels.engineVerdictPart` /
  `catalogGatePart`) for any other — so a new code needs no console edit.
- The PART selects the JUMP. `asset` is an `EngineAsset.id` from the refusing
  engine's own `assets()` table, which is also what the engines page lists and
  what the install route parses, so the link always lands on a row that exists.
  `name` is the literal identifier (`strata-q4-lite`, `serve/server.py`), never a
  translated string. `EngineServeVerdict.param` is gone: it existed only to carry
  the shape component, and `part.name` carries it now.

The same table feeds the catalog gate, so the two surfaces cannot disagree about
a part's id: `catalogModelGate` takes `assets` (`CatalogPartFacts`) and answers
`part: { asset: row.id, name }` from the row it found. The shape trigger is the
layout's `component` (via `launchedBy`), not `kind === 'shape-pack'`. A refusal
whose part has no row on any page (a component the engine's table does not
offer) carries NO part — the console shows prose rather than a link that 404s.

One spelling per id, minted once: `STRATA_FRONT_ASSET_ID` (`'front-end'`) and
`shapeAssetId()` / `shapeComponentOf()` live in `strata-shapes.ts` beside the
entry they name, and the asset row, both install/remove branches and the refusal
all read them. The console's jump is `part.asset` verbatim — it builds nothing.

`LocalRunPage` flattens a verdict by SPREAD rather than field by field, so the
next verdict member reaches the blocked-engine row without a second edit there.

A cached verdict from before this change carries `param` and no `part`, so it
renders prose with no jump; `META_SCAN_VERSION` 13 (bumped for the capability
chips in the amendment above) re-derives it in the same pass.

Regression surface: `frontend/src/lib/local-engine-verdict.test.ts` (a code the
build has never seen still renders the part sentence AND the install jump — the
machine proof that a new engine needs no console edit; no part → raw prose and
no jump), `backend/tests/local/engine-registry.test.ts` (a runtime-registered
engine's own asset ids — `stub-runtime`, `stub-npu` — reach both gate branches),
`backend/tests/local/engines.test.ts` (the component trigger without a `kind`,
the front-end row, a component no page installs naming no part).

## Amendment — 2026-12-07: "leave room" is measured against what is FREE, and the arena's fit is declared

The resource switch's RAM figure was a fact about the MACHINE (a fifth of the
total, clamped 5-8 GiB) written into a launch that runs on a machine with other
programs on it. Measured on a 64 GiB box with a browser holding half of it: the
engine reported `the expert arena needs 41.02 GiB of RAM, with the 8.00 GiB
--ram-keep-gib asks to leave free and 28.41 GiB is available (12.61 GiB short)`
and fell back to `experts via mmap` — 0 of 1694 lendable slots, one 64-token
prompt prefilling for 71 s, decode at 0.4-1.1 tok/s, while the same pack on the
same RAM ran the whole arena resident from the vendor's own launcher (which
passes no `STRATA_RAM_KEEP_GIB`). "Leave room" was asking for 8 GiB the arena
needed back.

The budget is now what a launch can actually spend:

```ts
interface ResourceInput {
  ramBytes: number;
  ramAvailableBytes?: number;   // os.freemem(); absent = the whole machine
  ramNeedBytes?: number;        // an engine's declared resident set
}
ramBudgetBytes(ramBytes, ramAvailableBytes)   // min(total, available)
ramKeepForNeed(defaultKeep, budgetBytes, needBytes)
ramNeedFits(budgetBytes, needBytes)           // need + 2 GiB margin
```

- The budget is `min(total, available)`. A machine whose RAM is half held by
  something else needs no extra figure kept free, and one with 36 GiB free
  cannot both hold a 33 GiB arena and keep 8 GiB back.
- The keep SHRINKS to what the budget spares after the resident set, and
  disappears below `RAM_KEEP_MIN_GIB` (2) — the floor is the OS's, never a
  figure that starves the engine's own arena into disk streaming. The switch
  still means "leave room for my work"; what it can no longer do is write a
  number that guarantees the arena misses.
- An engine DECLARES its resident set; the gateway does not guess. Strata reads
  the packer's own header (`native_experts.txt` first line, `total <bytes>`) —
  the engine's arena figure, not "the GGUF minus the dense half", which also
  counts the n-gram table, the dense half and the embedding. The fallback (an
  older or half-written pack) errs toward warning.

The fit is part of the DECLARATION, not a console heuristic
(`EngineDeclaration.ramResident = { bytes, availableBytes, fits }`): the plan
panel prints a `RAM <need> GiB` chip that reads off when the set does not land,
and the estimate card replaces its note with the disk-streaming sentence
(`localModels.runEstSpeedDiskNote`, need vs. available). An estimate computed at
the RAM rate for a launch that will stream every expert off the drive is worse
than no estimate: the same `isFit` decides `estTokPerSec` (1.5 GB/s, the
vendor's own `prefill plan` assumption) and the warning, so the number and the
words cannot disagree.

The same two host readings reach both paths — `spawnPlan` (the launch) and
`EngineProfileWhere.ramBytes` / `ramAvailableBytes` (the declaration) — so the
preview and the launch budget identically (ADR-0043's preview ≠ launch rule).
A caller that injects them (tests, a plan route) gets a verdict about the machine
it named, not about the CI box.

A resident set that does not fit is not an error: the run still starts, experts
stream off the drive and the console says so BEFORE the first prompt instead of
after a 400 s silence. Choosing "full performance", freeing RAM or moving the
weights to an SSD remain operator fixes; this amendment only stops the gateway
from writing the figure that caused the miss.

Regression surface: `backend/tests/local/resources.test.ts` (the measured
failure: 64 GiB total, 36 GiB free, a 35.45 GB arena → NO `STRATA_RAM_KEEP_GIB`;
40 GiB free → a 4 GiB keep; no reading → the vendor's figure unchanged),
`backend/tests/local/strata-runtime.test.ts` (a pack header's arena makes the
verdict `fits: false` on a 24 GiB budget and `true` on 100 GiB, with the drive
rate on the wrong side of the RAM rate).

## Amendment — 2026-12-07: the estimate's note reads the draft switch

The speed estimate itself is a bandwidth model (`bytes touched per token ÷
bandwidth`, or the engine's declared load model) and stays that way: a drafter's
gain is an acceptance rate, a fact about the target, the drafter and the prompt,
and no file size predicts it — only Measure answers it. So picking a drafter,
auto or off correctly leaves the NUMBER alone.

The note under it did not read the switch, and promised "draft speed needs
Measure" over three launches that cannot draft at all: an explicit `off`, an
engine with no draft control (`accepts.spec: false`), and llama.cpp's AUTO with
nothing paired (`pickLlamaAutoDraft` returns null — auto never picks n-gram).
In those states there is nothing to measure and the sentence sends the operator
looking for a gain that is not on the table. The note now branches on the same
resolution the select shows: `runEstSpeedNote` only when a drafter can run,
`runEstSpeedNoDraft` otherwise. Neither text promises a number it does not have,
and the estimate stays untouched — this is copy that follows the launch, not a
second estimate.

## Amendment — 2026-12-07: a draft type is always selectable, and the file is the operator's

The 2026-12-06 amendment filtered the draft select to `draftMatch.choices` and
said a hand-typed path "survives". It survives only if it already exists — a
fresh setup could not reach the file row at all. With a scan present and no
matching installed GGUF, the select held Auto, `ngram-simple` and `off`; the
`draft-eagle3` / `draft-dflash*` rows were hidden, so `specNeedsModel` was
never true and the input + Browse button never rendered. A scan ("Detect") could
therefore SHRINK a list that had been complete before it (an old record with no
`draftMatch` shows every type). That is the opposite of the escape hatch the
amendment promised.

The filter now applies only to types that need NO file. A `needsModel` type is
always offered, because its GGUF is operator-supplied whether or not the name
heuristic paired one: picking EAGLE-3 and pointing it at a draft kept in a
shared folder is a first-class setup. `draftMatch` still decides Auto and the
"(Using …)" badge, never what the operator may choose. Selecting a type clears
a `draftModel` that came from the PREVIOUS type unless another selected type
still needs it, so the launch never pairs `--spec-type draft-dflash` with an
EAGLE-3 file.

The form reads as two steps, in that order: the type select with its hint, then
a labelled weights row under it. The row exists only while some selected type
reads weights — MTP (heads inside the main GGUF), the n-gram variants and `off`
get no file control at all, and one file serves every selected weight-reading
type because llama.cpp takes a single `-md`. The weights hint
(`runDraftModelHint`) is rendered there, next to the file it describes, rather
than being declared on a `runPageOwned` field the drawer filters out.

The profile also carries the rest of llama.cpp's draft surface:
`extraSpecTypes` (a second selection, emitted as one comma-separated
`--spec-type`; the flag takes a list) and the draft model's own knobs
(`--spec-draft-ngl`, `--spec-draft-threads`, `--spec-draft-n-max`,
`--spec-draft-n-min`, `--spec-draft-p-min`). They are ordinary profile fields,
so the drawer renders them from the declaration; the run page still owns the
primary select and the file, and the engine test's "exactly one run-page-owned
SELECT" rule is unchanged. Tuning rides only when a non-ngram type is selected —
n-gram variants read their own `--spec-ngram-*` flags. `off` still wins over
every type and over tuning.

Regression surface: `backend/tests/local/runner.test.ts` (a needsModel type with
no file is still refused; comma selections, extras and every tuning flag reach
argv in one ordered list; n-gram alone gets no draft-model knobs; `off` drops
extras), `frontend/src/lib/local-draft.test.ts` (a needsModel row is offered even
when the scan matched nothing; an unmatched no-file row stays hidden before the
current pick is added).

## Amendment — 2026-12-07: the popular drafters are the build's own tokens, ordered by use

The five approaches operators actually deploy map onto llama.cpp's own
`common_speculative_type_from_name_map`, and the console now lists them in that
order of use rather than in the order the source map happens to spell them:

| What people run | Token | Weights |
|---|---|---|
| MTP (DeepSeek-V3/R1, Qwen3-Next, Gemma-4) | `draft-mtp` | heads inside the target, or a separately exported head GGUF |
| EAGLE-3 | `draft-eagle3` | a one-layer draft GGUF trained for the target |
| n-gram / prompt lookup | `ngram-simple` (plus `ngram-map-*`, `ngram-mod`, `ngram-cache`) | none |
| A plain small draft model | `draft-simple` | any vocab-compatible GGUF |
| DFlash family | `draft-dflash` / `-dflash2` / `-dspark` / `-lilicorr` | a block-diffusion draft GGUF |

Two of the five have no token in this engine, and the console does not pretend
otherwise: **EAGLE-2** checkpoints are not the `LlamaForCausalLMEagle3` shape the
converter writes, and **Medusa** heads are not a GGUF llama.cpp loads. Offering
either would produce an `--spec-type` the binary rejects (exit 2 at launch), so
the fix is a conversion (EAGLE-2 → EAGLE-3) or a different engine, never a row in
this select.

MTP needs no file when the model carries the heads: llama.cpp builds its draft
context against the target itself. That gate is `matchDrafts`' `meta.hasNextn`
(the same `nextn_predict_layers` fact the loader reads), not a hand-typed rule.
A supplied draft GGUF still rides with `-md`, which is how a separately exported
head file is used.

llama.cpp builds ONE draft context per launch, so the argv builder refuses two
draft-model types (`draft-simple`, `draft-eagle3`, `draft-mtp`, and any DFlash
member) instead of letting the engine throw at init. n-gram types are draftless
and keep their own `--spec-ngram-*` knobs, so they may ride beside exactly one
of them. That combination is not a union of drafts: `common_speculative::draft`
runs its implementations in a fixed order (n-gram first, then the draft-model
types) and the first one that fills a sequence's draft clears `drafting` for
that step, so n-gram gets first chance and the draft model covers the steps
n-gram could not match — a fallback, not a second opinion. Their draft length
also comes from different flags (`--spec-ngram-*-size-m` / `-mod-n-max`, not
`--spec-draft-n-max`), which is why the draft-model tuning rides only with a
draft-model type. Auto's priority stays quality-first — a trained drafter, then
the MTP heads that cost no extra file — never n-gram, and never a plain draft
model: a filename scan cannot tell `Qwen3-8B-Q8_0.gguf` (another quant of the
same target) from a genuine drafter, so `draft-simple` is a hand-picked choice
and not an auto one. It stays in the list, because selecting it is legitimate;
only the inference is withheld.

Regression surface: `backend/tests/local/runner.test.ts` (MTP with a head file
emits `-md`; an EAGLE-3 + DFlash pair is refused by name; the tuning flags ride
only with a draft-model type), `backend/tests/local/draft-match.test.ts` (MTP is
offered from `hasNextn`, never by name).

## Amendment — 2026-12-07: a drafter beside its target is a CANDIDATE, not an import

The 2026-11-27 amendment said a named drafter is offered "only when another
installed GGUF shares the target's name". That scope was too narrow in the one
case operators actually hit: a downloaded drafter lands next to the weights it
was trained for, and nobody imports it. Auto then reported nothing to pair, and
because a `needsModel` type is only offered once a file exists, the exact
arrangement the vendor shipped looked like an unsupported engine.

The candidate set is now registry ∪ drafter-looking GGUFs in the TARGET's own
folder. The sibling scan reads that one directory (never a recursive walk of
the models root, never a download), keeps
`.gguf` files other than the model itself and other than registered paths, and
requires `DRAFT_HINT` (`eagle|dflash|dspark|lilicorr|mtp|draft|speculator|head`)
in the filename. This widens what is CONSIDERED, not what is CHOSEN: every
sibling still goes through the same `matchDrafts` token/size scoring, so a
`Qwen3-8B-eagle3` never pairs with a 32B target and a drafter for another family
is still refused. A sibling is read for its header lazily — only once it reaches
the scoring loop — because a card row may hold dozens of files.

A sibling stays a SUGGESTION, not a library row: import registers only the file
it was given, and a file that is not in the registry must still be chosen (or
auto-paired) by a path the launch stores on the profile. Registered files are
excluded from the sibling list so one file never appears twice, and the cap
keeps a pathological folder from turning a card render into a directory scan.
Detect / Rescan uses the same set, so the button and the import path cannot
disagree about what exists.

Regression surface: `backend/tests/local/draft-match.test.ts` (a sibling is
found, a registered file is not re-offered, a non-drafter and a subfolder are
ignored), `backend/tests/local/library-import.test.ts` (importing only the
target still pairs the sibling, and the sibling does not become a row).

## Amendment — 2026-12-07: a drafter is a SECOND MODEL — measured, preflighted, refused by name

Every rule so far decided WHICH draft to attach. None of them priced it, and
the launch paid for that: the GPU split was computed from the target's bytes
alone, so a plan that promised "every layer fits" could OOM the moment
llama.cpp loaded the drafter beside it. A drafter is not a flag; it is a second
model with its own weights and its own draft context on the same device.

**The plan charges it.** `EngineProfileSpec.attachment()` is the declaration: an
extra weights file this launch loads, resolved by the engine EXACTLY as its
spawn plan resolves it (auto included), with its size, header and offload
setting. `planPlacement` takes that as `draft` and subtracts the draft's
weights and KV from the VRAM budget BEFORE it places the target's layers, so
the split the console previews is the split the launch gets — the same
preview-≠-launch rule ADR-0043 already applies to ctx and `-ngl`. Its bytes are
reported separately (`draftBytes`, `draftVramBytes`) because a cost the
operator cannot see is a cost they will blame on the model. An unset
`draftNgl` reads as "the whole draft on the GPU" (llama.cpp's own default);
`draftNgl: 0` keeps it in RAM, and a partial value is charged proportionally.
The same attachment feeds Tune's baseline context, or a measurement would be
taken at a ctx no plain launch uses.

**The preflight sees what the launch will load.** `auto` is not a stored path,
so `paths(profile, modelPath)` now also receives the pairing and resolves the
pick the same way. Before this, a model with no stored profile skipped the
existence preflight entirely — the one case where auto loads a file — and a
deleted sibling surfaced as llama.cpp's own load error.

**A wrong drafter is refused before the spawn.** llama.cpp requires the draft
to share the target's tokenizer and says so only in an init error that names
neither file. `GgufMeta.vocab` now carries the token count from
`tokenizer.ggml.tokens`, read only on request (`{ vocab: true }`) because the
walk is megabytes of strings and the import-time scan must stay cheap; both
headers are then compared and a mismatch is refused with BOTH counts in the
message. Unknown is never a mismatch: a draft whose header lacks a tokenizer is
left to the engine, exactly as an unreadable probe answers `unknown` elsewhere
(ADR-0042). Header reads are memoised by (path, size, mtime) behind
`readGgufMetaCached` — the plan panel re-asks on every control change, and a
replaced file must be re-read rather than answered from a stale entry.

Regression surface: `backend/tests/local/plan.test.ts` (a GPU drafter lowers
the target's `gpuLayers`; an `ngl: 0` drafter moves to RAM; a drafter larger
than the budget spills every target layer; a partial offload is charged
proportionally), `backend/tests/local/llamacpp-draft-preflight.test.ts` (auto
resolves for the preflight; fileless types name no path; a vocab mismatch and
a vanished file are reported; unknown vocab is not a mismatch),
`backend/tests/local/runner.test.ts` (a matching pair rides `--spec-type` +
`-md`; a mismatched pair is refused without a spawn).

## Amendment — 2026-12-07: a drafter is found where operators KEEP them, re-read when it MATTERS, and every knob is a real flag

Three holes were left by the two amendments above, and all three shared one
shape: the gateway knew a fact at one moment and kept using it long after that
moment had passed.

**The scan knows a second place.** A drafter usually belongs to one target, so
it lands beside it — but operators also keep every drafter in one folder, and a
target can live in a directory it shares with nothing. `draftCandidateFiles()`
therefore reads the target's own directory AND `<modelsRoot>/drafts`, one level
deep, deduped by absolute path and capped at 64 candidates. Still never a
recursive walk of the models tree (that stats every shard of every install to
find one head file) and still never a download. Naming no extra directories is
exactly the old sibling-only set. The candidate is a name suggestion until
`matchDrafts` agrees on tokens and size, exactly as before.

**The pairing is re-read on the request path.** A drafter normally arrives
AFTER its target, and the pairing used to refresh only on import / download /
Detect: until someone pressed Rescan, an Auto launch silently drafted nothing —
the same silent degradation the vocabulary gate exists to prevent, just in the
other direction. `refreshDraftMatchFor(modelId)` repeats the scan for ONE row
and is called by the plan route and by every launch/preview
(`resolveLocalLaunch`). It is cheap by construction: registered rows answer from
their own cached meta, unregistered candidates go through the bounded header
memo, and the registry is written ONLY when the pairing actually changed — a
plan refresh is a GET the console issues on every control change, so an
unconditional write would be a write per keystroke. The stored `at` stamp
surviving an unchanged refresh is the observable proof of that.

The consequence is a deliberate asymmetry. An AUTO pairing that vanished now
drops out and the launch proceeds without a drafter: Auto means "use what is
there", and a deleted bonus must not turn a launch into a failure. A path the
operator STORED still fails `profile-path-missing` and names the file — silence
there would claim a drafter the launch is not loading.

**Every knob in the drawer reaches the argv.** `--spec-draft-n-ubatch`,
`--spec-draft-type-k/-v q8_0` and the n-gram geometry are now profile fields,
spelled as llama.cpp's own `common/arg.cpp` spells them rather than as the
gateway would have guessed. The n-gram values are written per SELECTED family
(`--spec-ngram-simple-size-n`, `--spec-ngram-map-k-size-m`,
`--spec-ngram-map-k4v-min-hits`, …) because each family owns its own flags;
`ngram-cache` reads none and is therefore absent from the table, and
`ngram-mod` names the same two lengths `n-match` / `n-max` and has no hit
counter. The draft-model flags are emitted only when a draft-model type is
selected — an n-gram-only launch must not ship a `--spec-draft-*` flag it
ignores. A value outside its documented range is DROPPED, never clamped: the
field disappears from the launch rather than silently becoming a number nobody
typed.

**A quantized draft cache is priced as one.** `EngineAttachment.kvElemBytes` is
the element size the engine's launch asks for, and `DraftFootprint.kvElemBytes`
is what the planner charges. Without it, `--spec-draft-type-k/v q8_0` would
have halved the drafter's real KV cache while the plan still billed f16 — an
over-estimate that hides VRAM the operator could have used.

Regression surface: `backend/tests/local/draft-match.test.ts` (a file in the
shared drafts folder pairs; the folder is read one level deep; a registered
file is not re-offered), `backend/tests/local/draft-refresh.test.ts` (a drafter
that arrives after the import is paired by the next refresh; an unchanged
pairing is not rewritten; a provably unusable stored choice is pruned; the
drafts folder is one level deep), `backend/tests/local/runner.test.ts` (n-gram
geometry per family; `ngram-cache` reads none; draft-context flags need a
draft-model type; out-of-range values are dropped; a vanished AUTO pairing
drops out while a vanished STORED path still fails the preflight),
`backend/tests/local/plan.test.ts` (a quantized draft cache is charged at its
own element size).

## Amendment — 2026-12-07: the FORM narrows to the type the launch will run

Every knob this engine declares is read by exactly one family of draft types,
and the drawer used to paint all of them at once. Ten number fields with no
statement of which one is live is not a form: an n-gram-only launch offered a
draft context it never builds, and a trained-drafter launch offered n-gram
geometry that never reaches the argv. `--spec-draft-*` and `--spec-ngram-*`
are two disjoint sets, so the fix is a row set, not a hint.

`EngineProfileWhere` now carries `profile` — the stored record the form is
for — and `LLAMA_PROFILE.fieldsFor` answers from it, resolved through the same
`resolveLlamaDraft` the spawn plan uses (so `auto` answers for the type it will
actually pick):

- `off` → the picker rows only, which the drawer filters out: no draft block
  at all.
- a `draft-*` type → draft-context knobs (`draftNgl`, `draftThreads`,
  `draftNMax`, `draftNMin`, `draftPMin`, `draftNubatch`, `draftCacheQ8`).
- an n-gram family → `ngramSizeN` / `ngramSizeM` / `ngramMinHits`, and only
  the ones that family reads: `ngram-cache` reads none, so it adds no row, and
  the table that decides is `NGRAM_KNOBS` — the same one `llamaNgramArgs`
  writes flags from. A form that could disagree with the argv is the drift this
  removes.
- both → both groups. `extraSpecTypes` (how two families are combined) appears
  whenever one type resolves at all.

The run page narrows the same way as the declared placement already did, so
the narrowing is not console logic: `/plan` now returns `fields` for a
gateway-placed engine too, and the page renders whatever the plan sent. No
field key is matched in the console; the drawer's group is titled "drafter
tuning" because the type itself belongs to the run page.

The run page's block also collapses to one line. Collapsing must not hide a
launch blocker, so the header keeps the resolved pick visible and says, in the
danger colour, when that pick needs a GGUF that is not chosen yet.

Regression surface: `backend/tests/local/llamacpp-draft-preflight.test.ts`
(the group is titled as tuning and owns the picker rows; `off` offers nothing;
a draft-model type offers no n-gram row; an n-gram family offers no draft
context and `ngram-cache` offers no geometry; a combined pick offers both;
auto answers for what the pairing resolves and nothing when nothing pairs).

## Amendment — 2026-12-07: a reading is REPEATED, a tie is a POLICY, and the save keeps what the engine keeps

This supersedes the single-request measurement and the all-or-nothing save
described in "the resource switch writes numbers; speed is measured".

**One request cannot rank two configurations.** Load, thermal state and one-off
allocations move a single sample by several percent, so `benchmarkLocalRun`
takes an options bag and Tune always passes `{ warmup: true, reps: TUNE_REPS }`:
one untimed request first (CUDA kernel setup, KV allocation, page faults — the
same reason `llama-bench` warms up), then three timed requests whose MEAN is the
reading and whose sample standard deviation (`stddev`, Welford, n − 1) travels
with it. `samples` lists each rate so the console can show what happened rather
than a summary. The Speed button keeps the default of one request: a human
waiting for an answer is not comparing two.

**Comparison is by mean, the winner by policy.** Candidates whose means sit
inside the noise band — `max(fastest.stddev, fastest.tokPerSec × 3 %)` — are
treated as TIED, because a 1–3 % gap between two means is routine desktop noise
and 3 % is the tolerance the industry guidance already calls noise. The tie is
broken by what the operator gains, in this order: more context, then the shape
that changes least (no searched patch, the current resource mode), then the raw
rate. A 2 % "win" that costs half the context is not a win on this machine, and
disabling a drafter must never be bought with noise. `TuneJob.best` is the
kept shape; `TuneJob.fastest` is the raw reading, and the transcript says when
they differ.

**Saving is "keep what the engine keeps".** The old rule skipped the write
whenever ctx / the resource mode were dropped by the normalizer, which silently
threw the winner's drafted choice away on llama.cpp: the landing launch ran it,
the next Start did not. Now the merged profile is written whenever the
normalizer keeps ANY of it, so a storable axis survives a profile that keeps no
ctx; `persisted` still means exactly "the winning CTX and RESOURCE MODE reached
the profile", and the transcript names the part that could not be saved. An
empty result writes nothing (a measured-only engine does not get an empty
profile record).

**The axis is found by declaration, not by key.** `draftSwitch` asks the
engine's own `fieldsFor` for a run-page-owned SELECT that offers `off` — Strata
calls it `drafting`, llama.cpp calls it `specType` — so the axis works for every
engine that declares one, and the normalizer guard above stays the only veto.
Passing the stored profile INTO `fieldsFor` is what makes "already off" a fact
about the configuration the launch will run (a legacy spelling folds through
the normalizer).

**The form receives the whole result.** The winning ctx fills the picker (with a
chip of its own when the value is not a ladder rung — a filled form must never
show no pick), the resource mode fills the switch, the stored draft choice
re-appears in the picker because the save wrote it, and the run page lists every
measured candidate with its spread so the number is visible as a measurement
rather than an assertion. The winner is left running.

**The search space is the form's own table.** The smaller-context candidates
come from `CTX_LADDER` — the same array `/plan` serves as `ctxLadder`, which the
picker renders — so a ladder edit moves the search and the chips together and
the job cannot propose a context the form cannot show. The console also
withholds the drafter axis when the launch cannot draft at all (`drafterPossible`
is false: auto with nothing paired), because that candidate would reload the
model to measure the configuration the baseline already ran; the API keeps the
axis open, and the tie policy still refuses to save a patch-less duplicate as a
"win".

**The reading keeps its spread after the job is gone.** `ModelBenchmark` carries
`stddev` beside `tokPerSec`, written by Tune (the Speed button has one request
and no spread), and the measured-speed card renders `mean ± spread`; the tune
registry keeps only twenty jobs, so a bare mean outliving its sample would be a
single measurement presented as a fact. `samples` is deliberately NOT persisted —
the ledger stores the summary, the transcript holds the detail.

Regression surface: `backend/tests/local/tune.test.ts` (one warmup + three
timed requests per candidate and the spread on the reading; a 1.5 % faster
reading inside the noise band losing to the larger context; a winning axis
saved into a profile that keeps no ctx; the axis doing nothing without an `off`
option; a normalizer that drops the switch getting a transcript line instead of
a candidate).

## Amendment — 2026-12-07: one measurement per machine, and a reading that stops when the operator stops

A tune is a sequence of FULL model loads, so its numbers are only as good as the
isolation under which each one was taken. Three ways the earlier round still
broke that isolation, all silent — the job reported `done` with numbers that
described a contended card.

**ONE measurement per machine.** Any running tune refuses a new one
(`tune-running`; the message names the other model when it differs), and a
DIFFERENT model that is currently serving refuses it too (`tune-busy`, naming
the model through `servingRuns()`). Tune stops its OWN model's launch by design —
that is what a candidate reload is — but it never stops someone else's serving
run to take a reading. The same model serving is not a conflict: the first
candidate's `stopActive` is exactly the stop the job planned.

**A launch that will not stop fails the job.** `stopActive` waits for the
previous process to release the port and the VRAM (`stopPollMs`, deadline
`stopDeadlineMs` = `STOP_DEADLINE_MS`, 60 s) and returns a verdict instead of a
promise. Every caller treats `ok: false` as a fact, not a warning: a candidate
loop reports `failed` with "did not stop within N s — measuring now would price
two engines sharing one card" and measures nothing; the winner relaunch keeps
the measurement and writes a transcript line (`the winner was not relaunched`)
instead of starting a second engine on the same weights. `endWithoutSaving`
reuses the same verdict: a cancelled or failed job stops whatever it left behind.

**Cancel aborts the request in flight.** `BenchmarkOptions.signal` joins the
benchmark's own timeout through `AbortSignal.any`, so a request already streaming
when the operator cancels rejects immediately with `code: 'cancelled'` rather
than occupying the card for `BENCHMARK_TIMEOUT_MS`. Each job owns an
`AbortController` (`cancelTuneJob` aborts it) and the reps loop checks the signal
between requests, so neither a single long request nor a remaining rep can
outlive the cancel; the job ends `cancelled` and saves nothing.

**The tie band is pooled.** `bandFor(result)` is the WIDER of
`fastest.stddev`, `result.stddev` and `fastest.tokPerSec × TUNE_TIE_TOLERANCE`:
the fastest mean is no more trustworthy than the candidate it is compared
against, so a candidate that wobbled by 4 % cannot lose to one that wobbled by
1 %. `noise` in the transcript is `bandFor(fastest)`, and the tie list compares
each candidate on its own pooled band.

Deliberately out of scope: prefill (`pp`) throughput as a second ranking axis
(a chat tune ranks decode, which is what the operator waits on, and adding pp
would need a prompt-shape decision the form cannot state), self-adapting
re-measurement (a job that decided on its own to take more samples would make
its runtime unpredictable and its retention meaningless), and searching
ngl / threads / flashAttn / kv / parallel as axes (each is a hardware-capability
question the placement planner or the operator already answers, and a search
over them would reload the model for readings the spawn plan cannot honour).

Regression surface: `backend/tests/local/tune.test.ts` (cancel aborts a hung
request instead of waiting out the run; a tune refused while another model
serves; a tune refused while another tune runs; a launch that will not stop
failing the job instead of pricing two engines).

## Amendment — 2026-12-07: the ctx the operator picked is what the launch writes, on every engine

The run page's context ladder and an engine-owned placement disagreed, and the
engine won. Strata generates its config per launch, so `resolveCtx` is the one
place that answers "how much context will this launch get" — and it read the
stored profile's `maxContext` BEFORE the requested pick. Two consequences, both
silent:

- The ladder was a dead control whenever a `maxContext` was stored. The profile
  row that wrote it sat in the launch drawer, so the console had two controls
  for one number and the less visible one was in charge — the exact "a control
  the launch ignores" shape ADR-0043 forbids. The plan preview followed the
  same resolver, so the panel agreed with the launch and disagreed with the
  chip the operator had just clicked.
- Tune's search was measured at ONE context. The first tune saves its winner as
  `maxContext`; every candidate afterwards asks for its own ctx through the
  launch form, and all of them resolved back to the saved number — a job that
  loaded the model four times to rank a configuration against itself.

The precedence is now "requested wins": the picked ctx IS the launch's
`--max-context` (capped by the model's trained context), and a stored
`maxContext` answers the `auto` pick only — the value a previous launch or a
Tune winner left behind. That is also what the drawer row's own hint always
said ("empty uses the launch panel's context"), and what the run-page comment
always claimed.

The drawer row is gone with it: `profileFields` no longer emits a
`maxContext` select, so a Strata launch has ONE context control (the ladder
every engine already shows) instead of two that could disagree. The profile key
survives as the `auto` answer and as the record Tune writes; `setEngineProfile`
still keeps it, so `persisted` keeps its meaning for Strata. The owning console
strings went with the row (`localModels.strataMaxContext*`).

**A saved context cannot trap the search below itself.** Once `auto` resolves to
a stored value, the candidate list has to be built around THAT value, not only
below it: the first tune that lands at 16K saves it, so every later tune would be
measured at 16K and the rungs under it, and the 32K reading it lost to could
never be taken again — a ratchet that only ever walks down. An engine-owned
placement therefore adds the next `CTX_LADDER` rung ABOVE the baseline when the
baseline came from a stored value, clamped by the model's trained ceiling (the
same ceiling the picker disables against), so the climb costs one load only when
a save could have hidden it and never proposes a context the form cannot show.
A gateway-placement engine needs none of this: its `auto` is the planner's
answer, recomputed per launch, so its baseline cannot drift.

Regression surface: `backend/tests/local/strata-runtime.test.ts` (the ctx
resolution block: an explicit pick beats a stored `maxContext`, `auto` still
uses it, the trained ceiling still clamps) and
`backend/tests/local/tune.test.ts` (a profile that already carries a stored
context still measures the candidates it asked for, so the search sees more than
one context; a saved 16K does not hide the 32K rung).

## Amendment — 2026-12-07: a running tune outlives the page that started it

A tune is minutes of FULL model loads, and its progress line plus its only Stop
button lived in one page's component state. A reload — the operator's own, a
crashed tab, a console update — therefore orphaned a GPU-heavy job: the gateway
kept loading models, the console showed an idle form, and `POST .../tunes` would
have refused the next attempt with `tune-running` and no way to see why.

The job registry is the record, and the console reattaches to it. On load the
run page asks `GET /api/admin/local-models/tunes` once, and if a job is still
`running` it selects that job's model and engine and adopts the SAME
`followTune` loop the button uses — progress line, Stop button, and the result
applied to the form as if the page had never left. A finished job is ignored:
its result was already applied, and replaying it would rewrite the form on every
visit. Adoption is skipped when the job's model is no longer installed (a
removed model names nothing to show) and the model switch is suppressed when the
job is already the one on screen, so a deep link is not silently overridden.

`listTuneJobs()` answers RUNNING first, then newest. Tuning is mutually
exclusive, so today the live job is also the newest one; the ordering is stated
rather than inferred because the console's reattach takes the top of this list,
and that must not quietly depend on the refusal rule continuing to hold. `GET .../tunes` is additive, so an older console ignores it and an
older gateway 404s it; the page treats that as "nothing to resume".

Regression surface: `frontend/src/pages/LocalRunPage.tsx` (one `followTune` for
the button and the reattach, guarded so React's double-effect cannot adopt
twice) and `backend/src/local/tune.ts` (`listTuneJobs` answers the live job at
position 0).

## Amendment — 2026-12-07: one unusable candidate does not discard the others

The candidate list is DERIVED, never arbitrary: the baseline is the planner's
`auto` ctx on a gateway-placement engine and the engine's own `resolveCtx`
answer on an engine-owned one, the second candidate is the same context in the
other resource mode, the next two are `CTX_LADDER` rungs BELOW the baseline
(strictly safer), and the one rung above exists only to undo a previous save and
is clamped by the model's trained ceiling. Parameters are therefore chosen
before anything is launched — but "does this shape FIT this card" is not a
question the gateway can answer for an engine-owned placement, whose expert-cache
split owns that decision (ADR-0044 §5). The launch is where the answer arrives,
and it can arrive as a refusal (VRAM shortfall → the engine exits before READY)
or as an engine that dies mid-measurement.

That answer used to fail the WHOLE job and throw away every reading already
taken. On an engine whose candidates are multi-minute cold loads, one rung the
card cannot hold cost ten minutes of measurement and produced nothing — the worst
possible verdict for the operator, who then also does not learn WHICH shape was
refused.

A candidate the machine will not run is now SKIPPED and named: the reason is
recorded on `TuneJob.skipped` (`ctx`, `headroom`, the launch's own words) and the
console renders that row beside the measured ones, reason on its tooltip. The job
ranks what it could measure and lands its winner as before. It fails only when
NOTHING could be measured, and that message carries the engine's last reason
instead of a bare "no measurement".

Still fatal, deliberately: a previous launch that will not stop
(`stopActive`'s 60 s verdict). That is not a property of the candidate — it means
two engines would share one card, and every later reading would price a
contention the measurement exists to exclude.

Regression surface: `backend/tests/local/tune.test.ts` (a refused rung is
skipped, recorded with the engine's reason, and the other candidates still rank
and land; every candidate refused → the job fails with that reason and leaves
nothing serving).



## Amendment — 2026-12-08: the fourth engine is a SOURCE build; the dial rewrites what the engine cannot be told

§5's six seams assumed an engine arrives as binaries. llm-asm (`alesha-pro/llm.asm` — pure
x86-64 NASM + hand-written NVIDIA SASS inference (Ampere GA10x production, Blackwell GB20x
dense-only bring-up), a Linux static ELF with an OpenAI-compatible HTTP/SSE endpoint)
publishes no releases: **the repository is the
distribution**, and the machine that installs it compiles it. Three seams grew one member
each, and none of them learned the engine's name:

- **`EngineDef.postInstall?` is the installer's one new hook.** It runs once on the unpacked
  install directory BEFORE any binary is looked for, and `InstallStage` gained `'build'` for
  it. The build's own output streams as `build-log` events — one line each — on the SAME
  NDJSON install stream the download ticks use, so the console renders the compiler's tail in
  the install drawer and a failure carries the engine's own words, not a bare "build failed".
  A refusal aborts the install with the engine's own code
  (`build-toolchain-missing` / `source-tree-missing` / `build-failed`): every toolchain fact
  is probed at install time, never assumed. An engine that declares no hook is untouched —
  ready binaries, and nothing at all runs between unpack and the record write.
  llm-asm's hook runs the engine's OWN `make -C 00-engine TARGET=nvidia-ga10x` (nasm + GNU
  `ld`; no C toolchain, no CUDA toolkit). `resolveRelease` therefore pins the current `main`
  commit and the codeload tarball is the ONE declared asset — the binaries do not exist until
  the hook runs. The commit-pinned URL keeps every install reproducible from the displayed
  version (the short sha), and the target's `approxBytes: 0` says what the asset is: source,
  not a toolkit.
- **`EngineRuntime.upstreamModelId?` is the dial-time rewrite of the upstream `model` field**
  (the contract grows by amendment, as `catalog`, `drafter` and `assets` did), for engines
  that cannot be TOLD their served id. llm-asm's facade derives its advertised id from the
  `--model` path it was launched with — there is no `--alias` — and answers 404 for any other
  spelling. The rewrite sends what the launch was given; the registration's served name —
  what the console shows and clients address — is unchanged. It is transport, not identity:
  no catalog row, no provider registration and no route learns a path from it.
- **`EngineDetectSummary.gpuNames` is the fact silicon-exactness needs.** Hand-assembled SASS
  is not portable the way PTX is, so llm-asm's `recommendTarget` answers by GPU FAMILY, not
  by vendor presence: `sm86` (NVIDIA Ampere GA10x, the vendor's production target) when an
  Ampere name is present, `sm120` (NVIDIA Blackwell GB20x — dense kernels only, the vendor's
  Linux-static bring-up validated on an RTX 5090) when an RTX 50xx name is present, and
  `null` for a card matching neither table, which is present but cannot run any kernel pack.
  The target TABLE (`LLM_ASM_TARGET_SPECS`, one row per the vendor's `targets/*.mk`) is the
  adaptation point: a vendor port (SM89 Ada is scaffolded; RDNA3/Xe are help-wanted) lands
  there as data, never as a new branch — and the gateway declares only targets the vendor
  can build TODAY, because a hand-written kernel pack is not something the gateway can
  "adapt". Serving is gated PER TARGET: the install row's target decides which GGUF
  architectures it serves (`qwen35moe`/`qwen3moe` need the SM86 pack; dense arches serve on
  both), so an SM120 install on an SM86 machine refuses the MoE families by name instead of
  dying in a live `gpu_init`. Recommending nothing beats recommending an install that can
  never serve. `detect.ts` still only reports machine facts (§2); the decision stays on the
  engine.
- **`EngineDef.targetTable?` declares the vendor's FULL target list** — ordered as the
  vendor presents it, rows the vendor cannot build INCLUDED (`sm89` scaffold, RDNA3/Xe
  help-wanted, the CPU phase) — each with this machine's verdict (`installable` /
  `unusable` / `no-kernels`) and the vendor's own words as the reason. Hiding a mainstream
  target teaches the operator nothing: the silicon-exactness that gates INSTALL also gets
  to say WHY an RTX 5090 in a dense-only world, or a CPU-only box, is unsupported. The
  machine verdict reads the same cached detect probe the `/detect` route uses; the console
  renders the rows verbatim, no client-side re-sort. Display-only — what can be installed
  is still `targets()`' verdict, and the installable rows appear as chips, not twice.

**Registry order is `[STRATA, LLMASM, LLAMACPP]`.** The rule the 2026-12-07 order amendment
stated survives its second specialist: llm-asm sits between the layout-gated specialist and
the permissive fallback because its `serves()` gates on the GGUF architecture AND a built
install — it competes only for the architectures its kernels were written for, and a model it
cannot take falls through to llama.cpp exactly as before. Nothing else changes: the picker,
the `/plan` fallbacks and the `runnable` badges keep reading the registry order they already
read, and no branch says `engine === 'llm-asm'`.

The runtime itself is the flattest this ADR has admitted: `profile: null` (§7's lesson
absorbed — nothing derives, no generated config, no sidecars), all-false `accepts`, and ONE
spawn spec for the facade binary. Its refusals reuse the existing coded contract: an unbuilt
install answers `front-end-required` — a code the console already translates — with no part,
because no asset row installs what is missing: the install IS the build.
`META_SCAN_VERSION` moved to 15: a generation-14 row's cached `runnable` array would keep
every model list without the new engine, and a generation-14 row's switch-refusal verdicts
carry no `switchRefused` stamp (the live-check lazy scan needs the stamp to tell a real
"cannot serve" from a frozen switch state), so a bump re-derives every row once.

The catalog llm-asm ships is small and single-file by nature: four families (Qwen3.5 MoE,
Qwen3-30B MoE, dense Qwen3, Llama 3), ten GGUFs, every one `gguf-inplace` — the engine reads
the GGUF in place and refuses split archives.

Its limits are stated, not hidden: the upstream is a TEXT-ONLY chat API — no tool
definitions, no content parts, 64-message / 64 KiB request caps, `max_tokens` ≤ 2048. Prompt
and tool integrity is preserved because the gateway strips nothing, but an agent-loop client
cannot drive tool calls through this engine. It is Linux-x64-only (a non-matching host is
refused by name), and the engine's bare-metal UEFI mode is out of scope: the gateway installs
and launches the Linux ELF, nothing else.

## Amendment — 2026-12-08: engines are OPTIONAL — the per-engine console switch

The engine registry (§4) registers every engine the build ships, and every
registered engine was permanently on the machine's answer set: llm-asm, a
niche Linux-x64 + Ampere/Blackwell source build, cost every operator a catalog
row, a verdict pass and a Local Engines card it would almost never answer. An
operator who never uses an engine had no way to say so.

- **The switch lives in `local-settings.json` under `engines[engineId]`, one
  row per engine: `{ enabled: boolean }`.** The settings PUT
  (`/api/admin/local-models/settings`, `body.engines`) accepts only an explicit
  boolean keyed by a registered engine id — the same no-typo rule as the model
  enabled route — and applies immediately, no restart.
- **A row is stored only when it DIVERGES from the engine's default state.**
  The default is enabled unless the engine's own `EngineDef` declares
  `enabledByDefault: false` — the declaration travels WITH the engine, so a
  package states its own default and core holds no engine-id list. Absence
  always reads as the default, never a stale override, and a hand-edited junk
  value reads as the default too.
- **A disabled engine stays registered and keeps its files, but refuses work:**
  install, catalog download, asset install, build jobs, tune jobs and launch
  (`resolveLocalLaunch`, preview included) answer `engine-disabled` (400) before
  any transfer starts, and `engineSupportFor` folds the switch in BEFORE the
  engine's own `serves()`.
- **A flip NEVER rescans the installed models.** (This reverses an earlier
  shape of this amendment, which had the settings PUT re-derive every cached
  verdict synchronously before answering — measured as a multi-second hang on
  the console switch: the rescan walked every GGUF tensor directory on the
  event loop, and the reply waited behind it.) The cached verdicts in
  `installed.json` are display-only: every enforcement point asks
  `resolveEngineEnabled` itself, so a disabled engine is refused on the click
  regardless of what any cache says, and the console pages (installed-models
  badges and Pack offer, run picker, profile drawer) read the engine catalog's
  `enabled` flag beside the cached verdicts — the flag is the live half of the
  verdict, updated with the next catalog read. The one input this cannot leave
  cached is the switch refusal itself: a verdict written while an engine was
  disabled would pin that refusal forever (the flip never rescans), so the
  switch gate stamps its verdict `switchRefused: true` and the lazy scan in
  `listInstalledModels` re-derives any row whose stored verdicts disagree with
  the CURRENT switch state (`engineSwitchStale`) — a re-enabled engine's files
  re-enter the picker on the next list, with no explicit rescan. A rescan is a
  DISK-change business (an engine install, a finished pack, an asset install),
  never an operator toggle's. The hang shaped two hardening facts that survive:
  `metaFor` reads through `readGgufMetaCached` (keyed by path + size + mtime,
  so a genuine rescan re-parses only changed files), and
  `rescanInstalledModels` skips a row whose re-derived meta is factually
  unchanged instead of rewriting every row of `installed.json` unconditionally.
- **The console shows it once:** the Local Settings page renders the switch
  card for EVERY registered engine — a disabled engine must stay visible and
  re-enableable where it was disabled. The Local Engines page hides disabled
  rows instead of badge-ing them: their buttons would all fail, and the switch
  card is the one control surface. Cards there are also collapsed by default
  now; a deep link or an install still pins its own card open.

## Amendment — 2026-12-09: post-install derivation, so one install is enough

An asset that is COMPUTED from the freshly unpacked binary (rather than DOWNLOADED as its own archive) must not be a second manual step: the operator installs the engine and expects the catalog's front-end gate to be green when the install record lands. The prior shape had Magnitude's `installation.json` written only by `installAsset()` — a separate "install declaration" button that was offered even when the engine binary was absent, where it answered an un-localized `engine-missing` error. The catalog gate already linked there, so the console's "one click to run" promise ended in a dead end.

- **`EngineRuntime.afterInstall?({ installDir, version, target })` is the derivation seam.** Core calls it inside the install lock, AFTER chmod (the hook may spawn the binary to read its identity) and BEFORE the install record is written. `installDir` is the exact directory core extracted — an engine must use it, never re-derive one from a record that does not exist yet. Absent = the engine derives nothing, and install is unchanged.
- **A failed derivation aborts the install.** A build that cannot produce its own metadata must not get an "installed" row whose front-end gate stays red; the extracted dir is disposable and the next attempt starts clean. The refusal's `code`/`error` flow back as the install result.
- **Archives still go through `installAsset`.** The hook is for local metadata derived from an already-present binary, not a second download channel; a skipped/corrupt derivation is repaired by clicking the asset's install button, which remains the single writer via a shared helper.
- **Magnitude is the first user.** Its `afterInstall` reads `native_build` from the unpacked `magnitude-inference version --json` and writes `installation.json` beside the executable from the SAME helper `installAsset` uses. Installing the engine is now the one step that makes models launchable; the `engine-missing` branch survives only as a hand-deleted declaration repair path.
- **Core holds no engine knowledge.** `install.ts` calls an optional capability by name, as it does `serves()`/`spawnPlan()` — a package that derives nothing adds no branch here.

Regression surface: `backend/tests/local/install-upgrade.test.ts` (a runtime that derives on install is called with the exact dir and its marker lands before the record; a derivation refusal fails the install and writes no record), plus the existing engine-registry/engines gate tests.

## Amendment — 2026-12-09: derived assets are status, not actions

The post-install derivation seam above introduced a class of asset that is neither downloaded nor independently installable: an identity declaration computed from the engine's own binary and written beside it during `afterInstall` (Magnitude's `installation.json`). The first shape reused `EngineAsset.offered` — the field meaning "there is a pinned archive to download" — to drive its console button. That was wrong on both counts: there is no archive, and `installAsset` only rewrote a local file. With no engine installed it surfaced an un-localized `engine-missing` error behind an "Install declaration" button, exactly the dead end this amendment closes.

- **`EngineAsset.derived?` marks an asset auto-produced by installing the engine.** The console renders its presence as a STATUS detail (with a localized "generated automatically" hint) and shows NO install / reinstall / remove action, no "no archive" note. Restoring it is reinstalling the engine; it is not a second click. Absent = an ordinary installable component, whose buttons are unchanged.
- **`offered` is only for real downloadable archives.** A derived asset declares none. Magnitude's declaration drops `offered` (and the now-dead background `icnBaseOffer` probe with it) so the button cannot reappear from a stale version comparison.
- **Core holds no engine knowledge.** The console branches on the `derived` flag an engine declares, as it does on `kind` and `label` — no id-specific case for Magnitude.
- **The catalog gate still reads the declaration.** `catalogModelGate` keys on `kind: 'front-end'` and `installed`, neither of which changes; a derived asset still gates launches until the engine install writes it, and its `part` still links to the engines card.

Regression surface: frontend `assetDerivedHint` across all locales; `backend/tests/local/engines.test.ts` gate tests (unchanged behavior for the declaration's presence/absence).

## Amendment — 2026-12-09: self-heal a declaration left behind by the hook's arrival

`afterInstall` only writes a declaration for installs that happen AFTER the hook exists. An operator who installed the engine before that amendment has a fully working binary and NO declaration — and because derived assets show no install button, they land on the exact dead end this mechanism was meant to remove: the console says the declaration is missing, offers no action, and `serves()` blocks the launch. The operator cannot be expected to know that reinstalling is the repair.

- **A derived declaration self-heals on the report path.** Both `assets()` (the source the catalog gate and engines console read) and `serves()` (the launch verdict) call `selfHealDeclaration(dir)` before checking for the file. For a real install (binary, planner bundle and runtime present) with no declaration, it derives the identity from the binary and writes it synchronously — the SAME helper `afterInstall`/`installAsset` use. The next read sees a green front-end with no click and no download.
- **At most one attempt per directory per process.** The report path runs on every poll; a damaged binary that cannot report identity must not be re-spawned each time. A module-level guard, keyed by directory, makes the heal one-shot. A failure is swallowed — the asset keeps reporting "not installed" and the run verdict still refuses, so a genuinely broken install is never papered over. A new version installs into a new directory and is always eligible.
- **Core holds no engine knowledge.** This is an engine package's own synchronous report-time behavior, not a core hook; no branch is added to `install.ts` or the routes. It uses only local facts (a file, a `--version` banner) — no network, no daemon.
- **This complements, never replaces, `afterInstall`.** Fresh installs still derive at install time and a failed derivation still aborts the install. The heal exists only for the legacy gap where no install event will ever fire again.

Regression surface: `plugins/magnitude-engine/magnitude.test.ts` — a legacy-shaped install (binary that reports identity, no declaration) gains its declaration on the first `assets()` read and `serves()` turns green; a binary with no readable identity writes nothing, keeps refusing, and is attempted once.

## Amendment — 2026-12-09: the official catalog is anchored to the official HF account

An earlier pass added a "weights host" filter to the Magnitude marketplace (official org vs partner-hosted), because the runtime catalog mixed 36 repos under `magnitudedev` with 20 the vendor's `models.json` declares under partner accounts (unsloth / ISTA-DASLab / nvidia / LiquidAI). That classification was a distinction the gateway invented: `magnitudedev` IS the vendor's official Hugging Face account, so there is nothing to classify — the account query is the source of truth.

- **The catalog is anchored to `OFFICIAL_HF_ACCOUNT` (`magnitudedev`), declared once in `catalog-shared.ts`.** Both the static generator and the runtime SWR catalog filter curated sources to repos under that account, and their supplement scan is `author=<that account>` (∪ the declared official repos at runtime). Repos declared under partner accounts are not listed and are never read.
- **The console drops the host axis entirely.** `CatalogOwner`, `OFFICIAL_HUB_ORG`, the filter chips, its state/auto-open combination and all `catalogOwner*` locale keys are removed; every row shown is official, so a host filter would only ever have one non-empty choice. The curated/Hub-scan provenance grouping is unaffected — that axis is about declaration, not hosting.
- **This is a data-scope decision, not a rendering one.** The committed seed and the refreshed table both shrink from 56 repos (36 official + 20 partner) to 36 official repos; sizes, digests and pinned revisions are still read from the Hugging Face API at each repo's pinned revision. ADR-0045's "official browse = a built-in table" is unchanged — the seed is still rebuilt by the generator inside the plugin package, with `no drift` verified.
- **Core holds no engine knowledge.** The anchor constant and the filter live in the plugin package; core never learns which HF account is "official".

Regression surface: `gen-catalog.ts --write` → 8 families / 57 rows / 36 repos / 0 partner repos; a runtime `refreshMagnitudeCatalog()` → 8 families / 59 rows / 36 repos / 0 partner repos; `bun run typecheck`, `plugins:check` (10/10), frontend vitest (226/226) and a generator dry-run (`no drift`) all pass.

## Amendment — 2026-12-09: the catalog's Hub host is the operator's local setting

The generator and the runtime SWR catalog each carried their own fallback chain
(`HF_ENDPOINT` / `OCR_HF_ENDPOINT` → public Hub) as a module-level constant, and a
build command pinned one particular mirror by hand. That decided WHETHER a mirror
is used and WHICH one inside the plugin, while the gateway's single truth is
`resolveHfEndpoint()` in `backend/src/local/settings.ts` (console `hfEndpoint` →
environment → public Hub). The runtime constant was worse: it ignored a mirror
saved on the settings page entirely and could not change without a restart.

- **ONE resolver inside the plugin package.** `catalog-shared.ts` owns
  `resolveHubEndpoint()` / `resolveHubToken()` / `ocrHomeDir()`, reading the SAME
  `<ocrHome>/local-settings.json` (`hfEndpoint`, `hfToken`) with the SAME priority
  as the host, then the environment, then the public Hub / anonymous. A packaged
  plugin is self-contained (ADR-0049) and cannot import backend runtime modules,
  so it reads the same settings FILE rather than inventing a second truth. No
  mirror URL appears in a command, a comment, or a constant.
- **Resolve per refresh, not per module load.** `buildCatalog(hub)` receives the
  endpoint captured by the single-flight revalidation; `catalog-cache.json`
  records it as provenance, a cache written under another mirror is not adopted,
  and `magnitudeCatalog()` revalidates as soon as the effective endpoint differs
  from the one that produced the snapshot. Saving a mirror on the settings page
  takes effect on the next read without restarting the gateway.
- **`ocrHome` is the host's `getOcrHomeDir()`.** The runtime cache no longer lands
  in a made-up `~/.omnicellrouter` (the real default is `~/.omnicell-router`).
- **The generator keeps its environment channel** (the "private mirror is a
  generator concern" decision above), but the console setting wins there too;
  build and verification commands pass no mirror at all.

Regression surface: `resolveHubEndpoint()` answers the mirror saved in local
settings (`https://hf-mirror.net`) while `HF_ENDPOINT` in the environment names a
different one (`https://hf-mirror.com`); `gen-catalog.ts --write` and a dry-run
both report `no drift`; a runtime `refreshMagnitudeCatalog()` → 8 families / 59
rows / 36 official repos with the cache stamped `endpoint: https://hf-mirror.net`;
`bun run typecheck`, `plugins:check` (10/10), frontend vitest (226/226),
`verify:vocabulary` and `check:matrix` all pass.

## Amendment — 2026-12-09: `accepts` answers only what the argv reads; the run form keeps the shared slice

The run form had grown switches whose value no engine could act on: Strata's
generated config owns the KV type, yet accepting `kv: true` painted the shared
KV-q8 boolean on top of the profile's own `kv` select; flash attention, CPU
threads and reasoning parsing had no truthful answer on an engine whose profile
does not declare them. `accepts` therefore shrinks to the four axes an engine
actually reads — `ngl`, `kv`, `spec`, `vision` (plus `resources` where the
launcher maps the leave-room switch into real numbers). An engine that reads
none of the shared launch knobs omits the field entirely; a missing declaration
is "no answer", never a default `true`.

The split is now one-way:

- **Shared run body** (`LocalRunOptions` / `DEFAULT_RUN_OPTIONS`): `ctx`, `ngl`,
  `kvCacheQ8`, `autoRestart`, `headroom`, `extraArgs`. These reach every spawn
  plan (through the planner or the engine's own `options` slice) and are the
  only fields `LaunchDefaults` remembers.
- **Engine-private launch knobs**: flash attention, CPU threads and reasoning
  parsing are declared by the engine that reads them as `EngineFieldSpec` rows
  in its profile (`flashAttn`, `threads`, `reasoning` for llama.cpp), with a
  `defaultValue` the console seeds an unset field from so the form shows what
  will run (`flashAttn` is on even when the stored profile omits it). The
  llama.cpp spawn plan normalizes that profile before writing the argv; no
  core module reads `options.flashAttn` / `options.threads` /
  `options.reasoning` any more.

Placing an engine-private knob in the shared body is the drift twin this ADR
already forbids: it makes the console promise an effect the engine's spawn plan
never produces on another engine. Regression surface:
`backend/tests/local/runner.test.ts` (flash/threads/reasoning flags come from
the profile, absent values write nothing),
`backend/tests/local/launch-defaults.test.ts` (normalize drops the retired
fields), `backend/tests/local/tune.test.ts` (launchDefaults seed only the
shared slice).

## Amendment — 2026-12-09: Hub compat is per engine; the marketplace filter names one

The marketplace's engine filter answered from a UNION across every launchable
engine and rendered ONE generic tier on every row, so "Engine only" was
ambiguous once more than one engine was registered: it kept a repo another
engine could run and the badge named no engine.

- **The probe answers `{ tier, engines }`.** `HfEngineCompat` carries the row's
  overall tier (the strongest tier ANY engine proved) plus a per-engine map;
  an engine that proved nothing is ABSENT, never defaulted to `unsupported`.
- **Only engines that declare a Hub-readable vocabulary are probed.** The
  runtime must declare `familyArches`, `archForModelType` / catalog
  `architectures`, or a catalog whose families carry a `layout`
  (`shape-pack` suffixes, `gguf-pack` / `gguf-inplace` GGUF pins). An engine
  with none of those can never answer, so it is not a filter entry.
- **The declaration is computed, not listed.**
  `engineDeclaresHubCompat(engine)` derives the fact from the runtime and
  `engineRuntimeInfo().hubCompat` exposes it, so the console names exactly the
  engines that can answer without a per-engine table in core or the console.
- **Both evidence reads run independently; the header outranks the hint.** A
  config `model_type` is weak ("possible"), the GGUF header of shard 1 is the
  file's own identity ("verified"). The header probe must not be gated on
  config.json's absence: an engine with both a map and an arch set used to
  stop at the weaker verdict whenever config.json existed, and an arches-only
  engine got no verdict at all then.
- **The console renders one chip per proving engine.** With no filter selected,
  every row/card and the detail header show a chip per engine that proved the
  repo (label = engine name, tier in its tone and tooltip). Selecting an engine
  narrows both the rows and the chips to that engine; the dropdown sits right
  after the search tab's category pills, the next filter on the same results.

- **The per-engine console switch gates the probe and the filter.** A disabled
  engine (ADR-0045 §10) is skipped by `fetchHfEngineCompat` exactly like one
  that declares no vocabulary, and the console's filter list keeps only
  `enabled && hubCompat` rows, so a disabled engine neither proves a tier nor
  appears as a filter entry — a chip or table whose every install click would
  be refused is the worse lie. The badge renderer additionally renders only
  the engines the live `/engines` read reports, so evidence cached from before
  the switch was flipped cannot keep claiming the row.

Regression surface: `backend/tests/local/hf-compat.test.ts` — a native pack is
attributed to its engine and an inplace pin to a different one; a native-only
tree leaves the other engine absent; a served GGUF header is `verified` even
when config.json maps to no arch; llama.cpp stays off the filter; a disabled
engine contributes no tier even when its pack is in the tree.

## Amendment — 2026-12-10: the ctx ladder is offered only where the launch reads it

Magnitude's run page painted the shared context ladder over a launch that takes
no ctx input: its runtime declares `placement: 'engine'` with no `resolveCtx`,
so `resolveLocalLaunch` loads `min(maxCtx, LOCAL_DEFAULT_CTX)` and ignores
`options.ctx`. `/plan` echoed the request anyway, with its own fallback spelling
that also differed from the runner's (`maxCtx ?? LOCAL_DEFAULT_CTX`), so the
preview promised a context the launch never loaded — the preview ≠ launch
defect ADR-0043 forbids.

- **`EngineRuntimeInfo.ctxInput` is DERIVED, never declared:**
  `placement === 'gateway' || typeof resolveCtx === 'function'`. A gateway
  placement plans ctx; an engine-owned placement reaches it only through its own
  hook. The console hides the ladder when it is false, and an older gateway's
  absent field keeps it visible.
- **One resolver for every reader** (`engineOwnedCtx` in `local/plan.ts`): the
  runner, `/plan` and the tune baseline call it, so a request can neither be
  echoed in a preview nor silently ignored by a launch. A runtime without the
  hook answers the model's ceiling, capped by the gateway default.
- **Magnitude declares no operator launch inputs.** Its single-option
  `contextChoice` select was a control that changed nothing — the engine's
  `spawnPlan` never read it — so the profile carries EMPTY groups (the
  sanctioned "needs nothing from the operator" answer) and `pruneProfile`
  drops every key stored for the retired control. The context window stays
  engine-owned.

Regression surface: `backend/tests/local/plan.test.ts` (`engineOwnedCtx`
ignores the request without a hook and honours it with one),
`backend/tests/local/engine-registry.test.ts` (`ctxInput` derived from the
runtime), and the Magnitude package's own profile/prune behaviour.

## Amendment — 2026-12-13: a LoRA adapter is a COMPANION role; llama.cpp applies it

The Hub ladder dropped every GGUF whose name carried `lora` / `lycoris` /
`adapter`, on the reasoning that no engine profile declared a `--lora` input —
so a repo that ships a repair adapter beside its weights showed a permanent
"this file is not downloadable" hole, and an operator who wanted the patched
weights had no path at all. The premise was wrong: `llama-server --help` on the
installed builds carries `--lora FNAME`, `--lora-scaled FNAME:SCALE` and
`--lora-init-without-apply`, so the adapter IS a launch input llama.cpp reads.

- **A third companion role.** `HfCompanionRole` / `ModelCompanionRole` gain
  `'lora'`; `hfCompanionRole` classifies projector → LoRA → drafter, and the
  store's inference (`normalizeCompanions`) matches by the SAME name rule
  (`isLoraName` in `local/draft-kind.ts`, word-bounded so `Delora-8B` stays a
  model). Adapters reach the download dialog as their own section, never as a
  size of the ladder.
- **Never preselected.** A projector rides along by default because a vision
  model without one cannot read an image; an adapter CHANGES what the model
  answers, so it is downloaded only when the operator ticks it. Deselecting
  every box still downloads the weights alone.
- **The launch reads the row, not the profile.** `buildSpawnPlan` passes
  `EngineRunFacts.loras` (absolute paths of the row's `role: 'lora'`
  companions); llama.cpp appends one `--lora <file>` per adapter after
  `--mmproj` and before the operator's `extraArgs` (so `--lora-scaled` can
  still override a scale), and refuses with its own sentence when a named
  adapter is not on disk — the same preflight rule the projector already
  follows. Support is DECLARED, never probed: `EngineRunControls.loras` is
  true on llama.cpp and absent everywhere else, and a launch under an engine
  that declares none writes `[loras] … N adapter(s) will be ignored: …` into
  the run log instead of pretending the patched weights are running. Nothing
  scans the models tree for adapters: only the ones the operator picked in the
  download dialog are attached, so a hand-copied LoRA never rides along by
  surprise.
- **Ranked once, like a quant.** `collapseReruns` folds a re-uploaded adapter
  into the shallower row, so `recompute-<date>/…-LoRA.gguf` does not appear as
  a second checkbox beside the root copy.

Regression surface: `backend/tests/local/hf-artifacts.test.ts` (an adapter
splits into companions, not weights; a name that merely contains the letters
stays a model) and `backend/tests/local/llamacpp-lora.test.ts` (one `--lora`
per adapter, order, and `extraArgs` last).

## Amendment — 2026-12-13: Auto drops a known tokenizer mismatch; an explicit pick still fails

Auto is a bonus, not an instruction. The pairing scan matched a drafter by
filename tokens and size, then `llamaDraftProblems` discovered a different
tokenizer count at launch and refused the target — so one stray EAGLE-3 / DFlash
file turned a launch that needed no drafter into a hard failure, while the run
page still showed "Auto using <file>".

- **The pairing gate and the launch preflight share one comparison**
  (`draftVocabMismatch`). A known mismatch sets `available = false`,
  `auto = false` and `reasonCode = 'vocabulary-mismatch'` on that candidate;
  `choices` and `files` omit it, so `pickLlamaAutoDraft`, the plan attachment,
  Tune and the console all resolve from the same facts. Auto falls through to
  the next priority candidate and drafts nothing when none is usable.
- **Unknown is not a mismatch.** A header the gateway cannot read carries no
  count and stays eligible; the engine remains the final authority.
- **An explicit `specType` / `draftModel` is unchanged.** The operator asked for
  that pair, so `llamaDraftProblems` still refuses with both tokenizer counts
  instead of silently launching without it.
- **Cost is bounded.** Tokenizer arrays are read only when an Auto-priority
  candidate exists, once per file per pairing pass; a model with no drafter
  still scans headers only. The count is memoised in the same `byPath` cache as
  the rest of the pairing.

Regression surface: `backend/tests/local/draft-match.test.ts` (the rejected
file is absent from `choices` and `resolveLlamaDraft`), and
`backend/tests/local/runner.test.ts` (a mismatched higher-priority file falls
through to a matching one; a stored mismatched pair is still refused before
spawn).

## Amendment — 2026-12-13: a control vector is its OWN companion role, and the GGUF header names what a file IS

Steering data ships as `.gguf` and the ladder could not tell it from weights:
`Code0000/qwen4-35b-a3b-control-vectors` and
`jukofyork/creative-writing-control-vectors-v3.0` (924 files) drew a full quant
table of files that install as "models" no engine can serve. llama.cpp DOES read
them — `--control-vector FNAME`, `--control-vector-scaled FNAME:SCALE`,
`--control-vector-layer-range` — but its mismatch behaviour is the opposite of a
LoRA's, which is why the two are separate roles and not one `adapter` role with
a `kind`:

| | LoRA adapter | control vector |
|---|---|---|
| GGUF identity | `general.type: adapter` + `adapter.type: lora` | `general.architecture: controlvector` |
| flag | `--lora` | `--control-vector` |
| incompatible file | refuses to start (`model arch and LoRA arch mismatch`, exit 1) | logs `skipping … due to invalid direction tensors` and SERVES UNSTEERED |

- **A fourth companion role.** `HfCompanionRole` / `ModelCompanionRole` gain
  `'control'`; inference order is projector → control → lora → drafter, in both
  `hfCompanionRole` and the store's `normalizeCompanions` (`isControlVectorName`
  in `local/draft-kind.ts`). Never preselected: a vector changes what the model
  answers.
- **The repository is evidence when the filename is not.** Steering repos name
  files for the effect (`beta-long:35b-character_focus__debias.gguf`), which no
  per-file rule can read. `splitHfArtifacts(groups, repo)` treats a repo whose id
  says `control-vector(s)` / `cvec` / `steering-vector(s)` as steering EXCEPT for
  files that carry a quant tag (some repos bundle both), so a cvec-only repo
  shows zero ladder rows and a note instead of 924 unservable "quants".
- **The header still decides at install.** `GgufMeta` gains three facts read from
  the header (`META_SCAN_VERSION` 17): `control: { layers?, hint? }` from
  `controlvector.layer_count` / `model_hint`, `adapter: 'lora' | 'other'` from
  `general.type: adapter`, and `chatTemplate: boolean` — the last one only when
  `GgufReadOptions.chatTemplate` asks, because finding it means walking past the
  token arrays (248k strings, skipped by LENGTH via `skipStr`, never decoded:
  ~17 ms one-off, 0.4-1.2 ms without).
- **The launch is checked, not trusted.** `buildSpawnPlan` passes
  `EngineRunFacts.controls`; llama.cpp appends one `--control-vector <file>` per
  vector after `--mmproj`/`--lora` and before `extraArgs`, and preflights that the
  file exists. Because a vector that does not fit is NOT fatal, the launch
  compares `control.layers` with `model.meta.layers` and writes
  `[controls] llama.cpp will skip N control vector(s) it cannot apply — <file> has
  X layers, <model> has Y` into the run log; an engine that declares no control
  input (`EngineRunControls.controls`) writes the ignore line instead. Nothing
  scans the models tree: only picked companions ride along.
- **A missing chat template is named too.** A GGUF without
  `tokenizer.chat_template` still serves, on a guessed format, so the launch
  writes `[template] <file> carries no tokenizer.chat_template — llama.cpp will
  guess the chat format; add --chat-template <name> or --chat-template-file
  <path> …` once per run. The tokenizer itself never needs downloading: tokens,
  merges and the template live in the GGUF, and this build has no
  `--vocab-file`/`--merges-file`.

Regression surface: `backend/tests/local/gguf-facts.test.ts` (template found after
the token arrays, blank template counts as absent, unasked stays undefined,
adapter/control facts), `backend/tests/local/hf-artifacts.test.ts` (a control
vector is a companion; a steering repo's effect-named files are companions while
a quant tag stays weights), `backend/tests/local/llamacpp-control.test.ts` (one
`--control-vector` per file, ordering, `extraArgs` last) and
`backend/tests/local/companion-paths.test.ts` (each role reaches its own list, in
record order).


## Amendment — 2026-12-13: an artefact is ATTACHED to a row, not discovered

Classifying a steering repo correctly (previous amendment) is only half the
path: it leaves the file downloadable but unreachable, because the market ladder
hangs a download on a WEIGHTS row and such a repo has none. Attachment is the
missing half — the operator names a file, and it joins the row the launcher
reads (`companions` → `--mmproj` / `--lora` / `--control-vector` / draft head).

- **Two sources, one entry point.** `attachModelCompanion(id, input)` takes a
  local `path` — copied into `<modelsRoot>/_attachments/` when it lives outside
  the tree (the original is never moved; a file already inside is recorded in
  place) — or a `repo` + `file`, downloaded through the same verified pipeline a
  model install uses. `POST /models/:id/companions` is the transport; the reply
  carries `role`, the models-root-relative `path`, `already` and `warnings`.
- **The header decides; the name only fills the gap.** LoRA (`general.type:
  adapter` + `adapter.type: lora`) and control vector (`general.architecture:
  controlvector`) are read from the file. Only the two kinds GGUF cannot spell —
  projector and draft head — fall back to the filename (`isProjectorName`,
  `draftKindOf`). A checkpoint is REFUSED (`looks-like-weights`): hanging weights
  on a row would register a second model that no engine verdict ever sees. An
  adapter this build has no flag for (`adapter.type: other`) is refused too.
- **Warnings are the launch, said early.** At attach time the vector's
  `layer_count` is compared with `row.meta.layers` and its `model_hint` with
  `row.meta.arch`; a LoRA's `general.architecture` is compared with the model's.
  Each mismatch is returned as text (`… llama.cpp skips it and the server runs
  UNSTEERED`, `… refuses the launch with an arch mismatch`), so the operator
  learns it while another file can still be chosen. The direction-tensor rank
  (`control.dims`) is read too: llama.cpp loads only 1-D directions (verified
  against llama-server b12751 — a 2-D vector is skipped and the launch runs
  UNSTEERED), so a multi-dimensional vector is warned about at attach time and
  named in the launch log. A row with no meta is
  scanned first: "no warnings" must mean nothing to warn about, never "the model
  was never read".
- **The row owns the bytes.** An attachment is appended to `companions` AND to
  `files`, so removing the model reclaims it. `DELETE
  /models/:id/companions?path=…` detaches one record and deletes the file ONLY
  when no other row (or no other companion of this row) lists it — a shared draft
  head survives. The weights are never touched, and the row stays installed.
- **Detaching re-pairs.** Both directions end in `refreshCompanionMatchFor(id)`,
  so the derived `projectorMatch` / `draftMatch` follow the record instead of a
  file that just left. Nothing scans the models tree: a hand-copied file becomes
  an attachment because the operator named it, never because a walk found it.
- **The market note is now true.** A weights-less repo still shows
  `companionsOnlyHint`, and the installed row offers "Attach file"
  (local file, or repo + file) plus a chip per attachment naming its ROLE — the
  label the market's download dialog uses. The four role labels are shared
  (`COMPANION_ROLE_KEYS`), so a projector is called a projector in both places.

Regression surface: `backend/tests/local/companion-attach.test.ts` (copy-in vs
in-place, role from the header, warnings, duplicate attach, checkpoint refusal,
adapter-as-target, detach reclaims and leaves shared bytes, detach re-pairs) and
`backend/tests/server/model-companion-route.test.ts` (status codes, reply shape,
`?path=` detach, registry untouched on refusal).

## Amendment — 2026-12-13: the operator's engine order leads the pick order and the default picks

The 2026-12-07 amendment rejected an explicitly ranked list for the DEFAULT
pick because the registry was "the only lever". The operator now gets that
lever, scoped: `local-settings.json` gains `engineOrder` (engine ids, highest
priority first), written by the up arrow on `/local-settings`' engine card —
one direction reaches any order, since moving a row DOWN is moving the next
row up.

- **One resolver, two consumers.** `sortEnginesByOperatorOrder` (engines.ts)
  puts the listed engines first in stored order and leaves every other row in
  the INPUT order after them. The catalog endpoint applies it on top of
  `consoleRank`, so every console list — the run picker included — paints the
  operator's order; `/plan`, `POST /runs` and the drafter-engine pick apply it
  to `launchableEngines()`, so the automatic choice follows the same order.
  Absent list = the previous behavior exactly (consoleRank for lists, registry
  order for picks).
- **What it is not.** It never filters, never changes `serves()`, and never
  rewrites the registry: capability scans keep their own order, and the cached
  `runnable` badge order is untouched. A listed engine that is not installed
  simply fails its own verdicts.
- **The default is stored by absence.** The write refuses unknown ids (a typo
  must not become an inert row), collapses duplicates, and stores nothing when
  the EFFECTIVE order equals the catalog order; the read trims/dedupes and
  KEEPS ids whose engine is currently unregistered — a package engine must
  regain its position on reinstall, and the sorter skips ids no row carries.
- The registry-order invariants (§A, the 2026-12-07 amendment, the llm-asm
  amendment) still hold as the FALLBACK ranking; they are no longer the last
  word once the operator saved an order.

Regression surface: `backend/tests/local/settings-route.test.ts` (a saved
order leads the catalog, partial lists keep the tail in catalog order, the
catalog order is stored by absence, unknown ids refused, hand-edited files
cleaned on read with unregistered ids kept).

## Amendment — 2026-12-13: the extra-files dialog has TWO modes — download-alone and carry-along

The market's extra-files dialog kept one title ("download together with the
weights") for two different entry points, and the footer entry downloaded
nothing: confirming after opening it from the "Extra files" button was a no-op that
promised a weights install the operator never asked for. The entry point now
decides the mode.

- **Footer button → download the companions THEMSELVES.** The dialog re-titles
  to "Download extra files", and its confirm starts a
  companion-ONLY fetch: no weights, no registry row. `downloadHfCompanions`
  (model-store.ts) reuses the install pipeline's pieces — `normalizeCompanions`
  → `companionDownloadFiles` → `diskGuardForFiles` → `downloadFiles` — and
  deliberately skips `registerInstalled`, because a companion is never an
  anchor: it is only reachable through the model that owns it. The route is
  `POST /api/admin/local-models/models/companions/download` (NDJSON, same
  event/result shapes as a model download); its transfer id is
  `companions:<repo>`, so the generic cancel endpoint and the footer's live
  progress block work unchanged.
- **Download-model click → carry-along, as before.** The auto-opened dialog
  keeps "Download with the weights" and its confirm starts the
  weights install with the ticked companions riding along. Both modes share
  the same checkbox state via `companionInputs`, so what the operator ticked is
  what the next confirm acts on.
- **Bytes land where the install will look.** A standalone download writes
  `<modelsRoot>/<owner>/<repo>/<path>` and its `.sha256` verified mark exactly
  like an install; a later weights download of the same repo + tick skips the
  file through the verified-mark short-circuit, so nothing is fetched twice.
  The standalone pick is remembered per model (`setCompanionPaths`), so the
  follow-up weights dialog opens with the same boxes ticked.
- **Both market tabs, one split.** The Hub ladder (`RepoVersions`) and the
  engine catalog entries (`CatalogTab`) implement the same split; neither can
  drift back into a silent no-op because the footer slot renders the transfer
  progress (with Cancel) where the button was.

Regression surface: `backend/tests/local/companion-download.test.ts` (an empty
selection is refused before any byte moves; traversal paths and bad repo ids
are refused; the disk guard refuses and leaves nothing behind; a file already
proven on disk is reused and NO registry row is written) plus the existing
`backend/tests/local/fresh-install.test.ts`,
`backend/tests/local/hf-artifacts.test.ts` and
`backend/tests/server/model-companion-route.test.ts`.

## Amendment — 2026-12-13: the Strata engine serves DEDICATED packs only; the generic GGUF routes are RETIRED

An Ornith-1.5-35B-Q4_K_M launch through `gguf-inplace` was stopped by
ADR-0055's host-RAM guard (355 MiB free against the 1024 MiB floor): that
route keeps ALL expert weights resident in host RAM — 18.66 GiB for this file —
and `--vram-reserve-mib` is a dead flag on the Qwen build, so the one lever the
console offered could not move the number. The route also duplicated the
PolyStrata engine's mission (its serve gate covers `qwen35moe` / `qwen4exp`),
and `gguf-pack` duplicated it a second time through a repack nobody wants to
babysit. A Strata card must mean "the engine's own pack".

- **Two kinds, two adapters.** `StrataLayoutKind` is `ready-pack | shape-pack`;
  `STRATA_ADAPTERS` has exactly those rows; `adapters/inplace.ts` and
  `adapters/packed.ts` are deleted along with `family-arches.ts` (the
  architecture hint existed only to match a loose GGUF). `layoutKindFor` maps
  any other kind — or no family — to `undefined`.
- **The refusal is BY NAME, and FIRST.** `resolveStrataLayout` answers
  `code: 'dedicated-pack-required'` with one sentence naming the PolyStrata
  engine / llama.cpp BEFORE the workspace check, so the console translates the
  code (`engineVerdictDedicatedPack`) instead of sending the operator to repair
  an install that is not the problem. `serves()` and `build()` answer the same
  prose; the refusal carries no `buildable` and no `part` — no pack is offered,
  and no install row is blamed, for a file this engine will not launch.
- **Matching is the PINNED FILE NAME only.** `catalogFamilyFor` compares the
  lowercased basename with the catalog's own file list. There is deliberately
  no architecture fallback: one would silently re-create the retired route for
  any GGUF whose header looks familiar.
- **The market is dedicated packs only.** `strata-index.ts` drops every generic
  row; the five families left are NVFP4 (ready-pack) and the four shape packs
  (Qwen4-35B-A3B, Hy4-Flash, Inkling-2-Mini, Ling-3.2-Air). A hub tree that
  ships a FINISHED ready pack is still recognised by its completion marker
  (`hubNativePackMarker` = `pack/native_experts.txt`), and `looksLikePack` still
  requires that marker, so a half-built pack never matches.
- **No packer.** `build()` no longer packs weights: the only builds left are
  the two derived inputs the dedicated layouts read — a shape family's
  tokenizer (`strata_tokenizer.py`; its files carry no vocabulary) and the
  ready-made layout's MTP draft layer chain. `buildable` / `preparable` still
  flow through `local/build-jobs.ts` (no port, no adoption, one active build
  per model+engine), and a finished build still calls `rescanModelMeta`, so an
  engine flips to usable with no restart.
- **The console loses the pack vocabulary too.** With no engine declaring
  `gguf-pack` any more (PolyStrata and Magnitude read GGUFs in place), that
  variant and its `packArgs` / `packProfile` fields are deleted from
  `EngineCatalogLayout` and the console's mirror, together with the catalog's
  pack-args layout label (`catalogLayoutPack`). `gguf-inplace` stays — it is
  the kind those engines still declare. `META_SCAN_VERSION` 19 re-derives
  cached rows once, so a stored `serves: true` or an offered pack build for a
  generic GGUF disappears at boot.

Regression surface: `plugins/strata-engine/tests/strata-runtime.test.ts` (a
generic GGUF is refused by name whatever its header says; the build path
refuses it too), `strata-index.test.ts` (only the dedicated families; a family
whose copy promises pictures ships the projector) and `strata-adapters.test.ts`
(no retired kind row; a file no family pins answers the static default, never a
kind).

## Amendment — 2026-12-14: engine HTTP limits are checked before the local dial

The official llm.asm native server exposes a narrower text HTTP surface than
the generic `openai-chat` wire. It may parse a request successfully while
ignoring tools or unsupported sampling controls. ADR-0033 requires a visible
refusal rather than an apparently successful lossy call.

An optional `EngineRuntime.validateRequest(CanonicalRequest)` returns a refusal
as data (`parameter`, `reason`) or `null`. The shared local-provider translation
step invokes it on both buffered and streaming requests, even when the served-ID
cache is populated or there is no `resolveModelId` hook. Core wraps a refusal in
`IrUnsupportedError`; each surface renders its own `400 unsupported_parameter`
envelope. No engine name enters the dialer, and packages import no core
implementation. Engines without the hook are unchanged.

The existing `tune.candidates` seam is now consumed by the scheduler: candidate
patches must survive the engine's normalizer, are launched and measured as
transient settings, and only the winning patch is persisted. `unsupportedReason`
is refused before a job starts; engines without a custom declaration retain
the default context/resource grid. Official llm.asm proposes FP16 and FP32 KV
launches rather than assigning an unmeasured speed to either precision.

### Amendment 2026-12-14 — source identity and build hosts

`ResolvedRelease.kind: source` propagates through availability without changing
the full pinned tag; the console labels it as a source version and abbreviates
its display only. Package assets may declare translated `description` guidance.
As of 2026-12-15 the official llm.asm integration is scoped to native Linux
installation/serving and a separate UEFI ISO CLI. The Windows/WSL compilation
entry was withdrawn; SSH deployment is deferred. Core has no vendor-specific
execution branches.

### Amendment 2026-12-15 — package-owned function-tool endpoint

`validateRequest` may await endpoint capability checks and receives the live
run id/base and model facts. Core awaits it on both execution paths, including
cached served-id resolution. The llm.asm Qwen3 package owns a tool-template HTTP
adapter over its official raw completion endpoint; core performs no markup
recovery or vendor branching. Its primary process owns the native server and
queries its readiness. Existing native-only runs never gain tool support merely
because a package was upgraded: the adapter endpoint must attest capability.
Function definitions/history and tool results cross the normal canonical wire.
Strict constrained schemas and other unsupported semantics are refused.

### Amendment 2026-12-15 — engine-owned resource estimate

An optional estimateResources hook returns a package-owned VRAM byte budget
and translated qualification. The plan route validates finite positive bytes
and fails soft when estimation is unavailable. Engine-placed plans pass through
the physical file_type fact as the launch does. The console renders this budget
separately from measured speed; it never borrows a gateway placement formula.
llm.asm uses its pinned vram-plan CLI for Qwen3 and Qwen3.5 dense/MoE weight,
KV and recurrent-state bytes, checking that the reported weight layout matches
the selected backend instead of accepting a packed-tensor approximation,
with a bounded process timeout and bounded cache keyed by file stamp/context/KV.
Scratch allocations and driver overhead remain explicitly excluded. Unspecified
GPU selection resolves accessible device nodes in host PCI order in the package.
The hook receives the plan's resolved machine facts (`EngineProfileWhere`:
detected VRAM, total and available RAM) plus the resolved context length.
PolyStrata computes the vendor `setup.py` model from catalog fields generated
from the vendor family tables: VRAM is `vram_beside_gb` plus the context rows
past 32K, the GPU image encoder and the decimal GB of routed experts the card
holds; RAM is only the experts the card cannot hold (OS file cache). That
residual is also declared as `ramResident` (fit checked against the free budget
with the vendor's 2 GiB slack), so a shortfall warns before launch that experts
stream off the drive. A served GGUF outside the catalog (a local fine-tune or
another maker's quant) is measured from its own header by the package —
routed-expert tensor bytes summed across every split shard, unknown expert
geometry refusing the estimate — and borrows `vram_beside_gb` plus the family
context-row/vision fields from the nearest catalog size of the same
architecture; the budget formula and slack are unchanged, and the header
measurement never changes launch/profile resolution.
Strata projects its four dedicated shape-pack families (`qwen4-35b-a3b`,
`hy4-flash`, `inkling-2-mini`, `ling-3.2-air`) in pure TypeScript from the
vendor's CUDA fit formulas (the Ling-3.2-Air per-rank expert table is embedded
in the plugin; the runtime never reads the vendor tree): VRAM is the vendor's
occupancy (weights / PLE / Engram, KV and recurrent state, working set and the
routed experts the card holds) capped by the card, and RAM is the host-side
resident need (PLE / Engram tables, experts the card cannot hold, vision / host
cache), excluding OS and driver reserves and runtime scratch. The shape fit's
host residual is also declared as `ramResident` (fit checked against the free
budget after the resource switch's RAM keep), so a shortfall warns before
launch. The figures are a pre-start estimate, never a live reading. Ready-made
packs have no shape fit and keep their pack-header declaration.

The package selects tool dialects from architecture metadata, independent of
filename and parameter count: Qwen3 JSON blocks versus Qwen3.5 native XML
function/parameter blocks. The running endpoint must attest the matching dialect.
XML parameters use their declared schema types; ambiguous top-level string
unions and unrepresentable history delimiters are refused, never guessed.

The llm.asm package explicitly declares default temperature 0 (greedy), applied
only when absent/null in its HTTP adapter on all backend families. Explicit
client values are preserved. Core and Playground do not inject this vendor
default. Benchmark guidance states temperature 0 so its measurements are not
presented as predictions for other sampling settings.

The package may expose defaultTemperature as a per-model engine profile field.
Changes apply on restart; explicit per-request values win. A primary spawn spec
can declare requestDefaults.temperature, which the supervisor validates as a
finite number and snapshots on the run when it spawns. The runs API returns this
snapshot unchanged, including after adoption; absence means unknown. Playground
displays the live snapshot as inheritance guidance and never injects it into the
request. It must not infer a live default from a newly edited profile.
