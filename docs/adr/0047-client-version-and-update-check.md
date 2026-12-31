# ADR-0047 — Client Version Facts And The Update Check Queue

- Status: Accepted (implemented)
- Date: 2026-12-05
- Amends: ADR-0030 (a hook's facts travel with the hook), ADR-0042 (the package decides, the engine executes)
- Amended: 2026-12-10 — the check became ON-DEMAND: the console button is its
  only trigger; roster reads answer from cache and never dial a registry (§4).
- Amended: 2026-12-10 — version probes search the well-known POSIX CLI
  install dirs on top of the inherited PATH, so a GUI-launched gateway no
  longer reports installed clients as `missing` (§5).
- Amended: 2026-12-31 — the core `antigravity` config hook joins the package
  proxy hook: both declare `agy --version`, the runtime metadata row carries the
  same probe and the hook's real config file (`~/.gemini/config/config.json`),
  and a desktop-app/IDE-only install reports `unknown`, never `missing` (§1, §3).

## Context

The Client Hub roster (`/admin/clients`) answers "what can this machine hook, and
what state is it in". Two questions about a client had no honest answer.

**1. "Which version is installed?" — and "is it installed at all?"**

`ClientHookStatus.version` was written only on a successful probe
(`if (current) status.version = …` in `cli/clients/index.ts`), so an ABSENT field
meant two different things at once: the hook declares no `versionCmd`, or the
hook declared one and the probe failed. A console cannot tell "not installed"
from "we never asked" when the wire says nothing, and inferring it from
`exists` (does the config file exist) is a false signal — a client can be
installed with no config, and a config can outlive an uninstall.

Worse, only two of the ten core hooks declared a command at all (`kimi`,
`openclaw`). Every other row had no version fact whatsoever, so the console
could not even show what the operator is running.

**2. "Is there a newer version?"**

Nothing asked. The gateway's own release check (`update/check.ts`) already
existed as a shape to copy — asynchronous, cached, display-only — but a client
version check has one problem the gateway's does not: **where do you ask?**
Which registry a vendor publishes to is vendor knowledge. Putting a
`{ claude: npm, grok: … }` table in the engine is exactly the branching
ADR-0042 refused for environment preflight, and it would make every vendor
channel change an engine release.

## Decision

### 1. A declared version command always yields a TRI-STATE fact

`ClientVersionInfo.state` is `ok` / `missing` / `unknown`, and the field is
written whenever the hook declares a `versionCmd` — never conditionally on
success again.

- `ok` — the command ran and its banner carried a version token.
- `missing` — there is **no such command** on this machine. This is the ONLY
  state a console may render as "not installed".
- `unknown` — the command exists but told us nothing usable: our 5 s deadline, a
  non-zero exit, a banner with no version token, or a broken install (a shim
  whose package was removed answers with a module error, not "no such command").

The distinction is made where the process is spawned, not guessed afterwards:
`runCommand` now reports `code` and `notFound` (POSIX `ENOENT`, the Windows
shell's "not recognized" / `不是内部或外部命令`, cmd's `9009`). A deadline kill
leaves `code` null and never matches, so a hung client is never "missing".

`ClientAdapterHost.probeVersion` keeps its `string | null` shape — a package
written against it is unchanged. `probeClientVersionState` is the new
engine-side reader; the 10-minute stale-while-revalidate cache now stores the
tri-state probe.

### 2. The hook declares its release channel; the engine only reads a source

`ClientAdapter.updateSource` is `{ kind: 'npm', package }`,
`{ kind: 'github', repo }`, or `{ kind: 'endpoint', url, pick?, page }`. The
engine knows how to read a release source it is GIVEN — the npm `latest`
document, the GitHub `releases/latest` payload, or a vendor HTTPS endpoint whose
body is either a bare version line (`pick` absent; the shape xAI's installer
probe reads) or JSON addressed by a dotted `pick` path — and never which source
belongs to which client. There is no client→channel table anywhere in
`cli/clients/update-check.ts`; a vendor moving channels is a hook or package
release (ADR-0042's split, applied to release channels).

A declaration that is not a plain package name / `owner/repo`, or an endpoint
that is not an absolute HTTPS URL without credentials (its `pick` limited to
identifier segments, never a prototype key), is REFUSED before any request is
made. The console link is built from the DECLARED source
(`npmjs.com/package/<pkg>`, `github.com/<repo>/releases/latest`, an endpoint's
declared `page`) and never from a payload field, so a source response cannot
choose a URL the browser opens. A text endpoint additionally accepts only a
first line that starts with a digit, so an HTML error page or captive portal is
a check error, never a "version".

### 3. A hook declares only a channel it can verify

The rule is not "desktop apps never have a feed" — it is "declare what was
verified, guess nothing". Found and declared:

- `grok` reads xAI's own installer probe: `https://x.ai/cli/stable` answers
  with the released version as its first line.
- `cursor` reads the download API's `version` field
  (`https://cursor.com/api/download?platform=…&releaseTrack=stable`). The token
  is the same release on every platform, and the platform query is required by
  the API (a missing one is a hard 400), so the hook asks with the host's own
  platform.
- `qoder` reads the npm CLI channel (`@qoder-ai/qodercli`) because the card's
  version fact IS the CLI version (`qoder --version`; the CN `qoderclicn`
  package publishes the same 1.1.x stream). The desktop app's electron-updater
  `latest.yml` names a different 0.6.x product line and is deliberately not
  mixed with it.

Still silent, because no machine-readable channel was verifiable:

- `jetbrains` has a public per-product feed
  (`data.services.jetbrains.com/products/releases`), but the card reports ONE
  version fact while the feed is per product (IDEA / GoLand / RustRover carry
  separate builds). Wiring it needs per-product update facts, not one
  family-wide chip.
- `workbuddy` (a desktop app with no CLI) publishes no manifest this build could
  find; its package still reads the installed DESKTOP build from the vendor's
  `versions/<app-version>` install layout and stays silent when that layout is
  absent.
- `antigravity`'s `app-update.yml` points at a generic provider manifest root,
  but `latest.yml` / `latest.json` there answer 404.

Silence is the honest answer: a guessed channel manufactures "new version
available" noise, and a probe that always fails would render a client that IS
installed as "not installed".

### 4. One queue, bounded concurrency, hooked clients first — and ON-DEMAND: the button is the only trigger

`createClientUpdateChecker()` owns ONE queue and at most **two** source requests
in flight. Priority is `0` for a hooked client, `1` for an installed-but-not-
hooked one, `2` for the rest; ties keep roster order. A roster read is a PURE
CACHE READ — `snapshotAll` never dials a registry — so the check generates no
traffic the operator did not ask for, and an offline box never burns retry
dials just because the console is open.

The check is **display-only** and off the request path of a model call: it never
installs, downloads, upgrades, or gates anything, and a failure is an `error`
field on one row — never a gateway error. `POST /api/admin/clients/update-check`
is the ONLY trigger: the console button forces a fresh check for every declared
source and waits for the answers (8 s per source); it also invalidates the
roster snapshot, because the stamped rows only change when the roster is
rebuilt.

### 5. The probe searches the user-space install dirs the inherited PATH misses

The tri-state is only honest if the probe sees the machine the operator uses.
A gateway started by the desktop app (a Tauri sidecar) or a daemon inherits
the GUI session's PATH — on macOS `/usr/bin:/bin:/usr/sbin:/sbin` — and every
npm, native-installer and Homebrew CLI lives OUTSIDE it, so the probe answered
`missing` ("not installed") for clients the operator HAS installed. `runCommand`
takes `pathDirs`, and `runVersionProbe` passes `probePathDirs()`
(`utils/run-command.ts`): the existing well-known install locations —
`~/.local/bin`, `~/bin`, `~/.bun/bin`, `~/.npm-global/bin`, `~/.volta/bin`,
`~/.cargo/bin`, `~/.deno/bin`, the pnpm dirs, `/usr/local/bin`,
`/opt/homebrew/bin`, `/home/linuxbrew/.linuxbrew/bin` and the NEWEST bin of
nvm (`NVM_DIR` or `~/.nvm`) and fnm (`FNM_DIR` or `~/.local/share/fnm`) —
prepended to the inherited PATH for the probe's child, while `commandResolves`
walks the same order so `missing` stays a machine fact rather than an artifact
of how the gateway was launched. Windows needs none of this: a GUI process
there inherits the user's PATH from the registry, so `probePathDirs()` is
empty on win32. Only EXISTING directories are searched, so the augmentation
can never shadow a resolution that already worked.

## Consequences

- A row can now say **not installed** without lying: `missing` is a fact about
  the machine, `unknown` is an absence of information, and the console renders
  them differently (dashed outline vs. a quiet "version unknown").
- Every core hook that HAS a CLI now reports a version (`claude`, `codex`,
  `opencode`, `pi`, `omp`, `dsh`, `grok` joined `kimi` / `openclaw`); package
  hooks that declare `versionCmd` (cursor, qoder, antigravity) get the tri-state
  for free.
- A PROXY hook reports the product's version, not the transport's:
  `opencode-gateway` states OpenCode's installed CLI version and reads the same
  npm channel the config hook declares, and the family hook `jetbrains-proxy`
  answers the card with the first detected IDE build while every per-IDE version
  stays on `products`.
- A desktop app with no CLI can still carry a version fact when the vendor's
  install layout names it: `workbuddy` reads `versions/<app-version>` and only
  counts a build whose completion marker exists, so a half-staged update is
  never reported as installed.
- A multi-form product is not called "not installed" by a CLI-only probe:
  `antigravity` ships as the desktop app, the IDE and the `agy` CLI, and the core
  config hook and the package proxy hook both declare the same `agy --version`
  probe. When no `agy` answers but the runtime table detects a desktop/IDE
  install, the row reports `unknown` (version unknown) instead of `missing`; a
  machine with no install form at all still gets `missing`.
- Update checks cover exactly the hooks that declare a source: the eight
  npm-backed core clients, `opencode-gateway` (the same OpenCode channel read
  through the proxy transport), `grok` (xAI's installer probe), `cursor` (the
  download API) and `qoder` (its npm CLI channel). `jetbrains` (per-product
  feed, one card fact), `workbuddy` and `antigravity` (no verified public
  manifest) carry the installed-version fact only — the console shows no update
  chip rather than an invented one.
- New per-row facts cost a subprocess on a cold cache only — the existing
  10-minute stale-while-revalidate probe cache absorbs the roster poll.
- The console dials a registry ONLY when the operator presses the button: at
  most two source requests in flight for one manual check, through
  `proxiedFetch` so the operator's egress policy still applies. A console that
  is never opened — or opened without pressing the button — generates zero
  update traffic.
- A package can add an update chip by declaring `updateSource` — no engine
  release, no console change.
