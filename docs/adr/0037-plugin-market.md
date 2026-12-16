# ADR-0037 — The Plugin Market: A Registry of Repositories, One Install Pipeline

- **Status:** Implemented
- **Date:** 2026-12-01
- **Relates to:** [ADR-0017](./0017-client-gateway-plugins.md) (plugin contract and the install surface), [ADR-0029](./0029-package-lifecycle.md) (install/upgrade/rollback), [ADR-0032](./0032-plugins-are-optional.md) (no release ships a package — a plugin is something the operator ADDS, so discovery is the missing half), [ADR-0036](./0036-plugin-engine-versioning.md) (the engine gate a market card must not bypass)

## Context

ADR-0032 made plugins optional and removed every automatic package source: a
fresh install has zero plugins, and the only way to add one is the console's
upload button with a `.zip` the operator already has on disk. That is correct
and it is also incomplete — the operator has to know that a plugin EXISTS, which
repository publishes it, and which release asset is the package, before the
upload button is any use at all.

The repositories that publish the reference packages already carry everything a
catalog needs: a `plugin.json` the loader validates, a `logo` asset, a version,
a description and a release history. What was missing was one place that lists
the repositories worth looking at, and one console page that reads them.

Two constraints shape the answer:

- **The list must be operator-curated, not a remote index.** A gateway must not
  phone home to a service the operator does not control to learn what plugins
  exist. The registry is a file in the operator's tree.
- **A market install must be the SAME operation as an upload.** Two paths that
  agree today drift the moment one gains a gate — a version check, an engine
  park, a rollback. A market that installed a package the upload route would
  have refused is a feature that ships bugs.

## Decision

### 1. The registry is a DATA file beside the plugin sources

`plugins/registry.json` carries a `plugins` array (JSON5, so a `//` header
comment is fine). Each entry names a GitHub repository — a bare `owner/repo`
string, or `{ repo, ref?, subdir?, method? }` for a pin, a monorepo, or a source
build.

The file is **parsed, never imported**. The backend's `rootDir` is `backend/src`,
and the packaged host is a compiled binary with no checkout to import from; a
static import would break `tsc -p backend` and the release build both, which is
why the file ships a `.json` extension even though it is authored as a module
would be (`export const plugins = […]` is still READ, so an old operator file
keeps working). JSON5 does the parsing: comments, single quotes and trailing
commas are what makes the file pleasant to hand-edit. The array is located by
bracket-matching a line-anchored assignment AFTER comments are stripped — the
file's own header prose mentions `plugins` and brackets, and a naive
`find("plugins = [")` over raw text started there and fed JSON5 a fragment of a
sentence (a market grid that was silently empty). For the same reason the "this
is a whole JSON document" test runs on the COMMENT-STRIPPED text: a `.json`
registry whose first line is a `//` header must not be mistaken for a TS module
and rejected with `no plugins array found`.

Precedence, first existing file wins, and a MALFORMED file is an error rather
than a fall-through (a typo must not silently promote the next tier):

1. `$OCR_PLUGIN_REGISTRY` — absolute path (operator / test override)
2. `<ocrHome>/plugins/registry.json` — per-environment, survives a checkout
3. `plugins/registry.json` — the checkout, resolved from this module's location

A tier that cannot EXIST is not listed. Inside a `bun build --compile` snapshot
(the desktop sidecar) `import.meta.url` lives on the virtual embedded FS, so the
repo-relative walk resolved to `B:\~BUN\root\…` — two dead entries in the "tried"
list that only taught the operator to hunt on a drive they do not own. A packaged
host has no checkout by definition (ADR-0032), so tier 3 is omitted there and the
list names exactly what was reachable.

`/plugins/` stays gitignored for plugin SOURCES; the registry file is the one
tracked exception (`/plugins/*` plus `!/plugins/registry.json`). A registry is
config, not a vendored plugin.

### 2. One reader, the LOADER's validator

`backend/src/plugins/market.ts` is the only module that reads the registry, and
it validates each repository's `plugin.json` with `validatePluginManifest` — the
same function the loader and the packager call. A market card therefore cannot
describe a package this host would refuse, and the card states
`compatible: false` (from `pluginEngineCompatibility`, ADR-0036) before the
operator clicks Install.

A repository the market cannot read is still a card. It is a repository the
operator listed; hiding it would make a typo look like a missing plugin.

### 3. Reads are cached on disk, per repository

`<ocrHome>/plugins/market-cache/<repo>.json` holds one row and its logo file,
read through for **thirty minutes** (`MARKET_CACHE_TTL_MS`). Ten minutes was the
first guess and it was too short: a manifest, its release assets and its star
count move over DAYS, so every cold console visit inside the window cost one
GitHub round trip per card to learn nothing. Thirty minutes keeps a stale
tolerance an operator can live with while cutting the steady-state read rate to
a third — and the console's Refresh forces a re-read at any moment, so nothing is
silently old.

**A cached row carries the RULE that produced it.** `CachedRow.ruleVersion` is
stamped on every write, and a row stamped by an older rule is a MISS: a change to
HOW a row is composed (the `auto` method resolution, for one) makes previously
cached rows not merely old but WRONG, and serving one keeps a plugin on the
source-build path for the whole TTL. Bumping `CACHE_RULE_VERSION` is therefore the
invalidation mechanism, and it is the ONLY reason a TTL-bypass would ever be
needed.

Precisely because of that stamp, `auto` rows are cached like every other row. An
earlier revision bypassed the cache for them, reasoning that a resolved method
must never be remembered — the cost being a full GitHub re-read (up to five calls
per card) on EVERY read of a scanned plugin. The stamp gives the same correctness
for one re-read per rule change.

The logo is cached as a FILE beside the row and re-fetched only when the manifest
names a different one: a brand mark does not age. The SOURCE INDEX has no TTL at
all — it is the product of an explicit verb, rewritten only by another scan.

Reads go through the GitHub **API**, not `raw.githubusercontent`: the raw host
is unreachable on some networks while `api.github.com` answers, and every file
is then read from the same host as the stars/last-push answer — one 60/hour
budget instead of two, with the optional `GITHUB_TOKEN` (`harness/common/github.ts`)
applied to both. The files are base64 `content` in the contents endpoint; the
default branch a read pins to comes from the repository metadata answer, never
an assumption of `main`.

**An API refusal falls back to raw, and a 403 rate limit is named as one.** The
API is the primary read, but a gateway whose anonymous 60/hour budget is spent
(or whose network cannot reach `api.github.com`) must not turn a public plugin
repository into a "PRIVATE or does not exist" card. `fetchRepoFile` therefore
tries `raw.githubusercontent.com` for the SAME file after an API refusal (403,
404, 429, 5xx, or a transport error; `HEAD` stands for the default branch), and
keeps the API's diagnosis if raw fails too. GitHub uses 403 for both a
permission refusal and an exhausted budget, so `failureInfo` reads
`x-ratelimit-remaining` and the JSON `message`: a rate limit gets a
wait-or-configure-a-token sentence, never the fine-grained-token scope hint.

A failed re-read keeps the LAST GOOD row and reports `stale`, which is the
difference between "this plugin is gone" and "this gateway could not reach
GitHub". A row with no previous answer says what failed instead of vanishing.

The install state (`installed`, `installed.updateAvailable`) is composed from
the LIVE plugin list on every read, never cached: a plugin installed a minute
ago must read as installed over a manifest answer that is nine minutes old.
**Provenance (`origin`, `originLabel`) is composed live for the same reason.** It
is a property of the ENTRY — rebuilt from `market.json` and `source-index.json`
on the same read — not of the manifest answer the row was cached with, so a
cache hit (which never reaches `fetchRow`) still takes the entry's current
`originLabel`. Without that, renaming a source left its old name on every card
until the thirty-minute TTL expired.

### 3b. The console holds the last answer in memory (SWR, and where NOT)

The backend cache above is a DISK cache that survives restarts and is what spares
the GitHub budget. The console needs a second, much smaller layer, because a page
that remounts currently blanks for a network round trip even though the answer is
sitting in the backend's cache.

`lib/swr-store.ts` is that layer, and it is deliberately ~150 lines rather than
`swr` / `react-query`: this console has no query library and the whole contract
fits in four sentences.

- **A read is SHARED.** Two components asking for one key issue ONE request; a
  third mounting mid-flight joins it.
- **Stale is painted, then revalidated.** A remount shows the last known answer
  immediately and refreshes behind it — no skeleton, no blank grid.
- **A failed revalidate never discards a good answer.** The error is published
  BESIDE `data`, so a caller can say "could not refresh" instead of "no data".
- **A superseded read is CANCELLED.** `invalidate`, an `enabled` flip and the last
  unsubscribe abort in-flight work, so a slow response for the old key can never
  land on the new one.
- **Revalidation has ONE trigger set**: mount-after-`staleTime`, explicit refresh,
  window focus (per-key throttle) and network reconnect.

**`staleTime` is ZERO on both plugin keys, and that is the considered value.**
The number only decides whether a remount spends ONE local round trip; the
expensive read is the backend's, and that is guarded by `MARKET_CACHE_TTL_MS`. A
front-end window therefore buys milliseconds and costs correctness on exactly the
path that matters — install, upgrade, or a change from another tab leaving a stale
badge. Zero means "always revalidate locally, upstream almost never".

It is built on `useSyncExternalStore`, matching `download-manager.ts` — the
codebase's existing answer to "shared state without a state library".

**What it must NOT become.** The backend cache is NOT replaced by it: the store
dies with the tab, so it cannot spare a request after a restart, which is the
whole point of the disk cache. And the store is not a global cache for every
console read — a key earns one only when a page remounts often enough that the
round trip is visible. Market rows qualify; a once-per-session settings read
does not.

**Where it follows the general SWR contract, and where it deliberately stops.**

| Capability | Status |
|---|---|
| request dedupe, stale-while-revalidate, keep-data-on-error | yes — the core |
| `staleTime`, `enabled` (conditional fetch) | yes |
| reference-stable snapshot (`useSyncExternalStore`) | yes — a fresh literal is an infinite render, not a slow one |
| **cancellation** (`AbortSignal` into the fetcher, abort on invalidate / disable / last-unsubscribe) | yes — a late answer must never land on a key the caller moved past |
| **retry with exponential backoff** (default 2, `retrying` published) | yes — a network blink is not an answer |
| `revalidateOnFocus` / `revalidateOnReconnect` | yes, per-key opt-out |
| `mutate` (optimistic write, returns the previous value for rollback), `primeSwr` | yes |
| `onSuccess` / `onError` | yes — a caller hook instead of an effect over `data` |
| `keepPreviousData` (paint the OLD key while a new one loads) | **no** — no paginated read needs it yet; adding it without a consumer would be dead options |
| infinite / paginated queries, suspense, offline cache, per-key GC timers | **no** — out of scope for a console that reads whole snapshots |

The stopping point is a rule, not a shortcut: a capability is added when a
caller needs it, and the options object stays small enough to read in one screen.
`keepPreviousData` is the named next step if a paged read appears.

### 3a. The side is the operator's choice, and it is NOT the provider split

A market read is console traffic, not model traffic. It must not borrow
`proxy.includes/excludes` (that list is scoped to providers) and it must not
silently change what existing provider traffic does.

The setting is `egress: 'direct' | 'proxy'` in `<ocrHome>/plugins/market.json`
— beside the other plugin artifacts (`disabled.json`, `registrations.json`),
never in `config.yaml`, because that schema is versioned and frozen (ADR-0016)
and one enum owned entirely by this feature does not earn a migration. Default
`direct`.

`proxy` resolves through the ONE endpoint resolver every other proxied call
uses (`egressEndpointUrl()`: `proxy.url` in manual mode, the Clash mixed port in
mihomo mode) and dials it through `fetchViaProxy`, which is exported for exactly
this "the caller already decided the side" case. With no usable endpoint the read
REFUSES (`egress-unavailable`) rather than falling back to direct — the operator
asked to keep this traffic off their real address, and a silent direct dial is
the leak that choice prevented.

`utils/proxy.ts` is NOT widened for this: `proxiedFetch`'s signature is shared
by every provider dial site, and adding arguments for one console reader would
invite every future caller to think the egress seam is theirs to extend. The
market composes the two existing primitives instead.

### 4. The package comes from the repository, per its declared METHOD

`method: 'release'` (the default) — the packaged zip the repository publishes: a
release asset named `<manifest.id>.zip` (or the only `.zip` attached), or the same
file committed at the repository root. A repository that publishes neither is a
card with `packageError` and a disabled Install.

`method: 'code'` — build from the repository SOURCE, the way
`bun run plugins:build` does. The ref is the entry's `ref`, else the repository's
DEFAULT BRANCH: a source tree IS the product, so "latest" is the branch, and a
repository that publishes no release has no "latest release" to name. An OLDER
version can only be reached by a TAG, so the card also lists the repository's
version-shaped tags as the older versions on offer.

Two costs are stated, not hidden: a source build needs `git` and `bun` on the
machine (the card shows `git/bun missing` and disables Install when they are
absent, from a cached `git --version` / `bun --version` probe), and it runs the
repository's OWN dependency install. That is why `code` is opt-in PER ENTRY and
never the default.

### 4a. A source build happens in a CHECKOUT-SHAPED workspace

The reference plugins import shared core helpers by a checkout-relative path —
`qoder-models` pulls `plugins/catalog-def.js` (the ADR-0035 mapper) as a RUNTIME
import, and `qoder-cli-models` does the same. Bundling such a tree in a flat temp
directory fails with `Could not resolve: "../../backend/src/plugins/catalog-def.js"`,
which is a LAYOUT error, not a repository error.

So a `code` build is laid out as the plugins were authored: the checkout becomes
`<workspace>/plugins/<id>/`, and the workspace ROOT carries the two things a
checkout root carries — `<workspace>/backend` is a **junction** (link on POSIX)
to THIS gateway's backend, and `<workspace>/node_modules` is a junction to THIS
gateway's dependency tree. The plugin then resolves the core it was written
against AND the core's own dependencies (`protobufjs`), at the paths it names,
with no copy of the gateway's sources. `bundlePluginDir` — the SAME packager
`plugins:build` uses — bundles from there, so a market-built package is the
artifact that command would have produced. A tree that cannot be satisfied even
so is refused with a sentence naming the unresolvable specifier, never a bare
bundler message.

**A host may carry no TypeScript, and the layout must not assume it does.** Two
of the three deployment shapes have no `backend/src` on disk: a prebuilt
distribution and the desktop installer both ship the compiled `backend/dist`
only (the desktop sidecar is a compiled Bun binary whose `import.meta.url`
points inside its own snapshot, `file:///…/~BUN/root/…`). `gatewayBackendDir()`
therefore resolves, in order: a validated `OCR_BACKEND_DIR` (the desktop shell
points it at the `backend/` it installs as a resource), the module location,
`backend/` beside `process.execPath`, then `backend/` under the working
directory — and a candidate only wins when it actually carries `src/plugins` or
`dist/plugins`, so a moved override is skipped rather than trusted.
`<workspace>/backend/src` then links to whatever that directory carries (`src`
when present, the COMPILED tree otherwise), and `<workspace>/backend/dist`
stays reachable too — the plugin's `../../backend/src/plugins/…` specifier keeps
resolving in every shape. A host that carries neither tree is a refusal naming
the directory, never a half-linked workspace that fails later inside the
bundler. On Windows the desktop's resource directory is a verbatim path
(`\\?\C:\…`). `path.resolve` keeps that prefix, and a junction whose target
still carries it is invisible to the bundler (`existsSync` through the link is
false, so the build reports `Could not resolve` for a file that is on disk).
The resolver and the link step strip `\\?\` and `\\?\UNC\` before any check or
junction, so the target is an ordinary path.

The gateway dependencies a bundle-only plugin needs are part of that carry: the
desktop installer lists `<backend/dist>`, `<backend/package.json>` (so Bun
classifies the compiled `.js` as ESM) plus `node_modules/protobufjs` and
`node_modules/long` (its only dependency) as resources, and
`plugin-market-source.test.ts` guards the list by scanning every package.json-less
plugin for bare RUNTIME imports and failing when one is not carried.

### 5. Installing is the upload pipeline, reached with downloaded or BUILT bytes

`/api/admin/plugins/market/install` takes `{ repo, ref? }`, obtains the bytes by
the row's method (`prepareMarketPackage`: download for `release`, source build
for `code`), and refuses the result unless the zip's manifest id equals the id
the card advertised — a repository that swapped its asset, or a branch that
moved to a different plugin, must fail here, before anything lands.

The bytes then go through `installPluginBytes` (`plugins/install-run.ts`), the
one pipeline the upload verb also uses: version gate, engine parking, discard
and roll-back on a failed load, preset registration, pool refresh. Neither route
re-implements any of it.

### 6. The console page is a view

The plugin family is THREE views of one subject, not three subjects:

| Path | What it changes |
|---|---|
| `/plugins/installed` | THIS machine's state — upload, enable, uninstall, settings |
| `/plugins/market` | reads remote repositories the registry names (and installs) |
| `/plugins/updates` | compares the two, and upgrades |

The nav lists the family ONCE; a tab strip in the page header
(`PluginFamilyNav`) moves between the views. Three peer nav entries for one noun
was the noise, but a `?tab=` VIEW state would have cost each view its own
bookmark — `/plugins/installed?plugin=…` is a real deep link the Client Hub
emits, and the market and updates pages are distinct destinations an operator
returns to (Back, history, a pasted URL).

`/plugins` itself is the retired flat address: one `<Navigate replace>` hop to
`installed`, CARRYING THE QUERY STRING (a bare redirect would drop `?plugin=`).
The footer/nav never points at `/plugins` again.

`groupIdForPath` resolves through `ROUTE_META_KEYS` before the nav rows, because
a family can own sibling paths that no nav entry lists — otherwise the market and
updates views would select the wrong sidebar group.

Naming is NOT changed on either side: the console's plugin pages keep
**Plugins** (`nav.pluginsManage`) and the harness plugin catalog keeps
**Plugin Management** (`nav.plugins`). They read alike, but the two live under
different parent groups (System & Settings vs Harness) and each supplies its own
context — a nav row is never read without its group heading above it. Renaming
for a collision that the grouping already resolves would churn eight locales for
nothing, and "Agent Plugins" would invent vocabulary the product does not use.

It never edits the registry (that file is the operator's) and its only writes
are the install verb and the route switch. The installed plugins page links to
them; the nav lists the family once.

### 7. Version monitoring and upgrades

The market answers "what could I install"; the updates surface answers "what did
I install, and has its repository moved?". They share the SAME read (`loadMarket`
— one registry, one cache, one transport), so the two pages cannot disagree about
which version is current.

**Identity.** An installed plugin is matched to a registry row by TWO facts, in
order: the provenance ledger (`<pluginsRoot>/sources.json`, written at market
install time — the only evidence of WHERE an install came from), then the
plugin's own manifest id (the fallback for an install that predates the ledger).
`plugin.json` carries no repository, so without the ledger a dev-tree install or
a renamed id could never be traced back; without the id fallback a package the
operator uploaded by hand would stop reading as installed on its own card.

**"An update" is a comparison, not a difference.** A row is an update only when
the repository's current version is NEWER than the installed one
(`compareVersions`). A plugin at or above its repository is `upToDate`; a row
whose own manifest could not be read is `unmonitored` — "could not read" is never
reported as "current".

**One install path, three verbs.** `/plugins/market/install`, a single
`/plugins/:id/upgrade`, and the bulk `/plugins/upgrades/run` all go through
`installFromMarket` (`plugins/market-install.ts`): resolve the row, obtain the
bytes by its method, verify the zip declares the row's id, land it through
`installPluginBytes`, record provenance. The bulk run is SEQUENTIAL so a middle
failure leaves the packages before it upgraded and names the one that did not.

**A downgrade is the operator's word, not a guess.** The version gate in
`installPluginPackage` refuses a lower version because the upload picker cannot
tell a mistake from a rollback. Pinning a `code` ref (the console's version
picker) IS that statement, so only that path passes `allowDowngrade`; a plain
upgrade never does.

### 8. Private repositories — one token per scope, two tiers

A PRIVATE plugin repository answers **404 to an anonymous read**, deliberately:
GitHub does not distinguish "private and you cannot see it" from "does not
exist". Without a token such a repository is therefore indistinguishable
from a missing plugin, and that is the one failure an operator cannot diagnose
from a card.

There is exactly ONE place a token can live, and it is a FIELD OF A SOURCE:

| Row | What it authenticates with |
|---|---|
| a repository a SOURCE found (`market.json` → `sources[].token`) | that source's own `token`; absent means ANONYMOUS |
| a repository the committed `plugins/registry.json` names | `GITHUB_TOKEN`, the env lever that predates sources |

There is **no market-level credential** — no saved token, no token file, no route
to set one. A token is not a thing the market owns; it is an attribute of the
scope it belongs to. (An earlier revision kept a separate saved token for the
registry's reads. It answered nothing the source field cannot, needed its own
file and two routes, and made "where does this credential come from?" a
two-place question. It was removed.)

Because a source's token is the ONLY credential a scanned row ever has, it must
be used for **every** read of that row — the metadata, the manifest, the logo,
the tag list, and the package download. One request falling through to the env
tier is a private source that half-works, which is worse than one that fails.

**A `code` build is a read too, and it leaves the process.** `git clone` and the
plugin's `bun install` are CHILD PROCESSES: nothing about the market's `fetch`
credential reaches them, so a private repository read its card perfectly and
then failed at the clone with `Invalid username or token` — and the failure was
even appended "ref is not a branch or tag", sending the operator after the wrong
thing. The build therefore resolves the SAME scope into a child environment:
`rowAuthToken(key)` turns the three read-side answers into a concrete credential
(the source's own token, NOTHING for a token-less source, `GITHUB_TOKEN` for a
registry entry), and it rides `git` as an `http.https://github.com/.extraheader`
via `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_0` / `GIT_CONFIG_VALUE_0` — never argv,
which any process on the machine can read. `GIT_TERMINAL_PROMPT=0` is set for the
same reason: a gateway has no terminal, and a prompt would hang the build. The
dependency install gets the proxy but NOT the token: a GitHub PAT has no business
in an npm resolver, and `GIT_CONFIG_*` would hand it to any `git` a prepare
script spawns. An authentication refusal is worded as one (naming the scope that
failed), because "no such branch" and "your token cannot read this" ask the
operator for opposite fixes. A TLS/DNS failure is the THIRD answer and gets its
own sentence naming the side it used — the field report that started this was
`SSL_ERROR_SYSCALL` presented as "ref 'main' is not a branch or tag". The side is
`http.proxy` in that same env channel rather than `https_proxy`, and the ambient
`https_proxy`/`HTTPS_PROXY` are dropped from the child: this gateway commonly
runs with them pointed at its own ingress proxy, and an inherited value would
route a clone back through the gateway that started it. `http.version` is pinned
to `HTTP/1.1`, because flaky TLS behind a proxy resets git's multiplexed HTTP/2
pack upload far more readily than a plain body.

**A refused credential is retried ANONYMOUSLY, exactly once.** GitHub answers
`401` to a bad credential even for a PUBLIC repository, so a token that expired —
or a fine-grained one that lost repository access — would break an install that
needs no credential at all. The retry costs nothing when the repository really is
private (that clone fails exactly as it would have), and it turns a stale token
from "nothing installs" into "everything public still installs". A TRANSPORT
failure is never retried: the token was not the problem, and a second attempt
would only double a slow timeout. When the retry succeeds the build says so in
its log — a token that works for the card's API read and not for the clone is a
scope problem the operator can fix, not a silent downgrade.

**The build workspace is the checkout's shape, root included.** A source tree is
built as `<workspace>/plugins/<id>` beside `<workspace>/backend` (this gateway)
and `<workspace>/node_modules` (this gateway's dependency tree). The second link
is not decoration: the reference packages import `protobufjs`, which is a
dependency of the GATEWAY rather than of the plugin repository (those carry no
`package.json`), and in a checkout the walk up from `plugins/<id>` finds it
there. Without it the bundler answers `Could not resolve: "protobufjs"` — a
message that blames the author for a layout the market chose. In a host with no
sources the `backend` link is a DIRECTORY whose `src` child links to the carried
compiled tree, so the same specifier resolves (see §4a).

**A granular token is a SCOPE answer, not "missing".** A fine-grained token must
list the repository explicitly under Repository access, and a plain market read
cannot tell that apart from "the plugin does not exist" — so the 404 sentence
names which scope was tried and what to change. A bare "not a plugin" would send
a customer with a mis-scoped token hunting the wrong problem.

**Downloading a private asset is NOT symmetric with reading it.** GitHub
redirects a private release asset to `objects.githubusercontent.com`, and that
host REJECTS a request carrying `Authorization`. Following the redirect with the
default `redirect: 'follow'` replays the header onto the storage host and fails
with a bare 400. `fetchBytes` therefore follows redirects MANUALLY: the token is
sent on the first hop and stripped for every hop that leaves the source host.

**A token that cannot see a repository is a SCOPE answer, not "missing".** A
fine-grained token must list the repository explicitly under Repository access,
and a plain market read cannot tell that apart from "the plugin does not exist" —
so the 404 sentence names which scope was tried (the source'own token, or the
environment one for a registry entry) and what to change. A bare "not a plugin"
would send a customer with a mis-scoped token hunting the wrong problem.

**A `403` is a PERMISSION answer, and it is counted apart.** A fine-grained token
can LIST a repository's name (`/orgs/{org}/repos` answers it) while `Contents`
stays at No access, so the manifest read fails with `403`. Counting that as
"not a plugin" told the operator a plugin repository had no manifest — the scan
looked clean and the card count was silently short. So the three answers are
three counters: `404` = readable, genuinely no manifest (`notPlugins`); `403` =
listed but unreadable (`forbidden`, with the repositories NAMED so the fix is
"grant Contents: Read-only on these"); `401` on EVERY read = the source's
credential is unusable, reported once as a source error rather than as a pile of
non-plugins.

There is deliberately **no "verify this repository" verb** — neither a route nor
a panel. The scan asks GitHub once per source and records WHY it was refused
(`401` expired, `404` not visible to this token), so the verdict is a property of
the ROW the operator can fix, it survives a reload, and it costs no request the
scan did not already pay.

The console never receives a token VALUE: a source row reports `authenticated`
plus a masked `github_pat_…abcd` hint, sufficient to match it against the token
list on GitHub.

### 9. The market is ONE list with TWO origins

Every card has exactly one kind of entry. What varies is where it came from:

| `origin` | Meaning | Console |
|---|---|---|
| `official` | a repository in the committed `plugins/registry.json` | badge **Official** |
| `source` | a repository a **scan** of a configured source found | the source's own **label** |

There is no third category and no "private plugin" concept. A source may point at
public or private repositories, and which one it is, is the operator's business
rather than a category the product invents — the label says which of THEIR sources
found the card, which is the question an operator actually has.

**The label is REQUIRED, not an optional caption.** Every card a scan produces is
attributed by its source's label (the Console column above), so a source without
one would leave its cards printing nothing useful. The label is also the only key
`relabelSourceEntries` can match a display-name change on. So `POST` / `PATCH`
`/plugins/market/sources` answer `400` for a missing or blank label
(`requireSourceLabel`), and the console's form validates the same rule before
sending. `writeMarketSettings` still accepts a row with no label so an install
whose `market.json` predates the rule keeps its scope (the scan then falls back to
`target` when printing), but no write verb can produce such a row any more.

The committed registry is ONE input; the other is an index a scan produced:

```
per source: `owner` / `owner/repo` / `owner/pattern*`
  → list that owner's repositories (one listing per owner)
  → one plugin.json read per candidate
  → <ocrHome>/plugins/source-index.json
```

**Discovery is N+1 by construction.** A listing returns repository METADATA, never
file contents, so "is this a plugin?" costs one `plugin.json` read per candidate.
That is why it is an explicit verb (**Sync**) writing an INDEX, never something a
page load recomputes. The console issues that same verb itself after a save that
changes what a scan READS — a new source, a changed scope, a replaced or cleared
token — so a just-added scope does not sit invisible behind a second,
easily-missed click; a label-only save issues nothing.

**Merge rules.** A repository present in BOTH stays ONE card and reads as
`official` — the curated list is the stronger fact, and a scan must not relabel a
deliberate entry. A repository whose manifest is missing or invalid is recorded by
the scan but never becomes a card. The console offers a "third-party" filter for
the case where the merged list is long. A registry that is missing, malformed or
empty is a REPORTED problem, not an empty market: the scanned half was read from
repositories the curated list knows nothing about, so it still becomes cards and
the problem is stated ABOVE them. Only an empty UNION turns the page into the
explanation — and the update check then reports every install as unmonitored.

### 9a. One id comes from one repository

The plugin `id` is the INSTALL identity: the package on disk, the preset row, the
provenance ledger, the update monitor and the config store are all keyed by it.
Two repositories declaring one `id` is therefore not a cosmetic duplicate — it is
a collision that would let either install silently REPLACE the other, rewriting
its provenance so the update panel would then compare against the wrong
repository.

Nothing in the format prevents it (a third party can write any `PLUGIN_ID`), so
the rule is enforced in three layers, weakest to strongest:

1. **Marked on the card.** Every row sharing its id with another row carries
   `conflict: { id, repos }`, and the console states `ID conflict` ON the id line
   with the peer repository named in the tooltip. Visible before the operator
   reaches for a button.
2. **Install disabled.** The card's Install button is disabled with that
   explanation, so the collision is never a click away from damage.
3. **Refused at the verb.** `installFromMarket` answers `409` — twice: for a row
   the market marked as collided, and for a plugin whose PROVENANCE names a
   different repository (the registry entry may have been removed while its
   plugin is still installed, and that installed copy must not be replaced by
   another repository's package with the same id).

Deliberately NOT resolved by picking a winner. "Official beats third-party" reads
well until the operator's own fork is the one they want, and auto-renaming an id
would break the plugin's config and preset keys. The fix is the operator's, and
the interface names it: remove one of the two from the registry or the sources.

**Sources carry their own token.** `token` is a FIELD of a source and is
optional: an empty one means public repositories only, which is what makes "add a
repository" work without pasting a secret.

**A scanned row's METHOD is resolved, never assumed.** A registry entry DECLARES
`release` or `code` and the market takes it literally — the operator wrote it
down. A scanned entry declares nothing: the scan learns that a repository has a
`plugin.json`, and nothing about whether the author also publishes a package.
That entry is therefore `auto`, and `resolvePackage` decides at card-read time —
a published release asset first, a committed zip next, and a source build only as
the fallback. Hard-coding `code` for scanned rows (what shipped first) put git +
bun in the path of a plugin that ships a ready-made zip, and made one repository
install differently depending on whether a registry or a source named it. The
card always states the CONCRETE method it resolved, so `auto` never reaches the
console or the install verb. Because the answer is discovered at CARD-READ time,
a cached row that already states a concrete method is still valid — but one
composed under an older RULE is not, so every row carries `CACHE_RULE_VERSION`
and a row stamped by a previous rule is a miss (see §3). `auto` rows are cached
like every other row; bypassing the cache for them instead cost a full GitHub
re-read (up to five calls per card) on every read.

**A REMOVED source takes its cards with it.** Deleting a source row prunes the
index of every entry no REMAINING source's scope can reach
(`pruneSourceIndexForRemovedSource`) — an entry only the deleted scope could see
is a card backed by nothing, still offering a plugin and naming a row the drawer
no longer lists. The prune tests SCOPE, not attribution: an entry a remaining
(overlapping) source still matches is KEPT, because `via` is a display label a
rename or a shared label can misstate — the next sync re-derives it. Removing
the last source clears the index entirely (the state returns to `not-built`)
rather than leaving a "ready, zero entries" file. Everything else still comes
from the explicit Sync: that remains the only verb that ADDS or RE-DERIVES
entries, and a page load never recomputes the index.

### 10. Credentials are SCOPED, not pooled

There is no credential pool, no discovery union, and no market-wide token. A
GitHub token belongs to exactly ONE scope, and which scope it is says everything
about when it is used:

| Where the token lives | What it authenticates |
|---|---|
| a SOURCE row's `token` field (`market.json`) | every read of the repositories THAT source found — listing, manifest, logo, tags, package download |
| `GITHUB_TOKEN` | the committed registry's own card reads (a registry entry has no source to borrow from) |

The rules that keep the scopes from bleeding into each other:

- **A source row never inherits the env token.** `marketAuthHeaders(null)` means
  ANONYMOUS, deliberately not "use the default": a scan whose reach depended on
  ambient configuration would answer a question the operator never asked, and
  "why did this owner suddenly succeed?" would have no answer on the page.
- **ALL of a scanned row's reads use that row's token.** The tag list once fell
  through to the env tier while the manifest read used the source's — a private
  source that half-works is worse than one that fails, and it is pinned by a test
  that records the `Authorization` header of every request.
- **One dead source does not stop the run.** Its row carries the error and the
  scan continues; only when EVERY source fails is the run refused, because an
  empty index would read as "you have no plugins" when the truth is "we could not
  ask".
- **A token VALUE never appears in a route, a log or browser history.** Sources
  are written through a route whose body carries the value, and every answer
  reports `authenticated` plus a masked hint only.

Two earlier revisions are gone and must not come back: a pooled LIST of tokens
(per-row ids `tk_a1b2c3`, four extra routes, a discovery union) and a single
SAVED market token with its own file and routes. Both made "where does this
credential come from?" a question with more than one answer; a source field is
the whole answer.

### 11. The console's source surface: one list, three verbs, one dialog

The sources drawer is the ONLY editor of `<ocrHome>/plugins/market.json`'s
`sources` array, and it is shaped by what each verb acts on:

| Verb | Route | Where it lands in the console |
|---|---|---|
| Sync | `POST /plugins/market/source-index/refresh` | the drawer header — it produces the whole list |
| Add / Edit | `POST` / `PATCH /plugins/market/sources` | one dialog, Save under every field |
| Remove | `DELETE /plugins/market/sources?target=` | the row's own button |

- **The scope is editable, and a rename is a real verb.** `target` identifies the
  row; `nextTarget` is the scope it carries afterwards. Renaming beats
  remove + add because it preserves `addedAt`, the label and the token — and the
  token is the decisive part: the console never received the value, so a
  delete + add would ask the operator to re-paste a token they cannot read
  back. A new scope is normalized and refused when unusable or when it collides
  with another row (two rows for one scope scan it twice). The entries a renamed
  row claimed are re-labelled (`relabelSourceEntries`), skipped only when the old
  name was ambiguous — the next Sync re-derives `via` anyway. **A LABEL-only edit
  re-labels them too** (the label is the display name the cards print, §9), and so
  does any other change to it. Only the scope and the token decide whether a
  re-scan is needed — a label edit reuses the existing index.
- **The label cannot be cleared.** `POST` / `PATCH` refuse a missing or blank
  label (§9) rather than falling back to `target`, so the "clear this field"
  spelling the token still has does not exist for the label: a source always has a
  name, and its cards always say which one.
- **A save that changes what a scan READS scans once, in the background.**
  Adding a source, renaming its scope, or replacing/clearing its token issues the
  SAME Sync verb (never a second pipeline), so a just-added scope cannot sit
  invisible behind a second, easily-missed click; the row's outcome and the
  drawer's syncing state are exactly the manual Sync's. A label-only edit writes
  the row and scans nothing — the index still describes fields that did not
  change. Sync stays the only verb the OPERATOR must remember: page loads never
  recompute the index.
- **A stored verdict describes the field values the scan ran with.** After an
  edit replaces a token OR its scope, or a remove deletes the row, the
  backend drops that row's outcome from the index (`forgetSourceOutcome`) and
  does NOT re-stamp `builtAt`: painting "this new token works" from a scan
  of the old one is
  the one reassurance an operator must not get for free. A LABEL-only edit
  changes neither field, so its verdict is still true and is kept. A REMOVE additionally
  prunes the cards no remaining scope can reach (§9) — the row and the list
  disappear together in the same answer, so the console never renders a card
  whose source is already gone.
- **The drawer's Remove answers with the pruned state.** `DELETE` returns the
  remaining sources; the page reloads the merged market through `onChanged`, so
  the removed source's cards leave the grid without a manual Sync.
- **`/plugins/market/settings` does not write `sources`.** The list has three
  verbs of its own, where a malformed row is a `400`; a whole-list write through
  the settings route would let normalization drop a bad row silently behind a
  `200`, which is the failure mode the `discoveryOrgs` check already refuses.
- **No "verify this repository" panel AND no verify route.** The scan asks GitHub
  once per source and records WHY it failed, so the verdict is a property of the
  row the operator can fix rather than of an `owner/repo` typed into a second
  form. A separate probe was removed in both halves: it authenticated with a
  market-level token that no longer exists, so it answered a different question
  than it appeared to — and it cost a request the sync had already paid.

### 12. The OFFICIAL registry is pulled from a constant URL

A packaged install has no checkout, so tier 3 does not exist and a fresh OCR home
has no `registry.json` at all — the market correctly says `no-registry`. That is
right for ADR-0032's "a plugin is something the operator ADDS", but it left the
CURATED list unreachable from the one page that exists to discover plugins.

The answer is not a bundled file and not a second registry kind. The gateway
keeps a **snapshot** of the official list at `<ocrHome>/plugins/registry.json`
(tier 2) and refreshes it from `OFFICIAL_REGISTRY_URL` — a constant in
`plugins/market.ts` naming this repository's own
`plugins/registry.json` under `main`. Everything downstream (the cards, the
update monitor, an install, an upgrade) is unchanged, because nothing downstream
knows a pull happened.

- **Why the URL is a constant, not a setting.** The pulled document is written
  straight into the registry tier, so an operator-editable URL is a way to hand
  this gateway an arbitrary plugin list — a console text field must not be able
  to do that. What the operator CAN decide is whether the pull happens at all
  (`registrySync`, default ON): ADR-0037's original constraint ("a gateway must
  not phone home to a service the operator does not control") survives as the
  opt-out, and a packaged install ships with a working market by default. The
  exception that remains is `$OCR_PLUGIN_REGISTRY`, which names the file to read
  and skips the pull entirely.
- **Success replaces, failure is silent.** A failed pull changes nothing: the
  file on disk keeps serving, and the reason lands in `registry-sync.json`
  (`lastError`, `lastErrorAt`) which the console shows beside the sync switch. A
  sync that silently stopped working would otherwise be indistinguishable from
  one that works, while a market page that ERRORED because GitHub blipped would
  be worse than the stale list it already has.
- **A pulled document is validated before it can land.** It must parse AND yield
  at least one usable entry; anything else leaves the existing file exactly as it
  was. A truncated CDN answer or a repository emptied mid-edit must not cost the
  operator a list they already had.
- **SWR, not a scheduler-only design.** `loadMarket` pulls first when the answer
  is due, so the console's Refresh, the boot read and the background tick share
  one operation. The pull is AWAITED only when the read would otherwise have
  nothing — a first install with no local snapshot, or an explicit `refresh`; a
  due pull over an existing snapshot runs BEHIND the read, because a gateway
  that cannot reach GitHub must not make the market page wait for a fetch
  timeout on every visit (the snapshot on disk is exactly what SWR means to
  serve). The tick exists because "lazy" would otherwise mean an idle gateway
  serves a week-old list to the update badge and to upgrades that never open the
  market page: one `unref()`'d timer, set only while the pull is ON.
- **`ETag` / `If-None-Match`** make an unchanged upstream cost one 304 instead of
  a re-download, and the pull rides the ENV token tier (`GITHUB_TOKEN`), never a
  source's PAT — a registry is not a per-repository grant.
- A stored `registryUrl` from the revision that shipped before this one is
  IGNORED on read, never honoured: a value that used to steer the pull must not
  keep doing so once the URL became a constant.

Two intervals, both in `config/defaults.ts`: six hours between successful pulls
(a registry lists WHICH repositories exist, which moves over weeks) and fifteen
minutes before retrying a failure.

## Consequences

- Discovering a plugin is a console page, and adding one to the list is one line
  in a tracked file — no service, no account, no release of the gateway.
- A market install and an upload cannot diverge: one pipeline, one set of gates.
  A future gate added to the upload path is a gate the market gets for free.
- The market works offline against the last cached answer, and says so.
- Stars and the last-push date are enrichment, not a filter: a repository whose
  GitHub API read fails is still a card, with no stars.
- The market's route is visible and reversible, defaults to direct, and can
  never silently move provider traffic: the switch is its own file, and the
  provider/model split is not consulted at all.
- Removing a repository from the registry removes its card. It never uninstalls
  a package an operator already installed from it — that stays the installed
  page's verb.
- A repository that publishes no release can still be installed, at the cost of
  a toolchain on the gateway machine and its dependency install running there.
  That trade is the operator's to make per entry, never a default.
- An installed plugin's update state is a live comparison against its
  repository, surfaced as a count on the nav entry — no background scheduler, no
  stored "last seen version" to drift. The check costs one cached market read,
  refreshed on demand or when the console regains focus.
- A private repository is usable with one token, but it is ALL-OR-NOTHING
  per install: the token's own scope decides what is readable. The token lives on
  the SOURCE that found the repository (§8, §10), so "which credential reads
  this?" is answered by the card's own row — per-repository grants inside one
  gateway (a GitHub App installation) remain a later step, and a source row is
  where they would be recorded.
- A packaged install can offer the curated list without shipping a copy of it:
  the gateway pulls the official registry into the OCR home and keeps it fresh.
  The operator who does not want that traffic turns the sync off, and the gateway
  opens no connection on the market's behalf (§12).
- A registry that stops being reachable is a note beside the sync switch, never a
  broken market page: the last file that landed keeps serving, which is also why
  the update badge and upgrades keep working through a GitHub outage.

## Amendment — 2026-12-09: the GitHub token is a console setting, not env-only

The shared `GITHUB_TOKEN` raised the API ceiling from 60 to 5000 req/h but could only be supplied at process launch. On a shared egress IP the anonymous budget is easily exhausted — an engine release lookup then fails with `release-lookup-failed`, and an operator who cannot restart the gateway (or who does not know the env lever) has no in-console remedy.

- **`githubToken` joins `local-settings.json` beside `hfToken`.** `resolveGithubToken()` resolves console setting → `GITHUB_TOKEN` env → anonymous, read at use time so a rotation from Local Settings applies to the next request without a restart. The settings GET returns only `githubTokenSet`/`githubTokenSource`/`githubTokenHint` (`••••` + last 4), never the clear token.
- **ONE resolution chain feeds EVERY GitHub API reader.** `githubHeaders()`, the harness skill detail and host-resolver header builders, the plugin market's registry tier (`envGithubToken`), and the Magnitude engine's release lookup all call `resolveGithubToken()`. A token entered once in Local Settings raises the ceiling for all of them; a source-level token still outranks the ambient tier for source reads (unchanged).
- **This is a data-access import, not a core-mechanics import (ADR-0049 §1).** `settings.ts` depends only on `cli/paths.ts`, the same module the Magnitude package already imports for `getOcrHomeDir`; no engine-mechanism module crosses the plugin boundary.
- **Covers the original symptom.** Magnitude's `resolveLatestTag` now sends the token, so an operator hitting an anonymous 403 can fix it from the settings page instead of restarting with an env var — the same page that already hosts the HF token.

Regression surface: `backend/tests/local/settings-route.test.ts` (masked round-trip, clear-to-anonymous, setting-outranks-env); all typechecks.

## Amendment — 2026-12-09 (2): the token is a NEUTRAL integration credential, not a local-model setting

The first amendment put `githubToken` in `local-settings.json` and its console field on the Local Models page. That made the STORAGE and RESOLVER live under `local/` even though the reader set is the harness, plugin market, engine releases and the Clash probe — none of which is a local-model subsystem. The field's name and page said "local models"; its actual responsibility was "global GitHub integration". Fixed without touching `config.yaml` (a secret there would ride the whole-config plaintext GET/POST and the raw-YAML editor — the wrong blast radius, and it would force a schema-version bump for a credential that is not a routing setting):

- **`backend/src/integrations/github.ts` OWNS the credential.** It stores the token at `<ocrHome>/github.json` (read on every use → rotation applies to the next request, no restart) and exposes the one `resolveGithubToken()` chain: console setting → `GITHUB_TOKEN` env → anonymous. `local/settings.ts` no longer mentions a GitHub token.
- **A dedicated display-safe console surface** — `GET/PUT /api/admin/integrations/github-token` in `backend/src/routes/integrations.ts` (registered from `registerConsoleRoutes`). The GET returns only `githubTokenSet`/`githubTokenSource`/`githubTokenHint`; clear token never leaves the module. The field moved to the global Settings page ("GitHub" section), not the Local Models page.
- **ONE resolver for EVERY reader (unchanged contract).** `githubHeaders()`, `harness/detail.ts`, `harness/host/resolvers/github.ts`, the plugin market's `envGithubToken()`, and the Magnitude engine's `release.ts` all import `resolveGithubToken` from `integrations/github.js` now. Source-level tokens still outrank the ambient tier. This is a data-access import, NOT a core-mechanics import (ADR-0049 §1): the module depends only on `cli/paths.ts`, which the Magnitude package already uses.
- **Transparent legacy migration.** `readGithubTokenSetting()` still falls back to a pre-migration `local-settings.json` `githubToken` key so an existing install keeps working; the first console write moves the value into `github.json` and deletes the old key — one live source thereafter.

Regression surface: `backend/tests/integrations/github-token.test.ts` (standalone store, masked round-trip, clear-to-anonymous, setting-outranks-env, legacy migration), `backend/tests/local/settings-route.test.ts` (no GitHub field on the local settings surface), all typechecks.
