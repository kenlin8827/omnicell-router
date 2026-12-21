# ADR-0036 — Plugin Engine Versioning: One Integer, One Refused Package

- Status: Accepted (implemented), Amendment 1 — the engine version is the
  contract version; Amendment 2 — the engine is 2; Amendment 6 — per-axis
  contract versions (`PLUGIN_AXIS_API`); Amendment 7 — contract 4 everywhere +
  the top-level `apiVersion` mirror
- Date: 2026-11-24
- Amended: 2026-11-27 — the `engines` semver window is REMOVED; see
  "Amendment 1" below. The Context, the console/install/load consequences and
  every user-visible behaviour of this record still hold. Sections 1–3 of the
  original decision are superseded.

## Context

`apiVersion` answered exactly one question: *which plugin contract was this
package written against?* Before this record it was a strict-equality gate —
`apiVersion !== SUPPORTED_PLUGIN_API` and the package was refused at install and
at load. That is a **cliff**, not a declaration, and it has two costs that both
land on the operator:

- **The refusal is undiagnosable.** A refused package used to throw one sentence
  during load and leave nothing else: after an upgrade the operator saw an
  integration vanish, with no console row naming which package was refused or
  what to do.
- **The failure mode was silent in the other direction too.** Nothing in the
  manifest said *which* engine a package was built for, so nothing could warn an
  operator about a package that could not run here until it failed to import.

The first version of this record answered both by giving the engine its own
semver version (`PLUGIN_ENGINE_VERSION = '1.0.0'`) and letting each package
declare a semver **window** in a separate `engines: { plugin: '^1' }` map, which
core parsed and compared. Amendment 1 removes the window; the refusal machinery
it introduced is kept.

## Decision

### 1. The engine version IS the plugin contract version

`PLUGIN_ENGINE_VERSION` (`backend/src/plugins/manifest.ts`) is one **integer**,
and it is the same number as `SUPPORTED_PLUGIN_API` — by construction
(`SUPPORTED_PLUGIN_API = PLUGIN_ENGINE_VERSION`), never by coincidence.

A separate engine release number could only carry information in one of two
ways, and neither survives inspection:

- **A release that does not change the plugin surface.** Then it is not a
  different engine as far as a package is concerned, and a package naming it is
  saying nothing.
- **A release that does change what a package can notice.** Then it is a
  contract change by definition, and `apiVersion` is the field that already
  says so. `createPlugin(host)` has no second dimension for a package to depend
  on.

A semver minor/patch pair therefore had no way to be used except by an author
hand-narrowing their own window (`>=1.4.0`), which is the author asserting a
compatibility the gateway cannot verify. The integer states the fact once.

**Bump discipline.** Raising `PLUGIN_ENGINE_VERSION` is the ONLY step a surface
change needs: packages declaring the previous value are then refused with a
sentence naming which side is behind. Nothing else in core reads the constant —
there is no window to re-evaluate, no floor table, no ceiling.

### 2. A package declares the engine in `apiVersion`; there is no second field

```json
{
  "id": "qoder-models",
  "version": "0.5.0",
  "apiVersion": 2
}
```

`apiVersion` is a positive integer and must sit inside
`[MIN_SUPPORTED_PLUGIN_API, SUPPORTED_PLUGIN_API]`.

The `engines: { plugin: <semver window> }` map introduced by the first version
of this record is **retired**. It could only ever restate the integer above in a
second vocabulary — two truths for one fact, which this repo forbids by name
(AGENTS.md "Single-source constants — no drift twins"). A package that still
carries the key is **not** rejected for it: the key is simply not read, the same
way any unknown manifest key is not read, because refusing it would fail
packages for a field that used to be required.

`MIN_SUPPORTED_PLUGIN_API` bounds the contract from below — equal to
`SUPPORTED_PLUGIN_API` today (one contract, no legacy), and raising it retires
the contracts in `[MIN, SUPPORTED)` exactly the way a too-new one is refused.

### 3. One gate, two directions, one sentence each

`pluginEngineCompatibility()` is the **only** place the rule is read (loader,
installer, and console all reach it through `pluginEngineRefusal`):

1. `apiVersion` **above** `SUPPORTED_PLUGIN_API` — the package was written
   against a surface this build does not have. `contract-too-new`. The remedy is
   updating the GATEWAY; reinstalling the same file moves nothing.
2. `apiVersion` **below** `MIN_SUPPORTED_PLUGIN_API` — the contract it targets
   has been retired. `contract-too-old`. The remedy is installing the package's
   newer release.

Otherwise it loads. There is no third gate, no window, no floor and no ceiling.
Both sentences come from **core** (`pluginEngineRefusal`), never from a package:
they are instructions about what the operator must do, and they must name the
right side to act on.

Syntax needs no fail-open carve-out any more, and that is part of the win: a
string where an integer belongs is rejected by `validatePluginManifest` at the
same moment on both sides — the packager (`bundlePluginDir` in
`plugins/pack.ts` validates the manifest it is about to ship, because
`collectPluginAssets` copies `plugin.json` verbatim and nothing else would catch
an invalid declaration before an operator received the package) and the loader
(rejecting an unreadable manifest as a failed row, as it always did).

### 4. Load: a refused package is a DISABLED ROW, not a crash

The gate runs **before the import** (and before `ensureUnpacked`) **and ahead of
the disabled-ledger check**, so refused code never reaches the module cache,
leaves no extracted directory behind, and a package that is both incompatible
and switched off still reports the reason a switch cannot fix. The row
(`incompatibleView`) is:

- `disabled: true`, `loaded: false`, `incompatible: true`, `error` = the core
  sentence;
- no `wires`, no presets, no traffic;
- **not** written into the disabled ledger — writing it there would outlive the
  mismatch and keep an already-compatible package switched off;
- re-judged on every load from the manifest on disk, so an upgrade of either
  side clears it with no operator action.

The package still OCCUPIES its id: a lower-priority copy of the same id must not
load silently beside it. `loadInstalledPlugins()` still returns only what
LOADED (unchanged contract); the refused row is appended to `lastViews`, which
is what `listInstalledPlugins()` and the console see.

### 5. Install: the bytes stay on disk

`installPluginPackage` does not refuse an incompatible package: it **PARKS** it —
the bytes are written, nothing is extracted, and the loader lists it as a
disabled `incompatible` row (amended 2026-12-01, §7). The row adopts the package
in place once either side is upgraded.

The one refusal left is a swap that would **displace a package this host can
run** (`assertInstallablePluginApi`). Install is over-the-top — the previous
package file is replaced, and the rollback path below deliberately skips
incompatible rows — so parking over a working install would trade a running
plugin for a dead one with nothing to restore it from. Replacing a parked row
with another parked row is allowed: neither copy can run, so there is nothing to
protect.

This is a deliberate difference from a **load failure**: a failed package is
discarded (and the previous version restored), because a package that fails on
every boot helps nobody. A parked package is just an ordinary install waiting
for the other side to catch up, and discarding it only forces the operator to
re-upload the same file after the upgrade.

### 6. The console names which side to upgrade

`PluginView.incompatible` is the API contract for this state (mirrored as
`PluginViewInfo.incompatible`). The plugins page renders it as an `Incompatible`
badge with a localized hint pointing at the action, and hides the disable/enable
switch — that switch only edits the ledger, while the refusal comes from the
loader. Uninstall and settings stay reachable: a refused package is still the
operator's file, and its schema is served without importing it.

## Amendment 1 — the window is gone (2026-11-27)

Section 1–3 above originally specified a semver `PLUGIN_ENGINE_VERSION` plus an
`engines.plugin` window parsed by `parseWindow` (`^`/`~`/`>`/`<`/`||`/hyphen
ranges), with an implicit `^apiVersion` default for packages that declared
nothing.

Why it was removed:

- **It duplicated `apiVersion`.** One engine version implements one contract, so
  the window could only be an integer in disguise. A reader could not tell which
  field was authoritative, and no rule kept them agreeing.
- **The advanced grammar bought nothing.** `>` vs `>=`, upper bounds, `~` vs
  `^`, `||` unions and hyphen ranges were all exercised by tests and by no
  production manifest: every shipped package declared `^1`, which is the
  contract integer. Complexity that only tests can see is not a feature.
- **Its escape hatch was a lie in both directions.** A window that failed to
  parse had to be tolerated at load ("no opinion", so a hand-edited file could
  not brick an install), which meant a typo could ship a package claiming a
  compatibility it never stated — and closing that hole required a new packaging
  gate that existed only to police a grammar nobody needed.

What survived, unchanged: the two-direction refusal with two distinct sentences,
the disabled-row shape (`incompatible`, `wires: []`, not in the ledger),
gate-before-disabled ordering, gate-before-`ensureUnpacked`, install-time
refusal before disk (its *install* half was later narrowed by Amendment 3; the
load half stands), and the console badge. They were the point; the window was
the vehicle.

**Compatibility note.** No shipped package needed a change to keep loading at
that time: all packages declared `apiVersion: 1`, and the retired `engines` key
is ignored rather than rejected. There was no migration step and no schema
version bump **for Amendment 1** (Amendment 2 below is one).

## Amendment 2 — the engine is 2; the host egress seam replaced a method (2026-11-30)

`PLUGIN_ENGINE_VERSION` is now **2** and `MIN_SUPPORTED_PLUGIN_API` moved with
it (the bounds stay equal — one contract, no legacy), so a package declaring
`apiVersion: 1` is refused at load (and parked, not refused, at install — see
Amendment 3) with the `contract-too-old` sentence, becomes a disabled
`incompatible: true` console row, and keeps its bytes. That is the mechanism
working as intended; what follows is what earned it.

**The break.** `ModelServicePluginHost.resolveProxy(url, match?) => string |
undefined` was **removed** and replaced by `outboundProxy(target, match?) =>
EgressVerdict` (ADR-0022). Two things changed together, and either alone would
have been enough:

- the NAME (`resolveProxy` → `outboundProxy`, which names the axis it answers
  — the OUTBOUND side — and stops colliding with the unrelated
  `ClientGatewayPlugin.egressFor({ host })`, which is a per-host claim answer
  on a different plane: one asks "which way does MY dial leave", the other
  "which way does a client's connection to a host I claim leave");
- the CONTRACT: the old one answered a bare string where `undefined` meant
  direct — the exact spelling absence ADR-0009's vocabulary and the provider
  axis both ban — and it could not say WHY a caller was direct. The verdict is
  `{ mode: 'direct', reason } | { mode: 'proxy', url, origin, reason }`.

A package that still calls `host.resolveProxy(...)` does not degrade: it throws
`TypeError: host.resolveProxy is not a function` the first time its `probe()`
runs. Core had no consumer of the old method (verified: zero non-fixture call
sites), and the eight packages in `plugins/` were rebuilt for this change in the
same pass — they are the only packages that exist today, so nothing outside that
set had to move.

> **Not a symmetric pair with `ingressProxy()`.** An earlier draft of this note
> called the two host methods a pair ("inbound side / outbound side"). They are
> not, and the wording is corrected here so it is not re-derived: the three
> names live on three different planes.
>
> - `ClientAdapterHost.ingressProxy()` — the INBOUND listener's endpoint
>   (`url` / `port` / `caPath`), handed to a Client Hub hook so it can write a
>   client's `HTTP_PROXY` or launcher script. It is a config fact about a
>   socket THIS gateway opens, answers no question about where bytes exit, and
>   lives on the client-adapter host — a different SDK from the one that owns
>   `outboundProxy`.
> - `ModelServicePluginHost.egressProxyFor(target, match, egress)` (named `outboundProxy` when this bump landed) — the
>   OUTBOUND side for one upstream dial, on the provider/model axis (ADR-0022).
>   It answers "which way does my call leave", for a package that dials itself.
> - `ClientGatewayPlugin.egressFor({ host })` — the per-host egress answer for a
>   host a live gateway CLAIMS (ADR-0018 Revision 5). Same axis as the rule
>   table, not the same axis as a plugin's own dial.
>
> The actual inbound/outbound vocabulary for one connection is the forward
> proxy's `ingress` / `egress` rule fields (ADR-0018) — that pair is real, and
> it is about ONE transit connection, not about these host methods. `ingressProxy`
> itself is the industry term for the listener (an ingress proxy vs. a reverse
> proxy), so it is deliberately NOT renamed to `inboundProxy`.

**State the cost honestly: the bump was CHOSEN, not forced.** The
silent-direct defect below is a core dial path and is independent of this seam —
keeping `resolveProxy` unchanged and adding `outboundProxy` beside it would have
needed no bump at all (ADR-0017 §6 counts an added capability as additive). Two
reasons made the removal the better trade, and neither is "the fix required it":

1. a deprecated alias whose `undefined` conflates five distinct direct reasons
   IS the legacy this record exists to avoid — `MIN_SUPPORTED_PLUGIN_API` is
   equal to `SUPPORTED_PLUGIN_API` on purpose ("one contract, no legacy"), and
   the surface should not carry a second, lying way to ask one question;
2. the alias would have had no consumer to protect, so the compatibility it
   bought was hypothetical while its cost (two entry points in the contract
   forever) was real.

Had a third-party package with real users called `resolveProxy`, the same
reasoning would have pointed the other way: keep both, bump nothing, deprecate.

**The migration, in full.** Republish the package with `apiVersion: 2` and
`host.egressProxyFor(...)` (named `outboundProxy` when this bump landed; see
ADR-0022's rename note) where it used to read `host.resolveProxy(...)`. Reading
`mode` replaces truth-testing a string; `origin` replaces the caller's own
`redactProxyUrl`; `reason` is new information, not a rename. Reinstalling the
same file moves nothing — the refusal sentence says "update the plugin", and
that is the only fix.

**What is NOT a contract break** and therefore carries no bump: the egress
SEMANTICS fix in ADR-0018 (a route that says `proxy` with no outbound proxy now
answers 502 instead of silently dialing direct). A package's declaration
(`egress: proxy`) reads exactly as before; what core does when it cannot honour
that declaration changed, and that is core behaviour, not a surface a package
can see.

**Fixture rule.** Tests in this repo declare the engine as
`apiVersion: SUPPORTED_PLUGIN_API`, never as a literal, so the next bump does
not require editing them. A literal `apiVersion: 1` in a test is now either
testing the retired contract on purpose or a mistake.

## Amendment 3 — install parks; only a working install is protected (2026-12-01)

§5 originally refused an incompatible package **before touching disk**. That is
right about the LOAD (refused code must never run) and wrong about the INSTALL:
the operator had already chosen the file, the package was not broken, and the
only thing the refusal bought was a second upload of the same bytes after the
upgrade that fixes the mismatch. Worse, the refusal framed a fact about code —
"this build and this package disagree about the plugin surface" — as a decision
the operator was not allowed to make.

What changed:

- `installPluginPackage` **parks** an incompatible package: bytes written, no
  extraction, no import. The console shows it exactly as it shows a package that
  became incompatible under a downgraded gateway — disabled, `incompatible: true`,
  the core sentence naming the side that is behind. Nothing new was needed in
  the console: the badge, the localized hint, the hidden switch and the
  schema-without-import path all already existed for the load-time case.
- `assertInstallablePluginApi` keeps ONE refusal: a package that would
  **displace a package this host can run**. Install is over-the-top and the
  install route's rollback deliberately skips incompatible rows (§5), so parking
  over a working install would cost the operator a running plugin with no copy
  left to restore it from. The sentence names that, and the remedy is the
  explicit "uninstall first", not "you may not install this".
- A parked row may be replaced by another parked package: neither copy can run,
  so there is nothing to protect.

What did NOT change: the load gate (still before the import and before
`ensureUnpacked`), the row shape, the disabled-ledger exemption, the
two-direction refusal sentences, and the rule that `apiVersion` is judged as a
fact about code rather than offered to the operator as a preference. Rejected as
a third option: load-and-warn, which would run a package whose mismatch is
observed only by its failures.

The ADR-0022 seam that earned the bump (`resolveProxy` → `outboundProxy`) is
unchanged; this amendment is about what the installer does with a package it
refuses to run, not about which packages those are.

## Consequences

- A surface change is now exactly one edit — raise the integer — and the effect
  is visible to every installed package at the next load.
- The next engine bump is a real, public break: every package declaring the old
  contract stops loading, in a way the operator can see and act on.
- A refused package is never silent. The old behaviour (throw once, then a list
  without the package) is gone, and since Amendment 3 the operator can park one
  deliberately instead of having to re-upload it after the fix.
- There is only ONE declaration of what a package targets, and only ONE reader
  of it, which is the property the window could not offer.

> **Amendment 4 (2026-12-01): the typecheck gate covers EVERY package axis.**
> `scripts/typecheck-plugins.ts` used to skip a package whose declared parts were
> all `model-service`, on the reasoning that the two inbound axes drift first. The
> gap cost exactly what a gate exists to prevent: `qoder-models` and
> `workbuddy-models` still declared the RETIRED `LLMProvider` executor (a
> `ChatCompletionRequest` parameter where `ChatPluginProvider` takes the Chat
> contract, and no `sessionId` argument at all — the ADR-0033 `sessionId`
> parameter), with `bun run typecheck` green throughout. It was invisible for a
> second reason too: seven of `qoder-models`'s own backend imports pointed one
> directory too deep, so their types never resolved and the drift hid behind
> implicit `any`. Bun only transpiles, so nothing failed at runtime; the adapters
> are called structurally.
>
> Neither the engine integer nor any package's `apiVersion` moves for this. The
> live contract always required these shapes — the packages were non-conforming,
> not targeted at an older engine — and the two packages are republished against
> the SAME contract they always declared (`qoder-models` 0.5.6, `workbuddy-models`
> 0.4.3). An axis the gate cannot see is an axis nobody is checking; the gate now
> typechecks every `plugins/<id>/index.ts` that carries a `plugin.json`, and a
> new package axis must be in scope the day it is introduced.
>
> The same pass removed a defect the skipped gate had been hiding in plain sight:
> both packages read `UpstreamEventContext.sessionId`, a field that became
> private (`#sessionId`) and exists only while request capture is on. The
> conversation seed was therefore always `undefined` — a fresh wire session id per
> call (busting the prompt-cache prefix and leaving `cache_retention`'s
> per-conversation latch inert) and a `"undefined#<turn>"` request-id seed shared
> by turn N of EVERY conversation. The seed now comes from the executor's
> `sessionId` argument, which core has always passed and these packages ignored;
> the context supplies only the fields it actually owns.

> **Amendment 5 (2026-12-09): engine 3, and the compatibility floor opens.**
> ADR-0049 adds a fourth plugin axis, `local-engine`, with a new `createPlugin`
> branch (a minimal host object) and a new `PluginEntryResult.engine` member.
> That is a new generation of the surface a package can DECLARE against, so
> `PLUGIN_ENGINE_VERSION` goes to **3** and `magnitude-engine` — the first
> package on the new axis — declares `apiVersion: 3`. §5 of ADR-0049 as first
> written left the integer at 2 because the axis is "purely additive"; that
> judgement is reversed here: additive for an EXISTING axis is not the same as
> no new contract, and a generation the gate cannot name is a generation it
> cannot reason about.
>
> What does NOT happen is the Amendment-2 mass refusal. `MIN_SUPPORTED_PLUGIN_API`
> is unlinked from `SUPPORTED_PLUGIN_API` and pinned at **2** — the first time
> the lower bound of §2 is used for anything but retirement. Engine 3 still
> implements everything contract 2 could see: no host method was removed, no
> answer shape changed, and the new axis is reachable only by a package that
> declares it. The nine in-tree `apiVersion: 2` packages therefore keep loading
> byte-for-byte, with no republish, no parked row and no operator action. The
> gateway owns both implementations, so it is the ONLY party that can say which
> older contracts it still runs.
>
> This is NOT the return of the package-side `engines.plugin` window removed in
> Amendment 1. A package still declares ONE integer and never asserts
> compatibility with a later engine it cannot know; `[MIN, SUPPORTED]` is a
> HOST-side window, read only by `pluginEngineCompatibility()`. Both refusal
> directions are unchanged: `1` is `contract-too-old` ("update the plugin", now
> naming `2–3`), `4` is `contract-too-new` ("update OmniCellRouter"). The row
> shape, the disabled-ledger exemption, install-time parking, and the fixture
> rule (tests use `SUPPORTED_PLUGIN_API`, never a literal) all stay. Retiring
> contract 2 later is one edit — raise the floor.

## Amendment 6 — per-axis contract versions (`PLUGIN_AXIS_API`, 2026-12-18)

Amendment 5 showed the limit of a single global `[MIN, SUPPORTED]` window: the
four extension axes (`model-service`, `client-gateway`, `client-adapter`,
`local-engine`) evolve on independent `Host` interfaces (`ModelServicePluginHost`,
`ClientGatewayHost`, `ClientAdapterHost`, `EngineHostSdk`). A single global
window cannot retire an old contract on a fast-moving axis such as
`local-engine` without either breaking untouched plugins on the other three axes
or leaving the retired contract inside `[MIN, SUPPORTED]`.

What changed:

- **One window per axis (`PLUGIN_AXIS_API`).** `backend/src/plugins/manifest.ts`
  replaces the single global window with a table keyed by `PluginType`:
  - `model-service`: `2–4`
  - `client-gateway`: `2–4`
  - `client-adapter`: `2–4`
  - `local-engine`: `3–4`
  Numbering continues from historical engine 3 so every already-shipped package
  keeps loading unchanged. Retiring or bumping one axis touches only that row.
  (`PLUGIN_ENGINE_VERSION`, `SUPPORTED_PLUGIN_API`, and
  `MIN_SUPPORTED_PLUGIN_API` remain as `@deprecated` derived compatibility
  constants.)
- **Per-part declaration for multi-part manifests (ADR-0028) + top-level mirror.**
  Each entry in `parts[]` declares its own `apiVersion` (positive integer).
  Top-level `apiVersion` is optional, or may be declared as a compatibility
  mirror equal to `max(parts[].apiVersion)` so older gateways (with ceiling 3)
  parse the manifest and refuse contract `4` cleanly as `contract-too-new`
  rather than failing manifest validation. Single-part manifests keep top-level
  `apiVersion` beside `type`.
- **Full backward compatibility for legacy packages.** Existing single-part
  packages (e.g. `model-service` with `apiVersion: 2`, `local-engine` with
  `apiVersion: 3`) and legacy multi-part packages that declared a top-level
  `apiVersion` (and omitted `parts[].apiVersion`) continue validating and
  loading via `normalizePluginParts`, which propagates top-level `apiVersion`
  onto parts that omit one. A top-level `apiVersion` on a multi-part manifest
  that disagrees with `max(parts[].apiVersion)` is refused as drift.
- **Axis-aware refusals & contract 4 bump.** `pluginEngineCompatibility()`
  evaluates every part against `PLUGIN_AXIS_API[part.type]`, and
  `pluginEngineRefusal()` names the failing plugin type(s) in the refusal
  sentence. All 13 in-tree plugins are stamped at `apiVersion: 4` (Amendment 7)
  so pre-per-axis gateways refuse them cleanly instead of loading them.

## Amendment 7 — contract 4 everywhere + the top-level `apiVersion` mirror (2026-12-18)

Two tightenings of Amendment 6, landed in the same release:

- **Every axis's `current` is 4.** The floors are unchanged (`2` for the three
  client/model axes, `3` for `local-engine`), and contract 4 changes no host
  method or answer shape — it is a version stamp, not a new surface. The stamp
  exists for the gateways this amendment is about: one that predates per-axis
  windows reads only the top-level `apiVersion` against its global ceiling 3,
  so a per-axis package stamped `3` would sail through as "compatible" and run
  on a host that cannot judge its per-axis parts. Stamped `4`, such a gateway
  refuses it `contract-too-new` ("update OmniCellRouter") instead of running it.
- **The top-level `apiVersion` of a multi-part manifest is a MIRROR, not a
  second truth.** This SUPERSEDES Amendment 6's refuse-mixing clause. Legacy
  multi-part packages carry a top-level `apiVersion`, and gateways that predate
  per-axis windows read ONLY that field — so it must equal the highest
  `parts[].apiVersion`, otherwise an old gateway would judge the package by a
  number the new one does not. `validatePluginManifest` enforces the equality;
  a mirror below the highest part is refused ("must equal the highest
  `parts[].apiVersion` — it is the compatibility mirror read by older
  gateways").