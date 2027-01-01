# OmniCellRouter (OCR)

<div align="center">

**A local-first AI gateway: cascading router, protocol translator, resilience & FinOps layer, local inference runtime, and proxy console for AI coding agents and LLM clients.**

[![npm](https://img.shields.io/npm/v/omnicell-router.svg?color=blue)](https://www.npmjs.com/package/omnicell-router)
[![Desktop Release](https://img.shields.io/github/v/release/kenlin8827/omnicell-router?color=purple)](https://github.com/kenlin8827/omnicell-router/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Runtime](https://img.shields.io/badge/Runtime-Bun%20%7C%20Node.js-blue.svg)](https://bun.sh)
[![OpenAI Compatible](https://img.shields.io/badge/API-OpenAI%20%7C%20Anthropic%20%7C%20Responses-green.svg)](https://platform.openai.com/docs/api-reference)

**[Quick Start](#quick-start)** · **[Feature Map](#feature-map)** · **[CLI](#command-line-interface-cli)** · **[Client Integrations](#client-integrations)** · **[Developer Guide](DEVELOPMENT.md)** · **[Release Guide](RELEASING.md)** · **[Chinese Version](README.zh-CN.md)**

</div>

![OmniCellRouter Web Console — overview dashboard](https://raw.githubusercontent.com/kenlin8827/omnicell-router/main/docs/assets/console-overview.png)

---

## What is OmniCellRouter (OCR)?

**OmniCellRouter (OCR)** is a local-first LLM gateway that sits between your AI clients and every model upstream — cloud providers, plugin-provided vendor bridges, and models running locally on your own machine.

It does six jobs in one process, exposed through one web console and a desktop app:

1. **Routes intelligently** — a cascading tier pipeline (`auto` / `lite` / `plus` / `pro` / `ultra` / combos / direct models) with an experience table, an optional routing judge, a monotonic session ratchet, and explicit `@ocr-*` directives.
2. **Translates protocols faithfully** — OpenAI Chat Completions, Anthropic Messages, OpenAI Responses (including `/compact`), and Google Gemini, all through one vendor-neutral canonical IR with strict prompt- and cache-integrity gates.
3. **Survives failures** — a seven-class error taxonomy, scoped circuit breakers with editable rules, in-place KV-cache-preserving retries, tier failover, a failure ledger, inbound/outbound rate limits, and declarative quota probing.
4. **Runs local models** — a manage-by-console local runtime: model marketplace (Hugging Face + pinned engine catalogs), integrity-verified downloads, GGUF inspection, placement planning, supervised launches, and a live Run Monitor; engines register as plugins.
5. **Manages proxies and clients** — an inbound forward/MITM proxy with a single ordered rule table, an outbound proxy (manual URL or a managed proxy core), and one-click hooks for 14+ coding clients plus plugin-contributed hooks for Cursor, Qoder, JetBrains, and the OpenCode and Antigravity proxy modes.
6. **Observes and operates everything** — traces, sessions, conversation snapshots, request capture with replay, a chat playground, Harness artifact management (skills / MCP servers / plugins across 16 hosts), environments, plugins, and a versioned YAML configuration.

Plugins are **optional and never distributed** with the app (ADR-0032): a fresh install has zero integrations until you install the packages you want from the console's **Plugin Market**.

---

## Feature Map

### 1. Routing & FinOps

- **Virtual tiers & addressing** — `auto`, forced tiers `lite` / `plus` / `pro` / `ultra`, custom **Combos** (`priority`, `weighted_round_robin`, `round_robin`), direct physical models, and variant sibling ids (ADR-0003). Virtual tiers declare fixed context windows (128K / 200K / 400K / 1M; `auto` = the minimum of the four).
- **Cascaded decision pipeline** (ADR-0001) — explicit choices → persistent **Route Experience table** (ADR-0011) → opt-in **routing judge** emitting `{ tier, effort }` (ADR-0012) → default **plus** tier → monotonic **session ratchet** (ADR-0002). Learned tier serving is opt-in (`canary` / `on`).
- **Entry-mode autonomy** (ADR-0014) — only the `auto` family can be moved automatically; forced tiers, combos, and explicit models are served verbatim, with in-tier failover only.
- **Explicit escalation directives** — `@ocr-tier-up/-down`, `@ocr-effort-up/-down`, tier and effort pins, `@ocr-continue`; configurable prefix; scrubbed from every message on every wire, applied to the last user message only, per-turn, never written to the experience table (see [docs/design/directives.md](docs/design/directives.md)).
- **Execution economics** (ADR-0005) — two-stage jittered in-place retry that preserves upstream KV cache, same-tier failover, controlled upward escalation, SSE re-chunking, and measured (not fabricated) savings.
- **Session management** (ADR-0002) — the gateway mints its own session ids, resolves zero-header client sessions structurally, pins to a physical model instance, and evicts pins only under config/health change.

### 2. Protocol Surfaces & Canonical IR

- **Inbound surfaces** — `POST /v1/chat/completions`, `POST /v1/messages` (Anthropic), `POST /v1/responses`, `POST /v1/responses/compact`, path-addressed Gemini `/v1beta/models/<model>:generateContent` / `:streamGenerateContent`, and `POST /v1/systemone` (typed-question "System One" decision wire).
- **Outbound wires** — the four core protocols (OpenAI Chat, OpenAI Responses, Anthropic Messages, Google Gemini); every hop is `client protocol → canonical IR → provider protocol`, streaming and buffered alike (ADR-0033; see [docs/design/protocol-matrix.md](docs/design/protocol-matrix.md)).
- **Prompt integrity** — system/developer blocks joined (never overwritten), tool definitions / tool choice / history converted, mid-conversation instructions kept at their original position (ADR-0051), and unrepresentable parameters refused with `400 unsupported_parameter` instead of dropped.
- **Cache integrity** — cached-token mapping across every carrier, client cache breakpoints translated to a native position, refused, or explicitly dropped with accounting (ADR-0052 / ADR-0053), and foreign markers stripped for generic OpenAI-compatible upstreams.
- **Fidelity & recovery** — streamed/buffered postures per direction, scoped tool-call markup recovery with residual-leak headers (ADR-0034), Responses compaction passthrough and read-back (ADR-0050), and client-abort propagation that cancels the upstream dial without polluting accounting (ADR-0057).
- **Model catalog surfaces** — `GET /v1/models`, `GET /v1/models/:model`, `GET /v1/catalog.json` (models.dev-shaped, virtual models included).

### 3. Resilience, Rate Limits & Quota

- **Circuit breakers** (ADR-0004) — seven error classes (`quota`, `auth`, `rate_limit`, `server_error`, `timeout`, `network`, `bad_request`) tripping at `model` / `provider_credential` / `model_credential` / `provider` scope; state vocabulary is `CLOSED` / `HALF_OPEN` / `OPEN` at the breaker layer and `available` / `recovering` / `unavailable` at the model-health layer.
- **Breaker Rules page** — edit the tripping policy (consecutive failures, failure rate window, quota/auth/rate-limit trip behavior, cooldowns, scopes) with live-vs-default visibility; the Console page can also manually trip or reset breakers.
- **Failure Events ledger** (ADR-0013) — every failed upstream model call recorded per model × credential, 10-second storm coalescing, bounded in-memory ring plus durable `traces.db` mirror, inspectable and clearable on the Failures page.
- **Rate limiting** — sliding-window rules (`requests` / `tokens` / `costUsd` over a duration window) attached per API key (inbound, 429 + `Retry-After`, with a bounded grace wait for sub-second bursts) and per upstream credential (outbound governance); every active window and every triggered event is visible on the Rate Limits page.
- **Declarative quota probing** (ADR-0009) — shipped coverage declarations, code adapters, and operator-defined probe plans in a small DSL; snapshots and a `quota_events` ledger are surfaced on the Quota page. Quota knowledge is **display/observability only** — it never gates routing.

### 4. Token Saver

Three independent, fail-open engines applied on the canonical request before forwarding (configured on the Token Saver page):

| Engine | What it does |
| :--- | :--- |
| **rtk** | Deterministic tool-output compression (git/grep/ls/tree/build logs) that preserves the stable prefix. |
| **headroom** | Whole-context compression through an optional local sidecar (`POST /v1/compress`), with session-prefix stability, loopback-only auto-start, and strict instruction-placement validation. |
| **caveman** | Terse system-prompt injection (`lite` / `full` / `ultra` and `wenyan` variants) to shorten generations. |

### 5. Local Model Runtime

- **Engine runtime registry** (ADR-0045 / ADR-0049) — llama.cpp ships in core; additional engines install as `local-engine` plugins (in this repository: **Strata**, **PolyStrata**, **Seppia**, **llm.asm**). Engines declare what they serve, their placement strategy, context resolution, launch plan, and tune support — core never branches on an engine name.
- **Model Marketplace** — three route-backed views: recommended picks, each engine's own pinned catalog (stale-while-revalidate snapshots, ADR-0056), and Hugging Face search. Downloads verify `size` + `sha256`, support gated repos via an HF token chain, mirror endpoints, and resumable parallel ranged transfers (ADR-0059). Speed/footprint estimates rank candidates.
- **Installed Models** — GGUF header inspection (`runnable` / MoE / family verdicts), provenance from downloads, Hugging Face cache, LM Studio, Ollama, or any local path; library sync; rename/disable/remove; per-engine profiles; build jobs (e.g. draft layers) and tune jobs.
- **Run Models** — placement planner computing `-ngl`, auto context, VRAM/RAM split, draft and vision sidecars, the exact spawn command, and a host-RAM launch guard (ADR-0055). Runs persist in `runs.json`, are supervised with bounded crash restarts, and are adoptable across gateway restarts.
- **Local provider** (ADR-0044) — every installed model registers automatically as `local/<name>` behind one keyless, zero-cost core provider; a stopped run answers `local_run_inactive` (503) and stays registered.
- **Run Monitor** (ADR-0046) — in-flight gauge, request/error counters, token totals, TTFT, and decode TPS counted on the request path per run, plus host RAM/CPU/VRAM sampling.
- **Local Settings** — engine installs, Hugging Face mirror/token, drafter settings, and local-model egress (direct vs outbound proxy).

### 6. Proxy Management

- **Inbound Proxy** (`/proxy/ingress`) — an HTTP/HTTPS forward proxy that can MITM selected hosts. One ordered first-match rule table where every row is `{ match, ingress, egress }`: `ingress` is `intercept` (decrypt), `passthrough` (blind tunnel), or `reject` (403); `egress` is `direct` or `proxy` (ADR-0018). Interception is decided per host: explicit `intercept` rows, live `client-gateway` plugin claims, or the audit posture `intercept: all`.
  - CA lifecycle: generate/export the MITM CA, inspect and install trust into OS/browser/IDE stores, plus a setup wizard.
  - Transport fidelity: h1/h2 re-origination, upgrade/WebSocket frame counting, tunnel observation without decryption (SNI/ALPN, byte totals), TLS trust observability (ADR-0019 / ADR-0020).
  - Tabbed family under **Inbound Proxy**: **Proxy Settings** (`/proxy/ingress`, the default tab — rules, CA lifecycle, transport fidelity, wizard), **Inbound Log** (`/proxy/ingress/log`) and **Inbound Hosts** (`/proxy/ingress/hosts`). The old flat addresses `/proxy/ingress-log` and `/proxy/ingress-hosts` redirect to their tabs.
  - **Inbound Log** tab — per-connection access log with optional body capture, searchable traffic inspection, plugin-traffic decoded views, bounded memory ring + persisted segments.
  - **Inbound Hosts** tab — per-destination-host summary of everything passing through the inbound proxy (access log + intercepted plugin traffic): request counts by kind, errors, bytes, first/last active time, with hostname search (substring/glob), range/kind filters and sortable columns.
  - **Global Proxy** (`/proxy/global`) — first entry in the Proxy group: an explicit System proxy / TUN mode chooser. Both modes feed the inbound proxy rule table; system proxy captures apps that honour the OS proxy, while TUN captures machine-wide TCP traffic (via the outbound core, with a sealed loopback direct bypass and admin/root privileges), reporting the concrete reason when the machine cannot run it, plus the PAC endpoint.
- **Outbound Proxy** (`/proxy/egress`) — master switch, then `url` mode (a proxy URL / named endpoints) or `mihomo` mode, where the gateway manages a built-in **proxy core** (mihomo) sidecar: subscriptions, manual nodes (SS/VMess/VLESS/Trojan/Hysteria2/HTTP/SOCKS5), proxy groups, rule mode, custom rules, latency tests, live logs, and connectivity diagnostics. When `mihomo` is selected the **Proxy Core Panel** renders below the outbound settings on the same page (sections at `/proxy/egress/mihomo/<section>`; the retired `/proxy/egress/clash/*` and `/proxy/clash` addresses redirect there).
- **Model Egress Rules** (`/proxy/model-egress-rules`) — the model routing rule table (direct/proxy rules, optional named proxy targets) that decides which upstream calls use the outbound proxy.
- **GitHub mirrors** (ADR-0048) — an ordered `github.mirrors` list for anonymous GitHub reads/clones, configured on the Settings page with a probe action.

### 7. Client Hub & CLI Hooks

- **Core client hooks** — Claude Code, Codex, OpenCode, Pi, OMP, DeepSeek Harness, Hermes Agent, Grok Build, Kimi Code, ZCode, OpenClaw, WorkBuddy, Cline, Visual Studio Code, BrowserKitten, Kilo Code, Mimocode, Crush, Goose, Free Code, Zed Editor, Factory AI Droid, Qwen Code, Gemini CLI, Antigravity, MiniMax Code.
- **Plugin client hooks** — `cursor-proxy`, `qoder-proxy`, `jetbrains-proxy`, `antigravity-proxy`, and OpenCode proxy mode (`opencode-gateway`) ship inside their gateway packages; install the plugin from the Plugin Market and the row appears.
- **Client Hub page** (`/clients`) — one-click setup / teardown, per-slot `agentModels` assignment with **Smart Assign**, follow-catalog sync, live hook status, version facts and on-demand update checks (ADR-0047), environment advisories, and manual client configuration snippets.
- **Launchers** — hook packages publish `ocr <verb>` launch commands (e.g. `ocr cursor`, `ocr cursor-agent`, `ocr qoder`, `ocr qoder-cli`, `ocr antigravity`); the CLI help is generated from installed hooks.

### 8. Harness Management

Manage the capability artifacts your AI runtimes actually load (`/harness/*`), across 16 hosts (OpenCode, Claude Code, Codex, Pi, DeepSeek Harness, OMP, Cursor, Gemini CLI, Antigravity, Factory AI Droid, Kimi Code, Cline, Zed Editor, Grok Build, Openclaw, plus Universal):

- **Skills** (ADR-0015) — inventory across runtimes, install from git/operator sources and marketplaces (ClawHub, skills.sh), a shared `.agents/skills` tree, per-environment manifests and machine-wide claims, ownership/foreign detection, drift and removal.
- **MCP Management** — inventory of MCP servers per runtime, marketplace search, install/remove with plan → confirm → apply gates, JSONC-safe config editing, runtime/CLI probes.
- **MCP Debug** — an interactive MCP browser: inspect servers, list and call tools, read resources, fetch prompts, probe DSN/database targets.
- **Plugin Management** — discover/install/remove runtime plugins (pi.dev, dsh-plugin.net, npm/GitHub, operator marketplaces), with install logs and a recent-applies ledger.
- **Translations** — cached machine translation for marketplace descriptions (proxied through the gateway's own model configuration).

### 9. Plugin Platform

- **Four extension axes** (ADR-0028 / ADR-0049): `model-service` (outbound provider wire), `client-gateway` (inbound host claims behind the MITM transport), `client-adapter` (Client Hub hook), `local-engine` (local inference engine). One package may combine several parts.
- **Optional & undistributed** (ADR-0032) — plugins are installed from the console's **Plugins** family: *Installed*, *Market*, *Updates*, *Activity*.
- **Plugin Market** (ADR-0037) — reads a repository registry (`plugins/registry.json`, official snapshot sync with SWR), reads each repo's `plugin.json` and logo through GitHub, validates with the loader's own validator, installs either a published zip (`release`) or builds from source (`code`). Market installs land through the exact same pipeline as a manual upload.
- **Lifecycle** — version-aware install/upgrade (downgrade refused), incompatible packages parked as disabled rows (ADR-0036; current contract `apiVersion: 3`, floor `2`), enable/disable/uninstall, config schemas rendered generically, plugin state cleanup, job/activity JSONL logs.
- **Environment preflight** (ADR-0042) — packages may report machine-level advisories (missing client, unsupported version) with `present / missing / unsupported / unknown` states; advisories can be acknowledged per package version without changing lifecycle state.

**Writing a plugin:** [Writing a Plugin and Publishing It to the Plugin Market](docs/design/plugin-authoring.md) ([中文](docs/design/zh-CN/plugin-authoring.md)).

### 10. Observability, Sessions & Conversation Tools

- **Traces & Sessions** — every request gets a gateway-owned `requestId`, session, and turn index; the Sessions page shows live and post-restart conversation rows with clients, API keys, tiers, ratchet state, token/cache usage, prefix-bytes advisory, subagent trees, and request timelines (`/api/admin/sessions`, `/api/admin/traces`, ADR-0021 / ADR-0024).
- **Conversation Snapshots & Handoff** (ADR-0038 / ADR-0039 / ADR-0040) — one snapshot record per completed model request; a derived message tree with branch/revert markers and interrupted-turn outcomes; portable `ocr-session` bundle export/import; one-way handoff that migrates a transcript into a new Pi, OMP, OpenCode, Claude Code, Codex, Gemini CLI, or Qwen Code session.
- **Request Capture** (ADR-0008) — opt-in full request/response audit archive under the environment, browsable per day/session with event timelines, request bodies, media, replay, and deletion. Credential values are always redacted.
- **Playground** — a real client-side playground that sends requests over the actual protocol wires: one chat view across Chat Completions / Anthropic / Responses, plus a decision tab for `/v1/systemone`. Multi-conversation local persistence, prompt presets, streaming/tool/vision controls, observation chips, and saved-session replay.
- **Usage, Failures, Quota, Rate Limits, Logs** — dedicated pages plus `/api/admin/usage`, `/api/admin/metrics`, `/api/admin/failure-events`, `/api/admin/quota`, `/api/admin/ratelimit`, `/api/admin/logs`.

### 11. Console, Environments & Operations

- **Web Console** (`/admin/`) — grouped navigation: Overview, Routing (Tiers, Route Experience, Auto Routing, Combos), Access (API Keys, Playground, Client Hub), Upstream (Providers, Models, Catalog Sources, Token Saver), Local Models (Run Models, Local Models, Model Marketplace, Inference Engines, Local Settings, Run Monitor), Proxy (Global Proxy, Inbound Proxy, Outbound Proxy, Model Egress Rules, Proxy Core Panel), Safety (Circuit Breakers, Breaker Rules), Observability (Sessions, Usage, Quota, Rate Limits, Failures, Request Capture, Logs), Harness (Plugins, Skills, MCP, MCP Debug), System (Environments, Configuration, Plugins, Raw YAML). Optional console login (`webAuth`, mandatory for non-loopback binds) and multi-language UI.
- **API Keys** — per-client keys with enable/expiry, model-access policy, per-key rate limits, and reveal/copy management.
- **Providers & Models** — `<ocrHome>/providers.json` is the single provider-definition truth (ADR-0010), with multi-credential management (rotation order, weights, disable, limits), OpenCode credential/catalog sync, `.jsonc` import, live provider tests, model registration/variants/combos, and **Catalog Sources** (built-in OpenCode models.dev-shaped catalog, OpenRouter, models.dev, custom sources, locked models and overrides).
- **Environments** (ADR-0007) — book-sets under `~/.omnicell-router/envs/` (default, sandboxed test envs), pointer-based selection, controlled-restart switching, guarded export/import archives (`.orc_env.zip`, redacted by default), trash-based delete.
- **Configuration** — versioned `config.yaml` schema with frozen migrations and a raw YAML editor; every page merges only its own keys.
- **Desktop App** — native Tauri shell in the system tray with **Start with system**, **Close to tray**, console window, bundled gateway, and optional `ocr` CLI shims (see Quick Start).

---

## Architecture at a Glance

```
      AI clients (Claude Code · Codex · OpenCode · Cursor · Qoder · IDEs · SDKs)
             │ native protocol                        │ HTTP(S)_PROXY
             ▼                                        ▼
  ┌──────────────────────────────┐      ┌─────────────────────────────────────┐
  │ Inference surfaces           │      │ Inbound proxy (rule table + MITM CA)│
  │  /v1/chat/completions        │      │  intercept → client-gateway plugins │
  │  /v1/messages                │      │  passthrough (blind tunnel)         │
  │  /v1/responses [/compact]    │      │  reject (403)                       │
  │  /v1/systemone               │      └──────────────────┬──────────────────┘
  └──────────────┬───────────────┘                         │
                 ▼                                         ▼
        ┌────────────────────── Canonical IR + admission gate ─────────────────────┐
        │  protocol adapters · validation · prompt placement · compression         │
        │  session identity / turns / ratchet / route experience / judge / defaults│
        └────────────────────────────────────┬─────────────────────────────────────┘
                                             ▼
        ┌──────────────────── Execution & resilience ─────────────────────────────┐
        │ candidate pools · Token Saver · in-place retry · failover · breakers     │
        │ rate limits · quota display · failure ledger · trace / capture / snapshot│
        └────────────────────────────────────┬─────────────────────────────────────┘
                                             ▼
   Providers: Chat / Anthropic / Responses / Gemini · plugin model-services ·
               local engine runs (`local/<name>`) — via direct or outbound proxy (URL / proxy core)
```

Decision records live under [docs/adr/](docs/adr/README.md); developer internals live in [DEVELOPMENT.md](DEVELOPMENT.md).

---

## Quick Start

### 1. Install via npm (Recommended)

```bash
# Global installation
npm install -g omnicell-router

# Start the background gateway and open the Web Console
ocr web

# Or run directly without installing
npx omnicell-router web
```

### 2. Windows / macOS / Linux One-Line Installer

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/kenlin8827/omnicell-router/main/install.ps1 | iex
```

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/kenlin8827/omnicell-router/main/install.sh | bash
```

### 3. Standalone Desktop App (GUI)

Download native installers from [GitHub Releases](https://github.com/kenlin8827/omnicell-router/releases/latest):
* **Windows**: `OmniCellRouter_<version>_x64-setup.exe` (NSIS)
* **macOS (Apple Silicon)**: `OmniCellRouter_<version>_aarch64.dmg`
* **macOS (Intel)**: `OmniCellRouter_<version>_x64.dmg`

The desktop shell lives in the system tray. Right-click the tray icon for
**Close to tray** (X keeps the gateway running for the default close action) and **Start with system** — a
login launch boots the gateway silently in the tray, so the console window
never pops up on its own; open it from **Open Console** whenever you need it.

**Startup options in the installer (Windows)**: the NSIS wizard page has
two boxes, both **checked** — *Start OmniCellRouter when I sign in* and *Install
the `ocr` command on my PATH*. Unchecking either is respected: the answers are
handed over as `%LOCALAPPDATA%\omnicell-router\installer-choice.ini`, the app
applies them on its first launch (through its own autostart plugin and the
bundled gateway) and deletes the file. The installer itself never writes a Run
key or a LaunchAgent. Paths without a wizard — macOS dmg, Linux AppImage/deb,
silent `/S`, passive `/P`, and upgrades — fall back to the same two questions as
native dialogs on the first visible launch; either answer is remembered, so
nothing nags.

That wizard page lives in `desktop/src-tauri/nsis/installer.nsi`, a vendored
copy of tauri's NSIS template (tauri's installer hooks run inside Sections and
cannot declare a page). Its header documents the re-sync procedure for every
`@tauri-apps/cli` bump.

On first launch (visible launches only) the desktop app ASKS whether to register
the `ocr` / `omnicell-router` commands — unless the Windows installer already
answered that. The bundled gateway answers `--cli`, so a GUI-only machine gets
the full CLI without bun, node, or a repo checkout. Declining is remembered.
The tray entry is a toggle whose verb is read from the shims actually on disk:
**Install OCR command** registers them (idempotent, repairs a broken one),
**Remove OCR command** asks for confirmation and then deletes them.
`ocr shims-status` prints the same state as JSON. The installed shims pin the
app's own data root (`OCR_HOME`), so `ocr status` / `ocr stop` address the
gateway the desktop shell is running instead of a separate CLI default.

### 4. Build from Source

**Requirements**: Bun `>= 1.0` (recommended) or Node.js `>= 18`.

```bash
git clone https://github.com/kenlin8827/omnicell-router.git
cd omnicell-router
bun install && bun run build

bun run ocr start        # background daemon
# or foreground:
bun run start:bun
```

The gateway listens on `http://127.0.0.1:4000` by default; the console is at `http://127.0.0.1:4000/admin` and the API base at `http://127.0.0.1:4000/v1`. OpenCode is no longer required — provider credentials and catalogs can be configured entirely in the console (OpenCode sync remains available as an optional integration).

---

## Command Line Interface (CLI)

```bash
# Lifecycle
ocr start                 # Start OCR background daemon (port: config.yaml port, default 4000)
ocr stop                  # Stop the running gateway
ocr restart               # Restart the gateway
ocr status                # PID, health, port, circuit breakers, environment, client hook status
ocr web                   # Open the Web Console in the default browser
ocr desktop               # Open the native desktop window (falls back to web)

# Client hooks (core) — setup writes the client's config so its traffic flows through OCR
ocr setup claude          # Claude Code
ocr setup codex           # Codex / ChatGPT
ocr setup opencode        # OpenCode (provider mode)
ocr setup pi              # Pi
ocr setup omp             # Oh My Pi
ocr setup dsh             # DeepSeek Harness
ocr setup hermes          # Hermes Agent
ocr setup grok            # Grok Build CLI
ocr setup kimi            # Kimi Code
ocr setup zcode           # ZCode (Z.ai, ByOK provider)
ocr setup openclaw        # OpenClaw
ocr setup workbuddy       # WorkBuddy
ocr setup cline           # Cline
ocr setup vscode          # Visual Studio Code
ocr setup browserkitten   # BrowserKitten

# Plugin-backed proxy hooks (install the matching plugin first)
ocr setup cursor-proxy    # Grok Build (Cursor) via ingress proxy + cursor-gateway
ocr setup qoder-proxy     # Qoder via ingress proxy + qoder-gateway
ocr setup jetbrains-proxy # JetBrains IDEs via ingress proxy + jetbrains-gateway
ocr setup antigravity-proxy
ocr setup opencode-gateway # OpenCode proxy mode

# Launchers published by installed hook packages (examples)
ocr cursor / ocr cursor-agent
ocr qoder / ocr qoder-cli
ocr setup/teardown flags: --port <n>, --product <id> (family hooks), --force (act on a running client)

# Teardown restores direct connection
ocr teardown <client>

# Environments (book-sets under ~/.omnicell-router/envs/)
ocr env list
ocr env use <name>
ocr env create <name> [--sandbox]
ocr env reset <name>

# Shims & misc
ocr install-shims / ocr uninstall-shims / ocr shims-status
ocr --version
ocr --help                 # client and launch-verb sections are generated from installed hooks
```

Plugins are **optional and never distributed** with the app (ADR-0032). The ingress-proxy client hooks, model services, and local engines are installed from the console's **Plugins** pages (market install or upload the zip built by `bun run plugins:build` → `.plugin-dist/`). A fresh install has no plugins.

---

## Client Integrations

OCR exposes OpenAI-compatible, Anthropic-compatible, and OpenAI Responses-compatible endpoints on one base URL. Any client that can point at a custom OpenAI/Anthropic base URL works.

| What | Value |
| :--- | :--- |
| OpenAI-compatible base URL | `http://127.0.0.1:4000/v1` |
| Anthropic base URL | `http://127.0.0.1:4000` (`/v1/messages`) |
| API key | A key created on the console **API Keys** page (`sk-ocr-…`); when no API keys / adminKey are configured the gateway runs keyless and accepts any placeholder |
| Model | `auto`, a tier alias (`lite` / `plus` / `pro` / `ultra`), a combo id, a registered model id, or a variant id |

Or let OCR do it for you: `ocr setup <client>` (CLI) or the Client Hub page wires up Claude Code, Codex, OpenCode, Cursor, Qoder, JetBrains, and the rest, and shows live hook status. The **Playground** page talks to the gateway over the same public protocol wires.

### Python SDK

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:4000/v1", api_key="sk-ocr")

response = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Explain optimistic vs pessimistic locking with code."}],
)
print(response.choices[0].message.content)
```

### Node.js / TypeScript SDK

```typescript
import OpenAI from 'openai';

const openai = new OpenAI({ baseURL: 'http://127.0.0.1:4000/v1', apiKey: 'sk-ocr' });

const stream = await openai.chat.completions.create({
  model: 'auto',
  messages: [{ role: 'user', content: 'Generate a Fastify route plugin with schema validation.' }],
  stream: true,
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content || '');
}
```

---

## Model Addressing & Virtual Tiers

Clients address models through four kinds (ADR-0003; the console catalog tags each model with its `kind`):

| Model reference | Kind | Routing behavior |
| :--- | :--- | :--- |
| **`auto`** | Auto alias | Full cascaded pipeline: explicit choices → Route Experience → routing judge (hint) → default **plus** → session ratchet. Factory membership mode is auto on every rung: once a qualifying cloud chat model is registered, the plus pool is populated without a /tiers visit. A manual rung still requires a curated member list; rungs may mix modes. |
| **`lite` / `plus` / `pro` / `ultra`** | Forced virtual tier | Serves exclusively from that tier's member pool; no dynamic tier movement (contract). Declared context windows: 128K / 200K / 400K / 1M. |
| **Custom combo id** | Combo | Virtual member set with `priority` / `weighted_round_robin` / `round_robin` selection; fails over strictly within members. |
| **Registered model id** | Registered model | Direct passthrough to that physical model; in-tier failover with pin write-back. |
| **Variant sibling id** | Variant | A registered model variant (e.g. fixed reasoning effort). |

History is preserved by the **monotonic session ratchet**: an `auto` session never automatically steps down a tier, and it pins to the exact physical model instance to keep the upstream KV prefix warm.

---

## Protocol Surfaces & Endpoints

| Endpoint | Method | Notes |
| :--- | :--- | :--- |
| `/v1/chat/completions` | POST | OpenAI Chat Completions |
| `/v1/messages` | POST | Anthropic Messages |
| `/v1/responses` | POST | OpenAI Responses (stateful items, cache breakpoints, compaction items) |
| `/v1/responses/compact` | POST | Responses compaction surface |
| `/v1/systemone` | POST | System One decision wire (typed questions → values + probabilities) |
| `/v1/models`, `/v1/models/:model` | GET | Model listing / single model (keyless catalog browsing allowed; a presented key must be valid) |
| `/v1/catalog.json` | GET | models.dev-shaped catalog including virtual models |
| `/health` | GET | Liveness, version, model count, breaker summary |

---

## Observation Headers & Admin API

Every proxied response carries diagnostic headers, including:

`X-OCR-Request-ID` (gateway-owned id), `X-OCR-Tier`, `X-OCR-Routing-Source`, `X-OCR-Model`, `X-OCR-Protocol`, `X-OCR-Variant`, `X-OCR-Thinking-Requested` / `-Actual` / `-Effort` / `-Source` / `-Degraded`, `X-OCR-Failover` / `-Attempts` / `-Path`, `X-OCR-In-Place-Retries`, `X-OCR-Breaker-State`, `X-OCR-Session-ID` / `-Lookup` / `-Ratchet`, `X-OCR-Latency-MS`, `X-OCR-TTFT-MS`, `X-OCR-Gen-MS`, `X-OCR-Upstream-Stream`, `X-OCR-Recovered-Tool-Calls`, `X-OCR-Tool-Markup-Leak`, `X-OCR-Stripped-Signatures`, `X-OCR-Systemone-Upstream`.

The management plane lives under `/api/admin/*` (console-gated by `webAuth` when enabled); the `/v1` namespace stays purely client protocol:

| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/health` | GET | Gateway health, version, breaker summary. |
| `/api/admin/status` | GET | Comprehensive status: breakers, active models, metrics, environment, proxy state. |
| `/api/admin/metrics` | GET | FinOps metrics: tier distribution, token/cost accounting. |
| `/api/admin/usage` | GET | Aggregated token usage and per-API-key breakdowns. |
| `/api/admin/sessions` | GET | Session rows (filters: query, API key, client family, tier, subagents, internal/one-shot). |
| `/api/admin/sessions/:id/traces` | GET | Traces for one session. |
| `/api/admin/sessions/:id/snapshot`, `/snapshot/tree`, `/resume` | GET | Conversation snapshot, derived message tree, resume view. |
| `/api/admin/sessions/:id/handoff`, `/handoff/preview`, `/handoff/export` | POST/GET | Migrate a completed transcript to Pi / OMP / OpenCode / Claude Code / Codex / Gemini CLI / Qwen Code. |
| `/api/admin/sessions/:id/snapshot/export`, `/api/admin/sessions/import` | GET/POST | Portable `ocr-session` bundle export/import. |
| `/api/admin/traces`, `/api/admin/traces/:id` | GET | Paginated request traces and single trace detail. |
| `/api/admin/route-entries` | GET | Persistent Route Experience table. |
| `/api/admin/route-entries/:hash` | PATCH/DELETE | Override or remove a prompt entry. |
| `/api/admin/quota`, `/api/admin/quota/refresh` | GET/POST | Quota plan, snapshots, ledger; force re-probe. |
| `/api/admin/failure-events` | GET/DELETE | Failure ledger query/clear (single-event delete supported). |
| `/api/admin/health/circuit-breakers` | GET | Breaker summaries; `/reset` and `/trip` for manual control. |
| `/api/admin/ratelimit` | GET | Live windows and rate-limit event log. |
| `/api/admin/config`, `/api/admin/config/raw`, `/api/admin/config/comments` | GET/POST | Structured config, raw YAML, localization comments. |
| `/api/admin/environments` | GET/POST | Environment book-sets, switch, export/import. |
| `/api/admin/local-models/*` | GET/POST | Local engines, models, downloads, plans, runs, monitor, settings, builds, tunes. |
| `/api/admin/plugins/*` | GET/POST | Installed plugins, market, updates, activity, environment probes. |
| `/api/admin/harness/*` | GET/POST | Skills / MCP / runtime plugins inventory, marketplaces, plan/apply, MCP inspector. |
| `/api/admin/proxy/*` | GET/POST | Inbound/outbound proxy rules, CA trust, access log, proxy core, system proxy. |
| `/api/admin/capture/*` | GET/POST/DELETE | Capture archive browsing, request details, media, replay. |

---

## Plugins: Installing and Publishing

OCR ships no plugins (ADR-0032) — an integration is something the operator adds. The console's **Plugin Market** reads a registry of GitHub repositories (`plugins/registry.json`, with an official snapshot sync), shows one card per plugin, and installs the package that repository publishes (`method: 'release'`, a packaged zip) or builds it from source (`method: 'code'`, git clone + `bun install` + shared packager). Installed plugins are compared against their repositories for upgrades, carry optional environment advisories, and land through the same install pipeline as an uploaded zip.

Four extension axes are supported (`model-service`, `client-gateway`, `client-adapter`, `local-engine`), and one package may combine several in `parts`.

**→ [Writing a Plugin and Publishing It to the Plugin Market](docs/design/plugin-authoring.md)** ([中文](docs/design/zh-CN/plugin-authoring.md))

---

## Frequently Asked Questions

### Q1: Do I need to duplicate API keys across config files?
**No.** `<ocrHome>/providers.json` and the credential store are the single source of truth (ADR-0006 / ADR-0010); OpenCode sync is available as an optional two-way client. Downstream clients authenticate with API keys you define on the API Keys page, or with any placeholder token when authentication is not configured.

### Q2: Why won't long conversations degrade in quality?
Naive routers send short follow-ups ("yes", "fix line 12") to cheap models and corrupt 100K-token contexts. OCR enforces a **monotonic session ratchet**: once an `auto` conversation reaches a higher tier, later turns never step down, and the session pins to one physical model instance.

### Q3: How is the upstream prompt cache protected?
Changing models mid-session invalidates upstream prefix caches. OCR pins sessions to exact physical instances and applies **in-place jittered retry**: transient 5xx/timeouts retry the same upstream first, preserving the warmed prefix cache before any same-tier failover. Prompt placement, cache breakpoint translation, and system-block ordering are all gated by cache-integrity rules.

### Q4: What happens when an upstream model fails or runs out of credits?
Errors are classified into seven classes: `quota` (hard trip for the configured cooldown), `auth`, `rate_limit` (shaped backoff / in-place wait), `server_error`, `timeout` (in-place retry, then failover), `network`, and `bad_request` (not retried). Breakers model, credential, model_credential, and provider scopes independently; every failed upstream call is recorded in the failure-events ledger and visible on the Failures page. Breaker rules are editable on the Breaker Rules page.

### Q5: Can I run models on my own machine and use them through the same gateway?
**Yes.** Install a local engine (llama.cpp is built in; Strata/PolyStrata/Seppia/llm.asm are plugins), download or import a GGUF from the Model Marketplace / Local Models page, and launch it from Run Models. The model is registered automatically as `local/<name>` and can be called directly through the routing pipeline, with zero cost and full tracing. Auto membership never admits provider `local`; a manual rung can claim it with an explicit member rule. Run Monitor shows live throughput.

### Q6: What is the difference between the `/v1` endpoints and the inbound proxy?
`/v1/*` is the gateway's own inference API: point a client's base URL at it. The **Inbound Proxy** is an HTTP(S)_PROXY forward proxy for clients that can only be redirected by proxy settings (Cursor, Qoder, JetBrains, Antigravity, OpenCode proxy mode): a per-host rule table decides which hosts are decrypted and handled by `client-gateway` plugins, blind-tunneled, rejected, or sent through the outbound proxy.

### Q7: Where do logs and data live?
Each environment lives under `~/.omnicell-router/envs/<name>/` (the default environment plus any sandboxed ones): configuration, providers/credentials, traces, capture, snapshots, models, and plugin state. Use `OCR_HOME` or the desktop app's bundled data root to relocate it, and the Environments page to switch, export, or import book-sets.

---

## Documentation

- [DEVELOPMENT.md](DEVELOPMENT.md) — architecture and developer guide
- [docs/adr/README.md](docs/adr/README.md) — full Architecture Decision Record index
- [docs/design/protocol-matrix.md](docs/design/protocol-matrix.md) — protocol coverage and fidelity
- [docs/design/directives.md](docs/design/directives.md) — `@ocr-*` directive reference
- [docs/design/glossary.md](docs/design/glossary.md) — observation scope vocabulary
- [docs/design/plugin-authoring.md](docs/design/plugin-authoring.md) — plugin authoring and publishing
- [RELEASING.md](RELEASING.md) — release engineering

---

## License

Released under the [MIT License](LICENSE).
