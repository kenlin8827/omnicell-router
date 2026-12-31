# ADR-0015: Harness Artifacts — Skills, MCP Servers, Plugins

- **Status**: Implemented (recorded from current code, 2026-10-24)
- **Date**: 2026-10-24
- **Amended**: 2026-11-02 — CLI-materialized MCP landings for claude and codex (§D8.13
  amendment): the runtime's own `mcp add` / `mcp remove` verbs are the write surface, the
  runtime-owned config file is read-only observation, and the copy is recorded `external`.
- **Amended**: 2026-10-25 — the installed row's source cell names the BROWSE surface (the install
  source: `pi.dev`), falling back to the writer when the record carries no other surface (§D8.6).
- **Amended**: 2026-10-30 — operator git-marketplace sources (`mp-<slug>`): any GitHub repository
  becomes a browse/install source with no code change (§D9).
- **Amended**: 2026-11-01 — the source store is split by axis: `plugin-market.json` (bucketed per
  harness, `shared` = unpinned), `skill-market.json` (one shared bucket) and `mcp-market.json`
  (one shared bucket); the flat `marketplaces.json` migrates once and is renamed
  `marketplaces.legacy.json` (§D9). The duplicate answer is store-wide and names the holding
  entry's harness/layer; adding a repository another harness already carries from this tab
  registers a harness-scoped second source (`mp-<repo>-<harness>`). A slug is one `mp-` sourceId,
  so per-harness isolation never widens identity.
- **Amended**: 2026-11-01 — plugin source registration pins the acting harness by default
  (git and npm alike): a source added on the claude tab never appears on the opencode tab unless
  the operator opts into sharing. The console offers the share choice ONLY after a check detected
  several supporting harnesses (`hosts.length > 1`); a repository that publishes no form for the
  acting harness is refused at add time (`unsupported_here`, 400). The `shared` bucket survives
  as the store for opted-in and pre-amendment entries; `GET .../sources` lists a shared entry on
  a tab only when its snapshot's `hosts` recorded that harness's form (§D10/§D11).
- **Amended**: 2026-11-01 — the MCP axis gains operator package sources (`npm` / `pypi`) in
  `harness/mcp-market.json`: one source = one package, launched by `npx`/`bunx` or `uvx`, with the
  version resolved at install time (§D9, "Package sources on the MCP axis"). The axis is SHARED:
  one `shared` bucket and no harness pin, because the resolved launch is host-neutral. A pinned
  package source hid itself from sibling MCP tabs and made a second add answer a false duplicate;
  legacy harness buckets are read as shared and flattened on the next mutation.
- **Amended**: 2026-12 — a market MCP row installs through the SAME Add/Edit MCP sheet the manual
  and edit paths use, prefilled from the resolver's pinned launch, name read-only, to the page's
  pinned landing only (no multi-client fan-out); the minimal command/args/env override and the
  multi-target host chips on the install dialog are removed. Gate 2 is unchanged; an untouched form
  installs the resolver's own pinned command (§D9) (§D11).
- **Amended**: 2026-12 — two trust-boundary guards on the MCP landing: an operator-edited market
  launch is re-pinned to the resolver's concrete spec (the sheet prefills from the version-less
  market key, so filling in a parameter must not drop `name@version` or the integrity recorded
  beside it), and a local (command) launch run through a package runner (`npx`/`bunx`/`uvx`/`uv`)
  that passes `--transport <non-stdio>` is refused — the runner launches an MCP server package, and
  every verified landing reads that child over stdio, so a network flag can only produce a timeout.
  A custom command is exempt: its `--transport` may mean something else, and a name-based guess must
  not refuse it. The CLI probe still reports the package's own `transport` flag — it is part of the
  real launch surface, and its `choices` are literals found in the parser, never a closed enum
  (DBHub maps every non-`http` value back to stdio). The scan records a ternary fallback's else
  branch as a choice too. The parameter table still takes the value as free text: the probe
  literals only feed a themed suggestion dropdown (and the full-size value editor), so a value
  the scan never saw is always typeable.
- **Amended**: 2026-12-02 — the project scope is scoped to the operator-selected WORKSPACE, not the
  project's main path: every console surface (project tab inventory, install sheets, MCP edit read,
  remove plan, the inspect hop to the MCP debug page) sends the selected workspace path as
  `projectRoot`, so a linked worktree's copies are visible, removable and editable there. The
  project tab carries the workspace in the URL (`?project=` + `?workspace=`, the main space stays
  implicit) so a reload restores the same checkout; dialog selections are temporary.
- **Amended**: 2026-11-02 — the remote (URL) half of the Add/Edit MCP sheet edits request headers as
  name/value rows instead of a one-name-per-line list: registry `remotes[].transport.headers` prefill
  the names, `setKeys` marks a stored value, a blank value keeps it (or writes the host's environment
  reference) and a typed value is stored literally and never read back. The transport segment is
  labelled "Remote URL", not "SSE": the verified hosts declare no transport field (§D8).
- **Amended**: 2026-11-03 — `openclaw` joins the host catalog on all three kinds: skills
  (`~/.openclaw/skills` global, bare workspace `skills/` project, both plus the shared tree,
  `readsUniversal`), a CLI-materialized MCP landing (§D8.13, the JSON5 variant: the central
  `~/.openclaw/openclaw.json` nests its servers at `mcp.servers` in a comment-carrying JSON5 file
  read through `json5`, written only by `openclaw mcp add` / `mcp unset`, global-only), and a
  plugin subprocess landing (`openclaw plugins install <spec> --force`; git rows run the
  `--marketplace` chain). The MCP landing format union gains `json5` and the container key becomes
  dot-path-aware (`mcpContainerAt` / `ensureMcpContainer`). The MCP grammar was verified against
  the SHIPPED 2026.10.10 binary (a real add/unset round-trip confirmed the nested container,
  `${KEY}` references and `--no-probe`; the CLI's `--header` takes `KEY=value`, not the
  `KEY: value` its prose examples show).
- **Amended**: 2026-11-11 — a thirteenth traffic client, `workbuddy`, joins `SupportedClient`.
  Its `config` hook owns WorkBuddy's user-level `models.json` custom-model rows. The path resolver
  mirrors the client's own: `WORKBUDDY_CONFIG_DIR` / `CODEBUDDY_CONFIG_DIR` override, then
  `WORKBUDDY_DATA_FOLDER_NAME`, then the first EXISTING file/folder among `.workbuddy`,
  `.workbuddy-ai`, `.codebuddy` (China / international / legacy editions), defaulting to
  `.workbuddy`. The hook marker is the row's `vendor` field (the file's strict schema rejects a
  foreign top-level `OCR_WATERMARK`); ownership is per-row, so setup merges with the user's own
  custom models and teardown strips only OCR rows. `availableModels` is added to only when the
  user's file already declares it — injecting that key otherwise REPLACES the built-in model list.
  The URL is the `/v1` root (WorkBuddy normalizes it to `/v1/chat/completions`), never a full
  chat-completions path and never `CODEBUDDY_BASE_URL` (which the client suffixes with `/v2`).
  `~/.workbuddy` is NOT under `<ocrHome>`: it is the vendor's user config dir, so the hook leaves
  the environment book-sets alone, exactly like the other config-rewrite clients.
- **Related**: ADR-0010 (definition ownership + materialization targets), ADR-0006 (credential store —
  never read by this domain), ADR-0013 (observation-ledger precedent), ADR-0007 (environment layout,
  trash-based delete)

## Context

- **Amended 2026-11-22:** the paragraph below predates the client-id migration: there is no `SupportedClient` type any more. Client ids are runtime-declared strings — core hooks are the closed `CoreClientId` set (`cli/clients/reserved.ts`), package hooks (`opencode-gateway`, `cursor-proxy`, `qoder-proxy`, `jetbrains-proxy`) are contributed by their packages and resolved through the plugin registry. The count below ("thirteen runtimes") describes the roster at the time of writing.

The gateway already owns a **client** relationship with thirteen runtimes (`SupportedClient`: `opencode`,
`opencode-gateway`, `claude`, `codex`, `pi`, `dsh`, `omp`, `grok`, `kimi`, `openclaw`, `workbuddy`, `cursor-proxy`,
`qoder-proxy`). That relationship is about **traffic**: an adapter makes the runtime's requests flow
through the gateway (config rewrite, service env, or a proxy launcher), and stops there.

What the runtimes can additionally be given — **skills** (instruction folders), **MCP servers** (tool
backends), **plugins** (runtime plugins/packages) — is otherwise installed by each vendor's own
CLI, into vendor-specific directories, with no record inside the gateway. Three consequences:

1. Operators cannot see what is installed where; the same skill is often copied into four directories
   that then drift silently.
2. The three kinds have **different write semantics** — file-tree drop, config merge, package install.
   Treating them as one "install" button is a data-loss class.
3. Source catalogs disagree about accessibility: some are anonymous JSON, some require OIDC or a key.

This record freezes the shipped model: the host catalog, the ownership layers, the write gates, the
removal ops, and the discovery channel. Everything described here exists in
`backend/src/harness/` and `backend/src/routes/harness.ts`; the **Deferred** section lists what
deliberately does not.

## Decision

### D1 — Vocabulary: `client` is traffic, `harness` is capability

| Term | Means | Lives in |
| :--- | :--- | :--- |
| client | a runtime hooked to the gateway (model + auth config) | `<runtime config>`, e.g. `opencode.json` |
| harness | that client considered as an **artifact host** (skills / MCP / plugins) | `<ocrHome>/harness/` |
| artifact | one installable unit of a given kind | manifest record + materialized copies |

`opencode-gateway` is a **hook mode of the same runtime**, not a second artifact host: the harness domain
exposes exactly one `opencode` target. The same shape holds for `cursor-proxy` (host `cursor`) and
`qoder-proxy` (no host yet). Harness state never enters the routing truth chain, never touches
credentials (ADR-0006), and never reads provider definitions (ADR-0010).

### D2 — Host landings live in one adapter per host

Two files share the table, with a hard split:

- `hosts.ts` answers **which hosts exist, in which order, called what** (`HOSTS`: id + label only).
- `adapters/<host>.ts` answers **what this runtime reads and how it is written** — one file per host,
  every landing path spelled exactly once. `adapters/base.ts` holds the shared rules
  (`BaseHostAdapter` + the `SkillsHost` / `McpHost` / `PluginHost` specs), so a wrong path is one
  small file's data bug and a wrong rule is one implementation bug.

Capabilities are **separate interfaces**, not nine methods on every host: fourteen hosts have a skills
location, eight have a verified MCP landing (four file-merge, four CLI-materialized), twelve have a verified plugin landing (any declared write
path — local config, subprocess, or marketplace chain; see the host table). A host that cannot do
MCP never implements `McpHost`, so absence is a type fact instead of a runtime `unsupported` throw.

Version differences are a **ladder inside one adapter**, never a second adapter: `opencode` v1 vs v2
differ in landing spellings only, and plugin identity is `plugin:<harness>:<canonicalKey>` (spelled `extension:…` in manifest v1/v2)
(§D7) — two adapter ids would split one installed plugin into two artifacts exactly when a machine
carries both spellings during a migration.

Global roots derive from `os.homedir()` and `XDG_CONFIG_HOME` (fallback `~/.config`); project roots
are repo-relative and resolved against the operator-selected workspace (the console sends its path
as `projectRoot`; the fallback is the gateway process's cwd) — see **Scope** below. A workspace is a
project's main space or a linked git worktree, so a worktree checkout carries its own project
landings. Only the cells below have a landing; a kind × host cell that is empty is refused at
resolve time rather than guessed.

| Host | Skills: global / project | MCP landing | Plugin landing |
| :--- | :--- | :--- | :--- |
| universal | `~/.agents/skills` / `.agents/skills` | — | — |
| opencode | `$XDG/opencode/skills` / `.agents/skills` | `opencode.json` · `mcp` | v1 `opencode.json` · `plugin[]` · `plugin/`; v2 `opencode.jsonc` · `plugins[]` · `plugins/` |
| claude | `~/.claude/skills` / `.claude/skills` | CLI (§D8.13): `claude mcp add-json <name> '<entry>' --scope user` → `~/.claude.json` · `mcpServers`; project `.mcp.json` (read-only observation) | `claude plugin install <id> --scope user\|project` (subprocess); record `~/.claude/plugins/installed_plugins.json` · `plugins` map (§D8.11) |
| codex | `~/.agents/skills` / `.codex/skills` — plus the shared project tree, `readsUniversal` | CLI (§D8.13): `codex mcp add <name> [--env K=V] -- <cmd>` / `--url` → `~/.codex/config.toml` · `mcp_servers` (TOML, read-only; global-only — the verb has no project grammar) | `codex plugin marketplace add {repo} --ref main` → `plugin marketplace upgrade` → `plugin add {plugin}@{marketplace}` (§D9) |
| pi | `~/.pi/agent/skills` / `.pi/skills` (still reads the shared tree, `readsUniversal`) | `~/.pi/agent/mcp.json` · `mcpServers` | `pi install npm:<spec>` (subprocess) |
| dsh | `$DSH_HOME/skills` / `.dsh/skills` — plus the shared tree, `readsUniversal` | — | `dsh plugin --profile <name> add <spec>` (subprocess; record `$DSH_HOME/profiles/<name>/package.json` · `dsh.profile.bundles`, filtered by `dependencies`; the console offers every initialized profile and writes the selected one. With no explicit profile the landing is the vendor's own `DSH_PROFILE` when this gateway itself runs inside that initialized profile, else `web` when initialized, else the only initialized custom profile, else `web` (initialized on first use); `desktop` is selectable only through the desktop-bundled launcher, and BOTH directions — install and removal — are refused while the desktop app is running, since both rewrite the same reserved profile's manifest) |
| omp | `~/.omp/skills` (relocated by `PI_CONFIG_DIR`) / `.omp/skills` | `~/.omp/agent/mcp.json` · `mcpServers`; project `.omp/mcp.json` | marketplace chain + loose `.omp/extensions` roots (both scopes) |
| cursor | `~/.cursor/skills` / `.agents/skills` | — | `/add-plugin {plugin}` — interactive (§D9) |
| kimi | `~/.kimi-code/skills` (relocated by `KIMI_CODE_HOME`) / `.kimi-code/skills` | FILE MERGE: `~/.kimi-code/mcp.json` (`KIMI_CODE_HOME`) · project `.kimi-code/mcp.json` · `mcpServers` (§D8.13, literalEnv) | root `kimi.plugin.json` (canonical; the `.kimi-plugin/` directory is the fallback); install via the local web API (`kimi web`, §D9 amendment 2026-11-01) |
| gemini-cli | `~/.gemini/skills` / `.gemini/skills` — plus the shared tree, `readsUniversal` | — | — |
| cline | `~/.cline/skills` / `.cline/skills` — plus the shared tree, `readsUniversal` | — | — |
| grok | `~/.grok/skills` / `.grok/skills` | CLI (§D8.13): `grok mcp add <name> [-e K=V] [-s user\|project] -- <cmd>` / `--transport http <url> [--header "K: V"] [-s …]` → `~/.grok/config.toml` / project `.grok/config.toml` · `mcp_servers` (TOML, read-only) | `grok plugin install <url> --trust` (subprocess; `--trust` is the vendor's required non-interactive grammar, not a confirmation bypass — gate 3 confirms first); record `~/.grok/plugins/` (§D9); marketplace sources persist in `~/.grok/settings.json` `extraKnownMarketplaces` (the `config.toml` TOML form is not read — no TOML reader in this repo) |
| zed | `~/.agents/skills` / `.agents/skills` | — | — |
| antigravity | — | — | `.antigravity-plugin/plugin.json` (`agy plugin install <url>`) |
| factory | — | — | `.factory-plugin/` (`marketplace.json` + `plugin.json`; `droid plugin marketplace add <url>`) |
| openclaw | `~/.openclaw/skills` (state dir, relocated by `OPENCLAW_STATE_DIR`) / bare `skills/` (workspace) — plus the shared tree, `readsUniversal` | CLI (§D8.13, JSON5 variant): `openclaw mcp add <name> --command C --arg A… --env K=V… [--cwd D]` / `--url U --transport streamable-http --header K=V` (always `--no-probe`) → `~/.openclaw/openclaw.json` (relocated by `OPENCLAW_CONFIG_PATH`) · `mcp.servers` (JSON5, read-only, global-only — no project landing) | `openclaw plugins install <spec> --force` (subprocess; npm specs pin the `npm:` prefix because a bare name resolves through ClawHub; `--force` is the vendor's required non-interactive confirmation for non-ClawHub sources — gate 3 confirms first); git rows run `openclaw plugins install {plugin} --marketplace {repo} --force`; loose `.openclaw/extensions` roots (state dir + workspace) are a read surface |

- **Pi skills land in pi's own directories (amendment, 2026-12).** pi's resource loader serves
  `<agentDir>/skills` (`~/.pi/agent/skills`) and `<cwd>/.pi/skills` as top-level user/project
  resource roots, so the skills landing moved off the shared-only cell to the vendor directories
  with `readsUniversal` still on. Earlier this cell rode `~/.agents/skills` alone.
- **A verified plugin landing is any DECLARED write path.** Local config/declared-store/loose-dir
  landings (opencode), package-manager subprocesses (pi, claude), and the runtime's own marketplace
  chains (§D9: claude, codex, factory, antigravity, opencode, cursor, grok; kimi answers via its local web API instead)
  all count — an INTERACTIVE chain is displayed at gate 3 and never spawned, which is still an
  answerable write path. The console's `hasExt` gate reads the adapter's `hasPluginLanding()`
  (base.ts): a host whose adapter declares none is hidden, never offered as a refusal-only checkbox.
- **DSH's plugin landing is per PROFILE (amendment, 2026-11-10).** A DSH profile is one runnable
  composition under `$DSH_HOME/profiles/<name>`: `package.json` carries the pnpm `dependencies` and
  the active Cordis layer stack (`dsh.profile.bundles`), and the vendor's own forwarder installs and
  removes one package there — `dsh plugin --profile <name> add <spec>` /
  `… remove <package>` (verified against the vendor docs and CLI, 2026-11-10). The inverse runs that
  exact verb: it rewrites `dependencies` and `dsh.profile.bundles` together (the app's
  `removeBundle` path), so the console never drops the bundle entry first — one command owns both
  records. The landing is a SUBPROCESS, so the runtime owns resolution and its store; discovery
  reads every initialized profile and keeps only entries that are also dependencies, because the
  bundle list also names in-box `@deepseek-ai/dsh-*` bundles that were never installed into the
  profile. A dependency that still declares `dsh.bundle` but was deselected in the app is still an
  installed plugin: discovery lists it with `enabled:false`, and removal uses the same vendor verb.
  There is no project scope and no global plugin list. The console offers the host's
  initialized profiles (plus `web` when none exists) and writes the SELECTED one; an omitted
  profile defaults to `web`, else
  the only writable profile. `desktop` is selectable, but only the desktop-bundled launcher may
  write it (the npm/global CLI refuses reserved-profile management) and the Electron app must be
  fully quit first; the copy record carries its profile. A tracked uninstall visits EVERY profile
  declaration
  the host names, because one installed plugin is one row even when it lives in two profiles.
  Operator npm sources carry no host restriction (§D9), so their rows reach this landing through
  the same npm resolver.
- **DSH's skills landing is the vendor's filesystem provider (amendment, 2026-11-10).** The shipped
  `@deepseek-ai/dsh-skill-filesystem` (a row in the base bundle) scans `<DSH_HOME>/skills` (user)
  and `<project>/.dsh/skills` (project), plus the cross-agent `~/.agents/skills` /
  `<project>/.agents/skills` trees (`readsUniversal`) — verified against the shipped package README
  (2026-11-10). Skills sit OUTSIDE the profile tree: every profile sharing that `DSH_HOME` reads the
  same roots, and `DSH_HOME` relocates the user root. Discovery is one level deep (`<name>/SKILL.md`
  or a flat `<name>.md`), which is exactly what the skill writer materializes; removal is the
  ordinary move-to-trash, and the provider skips its own `.system` child. No verified MCP surface.
- **Most hosts read, few hosts own.** Thirteen hosts read the project `.agents/skills`; one directory is
  one copy, so `skillOwner()` (first adapter in registry order resolving to that path) decides the
  recorded host and every other host is an alias. Install, inventory and the console all use that rule.
- **Ownership and readership are two answers, and the console asks both.** `skillOwner()` answers "who
  owns this copy" (install target, claims, removal); `skillReaders()` answers "who can LOAD it"
  (`CopyView.readers`, owner first). The skills page's harness rail lists EVERY axis host plus
  every client runtime from `CLIENT_RUNTIME_ORDER` in ONE order — metadata-only client runtimes
  without a skills adapter stay visible as read-only rows (zero count, never an install target) —
  a pure function of the host catalog, so no interaction can reshuffle it: `universal`
  pinned first, then the SAME catalog rank that orders the Clients page's roster
  (`utils/popularity.ts`, derived from `runtime/metadata.ts` `RUNTIME_ORDER`; host-catalog order
  breaking ties). A long catalog earns a filter;
  nothing is held behind a "load more" click — reachable install targets stay one glance away.
  Writes stay owner-only (`KIND_META.skill.installAxis = 'skills-owner'`): the rail is a lens,
  never a fan-out permission.
- **Install detection is program existence from one global runtime table, and splits + dims the
  rail — it does not gate membership.** `runtime/metadata.ts` (`RUNTIME_METADATA`) is the ONE
  table: every runtime declares its product label and up to three install forms — `cli`
  (executable names on PATH plus installer/package-manager dirs), `desktop` (standalone app
  executable/bundle) and `ide` (IDE executable/bundle) — each a `ProgramMarker`. Detection
  (`runtimeInstallState()`) is program existence only: a config dir (`~/.factory`) or a shared
  skills tree (`~/.agents/skills`) NEVER marks a runtime installed, so leftovers from an
  uninstalled product do not sort as installed. The same table serves the Clients roster's
  version probes (`resolveRuntimeCliCommand` resolves a bare command through the same markers, so
  a desktop-bundled CLI such as Cline's `cline-cli` is probed instead of reported `missing`) and
  CLI spawn paths (`dshCliPath()`, Antigravity's marketplace command). The console rail shows every
  axis host in two fixed sections — installed first, then not installed, divided by a rule — and
  leaves undetected rows at half opacity (the active row keeps full weight). The same split
  applies on all three harness rails (`HarnessRail`). `/api/admin/harness/hosts` reports both
  `detected` and the `installed: { cli, desktop, ide }` breakdown. Install dialogs still refuse
  undetected targets. `universal` is always detected (it is the shared skills tree, not a
  program), so a machine with no runtime installed still has a landing spot. The catalog itself
  stays static — presence is a per-machine measurement on the hosts endpoint, never a membership
  change in `HOSTS`. `CLIENT_RUNTIME_ORDER` is the 23-runtime client product list in exact order
  (Claude Code, Pi, Kilo Code, Codex, DeepSeek Harness, OMP, ZCode, Cursor, Zed Editor, Goose,
  Free Code, Grok Build, Crush, Factory AI Droid, Roo Code, Mimocode, Qwen Code, OpenCode, Cline,
  Gemini CLI, Openclaw, Kimi Code, MiniMax Code); `RUNTIME_ORDER` is that list followed by the
  kept extras (`antigravity`, `hermes`, `vscode`, `workbuddy`, `browserkitten`), then `universal`
  last. The Clients roster (`/api/admin/clients`) is built from `CLIENT_RUNTIME_ORDER` — labels
  and config metadata come from `RUNTIME_METADATA`, and runtimes without a hook adapter render as
  read-only metadata-only rows — while rail ranking (`utils/popularity.ts`) derives from
  `RUNTIME_ORDER`. Each row also declares `config` — its global config files/dirs for the current
  platform — as catalog metadata only: detection reads `install` exclusively, so config existence
  never marks a runtime installed. The runtimes added as catalog-only (Kilo Code, ZCode, Goose,
  Free Code, Crush, Roo Code, Mimocode, Qwen Code, MiniMax Code) add no harness adapter; the
  Skills rail still lists them as read-only metadata-only rows (`GET /api/admin/harness/hosts`
  marks them `clientRuntime` + `metadataOnly`, with no landing, roots, owner or kind scopes).
  MiniMax Code's CLI markers cover the official installer home (`~/.minimax-code/bin`); its
  default config is `~/.minimax/config.yaml`, and its desktop paths are per platform (Windows
  Program Files / per-user Programs, macOS Applications); Linux and WSL use the CLI installer.
  Metadata-only roster rows probe their declared `versionCmd`
  (`mcode --version` for MiniMax Code) and omit a missing probe instead of reporting an installed
  desktop app as uninstalled. ZCode's Windows NSIS installer can live on any drive, so
  `/api/admin/harness/hosts` consults its uninstall registry entry (`detectZCodeVersion()`) when
  the metadata roots miss and reports `detected: true, desktop: true`.
- **Client config hooks cover the client roster (amended 2026-12-30).** `CORE_ADAPTERS` now ships
  `hookKind: 'config'` hooks for Kilo Code, Mimocode, Crush, Goose, Free Code, Zed Editor,
  Factory AI Droid, Qwen Code, Gemini CLI and MiniMax Code. Only Roo Code (the vendor CLI exposes
  no custom OpenAI-compatible endpoint setting, so no hook can route it) and Cursor (hooked by the
  `cursor-gateway` package) remain read-only metadata-only rows; those rows carry a `details`
  reason that the detail card shows under the read-only note. "Catalog-only" above now describes
  the harness skills/MCP adapters only — those runtimes still have no harness adapter. The
  console then floats live activity above that catalog order with the two-factor sort (latest
  traffic `lastActiveAt`, then latest hook `lastSetupAt`, catalog order as the stable tie-break).
- **Model list on every config hook that can carry one (amended 2026-12-31).** The shared
  model-list editor renders for every config hook whose file has a model-list key. Gemini CLI's
  hook writes the OCR ids into `~/.gemini/settings.json` as native definitions under
  `modelConfigs.modelDefinitions` (`tier: 'custom'`, `isVisible: true`, `dialogDescription:
  'OmniCellRouter'` as the ownership marker) so they appear in the `/model` dialog, plus self
  resolutions `modelConfigs.modelIdResolutions[id] = { default: id }` that stop Gemini CLI's
  built-in `auto` / `pro` / `flash` aliases from rewriting an id elsewhere; `model.name` stays the
  default. Setup keeps user-owned definitions and drops stale OCR ones; teardown strips only
  OCR-marked definitions and their self resolutions. Gemini CLI reads `modelConfigs` at startup,
  so a restart is required. Antigravity's config hook already carries its `models.list` (ADR-0027
  amendment). Every config hook that writes a model row resolves its picker label through the
  shared `hookDisplayName` (`model-meta.ts`): Antigravity, Gemini CLI, OpenClaw, Pi, OMP, Kilo
  Code, Mimocode, Crush, Factory AI Droid, Qwen Code, MiniMax Code, Zed Editor, VS Code and Cline
  (VS Code keeps its own friendly alias labels ahead of the helper). A client that draws only the
  label and never the id would otherwise stack identical rows: every tier alias inherits its
  leader model's catalog name, and one OCR provider entry serves many upstreams. Tier aliases keep
  their bare routing-slot id; a provider-qualified id appends its upstream namespace
  (`GLM-5.3-Flash · workbuddy-cn`); an unresolved or id-equal name stays the bare id. The remaining
  clients have no model-list key upstream — Claude Code's five role
  slots, Browser Kitten's two slots and Free Code's single `model` scalar — so they keep per-slot
  pickers and never claim `supportsModelList`.
- **Roots are measured through this process.** `adapter.skillRoots(ctx, scope)` answers candidate roots
  with `origin: 'default' | 'env-override'` and a precedence index; `OPENCODE_CONFIG_DIR` relocates
  opencode's root and `PI_CONFIG_DIR` relocates omp's (`DSH_HOME` relocates dsh's user skills
  root). A runtime launched from a shell with a different override is invisible here, so a copy on a
  lower-precedence root is **never** reported as "not read".

**Amended 2026-11-22:** the bullet below says "`host ≠ SupportedClient`"; that type no longer exists. The distinction itself is unchanged — a host id (`cursor`, `opencode`, …) is a harness artifact target, a client id (`cursor-proxy`, `opencode-gateway`) is a traffic hook contributed by a package at runtime. Nothing about the split moved; only the closed union did.
- **`host ≠ SupportedClient`.** Cursor is both an artifact host and a proxy-access traffic client
  (`cursor-proxy`); the host id stays `cursor` because the harness domain reads artifacts, not traffic.
  VS Code/Zed are artifact hosts only; the traffic enum is not widened for them.
- **Scope — global and project.** The accept list is one constant, `ENABLED_SCOPES`
  (`harness/scopes.ts`), and it holds `['global', 'project']`. Everything product-facing reads it:
  the install/edit routes refuse anything else (`unsupported_scope`), `scanInventory` reads the
  project skills roots / plugin sources / MCP landings under the console-selected workspace root
  (main space or linked worktree; the console sends the workspace path as `projectRoot`), and
  the console forks every kind's installed view into global/project tabs. The project landings are
  what the adapters already declare — `SkillsSpec.project`, `configProject`, `looseDir.project` stay
  spelled exactly once per host — plus the writers' `scope` parameter. Two scope-aware details: a
  CLI-materialized project landing (§D8.13) runs the runtime's verb with the PROJECT ROOT as the
  subprocess's cwd, because claude `--scope project` / grok `-s project` locate the landing by cwd —
  codex's `mcp add`/`mcp remove` have no scope grammar at all, so the adapter REFUSES project scope
  rather than silently writing the global config; and an `external` copy carries an identity token
  instead of a path, so the manifest records `projectRoot` on every project-scope copy as the only
  project attribution. The removal guard keeps BOTH scopes: a copy recorded under either scope is
  removable.
  Scope capability is per host × kind, not build-wide: `HostAdapter.supportedScopes(kind)` is the
  answer every consumer reads, derived once in `BaseHostAdapter` from the kind's own declarations —
  a project plugin landing exists only when the spec declares one (`configProject`+`container`,
  `declared.project`, `looseDir.project`, a marketplace command carrying the `{scope}` token, or
  scope-aware `subprocessArgs`); an explicit `scopes?` override on `PluginSpec`/`HostMcpSpec`
  covers what no declaration carries (codex MCP: the project file is read-observable but
  `codex mcp add` has no project-scope grammar, so the spec answers `['global']`).
  `planPlugin`/`planMcp` refuse a scope absent from the list — landing global while the manifest
  records `project` would split the manifest, the inventory and uninstall across different truths —
  and `/hosts` serves the matrix as `kindScopes` so the console never offers a scope the writer
  would refuse (the Project chip is hidden, and the submit path coerces a stale pick to `global`).
  A skill name is normalized to `^[a-z0-9]+(-[a-z0-9]+)*$` and the resolved target must stay inside
  its root (`adapter.skillTarget` refuses anything that escapes).
- **`readsUniversal`** records whether a runtime reads the cross-agent `.agents` directory natively;
  it decides the alias/owner relation and which hosts can take a skill copy without a vendor-specific
  write.
- **The shared set has exactly one exclusion, and it is ON by default.** A pinned skills page shows
  every row its runtime can LOAD, so the rows owned by `universal` (the shared `.agents` tree, read by
  the shared-tree runtimes) repeat under every rail entry and crowd out the rows that ARE private to the pinned
  runtime. A `hideShared` switch narrows them out by copy ownership (`row.hosts` contains the shared
  host). It is a facet, not a mode — it narrows the same list the source chips count from, so every
  chip number stays honest — and it is absent where it would mean nothing: on MCP/plugin pages (no
  shared landing exists there), on the shared entry itself (it would empty the list it is meant to
  narrow), and on a page where nothing private would remain. That last gate guards the DEFAULT too:
  the switch ships ticked, so a runtime whose skills all live in the shared tree still opens on its
  full list. The switch carries the count it is hiding, so a hidden set is always accounted for.

### D3 — Skills path rules

- **R1 — no double write.** OpenCode reads `~/.agents/skills` natively; writing both it and a
  vendor directory would create two sources of truth. The planner never fans out on its own: the
  operator names the hosts.
- **R2 — one declaration per path.** A landing path appears exactly once, inside the adapter of the
  host that owns it. A second table — whether another module or another adapter — is a drift twin and
  is deleted on sight. Skills stay location-level in that adapter set: several hosts read
  `.agents/skills`, so the shared directory is declared by `universal` and *referenced* by every
  `readsUniversal` host, never re-spelled.
- **R3 — XDG is honoured where it is declared.** Global roots use `XDG_CONFIG_HOME` for the `$XDG/*`
  rows; the rest are literal home paths, as the vendors document them. The one ladder that is not
  spelled in an adapter is opencode's config file list: `opencodeConfigCandidates` in the credential
  layer is the single table for it (ADR-0006/0010), and the adapter references it rather than copying
  it.

### D4 — Ownership: manifest is the truth, directories are materialized

| Layer | Path | Holds | Shared? |
| :--- | :--- | :--- | :--- |
| intent | `<envRoot>/harness/manifest.json` | what this environment has installed, per copy | per environment |
| claims | `<ocrHome>/harness/claims.json` | `path → {env, artifactId}` — one path, one owner | machine-wide |
| store | `<ocrHome>/harness/store/<storeKey>/` | one skill payload per content key | machine-wide |
| trash | `<ocrHome>/harness/trash/<ts>-<planId>/` | removal snapshots | machine-wide |
| translation | `<envRoot>/harness/i18n/{descriptions,readme,segments}/<sha256>.<lang>.json` | derived translation store — ONE FILE PER ENTRY; `segments/` is the per-chunk translation memory that lets a failed run resume; the pre-split `i18n/descriptions.json` blob is read once and promoted | per environment |

- The manifest is **per environment**, never one file shared by envs and by desktop + CLI. It is
  written atomically (tmp file + rename).
- **A read that cannot produce the real records never answers "empty".** Every writer rewrites the
  manifest whole, so an empty fallback over an unreadable file would be persisted as the new truth.
  A read error (a transient Windows lock) fails the operation; bytes that are not valid JSON, or a
  file whose shape is not a known manifest version, are moved aside to `<file>.corrupt-<ts>` and the
  operation continues on a fresh file — the bytes survive, nothing is silently eaten.
- **One materialized path has exactly one owning environment.** `claimPath` refuses a path claimed by
  another env; the same env may re-claim. A copy whose path is claimed elsewhere reports `foreign` and
  may only be adopted through a transfer — never a second claim, never a silent delete.
- The **store is written by the skill writer only**: payload files stage into `<storeKey>.tmp-*` and
  are promoted by rename, then copied per target. MCP and plugin writes have no store blob — they
  edit a config file or run a package manager.
- **Manifest v3** carries the artifact-level `harness` for plugins and spells the kind `plugin`
  (renamed from `extension`, §D2). There is deliberately NO legacy migration: a pre-v3 file is set
  aside like unparsable bytes and a fresh v3 manifest starts empty — installed artifacts are simply
  re-installed from their sources. (v1/v2 spelled the kind `extension:`; the migration machinery —
  per-host splitting, `manifest.orphans.json` — was retired with the rename, 2026-10-30.)
- **The record carries the SOURCE's one-line `description`** (optional; absent when the source claims
  none). The console prefers installed text — a skill's `SKILL.md` is read at view time — and falls
  back to this field for kinds whose copy has no file of ours to read: an npm package living in the
  runtime's store, an MCP entry inside a host config. Discovery rows (the runtime's own installs) read
  the package's OWN `package.json` `description` from the runtime store: a local file read, never a
  registry round-trip, so a full machine stops rendering as blank cards without turning a rescan into
  N network requests.
- **A TRACKED row whose record carries no line reads the same store** (a native-marketplace / git
  install resolves no registry document): the installed package's manifest, or a map store's entry
  `installPath`, exactly as the discovery row it displaces would have. The install request may also
  carry the market row's one-line description — capped at the same 300-character budget — for a
  runtime store that exposes no readable package.
- **A local plugin row describes itself from its own material**, so hand-placed plugins are not
  blank cards either. A path naming a DIRECTORY answers from that directory's `package.json`
  `description`; a path naming a FILE answers from its first block comment's first paragraph (capped
  at 300 characters, folded to one line). No header comment and no manifest means `null` — this is a
  read of what the author wrote, never a guess, a filename-derived phrase, or a registry lookup.
- **No GC.** Store and trash are append-only; deleting "unreferenced" blobs would delete someone's
  rollback. A manual prune is the escape hatch.

```jsonc
{
  "version": 2,
  "artifacts": [{
    "id": "plugin:opencode:npm:@acme/plugin",   // <kind>:<canonicalKey>, harness for plugins
    "canonicalKey": "npm:@acme/plugin",
    "kind": "plugin",
    "harness": "opencode",
    "name": "@acme/plugin",
    "description": "One-line description the source claimed",  // optional, absent when none
    "sourceId": "npm",
    "pin": { "npm": { "integrity": "sha512-…" } },
    "contentHash": "sha256:…",
    "listedOn": ["npm"],
    "trust": "community",
    "copies": [{
      "scope": "global",
      "host": "opencode",
      "rootId": "default",
      "path": "~/.config/opencode/opencode.json",   // or a token when `external`
      "contentHash": "sha256:…",
      "placement": "verified",
      "installedAt": "2026-10-24T00:00:00.000Z"
    }]
  }]
}
```

- **Pin is a union, not a ref.** `{git:{commitSha}}` for repo-sourced skills, `{npm:{integrity}}` for
  packages, `{clawhub:{slug, version}}` for ClawHub skills (the registry stores its own versioned
  archives, so the version of the deterministic download is the pin), `{adopted:true}` when there is
  no upstream claim to verify. `ref` alone is never a pin.
- **`placement` is a separate axis from `state`**, and only a probe upgrades it (D8.8).

### D5 — Three write modes, three gates

| Kind | Write mode | Gate |
| :--- | :--- | :--- |
| skill | file-tree drop (`<name>/`, N files) | resolve targets, refuse `exists` / `foreign`, stage-then-copy |
| mcp | **config merge** into `opencode.json` `mcp` | added/changed keys shown, `confirm: true` required, `.bak.ocr` + atomic write |
| plugin | `plugin[]` array edit **or** `pi install npm:<spec>` — exactly one harness | command echoed verbatim, `confirm: true` required, no `-y`, 120 s timeout |

- **An plugin targets one harness, never several.** Installing to two runtimes is two installs and
  therefore two artifacts: the backend refuses `hosts.length !== 1` for `kind: plugin`.
- **A merge never rewrites a file it cannot round-trip.** A config with comments (JSONC) is refused,
  not stringified-away; `createBackup` writes `.bak.ocr` before the atomic rename.
- **Subprocess installs execute third-party code.** The plan echoes the exact command, the runner never
  appends `-y`/`--yes`, output is captured, and the exit code is recorded.
- **Order of writes.** Skill: claims → store staging → per-copy `cpSync` (a failed copy is removed and
  released) → manifest last. MCP: claim → merge → backup/write → manifest last. Plugin: run/merge →
  manifest last. A manifest entry therefore only ever exists for a copy that landed.
- **Removal op follows the landing shape, never the provenance:**

  | Landing shape | Op | What is destroyed |
  | :--- | :--- | :--- |
  | file tree, loose plugin file | `move-to-trash` | the tree, into `trash/<ts>-<planId>/` |
  | one string in a JSON array (`plugin[]`, pi `packages[]`) | `drop-entry` | that string; `.bak.ocr` first |
  | one member of a JSON object (a server in `mcp`) | `drop-server` | that member; `.bak.ocr` first |
  | package copy with no declaration file | `prune-record` | the record only |

  A copy whose `path` is a **config file** is never trashed: `opencode.json` holds every other server
  and plugin, so moving it would delete configuration that is not ours. A `trash-path` descriptor from
  a discovered row is containment-checked (it must sit directly under a known skills root or a host's
  declared loose-plugin directory) — a path-safety rule, not an ownership ceremony.

- **Removal is plan → confirm → apply**, with a 10-minute plan TTL. Apply re-checks that every
  non-`drop` target still exists, refuses a `dirty` copy without `discardLocalEdits`, and writes the
  manifest only after every filesystem op succeeded. Every applied artifact gets one `applies` ledger
  row (`remove`), including a `prune-record` that leaves no disk trace.
- **A claim is released only when the path was destroyed** (`move-to-trash`). A config member edit
  leaves the file in place, usually holding other artifacts.

### D6 — Sources are adapters, and each one states what it can do

`registry.ts` holds the adapters that can produce a payload; `SOURCES` in `common/source-views.ts` is
the view the console renders (composed from each built-in directory's own declaration). A source
present in the view but absent from the registry answers `unsupported_source` instead of pretending.

| Source | Kinds | Access (measured) | Role |
| :--- | :--- | :--- | :--- |
| GitHub `owner/repo` | skill | anonymous, 10 req/min search, `GITHUB_TOKEN` optional | the content source: tarball per install, 200 files / 8 MiB caps |
| npm registry | plugin, mcp | anonymous 200 | INSTALL RESOLVER ONLY (browse directory removed, owner decision 2026-10-31): a `npm:<pkg>` handle resolves to a launch over the pinned spec (`npx -y <pkg@version>`, version + `dist.integrity` recorded — no author runtime arguments exist off-registry, so none are invented); pi.dev rows install through it. npm-as-skill resolves `unsupported_kind` |
| pi.dev package catalog | plugin | anonymous 200, server-rendered HTML — no JSON API; 50 cards per page, addressed by its own `&page` | official Pi catalog, bound to `pi`; browse-only: every row prints its own `pi install npm:<pkg>`, so the key is `npm:<pkg>` and install runs through the npm source |
| ClawHub | skill | `GET /api/v1/skills?limit=&cursor=&sort=` (cursor-paged, its own `sort` enum), `GET /api/v1/search?q=` — NO paging parameter, one answer is a window; `GET /api/v1/skills/<slug>?ownerHandle=` → one skill's own record (`skill.description` IS the published `SKILL.md`, plus `latestVersion`, `stats`, `owner`); `GET /api/v1/download?slug=&ownerHandle=&version=` → deterministic ZIP bytes; anonymous reads 3000/min/IP with `Retry-After` (measured 2026-10-25) | **live**, and the one skill registry that installs from its OWN store: rows carry no GitHub repo, so the pin is the registry version (`{clawhub:{slug, version}}`) and `stars` stays `null` — the registry's own star/download/install tally travels in `registryStats` (its own unit, labelled as ClawHub's) instead of being relabelled a GitHub count. `ownerHandle` is the disambiguator the registry's own 409 error names — undocumented on the endpoints but measured working (a wrong owner answers 404). A 200 that answers JSON is the registry's `public-github` handoff for GitHub-backed skills; its shape is undocumented, so the adapter refuses it by name |
| skills.sh | skill | `GET /api/skills/<view>/<page>` for an EMPTY query — anonymous, 0-based pages of 200 rows with `total`/`hasMore` (the site's own `all-time` / `trending` / `hot` boards, which are also this source's three orderings); `GET /api/search?q=&limit=` from two characters up — anonymous, `limit` capped at 200, every offset ignored, so an answer is a capped window, not a page (the documented `/api/v1/**` family requires a Vercel OIDC token, measured 2026-11-10) | live directory, and the empty query opens the site's own leaderboard instead of claiming an empty market; a row's `id` is `skills-sh:<owner>/<repo>#<skill-dir>` while its install `key` is `github:<owner>/<repo>#<skill-dir>` — the site's own `npx skills add` identity. There is NO `skills-sh` resolver: installs run through the audited github adapter (one tarball/cap implementation), and rows whose source is not an `owner/repo` repository are dropped before they reach the market |
| dsh-plugin.net | plugin | `GET /api/plugins.json` anonymous JSON, API v3, the reviewed set; `/plugins` ships the full topic catalogue as four content-hashed `catalog-data-*.js` chunks (≈6,839 repositories, ≈5,871 with a root `bundle-manifest`, measured 2026-11-10) | community DSH registry, bound to `dsh`: reviewed rows first (npm/github handles), then catalogue bundles as `github:<owner/repo>`; chunks are template-literal decoded, NEVER evaluated; shell-script/unavailable routes and rows without a bundle manifest are skipped |
| manual | mcp, plugin | operator input | escape hatch: `manualPayload` (MCP) / `manualSpec` (plugin) |

There is NO browsable MCP directory today (`MCP_DEFAULT_VIEWS` is empty): the official registry,
Smithery and the OpenCode catalog adapters that earlier revisions listed were removed with the
standalone browse directories. An MCP row still arrives through a host's own view or an operator
source; the axis keeps its own (empty) registry so a future directory is never declared in the
plugin table.

- **One normalized payload.** The writer never sees a source: skill → `{files}`; mcp → `{launch}`;
  plugin → `{spec}`. A source that cannot produce a payload is browse-only and says so.
- **Caps bind EXPANDED bytes, before any decompression.** A declared compressed length is not a
  memory bound (deflate reaches ~1000:1): the file count is read from the archive's own directory
  record and every inflate call is limited to the remaining budget, so an oversized payload is
  refused with `too_large` instead of materializing in the gateway process.
- **A source can be harness-bound.** `hosts?: HarnessHostId[]` narrows an adapter to the runtimes whose
  landing its payload can feed; the console renders its chip only on those pages and install refuses
  the others.
- **The view order is the noise order.** The `SOURCES` array is both the console's chip row and its
  landing priority: per axis, the market opens on the FIRST enabled+browsable source. Built-in
  directories are code, not a closed list (owner decision revised 2026-11-10): **ClawHub +
  skills.sh for skills, pi.dev + dsh-plugin.net for plugins**, plus operator git marketplaces
  joining per slug. npm and GitHub search were removed as discovery surfaces with their adapters in
  the same commit — they remain INSTALL RESOLVERS on the host axis (a `github:<owner/repo>#<dir>` or
  `npm:<pkg>` handle must still resolve — they are just not discovery chips).
- **skills.sh is a two-endpoint directory: boards for an empty query, search above it (amendment,
  2026-11-10; corrected the same day).** Its documented `/api/v1/**` family needs a Vercel OIDC token,
  a workload identity this gateway cannot hold, so the reader uses what the site's own browser uses:
  `GET /api/skills/<view>/<page>` (anonymous, 0-based, 200 rows, `total` + `hasMore`) for an EMPTY
  query, and `GET /api/search?q=&limit=` from two characters up (anonymous, `limit` ≤ 200, every
  offset ignored). Under two characters the search endpoint answers 400 — which is why the empty
  query reads a leaderboard instead of rendering an error or an empty market. The board IS the
  ranking, so the console never re-sorts it: a page is sliced locally from the endpoint's capped
  window and the source declares its three orderings (`all-time` / `trending` / `hot`) from the
  boards' own tab order. Rows install through the GitHub writer as `github:<owner/repo>#<skill-dir>`
  — the site's own `npx skills add` identity — with `id: skills-sh:<owner>/<repo>#<skill-dir>`
  recording where the operator browsed; there is no `skills-sh` resolver, so no second tarball/cap
  implementation exists. Rows whose source is not an `owner/repo` repository (a vendor registry) are
  dropped before they reach the market.
- **dsh-plugin.net is an evidence registry plus a topic catalogue (amendment, 2026-11-10).** Its
  `/api/plugins.json` (API v3) is a small REVIEWED snapshot: rows whose documented install is
  `dsh plugin … add <npm|github:…>` become `npm:<package>` / `github:<owner/repo>` handles; records
  marked unavailable or documented only as a shell script are not rows. Its `/plugins` page ships
  the FULL catalogue (≈6.8k topic repositories; ≈5.9k carry a root `bundle-manifest`) as four
  content-hashed `catalog-data-*.js` chunks, not an API. The reader fetches the page, extracts those
  chunk URLs, decodes each `JSON.parse(\`…\`)` wrapper as a template literal and parses it as JSON —
  NEVER evaluates it — then keeps only rows whose signals include `bundle-manifest`, mapping them to
  `github:<owner/repo>` in the catalogue's own stars order. Reviewed rows come first and win
  duplicates by repository. Both surfaces state the repository's GitHub star count, so the rows
  carry it (amendment, 2026-11-12: the reviewed records' own `stars` was dropped and their rows
  fell back to the on-demand resolver; a reviewed row that states none now borrows the
  catalogue's count for the same repository). The view is `hosts: ['dsh']`; it is the DSH page's default because the
  runtime has no first-party browsable marketplace.
- **Sources are code-configured, not user-configured** (see Deferred).
- **A catalog source may answer ANOTHER source's identity, and must earn it.** A row cannot invent
  an install handle: the earning rules live once, in `common/npm-catalog.ts` (a declared package
  name, sanitized candidates, then registry verification against the package's own `repository`
  field — never "a package with this name exists"). The resolved payload is the npm adapter's, so
  the artifact's `canonicalKey` is `npm:<pkg>` and one package has ONE identity no matter which
  catalog surfaced it. `sourceId` records where the row was DISCOVERED — that is provenance, not
  identity, which is why the plugin writer derives `ref` from the key itself instead of slicing by
  the requesting source's name. A catalog whose rows carry ANOTHER source's key (the Pi catalog
  installs as `npm:<pkg>`) would lose that provenance through `sourceId` alone, so the install
  request also carries `listedOn` and the record keeps both (D8.6).
- **A catalog may be READ FROM HTML when that is all it publishes.** `pi.dev/packages` (the official
  Pi catalog) is server-rendered and documents no API, so `plugin/adapters/pi-dev.ts` keys off the
  machine-readable attributes the catalog's own filter/sort script consumes (`data-package-card`,
  `data-package-name`, `data-package-types`, `data-package-date`, `data-package-path`) plus the printed
  `pi install npm:<pkg>` command — the catalog's own statement of what a row installs. That contract is
  unversioned and undocumented, so the reader fails LOUD: a page with neither package cards nor the
  result-count marker, or cards that yield no package name, answers `upstream`, never an empty market.
  The market lists that catalog ROW FOR ROW: every row — plugin, untyped bundle, skill, theme,
  prompt — installs with the same printed command (`pi install npm:<pkg>`) into the same runtime
  package store, so nothing is dropped, and the catalog's own count is therefore an exact `total`. A
  row's type chips are the catalog's vocabulary, not this market's kinds. The card's
  `data-package-downloads` orders the page upstream and is deliberately NOT copied into the market's
  `stars` field.
- **"No popularity signal" is `null`, never `0`.** Only dsh-plugin.net publishes a GitHub star
  count, and only for the rows that already carry a repository (see D10): every other shipped browse
  source states none — ClawHub answers its own download/star tally in `registryStats` (its own unit)
  and pi.dev's download count is a different measure again, so those rows carry `stars: null` and the
  console renders an em dash. Printing `0` would assert "nobody starred this", which none of those
  sources ever said. A row that NAMES a repository can still acquire a real count,
  but only ON DEMAND (`harness/common/stars.ts`, `POST /api/admin/harness/market/stars`): browse never spends
  star quota on the operator's behalf. The resolver batches — GitHub's search endpoint accepts several
  `repo:` qualifiers in one query, so a 24-row page costs ~3 requests instead of 24, chunked by the
  query's character budget rather than a fixed count — caches each answer for minutes so paging back is
  free, and answers the repositories GitHub does not index in `missing` instead of folding them into a
  zero. Anonymous search is 10 requests/minute; `GITHUB_TOKEN` raises it, and it is the same header the
  browse reader uses.
  **Paging is the catalog's own**: 50 cards per page behind its `&page` parameter, and the grid's count
  marker (`1-50 / 286 (of 5338)`) answers both the total and "is there a next page" — parsed, never
  probed by an extra request. Because the market keeps every row, catalog row `i` IS market row `i`, so
  a console window maps arithmetically onto the one or two catalog pages it straddles (24 rows < 50
  cards): any depth costs at most two fetches, with no walk from the first page, no cap and no
  duplicate/skipped rows, and each catalog page is cached for the shared 60 s window. The adapter
  reports the source's `total` and `hasMore`, so the console renders this market with the SHARED pager
  (summary `1–24 of 5338` + the page strip) instead of a per-source special case.
- **Ordering is the SOURCE's, never the console's.** Each source declares the orders it can actually
  serve (`sorts` on `GET /sources`) and the console renders exactly that list; the chosen key travels
  to `/browse` as `sort` and is validated against the declaration before any adapter sees it, so an
  order the upstream cannot serve is dropped rather than forwarded. Where a source publishes a
  contract, the console offers its WHOLE official set — never a tasteful subset: GitHub gets all four
  documented values (`stars` / `forks` / `updated` / `help-wanted-issues`, plus best-match by OMITTING
  the parameter), and the pi.dev catalog gets the three orders its own sort control offers
  (`downloads` / `recent` / `name`, i.e. `?sort=` values that measurably reorder the page). A catalog the BACKEND reads whole
  (the curated snapshot, awesome-opencode, opencode.cafe) is ordered over every matched row before it
  is sliced, so `name` there is a true global order. Nothing is ever
  re-sorted in the console, and a source with one order (or none) gets a plain label, not a dead
  dropdown: a page-local re-sort would claim a global order that nobody computed.
  (npm's server-side window sort left with its browse directory, 2026-10-31.)
- **Browse cache is 60 s**, because both live directories are anonymous reads and every keystroke
  would otherwise spend one. The cache is keyed by the EXACT query string, so a distinct
  prefix is a distinct upstream call — which is why the console commits a query (Enter, source
  switch, clear) instead of searching on input: typed text never reaches the network. A single dead
  source answers with its reason and never blanks the page. The console can also force a re-read: its
  refresh button sends `refresh=1`, and `browseSource` evicts THAT source's cache family
  (`evictBrowseCache`) before dispatch, so a still-warm window cannot answer a request that means to
  be new — and refreshing one catalog never discards another's warm window. The refresh button still bypasses that window (the eviction is
  unchanged), and search answers keep the shared 60 s. A failed read also names
  a `reason`
  (`network`, `timeout`, `http`, `rateLimited`, `unavailable`, `markupChanged`, `badPayload`,
  `unsupportedSource`) that the console translates through `harness.browseError.*`, keeping an
  English `message` only as the fallback for a reason it does not know — the same "backend states the
  fact, console owns the words" rule the market notes follow. The runtime's own text never reaches an
  operator (it names no subject and prescribes a fetch option the console cannot set), and the coarse
  failure class stays in `code`, which is what callers branch on.
- **A market read retries EVERY failed answer, not just the transient-looking ones.** Every market
  fetch goes through ONE helper (`harness/net.ts` → `fetchWithRetry`), because the same policy
  spelled out per reader would drift the day one of them learns a new status. The policy
  (`MARKET_RETRY`) is 5 attempts, 400 ms then doubling between them (±20 % jitter), 6 s per attempt
  and a 30 s TOTAL budget — the operator-accepted ceiling (2026-10-25; the earlier policy was 3
  attempts inside 10 s). The budget is the contract and `attempts` is the ceiling: an attempt's
  deadline is whatever remains of the budget, so a fast-failing endpoint gets all five asks inside
  ~7 s, while a hard-hanging one gets about four full tries and the operator hears `timeout` when
  the 30 s are gone — never later, because the budget caps the sleeps too. Retried:
  a thrown network error and EVERY status, `4xx` included — a transient `404` from npm's CDN while
  a publish propagates and a burst `403`/`429` window shorter than the backoff are both real, and
  the 10 s budget bounds what a dead-end retry can cost (revised 2026-10-25: the earlier policy
  never retried `403`/`429` or any other `4xx`). The one early return left is a `Retry-After` the
  remaining budget cannot fit — the server named a wait the policy cannot honor, so another ask is
  provably futile; a `Retry-After` that fits floors the next sleep instead. Still never retried: a
  payload that did not decode (`badPayload` / `markupChanged` are ANSWERS, not blips). The helper
  hands back the LAST response instead of swallowing it, so each reader keeps mapping statuses to
  its own `reason`; when every attempt threw, the last error is rethrown and the existing sentence
  is unchanged. Reads only — an install keeps its single attempt, because a write path must not be
  replayed behind the operator's back.
- **A row's DETAIL — market OR installed — is read server-side, never framed.**
  `GET /api/admin/harness/detail` answers
  the long-form half of one row — README, licence, latest version, publish date — from the npm
  registry document and, when that carries no body (or the row has no package at all), from the
  repository (`api.github.com/repos/<repo>` plus `/readme`). A `clawhub:<owner>/<slug>` row takes
  neither of those paths: that registry stores its own skills and names no repository, so its
  long-form half is the registry's per-skill record (`GET /api/v1/skills/<slug>?ownerHandle=`), whose
  `skill.description` IS the published `SKILL.md` (frontmatter stripped before rendering) and whose
  `latestVersion`/`stats` supply the version, licence, dates and counters. Those counters — ClawHub's
  own stars, downloads, installs — travel in `registryStats`, never in `stars`: the star column means
  a GitHub count, and its tooltip says whose number it shows. An INSTALLED row opens the same dialog:
  its subject is derived from `canonicalKey` (`npm:<pkg>` → the registry document, `github:<owner>/
  <repo>#<dir>` — and a runtime store's `git:github.com/<owner>/<repo>`, an operator marketplace's
  `mp-<slug>:<owner>/<repo>#` — → the repository, `clawhub:<owner>/<slug>` → the registry record), so "what did I
  install and what does it document" is one click on either tab. A row with no public identity
  (`manual:<name>`) still opens, with its local metadata and no body — the dialog states what it knows
  instead of refusing. The console renders it in a
  NATIVE dialog because embedding the source page was measured impossible (2026-10-25: `github.com` answers
  `X-Frame-Options: deny`, `www.npmjs.com` answers `SAMEORIGIN` behind a Cloudflare challenge, `pi.dev`
  answers `SAMEORIGIN`; the community sites that are framable have rows pointing at GitHub anyway).
  The endpoint builds its upstream from the row's DECLARED identity — the package name inside
  `npm:<name>`, a validated `owner/repo`, and the `clawhub:<owner>/<slug>` pair — and never from the
  row's `url`: an admin GET that
  followed a caller-supplied URL would be an SSRF proxy. Every half is validated at that boundary
  (`safePackageName` refuses traversal, extra segments and a bare `@scope`; `safeRepoSlug` and the
  ClawHub pair refuse a URL and `.`/`..`). A row with nothing readable still answers (`readFrom: 'none'`, README `null`),
  because the dialog is built on the row the browse answer already carried; a refuse/throttle names a
  translatable `reason` (`rateLimited` for GitHub's anonymous budget, `http` with the status) and keeps
  the English `message` as the fallback. READMEs are capped at 120 000 characters and cached 10
  minutes — longer than the browse cache, because a body does not change per keystroke and the
  anonymous GitHub budget is 60 requests/hour; a FAILED read is never cached, so the next click is a
  fresh attempt budget rather than a ten-minute dead end. The read is LANGUAGE-AWARE
  (`?lang=<console language>`): when the README's own switcher links an edition in that language (the
  `English | Chinese` language strip), the linked same-repository Markdown file is fetched from
  `raw.githubusercontent.com` and served AS the body — the author's localization beats a machine
  translation of the English page. Every language-labeled link is tried in document order until one
  names a usable file, so an external translation page in front of the real edition does not hide it.
  A body whose script already matches (zh/ja/ko) needs no fetch at all.
  The answer carries `readmeLang`; when it equals the console language the dialog offers NO
  translate button, because translating a document that is already in that language is pure spend.
  A selected edition also carries `readmePath`, and the dialog resolves its relative links/images
  against that file's directory.
  Links are narrowed (`variantPath`: same repository only, `.md`/`.markdown`, no traversal, no other
  host) so a README cannot steer the reader anywhere. The dialog is a 900 px card by default and
  full-screen is the operator's own toggle, never the default. It can also TRANSLATE that body:
  `format: 'markdown'`
  on the translate route selects a LONG-FORM contract — its own system prompt (the description prompt
  would answer a 3 000-word page with two sentences), every prose run chunked at 4 500 characters,
  fenced code copied verbatim rather than trusted to a model. The WHOLE document is translated, as a
  segmented professional translation would be: chunks are cut on paragraph boundaries, up to eight
  are in flight at once, and the pieces are reassembled by document position, so completion order
  cannot reorder the page. Concurrency is the only lever on wall time, because cost is OUTPUT-bound:
  the serving model writes roughly 60 tokens/s and the chunks' outputs are generated in parallel, not
  because a big context could not hold the document. Two professional safeguards sit on top. TRANSLATION
  MEMORY: every verified chunk is stored the moment it lands (`i18n/segments/<sha256>.<lang>.json`),
  so a run that later fails — or hits the document deadline — resumes from the finished segments
  instead of re-paying, and `refresh` is the only path that bypasses them. TAG VERIFICATION: a segment
  whose translated markup lost a heading, a list item, a table row or a link is retried like a
  transport error, because a model that silently drops structure has not translated the source.
  Transient failures get THREE attempts with linear backoff, and the WHOLE document has a five-minute
  deadline: workers stop dispatching at the ceiling, calls already in flight are cut with the
  remaining budget, and the run answers `timeout` (the store keeps what it has). The document is still
  never half-translated — after the last attempt a failure, or a chunk the provider cut at its
  output-token limit (`finish_reason: 'length'`), rejects the whole call instead of shipping a page
  that ends mid-sentence. The document result is cached as its
  OWN entry file
  (`i18n/readme/<sha256>.<lang>.json`) keyed by the full source, so re-opening the dialog spends
  nothing and dropping one page's translation never touches another's; a legacy entry written by the
  old budgeted translator (opening third translated, `truncated: true`) reads as a MISS, because its
  key is the whole body and serving it would claim a completeness the cache never had.
  Which model spends that quota is operator config: `defaultModels.translation` (any gateway-visible
  modelRef — a tier alias, a registered id, or a combo) names the primary and the `lite` alias is the
  tail. A combo there is AVAILABILITY, not a second routing decision: the chat plane walks the
  configured member list until a healthy member answers (`orchestrator.ts` combo branch —
  `attemptCap` = pool length, the full chain is walked and the pool window bounds the walk), so a dead
  member costs one skipped slot instead of a failed run. `auto` never appears unsolicited — an
  internal, non-critical call must not have unbounded spend, so a failing chain errors honestly
  instead of escalating (an operator who explicitly writes `auto` accepts that cost). Every
  round-trip also carries a `reasoning_effort: 'low'` pin: a translation is mechanical work, and a
  thinking model left at the vendor default spends reasoning tokens before every two-sentence
  answer (the reported slowness).
  The pin is an optimization ONLY — when an upstream refuses the field (an enum without `low`, or a
  non-thinking model clamped to `none` that a strict OpenAI-compatible vendor 400s on), the same
  model is re-asked ONCE without it and the refusal is memoized per model ref, so a refused pin can
  never cost the lite fallback. The console's
  default-model picker carries a chain probe (`POST /api/admin/translations/probe`): it
  fires this real chain over a one-line payload — the PICKER'S PENDING value, so the operator
  tests BEFORE saving (an empty selection tests the plain `lite` tail) — reports which model
  served, and never writes the cache; an explicit click is the explicit one-call spend.
  The store is SWEPT: entries expire at 90 days, then the oldest are trimmed until the whole store
  fits a 32 MiB budget — at most once an hour after a write, on demand via
  `POST /api/admin/translations/prune`, and a crashed write's temp file is removed after an
  hour. The pre-split blob goes too once IT passes the same age budget (its mtime is the last write of
  the old build; leaving it would let it outlive every entry it produced). Re-opening a previously translated page reads its entry through the cache-only batch
  endpoint (`format: 'markdown'`), so the dialog opens translated without a click and without a model
  call; the badge in the header toggles back to the published text. Once a rendering exists the
  header button becomes RE-TRANSLATE: the request carries `refresh: true`, which skips the cache read
  and overwrites the entry on success — a bad answer must be replaceable without deleting store files
  by hand, and a failed refresh leaves the old entry intact rather than costing the operator the
  translation they already had. The button draws LIVE PROGRESS while the run is in flight: the
  console reads
  `POST /api/admin/translate-stream` (NDJSON — a `progress` event with completed chunks /
  total after the plan is known and after every chunk, then exactly one `result` or `error`), because
  a README is tens of seconds of model output and a button that only says "translating…" looks stuck.
  The stream shares the cache, the `refresh` flag and the failure rules with the plain route; only the
  console consumes it. The body is rendered through its OWN pipeline
  (`frontend/src/lib/readme-markdown.tsx`): raw HTML is parsed (`rehype-raw`), headings are slugged
  (`rehype-slug`, so an in-page table of contents can scroll the dialog) and the tree is immediately
  SANITIZED (`rehype-sanitize`) against the library's GitHub-derived allowlist plus the presentational
  extras READMEs actually use (`details`/`summary`/`kbd`/`picture`, `align`), with `href` limited to
  http/https/mailto and `src` to http/https. Links are resolved against the page the body was
  published from — a relative `docs/guide.md` joins the repository root
  (`https://github.com/<repo>/blob/HEAD/`) when the row names one, else the row's own public page —
  because unresolved they would request a console route that does not exist; a relative link on a row
  with no source page renders as plain text instead of a dead click, and `#fragment` links scroll the
  dialog instead of opening a second console tab. This is a DIFFERENT trust model from model output,
  which refuses raw HTML outright: a README is published repository prose the operator chose to open,
  and half of them are written in `<div align="center">`. Remote images load on THIS surface only
  (`referrerPolicy="no-referrer"`, `loading="lazy"`); no other surface gained HTML support, and
  `script`/`style`/`iframe`/event handlers/`javascript:` URLs never survive the sanitizer.

### D6b — Internal loopback calls pin reserved session ids

Translation and probe calls reach the gateway through its own loopback `/v1` surface, so without a
marker EACH CALL mints a fresh `cold_start` session and the console's session list drowns in one-turn
internal rows. Internal callers therefore pin a FIXED per-purpose session id through
`router_options.session_id`: `ocr-internal:translation` (descriptions + README chunks) and
`ocr-internal:translation-probe` (the chain probe). The `ocr-internal:` prefix is a RESERVED
namespace — a claim of "this row is gateway-internal noise", not an enforced restriction; an external
client sending the same prefix would be hidden too, which is accepted (the admin surface trusts its
caller). The marker IS the id: persisted traces key on `sessionId`, so the classification survives a
gateway restart on BOTH live and trace-reconstructed rows with no stored flag — `GET
/api/admin/sessions` derives `internal: true` from the prefix and hides those rows by default
(`hideInternal=0` shows them). The console surfaces that switch as the `Hide internal` checkbox
beside the sessions description line and stamps an un-hidden internal row with an `internal` badge,
so the classification stays visible once the default has taken effect. The translation chain is
explicit (`configured → lite`), so a shared session can never ratchet upward.

### D7 — Identity: one artifact, one key

| Kind | `canonicalKey` | `artifactId` |
| :--- | :--- | :--- |
| skill | `<sourceId>:<ref>[#detail]`, e.g. `github:owner/repo#dir` | `skill:<canonicalKey>` |
| mcp | `<sourceId>:<ref>`, e.g. `manual:brave` | `mcp:<canonicalKey>` |
| plugin | `npm:<name>` / `manual:<spec>` | `plugin:<harness>:<canonicalKey>` |

- **For plugins the harness enters the `artifactId`, not the `canonicalKey`.** One package installed
  into two runtimes is two installs with two rollback stories; folding them would make "remove"
  ambiguous. The `canonicalKey` stays runtime-free so a future cross-runtime ABI can still group them.
- `name` is the on-disk directory name (skills) or the spec written verbatim (plugins). Two
  artifacts wanting one directory is a **refusal** (`exists`), never a suffix policy invented later.
- **Provenance is stored, not merged.** `pin`, `sourceId`, `listedOn`, `trust` travel with the record;
  there is no trust-ladder field arbitration in this build (Deferred). `listedOn` accumulates surfaces
  (D8.6), while `sourceId`, `pin` and `trust` keep the ONE writer's claim.

### D8 — Non-negotiables (each one is enforced in code)

1. **No auto-install, no auto-update.** Every write follows plan → confirm → apply; a rescue from the
   console never runs on its own.
2. **No silent merge.** An MCP plan reports the exact added/changed keys; a JSONC file is refused.
3. **The gateway installs instructions and executables — and says so.** A `SKILL.md` is the agent's
   instructions once installed; `pi install` runs npm lifecycle scripts and executes third-party code.
   The confirmation names that verbatim and records the exact command.
4. **MCP secrets are named by default, never read back.** A launch record carries env/header **key
   names**; a value exists only when the operator types one into the console's registry-driven form,
   and it is written verbatim into the runtime's own config — never into the manifest, the ledger, a
   log line or a read answer. Harness never reads a stored value back: an existing value is reported
   as "set", not echoed. ADR-0006's provider credential store is untouched.
5. **Untrusted input discipline.** Registry payloads are normalized into narrow shapes before they
   reach the console; validation runs before any writer sees a payload (name grammar, spec grammar,
   `..` segments, launch shape, file-count and byte caps).
6. **Provenance is recorded, and the console shows its source.** `pin` (git commit / npm integrity /
   clawhub version / `adopted`), `sourceId`, `trust` and `listedOn` travel with the record; the row
   renders the source
   label (or "local"), and no audit verdict is implied. A missing audit is silence, not a green check.
   `sourceId` names the WRITER that produced the payload; `listedOn` (writer source first, deduped,
   capped at 8, validated against the source registry at the route) records the surfaces the row was
   BROWSED on, because a catalog row can carry the writing source's key — a Pi-catalog package installs
   as `npm:<pkg>`. The installed tab's source chips narrow and count by the union of both, and it offers a
   chip only where that source has at least one installed row on the page (an unfaceted predicate: a
   count narrowed to 0 by the search keeps its chip). The row's own source cell answers "where did I
   install this from" with the BROWSE surface — a Pi-catalog package reads `pi.dev`, because that is
   the catalog the operator picked the row on — and falls back to the writer only when the record
   carries no other surface. The writer is not lost: it stays in `sourceId`, in `canonicalKey`
   (`npm:<pkg>`, the cell's tooltip) and in the chip union, so a row is never renamed — only this
   column's question is answered literally. The count remains a discovery facet, never a claim about
   the artifact's identity.
7. **Install state is per copy, never a boolean.** `state` is the only per-copy vocabulary
   (`clean | dirty | missing | foreign | untracked`); `partial` is a derived rollup, never persisted.
   `untracked` answers "no manifest entry", never "not removable" (D5).
8. **Placement ≠ loading.** `materialized` is the default claim. The post-apply probe upgrades it to
   `verified` only with evidence — skill: `SKILL.md` present; mcp: the server key is in the parsed
   config; plugin config copy: the spec is in the host's declared container; `external` copy: the
   apply-time exit code. A failed probe records `unverified`; an undecidable one leaves the value
   alone. The console never prints "loaded" without a probe.
9. **`external` is an ownership marker, not a condition.** A package-manager copy owns no path of ours:
   `path` is the identity token `<canonicalKey>#<harness>`, it is never stat-ed or hashed, and it
   reports `clean` with `placement: verified` because the subprocess exit code is the proof. Its
   removal edits the declaration the runtime itself reads (`pi` `settings.json` `packages[]`, claude
   `installed_plugins.json` `plugins`), falling
   back to `prune-record` — with wording that says the package bytes stay — when no declaration file
   is declared. No unverified inverse command is invented.
10. **Discovery is observation, and observation is not a removal ban.** What a runtime installed for
    itself is read from that runtime's own record — the array the writer merges into (asked of the
    host's adapter: `readSources`), the OBJECT the MCP writer merges into (the host's `mcp` container
    inside the file `configPath` resolves, so a server the operator added by hand is observation too),
    or pi's declaration file + lock file + loose `extensions/` directory — and merged into the single
    `discovered[]` channel, tagged by `kind` and `harness`.
    Four rules: a row is `untracked` and never promoted to a manifest artifact; it is not stat-ed or
    hashed as a copy of ours; it carries a **`removal` descriptor** (`trash-path` for a loose file,
    `drop-entry` for one string in `plugin[]`/`packages[]`, `drop-server` for one member of a `mcp`
    object) so it is removed by the same shape-based op
    as a tracked copy — the descriptor is a plan parameter, and a `trash-path` is still
    containment-checked; and it is excluded when the manifest already tracks the same
    `(harness, canonicalKey)` — for an MCP server, the same `(host, serverKey)` — so one install is
    never reported twice. Parsing is tolerant: a runtime
    rewriting its own config while we read it answers "no rows", never throws.
    **Cross-version read ladder.** A runtime that moved its landing between majors is read at every
    spelling it may have used (`opencode`: v2 `opencode.jsonc` + `plugins[]` + `plugins/`, v1
    `opencode.json` + `plugin[]` + `plugin/`), and each row's `removal` descriptor names the container
    the entry was ACTUALLY found in — so an uninstall edits the array the runtime reads, not the one we
    would have written. A JSONC config is parsed as JSONC (comments are not corruption); the WRITE
    landing still refuses a JSONC rewrite and prefers an existing plain-JSON candidate (§D8.2).
11. **Claude's plugin landing is the runtime's own CLI and MAP record.** Plugins install through
    `claude plugin install <id> --scope user|project` (gate 3: the exact command echoed, confirmed,
    hard timeout — never a hand-edit of claude's own state). The record is
    `~/.claude/plugins/installed_plugins.json`, an object MAP keyed by the plugin id
    (`"<name>@<marketplace>"`), each value carrying `installPath` / `version` / `installedAt`;
    enable state lives in the settings.json files' `enabledPlugins`, which the runtime syncs from
    this record itself. Two consequences enforced in code: a plugin id collides with a versioned
    npm spec, so every entry is read with the **`claude:` spec prefix** (canonicalKey
    `claude:<name>@<marketplace>`, never parsed as npm); and the record is a MAP, so discovery
    reads the shape (`containerShape: 'map'` on the source) and the removal inverse is a
    `drop-server` member drop of the runtime's own key (the marketplace/material cache under
    `~/.claude/plugins/marketplaces/` stays — the wording says the bytes stay, as with pi).
    A row's version and description answer from the entry value and the installed plugin's own
    `.claude-plugin/plugin.json`. The store is GLOBAL (like pi's); the `--scope` flag carries the
    install scope, the record does not fork.

    **A native marketplace install carries TWO identities.** `canonicalKey` stays the market row's
    key (`mp-…`), which is what the console joins to mark the row installed; the record also stores
    `nativeKey` — the runtime's own `<plugin>@<marketplace>` store key — and discovery excludes both
    spellings. Without it, one `claude plugin install` answers twice: once as the tracked artifact
12. **MCP health is read from the runtime, not inferred from disk.** The on-disk probe (§D8.8)
    proves the config member exists; it cannot prove the server connected. For every MCP host that
    exposes a live surface, the console reads the runtime's own
    `connected | pending | disabled | needs_auth | failed` answer and shows it per server —
    `needs_auth` / `failed` make the row unhealthy even when its config copy is intact, and a healthy
    live answer is displayed rather than left blank. The read is separated from the inventory scan
    (`GET /mcp/runtime`), bounded and read-only. Four hosts answer live (amendment, 2026-11-02):
    opencode v2 (`GET /api/mcp`), grok (`grok mcp doctor --json` — exit 1 means "some server
    failed" while the JSON still arrives), claude (`claude mcp list` health verdicts — the
    vendor-documented `✔ Connected / ! Needs authentication / ✘ Failed to connect` lines, parsed
    TOLERANTLY: only verdict lines become rows, an unrecognized format answers "no live claim"),
    and kimi (`kimi mcp test <name>` per server — the runtime's own loader, exit 0 is the runtime's
    "this server works"; no batch command exists, so the probe enumerates `mcp.json` and runs the
    tests in parallel; amendment 2026-11-03: the SHIPPED v2.4.1 binary has no `mcp` subcommand —
    `kimi --help` lists none and `kimi mcp test` answers `unknown command 'mcp'` — so the first
    test doubles as a capability probe and that answer reads as "no live claim", never one fake
    failure per configured server). A host without a usable surface answers "no live claim", never
    a failure verdict, and the on-disk state stands alone: codex's `mcp list --json` carries only
    the auth dimension, and pi / omp expose no status command at all.
13. **An MCP landing is a per-host CONTRACT, not one entry spelling (amendment, 2026-12).** Eight hosts
    land MCP servers and their configs agree on nothing but "named server": opencode merges an object
    into a config file it already owns, pi and omp each keep a dedicated `mcp.json`, kimi keeps a
    dedicated `mcp.json` with NO env expansion (`literalEnv`), and claude, codex, grok and
    openclaw write through their own CLI (the §D8.13 CLI-materialized landing below). The landing is
    therefore four answers per host — path/container (§D8.2) plus `shape`, `secretRef` and
    `namePattern` — and every one of them was READ from the runtime (its shipped docs, its config
    schema, or the file its own `add` command writes), never inferred from a sibling runtime:

    | host | global · project file | container | entry | secret reference | name grammar |
    | :--- | :--- | :--- | :--- | :--- | :--- |
    | opencode | `opencode.json` · `opencode.json` | `mcp` | `{type, command[], environment, enabled}` | `{env:KEY}` | `^[\w.-]+$` |
    | pi | `~/.pi/agent/mcp.json` · `.pi/mcp.json` | `mcpServers` | `{command, args, env}` | `${KEY}` | `^[A-Za-z0-9_-]+$` (a dot is refused by pi itself) |
    | omp | `~/.omp/agent/mcp.json` · `.omp/mcp.json` | `mcpServers` | `{command, args, env}` | `${KEY}` | `^[A-Za-z0-9_.-]{1,100}$` |

    The evidence behind each cell is the runtime's own artifact, and it is why the row is trusted:
    pi publishes `mcp.json` at the agent dir and its `mcp add` writer stores `{command, args, env}`
    with `${VAR}` left for load-time expansion (`pi mcp add foo.bar` answers `invalid server name`);
    omp's schema (`mcp-schema.json`) names `<agentDir>/mcp.json` and `.omp/mcp.json`, its discovery
    reader opens exactly those, its helper expands `${VAR}` / `${VAR:-default}`, and it has no `mcp`
    CLI verb at all — so for omp the FILE is the write surface, not a fallback.

    Four consequences are enforced in code rather than by convention:
    - the entry is COMPOSED per host (`mcpEntryForLaunch(existing, launch, spec)`), so opencode-only
      vocabulary (`type`, `enabled`, `environment`) can never be grafted onto a runtime that has none
      of it, and a field the operator wrote that we do not own survives an edit;
    - the secret reference is spelled per host (`secretReference`), and BOTH spellings read back as "a
      reference, not a value" — `${KEY}` must never be reported to the console as a stored secret;
    - a name the runtime's own grammar rejects is a PER-TARGET refusal, not a whole-request failure:
      `tools.brave` lands in omp and is refused for pi, and the apply result carries the skipped host
      with its reason (gate 2 still shows the plan before anything is written);
    - both command spellings are READ (`command[]`, and `command` + `args`), so a discovered row
      describes itself identically whichever runtime wrote it.

    **CLI-materialized landings (amendment, 2026-11-02).** A host whose config file is
    RUNTIME-OWNED state — claude's `~/.claude.json` also carries session/user state and is rewritten
    by the runtime itself; codex's and grok's configs are comment-carrying TOML; openclaw's
    `~/.openclaw/openclaw.json` is comment-and-unquoted-key JSON5 whose vendor examples spell
    `mcp: { servers: … }` bare — must never be reserialized by this gateway. Those hosts get a
    FOURTH write surface, the CLI-materialized landing: the adapter declares `mcpSpec.cli`
    (the runtime's own `addArgs` / `removeArgs` grammars, verified from the vendor CLI: `claude mcp
    add-json <name> '<entry>' --scope user|project`, `claude mcp remove`; `codex mcp add <name>
    [--env K=V…] -- <command…>` / `--url`, `codex mcp remove`; `grok mcp add <name> [-e K=V] --
    <command…>` / `--transport http <url> [-H "K: V"]`, `grok mcp remove <name> -s user|project`
    — grok's scope flag sits BEFORE `--`; `openclaw mcp add <name> --command C --arg A… --env K=V…`
    / `--url U --transport streamable-http --header K=V`, always with `--no-probe` because the
    add probes the live server by default and a `${KEY}` secret reference unsatisfied in this shell
    would fail the probe before the entry saves, and `openclaw mcp unset <name>` for the inverse —
    the definition is CENTRAL by vendor design, so the landing is global-only with no project
    grammar), and the writers branch on it:
    - the config file stays a READ surface (JSON for claude, TOML via `@iarna/toml` for codex and
      grok, JSON5 via `json5` for openclaw — a parse, never a write), feeding discovery, the change
      plan (`addedKeys`/`changedKeys`) and the
      edit sheet's pre-image exactly as for a merge landing; openclaw's container key is a DOT PATH
      (`mcp.servers`), resolved by `mcpContainerAt` (read) and `ensureMcpContainer`
      (resolve-or-create) — the flat spellings every other host uses contain no dot, so their
      resolution is unchanged;
    - the plan composes the runtime's own argv at PLAN time (`target.cli`, echoed both as
      `cli.echo` and the shared `echo` key), so a grammar refusal (codex: env values are LITERAL —
      no `${KEY}` expansion, so an unnamed secret is refused; codex remote servers carry no custom
      headers) surfaces at gate 2, not after confirm;
    - apply runs the echoed argv verbatim through the same bounded executor the plugin subprocess
      uses and records the copy `external` (`path` = the `<canonicalKey>#<host>` identity token,
      `contentHash` = the echoed command) — the runtime's store, not a file hash, is the truth;
    - the inverse removal plans op `cli-remove` (a tracked external copy or a discovered row's
      descriptor), checked for presence against the read-only landing file and executed by the
      runtime's own remove verb. Claude's secret references stay `${KEY}` (its `mcp add-json`
      stores the entry verbatim and Claude expands `${VAR}` from its environment); codex has no
      expansion, so an env key without a typed value is refused per target.

## Deferred (not implemented — do not assume)

| Area | State |
| MCP landings for claude / codex / grok / openclaw | SHIPPED as CLI-materialized landings (§D8.13 amendment, 2026-11-02; openclaw added 2026-11-03, the JSON5 variant): the runtime's own `mcp add`/`mcp remove` verbs write, the runtime-owned config file is read-only observation, copies are recorded `external`. kimi SHIPPED as a file-merge landing (its dedicated `mcp.json` is plain JSON, `literalEnv`). Cursor and `dsh` still have no verified MCP surface at all |
| ~~A CLI-materialized MCP landing~~ | built (§D8.13 amendment, 2026-11-02): plan composes the runtime's argv at gate 2, apply spawns it bounded, the copy is `external`, removal is the runtime's own verb (`cli-remove`) |
| Plugin landings beyond the declared write paths (opencode `config`; pi, claude, grok `subprocess`; claude's map record §D8.11; antigravity / factory / kimi manifests; the §D9 marketplace chains of claude, codex, factory, antigravity, opencode, cursor, grok; kimi's web API §D9 amendment) | absent; other hosts refuse |
| npm as a **skill** source | no longer a view source on any axis; `npm:<pkg>` is an install resolver only, and the skill axis answers `unsupported_kind` |
| PulseMCP / mcp.so | no live adapter and no row in the view (measured 410 retired / 404) |
| Sources declared in `config.yaml` | sources are the `common/source-views.ts` `SOURCES` + `registry.ts`; no `harness.sources` config section |
| Write-ahead intent, cross-copy install rollback, manifest advisory lock | not built; the guarantee is "manifest last" + per-copy rollback |
| `shadowed` rollup, `profile` root origin | named in the type unions, no producer |
| Store/trash GC, adopt-an-untracked-directory action, harness export/import, `canonicalKey` alias overrides, name-collision suffix policy | not built (collision = refusal) |
| `dsh` MCP surface | unsupported: no verified MCP surface; the CLI-materialized landing pattern (§D8.13) is the seam a future verified surface would slot into. The plugin surface SHIPPED per profile (2026-11-10, §D2 amendment) |
| A verified inverse package-manager command (`pi uninstall`) | not implemented; the declaration edit is the shipped undo |
| Count parity across skills / MCP / plugins | not a goal: a landing is added only when its path, entry shape, secret-reference syntax and inverse removal are verified; a host without one is hidden by the console's `has*` gates instead of being offered as a refusal-only checkbox |

## Consequences

- Positive: one inventory for three kinds, and drift is detected instead of discovered; the source
  layer is adapters behind one payload shape, so onboarding a marketplace costs one file plus one view
  row, not a page rewrite; identity, trust and the removal ops are stated once and reused everywhere.
- Positive: the removal op keyed on landing shape is what stops "uninstall one plugin" from meaning
  "delete the client's whole configuration" — the failure mode the earlier provenance-keyed design had.
- Negative: capability per (kind × host) is very uneven — MCP on opencode, pi, omp and kimi
  (file merge) plus claude, codex, grok and openclaw (CLI), extensions
  wherever a write path is declared
  (opencode/pi/claude/codex/dsh/cursor/omp/antigravity/factory/kimi/grok/openclaw).
  That is honest, but it means most host rows are read-only for two of the three kinds.
- Negative: a runtime-owned copy removed from the console stops loading but its bytes stay in the
  runtime's store; that is the truth of editing a declaration and the console must keep saying it.
- Negative: no GC means store and trash grow; no export/import means harness intent does not travel
  with an environment (ADR-0007 carries environment state, not this).
- Negative: the manifest is written atomically but not locked. Two writers (desktop + CLI) are
  expected to be the same environment serially; a concurrent second writer can lose a copy record.

## Implementation anchors

- `backend/src/harness/host/hosts.ts` — the host identity table (`HOSTS`: id + label, catalog order).
- `backend/src/harness/host/adapters/` — one file per host (its landing paths, skills roots and
  `extensionDir`, exactly once), the shared `defineHost` rules, the capability interfaces, and the
  registry (`adapterFor`, `skillLocationRoots`, `skillOwner`, `skillRootsFor`).
- `backend/src/harness/host/{manifest,types}.ts` / `backend/src/harness/{types,config-file}.ts` — the
  manifest (no legacy migration), claims, vocabulary, and the shared config read/write discipline.
- `backend/src/harness/host/writers/{skill,mcp,plugin}.ts` — the three write modes and their gates.
- `backend/src/harness/host/{install,registry,inventory,discover,drift,maintenance,ledger,probe,request,scopes}.ts`
  — orchestration, reconciliation, the discovery channel, removal descriptors, trash snapshots, the
  `applies` ledger on the shared event-ring skeleton, and post-apply placement evidence.
- `backend/src/harness/host/resolvers/{github,npm,clawhub,git-marketplace}.ts` — the install
  resolvers; the git-marketplace one serves every operator `mp-<slug>` source.
- `backend/src/harness/host/{mcp-entry,mcp-registry,mcp-edit,mcp-cli}.ts` +
  `common/pypi-source.ts` — the MCP axis: entry validation and the launch grammar, the official
  registry reader, the gated edit path, the in-memory tarball probe that extracts registry-form
  launches, and the PyPI source grammar/probe feeding the `pypi` resolver
  (`host/resolvers/pypi.ts`) and the `kimi-web` writer (`host/writers/kimi-web.ts`).
- `backend/src/harness/{tcp-reach,db-probe}.ts` — the DSN builder's connection test: the
  credential-free TCP dial (any scheme) and the real `pg` / `mysql2` login for the two mainstream
  engines, with verdict codes that separate authentication, database and TLS.
- `backend/src/harness/common/market.ts` — the operator git-marketplace store + probe: snapshot
  history, the format-neutral probe (`ProbeOptions`), browse rows, the federated section merge and
  `toCatalogRow`.
- `backend/src/harness/common/{github,stars,npm-catalog,source-views,marketplace-rescan-scheduler}.ts`
  — repo/tree/tarball reads with pin and caps, on-demand star lookups, the npm identity decision,
  the source-view registration order, and the opt-in rescan timer.
- `backend/src/harness/plugin/adapters/` — one file per harness: `base.ts` (the shared market engine:
  source CRUD, index/federated merge, `install(row)`), `index.ts` (the adapter factory and
  `probeOptionsFor` — the only construction point), `pi-dev.ts` / `pi-github.ts` / `claude.ts` /
  `codex.ts` / `cursor.ts` / `gemini.ts` / `grok.ts` / `antigravity.ts` / `factory.ts` /
  `kimi.ts` / `universal.ts` (each harness's form; pi keeps its official surface and its operator git
  surface in separate files), plus `plugin/catalog.ts` (the harvested JSONL index) and
  `plugin/builtin.ts` (the per-harness built-in view lookup).
- `backend/src/harness/net.ts` — the single failure vocabulary every reader reports in, plus
  `fetchWithRetry` / `MARKET_RETRY` / `OPTIONAL_READ_RETRY`: the one place a read retries, so no
  reader carries its own attempt count, backoff or budget (the optional policy is the shorter one an
  enrichment may use without holding the answer).
- `backend/src/harness/{detail,tree,spi,hash,lang}.ts` — the long-form half of one market
  row (including the README's localized-edition pick), git tree filtering, the source-adapter
  contract, hashing, and script-based language evidence (the shared derived translation service and
  store were extracted to `backend/src/translation/index.ts`).
- `backend/src/routes/harness.ts` — the admin surface (`sources`, `hosts`, `applies`, `inventory`,
  `plan`, `apply`, `browse`, `detail`, `install`), and `backend/src/routes/translation.ts` — the
  shared translation admin surface (`/api/admin/translate*`, `/api/admin/translations*`, with
  `/api/admin/harness/translate*` kept as compatibility aliases), all under the existing
  `/api/admin/*` auth gate.
- `frontend/src/pages/HarnessPage.tsx` — one page per kind, a harness rail where a landing exists, the
  installed/market tabs, per-target install gating, the removal picker, and the market row's native
  detail dialog (README rendered through the shared sanitized markdown map). The tab is part of the
  address (`?tab=market`; `local` stays implicit), so a reload keeps the view the operator was
  reading — and a rail pick carries that query across, because changing runtime is a scope change,
  never a view change: the operator decides which tab they are on.

## Open questions

- Which additional MCP landings are worth verifying next: Cursor (vendor docs). Claude, codex,
  grok and openclaw shipped as CLI-materialized landings and kimi as a file-merge landing
  (§D8.13 amendment, 2026-11-02; openclaw 2026-11-03). Each needs vendor-doc confirmation before
  it enters `HOSTS`.
- Whether a verified `pi uninstall` should be added as an additional op on top of the declaration edit,
  or whether the declaration edit is the wanted contract (it is the only one that cannot delete bytes
  we do not own).
- When the store needs GC, and what a safe referenced-set actually is once imports and rollbacks exist.
- Whether the trust field (`trust`) should stay single-source or grow the cross-source aggregation this
  record deliberately left out. `listedOn` no longer needs the question: it records every surface a row
  was browsed on (D8.6), and only the writer's `trust` claim is still single-valued.

## D9 — Operator git-marketplace sources (amendment, 2026-10-30)

Any GitHub repository the operator names becomes a browse/install source with **no code change**:
`<ocrHome>/harness/plugin-market.json` is the config — one `mp-<slug>` adapter instance per entry
bucketed per harness (`{ "shared": [...], "<harness>": [...] }`, amendment 2026-11-01): the bucket
IS the scope, so the record itself carries no `harness` field. `skill-market.json` and
`mcp-market.json`, same directory, each hold ONE `shared` bucket: a skill is global by definition,
and an MCP source names a package whose launch is the same in every runtime — only the landing
file differs, so a harness key there would be a lie. `slug` stays one identity across all THREE
files.
`marketplace.json` catalog format has become the industry's converging
distribution shape (grok, Goose, omp all read it or a clone), while the CONTENT under
it has already converged on one primitive: `SKILL.md`.

**Recognition (the probe).** One probe at add-time and on each rescan: repo meta + HEAD commit +
git tree. A recognized manifest (`.claude-plugin/marketplace.json` and its grok / Goose
clones, one parser) narrows the scan to the author's declared relative-path source directories;
external manifest sources (`git-subdir`, `url`, `npm`, …) are REPORTED, not resolved — phase one
does not follow them. No manifest (or an unparseable one — a broken file is not a manifest) falls
back to a whole-tree `SKILL.md` scan. Rows are capped (30) and deduped by basename, shortest path
first: generated mirrors (an `.openclaw/skills/` copy of `skills/`) never surface as second rows.

**Format ownership (amendment, 2026-10-31).** The marketplace FORMAT is not the base engine's
business. Claude is the only vendor with a STANDARD catalog: the converged `marketplace.json`
(`plugins[].source` are REPO-RELATIVE paths), parsed once in `plugin/claude.ts`
(`parseClaudeMarketplace` / `CLAUDE_CATALOG`). Two more vendor formats are parsed only because the
install command REQUIRES a specific file: Gemini CLI's root `gemini-extension.json` and Pi's layer
`package.json` (`PluginManifestReader` — `file`, optional `atRoot`, `base: 'layer' | 'repo'`).
Kimi Code gained a fourth reader (amendment, 2026-11-01, vendor docs verified): its CANONICAL
manifest is a root `kimi.plugin.json` — the layout the vendor docs' own example plugin ships, with
no `.kimi-plugin/` directory at all. `kimi.ts` reads it vendor-specifically (name/description; the
id is validated against the vendor's documented grammar, so a manifest that could never install is
not a manifest), and the vendor's documented precedence makes the root manifest win over the
`.kimi-plugin/` directory when both exist. Every remaining harness is **directory-keyed**: vendor
manifests inside `.codex-plugin/`, `.cursor-plugin/`, `.antigravity-plugin/`, … are not
standardized and are never parsed through a shared schema.
support signal: one plugin row named after the repository, sourced at the repository root. The base
`PluginMarketAdapter` supplies no hook and answers from a bare `SKILL.md` scan; `marketplace.json`
is not pi's format, so there is no abstract "shape" registry to keep in sync.

**Clone directories belong to their harness.** The same format appears under per-runtime
directories, and each is claimed by its owning adapter, which reuses Claude's parser: `claude.ts`
→ `.claude-plugin/marketplace.json`, `grok.ts` → `.grok-plugin/marketplace.json`,
`factory.ts` → `.factory-plugin/marketplace.json`,
`universal.ts` (the AGENTS/Goose convention) → `.agents/plugins/marketplace.json`. A harness with no
catalog file is directory-keyed instead (codex, cursor, antigravity, and the catalog-less
fallback of factory/grok; kimi joins this group only as the FALLBACK beneath its root
manifest); its vendor JSON is not parsed generically. A Claude source never
reads grok's own directory and vice versa; the parser is shared, the DIRECTORY is not. ONE
exception, vendor-verified: Grok accepts the `.claude-plugin/` equivalents of its own form (user
guide, "Skills, Plugins & Marketplaces"), so `allHostProbes()` emits a second grok probe pinned to
claude's directory — a claude-form repository is DETECTED for grok too, and grok-native repos
still claim `.grok-plugin/` first.

**Extension layer (amendment, 2026-10-31).** Repositories that serve several runtimes ship one form
per runtime (`pi-extension/`, `.claude-plugin/`, `.codex-plugin/`, …). A source MAY pin
`extensionDir` — a repo-relative directory, validated against a narrow grammar (no absolute paths,
drive letters, backslashes or `..`). When pinned, the probe refuses to look outside it: a missing
directory is `missing_dir`, never a silent whole-repo scan; for a Claude-format source the manifest
search is `<layer>/marketplace.json` only. When no catalog is found, the harness's OWN hook
describes the source: a layer-based manifest (pi's `package.json`) makes the layer itself the one
plugin row; a directory-keyed harness (codex, cursor, antigravity) makes the DIRECTORY's
existence the plugin, one row named after the repository; a root manifest (gemini-cli
`gemini-extension.json`, kimi `kimi.plugin.json`, and dsh's `package.json` declaring `dsh.bundle`
— the ONE manifest a probe verifies by CONTENT, because every JavaScript repository ships a
`package.json`, so presence alone would claim dsh support for every JS repository) needs no layer
at all. Directory and root manifest are a UNION, not a fallback chain: a host may publish both
(kimi's canonical `kimi.plugin.json` with `.kimi-plugin/` as the fallback, openclaw's
`openclaw.plugin.json` beside `.openclaw/`), and either one is its form. Each host adapter declares the
ecosystem default (`extensionDir` in `harness/host/adapters/<host>.ts`), and the probe APPLIES it
when the source pins none: the scan is the harness's own form directory (`.claude-plugin/`,
`.codex-plugin/`, `.cursor-plugin/`, `.factory-plugin/`, `.kimi-plugin/`,
`.antigravity-plugin/`, `pi-extension/`, …), not the whole repository. An explicit
`extensionDir` still wins; a default directory the repository does not publish degrades to the
bare `SKILL.md` tree instead of failing, and the effective layer is recorded in the snapshot. The
console also advertises the default via `GET .../sources` and pre-fills the dialog, so the operator
can see and override it.

**Containment and provenance.** An `mp-<slug>` adapter resolves ONLY its configured repository and
ONLY `#<skill-dir>`-pinned refs — the market rows carry the pins, a bare ref would guess. The
resolve delegates to the github adapter (tarball, caps, commit pin) and REWRITES the canonicalKey
to `mp-<slug>:<repo>#<dir>`, so a manifest record always names the surface the operator actually
browsed, never a `github:` key that would weld every marketplace onto the built-in source.

**What is deliberately NOT installed.** Per-harness adapter forms — hooks (executable JS),
OpenCode runtime plugins, slash commands, rules files, private git-loaded plugins — are counted
in the snapshot (`authorAdapters`, `unsupported`) and never enter a payload. Skills and MCP are
the kinds this domain installs; rules and command forms need their own decision before they ever
become rows. Git-loaded plugins (pi's `git:` install of an unpublished repo JS) are a recorded
non-goal: npm-published plugins are already covered by the npm source, and executing
repository-resident code from an operator-added list is a trust-boundary change that deserves its
own ADR.

**Rescan (opt-in).** Per source: `rescan.enabled` (default false) + `intervalMs` (clamped 1 min –
30 days; default 1 day). One process timer ticks due sources, appends a bounded snapshot history
(20, deduped on sha+rows), and diffs rows/pin against the previous snapshot. A rescan REPORTS
additions/removals — it never rewrites installed copies; upgrades still go through the install
route and its gates. The snapshot also carries repo-level stars and `pushedAt` (same API response,
free): source-level metadata, never stamped onto rows — a row claims no popularity signal its
source did not state (§D6).

**Bidirectional sync with the runtime's own environment (amendment, 2026-10-31).** Registering or
removing an entry also mirrors it into the owning harness's native marketplace list
(`syncMarketplaceToHost` / `removeMarketplaceFromHost`): the OCR store is the identity, and the
runtime's config is a materialized projection. `POST /api/admin/harness/plugins/:harness/sources/sync`
runs the full round trip for ONE harness — discover the marketplaces already configured there,
import those this store does not hold yet (probe-first, same slug rules), then push every enabled
entry back. Failures are reported per host in `synced[]` with the command and the error, never
swallowed; `discovered` / `imported` name what came in. There are no GLOBAL sync/discovery verbs.

**Browse.** Custom sources ride the standard `/sources` + `/browse` contract: rows render as
MarketItems keyed `mp-<slug>:<repo>#<dir>`, the only declared sort is `name` (a local filter+page
over the snapshot — a stale snapshot answers; the rescan loop owns freshness), and installs go
through the ordinary install route, writer source first, `listedOn` unchanged.

**Maintenance verbs live per harness (amendment, 2026-12).** The global CRUD routes
(`POST/PATCH/DELETE /api/admin/harness/marketplaces*`, `rescan`, `snapshots`) are REMOVED — a
standalone global management page taught an ownership the store does not have. Registration and
removal moved onto the per-harness plugin-market surface (§D10/§D11):
`POST /api/admin/harness/plugins/:harness/sources {url, extensionDir?}` (probe-first, the slug is
DERIVED from the repo — `mp-<repo>`; a second layer of the SAME repo suffixes the directory token,
`mp-<repo>-<layer>`, while re-registering the same (repo, layer) pair answers 409),
`POST .../sources/check {url, extensionDir?}` (the operator's dry-run before add; reports
skill/MCP/plugin counts, writes nothing), `DELETE .../sources/:slug` (404 on unknown harness or slug).
`GET /api/admin/harness/sources` stays as a read-only view (built-ins + `mp-` chips) with no
mutation verbs. Unknown or non-github targets answer 400; unknown harness 404.

The duplicate answer is **store-wide, never per tab** (amendment, 2026-11-01): a slug IS the
`mp-<slug>` sourceId the registry resolves without a harness (`host/registry.ts`) and the skill
axis addresses entries by, so a twin entry under another harness would answer one identity twice.
Per-harness isolation governs what each tab LISTS, owns and syncs; it never widens identity. Two
answers follow from that:

- **The repository is already carried by ANOTHER harness** — the operator adding it from this tab
  means "I want my own source here", so the plugin route registers a SECOND, harness-scoped entry
  instead of dead-ending: the slug takes the harness as its disambiguating token
  (`mp-<repo>-<harness>`, `resolveScopedSlug`), the probe runs unpinned so the row content is the
  repository's own forms, and `entry.harness` keeps the entry out of the sibling's tab, index and
  host. The two sources are enabled, rescanned, synced and removed independently
  (`registered 'o/r' for opencode as 'mp-r-opencode'`); the sibling entry is never mutated.
- **Any other collision** (this harness already holds the repository, the entry is shared, or a
  different repository owns the basename) answers 409 and NAMES the holding entry's pin and layer
  (`'o/r' is already configured as 'r' for claude (layer .claude-plugin)`), because the acting tab
  lists only its own scope and would otherwise look empty while refusing the add.

Answers are machine-readable, never English prose only: registration and check outcomes carry a
closed `reason` plus `params` (`registered`, `registered_scoped`, `already_configured`,
`slug_taken`, `no_form`, `no_skill`, `not_a_repo`, `invalid_source`, `invalid_layer`,
`probe_failed`), and `message` stays the English fallback for logs, the CLI and raw API consumers.
The console renders its own localized copy from `reason` + `params` (repo UI-text rule). A new
outcome must name a reason in the same commit as its i18n key; echoing `message` at the operator
is a bug.

**Package sources on the MCP axis (amendment, 2026-11-01).** The console's MCP market now has its
own Sources drawer, and its "source type" is the PACKAGE ECOSYSTEM, not a launch shape: `npm` and
`pypi`. `stdio` is a transport a package launches into, never a source type — a source answers
"which registry do I read", and the launcher follows from the ecosystem (`npx -y <pkg@ver>` /
`bunx` for npm, `uvx <pkg>==<ver>` for PyPI). The MCP axis lives in its OWN file,
`<ocrHome>/harness/mcp-market.json`, with ONE `shared` bucket: a package source is a registry
read, and the launch it resolves is the same command in every runtime — only the landing config
differs. Pinning the source to the drawer that created it would hide it from sibling MCP tabs and
make a second add answer a false duplicate (`already_configured`), so `harness` is never set on
this axis. `slug` stays one `mp-` identity for the whole store; legacy per-harness buckets are
read as shared and flattened on the next mutation.

- **A shared source still installs per landing.** Sharing the catalogue does not fan an install
  out: the market row installs into the page's pinned host (§D11, 2026-12), and only hosts with a
  verified MCP landing (`opencode`, `pi`, `omp`, `claude`, `codex`, `kimi`, `grok`, `openclaw`) list the source at all. The source view therefore
  reports that landing set as its `hosts` claim, never the snapshot's (a package probe detects no
  forms and records `hosts: []`).

- **One source = one package.** No npm `@scope/*` and no PyPI namespace: a package registry is
  not a curated server list, so listing a namespace would present non-servers as servers. A scope
  input answers `invalid_source` at check and add time.
- **A git repository is refused on the MCP axis** (check and add): `invalid_source` with a pointer
  to the plugin axis. A repository is not an install handle there, and a silent registration
  would create a plugin-axis entry the MCP tab can never list.
- **The version is resolved at install, never frozen into the source.** The entry stores the bare
  package name (`repo`), the snapshot records the version seen at probe time as information only,
  and the install handle (`npm:<pkg>` / `pypi:<pkg>`) resolves through the registry adapter on
  every install. `pypi` resolves to a `uvx` launch pinned to the concrete release plus
  `pin: {pypi:{version}}` (`host/resolvers/pypi.ts`), mirroring npm's `npx -y <spec>` + integrity.
  A reference carrying a version or extra (`name==1.0`, `name[cli]`) is not a source.
- **The installed entry key is DERIVED from the package identity, never taken from it.** A host
  config entry is an object key, and every verified host grammar refuses a scoped npm name
  (`@bytebase/dbhub`: `@` and `/`; pi also refuses a dot), so using the registry name raw makes a
  fully resolvable install answer `invalid server name` on every landing. `mcpServerNameFromPackage`
  (`host/mcp-entry.ts`) derives it with the INTERSECTION grammar (`[A-Za-z0-9_-]`, 100 characters —
  omp's schema bound) and keeps the scope (`@scope/name` → `scope-name`, so two scopes' packages can
  never collide on one member). The registry identity stays in `canonicalKey` and in the market
  row's `name`; the row also carries the derived `serverName`, which is what the console's read-only
  name field shows — the sheet must never promise a key the landing refuses.
- **Axis isolation is enforced in code, not by convention.** The plugin harvest skips `axis:
  'mcp'` entries (`plugin/catalog.ts`), and marketplace sync/removal refuses to run a native
  `marketplace add|remove` for one (`host/marketplace-sync.ts`): an MCP source writes a server
  config, and registering its package as a plugin marketplace would be a lie the runtime acts on.
  `dueMarketplaceEntries` likewise excludes package sources from the git rescan scheduler — their
  freshness is the registry read the source's own rescan route performs.

## D10 — The plugin market: per-harness adapters over a two-tier catalog (amendment, 2026-10-30)

**One file per harness, one adapter chain per harness.** Each harness's market lives in its OWN
file under `harness/plugin/adapters/` (`pi-dev.ts`, `pi-github.ts`, `claude.ts`, `codex.ts`,
`cursor.ts`, `gemini.ts`, `grok.ts`, `antigravity.ts`, `factory.ts`, `kimi.ts`,
`universal.ts`, `dsh.ts`, `omp.ts`): pi keeps its two surfaces apart — `pi-dev.ts` holds the live official catalog and
`PiDevPluginMarketAdapter`, `pi-github.ts` holds `PiGithubPluginMarketAdapter` and the git probe.
Claude's catalog parser lives in `claude.ts`; Pi's package, Gemini's and Kimi's root manifests, and
dsh's content-verified `package.json` (`dsh.bundle`) live in their own files — a directory is never
invented for a form that is a manifest; every other harness is directory-keyed and never parses
vendor JSON. Each harness
file claims only its identity and directory (declared by its host adapter). Shared engine:
`PiPluginMarketAdapter extends BasePluginMarketAdapter`. No harness-specific behavior outside its
files. The base engine is deliberately FORMAT-NEUTRAL: it owns source CRUD, the index/federated
merge and the `install(row)` translation, while a concrete adapter overrides `probeOptions()` only
to add its own hook (claude → `CLAUDE_PROBE_OPTIONS`; codex → `CODEX_PROBE_OPTIONS`; gemini-cli →
`GEMINI_PROBE_OPTIONS`; dsh → `DSH_PROBE_OPTIONS` (a content-verified root `package.json`); pi's git
variant → its `package.json` manifest reader).
`BasePluginMarketAdapter` owns `sources()` + `search()` + `checkSource()` +
`registerSource()`/`unregisterSource()` + `install(row)`.

There is deliberately NO `supported()` predicate: the adapter's existence IS the
support declaration — an instance is only created for a served harness, the landing check happens
at install time, and row-level compatibility travels on `CatalogRow.hosts[]`.

**Two tiers, bounded vs unbounded.**

- **Index tier** — bounded sources (operator git marketplaces via their snapshots, curated static
  registries) harvested into `<ocrHome>/harness/catalog/<harness>/index.jsonl` (JSONL, replaced
  wholesale per harvest, cap 2000 rows per harness, over-cap drops whole newest sources first).
  Browse/search/sort/paginate are local: no upstream request, offline-capable, snapshot-backed.
  Harvest is a READ over snapshots — registering a source probes once (the only hard network
  dependency), afterwards GitHub outages cannot blank the page; a failed rescan keeps serving the
  old snapshot with its age on the label.
- **Federated tier** — unbounded live directories (pi.dev, the curated OpenCode plugin lists).
  Rows are NEVER materialized. Each answer carries its own `total`/`totalExact`.

**Adapter owns the order; the facade merges by the same key.** The facade NEVER re-sorts federated
pages — a page-local re-sort of independently paged sources cannot produce a global order, and the
pagination it implies is false. Since no federated plugin source can serve `name`/`stars`/`updated`
pages (their native orders are downloads / catalog position), the merged, sorted `rows` of a
catalog page are index-tier only; every federated source's query answer travels as its own labeled
`CatalogSection` in the source's native order with its own total. The console does not interleave
rows it cannot co-order. `stars` sorting includes only sources whose star count is a real GitHub
number; sources without one are excluded from that order and the exclusion is stated.

**Honest counts.** There is no separate `count()` method — every `search` response carries
`total?` + `totalExact`, taken from what the upstream itself states. A source that cannot count
answers a lower bound (`5000+`); the facade never synthesizes a grand total across sources.

**Rows.** Plugin kind ONLY — skills and MCPs keep their own axes (a source that carries all three
reports all three in its probe; the catalog sells one kind and links to the others). Dedup keys:
`npm:<pkg>` for npm-backed rows, `mp-<slug>:<repo>#<source>` for git rows. `surfaces[]` records
every source a row was seen on; `hosts[]` is the source's declared compatibility, and the console
dims (never hides) rows not declared for the open harness.

**Five boundaries.** (1) registration accepts github.com URLs only; (2) the mp resolver's
containment fence (`#dir` pins, no bare refs) — never guessed; (3) size caps (30 rows/source,
8 MiB / 200 files tarballs, 2000 rows/harness index); (4) harvest: only index-tier sources land on
disk, federated answers stay ephemeral; (5) query: per-source 8 s timeout and the whole page
degrades per section, never wholesale — a timed-out source shows as a note.

**Install.** `install(row)` delegates to the ordinary install orchestrator (resolve → payload →
writer → manifest) with the adapter's own harness as the single host — a plugin takes exactly ONE
host, its identity includes it (§D5); `surfaces` minus the writing source travel as `listedOn`
(§D9). Nothing here bypasses the gates.

**Dual-axis adapters (amendment, 2026-12).** The market splits along the same axis split as the
rest of the domain: the HOST axis (`harness/host/`) owns every install; the MARKET axis
(`harness/plugin/`) owns discovery only — `install(row)` is a translation step that funnels into
the host route with gate-3 discipline intact. `plugin/adapters/index.ts` (`createPluginAdapter`) is
the only construction point;
`claude` gets the declarative landing (container shape, `specPrefix`, subprocess args), `pi` the
sibling-id catalog, everything else the generic adapter.

**The sources view is honest about contributors.** `GET .../sources` answers the index-tier
sources of THIS harness's catalog — and the index harvest lists only sources that contributed
rows to that harness. A skills-only git repo appears on the skill axis's view, not on a plugin
axis that gained nothing: a chip that names a source with zero rows would claim a tier the
harvest never wrote.

**Mutation re-harvests everyone — except a layer-pinned source.** The source store is global (one
identity namespace across `plugin-market.json` and `skill-market.json`), so
`registerSource`/`unregisterSource` — and the rescan scheduler after a probe — re-harvest the index
of EVERY served harness. The harvest itself stays scope-honest: a source's catalog only carries a
row for a harness its snapshot detected (§D9 amendment), so a `pi-extension` source never teaches a
claude tab to install it, and a per-harness-pinned entry never reaches a sibling's index. A stale
sibling tab would teach a per-harness model the store does not have; the harvest is a local read
over snapshots — cheap by construction.

**Wiring.** `backend/src/harness/plugin/` (per-harness adapter files over the shared engine), the
shared market core in `backend/src/harness/common/market.ts` (row contract, browse cache/dispatch,
operator source store + probe, stars, npm identity), the host axis in `backend/src/harness/host/`;
routes under `/api/admin/harness/plugins/:harness/{catalog,sources,sources/check,sources/:slug,install}`
(§D11); the console renders it as the `plugin` tab of `HarnessPage` (`/harness/plugins` routes back to
that page, not to a standalone market). Each built-in directory declares its
source view + browse function in its own adapter (`skill/clawhub.ts`, `plugin/pi-dev.ts`);
`harness/common/source-views.ts` only states their order.

## D11 — The console market surface: per-harness tabs, a sources dialog, one shared store (amendment, 2026-12)

**No standalone marketplace page.** The dedicated Marketplaces page and its nav entry are
REMOVED. Source maintenance lives where the sources are consumed: the harness page's market tab.
`/harness/plugins` and `/harness/plugins/:harness` route back to `HarnessPage kind="plugin"` —
the plugin market is a TAB of the harness page, not a separate destination. The nav label is
"Plugin Management".

**One dialog, one axis at a time — kind-isolated, scope-isolated and route-isolated.** The sources
dialog (`HarnessSourcesDrawer`) opens from the market tab of a harness page — the skill and plugin
tabs alike, and the MCP tab of a harness that has a verified landing. Each axis owns BOTH its
registry and its maintenance route: plugins and MCP sources are maintained through
`/plugins/:harness/sources*` (the path names the tab that opened the drawer), while the skill axis
has a GLOBAL surface with no `:harness` — `GET/POST/PATCH/DELETE
/api/admin/harness/skills/sources*`. Contents follow the same split: a route lists only its own
registry's built-ins (`SKILL_VIEWS`, `MCP_DEFAULT_VIEWS`, `PLUGIN_DEFAULT_VIEWS`) plus the
operator entries whose snapshot carries that kind. SKILLS are GLOBAL: ClawHub and skills.sh serve
every harness alike, and a skill source is registered with NO harness scope, so the same list appears on every
harness page and its snapshot lives in the global snapshot path. MCP PACKAGE SOURCES are GLOBAL
too: one `shared` bucket, the same list on every MCP-capable page, one global snapshot — the
landing set (`opencode`, `pi`, `omp`, `claude`, `codex`, `kimi`, `grok`, `openclaw`) is the source's only host claim. PLUGIN is PER-HARNESS: a
plugin is installed into a specific runtime, so its BUILT-INS (their `hosts` claim) and ROWS are
narrowed to the page's harness. A newly registered plugin entry pins to the tab that added it by
default (§D10, 2026-11-01); the dialog offers its share opt-in only when a check detected several
supporting harnesses, and a legacy shared plugin entry lists on a tab only when its snapshot
recorded that harness's form.

**Support is detected, not declared.** The dialog carries three fields — source type
(GitHub | npm), the repository (or package/scope), and the harnesses the entry supports, which the
console REPORTS after a probe and never asks the operator to choose. The old extension-directory
input is gone from the UI: `extensionDir` stays a backend/probe parameter (a pinned layer keeps its
historical per-harness scope and strict `missing_dir`), but the dialog always probes one repository
against EVERY served harness's form and records the detected set on the snapshot (`hosts`).
Nothing detected is recorded as an EMPTY set, never as the first served harness: an empty `hosts`
says the repository publishes no form (the console renders it as `none`), where a borrowed host
would claim a form the repository never published. Catalog-keyed hosts are detected by their form
DIRECTORY: universal by `.agents/plugins/` (the shared AGENTS convention's `marketplace.json`), omp
by `.omp-plugin/` with a second probe on `.claude-plugin/` — the fallback its authoring guide
documents.
Re-registering the same repo under another layer still derives a second slug
(`mp-<repo>-<layer>`).

**Operator input is forgiving, the stored identity is not.** The repository field accepts a full
URL, a `github.com/owner/repo` reference, a `git@github.com:owner/repo.git` clone line, npm's
`github:owner/repo`, or the bare `owner/repo` pair — ONE parser (`githubRepoFromInput` in
`harness/common/market.ts`) normalizes every spelling for the skill axis and the plugin adapters
alike, so the two axes cannot drift apart. A path BELOW the repository stays refused: that is what
`extensionDir` names, and silently dropping it would register a different layer than the one the
operator pasted.

**The dialog states the scope.** The store behind the dialog is GLOBAL — one identity namespace,
`mp-` ids shared by every served harness. `plugin-market.json` buckets entries per harness (a
`shared` bucket remains as the store for opted-in and pre-amendment entries); `skill-market.json`
and `mcp-market.json` are one shared bucket each. The dialog's subtitle says so; every mutation
re-harvests all served harnesses' indexes (§D10), and a listed plugin source is always either
THIS harness's own entry or a shared entry whose snapshot detected this harness's form. An MCP
source lists on every MCP-capable tab, because the landing table — not the snapshot — answers its
host claim.

**Resolver vs chip.** npm and github remain INSTALL RESOLVERS on the host axis (an `npm:` row
must resolve somewhere), but the npm BROWSING chip is not on the plugin axis — the plugin axis
browses pi-dev (federated) plus operator git sources; the skill axis keeps its chips. A source's
`kinds` declaration in the source's own adapter view (composed by `harness/common/source-views.ts`) is the single word on which axis a
browsing chip appears on.

**Wiring.** `frontend/src/components/HarnessSourcesDrawer.tsx`; opened from `HarnessPage`'s
market tab with the tab's kind; API client mirrors the per-harness route shape 1:1. The
deprecated global client functions and the `MarketplacesPage` were deleted with their i18n keys
in the same commit.

**Manual MCP add is a harness-page surface (amendment, 2026-11-01).** A harness whose adapter
implements the MCP landing (`hasMcp`) offers **Add MCP** on its installed tab: a stdio launch (command,
args, env key NAMES) or a remote-URL launch (url, header names plus an optional literal value). It rides the SAME `manualPayload`
branch and gate 2 as a market row — the first request writes nothing and returns the merge plan
(file, container, and the exact added/changed keys), the second re-sends with `confirm`; env/header key
NAMES are the default and a value is only written when the operator types one in the registry-driven
form (gate 4, amended 2026-11-01). Both remote transports (`http`, `sse`) materialize
through the host adapter's remote shape; opencode writes `{type: 'remote', url, headers}` and does
not distinguish them. This exposes the manual escape hatch in the console — it does not open a browse
directory (`MCP_DEFAULT_VIEWS` stays empty until the npm MCP source lands).

**Editing an existing MCP server (amendment, 2026-11-01).** The same harness page edits any server its
installed tab lists — an OCR-installed `tracked` copy or a row the scan read from the runtime's own config.
`GET /api/admin/harness/mcp/entry` reads the entry back as a launch (`command`/`args` plus env key
NAMES, or `url` plus header key NAMES; values never travel) and reports `setKeys` — the keys whose
stored value is not a bare `{env:KEY}` reference (a literal or `{file:...}`) — so the form can show
"already set" without receiving the value. `POST /api/admin/harness/mcp/edit` composes the next entry
from the current one, preserving unknown fields (`timeout`, `enabled`, …) and every existing
env/header VALUE whose key survives, and drops the fields of the other shape on a stdio ⇄ remote
switch. Gate 2 is unchanged: without `confirm` the route answers `confirm_required` with the exact
file, container and overwritten key and writes nothing; an identical entry answers `changed: false`
with no plan and no write. The name is an EXISTING key, so it is read-only — renaming is delete + add.
A tracked copy's manifest hash is updated with the file, so an edit does not surface as a dirty copy; a
discovered entry writes only the runtime's config and never creates a manifest record. A config
claimed by another environment is refused (`foreign`), matching removal; an unclaimed runtime config
is editable, because observation is not ownership.

**MCP parameters are launch arguments discovered from the registry and the package itself (amendment,
2026-11-01).** The Add/Edit MCP sheet no longer starts with a command line to transcribe, and it keeps
ONE table: the launch arguments. `GET /api/admin/harness/mcp/registry?q=…` asks the official MCP
Registry for the server's own `server.json` (the registry's `Input` and `Argument` declarations: name,
description, `format`, `isRequired`, `isSecret`, `default`, `choices`), and the console renders one
typed control per declared parameter — a plain text field for the value (a secret is never masked:
the same text is already visible in the launch line), a numeric keypad for a number, a `Combobox` when
the registry publishes `choices`, and a structured DSN builder for a `dsn` format — instead of a
free-text args textarea. The answer is
normalized and capped (`searchMcpRegistry`: `version=latest`, npm-only package shapes, ≤20 candidates,
≤64 inputs, ≤32 arguments, ≤2 MB body, 15 s timeout) before it reaches the UI; malformed entries are
dropped, never repaired (gate 5). Nothing is written by the lookup.

Registry declarations alone are often too thin to build a launch. The official DBHub record declares no
`runtimeArguments` at any version — only environment variables — so it cannot offer
`--transport` / `--port` / `--dsn`. `GET /api/admin/harness/mcp/cli?pkg=…&registry=…` fills that gap:
it resolves the published package, downloads its archive into memory and scans the shipped source for
the flags the package's own parser reads. `registry=npm` (the default, used by `npx` / `bunx`) reads
the tarball and scans JavaScript (`args.<name>`, `args["<name>"]`, a literal `'--name'`,
`requireFlagValue("<name>"…`); `registry=pypi` (used by `uvx`) reads the PyPI source archive — sdist
first, wheel as the fallback — and scans Python (`add_argument("--name"`,
`click.option("--name"`, `Option("--name"`). Each flag comes back with an example value, enumerated
`choices`, number/secret/required hints, a `dsn` format for a connection-string name (`dsn`,
`connection-string`, `database-url`, …), and the environment name the package falls back to
(`process.env` or `os.environ`). The package is never executed and nothing is written, so the probe
needs no confirmation gate; the download is capped (20 s, ≤2 MB metadata, ≤25 MB archive, ≤64 options,
≤8 MB of source) and a package that hides its flags behind an interpreter simply yields fewer options.

Detection is explicit — the operator presses **Detect**; one match
applies immediately, several wait for a picker, and switching the picker re-probes the package it
switches to. A query that is itself a package spec is probed even when the registry has no record; when
no runner has been chosen yet, an npm miss is retried on PyPI, so a bare uvx name still resolves. The
source box itself is read-only whenever the launch already names a package — the probe reads that
package, and switching sources means editing the launch, not retyping a second truth here.
Applying a candidate fills the draft: `npx -y <package>@<version>` (the registry's `version`, else
`@latest`), every fixed `runtimeArguments` / `packageArguments` value in registry order, and the
declared inputs. A remote-only registry entry (`server.remotes`) fills the URL and header inputs
instead. Arguments the registry leaves to the operator (a `valueHint` with no value) render as their
own rows and are re-emitted into the argv once checked. A fetch MERGES into the open table — a
matching name keeps the value already typed, new rows append (required declarations first), and
hand-added rows stay put. Every row carries a **Use** checkbox in the leading column that decides
whether it is written into the launch line: a discovered flag is a suggestion and starts unchecked,
while a row parsed from the existing command, a declared default, a required declaration or a
hand-added row starts checked. Checking a row writes it even before it has a value (a bare switch);
unchecking leaves it under `Candidate parameters` with its value intact, and `Clear candidates` drops
only the unchecked, non-required rows. The required tag next to the description is declaration
metadata — registry declarations and Python `required=True` preset it, an npm package's parser
usually carries none — and no longer decides the grouping. The probe still reports `secret` as
knowledge, but it never masks the value column.

**A `dsn`-format flag renders a structured DSN builder (amendment, 2026-12).** The CLI probe
classifies a connection-string flag by name (`--dsn`, `--connection-string`, `--database-url`, …)
as `format: 'dsn'` — the registry's own `Input`/`Argument` `format` stays its four official values
(`string`/`number`/`boolean`/`filepath`), so `dsn` only arrives via the probe. The console renders a
builder instead of the plain text field: the operator edits driver / host / port / database / user /
password / a key=value parameter list, and the console serializes one URL-style
`scheme://[user[:pass]@]host[:port][/db]?k=v` string back into the argv (the value still round-trips
as one quoted token through `mcp-args`). The compact cell shows a masked summary so the credential is
not legible at a glance; the builder edits the password as plain text (a secret is never masked on
open). A value the builder cannot parse — an ODBC `DSN=;UID=;PWD=` string, a `file:` path with no
`//` — opens a raw textarea fallback instead, and the operator can switch between the two; the
probe's `secret` knowledge is unaffected (a `dsn` flag is already secret by name, but
`connection-string` / `database-url` are not re-tagged).

**The builder can test a connection, and for the two mainstream engines the test is a real login
(amendment, 2026-11).** A string cannot show the operator whether the endpoint answers, and a TCP
answer cannot tell a wrong password from a missing database. So the dialog's **Test connection**
has two tiers, both read-only against the target and neither writing config nor running the MCP
package:

- **PostgreSQL (`postgres` / `postgresql`) and MySQL/MariaDB (`mysql` / `mariadb`)** are tested by
  logging in with the operator's own values through `pg` / `mysql2` and running `select 1` / `ping`.
  The answer is a verdict code — `ok`, `auth_failed`, `database_missing`, `tls_failed`,
  `unsupported_auth`, `refused`, `timeout`, `unreachable`, `error` — plus the driver's own failure
  text, so a wrong password is never reported as a wrong port. `sslmode` (MySQL also spells it
  `ssl-mode`) maps to the engine's policy: `disable` / `allow` / `prefer` / `require` /
  `verify-ca` / `verify-full`; an absent mode means `prefer`, and only "the server offers no TLS"
  falls back to plaintext — a certificate error is never downgraded.
- **Every other scheme** keeps the derived `host:port` TCP dial from `tcp-reach.ts`, which proves
  reachability and nothing about credentials, and reports that limitation verbatim. No protocol
  knowledge is invented for an engine the console does not speak.

`POST /api/admin/harness/mcp/dsn-probe` carries the structured fields (driver / host / port / user /
password / database / params) — never the raw string — for this one request. The credential therefore
enters the gateway: the route sits inside the admin auth + CSRF gate, the value is used only for the
handshake, is never logged, never echoed in the answer, and the driver's failure text (which does not
contain the password) is all that returns. An absent port is filled from a per-driver default table
for the test only; the saved value stays port-less. A verified test is still not the final authority
on the MCP server: the runtime's own status after install (§D8.12) answers whether the server
connected with that DSN.

**The stdio sheet has two editing shapes, and Custom is the default.** Custom writes the executable and
its arguments directly — the shape the runtime stores — while Advanced is only a helper over the same
table: it composes the command line from a runner and a package spec (`npx` always gets `-y`). The two
segments are labelled "editing" rather than "mode" because the transport already owns that word.
Applying a candidate never flips the chosen shape: a custom draft receives the composed command line
instead of the runner/package pair.

**Environment variables are not part of this form.** Registry `environmentVariables` are deliberately
not merged: the sheet has no environment editor, the edit read still reports only env key NAMES and
`setKeys`, and `POST /api/admin/harness/mcp/edit` preserves every existing `environment` value whose
key survives. The write-through `envValues` path therefore stays an API capability that this console
form does not drive. The free-form textareas remain as the advanced view when no schema is applied,
so a server the Registry does not publish is still installable.

**Remote headers ARE name/value rows (amendment, 2026-11-02).** A remote entry's whole launch surface
is the URL plus its `headers`, so the sheet edits them as rows instead of a name list. The registry's
`remotes[].transport.headers` prefill the names (with `required` / `secret` / description and a
pinned or default value), and `setKeys` from the edit read marks a key whose stored value is a literal
or `{file:...}` as "already set". A row's value is written through the same `headerValues` map the
stdio form uses for `envValues`: a typed value wins, a blank field keeps the stored value when the key
survives, and a newly named key materializes the host's own reference via `referenceMap`
(`{env:KEY}` for opencode, `${KEY}` for pi/omp). Read-back still answers key NAMES only, so a literal
never travels to the console (gate 4). The transport segment is labelled **Remote URL** rather than
"SSE": the three verified landings declare no transport field and `streamable-http` servers are
written through the same `{url, headers}` shape, so the console must not claim a wire transport the
config does not store.

**A market MCP row installs through the shared Add/Edit sheet (amendment, 2026-12).** The install
button no longer opens a separate target-choice dialog with a minimal command/args/env override; it
opens the SAME sheet the manual add and edit paths use, prefilled from the resolver's pinned launch
(`npx -y <pkg>` / `uvx <pkg>`), with the server name read-only. The install targets the page's pinned
landing ONLY — the multi-client fan-out and the host chips are removed (the backend still accepts
`hosts[]` for a future surface, but the console writes one client config at a time). Gate 2 is
unchanged: the first call writes nothing and returns the merge plan; the second re-sends with
`confirm`. An UNTOUCHED form sends no `launch` override, so the resolver's own pinned command
installs (§D9); an edited form sends the edited launch, preserving the row's `sourceId` / `listedOn`
/ `trust` / `canonicalKey` provenance because the install still rides the resolver's KEY path (not
`manualPayload`).

## D12 — The market is built-in + code extension markets; an added entry is a PLUGIN (amendment, 2026-10-31)

**The market surface has two tiers, both code.** Built-in markets per harness (pi.dev for pi,
dsh-plugin.net for dsh, Claude's official catalog, …) and any number of EXTENSION markets (ClawHub,
skills.sh, pi.dev, a converged `marketplace.json` repository). Extension markets are declared in
`harness/common/source-views.ts`
and their adapters in `harness/plugin/adapters/` — an operator cannot invent one at runtime. What each
axis' maintenance dialog adds follows the axis: the PLUGIN dialog adds a plugin (one repository or
npm package, installed into the harnesses that publish a form for it); the SKILL dialog adds a
GitHub repository that publishes `SKILL.md`, registered with NO harness scope and visible to every
harness; the MCP dialog adds one npm/PyPI package, also with NO harness scope — every harness with
a verified landing reads the same source, and only the install target differs. The stored `mp-`
entry is that artifact's identity and provenance, not a new browsable "source" namespace.
The per-harness tier is the PLUGIN tier: a plugin is bound to the runtime that loads it. The skill
axis' built-in directories (ClawHub, skills.sh) and the shared MCP package catalogue are the GLOBAL
views, declared beside — never inside — the per-harness table.
Catalog identity is part of the registration, not an afterthought: the built-in skill directories
register as their OWN catalogs (`ClawHub`, `skills.sh`), the plugin defaults as `pi.dev` /
`dsh-plugin.net`, and `default` is the
SYSTEM bucket operator sources fall into when they name none. The market's catalog picker always
shows that system bucket; named built-ins keep registry order and land FIRST, so the bucket never
outranks the official directories of the axis.

**Git-backed installs run the runtime's OWN command chain.** `PluginMarketplaceSpec`
(`host/adapters/types.ts`) is a per-host argv template list; the writer expands it and runs the
commands IN ORDER, stopping at the first non-zero exit. Nothing is fetched as a tarball, nothing is
written into a `plugin[]` array, and no payload is resolved. Gate 3 echoes every step verbatim
(`runs[]` on the plan target); `req.marketplace` short-circuits `installArtifact`'s resolver branch.
The chains shipped with this amendment:

| Harness | Chain |
| --- | --- |
| claude | `plugin marketplace add {repo}` → `plugin install {plugin}@{marketplace} --scope {scope}` |
| codex | `plugin marketplace add {repo} --ref main` → `plugin marketplace upgrade {marketplace}` → `plugin add {plugin}@{marketplace}` |
| factory | `plugin marketplace add {urlGit}` → `plugin install {plugin}@{marketplace} --scope {scope}` |
| antigravity | `plugin install {url}` |
| opencode | `plugin add github:{repo}` |
| cursor | `/add-plugin {plugin}` — interactive |
| grok | `plugin install {url} --trust` — installs straight from a repository (the vendor's `--trust` is required non-interactive grammar; gate 3 confirms first) |

An INTERACTIVE chain is displayed at gate 3 and never spawned: the vendor installs from inside a
session, so apply refuses with the reason instead of pretending a write happened. npm rows keep the
resolver path and now require an EXPLICIT `subprocessArgs` grammar — a host that declares none
refuses the spec rather than inheriting pi's.

**A local REST install API is a write path too (amendment, 2026-11-01).** Kimi Code ships NO
non-interactive CLI plugin verb — `/plugins install` exists only as a TUI slash command, and
`kimi -p` treats slash commands as prompt text (both verified against the vendor source and the
shipped v2.4.1 binary). But `kimi web` runs the vendor's kap-server on loopback with bearer auth
(`~/.kimi-code/server.token`), and `POST /api/v1/plugins {source}` drives the SAME PluginManager
the TUI command drives. The writer (`host/writers/kimi-web.ts`) boots a TRANSIENT
`kimi web --no-open` on an ephemeral loopback port, polls the unauthenticated `/api/v1/healthz`,
posts the source with the home token, and shuts the server down — vendor code owns the
download/manifest/managed-copy/`installed.json` write, and this repo NEVER writes vendor state.
The plan target is a new `webapi` op whose `echo` names the exact POST; gate 3 says a transient
loopback server will be started and stopped. The retired interactive `/plugins install {url}`
chain is replaced by this — cursor is now the only session-only plugin runtime.


**Git-backed marketplace rows follow the same webapi landing (amendment, 2026-11-01).** A
git-backed row carries `{repo, plugin, name}` marketplace identity, and the orchestrator's gate
used to demand a CLI marketplace chain for it — refusing kimi with "declares no native
marketplace install form" even though kimi's verified landing is the loopback web API. The gate
now accepts EITHER landing: a host with a `marketplaceSpec()` chain plans the chain, a host with
only `webApiSpec()` (kimi) plans the `webapi` op; a host with NEITHER still refuses.

**Marketplace rows install through the vendor's LOCAL-PATH branch (amendment, 2026-11-01,
verified against the shipped v2.4.1 binary).** The vendor's GitHub resolver cannot install a
marketplace-form repository: it rebuilds the source as `<repo>@<plugin>@<marketplace>` and
resolves THAT as a git ref (`postmanlabs/postman-plugin@@postman` when the source carries no
plugin) — HTTP 404, always. Its LOCAL-PATH branch works. A marketplace row on a webapi host
therefore stages a shallow clone in a writer-owned temp dir (`installMarketplaceRepoViaKimiWeb`),
posts the absolute staging path, and removes the staging dir after apply; the vendor's own
PluginManager does manifest/managed-copy/install from the clone. The plan echo shows the clone
and the POST verbatim (gate 3). Plain `github:` keys keep the direct-URL POST. The snapshot
support gate still refuses first when the probe detected no form for the target harness.

**Source types.** `github` (default) probes the repository as before; `npm` registers a package
(`@scope/pkg`) or a whole scope (`@scope/*`, first registry search page, 25 packages) as a plugin
entry whose rows are `npm:<pkg>` keys. An npm entry serves the plugin axis only. A package PAGE URL
(`https://www.npmjs.com/package/<name>`, scoped / `%2F` forms, its `/v/<version>` tab) is normalized
to that same name — the identity is unchanged. A tarball or version-document URL is NOT a package
page and stays invalid: it names a pin the source cannot record.

**Names an install command needs come from the source's own manifest.** The probe records
`snapshot.marketplace` (the converged catalog's top-level `name`, read through the claude parser)
and the plugin row's `name`; directory-keyed harnesses read the catalog ONLY for those names, never
for rows. Rows carry `marketplace` so `marketplaceSpec`'s `{plugin}@{marketplace}` is the vendor's
identity, not a guess from the repository slug.
