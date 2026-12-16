# ADR-0056 — Engine Model Catalogs Are Stale-While-Revalidate Snapshots

- Status: Accepted (implemented)
- Date: 2026-12-14
- Supersedes: nothing. Extends ADR-0045 §5 (an engine ships its own model
  table) and applies ADR-0042's "the package decides, the engine contributes
  ONE deadline and ONE stale-while-revalidate cache" discipline to catalogs.

## Context

An engine catalog (`EngineRuntime.catalog()`, ADR-0045 §5) is a table committed
inside the package. That is the right shape for ownership — no vendor knowledge
in core — but it is a snapshot of the day the plugin shipped. The upstream
organizations the table mirrors keep publishing: Prism ML adds sizes to its
ternary line, the Qwen team re-cuts base checkpoints. The console showed the
release-day truth forever, with nothing on screen saying so, and "supported
models" could only grow by cutting a new engine release.

A `catalogRefresh` hook and `?refresh=1` already existed, but the mechanism
around them was not synchronization:

- The pass ran only when a human pressed the button — no TTL, no background
  revalidation, no persistence across boots.
- The refreshed table lived in the route's local variable and was then
  discarded. The download route, the engine posture helpers (served arches,
  pack suffixes, layout component index), the model scan gate and the Hub
  compatibility probe all kept reading `runtime.catalog()` directly. A fresh
  table on screen and a stale table behind the click were one memory refresh
  apart — the console could promise a row the installer had never heard of.

Two designs were rejected before this one:

1. **Blocking read-through on a TTL.** Every console read may then hang on the
   Hub; the catalog tab would inherit an internet dependency it never had.
2. **The engine re-validates internally on its own timer.** N private caches,
   none persisted (a gateway restart inside the TTL re-dials), no provenance
   for the console, and the same "consumers bypass it" hole as above.

The deciding fact: a catalog revalidation is a NETWORK DIAL, unlike ADR-0042's
environment probe (local facts only). It therefore needs its own explicit
deadline and cache, and it must never sit on the request path.

## Decision

### 1. ONE store is the read plane

`backend/src/local/engine-catalog-store.ts`:

```
effectiveCatalog(engine) = snapshot (memory, else the persisted file) ?? runtime.catalog()
```

Every consumer resolves through it: `engineServedArches`,
`engineDeclaresHubCompat`, `enginePackSuffixesFor`, `componentIndexFor`,
`metaScannable`, the Hub compatibility probe, the catalog GET route AND the
catalog download route (install exactly the table the console showed). The
layout-component index is memoised by the catalog OBJECT (existing WeakMap), so
a hot-swapped snapshot builds a fresh index with no invalidation call.

### 2. Seed fingerprint invalidation

A snapshot records the sha256 of the seed it refined. On load, and whenever the
seed OBJECT changes (a plugin reload re-registers the same engine id without a
process restart), a snapshot whose fingerprint no longer matches is discarded.
Serving rows for a skeleton that no longer exists is worse than serving the
seed.

### 3. Freshness: ONE TTL, one retry window, single-flight

- `ENGINE_CATALOG_TTL_MS` (30 min): a read of a stale table calls
  `noteCatalogRead`, which starts ONE background pass and returns immediately.
  An in-flight pass is joined, never doubled.
- After a FAILED pass, the retry window (`ENGINE_CATALOG_RETRY_MS`, 5 min)
  stops an offline box from re-dialing on every console read.
- `?refresh=1` (the console button) runs and AWAITS one pass
  (`refreshCatalogNow`) and then reports `lastError` beside the still-served
  table.

### 4. Failure containment — stale beats empty

One deadline the engine gets handed (`ENGINE_CATALOG_REFRESH_TIMEOUT_MS`,
45 s, via `AbortSignal`). A throw, an abort, a `null` answer, an empty family
list or a structurally broken table (any row missing repo, files, size or
digest — `sanitizeCatalog`) all mean "no usable table this pass": the previous
snapshot keeps serving and `lastError` states why. The served catalog is never
emptied and never downgraded by a failure.

### 5. Persistence and provenance

Snapshots live at `<ocrHome>/engines/catalogs/<engineId>.json` (beside
`runs.json`), written atomically (tmp + rename) and sanitized on load; a
corrupt file answers "no snapshot" and the seed serves. The route payload carries
`catalogMeta { source: 'seed' | 'snapshot', generatedAt, stale, refreshing,
lastError }`, and the catalog tab renders it as a provenance line. No new
state vocabulary: the table's freshness is never a verdict word, only seed vs
snapshot plus timestamps.

### 6. The plugin-side contract

`EngineRuntime.catalogRefresh` (docblock in `engine-runtime.ts`): the refresh
REPLACES the served table whole — it must carry the rows the engine intends to
keep, because the store swaps, it does not merge. Every row stays pinned
(repo + revision + per-file digests) and gate-verified by the same rules the
engine serves by; a row that could not run or could not be verified must not be
answered. Discovered rows are marked `vendor: false` — the curated table did
not declare them, a revalidation found them — which the console groups apart
from the hand-pinned rows.

### 7. First implementation — llm.asm (historical fork implementation)

`plugins/llm-asm-engine` revalidates against the authors' Hub organizations:

- Ternary line: Prism ML `Ternary-Bonsai-<size>-gguf` repos; the `-Q2_0.gguf`
  file's gate facts (qwen3 / file_type 41 / head_dim 128 / embedding % 512)
  are read through RANGED reads of the GGUF header, and the unpacked base
  repo's tokenizer is pinned alongside.
- Dense line: Qwen `Qwen3-<size>B` base repos whose `config.json` passes the
  dense export gate BEFORE any weights are fetched; shards and the index are
  pinned from the tree API (`lfs.oid` = sha256), ordinary blobs (config,
  index, tokenizer) by downloading and hashing them.
- `checkpointFacts` hardened: MoE (`num_experts` / `moe_intermediate_size`)
  and vision (`vision_config`) bases are refused explicitly. They passed the
  dimension checks while carrying tensors the pinned exporter never writes.

Seed rows are never silently revision-bumped: a revalidation ADDS verified
rows; changing a hand-pinned row is a plugin release.

### Amendment — 2026-12-14: llm.asm targets the official repository

The implementation described in §7 selected the wrong upstream fork. The
`llm-asm-engine` package now targets `alesha-pro/llm.asm` exclusively. Its
official Linux SASS backends load GGUFs directly; the former ternary/checkpoint
export recipes and Prism ML discovery rules are removed. The new pinned seed
contains direct-GGUF distributions for the official Qwen3/Qwen3.5 loaders.
No refresh hook is declared until discovery validates against those loaders;
the core SWR contract remains unchanged. The seed fingerprint invalidates
persisted snapshots produced for the old fork automatically.

The official native Linux runtime and per-model UEFI ISO export are separate
execution workflows. ISO export is a package CLI, not a claim that an external
UEFI appliance is a spawned local run. WSL2 can build these sources/ISOs but
its `/dev/dxg` does not implement the official Linux engine's NVRM interface.

## Consequences

- An offline gateway serves the seed or its last good snapshot; nothing on the
  read path waits on the network, and a failed pass is visible in `lastError`.
- Hub cost is bounded: one pass per TTL per engine, single-flight, a retry
  window after failure, and an explicit button at any time.
- The console, the installer and every posture helper agree at every moment,
  because they resolve the same object.
- A plugin package update that changes the committed skeleton invalidates old
  snapshots automatically (seed fingerprint), so a newer engine never runs on
  rows described by an older one.
- Discovered rows can never outrun the engine's gates; a candidate failing
  verification is excluded with a recorded reason instead of surfacing a size
  that would fail at install or serve time.
