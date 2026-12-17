# ADR-0048 — Anonymous GitHub Reads Through Operator Mirrors

- Status: Accepted (implemented)
- Date: 2026-12-11
- Amended: 2026-12-13 — repository source archives are mirror-eligible
- Amended: 2026-12-16 — the console offers preset mirror suggestions (click to add; nothing enabled by default)
- Amended: 2026-12-17 — transient mid-body failures are retried with backoff from the landed prefix; parallel ranged downloads now work with a mirror list (select one source that speaks 206, compact the contiguous prefix and hand over to the cross-source sequential path when it dies); a mirror answering 200 to a tail Range request no longer deletes a digest-pinned prefix before every other candidate was tried
- Related: ADR-0007 (config book-sets), ADR-0010 (provider-def truth), ADR-0030 (artifact transport), ADR-0043 (verified downloads), ADR-0059 (parallel ranged downloads)

## Context

GitHub is an upstream for nearly every artifact this gateway fetches: release
lookups for the gateway, llama.cpp builds and the Clash core; release assets for
the local runtime, Mihomo and its geo databases; raw files and API reads for the
harness market and plugin registry; and anonymous `git clone` for operator-added
marketplaces. From mainland China those hosts are frequently unreachable or
throttled, so a working network policy can still leave installs and market reads
broken.

The gateway already has an *egress* proxy (Clash or a manual URL), and ADR-0030
made `downloadMirrors` an operator concern for one client hook. Neither answers
this class of failure: a global HTTP proxy may not be configured, and a mirror
list is a property of the public source, not of one package. What is needed is
one GitHub-specific policy shared by every consumer, with three hard constraints:

1. **Never send a secret to a mirror.** A PAT, cookie or credential header means
   the request is authenticated against GitHub, not a public read.
2. **Never install unverified bytes.** A mirror can answer a plausible-looking
   200 with an HTML block page; a published `sha256` remains the authority.
3. **No mirror ships by default.** A mirror is a regional workaround; baking
   `gh-proxy.com` into the product sends every operator's traffic through a
   third-party host.

## Decision

One source-selection module, `backend/src/utils/github.ts`, owns the policy. No
consumer invents its own fallback list.

### 1. Config is an ordered list of HTTPS prefixes or templates

`github.mirrors: string[]`, empty by default, at most `GITHUB_MIRRORS_MAX` (8)
entries. Each entry is either:

- a **prefix** — `https://gh-proxy.com/` — where the complete source URL is
  appended (`https://gh-proxy.com/https://github.com/...`), or
- a **template** with exactly one `{url}` placeholder —
  `https://mirror.example/{url}`.

`parseGitHubMirrors`/`expandGitHubMirror` are the only readers. They accept
HTTPS only, reject credentials, query strings, fragments and repeated
placeholders, normalize a missing trailing slash, deduplicate, and return the
rejected entries so a save answers `400` instead of silently dropping them. A
bare `https://github.com/` is skipped: the origin is already the final fallback.
The list lives in schemaVersion 12 (`migrations/v11-to-v12.ts`), and the save
handler validates it before writing and refreshes the runtime snapshot in the
same pass, so the console editor (`Settings → Mirror Proxy → Mirror
prefixes`) takes effect without a restart. The editor offers a short curated
list of mainstream mirrors as one-click toggles plus a custom-entry box; a
preset is only a suggestion the operator adds, never a pre-enabled default. A
server-side test action (`POST /api/admin/integrations/github-mirror-probe`)
probes every suggestion and configured mirror over the model-market egress
against one representative resource per transport shape — a raw file, an
`api.github.com` lookup, a repository source archive and an anonymous git
smart-HTTP advertisement — in parallel; every path must pass, and each body is
content-checked (a 200 block page, an HTML 404 or a non-gzip archive is a
failure), so a mirror that serves raw but breaks API is reported as broken. It
is measurement only and never writes config or demotes health.

### 2. Only anonymous public resource shapes are eligible

`classifyGitHubUrl` names the shapes a mirror may serve:

| Kind | Host / path |
|---|---|
| `api` | `api.github.com/*` |
| `raw` | `raw.githubusercontent.com/*`, `github.com/*/raw/*` |
| `asset` | `github.com/*/releases/download/*` |
| `archive` | `github.com/<owner>/<repo>/archive/*` |
| `page` | `github.com/<owner>/<repo>/releases[/latest\|/tag/<tag>]` |
| `git` | `github.com/<owner>/<repo>.git` |

Eligibility additionally requires `GET`/`HEAD` and the absence of
`Authorization`, `Cookie`, `Proxy-Authorization` and `GITHUB_TOKEN`-style
headers. A redirect target is never rewritten: the wrapper follows redirects
inside the original fetch, so a mirror that 302s to `objects.githubusercontent.com`
(or anywhere else) sends the request there directly, not through a mirror.

### 3. Reads fail over; downloads race

`githubFetch(fetchImpl, egressKey)` wraps an already-bound transport (local
egress, proxied fetch, plugin egress) and never re-resolves it. For each
eligible URL it builds `githubSourcesFor`: unsampled mirrors in configured
order, then sampled mirrors by successful time-to-first-byte, then the origin
last. The origin is never skipped, and its answer is authoritative when every
mirror fails. A mirror that answers a transport failure, the first-byte
deadline, 403/408/429 or 5xx is demoted for a window (`10 min`, `1 min` for
rate limits) and skipped; any other 4xx belongs to the resource and only falls
through for that one call.

Content is a failure too. An API read that returns `2xx text/html` is a block
or login page, not JSON, so the mirror is demoted as `content` and the next
source is tried. Small reads through `transport.read` get the same treatment
when the caller's parser rejects the response (for example a release page
without the expected tag): the mirror is demoted and the origin retried once.
The mirror timer bounds response headers only; a large body read is not
aborted because the header deadline elapsed. Concurrent cold clone probes run
together, so N mirrors cost one eight-second probe rather than N sequential
ones.

Small reads are sequential failover, not parallel duplication: API metadata,
raw files and update lookups are cheap and an extra copy spends GitHub's
anonymous quota. Large release assets are the opposite — bytes dominate — so
`downloadAssetToFile` races all candidate sources over the first
`GITHUB_RACE_BYTES` (256 KiB), accepts the first to reach the threshold (or the
fastest complete smaller file), cancels the rest, and finishes on that source.
An 8-second deadline promotes the source with the most bytes and restarts it
from zero. A mirror below 32 KiB/s over a minute is switched away from, keeping
the valid `.part` prefix for the next attempt. The resumed stream stops at the
declared content-range/content-length total, so a host offering a wider range
cannot append extra bytes past the file.

Resume across sources is allowed only when the caller supplied a published
`sha256`; without a digest only the source that wrote the sidecar may continue
the part. When a failed attempt has already grown the part, the next source's
`Range` starts from the **current file size**, not the size recorded before the
attempt, and the final digest still verifies the joined bytes. A digest failure
after a race or resume cannot identify which source wrote the bad bytes, so
every mirror that contributed bytes is demoted as `content`, the part is
discarded, and the remaining sources restart from zero. The origin is excluded
from health demotion but is marked failed for that call, which bounds the loop.

### 3a. Transient failures retry; multiple candidates keep parallel ranges

A transient failure — a socket reset mid-body, a stalled stream, HTTP
408/429/5xx — on one source is retried on the SAME call with exponential
backoff (up to 4 attempts total, 1 s → 2 s → 4 s), resuming from the bytes the
failed attempt actually wrote. Retries happen only when a resumable prefix is
on disk: a clean failure with nothing landed is surfaced immediately so the
loop can try the next source (and small/mocked failures keep their latency). A
body that ends cleanly short of its declared length stays the caller-visible
`download-incomplete` contract rather than being retried internally.

When `sources` has several candidates (a mirror list plus the origin), the
parallel ranged path still applies: it probes candidates in order — preferring
the source recorded in an existing chunk ledger — uses the first that answers
`206`, and runs the chunks on that one source. If that source dies, the
longest contiguous run of completed chunks is written to `.part` with a sidecar
and the transfer is handed to the sequential multi-source loop, which retries
and continues on another source from that prefix; a digest-pinned ledger may be
continued by a different mirror even when its validators differ (the final
`sha256` audits the splice). A candidate that answers a tail `Range` with `200`
cannot continue the prefix but is skipped without deleting it; only when no
candidate could continue it does the transfer restart from zero.

### 4. Git clones rewrite the URL, they do not proxy the process

A mirror may or may not implement the smart HTTP clone protocol, and a rewrite
that answers HTML breaks `git` before it can retry. `githubCloneSourcesFor`
probes `<mirror>/<repo>.git/info/refs?service=git-upload-pack` for
`application/x-git-upload-pack-advertisement`, caches the verdict for 10 minutes
(30-minute stale window served while one background probe refreshes), and offers
only prefixes — a `{url}` template cannot be expressed by Git's
`url.<prefix>.insteadOf` rewrite. `gitEnvFor` puts the rewrite and proxy in
`GIT_CONFIG_KEY_*`/`GIT_CONFIG_VALUE_*` (inherited by exactly one child, never
visible in argv), sets `GIT_TERMINAL_PROMPT=0`, one HTTP version, low-speed
guards and an empty credential helper. A private clone uses
`http.extraheader` with its token instead; token and mirror are mutually
exclusive by construction, so a mirror can never receive the credential.

### 5. Every gateway GitHub dial and clone passes through the module

- Gateway self-update and client update checks: `githubFetch` around the
  version API; release pages keep the direct browser link.
- Local runtime and engine installs: `localGitHubTransport()` for release
  metadata; asset downloads use `githubSourcesFor` + the racing downloader.
- Clash core, geo databases: `githubSourcesFor` + the racing downloader; the
  Mihomo release-page fallback is a classified `page` read, so it fails over
  too.
- Harness market (browse, stars, detail, operator-source probe/rescan, GitHub
  skill resolver): the market transport is wrapped once; `probeMarketplace`
  wraps its own transport so the HTTP routes, the rescan scheduler and
  native-marketplace imports share one failover; the skill resolver's
  repository tarball is an `api.github.com` resource, so it follows the `api`
  class (a non-API `github.com/<owner>/<repo>/archive/...` URL is not
  classified and stays direct).
- Plugin market API reads use the plugin egress transport wrapped with
  `githubFetch`; plugin source clones use the clone policy above.
- Harness marketplace staging clones (Kimi's local-path install) use the clone
  probe and rewrite path. A VENDOR-native command (`droid plugin marketplace
  add <url>`, a package manager a vendor CLI spawns) is the vendor's own
  network; the gateway neither rewrites its argv nor claims to cover it.
- ADR-0030's per-hook `downloadMirrors` remains its own mechanism: it is a
  client-package concern and is not silently merged into this list.

## Consequences

- A blocked `api.github.com` can be served by any mirror that implements its
  API shape; a mirror that only forwards release URLs simply falls through.
- The first read after boot has no timing history: every unsampled mirror is
  explored in config order before the origin. Every success improves ordering;
  failures demote. There is no startup probe storm; cold clone probes are
  on-demand and concurrent.
- Health is per `(egress, kind, source)`, so a mirror that works for assets but
  not for the API is not globally condemned. An API `2xx text/html` answer and
  a parser-rejected small read demote the mirror as `content`; release assets
  are protected by their digest, and a mismatch demotes every mirror that
  contributed bytes.
- A mirror that returns `200 text/html` for raw bytes remains indistinguishable
  at the transport layer when the consumer only checks status; digest-bearing
  assets and structured readers catch it, others fail on their own parse.
- `gh-proxy.com` is a valid prefix example, not a default. The console ships a
  short suggestion list of mainstream mirrors for one-click adding, but the
  default config list stays empty: no mirror is enabled until the operator
  adds one.

## Alternatives considered

- **A global outbound proxy only.** Rejected: it changes all traffic, is not
  always configured, and does not help when only GitHub is blocked.
- **A hardcoded `gh-proxy.com` fallback.** Rejected: one third-party host for
  every operator, no regional choice, and a new privacy/availability dependency.
- **Per-consumer mirror lists.** Rejected: drift twins. A new GitHub consumer
  must import the module, not re-implement selection.
- **Mirror every authenticated request.** Rejected: a mirror receives the
  credential and the private repository content.
- **Parallel-race every API read.** Rejected: duplicated anonymous quota and
  more load for a few kilobytes; the race is reserved for assets.
