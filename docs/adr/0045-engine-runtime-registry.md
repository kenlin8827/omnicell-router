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
| `runner.ts` | `const isStrata = engine.id === 'strata'`, a profile preflight, a placement bypass, `launchLegs` returning a Strata argv, `visionPort` reserved up front, `servedNameFor` reading `model.strata.modelName` |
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
  accepts: { ngl; threads; flashAttn; kv; reasoning };  // which shared controls apply
  serves(input): EngineServeVerdict;     // can you load THIS file, and if not why
  resolveCtx?(input): number;            // engine-owned placement only
  legs(facts, services): Promise<EngineLeg[] | { error }>;  // what we spawn
  profile?: EngineProfileSpec;           // what the operator must supply
}
```

`EngineLeg` is `{ key, cmd, args, cwd, aux, name?, port? }`. The engine leg is
`aux: false`; a sidecar is `aux: true`, gets its own allocated port through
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
  spawns `legs()`. `launchLegs` is async because a runtime may allocate ports.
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
| argv + sidecars | `runtime.legs()` | `startLocalRun` spawns what it gets |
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

The general rule this yields: **`legs()` spawns whatever exposes the endpoint the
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
per-launch (`kv`, `maxContext`). An empty record is the normal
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
  everything else here: it returns legs exactly as `legs()` does, minus ports
  — a build serves nothing. Strata's build is ONE leg:
  `python tools/iq_pack.py --gguf <shard 1> --out packs/<model-folder-lower>`.
- **A build is NOT a run** (`local/build-jobs.ts`): no port, no health probe,
  no adoption, no restart budget. Legs spawn in order, output streams into a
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
  `mtp`/`mmproj` escape hatches and the launch tuning (`kv`, `maxContext`).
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

- **Two directories, both under the gateway home.** `<ocrHome>/strata/runtime`
  is the control bundle (`serve/server.py` and the Python it ships).
  `<ocrHome>/strata/data` holds `packs/`, `models/` and `mtp/`, and is created
  when a launch needs it. Generated configs stay in `<ocrHome>/strata/configs`.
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
  not `dflash2` or `off` and `<ocrHome>/strata/data/mtp/rt` exists. An
  own-path (`gguf-inplace`) family has no such folder: its depth comes from the
  catalog's `--mtp N` (drafted from the block inside the file), and `off`
  withholds it there too — the spec switch answers the same question. "Drafting: MTP (the DFlash2 drafter
  isn't downloaded yet)" is that choice, not the refusal.
- **The DFlash2 drafter is fetched from the engines page, never at start.**
  The Strata card runs the control bundle's `strata drafting fetch` into
  `<ocrHome>/strata/data`. `HF_ENDPOINT` is the mirror saved on local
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
  unpacked into `strata/runtime`. The engine archive still installs on its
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
  speculative draft head, a vision leg), never mechanisms: the run console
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
  stays possible. Strata's `maxContext` is a select over `CTX_LADDER` (the
  same ladder the run page's ctx picker shows — one source, one climb).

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
the engine accepts stays in the list. Detect records what is on disk; it does not remove a choice. "No longer usable" is a PROFILE fact, never a scan fact: a `draft-*` type that needs a GGUF but has none on the profile is dropped, and a type this build does not offer is dropped — a draft GGUF kept outside the models root (a shared drafts folder, a hand-typed path) and a Strata mode whose layer has not been fetched yet both survive, because the picker's on-disk list answers what to OFFER, not what to keep. The vision projector path is stored on that model's profile for this engine, edited under the vision switch; empty discovers one beside the model file or under the data models directory. The first time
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
| signed feed (`strata-feed.json`, Ed25519 `.sig`) | release assets | models ADDED after a release; the `models` member is EMPTY today |
| the release's own tables (`FAMILIES`, `OWN_PATH_FAMILIES`, `MODELS`, `HF_REVISIONS`, `REPO_PINS`, `REV_PINS`) | `setup.py` in the installed control bundle | the official list every Strata install offers |

`EngineRuntime.catalog?()` is the extension point (the sixth seam of §5), and
`backend/src/local/strata-catalog.ts` answers it by EXECUTING the installed
bundle with the bundle's own interpreter. Nothing is restated in TypeScript:
file names come from `model_file`/`model_quant`, the shard count from
`model_shards`, the commit from `model_hf`, the digests from `REPO_PINS` /
`REV_PINS`. The answer is cached under the bundle's signature (mtime + size of
`setup.py` / `VERSION`) AND the machine facts the fit verdict was computed from,
with one asymmetry: a SUCCESS stays valid until the bundle changes, while a
FAILURE is re-tried after a minute — the extraction has a 60 s ceiling, so one
timeout on a loaded machine would otherwise pin "no catalog" for that engine
until the operator reinstalled it.
in a small bounded map — a single slot thrashed: a launch or pack resolves the
model's family with no machine (`catalogFamilyFor`) while the console reads with
this host's numbers, so one slot re-ran the interpreter on every console visit
that followed an install. A vendor release re-reads; nothing else pays.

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

- **A build is a sequence with per-step completion tests.** `EngineLeg` gained
  `skipIf?: () => boolean` (evaluated immediately before the spawn) and
  `env?: Record<string, string>`; `executeLegs` runs the chain in order and logs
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
  without those tools yields no draft legs at all. The layer belongs to the
  Flash-Next families only — an own-path family (`qwen36`) drafts from the MTP
  block inside its own file, so the chain is not offered for it at all (it would
  spend ~5 GB on a drafter the launch never reads). A build whose every step is
  already satisfied refuses with `code: 'nothing-to-do'`, which the caller reads
  as "no work" rather than a failure, so no toast promises a preparation that
  will not happen.
- **A catalog entry carries what it NEEDS, and the gateway decides.** A model
  now declares `requires?: string[]` (the machine vocabulary target
  recommendation already uses: `nvidia`) and `minEngine` was already declared;
  `catalogModelGate()` resolves both against this host and the INSTALLED engine,
  the catalog read annotates the blocked rows (`gates`), and the download route
  refuses with `409 catalog-not-installable`. An unknown requirement token fails
  CLOSED — the field exists because the model breaks without it. This is the
  129 GB download that an AMD box or an outdated engine would otherwise refuse
  only at launch.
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

The regression surface is `backend/tests/local/strata-catalog.test.ts` (pins kept, unpinned files dropped, repeated vendor shard lists collapsed, ready-pack
roles kept, the anchor and `requires`), `backend/tests/local/strata-runtime.test.ts`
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
  `<ocrHome>/strata/runtime`. `hoistSingleRoot()` unwraps a sole directory only
  when it carries a bundle marker (`serve/`, `BUNDLE.json`, `VERSION`), so an
  archive that is already rooted is untouched.
- **Relative symlinks are relative to the LINK.** The shipped Python runtime is
  reached through `bin/python3 -> python3.12`; resolving that target against the
  archive root rewrote it to `../../python3.12` and no run could start on Linux
  or macOS. `extractTarGz` now keeps the link text, refuses absolute targets and
  any that escape the destination (skipped, never fatal).
- **Engine first, then catalog.** The catalog is read OUT of the installed
  engine bundle, so a machine without the engine has nothing to read:
  `/catalog` answers `catalog: null` with "install <engine> first", and
  `/catalog/download` answers `409 engine-not-installed` (it used to say "this
  engine ships no model catalog"). A target whose `requires` the dependency probe
  reports missing is refused with `409 target-requirements-unmet` before the
  transfer, and the console disables that chip with the missing runtime named —
  a probe that never ran stays permissive (offline machines keep working).
- **Space is checked before bytes move.** `downloadCatalogModel` compares the
  bytes it still has to write (files already on disk or in the content index are
  not counted, so a resume is not refused) plus 1 GiB of headroom against the
  free space of the models volume, and answers `insufficient-disk` naming both
  numbers. An unpack failure that is really a Windows path-length problem gets
  the vendor's own advice appended (point `OCR_HOME` at a shorter folder).

`backend/tests/local/fresh-install.test.ts` proves the whole path against a
stubbed release: asset names in, engine installed, front-end hoisted into
`<ocrHome>/strata/runtime`, and a launch resolving its workspace + interpreter
with only the PACK named as missing.


The tab lists each family as a COLLAPSED accordion row (title · by · variant
count · size range · readiness), and families expand INDEPENDENTLY — several may
be open at once. Single-open was implemented and REVERTED: it is tidier on paper
(the collapsed headers already carry each family's size range, so an expansion
only means "I am picking a size in this family"), but the first click under an
open body collapses it while the clicked one expands, so every header BELOW the
pointer moves. On this page that read as the list jumping, which is worse than
the extra height it saved — a reference table must not move under the cursor.
Collapsed is the default and nothing is persisted. The indicator LEADS the row
(chevron, accent when open) — on a collapsed accordion the left edge is where the
eye looks for "there is more" — and the right end carries the numbers instead of
a second arrow. Expanded bodies are plain rows inside the card, never a second
nested card: the body already is the container, and a row with its own border
reads as a floating box.

A size row carries the three figures an operator actually compares as
MICRO-BADGES on the name line, each with its icon (download · RAM · VRAM) so the
column reads without labels: download bytes, the engine's planned system RAM,
and the VRAM this size would occupy on THIS machine. The last one is the
engine's own placement (`gpu_fit.fit`), not a gateway estimate: the console
sends the detected `ramGb`/`vramGb`, the bundle computes `vram_use_gb` and its
`fits` / `tight` / `spills` verdict, and a `spills` verdict (part of the experts
read from the SSD) adds an amber warning chip. The machine is part of the catalog
cache key, so a memory upgrade re-reads instead of serving the old verdict. The
NEED fed to `fit()` is the vendor's memory figure — Gyro's total (`mem_total` +
`ram_gb`), else the experts' bytes (`arena_gb`), else the plan — never the
download size: a Flash-Next download carries the 28.8 GB n-gram table that is
read from the SSD per token and never resident, so the download as the need
marked every size `spills` on a machine the vendor says fits.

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
