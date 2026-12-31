# ADR-0062 — Protocol-Native Upstream Chain Snapshots

- Status: Accepted (implemented)
- Date: 2026-12-22
- Amended: 2026-12-24 — visible alignment, loopback and overlay ignore a reminted tool-call id when the name and canonical arguments still match, so plugin replay can restore Responses `encrypted_content`
- Amended: 2026-12-31 — the step-6 foreign opaque-state strip applies to every wire change, including Chat-shaped plugin wires that never open a snapshot
- Extends: ADR-0033 (vendor-neutral canonical IR)

## Context

Cross-protocol conversion is lossy in both directions. A chat client can never
replay Anthropic thinking signatures, Anthropic `redacted_thinking` blobs,
Responses `encrypted_content`, or signed tool calls; the same is true for any
protocol-native opaque field the canonical IR carries only as an overlay. The
previous signature-replay bridge injected only a per-surface anchor bundle and
could not preserve a full upstream conversation when the route switched between
target protocols (for example Responses → Anthropic → chat → Responses).

The gateway cannot ask every client agent to understand a foreign protocol and
re-send opaque state. It must keep the upstream protocol's own chain server-side,
apply the client's visible edits onto it, and render the upstream response back
into both the client-visible history and the snapshot.

## Decision

For a **lossy cross-protocol route only**, maintain one protocol-native upstream
chain snapshot per target protocol scope.

### 1. Cross-protocol boundary only

A snapshot is enabled only when the normalized inbound wire differs from the
normalized target wire and both are one of the four native client/upstream
surfaces (`openai-chat`, `anthropic-messages`, `openai-responses`,
`google-gemini`). All 4 × 4 cross-protocol directions are covered, including
Gemini ingress: the path-addressed `/v1beta/models/<model>:<action>` surface (wildcard route `/v1beta/models/*`)
(`:generateContent`, `:streamGenerateContent`, `alt=sse`) participates in the
same attach/commit lifecycle as the other client surfaces. Same-protocol traffic
keeps opaque state on the wire itself and never opens a snapshot; intercepting
it would resurrect state the client deliberately omitted. `systemone` and
plugin-owned wires never open a snapshot.

### 2. Scope, isolation and identity

A scope is derived from the target protocol plus the serving deployment identity:
model, provider, upstream model, endpoint fingerprint and credential fingerprint
/ prefix. `scopeId = sha256(canonicalJson(fields)).slice(0, 32)`. A model or
credential or endpoint change therefore addresses a fresh scope instead of
attaching state to the wrong deployment.

Snapshots are partitioned by `(principalHash, sessionHash)` where
`sessionHash = sha256("session:" + sessionId)` and the principal hash is derived
from the authenticated key identity. **No raw API key, credential material or
session id is stored in a snapshot path or document**; only hashes and
display-safe fingerprints are persisted.

### 3. Frozen client-visible source of truth

At the start of request processing, before `repairToolCallPairing` and any
candidate compression, the normalized client input is frozen as the source of
truth. A per-request directive scrub still applies first, so the snapshot
records exactly what the client sent.

Each snapshot node stores:

- `native`: the target-protocol canonical chain segment, including opaque
  reasoning/signature/encrypted/vendor fields;
- `visible`: the exact client-visible projection of that segment after passing
  through the inbound surface's output projection and cache-marker stripping;
- `links` and `opaqueCount` for deterministic structural matching.

Upward playback aligns the retained snapshot prefix against the normalized
client-visible chain, preserving system/developer items separately (instructions
are re-sent by the client every call and never carry conversation-native opaque
state). Matching is structural by item kind, role, tool name/arguments and order.
A tool-call id is carrier metadata: Chat projection, plugin replay and
`uniquifyToolCallIds` may remint it without changing the invocation, so visible
alignment, loopback and overlay ignore a reminted call id when the name and
canonical arguments still match. A tool-result still pairs by its own call id,
so a swapped result fails closed. Optional reasoning may be omitted on either
side; a reasoning unit present on both sides with different content is an edit
and fails closed. Gemini calls that omit wire ids are correlated from name,
canonical arguments and ordinal.

When native nodes are drafted for the target protocol, opaque state issued by
another carrier is stripped (`stripForeignOpaqueState`); only target-valid
reasoning, signature, encrypted and vendor fields enter the native chain. The
loopback proof compares visible chains with opaque fields ignored
(`visibleChainsMatch(..., { ignoreOpaque: true })`), so signatures the inbound
client cannot render never cause a false mismatch while content, role, tool-call
and ordering mismatches remain fail-closed.

Before native state is attached, the candidate chain is proved through the
inbound surface's exact output projection (`projectNativeChainToInbound` and
`visibleChainsMatch`). Any projection, count, prefix or loopback mismatch drops
the snapshot and rebases from the client chain (`prefix_mismatch`, `trimmed`,
`projection_item_count` or `loopback_mismatch`). System/developer items from the
snapshot are never restored over the client's fresh instructions.

### 4. Downward playback and commit

The raw upstream `CanonicalResponse.output` is captured **before** any surface
stripping (chat signature stripping, Anthropic foreign-signature stripping,
Responses foreign-signature stripping, Gemini foreign-signature stripping). A
response node is drafted from that raw
output and committed only after the final served candidate succeeds. Gemini
response-only carrier metadata (extension items) is excluded from the native
draft, because it has no request-side replay representation. Gemini content-part
thought signatures are kept in the native node, stripped from every foreign
inbound surface's visible projection, and restored onto matching message content
parts when the candidate is attached. On Gemini ingress itself those
Gemini-issued part signatures remain target-valid and stay on the
client-visible chain.

Commit is refused or skipped when the turn was a helper/non-stateful call, the
client had no session, the inbound was Responses with `store: false` or a
`previous_response_id`, the request carried `contextManagement` or a compaction
trigger, the global request carried `store: false`, the response was not
`completed`, the client left before commit, attachment failed, or the response
projection failed. Only the final served candidate's restore plan is committed;
candidate failover attempts never commit.

A successful commit increments the session revision and removes snapshots of
previously active **different** protocols in the same session. Same-protocol
scopes stay addressable for the other deployment scopes. The cleanup count is
reported on the trace.

### 5. Retention policy (Responses)

Responses retention uses the raw client `store !== false` plus the absence of a
`previous_response_id`, not a derived canonical flag. Responses requests with
`previous_response_id`, `contextManagement`, storage disabled or a compaction
trigger disable native-chain attachment and commit (`previous_response_id`,
`store_false`, `context_management`, `compaction_request`). Responses controls
(`store`, `include`, `contextManagement`, reasoning `include`) are stripped from
a candidate that dials a non-Responses wire. A Responses candidate that has a
native-chain plan adds `reasoning.encrypted_content` to `include` when the plan
allows candidate commit; non-Responses wires never receive `include`.

### 6. Candidate pipeline order

Each candidate is a deep clone and chooses its dial wire once. The frozen order
is:

1. clamp output-token limit;
2. strip Responses-only controls for a non-Responses target;
3. temporary tool-call pairing repair on the candidate copy only;
4. per-candidate credential selection;
5. compression once: rtk → headroom → caveman, followed by gateway
   context-budget compaction reusing the same pass;
6. strip foreign opaque state at a cross-protocol / failover boundary;
7. pre-attach strict structural scan (a refusal is a structural skip, no attempt
   or limiter slot is spent);
8. native-chain attach last;
9. post-attach strict gate (including restored opaque state);
10. rate limiter, breaker and execution.

Gateway compression never rewrites the frozen client history or the snapshot;
the snapshot attaches after compression and maps restored native state onto the
compressed candidate structurally. Temporary pairing repairs are preserved in the
candidate output but never enter a snapshot.

Step 6 is independent of snapshot eligibility: snapshot capture is limited to
the four native surfaces, but any wire change strips opaque state the target
cannot verify. A Gemini-wire client replaying a `thoughtSignature` on a
function call against a Chat-shaped plugin model therefore reaches the plugin
boundary with the signature removed (the call name and arguments stay
verbatim) instead of failing the strict `openai-chat` gate.

### 7. Compression and failed candidates

Headroom receives a session key hashed from
`(principalHash, sessionId, scopeId, compressionConfigFingerprint, epoch)`,
never the raw session id or credential material. The epoch is a stable
conversation-root digest (derived from the first finalized epoch item, never the
per-turn request suffix digest), so ordinary turns keep one session key while a
compaction hand-over or fresh topic root rotates it. Different scopes,
candidates, configurations and conversation roots therefore cannot replay each
other's compressed prefix. Headroom writes back only safely compressible plain
text from a read-only Chat projection: instructions and system/developer items
are never rewritten, and opaque state, cache markers, tool metadata and
non-text parts remain untouched in the canonical candidate. A failed candidate
never commits a snapshot node or revision, and its failed attempt does not alter
the next scope's key. A sidecar may retain deterministic replay state under that
hashed key after an attempt fails, but it is scoped to the exact input scope and
epoch and cannot leak into another candidate, session or credential; the gateway
itself persists no failed-candidate epoch state beyond the trace counters.

### 8. Storage, durability and bounds

Layout: `<root>/<principalHash>/<sessionHash>/<scopeId>/` containing immutable
node files `<seq>-<digest16>.json` and an append-only `index.jsonl`, plus a
per-session `manifest.json`.

Memory is the synchronous commit point before any terminal frame; disk
persistence is ordered off the request path:

- write node file → append index descriptor → atomically replace manifest;
- loading verifies every node digest and truncates the index at the last valid
  descriptor, treating a corrupt tail as a miss for that tail;
- memory commit is compare-and-swap on `(revision, incarnation)`, so a stale
  concurrent candidate is rejected (`stale`);
- storage is fail-open: a read/attach/persist/commit error logs and serves the
  response without a snapshot; snapshot failures never turn a served answer into
  an error.

Defaults (`ops.nativeChain`, sized for 100–256+ concurrent sessions): TTL 7 days
(refreshed on reads and commits), 4 GiB total disk budget across up to 4,096
disk sessions, 512 in-memory session headers with a 512 MiB loaded-node memory
cap (cold scopes unload their node arrays to disk while keeping lightweight
`SessionState` CAS revisions resident), 64 MiB per session, 32 MiB per scope,
4 MiB per node, 2,048 nodes per scope. Commits track verified on-disk node files
and newline-terminated `index.jsonl` prefixes in memory so ordinary turns
persist in O(1) filesystem calls without re-scanning directories, yielding to
the event loop in small batches during persistence bursts. Scope trimming drops
the oldest prefix and marks the scope `trimmed`; a `trimmed` snapshot is never
replayed (alignment starts at the client chain's first item), so the next
request rebases from the client chain and the restored opaque history is gone. A
fresh rebase clears the flag. Deleting a session or clearing the store cascades
to memory and disk.

Suffix alignment (matching a trimmed snapshot against the middle of the client
chain) is a known follow-up, not part of this decision.

### 9. Terminal ordering

The streaming relay suppresses protocol terminal events while relaying chunks.
The served candidate's native-chain commit happens synchronously in the
orchestrator's `process` call: for buffered responses it runs before any
response bytes are emitted, while for a relayed stream it runs after the
non-terminal chunks already relayed during the turn and before `process`
returns. The surface then invokes `afterResult` and emits `streamEnd` (terminal event +
summary frame, plus `[DONE]` on wires that emit it; Gemini emits its own
terminal chunk and trailing `ocr-summary` comment with no `[DONE]`). Buffered
responses invoke `afterResult` and encode after `process` returns.

### 10. Relationship to the Responses conversation tree

Two stores carry conversation continuity, and exactly one is authoritative per
request:

| Client shape | Authoritative chain | Cost of losing it |
| --- | --- | --- |
| Stateless (Chat, Anthropic, Gemini, Responses re-sending full input) | native-chain snapshot | degraded: opaque history rebased, request still served |
| Responses with `previous_response_id` | `session/resp-store.ts` conversation tree | hard failure: `previous_response_not_found` |
| Responses with `store: false` | neither (the client opted out of retention) | n/a |

Responses tree nodes and standalone compaction provenance are scoped to the authenticated API key id (or the anonymous principal when authentication is absent). Every node traversed by `previous_response_id` and `/responses/compact` must match that principal, with one migration allowance: a record that names NOBODY (written before ownership existed, or by a transport without a key) is unattributable, so it still answers a scoped read and still leaves with its session. Ownership is EVIDENCE, never a requirement — a record that positively names a DIFFERENT principal is what is refused, for continuation, for a compaction origin and for a session delete. The alternative (treating an unattributable row as foreign) would have made every pre-upgrade conversation uncontinuable at upgrade and every pre-upgrade session permanently undeletable, which is not a security gain: that data was written with no isolation at all. Console-wide administration remains global. Session-scoped deletion checks every archive for another positively-named owner — snapshot transcript, capture archives, traces, native chains, response nodes — and every check FAILS CLOSED when its store cannot be read, so an unreadable archive reads as "not deletable" rather than as permission. Ownership persists in the recovery log and its cold index; secrets are never stored there.

If the Responses recovery index could not be loaded, the deletion preview reports a conflict
and deletion returns 409. Inference continues using resident nodes. For a cold transcript
and native chain with attributed owners, deletion must reconcile their different hash
namespaces through a known key ID. An unresolved pair also returns 409.

A `previous_response_id` request never opens a snapshot (`nativeDisabledReason =
'previous_response_id'`). The tree already stores the RAW upstream output of every
turn, opaque fields and issuer tags included, and the candidate stage strips
foreign opaque state per item (§6 step 6), so a Responses → Anthropic → Responses
route keeps each carrier's own state without a second mechanism
(`backend/tests/session/resp-store-cross-protocol.test.ts`). Two authorities for
one request would have to be reconciled; one per client shape never does.

Because the tree's failure is a hard error, its retention and concurrency bounds
(`ops.responsesChain`) are stricter than the snapshot's:

- retention (default 7 days) is measured from the session's most recent activity,
  never per node, so extending or reading a live chain cannot expire its own
  ancestors;
- up to 256 concurrent active chains stay pinned in memory (extending a chain
  replaces its previous tail slot in place, bounded by a 256 MiB resident-node
  budget that LRU-unpins older chains under oversized tool outputs), and cold
  chain rebuilds share one file descriptor across all ancestors;
- the recovery-log disk budget (default 4 GiB) evicts whole sessions, least
  recently active first; a session active within 24 hours is protected, the
  budget being soft up to 1.5× (6 GiB) and only then evicting (with a warning);
- nodes behind the most recent compaction barrier are the only part of a live
  chain that is dropped, because a rebuild stops AT the barrier;
- boot and compaction stream the log, so memory does not grow with its size.

## Observability

Every request trace may carry `execution.nativeChain`: outcome, protocol, stable
reason code, restored/dropped item counts, committed flag and cleanup scope
count. Opaque payloads, signatures and credentials never appear there. The same
facts are exposed as `X-OCR-Native-Chain-*` response headers and aggregated per
session by the trace tracker (outcome counts, reason counts, restored/dropped
items, commits and cleanup scopes). The sessions console displays the aggregate
on row, card and timeline summary surfaces and each trace row, with names/reasons
in tooltips.

`GET /api/admin/chain-state` reports both stores' budgets and lifetime eviction
counters (snapshot commits, trimmed commits, protocol-switch and size-driven
scope cleanups; recovery-log size, evicted sessions, nodes pruned behind a
compaction barrier), so a broken or rebased chain has a visible cause.

## Consequences

- Signature/opaque-state replay is one mechanism for every cross-protocol
  direction instead of per-surface anchor logic; the old signature-replay module,
  store, tests and headers are removed with no compatibility reader.
- Switching target protocol starts a fresh scope and cleans previously active
  different-protocol scopes; switching deployment within the same protocol uses
  its own scope.
- A client-visible edit that cannot be projected deterministically fails closed
  to a rebase instead of sending stale or mismatched opaque state upstream.
- Cross-protocol traffic gains a bounded, durable per-session snapshot on disk;
  same-protocol traffic pays no snapshot cost.
- Regression surface: `backend/tests/native-chain/native-chain.test.ts`,
  `backend/tests/native-chain/native-chain-store.test.ts`,
  `backend/tests/pipeline/native-chain-e2e.test.ts` (full 4 × 4 protocol
  matrix), `backend/tests/surfaces/surface-gemini.test.ts` (Gemini ingress),
  `backend/tests/providers/plugin-chat-boundary.test.ts` (signed Gemini
  tool-call history on a plugin wire), and `backend/tests/ir/ir-matrix.test.ts`
  (4 × 4 request, buffered and streaming conversion).
