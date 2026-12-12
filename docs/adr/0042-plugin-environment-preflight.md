# ADR-0042 — Plugin Environment Preflight: The Package Detects, the Engine Only Runs It

- Status: Accepted (implemented)
- Date: 2026-12-03
- Supersedes: nothing. Extends ADR-0036 (which keeps its own axis untouched).

## Context

A package can install, load, register and answer traffic while being **useless on
this machine**, because what it needs is not code but a neighbour: an installed
client at a supported version, a vendor CLI on a known path, an IDE's `keytool`.
The failure is silent in the worst way — `qoder-cli-models` loads, lists models,
and only throws `qoderclicn was not found…` on the first spawn, long after the
operator has told their agent to use it. `cursor-gateway` is the sharper case:
`0.3.0` retired the pre-3.29 `ChatService` wire, so a 3.28 client gets a working
launcher and a working proxy, then relays Composer traffic straight to Cursor —
the vendor's billing, no OCR — with every badge green.

Two candidate designs were rejected before this one:

1. **A static `requires` list in the manifest.** It cannot express the facts that
   actually decide the verdict: `qoder-cli-models` needs `qodercli` *or*
   `qoderclicn` depending on which region's provider the operator registered
   (both are registered on the machine this was written for); a binary can be
   present and unauthenticated; a version can be too old rather than absent.
   Every one of those would be a misjudgment — a red badge the operator cannot
   clear by doing the right thing.
2. **Core-side detection** (core probes for a binary / reads a path table). This
   is vendor knowledge in the engine: Cursor's install locations, Qoder's two
   homes and env overrides, JetBrains' JBR layout. Each vendor change would need
   an engine release, and the table would drift from the package that really
   resolves the path.

The deciding constraint is structural: an `environment()` hook lives on
`PluginEntryResult`, so obtaining it requires a successful `createPlugin(host)`
call — the check can only run *after* the package loaded. It therefore can never
be a load gate, and pretending it is one would be a second compatibility axis
pretending to be ADR-0036's.

## Decision

### 1. The PACKAGE decides; the engine only executes

`PluginEntryResult.environment?(): Promise<PluginEnvironmentReport[]>`, optional,
package-level (not per part — whether the machine can run the package is one
question, and a multi-part package shares one answer).

```ts
interface PluginEnvironmentReport {
  code: string;                    // a key of this package's warningLabels
  status?: 'present' | 'missing' | 'unsupported' | 'unknown';
  params?: Record<string, string>; // {name} slots for the label
}
```

Everything judgmental is the package's: WHICH binary, WHERE it lives, whether a
version is old enough to matter, whether either of two regions satisfies the
requirement. `cursor-gateway` states `minVersion = '3.29'` because *it* owns the
`InferenceService` wire; core has never heard of 3.29 and must not.

Copy travels the existing way: `code` is a `warningLabels` key, so the manifest
carries the zh/en text and the console interpolates `params`. No new
manifest key, no new i18n namespace, and core never string-references a vendor
binary name.

### 2. `unknown` is first-class and is the DEFAULT

A report with no `status`, a probe that throws, a probe that never answers, or a
malformed return all render as **not checked** — never as missing. The opposite
default turns a slow machine or a package bug into "your install is broken", an
accusation the engine cannot support. For the same reason a timeout produces the
synthetic `{ code: 'probe_failed', status: 'unknown' }` rather than an empty list
that a caller could read as "nothing to report".

### 3. A separate axis from `incompatible` — and a SOFT one

`incompatible` (ADR-0036) is a fact about CODE — decided from the manifest
before any import, the row is disabled, and the remedy is an upgrade of one
side. This is a fact about THIS MACHINE — the package stays loaded and usable for
everything that does not need the missing piece, and the fix is an operator
action. The console renders them as two badges and never merges them.

**Soft means four things, and the fourth is not optional:**

1. It never blocks a load, a route, or a wire.
2. The badge states a COUNT of open advisories, never a verdict in the engine's
   words. "Too old" and "not installed" carry opposite remedies and only the
   package can tell them apart, so core summarizing them would be a second,
   worse judgment.
3. `outdated` is its own status, never folded into `missing` — telling someone to
   install a client they already have is the same class of error as staying
   silent.
4. **There is an acknowledgement.** A package's probe can be wrong (a client in
   an unusual location, a version banner it cannot parse, a region it never
   considered). Without a dismissal, a wrong verdict is a badge the operator can
   never clear by doing the right thing — the exact misjudgment failure this
   record exists to avoid. `POST /api/admin/plugins/environment/ack` records
   `(pluginId, packageVersion, codes)` in `<pluginsRoot>/environment-ack.json`;
   an acknowledged code stops counting toward the badge and is STILL delivered
   (flagged `acknowledged`) so the panel can list what was ignored.

The acknowledgement is scoped to the package VERSION on purpose: "I disagree with
this verdict" must never become "never tell me about this again". A new build may
change its requirements or fix its probe, so an upgrade re-triggers every advisory,
while reinstalling the same version restores the operator's earlier decision.
Crucially it changes NO lifecycle state — using the disable switch to silence a
badge would stop the package from running, which is a much larger decision than
dismissing a note.

### 4. The engine contributes exactly four things

1. **Execution** — call `environment()` and normalize the answer.
2. **A bound** — `PLUGIN_ENVIRONMENT_PROBE_TIMEOUT_MS` (5 s), declared once in
   `config/defaults.ts`, the same wall clock a `--version` spawn already gets.
3. **Caching** — `PLUGIN_ENVIRONMENT_TTL_MS` (10 min), single-flight,
   stale-while-revalidate, mirroring `probeClientVersion`'s cache. The console
   runs the pass by itself when the page mounts and whenever the package set
   changes (install / uninstall / reload / enable-toggle); those automatic
   passes are served from cache, so only a package with no answer yet spawns
   anything. `fresh` is the ONE re-check, placed inside the expanded panel
   beside the timestamp: the way "I just installed the CLI" is fixed without a
   restart. There is no per-row button in the table — that turns a row of
   actions into a wall of controls and forces the operator to remember which
   rows they already asked about.
4. **Rendering inputs** — the answer travels on the plugin view and the console
   resolves it through `warningLabels`.

None of the four contains vendor knowledge, which is the property that keeps a
vendor path change a package release instead of an engine release.

The cache is keyed by plugin ID, and an ID outlives the build its verdict
described. So the commit point also drops an answer whose package VERSION
changed: a new build may add a requirement or fix a probe, and serving the old
verdict for up to a TTL would show an upgrade's stale diagnosis. A probe that is
in flight when the reload lands commits nothing — it saw code that is no longer
installed. Reinstalling the same version keeps the answer, which is what makes
the acknowledgements (also version-scoped) consistent with it.

### 5. Probes never run on load — but they do run on their own in the console

`loadInstalledPlugins()` must not spawn subprocesses: it runs on every boot and
every dev edit, and a probe there would add seconds to a load nobody asked to
watch. The probe set is *staged* with the registry (rebuilt into a staging map,
swapped at the same commit point, entries for departed packages dropped) but only
invoked by `refreshPluginEnvironment()`, which is reached from one route:

```
GET /api/admin/plugins/environment[?id=…][&fresh=1]
```

Deliberately not folded into `GET /api/admin/plugins`: that listing is polled by
the console, so a probe inside it would spawn per package per poll. The listing
route attaches only the CACHED answer (`listInstalledPluginsWithEnvironment`),
and the plain `listInstalledPlugins()` stays probe-free for dispatch, uninstall
and the API-key routes.

"Never on load" is about the ENGINE's load, not the console's. The console
cannot be a place where a diagnostic exists only if the operator asks for it:
the whole failure this record addresses is silent (a green row relaying traffic
to the vendor), and an operator who does not know a button exists never presses
it. So the page runs the pass itself on mount and whenever the package set
changes, reading through the cache — a cached answer costs one HTTP round trip
and no subprocess, and a page open after the TTL expires gets the old answer
immediately plus a background refresh (stale-while-revalidate). The ONE re-check
sits inside an expanded panel, next to the "checked at" timestamp, and refreshes
the whole page; there is no per-row button in the table, because per-row controls
turn a row of actions into a wall of buttons and force the operator to remember
which rows they already asked about.

### 6. Probes are local and read-only

Looking at a file and reading a `--version` banner is the whole permitted
surface. A probe that dials a network, starts a daemon or mutates state is a bug:
`qoder-cli-models`'s daemon start costs seconds, and an environment check that
paid that cost would make the plugin page feel broken.

## Consequences

- A missing prerequisite is visible on the plugins page with the package's own
  wording, while the package keeps loading and configuring normally.
- The engine can never be the place a vendor fact goes stale: new region, new
  install layout, new minimum version are all package-side edits.
- The engine cannot defend against a package that lies — it can only refuse to
  amplify a lie, which is what `unknown`-as-default does.
- One route and one TTL are shared; a second "just check one thing" route is the
  drift twin to refuse in review.

## Verification

- `backend/tests/plugins/plugin-environment.test.ts` — load never probes; a
  thrown/timed-out/null/empty answer is `unknown`; the package's code and params
  pass through verbatim; a package without `environment()` contributes nothing;
  an environment verdict never sets `incompatible`; the cache answers until
  `fresh`, an upgrade drops the previous build's answer, and reinstalling the
  same version keeps it.
- `backend/tests/plugins/plugin-environment-ack.test.ts` — dismissing a code
  leaves the row loaded, enabled and non-`incompatible`; the acknowledged report
  is still delivered (flagged); an upgrade re-triggers it while reinstalling the same
  version restores the dismissal; clearing re-triggers everything; an unknown plugin
  writes no record.
- `plugins/cursor-gateway/tests/environment.test.ts` — the four-branch verdict
  matrix (missing / unreadable-version / outdated / ok), including a PATH-only
  install and the floor itself, with `outdated` asserted distinct from `missing`.
