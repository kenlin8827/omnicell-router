# AGENTS.md

Guidance for AI coding agents. Repo conventions only — architecture decisions live in `docs/adr/` and are **never mirrored here**.

## Project

OmniCellRouter (OCR) — a local LLM gateway / cascaded router. Bun workspaces: `backend/` (Fastify + pino) and `frontend/` (React + Vite).

Before touching any domain below, query its linked guide (and the ADRs it names) first:

- environments/bootstrap, credentials, provider definitions, model addressing, tier/effort escalation or the `@ocr-*` directive surface → [`environment-and-addressing.md`](docs/design/agent-guides/environment-and-addressing.md)
- quota tracking (provider × keyHashPrefix model, quota probe DSL, `quota_events`) → [`quota.md`](docs/design/agent-guides/quota.md)
- ingress-proxy policy, raw TCP/UDP forwarding, listener lifetime, routing health vocabulary → [`proxy.md`](docs/design/agent-guides/proxy.md)
- protocol conversion (canonical IR, surface↔wire adapters, streaming lifecycle, tool-call markup recovery) → [`protocol-conversion-gates.md`](docs/design/protocol-conversion-gates.md)
- mid-conversation instructions (`planSystemPlacement`, `clear_at`, `foldMidConversationSystem`) → [`mid-conversation.md`](docs/design/agent-guides/mid-conversation.md)
- plugin environment preflight → [`plugin-environment.md`](docs/design/agent-guides/plugin-environment.md)
- local-model runtime, local monitor, Strata engine, installed models → [`local-models.md`](docs/design/agent-guides/local-models.md)
- client version facts or the client update check → [`client-updates.md`](docs/design/agent-guides/client-updates.md)
- observation-scope vocabulary (`session` / `turn` / `request` / `exchange` / `event`) and capture schema/migrations → [`observation-scope.md`](docs/design/agent-guides/observation-scope.md)
- admission integrity (body limits, `Expect: 100-continue`, refusal delivery, envelope fields, decompressed cap) → [`admission.md`](docs/design/agent-guides/admission.md)
- naming and vocabulary (`For` suffix, proxy planes, retired spellings, protocol/plugin ids, console surface names) → [`naming.md`](docs/design/agent-guides/naming.md)
- frontend conventions (Combobox, model picker, i18n chunks, ScrollTable, product copy) → [`frontend.md`](docs/design/agent-guides/frontend.md)
- model-service plugins (`VendorCapabilities`, `toOcrDef`, effort table, modalities) → [`model-plugins.md`](docs/design/agent-guides/model-plugins.md)

## Gateway quality gates — prompt integrity and cache integrity

Two invariants outrank every other tradeoff in a protocol conversion; a breach is
silent (no client error, no test failure) and expensive, so treat either as a bug
even when the request succeeds. The full acceptance gates, prompt/cache-integrity
details and per-gate regression surface live in
[`docs/design/protocol-conversion-gates.md`](docs/design/protocol-conversion-gates.md)
— read it before touching protocol conversion.

- **Prompt integrity** — the model sees exactly the prompt the client sent: every
  `system` / `developer` block is preserved and JOINED (`\n\n`), never overwritten or
  `JSON.stringify`-ed; tool definitions (`strict`, `parameters`, `description`),
  `tool_choice`, `parallel_tool_calls`, `response_format` and history (`tool_calls`,
  tool results, `refusal`, reasoning) all convert; a param with no faithful target is
  refused with `400 unsupported_parameter`, never silently dropped.
- **Cache integrity** — cached-token usage maps from EVERY carrier to
  `usage.prompt_tokens_details.cached_tokens`; client cache controls (`cache_control`,
  key/retention/options/breakpoint) survive the canonical hop and translate at the
  SAME position; a kind the wire cannot express is dropped only where declared in
  `cacheDroppable` and provably free (`ir/cache-markers.ts`), never for a
  `ttl`/`retention` lifetime or unmodelled `options`; carrier-specific cache fields
  are stripped before a generic OpenAI-compatible upstream. Prefix stability and
  instruction POSITION are part of the gate (`ir/system-placement.ts:planSystemPlacement`
  is the only place the boundary is computed; an expired `clear_at` item is withheld
  on every wire).
- **The prefix is MEASURED, never edited** — `prefixBytesOf` reports
  `systemPromptBytes` / `toolsSchemaBytes`; pruning tools or schemas belongs to the
  CLIENT (`docs/design/prefix-overhead.md`). Streaming and buffered paths are ONE
  accounting plane: every usage field present on one path must be present on the
  other, and relayed chunks forward `usage` intact.

## Complete coverage — a review or fix covers the whole contract

A failure names one contract. Review and repair cover that whole contract:

- every inbound carrier that can produce the lost fact, starting from the
  client wire of the incident
- every outbound wire that must replay it, on the buffered encoder and the
  streaming encoder
- every hop that can drop it: opaque-state strip, native-chain restore,
  tool-id pairing, compression
- tests that begin on the incident's inbound wire, not only on canonical IR
- comments, the governing ADR, the ADR index, and the regression list in
  [`docs/design/protocol-conversion-gates.md`](docs/design/protocol-conversion-gates.md)
- the built artifact the running process executes (`backend/dist`)

Self-proof binds the claim to that matrix. A green typecheck is necessary
evidence and does not close the review. Restoring one upstream by dropping a
fact another upstream requires leaves the repair unfinished.

**Admission integrity** — what the gateway accepts, and what a refusal says, is ONE
policy on both transports. Body limits are declared once in `config/defaults.ts` and
only `surfaces/body-admission.ts` turns them into behavior; `Expect: 100-continue` is
answered from the headers before any body is read; a refusal is delivered (read/drain
before close, never `destroy()`) in the plane's own envelope, with a 415 naming its
negotiation field and a 413 naming none; the DECOMPRESSED body is bounded too. The
complete contract and its regression surface live in
[`admission.md`](docs/design/agent-guides/admission.md) — read it before touching
admission, body limits or refusal paths.

## Common commands

- `bun run typecheck` — **run this after any code change** (backend + frontend; exit 0 = clean).
- `bun run build` — full build (`tsc -p backend && vite build frontend`); `bun run build:frontend` for frontend only.
- `bun run test` — backend suite via the isolated runner (each file runs as its own process with `OCR_HOME` pointed at a sandbox). Never run `bun test backend/tests` directly — the single-process built-in runner produces ~26 phantom failures from shared-config contamination.

## Naming and vocabulary

Before naming or renaming modules, console surfaces, API routes, plugin ids or
protocol ids, read [`naming.md`](docs/design/agent-guides/naming.md). Short form:

- A function that needs a discriminant to know WHAT to answer takes `For`
  (`egressProxyFor(...)`); a getter names its own value. Three proxy planes:
  `ClientAdapterHost.ingressProxy()`, `ModelServicePluginHost.egressProxyFor(...)`,
  `ClientGatewayPlugin.egressFor({ host })` — not an inbound/outbound pair.
- Domain nouns only, no body-part/weapon metaphors; the retired spellings and their
  replacements are tabulated in `naming.md`. `bun run verify:vocabulary` fails on the
  banned token. No `arm*` prefix and no `legacy` / `LEGACY` spelling in new names.
- Old on-disk state is never carried forward by the store layer (no dual-file read);
  a published identifier is renamed by a compatibility path, never by freezing the
  old spelling.
- Protocol id = wire id (`openai-chat`, `openai-responses`, `anthropic-messages`,
  `google-gemini`, `systemone`, plugin-owned ids). Legacy input aliases normalize on
  read only; never add an SDK alias to `wireFor`.
- Plugin id suffix names the HALF: `-gateway` (inbound) or `-models` (outbound) —
  a bare vendor name is never an id.
- A console surface's URL, page file, exported component and admin API prefix derive
  from one segment; families nest under one parent; a renamed URL keeps a
  `<Navigate replace />` row.
- `tsc` does not catch an i18n namespace rename — run
  `bun --no-env-file scripts/verify-frontend-i18n.ts` after touching locales.

## Language — code comments are always English

Source comments (`//`, `/* */`, JSDoc), identifiers, log messages: English only. Chinese is correct **only** in product content:

- `frontend/src/i18n/locales/zh-CN.ts` (translation table), `docs/adr/zh-CN/**` / `*.zh-CN.md` mirrors. The English doc tree (`docs/adr/*.md`, `docs/design/*.md`, `docs/design/agent-guides/*.md`, `docs/reviews/*.md`, `README.md`, `DEVELOPMENT.md`) is English-only, including comments inside fenced code blocks — quoted product strings (e.g. `YAML_FIELD_COMMENTS` values) get an English gloss in docs; the CJK originals live only in their sanctioned source files.
- `backend/src/config/comments-zh.ts` `YAML_FIELD_COMMENTS_ZH` / `YAML_FILE_HEADER_ZH` (the zh-CN config comment dictionaries; ADR-0016: never written into the user's `config.yaml` — the console renders them dynamically; the en counterpart is `comments-en.ts`, English-only).
- `backend/src/compression/caveman-prompts.ts` (the Chinese prompts are the feature).
- `desktop/src-tauri/src/i18n.rs` (the native tray menu label table — the Rust shell builds it before any console document exists, so it cannot use the React tables; it follows the OS locale with the same eight languages, English fallback).
- `desktop/src-tauri/nsis/installer.nsi` (`LangString OCR_*` only — the wizard's five first-run strings, one set per language declared in `tauri.conf.json` `bundle.windows.nsis.languages`; the installer runs before any console document exists and takes its language from NSIS / the OS locale, so it cannot use the React tables either).
- Copy-paste console snippets (e.g. cURL samples in `pages/ApiKeysPage.tsx`) and test fixture strings.

Verify (expected hits: `config/index.ts` `*` globs and `ApiKeysPage.tsx` snippet only):

```bash
rg -n '//.*[\x{4e00}-\x{9fff}]|\*.*[\x{4e00}-\x{9fff}]' backend/src frontend/src -g '!zh-CN.ts'
rg -n '[\x{4e00}-\x{9fff}]' docs/adr/*.md docs/design/*.md docs/design/agent-guides/*.md docs/reviews/*.md README.md DEVELOPMENT.md AGENTS.md
```

## Model-service plugins — one catalog-def contract

A `-models` plugin translates its vendor's vocabulary into `VendorCapabilities`;
a single `toOcrDef` (`backend/src/plugins/catalog-def.ts`, ADR-0035) builds the
models.dev-shaped def — no plugin hand-builds a def. The contract rules (effort
tables only, omit undeclared capabilities, one modality fact, verbatim `vendor`)
live in [`model-plugins.md`](docs/design/agent-guides/model-plugins.md) and are
pinned by `backend/tests/plugins/catalog-def-contract.test.ts`.

## Frontend conventions

Details in [`frontend.md`](docs/design/agent-guides/frontend.md): `api.ts` types mirror
backend contracts by name; dropdowns are always `Combobox` (never native `<select>`);
every model picker uses `modelOption(id, name)` (`configBound: true` when the value is
written into a client/plugin config); locale tables are lazy chunks and `i18n/types.ts`
is generated from `en-US.ts`; scrolling tables use `ScrollTable` with no sticky `<th>`.
All user-facing UI text goes through `t('i18n.key')`; product copy never cites ADRs
or `docs/adr`.

## Changelog — user-facing product copy

`plugin.json` `changelog` entries (and any release notes shown in the console or
plugin market) are read by non-technical users, not maintainers. Write every
entry as plain product language describing only what the user can see or do:
the visible change, why it matters, and how to use it.

Never include ADR numbers, file paths, code symbols, wire fields or headers,
endpoint paths, HTTP/error codes, tokens or credentials, test counts, internal
layer names (catalog, channel, egress, hook, wire), or commit-style
implementation narration. Prefer the console's own labels and plain outcomes:
"model list", not "catalog"; "login expired", not "token refresh"; "server
rejected the request", not "HTTP 401"; "network proxy setting", not "egress
mode". Keep `zh-CN` and `en-US` notes in sync with the same user-visible facts.
Rewrite the whole entry when touching a release's notes; never append
implementation detail to an existing user-facing note.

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
