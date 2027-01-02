# ADR-0039: Conversation Handoff — Message Tree, List/Tree Views, pi/omp/opencode/claude/codex/gemini-cli/qwen-code Migration

## Status

Implemented — 2026-12-02 (amended 2026-12-30: added `claude`, `codex`,
`gemini-cli` and `qwen-code` targets, verified against real installs; handoff
target labels now mirror the client metadata labels — `Pi`, `OMP`, `OpenCode`,
`Claude Code`, `Codex`, `Gemini CLI`, `Qwen Code`).

Governs: `backend/src/snapshot/tree.ts` (message-tree derivation),
`backend/src/snapshot/handoff/{transcript,compress,summarize,jsonl-writer,claude-writer,codex-writer,gemini-writer,qwen-writer,opencode-writer,index}.ts` (new),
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
   conversation where the user forked a branch (the supported clients all
   support it) would therefore be flattened into one interleaved file, i.e. a
   WRONG transcript.
2. **Can a conversation be MOVED into a client the user actually uses?** Reading
   the transcript in the console is not the same as continuing it in one of
   the supported clients. The clients disagree on storage, and one of them has
   no writable session file at all.

Verified first-hand against real installs (2026-12-02, Windows; `claude`,
`codex`, `gemini-cli` and `qwen-code` added 2026-12-30):

| Client | Storage | Read-back verb |
|---|---|---|
| pi | `~/.pi/agent/sessions/<slug>/<ISO>_<uuid>.jsonl` — a JSONL TREE linked by `id`/`parentId` | `pi --export <file> <out.html>` |
| omp | `~/.omp/agent/sessions/<slug>/<ISO>_<uuid>.jsonl` — same tree, plus a `title` header line and a single-string `model_change` | `omp --export <file>` |
| opencode | a daemon-held sqlite db (`~/.local/share/opencode/opencode.db`: `session_v2` / `session_message` / `session_part`) — NO writable file | `opencode session export <id>` / `opencode session import <file.json>` |
| Claude Code | `~/.claude/projects/<slug>/<sessionId>.jsonl` — a `parentUuid`→`uuid` chain; slug = working dir with every non-alphanumeric char → one `-` | `claude --resume <sessionId>` (verified 2.1.358) |
| Codex CLI | `~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<local stamp>-<uuid>.jsonl` — rollout JSONL, discovered by file alone | `codex exec resume <id>` / `resume --last` (verified 0.166.0) |
| Gemini CLI | `~/.gemini/tmp/<project-slug>/chats/session-<UTC stamp>-<shortId>.jsonl` — JSONL plus `projects.json` / `.project_root` project registration | `gemini --resume <sessionId>` (verified 0.74.1) |
| Qwen Code | `~/.qwen/projects/<slug>/<sessionId>.jsonl` — JSONL with a cwd-derived project slug and Anthropic-style content blocks | `qwen --list-sessions` / `qwen --resume <sessionId>` (verified 1.0.0-preview.1) |

## Decision

### 1. The message tree is DERIVED, and a divergence is a BRANCH, not a splice

`buildMessageTree` walks the stored records in write order and treats each as a COMMIT:

- A node is one canonical item; its id is a Merkle `sha16` of
  `parentId \0 SessionManager.serializeMessage(item)` — the SAME canonical form
  the session anchors hash (tool-call argument JSON normalized, cache
  breakpoints and volatile wrappers dropped). Including `parentId` keeps
  repeated prompts or answers at different positions as distinct nodes, while a
  checkout of an abandoned branch re-derives the same ids and reuses them.
- A commit's INPUT is the history that request carried; its OUTPUT is what it
  produced. Output nodes hang off the last input node.
- **`extendsPrevious`**: derivation aligns each commit's input against the last
  completed commit's topological root-to-leaf tree chain rather than doing a
  byte-strict prefix test: a client legitimately drops non-replayable items
  (`reasoning`, empty assistant messages) and may resend reasoning before the
  answer it belongs to (within a small reorder window, tracked per turn without
  mutating the base and verified against the following input items via
  `canMatchAhead` so a dropped replayable item is never grafted as a phantom
  ancestor; matched prefixes also advance past already-consumed non-replayable
  descendants before any fork or revert, and continuing from a checked-out
  branch extends beneath a sole dead-end non-replayable leaf tail
  (`nonReplayableLeafTail`) rather than creating a dead-end fork). Dropping a replayable base item or
  retreating is NOT an extension — it is marked `extendsPrevious: false` with a
  `branchDepth`, and the tree grows a second root/child instead of being spliced
  into one line.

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

The neutral transcript (`buildHandoffTranscript`) is built ONCE so the targets
cannot drift. It mirrors pi/omp's `content[]` vocabulary (`text` / `thinking` /
`toolCall` / `image`) because that is the richest of the file-backed clients;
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

`GET /api/admin/sessions/:id/handoff/export?target=pi|omp|claude|codex|gemini-cli|qwen-code&workingDir=…&mode=…&model=…`
renders the SAME session JSONL a migration to that client would write and
returns it as an attachment (`application/x-ndjson`), writing nothing into any
client directory. One renderer per target (`renderJsonlSession`,
`renderClaudeSession`, `renderCodexSession`, `renderGeminiSession`,
`renderQwenSession`) serves both paths, so a downloaded file and a migrated one
can never drift apart; every render mints a fresh uuid, so repeated downloads
never collide. The snapshot gates AND the mode preparation are the migration's
own (§8 — a compact export issues the same summarizer call), so an export of a
truncated conversation would be a file the operator believes is whole.
`workingDir` only rides in the session header/records (`cwd` for
pi/omp/claude/codex/qwen-code, `projectHash` for gemini-cli; the file lands
wherever the operator saves it), so it defaults to the gateway's own cwd.
opencode has no JSONL session format and is refused (`session import` JSON is
its export shape, reachable through migration); the console exports the pi
flavor when OpenCode is the selected target.

### 4c. Claude Code: write the chain JSONL directly (`claude`)

Verified against Claude Code 2.1.358 (2026-12-30, Windows). Claude Code stores a
session as `~/.claude/projects/<slug>/<sessionId>.jsonl` — one `user` /
`assistant` line per message linked by `parentUuid` → `uuid`; the file's base
name IS the session id (`claude --resume <sessionId>` reads it). The `projects`
slug is the resolved working directory with EVERY non-alphanumeric character
replaced by one `-` (`D:\OpenHub\omnicell-router` →
`D--OpenHub-omnicell-router`, no surrounding `--`), measured on real dirs.

- a text-only user turn carries a plain string `message.content`; images and
  `tool_result` lines carry the Anthropic block array (`image` =
  `{type:'image', source:{type:'base64', media_type, data}}`, `tool_result` =
  `{type:'tool_result', tool_use_id, content, is_error}`);
- an assistant line carries the Anthropic Message object (`text` / `tool_use` /
  signed `thinking` blocks, `stop_reason`, zeroed `usage`, model = first served
  model ref); a `tool_use` input is the parsed argument object;
- system messages have no per-message slot in the file (the client supplies its
  own), so they are dropped as opencode's writer does; assistant images have no
  Anthropic assistant-content slot and are dropped; unsigned thinking is not
  written (Claude Code strips it on read anyway);
- resuming a file written this way replayed user text, images, tool_use and
  tool_result into the outgoing request (verified against a local capture
  endpoint).

### 4d. Codex CLI: write the rollout JSONL directly (`codex`)

Verified against codex-cli 0.166.0 (2026-12-30, Windows). Codex stores a session
as `~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<local YYYY-MM-DDTHH-MM-SS>-<uuid>.jsonl`
(folder and stamp are LOCAL time, `:` → `-`), discovered by `codex exec resume
<id>` / `resume --last` from the rollout file ALONE — no `state_*.sqlite`
`threads` row and no `session_index.jsonl` entry are needed (verified). Each
line is `{timestamp, type, payload}`:

- `session_meta` carries `{id, timestamp, cwd, originator:'codex-tui',
  cli_version, source:'cli', thread_source:'user', model_provider}` — omitting
  the metadata fields made resume fail/hang, and `model_provider` selects the
  provider on resume, so it is read from the user's top-level `model_provider`
  in `<codexHome>/config.toml` (default `openai`) and `cli_version` from
  `codex --version` (falling back to the verified constant). No
  `base_instructions` is written — Codex supplies its own prompt;
- `response_item` lines carry the model-visible history: user messages
  (`input_text` / `input_image` data URLs), assistant messages (`output_text`,
  `phase` = `commentary` when tool calls follow else `final_answer`),
  `function_call` (`call_id` = the neutral call id, `arguments` JSON string),
  `function_call_output` (`call_id`, string `output` or `input_text` /
  `input_image` blocks), and system prompts as a `role:'developer'` message;
- `event_msg` lines (`user_message`, `agent_message`) mirror the turns for the
  TUI transcript; they do not affect replay;
- thinking is not written (Codex `reasoning` needs the provider's encrypted
  content); assistant images have no representation and are dropped; the tool
  result's error flag has no Codex field and is dropped;
- resuming a rollout written this way replayed user text, images, assistant
  text, function_call arguments, function_call_output (including images) and a
  mid-conversation developer message (verified against a local capture
  endpoint).

### 4e. Gemini CLI: write the session JSONL and register the project (`gemini-cli`)

Verified against @google/gemini-cli 0.74.1 (2026-12-30, Windows). Gemini CLI
stores a session as
`~/.gemini/tmp/<project-slug>/chats/session-<UTC YYYY-MM-DDTHH-MM>-<shortId>.jsonl`
(minute in UTC, `:` → `-`; a same-minute collision takes `-1`, `-2` … before the
short id), discovered by `gemini --resume <sessionId>` (also `latest` or a
1-based index) from the chats directory alone. The file is a metadata line
`{sessionId, projectHash, startTime, lastUpdated, kind:'main'}` followed by one
JSON line per message:

- the project slug is NOT a cwd hash: `<GEMINI_DIR>/projects.json` maps the
  lower-cased resolved cwd to a slug (lower-cased basename with non-alphanumeric
  runs collapsed to one `-` and outer `-` trimmed), and
  `<GEMINI_DIR>/tmp/<slug>/.project_root` +
  `<GEMINI_DIR>/history/<slug>/.project_root` carry the ownership marker Gemini
  verifies before reusing the slug. The writer reuses a verifying
  mapping/marker, else claims the slug (`-1`, `-2` on collisions) and writes
  both markers plus `projects.json` atomically. `projects.json` is merged, not
  replaced: unrelated top-level keys and unknown project entries survive, and a
  malformed registry is refused (the write fails visibly) instead of clobbered;
- `projectHash` is sha256 of the case-preserving resolved cwd;
- a user line is `{id, timestamp, type:'user', content:[…]}` with `{text}` and
  `{inlineData: {mimeType, data}}` parts; a tool result is a `user` line whose
  `content` starts with `{functionResponse: {id, name, response}}` — `response`
  is `{output}` on success and `{error}` on failure, with tool-result images as
  sibling `inlineData` parts;
- an assistant line is `{id, timestamp, type:'gemini', content, thoughts: [],
  model, toolCalls?}`; a tool call is `{id, name, args, status, timestamp,
  result:[{functionResponse}], resultDisplay?}`, and `args` is always an object
  (non-object arguments wrap as `{value}`). Adjacent assistant records are
  merged into one `gemini` line, since the CLI stores one line per model turn;
- thinking is not written (the stored `thoughts` field is Gemini's own thought
  record and another vendor's reasoning has no signed replay form); assistant
  images are dropped; system prompts have no per-message slot in the file (the
  client supplies its own) and are dropped;
- resuming a file written this way replayed user text, the assistant reply, a
  `toolCall` + `functionResponse` pair (Gemini CLI injects
  `skip_thought_signature_validator` for historical `functionCall` parts) and
  the appended prompt into the outgoing request (verified against a local
  capture endpoint; the CLI prepends its own `<session_context>` block to the
  first user message).

### 4f. Qwen Code: write the session JSONL under its cwd slug (`qwen-code`)

Verified against Qwen Code 1.0.0-preview.1 (2026-12-30, Windows). Qwen Code
stores a session as `~/.qwen/projects/<project-slug>/<sessionId>.jsonl` (the
older 0.9 `chats/` layout is not written), discovered by
`qwen --list-sessions` and resumed by `qwen --resume <sessionId>` from that
file alone — no per-session directory or state file is needed. `--config-dir`
overrides `~/.qwen`.

- the project slug is the resolved working directory with every
  non-alphanumeric character replaced by one `-` (`D:\OpenHub\omnicell-router`
  → `D--OpenHub-omnicell-router`); a slug longer than 200 chars keeps the first
  200 plus `-` and the base-36 of `Math.abs(djb2(resolved))` (djb2: `h = h*33 ^
  charCode`, seeded 5381). Case is preserved;
- the file opens with `workspace-directories` (`directories: [cwd]`),
  `runtime-config` (`model`, `reasoningEffort: null`, `contextWindow: null`,
  `generation: null`) and `worktree-state` (`worktreeSession: null`) metadata
  records;
- every message record is chained by `parentUuid` → `uuid` and followed by an
  `active-leaf` record (`leafUuid`, `explicit: false`). A human turn is a
  `type:'user'` record (`uuid: "user:<id>"`, `origin`, `humanInput`, `promptId`,
  `requestSetId`, `businessModelKey`) whose `message.content` is a plain string
  for text-only turns and Anthropic content blocks (`text` / `image`) when
  media is present;
- an assistant record carries an Anthropic-shaped Message (`id`, `model`,
  `stop_reason` = `tool_use` when tool calls follow else `end_turn`, content
  blocks `text` / `thinking` / `tool_use`); a tool result is a `type:'user'`
  record holding one `tool_result` block (`tool_use_id`, string or block
  content, `is_error`) and `sourceToolAssistantUUID` pointing at the assistant
  record that issued the matching `tool_use`;
- `last-prompt` and `ai-title` records at the end seed the session list;
  system prompts have no per-message slot in the file (the client supplies its
  own) and are dropped; assistant images are dropped;
- resuming a file written this way replayed every user text, the user image
  (as an OpenAI-compatible `image_url` data URL for a vision-capable model),
  assistant text, `tool_use` (as a `tool_calls` entry), `tool_result` (as a
  `role:'tool'` message) and the appended prompt into the outgoing request
  (verified against a local capture endpoint; the CLI prepends its own
  `<system-reminder>` context blocks and system prompt). A written `thinking`
  block is read back by Qwen Code and folded into the assistant text for a
  plain OpenAI-compatible provider; its signature is left empty because the
  snapshot carries no Qwen-native `reasoning_item` to replay.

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
pi/omp/claude bucket sessions by that directory, gemini-cli registers it as a
project slug (`projects.json` + `.project_root` markers), codex embeds it in
`session_meta.cwd`, qwen-code derives its `projects/` slug from it, while
opencode records it in the session row. A wrong
directory files the conversation under the wrong project, so the console asks
for it explicitly (pre-filled with the gateway's cwd as an absolute-path
starting point) rather than guessing.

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
and its dropdowns — is ONE shared component (`HandoffBar`). Target names come
from one table (`HANDOFF_TARGET_LABELS`) mirroring `RuntimeMetadata.label`
(`Pi`, `OMP`, `OpenCode`, `Claude Code`, `Codex`, `Gemini CLI`, `Qwen Code`), so the picker,
the toast and the client roster call every client by the same name (amended 2026-12-30;
`Oh My Pi` replaced by the metadata label `OMP`). The transcript
dialog keeps it in its footer; the session action bar (one `SessionActions`
component rendered by both the table row and the card header) carries a
handoff button that opens a standalone handoff dialog hosting the very same
bar (amended 2026-12-30). Both entries sit behind the same gate: no snapshot
transcript (404) or an incomplete one leaves nothing to hand off, so the bar
is omitted. The standalone dialog opens without the transcript reader, so its
body is the handoff's confirmation: the session's first user prompt plus the
transcript facts derived from the same tree that gates the bar (current model,
turns, message count, tool calls, referenced media, last active).

The call goes through the gateway's own chat surface, following the
translation plane's loopback pattern: `POST /v1/chat/completions` on the
local port with an enabled API key, `temperature: 0`, and a reserved
`ocr-internal:handoff-compact` session id — the spend and trace are visible in
the console, while the internal row stays out of the sessions list by default
(ADR-0015). Failures (no enabled key → 503; upstream error, empty summary or
a `finish_reason: length` truncation → 502) are refusals carrying the
summarizer's own message — never a silently degraded half-summary.

## Amendment (2027-01-02) — checkout and reorder keep the branch they name

Checking out an abandoned branch reuses that branch even when the client
resends its reasoning before the answer. A reorder may skip only a contiguous
run of already matched non-replayable nodes; it must not jump over an
unconsumed item. A replay whose last commit carried an empty input is a reset
and does not fall back to prompts from earlier commits.

Every commit also keeps its ancestry closed: an existing node is reused only as
a child/descendant of the commit's current tail, or as a still-pending ancestor
already on that chain (the tail never regresses). So every replayable ancestor
of an input or output node is one of that commit's own input items, and every
input node is an ancestor of the commit's output — the bidirectional invariant
pinned by the 500-session randomized property test.

## Consequences

- A conversation reads as a message-level list OR tree in the console, and its
  branches are marked instead of being flattened.
- The same conversation can be continued in pi, omp, opencode, Claude Code,
  Codex, Gemini CLI or Qwen Code as a NEW session; every target verified on
  Windows by writing through the real writer and resuming/reading back through
  the client's own verb (pi/omp export, opencode `session import`, `claude
  --resume`, `codex exec resume`, `gemini --resume`, `qwen --resume` /
  `--list-sessions`).
- The same transcript can be DOWNLOADED as a pi/omp/Claude Code/Codex/Gemini
  CLI/Qwen Code session JSONL without touching any client home (drop-in
  compatible: same body, same file-name convention as a migrated session file).
- pi/omp/claude/codex/gemini-cli/qwen-code migrations are pure file writes
  (fast, offline, no model tokens) in fork and trim modes; compact mode issues
  ONE chat call through the gateway first, priced under
  `ocr-internal:handoff-compact`. A Gemini CLI migration also registers the
  project slug in `<GEMINI_DIR>/projects.json` and its `.project_root` markers
  (a metadata write beside the session file; no sqlite, no daemon). A Qwen
  Code migration writes only the single session JSONL under
  `<QWEN_DIR>/projects/<slug>/`; no project registry or state file exists.
  opencode migrations shell out to `opencode session import`, so they need the
  CLI on PATH and (for the default background service) a reachable daemon.
  Codex migrations additionally read the user's `config.toml` `model_provider`
  and probe `codex --version` (both fall back safely when absent).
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
- **Write Codex's `state_*.sqlite` `threads` row beside the rollout.**
  Rejected: verified that a rollout file alone resumes through `codex exec
  resume <id>` and `resume --last`; touching a live sqlite db buys nothing and
  risks corruption.
- **Write Cursor / Antigravity / Grok Build / Kimi Code session stores.**
  Rejected: Cursor's `~/.cursor/chats/<hash>/<uuid>/store.db` is content-addressed
  blobs keyed by a protobuf-like root blob, Antigravity and Grok keep conversation
  state in sqlite (and Grok's transcripts live in a daemon-held db), and Kimi's
  `wire.jsonl` is an event-sourced log whose replay depends on reducer state;
  none ships an import verb, so writing them would couple the gateway to
  undocumented, live-mutated formats. Gemini CLI and Qwen Code were picked
  instead because each is a plain JSONL session file with a native resume verb
  (Qwen Code needs no project registration beyond its cwd slug).
- **Write Qoder CLI's session JSONL.** Rejected (2026-12-31): Qoder CLI 1.2.1
  does keep plain per-cwd session JSONL under
  `~/.qoder/projects/<slug>/<sessionId>.jsonl` and resumes it, but the format
  could not be verified without real cloud inference: the headless/stream-json
  host never initializes custom providers, and ACP (`qoder --acp`) rejects
  session creation once a custom provider is configured (`Custom Provider
  access is not allowed for the current account.`, because the ACP config path
  disables custom-provider access). Without a local mock model, a
  native-resume round trip would route real account traffic and cannot prove
  the required history/tool/image/thinking mapping, so no writer ships.
- **Infer the working directory from request data.** Rejected: it is not on the
  wire; guessing would file sessions under the wrong project silently.
- **Ship the compressed handoff as mechanical trimming only.** Rejected
  (2026-12-02): agent clients compact by MODEL summarization — deterministic
  truncation drops the semantic state a continuation depends on (intent,
  decisions, what was tried and failed). Mechanical trimming survives as the
  `trim` mode and as the compact mode's input bound, never as the compression
  itself.
