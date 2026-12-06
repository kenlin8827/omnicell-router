# Bugbot Rules — OmniCellRouter (OCR)

Project-level review rules. Bugbot loads this file from the repository root for
every PR. Keep rules short, specific, and tied to a file path or symbol so the
finding is actionable. When a rule here conflicts with a general best practice,
this file wins.

## 1. Single-source constants (no drift twins)

- If a diff declares a timeout, port, byte-limit, or interval literal (e.g.
  `|| 300000`, `?? 4555`, `setTimeout(60000)`, `16777216`) outside
  `backend/src/config/defaults.ts`, flag it: runtime defaults are
  single-sourced there, and the frontend mirror lives in
  `frontend/src/lib/defaults.ts`.
- If a diff changes a default in `backend/src/config/defaults.ts` without
  updating `frontend/src/lib/defaults.ts` in the same PR, flag it: the mirror
  must move in the same commit.
- If a diff declares ring-buffer constants (capacity, coalesce window, id
  scheme) for the failure / ratelimit / quota ledgers outside
  `backend/src/utils/event-ring.ts`, flag it: the ring skeleton is shared.

## 2. Retired vocabulary — never reintroduced

- If a diff reintroduces `modelProfiles`, `ModelProfileConfig`,
  `ModelProfileBinding`, `slot:` link tags, or a `/model-profiles` page,
  flag it: the model-profile mechanism was removed in ADR-0031; client agent
  assignment is the clients-page rows (`agentModels`) + smart-assign only.
- If a diff declares TYPE NAMES `ModelRef` or `ModelIdentity`, flag it: they
  never shipped (the lowercase `modelRef` wording is fine).
- If a diff uses `roundNumber`, `totalRounds`, `CaptureRoundIndexEntry`,
  `gatewayResponse`, `CaptureTurnSummary`, or a `/turn?id=` route, flag it:
  these capture spellings are retired (ADR-0024).
- If a diff adds `viaOutboundProxy`, `bypassHosts`, or `mitmHosts` to
  forward-proxy config, flag it: ADR-0018 retired them; a rules row carries
  exactly `ingress` (`intercept` / `passthrough` / `reject`) and `egress`
  (`direct` / `proxy`).
- If a diff adds `engine === '<id>'` branching to `gguf.ts`, `runner.ts`,
  the routes, the model store, or the console, flag it: engines extend via
  `registerEngine()` only (ADR-0039).
- If a diff writes `--lazy`, `lazy_load`, `idle_unload_s`, or `--batch` into
  a generated Strata config or args, flag it: lazy loading inverts the
  readiness contract, and `parallel` → `--batch` translation is server.py's
  job (ADR-0039 §12).
- If a diff uses `@ai-sdk/*` or `/qoder` SDK spellings outside
  `providers/protocol.ts` read-normalization, flag it: protocol ids are the
  only write-path vocabulary (ADR-0033).

## 3. Gateway quality gates

- If a diff modifies `backend/src/ir/`, `backend/src/protocols/`, or
  `backend/src/surfaces/` without touching the matching regression tests
  under `backend/tests/`, flag it: prompt-integrity and cache-integrity
  changes must move their regression surface in the same PR.
- If a diff joins system/developer messages with anything other than `\n\n`,
  or serializes content-part arrays into the prompt (e.g. `JSON.stringify`),
  flag it: prompt integrity requires join-and-flatten, never overwrite or
  stringify.
- If a diff adds a cache-usage carrier (cached-token field on any wire
  format) without mapping it to
  `usage.prompt_tokens_details.cached_tokens`, flag it: a lost usage field is
  invisible and costs money.
- If a diff passes carrier-specific cache fields to a generic
  OpenAI-compatible upstream without `carrierExtensions: false`, flag it:
  strict servers 400 on unknown fields.
- If a route re-declares a body byte cap or hand-writes a 413/415/400
  message, flag it: admission policy lives only in
  `surfaces/body-admission.ts` with constants from `config/defaults.ts`.

## 4. Language rules

- If a `.tsx` diff adds a hardcoded CJK UI string, flag it: user-facing text
  must go through `t('i18n.key')`.
- If a diff adds CJK comments or prose to source files or to
  `docs/adr/*.md`, `docs/design/*.md`, `docs/reviews/*.md`, `README.md`, or
  `DEVELOPMENT.md`, flag it: code comments and the English doc tree are
  English-only.

## 5. Frontend conventions

- If a `.tsx` diff adds a native `<select>` element, flag it: dropdowns use
  `frontend/src/components/Combobox.tsx`.
- If a `.tsx` diff adds a sticky `<th>` inside a scrolling table, flag it:
  scrolling tables use `ScrollTable` with the header row outside the
  scrolling body.
- If a diff welds a page/panel prefix onto a backend wire type in
  `frontend/src/lib/api.ts`, flag it: wire types keep the backend contract
  name 1:1.

## 6. Cleanup contract

- If a diff deletes or renames a symbol but leaves comments, docstrings,
  test titles, or describe blocks referencing the old name, flag it:
  comments and code move together.
- If a diff changes behavior without updating the governing ADR under
  `docs/adr/` in the same PR, flag it: code and doc ship in one commit.

## 7. Runtime and test discipline

- If a diff adds a direct `bun test backend/tests` invocation to package
  scripts or CI config, or doc prose that tells contributors to run it,
  flag it: the backend suite runs only via the isolated per-file runner
  (`bun run test`); the single-process built-in runner produces phantom
  failures from shared-config contamination.
- If a diff applies CircuitBreaker vocabulary (`CLOSED` / `HALF_OPEN` /
  `OPEN`) to model-level aggregation, or evicts a model on any state other
  than `unavailable`, flag it: health vocabulary is layer-disciplined —
  model-level aggregation reads `available` / `recovering` / `unavailable`
  only (ADR-0002, ADR-0004).
- If a diff feeds the local monitor (`/local-monitor`) from an engine's
  `/metrics` scrape instead of the request-path decorator, counts a
  `local_run_inactive` 503, or reports a machine stat that could not be
  sampled as `0` instead of `null`, flag it: every observation is counted
  ON the request path, and a missing reading is `null`, never `0`
  (ADR-0040).
- If a diff registers an installed local model in `providers.json`, or adds
  a key / quota / nonzero pricing to the `local` provider, flag it: local
  models live behind ONE core-owned keyless `local` provider with
  `pricing: 0` (ADR-0038).

## Do NOT flag (known false positives)

- CJK text inside `frontend/src/i18n/locales/zh-CN.ts`,
  `backend/src/config/comments-zh.ts`,
  `backend/src/compression/caveman-prompts.ts`,
  `desktop/src-tauri/src/i18n.rs`, `desktop/src-tauri/nsis/installer.nsi`,
  cURL snippets in `pages/ApiKeysPage.tsx`, and test fixtures — these are
  sanctioned.
- Literal constants declared inside `backend/src/config/defaults.ts` or
  `frontend/src/lib/defaults.ts` themselves — that is their home.
- Literals in prose strings (`YAML_FIELD_COMMENTS`, i18n tables) — sanctioned
  copy.
- The retired identifiers above when they appear inside `docs/adr/` history
  or migration notes describing what was removed — removal records must name
  the removed thing.
- Legacy protocol aliases (`openai-compatible`, `responses`, …) inside
  `providers/protocol.ts` — read-only normalization is their owning boundary.
- The string `bun test backend/tests` inside `AGENTS.md` or docs when the
  prose warns against running it — prohibition records must name the
  prohibited command.
