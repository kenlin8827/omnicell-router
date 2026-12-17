# ADR-0046 — Local Run Monitoring: Gateway-Side Counters, Not An Engine Scrape

- Status: Accepted (implemented)
- Date: 2026-12-03
- Amends: ADR-0043 §6 (the run record gains a counters block), ADR-0044 §3 (the `local` provider is the accounting seam)

## Context

The Local Models console can install engines, download GGUFs, plan a launch and
run a model (ADR-0043/0038/0039). What it could not do is **watch** one.

`LocalRunPage` polls `/api/admin/local-models/runs` every two seconds, but only
to drive the launcher: it renders the run of the *selected* model and folds every
other live run into a small "other runs" strip. The run record itself carries
lifecycle facts only — `status`, `ctx`, `ngl`, `pid`, `port`, `restarts`
(`LocalRun` in `backend/src/local/runner.ts`). The operator's actual question
("is this model healthy, who is calling it, how fast is it answering") had no
answer anywhere in the console:

- **No concurrency view.** Several runs can be ready at once (the runner's
  `live` map, one port each), but no page showed them together.
- **No throughput or latency.** Decode speed and TTFT — the two numbers that
  tell you whether a local model is usable — existed only inside the engine's
  own stdout, buried in the run-log drawer.
- **No request accounting.** Nothing counted how many requests a run served or
  how many tokens it produced. The global `FinOpsTracker` aggregates per TIER,
  not per model, and a local model joins no tier (`tier: undefined` by design,
  ADR-0044 §6) — so it contributed to no tier bucket at all.
- **No auxiliary-side health.** `LocalRun.aux[]` (a vision sidecar, a helper server)
  was visible only inside the selected model's own panel.

The tempting fix was to scrape the engine: llama.cpp exposes `/metrics`, and a
polling sidecar could read `llamacpp:tokens_predicted_total` and friends. That
was rejected — see §1.

## Decision

### 1. The gateway counts; the engine is never scraped

Every observation on the monitor page comes from data the gateway already sees
on the request path. No `/metrics` poll, no per-engine health dialect, no second
HTTP client pointed at a loopback port that may not be listening.

The reasons are structural, not stylistic:

- **Not every engine has the surface.** The `/metrics` family is a llama.cpp
  fact. Strata (ADR-0045) is a different runtime with a different
  observability story, and a third engine will differ again. Scraping means the
  monitor silently degrades to "unknown" for every engine but one — exactly the
  per-engine branching ADR-0045 spent a whole record removing.
- **The gateway is the only party that sees the request.** Clients are told to
  call the gateway, never the engine's port (ADR-0044 §4: loopback-only, the
  engine is not a second public face). So the gateway's own view is not an
  approximation of the traffic — it IS the traffic. A request the engine served
  but the gateway never saw does not exist for an operator-facing console.
- **Counters must survive an engine restart.** A `runs.json` record outlives its
  process (ADR-0043 boot sweep adopts survivors). Engine-side counters reset on
  every crash-restart; gateway-side counters do not have to.

### 2. The accounting seam is the `local` provider decorator

`LocalDialProvider` (`backend/src/local/local-provider.ts`) already sits on both
execution paths — `createCompletion` and `createStream` — and already resolves
which run answers (`localBaseFor(installedId)`). It is therefore the one place
that knows, in one stack frame, **which run** served a request and **what it
cost**, with no new plumbing through the registry, the orchestrator or the
surfaces.

The decorator reports to a run-stats module (`backend/src/local/run-stats.ts`):

- **On entry** — `beginRequest(runId)`: increments in-flight, records the start
  timestamp.
- **On the buffered path** — the returned `CanonicalResponse.usage` is the
  measurement: `inputTokens`, `outputTokens`, `cachedInputTokens` are the
  billable facts.
- **On the streaming path** — the decorator wraps the returned iterable, so the
  terminal usage event is observed as it passes through. This is the same
  discipline the cache-integrity gate demands ("streaming and buffered paths are
  ONE accounting plane"): a field counted on only one side is a bug, and Claude
  Code — the heaviest local-model user — only ever streams.
- **On exit, success or failure** — `endRequest(runId, outcome)`: flushes the
  in-flight gauge in a `finally`, and on failure increments the error count.
  A thrown request must never leak an in-flight slot, or the gauge climbs
  forever and the page lies.

A request that never reaches a run (the `local_run_inactive` 503, ADR-0044 §3)
is **not** a served request and never enters these counters: the run is stopped,
so there is no run to attribute it to. That refusal is already observable on the
failures ledger.

### 3. Speed is measured at the gateway, over a declared window

Two rates, both derived from gateway timestamps rather than an engine's
self-report:

| Metric | Basis | Why this window |
| --- | --- | --- |
| TTFT (ms) | request start → first GENERATED delta of any kind (`response.reasoning.delta`, `response.reasoning_summary.delta`, `response.refusal.delta`, `response.function_call.arguments.delta` or `response.output_text.delta`) — or, on a buffered path, the response's completion time | The operator's perceived wait. A thinking model emits reasoning first and may emit no answer text at all; opening the window at answer text alone reported the whole stream as its TTFT. A buffered path has no first-chunk instant, so its TTFT is "the whole thing" and is flagged as such — never silently omitted. A streamed path that relayed NO generated delta folds nothing: an empty answer's duration is not a first-token wait. |
| Decode (tok/s) | output tokens ÷ (first generated delta → stream end), only when at least TWO generated deltas were relayed | The same boundary `decodeRate()` in `frontend/src/lib/format.ts` already uses for the capture chips, so a local model's number is comparable to a cloud model's on the same page family. Reasoning tokens are counted in `outputTokens`, so the window must span reasoning too — otherwise a thinking model's rate reads several times too high. A single delta (or a response the upstream coalesced into one chunk) has no interval to divide by, and reporting the relay latency as a decode window yields a figure no engine can reach; such a side contributes no rate sample rather than a fabricated one. |

Both are kept as a rolling aggregate plus a most-recent sample: an average over
the run's lifetime answers "is this model slow in general", the latest sample
answers "is it slow *right now*". A single number cannot answer both, and
conflating them is how a 2-hour-old good average hides a just-started thrash.

The aggregate carries its own sample count so a page can say "3 samples" instead
of presenting a 1-request average as a trend — and a single sample states that it
is one (the tooltip says so), because a lone outlier reads as the model's speed.

**One measurement sits outside this rule, deliberately:** the console's
"measure speed" probe (`benchmarkLocalRun`) dials the engine's own OpenAI surface
directly with one fixed prompt and divides the engine's
`usage.completion_tokens` by wall time (ADR-0045's measurement section). It is an
operator-triggered single reading, not traffic — it never reaches the gateway, so
it is invisible to the counters above and must never be folded into them. The
two figures therefore answer different questions: the counters say what clients
actually experienced through the gateway, the probe says what the engine can do
in isolation. Comparing them is the point.

### 4. The monitor reads one endpoint; run records grow a counters block

`GET /api/admin/local-models/monitor` returns, per known run, the registry's
`LocalRun` merged with its counters block, plus a machine summary (in-flight
total, live run count, the window's own start `countersSince`, and the gateway's
own port so the page can say where clients should point).

A row's counters block is **`null`, never a zero-filled struct**, when this
process never observed the run — a record adopted from an earlier boot, or a live
run whose first request has not landed. Null is not zero: printing "0 requests"
over a record that served plenty under a previous process states the opposite of
the truth. The page renders such a row as unmeasured (dated with
`countersSince`) instead of as a zero. A LIVE row's zeros are different and
honest: the process IS counting it, and it has genuinely served nothing.

Counters live **beside** the run record, not inside its persisted JSON:

- `runs.json` is lifecycle state — what the boot sweep adopts and what a stop
  kills by pid. Gauge/rate data is derived and process-local; persisting it
  would make a stale 4-hour-old TPS look like a live reading after a gateway
  restart, which is worse than showing nothing.
- Counters are keyed by run id and pruned together with the run
  (`pruneLocalRuns`, the existing history-hygiene route).
- The transcript has its OWN retention and is not part of history: the ring and
  the `run-logs/<id>.json` snapshot survive for the newest
  `LOCAL_RUN_LOG_KEEP_RUNS` ended runs only (`sweepRunLogs`, ADR-0043 §5). So a
  record can outlive its log — the board still counts the run, the drawer reads
  empty — and nothing about counters depends on the snapshot.

The response is additive and version-tolerant, the console convention every
status endpoint here follows: an older gateway omits the route and the page
shows the Launcher's own polling as its fallback.

### 5. Host readings: sampled beside the counters, never on the request path

Amended 2026-11-28 — this section previously ruled host sampling out entirely.
The original reasoning ("not a gateway observation") was about *counters*; it
does not survive contact with the actual question. A run pinned at 6 tok/s is
undiagnosable from throughput alone: the operator needs to see that the card is
full, the RAM is swapping or every core is busy. And because a local model runs
**on the gateway host**, `os` + `nvidia-smi` read exactly the machine serving
the request — this is the one place where a host sampler is not an
approximation of the traffic.

The exclusion still stands for everything it named:

- **No engine surface is read.** `/metrics` remains a llama.cpp fact; Strata and
  the next engine still would report "unknown". Host readings come from the OS
  and the DRIVER, which is engine-neutral by construction.
- **No time series, no power draw, no SM occupancy.** One current snapshot; a
  trend belongs in a separate record.

What replaced it (`backend/src/local/machine-stats.ts`):

| Rule | Why |
| --- | --- |
| Sampling has its own 2 s beat; the monitor route only reads the latest snapshot and touches the sampler | The console polls the endpoint every two seconds while anything is live; a probe that shells out must never sit in that path |
| The sampler stops itself after 60 s with no reader | An idle gateway pays nothing for a page nobody has open — the same reasoning that stops the board's polling when nothing runs |
| VRAM rides every third tick, and backs off to a minute after repeated empty probes | On Windows each `nvidia-smi` is a process creation, and a box without one must not pay a failing subprocess forever |
| RAM/CPU come from `os` (RAM free; CPU from two `os.cpus()` deltas, reported as "busy / total cores") | Free, and "4 / 16 cores" is the actionable form — a bare percentage hides a `--threads` mismatch |
| A reading that could not be taken is `null`; `vramProbed` separates "no GPU" from "not measured yet" | A zero renders as "nothing is using the card", the most misleading possible answer |
| Every reading carries its own timestamp, and the page dims a stale one | A stopped run must never read as live; the same rule applies to a stale host figure |
| Per-process VRAM (`nvidia-smi --query-compute-apps`) is matched to `LocalRun.pid` / `aux[].pid` | This is the one observation a task manager cannot give: which run is holding the card |

Readings are process-local like the counters, so a gateway restart starts them
over. They are additive on the monitor payload (`machine`), absent on an older
gateway.

## Consequences

- The Local group gains a sixth page, `/local-monitor` (nav label **Run Monitor**),
  placed AFTER the run/registry/settings pages: it answers "what is happening",
  while `/local-run` stays the answer to "start this". It sits last because it
  observes whatever the rows above it configured and launched — an end-of-
  workflow readout, not a step inside it. The label still names RUNS: the page
  is about live runs. The host card (§5) sits beside them as their cause, not as
  a separate machine dashboard — three compact gauges (RAM / CPU / VRAM) whose
  bar length is the reading, with a cause sentence added only when a resource is
  near its ceiling. Per-run VRAM attribution is permanent card content, not an
  expandable drawer: a legend when the driver attributes processes, and an
  explanatory sentence when it cannot.
- A request's accounting happens inside the provider decorator, so it is
  reachable only for models the gateway serves — which is every local call by
  construction (ADR-0044 §4).
- The counters are process-local. A gateway restart zeroes them while the run
  keeps serving (adopted runs). The page states the window rather than
  pretending the numbers are lifetime figures — and a row this process never
  observed answers `null`, not zeros (§4), so history cannot claim a
  restart-era record served nothing. Host readings follow the same rule.
- Host sampling is reader-driven: no console open means no sampler, and a box
  with no discrete GPU costs one failed probe every minute rather than one every
  six seconds.
- Per-run VRAM attribution is best effort. A driver that reports a partial
  process list leaves a run's figure blank; it is never shown as 0 GB. Windows
  WDDM is the known case: `--query-compute-apps` answers `pid, [N/A]` (verified
  on an RTX 3060 / Win11), so the card shows host-wide VRAM there and the per-run
  figure appears only where the driver attributes memory.
- Adding a fourth engine requires no change here: the counters hang off the
  `local` provider, not off any engine's surface, and the host readings hang off
  the OS and the driver, not off any engine either.

## Rejected alternatives

- **Scrape `/metrics`** — §1; degrades to one engine and reports "unknown" for
  the rest while claiming to be a monitor.
- **Extend `FinOpsTracker` with a per-model dimension** — it is a tier-keyed
  cost tracker whose whole shape assumes billed dollars; a local model is
  `pricing: 0` and tier-less. A per-model dimension there would be a second
  axis bolted onto a tier table, and it would still miss in-flight/aux facts.
- **Persist counters in `runs.json`** — §4; stale-after-restart readings.
- **Render the monitor from the launcher's existing poll** — the launcher asks
  for one model's launch state; a board needs every run plus aggregates, and
  doubling the poll's payload to serve both would couple two different pages'
  costs.
Amended 2026-11-29 (local models console): **a destructive row action is refused while a run is live, and a run that never dialled is not a failure.**

- `DELETE /api/admin/local-models/models/:id` now answers `409 run-live` when
  `activeRunFor(id)` is set, exactly like the enable/disable switch already did.
  Deleting under a live engine unlinks weights the process is still reading
  (EBUSY on Windows; on POSIX the run survives on an unlinked inode) and leaves
  the run record pointing at a model that no longer exists — visible in the
  monitor, impossible to restart. Pinned by
  `backend/tests/server/model-removal-guard.test.ts` (stub engine, real route).
- Removing an installed model deletes EVERY file the install wrote — the row
  records `InstalledModel.files` (relative to the models root) at download time.
  Deleting only the launch anchor reclaimed 6 GB of a ready-made pack's 128 GB;
  the rest became unreachable bytes no console surface could free. A hard-linked
  file costs nothing to unlink, because a sibling model's path holds the inode.
- The 503 `local_run_inactive` answer is not counted (ADR-0046 §2): the
  decorator releases the in-flight gauge and records neither a request nor an
  error, so a stopped model does not inflate the Run Monitor's error count.

### Amendment 2026-12-15 — host pressure and model contribution

The reader-driven machine sampler may expose Linux process ancestry and RSS.
The primary console bars use ONE scope: the execution host and its visible GPUs.
Before launch they project current host usage plus the new model budget, assuming
existing tasks remain. While a run is live they show measured host usage without
adding the budget again. Missing or stale baselines and missing increments make
the projection unknown, never a model-only number against a host denominator.
Linux RAM pressure uses total minus MemAvailable, excluding reclaimable cache.

A collapsed model-contribution section attributes GPU process readings to the
selected run's root, descendants and declared sidecars. Process RAM is combined
RSS, not unique physical memory. Readings older than 30 seconds or before the run
began are unavailable. Missing attribution stays null; it never prevents host
readings from being shown. No engine-specific UI branch is required.

The estimate card and live card are mutually exclusive in one console slot.
A starting/ready/stopping run overrides launch-form previews, even when the
operator changes engine selection. Plan headlines and errors are rendered only
before a run; the live card contains measured host occupancy progress bars.

RAM/VRAM occupancy bars share engine-neutral thresholds: below 75 percent is
green, 75 through below 90 is amber, and 90 or more is red. Unknown/invalid
ratios remain neutral and omit numeric ARIA progress. Both estimated and live
resource cards use these thresholds; the live heading is shortened accordingly.

The launcher and Run Monitor share ResourceProgress. Its width and ARIA value
come from occupied bytes divided by total capacity, never compute utilization
or a normalized sum of attributed processes. Attribution remains a separate
legend. The danger color uses the declared theme token accent-rose; an undefined
CSS variable previously made high-pressure fills transparent. Unknown readings
omit numeric progress, while real zero remains zero. Browser checks cover both
themes, threshold boundaries, over-capacity and the 22.2/24 GiB regression.
