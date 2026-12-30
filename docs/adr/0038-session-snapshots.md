# ADR-0038: Session Snapshots — A Semantic Transcript Plane for Conversation Handoff

## Status

Implemented — 2026-12-02.

Governs: `backend/src/snapshot/{types,view,media,media-fs,store,bundle,write-worker}.ts`
(new module),
`backend/src/pipeline/orchestrator.ts` (§2B' request freeze, §8B per-request
snapshot write),
`backend/src/server.ts` (`/api/admin/sessions/:id/snapshot*`, `/resume`, import),
`backend/src/config/{types,index,schema}.ts` + `migrations/v10-to-v11.ts` (the knob),
`backend/src/config/comments-{en,zh}.ts` (console comment dictionaries),
`backend/src/config/env.ts` (`snapshotsDir`), `backend/src/ir/media.ts` (shared MIME table),
`backend/src/utils/session-file.ts` (shared session-file sanitizer).

## Context

The gateway holds conversation identity, routing state and observability, but no
**replayable transcript**. Three planes exist today and none serves a handoff:

- **Session entity** (`session/session-manager.ts`) — routing state only. The
  one text field, `firstUserMessage`, is capped at 200 chars; system prompts,
  tool definitions and assistant output are absent by design.
- **Trace** (`trace/tracker.ts`) — `userPromptSummary` (≤200 chars, prompt-start
  turns only) and counters. `ExecutionTrace` has NO field carrying assistant
  output at all.
- **Capture archive** (`capture/recorder.ts`, `requestCapture`) — byte-faithful
  HTTP wire bodies. It DOES hold system messages and tool definitions, but as a
  DEBUG plane it is the wrong handoff carrier four ways: off by default;
  quadratic growth (every turn resends and re-stores the full history); a 7-day
  retention clock plus a per-session seal; and irreversible secret redaction
  forced on at write time (`redactSecrets: false` is ignored), so a re-export
  cannot recover a value it already masked.

`RespNode` (`session/resp-store.ts`) stores canonical `input`/`output` items but
only `input`/`output` — NOT `tools` / `instructions` / `toolChoice` /
`generation` / `text`, which live on the top of `CanonicalRequest`. Resuming from
it would silently drop every tool definition. It is also Responses-surface-only
and 7-day TTL.

A conversation moved to another instance (or handed to another client) needs the
model's own view of the turn: `instructions`, the system/developer messages, the
tool DEFINITIONS and their `toolChoice`, the reasoning signatures that MUST be
replayed unchanged, and the call/result correlation ids. Missing any of those
either fails upstream with a 400 or — worse — silently changes semantics.

## Decision

### 1. A fourth observation plane, separate from capture

`<env>/snapshots/` — NOT under `capture/`. One JSONL line per completed MODEL
REQUEST (incremental, ~O(requests); a user turn with a tool loop appends one
line per request, all stamped with the same `turnIndex`), plus a
content-addressed `media/` dir. The two planes have different
lifetimes (capture = 7 days / debug; snapshot = 30 days / handoff) and different
shapes (byte-faithful vs semantic); sharing a directory would tie one retention
policy to the other. `EnvPaths` grows `snapshotsDir`, so env sizing, sandbox
reset and deletion cascades see it like every other state dir.

> Amended 2026-12-02: this section originally read "one JSONL line per TURN,
> ~O(turns)". The shipped store has always appended per COMPLETED model
> request — a tool loop produces several lines sharing one `turnIndex`
> (ADR-0024) — and the console toggle plus the config comment dictionaries
> inherited the wrong "per turn" claim; they now say "per model request"
> (`settings.snapEnable`, `sessionSnapshots` comment). Because every line
> embeds the full accumulated history, BYTE totals still grow quadratically in
> requests, with a far smaller constant than capture (canonical view,
> pre-compression, media stored once); line COUNT is linear in requests.
> Whether to collapse a tool loop's lines into one line per turn is an OPEN
> storage question — handoff and resume read only the last COMPLETED line, so
> a collapse would only drop interrupted-attempt fragments the console renders
> (ADR-0040).

### 2. What one line stores — the whole replayable request, not just text

`SnapshotTurn` (the type keeps the ADR-0024 `turnIndex` stamp, but one line is a
per-request record, not a whole turn) = `{ schema, kind, sessionId, turnIndex,
requestId, ts, servedModel, request, response, media? }` where `request` is the
pre-compression
canonical view (`model`, `instructions`, full `input`, `tools`, `toolChoice`,
`parallelToolCalls`, `generation`, `text`, `reasoning`) and `response` is
`{ status, reason, output, usage }`.

`sessionId` is repeated on every line because the file NAME is a sanitized/hashed
form and cannot be reversed — the same self-describing discipline as a capture
event naming its own `sessionId`.

**Frozen, deliberately:** carrier cache controls (`cache` breakpoints,
`prompt_cache_key`, …) and `vendor` bags are stripped at both the part and item
level. A KV prefix cache is keyed by bytes AND serving provider/account and
cannot hit on another instance; carrying stale breakpoints into a handoff only
invites a misleading hit rate (the same reasoning as `carrierExtensions: false`
for a generic OpenAI-compatible upstream). Everything load-bearing —
`instructions`, system/developer items, tool definitions with `strict` /
`parameters` / `description`, `toolChoice`, `ReasoningItem.signature` /
`.encrypted`, tool-call ids and `tool_result.callId` — is preserved verbatim.

### 3. The write seam is the trace seam, pre-compression

The store is fed from `processInternal` at the SAME block that records the trace
(`orchestrator.ts` §8B): that is the only place the canonical `finalResponse`
and the ids (`sessionId`, `requestId`, `turnIndex`, `isPromptStart`) are
co-scoped. `ExecutionResult` does not carry `turnIndex`, and the transport only
ever sees serialized bytes — so a snapshot cannot be reconstructed downstream;
it must be written here.

The request view is frozen at §2B' — AFTER `repairToolCallPairing` (a dangling
tool result is refused upstream, so the repair is part of "what was sent") and
BEFORE `applyCompression` (which rewrites tool outputs in place for that one
upstream — a handoff must carry what the client meant, not the lossy projection
the gateway applied). The freeze is a private deep clone the store owns, taken
only when the plane is enabled, so a disabled feature costs nothing on the hot
path.

> Amended 2026-12-03: the record is ASSEMBLED OFF the main thread. `recordTurn`
> only clones the response output and posts the turn to a write worker
> (`snapshot/write-worker.ts` — a second compiled entrypoint, same treatment as
> the history-delete worker); base64 decode + sha256, the content-addressed
> media write (whose Windows `rename` retry busy-waits), the cap check and
> `incomplete` marker, `JSON.stringify`, `Buffer.byteLength` and the append all
> run there. Measured on the same machine, the request path's share of a 4 MB
> text turn fell from ~4.1 ms p50 / 23 ms p95 to ~0.36 ms / 0.57 ms; a fresh
> 2 MB media payload from ~6.1 ms to ~1.9 ms (the remainder is the structured
> clone into the worker). Sweep safety is preserved by ORDER, not by timing: the
> worker first PROBES the digests (a sink that declines the offload, so nothing
> is rewritten) and the main thread pins them in `pendingMedia` BEFORE any
> payload file exists — even a wall-clock jump across the media-write window
> cannot collect a payload the turn will reference. If the worker cannot be
> spawned, or dies later, the serialized inline chain takes over; a turn posted
> to a dead worker is DROPPED, never retried, because the worker may have
> appended the line before dying and a duplicated transcript line is worse than
> a missing one (fail-open observability). A graceful shutdown AWAITS `flush()`
> before exiting — bounded by `SNAPSHOT_SHUTDOWN_FLUSH_MS` (2 s) — because a
> fire-and-forget flush can no longer outlive `process.exit()` once the
> assembly runs on another thread.

### 4. A truncated record is a WRONG record — the store halts instead

When one request's record exceeds the ceiling (`maxTurnMB`, default 8 MB — the
config KEY keeps its historical name), the store
writes a terminal `incomplete` marker (`kind: 'incomplete'`) and stops appending
for that session. Export and resume REFUSE on it (409). This is the one place
this design intentionally diverges from the capture archive's `...[TRUNCATED]` +
`repairTruncatedJson` posture: a debug log that lost bytes is still debug data,
but a transcript that lost a tool result or a system block is a conversation the
model will misread. Handing one over silently would be the worst outcome.

### 5. Resume = the last completed record's own input + its output

`resumeView()` returns the LAST COMPLETED record's `input` (which is already the
full accumulated history — the client resent it) plus its `output`, rehydrated
from media. It does not fold deltas across the records of a turn: the last
request is exactly what a
client would resend on its next turn, so appending the last response reproduces
the next request's history without re-deriving a boundary (ADR-0024: never
re-derive). Refuses on an incomplete session.

### 6. Portable bundle — its OWN envelope, not the env book-set

Format `ocr-session` v1, file `*.ocr_session.zip` = `manifest.json` +
`transcript.jsonl` (the exact per-record lines) + `media/<sha256>.<ext>`. The env
archive (`ocr-env`, ADR-0007) keeps a CLOSED two-key payload whitelist and
explicitly excludes captured/session bytes — folding a transcript into it would
reopen the decision that exists to keep secrets out of a shareable book-set. A
session bundle is per-session, operator-initiated, and never touches the env
archive pipeline.

Import verifies everything before writing: manifest shape, `format`/`version`/
`schema`, a `sha256` per declared entry (a truncated or tampered bundle is
refused WHOLE, never half-imported), an undeclared-entry refusal (the whitelist
spirit of the env-archive guard), and a turn-count agreement. A target id
collision is a 409 — merging into a live conversation would silently append to
someone else's history.

### 7. Config: `sessionSnapshots`, default **ON** (amended 2026-12-02)

`{ enabled, dir?, retentionDays=30, maxTotalMB=1024, maxTurnMB=8 }`.

**Amended from the original "default OFF".** The first cut reasoned by analogy
with `requestCapture` — "the transcript holds full conversation text, so opt in".
That analogy does not hold, because the two planes fail differently:

| Plane | When disabled |
|---|---|
| `requestCapture` | You lose a COPY of the traffic. Routing, sessions and the console all still work. |
| `sessionSnapshots` | You lose the FEATURE — the console's message list/tree and the whole handoff surface have nothing to read. |

A log plane defaulting off costs a copy; a plane that is the PREREQUISITE for a
visible feature defaulting off ships something that looks unimplemented. That is
exactly what happened in practice: the message view read "no transcript" on every
session because the plane had never been on. `tracePersist` — the other
observation plane — is already ON by default for the same reason.

The disk/privacy bound is not weaker for it: 30-day retention, a 1 GB directory
cap, and an 8 MB per-request-record cap. An operator who wants nothing on disk
sets
`enabled: false` — an explicit opt-out, which is the right direction for a knob
whose off state removes a capability.

**No secret redaction, by decision.** `requestCapture` force-redacts credential
shaped strings (`redactSecrets: false` is ignored). This plane does NOT, and that
is deliberate: a handoff transcript is a fidelity instrument — the resumed
conversation should carry exactly what the model saw, and blanket redaction would
silently rewrite the history being moved. The privacy control here is the
retention window and the caps, plus the opt-out; not content rewriting.

Schema bumps v10 → v11 with an identity transform and one layout row
(`ops.sessionSnapshots` ↔ `sessionSnapshots`) — the v5/v6/v8 precedent: a disk
path absent from the layout table is silently dropped in both directions, so the
row is what makes the knob persist; the bump is what makes a saved file declare
its layout. Hot-applied on config save like `requestCapture`.

### 8. Context breakdown — a read-time projection (amended 2026-12-30)

The console's context dialog reads ONE stored record and projects it into
structural sections: system prompt (`instructions` + system messages),
user / developer messages, assistant messages, reasoning, tool calls, tool
results (grouped by the matching `tool_call`'s tool name), tool definitions
(grouped by `ToolDef.type`), and everything else (`compaction`,
`item_reference`, `extension`). `GET /api/admin/sessions/:id/context`
(optional `?requestId=`, default latest stored request) serves it; 404 when
the session has no snapshot transcript.

- Sections are estimated from UTF-8 BYTES with `PROMPT_BYTES_PER_TOKEN`
  (≈ 3.6 bytes/token), never a tokenizer the gateway does not have; the UI
  marks them `≈`. Media parts are counted, never byte-estimated.
- The TOTAL (`usedTokens` / `windowTokens` / `usedPercent` / `freeTokens`) is
  a different fact: provider-reported prompt tokens from the trace (falling
  back to the stored response usage) against the SERVED request's model
  (`trace.execution.modelUsed ?? turn.servedModel`) declared
  `contextWindow`. An undeclared window stays null rather than guessed.
- The snapshot is pre-compression while usage is post-gateway-compression;
  a compressed request carries `compressed: true` and the UI says the
  sections show what the client sent while the total is reported usage.
- The payload also carries session-level counts read from the trace ring:
  `compactionCount` (traces whose turn decision is `compaction_handover` or
  `ambiguous_compaction` — client context compactions) and
  `gatewayCompression` (`compressedTurns` = requests with at least one applied
  gateway stage, per-stage `rtkTurns` / `headroomTurns` / `cavemanTurns`, and
  `skippedTurns`). The console renders both as stat tiles beside the section
  table; per-row columns show estimated tokens, share of the estimated prompt,
  and share of the declared window (the last column disappears when the model
  declares no window, while the share column always remains).
- Client-side concepts the gateway cannot observe (instruction files, skills,
  auto-compact buffers, client threshold percentages) are NOT fabricated.

## Consequences

- A conversation can be exported from one instance and imported into another as
  a faithful transcript, or read as a transport-neutral resume payload that a
  client can resend on its own wire.
- The transcript stays moveable: one line per completed model request (line
  count linear in requests) and media deduped by digest, so a resubmitted
  screenshot lands once. Byte totals still grow quadratically in requests
  because every line embeds the full accumulated history — but with a much
  smaller constant than the capture archive's wire bodies (canonical view,
  pre-compression, no base64 duplicates).
- Retention (30 days default) is independently tunable and does NOT inherit the
  capture archive's 7-day clock.
- Deleting a console session cascades to its snapshot file (media is shared by
  digest across sessions, so it is left to the retention sweep). The sweep
  derives media liveness from the surviving transcripts and never collects a
  payload that a queued (not yet durable) append still references — a grace
  window alone cannot survive a wall-clock jump in front of the write queue.
- Enabling the plane adds one deep clone of the request per model request on the
  hot path (bounded by the body size already admitted); disabling it adds
  nothing.
- The plane is NOT a routing input and NEVER read on the request path — it is
  observation only, like the trace and capture planes (ADR-0024 vocabulary).
- Media offload reuses the capture archive's naming rules (`<sha256>.<ext>`,
  content-addressed, deduped) via the shared `ir/media.ts` table and
  `utils/session-file.ts` sanitizer, so a payload named by one plane is named
  identically by the other.

## Alternatives considered

- **Reuse the capture archive as the handoff carrier.** Rejected: default off,
  quadratic, 7-day clock, per-session seal, and irreversible write-time redaction
  — a debug plane cannot be re-purposed as a fidelity-critical transfer format.
- **Reuse `RespStore` nodes.** Rejected: no `tools` / `instructions` /
  `toolChoice` / `generation` / `text`, Responses-surface-only, 7-day TTL.
- **Fold into the env book-set (`ocr-env`).** Rejected: that envelope's closed
  whitelist exists to keep captured/session bytes out of a shared archive
  (ADR-0007); a session bundle is a different lifecycle and a different trust
  decision.
- **Truncate an oversized record like capture does.** Rejected: a partial
  transcript is a wrong conversation, not a smaller one (§4).
