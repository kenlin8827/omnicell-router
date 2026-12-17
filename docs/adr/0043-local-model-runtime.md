# ADR-0043 — Local Model Runtime: Download Integrity, Layered Planning, Run Ownership

- Status: Accepted (implemented)
- Date: 2026-11-26

## Context

The Local Models console could already install engines and download or import
GGUF files, but the loop stopped there: nothing could RUN a model, and three
latent defects sat under the part that existed.

- **Gated downloads silently failed.** The HuggingFace token the operator saves
  in Local Settings never reached the download path, so a gated repo answered
  401 no matter what was configured. The download also carried no integrity
  check — a truncated file looked installed until something tried to read it.
- **An engine was one install.** llama.cpp ships per-accelerator builds (CPU /
  Vulkan / CUDA), and the store kept a single record per engine id, so
  installing the Vulkan build evicted the CPU build. The run page asks the
  operator to pick the engine at launch time, which is meaningless when only
  one build can exist at a time.
- **Nothing knew what a file was.** The registry stored name/size/repo only, so
  no layer planning, no engine-support badge and no context ladder were
  possible — everything llama.cpp needs (`-ngl`, `-c`) would have been a guess.

This record closes the loop (download → import → plan → run) and fixes the
three defects underneath it.

## Decision

### 1. Downloads authenticate through the settings chain and verify integrity

Every HuggingFace request — search, file listing, and the model download
itself — resolves its token through `resolveHfToken()` (console setting →
environment → none), the same chain the settings page tests. A gated repo
therefore works exactly when the operator saved a working token; there is no
second credential surface.

The download route takes `size` + `sha256` (hex-64 validated) from the caller —
the marketplace page passes the values the HF API declared for the file — and
verifies the staged bytes before the model is registered. A mismatch fails the
transfer and keeps the partial file out of the registry; import of a local file
is byte-neutral and skips the check (the operator IS the source).

The two metadata reads (`searchHfModels`, `fetchHfModelFiles`) pass through an
in-memory read-through window in `backend/src/local/hf.ts`: a search answer
lives 60 s, a repo tree 10 min, keyed by the full request URL (the mirror in
effect is part of the key) and bounded to 200 entries with least-recently-read
eviction. The marketplace probes every curated repo on each visit, so without
the window that is a dozen Hub requests per navigation against an anonymous
quota. Only successful reads are cached — saving a token, or retrying after a
429, reaches the Hub on the very next call. The window is process-local:
restarting the gateway is the fresh-start contract.

### 2. One engine, many build targets — the state key is `engine:target`

Engine install state is keyed by `engineInstallKey(engineId, target)` and the
install dir is `engines/<id>/<version>-<target>`, so the CPU and Vulkan builds
of llama.cpp coexist and are uninstalled independently (DELETE carries a
mandatory `?target=`). A transfer side is `engine:<id>:<target|auto>` — `auto`
only while the resolver has not picked a concrete target yet. A legacy
single-target record normalizes on READ (its target is inferred from the
layout); no write path emits the old shape again.

The run page's engine picker lists one row per installed `(engine, target)`
pair — runtime engine selection is the pair, never the bare engine id.

Concurrency is scoped by TRANSFER KEY and by DESTINATION, never by page. `liveTransfers`
(the gateway's cancel registry) is keyed by side and `withAssetLock` by the final
file or install directory, so two engine builds, two model files of one repo,
and a front-end beside a shape engine all transfer side by side — each with its
own progress, cancel and `.part`. The console may therefore grey only the
control that OWNS a live side (the card whose `engine:<id>:*` / `asset:<id>:*`
row is active); a global "one transfer at a time" switch on the engines page was
drift, not a contract, and it made the operator wait through serialised
gigabytes for no reason the gateway had.

Which targets a release ACTUALLY ships is a runtime fact, not catalog
knowledge: `GET /engines/availability` resolves each engine's current release
(cached 10 min) and answers per-target availability through the same
`matchAssets` the installer uses, so the console disables a chip whose asset
the release does not carry instead of failing the install click. The probe
fails soft — an offline machine keeps every chip enabled. (This is where the
Strata CUDA tail `cuda-<variant>` lives: asset `…-cuda-cuda13.tar.gz` answers
target `cuda13`; hip/sycl/metal tails equal the target id.)

llama.cpp's release walk counts a release only when it ships a
`llama-<tag>-bin-*` asset: the stable `v*` tags carry ONLY a
`nightly-tag.txt` pointer file and sit at the TOP of the release list the day
they ship, so an "any asset at all" rule resolves to the pointer release and
reports every build target unavailable (the v1.1.0 incident, 2026-11-26).
`listTags` applies the same filter, so the version picker never offers a tag
no target could install from.

Strata's release channel needs the same discipline for a different reason:
since v0.2.27 an app release carries the installers and the control bundle only.
Engine archives stay pinned to the release that built
them (general `strata-engine` 0.1.73 on v0.2.25, the Qwen4 `strata-q4-lite`
family on v0.2.26, `strata-hy4` on v0.2.21), so resolving `/releases/latest`
and matching THAT release's asset names reports every target unavailable (the
v0.2.27 incident, 2026-12-05). `resolveRelease` therefore reads the generated
archive table (`strata-assets.ts`, ADR-0045) — one row per installable archive
with its OWN tag, size and sha256 — and builds the release from its
`engine` plus `control` rows: the display tag is the newest front-end release,
every row keeps its own URL in `ResolvedRelease.assetUrls` and its digest in
`ResolvedRelease.digests`, so the installer never guesses
`releases/download/<tag>/<asset>` and never installs unverified bytes. There is
no runtime release walk to fall back to: the table is regenerated from the
GitHub releases API (`plugins/strata-engine/gen-catalog.ts --write`) instead, so an
install reads no network at all. The control bundle is versioned independently
of the engine (0.1.75.2 next to 0.1.73), so its companion lookup takes an exact
engine-version archive when the release has one and the newest matching
front-end otherwise.

### 2a. Updating is reinstalling, and an upgrade reclaims what it replaces

There is no separate update endpoint and no version pin to move: an update is
the SAME install call for an existing `(engine, target)`, which resolves the
current release and unpacks into the version-scoped directory.

That makes upgrade detection a pure comparison of two values the console
already receives — the version on the install record, and the version the
current release would install for that target
(`availability.targets[target].version`, falling back to the release tag). The
comparison MUST read the per-target version and never the tag alone: for
llama.cpp they coincide, but for Strata the tag (`v0.2.22`) and the engine
version parsed out of the asset name (`0.1.69`) are different strings, and
comparing a record against the tag would report every Strata install as
outdated forever. Updates are offered per INSTALL, not per card — one target can
be current while another lags behind.

Because the state key is `engine:target`, the record is the only pointer to a
version directory: overwriting it makes the outgoing directory unreachable.
`installEngine` therefore reports `supersededDir` (present only when the
directory still exists) and the install ROUTE deletes it — after the new record
is durable, and only when no run pins a binary inside it (`runs.json` records
the absolute binary path; a live engine's binary must not vanish under it).
The installer stays run-agnostic; a directory kept because of a live run is
only wasted disk, never a broken install, since the record already points at the
new build. The sweep runs before the install result is emitted, so the refresh
that result triggers can never render a row for a version already gone.

The same rule now guards the EXPLICIT uninstall (`DELETE /engines/:id?target=`):
a build with a run in `starting` / `ready` / `stopping` is refused with
`409 engine-in-use` instead of being deleted under a process that is still
serving from it. The test is liveness, not record existence — a stopped or
failed record cannot be using the build, and refusing it would dead-end the
operator ("stop the model, click uninstall, still in use"). The upgrade sweep
stays stricter on purpose: it keeps a merely recorded build, because a crash
restart may still want it.

### 3. Model identity is the GGUF header, cached on the registry row

`readGgufMeta` (`backend/src/local/gguf.ts`) scans at most 16 MB of the file
head, collects scalar metadata kv pairs (arrays are skipped, values are never
materialized), and stops early at the first `tokenizer.*` key — everything the
planner needs sits before it. v2 and v3 headers both parse.

`listInstalledModels` lazily scans each un-annotated file once and writes the
result back onto the registry row (`InstalledModelMeta`: arch / layers / maxCtx
/ experts / heads / kvHeads / headDim / embedding). From the arch,
`engineSupportFor` derives the two badge axes the console renders:

- `runnable` — the engines that can serve this file (a GGUF → `['llamacpp']`).
- informational `moe` / `strataFamily` — MoE architectures, and within them the
  curated families Strata's own control plane serves (see §6).

The badge is a READ of the file, never a guess from the filename.

### 4. The placement plan is the launch truth

`planPlacement` (`backend/src/local/plan.ts`) is consulted by BOTH the `/plan`
preview route and `startLocalRun` — the numbers the console shows are the
numbers the runner passes, because they come from the same call:

- `ctx 0` in the run options resolves to `autoCtx` (the largest lossless rung
  of the 8K–131072 ladder that fits the memory budget);
- `ngl -1` resolves to `nglForPlan` — every layer when the plan fits VRAM
  (llama.cpp's `999` spelling), otherwise the planner's layer count.

Layered execution IS llama.cpp's `-ngl N`: N layers in VRAM, the rest carried
by RAM, and whatever exceeds the RAM budget streams from disk (mmap). The
planner budgets VRAM at 92% of the detected total minus a 400 MB runtime
reserve, keeps 4 GB of RAM for the system, and estimates KV-cache geometry
from the GGUF header (`heads`/`kvHeads`/`headDim`, F16 = 2 bytes/elem, Q8_0 =
1.125). The speed estimate is a bandwidth model (VRAM ≈ 250, RAM ≈ 110, disk ≈
50 GB/s) — a display figure, never a gate.

The same `/plan` response carries a machine snapshot (GPU names, total and free
VRAM, total and free RAM) for the run console's "this computer" card. It rides
the 60-second detect cache (§7) and does not enter `planPlacement`. Free memory
below the estimate is a warning on the start button, never a new `-ngl` or `ctx`.

### 5. Run ownership mirrors the mihomo sidecar doctrine (ADR-0022)

A RUN is one launched `llama-server` process serving one registry model over
its OpenAI-compatible API. Runs persist as `<ocrHome>/engines/runs.json`, so a
restart never loses sight of a live server:

- A run THIS gateway spawned is bound to the gateway's lifetime —
  `stopSpawnedLocalRunsSync` kills it on `process.on('exit')`, the same
  doctrine as `stopSpawnedMihomoSync`.
- On boot, `restoreLocalRuns` ADOPTS a survivor on the strength of its pid plus
  the command-line identity check (the 2026-11-29 amendment below): a
  process-level survivor is a running engine, and a boot-time health
  probe cannot prove it stopped working. The record re-enters `starting`
  (the readiness poll resumes, the ready-timeout hang guard watches the
  window, and the log ring replays the snapshot the previous process flushed
  — lines still waiting on the debounce are gone, and the adopted process
  contributes no new engine stdout) and closes every record whose process is
  gone as `gateway-restarted`. The boot probe used to be the adoption gate,
  and it was the bug: llama-server answers `/health` 503 while loading and
  Strata's server.py does not bind its port before the engine is `READY`
  (ADR-0045 §12), so a gateway that died mid-load tombstoned a server that
  came up minutes later. Rows an OLDER sweep closed too early stay
  self-healing: the console's runs-list poll re-probes
  `gateway-restarted` rows whose pid still answers, throttled per id
  (`LOCAL_RUN_READOPT_INTERVAL_MS` = 30 s), and re-adopts a healthy one
  (`re-adopted` log line) instead of leaving it one boot away from being
  ignored forever.
- `starting` → `ready` migrates on the first healthy poll (`/health`, 503 =
  still loading, `/v1/models` as fallback); a run still loading after
  `LOCAL_RUN_READY_TIMEOUT_MS` (10 min) is killed and marked failed — a wedged
  load is not a server.
- Crash auto-restart is bounded (`LOCAL_RUN_MAX_RESTARTS` = 3 per
  `LOCAL_RUN_RESTART_WINDOW_MS` = 5 min, the counter resets after stable
  serving), and only when the run asked for it. A restart re-triggers the readiness
  window (`startedAt` = now, `readyAt` cleared): the 10-minute load guard
  measures from the NEW load, or a model that had served for hours before
  crashing would be killed as "load timed out" the moment it came back.
  Amendment (2026-12-17): an unexpected exit is any exit the operator did not
  request — `stopLocalRun` closes the row `stopping` before killing, so even
  exit code 0 from a serving process is a crash for restart purposes. An
  adopted survivor has no child handle a gateway can wait on, so
  `listLocalRuns()` polls its pid and feeds its death into the SAME
  crash-restart policy instead of silently closing the row. A pending respawn
  timer is cancelled by stop/delete/gateway teardown, and the dead pid is
  cleared before respawning so a recycled pid is never acted on. When an
  engine is a process wrapper (the llm.asm adapter), the wrapper is the watched
  child: it propagates its engine's failure as a nonzero exit, stops its
  engine's whole process group (backend workers included) during cleanup, and
  survives a second termination signal while cleaning up.

Ports allocate from `DEFAULT_LOCAL_RUN_PORT` (4800) upward through a
`net.createServer` probe — never a fixed port, never a random one the console
cannot predict. Process output lands in a per-run ring
(`MIHOMO_LOG_RING_CAPACITY`) the run-log drawer polls. The same ring is
snapshotted to `<ocrHome>/engines/run-logs/<id>.json` — gateway lines flush
immediately, engine output flushes on a short debounce and every 25 lines —
so a failed launch still has its transcript after a gateway restart. Prune
and delete remove the file with the record. The snapshot is the ring, not an
archive: still 500 lines, still dropped with the run. Launches pass `-lv 4`:
recent llama.cpp builds print the device enumeration and the per-device
memory breakdown only at that verbosity, and those lines are how the log
drawer proves the layers actually landed on the GPU the plan chose.

Retention is automatic, because none of those bounds is about the number of
RUNS (amended 2026-11-28). A ring is a few hundred KB at worst and a file under
a megabyte, but both used to live forever: `logs` held one ring per run id ever
polled, and the snapshot directory grew with every launch. `sweepRunLogs` now
keeps the newest `LOCAL_RUN_LOG_KEEP_RUNS` (30) ENDED runs plus every serving
one, and runs at boot, when a run ends, and on prune; the sweep drops the ring
and the file TOGETHER, and a file whose record is gone is an orphan and goes
with them. Only files this module mints are candidates — an unexpected name in
`run-logs/` is never deleted. The run RECORD is not part of the window: it is
the console's history (a few hundred bytes, cleared explicitly by prune /
delete), and a transcript that aged out reads as empty rather than as a lie.

An explicit per-run CLEAR (amended 2026-12-10) applies the same two-part rule
on demand: the ring and the snapshot go TOGETHER, while the run record and its
counters stay and the engine keeps running (a live run starts a fresh ring on
its next line). It is confirmed in the console because the snapshot is the
only forensic copy of a failed launch — after a clear, a restart cannot replay
that transcript.
Build jobs carry the same discipline inside their own registry: finished jobs
beyond `FINISHED_JOBS_KEPT` lose both the job entry and its ring when the next
job finishes, instead of being hidden by a list filter that never freed them.
Download staging gets the same treatment from the asset layer: an interrupted
transfer's `.part` is kept for the next click, so `part-sweep.ts` reclaims the
ones nothing will retry (boot + hourly, 7-day window; the contract lives in
ADR-0022).

### 6. llama.cpp is the only *unconditional* run target; Strata needs a profile

> **AMENDED by ADR-0044 §4.** The rule below is preserved for every engine whose
> launch spec the gateway can derive from the file alone. Strata's launch inputs
> (pack / PLE table / MTP draft head / expert profile) cannot be derived from a
> GGUF header, so Strata became a real run target the moment the operator could
> supply them as a profile on the model record. The invariant that survives
> verbatim: **a badge is never a launch path** — `strataFamily` alone still
> launches nothing, and `engine-cannot-serve` still refuses when the profile is
> missing, naming that as the missing piece.

Strata's control plane serves only its own curated MoE families — it cannot
load an arbitrary GGUF — so `startLocalRun` originally answered
`engine-cannot-serve` for the `strata` engine with that explanation, and the
console greyed it out of the engine picker. Strata stays installable (the
operator may want the app itself) and the informational `strataFamily` badge
tells the operator when a downloaded MoE model ALSO fits the Strata app. A badge
is never a launch path.

### 7. Detection is cached; planning never re-probes the hardware

The `/plan` route caches the dependency-detect report (GPU/VRAM enumeration)
for 60 seconds — the panel re-asks on every option change, and a PCIe probe
per keystroke-debounce is waste. `startLocalRun` detects fresh: the launch is
the moment the numbers must be true.

## Consequences

- The loop closes: market download (gated included) / file import → badge →
  automatic-layer-plan preview → launch → endpoint → logs, all against one
  registry.
- CPU-only and GPU-backed installs coexist, and the operator picks the build
  per launch — the same model can run on either without reinstalling anything.
- An installed build never silently goes stale: the console compares it against
  what the current release ships for that same target and offers the update in
  place, and taking it reclaims the replaced version instead of leaving an
  unreachable directory behind.
- The plan the operator reads IS the launch configuration; a discrepancy
  between preview and process arguments is a bug by definition.
- A gateway restart never orphans a server it started, and never kills a
  server it merely adopted.
- Strata can never half-work: it is either the Strata app serving its own
  families, or it is not a run target.

## Amendment — 2026-11-26: resource mode and the machine panel

- The planner takes one more input, `headroom` (default true): the run
  console's resource switch ("leave room" vs "full performance") picks between
  two budget constant pairs declared once in `plan.ts` (VRAM ratio 0.92/0.97,
  RAM reserve 4/2 GiB). The launch path threads the same value, so the preview
  bars and the spawned `-ngl` never disagree. An engine-owned placement ignores
  it — the console offers no resource switch there.
- The plan response also carries the machine facts the console's "this
  computer" card reads (`gpus`, `vramFreeMb`, `ramFreeBytes`), the
  backend-owned `ctxLadder` the ctx picker renders (no frontend twin), and the
  plan's `ramReserveBytes`, so no detail string hardcodes the reserve figure.

Amendment 2026-11-29: **a pid this process did not observe running is not proof of identity.**

A survivor is adopted on its pid, and `stop` kills by pid (`taskkill /F /T` on Windows).
Both are unsafe against **pid recycling**: the engine died while the gateway was down
(or its exit went unobserved — a hitched `children` entry), the OS handed that pid to an
unrelated program, and the record kept pointing at it. Adopting it makes the console
claim a stranger's process; stopping it takes the stranger's whole tree down.

The rule is one identity check, used everywhere a recorded pid is acted on
(`pidLooksLikeOurEngine`):

- The command line must name one of our engines (`llama-server` / `strata` /
  `serve/server.py`). `true` = act, `false` = do not act, `null` (the OS could not
  answer) = do not act.
- The ONLY exemption is a child Node still reports as RUNNING (`exitCode == null` and
  not killed): a live child holds its pid, so no check is needed. The mere presence of a
  `children` entry proves nothing — that is precisely the stale-handle case.
- On refusal the record is closed WITHOUT killing and its `pid` is cleared, so no later
  action can reach a stranger. The boot sweep/log says why (a reused pid, or an
  unreadable command line).
- The readopt window applies the same check before re-adopting a `gateway-restarted`
  row: a healthy dial alone is not identity (a stranger can answer that port).

Pinned by `backend/tests/local/runner.test.ts` ("a RECYCLED pid is not adopted…",
"stop leaves a recycled pid alone…"), whose fake children now model the exit nobody saw.

## Amendment — 2026-12-04: the market's egress is the operator's choice

The market's network plane had one silent default: direct. That is wrong wherever the
hub (or GitHub, for engine assets) is not reachable directly — the only workaround was
`HF_ENDPOINT`, and a mirror changes the HOST, never the route, so an operator behind a
required proxy could not get a model at all through the console.

`local-settings.json` now carries `egress: 'direct' | 'proxy'` (`direct` stored by
ABSENCE — one spelling of the default), and ONE transport resolves it
(`local/transport.ts`): `direct` hands the request to the runtime's own fetch, `proxy`
dials the operator's effective outbound endpoint (the same `egressEndpointUrl()` the
plugin market uses — `proxy.url` in manual mode, the Clash mixed port in mihomo mode).
`proxy` with no usable endpoint REFUSES with a named fix instead of falling back to
direct: a silent direct dial is exactly the leak the switch exists to prevent.

The side and the mirror are orthogonal and compose: `hfEndpoint` picks WHICH host is
asked, `egress` picks HOW the connection leaves the machine. The switch therefore does
not replace the mirror presets. The console paints ONE stored setting on THREE
surfaces — the model market header, the engines page header, and the local-settings
form row (`useLocalModelEgress` on the front end) — because a side-dependent failure is
first SEEN where the download is clicked: a release probe that died over a dead
direct dial must not send the operator hunting for a switch on another page.

Every download-plane path goes through the transport, because "the list used the proxy
while the download dialed direct" is the same leak with a nicer UI: Hub metadata reads,
model-file downloads, engine release lookups and asset downloads, the mirror latency
probe, and the DFlash2 drafter fetch (a CHILD process, so it receives the endpoint as
`https_proxy`/`HTTP_PROXY` in its environment instead of through the transport).

The HuggingFace read-through window keys by `(side, url)` and the settings PUT drops it
on a side change, so the NEXT read over the new path cannot be answered from the old
side's cached bytes. The release-availability cache (`availabilityCache` in
`routes/local-models.ts`) is the same story: its rows were probed over one side, so a
flip drops it too and the next console read re-probes over the new one. Flipping the
switch itself re-reads nothing: rows already on screen
describe which files a repo has, not which route carried them, so an automatic re-read
would blank the cards and lose the browsing position for data that did not change — and
would turn a switch into a burst of failures when the newly picked side cannot dial. The
console's refresh control is what re-issues the active tab's read over the new path
(the engines page re-runs its availability probe on a flip, so a chip that read
"unavailable" over a dead direct dial flips to the truth over the proxy).

The child-process rendering (`localProxyEnv()`) follows the environment-variable
convention rather than inventing one, and two behaviours there are deliberate:

- `NO_PROXY` names loopback only. A private/LAN mirror (`hfEndpoint` pointing at a 10.x
  host, `nas.local`, a single-label name) is tunnelled like any public host. Bypassing
  "whatever the mirror is" was rejected: the dominant `hf-mirror.com` setup WANTS that
  host proxied, and a mirror never told us it is on the operator's side of the proxy.
- `direct` means "do not use the gateway's outbound proxy", not "guarantee this
  machine's own address". It renders `{}` and changes nothing, so a system-wide proxy
  the operator already has keeps carrying the traffic — the same as any other console
  read. `proxy` is the only side that overrides the system; that override is the entire
  point of the switch, so `direct` is the honest default rather than a bypass promise.

Pinned by `backend/tests/local/egress.test.ts` (direct-by-absence, refusal without an
endpoint, the endpoint wire-up, and the side-scoped cache key).

## Amendment — 2026-12-04: Hub metadata reads have a deadline

The marketplace reads a dozen Hub URLs in parallel on mount (one tree per curated repo
plus the default search). None of them had a timeout, and neither `fetch` nor the proxy
transport ships one, so an unreachable hub or a mirror that accepts the connection and
stalls left `Promise.all` pending forever: the page showed its loading state with no
error to render, indistinguishable from a freeze.

ONE deadline now bounds each Hub metadata request (`HF_READ_TIMEOUT_MS` = 15 s in
`local/hf.ts`), combined with — never replacing — a caller-supplied abort so a cancelled
download step still cancels immediately. A deadline breach rejects with a message naming
the endpoint and the proxy setting; the existing per-read error paths surface it (an
error row on a curated card, a `message` on the search answer), which is the point:
the read must LAND or FAIL, never hang. The deadline is per HTTP request, not per page or
per tab, so the parallel curated reads each fail independently at the same bound.

The console carries a backstop of its own (`fetchWithDeadline` in `frontend/src/lib/api.ts`,
20 s — one round-trip looser than the backend) for the two Hub reads, so a gateway that is
itself wedged cannot hold the page's spinner either. The deadline is NOT applied to
`/detect` (bounded server-side by its own per-CLI timeouts) or the engine catalog read
(a gateway memory read over the committed table — no transfer to wait on).

Pinned by `backend/tests/local/hf-cache.test.ts` ("a stalled read rejects at the deadline
instead of hanging the page", "a caller abort keeps its own reason").

## Amendment — 2026-12-05: mirror presets are operator-extensible

The settings page shipped exactly two built-in mirror rows (the public hub and
`hf-mirror.com`). A hardcoded list can never name the mirror an operator actually has:
a campus proxy, a private LAN mirror, an enterprise gateway. Typing a URL and clicking
Use proved it worked and then threw it away, so the next visit started from two rows
again.

`local-settings.json` now carries `hfEndpointPresets: { url, label }[]` — operator-added
rows beside the built-ins, added and removed on the settings page. Each row is the base
URL plus the short chip label it paints where the built-ins show a regional badge: the
product named those, a custom mirror has no built-in identity, so the operator names it.
Adding opens a small dialog instead of reusing the URL field above — that field is the
EFFECTIVE mirror, and saving a preset from it would conflate "what downloads use" with
"what the list remembers". Both dialog fields are required; the label is capped at
`HF_MIRROR_PRESET_LABEL_MAX` = 10 characters, counted by code point so ten CJK characters
fit, clamped as it is typed and enforced again at the API.

The list is picker data ONLY: it is never a fallback chain, the effective mirror stays
the single `hfEndpoint` (console → `HF_ENDPOINT` → public hub), and adding a row changes
nothing until the operator clicks Use on it. Removing a row never changes the effective
mirror either — the URL just stops being pinned, and the current value keeps working
through the ordinary setting.

Writes are validated at the settings PUT (`http://`/`https://` only, trailing slashes
stripped, a required label within the chip budget, exact duplicate URLs collapsed, at
most `HF_MIRROR_PRESETS_MAX` = 12) and reads re-validate the same way, because
`local-settings.json` is an operator-editable file — a hand-edited junk entry must not
reach the probe/apply rows. Read-side tolerance covers the interim URL-string shape and a
missing label: such a row keeps its mirror and takes a host-derived chip (the hostname,
or its leading label when the host outgrows the budget); an overlong label is truncated
to the budget. The built-in presets are not stored: they are the product's own list, and
only the operator's additions round-trip. As of 2026-12-09 the built-in list is the public
hub, `hf-mirror.com` and `hf-mirror.net` (the latter shares the China badge — the probe,
not the badge, decides which mirror wins).

Custom rows get the same affordances as the built-ins — the latency probe endpoint
already accepts any URL and rides the market's `egress` side, so a saved row is probed
over the route its download would take.

Pinned by `backend/tests/local/settings-route.test.ts` (add/remove round-trip, invalid
URLs, missing/empty/overlong labels, the bound, the read-side cleanup including the
URL-string legacy shape, and "a preset never changes the effective mirror").

## Amendment — 2026-12-06: import source switch (known libraries)

The Installed-models import dialog gains a source switch — **Path** (the
existing absolute file/folder escape hatch) / **HuggingFace** / **LM Studio**
/ **Ollama**. Product and cache sources are DISCOVERY only (never a Hub or
runtime dial):

- HuggingFace resolves the local hub cache (`HF_HUB_CACHE` → `$HF_HOME/hub`
  → `$XDG_CACHE_HOME/huggingface/hub` → `~/.cache/huggingface/hub`) and
  reuses `importLocalModels(root)`. This is also how Unsloth-downloaded
  GGUFs are picked up — Unsloth has no private library root of its own. The
  Marketplace remains the path that DOWNLOADS from the Hub into OCR storage.
- LM Studio resolves `settings.json` `downloadsFolder` when present, else
  `~/.lmstudio/models`, then reuses `importLocalModels(root)`.
- Ollama resolves `$OLLAMA_MODELS` or `~/.ollama/models`, walks manifests,
  and registers only layers whose blob opens with the GGUF magic (display
  name `name-tag.gguf`) — never dials `:11434`.
- Nothing is copied; deleting an imported row still leaves the file on disk.

Pinned by `backend/tests/local/library-import.test.ts` and the
`GET /api/admin/local-models/libraries` + `source` field on
`POST .../models/import` routes.

## Amendment — 2026-12-11: installed-row provenance and source filter

Every registry row now records **where it came from** as `source`:
`download` (the gateway's own Hub download), or the import source it was
created with — `huggingface` (the local hub cache, which also covers Unsloth),
`lmstudio`, `ollama`, or `path` (the operator's own file/folder). The field is
stamped at row creation, so moving a library, renaming a folder or switching
the import dialog's default later never rewrites the provenance of a row that
already exists.

The Installed-models page offers a **source filter** beside the status chips,
as a `Combobox` with per-source counts, and an imported row's provenance cell
names its library instead of a generic "Imported". The control is hidden while
the registry spans a single source — a pure-download install gets no dead
filter. Filtering is client-side over the loaded registry, the same plane as
the existing search and status filters: the list is one registry read, not a
per-filter query.

The same plane carries **pagination**: the filtered list pages client-side at
12 rows per page (selector 12 / 24 / 48), and any filter change resets to
page 1. A page is a display slice of the one registry read — never a
per-page server query — and the pager self-heals when a deletion or refresh
shrinks the list under the current page. The **row list is the page's scroll
container**: the header and filter toolbar above it and the pager below it
stay put (the pager pinned at the pane's bottom edge, never scrolled away),
and a page or filter change scrolls the list back to its top.

Records written before the field existed are backfilled **once at boot**
(`backfillModelSources`): a row carrying the import repo marker is classified
by where its file currently lives (the library roots the import module
resolves, reusing `importSourceForPath`), and every other row is a `download`.
The pass is idempotent, and a failed write is reported without hiding rows —
the console falls back to the repo marker for an unstamped record. Persisting
at import time is the point: read-time inference would reclassify history
whenever a library root moves.

Pinned by `backend/tests/local/library-import.test.ts` (provenance stamped by
each library import and by the Path import, plus the legacy-row backfill).

## Amendment — 2026-12-11: the import UI is a dialog

"Import local model" opens a modal (`components/Dialog.tsx`) instead of
expanding an inline strip above the list. The source switch, library status,
path field and Browse picker are unchanged in content and wording; only the
container moved. Dismissal is layered: an import in flight (`closeDisabled`)
keeps the dialog up until the request answers, and while the file-picker
layer is open Escape closes only the picker (`closeImportDialog` yields to
it), so a nested dismissal never loses the operator's source/selection
state. A successful import closes the dialog and resets the form, exactly
as the strip did.


## Amendment — 2026-12-11: opt-in library auto-sync

Known-library discovery is no longer only a manual dialog. `local-settings.json`
carries `librarySync`, a per-source opt-in map (`huggingface` / `lmstudio` /
`ollama`); only `true` rows are stored, so absence is off, and a source is
scanned only while its row is on. Every beat re-reads the settings file: a
console toggle needs no restart.

The beat is ONE unref'd timer, first pass delayed 5 s after boot and every
10 min afterwards. Sources run sequentially, never in parallel, and a source
is skipped when its root is absent. The walk is the same bounded one the
import dialog uses (depth ≤ 4); the library import stamps the row with its
source, an already registered file is skipped, and nothing is copied. Known
partial spellings
never qualify because they do not end in `.gguf` (`*.incomplete`, Ollama's
`sha256-…-partial`); any other file caught mid-write is reported as a
per-file error and retried on the next beat. The scan is **add-only**: it
removes nothing, because a file the other tool deleted may still be the
operator's; rows stay until removed by hand. Missing roots and per-file
errors are reported in the run result, never thrown at the caller, so the
timer keeps its beat.
An existing root that holds no GGUF is a clean zero-result, not an error: a
fresh Ollama or LM Studio install must not show an error badge every beat.

The HuggingFace hub cache stores snapshot files as symlinks into `blobs/`.
The entry check therefore follows a link with `statSync` (`isGgufFileEntry`)
instead of trusting `Dirent.isFile()`: a snapshot that resolves to a regular
file is a model, while a broken link is false. Without this, a scan over a
healthy cache would count zero models.

`POST /api/admin/local-models/libraries/sync` runs the same pass on demand:
`409 sync-running` while one is in flight, `400 no-sources` when nothing is
enabled. `GET .../libraries` returns the per-source last-run fact
(`running`, `lastRunAt`, `lastRunMs`, per-source imported/skipped/errors)
beside the existing probe. That state is process-local and resets on
restart; the registry is the durable truth. Enabling a source from the
console immediately runs one scan, so the first import is visible without
waiting for the beat.

Pinned by `backend/tests/local/library-sync.test.ts`,
`backend/tests/local/library-import.test.ts` (symlink targets) and
`backend/tests/local/settings-route.test.ts` (`librarySync` validation).

### Amendment 2026-12-15 — trailing GGUF quantization metadata

The official Qwen3-0.6B Q8_0 GGUF appends `general.file_type` after its token
arrays and chat template. The lightweight tokenizer stop is retained, but an
explicit `GgufReadOptions.fileType` read continues through those arrays by length
within the existing byte cap. Engine verdict scans, launch resolution and the
engine Host SDK request this fact; the cache key includes the option and
`META_SCAN_VERSION` advances to 21. A missing declaration stays unknown and is
never inferred from a filename. Regression fixtures preserve the actual field
ordering encountered during the RTX 4090 remote deployment test.
