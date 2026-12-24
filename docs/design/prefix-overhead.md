# Fixed-prefix overhead — measuring, reporting, and where the levers actually are

Status: implemented (metric + console advisory). This document exists so the next
person does not "optimise" the prefix inside the gateway. The executable contract is
`backend/src/router/request-traits.ts:prefixBytesOf` plus
`backend/tests/router/prefix-bytes.test.ts`; the numbers below are measurements from a
real 3.4-hour Claude Code session, not estimates.

## 1. What the number is

Every turn of a coding agent re-sends a large constant head: the system instructions and
the tool definitions. The gateway relays that head verbatim, so its size is a property of
the CLIENT's configuration, not of the conversion.

`prefixBytesOf(request)` measures it and `pipeline/orchestrator.ts` stamps it onto
`trace.request.systemPromptBytes` / `toolsSchemaBytes`. Definitions:

- `systemPromptBytes` — UTF-8 bytes of `instructions` joined with every leading
  `system` item the request actually carries, separated by `\n\n`
  (`ir/system-placement.ts:planSystemPlacement` decides which items are sent; an expired
  `clear_at` item contributes nothing because it is never delivered).
- `toolsBytes` — UTF-8 bytes of `JSON.stringify(request.tools)`, i.e. the compact form the
  wire carries.
- Session aggregates count measured traces (`fixedPrefixTurns`) and sum their
  prefix bytes (`fixedPrefixBytes`) and input tokens (`fixedPrefixInputTokens`).
  The console uses this same set of traces for both sides of the ratio. It hides
  the advisory when the set is empty or reports no input tokens.
- Tokens are estimated at **3.6 UTF-8 bytes per token** (`PROMPT_BYTES_PER_TOKEN` in
  `backend/src/config/defaults.ts`, mirrored in `frontend/src/lib/defaults.ts`). The
  context-budget gate and the console prefix advisory share that constant. Tool schemas
  are ASCII JSON and instructions are English prose, which tokenize at ~3.5–4 bytes/token;
  CJK text is ~3 bytes per character and ~0.6–1 token per character, so the estimate stays
  within a few percent. It is labelled `≈` in the console for exactly this reason. The
  gateway holds no tokenizer and must not pretend to. Change the constant in the backend
  default first, then the frontend mirror.

The advisory appears only when the estimated prefix exceeds **25 %** of the session's mean
prompt (`PREFIX_ADVISORY_SHARE`). Below that the row would be noise on every session.

## 2. Why this is a REPORT and not a fix

Two invariants outrank the bill, and both are in `AGENTS.md`:

- **Prompt integrity** — the model must see exactly the prompt the client sent; losing tool
  definitions collapses every agent loop, and a param with no faithful target is refused
  with `400 unsupported_parameter`, never silently dropped.
- **Cache integrity / prefix stability** — cache hits are money; the prefix must be
  byte-stable across turns, so any pruning that varies with request content *creates* a
  miss where a hit existed.

Pruning the tool list, re-encoding the schemas, or trimming the compaction hand-over note
all edit bytes the client sent. They are therefore rejected (see §6). The metric exists so
an operator can see the overhead and point at the CLIENT-side lever.

## 3. Measured overhead (production archive, 2026-12-12 session)

Archive: `capture/2026-12-12/06999470-*.jsonl`. 344 requests with usage; prompt
23.04 M tokens, of which 93.0 % were cache hits.

Fixed prefix per request family:

| family | requests | prefix bytes | prefix tokens (≈) | prompt tokens | share |
|---|---|---|---|---|---|
| `pro` agent (tools + 7 KB system) | 278 | 148 KB | 42 K | 20.82 M | **33.8 %** |
| `plus` side-calls (security monitor, no tools) | 51 | 138 KB | 39 K | 2.16 M | **92.6 %** |
| `lite` side-calls (session title) | 14 | 3 KB | 1 K | — | 63.5 % |
| **all** | 344 | — | — | 23.04 M | **39.4 %** |

Composition of the widest agent request: **140 KB tools** (38 definitions) + 7 KB system
(3 blocks) = 148 KB. Tool-call counts in the same session: `Read` 155, `Edit` 108,
`Grep` 59, `Bash` 32, `PowerShell` 23, `Glob` 6, `Write` 6, everything else ≤ 3 —
**28 of 38 definitions were never called, 103 KB of the 140**.

## 4. Why the 39.4 % is much cheaper than it looks

Prompt *tokens* are not the bill: a re-sent prefix is a cache HIT (typically 0.1× the input
price, 0.25× on a cache write). Recomputing the same session's cost at three cache-price
assumptions:

| component | 0.1× cached | 0.25× cached | cache-free |
|---|---|---|---|
| fixed prefix | 22.9 % | 31.7 % | 39.4 % |
| variable content (history, outputs) | 30.5 % | 42.4 % | 52.6 % |
| **residual misses (1.85 M)** | **46.6 %** | **25.9 %** | **8.0 %** |

So at realistic cached prices the fixed prefix is roughly a quarter of the bill, and the
money that is actually spent on nothing is the residual 8 % of tokens. Attributing those
1.85 M missed tokens:

| cause | events | tokens | share of miss |
|---|---|---|---|
| new content growing the prompt | 128 | 1,083 K | 58.5 % |
| **client auto-compaction rewriting history** | 14 | 638 K | **34.5 %** |
| normal growth < 1.2 K | 200 | 69 K | 3.7 % |
| billing header at byte 0 flipping | 1 | 61 K | 3.3 % |
| cold start | 1 | 1 K | 0.1 % |

The ceiling for a perfectly-behaved client on this workload is ≈ **95 %**, not 100 %: a
compaction rewrites everything after the compaction point by design, and it is the client
that decides when to compact. **34.5 % of the miss is the compaction itself**, which no
gateway-side change can remove.

## 5. The levers (all client-side)

1. **Switch off what the agent never uses.** In this session 28 of 38 tool definitions were
   dead weight, and the 138 KB `plus` side-call system prompt belongs to a security monitor
   whose answer is a few tokens. Disabling unused MCP servers, skills and monitors is the
   only lever that removes bytes rather than re-arranging them.
2. **Give the model a larger context window.** The prefix competes with history: 148 KB of
   prefix inside a small window is why this session compacted 7 times in 38 minutes, and
   each compaction is both a 40 K-token rewrite and a permanent prefix change.
3. **Tune the compaction rhythm.** `CLAUDE_CODE_AUTO_COMPACT_*` style knobs and `/compact`
   timing move the 34.5 % miss share; compacting less often costs more context per turn but
   rewrites the prefix less often.
4. **Check the header byte zero.** A per-release billing header at `system[0]` invalidates
   the whole prefix when it changes; here it flipped once in 344 requests (61 K tokens).

None of these are gateway settings, and that is the point of §2.

## 6. Rejected gateway-side "fixes" (do not re-propose without answering §2)

- **Prune the tool definitions the agent has not called.** Violates prompt integrity, and a
  dynamic (usage-based) list moves the prefix between requests, which is the opposite of
  what the cache needs. Ceiling on the saving: under a fifth of the bill, because anything
  already cached is already cheap. The real cost it addresses is context WINDOW pressure,
  and that is lever 2.
- **Pretty-compact the tool JSON schema.** The wire already carries compact JSON; the
  saving is ≈ 0 and any byte change has to be deterministic across requests or it breaks
  the prefix.
- **Trim the compaction hand-over note (44 KB).** It is the only bridge across a compaction
  boundary; removing it loses session state, saves ~1.8 % of the bill, and lands in the
  expensive tail rather than the cheap prefix.

## 7. Acceptance and limits

- The metric never influences routing, admission, caching or the request body:
  `backend/tests/router/prefix-bytes.test.ts` pins that the canonical request and the
  outbound chat payload are byte-identical before and after measurement.
- `trace-prefix-bytes.test.ts` pins the SUM/COUNT pair and the meaning of `0 / 0`.
- Revisit the 3.6 estimate if a family starts carrying token-dense CJK prefixes; revisit
  the 25 % threshold if the advisory fires on normal sessions.
- The session aggregate dates itself by its denominators (`traceCount`, `fixedPrefixTurns`);
  a reader must never render the advisory from a legacy session whose traces predate the
  fields.
