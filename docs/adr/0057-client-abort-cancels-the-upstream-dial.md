# ADR-0057: A Client Abort Cancels the Upstream Dial — One Signal, Zero Accounting

## Status

Implemented — 2026-12-16.

Governs: `backend/src/surfaces/types.ts` (`TransportContext.clientAbortSignal?`),
`backend/src/surfaces/transport-fastify.ts` / `transport-node-http.ts` /
`gateway-chat.ts` (transport-owned `AbortController`), `backend/src/surfaces/
chat-pipeline.ts` + `decision-pipeline.ts` (signal hand-off into the pipeline),
`backend/src/pipeline/orchestrator.ts` (`ProcessContext.signal`, the pool
`clientAborted` result fact, the three pool-consumption short-circuits,
`isClientAborted`, the abort seam of ADR-0040), `backend/src/providers/
registry.ts` (`execute`'s trailing `signal` param, the drain loop),
`backend/src/providers/executors/*` (signal merged into each executor's fetch
controller), `backend/src/providers/base.ts` (`SignalParam`),
`backend/src/plugins/types.ts` (`ChatPluginProvider.createStream` /
`createCompletion` optional trailing `signal`), `backend/src/providers/
executors/plugin-adapter.ts` (forwarding on both plugin methods),
`backend/src/protocols/systemone/{decide,native}.ts` (NATIVE / CONVERTED abort
behavior), `backend/src/resilience/error-classifier.ts` (`ClientAbortedError`
with `breakerExempt`).

Depends on ADR-0040 (the abort seam — where a terminated turn is RECORDED) and
ADR-0005 (`executeCandidatePool` as the one funnel). Complements them: ADR-0040
decided what a dead client's turn *leaves behind in the record*; this ADR
decides what the gateway *does at the moment of the hang-up* — tear down the
upstream dial, and make the hang-up invisible to every resilience and
accounting mechanism.

## Context

Terminating upstream inference on a client disconnect is the top-priority cost
requirement: a stopped turn that keeps generating is pure spend, and for a
long-reasoning model that spend is minutes of billed tokens for an answer
nobody will read. Before this decision the abort was a TRANSPORT-ONLY fact:

1. **The dial outlived the client.** The transport observed `close` and set
   `didClientLeave`, but the orchestrator kept the candidate-pool walk and the
   provider kept the HTTP request running to completion. The turn was recorded
   `aborted` (ADR-0040) — after paying for the whole answer.
2. **The abort was invisible below the orchestrator.** `registry.execute` took
   no signal; no executor could cancel its fetch; the plugin contract had no
   way to express cancellation at all. Any abort semantics had to be invented
   per layer or not exist.
3. **The misfire danger is asymmetric.** A missed abort costs money; a FALSE
   abort kills a live turn — worse, if the false abort were ever recorded as
   model failure it would cool a healthy model and could trip a breaker. Every
   trigger source that claims "the client left" therefore had to be
   adversarially adjudicated before the signal was allowed to cancel anything.
4. **Accounting must not see the abort as a model event.** Five mechanisms
   react to a failed call: the breaker, the failure-events ledger, the
   rate-limiter penalty, the usage ledger, the experience table. The provider
   never failed on a client abort — recording it anywhere would misattribute
   client state to model health (the same principle as the ADR-0038
   operator-state errors).

## Decision

### 1. The transport owns the controller; the context exposes one accessor

The `AbortController` is created and aborted ONLY by the transport that owns
the client socket — `transport-fastify.ts` (request `close` with a
`writableEnded` guard), `transport-node-http.ts` (`req 'aborted'` for the
body window, plus a `res 'close'` listener with the same `writableEnded`
guard for the SSE window — the body is fully read BEFORE any SSE byte, so
`req 'aborted'` cannot fire there), and `gateway-chat.ts`
(the MITM chat seam). `TransportContext.clientAbortSignal?(): AbortSignal |
undefined` is the single exposure point; the pipeline reads it once and hands
the signal DOWN, never lets a lower layer abort on its own behalf.

### 2. The signal threads through every execution seam as an OPTIONAL trailing parameter

One spelling everywhere — a trailing `signal?: AbortSignal`:

- `ProcessContext.signal` → `executeCandidatePool(opts.signal)` →
  `registry.execute(req, model, ctx, ?, ?, ?, source, signal)` (8th param);
  in-place retry backoff sleeps inside `executeCandidatePool` also listen to
  `opts.signal` and wake immediately on client disconnect (2026-12-29);
- every core executor (anthropic-messages, openai-chat, openai-responses,
  google-gemini, http-json, http-stream) merges it into its internal timeout
  controller via a once `abort` listener — one controller per dial, so client
  abort and provider timeout compose instead of racing;
- the plugin contract (`SignalParam`, ADR-cited in `providers/base.ts`) gains
  the same optional trailing param on BOTH `createStream` and
  `createCompletion` — "OPTIONAL in both directions": a host with no signal
  passes `undefined`, a provider that cannot honour it ignores it;
- `plugin-adapter.ts` forwards on both methods (the buffered path included —
  a cancelled turn must stop generating, not bill for output nobody reads);
- the systemone decision surface passes `t.clientAbortSignal()` into
  `runSystemoneDecision`: the NATIVE path forwards it into the vendor fetch
  (real connection teardown), the CONVERTED path threads it into
  `registry.execute` AND uses it to suppress the post-abort repair retry —
  a second full chat call for a client that is already gone is pure wasted
  spend (`decide.ts` checks `signal?.aborted` before every repair).

### 3. The registry drain loop is the transport-independent cancel

For a provider that ignores the signal (an un-updated plugin), cancellation
still exists: the registry's event drain loop throws `ClientAbortedError`
when the signal fires mid-stream — the first event surfaced after the abort
tears the iterator down the same way consumer abandonment does, and the
throw deliberately precedes the accounting path (zero accounting, §5). A
stream whose iterator ends NORMALLY completed upstream and settles its
usage — there is NO post-loop abort re-check, because a completed stream's
accumulated usage frame is a fact already earned, and an aborted-after-
completion signal must not retroactively zero it. The signal makes the
cancel IMMEDIATE; the drain loop makes it UNIVERSAL.

### 4. A client abort is never model evidence — the typed error carries `breakerExempt`

`ClientAbortedError` (`error-classifier.ts`) carries
`readonly breakerExempt = true`. Every resilience path that can see it — the
breaker's exempt check, the failure-events emitter, the rate-limiter penalty —
treats it as client state, never model health. Where the POOL reports the abort
as a RESULT FACT (`execResult.clientAborted`, distinct from success/exhaustion),
the process layer MUST translate it into the typed error rather than frame it
as route exhaustion:

- the direct path's failure branch (`orchestrator.ts` ~2328) rethrows
  `ClientAbortedError` instead of `routeExhaustedError` — exhaustion framing
  would misattribute the turn AND the escalation cascade would treat a dead
  client's turn as a lead failure;
- the cascade-lite failure branch (~2118) rethrows instead of appending to
  `assertionError` — escalation on an aborted lite lead would walk a second
  pool for nobody and pollute `fallbackReason`;
- the escalation-pool failure branch gets the same short-circuit.

`isClientAborted()` (the abort seam's classifier, ADR-0040 §2) reads
`context?.signal?.aborted` alongside `didClientLeave` and the socket probes —
the signal is the third, EARLIEST witness: it fires the moment the transport
aborts, before any stream event has to prove the socket dead.

### 5. Zero accounting on every interrupted call

The invariant: **an interrupted upstream request produces no usage, no cost,
no breaker motion, no ledger event, no rate-limit penalty, no experience-table
write.** Verified structurally:

- the orchestrator's usage block (7b) lives on the SUCCESS path only — an
  abort throws before reaching it, so tracker and experience-table writes are
  unreachable;
- the catch block's `breakerExempt` computation folds in
  `isClientAborted(context)`, and `penalize` + `recordFailureEvent` sit inside
  `if (!clientAborted)`;
- the abort seam records the terminated turn with usage `{0,0}` — deliberately:
  the SNAPSHOT plane (ADR-0040) records the conversation fact, not a billing
  fact;
- the decision surface's rate-limit usage block reads
  `decision.response.usage` — an aborted decision throws before it.

Two inherent under-recording facts are accepted and stated rather than hidden:
tokens the upstream generated before the cancel landed are never reported by
the vendor (no usage event is emitted for a torn-down stream), and output
committed to the client before the abort is recorded as `output: []` — the
snapshot records the interruption honestly without inventing usage numbers.

One exemption is deliberate: the CAPTURE plane (request/response recording,
opt-in) keeps emitting on an abort — the synthetic 499 (`nginx` convention)
finalized by the transport's terminal-send path is a conversation fact the
operator opted into, not a billing or health fact, so the zero-accounting
invariant does not extend to it.

### 6. Misfire prevention is adjudicated trigger-by-trigger, with the server clocks measured

A false abort is worse than a missed one (it kills a live turn), so every
trigger source was adversarially reviewed:

- **Server-level clocks do NOT kill in-flight SSE.** Measured, not assumed:
  with `requestTimeout: 2s` against a 10-second SSE stream, Node 24.16.0 and
  Bun 1.3.14 both delivered 10/10 frames (and 10/10 in the no-timeout control
  — the first probe run's "0/8" verdict was a HARNESS bug, `Uint8Array
  .toString()` does not decode content, which is why every kill verdict in
  this ADR carries a control run). `requestTimeout`/`headersTimeout` cover the
  request-receiving phase; `keepAliveTimeout` covers only the gap BETWEEN
  requests. The server never races the abort signal.
- **The client watchdog starts at the first upstream byte** (`beginSse` fires
  the flush-with-first-chunk), so a slow upstream TTFT cannot be read as
  client silence.
- **`writableEnded` guards the fastify `close`** — a socket closing AFTER a
  fully-written response (keep-alive recycling) is not an abort.
- The stream watchdog (`transport-backpressure.ts`) fires only on TOTAL
  silence beyond the client-side idle budget (`DEFAULT_STREAM_IDLE_TIMEOUT_MS`,
  300 s hardcoded default — NOT the per-provider `streamIdleTimeoutMs`, so
  turning that knob does not change the abort posture; pre-change behavior
  is identical), and Bun's unreliable `close` emission biases the system
  toward MISSED aborts — the cost direction — never toward false kills.

### 7. The dev-tree plugins deliberately do NOT adopt the signal

The four reference model-service plugins (codex-cli-models, qoder-cli-models,
qoder-models, workbuddy-models) keep their five-parameter `createCompletion`:
the contract change is structurally backward-compatible (a five-param
function satisfies a six-param optional-trailing signature), their internal
generators already have the "iterator abandoned → finally closes the
exchange" path, and the drain loop (§3) is their cancel. Forcing the param
into independently versioned packages buys nothing today; `typecheck-plugins`
confirms the diagnostics are byte-identical before and after the contract
edit.

### 8. The Bun observability gap is inherited, not re-decided

ADR-0040 §6 measured that Bun 1.3.14 cannot observe a mid-stream abort from
the application. This ADR does not change that: where the transport cannot
fire `close`, no controller aborts, the signal stays live-but-unaborted, and
the turn behaves exactly as ADR-0040 specifies (completed-upstream over an
abandoned socket, recorded by the next request's truth). On Node the
transport's `close` listener aborts the controller and the whole chain of
this ADR engages. A future Bun that surfaces the event lights the entire
chain up with no code change — the same forward-compat stance as ADR-0040.

## Consequences

- A client disconnect cancels the upstream dial within one event-loop turn on
  every built-in provider — on Node this includes the SSE window (the
  `res 'close'` listener); on Bun the mid-SSE window waits for a write
  failure or the watchdog (§8) — long-reasoning generations stop billing
  the moment the user stops.
- No resilience surface can mistake a dead client for a dead model: the typed
  error is exempt, the pool result is a distinct fact, and the process layer
  short-circuits before exhaustion framing or escalation can see the abort.
- Zero accounting is structural, not enforced by review: the usage block is
  unreachable on abort, and the breaker/ledger/penalty paths are guarded by
  the same `clientAborted` fact the abort seam reads.
- The decision surfaces (chat AND systemone) share the same contract, so a
  cancelled `/v1/systemone` call neither dials a second repair call nor bills
  its dispatch.
- Known cost of the invariant: upstream tokens generated before the cancel are
  invisible to every ledger (the vendor does not report a torn stream), and
  committed-but-unreported partial output is stored as `output: []`. Both are
  under-recording (in the operator's favor), never over-recording.
- The misfire surface is empty as measured: server clocks do not race the
  signal (verified on both runtimes with control runs), the watchdog starts at
  the first upstream byte, and `writableEnded` separates keep-alive closes
  from real aborts.

## Alternatives considered

- **Have each executor create and watch its own socket probe.** Rejected:
  seven layers re-deriving "did the client leave" is seven chances to
  disagree; the transport already owns the socket, so it owns the controller.
- **Cancel at the pool level only (no executor signal).** Rejected: between
  two pool attempts the current dial still runs to completion — the whole
  point is stopping the billed generation, not just stopping the retry ladder.
- **Record the abort as a soft failure event (severity `info`).** Rejected:
  the failure ledger's contract is MODEL-Call failure (ADR-0013); a client
  hang-up in it re-teaches every consumer the wrong attribution, and the
  10-second storm coalescing would spend its window on client retries instead
  of model incidents.
- **Bill the partial tokens with an estimate.** Rejected: an invented number
  in the usage ledger is worse than a documented zero — the snapshot records
  the interruption (ADR-0040), the billing records nothing, and the gap is
  stated here rather than papered over with a guess.
- **Make the signal REQUIRED once the contract changes.** Rejected: it would
  break every un-updated plugin at load time for a cancel the drain loop
  already provides; optional-trailing is the compatible spelling, and the
  drift checker (`scripts/typecheck-plugins.ts`) pins the contract either way.
