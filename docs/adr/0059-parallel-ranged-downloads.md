# ADR-0059 — Parallel Ranged Downloads for Large Single-Source Assets

- Status: Accepted (implemented)
- Date: 2026-12-16
- Extends: ADR-0022 (resumable asset downloads), ADR-0044 (local models as a provider); ADR-0048 mirror failover is left untouched.
- Amended: 2026-12-17 — the "single source" restriction is lifted: a mirror list probes candidates (ledger source first) and downloads the chosen 206 source in parallel; if it dies, the contiguous completed prefix is compacted into `.part` and handed to the multi-source sequential path (which retries and switches mirrors). A caller-known `expectedSize` below the threshold skips the probe.

## Context

A single CDN connection is often throttled far below the host's uplink: measured
on one node, a Hugging Face download held ~11 MB/s per connection while eight
concurrent range requests pushed the NIC past 60 MB/s. The asset downloader
(`egress-proxy/asset-download`) has always been ONE stream per asset, so a
21 GB GGUF took half an hour on a link that could carry it in minutes.

That stream carries a resumability contract (ADR-0022) the operator relies on:
`.part` + `.part.json` keep the validators, a cancel or crash resumes from the
last byte, every byte is verified against the published digest, and a cleanup
path (`part-sweep`) reclaims abandoned temp files. Parallelism must not weaken
any of that.

## Decision

### 1. Eligibility is narrow and explicit

`downloadAssetToFile` takes `connections?: number` (1 or absent = the existing
sequential path). The ranged path runs only when:

- there is exactly ONE source (multi-source mirror races keep the existing
  race/failover path — a chunk ledger cannot be attributed across mirrors);
- a `Range: bytes=0-0` probe answers `206` with a known total, no HTML, and no
  transfer encoding;
- the total is at least `PARALLEL_MIN_BYTES` (64 MiB) and within `maxBytes`;
- no resumable sequential `.part` prefix exists (an in-flight single-stream
  download keeps its own resume path).

Anything else returns to the sequential path unchanged.

### 2. Chunks, ledger, and resume

- The data lands in `<part>.parallel`, preallocated to the final size; the
  ledger is `<part>.parallel.json` (`ParallelDownloadState`).
- The file is split into fixed `PARALLEL_CHUNK_BYTES` (16 MiB) chunks fetched
  by up to `connections` (2..16) workers pulling from one shared pending queue.
- The ledger records url, source, size, chunkBytes, ETag/Last-Modified,
  sha256 and the indices of COMPLETED chunks. It uses the same identity rules
  as the sequential sidecar: a changed URL/digest/size/validator or a ledger
  older than the 24 h TTL discards the temp pair; a matching ledger resumes
  ONLY the missing chunks (`resumedFrom` = bytes already done).
- A chunk is at most `PARALLEL_CHUNK_BYTES` of rework after a crash; the ledger
  is rewritten atomically-enough (small JSON) after each completed chunk.
- Inside a chunk, a truncated body or a transient error retries with
  `Range: bytes=<chunk start + written>-<chunk end>` (bounded attempts with
  backoff).
- A body that stops delivering bytes for 30 s is treated as a transient
  failure, keeping the bytes already written.
- Cancellation (`signal`) keeps the temp file and ledger and answers
  `download-aborted`; the next click resumes it.

### 3. Fallbacks never discard a valid prefix

- A ranged request answered with `200` (host stopped honouring `Range`) drops
  the parallel temp pair and lets the sequential path start over — a restart
  from zero, never a splice.
- A sequential `416`/`200`/`200-from-zero` mismatch inside the ranged path is
  reported as a normal `download-failed` and retried by the caller.
- `cleanupAssetPart` removes both pairs (`<part>`, `<part>.json`,
  `<part>.parallel`, `<part>.parallel.json`), and `part-sweep` reclaims
  abandoned `.parallel` files exactly like `.part` (same 7-day window).

### 4. Finalize is unchanged

On success the temp file is renamed onto `<part>`, the ledger is removed, and
the same `finish()` runs the `sha256` verification every other download runs.
Verified bytes, a missing digest, and the caller's rename/mark steps are
identical to the sequential path.

### 5. The connection count is an operator setting with a default

`local-settings.json` gains `downloadConnections` (integer 1..16, default
`DEFAULT_DOWNLOAD_CONNECTIONS = 6`; absent/default stored by absence like
`egress`). `1` disables parallelism without a code change; the console's Local
Model Settings page shows the effective value with a source badge and saves it
with the rest of the form. The value is read per attempt, so a change applies
to the next file without a restart.

### 6. Operator controls: pause, resume, cancel, restart

Every local-model transfer (engine install, installation asset, Hub weights,
catalog model, companion files) AND the GitHub-sourced proxy core and geo
databases (mihomo binary + geoip/geosite, same `downloadAssetToFile` core)
expose the same four actions, all backed by the existing staged-file contract:

- **Cancel** aborts the gateway job (`/engines/transfers/cancel`) and keeps the
  staged `.part` / `.parallel` files; the next Download resumes.
- **Pause** is a gateway cancel plus a retained console entry and request
  descriptor; **Resume** re-runs that descriptor and continues from the staged
  bytes (Range/If-Range or the parallel ledger).
- **Restart** sends `restart: true` on the download request: `discardPartial`
  removes the staged pair before the first attempt (`downloadAssetToFile`; the
  model-store retry loop passes it only on attempt 1 so a transient retry still
  resumes). An active run is cancelled and awaited before the fresh request
  opens, and `installArchiveToDest` holds the same per-part lock so a restart
  cannot delete a part an old stream is still writing. Descriptors persist the
  recipe (not the flag) across reloads.

## Consequences

- Large single-source downloads (Hugging Face models, GitHub assets when no
  mirror is configured) use the host's uplink instead of one throttled stream;
  existing resume, digest, and cleanup behaviour is preserved.
- Concurrent streams share bandwidth with other traffic on the same host; the
  modest default (6) and the 1-off switch bound that.
- Losing a process loses at most one chunk per worker (chunk granularity), not
  the whole file; per-chunk partial bytes within a live run are resumed.
- Multi-source mirror failover remains sequential and unchanged.
