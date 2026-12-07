# ADR-0048 — Basalt as a local engine: packs, catalog, and launch

- Status: Accepted
- Date: 2026-12-07

## Context

Basalt (`jesdga95/basalt`) is a Blackwell-native inference engine, forked from
Strata. It serves OpenAI Chat, OpenAI Responses and Anthropic Messages over one
HTTP front-end (`serve/server.py`), and it reads a single-file `.basalt` pack
(64 KiB header, `BASALTMF` magic) instead of a GGUF.
The packs are produced by the vendor's converter and published on HuggingFace as
Hub LFS files.

Three facts make Basalt a poor fit for the generic GGUF market path:

- **It cannot read a GGUF.** A `.basalt` pack is the engine's own format, so the
  HF GGUF search and the packer have nothing to offer it.
- **It is Blackwell-only** (sm_120, sm_121 for GB10 / Windows-on-Arm RTX Spark),
  CUDA 13 and NVIDIA driver R580+. A machine without that hardware can never
  launch a pack, so the refusal belongs before a multi-hundred-GB download.
- **The release archive is not a complete install.** It carries `serve/` and
  `requirements.txt` but no Python interpreter or site-packages. The engine is
  started as `python -m serve.server`, so a venv is a real installation
  artefact, not an optional extra.

ADR-0045 is the governing contract: an engine is a registered `EngineDef` plus
`EngineRuntime`; no module may branch on `engine === '<id>'`, and the console
renders capabilities from declarations. Basalt must therefore enter through
`registerEngine()` and the existing catalog / asset surfaces.

## Decision

Basalt is a core-registered engine (`ENGINE_REGISTRY = [STRATA, BASALT,
LLAMACPP]`). It declares its own target table, release matcher, runtime, profile,
catalog and installation asset; no core module learns the word "basalt".

### Installation

- One build target, `cuda13`, for `win32/x64`, `linux/x64` and `linux/arm64`.
  Every target requires `nvidia-driver`, `nvidia-blackwell` and
  `nvidia-cuda13`; the install route refuses an unmet target before any
  download. `recommendTarget` answers `cuda13` only when the machine reports
  Blackwell and CUDA 13, and `null` otherwise (the engine card stays listed but
  no default is proposed).
- The release matcher selects `basalt-v<version>-<platform>-<arch>.<ext>` from
  the latest GitHub release. v0.7.1's sizes and sha256 are pinned for the
  console; a newer release's digest comes from the GitHub API `digest` field.
- The vendor repository is declared ONCE, as `BASALT_REPO`
  (`jesdga95/basalt`), and the release lookup dials the same string the archive
  URL is built from. Declaring it twice — the engine def naming `jesdga95/…`
  while `resolveRelease` hand-wrote `jesdga/…` — is a drift twin with a 404 as
  its only symptom: installs died at the lookup stage, before a byte moved, and
  the console could only say "release lookup failed". Any future moved account
  or renamed repository is one constant, not a search for every URL that
  mentions the vendor.
- A release lookup that THROWS (a reset connection, a TLS failure) is retried a
  bounded four times with a linear backoff (600ms, 1.2s, 1.8s), and the wait is
  abort-aware so a cancel is reported at once; an HTTP answer (404, 403, rate
  limit) is final on the first read. Retrying a verdict the server already
  stated changes nothing. The attempt count is sized from measurement, not
  taste: back-to-back reads to `api.github.com` on the operator's machine reset
  three times in a row and then succeeded, while the same read spaced about a
  second apart never failed — a two-attempt budget would still have failed that
  click. Exhausting the retries reports `release-lookup-failed` with the last
  thrown message, never a fabricated status.
- The Python front-end is a `front-end` `EngineAsset` (`id: python`, name
  `.venv`). It is offered only once the engine itself is installed, lives at
  `<ocrHome>/basalt/runtime/.venv`, and is installed by `python -m venv` plus
  `pip install -r <installDir>/requirements.txt`. The gateway prefers
  `OCR_BASALT_PYTHON` / `BASALT_PYTHON`, then `py -3.12`, `python3.12`,
  `python3`, `python`, and refuses with `python-missing` when none is 3.12+.
  The pip run inherits the model-market egress environment, so a machine that
  reaches HuggingFace through the gateway's proxy also reaches PyPI.
- A missing venv is a `front-end-required` verdict naming the asset row, not a
  "cannot run this model" sentence: the weights are still installable and the
  repair is one click on the engines page.
- The CUDA 13 runtime is an explicit machine prerequisite, checked BEFORE any
  spawn. The release archive carries no CUDA libraries (the vendor's platforms
  doc: "on the library path (PATH on Windows)"), so a machine without them
  starts the front-end, loads the pack, and then dies at the engine's first
  CUDA call with a bare DLL-not-found — observed directly: `basalt.exe`
  answered `0xC0000135` until the CUDA 13 toolkit's bin directory was prepended
  to PATH. `basaltCudaRuntimeDir()` finds one in order: the operator's pin
  (`OCR_BASALT_CUDA` / `BASALT_CUDA`), every PATH entry, then the toolkit's
  default install roots (`...\CUDA\v13\bin` on Windows, `/usr/local/cuda/lib64`
  elsewhere), probing for `cudart64_13.dll` / `libcudart.so.13`. A directory
  found OFF the PATH is prepended onto the spawn env's PATH, so a toolkit the
  operator never added to PATH still launches. Nothing found is a
  `cuda-runtime-required` verdict from `serves()` — family-true, so the pack is
  still installable — before the front-end is even consulted, because starting
  a front-end whose engine cannot load is a crash-restart loop, not a launch.

### Catalog

The market is anchored on the vendor's Hub **owner**, not on a committed list
(ADR-0045 amendment 2026-12-07). `BASALT_OWNER` is `jesdga`; every repository
that owner publishes with a `.basalt` file is a family, and every such file is a
size. A pack uploaded after this build shipped is therefore reachable on the
next market visit, which is the only behaviour that survives an active vendor.

`runtime.catalogLive()` reads `GET /api/models?author=jesdga` and then one
`/api/models/<repo>?blobs=true` per repository (4 in flight, 15 s each, a 20 s
budget for the whole fan-out, cached per egress for ten minutes). Each row
carries:

- the repo's current 40-character `sha` as the revision,
- one `ready-pack` file with `role: 'pack'`, its exact byte size and LFS sha256,
- `anchor` equal to that file,
- `requires: ['nvidia', 'nvidia-blackwell']`.

The owner listing is asked **without** `filter=gguf`: a `.basalt` pack is not a
GGUF, so the shared search default would hide exactly the rows this read exists
to find.

`BASALT_CATALOG` (`backend/src/local/basalt/catalog.ts`) is not replaced; it
changes job:

- **Enrichment.** The Hub knows sizes and digests, not that a family is
  chat/code/reasoning or how to phrase a row. Curated copy keyed by repository
  supplies the title, `by`, about and tags, and the license only when the card
  states none — a relicense must not be masked by a stale table. A custom
  license is read from `cardData.license_name` (`qwen-community-1.0`), not the
  `license: other` slug HF pairs with it.
- **Offline fallback.** A dead proxy or a Hub that answers nothing usable still
  renders the pinned table instead of an empty tab. The catalog `version` says
  which: `jesdga/<date>` is a live read, `basalt-hf-2026-12-07` is the fallback.
- **Sync `catalog()`.** `layoutComponentFor` indexes `runtime.catalog()` on
  every model scan, so the committed table stays the synchronous answer and the
  live read is the separate `catalogLive()` seam.

One repository's failed read is skipped, not fatal. A curated family is dropped
only when the owner's card for its repository answers with no `.basalt` file —
the vendor removing the pack; a card that failed, a budget that ran out, or a
repository the listing never mentions (the committed table's ERNIE pack is
published from another account) keeps its committed rows. A pack without an LFS
digest or with a zero size is not offered — an unverifiable download is not a
row.

The curated families are Qwen3.8-Flash-Next (11 sizes), DeepSeek-V4.1-Flash (3),
Qwen3.8-27B, Qwen4-35B-A3B, Qwen3.6-35B-A3B, Hy4-flash, Inkling-2-Mini,
ERNIE-5.5-Flash and Gemma-4 (3), and they keep their committed order; a family
the owner publishes later follows, newest upload first.

A `.basalt` file that is in neither table is still served by the engine (magic
check); the catalog only controls what the market offers and what the console can
describe.

### Machine gate

Detection now parses `nvidia-smi --query-gpu=compute_cap` as its own call. The
VRAM query stays separate on purpose: `compute_cap` is a newer field, and folding
it into the memory query would make an older nvidia-smi reject the whole call and
lose VRAM too. A present NVIDIA stack produces two additional check rows,
`nvidia-blackwell` (compute capability 12.x) and `nvidia-cuda13` (driver-reported
CUDA major >= 13); a machine without NVIDIA gets neither row, because an absent
row would read as a failure on every AMD/Mac host.

`EngineDetectSummary` carries `blackwell?: boolean` (absent = false) so tests and
older callers keep compiling. `catalogModelGate` understands the
`nvidia-blackwell` token: no NVIDIA answers `needs-nvidia`, an older GPU answers
`needs-blackwell`. `gateBlocksDownload` includes `needs-blackwell`, because the
hardware fact cannot be fixed by installing a part.

The CUDA row reads the driver banner, and that banner's field names moved:
600-series drivers print `NVIDIA-SMI 621.14` / `KMD Version: 621.14` /
`CUDA UMD Version: 13.5` instead of the older `Driver Version:` / `CUDA Version:`
pair (measured on driver 621.14, RTX 3060). Parsing only the old spelling
reported "CUDA version not reported" on hardware that does satisfy CUDA 13 and
therefore refused the `cuda13` target it requires. `parseNvidiaBanner` accepts
both spellings, and the device-row match is anchored on the bus id so a process
row is never read as a GPU name.

### Launch

`placement` is `engine`: the pack already carries its experts and draft layers,
so the gateway never plans `-ngl` layers. `resolveCtx` clamps the requested
context to the engine's 262144 ceiling and defaults to 32768.

The spawn plan writes a v2 `basalt_config.json` under
`<ocrHome>/basalt/configs/<model>-ctx<ctx>.json`:

```jsonc
{
  "version": 2,
  "models": [{
    "model": "<absolute .basalt path>",
    "alias": "<registered model name>",
    "max-context": 32768,
    "kv": "int8",
    "vision": "off"
  }],
  "engine": { "resident-experts": true },
  "server": { "host": "127.0.0.1", "port": <run port> }
}
```

`gpu`, `gpu-mode`, `max-running` and a non-off `vision` are written only when
the operator set them. The spawned process is the venv interpreter running
`serve/server.py --config <file> --engine-bin <basalt binary>`, with the engine
install directory as `cwd` (so `serve/` and the binary resolve) and
`VIRTUAL_ENV` set. `extraArgs` are appended verbatim. The preview path reports
the same file and content without writing it.

A run is one model. Basalt's multi-model swap router is deferred: the gateway
already owns model selection, and letting two routers swap processes would make
the run row, the port and the stop contract ambiguous.

### Readiness

Basalt's page answers `/health` 200 as soon as the HTTP server is up and reports
`loading: true` while the pack loads. `EngineRuntime.ready?(health)` is the
additive hook (ADR-0045 amendment): the runner parses the body and keeps the run
`starting` until `loading` is not true. A body that cannot be parsed stays
READY, so an unfamiliar payload never hangs a launch.

### Model store

`.basalt` is a scannable weight file next to `.gguf`: `metaScannable` accepts it,
`nameBaseFor` strips the extension, import accepts it as a single file (no shard
syntax), and `servedNameFor` falls back to the same stem rule. `META_SCAN_VERSION`
moves 13 -> 14 so rows cached before the Basalt verdict existed are rescanned.

## Refusal vocabulary

| Code | Meaning | Clears by |
|---|---|---|
| `needs-nvidia` | no NVIDIA driver | hardware |
| `needs-blackwell` | NVIDIA GPU older than sm_120 | hardware |
| `cuda-runtime-required` | no CUDA 13 runtime on the library path | install CUDA 13, or pin `OCR_BASALT_CUDA` |
| `front-end-required` | the venv asset is not installed | install the `python` asset |
| `python-missing` | no Python 3.12+ on PATH | install Python, or pin `OCR_BASALT_PYTHON` |
| `engine-not-installed` | the engine record is absent | install `cuda13` |

The console's `catalogGateNeedsBlackwell` copy and the generic front-end sentence
are the only added UI strings; every structural surface (tabs, rows, assets,
profile fields) is rendered from the declarations above.

## Consequences

- A Blackwell machine gets install + market + run through the same pages as the
  other engines; an older machine sees the engine and catalog but every download
  is refused with `needs-blackwell` before bytes move.
- Python is an explicit operator prerequisite. This is honest: the vendor's
  archive does not ship one, and silently running a system Python with the wrong
  packages is the failure mode this avoids.
- The catalog follows the vendor, not a release. A new upload appears on the next
  market visit; a Hub that cannot be reached falls back to the committed table,
  whose `version` says so. A stale size is impossible (the row is read from the
  Hub), and a curated row's identity stays stable because the committed table
  keeps answering `catalog()`.
- No Blackwell machine is available in CI. The regression surface pins config
  shape, catalog integrity, the live-table shape and its fallback, the machine
  gate, profile normalization, spawn argv, readiness and `.basalt` import; an
  actual load is an operator-machine test.

## Regression surface

- `backend/tests/local/basalt-runtime.test.ts` — config shape, pack magic,
  missing/present venv verdicts, spawn argv + derived config, preview,
  readiness, `.basalt` import.
- `backend/tests/local/basalt-index.test.ts` — the committed table's
  revisions/sizes/sha256, layout and anchor consistency, target/recommend matrix,
  release matching, `needs-blackwell` gate and download blocking.
- `backend/tests/local/basalt-catalog-live.test.ts` — the owner listing becomes
  the market table, curated enrichment and ordering, a digest-less file is
  dropped, one bad repo is skipped, and an unreachable Hub falls back to the
  committed table.
- `backend/tests/local/engine-registry.test.ts` and the rest of
  `backend/tests/local/` — registry order, gate ordering and existing engines.
