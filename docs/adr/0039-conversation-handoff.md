# ADR-0039: Conversation Handoff — Message Tree, List/Tree Views, pi/omp/opencode Migration

## Status

Implemented — 2026-12-02.

Governs: `backend/src/snapshot/tree.ts` (message-tree derivation),
`backend/src/snapshot/handoff/{transcript,compress,summarize,jsonl-writer,opencode-writer,index}.ts` (new),
`backend/src/server.ts` (`/snapshot/tree`, `/handoff/preview`, `/handoff/export`, `/handoff`),
`frontend/src/components/SessionMessageView.tsx` + `pages/SessionsPage.tsx` (the
message-level list/tree reading and the handoff card), and
`SessionManager.serializeMessage` becoming public (shared canonicalization).

Depends on ADR-0038 (the snapshot plane) and ADR-0024 (turn vocabulary).

## Context

ADR-0038 gave the gateway a replayable transcript. Two questions remained open:

1. **Is the message chain complete, and is it a TREE?** The snapshot stores one
   record per REQUEST, each holding the full history that request carried. That
   is complete on CONTENT (system prompt, tool definitions, reasoning
   signatures, tool calls/results, media) but it is a SEQUENCE of finished
   prefixes — it carries no `parentId`, and `turnIndex` is a linear ordinal. A
   conversation where the user forked a branch (all three clients support it)
   would therefore be flattened into one interleaved file, i.e. a WRONG
   transcript.
2. **Can a conversation be MOVED into a client the user actually uses?** Reading
   the transcript in the console is not the same as continuing it in pi / omp /
   opencode. The three clients disagree on storage, and one of them has no
   writable session file at all.

Verified first-hand against real installs (2026-12-02, Windows):

| Client | Storage | Read-back verb |
|---|---|---|
| pi | `~/.pi/agent/sessions/<slug>/<ISO>_<uuid>.jsonl` — a JSONL TREE linked by `id`/`parentId` | `pi --export <file> <out.html>` |
| omp | `~/.omp/agent/sessions/<slug>/<ISO>_<uuid>.jsonl` — same tree, plus a `title` header line and a single-string `model_change` | `omp --export <file>` |
| opencode | a daemon-held sqlite db (`~/.local/share/opencode/opencode.db`: `session_v2` / `session_message` / `session_part`) — NO writable file | `opencode session export <id>` / `opencode session import <file.json>` |

## Decision

### 1. The message tree is DERIVED, and a divergence is a BRANCH, not a splice

`buildMessageTree` walks the stored records in write order and treats each as a COMMIT:

- A node is one canonical item; its id is `sha16` of
  `SessionManager.serializeMessage(item)` — the SAME canonical form the session
  anchors hash (tool-call argument JSON normalized, cache breakpoints and
  volatile wrappers dropped). Two branches sharing an ancestry therefore
  collapse onto the same node ids instead of duplicating the shared prefix.
- A commit's INPUT is the history that request carried; its OUTPUT is what it
  produced. Output nodes hang off the last input node.
- **`extendsPrevious`**: a commit extends its predecessor only when the
  predecessor's full node sequence is a strict PREFIX of its own. When it is
  not, the record started from a different branch (a regenerate, a fork, a
  client-side compaction) — it is marked `extendsPrevious: false` with a
  `branchDepth`, and the tree grows a second root/child instead of being
  spliced into one line.

Nothing is inferred from prompt text, message counts or timestamps: those are
guesses, and a wrong guess renders a wrong conversation (the same discipline as
ADR-0024's "never re-derive a turn boundary").

`SessionManager.serializeMessage` is made PUBLIC for this — deriving node
identity from a second, parallel canonicalizer would let the tree and the
anchors drift apart.

### 2. Two readings of one transcript — LIST and TREE (message level)

`SessionMessageView` renders the SAME `nodes` two ways:

- **list** — the merged message stream in write order (what the model saw);
- **tree** — nested by `parentId`, with a branch marker where a record did not
  extend its predecessor.

Both read one payload, so switching never re-fetches and cannot disagree with
itself. This is deliberately a DIFFERENT axis from the pre-existing
request-level `flat`/`tree` toggle on the same page, which groups HTTP
EXCHANGES by `turnIndex` to answer "what did each request cost". The two toggles
coexist because they answer different questions.

### 3. Handoff = a NEW session in the target, never a mutation of our own

`migrateSession` is a one-way pipeline: snapshot turns → neutral transcript →
per-client writer. It writes only into the target client's own store; the
gateway's state and the source session are untouched.

The neutral transcript (`buildHandoffTranscript`) is built ONCE so the three
targets cannot drift. It mirrors pi/omp's `content[]` vocabulary (`text` /
`thinking` / `toolCall` / `image`) because that is the richest of the three;
opencode's flatter shape is a projection of it.

### 4. pi / omp: write the session file directly

Neither ships a "import this transcript" verb (`pi`/`omp` only have
`--from-claude` / `--from-codex`), and driving a TUI to replay a conversation
would consume real tokens and could not reproduce historical tool results. The
file IS the session, so writing it is exactly what the client does. The two
share one writer body with a per-client `profile`:

- omp emits a `title` header line BEFORE `session`; pi does not;
- pi's `model_change` is `{provider, modelId}`; omp's is `{model: "provider/model"}`.

An assistant node's `usage` always carries the full cost block
(`cost: {input, output, cacheRead, cacheWrite, total}` — zeros, like its token
counts): the clients' footer statistics sum `usage.cost.total` unconditionally,
so a usage object without `cost` crashes pi's TUI the moment such a session is
resumed (`Cannot read properties of undefined (reading 'total')`).

Sessions are filed under `<agentDir>/sessions/<slug>/`, where the slug is the
clients' OWN encoding — measured on real trees: `:` and each separator become
ONE `-`, wrapped in `--`
(`D:\OpenHub\omnicell-router` → `--D--OpenHub-omnicell-router--`). Getting it
wrong files the session where the client never looks.

### 4b. JSONL export — the same file, downloaded instead of filed

`GET /api/admin/sessions/:id/handoff/export?target=pi|omp&workingDir=…&mode=…&model=…`
renders the SAME session JSONL a migration to that client would write and
returns it as an attachment (`application/x-ndjson`), writing nothing into any
client directory. One generator (`renderJsonlSession`) serves both paths, so a
downloaded file and a migrated one can never drift apart; every render mints a
fresh uuid, so repeated downloads never collide. The snapshot gates AND the
mode preparation are the migration's own (§8 — a compact export issues the
same summarizer call), so an export of a truncated conversation would be a
file the operator believes is whole.
`workingDir` only rides in the session header's `cwd` (the file lands wherever
the operator saves it), so it defaults to the gateway's own cwd. opencode has
no JSONL session format and is refused (`session import` JSON is its export
shape, reachable through migration); the console exports the pi flavor when
OpenCode is the selected target.

### 5. opencode: synthesize the export shape and use its own `session import`

Writing sqlite under a live daemon (or reproducing its internal schema) would
fight a running process and couple us to an unstable format. opencode DOES ship
`session import <file.json>`, which takes exactly the shape `session export`
produces, so the writer builds that shape and hands it to the CLI. Two
CONSTRAINTS measured against a live install:

- `session_message.id` is a GLOBAL primary key: re-importing an export that
  keeps its ids fails with `UNIQUE constraint failed: session_message.id`, so
  every message id (and the session id) is regenerated.
- The importer REQUIRES `info.projectID` AND `info.location` — omitting either
  is a bare `Bad Request`. The value of `projectID` is NOT validated against a
  directory hash (any stable id is accepted, verified), so it is derived
  deterministically from the working directory: repeated migrations into one
  project converge on one project row instead of spraying a new one per session.
- A `tool` part MUST carry `time` (`{created, ran, completed}`): omitting it is
  rejected with `Missing key at ["messages"][N]["content"][I]["time"]` (measured
  on v2.4.3; text/reasoning parts need no `time`). Assistant messages may omit
  `tokens` / `cost` — both are optional on import and all read planes tolerate
  their absence (verified through `session export`, `session.message.list` and
  `stats` against a live daemon).
- Media: a user attachment rides in the user message's `files[]` as
  `{data, mime, source: {type: 'inline'}, name}` (the shape a native `--file`
  attachment exports; a `{type, url}` file part is rejected with `Missing key at
  ["files"][N]["data"]`). The assistant content union is `text | reasoning |
  tool` only, so an assistant image has NO representation in this target and is
  dropped; a turn that consisted solely of an image is not emitted.

A historical tool result is represented the way opencode itself would: the tool
part's `state` carries the input AND the recorded output, with `executed: false`
marking it replayed rather than live.

### 6. The working directory is an OPERATOR choice

The gateway never sees the client's cwd — no request field carries it — and
pi/omp bucket sessions by that directory, while opencode records it in the
session row. A wrong directory files the conversation under the wrong project,
so the console asks for it explicitly (pre-filled with the gateway's cwd as an
absolute-path starting point) rather than guessing.

### 7. Fail-visibly, never partially

A handoff either creates a complete session or throws with the target's own
message. An incomplete (cap-halted) transcript is refused with 409 BEFORE any
"has turns" test, because the turn that overflowed was never stored — a
truncated conversation must not be reported as merely missing. Media the store
can no longer resolve is reported (`skippedMedia`) rather than written as a
dangling reference.

### 8. Three modes — fork, compact, trim (what LEAVES the gateway)

The neutral transcript can leave in three shapes, chosen per migration via
`mode`; the JSONL export applies the SAME preparation, so a downloaded file
always matches what a migration would write.

- **fork** (default) — every stored part verbatim. A true branch of the
  conversation; the target re-reads images and full tool results itself.
- **compact** — the agent-client semantics: a MODEL reads the conversation and
  writes a structured handoff summary; the summary REPLACES the transcript as
  ONE user message (framing line + summary) in the target session, and the
  title still seeds from the original first user text. This mirrors how agent
  clients (Claude Code, Codex) compact a session — the model summarizes, not
  a truncation rule.
- **trim** — mechanical trimming: thinking and image parts dropped
  (placeholders kept), tool results truncated with a size marker; the
  narrative text stays verbatim. Zero model calls, so it is deterministic
  (same input → same file) and works with no key, no model and no network.

Mechanical trimming therefore survives as TWO things, not one: the `trim` mode
itself, and the input bounding for the summarizer (thinking dropped, images
placeholdered, tool results capped at a HIGHER limit than the trim file's —
the model can still mine detail out of a long result that a target client
would merely re-read). The compression that matters in `compact` is the
model's summary.

The mode is chosen ON the action: the migrate button is a generic trigger
(`Migrate…`) that opens the menu of the three modes with their explanations;
each menu row is an execution choice — picking a mode runs the migration in
that mode, and a single click on the trigger never writes. The header export
follows the last mode picked (verbatim until the first pick), so a downloaded
file always matches what a migration would write (amended 2026-12-30: the
split control's main half ran the default verbatim migration on a single
click; a mode-labelled single button carried the mode in its caption).

The summarizer is an EXPLICIT operator pick, asked AT ACTION TIME: compact has
no standing picker in the footer — clicking the migrate button (or the header
export) opens a model menu anchored to that control, and picking a model
starts that action with it immediately, so a compact run can never happen
without the pick that confirms its cost. The chosen model is carried per
request (`model`), validated on the server (compact without `model` is 400).

The handoff bar — target client, working directory, the migrate mode-menu button
and its dropdowns — is ONE shared component (`HandoffBar`). The transcript
dialog keeps it in its footer; the session action bar (one `SessionActions`
component rendered by both the table row and the card header) carries a
handoff button that opens a standalone handoff dialog hosting the very same
bar (amended 2026-12-30). Both entries sit behind the same gate: no snapshot
transcript (404) or an incomplete one leaves nothing to hand off, so the bar
is omitted.

The call goes through the gateway's own chat surface, following the
translation plane's loopback pattern: `POST /v1/chat/completions` on the
local port with an enabled API key, `temperature: 0`, and a reserved
`ocr-internal:handoff-compact` session id — the spend and trace are visible in
the console, while the internal row stays out of the sessions list by default
(ADR-0015). Failures (no enabled key → 503; upstream error, empty summary or
a `finish_reason: length` truncation → 502) are refusals carrying the
summarizer's own message — never a silently degraded half-summary.

## Consequences

- A conversation reads as a message-level list OR tree in the console, and its
  branches are marked instead of being flattened.
- The same conversation can be continued in pi, omp or opencode as a NEW
  session; each verified end-to-end on Windows by writing through the real
  writer and reading back through the client's own export verb.
- The same transcript can be DOWNLOADED as a pi/omp session JSONL without
  touching any client home (drop-in compatible: same body, same file-name
  convention as a migrated session file).
- pi/omp migrations are pure file writes (fast, offline, no model tokens) in
  fork and trim modes; compact mode issues ONE chat call through the gateway
  first, priced under `ocr-internal:handoff-compact`. opencode migrations
  shell out to `opencode session import`, so they need the CLI on PATH and
  (for the default background service) a reachable daemon.
- The message tree needs the snapshot plane enabled; without it the section
  simply does not render (the plane is opt-in, so absence is the normal case).
- Migration is one-way. Re-running it creates another NEW session; it never
  updates a previously migrated one.
- The tree is observational only — never a routing, budget or quota input
  (ADR-0024 vocabulary).

## Alternatives considered

- **Store a `parentId` on each snapshot turn.** Rejected: the gateway sees HTTP
  requests, not a client's node graph; there is no parent id on the wire to
  record. Deriving it from the commit chain is the only faithful option.
- **Drive pi/omp through a CLI replay.** Rejected: no import verb exists, and a
  TUI replay costs real tokens and fabricates tool results.
- **Write opencode's sqlite directly.** Rejected: live daemon + WAL + internal
  schema coupling; `session import` is the sanctioned seam.
- **Infer the working directory from request data.** Rejected: it is not on the
  wire; guessing would file sessions under the wrong project silently.
- **Ship the compressed handoff as mechanical trimming only.** Rejected
  (2026-12-02): agent clients compact by MODEL summarization — deterministic
  truncation drops the semantic state a continuation depends on (intent,
  decisions, what was tried and failed). Mechanical trimming survives as the
  `trim` mode and as the compact mode's input bound, never as the compression
  itself.
