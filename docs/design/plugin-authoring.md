# Writing a Plugin and Publishing It to the Plugin Market

This guide is for a plugin AUTHOR: how to build an OmniCellRouter (OCR) plugin
package, and how to get it listed in the console's Plugin Market.

It is a task guide, not a specification. The contracts it points at are owned by
their own documents — this page tells you which one applies and what the market
does with your repository:

| Question | Owning document |
|---|---|
| What a plugin is, what the host SDK exposes | [ADR-0017](../adr/0017-client-gateway-plugins.md), `backend/src/plugins/types.ts` |
| One package, several extension axes | [ADR-0028](../adr/0028-multi-part-plugins.md) |
| Packaging is self-contained, `apiVersion` gates | [ADR-0017 §6](../adr/0017-client-gateway-plugins.md), [ADR-0036](../adr/0036-plugin-engine-versioning.md) |
| Catalog defs for a model service | [ADR-0035](../adr/0035-one-catalog-def-contract.md) |
| How the market reads and installs | [ADR-0037](../adr/0037-plugin-market.md) |
| Observation vocabulary (`request`, `turn`, …) | [glossary](./glossary.md) |

---

## 1. What you are building

A plugin is a **self-contained package**: one bundled ESM entry plus the assets
the package ships, zipped. It is not a source tree at install time — the host
imports one file.

Three extension axes exist (ADR-0028). Pick one, or several in one manifest:

| Axis | You are providing | Declared with |
|---|---|---|
| `model-service` | an OUTBOUND wire: OCR can route models to your vendor | `wires: ['your-wire']` |
| `client-gateway` | an INBOUND claim: your product's traffic reaches OCR through the ingress proxy | `hosts: ['api.vendor.example']` |
| `client-adapter` | a Client Hub hook: setup/teardown/status for one AI client | `clientAdapter` in `createPlugin`'s result |

Most authors start with `model-service`.

### Naming: the id is a path component

`plugin.json`'s `id` becomes a directory name (`<pluginsRoot>/<id>.zip`,
`unpacked/<id>/`), so it is a slug:

- lowercase `a-z`, digits, `-`; must start alphanumeric;
- **the repository directory name must equal the id** — `plugins:build` refuses
  a mismatch (`scripts/build-plugins.ts`);
- ids starting with `ocr-` are RESERVED for app-owned packages: an operator
  install claiming one is refused.

If your product has two halves, name them by direction, not by vendor — a plugin
id says which half it is, because the two are peers:

```
vendor-gateway     the inbound half (ingress proxy claims)
vendor-models      the outbound half (a model-service wire)
```

A bare `vendor` says nothing about which one it is; do not use it.

---

## 2. The smallest working `plugin.json`

`plugin.json` is the SINGLE manifest truth: the packager validates it at build
time, the loader validates it at load time, and the market validates it when it
builds a card. One validator, so what you test is what ships.

```json
{
  "id": "acme-models",
  "name": "Acme Models",
  "version": "0.1.0",
  "apiVersion": 3,
  "type": "model-service",
  "wires": ["acme"],
  "description": {
    "en-US": "Acme's models, routed through this gateway.",
    "zh-CN": "<the same sentence in Chinese — the real text lives in your manifest>"
  },
  "logo": "logo.svg"
}
```

The two fields a first-time author gets wrong:

- **`apiVersion` is the plugin CONTRACT version, not your semantic version.**
  It is one integer, and today it is `3` (ADR-0036; engine 3 is the generation
  that added ADR-0049's `local-engine` axis). The gateway also still implements
  contract `2`, so an existing `apiVersion: 2` package keeps loading unchanged —
  do NOT republish an old plugin just to bump this field. Declare the contract
  you developed against; a package declaring a retired (`1`) or unknown (`4`+)
  one is parked as a disabled `incompatible` row.
- **`version` is yours** and must be a version the gateway can compare
  (`0.1.0`, `1.4.2-rc.1`). The market's update check compares this against what
  is installed, so a version string that does not parse silently disables
  upgrades for your plugin.

Common optional fields (each documented in `backend/src/plugins/types.ts`):

| Field | Why an author wants it |
|---|---|
| `logo` | the card's brand mark; a repo-relative path, served by the console |
| `description` | string or locale map — the card text |
| `changelog` | newest-first release notes, rendered like an installed plugin's |
| `presets` | provider definitions this package can pre-provision |
| `configSchema` | operator-facing settings, rendered generically by the console |
| `state` | files YOU write under `<ocrHome>` — what uninstall must delete |

`state` deserves a warning: list everything your package writes (tokens,
session maps, sidecars). Uninstall deletes exactly those; anything you forgot
stays on the operator's disk forever.

---

## 3. Writing the entry

The package exports `createPlugin(host)` and returns the object for each
declared axis. A model-service returns a provider factory:

```ts
import type { ModelServicePlugin, ModelServicePluginHost } from '../../backend/src/plugins/types.js';

export function createPlugin(host: ModelServicePluginHost): ModelServicePlugin {
  return {
    createProvider: (config) => new AcmeProvider(config),
    // Declare that every dial goes through host.fetch, so the core's proxy
    // split applies and the trace can stamp an honest egress (ADR-0022).
    dialsViaHostFetch: true,
  };
}
```

Four host-SDK rules that bite silently when ignored:

1. **Dial through `host.fetch`, never the global `fetch`.** The global one
   ignores the operator's egress proxy entirely — you go direct whatever they
   configured, and the trace cannot report where the bytes went.
2. **Throw the classes the host injects.** `host.UpstreamError` and
   `host.IrUnsupportedError` are matched by `instanceof` in the orchestrator; a
   look-alike object is not classified, retried, or surfaced correctly.
3. **Refuse what you cannot represent.** A parameter with no faithful target
   representation is a `400 unsupported_parameter` (via `IrUnsupportedError`),
   never a silent drop. Silently dropping `response_format` or a tool
   definition collapses an agent loop and nobody sees why.
4. **Resolve shipped assets from `host.pluginDir()`.** The package is a single
   flattened `index.js`; a path derived from `import.meta.url` of an inner
   source module does not survive packaging. Prompts, protos and data files must
   be read from that one asset root.

Anything that must outlive an upgrade (a device identity, a session map) goes
under `host.ocrHome()`, never beside the bundle.

---

## 4. Building and testing locally

Your repository is laid out as it would sit in a checkout:

```
your-repo/
  plugin.json
  index.ts
  logo.svg
  package.json          type: "module", plus YOUR runtime deps
  tests/
```

Build the package the way the release will:

```bash
bun install
bun run plugins:build        # in an OCR checkout, with your repo at plugins/<id>/
```

The packager (`backend/src/plugins/pack.ts`) does four things you should expect:

- **bundles third-party imports into one ESM entry** — a compressed host cannot
  resolve packages from disk, so a source-only package is refused;
- **refuses leftover external specifiers** — if it reports
  `still references external packages (…)`, import them statically;
- **refuses `import.meta.require`** — that API exists only under Bun; the
  package must run on the Node entry point too;
- **is deterministic** — same sources give the same bytes, so `--check` works
  in CI.

Load it in a dev gateway:

```bash
bun run dev                  # loads plugins/ from the checkout
# then, in the console: Plugins → Reload
```

Two more checks worth running before you publish:

```bash
bun run plugins:check        # packager --check + typecheck of plugin sources
bun run plugins:typecheck    # contract drift against the live host types
```

Typecheck matters more than it looks: Bun only transpiles. A host method gaining
a parameter — e.g. the executor gaining a `sessionId` argument — ships silently
without it.

---

## 5. Publishing so the market can install you

The market does NOT build your repository. It reads your manifest, then obtains
a package by ONE of two methods, declared per registry entry.

### 5a. `method: 'release'` (recommended)

Attach the packaged zip to a GitHub release. The market looks, in order, for:

1. a release asset named **`<id>.zip`** (e.g. `acme-models.zip`), or
2. the only `.zip` asset on the latest release.

Requirements the market enforces:

- the asset must be a package whose `plugin.json` declares **the same id** the
  market showed on the card — a swapped asset is refused before install;
- the release tag should be a version (`v0.4.0` → `0.4.0`) so update checks
  compare like with like. A tag that is not version-shaped falls back to reading
  `plugin.json` at that ref.

Why this is the default: nothing is built on the operator's machine, so an
install cannot fail on a missing toolchain, and the artifact you tested is the
artifact they get.

### 5b. `method: 'code'`
The market clones your repository, runs your own `bun install`, and bundles with
the same packager. Use it when you cannot publish release assets, and know the
costs:

- the operator needs **`git` and `bun`** on the machine — the card shows
  `git/bun missing` and disables Install when they are absent;
- **your dependency install runs on their machine**. That is the trust they
  extend by installing you at all, but it is why `code` is opt-in per entry and
  never the default;
- the build is laid out as `<workspace>/plugins/<id>/` with
  `<workspace>/backend` pointing at the GATEWAY's backend, because reference
  plugins import core helpers at runtime (`../../backend/src/plugins/catalog-def.js`),
  and `<workspace>/node_modules` pointing at the GATEWAY's dependency tree,
  because reference plugins also import the gateway's own dependencies
  (`protobufjs`) by bare specifier. A tree that cannot be satisfied that way is
  refused with a sentence naming the unresolvable specifier;
- a **private** repository needs no extra work: the token on the SOURCE that
  found it also authenticates the `git clone` (the market never puts it on the
  command line), and `egress: 'proxy'` sends the clone and the dependency
  install down the same side the card was read on. A token that GitHub REFUSES is
  retried anonymously, so a stale token cannot break a public repository's
  install — it only ever fails a genuinely private one.

`code` version semantics: **latest = your default branch**; an older version is
reachable only by a **tag** (the card lists your version-shaped tags). An upgrade
follows the default branch, not the registry pin.

### 5c. Private repositories

A private plugin repository is installable, but it answers **404 to an anonymous
read** — GitHub does not distinguish "private and you cannot see it" from "does
not exist". Without a token the market card therefore reads as a missing
plugin.

**The token belongs to whoever installs, not to you.** A customer has no access
to your organization's repositories, so their own GitHub PAT is useless here:
what works is a token YOU issue them — a **fine-grained** token, read-only, with
only the plugin repositories listed under *Repository access*, and an expiry.
Treat it as an authorization grant, not as an identity.

What the install side does with it (the market page's **Plugin sources** drawer):

| | |
|---|---|
| Where it is stored | a `token` field on the SOURCE, in `<ocrHome>/plugins/market.json`. There is no market-level token: a repository the committed registry names reads with `GITHUB_TOKEN` |
| Precedence | a source's own token is the ONLY thing any read of its repositories dials with — listing, manifest, logo, tags, the package download, and a `code` build's `git clone` (delivered through the child's environment, never argv). A registry repository has no source, so it uses `GITHUB_TOKEN` |
| Verification | the **sync** asks GitHub once per source and records WHY it failed (`401` expired, `404` not visible) — painted on that row |
| Console visibility | only `authenticated`, and a `github_pat_…abcd` hint |

No token VALUE ever reaches the console, so an edit form can only say *keep*,
*replace* or *clear*.

Two consequences worth planning for:

- **Scope, not validity, is what usually fails.** A fine-grained token that does
  not list your repository is valid and useless; the market reports
  `missing-or-private` and names the fix rather than saying "not found".
- **The token travels with an exported environment.** `ocr-env` archives ship
  secrets by design, so exporting an environment hands the token to whoever
  receives the archive.

### 5d. Without naming each repository: plugin SOURCES

An operator does not have to enumerate every repository. The market page's
**Plugin sources** drawer takes a target — `owner`, `owner/repo`, or
`owner/pattern*` — with an OPTIONAL token, and **Sync** scans them:

```
omnicell-router-plugins                 every repository of that owner
omnicell-router-plugins/qoder-*         the matching ones
omnicell-router-plugins/qoder-cli-models   exactly one
```

A source with no token scans **public** repositories; add a fine-grained PAT only
when it points at private ones.

The scan writes an index under `<ocrHome>/plugins/source-index.json` — never into
the committed `plugins/registry.json`. The market shows both together: a card from
the committed registry is badged **Official**, and a scanned card is labelled
with the source that found it.

What to know before using it:

- **It costs one API call per candidate repository.** A listing returns metadata
  only, so confirming "this one is a plugin" means reading its `plugin.json`.
- **Sync replaces the previous index.** It is a snapshot of the current sources.
- **A repository in both lists stays ONE card and reads as Official** — your
  deliberate entry wins, and a scan never relabels it.
- **Adding a source, or changing its scope or token, scans once automatically.**
  Add and Edit write the list, and a save that changes what a scan READS then
  issues the header's Sync verb in the background, so the new scope's
  repositories appear without a second click. A label-only save scans nothing.
  Replacing a token drops that row's old scan verdict, so it reads "not scanned
  yet" rather than reporting the previous token's result.
- **The scope is editable.** Change it in the same Edit dialog; the row keeps its
  label, token and add date, and saving scans the new scope once. The new
  scope must be a valid `owner` / `owner/repo` / `owner/pattern*` and must not
  collide with another source.

---

## 6. Getting listed in the registry
The registry is a tracked file in the OCR checkout:

```
plugins/registry.json
```

It is DATA, parsed with JSON5 (comments, single quotes, trailing commas are
fine), never imported — which is why it is a `.json` even though the array can
also be written as `export const plugins = […]` (that form is still read, so an
older file keeps working). A bare `owner/repo` string is the shorthand for
`{ repo, method: 'release' }`:

```json5
{
  // A `//` header comment is fine: JSON5, not JSON.
  plugins: [
    // shorthand: installs the zip your release publishes
    'acme/acme-models',

    // the same, spelled out with a brand the market can show
    {
      repo: 'acme/acme-models',
      method: 'release',
    },
  ],
}
```

**A packaged install has no checkout**, so it has no `plugins/registry.json` to
read. There the list comes from `<ocrHome>/plugins/registry.json` — a SNAPSHOT
the gateway keeps fresh by pulling this repository's own
`plugins/registry.json`, and the console's Plugin Market page shows that URL and
a single **auto-sync** switch. The URL is a constant, not a setting: the pulled
document is written straight into the registry tier, so an editable field would
be a way to hand the gateway an arbitrary plugin list. What an operator can do is
turn the pull off, in which case the `registry.json` already on disk (hand-written
or from an earlier pull) keeps serving. So a curated list ships without shipping
a file — it is the repository's own registry.

The full entry shape:

```json5
{
  repo: 'owner/repo',        // required
  method: 'release',         // 'release' (default) | 'code'
  ref: 'v1.2.0',             // pin a tag/branch/commit; absent = default branch
  subdir: 'plugins/acme',    // when one repository publishes several plugins
}
```

Notes that save a round trip:

- **`ref` pins what the CARD describes.** For `release` it selects the tree read
  when the tag does not name a version; for `code` the card shows the pinned
  version while an upgrade follows the default branch.
- **`subdir`** is for monorepos: the directory holding `plugin.json`.
- an unknown `method` is REFUSED, not defaulted — a typo must not silently pick
  a different acquisition path.

### How to propose your repository

1. **Make the repository public** and confirm it carries `plugin.json` at the
   root (or at the `subdir` you propose).
2. **Publish the package** (a release asset named `<id>.zip`, or tell us you
   are `method: 'code'`).
3. **Check what the market will see** before asking anyone:

   ```
   GET https://api.github.com/repos/<owner>/<repo>/contents/plugin.json
   ```

   You should get a base64 `content` field. If this 404s, the market will show
   "no plugin.json" and nothing else matters.

4. **Open a pull request** to this repository's `plugins/registry.json` adding
   your entry, with:
   - the repository URL,
   - the chosen `method` (and `ref`/`subdir` if any),
   - one line on what the plugin does and which axis it occupies.

   A registry entry is a *listing*, not an endorsement of your code: the
   operator still installs explicitly, and uninstall removes exactly what the
   package declared.

### What the market does with your entry

Once listed, the console reads your repository and builds a card from your own
manifest — validated with the LOADER's validator, so a card can never offer a
package this host would refuse:

- `name`, `version`, `description`, `wires`/`hosts`, `changelog` come from
  `plugin.json`;
- the logo is fetched once and cached under `<ocrHome>/plugins/market-cache/`;
- `compatible: false` is shown BEFORE an install click when your `apiVersion`
  falls outside this host's supported window (`2–3` today);
- your repository's current version feeds the plugin update monitor, so pushes
  and releases become visible as "upgrade available".

Caching is thirty minutes per repository (`MARKET_CACHE_TTL_MS`). Publishing a new
version is therefore visible to operators within that window (or immediately on a
manual refresh) — you do not need to ask for a re-listing.

---

## 7. Checklist before you publish

- [ ] `plugin.json` id equals the repository directory name, is a lowercase slug
- [ ] `apiVersion` is the contract you developed against (`3` today; `2` still loads)
- [ ] `version` parses as a version — the update monitor compares it
- [ ] every byte you dial goes through `host.fetch`
- [ ] refusals use `host.UpstreamError` / `host.IrUnsupportedError`
- [ ] shipped assets are read from `host.pluginDir()`
- [ ] mutable state lives under `host.ocrHome()` and is listed in `state`
- [ ] `bun run plugins:check` is green
- [ ] the release asset is named `<id>.zip` and installs cleanly from a fresh
      gateway
- [ ] install → upgrade → uninstall leaves nothing behind

---

## 8. Getting help

- Behavior questions belong in this repository's issues.
- A market READ failure has its own vocabulary on the card: `no plugin.json`,
  `invalid plugin.json: …`, `no installable package: …`, `git/bun missing`,
  `compatible: false`. Quote that sentence — it names the exact gate that
  refused you, and every one of them is a different fix.
- If your plugin loads but misbehaves, the console's captures, failures and
  request traces are the place to start; those are observation surfaces (see the
  [glossary](./glossary.md)), not part of your package.
