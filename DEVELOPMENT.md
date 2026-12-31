# OmniCellRouter (OCR) Developer & Architecture Guide

<div align="center">

[![Runtime](https://img.shields.io/badge/Runtime-Bun%20%7C%20Node.js-blue.svg)](https://bun.sh)
[![Architecture](https://img.shields.io/badge/Architecture-Cascaded%20Model--Driven-purple.svg)]()
[![Tests](https://img.shields.io/badge/Backend%20Suites-121%20Suites%20Pass-brightgreen.svg)]()
[![ADR](https://img.shields.io/badge/ADR-0001%20through%200014-blue.svg)](docs/adr/README.md)

[English Version](DEVELOPMENT.md) | [Chinese Version](DEVELOPMENT.zh-CN.md) | [User README](README.md) | [Release Guide](RELEASING.md)

</div>

> This guide documents the technical architecture, internal subsystems, routing cascades, test suites, and coding conventions of **OmniCellRouter (OCR)**. It reflects current code reality on `main` and Architecture Decision Records (ADR-0001 through ADR-0014).

---

## Table of Contents
1. [Monorepo Structure & Core Subsystems](#1-monorepo-structure--core-subsystems)
2. [Global Execution Pipeline](#2-global-execution-pipeline)
3. [Cascaded Arbitration Engine](#3-cascaded-arbitration-engine)
4. [Session State Machine & Entry-Mode Autonomy](#4-session-state-machine--entry-mode-autonomy)
5. [Resilience & Scoped Circuit Breakers](#5-resilience--scoped-circuit-breakers)
6. [Failure Events Ledger & Observability](#6-failure-events-ledger--observability)
7. [Token Saver Compression Suite](#7-token-saver-compression-suite)
8. [Credential Store & Provider Defs Truth](#8-credential-store--provider-defs-truth)
9. [Declarative Quota Probing Engine](#9-declarative-quota-probing-engine)
10. [Architecture Decision Records (ADR-0001 to ADR-0014)](#10-architecture-decision-records-adr-0001-to-adr-0014)
11. [Testing Matrix & Verification](#11-testing-matrix--verification)
12. [Coding Conventions & Cleanup Rules](#12-coding-conventions--cleanup-rules)

---

## 1. Monorepo Structure & Core Subsystems

OmniCellRouter is organized as a Bun monorepo comprising a Fastify backend and a Vite+React frontend:

```
omnicell-router/
├── backend/                             # Core gateway daemon (Fastify + Pino)
│   ├── src/
│   │   ├── auth/                        # Admin API keys, web sessions, model access policies
│   │   ├── capture/                     # HTTP exchange recording & System One dataset capture
│   │   ├── cli/                         # CLI entry points, subcommands, client synchronizers
│   │   ├── compression/                 # Token Saver (rtk, headroom sidecar, caveman prompts)
│   │   ├── config/                      # YAML config schema, env loader, hot-reloading
│   │   ├── egress-proxy/                # Outbound proxy core (mihomo; binary, subscriptions, nodes, PAC)
│   │   ├── ingress-proxy/               # Inbound MITM proxy engine & dynamic CA certificate
│   │   ├── metrics/                     # FinOps cost calculations, token accounting
│   │   ├── observability/               # Failure events ring buffer & SQLite ledger (ADR-0013)
│   │   ├── opencode/                    # Provider definitions, catalog sync, credential adapters
│   │   ├── pipeline/                    # Orchestrator, prompt normalization, KV cache shield
│   │   ├── protocols/                   # Wire adapters for Anthropic, OpenAI, Responses
│   │   ├── providers/                   # Direct execution engine, candidate pools, member matching
│   │   ├── quota/                       # Declarative DSL prober, SQLite quota_events ledger
│   │   ├── ratelimit/                   # Sliding window rate limiter & client event log
│   │   ├── resilience/                  # Circuit breakers, scoped trip state, health views
│   │   ├── router/                      # Route entries (ADR-0011), judge, auto policy, routing ledger
│   │   ├── routes/                      # Fastify HTTP route definitions (console, envs, surfaces)
│   │   ├── session/                     # Monotonic ratchet state machine, zero-header hashing
│   │   ├── surfaces/                    # Protocol surface table & dispatch layer (ADR-0008)
│   │   ├── trace/                       # SQLite trace store (traces.db) & in-memory ring
│   │   ├── validator/                   # Local AST & JSON schema assertion fallback
│   │   ├── index.ts                     # Application bootstrap & lifecycle management
│   │   └── server.ts                    # Fastify HTTP server & admin API registrations
│   └── tests/                           # 121 isolated backend test suites
├── frontend/                            # Web Administration Console (Vite + React + Vanilla CSS)
│   └── src/
│       ├── components/                  # UI components (Combobox, tables, modal dialogs)
│       ├── pages/                       # Console views (Combos, Failures, RouteEntries, etc.)
│       ├── lib/                         # API client mirroring backend wire types 1:1
│       └── i18n/                        # Localization (English and zh-CN translation tables)
├── docs/                                # Project documentation
│   └── adr/                             # Canonical Architecture Decision Records (ADR-0001..0014)
│       └── zh-CN/                       # Bilingual Chinese ADR mirrors
└── scripts/                             # Utility & test automation runners
    ├── test-isolated.ts                 # Multi-process sandbox test runner
    └── check-guardrails-matrix.ts       # CI guardrails validation script
```

---

## 2. Global Execution Pipeline

All inbound traffic is intercepted by the Fastify server, normalized into an internal protocol representation, arbitrated through the cascade, and dispatched via direct candidate pool execution:

```
                           Inbound Client Request
   (POST /v1/chat/completions | POST /v1/messages | POST /v1/responses)
                                      │
                                      ▼
               [Step 1: Surface Detection & Dispatch (ADR-0008)]
                - Protocol Surface registry matches path suffix
                - Dispatches to surface-specific stream/non-stream handler
                                      │
                                      ▼
               [Step 2: Canonical Normalization & Session ID (ADR-0002)]
                - Computes SHA-256 Prefix-Chain Hash over message history
                - Preserves exact byte ordering to optimize upstream KV cache
                                      │
                                      ▼
               [Step 3: Tier & Effort Routing (ADR-0001, ADR-0011, ADR-0012)]
                - Explicit rules (force_tier, combos, auto-tier aliases, mode)
                - RouteEntry Experience Table: SHA-256 prompt hash short-circuit
                - Routing judge: opt-in System One call answers {tier, effort}
                - Auto policy: default plus tier; judge adoption only
                                      │
                                      ▼
               [Step 4: Monotonic Session Ratchet & Entry Mode (ADR-0002, ADR-0014)]
                - Prevents mid-dialogue tier downgrades ("escalate-only")
                - Enforces entry-mode constraints: only 'auto' moves dynamically
                - Verifies pinned model health; executes guarded pin eviction if needed
                                      │
                                      ▼
               [Step 5: Direct Pool Execution & Resilient Retry (ADR-0004, ADR-0005)]
                - Gathers candidate models for the target tier from active registry
                - Stage 1: In-place jittered retry on transient 5xx/timeout blips
                - Stage 2: In-tier failover and controlled upward escalation
                - Scoped breaker updates & failure-events ledger emission (ADR-0013)
                                      │
                                      ▼
               [Step 6: Diagnostic Headers & Stream Delivery]
                - Injects X-OCR-Request-ID, X-OCR-Session-ID, X-OCR-Tier, X-OCR-Routing-Source, X-OCR-Thinking-Source headers
                - SSE re-chunking and client delivery
```

---

## 3. Cascaded Arbitration Engine

The routing cascade eliminates crude prompt-length heuristics and replaces them with explicit rules, an experience prior, an optional judge, and a deterministic fallback:

### 3.1 Explicit Rules & Fast Paths
1. **Direct Combo**: If `request.model` names a configured combo (ADR-0003), tier arbitration is bypassed. The combo pool selects a member using its configured strategy (`priority` = config-order head, `weighted_round_robin` = smooth weighted rotation, `round_robin` = equal rotation ignoring weights) and confines failover strictly within its members.
2. **Auto-Tier Aliases**: Models named `lite`, `plus`, `pro`, or `ultra` force the target tier directly and lock the session to an `'explicit'` mode contract.
3. **Client Options**: `router_options.force_tier` explicitly overrides automatic tiering.
4. **Global Mode Lever**: `routing.mode: cost` routes to `lite`; `routing.mode: quality` routes to `pro`.

### 3.2 RouteEntry Experience Table (ADR-0011)
Before consulting the judge, the gateway computes the 16-character hex hash:
$$\mathcal{H}_{\text{prompt}} = \text{SHA256}(\text{normalize}(\text{prompt}))[0 \dots 15]$$
- If an entry exists in `<envRoot>/data/route-entries.json`, the gateway short-circuits the judge and the auto policy, setting `decisionSource: 'route_entry'` and `reasonCode: 'entry.hit'`.
- **Write Whitelist Precedence**: `human` (manual operator edits via console) > `judge_confident` (an ADOPTED judge at confidence $\ge 0.85$). A judge that was not adopted never writes. `@ocr-*` directives never write back — a manual override is a decision, not statistical experience.
- Human entries are immutable to automated overwrite.

### 3.3 Routing Judge (ADR-0012)
- Opt-in via `judge.enabled: true` (shipped default is false; on disk the node is `routing.judge`, schema v14).
- Invokes a dedicated decider via `runSystemoneDecision`. `judge.model` names a CHAIN, not one model: a registered model id, a combo (its members, config order), a bare tier alias (that rung's decision-surface pool) or empty/`auto` (`systemone.defaultModel`) — expanded by `providers/decider-candidates.ts`, which the console decider probes share.
- Candidates are tried serially inside ONE `judge.timeoutMs` budget (a candidate is started only while $\ge$ 1000 ms remain), and an unhealthy candidate is moved to the tail rather than dropped. A decision served off a later candidate carries `reasonParams.judgeAttempts`; the judge's own token spend is accounted on the credential plane, never on the caller's api key.
- When enabled, the judge resolves both `{tier, effort}` in a single round-trip. Effort is injected only when the judge's tier was ADOPTED; the effort answer never overrides a client value and is bounded below by `judge.effortFloor` (default `low`).
- Decisions are cached in an in-memory LRU+TTL store (`decisionCache`) keyed by model, prefix and prompt content — per candidate, so a fallback that once answered is replayed without re-dialling a dead head.
- A judge answer is a HINT: below `judge.adoptThreshold` (default 0.65) it is traced but ignored, and the default plus tier answers.

### 3.4 Adaptive Auto Policy (ADR-0001 §2b)
- The zero-config answer is a hardcoded default plus tier. It never guesses from prompt length or structural bucket.
- The only override is a judge adoption: a confident answer inside `routing.auto.allowedTiers` serves its tier; everything else serves plus.
- There is no learning ledger: `data/routing.db` is never opened, and a tier below plus is reachable only by an explicit choice (client tier pin, route entry, directive, cost mode).
- Any miss, timeout, disabled judge or out-of-set tier lands on the default plus tier — never a silent cheap route.

### 3.5 Explicit Escalation Directives (ADR-0011)
Escalation is user-authored, never inferred. Any `@ocr-*` token in the **last** user message moves this turn by one step:

| Token | Effect (this turn only) |
| :--- | :--- |
| `@ocr-tier-up` / `@ocr-tier-down` | tier $\pm 1$ (`lite` $\leftrightarrow$ `plus` $\leftrightarrow$ `pro` $\leftrightarrow$ `ultra`) |
| `@ocr-effort-up` / `@ocr-effort-down` | thinking effort $\pm 1$ (`none` $\to$ `low` $\to$ `medium` $\to$ `high` $\to$ `xhigh` $\to$ `max`) |

- **Scrub-everywhere**: every `@ocr-…` token is stripped from every message and role on every request, so the upstream payload is byte-equivalent to one that never carried a directive (stable prefix cache, no reserved word at any vendor). Unknown tokens are scrubbed and ledgered as `directive_unknown`.
- **Apply-last-user-message**: only the last client-authored `user` message acts, and only for that turn — clients resend history every turn, so position-only effectiveness is what makes repeat sends idempotent. Directives inside tool results / assistant text / system prompts are scrubbed but never effective (injection defence).
- **Turn scope**: the tier overlay is applied AFTER the monotonic ratchet, so it never raises `session.maxTier` and never re-pins the session. Explicit directives are the per-turn downgrade source; automatic machinery only ever steps up.
- **Precedence**: client-explicit model / `force_tier` / combo > `@ocr-*` directive > route-entry hit > adopted judge > default plus tier.
- Every applied, ignored (`explicit_choice`) or unknown directive is appended to `<envRoot>/data/routing-ledger.jsonl`; the console renders `directive.*` reason codes. Syntax reference: `docs/design/directives.md`.

---

## 4. Session State Machine & Entry-Mode Autonomy

### 4.1 Zero-Header Prefix-Chain Fingerprinting
Standard LLM clients do not transmit dedicated session headers. OCR derives session identity via prefix-chain hashing:
$$\mathcal{H}_{\text{session}} = \text{SHA256}(\text{CanonicalJSON}(\text{messages}[0 \dots n-2]))$$
Because $messages[0 \dots n-2]$ encapsulates the prior assistant turn $A_{n-1}$, cryptographic collision probability across concurrent requests is virtually zero.

Clients that do transmit a vendor-namespaced header (`x-<app>-(session|conversation)-id`, e.g. `x-grok-session-id`) bypass the fingerprinting for NAMING only: the header value becomes the session id on fresh-mint turns (`header_fallback`; values claiming the reserved `ocr-internal:` prefix or over 200 chars are ignored), and the prefix-chain anchors still carry continuity from turn 2 (ADR-0002 §1 layer 8).

### 4.2 Monotonic Session Ratchet
Once a dialogue escalates to a higher tier (`plus`, `pro`, or `ultra`), mid-session downgrades back to `lite` are strictly blocked. Subsequent follow-up prompts (e.g., "fix line 3", "thanks") continue executing on the established tier, preventing hallucination and context corruption.

### 4.3 Entry-Mode Autonomy Matrix (ADR-0014)
The gateway enforces strict operational boundaries based on entry mode:

| Entry Mode | Eligible Triggers | Tier Movement by Judgment | Directives | Ratchet Locked |
| :--- | :--- | :--- | :--- | :--- |
| **`auto`** | Bare `auto`, unregistered names (resolve to `auto`) | Allowed (full cascade) | Active (both axes) | Yes |
| **`explicit`** | Registered physical models, forced tier aliases | Forbidden (contract verbatim) | Ignored (ledgered `explicit_choice`) | No (fixed tier) |
| **`combo`** | Configured virtual combo IDs | Forbidden (pool internal) | Ignored | No |

### 4.4 Guarded Pin Eviction (ADR-0002)
Sessions pin to a specific physical model instance to maximize upstream KV prompt cache retention. A pin is evicted and migrated to a healthy landing only when:
1. The pinned model is removed from configuration or excluded by an updated denylist.
2. The pinned model reads fully `unavailable` (its model breaker is open, or all model-credential breakers are down).
3. Landing guard: the new target must belong to the active tier (cross-tier migration allowed only if the tier is completely depleted).

---

## 5. Resilience & Scoped Circuit Breakers

### 5.1 Seven-Class Error Taxonomy (ADR-0004)
Upstream errors are normalized into seven operational categories:
1. `quota` (HTTP 402): Upstream balance/quota exhausted. Trips immediately into `OPEN` (default 12h cooldown).
2. `auth` (HTTP 401/403): Invalid credentials or permissions. Marks the credential with a persistent `SUSPECT` flag.
3. `rate_limit` (HTTP 429): Upstream concurrency or token throttling. Applies adaptive backoff.
4. `server_error` (HTTP 5xx): Upstream service outage. Governed by consecutive failure thresholds and sliding-window error rates.
5. `timeout`: Network gateway or socket timeout.
6. `network`: Connection refused, DNS failure, or aborted socket.
7. `bad_request` (HTTP 400): Client-side or payload rejection. Does not trip circuit breakers.

### 5.2 Tripping Scopes & Capability Vocabulary
Circuit breakers isolate failures across four distinct scopes:
- **`model` scope**: Trips only the model globally when the failure is model-wide.
- **`provider_credential` scope**: Trips across all models utilizing a specific credential (identified by `keyHashPrefix = sha256(key)[0..7]`).
- **`model_credential` scope**: Trips only the specific `(model, credential)` tuple.
- **`provider` scope**: Trips every `(model, credential)` tuple of the provider's models.

At the health aggregation layer, models report status using capability vocabulary:
- **`available`**: Healthy and ready to serve traffic.
- **`recovering`**: Operating in `HALF_OPEN` probe state.
- **`unavailable`**: Model breaker `OPEN` or every candidate model-credential breaker down.

### 5.3 Two-Stage Execution & KV Cache Protection (ADR-0005)
`executeCandidatePool` acts as the single choke point for upstream execution:
- **Stage 1 (In-Place Jittered Retry)**: On encountering a transient 5xx or timeout, OCR retries once on the *same physical model instance* with a brief jittered delay ($200\text{ms} + 0..100\text{ms}$). This resolves ~70% of cloud gateway blips while retaining 100% of the warmed upstream KV prompt cache.
- **Stage 2 (In-Tier Failover & Upward Escalation)**: If in-place retry fails, the pool iterates through remaining healthy candidates within the same tier. If the tier is exhausted, controlled upward escalation to higher tiers is permitted. Downward degradation is forbidden.

---

## 6. Failure Events Ledger & Observability

Implemented under **ADR-0013**, the failure events ledger provides deep visibility into upstream model calls:
- **Dual Emitters**: Captures failures from both `serving` candidate execution and routing-judge remote calls.
- **Storm Coalescing**: Consecutive identical failures (`model × provider × errorClass × role`) within a 10-second window are coalesced into a single event with an incremented repeat counter ($N$).
- **Storage**: Bounded in-process ring buffer (500 events) mirrored synchronously into SQLite (`traces.db`, `failure_events` table).
- **Admin Endpoints**:
  - `GET /api/admin/failure-events`: Filter by `model`, `provider`, `errorClass`, `role`, or `limit`.
  - `POST /api/admin/failure-events/clear`: Clears both memory ring and SQLite durable mirror.
  - `DELETE /api/admin/failure-events/:id`: Deletes a single failure event.

---

## 7. Token Saver Compression Suite

The Token Saver pipeline reduces token bloat before upstream dispatch:
1. **`rtk` (Deterministic Tool Compression)**: Truncates and compresses high-volume tool outputs (e.g., git status, diffs, directory trees, compilation logs) using deterministic structural filters.
2. **`headroom` (Neural Compression Sidecar)**: Optional background sidecar service that applies neural context summarization across long multi-turn conversational histories.
3. **`caveman` (Terse System Prompt Injection)**: Injects compact system instructions prompting upstream models to provide direct, concise, and fluff-free technical completions.

---

## 8. Credential Store & Provider Defs Truth

### 8.1 Single Truth of Provider Definitions (ADR-0010)
Connection definitions reside strictly in `<ocrHome>/providers.json`. Downstream tool configuration files (such as OpenCode v2's `opencode.jsonc`) are write-only sync targets materialized from this truth.

### 8.2 Credential Store Architecture (ADR-0006)
- Master credentials reside in `<ocrHome>/credentials.json`.
- Credentials are keyed by their cryptographic hash:
  $$\text{keyHash} = \text{SHA256}(\text{key})$$
  Display surfaces and logs exclusively expose the 8-character prefix `keyHashPrefix`.
- Synchronizes with active clients: OpenCode v2 (`opencode.db` / HTTP), Claude Code, Codex, and Pi.

---

## 9. Declarative Quota Probing Engine

Governed by **ADR-0009**, the quota engine tracks upstream balances without blocking inference:
- **Layered Knowledge**: Built-in declaration table $\to$ code adapters $\to$ operator `quotaProbes:` configuration.
- **12 DSL Constructs**: `get`, `post`, `header`, `body`, `extract_json`, `math`, `assert`, `date_format`, etc.
- **5 Banned Classes**: Arbitrary shell execution, raw socket access, credential write-back, unencrypted transport, and blocking inference gates are structurally prohibited.
- **Ledger**: Inference-side burns and probe snapshots append to the SQLite `quota_events` ledger.
- **Display-Only**: Quota probe failures never block or gate routing requests.

---

## 10. Architecture Decision Records (ADR-0001 to ADR-0014)

All architectural decisions are codified under `docs/adr/`:

| ADR | Title | Summary |
| :--- | :--- | :--- |
| **[ADR-0001](docs/adr/0001-routing-pipeline.md)** | Routing Pipeline | Explicit rules, experience prior, opt-in routing judge, default plus tier. |
| **[ADR-0002](docs/adr/0002-sessions.md)** | Sessions & Ratchet | 7-layer zero-header identity, monotonic session ratchet, guarded pin eviction. |
| **[ADR-0003](docs/adr/0003-model-addressing-and-tier-membership.md)** | Model Addressing | Addressing resolution ladder, explicit combo pools, per-key model access controls. |
| **[ADR-0004](docs/adr/0004-resilience-and-health.md)** | Resilience & Health | 7-class failure taxonomy, scoped circuit breakers, capability health vocabulary. |
| **[ADR-0005](docs/adr/0005-execution-topology.md)** | Execution Topology | Pure direct execution, `executeCandidatePool` single choke point, two-stage retry. |
| **[ADR-0006](docs/adr/0006-credential-store.md)** | Credential Store | Capability-based store adapters, key-hash identity, sync client materialization. |
| **[ADR-0007](docs/adr/0007-environments-and-bootstrap.md)** | Environments & Bootstrap | Isolated book-set directories, controlled restart switching, export/import envelopes. |
| **[ADR-0008](docs/adr/0008-protocol-surfaces-and-capture.md)** | Protocol Surfaces & Capture | Dispatch table for Chat, Anthropic, Responses, and SystemOne surfaces; HTTP capture. |
| **[ADR-0009](docs/adr/0009-quota-probing.md)** | Quota Probing | Declarative 12-construct DSL, 5 banned classes, display-only quota events ledger. |
| **[ADR-0010](docs/adr/0010-provider-def-ownership.md)** | Provider Def Ownership | `<ocrHome>/providers.json` as single definition truth; `opencode.jsonc` materialized. |
| **[ADR-0011](docs/adr/0011-route-entries-and-escalation-directives.md)** | Route Entries & Escalation Directives | Persistent prompt experience table (`route-entries.json`), explicit `@ocr-*` escalation directives, routing ledger. |
| **[ADR-0012](docs/adr/0012-judge-emitted-thinking-effort.md)** | Routing-Judge-Emitted Thinking Effort | The adopted judge emits `{tier, effort}` in one call; `effortSource` provenance headers. |
| **[ADR-0013](docs/adr/0013-failure-events-ledger.md)** | Failure Events Ledger | Upstream model call failure ledger, 10s storm coalescing, SQLite mirror, admin routes. |
| **[ADR-0014](docs/adr/0014-entry-mode-autonomy.md)** | Entry-Mode Autonomy | Autonomy matrix: only `auto` family moves tier by judgment; forced tiers served verbatim. |

---

## 11. Testing Matrix & Verification

### 11.1 Test Execution Commands
- **Typecheck** (TypeScript validation across backend and frontend):
  ```bash
  bun run typecheck
  ```
- **Isolated Backend Test Runner** (121+ suites in sandboxed processes):
  ```bash
  bun run test
  ```
  *Note*: Do not execute `bun test backend/tests` directly. Shared process memory contaminates global config state. The isolated runner (`scripts/test-isolated.ts`) launches each test in a sandboxed process, running files concurrently (8 workers by default; set `OCR_TEST_JOBS=1` for serial). Filter with `bun run test <substring>` to run only matching files.
- **Frontend Build Validation**:
  ```bash
  bun run build:frontend
  ```

---

## 12. Coding Conventions & Cleanup Rules

1. **English Only in Code & Technical Docs**:
   - Comments (`//`, `/* */`), identifiers, log entries, and English docs (`README.md`, `DEVELOPMENT.md`) must be 100% English.
   - Chinese is permitted exclusively in localization tables (`frontend/src/i18n/locales/zh-CN.ts`), bilingual docs (`*.zh-CN.md`), and Chinese user config templates (`YAML_FIELD_COMMENTS`).
2. **Frontend Component Rules**:
   - Use `Combobox` from `frontend/src/components/Combobox.tsx` for all dropdown menus. Native `<select>` elements are prohibited due to theme inconsistency.
   - Wire types in `frontend/src/lib/api.ts` must mirror backend contracts 1:1 using identical contract names.
3. **Cleanup Contract**:
   - Renaming or deleting symbols requires an exhaustive sweep. Dead references in docstrings, test names, and ADRs must be deleted in the same commit.
   - Audit dead code before submitting changes:
     ```bash
     npx tsc -p backend --noEmit --noUnusedLocals --noUnusedParameters
     npx tsc -p frontend --noEmit --noUnusedLocals
     ```
