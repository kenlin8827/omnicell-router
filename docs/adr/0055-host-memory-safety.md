# ADR-0055 — Host-Memory Safety: A Launch Budget, A Free-RAM Guard, A Hybrid Context Bias

- Status: Accepted (implemented)
- Date: 2026-12-13
- Amends: ADR-0045 §4 (the `EngineRuntime` contract gains `hostRamPlanMb` and two `resolveCtx` facts), ADR-0043 (launch admission and supervision gain a RAM axis), ADR-0046 (this guard's beat is runner-owned, not reader-driven)

## Context

A MoE GGUF (`Ornith-1.5-35B-A3B`, Q4_K_M, 21.7 GB of weights) answers at
~100 tok/s through PolyStrata on a 12 GB card. The same file through the
official Strata engine froze the operator's machine: two engine instances each
pinned 18.66 GiB of host RAM, the machine stopped answering for 909 s, and the
client saw no error at all — just a hang. Diagnosis, verified against the
vendor's own docs, found the design: Strata's hybrid execution keeps the MoE
expert arena in **host RAM by design**, its docs **warn but never block** when
the model does not fit, and there is **no knob** that caps the arena. The freeze
is the vendor product working as specified on a machine smaller than its plan.

That cannot be fixed at the engine layer (no host-arena option exists; and core
must not branch on engine names — ADR-0045/0049). It CAN be fixed at the
launcher, which is the only party that knows both the engine's plan and the
actual machine:

1. **Admission.** Nothing compared an engine's declared residency to the
   machine before spawning it. The one-model rule (`run-busy`, one launch in
   flight) shipped first and removed the two-instances case — but one model
   whose own arena exceeds RAM still freezes.
2. **Ongoing pressure.** A load can page the machine to death *slowly* (the
   pagefile absorbs the growth; the process stays "running"); nothing watched
   free memory while a run was live.
3. **Context spend.** On a hybrid engine an AUTO ctx pick always took the
   default 32768, even when the weights alone exceed VRAM — KV VRAM the load
   cannot afford.

## Decision

### 1. The engine DECLARES its host plan; core compares it with the machine

`EngineRuntime` gains one optional member (absolute MiB):

```ts
hostRamPlanMb?(input: { modelPath: string; meta: GgufMeta | null; sizeBytes: number }): number | undefined;
```

Strata implements it from its own knowledge, all of it plugin-local: the vendor
catalog's `ramGb` for the exact file when pinned; otherwise, for a file whose
metadata says it is MoE (`experts > 0`), `sizeBytes` — the weights are a FLOOR
of the resident plan, not a guess of its workspace; otherwise `undefined`.
**Absent plan = the gate never refuses**: an engine that does not know its
residency says so by silence, and core never invents a number.

The launch gate (`hostRamShortfall`) compares `plan + LOCAL_HOST_RAM_HEADROOM_MB`
(4 GiB the launch keeps for the OS) against `os.totalmem()` and refuses with
`code: 'host-ram-short'` and a sentence that names all three numbers. Only a
real spawn is refused; previews still answer.

`totalmem()`, not `freemem()`, is the gate's fact: on Windows `freemem()`
excludes reclaimable standby, so a configuration the machine demonstrably runs
would be refused. The gate asks "is this plan physically possible on this
machine", not "is free memory plentiful right now" — the second question is the
guard's (§2).

`forceHostRam: true` (POST body) overrides the gate. The declaration is the
vendor's estimate for its own default configuration; an operator who knows what
they are doing must not be locked out. The console turns the refusal into ONE
confirmation dialog (title / the shortfall sentence / "start anyway"), retries
with the flag, and never asks twice in a flow. The flag is an action, never a
setting: it is not persisted and tune candidates never pass it.

### 2. A free-RAM floor guard while any run is live

The runner owns a supervision beat (`hostRamGuardTick`, every
`LOCAL_HOST_RAM_GUARD_TICK_MS` = 5 s, `unref`'ed). It is started by every path
that makes a run live (launch, boot adoption, readoption) and stops itself the
moment no run is `starting`/`ready`.

This is deliberately NOT ADR-0046's machine sampler: that one is
READER-DRIVEN (it serves a console page and stops after a minute without
readers) and display-only. The guard must run precisely when nobody is
watching — a freeze does not wait for the Run Monitor to be open.

The decision: `os.freemem()` below `LOCAL_HOST_RAM_FLOOR_MB` (1 GiB) on
`LOCAL_HOST_RAM_GUARD_SAMPLES` (2) consecutive beats is a machine paging itself
into a freeze. The NEWEST starting/ready run (`startedAt` desc — the load most
likely still growing its arena) is stopped through the normal stop path
(`stopLocalRun`; pid identity is still checked there), and the row is then
marked `failed` with `lastErrorCode: 'memory-guard'` and a recorded sentence.
One victim per streak; the next streak re-evaluates what remains. A healthy
sample — or the absence of active runs — resets the streak, so a transient
cache flush or an unrelated short build never trips it.

`freemem()` is right HERE because the question is "can the OS still allocate",
which is exactly free memory; and consecutive samples ignore one-shot reclaim.
The floor is absolute rather than proportional: the failure mode is allocation
failure, and "10% of 128 GB" would stop healthy machines doing legitimate work.

For tests, `hostRamGuardTick()` is exported and the timer never starts under the
runner's test seam (`testDeps`), so tests drive beats directly and no wall
clock fires between assertions.

### 3. Hybrid AUTO ctx bias — declared by the engine, not branched on by core

`resolveCtx`'s input gains two machine facts, `sizeBytes?` and `vramMb?`; the
`/plan` preview, the runner and tune pass the SAME facts, and the VRAM probe
runs ONLY when an AUTO ctx is actually being resolved (no explicit pick, no
stored `maxContext`) — a pinned launch never pays a detect.

Strata's declaration: when the AUTO pick would answer and
`sizeBytes > vramMb × 0.9` (the weights alone exceed what the card can hold),
32768 becomes 16384 (`STRATA_HYBRID_AUTO_CTX`, `STRATA_HYBRID_FIT_RATIO`).
Weights over VRAM means the KV cache competes for what's left; 16K saves about
0.75 GB of KV VRAM and keeps a cold load launchable. Explicit picks and stored
`maxContext` pins always win — the bias is advice for AUTO, never a ceiling.
Missing facts (no `vramMb`, a failed probe) leave the default answer unchanged:
absence is not zero.

### 4. What this ADR does NOT do

- No `engine === '<id>'` branch anywhere: both behaviors are Strata's own
  declarations against one core contract.
- No lazy-loading switches: `--lazy` / `lazy_load` / `idle_unload_s` invert the
  serve contract (ADR-0045 §12) and are still never written.
- No change to ADR-0046 counters; the guard is supervision, not observation.
- No automatic relaunch after a guard stop: a machine that just paged itself
  must not have the same load started under it again.

## Consequences

- A plan that cannot fit becomes one dialog instead of a freeze. Each launch of
  a known-too-big configuration stays a conscious act (the override is not
  remembered), which is the point.
- The incident's own shape is covered in two layers: the one-model rule removes
  the double-instance case, and the free-RAM guard catches a single instance
  growing into total exhaustion — the gate alone would not, because 21.7 GiB +
  headroom fits in a mid-size machine's TOTAL RAM.
- Machines without pressure behave identically: the gate passes plans that fit;
  the beat costs two syscalls per 5 s while a run is live.
- A guard stop is visible as `failed` + `memory-guard`, localized in the console
  (`runErrMemoryGuard`); the raw English sentence stays in the run log for
  detail. During tune, the current candidate IS the newest run, so pressure
  stops the candidate and it reports as a failed candidate.
- A future engine that cannot state a plan still launches everywhere; it only
  forfeits the admission check until it learns to declare one.

## Rejected alternatives

- **Cap the host arena in the vendor config** — no such knob exists (verified
  against the docs); a value the vendor ignores is worse than no value.
- **Use `freemem()` in the gate** — §1; Windows standby makes a runnable
  configuration look impossible.
- **Proportional RAM floor in the guard** — §2; the failure mode is allocation
  failure, which an absolute floor names, and a percentage would stop healthy
  large machines.
- **Watch memory from the monitor page** — ADR-0046's sampler stops without a
  reader; the freeze happens with no reader.
- **Stop the OLDEST run** — it may be the one the operator is using while the
  newest is still allocating; the newest load is the one whose arena grows.
- **Stop on ONE low sample** — page-cache flushes and unrelated short builds
  dip free memory for seconds; two beats is the smallest confirmation that
  distinguishes pressure from a transient.
- **Auto-retry after a guard stop or a shortfall refusal** — the machine's
  state has not changed; a loop of loaders is the freeze with extra steps.
