# ADR-0009: Quota Tracking — Layered Knowledge, Declarative Probing with Banned Classes, Credential-Anchored Activation

## Status

Implemented — 2026-10-15 (amended 2026-12-31, 2027-01-01). Scope: how the gateway learns and displays the remaining allowance of every (providerId × keyHashPrefix) provider credential, what a probe may look like, where probe knowledge lives, what a probe failure may and may not do, and which surfaces consume it. (2026-12-29 amendment: 429 backoff moved from engine-wide to per-provider with intra-tick gating and `Retry-After` honoring, §7; 2026-12-31 amendment: operator-disabled providers are excluded from quota tracking; 2027-01-01 amendment: every quota transport follows provider-scoped model egress rules via `proxy.modelRules`.) Credential identity / key-exit discipline = ADR-0006; breaker vocabulary = ADR-0004; environment layout = ADR-0007; trace attribution = ADR-0005/0008.

## Decision

### 1. The principle: coverage follows the release, activation follows the credentials

Quota state is tracked per **(providerId, keyHashPrefix)** provider credential — the same display-safe credential identity model-credential breakers and credential flags anchor on (ADR-0006 §6). Two decoupled axes:

- **Coverage** — which providers *can* be probed — ships with the release (built-in table §3 + built-in code adapters §4) or with the operator's config (§5). It never snapshots the current credential pool: credential sets churn daily; the knowledge of a provider's quota endpoint does not.
- **Activation** — whether a probe is actually scheduled — follows credentials: a covered provider whose credential appears anywhere in the bound store (or the config-baked inference key, chain-less degeneracy) is active automatically on the next scheduler pass. No credential-pool enumeration ever gates coverage.

Activation reads the **bound credential store** directly (`resolveKeyChain`), never the routing model registry: model registration is a routing concern, and a covered provider whose model list is still empty ("nothing maintained yet") still owns keys that must be probed. The registry chain is the fallback for a boot that bound no store; the config-baked inference key covers the chain-less degeneracy. Every surface that enumerates the credential directory (§9) uses the same union — a model-derived enumeration is the one shape that silently hides connected credentials.

The quota plane is **display-only**: a declared or probed cap never gates routing. Configuration staleness must not evict a healthy credential; takedowns stay owned by the breaker plane (below), which acts on *inference-side* evidence, not on probe-side aggregates.

### 2. Data model

```
QuotaSnapshot { providerId, keyHashPrefix, windows[], plan?, source, verifiedAt, entryId, lastFailureAt? }
QuotaWindow   { name, used, total, remainingPct, resetAt, unlimited }
QuotaProbeFailure { reason ∈ network|timeout|status|shape|auth, statusCode?, message? (upstream words, else the transport/credential cause), at }
source ∈ probed | measured | declared | forked
badge  ∈ probed | declared | unverified | stale        (console-visible four states)
```

The failure verdict lives in its OWN table keyed like the snapshot (not inside it): a snapshot is a value with windows, a failure is the absence of one — and a credential that never succeeded has no snapshot to hang it on. It is durable (same file, `failures` map) for the same reason the snapshot is: "why is this covered credential empty" must survive a restart. Contents stay display-safe: the transport reason, the HTTP status, and the upstream's own short message (the full body is already operator-visible through the last-probe dialog).

Known lossy by design in v1 (accepted, recorded here rather than modeled): per-window `currency` / `isCreditBalance` (multi-currency prepaid balances flatten to a credit-pool window: `used 0 / total = live balance`), and recurring-window metadata. `measured` is the reserved provenance of the phase-2 header-harvest layer (L-a below); `declared` is reserved for static plan-cap knowledge. Badge mapping: no snapshot → `unverified`; `declared` source → `declared`; last attempt failed or older than the entry cacheTtl → `stale`; else `probed`.

Storage discipline: snapshots are credential-anchored display-safe aggregates, so they live at the **GLOBAL** state root (`<OCR_HOME>/quota-snapshots.json`, atomic temp+rename 0600, load-once, debounced save — the suspect/disabled flags precedent, ADR-0006 §7), *not* the per-env book-set: an credential's quota belongs to the credential wherever it is used. Key material never enters the file (prefixes and numbers only). The **last raw probe exchange** (url/status/parsed body — never response headers, oversized or non-JSON bodies truncated to text) is a MEMORY-ONLY side table on the same store and is never serialized: it feeds the console's per-credential "inspect last probe" dialog and starts empty after a restart.

### 3. L-b: the built-in declaration table (DSL-driven, ships with the release)

Provider endpoints differ along at least six axes (auth header form, error semantics, value types, currency source, window granularity, naming) — there is no standard. A per-provider if-chain would rot; the table is **declarative**, interpreted by one engine (`quota/dsl.ts`). Every entry: one provider (OCR **catalog** provider id — keys were cross-checked against `catalog/ocr.json`; foreign id namespaces are not adopted), one URL, GET, static headers, a window-extraction table.

Host + auth disclosure (the table is trusted release code; absolute URLs and non-inference headers are permitted for built-ins — each choice named here):

| Entry (providerId) | Probe URL | Auth header | Inference origin (catalog) |
| :--- | :--- | :--- | :--- |
| deepseek | `https://api.deepseek.com/user/balance` | `Bearer` (inference) | api.deepseek.com ✓ |
| openrouter | `https://openrouter.ai/api/v1/key` | `Bearer` (inference) | openrouter.ai/api/v1 ✓ |
| vercel | `https://ai-gateway.vercel.sh/v1/credits` | `Bearer` (inference) | gateway vercel.sh origin (catalog `vercel` carries no api field; endpoint per official REST docs) |
| zhipuai | `https://open.bigmodel.cn/api/monitor/usage/quota/limit` | `Bearer` (inference) | open.bigmodel.cn ✓ (dual-domain provider; the international api.z.ai mirror deliberately NOT used — the catalog pins open.bigmodel.cn) |
| zhipuai-coding-plan | same monitor endpoint | `Bearer` (inference) | open.bigmodel.cn ✓ |
| kimi-code-plan-cn | `https://api.kimi.com/coding/v1/usages` | **`x-api-key`** — the endpoint's documented key header; differs from the inference `Bearer` form, disclosed here as required | api.kimi.com ✓ |
| opencode-go | [`https://opencode.ai/inference/go/v1/usage`](https://opencode.ai/docs/console/go/#usage) | `Bearer` (inference) | opencode.ai ✓; 5-hour, weekly, monthly allowance |
| moonshotai | `https://api.moonshot.ai/v1/users/me/balance` | `Bearer` (inference) | api.moonshot.ai ✓ (credit-pool balance flattened per §2: `used 0 / total = live balance`; cash/voucher split not modeled in v1; raw name, no nameCode — the static form carries no nameArg) |
| moonshotai-cn | `https://api.moonshot.cn/v1/users/me/balance` | `Bearer` (inference) | api.moonshot.cn ✓ (same flattening and naming notes as `moonshotai`) |

Cross-check rule (applied before an entry ships): find the provider in `catalog/ocr.json` → verify the quota endpoint's origin belongs to the same provider's own domain → only then table it. Providers failing the check (e.g. `qoder` — not in the OCR catalog at all) are excluded.

The kimi entry reads TWO windows off its one response: the weekly quota from the top-level `usage` object, and the rolling 5-hour session cap from the first `limits[]` row (`{ window: { duration: 300, timeUnit }, detail: { limit, used, remaining, resetTime } }`) — the session window is identity-gated on `window.duration = 300` (a `where` equality, so a non-session row can never wear the session name), and a descriptor-only row (a fresh window carrying no `detail` fields) drops by the no-values rule rather than fabricating a bar.

### 4. L-c: built-in code adapters (one file per provider)

Providers whose semantics cannot be expressed declaratively land as code adapters (`quota/adapters/`, mirroring `providers/`). v1 ships exactly one: **MiniMax** (`minimax`, `minimax-cn`, `minimax-coding-plan`, `minimax-cn-coding-plan`). Reason: a two-URL fallback chain whose members carry **inverted count semantics** (counts on a `/coding_plan/` endpoint read as REMAINING, on `/token_plan/` as USED) plus relative-vs-absolute reset fields and percent-only shared buckets — "per-URL inverted mapping" is a banned table class (§6), and an entry is one URL by iron rule. Adapter facts (URL order per region, envelope `base_resp.status_code`, snake/camel field pairs, fallback triggers 404/405/5xx, key-invalid verdicts 401/403/1004) were **self-recorded into the adapter's header fact sheet before implementation**; the code follows the sheet, not the reference project. Region is a property of the provider-id **segment** (`-cn` anywhere in the id), never a config knob — an `endsWith('-cn')` test silently missed `minimax-cn-coding-plan` and sent its China key to the global host, where the key reads as invalid (an auth verdict, so no URL fallback) and the credential could only ever show `unverified`. Backlog (named, deferred): Copilot / Zed / Kimi-OAuth channels — their auth requires minting or device flows (not an inference-shaped header), so they can never enter the config table either; adapters only, when demanded.

### 5. L-a, L-d and L-e: the reserved harvest layer, the operator table, the plugin layer

- **L-a (phase 2, data plane reserved only):** `x-ratelimit-*` headers harvested from inference responses (the capture plane preserves response-header NAMES and redacts only credential-shaped values, so the `x-ratelimit-*` trio survives capture — ADR-0008 §5) ride the per-turn attribution that landed in `ExecutionTrace.execution.credentialKeyHashPrefix` (step-1 foundation: orchestrator stamps the SERVED credential — the same default-credential degeneracy as the ratelimit credential subject; SQLite needs no DDL because trace rows are JSON blobs and old rows replay the field as `undefined`, the `clientHeaders` forward-compat precedent). Nothing writes `source: measured` yet.
- **L-d (config.yaml `quotaProbes:` section):** long-tail and self-hosted gateways (plus explicit forks of built-in entries). Operator entries are subject to the iron rules below — they are the ONLY layer those rules bind (built-in code and the release table are trusted and carry the §3/§4 disclosures instead).
- **L-e (plugin knowledge layer):** a model-service plugin MAY declare the `quotaCheck` capability on `ModelServicePlugin` — the same contract as a code adapter (`QuotaAdapterContext` in, `QuotaProbeOutcome` out; raw key in-process only). Coverage resolution runs BY WIRE: the provider def's npm/baseURL resolves to a wire, the wire's loaded plugin that declares `quotaCheck` covers every credential-bearing provider on that wire. Precedence is the lowest layer — a built-in table/adapter (L-b/L-c) or an operator `quotaProbes:` entry (L-d) always wins; the plugin fills ONLY providers no higher layer covers. The plugin owns the endpoint knowledge (its own repository, its own protocol docs); core owns scheduling, the 429 backoff, the store and the display vocabulary. Absent capability or absent plugin = no coverage, indistinguishable from an uncovered provider (deliberate — the console shows no rows, not `unverified`). The motivation case is the vendored `qoder` gRPC wire, which is structurally excluded from the built-in table by the §3 cross-check rule (not in `catalog/ocr.json`) yet needs quota parity once its plugin is installed. A plugin that declares only `none` stores no OCR key: the machine login is the account. That provider is still activated, as one credential whose prefix is `cli-login` and whose raw key is empty. `quotaCheck` ignores the empty key and reads the login the plugin already owns. Stray stored keys on that provider are not separate quota rows.

**OpenCode workspace billing is observation-only.** Zen (`opencode`) has no public workspace-balance probe. The quota directory lists its connected credentials without claiming probe coverage, and shows a Console → Billing link, the sum of reported workspace debits in retained traces for the credential, and the most recent 402 payment failure in the quota-event ledger. Only upstream `usage.cost` tagged `opencode.billing_source=balance` counts; list price, estimates and Go allowance do not. Go credentials show the same billing observations separately from their allowance, so Go's **Use balance** fallback is visible. Neither the observed amount nor the last failure is a current workspace balance.

### 6. The DSL: twelve constructs, five banned classes

Constructs (each resolvable without computation): windows in three forms (static named / `each` over an array / `eachObject` over a keyed map); `firstOf` candidate paths; the **2-of-3 derivation** (any two of used/total/remaining imply the third); `invert` against a constant; `scale` (ratio → percent); `where` gates (**presence / equality / membership / boolean-truth only**); name resolution by pure `{field}` interpolation + literal `enumMap` (+ fallback), carrying an optional opaque i18n identity (`enumCode`/`code`/`argPath` and window-level `nameCode` → snapshot `nameCode`/`nameArg` — codes the console's translation table maps to localized labels, never computation); a static headers block; `successIf` (single equality against a body field); `refusalIf` (the same gate shape, naming the body field that states a plan-level refusal — see the verdict rule below); `unlimited` (literal or boolean path); `source: headers`; time parsing (epoch seconds/millis by magnitude, ISO, date-only). Absent-total degeneracy ("no stated cap") is a PRESENCE rule, not a value predicate. The single value predicate that DOES exist lives outside the DSL, at the store boundary in `probeCredential`: a NEGATIVE `total` is a vendor sentinel for "no stated ceiling" and is rewritten to `total: null, unlimited: true` — with the `remainingPct` that was computed against the fake cap dropped — for every source, entry or adapter, so a sentinel can never reach the console as a number (`0 / -1`). Reading a vendor's availability gate (`available: false` → emit no window at all) stays the adapter's job at its own boundary.

**Banned classes** (rejection is structural — the schema has no way to spell them — and the loader additionally rejects unknown keys so nothing smuggles in; a violating entry is dropped WHOLE, loudly):

1. arithmetic expressions (no `+ - * /`, no computed fields — literals and paths only);
2. cross-call data injection (stateless per-response resolution; no inputs from previous calls or other credentials);
3. value comparison / regex / time-delta predicates (`where` accepts `exists` / `eq` / `in` — nothing else; "exists may be selected, value conditions may not" is the control line);
4. per-URL inverted semantics (one entry, one URL; inverted families go to code adapters);
5. header value interpolation (headers are static strings; `{...}` in a header value is refused at load).

**Iron rules (L-d only):** a) relative-path sanitization — `..`, `//`, `@`, schemes rejected, and post-resolution the URL must sit inside the provider's inference baseURL origin; b) auth is inference-reuse `Bearer` — a provider whose quota call needs assembled/scheme-swapped/derived headers is disqualified from the table (built-in adapter only); c) GET-only, one URL per entry, cacheTtl clamped [60 s, 24 h] (429 backoff is per-provider, §7); d) a config entry must NEVER silently shadow a built-in — replacing one requires `override: <builtinId>`, and a fork carries lineage (`forkedFrom`, `verifiedAt`); e) the banned-class validation runs at load; failures are surfaced on the console (`/api/admin/quota.rejected`), never swallowed. Prototype-shaped provider ids and `__proto__/constructor/prototype` path hops are rejected on sight (ADR-0006 pollution discipline).

### 7. Scheduling

Due-based, shaped after the active health prober (idea, not code): a fixed tick (default 30 s, `quota.intervalMs` clamped [10 s, 1 h]) plans this cycle's probes WITHOUT side effects (pure plan, assertable), then runs them sequentially; each credential's next due date = verifiedAt + entry cacheTtl with ±15 % jitter; ≤ 6 probes per tick. Default cache TTLs: subscription windows 5 min, balance/credit surfaces 2 min (both overridable per entry, clamped [60 s, 24 h]); the tick only checks the due list, so its 30 s cadence costs no extra upstream calls. Balance surfaces get the shorter window because a cash pool moves with every spend, while a windowed cap changes on the vendor's own slower schedule. First sighting of a covered credential schedules immediately (that IS activation-follows-credentials). **Any 429 from a probe activates a PER-PROVIDER backoff** (exponential, 5 min base, 3 h ceiling; if the 429 carries a longer `Retry-After` header — parsed on both DSL and code-adapter paths and forwarded through `probeCredential` — that stated wait extends the backoff floor up to the 3 h ceiling) that pauses ONLY that provider's probing — quota endpoints belong to one vendor, so a capped answer from one provider must never stall every other provider's sync. Within a single `tick()`, a 429 on one key immediately gates the remaining keys of that provider so the tick neither hammers the endpoint nor climbs the backoff streak multiple steps at once. The kill switch `quota.enabled: false` stops all outbound probing; snapshots on disk still display (staleness logic unchanged).

The console's manual refresh does NOT touch that cadence: it invalidates the due dates (one credential, or the whole schedule) and then runs ONE extra cycle *inside the request*, so the page that awaits it can re-read fresh numbers instead of waiting for the next tick. A second refresh for the SAME scope inside a 30 s cooldown answers `cooldown` (with `nextAllowedAt`) and probes nothing — the scope cools down per `provider#prefix`, the whole-schedule refresh cools the global slot, and a `disabled` / `rateLimited` / `busy` answer never activates the cooldown because nothing was probed. Without that floor the button is an unbounded upstream poller: a script or a stuck click loop would call every credential at request speed, which is exactly the abuse the tick's due dates exist to prevent. That cycle is deliberately bounded — a 12 s wall-clock budget and an 8 s per-probe timeout, the per-tick cap does not apply (a human asking for fresh numbers gets all covered credentials) — and anything the budget cannot reach stays due for the regular tick. The 429 rule still wins, per provider: a scoped refresh is refused while that provider's gate is open (a whole-schedule refresh only when every scheduled provider is gated), and a mid-cycle 429 stops probing that provider while the other providers in the same refresh still probe. Cycles are exclusive — the manual path takes the same slot as the tick; a tick firing while a cycle runs SKIPS (never queues: due state survives, the next tick re-plans it), and a manual refresh finding the slot busy waits only up to its own budget and then answers `busy` instead of hanging the request. The interval timer is never restarted: due dates, not tick phase, express the cadence, so a manual refresh re-activates exactly like a tick and the next tick simply finds nothing due.

### 8. Failure semantics and the routing-plane firewall

**A verdict is decided from STRUCTURED signals, never from prose.** `QuotaProbeFailure.reason` names the transport shape (`network` / `timeout` / `status` / `shape` / `auth`) and is useless to an operator: a plan that expired and a subscription that was never opened both arrive as `shape` at HTTP 200. So the same record carries a closed `verdict` — `credential-rejected` / `plan-inactive` / `endpoint-gone` / `rate-limited` / `upstream-error` / `unreadable` / `unreachable` / `timeout` — plus the upstream's own `upstreamCode` as evidence (`quota/verdict.ts`). Assignment order: an adapter's stated conclusion (MiniMax reads `base_resp.status_code`: 1004 → `credential-rejected`, any other non-zero → `plan-inactive`), then the declaration table's `refusalIf` predicate, then the HTTP status (401/403 → rejected, 404 → gone, 429 → rate-limited), then a structured envelope refusal (`success: false` / non-zero `code`), then the transport reason. **Message wording NEVER decides a verdict** — quota endpoints answer in vendor prose, in the vendor's own language, and a wording rule would need one copy per vendor per language and rots the moment a vendor rephrases. The sentence travels as evidence (`message`, rendered verbatim, prefixed by `quotaPage.upstreamSaid`) while the verdict travels as a code the console translates once into all eight locales. The motivating case is Zhipu, which answers HTTP 200 with `{"code":500,"msg":"<localized: current user has no coding plan>","success":false}`: `success: false` is the machine-readable field, declared in the table as `refusalIf: { where: { path: 'success', truthy: true } }` (a load-validated construct of the ordinary `where` grammar — presence / equality / membership / `truthy`, still no comparison, no regex), and the localized `msg` beside it is never matched. The matching frontend rule is the mirror of this one: `frontend/src/lib/quotaFailure.ts` only maps a verdict code to an i18n key and never inspects `message`.

**Probe failure ≠ quota failure.** A failed attempt never reaches the circuit breaker, never marks SUSPECT, never disables, never enters the trace table: the previous snapshot is kept and `lastFailureAt` flips the badge to `stale`; a credential that never succeeded keeps no snapshot and stays `unverified` — but it now also keeps WHY (the `QuotaProbeFailure` verdict: reason + HTTP status + the upstream's own message). Without that verdict a covered credential whose key was rejected (401) or whose plan is inactive (MiniMax `base_resp.status_code: 2062 "no active token plan subscription"`, at HTTP 200) was indistinguishable from "the first sync has not run yet" — the console could only repeat `unverified` forever, which is a lie. The four badge STATES are unchanged; the console's state WORD is derived from the credential: a recorded failure reads "probe failed" (never "unverified"), and the failure caption is rendered wherever a credential has no numbers (quota page card, sidebar peek, per-credential tooltip). A successful attempt retires the verdict (stale evidence must not outlive the measurement). Conversely the quota plane consumes inference-side evidence in exactly one direction: every `QUOTA_EXHAUSTED` diagnosis recorded at the breaker manager's single failure join point (`recordFailureScoped`) lands one row in the **`quota_events`** ledger BEFORE rule gating (observability is not policy — turning quota *tripping* off must not blind the ledger). The ledger mirrors the ratelimit ledger discipline: ring 500, durable mirror in `traces.db` (`quota_events` table, independent WAL handle, fail-open, boot replay). The classifier gained the CN ceiling markers (quota wording + rolling-session-cap wording in the match literals) so Chinese-provider ceiling burns fold into QUOTA_EXHAUSTED (credential-scoped, 12 h floor, no SUSPECT — ADR-0004 vocabulary unchanged). Vocabulary firewall holds: `CLOSED/HALF_OPEN/OPEN` remain CircuitBreaker-only words; the quota badge states (`probed/declared/unverified/stale`) are a separate axis and are never reused as health terms. Ceiling takedowns continue to run through the existing model-credential breaker trip semantics; `resetAt`-aligned cooldown shaping is phase 2.

**A failure names its cause.** `QuotaProbeFailure.message` comes from the upstream body when one came back, otherwise from `LastProbeCapture.detail` — one bounded line (`FAILURE_MESSAGE_MAX_CHARS`) with the error class, its message and the transport code parked on `cause` (`ENOTFOUND`, `ECONNREFUSED`, an abort). A reason code alone is not evidence: a bare `network` covered a dead resolver, a refused socket, an aborted request *and* a credential chain that never reached the quota endpoint (a probe whose clock ran out now has its own verdict — rule 5), so the bare word (rendered "network failure" in the console) hid the commonest case — the account had simply signed out. The rules that follow. (1) An adapter that resolves a credential chain before probing reports a chain rejection with its OWN class: a vendor 400 / 401 / 403 from a token exchange or device refresh is a credential verdict (`reason: auth`, its `statusCode` recorded), while 408 / 429 / 5xx stay transport — flattening a rejection into 502 to keep the story tidy is a bug. (2) A probe reads the credential it was asked about. Where a plugin persists one login per gateway (the qoder device bundle), that bundle must not answer for a DIFFERENT stored key: the console would print one account's numbers on every credential of the provider while the credential actually in rotation keeps its real ceiling invisible. Bundle-preference remains on the request path (a rotated bundle keeps the login alive); the probe opts out explicitly (`resolveAccessToken(key, gateway, { ownCredential: true })`). Ancestor tokens are the exception that proves the rule: the console writes a sign-in's access token into the credential store and the plugin then rotates it silently, so that stored row is a stale copy of THIS login, not a second account — the bundle records the predecessors it replaced (`DeviceCredential.rotatedFrom`, capped at `ROTATED_HISTORY`, carried across re-logins only while the uid matches), and a row found in that chain probes as its own login. A key outside the chain (a pasted off-box token) is answered for itself, and its rejection is the honest reading of that row; writing a rotated token back into the credential store needs a core host seam (ADR-0006) and is deliberately not done here. (3) The body is read BEFORE the verdict — on every outcome, not just the successful one — because a dead key answers 401 with a body that says so, and a capture that dropped it could render only the reason word. (4) An adapter is third-party code: a probe that REJECTS instead of returning its failure object still lands a transport verdict (`network`, or `timeout` when the clock ran out) with the cause and a capture (the adapter id stands in for the URL core never saw). Letting it escape killed the entire credential and every credential behind it in the cycle, which looks exactly like a probe that never ran. (5) A probe that never got an answer because its clock expired is `timeout` — `classifyThrownFailure` reads the timeout shapes Node/undici actually throw (`HeadersTimeoutError`, `BodyTimeoutError`, `ETIMEDOUT`, `timedOut: true`, and an `AbortError` carrying timeout wording), and the same rule is mirrored on the plugin side (`plugins/qoder-models/quota.ts`) because a plugin imports core types only. A bare `AbortError` with no timeout provenance stays `network`; but the transport CLASS never overrules the MESSAGE — the line takes the throw's own cause chain (the first readable text on it), because `AbortSignal.timeout`, an outer wall-clock abort and a fetch-resource timeout all surface as an unnamed `AbortError`, and only the site that threw knows why it was interrupted. What must never happen is the collapse the first pass allowed: Node names a wall-clock abort `AbortError`, the same name a credential-rejection path matches, so a hung gateway was being reported as a rejected key — and a false `auth` verdict sends the operator to re-auth a credential that was working. An HTTP ANSWER keeps its own class: a 504 is `status` ("upstream refused · HTTP 504"), because the upstream did speak.

### 9. Surfaces

Console: the `CredentialHealth` overlay (every credential-returning response, ADR-0006 §9 contract) gained an additive `quota?: CredentialQuotaView` — four-state badge, per-window bars with reset countdowns, provenance (`entryId`, `source`, `plan`, staleness) in the tooltip. Absence of the key means *not covered* — deliberately distinct from the `unverified` badge. A dedicated **Quota page** (`/admin/quota`) renders the cross-provider directory: every CONNECTED provider credential whose provider is covered (credential enumeration = the bound credential store's credentials ∪ the registry chains ∪ config-baked inference keys, display-safe prefixes only; uncovered providers render no rows) with its badge, window bars, plan, provenance and its attributed served-usage join (`getProviderCredentialUsageStats` over the trace ring). The release coverage list (covered provider with no credential yet stays inspectable), the rejected `quotaProbes:` entries (validation failures are surfaced, never swallowed) and the recent burn-event ledger are served by `GET /api/admin/quota` as the diagnostics contract (`coverage / rejected / credentials / events`) — the page itself stays a single directory surface and does not embed those three lists. A credential's readable identity is the operator's credential label, or — for an UNNAMED credential — its masked key (`maskSecret`, the same string the credentials list shows, so "which key is this" is answered by what the operator actually pasted); a store machine id is never a display name (the chain label used to fall back to the `credentialId` UUID), and the display-safe key hash stays in the tooltip and the search. `GET /api/admin/quota` serves this contract (`coverage / rejected / credentials / events`); `POST /api/admin/quota/refresh` re-activates a credential or the whole schedule and then runs one BOUNDED probe cycle inside the request (§7 budget) — the page awaits it and re-reads, so a manual refresh shows fresh numbers without waiting for the tick. Both scopes are offered by the UI: the page header (whole schedule) and each credential card (that one credential — one upstream request, since quota is per provider × credential), plus the sidebar peek's copy of the global action. The Quota page and the Keys page's connected tab read ONE shared snapshot source, refreshed every 60 s (a single shared SWR key with in-flight dedupe, so two surfaces never double-poll); polling pauses while the tab is hidden or a dialog is open. That poll is read-only — it re-reads the backend snapshot and never probes upstream from the client. `frontend/src/lib/api.ts` mirrors these wire names 1:1 (`CredentialQuotaView`, `ProviderCredentialQuotaRow`, `QuotaWindow`, `QuotaBadgeState`, `QuotaSource`). Raw keys never appear on any surface (display-safe prefixes only); UI strings are all `t()`-fed.

## Wording — internal "probe", user-facing "sync"

The mechanism is a prober (`QuotaProber`, `probeCredential`, `cacheTtl`) and the closed reason vocabulary is `QuotaProbeFailure`; those identifiers keep the spelling. Every RENDERED word says **sync / refresh** instead: the badge is `synced`, a failure is `sync failed`, the dialog is *Last Sync Response*, and the disable banner says *Quota sync is OFF*. The reason is not style: this console already spends "probe" on health checks (breaker half-open probes, model test, node latency, rule trial), and one UI word must not name two different mechanisms. `probe` names liveness; `sync` names "read the vendor's own usage surface and store a snapshot".

## IP discipline (acknowledged constraint)

Endpoint facts, response shapes and window semantics for all table/adapter entries were verified against the providers' public API documentation and cross-checked against a public MIT-licensed reference implementation (deliberately unnamed in repo-visible text). From it, only *facts* (URLs, header forms, field structures, unit codes such as GLM's session/weekly codes) and *architecture ideas* (declaration table + adapter registry, multi-window model, due-based scheduling) were taken — API contract facts are not copyrightable and ideas are not code. All OCR implementation, fixtures (synthetic, self-authored), comments and documentation are original English-language OCR text; no statement copied or line-ported from the reference project (red line: six-word contiguous matches against its source in a functional diff). Borrowed as facts, never as code.

## Consequences

- Adding a covered provider is a table row (with the §3 catalog cross-check + auth disclosure) when its semantics are declarative, a one-file adapter otherwise, an operator `quotaProbes:` entry for the long tail — the release grows, the runtime never needs to know the credential pool.
- The plugin layer (L-e) extends coverage to vendor wires the cross-check rule can never table: capability follows the plugin binary, activation still follows credentials, and precedence keeps release/operator knowledge authoritative. A plugin that ships without `quotaCheck` silently leaves its wire's providers uncovered — the honest state.
- The ban list is enforceable at load because it is structural: what cannot be spelled cannot run; bad operator entries fail loudly into `/api/admin/quota.rejected` instead of half-working.
- Quota visibility can never strand traffic: probe outcomes are display evidence only, and inference-side quota burns keep their existing breaker semantics with an added durable event ledger.
- Tests: `quota-dsl` (constructs, banned classes, per-entry fixtures), `quota-engine` (iron rules, plan merge, probe execution, MiniMax semantics, scheduler, events linkage, trace correlation).

## Amendment — the machine-login credential beside stored credentials (2026-11-30)

The L-e rule above read "a plugin that declares only `none` stores no OCR key", and every consumer treated that as "this provider has one credential, always `cli-login`". A plugin can now declare `none` **and** `key` (or `webLogin`): the machine login stays a door, and the operator can additionally store credentials for the same provider — several of them, each its own account. See ADR-0006, *Amendment — a plugin may run credentialless AND accept a stored credential*.

Quota vocabulary splits with the same two questions:

- `credentiallessOnly` (the narrow `pluginDeclinesCredentials`) → the provider's rows are ONE `cli-login` credential and nothing else. Stray stored keys stay invisible, exactly as before. (Activating itself was later tightened — the credential waits for the claimed machine-login row; see the 2026-12-09 amendment.)
- `credentialless` (`pluginRunsCredentialless`) → the `cli-login` credential is EMITTED ALONGSIDE one row per stored credential (store chain first, then the registry chain, then the config-baked key), under the same claimed-row rule. Both really are separate accounts with separate budgets, so collapsing them would hide the credential the operator is actually spending.

The empty `key` on the machine row keeps its meaning: `quotaCheck` ignores it and reads the login the plugin owns. A credential-bearing row keeps flowing its real key to the same adapter.

Tests: `resilience/quota-engine.test.ts` pins the `credentialless` hook shape; `backend/tests/providers/boot-direct-credential-store.test.ts` `(d) two doors` pins the boot side of the same split.

## Amendment — the plan is re-derived when its inputs commit (2026-12-01)

The effective plan is a JOIN of universes that keep changing after boot: the built-in table, the operator `quotaProbes:` entries, and — for L-e — the set of LOADED plugins plus the provider defs that resolve a provider id to a wire. Only the first two were re-read (`reloadConfig()` rides the config-save seams); the other two commit at their OWN atomic swap points (the plugin host's registry commit, and `refreshDirectPool` for every def mutation), which know nothing about the quota layer.

A plan frozen at construction then keeps describing the boot universe. Symptom: a provider whose `quotaCheck`-capable plugin became loaded in-process is still `covered: false` — the Quota page renders NO row for it (uncovered credentials are deliberately not rendered) even though the provider is connected and routing fine, and `/api/admin/quota.coverage` never lists it. This is not exotic: the boot load can refuse a package on the contract gate and a matching replacement lands seconds later through the console (install/reload/enable), and every plugin-less boot that installs a plugin afterwards lands here.

The fix is the same shape as `claimPluginWires` — producers PUSH, consumers ASK. `quota/coverage-generation.ts` (a leaf module, no imports) holds one monotonic counter; the plugin host's registry commit and `refreshDirectPool` bump it; `QuotaProber` stores the stamp its cached plan was built from and re-derives the plan on the first read after the stamp moves. Reads (scheduler `dueCredentials` / `runOne`, `getPlan`, `getTtlFor`, `getRejectedEntries`) all go through the one accessor, so coverage, scheduling and the console's `covered` flags flip together.

Two properties worth stating, because both are load-bearing:

- The rebuild is LAZY, never fired from inside the plugin registry swap — an in-flight probe or dispatch must never observe a half-committed plugin set.
- `reloadConfig()` still exists and still rebuilds eagerly (a config save must land even when the generation has not moved), and it stamps the generation so the next read does not rebuild a second time.

## Amendment — the machine-login credential is claimed, not presumed (2026-12-09)

§1's principle — activation follows credentials — now applies to the machine login too. The 2026-11-30 amendment activated the `cli-login` credential on the plugin's loaded preset alone (a `credentiallessOnly` provider got its credential unconditionally, a two-door provider got it beside the stored-key credentials), which made the machine login the ONE credential the gateway probes without the operator ever placing it: installing a plugin silently started dialing the vendor's quota endpoint with a login OCR borrowed from the vendor CLI, and "disconnect" — the purge path, ADR-0006 — stopped nothing, because the credential never read the store.

The credential now activates only when the bound credential store holds the machine-login row the connect door writes (`MACHINE_LOGIN_VALUE`):

- `credentiallessOnly` → the ONE `cli-login` credential, but only once the operator added the no-key (machine login) credential. Before that: no row, no probe — an installed-but-never-connected plugin renders no quota card.
- `credentialless` (two doors) → the `cli-login` credential sits beside the stored-key credentials under the same rule; stored keys activate exactly as before, each being an account the operator placed.
- The credential-directory builders follow the same rule: the store view gates the machine row on the `machineLogin` flag, and the registry fallback no longer emits a machine credential at all — the machine login has no registry-chain analog, the connect door is its only writer.

Routing is unchanged: a `none`-only plugin still needs no stored credential to serve traffic. A client that reaches such a provider before the connect writes the row burns the machine account with no card — the request-path quota/failure ledger still records that burn (the quota plane is display-only, §2), and the connect activates the card on the next scheduler pass.

Tests: `resilience/quota-engine.test.ts` (the CLI-login credential activates from the claimed row and only from it; the marker never becomes a second credential).

## Amendment — the console presents one headline meaning on every surface (2026-12-26)

The §9 console surfaces each derived their own "how much is left" reading from a
credential's raw `windows` array, and they disagreed. A credential carrying credit pools
(workbuddy: `planBase` 0 %, `planBonus` 0 %, `benefitCredits` 8 %, plus a
`balance` window at 100 %) showed `0%` in the sidebar peek chip and the quota
badge while the Quota page card listed a funded reward pool. Nothing in the
probe or storage plane changes; this amendment fixes what the display plane
computes from the same snapshot.

- **One headline rule.** `headlineWindow` (`frontend/src/lib/quotaRank.ts`)
  is the only definition of the number a compact surface shows. It skips
  unlimited windows, windows without a percentage, and the cash `balance`
  window (which carries no percentage — `quotaAlert` reports it as the balance
  alert). The remaining windows are classified by window class into two groups
  with opposite composition: **period/usage caps** (`session5h`,
  `sessionHours`, `modelSession`, `rolling`, `weekly`, `weekly7d`,
  `modelWeekly`, `monthly`; unknown or codeless windows default to this group
  so an unmapped period can never hide behind a usable sibling) are
  **conjunctive** — every cap must hold, so the group head is its tightest
  window and a 0 % cap blocks the credential even beside a 100 % session (a full
  5 h session beside a drained weekly 7 d allowance reports 0 %, never 100 %);
  **credit pools** (`credits`, `orgPool`, `planBase`, `planBonus`,
  `addonCredits`, `benefitCredits`) are **alternative** — exhausted pools are
  skipped while any pool still holds quota (workbuddy's 0 % base / 0 % bonus
  beside an 8 % reward reports 8 %), and only an all-exhausted pool group
  blocks. The one exception to the unknown-window default: when the known
  windows are all pools and none is a period (Qoder's raw-name personal pool
  beside `orgPool`), an unknown window joins the pool group. Within a group
  the lowest percentage wins; equal percentages prefer the later reset
  (unknown = last), then declaration order. A credential is usable iff neither group
  is blocked; its headline is the tightest usable group head, or the exhausted
  blocker when blocked. The headline is a fresh copy, so callers that drop it
  from a list must locate its source by content, never by identity (`!==`).
- **Every surface reads that headline**: the sidebar peek chip (`quotaAlert`),
  the peek row, the quota badge number and colour, the Quota page card, and
  the urgency sort (`quotaUrgencyRank`). The Quota page summary's low-quota
  counter counts credentials whose headline is below 10 %, so a credential is counted once
  even when several pools are drained.
- **Display-only label and unit localization.** `quotaUnitLabel` and
  `quotaWindowLabel` (`frontend/src/lib/quota-unit.ts`,
  `frontend/src/lib/quota-window-label.ts`) translate `nameCode` and the
  balance `nameArg` at render time only. The upstream `name` / `nameArg` keep
  their original spelling on the wire and in storage, and ranking never
  compares translated units (`quotaAlert` compares balances only within one
  raw unit).
- **Compact balance chip.** The peek chip shows the wallet icon, the amount
  and the localized unit; the leading "Balance" word is dropped for space and
  kept in the chip's tooltip and accessible title.
- **Every console surface labels the plane it shows.** The percent a surface
  displays is always the remaining plane and says so; an absolute count says
  which plane it counts. The sidebar peek row's headline is `{pct}% left`
  (`{pct}% left`) with a `used {used} / {total}`
  caption; the page meter carries `used {used} / {total} · {pct}% left` (or
  `{pct}% left` when the total is unknown) and its no-percentage fallback uses
  the remaining label (`{remaining} left of {total}`) instead of a bare ratio;
  the provider credential badge reads `{pct}% left`; each badge-tooltip window line labels both its
  remaining percent and amount (`{pct}% left · {remaining} left of {total}`) and
  the balance carries its localized unit. The peek panel's header pill counts every covered credential, the
  same total as the Quota page summary, independent of the active status
  segment. An unlabeled bare percent beside an unlabeled used/total ratio read
  as an inverted ratio (`9%` next to `5544.96 / 6077`).
- **Automatic console refresh.** The sidebar and Quota page share the persisted
  refresh preference and a single snapshot timer. Pausing the page pauses the
  timer across both views. Opening the peek and explicit refresh still read on demand.
- **Badge tooltip.** It leads with the headline window, then the remaining
  windows in window-class order. Each window appears once — the earlier
  identity filter against the headline copy never matched and printed the
  headline twice.

Tests: `frontend/src/lib/quotaRank.test.ts` (period caps conjunctive, credit
  pools alternative, unknown/codeless classification, Qoder raw-name pool
  beside `orgPool`), `backend/tests/resilience/quota-rank.test.ts` (same rule
  in the backend runner), `frontend/src/lib/quota-window-label.test.ts` (label
  and unit vocabulary),
  `frontend/src/components/QuotaPeek.test.tsx` (chip, labeled row, covered-credential
  count), `frontend/src/pages/QuotaPage.test.tsx` (every meter shape's labeled
  value), `frontend/src/pages/ProvidersPage.test.tsx` `credential quota badge`
  (labeled badge, tooltip order and no duplicate row).

## Amendment — operator-disabled providers are outside quota tracking (2026-12-31)

A provider-level operator takedown (`ProviderTakedownStore`, ADR-0010) is routing state, and quota tracking follows it: a disabled provider is out of scope until it is re-enabled. The scheduler treats it as having no credentials — no tick, manual refresh (scoped or whole-schedule), or coverage rebuild plans or probes any of its credentials, so no upstream quota request is sent. Every console surface follows the same exclusion: `GET /api/admin/quota` omits its directory rows and its coverage entry, and the per-credential `quota` overlay (credential-health responses) is absent for its credentials. Stored snapshots stay on disk untouched — they belong to the credential, and re-enabling the provider restores scheduling and the previous snapshots immediately. The `quota_events` ledger is history, not an active tracking subject: past inference-side burns stay as written.

Tests: `resilience/quota-engine.test.ts` (a disabled provider is not planned, probed or refreshed while other providers keep probing, and re-enabling restores it; `GET /api/admin/quota` omits its credentials and coverage).


## Amendment (2027-01-01) — provider-scoped quota egress on every transport

All quota HTTP requests use the shared provider-scoped transport in
`quota/transport.ts`: built-in and operator DSL entries, the MiniMax adapter
(including each fallback URL), and injected plugin adapters regardless of whether
`egressOrigins` is declared. These calls carry `{ provider }`, never a guessed
model. The same `proxy.modelRules` resolver used by inference decides the exit:
`provider/*` covers quota, a model-specific pattern does not, direct rules take
precedence, and no match selects direct. A proxy rule without a usable endpoint
is refused before dialing. Plugin-owned dialing retains its explicit plugin
setting through `host.fetch`; the default follows the same provider rules.
Direct verdicts retain the shared transport's TUN bypass and runtime environment
semantics; this change does not alter TLS trust or disable certificate validation.
Injected test transports remain explicit overrides. Request inputs preserve their
method, headers, body, cancellation and init overrides when passed to an adapter.

Regression: `resilience/quota-egress.test.ts` covers all built-in DSL providers,
operator entries, MiniMax fallback attempts, plugin adapters with and without
origin declarations, model-only non-matches, direct precedence, named proxy
destinations, unavailable-proxy refusal, and Request preservation.
