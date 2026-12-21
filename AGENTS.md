# AGENTS.md

Guidance for AI coding agents. Repo conventions only — architecture decisions live in `docs/adr/` and are **never mirrored here**.

## Project

OmniCellRouter (OCR) — a local LLM gateway / cascaded router. Bun workspaces: `backend/` (Fastify + pino) and `frontend/` (React + Vite).

Before touching environments/bootstrap, credentials, or provider definitions, query the current ADRs (`docs/adr/`): ADR-0007 (environment book-sets, bootstrap, controlled-restart switching, export/import), ADR-0006 (the OCR file as the single credential truth, credential sync clients, key-hash identity), ADR-0005 (direct execution, execution topology, credential chains), and ADR-0010 (provider-def ownership — `<ocrHome>/providers.json` is the single def truth; `opencode.jsonc` is a sync-client materialization target). Before touching model-addressing vocabulary — the `modelRef` wording (gateway-visible id namespace, four kinds: auto alias / combo id / registered id / variant sibling id — tagged `kind` by the console catalog), `ModelRegistration` as the resolved physical record, tier-membership or combo types, or the request `model` field resolution — query ADR-0003 (model addressing and tier membership). The historical `ModelRef`/`ModelIdentity` TYPE NAMES never shipped in code — do not reintroduce them. The model-profile mechanism (`modelProfiles`, `ModelProfileConfig`, `ModelProfileBinding`, `slot:` link tags, `refreshProfileBindings`, the `/model-profiles` page) was REMOVED in ADR-0031 — client agent assignment is the clients-page rows (`agentModels`) + smart-assign only; do not reintroduce any profile vocabulary. Before touching tier/effort escalation, the `@ocr-*` directive surface, or the route-entry experience table, query ADR-0011 (scrub-everywhere / apply-last-user-message, per-turn overlays that never touch the ratchet, automatic machinery never steps down, directives never write back) and the syntax reference in `docs/design/directives.md`. Before touching quota tracking — the (provider × keyHashPrefix) pair model, the built-in declaration table / code adapters / the `quotaProbes:` config section, the probe DSL constructs and banned classes, the iron rules (they bind ONLY operator config), or the quota_events ledger — query ADR-0009 (layered quota knowledge, declarative probing, credential-anchored activation). Before touching ingress-proxy policy — `ingressProxy.rules`, the `ingress` (`intercept` / `passthrough` / `reject`) and `egress` (`direct` / `proxy` / `auto`) vocabulary, the admission-gate ordering, the retired `viaOutboundProxy` / `bypassHosts` / `mitmHosts` keys, or the OS proxy bypass list — query ADR-0018 (ONE ordered first-match table, TWO single-axis fields per row: `ingress` = intercepted (the default) / blind tunnel / 403 on admission, `egress` = direct / through the outbound proxy / `auto` (proxy when `proxy.enabled` resolves a valid endpoint, direct otherwise; explicit `proxy` with no endpoint is still refused; the fresh-install catch-all seed is `auto`; plugin claim egress stays `inherit|proxy|direct`); loopback always direct + passthrough; unmatched fails open to the pre-ADR defaults; `reject` rows answer 403 before any tunnel or certificate and must carry `egress: direct`; the table has exactly ONE spelling — a row without `ingress`/`egress` is invalid and reported, never translated, and undeclared section keys are dropped on load, never folded). Before touching raw TCP/UDP forwarding — `ingressProxy.socksPort`, `ingressProxy.forward.{tcp,udp}`, the loopback SOCKS5 inlet (`ingress-proxy/socks.ts`, `socks5-wire.ts`), the outbound `socks5://`/`https://` dialer, the OS SOCKS proxy settings, or the TUN raw-TCP/UDP rules and sealed direct mixed listener — query ADR-0060: the SOCKS5 inlet shares the ONE rule table and egress resolvers with the HTTP ingress; `forward.udp=proxy` requires a UDP-capable outbound (mihomo mixed port or `socks5://` URL) and is refused at save otherwise; direct UDP under active TUN goes through the sealed mixed listener's UDP ASSOCIATE, never a raw socket. The listener LIFETIME (boot start, bind-failure classification with the holder pid/name, probe-first starts, the unbounded bind-class retry ladder, the post-save reconcile, and `POST /api/admin/proxy/ingress/restart` applying boot-frozen fields without a gateway restart) is owned by `ingress-proxy/lifecycle.ts` — the only writer of the ingress runtime status (ADR-0060 revision 2026-12-19). Health vocabulary is layer-disciplined: `CLOSED/HALF_OPEN/OPEN` belong to the CircuitBreaker; model-level aggregation reads `available/recovering/unavailable` (ADR-0004; eviction fires only on `unavailable`, ADR-0002). Before touching protocol conversion, the canonical IR (`backend/src/ir/`), surface↔wire adapters, streaming event lifecycle, or tool-call markup recovery — query ADR-0033 (vendor-neutral canonical IR), ADR-0034 (scoped DeepSeek-v4 / opencode zen markup recovery), and `docs/design/protocol-matrix.md`. Before touching mid-conversation instructions — the first-user-turn cut, `planSystemPlacement`, `MessageItem.clearAt` / the vendor `clear_at`, `capabilities.midConversationSystem`, or `compatibility.foldMidConversationSystem` — query ADR-0051 (position is part of the prompt; a `system` / `developer` item after the first user turn is turn-scoped and keeps its index, an instruction that cannot be placed is **folded, never refused**, because Claude Code sticky-rejects the whole beta family on a 400, and only `ir/system-placement.ts` computes the boundary — `prompt-optimizer.ts` and `compression/index.ts` must never front-load an item the client sent mid-conversation). Before touching any plugin's environment preflight — the optional package-level `environment()` hook, `PluginEnvironmentReport`, `PluginEnvironmentState`, `refreshPluginEnvironment`, `PLUGIN_ENVIRONMENT_PROBE_TIMEOUT_MS` / `PLUGIN_ENVIRONMENT_TTL_MS`, `GET /api/admin/plugins/environment`, or the plugins-page environment badge — query ADR-0042. The PACKAGE decides (which binary, which path table, which minimum version, either-of-two region binaries); the engine contributes only execution, ONE timeout, ONE stale-while-revalidate cache and the rendering inputs, because it holds no vendor knowledge and a vendor path change must be a package release, not an engine release. `unknown` is the DEFAULT and is never a failure; a timed-out/thrown/malformed probe answers `unknown` (`probe_failed`), never `missing`; `outdated` is its own status and is never folded into `missing` (upgrade vs install). Environment is a SEPARATE, SOFT axis from ADR-0036's `incompatible`: that one is a fact about CODE decided from the manifest before import and disables the row, while this one is a fact about the MACHINE and the row stays loaded and usable; the badge states a COUNT of open advisories, never a verdict in the engine's words. A soft warning needs an ESCAPE HATCH that a hard one does not: `POST /api/admin/plugins/environment/ack` records `(pluginId, packageVersion, codes)` in `<pluginsRoot>/environment-ack.json`, the acknowledged code stops counting toward the badge but is still DELIVERED (flagged `acknowledged`), the record is scoped to the package VERSION so an upgrade re-triggers it, and it changes NO lifecycle state — silencing a badge with the disable switch would stop the package running. Probes never run inside `loadInstalledPlugins()` and are never folded into the polled plugin listing; a probe may only read local facts (a file, a `--version` banner) — a daemon start or a network dial is a package bug. Do NOT add a static `requires`-style manifest list: it cannot express "either of two region binaries", cannot tell "present but unauthenticated" from "usable", and turns every vendor change into an engine release. Before touching the local-model runtime — engine installs (the `engine:target` state key), HF downloads (token chain, `size`+`sha256` verification), GGUF metadata (`readGgufMeta`, the `runnable`/`moe`/`engines` verdicts), the placement planner (`planPlacement`, `autoCtx`, `nglForPlan`), or the run supervisor (`runs.json`, spawned-vs-adopted ownership, `stopSpawnedLocalRunsSync`) — query ADR-0043 (local model runtime), ADR-0044 (local models as a provider) AND ADR-0045 (the engine runtime contract; ADR-0049 — the Strata engine ships as a `local-engine` PLUGIN (`plugins/strata-engine/`), opt-in from the Plugins page, never distributed; core keeps no `strata/` module), Before touching the local monitor (`/local-monitor`, nav label **Run Monitor**, the run counters block, in-flight gauge, TTFT/decode rates) — query ADR-0046: every observation is counted ON the request path in the `local` provider decorator (streaming and buffered paths are ONE plane), never scraped from an engine's `/metrics`; counters live BESIDE `runs.json` (process-local, pruned with the run) and a `local_run_inactive` 503 is never counted; a run THIS process never observed answers `stats: null` (never a zero-filled struct — the payload dates the window with `countersSince`), because "0 requests" over a record that served plenty under a previous boot states the opposite of the truth, while a LIVE row's zeros are honest (the process is counting it and nothing has called yet). The decode/TTFT window opens on the FIRST GENERATED delta of ANY kind (reasoning, reasoning summary, refusal, tool arguments, answer text) and closes at stream end; a streamed path with no generated delta folds NO TTFT (an empty answer's duration is not a first-token wait), and a rate is folded ONLY when at least two generated deltas bound an interval — one coalesced chunk divided by its relay latency reports a physically impossible figure. Reasoning tokens ARE counted in `outputTokens`, so opening the window on answer text alone reported a thinking model's rate several times too high. Host RAM/CPU/VRAM is the ONE non-request observation: `local/machine-stats.ts` samples it on its own reader-driven beat (stops after a minute with no reader; VRAM on a slower beat with backoff) behind the `machine` payload field — never on the request path, never from an engine, and a reading that could not be taken is `null`, never `0`. Engines are REGISTERED, not branched on: an engine ships an `EngineRuntime` (`serves` / `placement` / `resolveCtx` / spawn plan / `build` / `profile` / `setup` / `assets`) and `registerEngine()` is the only extension point — never add `engine === '<id>'` to gguf.ts, runner.ts, the routes, the model store or the console. The operator's engine order (`engineOrder` in `local-settings.json`, written by the `/local-settings` engine card's up arrow; ADR-0045 amendment 2026-12-13) re-ranks the console catalog and the default `/plan` / `POST /runs` picks ON TOP of the registry ranking through `sortEnginesByOperatorOrder` — it never filters, never changes a verdict, and absence means the catalog order exactly. llama.cpp declares gateway placement (any GGUF, `-ngl` carries the plan); Strata declares engine placement (its dedicated MoE packs) so `planPlacement`/`nglForPlan` never apply to it. The spawn plan drives whatever exposes the endpoint the gateway polls — for Strata that is the vendor front-end (`serve/server.py --engine strata --config <generated>`), NOT `strata.exe`, which is a stdin worker with no tokenizer that exits 2 on any unknown flag such as `--port` (ADR-0045 §7). server.py binds its port only after the engine answers `READY`, so the runner's connect probe reads a multi-minute cold load as `starting` and flips `ready` exactly when the server can answer — `--lazy` / `lazy_load` / `idle_unload_s` invert that contract and are NEVER written into a generated config (ADR-0045 §12). Concurrency is the per-model `parallel` profile key (2-8, the config's `"parallel"`, which server.py translates to `--batch` itself — never write `--batch` into `args`); the engine self-clamps to what VRAM fits, the vendor's recommendation rule lives in the vendor's setup, and empty (one at a time) is the right default for single-card machines. Nobody types a directory: the front-end and data live under `<ocrHome>/engines/strata/runtime` and `<ocrHome>/engines/strata/data` (ADR-0045 §13) — a checkout beside the model file is not an install; `resolveStrataLayout()` matches the pack by the model's folder name under that data dir, and `writeStrataConfig()` emits the run config under `<home>/engines/strata/configs/` (ADR-0045 §8) — an EMPTY profile is the normal case, `needsSetup` is never set by this engine, and `exe` always comes from the engine install record. The engine serves its DEDICATED packs only (ADR-0045 amendment 2026-12-13): the `gguf-inplace` / `gguf-pack` routes are RETIRED, and a file no catalog family PINS BY FILE NAME is refused once, in `resolveStrataLayout`, with `code: 'dedicated-pack-required'` naming the PolyStrata engine / llama.cpp — before the workspace check, so the refusal never blames an install. Do not reintroduce an architecture fallback (`family-arches.ts` is gone) or a packer (`iq_pack.py` is gone): the market rows are dedicated packs only, and `EngineRuntime.build()` derives only what a dedicated layout reads — a shape family's tokenizer and the ready pack's MTP draft layer (`local/build-jobs.ts` — no port, no adoption, one active build per model+engine). `looksLikePack` still requires the completion marker (`native_experts.txt`, published last), so a half-built ready pack never matches, and a finished build rescans the model meta (`rescanModelMeta`) so the engine flips to runnable with no restart. A layout that cannot be resolved is refused by naming the missing artefact (two equally matching packs are refused, never guessed — the wrong pack runs the wrong weights); a generic GGUF — dense or MoE — is the policy refusal above, never an artefact list. The ctx ladder stays ON: the picked ctx IS the generated `--max-context`. When a verdict gate widens, bump `META_SCAN_VERSION` in model-store.ts or cached rows keep the old answer. Profiles live in `InstalledModel.profiles[engineId]`; installation facts (Strata's workspace/dataRoot/python overrides) live ONCE per engine in `local-settings.json` `engineSetup[engineId]`, consulted before discovery (ADR-0045 §10). auxiliary sidecars are `LocalRun.aux[]` with their own ports. Every installed model is registered as `local/<name>` behind ONE core-owned `local` provider (never in `providers.json`, keyless, no quota, `pricing: 0` declared) whose endpoint resolves per call from the live run — a stopped run answers `local_run_inactive` (503, `breakerExempt`) and stays registered with `unavailable` health. The `name` is AUTOMATIC (ADR-0044 §7, 2026-12): `deriveModelName` assigns it on the write that creates a record (stem minus the split suffix, sanitized into `MODEL_NAME_RE`, case-insensitively deduped with `-2`…) for downloads and in-place imports alike, `migrateModelNames` backfills older records once at boot before the pool is built, and an empty rename RESETS to the derived name — a record is never nameless, because the display name, the registration id tail and the served alias are ONE token (`servedName` facts → llama.cpp `--alias` / Strata `model_name`). The `installed.json` key never moves, reverse resolution matches the name before the literal slice, and a rename reports config references to the old id without rewriting them. The boot backfill is LOUD: the retired `local/<repo>/<filename>` spelling stops registering, so a stale client config fails visibly instead of silently routing. Before touching client version facts or the client update check — `ClientVersionInfo.state` (`ok` / `missing` / `unknown`), `ClientAdapter.versionCmd` / `updateSource`, `runCommand`'s `code` / `notFound`, `cli/clients/update-check.ts`, or `POST /api/admin/clients/update-check` — query ADR-0047: a declared version command ALWAYS yields a tri-state fact, and only `missing` (there is no such command) may be rendered "not installed" — a deadline, a non-zero exit, an unparseable banner or a broken shim stay `unknown`; `ClientAdapterHost.probeVersion` keeps its `string | null` shape so packages are untouched. The hook declares its RELEASE CHANNEL (`updateSource`: npm package / github repo / vendor HTTPS endpoint — a bare first-line version or a dotted JSON `pick`, plus a separate human `page`) and the engine only knows how to read a release source it is GIVEN — never a client→channel table, an invalid declaration (non-HTTPS, credentials, prototype pick) is refused before any request, a text endpoint's first line must start with a digit, and the console link is built from the DECLARED source, never from a payload. A hook with no verifiable channel declares none (silence beats a guessed channel, and a probe that always fails would render an installed client as "not installed"). The check is ONE queue with at most two calls in flight, hooked clients first, ON-DEMAND — roster reads answer from cache and `POST /api/admin/clients/update-check` (the console button) is the only trigger — off the request path and display-only, so it never installs, upgrades or gates anything.

Before touching observation-scope vocabulary — the `session` / `turn` / `request` / `exchange` / `event` ladder, the `requestId` vs `exchangeId` split, the write-time turn boundary, the console Turns column, or capture event naming — query `docs/design/glossary.md` and ADR-0024 first. Bare `turn` means one user prompt; an `exchange` is ONE HTTP request/response pair, never a container; `direction` is only `client | upstream` and names the side, not a vector. `turn` is a WRITE-TIME attribute: `turnIndex` per session (allocated once at the admission gate by the structural rule in `capture/turn-boundary.ts`, with `isPromptStart` / `turnDecision` provenance, no `turnId`, `null` first-class; a client that declares its compaction (a fixed preamble at the first user message, `capture/compaction-handover.ts`) records `compaction_handover` and mints NO turn, while `isPromptStart` keeps the structural answer because it feeds bandit attribution — ADR-0024 amendment), stamped on every capture event and trace record of the request — readers copy it and NEVER re-derive a boundary from prompt text or message counts. Only a `chat`-purpose request is a turn: a helper call (title namer, security monitor, ghost-text suggestion, recap, compaction summarizer) carries a non-`chat` purpose from `session-purpose.ts` and never allocates, and the boundary BASELINE is one message-count cursor per conversation stream (`turnFamilyKey(instructions)`) inside the session counter, because one session id can carry several interleaved streams — one shared cursor made each stream's count read as a shrink (ADR-0024 amendment). It is observational only — never a rate-limit, billing or quota key (ADR-0023 budgets are per `request`). The read plane is `CaptureRequestSummary.exchanges[]` bucketed by `(direction, purpose, attempt)`; the capture archive root is `capture/` (`CAPTURE_SCHEMA = 2` — the version rides on the data, never on the root name), and `traces.db` is `DB_VERSION = 3`. Schema evolution is a registered chain, one class per hop, one file per class under `capture/migrate/steps/`: the engine resolves a hop by `(from, to)`, builds a fresh instance per file (so `begin()` planning state is never shared) and calls `begin()` per hop over that hop's input shape and rewrites cold files atomically in place at boot and on the hourly sweep — never a new root, never a read-time branch. `V1ToV2Migrate` (`steps/v1-to-v2.ts`) is a real step, not a tombstone: schema 1 is the unmarked baseline, the step replays the SAME structural turn rule over the bodies the archive already recorded, and for archives that predate the gateway ids it rebuilds the request boundary off the recorded span sequence (`traceId` is connection scope, `spanId` is the exchange anchor) instead of guessing — stamping `migratedFrom: 1` so reconstructed identity is never mistaken for a gate stamp. A sequence it cannot close is repaired in place instead of set aside — orphan request with `NO_TURN`, second request over an unfinished one, stray response attached, mid-request file kept — because the pass must never cost the operator data it already has. There is no seal, no `capture-archive/`, no side channel: nothing leaves the live root. The retired spellings `roundNumber` / `totalRounds` / `CaptureRoundIndexEntry` / `gatewayResponse` / `CaptureTurnSummary` / `/turn?id=` do not exist in code — do not reintroduce any of them.

## Gateway quality gates — prompt integrity and cache integrity

Two invariants outrank every other tradeoff in a protocol conversion. A breach is
silent (no client error, no test failure) and expensive; treat either as a bug even
when the request still succeeds.

**Prompt integrity** — the model must see exactly the prompt the client sent:

- Every `system` / `developer` message is preserved. Multiple blocks are JOINED
  (`\n\n`), never overwritten; content-part arrays are flattened to their text,
  never `JSON.stringify`-ed into the prompt (see the system-text join in
  `ir/adapters/anthropic-messages.ts` and `ir/adapters/google-gemini.ts`, and `contentText` in
  `protocols/chat-compat.ts`).
- Tool definitions survive with `strict`, `parameters`, `description`; `tool_choice`,
  `parallel_tool_calls`, `response_format` / `text.format`, history (`tool_calls`,
  tool results, `refusal`, reasoning) all convert. Losing tool definitions collapses
  every agent loop.
- Params with no faithful target representation are rejected with
  `400 unsupported_parameter`, never silently dropped (see
  `IrUnsupportedError` and each surface's `executionError`).
- Regression surface: `backend/tests/surfaces/responses.test.ts`, `providers/provider-tools.test.ts`,
  `surfaces/surface-responses.test.ts`, `providers/anthropic-wire.test.ts`, `ir/chat-compat.test.ts`.

**Cache integrity** — cache hits are money, and a lost marker/usage field is invisible:

- Usage accounting maps cached tokens from EVERY carrier to
  `usage.prompt_tokens_details.cached_tokens`: chat (`prompt_tokens_details`),
  Anthropic (`cache_read_input_tokens`), Responses (`input_tokens_details`),
  Gemini (`cachedContentTokenCount`). Add the mapping when adding a carrier.
- Client cache controls survive the canonical hop: Anthropic `cache_control`
  (system message, content parts, tool definitions), Responses `prompt_cache_key`,
  `prompt_cache_retention`, `prompt_cache_options`, `prompt_cache_breakpoint`.
  They live on the canonical types (`CacheControl`, `ChatMessage.cache_control`,
  `ChatMessageContentPart.cache_control` / `prompt_cache_breakpoint`,
  `Tool.function.cache_control`) and are translated, never dropped, by a carrier
  that declares the axis — an Anthropic `cache_control` renders as a Responses
  `prompt_cache_breakpoint` at the SAME position (the content part for a part
  marker, the `function_call` / `function_call_output` / `message` item for an
  item marker — never the previous item's last text part, which caches a shorter
  prefix than the client asked for), a `ttl` or an unknown marker kind is refused
  (`cache_ttl` / `cache_part_breakpoint`), and the design record is ADR-0052. A
  carrier that cannot express the axis has to REFUSE, not ignore: see
  `capabilities.ts` `cache`. The ONE exception is a carrier that caches the whole
  stable prefix on its own: there the marker is DROPPED — removed from the wire,
  counted on `trace.request.droppedCacheMarkers`, never refused, byte-identical
  output — and the wire declares that per kind in `cacheDroppable`, never by
  making `cache` non-empty (ADR-0053; `ir/cache-markers.ts` is the only place the
  tier is resolved). A `key` or a `ttl`/`retention` is never dropped: an address
  and a lifetime are not boundary hints, so their drop is not free.
- Carrier-specific cache fields MUST be stripped before reaching a generic
  OpenAI-compatible upstream (`irToChatRequest(..., { carrierExtensions: false })`,
  which sets `stripCarrierExtensions` on `assertCanonicalRequestSupported`) —
  strict servers 400 on unknown fields. The built-in chat provider and the
  plugin chat bridge both pass that flag.
- Prefix stability is part of the gate: system blocks are emitted in a
  deterministic order with a stable joined separator, and a merged system
  message keeps a client-declared breakpoint.
- **Position** is part of the prefix: an instruction the client sent after the
  first user turn stays at its own index on every wire with a mid-conversation slot
  (`openai-chat`, `anthropic-messages`, `openai-responses`), and is folded with
  a documented opt-out (`compatibility.foldMidConversationSystem`) only where the wire
  has ONE prompt slot (`google-gemini` `systemInstruction`). Hoisting a
  turn-scoped rule to the head is silent, irreversible for the rest of the session, and
  was the ADR-0051 defect; `ir/system-placement.ts:planSystemPlacement` is the ONLY
  place the boundary is computed, and a `clear_at` instruction that has already expired
  is withheld on every wire, folded ones included.
- The prefix is MEASURED, never edited. `router/request-traits.ts:prefixBytesOf` reports the
  instruction and tool-definition bytes a request carried onto
  `trace.request.systemPromptBytes` / `toolsSchemaBytes`, and the console turns the session
  aggregate into an advisory past 25 % (bytes ÷ 3.6, always labelled `≈` — the gateway has
  no tokenizer). Pruning unused tool definitions, re-compacting a schema or trimming a
  compaction hand-over note would buy a fraction of a bill already 92 % cached and would
  break both clauses above; those levers belong to the CLIENT (unused MCP servers, skills
  and monitors; context window; compaction rhythm), and they are documented in
  `docs/design/prefix-overhead.md`. The aggregate is a SUM plus a COUNT of the traces that
  reported one, so `0 / 0` means unmeasured, never zero overhead.
- Streaming and buffered paths are ONE accounting plane: the SSE encoder exposes
  the same usage fields as the JSON encoder (Anthropic
  `cache_read_input_tokens` on `message_start`, chat's trailing `usage` frame,
  Responses `input_tokens_details` on the terminal event), and relayed upstream
  chunks forward `usage` intact. A field present on only one path is a bug —
  Claude Code always streams.

**Admission integrity** — what the gateway accepts, and what a refusal says, is ONE
policy on both transports. Like the two gates above, a breach is silent: the client
simply gets a confusing error.

- Body limits are declared once, in `config/defaults.ts` (`GATEWAY_MAX_BODY_BYTES`
  inference, `ADMIN_MAX_BODY_BYTES` control plane, `IMPORT_BODY_LIMIT_BYTES` /
  `PLUGIN_PACKAGE_MAX_BYTES` operator uploads), and only `surfaces/body-admission.ts`
  turns them into behavior. A route never re-declares a byte cap or hand-writes a
  413/415/400 message. The two inference/admin tiers are additionally operator-tunable
  as `client.bodyLimits` (`maxBytes` / `adminMaxBytes`), resolved and clamped into
  `[BODY_LIMIT_MIN_BYTES, BODY_LIMIT_MAX_BYTES]` and installed once at boot
  (`configureBodyLimits` → `bodyLimitFor(plane)`) because Fastify reads a route's
  `bodyLimit` at registration — the knob is RESTART-ONLY (ADR-0007), never hot.
- An inbound `Expect: 100-continue` is answered from the HEADERS before any body is read
  (both transports), which RFC 9110 §10.1.1 requires of a server holding the expectation: send
  an immediate final status when the method, target URI and fields already determine it —
  a declared `Content-Length` over the cap, an undecodable `Content-Encoding`, a media
  type the plane will not parse — otherwise `100` and let the body flow. A promise that
  the server will accept the request is never issued ahead of a refusal. The refusal
  answers through `settleContinuationExpectation`, NOT the framework's `expect-continue`
  route (its default handler writes `100` and then demands the body, so the route would
  500 with `Cannot have a body with expect-continue`) — answering a continuation in the
  pre-dispatch handler is a protocol violation Node answers with `ECONNRESET`, and an
  `expect-continue` route that does not consume its body leaves the exchange hanging.
  Listeners are installed on the native transport AND both MITM inner transports (h1 inner + outer
  proxy); an h2 transport needs none, because RFC 9113 §8.2.2 forbids `Expect`. INSTALLING a
  `checkContinue` listener SUPPRESSES the server's own `request` delivery (verified on Bun
  1.3.14 and Node 24), so every listener re-dispatches when the guard says continue — a
  listener that only refuses is a hang.
- Every listener the gateway owns SETS its own inbound liveness bounds
  (`applyInboundLiveness` in `utils/server-liveness.ts`, values
  `SERVER_REQUEST_TIMEOUT_MS` = 5 min, `SERVER_HEADERS_TIMEOUT_MS` = 60 s,
  `SERVER_KEEP_ALIVE_TIMEOUT_MS` = 5 s in `config/defaults.ts`): Node ships those
  numbers, **Bun ships none**, so a stalled or half-open client socket was reaped on one
  runtime and held forever on the other — the same class of bug as the original 413, an
  invisible default under a hand-written path. Values match Node's so Node behaviour is
  unchanged and Bun stops being undefined. The h2 inner listener carries none of these on
  purpose (a multiplexed session may legitimately sit open between streams); its body is
  still bounded by the transport timer below and its lifetime by the CONNECT keepalive.
- A server-level clock cannot express per-body PROGRESS (`requestTimeout` measures the
  whole request, so one byte a minute never trips it), so a body that STOPS arriving is
  refused by the transport's own re-triggered timer — `REQUEST_BODY_IDLE_TIMEOUT_MS` in
  `readRequestBody` — with 408 `request_body_timeout`, never a second 413: the two verdicts
  ask the client for opposite fixes (shrink the payload versus resend the same one). No
  `Retry-After` rides with it (§10.2.3 scopes that field to 503/429, and nothing about the
  request is wrong), and the answer is written before the socket is closed.
- A refusal is delivered, not merely written. Answering a client that is STILL
  uploading and closing the socket with unread inbound bytes makes the OS send RST, so
  the client's pending write fails and it never reads the status — undici reports
  `ECONNRESET` and the whole envelope (code, limit, message) is lost. Both Fastify planes
  therefore `await settleRefusedBody(...)` before their reply (bounded: the plane's cap ×2,
  a 2 s ceiling, and an IDLE window of 250 ms re-reset per chunk, so a length-only refusal
  and `Expect: 100-continue` stay instant while a continuous upload is read to its end), and
  the raw transport drains after its answer before closing (`drainRefusedBody`, same cap ×2).
  The drain NEVER destroys the request: destroying it before the answer is written makes
  Bun answer a bare `200 OK` with an empty body — a refusal that tells the client it
  SUCCEEDED (measured: `+3006 ms`, `HTTP/1.1 200 OK`, on all three planes). Both orders are
  therefore fixed: read-then-answer on the Fastify transports, answer-then-read on the raw transport,
  and neither may `destroy()` to cut a drain short. `writeRefusalAnswer` is the one writer
  (it also declares `content-length`; without it Bun 1.4.x frames the answer as chunked and
  a raw-socket client reads hex chunk-size lines instead of JSON). Never "optimise" this
  back into an immediate close: it was an intermittent CI failure and a real
  client-visible defect, not a slow path to trim.
- The surface registry (`surfaces/table.ts`) is never imported from a module inside the
  config graph (`config/index.ts` → quota/plugin host → `ingress-proxy/server.ts`): the
  registry imports the surface modules, which import config, so the edge closes a load-time
  cycle and a surface module as entry dies on `Cannot access 'responsesSurface' before
  initialization`. `IngressProxyDeps.detectSurface` is injected at boot for exactly this
  reason; an un-injected proxy logs that its early refusal degraded to the body gate.
- A 415 carries the negotiation field its cause owns: `Accept-Encoding` for a coding
  refusal, `Accept` for a media-type refusal, and NEVER both (§15.5.16 pairs each cause
  with its field; §12.5.3 makes the coding field a MUST NOT when the cause is unrelated to
  codings). A 413 carries NEITHER — §15.5.14 names no negotiation field for it, and
  advertising codings on a size refusal invites a retry that fails for the same reason.
  No `Retry-After` either: §15.5.14 asks for it only "if the condition is temporary", and a
  standing byte cap is not one. `connection: close` is stated because the refusal arrives
  before any body. The gateway decodes `gzip`/`deflate`/`br`/`identity`; `zstd` is a
  declared gap (no Node codec), and `deflate` stays accepted although §12.5.3 dropped it.
- The same cap bounds the DECOMPRESSED body on both transports. An inbound
  `Content-Encoding` the gateway cannot decode (`zstd`, a chain like `gzip, br`) is a 415
  naming the token — never a body fed raw to a JSON parser, which reads as the client's
  syntax error.
- Absent or non-JSON `Content-Type` is refused the same way on both transports, naming what was
  actually sent; a media-type refusal that guesses the type is a bug.
- Every admission failure is answered in the plane's OWN envelope — surface
  `error.{message,type,code}`, admin `{success:false,message}` — never the framework default
  whose `error` is a reason-phrase string (that is what rendered as the unrenderable
  `413 "Payload Too Large"`). On the Anthropic surface the `type` is `request_too_large`
  (the only size-related member of its type list — §15.5.14 says the response should
  identify the limiting factor, and a 413 has no other Anthropic type); an unframeable
  `Content-Length` — duplicated values (Bun's parser hands the app an ARRAY where Node
  errors at the socket), a non-numeric value, or bytes that do not match the declaration
  — is `invalid_content_length` (400), because the framing lied, not the payload. The
  gateway NEVER relays ambiguous framing: `filterHeaders` drops a non-singleton
  `Content-Length` so the outbound client re-frames, and strips `Expect` (hop-by-hop,
  §7.6.1) after the body was already consumed here. Every refusal logs one structured
  `body_rejected` warn — with the transport it fired on — a rejection the operator cannot see
  is a support ticket.
- Regression surface: `backend/tests/server/body-admission.test.ts`,
  `backend/tests/server/body-limit.test.ts` (native + MITM transports, negotiation headers,
  `Expect: 100-continue`, the configured cap), `backend/tests/config/config-body-limits.test.ts`
  (resolution, clamping, disk round-trip, v4→v5).

## Common commands

- `bun run typecheck` — **run this after any code change** (backend + frontend; exit 0 = clean).
- `bun run build` — full build (`tsc -p backend && vite build frontend`); `bun run build:frontend` for frontend only.
- `bun run test` — backend suite via the isolated runner (each file runs as its own process with `OCR_HOME` pointed at a sandbox). Never run `bun test backend/tests` directly — the single-process built-in runner produces ~26 phantom failures from shared-config contamination.

## Protocol ids vs SDK packages — two axes, never mixed

OCR stores and serves PROTOCOL ids; it does not know client SDK package names. One vocabulary:

- **Protocol id = wire id** — what provider/model defs, the console dropdown, the plugin
  manifest's `protocol` key, `wireFor()` and the executor keys all use: `openai-chat`,
  `openai-responses`, `anthropic-messages`, `google-gemini`, `systemone`, plus plugin-owned
  ids (`qoder`, `workbuddy`, …). Never `@ai-sdk/*`, never a path. There is NO second "short
  wire" spelling (ADR-0033, amended 2026-11-19 / 2026-11-20); `providers/wire.ts` resolves a def's npm/type
  to one of these ids, it does not translate between two vocabularies.
- **Legacy input aliases** (`openai-compatible`, `openai`, `responses`, `anthropic`, `google`) and inbound surface names
  (`chat`, `responses`, `anthropic`) are READ-ONLY input aliases — normalized by
  `providers/protocol.ts` (`canonicalProtocol`) at every read boundary so old defs/traces still
  route. No write path emits them. The console renders full canonical ids everywhere (badges,
  tooltips, and forms) with no short badge alias table.

Client SDK spellings (`@opencode/ai/providers/<segment>`) are owned by the client integration's
bidirectional map (`opencode/provider-package.ts`, import and export directions). Retired OCR
spellings (`@ai-sdk/*`, `/qoder`) are translated by `providers/protocol.ts` on read — no write path
emits them again. Never add an SDK alias to `wireFor`; normalize at the owning boundary.

## Plugin ids — the suffix names the HALF, never the vendor

A plugin id is a path component (`<pluginsRoot>/<id>.zip`, `unpacked/<id>/`, `plugins/<id>/`) and the
packager REFUSES a manifest whose id differs from its directory name, so the two always move together.
Two plugins of the same vendor are two different halves of the same product, and the id says which:

- `-gateway` — the INBOUND half: claims the vendor's SNI hosts on the ingress proxy (ADR-0017).
- `-models` — the OUTBOUND half: a model-service executor giving OCR the vendor's models
  (transport, credential chain, catalog, quota).

A bare vendor name is therefore never a correct id: `qoder` says nothing about which half it is and
reads as the canonical plugin with the other one derived from it, while the two are peers. Suffixes
name direction, not capability — `-provider` / `-direct` / `-native` / `-wire` were all rejected
because they name a credential mode, a core-internal namespace, or one method of the SDK. The WIRE id
inside `wires: []` is not the plugin id and is never renamed with it (`wires: ["qoder"]` on plugin
`qoder-models`): wire ids are core protocol vocabulary, and a plugin is only how one gets executed.
Artifacts that hold operator state keep their vendor-name spelling across a plugin rename
(`<ocrHome>/plugins/workbuddy-auth.json`) — renaming one would silently orphan a live login.

## Language — code comments are always English

Source comments (`//`, `/* */`, JSDoc), identifiers, log messages: English only. Chinese is correct **only** in product content:

- `frontend/src/i18n/locales/zh-CN.ts` (translation table), `docs/adr/zh-CN/**` / `*.zh-CN.md` mirrors. The English doc tree (`docs/adr/*.md`, `docs/design/*.md`, `docs/reviews/*.md`, `README.md`, `DEVELOPMENT.md`) is English-only, including comments inside fenced code blocks — quoted product strings (e.g. `YAML_FIELD_COMMENTS` values) get an English gloss in docs; the CJK originals live only in their sanctioned source files.
- `backend/src/config/comments-zh.ts` `YAML_FIELD_COMMENTS_ZH` / `YAML_FILE_HEADER_ZH` (the zh-CN config comment dictionaries; ADR-0016: never written into the user's `config.yaml` — the console renders them dynamically; the en counterpart is `comments-en.ts`, English-only).
- `backend/src/compression/caveman-prompts.ts` (the Chinese prompts are the feature).
- `desktop/src-tauri/src/i18n.rs` (the native tray menu label table — the Rust shell builds it before any console document exists, so it cannot use the React tables; it follows the OS locale with the same eight languages, English fallback).
- `desktop/src-tauri/nsis/installer.nsi` (`LangString OCR_*` only — the wizard's five first-run strings, one set per language declared in `tauri.conf.json` `bundle.windows.nsis.languages`; the installer runs before any console document exists and takes its language from NSIS / the OS locale, so it cannot use the React tables either).
- Copy-paste console snippets (e.g. cURL samples in `pages/ApiKeysPage.tsx`) and test fixture strings.

## Model-service plugins — one catalog-def contract

A `-models` plugin translates its vendor's vocabulary into `VendorCapabilities`
and a single `toOcrDef` (`backend/src/plugins/catalog-def.ts`, ADR-0035) builds
the models.dev-shaped def. No plugin hand-builds a def. The rules the mapper
enforces, each of which is a silent production bug when broken:

- An effort TABLE (`{type:'effort',values}`) is the only level declaration. A
  bare `{type:'toggle'}` resolves to an EMPTY ladder and `downgradeReasoning`
  then collapses every requested level to `none` — the qoder-models bug that
  produced `400 / code 1210` on models whose vendor forbids thinking-off.
  A model that always thinks is `disableable: false`, which withholds `none`
  from its ladder.
- Omit `tool_call` / `temperature` / `structured_output` / `limit.input` /
  `cost` unless the vendor declared them. `undefined` means "not stated".
- `attachment` and `modalities.input` are one fact; the modality vocabulary is
  models.dev's full one (`text|image|audio|video|pdf` in, `text|image|audio`
  out). `attachment` is the VISION boolean specifically.
- Unmappable vendor fields are kept verbatim under `vendor`, never read by
  routing.

The rules are pinned once in `backend/tests/plugins/catalog-def-contract.test.ts`.

**User-facing UI text is never hardcoded** — it must go through `t('i18n.key')`. A hardcoded Chinese string in a `.tsx` is a bug; fix it.

Verify (expected hits: `config/index.ts` `*` globs and `ApiKeysPage.tsx` snippet only):

```bash
rg -n '//.*[\x{4e00}-\x{9fff}]|\*.*[\x{4e00}-\x{9fff}]' backend/src frontend/src -g '!zh-CN.ts'
rg -n '[\x{4e00}-\x{9fff}]' docs/adr/*.md docs/design/*.md docs/reviews/*.md README.md DEVELOPMENT.md AGENTS.md
```

## Naming — `For` suffix, and three planes that must not be confused

**A function that needs a discriminant to know WHAT to answer takes `For`; a
getter that names the value itself does not.** The host SDK already follows this
and new methods must too:

- `egressProxyFor(target, match, egress)` — which proxy comes back depends on the
  arguments. (`egressProxy` alone would collide with the `egressProxy: string`
  report field.)
- `ingressProxy()`, `ocrHome()`, `pluginDir()`, `config()`, `caCertPath()` — no
  arguments, no `For`. Object inputs that merely parameterize a lookup keep the
  bare name when the name already says everything (`gatewayBaseUrl(apiKey?)`).

**Three proxy names live on three planes and are NOT an inbound/outbound pair:**

| Name | Plane |
|---|---|
| `ClientAdapterHost.ingressProxy()` / `ingressProxy.*` config section | the INBOUND listener this gateway opens |
| `ModelServicePluginHost.egressProxyFor(...)` | the OUTBOUND egress of ONE dial a package makes |
| `ClientGatewayPlugin.egressFor({ host })` | the egress for a host a gateway CLAIMS |

The real `ingress` / `egress` pair is the ingress proxy's **rule-row fields**
(ADR-0018) and describes one transit connection.

**No body-part or weapon metaphors — use the domain noun.** Metaphors drift: one
retired three-letter egress-path token spread over six unrelated axes (transport,
exchange, build step, spawned process, egress route, transfer key), and `arm`
covered a bandit choice, a breaker tuple and an HTTP timer at once. The vocabulary
is fixed:

| Retired | Use |
|---|---|
| bandit `arm` / `arms(bucket)` / learned arm | `choice` / `choices(bucket)` / learned choice |
| an armed gate, tuple, window or sentinel | `active` (state) or `due` (the tuple awaiting its trial) |
| arming a timer, watchdog or latch | `set` / `start` / `schedule`; a latch is `register`ed |
| the retired egress-path token in prose, identifiers and compounds | `route` / `egress` (`egressFor`, "Outbound route") |
| the same token in quota pool names | `pool` / `PoolTotals` |
| the CJK mirrors of both metaphors (U+81C2 / U+817F) | `选项` / `线路` |

`arm` survives ONLY as CPU-architecture fact (`process.arch`, `arm64`, `armv7`,
`aarch64`, release asset names) and as the frozen upstream proto field `arm` under
`plugins/cursor-gateway/protos/`; never as prose or a local identifier.
`bun run verify:vocabulary` enforces the banned egress-path token and its CJK
mirror on every file, ignored dev-tree plugins and local caches included.

**Nothing carries the old spellings.** The rename is total on every contract
surface, not a partial sweep:

| Retired | Now |
|---|---|
| `forwardProxy` config section (disk + runtime) | `ingressProxy` (v10 migration moves it) |
| `ClientAdapterHost.forwardProxy()` / `forwardProxyStatus()` | `ingressProxy()` / `ingressProxyStatus()` |
| `ModelServicePluginHost.outboundProxy()` | `egressProxyFor()` |
| `outboundProxyUrl()` (core) | `egressEndpointUrl()` |
| `isOutboundProxyEnabled()` | `isEgressProxyEnabled()` |
| `ForwardProxy*` types / `DEFAULT_FORWARD_PROXY_*` / `FORWARD_PROXY_*` | `IngressProxy*` / `DEFAULT_INGRESS_PROXY_*` / `INGRESS_PROXY_*` |
| `liveForwardProxy` / `setLiveForwardProxy` | `liveIngressProxy` / `setLiveIngressProxy` |
| `/api/admin/forward-proxy/*`, `/api/admin/system-proxy/*`, `/api/admin/ingress-proxy-log/*` | `/api/admin/proxy/ingress/*`, `/api/admin/proxy/global/*`, `/api/admin/proxy/ingress/log/*` |
| pages `/proxy-access`, `/proxy-log`, `/proxy-upstream`, `/proxy-patterns`, `/proxy-mihomo` | `/proxy/ingress`, `/proxy/ingress/log`, `/proxy/egress`, `/proxy/egress-patterns`, `/proxy/egress` (old paths redirect) |
| components `ProxyAccessPage`, `ProxyLogPage`, `ProxyPatternsPage`, `ProxyPage`, `MihomoPage`, `SystemProxyPage` | `pages/proxy/{GlobalProxyPage, IngressPage, IngressLogPage, EgressPatternsPage, EgressPage}` plus the embedded `pages/proxy/MihomoPanel.tsx` (mounted by `EgressPage` when mode is `mihomo`) |
| i18n namespace `forwardProxy.*` | `ingressProxy.*` |
| plugin reason codes `forwardProxyDisabled` / `forwardProxyCaMissing` | `ingressProxyDisabled` / `ingressProxyCaMissing` |

**Prose uses the same words.** There is no "industry term" exception: a comment
or UI string that describes THIS product's listener says **ingress proxy**, and
one that describes the outbound direction says **egress proxy**. Leaving
`Forward-proxy listen port` in `defaults.ts` while the config key is
`ingressProxy.port` is the same drift as leaving the key itself.

**A published IDENTIFIER is renamed by keeping a compatibility path, never by
freezing the old spelling forever.** Two cases, and the rule for each:

- `CA_CN` — a value used only when MINTING. Renaming it is safe because
  `ensureCa` returns an existing bundle verbatim (never re-signs) and every trust
  probe matches the certificate by FINGERPRINT, not by subject. So it reads
  `OmniCellRouter Proxy CA`; an install created under the old name keeps working
  with the CN it already has. Anything that must *name* the live certificate —
  the console's macOS removal command — reads `CaMeta.subject` at render time
  instead of hardcoding a constant.
- `JETBRAINS_CA_ALIAS` — a key a THIRD PARTY stores. A new install writes
  `ocr-ingress-proxy`; teardown deletes BOTH that and
  `JETBRAINS_CA_ALIAS_LEGACY` (`ocr-forward-proxy`), because `keytool -delete` is
  alias-exact and a store hooked by an older release still holds the old alias.
  Setup never writes the legacy name; only cleanup reads it.

A legacy identifier therefore carries a comment saying why it exists and who
still reads it, so the next reader deletes it only when support for those
installs is dropped.

`ForwardProxyConfig` is NOT kept as an alias — the frozen `v0-to-v1` step types
its old disk key with `IngressProxyConfig`, because what is frozen is the
transform, not a type spelling.

**When a rename touches i18n, run the verifier.** `tsc` does NOT catch a
namespace rename: `t()` takes a loose key, so 111 keys went dangling while
typecheck stayed green. `bun --no-env-file scripts/verify-frontend-i18n.ts`
reports `dangling` and `declared-but-unreferenced` — both must be
`[]`/expected-only after any locale or namespace change.

## Frontend conventions

- `frontend/src/lib/api.ts` mirrors backend response types 1:1 **by the backend contract name** (`CredentialMeta`, `CredentialHealth`, …). Never weld a consuming page/panel prefix onto the wire type; module prefixes are reserved for genuinely different entities (`CredentialStore*` = the key repository).
- **Dropdowns: always `Combobox`, never native `<select>`** (native popups can't be themed). Use `frontend/src/components/Combobox.tsx`: `value: string`, `onChange: (v: string) => void`, `options: { value, label, meta?, swatch? }[]`, optional `placeholder` / `clearable`; filter input only appears when `options.length > 8`.
- **A model picker never shows a bare id when the def has a name.** Every model dropdown builds its rows with `modelOption(id, name)` from `frontend/src/lib/model-options.ts` — the ONE display rule: name on the primary line (id on `sublabel` + `tip` for filter/hover), and ONE line (id only) when the def has no name or its "name" merely repeats the id (case-insensitively — catalog pulls title-case ids). Display-only pickers keep named and nameless rows the same height: the id is verified via the hover tip, not a second inline line. Never branch on `name === id` at a call site, and never hand-build `label: m.id` for a model list. Picking a value that is WRITTEN into a client/plugin config (slot pins, agent rows, combo members, allowed-model lists) passes `{ configBound: true }`: there the id is the contract with the target file and must be readable AT PICK TIME — mouse hover is not enough (keyboard navigation and touch get no tip) — so the row renders TWO lines (name over id; NO `tip`, since a hover tooltip that restates the row is noise and Combobox never falls back to a displayed `sublabel`) and the closed trigger keeps showing the id (its tooltip shows the name).
- **Tables that scroll: always `ScrollTable`, and never a sticky `<th>`.** The header is a normal
  row OUTSIDE the scrolling body, so the scrollbar belongs to the body and rows never slide under a
  floating head; column widths are measured from the body's first row, so the head stays aligned
  under either `auto` or `fixed` body layout (`fill` for flex parents, `maxHeight` for dialogs,
  `minWidth` for a sideways floor). Page-level tables keep a plain header row too. Reference
  consumers: `pages/HarnessPage.tsx` (MCP parameters) and `pages/ModelsPage.tsx`.

## Console and module naming — one axis name, end to end

**Module directories carry the same axis word as the console and the config.**
The backend has exactly two proxy modules, and their names now say which
direction each faces (they used to be `forward-proxy/` and `proxy/`, i.e. two
"proxy" directories meaning opposite things):

| Directory | Plane | Imported as |
|---|---|---|
| `backend/src/ingress-proxy/` | the listener this gateway OPENS (rules, CA, access log, OS-proxy snapshot) | `../ingress-proxy/*.js` |
| `backend/src/egress-proxy/` | the proxy core (mihomo) behind the outbound endpoint (binary, subscriptions, nodes, PAC) | `../egress-proxy/*.js` |

That is the same word pair as `config.yaml` (`ingressProxy` / `proxy`), the
console (`/proxy/ingress` / `/proxy/egress`) and the admin API
(`/api/admin/proxy/ingress` / `/api/admin/proxy/mihomo`).

**A console surface has FOUR names (URL, page file, exported component, admin
API prefix) and they are derived from each other**, never chosen separately:

**`/<seg>` → `pages/<PascalSegment>Page.tsx` → `<PascalSegment>Page` →
`/api/admin/<seg>`. A page whose URL has a parent segment lives in a DIRECTORY
named after that parent, and then the component drops the parent from its own
name** — the directory carries it:

```
/proxy/ingress           pages/proxy/IngressPage.tsx           IngressPage
/proxy/ingress/log       pages/proxy/IngressLogPage.tsx        IngressLogPage
/proxy/egress            pages/proxy/EgressPage.tsx            EgressPage
/proxy/egress-patterns   pages/proxy/EgressPatternsPage.tsx    EgressPatternsPage
/proxy/global            pages/proxy/GlobalProxyPage.tsx      GlobalProxyPage
```

`/proxy/clash` is retired: it redirects to `/proxy/egress/mihomo/dashboard`, where
the top mode selector picks the panel — `MihomoPanel` renders below it while the
draft mode is `mihomo`, and its sections live at `/proxy/egress/mihomo/<section>`
(the old `/proxy/egress/clash/<section>` spelling canonicalises there; ADR-0022
rename amendment).

- Families are NESTED under one parent, not flattened into sibling top-level
  segments — both for pages (`/proxy/*`) and for admin APIs
  (`/api/admin/proxy/{ingress,ingress/log,ingress/ca,global,mihomo}`). The
  `mihomo` family already lived under `/api/admin/proxy`, so a flat
  `/ingress-proxy` prefix would have been a SECOND spelling for one feature set.
- Only a family gets a directory. A flat page (`/sessions`) stays
  `pages/SessionsPage.tsx` — creating `pages/sessions/` for a single file buys
  nothing.
- The direction words are fixed: `ingress` = the listener this gateway opens;
  `egress` = where outbound calls leave. Prose follows them too — see the frozen
  external identifiers listed above, which are the only exceptions.
- A renamed URL keeps a `<Navigate replace />` row in `App.tsx`, one hop per
  historical rename, so a bookmark from any era resolves in a single redirect.
  Never delete those rows when a page is renamed again.

Reference implementation: `frontend/src/App.tsx` (the `/proxy` block) and
`frontend/src/components/Layout.tsx` (same order, same paths).

## Single-source constants — no drift twins

A runtime default or cross-cutting magic number is declared **exactly once** and imported
everywhere else. Re-declaring the same literal locally (config fallback + runtime fallback,
backend + frontend mirror, provider × provider) is a drift twin: identical today, silently
divergent after the next edit.

- Backend defaults live in `backend/src/config/defaults.ts` (provider timeout, ingress-proxy
  port, headroom port/timeout, maxBodyBytes, the gateway/admin body tiers, routing-judge timeout,
  route-entries cap, ingress-proxy hang guard). Config defaults, runtime fallbacks and CLI
  fallbacks all import from there.
- Frontend mirrors of backend defaults live in `frontend/src/lib/defaults.ts`; when a backend
  default changes, update the mirror in the **same** commit (header of that file says so).
- The three observation ledgers (failure / ratelimit / quota events) share the ring skeleton
  in `backend/src/utils/event-ring.ts` (capacity, coalesce window, message bound, id scheme,
  upsert-then-trim order) — never re-declare `MAX_EVENTS`-style constants per module.
- Shared wire/payload helpers (e.g. `DATA_URL_RE`) live in `backend/src/providers/wire.ts`.
- The release version is declared once, in the root `package.json`; `scripts/version-sync.ts`
  (wired as the `npm version` lifecycle hook) mirrors it into the workspace subpackages,
  `tauri.conf.json`, `Cargo.toml`, the self-crate entry in `Cargo.lock` and the two workspace
  entries in `bun.lock`. Never hand-edit those copies; CI drift-guards with
  `bun scripts/version-sync.ts --check`.
- Exception: defaults baked into prose (`YAML_FIELD_COMMENTS`, i18n strings) are sanctioned
  copy — changing a constant means sweeping those strings in the same pass (cleanup contract
  below).

Spot-check for regressions:

```bash
rg -n '\|\| *300000|\|\| *4555|\|\| *8787|\?\? *16777216|setTimeout\(60000' backend/src -g '*.ts'
```

## Cleanup contract — code, comments and ADRs move together

Deleting or renaming a symbol is **not finished** until every reference to the removed
behavior is gone: source comments, docstrings, test titles/describe blocks, README and ADR
prose. A comment that describes deleted code is residue — it teaches the next reader a
contract that no longer exists. Sweep it in the same pass:

```bash
rg -n "(//|\*).*\b<DeletedSymbol>\b" backend/src frontend/src backend/tests   # must be empty
```

Retired vocabulary is guarded too: `bun run verify:vocabulary` fails on the
retired three-letter token and its Chinese mirror anywhere in the tree. The
guard assembles both spellings from character fragments, so the repository
contains zero occurrences of them — not even in this line. `bun run
verify:frozen-keys` protects the wire literals a rename must never touch.

Behavior changes update the governing ADR under `docs/adr/` in the **same** commit — code
and doc together, never a later "docs follow-up".

`bun run typecheck` does **not** detect dead code: `backend/tsconfig.json` omits
`noUnusedLocals` / `noUnusedParameters`. Audit before claiming any cleanup is complete:

```bash
npx tsc -p backend --noEmit --noUnusedLocals --noUnusedParameters   # 0 hits as of 2026-12
npx tsc -p frontend --noEmit --noUnusedLocals                       # 0 hits
```

Treat a green typecheck as necessary, not sufficient. Any new hit is a review finding.

## Local run supervisor — a pid is not an identity

A recorded pid is not proof of identity. Adoption and stop both verify the pid still
belongs to one of our engines (`pidLooksLikeOurEngine`: `llama-server` / `strata` /
`serve/server.py` on its command line); the ONLY exemption is a child Node still reports
as RUNNING (`exitCode == null`, not killed), because a live child holds its pid.

A `children` entry alone proves nothing — the stale-handle case (engine died while the
gateway was down, or its exit went unobserved, and the OS recycled the pid) is exactly
when `taskkill /T` would take a stranger's process tree down. On refusal the row closes
WITHOUT killing and its pid is cleared, so no later action can reach a stranger; the boot
sweep / log says why. The readopt window applies the same check before re-adopting a
`gateway-restarted` row: a healthy dial is not identity (a stranger can answer that port).
