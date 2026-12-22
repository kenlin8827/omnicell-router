# ADR-0062 — Protocol-Native Upstream Chain Snapshots

- Status: Accepted (implemented)
- Date: 2026-12-22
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
Gemini ingress: the path-addressed `/v1beta/models/:modelaction` surface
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
state). Matching is structural by item kind, role, tool call id/name/arguments
and order. Optional reasoning may be omitted on either side; a reasoning unit
present on both sides with different content is an edit and fails closed.
Gemini calls that omit wire ids are correlated deterministically from name,
canonical arguments and ordinal, so their visible and projected chains still
align.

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

Defaults: TTL 7 days, 2,000 disk sessions, 256 in-memory sessions, 16 MiB per
session, 8 MiB per scope, 4 MiB per node, 512 nodes per scope. Scope trimming
drops the oldest prefix and marks the scope `trimmed`; a fresh rebase clears the
flag. Deleting a session or clearing the store cascades to memory and disk.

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

## Observability

Every request trace may carry `execution.nativeChain`: outcome, protocol, stable
reason code, restored/dropped item counts, committed flag and cleanup scope
count. Opaque payloads, signatures and credentials never appear there. The same
facts are exposed as `X-OCR-Native-Chain-*` response headers and aggregated per
session by the trace tracker (outcome counts, reason counts, restored/dropped
items, commits and cleanup scopes). The sessions console displays the aggregate
on row, card and timeline summary surfaces and each trace row, with names/reasons
in tooltips.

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
  and `backend/tests/ir/ir-matrix.test.ts` (4 × 4 request, buffered and
  streaming conversion).
