# ADR-0040: Interrupted Turns and Reverts — Outcome, Branch and Retreat

## Status

Implemented — 2026-12-02.

Governs: `backend/src/snapshot/types.ts` (`SnapshotTurnOutcome` /
`SnapshotAbortReason`, `SnapshotTurn.outcome`), `backend/src/snapshot/store.ts`
(`recordTurn` outcome plumbing, `resumeView` completion anchoring),
`backend/src/snapshot/tree.ts` (replayable-prefix base, `reverted` flag),
`backend/src/snapshot/handoff/transcript.ts` (completion anchoring),
`backend/src/pipeline/orchestrator.ts` (§2B' abort seam, §8B outcome),
`backend/src/surfaces/{types,transport-fastify,chat-pipeline}.ts`
(`didClientLeave`), and the console's message view (`SessionMessageView`).

Depends on ADR-0038 (snapshot plane) and ADR-0039 (message tree, handoff).

## Context

ADR-0038/0039 assumed every stored turn was a FINISHED turn. Three real client
behaviours break that assumption, and each is silent when mishandled:

1. **Client abort (user presses stop).** Verified end to end against a slow SSE
   upstream: the aborted turn used to write NOTHING (`recordTurn` ran only on the
   success path — the throw went straight to the surface catch), and — worse —
   when the gateway instead drained the upstream to completion the turn was
   recorded `completed`, so the transcript claimed the model delivered a full
   answer that the user saw only a fraction of.
2. **Resend after abort.** The client replays the fragment it already holds as a
   normal `assistant` message. Against a naive prefix test that reads as "this
   turn extends the last history", which is false: *the fragment was never a
   completed answer*, so it must not become the comparison base.
3. **Revert / edit-and-resend.** The client goes BACK to an earlier point: the
   new input is a strict, SHORTER prefix of the previous history. That is not a
   branch (a branch diverges at a NEW item) — it is a retreat, and conflating the
   two mislabels the console and, worse, leaves a reverted branch in a migrated
   transcript.

## Decision

### 1. A turn records HOW it ended — not implied by "did it write"

`SnapshotTurn.outcome: 'completed' | 'aborted' | 'failed'`, plus an
`abortReason` (`client-abort` / `upstream-error` / `client-native-error`). Only
`completed` may be replayed as a history prefix. `aborted` keeps whatever output
existed, but is never presented as a finished answer. `response.partialChars`
distinguishes "interrupted after N characters" from "no answer at all".

### 2. An aborted turn is RECORDED, never dropped

`process()` wraps `processInternal` in a try/catch and, when the snapshot plane
is on, records a terminated turn of its own: `aborted` if bytes had already
committed to the client, `failed` otherwise. `recorded` dedupes against the
success path. The user's stop is a fact about the conversation — dropping it
would lose "where I gave up", and a resend that later drops the fragment would
leave its origin unexplained.

### 3. The comparison base is the last COMPLETED turn

`buildMessageTree` keeps `base` = the last `completed` commit's root-to-leaf
tree chain (topological parent-before-child order, never inverted by a client
reorder) along with each item's `replayable` flag (`reasoning` and empty
assistant messages are non-replayable, so a client dropping or locally
reordering them on resend is not a divergence). Reorder lookahead is verified
against the following input items (`canMatchAhead`) so a dropped replayable item
is never grafted as a phantom ancestor, and matched prefixes advance past
already-consumed non-replayable descendants before any fork or revert. An
aborted turn's fragment never becomes that base and never mutates it, so:
- a resend that drops the fragment EXTENDS the last completed history → not a
  branch;
- a resend that keeps it still extends (the fragment is an input item on both
  sides) → not a branch either.

Without this, every post-abort turn read as a fork and the console's branch
badge fired on ordinary retries.

### 4. A retreat is `reverted`, distinct from a fork

`TreeCommit.reverted` is true when the commit's input aligned with a non-empty
prefix of the previous replayable history without adding new items and stopped
before the last replayable base item. An empty input drops the entire prior
history and opens a new root, so it is a divergence (reset), not a revert.
Stopping early WITH new items (even non-replayable ones) is a divergence, not an
extension. `branched` counts only genuine divergences
(`!extendsPrevious && !reverted`), so the branch badge no longer fires on every
revert.

### 5. Resume and handoff anchor on completion

`resumeView()` takes the last COMPLETED turn as its base; if the session's
latest turns are all aborted it falls back to the last completed one, and a
session with no completed turn has nothing resumable. `buildHandoffTranscript`
filters to completed turns before anchoring, so a half-finished answer never
leaves the gateway as another client's history. Both keep the aborted turns
visible IN THE CONSOLE — this only governs what is replayed or exported.

### 6. The runtime limitation, stated plainly

On **Bun 1.3.14** a mid-stream client abort is NOT observable from the
application: measured with a real abort, `req.raw.destroyed` is `true` for every
request (body already read), `res.destroyed` / `socket.destroyed` stay `false`,
`socket.writable` stays `true`, `write()` keeps "succeeding" into a dead peer,
and NO `close`/`error`/`end` event fires on either the request or the response.
Every socket probe tried (`destroyed`, `writable`, zero-byte write, poll on
`req.raw`/`reply.raw`) fails to separate an abort from a normal keep-alive turn.

Consequences, accepted deliberately rather than papered over:
- On **Node** the transport's `close` listener fires and `didClientLeave()`
  reports the abort, so the turn is recorded `aborted`.
- On **Bun** the transport cannot set that flag, so a turn that COMPLETED
  upstream over an abandoned socket is stored `completed`. The load-bearing
  guarantees still hold: the abort seam (no output at all → `failed`) and the
  replayable-base rule (a fragment never anchors a resume or a migration). What
  is lost on Bun is only the "completed but nobody received it" nuance — and the
  client that hung up never got the terminator, so its own next request is what
  re-establishes truth.
- The console shows the outcome and revert markers whenever a runtime SIGNAL
  exists; on Bun the marker simply appears for fewer turns. This is documented,
  not silently absent: a future Bun release that surfaces the event (or a switch
  to a Node transport) lights the marker up with no code change.

## Consequences

- "The user stopped mid-answer" and "the upstream died after the first byte" are
  distinct, stored facts instead of silence.
- Retries after an abort no longer look like forks, and reverts no longer look
  like new branches — the console's branch/abort/retreat markers each mean one
  thing.
- Migration and resume never hand a half-finished answer to another client.
- The Bun limitation is a known, bounded gap in ONE nuance (completed-but-
  undelivered), not a hole in the "never replay a fragment" rule.

## Alternatives considered

- **Truncate + mark, like the capture archive.** Rejected: a transcript that lost
  a step is a WRONG conversation (ADR-0038 §4); recording the outcome is honest,
  truncating the record is not.
- **Invent a socket-liveness probe for Bun.** Rejected after measurement: no
  exposed property or event distinguishes the two states, so any heuristic would
  mislabel normal turns (verified: a poll on `req.raw.destroyed` flagged EVERY
  turn aborted).
- **Drop aborted turns entirely.** Rejected by the operator's explicit choice:
  the interruption is part of the conversation's history and must be visible.
- **Treat a retreat as a branch.** Rejected: it mislabels reverts and inflates
  the fork count on ordinary "go back and rephrase" flows.

## Amendment (2027-01-02) — an aborted fragment is not a graft point

A completed answer that follows an aborted turn attaches to the last node the
client actually resent. The tree may keep the aborted turn's reasoning, but a
fork must not walk onto that fragment and hang the new answer off it. Only a
node written by a completed turn can be a non-replayable tail.
