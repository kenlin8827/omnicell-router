# ADR-0023: Rate-Limit Waiting and the Re-entrant Admission Loop

Date: 2026-11-14 (amended 2026-12-29)
Status: **Proposed** (design ratified before implementation; see Status note)
Governs: `backend/src/server.ts` (inbound auth gate and grace),
`backend/src/ratelimit/rate-limiter.ts` (`peek` / `evaluate` / `penalize`),
`backend/src/pipeline/orchestrator.ts` (`executeCandidatePool`, the outbound cap
gate, KEEP-BOUND, upstream throttle feedback), `backend/src/resilience/error-classifier.ts`
(429 classification and `Retry-After` parsing), `backend/src/utils/retry-after.ts`
(shared RFC 9110 §10.2.3 / §5.6.7 parser), `backend/src/surfaces/retry-after-headers.ts`
(terminal 429/503 `Retry-After` header emitter), `backend/src/surfaces/chat-pipeline.ts`
and `backend/src/surfaces/decision-pipeline.ts` (terminal-send discipline),
`backend/src/config/{index,types,defaults}.ts` (knobs),
`backend/src/config/comments-{en,zh}.ts` (console comment dictionaries).

> **Status note.** The corpus convention (`docs/adr/README.md`) is that every
> record describes SHIPPED behavior. This record deliberately breaks that rule:
> the decision was ratified ahead of the code so the implementation has one
> contract to follow. **Only the Context section is a baseline of current
> runtime behavior**; sections 1–6 (Decision, Configuration, Consequences and
> the checklist) describe the TARGET state. When the code lands, in the SAME
> commit (`AGENTS.md`: code and governing ADR move together): set this Status
> line to `Accepted`, set the Status cell of both ADR index rows to
> `Implemented`, move both diagram companions
> (`docs/design/rate-limit-waiting-flow.md` and its `zh-CN/` mirror) to
> `Implemented`, and refresh the index Core Summary. Until then, treat the
> Decision and Configuration sections as targets.

## Context

Three requirements conflict, and the current code satisfies them only
individually:

1. **A user turn must not be interrupted.** For a coding agent, a 429 or a
   truncated stream discards an in-flight long task and its accumulated
   context. A wait of seconds is far cheaper than an interrupted turn.
   Fast-fail is a last resort, not a default. (The GOAL is turn-level; every
   mechanism below — budgets, re-entry, `committed`, heartbeats — is
   request-level, per ADR-0024.)
2. **Switching paths is expensive.** Rebinding to another credential or model
   burns the upstream prompt cache. A local cap is a hint, not a failure
   (`cap != failure`), so it must never be the reason a bound session moves.
3. **Switching is only legal after the breaker says so.** Upstream truth, not a
   local shaping verdict, is what licenses a failover or a rebind.

The shipped behavior scatters the response across four places, each timing its
own wait independently:

- the inbound auth gate sleeps at most `rateLimit.inboundGraceMs` (shortened to
  `inboundGraceMs` below; default 1 s, hard cap 2 s) and then answers 429;
- the outbound cap gate either skips to the next candidate or, for a keep-bound
  session or the last candidate, **forces the call through a full window** and
  lets the upstream produce the 429;
- an upstream 429 whose stated wait fits the in-place budget (`Retry-After <=
  retry.inplace.maxRateLimitWaitMs`, 30 s since the 2026-12-29 amendment and 2 s
  before it) gets ONE in-place sleep, longer ones fail over and end in a terminal
  error that carries the upstream's own wait as `Retry-After` when no candidate
  is left (before that amendment: a plain execution error with no `Retry-After`
  and no `RateLimit-*` headers at all);
- an upstream 429 without `Retry-After` writes a 60 s shaping cooldown via
  `penalize()`.

There is no per-request waiting budget, so the three waits can stack; there is no
heartbeat, so a long wait becomes a client-side timeout, which is merely an
interruption under another name; and the outbound failure path is the worst of
the four because the client is not even told how long to back off — the terminal
`Retry-After` closes that gap for the exhausted route only, not for a budget
that expires mid-wait.

## Decision

### 1. One re-entrant admission function, not scattered waits

A single internal `admitRequest()` owns admission, the waiting budgets and the
retry counter for ONE inbound request (`requestId`). The unit is the request,
never the user prompt.
Deep layers do not start their own open-ended
waits: they either wait in place under the contract in sections 2 and 3, or
**return to the admission function**.

- At most **2 re-entries** (3 attempts total) per request.
- The two triggers for a return are **internal retry requested** and **call
  failed**, both gated on `!relay.committed` (section 4).
- A re-entry continues the SAME inbound request: no second authentication, no
  second `tryDispatch()` slot consumption (the "denials are not counted"
  contract is preserved), no duplicate usage accounting, no duplicate trace or
  capture terminal.
- Budgets are **cumulative per request**, not reset per attempt. A 30 s budget
  is 30 s across all three attempts combined; otherwise three attempts would
  silently become 90 s and there would be no global budget after all.

### 1.1 Control flow at a glance

```mermaid
flowchart TD
  A["request arrives"] --> B["admitRequest(): cumulative budget + re-entry count"]
  B --> C{"local cap hit?"}
  C -->|"no"| D["dispatch() to executeCandidatePool"]
  C -->|"apiKeys 2s / credentials 30s"| E["peek() probe, lock model x credential"]
  E --> F{"window open?"}
  F -->|"yes"| D
  F -->|"no"| G{"budget or re-entries exhausted?"}
  G -->|"no"| E
  G -->|"yes"| X["timeout exit, section 2.1: re-read verdict"]
  D --> H{"upstream outcome"}
  H -->|"success"| OK["terminal"]
  H -->|"429, RA up to 30s"| I["wait in place on locked model-credential"]
  I --> D
  H -->|"429, RA 30s to 2min"| J["429 + Retry-After"]
  H -->|"429, RA over 2min, switch legal"| K["switch path, rebind"]
  K --> D
  H -->|"429, RA over 2min, switch not possible"| J
  H -->|"no RA, or call failed"| L{"relay.committed?"}
  L -->|"no"| B
  L -->|"yes"| M["close stream, never re-enter"]
  X --> N{"200 SSE headers sent?"}
  N -->|"no"| J
  N -->|"yes"| O["SSE error event with retry_after_ms"]
  J --> CLI["client backs off and retries"]
  O --> CLI
```

> Diagram scope: this is the first flowchart in the ADR corpus, present because
> this record describes a TARGET control flow whose ownership and re-entry
> points cannot be carried by tables. Node labels are part of the contract — the
> zh-CN mirror must stay in step. Thresholds, `Retry-After` value classes and
> response carriers remain normative in the tables of sections 2.1 and 3;
> **where the diagram and a table disagree, the table wins** — the diagram
> answers "who owns the control flow", not "what the values are".
>
> The **full diagrams** (three views: the end-to-end path, the throttle ladder, and
> the timeout exit, with a section map and maintenance rules) are archived in
> [Rate-Limit Waiting — Complete Control Flow](../design/rate-limit-waiting-flow.md)
> ([zh-CN mirror](../design/zh-CN/rate-limit-waiting-flow.md)). The mirror has
> identical node IDs and edge topology; only labels and prose are localized.
> This ADR keeps only the overview, which omits the heartbeat loop and the
> verdict-source branches of Fig. 1.

### 2. Two inbound waiting budgets

| Cap hit | Cumulative budget | Probe interval |
| :--- | :--- | :--- |
| `apiKeys[].limits` (client key) | 2 s | 1 s |
| `credentials:` overlay (outbound, local) | 30 s | 1 s |

Both values are configurable. A probe is a **non-consuming** `peek()` — waiting
never occupies a window slot; the slot is taken by `dispatch()` only when the
call actually proceeds. When `evaluate()` reports a known `msUntilBelow`, the
first probe may sleep straight to that instant (plus small jitter to
de-synchronize peers racing one freed slot) instead of polling; the 1 s interval
is then a ceiling for re-probing after a still-full verdict. Repeated probing is
deliberate: a peer may free a slot, or a new cooldown may be installed while we
wait.

Waiting keeps the **same `model x credential` tuple locked**. No
`selectCredential()` re-run, no `selection.bind`, no rebind — this is the
KEEP-BOUND iron law applied to the wait itself, not just to the refusal.

Only when the cumulative budget or the re-entry count is exhausted does the gate
answer **429 + `Retry-After` + `RateLimit-*`** (value and carrier in section 2.1).
Fast-fail is the last branch of this function, not its entry point.

### 2.1 Budget exhaustion must still return `Retry-After`

On the inbound admission path, exhausting either budget in section 2 is the only
legitimate moment for fast-fail, but "fail" means **the gateway stops waiting on
the client's behalf**, not that the
request is discarded. A client SDK only backs off and retries on a well-formed
`429 + Retry-After`; a plain execution error with no backoff hint (today's
`executionError()` in `chat-pipeline.ts`) is read as non-retriable and the request is
lost client-side anyway. Both timeouts therefore hand the backoff instant back.
Four rules are part of that contract, not notes on it:

**(1) Use the verdict at the instant of timeout, never the first probe.** Windows
keep aging during the wait and peers may take the freed slot. Answering with the
first `retryAfterMs` makes the client wait a full original window on top of the
30 s the gateway already spent. The grace branch in `server.ts` already
establishes this (post-grace verdict); `RateLimit-Reset` shares the source and is
also a **remaining** delta.

**(2) Time-window verdicts are exact; non-time-window verdicts must not pretend
to be.**

| Verdict source | Time-window? | Returned `Retry-After` |
| :--- | :--- | :--- |
| `requests` / `tokens` / `costUsd` sliding windows (`msUntilBelow()`, max over all full constraints) | yes | **Exact**: earliest point the subject as a whole is admissible − now |
| `penalize()` cooldown / breaker cooldown (`until − now`) | timer, equally exact | **Exact**: remaining cooldown |
| Window full purely on token reservations (`msUntilBelow === 0` → `RESERVATION_RETRY_FLOOR_MS`) | no | **Probe lower bound**: `max(probeIntervalMs, 1 s)`, flagged `estimate` in the event ledger; never echo `1` |
| Whole pool unavailable / pool-minimum time-to-available (section 3) | no | **Lower bound**, not a promise |

The third row matters: reservations do not age out (stated in `rate-limiter.ts`),
so 1 s is a guessed floor. Echoing it produces a "return in 1 s → still full →
another 1 s" retry storm instead of a convergent backoff. `costUsd` looks like a
quota but reopens on time as well: it **must** answer `429 + Retry-After` and never
`402`, because SDKs read 402 as "do not retry" (the inbound gate comment in
`server.ts` already fixes this contract).

**(3) The carrier forks on whether the 200 SSE headers have been written — this
is the real gap in the current implementation.**

| Timeout site | Carrier |
| :--- | :--- |
| `apiKeys[].limits`, still in the auth preHandler | A real `429` + `Retry-After` / `RateLimit-Limit` / `-Remaining` / `-Reset`, body `code: rate_limit_exceeded` |
| `credentials:` cap, inside the pipeline, no SSE headers yet | Orchestrator raises a structured `RateLimitWaitExhausted` carrying `retryAfterMs` / `rule` / `limitedBy` / `subject`; the surface turns it into the same 429. It must **not** degrade into a generic 5xx execution error |
| 200 SSE headers already written for heartbeats | 429 JSON is no longer legal (section 4); the backoff instant goes into the SSE error event payload (e.g. `error.retry_after_ms`) and the stream closes |

The third row is not optional: if the frames emitted during the wait carry no
backoff instant, a streaming client still receives an information-free
interruption and the heartbeat in section 4 buys nothing. The `RateLimit-*`
trio describes the client's own contract on the inbound path; on the outbound
path it describes a credential the caller does not own, so only `Retry-After`
(and optionally `RateLimit-Reset`) crosses the boundary — `RateLimit-Limit` /
`-Remaining` stay internal, surfaced in the event ledger instead.

A 503 terminal is not a throttle verdict, yet it carries the same header: an
upstream that declares its wait on an unavailable answer (RFC 9110 §15.6.4,
§10.2.3) hands `Retry-After` to the client when nothing else could serve the
turn — including the decision chain's exhaustion exit (`no_healthy_model`) and the
single-candidate rethrow. The value comes from the upstream error's parsed
`retryAfterSeconds` (via `utils/retry-after.ts`, falling back to
`err.headers['retry-after']` — `/v1/systemone` never runs `ErrorClassifier`),
floored at 1 s, never scraped from message text and never the local shaper's
estimate.

**(4) An inbound timeout uses the locked tuple's time, not the pool minimum.**
The tuple stays locked while waiting (section 2, KEEP-BOUND), so a client retry
will most likely rebind to the same `model x credential`. Answering with section
3's `min(peek(...))` may advertise another credential's opening time; the client
returns then and hits another 30 s timeout on the still-closed tuple. The pool
minimum belongs ONLY to section 3's upstream throttle branch, where it is returned
precisely when a switch is NOT possible (no candidate, or the breaker gate
refuses); it is never used for an admission timeout. Format is uniformly
`max(1, ceil(ms / 1000))`
delta-seconds; the error body may carry `waited_ms` so the client knows the
gateway already waited and does not stack a full backoff on top.

### 3. Upstream 429: one ladder ordered by cache cost

| Condition | Action |
| :--- | :--- |
| `Retry-After <= 30 s` (configurable) | **Wait in place**, locked to the same tuple, then dispatch locally. The cache survives. |
| `30 s < Retry-After < 2 min` (configurable) | **Return failure + `Retry-After`**. |
| `Retry-After >= 2 min`, `canExecuteScoped` permits AND pool has an available candidate | **Switch path** (rebind allowed). |
| `Retry-After >= 2 min`, switch NOT possible (no candidate OR breaker refuses) | **Return `Retry-After` = the pool's minimum time-to-available**, computed as `min(peek(subject).retryAfterMs)` over the pool including cooldowns, floored at 1 s. |
| No `Retry-After` | **Return to the admission function** — let probing, not a guessed constant, decide the wait. |

The thresholds are ordered by the cost of the action. Waiting is cheapest while
the cache is warm; returning a well-formed `Retry-After` is next; switching paths
is last because it destroys the cache. A switch therefore becomes legal only
when waiting has become uneconomic AND the breaker gate permits it — the local
cap never licenses a switch on its own. This is the resolution of the paradox:
"do not interrupt" and "do not switch before the breaker agrees" are both held,
and waiting is the only action available in the interval between them.

### 4. Hard constraints

These are not optional refinements; without them the decision is
self-contradictory.

- **An RA-less 429 must not write a shaping cooldown.** `evaluate()` consults
  `cooldowns` BEFORE window math (`rate-limiter.ts`), so a 60 s `penalize()` on
  the no-`Retry-After` branch makes every probe inside a 30 s budget report
  roughly 60 s-to-available. The re-entry would be mathematically guaranteed to
  time out. The breaker still records the failure independently; only the
  shaping cooldown is suppressed. If a floor is needed, it must share its source
  with `retry.inplace.maxRateLimitWaitMs` (the same waiting budget), never be a
  second independent constant. Plain model-credential-scoped 429s penalize the model-credential subject
  (`credential:<provider>:<prefix>#<model>`); when breaker escalation or a rule
  override widens the trip to `provider_credential`, the shaping cooldown mirrors that
  blast radius on the credential subject (`credential:<provider>:<prefix>`).
  Chain-budget expiry (`poolDeadlineHit` / `deadlineHit`) and already-expired
  tracked waits never emit a stale `Retry-After`.
- **`committed` is terminal.** When bytes have reached the client, neither an
  in-place retry, a failover, nor a return to the admission function is legal:
  all would emit a second copy of a partly consumed request. The stream closes
  without `[DONE]`, as today.
- **Heartbeats are required.** No periodic SSE keep-alive / `: ping` frame exists
  in `server.ts` or `surfaces/` (the only comment frame today is the trailing
  `: ocr-summary`, a completion summary, not a heartbeat). During a wait, a
  `stream: true` request must emit periodic SSE
  comment frames so the client SDK's read timeout does not fire first. Writing
  the 200 SSE headers changes the terminal discipline: once they are out, a
  final failure can only be an error event or a closed stream, never a 429 JSON
  body. Non-streaming wires have no heartbeat channel, so their cumulative
  budget must stay below the client SDK's common timeout.
  A heartbeat is only possible once those 200 SSE headers exist. The in-place
  retry before the first byte has no stream to write into — `chat-pipeline.ts`
  opens the stream on the first byte-producing chunk — and emitting a frame there
  would commit the request, after which a retry is illegal. A pre-commit wait is
  therefore a longer time-to-first-byte, not a silent stream; the heartbeat
  requirement applies to post-commit (re-entrant) waiting.
- **A timeout must carry a backoff instant.** Section 2.1 is normative: a
  budget-exhausted denial without `Retry-After` (or its SSE error-event
  equivalent) breaks the "a user turn must not be interrupted" premise at the client.
  The `budget-exhausted` ledger event must record `retryAfterMs` and whether the
  value is exact or an `estimate`.
- **No double accounting.** See section 1. Every re-entry carries the original
  `requestId` (ADR-0021) and the original admission state.
- **`Retry-After` parsing is shared and lossless.** Previously the provider
  call sites and the classifier used `parseInt(header, 10)`: `0.5` became `0`
  and was discarded, an HTTP-date became `NaN` and was discarded, so a genuinely
  short wait was misclassified as "no declaration" and skipped the in-place
  branch. **Landed 2026-12-29** as `backend/src/utils/retry-after.ts`
  (`parseRetryAfterSeconds`), shared by `error-classifier.ts`,
  `providers/executors/http-json.ts`, `providers/executors/http-stream.ts`,
  `protocols/systemone/native.ts`, `quota/engine.ts`, `local/hf.ts`, and
  `harness/net.ts`. It parses delay-seconds losslessly with `Number`, and parses
  all three RFC 9110 §5.6.7 HTTP-date formats strictly in UTC (no lenient
  `Date.parse`, so `asctime-date` ignores host timezone and junk strings such
  as `"foo 2099"` or `"-5"` yield `undefined`). Two consequences are
  load-bearing: a stated `0` (or an HTTP-date already in the past) means "retry
  now" and is NOT the same fact as "no wait named", so every caller tests
  `!== undefined` rather than truthiness. Here `RATE_LIMIT_BURST` is the
  `networkCause` / retriable cause, not the classifier's `ErrorCategory`
  (which stays `RATE_LIMITED`).

### 5. Configuration surface

All values are operator-configurable and must appear in the console comment
dictionaries (ADR-0016). **Except for `retry.inplace.maxRateLimitWaitMs` (already
30000 as of the 2026-12-29 amendment), the defaults in the table below are
TARGET values**, not today's runtime values. Today the existing `DEFAULT_INBOUND_GRACE_MS`
lives in `config/index.ts`, while `DEFAULT_MAX_RATE_LIMIT_WAIT_MS` lives in
`resilience/circuit-breaker.ts` with a frontend mirror (`frontend/src/lib/defaults.ts`).

| Key | Target default | Note |
| :--- | :--- | :--- |
| `rateLimit.inboundGraceMs` | 2000 | Reinterpreted as a **cumulative per-request** budget. Today's default is **1000** (`config/index.ts`); **2000 is the hard `MAX_INBOUND_GRACE_MS` clamp**, which must be relaxed or the key cannot be raised. |
| `rateLimit.probeIntervalMs` | 1000 | **New key**: capability probe interval for both inbound budgets. |
| `rateLimit.outboundCredentialWaitMs` | 30000 | **New key**: cumulative budget for a local credential cap. |
| `retry.inplace.maxRateLimitWaitMs` | 30000 | **Reuse, do not invent**: this key already exists (`resilience/types.ts` → disk schema → comment dictionaries → frontend) as the "longest 429 we wait out in place" knob; the default is **30000** as of the 2026-12-29 amendment (2000 before it), frontend mirror in step. |
| `retry.inplace.failoverThresholdMs` | 120000 | **New key**: the boundary above which a path switch becomes legal. |
| `retry.admission.maxReentries` | 2 | **New key**, distinct from `inplace.maxAttempts` (per-candidate retry count) and `failover.windowMs` (failover walk window). |

`MAX_GRACE_SLEEPERS` becomes a bounded waiting **queue** rather than a
shed-on-overflow switch: exceeding it delays, it does not answer 429. Only a
queue timeout is a denial.

### 6. Why fast-fail survives in exactly one band

`30 s < Retry-After < 2 min` is the sole interval that still *chooses* fast-fail;
budget exhaustion (section 2.1) is a forced fallback, not a choice.
The upstream has explicitly asked for a wait longer than a client's patience and
shorter than a cache-preserving reason to switch: holding the socket that long
produces a client-side timeout (a worse, silent interruption), while switching
burns the cache and the pool peers are likely under the same cap. A standard
`429 + Retry-After` hands the backoff to a client that already knows how to do
it. Everywhere else in the ladder the request is preserved.

## Consequences

- Client-visible interruptions drop sharply: caps shorter than 30 s become
  latency, not errors. The cost is held sockets, which is why heartbeats and a
  bounded queue are part of the decision rather than follow-up work.
- A local cap changes from "a hint that forces one speculative call" into "an
  admission condition that can be waited out". It still never trips the breaker:
  the legality of a path switch continues to come only from a real upstream
  failure (ADR-0004 keeps rate limiting a separate axis).
- Observability becomes mandatory: every wait, re-entry, forced-through and
  exhaustion lands in the rate-limit event ledger with the model-credential identity, or
  the added latency is unexplainable. The `grace-admitted` / `denied` vocabulary
  needs `waited` / `reentered` / `budget-exhausted` companions.
- `executeCandidatePool` stays the single funnel (ADR-0005); the admission
  function wraps it, it does not fork it. The one-terminal-send discipline
  (ADR-0008) is unchanged except for the explicit SSE-header trade in section 4.

## Rejected alternatives

- **Three independent waits.** No global budget, unpredictable worst-case
  latency, and no single place to explain the delay.
- **Always switch paths.** Cheap per call, but destroys the prompt cache and
  violates the keep-bound iron law on a mere shaping hint.
- **Always fast-fail.** Optimizes gateway sockets at the expense of the actual
  product cost, which is an interrupted user turn.
- **Unbounded queuing.** A hidden queue with no deadline; the cumulative
  budgets, the re-entry cap and the bounded queue are the answer.

## Implementation checklist

- [ ] Extract `admitRequest()`; carry `requestId`, admission state and cumulative
      elapsed wait across re-entries.
- [ ] Cumulative 2 s / 30 s budgets with 1 s capability probes; keep the tuple
      locked.
- [ ] Replace the KEEP-BOUND `forced` immediate dispatch with a bounded wait on
      the same tuple.
- [ ] Implement the throttle ladder (429) and the pool-minimum `Retry-After`.
- [ ] Budget-exhaustion response contract (section 2.1): re-evaluate at timeout,
      structured `RateLimitWaitExhausted` → 429 headers, SSE error-event
      `retry_after_ms`, reservation-only lower bound with an `estimate` flag.
- [ ] Suppress the shaping cooldown on RA-less 429s. **Deliberately deferred**:
      the rule needs the re-entrant admission function to exist, and dropping the
      60 s `penalize()` before then would remove the only back-pressure against a
      hot loop.
- [x] Share the `Retry-After` parser (landed 2026-12-29, section 4).
- [x] Raise `retry.inplace.maxRateLimitWaitMs` default to `30000` with frontend
      mirror, and propagate terminal 429/503 `Retry-After` headers via
      `surfaces/retry-after-headers.ts` (landed 2026-12-29).
- [ ] SSE comment heartbeat; bounded waiting queue.
- [ ] Config keys, `config/defaults.ts` + frontend mirror, console comment
      dictionaries, tests for `Retry-After: 0.5`, committed-stream, cumulative
      budget and the 60 s cooldown regression; add tests that a 30 s wait returns
      the REMAINING rather than the original `Retry-After`, that `costUsd`
      answers 429 not 402, and that a reservation-only window never answers 1 s.
- [ ] In the SAME commit: set this Status line to `Accepted`, set both ADR index
      Status cells to `Implemented`, move both diagram companions to
      `Implemented`, and refresh the index Core Summary.
