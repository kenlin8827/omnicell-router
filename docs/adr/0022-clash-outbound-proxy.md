# ADR-0022: Outbound Proxy — Manual URL or a Managed Proxy Core

Date: 2026-11-13
Status: Accepted
Governs: `backend/src/config/types.ts` (`ProxyConfig`), `backend/src/utils/proxy.ts`,
`backend/src/opencode/probe.ts` (probe egress stamp),
`backend/src/plugins/types.ts` (`ModelServicePluginHost.fetch` / `egressProxyFor`,
`PluginWebLoginOptions.provider`, `ModelServicePlugin.egressOrigins`),
`backend/src/plugins/host.ts`, `backend/src/quota/engine.ts` (plugin-owned quota
reads),
`backend/src/utils/proxy-node.ts`, `backend/src/egress-proxy/mihomo-*.ts`,
`backend/src/egress-proxy/asset-download.ts`, `backend/src/routes/mihomo.ts`,
`frontend/src/pages/proxy/EgressPage.tsx`, `frontend/src/pages/proxy/MihomoPanel.tsx`,
`frontend/src/pages/proxy/ModelEgressRulesPage.tsx`.

## Context

The outbound proxy was one URL (`proxy.url`) plus provider/model include and
exclude lists. Operators who already run a subscription client (Clash Meta /
mihomo) had to point `proxy.url` at that process by hand, and the console
could not switch nodes. Separately, `proxiedFetch` passed `{ proxy }` to
`fetch`. That option works on Bun and is ignored by Node's fetch, so a
gateway started with `node` silently went direct.

ADR-0018's ingress-proxy egress still answers "through the outbound proxy or
not" and still refuses to consult `proxy.includes` / `proxy.excludes`. This
record only changes which endpoint "the outbound proxy" is.

## Decision

### 1. `proxy.mode` selects the endpoint; the default is `manual`

- `manual` (default, and the value used when `mode` is absent or unknown) —
  the endpoint is `proxy.url`, exactly as before.
- `mihomo` — the endpoint is a credentialed loopback URL on
  `proxy.mihomo.mixedPort` (default mixed port 7890); `proxy.url` is
  ignored. The mixed port is sealed with an `authentication` credential derived
  from `controllerSecret`, so only gateway dials and clients holding that
  credential can use it (see the sealing amendment below).

`includes`, `excludes`, and the loopback bypass apply in both modes, in the
same order. Loopback includes the external controller, so controller calls
are never sent back through the mixed port. `egressEndpointUrl()` (the
ingress-proxy egress, ADR-0018) uses the same endpoint and still does not
consult the include/exclude lists.

`proxy.enabled` remains the master switch — for OUTBOUND traffic. Whether the
sidecar runs is a separate axis: `proxy.mihomo.autoStart` decides whether the
process should exist. The core can therefore keep running while outbound goes
direct (subscriptions refresh, nodes stay probed, its mixed port stays sealed
behind the derived credential and is never a client-facing proxy entry), and it
can be stopped while `mode: mihomo` stays configured.

> **Amendment — run policy split.** Earlier revisions ran the sidecar only when
> `enabled` was true and `mode` was `mihomo`. That conflated two questions —
> "where does outbound traffic go" and "should this process exist" — and left the
> core unusable as a standalone capability: a manual-URL setup could not keep it
> warm, and any config save killed a hand-started one. `autoStart` now carries the
> intent (`true` run, `false` stopped by hand, absent = follow `mode`), the
> console's Start/Stop buttons persist it, and an absent value reproduces the
> old rule exactly, so existing configs need no migration.

> **Amendment — `proxy.includes` is an allowlist; no rule means no proxy.**
> Earlier revisions treated an empty includes list as "proxy everything", so
> turning the master switch on with a URL (or a mihomo core) routed every
> upstream call through the proxy until the operator named an exception. That is
> the wrong default for a gateway: it silently changes where credentials travel
> for traffic nobody asked to proxy, and "I configured no rules" reads as "no
> proxying" to every operator who hit it. `resolveProxyUrl` now returns direct
> when the list is empty — `proxy.enabled` alone never routes traffic — and a
> call with no `{ provider, model }` match target is always direct. Excludes
> were already direct-forcing and remain first. The console renders the state
> instead of leaving it implicit (an "all direct" pill on the model-egress-rules
> page), and the field labels/comments say allowlist. Host-scoped
> `ingressProxy.rules` are unaffected: `egressEndpointUrl()` has no list gate
> (ADR-0018 §4), so a `{ egress: proxy }` row still proxies exactly the hosts it
> names. An install that relied on proxy-everything adds `*` to includes — or a
> provider-level row per provider — and is otherwise left on direct.
>
> **Infra calls are direct, and `*` does not change that.** The allowlist is
> keyed by `{ provider, model }`, so a call with no such match target can never
> satisfy a rule. Catalog sync (models.dev / OpenRouter), provider logo fetch and
> the update check therefore always go direct, whatever includes says — this is
> the consequence of naming models, not a second gate. On a network where those
> hosts are only reachable through the proxy, that is a visible failure (the
> catalog/logo sync reports the transport error) rather than a silent reroute of
> credentialed inference traffic, which is the trade this amendment chooses.
> The connectivity probe is NOT in this class: it carries `{ provider, model }`,
> so it is gated by the allowlist exactly like real inference and a `*` row sends
> it through the proxy.

### 2. The sidecar is generated config plus a loopback controller

The gateway writes a mihomo config under `<env>/mihomo/` (`mixed-port`,
`external-controller: 127.0.0.1:<controllerPort>`, `secret`, one
`proxy-provider` per enabled subscription, a main proxy group (`select` by
default — see `groupType`) plus optional operator-authored custom groups,
`MATCH` to the main group). Each provider may also
carry `proxy: <node|group>` (mihomo's provider-level `proxy`): the download is
an INNER connection matched against the rule set, so an empty value routes it
into the group — direct until a working node exists — while a subscription
host the local network blocks (TLS handshake timeout, SNI reset) needs a
reachable node or group named here. The value is stored as a free-form name and
never validated against the live proxy table, because existence is a runtime
fact; the console offers a picker, but a name whose provider is gone stays
stored and only that provider's fetch fails — it never fails the config. It adopts a controller
that is already healthy, otherwise it
spawns `mihomo -d <dir> -f <config>`. A pid file and an `owner` marker
(`spawned` / `adopted`) record who started it. Explicit stop kills a local
listener. Switching away from mihomo mode no longer stops anything — the run
policy (`autoStart`) owns that; when it does stop, it stops only a process this
gateway spawned. Boot reconciles once, unconditionally, against that same
policy — the process exists or it does not, independent of which mode is
configured.

> **Amendment — the spawned core is a CHILD of this gateway.** The core is
> infrastructure the gateway started, so it is bound to the gateway's lifetime,
> not the other way round:
>
> - A core this gateway spawned is killed when the gateway exits, including a
>   console restart (the restart supervisor is a surviving process; the child is
>   not). The teardown runs in the synchronous `process.on('exit')` hook through
>   `stopSpawnedMihomoSync`, which only ever knows a pid this process spawned or
>   took ownership of — an operator's own mihomo (`adopted`) has no entry and is
>   never touched. A kill that reports success also removes the markers naming
>   that pid, so the state directory never claims a core that no longer exists.
> - A start that fails at any stage (spawn error, immediate exit, not ready,
>   bind refusal) reaps the process it just spawned and clears the markers that
>   name it — a kill that failed keeps the markers, so the next start's self-heal
>   can still find the survivor. When the core's own output names the refusal
>   (`bind:` / `address already in use`), the failure is classified `port-in-use`
>   with the port, distinct from `port-collision` (the configured mixed and
>   controller ports being equal): one remedy is "close the other program", the
>   other is "change the numbers".
> - Adoption takes ownership deliberately: markers written by a previous
>   gateway (`spawned` + a live pid) are treated as an orphan of this gateway
>   shape and are killed on exit from then on. A core the operator started
>   (`adopted`, no markers) is left running across every gateway lifecycle; a
>   `spawned` marker whose pid is already dead is stale and is rewritten to
>   `adopted`, because the live core behind the controller is not the one it
>   recorded.
> - A recorded pid that is alive but holds neither the mixed nor the controller
>   port failed to bind; it answers nothing while making every later start
>   collide, so it is reaped before a replacement spawns.
> - A hard-killed gateway (taskkill, power loss) runs no handler; the survivor
>   is adopted on the next boot under the rules above — reaped if it is deaf,
>   owned and later killed if it is healthy.

Binary lookup is `proxy.mihomo.binaryPath`, then `<ocrHome>/bin/mihomo`,
then `PATH`. Download from the MetaCubeX/mihomo GitHub releases is an
explicit admin action, never a boot side effect. `selectedNodes` is restored
through the controller after start, so a restart routes through the node the
operator last picked instead of waiting for a manual selection: the first
attempt is synchronous (an already-loaded group switches immediately), and a
provider-backed node that mihomo has not downloaded yet is retried in the
background for 30 s — start never blocks on a slow subscription. The generated
`profile.store-selected` setting lets the core restore the same choice from its
own cache as well. This restore is manual-selector only: under `url-test` /
`fallback` the choice belongs to the core, and `PUT /proxies/{group}` is
mihomo's `Set` — a pin that outranks the group's own delay ordering for as long
as the node stays alive. An automatic group therefore skips the boot restore,
and its own `selectedNodes` entry is dropped on every save; other groups'
entries survive.
Deleting a manual node also prunes any `selectedNodes` entry that named it, in
the same write — a dangling name would otherwise be replayed on every boot.

The install endpoint (`POST /api/admin/proxy/mihomo/install`) answers NDJSON
rather than one JSON body: `progress` events carry `downloaded` / `total`
bytes while the release asset streams in (the console shows a percentage,
or an MB count when the host sends no `Content-Length`), then exactly one
`result` carries the plain install outcome. Release lookup prefers the
GitHub API with the shared `GITHUB_TOKEN` header and falls back to the
release-page redirect tag when the anonymous hourly cap answers 403/429,
so a binary download no longer depends on API quota.

The transfer behind that endpoint — staging, resume, verification and
cancellation — is specified once, in the amendment at the end of this record.

The core's own output is not discarded. Its stdout/stderr are piped into a
bounded, memory-only ring (500 lines, oldest dropped first) that the console's
logs section polls through `GET` / `DELETE /api/admin/proxy/mihomo/logs`. The
read takes an optional `after=<line id>` cursor and answers only the rows newer
than it, plus `reset: true` when the cursor is unknown (evicted or cleared),
which re-primes the pane with the whole ring — so a 2 s poll forwards the tail
instead of re-sending 500 lines every tick. The gateway appends its own `core process started` / `exited` / `spawn error`
markers to the same ring so a restart stays legible even while the pane still
holds the previous process's last words. The ring is process-lifecycle
evidence, not a metrics stream: an adopted core was not spawned here and
contributes nothing, and the ring survives a crashed core on purpose — the
lines right before an exit are the diagnosis the controller cannot give. The
core's `log-level` stays `warning`, and neither the controller secret nor a
subscription URL is among the lines it prints; the gateway strips ANSI colour
codes and joins partial lines before storing.

### 3. Secrets stay out of logs and redacted archives

The controller secret is generated on first start when empty and written
back through `saveConfig`. Subscription URLs may embed tokens. Neither value
is written to a log line. Environment archives redact
`proxy.mihomo.controllerSecret` and every subscription `url` (both the flat
shape and `upstream.proxy.mihomo.*`). The authenticated console still
receives the URLs, because the operator edits them there. Status responses
report `secretConfigured`, not the secret.

### 4. Node fetch opens the proxy itself

On Bun, `proxiedFetch` keeps `fetch(url, { proxy })`. On Node it uses
absolute-form HTTP and, for HTTPS, `openViaProxy` (CONNECT) followed by
HTTP/1.1 on the tunneled TLS socket. The body is a web stream. Redirects
stay on the proxy unless the next hop is loopback.

### 5. No schemaVersion bump

The new keys live inside the existing `upstream.proxy` section. Missing
keys take defaults in `loadConfig`. That is value cleaning, not a disk-shape
migration (ADR-0016). `schemaVersion` stays 1. A file that does not mention
`mode` keeps `manual` unless the legacy `proxy.mihomo.enabled: true` flag is
set — that shape predates `mode` and still asks for the core.

## Consequences

- A pre-existing config proxies exactly as it did.
- Ingress-proxy rows with `egress: proxy` follow the same endpoint, so a
  mihomo mode also covers transit traffic without a second URL.
- The page lands on the scope that matches the configured `proxy.mode`:
  `Proxy settings` for `manual`, `Proxy core` for `mihomo`. A manual
  install therefore never opens on the core tab reporting a core it was never
  asked to run.
- **A probe reports the egress it took.** `ProbeResult.egress`
  (`direct` / `proxy`) plus `egressProxy` (redacted origin) ride the provider
  test reply (`POST /api/admin/providers/:id/test`) and the console
  renders the path next to the verdict. The include/exclude page states
  INTENT; only the probe states OUTCOME, because the two ways an operator gets
  this wrong are both silent — `ingressProxy.rules` is host-scoped and never
  governs gateway-originated traffic (ADR-0018), and an exclude-only config
  proxies nothing at all, since `includes` is the allowlist. A wire with no
  host seam at all leaves `egress` unset (UNKNOWN), never `direct`: the core
  did not open that socket and must not claim a direction for it. The value is
  resolved once by `resolveProxyUrl()` at the dial, so the stamp cannot drift
  from the routing decision it describes. The model-egress-rules page
  carries the same boundary as prose (`modelEgressRules.patternHint` /
  `defaultDirect`), where the mistake is actually made.
- **A plugin wire takes the same egress as a built-in transport.** A
  model-service plugin may not dial its upstream with the global `fetch`:
  `ModelServicePluginHost.fetch(url, init, { provider, model })` wraps the
  core's `proxiedFetch`, so `proxy.enabled`, `proxy.includes`,
  `proxy.excludes`, the `manual`/`mihomo` endpoint choice and the loopback
  bypass all apply to plugin traffic exactly as they do to the four built-in
  wires. `egressProxyFor(target, match, egress)` is the no-dial twin a plugin's `probe()`
  reads to stamp the direction it took — and, for a caller the core cannot dial
  for (a vendor daemon the plugin spawns), the egress as FACTS so the plugin can
  point it at the operator's proxy itself. Both run the SAME resolver
  (`resolveEgress`), so the stamp can never disagree with the dial, and the
  answer is never "unknown": every direct path names its cause
  (`EgressDirectReason`), so a caller can tell "the proxy is off" from "your rule
  excluded me".
  A spawned daemon is the consumer that makes this concrete
  (`plugins/qoder-cli-models`): it passes `verdict.url` straight into
  `startDaemon({ proxy })`, and `direct` becomes `undefined` — a one-line
  mapping, no second seam and no daemon-flavoured variant of this method (a
  second entry point over one resolver is the drift twin AGENTS.md bans). Two
  consequences follow from the child owning its socket, and both live on the
  plugin side because only the plugin knows its transport:
  - the egress is part of the daemon's cache identity, so a changed split starts a
    daemon on the new egress instead of reusing one that dials the old one (a child
    cannot be redirected after it starts);
  - a live session opened under another egress is released the moment the split
    moves — the same treatment an account change already gets, and for the same
    reason. The persisted session id survives, because a transcript is not bound
    to an egress.
  A login restart keeps the egress: that is about the credential, never the egress.
  The seam itself stays ADVISORY (see below), so nothing here is a gate.
  The gap this closes was a capability hole, not a policy: a plugin that
  called the global `fetch` went direct whatever the operator configured, and
  the probe had no honest direction to report — which is why the trace left it
  UNKNOWN instead of claiming `direct`. A wire that owns its transport is
  still allowed to answer for itself, but it now has a correct way not to.
  Two request classes stay DIRECT on purpose: loopback targets, and any call
  the evidence cannot classify. Sign-in / token-refresh is NOT one of them: the
  console always holds the provider entry it is connecting (it is the route's
  `:id`), so `webLogin.start/poll/submit` carry it as `PluginWebLoginOptions.provider`
  and the plugin hands it to `host.fetch` like any other call. A vendor login
  host is exactly the geo-blocked host an operator routes through a proxy, so
  leaving sign-in direct made "completions work, connect does not" the default
  outcome for those vendors. Omitting `provider` (a caller that genuinely has
  none) still resolves direct — the split never invents a provider.
  Quota reads a plugin owns are covered too, without the plugin naming a
  proxy: `egressOrigins(providerId)` declares the upstreams it dials per
  entry, and the quota engine turns them into a proxy-guarded `fetchImpl` for
  `probe()` — so a plugin-wire provider's quota row obeys the same split.
- **`egressProxyFor` hands out a fact, never a policy or a rule table**
  (amended 2026-11-30). The value is the ONE provider/model verdict plus the
  endpoint it names: `{ mode: 'direct', reason } | { mode: 'proxy', url, origin,
  reason }`. Three boundaries are part of the contract, not implementation
  notes:

  1. **Facts, not rules.** The plugin receives a decided egress and its cause, never
     `proxy.includes`/`proxy.excludes`, so no plugin re-implements the matching
     (a second evaluator is the drift twin AGENTS.md bans, and it would make the
     console's preview and the access log stop describing reality). The `reason`
     union is the whole explanation: `include` is the hit; `disabled` / `loopback`
     / `exclude` / `no-target` / `unlisted` / `no-endpoint` are the distinct
     misses, each naming a different operator fix.

     **`no-endpoint` is a REFUSAL, never a fallback (amended 2026-12).** It means
     an include DID name this caller while nothing usable can be dialed —
     `proxy.url` missing/invalid, no valid `mihomo.mixedPort`, or
     `proxy.enabled` off with the include still standing. The provider axle's
     dial (`proxiedFetch`) throws `OUTBOUND_REFUSED_MESSAGE` (502,
     `outbound_egress_refused`) instead of calling the global `fetch`: a direct
     dial would put the operator's real address on traffic they explicitly asked
     to route through their proxy, which is exactly the silent leak the host
     axle already refuses with `EGRESS_UNAVAILABLE_MESSAGE` (ADR-0018). A plain
     `disabled` (no include names the caller) stays an honest direct dial — the
     switch means "nothing is proxied", not "fail everything". An `excludes` hit
     still wins over an include, because it is its own explicit direct demand.
  2. **`url` is dialable, `origin` is displayable.** Proxy URLs may embed
     `user:pass@`; `origin` (`redactProxyUrl`) exists so a plugin can report or
     render its egress without holding the credential, and `url` must never be
     persisted, logged or put in an export (the same rule `redactProxyUrl` exists
     to enforce on every other observation surface). Handing the *in-process* plugin
     the full URL crosses no boundary the vendor credential in
     `ProviderConfig.apiKey` does not already cross — the plugin dials that
     vendor with that same key today.
  3. **One combination stays unsupported, deliberately: a credential-bearing
     proxy URL written into a process OCR does not own** (a spawned vendor
     daemon's environment). The secret would then live outside the ADR-0006 key
     lifecycle and outside `ingressProxy` admission. Credential-free endpoints
     (`manual` on `127.0.0.1`, and mihomo's loopback mixed port) are unaffected,
     which is the normal case.

> **Amendment — a plugin wire can REPORT its egress, and a direct verdict is not the machine's address.**
> One gap, silently on both sides of the console: the operator could not see which
> way a plugin wire left the machine, so "my split did not apply" and "my split
> applied and the vendor still refused" looked identical.
>
> **Observation: `dialsViaHostFetch` (new optional capability, `ModelServicePlugin`).**
> A model-service plugin that reaches EVERY upstream through `host.fetch` declares
> `dialsViaHostFetch: true`. The core then resolves the provider/model split for
> that wire exactly as it does for the four built-in transports (`dialBaseFor`
> answers, so the trace stamps `egress` / `egressProxy`), because the bytes really
> do traverse `proxiedFetch`. Absent = UNKNOWN, never `direct`: a plugin that owns
> its socket (a spawned vendor daemon) cannot be redirected by the core, and the
> core must not claim a direction for a dial it did not make. The declaration is
> additive and optional, so it is NOT a contract break — `PLUGIN_ENGINE_VERSION`
> stays 2; a package written before it simply keeps reporting UNKNOWN.
>
> **The probe answers the same question from the same resolver.** An in-process
> plugin's `probe()` reads `host.egressProxyFor(target, { provider, model })`
> before it dials (a fact, not a gate) and returns `egress` / `egressProxy` on its
> result, so the console's Test button states the egress instead of leaving `—`. qoder
> rotates infer origins inside ONE probe, so the stamp is taken per origin and the
> egress reported is the one that answered. A daemon-backed plugin still reports
> nothing on a probe: it has no in-process dial to describe.
>
> **The plugin-level egress switch reaches model-service packages too.**
> Revision 5 of ADR-0018 gave a client-gateway's claimed hosts a switch in its
> own settings drawer. A model-service package has the same problem one axis
> over — its traffic leaves on an egress the operator pays for, and a package that
> spawns a vendor daemon (`qoder-cli-models`) is not reachable through any
> `proxy.includes` the operator writes, because the child owns its socket.
>
> So core injects the SAME `egress: inherit | proxy | direct` row into every
> package that owns traffic (`hasOwnableClaim`: a concrete claimed host, or a
> model-service with at least one wire), and the value is read by the package
> through `host.config().egress`. The package hands it back on the one egress
> seam — `host.fetch(url, init, match, egress)` and
> `host.egressProxyFor(target, match, egress)` both take a `PluginEgressMode`,
> named for the EGRESS (`egress`), never `proxyMode`: `proxy.mode` / `ProxyMode`
> already means "manual URL or mihomo core" in this repo, i.e. the ENDPOINT
> choice. `resolveEgress` applies the mode as a single decision before the split:
>
> - **`'inherit'` (the default, and what an omitted argument means)** reproduces
>   the historical behavior exactly: the provider/model split decides, nothing
>   else. A package written before this existed keeps that behavior with no code
>   change, so `PLUGIN_ENGINE_VERSION` stays 2.
> - **`'proxy'`** resolves through the operator's endpoint (`proxy.enabled` +
>   `proxy.url` / mihomo mixed port) even when no include names the caller, and
>   reports `reason: 'plugin'` so the console can tell "the split named me" from
>   "the switch did". With no usable endpoint it is `no-endpoint` — a REFUSAL
>   (502 `outbound_egress_refused`), never a silent direct dial. A direct dial
>   there would put the machine's real address on traffic the operator asked to
>   route.
> - **`'direct'`** states the package needs no proxy, reported as `plugin`.
>
> Loopback stays `direct` in every mode: cycle safety is not a setting, and a
> package may not talk the resolver into proxying the operator's own machine.
> The switch names an EGRESS, never an address, so it grants a package no reach it
> did not already have.
>
> The core does NOT pre-read this for a package: the switch is the package's own
> setting, and only the code that knows its transport can apply it (a daemon
> child must be started on the egress, which `host.fetch` never sees). Omitting the
> argument is therefore the documented default, not an oversight.
>
> **The egress STAMP is a separate question, and it stays UNKNOWN for a
> package-owned socket.** The switch above tells the PACKAGE what the operator
> wants; it does not let the core claim a direction for a dial it did not make.
> A daemon-backed wire still leaves the trace's `egress` unset — the same rule
> `dialsViaHostFetch` already encodes, and the reason a probe of such a plugin
> reports the egress IT resolved rather than one the core guessed.
>
> **`egress: 'direct'` states the SPLIT's verdict, not the socket's address.**
> `proxiedFetch` leaves the runtime's own `fetch` in charge on a direct verdict,
> and that is load-bearing: Bun honours `HTTP_PROXY` / `HTTPS_PROXY` from the
> environment around every call, and `routes/mihomo.ts` records the same for
> `node:http`/`node:https`. An install launched behind a shell export therefore
> lands its direct verdicts on that proxy's rules — a real observation from this
> repo's own runtime, not a theory — while the console still (correctly) reports
> that `proxy.includes` did not select the proxy. Scrubbing the variables at this
> seam would move bytes the operator never asked this gateway to move, so the seam
> does NOT: a "the machine's own IP, guaranteed" egress needs an explicit
> `fetchViaProxy` call or a scrubbed child process, never a direct verdict.
>
> **What is still not reachable, and is not a bug.** A host-scoped
> `ingressProxy.rules` row (`reject`, blind tunnel, rule-table egress) governs
> bytes that pass THROUGH the gateway; a plugin's own dial never does, and an
> in-process `host.fetch` dial is not that traffic either. That axis stays
> advisory for plugins by design — routing a plugin's inference through the
> inbound listener would need CA trust inside a third-party runtime (Go / JVM /
> Node each differ) and re-open the loopback hole proxy admission exists to
> close. The client-adapter host's `ingressProxy()` stays the only consumer of
> that endpoint.
>
> **Addendum — the egress switch has to be READ, and a client-adapter needs a seam
> too (2026-12-01).** Two gaps survived the amendment above, both of them silent:
>
> - **An injected switch nobody reads is not a switch.** Core injects the
>   `egress` row into every package that owns traffic, but only
>   `qoder-cli-models` read it. `qoder-models` and `workbuddy-models` never
>   passed an `egress` argument on any dial, so `proxy` / `direct` were stored,
>   rendered in the drawer, and ignored — the operator's word on the egress changed
>   the direction of nothing. Both now read the switch through ONE accessor per
>   package and thread it into every dial site (auth exchange / refresh / poll /
>   OpenAPI, catalog pull, region discovery, inference, the quota credit read,
>   the probe, the CLI sign-in poll and refresh), and each package pins the
>   argument in a regression test. The pattern to copy is
>   `plugins/qoder-models/egress.ts`: one reader, defensive on a missing host
>   (`inherit`), never a throw. Ten call sites in the largest package sharing one
>   reader is what keeps the next edit from leaving one of them honouring
>   `proxy` but not `direct`.
> - **A hook's download had no seam at all.** `ClientAdapterHost` exposed
>   `ingressProxy()`, `caTrust()`, the key store — everything a hook needs to
>   WRITE a client's config — but no way to DIAL. `jetbrains-gateway` downloaded
>   its ~200MB agent archive on the global `fetch`, which knows nothing about
>   `proxy.enabled`, the split or the package's own switch: on a filtered
>   network that step is an unexplained timeout the console cannot attribute.
>   The host now offers the SAME seam a model-service wire gets —
>   `fetch(url, init, match, egress)` — and the hook falls back to the global
>   `fetch` only when the host is older.
>
> Both are ADDITIVE: no method was removed and no answer reshaped, so
> `PLUGIN_ENGINE_VERSION` stays 2 and a package that does not read the switch
> keeps loading (it just keeps honoring the split alone). The two model-service
> packages and `jetbrains-gateway` are republished against the contract they
> already declared.

  **Engine version.** Replacing the former `resolveProxy` with this seam is a
  contract change (a method removed, its answer reshaped), so
  `PLUGIN_ENGINE_VERSION` went to 2 and every `apiVersion: 1` package is now
  refused with the "update the plugin" sentence — the disabled
  `incompatible: true` row ADR-0036 §4 defines. The old method had no consumer
  inside this tree, so nothing here had to change for the removal; that is what
  makes the bump honest rather than ceremonial — the packages that could break
  are exactly the ones this tree cannot see. Migration and the fixture rule
  (`apiVersion: SUPPORTED_PLUGIN_API`, never a literal) are ADR-0036 Amendment 2.

  > **Renamed `outboundProxy` → `egressProxyFor` (2026-12).** The method takes a
  > discriminant (`target` + `match` + `egress`) that decides which egress comes
  > back, so it follows the host SDK's `XFor(y)` convention — the no-argument
  > getters beside it (`ocrHome`, `pluginDir`, `config`, `ingressProxy`) name the
  > value itself. The suffix also keeps the METHOD distinct from the
  > `egressProxy: string` field a `probe()` reports (the display-safe
  > `scheme://host:port`), so `host.egressProxyFor(...).origin` and
  > `result.egressProxy` are never the same identifier twice.
  >
  > `PLUGIN_ENGINE_VERSION` did NOT move again: version 2 had not been released
  > when the rename landed, so no published package could be invalidated.
  >
  > The CORE-side helper was retired rather than renamed: `egressEndpointUrl()`
  > is now `egressEndpointUrl()`, and it is the single place that turns
  > `proxy.enabled` + the effective endpoint into a dialable string (it already
  > delegated to `globalProxyEndpoint`, so the pair was one concept with two
  > names). "Outbound" now belongs exclusively to the host SDK axis; the core
  > speaks `egress`, matching `resolveEgress` / `EgressVerdict`.
  > `isOutboundProxyEnabled()` followed as `isEgressProxyEnabled()`.
- **`provider/*` means the whole provider, model or not.** A pattern is tested
  against `provider/modelId`, the bare provider, the bare model id, and — when
  the call carries no model at all — the provider's own `provider/` prefix. The
  last target exists because a quota read, a catalog pull and a sign-in
  exchange have no model dimension (`RunProbeOpts` has none to give), so
  without it `qoder/*` — the natural spelling of "everything under this
  provider" — silently matched inference ONLY and left that same provider's
  quota and sign-in traffic direct. A MODEL-scoped pattern still never hits a
  model-less call: `workbuddy/gpt-*` cannot proxy a call with no model to test
  against, and guessing one would be worse than answering direct. `excludes`
  keeps winning over every target, and the sibling prefix stays out
  (`qoder-work/*` does not reach `qoder-work-cn`, whose prefix target is
  `qoder-work-cn/`).
- The admin surface is `/api/admin/proxy/mihomo/*` and the Proxy page's
  six Mihomo sections (general, subscriptions, nodes, rules, connectivity, logs).
  Controller-backed actions (node select/test, subscription refresh) stay
  clickable; a down core
  answers 409 `not-running`, which the console renders as the localized
  "not running" notice and switches to the general tab's core card
  (install / start), never as the raw transport string. An unreachable
  controller is that same `not-running` case, not a separate transport error.
  The same rule covers every core/install failure code (`disabled`,
  `binary-missing`, `port-collision`, `port-in-use`, `spawn-failed`, `not-ready`,
  `spawn-exited`, `kill-failed`, `pid-unknown`, `unauthorized`,
  `reload-failed`, download codes): the
  backend message stays an English diagnostic for logs, the console renders
  the `code` through its i18n table in all eight languages. A down controller
  (transport-unreachable once the secret exists) is reported as that same
  `not-running` code, never as the transport string. The mixed and
  controller port inputs lock while the core runs (a port only takes effect at
  start, so editing it mid-run would silently desync the console from the
  process); the card says so and the operator stops the core to change them.
  The proxy page has TWO nav levels, never two tab strips in a row: the page's
  own tabs are `Proxy settings` (enable switch, manual URL, allowlist + exclude lists)
  and `Proxy core`, and the six proxy core sections (general, subscriptions,
  nodes, rules, connectivity, logs) are a vertical menu on the left of that second
  scope — a section switch is navigation, so it reads as a menu, not as a
  second tab row stacked under the first. The rail hugs its six rows (it
  never stretches
  to the page bottom) and the section card fills the remaining page height and
  scrolls internally, so the document itself never scrolls. In the general
  section only the fields scroll: the save row is the pane's footer, pinned to
  its bottom edge so the action never leaves the screen (the right choice here
  because the fields are the tall part); every other section scrolls its whole
  card, action included.
  Core action buttons mirror the core's state: start is disabled while the core
  runs, stop/restart are disabled while it is stopped (each carries the localized
  reason as a tooltip), and the binary download is disabled while the core runs —
  a live process must not have its binary replaced — and relabels to
  "Re-download" once the binary already exists.
  Every label the operator can read says **Proxy core** (zh-CN 「代理内核」),
  never "Clash" (a third-party product name) and never the bare kernel release
  name "mihomo": see the 2026-12-19 rename amendment. The kernel name survives
  in the config key `proxy.mihomo`, the `mode: mihomo` literal, the admin routes
  `/api/admin/proxy/mihomo/*`, and the binary / cache paths
  (`<ocrHome>/bin/mihomo`, `<env>/mihomo/`) — facts an operator has to type or
  find on disk, not product copy. ADR prose keeps the architectural noun
  "mihomo core" wherever it means the kernel process itself.
  The nodes listing answers per group (`GET .../proxies?group=<name>`): every
  row's type and delay is resolved from the live controller snapshot, and the
  console re-fetches when the operator switches groups instead of remapping a
  group's members from another group's rows — that remap labelled every member
  of the newly picked group "Unknown" (the snapshot is the only truth for a
  node's type).
  The nodes table sorts by its delay column on demand (click the header to
  cycle ascending/descending; config order is the default). An unmeasured node
  is not a zero: `—` rows sort AFTER every measured one in both directions, so
  a descending sort never floats the untested tail to the top.
  Every subscription row states its auto-update cadence (mihomo's provider
  `interval`): the core re-fetches on that interval **only while it runs**, and
  saving a subscription while the core runs restarts it so the new interval
  applies.
  Each row also names the proxy its own download uses (`proxy`): follow the
  rules (into the `MATCH` group), this machine directly (`DIRECT` — the core's
  own dial, which does not read the OS proxy, unlike the Geo sync's machine
  route), the group, or a node. The picker lists manual nodes from the config
  plus the live provider nodes, and keeps a stored name the live list cannot
  offer as an explicit row instead of rendering it as empty. A blocked
  subscription host is fixed by naming a reachable node.
  The subscriptions panel keeps the two verbs apart: the form above the list
  only ever creates — a half-filled add form can never be mistaken for a
  pending edit — editing a row opens a dialog, and each row carries its own
  enable switch. Enabling or disabling is therefore a one-click state flip on
  the row it governs, not a field buried in a form: a disabled subscription
  stays in the list but is left out of the generated `proxy-providers` and
  skipped by automatic updates, and the flip reconciles the sidecar on the spot.
  Nodes can also be authored by hand: `proxy.mihomo.manualNodes` is a
  whitelisted list (`{ id, name, type, server, port }` plus the fields the
  selected protocol owns) rendered into the generated `proxies:` block and
  added to the group's `proxies` list beside the provider-backed `use`
  entries — a manual node needs no subscription and no fetch. The protocol
  whitelist is `ss`, `vmess`, `vless`, `trojan`, `hysteria2`, `http`,
  `socks5`; a row missing its protocol credentials is dropped on load rather
  than handed to the core, because one malformed proxy fails the whole config.
  The console creates, edits and deletes them through
  `POST/PUT/DELETE /api/admin/proxy/mihomo/nodes`; each mutation saves and
  reconciles the sidecar like a subscription edit, and `GET .../proxies`
  carries `manualId` so the nodes table offers edit/delete only on rows it
  owns. Node names may not shadow a built-in (`DIRECT`/`REJECT`/`PASS`/
  `GLOBAL`) or the configured group, and are unique among manual nodes.
  Passwords and uuids are credentials: redacted in environment archives,
  never logged.
  A row may also carry a pasted Clash proxy mapping. The console parses it,
  stores the canonical mapping as `yaml`, and the renderer emits it verbatim,
  so a raw mapping is redacted whole in archives. A paste of several mappings
  (or a profile's `proxies:` block) adds the whole batch or nothing; identity
  fields are validated exactly as for a typed row. Editing is form-first, and
  ONE field table (`manual-node-spec`) owns all three directions: sanitizing a
  typed draft, rendering it into the mapping, and projecting a stored mapping
  back into the form. `GET /api/admin/proxy/mihomo/nodes` uses that projection
  (`reality-opts`, `ws-opts`, `grpc-opts`, `h2-opts`, `client-fingerprint`,
  `alpn`, `udp`, `tfo`, `ip-version`, ss plugin and hysteria2 obfs/ports
  settings included), so a pasted row opens on a populated form, and names the
  mapping keys the form does not model (`unmodeled`) so the console can say
  "these stay in the Raw YAML tab" instead of hiding them. A form save overlays exactly the
  form-owned keys onto the mapping — a field cleared in the form is removed,
  unmodeled keys survive — and a protocol outside the whitelist edits identity
  only. Invalid input answers `400 {code: 'invalid-node-field', field}` and the
  console puts the message on that control. `GET .../nodes/catalog` serves the
  protocol/field/enum tables so the console never mirrors a backend whitelist.
  The console positions the raw entry explicitly: the add-node dialog's second
  tab is "Paste import" — for pasting several mappings at once, a profile's
  `proxies:` block, or mappings carrying unmodeled keys; its example is a list
  item. Paste import shows no direct-TCP probe (it handles batches while the
  probe route accepts exactly one mapping; saved rows are delay-tested from the
  node table), while a single node uses the form and its probe. Editing stays
  form-first: the "Raw YAML" tab appears only when the row actually carries a
  stored mapping (pasted rows; form-created rows have no `yaml`), so a
  form-created node never opens a blank YAML editor. Saving from raw YAML
  replaces the whole node definition; a form save overwrites only the form
  fields and keeps unmodeled keys — the Raw YAML hint states that difference.
  Every node row also carries one `source` — `{ kind: 'subscription', id }`,
  `{ kind: 'manual', id }`, or `{ kind: 'builtin' }` when mihomo owns the
  entry (DIRECT/REJECT/PASS, and provider names that do not match a declared
  subscription). The console renders it as the nodes table's source column and
  builds its source filter from it, so the manual list is filterable exactly
  like an airport instead of disappearing behind a provider-only filter.
  The add-node dialog can probe an unsaved node before it is written: since the
  core has no route to a row that is not in the generated config yet, the probe
  opens a DIRECT TCP connection to the node's server:port (5 s budget; raw
  sockets never consult `HTTP_PROXY` / `HTTPS_PROXY` or this gateway's own
  ingress proxy) and reports reachability only — it never claims the
  credentials or the tunnel work. A full delay test stays where it belongs, on
  saved rows in the nodes table; that one deliberately routes through the node.
  A failed delay test is not a measurement: mihomo reports it as `0` (history
  entry, single test, or group map), and the client layer maps `0` to "no
  measurement" so the console renders `—` rather than a misleading `0 ms`;
  batch tests also clear rows the response did not measure. A whole-group batch
  answers 504 (`get delay: all proxies timeout`) when no member succeeded, and
  older builds answer 408 for the same failure; the client normalizes both to
  one stable `timeout` code, so the console shows its localized timeout message
  and settles those rows as timed out instead of surfacing a raw controller
  status as an operation failure.
  A delay test is scoped by where the name lives. mihomo resolves
  `/proxies/{name}/delay` only through its own proxy map — the generated
  `proxies:` block, the groups, the built-ins — so a proxy-provider
  (subscription) member, which exists only inside its provider, answers that
  route with 404 `Resource not found` even when the node is healthy. The
  client therefore resolves membership first: a config proxy keeps the
  config-scoped route, a provider member goes to
  `/providers/proxies/{provider}/{name}/healthcheck` (the same URL test under
  the provider scope), and a name neither side knows fails as
  `node-not-found` instead of being reported as an unreachable node.
  Two different checks, never conflated: **connectivity** fetches the
  configured URL THROUGH the currently selected node, via the core's delay
  endpoint — it proves the tunnel and the URL together. **Latency** measures
  the node itself; an unsaved node is only probed with a DIRECT TCP connect to
  its server:port (no proxy), because the core has no route to it yet. The
  console labels them accordingly, and the URL check reports the node it went
  through together with the endpoint the core actually fetched — the default
  when the field is still empty — so a result never describes an address the
  operator cannot see. A failed URL check opens no second, per-URL test
  surface: it points at the nodes tab's batch test, the existing answer to
  "is the endpoint dead for every exit or only for the node in use".
  A row in the console's node table is never a bare number. It is untested,
  in flight, timed out, errored or measured: mihomo answers a dead node with
  delay 0, so a sentinel that reached a cell as "0 ms" would be a lie, and a
  row must not keep showing an older number while its own test is pending. A
  batch marks every member in flight up front and settles them together, so
  the sort order cannot churn while results arrive. Measurements are graded
  (< 250 ms / < 400 ms / slower) and every non-measurement state sorts below
  every measurement in BOTH directions — descending never floats empty rows to
  the top. Console readings are cached per node for 30 minutes, then dropped:
  past that they no longer describe the node. The delay budget is one constant
  (`MIHOMO_DELAY_TIMEOUT_MS`, 5 s) shared by the controller client's defaults
  and both console routes, each of which accepts a per-request override
  clamped to 20 s.
  The test URL is ONE config key, `proxy.mihomo.testUrl` (http/https, no
  embedded credentials, default the gstatic 204 endpoint mihomo itself uses),
  not a list: the generated group has exactly one `url`, so "which endpoint is
  this delay measured against" must stay unambiguous. The console offers
  Google/YouTube/Cloudflare/GitHub/X/Telegram/Discord/Wikipedia/Steam/OpenAI/
  Anthropic/Gemini presets as shortcuts but the field is free
  text, and a test request may carry the field's current value so an unsaved
  edit is exercised immediately (mihomo's delay test accepts any HTTP status,
  so an auth-protected endpoint still proves connectivity).
  Probing several candidate endpoints is still one field: one action runs the
  presets plus the field's current value through the CURRENT node and grades
  each row, the results live only in the page, and choosing a winner remains an
  ordinary field edit — a probe never rewrites what the core health-checks.
  The opposite question ("is this URL dead for every exit?") still belongs to
  the nodes tab's batch test, not to a second testing surface.
  Subscription timestamps are locale-formatted for display, and a provider that
  never fetched loses its timestamp at the client boundary — Go marshals
  `time.Time{}` as `0001-01-01T00:00:00Z`, which is a protocol zero value, not
  an ancient date, so it must never reach a rendered label.
  The gateway serves a PAC document itself (`GET /proxy.pac`, outside `/api`,
  whitelisted in the auth preHandler — it is one generated script with no
  secret in it). It is built from the LIVE config on every fetch and points
  clients at the inbound ingress proxy port, the single machine-wide entry,
  so the direct-bypass list it carries is the ingress one: loopback and the
  literal `egress: direct` rows answer `DIRECT`, everything else answers
  `PROXY 127.0.0.1:<ingressPort>`, which then follows the ingress rule table
  and its egress decision. It never advertises the outbound core's mixed port,
  and serving it does not require the core to be running. `proxy.includes` /
  `proxy.excludes` are NOT mirrored into it: they match provider/model names,
  not hosts. The console's model-egress-rules page shows the saved direct
  exceptions before the proxy rules. In the shared editor, selecting a connected provider
  appends `<provider>/*` to the chosen draft group without rewriting existing
  rules. Both groups are saved together without changing the proxy endpoint or
  mode. Nothing is seeded: an empty includes list proxies nothing under these
  rules. The optional model test sends a real request using the saved rules
  and reports the egress returned by the probe. The console
  (Mihomo → basic settings) puts the URL behind a button that opens a dialog
  with the address and a copy action. The address is composed by the gateway
  from the request's own Host header plus the gateway port (`pacUrlFor`), never
  from the console document's origin: under the Vite dev server
  `window.location.origin` is the 5174 dev origin, which dies with the terminal
  and is never what the OS or a browser should be pointed at. The status
  payload therefore carries `pacUrl` (older gateways omit it and the button
  stays disabled), and a remote-opened console still hands out the address it
  was reached on. The URL is reference copy, not a setting, so it must not
  occupy a permanently read-only input in the middle of the form.
  Outbound mode is mihomo's own switch and is kept separate from `proxy.mode`
  (manual vs. core): `proxy.mihomo.routingMode` is `rule` (default), `global` or
  `direct`. The generated config injects exactly one `MATCH,<group>` rule, so
  `rule` and `global` route identically today — the selector is exposed anyway
  because `direct` is a cheaper kill switch than stopping the core (the
  controller and provider auto-updates keep running) and because the value is
  mihomo-native. Changing it in the console persists the config field AND
  PATCHes the live controller (`PATCH /configs {mode}`), so it takes effect
  without a restart; when the core is not answering the value is saved for the
  next start and the response says `live: false` with a warning instead of
  pretending it applied. Reads compare the saved value with the mode the core
  reports (`liveRoutingMode`) and surface a mismatch rather than letting the
  selector lie about the running process — except while the operator's own
  write is in flight: the selector flips optimistically, so the pre-write
  snapshot would read as a spurious deviation and flash a banner on every
  switch. The comparison resumes once the follow-up status read lands, so a
  real mismatch (core refused, another client won) still shows.
  Sanitization whitelists the field like
  every other one — an unknown string becomes `rule` instead of reaching the
  generated config. A PAC only decides direct-vs-proxy at the client; the
  outbound mode decides what happens to the traffic that reaches the core, which
  is why both exist and why the PAC hint never claims to carry rules.
  Who picks the node is a separate axis: `proxy.mihomo.groupType` is `select`
  (default — the console's node picker), `url-test` (the lowest measured delay
  wins) or `fallback` (the first member that answers), with `groupInterval`
  (seconds, 30..86400, default 60) and, for `url-test`, `groupTolerance` (ms,
  0..5000, default 50). The interval is the failure-DETECTION window, not a
  display refresh: a dead node keeps taking traffic (and its latency reading
  stays stale) until the next cycle, so the gateway ships 60 s rather than
  mihomo's 300 s default — a full five-minute outage window for a node that
  died right after a test. The 30 s floor keeps one real request per member per
  cycle from turning into a self-inflicted test flood on large subscriptions.
  The generated group takes the same type, points at the
  shared delay-test URL and carries the provider list. An automatic group
  deliberately has NO `DIRECT` member: a direct route measures ~0 ms, so
  `url-test` would select it on every cycle and silently bypass the tunnel, and
  `fallback` would hand all traffic to it the moment one node failed. The
  manual selector keeps `DIRECT` because there a human chooses it on purpose.
  Applying a change goes through the config save (the group lives in the
  generated file, so it needs a core restart — unlike the outbound mode, which
  the controller can PATCH live). The nodes tab reads the LIVE group's kind from
  the proxies response (`groupType`) and disables the picker under an automatic
  group with an explanatory note, so the console never offers a click the core
  would ignore. A batch delay test is not a second selection path: it records
  each member's last delay for the shared test URL, and the core's next
  ordering pass (bounded by its own short result cache, seconds not the
  interval) re-ranks with those numbers under the same tolerance. Running it
  after a failure is therefore the operator's way to shorten the detection
  window without changing who owns the choice. Sanitization whitelists and
  clamps all three fields; unknown values fall back to `select` / the shipped
  defaults, and an automatic group keeps no remembered pick (see §2).
  Saving is a card footer, never a page-header action: the button lives inside
  the card it writes, on the leading edge next to the fields it affects, followed
  by an unsaved-changes badge and an InfoTip that names the scope (a footer
  paragraph is documentation nobody reads, and it competes with the action) — a save rewrites
  the whole `proxy` section (this card plus the other settings scope), so it must
  not read as "save this field", and the action must not sit in a corner shared
  by scopes that do not write it.
  The node actually in use is a header micro-label pill on EVERY console scope
  (the running group's `now`, plus type and last delay), not a settings row:
  clicking it mirrors state into Mihomo → nodes and anchors to that row, which
  carries the accent rail and an "active" badge in the table. The answer to
  "which node am I on" therefore needs neither a tab switch nor a scroll through
  a hundred-row list, and a filter that hides the row cannot hide the answer.
  The nodes tab filters by the subscription that contributed a node and by the
  protocol type, both keyed by the real value (provider id, protocol name) and
  both narrowing each other: picking one airport must not keep offering a
  protocol only another airport provides. Protocol names are NOT translated —
  `Vless` / `Hysteria2` are wire names an operator matches against their
  subscription, not UI copy. A filter whose last member disappeared stops
  filtering instead of leaving an empty-looking group.
  The console also shows the RUNNING core's rule table (Mihomo → rules via
  `GET /api/admin/proxy/mihomo/rules`, backed by the controller's `GET /rules`):
  type, match payload and outbound target, read from the core rather than from
  the config the gateway wrote, so a rule that was rejected or dropped is
  visible instead of assumed. This is also what makes the provider boundary
  auditable: `proxy-providers` contribute PROXIES only, and a subscription's
  own `rules:` / `proxy-groups:` are never imported — the table on screen is the
  generated one. A dead core answers 409 `not-running`; the console renders that
  as an empty table plus a localized "not running" note, never as an error
  dialog.
  Operators who need their own routing write it themselves: `proxy.mihomo.rules`
  is an ORDERED list (`{ type, payload, target }`) rendered ahead of the final
  `MATCH,<group>`, first match winning. Targets stay symbolic — `PROXY` resolves
  to the configured main group name at render time, so renaming the main group
  cannot silently point a rule at a dead name; `DIRECT`, `REJECT` and configured
  custom group names are also valid targets (see the 2026-12-25 amendment). The
  type whitelist is narrow on
  purpose: `DOMAIN`, `DOMAIN-SUFFIX`, `DOMAIN-KEYWORD`, `IP-CIDR`, `IP-CIDR6`,
  `GEOIP`, `GEOSITE`, `DST-PORT`, `SRC-PORT`, `PROCESS-NAME`, `PROCESS-PATH`.
  `GEOIP` / `GEOSITE` require the explicitly downloaded geo databases (see the
  amendment below) and are refused at save and at start without them;
  `RULE-SET` (a remote fetch at load) and logical rules are rejected, because a
  rule that cannot be evaluated either fails the config or falls through
  silently, and a silent fall-through changes egress. Payloads carrying a list
  separator are dropped for the same reason. The editor (`PUT
  /api/admin/proxy/mihomo/rules`) writes the whole list and reconciles the core,
  and it lives beside — not instead of — the read-only table: the editable draft
  and what the core actually loaded stay separate facts.
  A subscription's rules can be pulled in ONCE, through `POST
  /api/admin/proxy/mihomo/rules/import` (`source: 'subscription' | 'text'`).
  The import is a DRAFT operation: it parses the profile, flattens every target
  that names one of the subscription's own `proxy-groups` to `PROXY`, skips what
  the core cannot evaluate (`RULE-SET`, logical rules) with a count, dedupes,
  and returns rows the console merges into the
  editable list — nothing is written and nothing reaches the core until the
  operator saves. A live binding was rejected: an airport that edits its profile
  would silently change egress while the console screen showed an unrelated
  state, and rule targets are exactly the place where that surprise is worst.
  A target the gateway does not recognize is mapped to `PROXY` by default
  (the console offers a tick to drop them instead), so an airport's own group
  name does not become a dead target.
  The document itself comes from the core's own provider cache
  (`<workDir>/providers/<id>.yaml`) whenever that file exists: it is the copy the
  running config actually uses, it works offline, and it survives a subscription
  host whose TLS chain this runtime rejects — the exact failure that made the
  network path unusable ("unknown certificate verification error" from `fetch`
  while the core had already accepted the same URL). The network is only a
  fallback, and the console names the source it used instead of implying one.
  Every row carries a `source` provenance label (`manual`, a subscription name,
  `paste`, and the built-in labels `default` / `preset`). It is metadata only — never rendered into the YAML, never evaluated —
  and it exists for one operational job: grouping rules that arrived from the same
  place so they can be filtered and removed together when a subscription is
  dropped. Import is two-phase: the parsed list appears as a tickable, filterable
  preview and only the ticked rows move into the draft, because parsing is cheap
  and changing egress is not. The section then shows ONE of two views — the live
  rules (what the core loaded) or the rule editor (the draft) — never both at once:
  on a stacked layout the operator cannot tell which rows are in force. Long lists scroll
  inside their own bounded box while the save bar stays pinned to the card bottom,
  and the dialog body is never itself scrollable, because nested scroll areas hide
  rows and hand the wheel to the wrong container.

> **Amendment — the LAN baseline is seeded, the CN bypass is an opt-in preset,
> and geo data is an explicit install.** The rule table does something useful
> without the operator writing it, and no rule ever depends on a file that is
> not on disk:
>
> - `proxy.mihomo.rules` absent ⇒ the generated config carries the LAN
>   baseline (`MIHOMO_LAN_DIRECT_RULES`, `source: 'default'`): loopback,
>   RFC1918, CGNAT, link-local and the IPv6 ULA / link-local ranges → `DIRECT`.
>   Once the key exists — including an explicitly empty list — the saved list is
>   authoritative and the baseline never reseeds, so a default row the operator
>   deleted stays deleted. The console's "Default rules" dialog re-adds the rows
>   the operator ticks (deduped, draft-only); that explicit action is the only
>   way they come back.
> - The CN bypass (`GEOIP,CN` + `GEOSITE,cn` → `DIRECT`,
>   `MIHOMO_CN_DIRECT_RULES`, `source: 'preset'`) is a ONE-CLICK PRESET, never a
>   default. Core rules apply to every client of the mixed port — including
>   ADR-0018 ingress-proxy rows whose `egress` is `proxy` — so a blanket
>   domestic-bypass default would silently send a CN vendor host the operator
>   deliberately routed through the exit out direct. The preset dialog states
>   that consequence instead of hiding it.
> - `GEOIP` / `GEOSITE` are in the type whitelist, but the geo databases
>   (`geoip.metadb`, `GeoSite.dat`, tens of MB) are an EXPLICIT download into
>   the core's work directory (`POST /api/admin/proxy/mihomo/geo`, NDJSON
>   progress, same MetaCubeX release host as the binary, 64 MB cap; existing
>   non-empty files are kept, so a retry after a partial failure fetches only
>   the missing one). mihomo downloads the files itself while parsing a config
>   that needs them — and a failed download (offline machine, blocked GitHub
>   host) makes the core exit fatally, taking the gateway's own outbound path
>   with it. Both boundaries therefore refuse a geo-rule list while the files
>   are missing: the rules save answers 400 `geo-missing` BEFORE persisting
>   (persist-then-fail would leave config and process disagreeing at every
>   later boot), and the sidecar start returns the `geo-missing` code before
>   spawning. The generated config leaves `geo-auto-update` off; installed
>   files are used offline and never re-fetched. The preset dialog checks
>   `GET /api/admin/proxy/mihomo/geo` and downloads before the rows land in the
>   draft, so the operator sees the cost as a progress bar, not a failed save.
> - The importer treats `GEOIP` / `GEOSITE` like any whitelisted type (payload
>   casing is normalized at render: uppercase for GEOIP, lowercase for
>   GEOSITE); `RULE-SET` (remote fetch at load) and logical rules stay out of
>   both the whitelist and the importer, counted as skipped.
> - The two presets are SERVED by the backend
>   (`GET /api/admin/proxy/mihomo/rules/presets`) from the same declaration the
>   fresh-config seed reads. A console-side copy would be a drift twin of the
>   seeded rows.

> **Amendment — the connectivity check runs on TWO routes, not one.** The delay
> endpoint answers "can the current node carry this URL"; it cannot answer "is
> this URL reachable from this machine at all", so a failure leaves the
> operator unable to tell a node/subscription fault from a local-network one.
> `POST /api/admin/proxy/mihomo/test-url` therefore takes `mode: 'tunnel' |
> 'machine'` (default `tunnel`, the historical behavior; any other value is a
> 400, never a silent fallback). The machine route answers "what would this
> machine's own egress do with this URL": it follows the OS system proxy when
> one is enabled (`readOsProxyEndpoint` — WinINET `ProxyEnable`+`ProxyServer`,
> the active macOS service, or GNOME manual mode), honouring that proxy's
> bypass list (`osProxyBypasses`: loopback always direct, `<local>`, WinINET
> wildcards, CIDR, suffix domains, exact hosts), and goes raw direct when no
> system proxy is set. It needs no running core. The transport is a raw
> `net`/`tls` HTTP/1.1 client (origin-form direct; absolute-form or CONNECT +
> TLS through the proxy, `Proxy-Authorization` from userinfo), chosen because
> on this runtime BOTH `fetch` and `node:http`/`node:https` consult
> `HTTP_PROXY` / `HTTPS_PROXY` from the environment while raw sockets consult
> nothing (verified: a dead env proxy fails `fetch`, `fetch(url, { proxy: '' })`
> and the node HTTP clients alike), so an HTTP client stack would answer
> "whatever the shell env says" instead of "what the OS is configured to do".
> Env proxies are deliberately ignored — they are a launch artefact. A PAC
> (`AutoConfigURL`) is not followable from here and falls back to direct. The
> response carries `via: 'direct' | 'system-proxy'` and, when proxied, the
> `host:port` used. The console puts a two-state switch (via Proxy core node /
> machine network) at the top of the connectivity tab, keys answers by (URL,
> route), and so switching never erases the other route's result. There is
> deliberately no third "through the proxy core's DIRECT" mode, and no operator gate:
> the machine route answers a question that is meaningful in every state. When
> Global Proxy holds the OS system proxy, the machine route necessarily shares
> the node path — the tab says so in an amber note, so the pair reads as a
> full-machine-path cross-check rather than a node-independent baseline.

> **Amendment — the UI calls it Clash, everywhere.** An earlier revision
> labelled the surface "Mihomo (Clash)" so both names were visible. That was
> wrong: "mihomo" is a release artefact of the kernel, not a word an operator
> recognises, and a two-name label made the console look like it had two
> products. All operator-facing copy — the nav item, page headings, mode
> option, status card, every error toast and the generated `config.json`
> comments — now says Clash. Nothing else moved: the config key stays
> `proxy.mihomo`, the `mode: mihomo` literal stays, the admin routes stay
> `/api/admin/proxy/mihomo/*`, and the binary keeps its upstream name so
> download, lookup and PATH resolution are unchanged.

> **Amendment — the page is the "Clash Panel", the core is still "Clash Core".**
> The nav item, breadcrumb and page subnav label moved from "Clash Core" to the
> "Clash Panel" (zh-CN 「Clash面板」). "Core" named one component, but the page
> owns five sections — core lifecycle, subscriptions, nodes, rules and
> connectivity — and in a code context it read as the gateway's own kernel.
> "Console" was rejected because it is already this product's word for the whole
> admin UI (and Clash's own dashboards use it for live traffic views, not
> forms); "Management" duplicated the "Proxy Management" group above it. The
> split stays deliberate: the status card, every error toast and the generated
> `config.json` comments still call the running process the Clash core. The
> i18n keys, the `/proxy/clash` route, the `proxy.mihomo` config key and the
> binary name did not move.

> **Amendment — Global Proxy lives on ONE page and has ONE OCR target.** The
> proxy core panel no longer hosts "Use as the system proxy": assigning the OS
> pointer belongs to the dedicated Global Proxy page (`/proxy/global`, first in
> the Proxy group), and that pointer always targets the inbound ingress proxy
> (ADR-0018 amendment — one snapshot slot, retired snapshot cleanup; the exit
> action is governed by the 2026-12 clear amendment below). Global Proxy uses
> the OS system proxy as its capture mode. The outbound core's mixed port is
> never offered as a system-proxy or PAC target, so other machine applications
> that honour the OS proxy still enter through the ingress rule table and ride
> the outbound egress per its rules. The action is immediate and deliberately
> outside any tab's config save, and enabling is gated on the ingress proxy
> being enabled and running. Every other surface keeps only status: the
> inbound card (and its setup wizard), the proxy core panel and the outbound page
> show state, the bypass / env copy and a clear action, each linking to the
> Global Proxy page (`/proxy/global`).

> **Amendment (2026-12) — Global Proxy's exit CLEARS the OS proxy; it never
> replays the snapshot.** The restore action wrote the pre-OCR snapshot back
> verbatim, and that replay had two failure modes the snapshot cannot see: the
> restored proxy may no longer be running (the OS keeps pointing at a dead
> port after the operator asked OCR to let go), and in the `stale` state it
> overwrites whatever the OS currently holds — including a proxy another
> application re-asserted after OCR's ownership lapsed. The exit action
> (`disable`, the console's clear button, and the TUN hand-off to capture — its
> timing moved to after capture is confirmed on, ADR-0018 Revision 11)
> therefore clears the OS proxy outright — proxy off, fields wiped, a PAC
> picked up during ownership removed with them — and deletes the snapshot only
> after the clear succeeded, so a failed attempt stays retryable. The machine
> always leaves Global Proxy direct. The snapshot keeps its other roles
> unchanged: the single PRE-OCR record (never re-read while we own the
> pointer, informational in the status payload), the crash-detection `stale`
> marker, and the retired-Clash boot restore, which still RESTORES because a
> machine stranded on the sealed mixed port returns to its actual pre-Clash
> state. The no-snapshot no-op stands: without a snapshot Global Proxy owns
> nothing and never blind-offs a proxy it did not set (superseded 2026-12-27:
> the exit now clears a proxy another application set as well — see the
> amendment "the exit asks nobody whose proxy it is" below). The practical loss is
> small by construction — proxy applications in this ecosystem re-assert their
> own system proxy on launch — and the pre-OCR record stays on disk for manual
> recovery. Console vocabulary follows the behavior: the action is named
> clear everywhere (`sysClearBtn` / `sysClearBar*` / `gpModeTunErrClear`), and
> the TUN precondition error code is `system-proxy-clear-failed` (no longer a
> precondition since 2026-12-27 — the clear runs after capture is up, ADR-0018
> Revision 11).

> **Amendment (2026-12) — WinINET backend and failure containment.** On
> Windows, WinINET reads/writes use PowerShell's .NET
> `[Microsoft.Win32.Registry]` (not `reg.exe`, which a security policy can block
> with `EPERM`), passing values through `OCR_WIN_REG_*` env vars as compact
> JSON and opening the key read-only for reads. Every WinINET operation is
> serialized against status polling so an enable/exit read-back cannot observe
> another operation's state. The test-only key redirect
> (`setWinProxyKeyPathForTests`) canonicalizes the path and refuses the real
> Internet Settings key or any ancestor/descendant of it. First-enable reads
> the pre-OCR snapshot before any write and installs a rollback that restores
> that snapshot (not a destructive clear) if the write or ownership read-back
> fails, or if the snapshot itself cannot be persisted; a read failure is
> included in the rollback path, so a transient PowerShell/D-Bus error cannot
> strand the machine with OS state pointing at OCR and no snapshot. A repoint
> restores the same pre-enable snapshot rather than clearing. Every OS helper
> command carries `OS_PROXY_CMD_TIMEOUT_MS`, so a hung `powershell`,
> `networksetup`, `gsettings` or `netsh` cannot pin the serialized queue.
> `POST /api/admin/proxy/global/enable` maps an
> unsupported platform to 409 `unsupported-platform` via a typed
> `GlobalProxyUnsupportedError` and all other enable failures to 500
> `system-proxy-enable-failed`; `/exit` maps teardown failures to 500
> `exit-failed`. Both carry a single-line, sanitized `detail` (no raw
> multiline PowerShell stderr, console codepage mojibake, or registry value
> contents such as a PAC URL or proxy credentials, including WinINET's bare
> `user:pass@host` form without a scheme). An OS settings read error
> reports `state: 'unreadable'` with `readError`, never `'off'`, so an
> ACL-restricted key or dropped session bus cannot hide a captured machine.
> GNOME `ignore-hosts` parsing marks truncated or suffixed GVariant arrays
> unparsed so a restore never overwrites the operator's bypass list.

> **Amendment (2026-12) — ONE teardown path: `/api/admin/proxy/global/exit`.**
> The separate `disable` and `reset` endpoints are folded into a single
> `POST /api/admin/proxy/global/exit` taking `{ deep?: boolean }`. Plain exit
> keeps the snapshot-gated semantics above (stop TUN capture, clear the OS
> proxy OCR owns, no-op without a snapshot; the snapshot gate was dropped on
> 2026-12-27 — see the next amendment). `deep: true` is the explicit
> operator reset for Windows proxy settings: it removes user/machine
> `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `FTP_PROXY` / `NO_PROXY`
> environment variables, the WinINET system proxy, and the WinHTTP proxy —
> including values OCR never wrote — and is refused with
> `unsupported-platform` on any other platform. Deep cleanup runs BEFORE the
> snapshot exit so its WinINET probe still observes and reports the proxy it is
> about to clear; the response carries `cleanup: { cleared, skipped, failed }`
> only when `deep` was requested. The console exposes ONE header teardown
> action: while OCR owns capture it is the danger "Clear proxy" button whose
> confirm dialog offers the deep-cleanup checkbox (Windows only, default off);
> with no capture on Windows it becomes the standard "Reset proxy settings"
> action behind a plain confirm; with no capture elsewhere no button is
> shown. Console vocabulary follows industry convention (`gpExit*` /
> `gpCleanup*` keys: active exit is "Clear proxy", idle reset is "Reset proxy
> settings"). "Reset" here means resetting the OS/env proxy configuration to
> direct — never replaying the pre-OCR snapshot.

> **Amendment (2026-12-27) — deep cleanup is cross-platform and may ask for
> elevation once.** The clear amendment above scoped `deep: true` to Windows
> and refused every other platform with `unsupported-platform`. Deep cleanup
> now runs on win32, darwin and linux (the 400 is kept only for a platform
> outside those three), and it applies to each platform's own layer: the
> `HTTP(S)_PROXY`-style variables in their environment (Windows User +
> Machine, macOS launchd user env, Linux systemd user environment) plus
> Windows WinINET/WinHTTP, macOS `networksetup` per service and Linux GNOME
> `gsettings`. The privilege each platform needs is requested at most ONCE
> per run and only when a setting actually requires it — see ADR-0065's
> 2026-12-27 deep-cleanup amendment for the consent, script-constant and
> read-back rules. The response's `cleanup` gains
> `elevation: 'none' | 'granted' | 'declined' | 'unavailable'` plus
> `manual` (the copyable commands that finish what is left over — empty on a
> clean machine), and the
> console's deep-cleanup checkbox (still default off) and its idle "Reset
> proxy settings" button are now offered on every supported host, not only
> Windows.

> **Amendment (2026-12-27) — the exit asks nobody whose proxy it is.** The
> clear amendment above kept one gate — "without a snapshot Global Proxy owns
> nothing", so the exit was a no-op — and the gate failed the operator in the
> one case it was written for: another application (Clash Verge, a corporate
> agent) sets the OS proxy, the console reads `external`, and "Clear proxy"
> offered nothing to press. A TUN enable, likewise, cleared only a pointer OCR
> had written and left that proxy set beside TUN capture (ADR-0018 Revision
> 11). The OS proxy pointer is ONE machine-wide resource, and a switch or an
> exit here must take effect over whoever wrote it last:
>
> - `disable` — the plain `/exit` and the console's clear action — clears the
>   proxy that is present, owned or not. It is a no-op only when nothing is set
>   AND no snapshot exists, because then there is nothing to write. An OS read
>   that fails with no snapshot is not written over either (clearing a key this
>   process cannot read would be a guess); the status reports `unreadable`.
>   With a snapshot present the clear still runs and the snapshot is still kept
>   when it fails, exactly as before.
> - The console reaches "Clear proxy" in the `external` state as well. Its
>   confirm says the proxy was set by another application and that OCR clears
>   it from the OS settings without changing that application (it may set it
>   again), and the success toast says the system proxy was cleared
>   (`gpClearExternal*`) rather than that a capture mode was exited.
> - Tests never offer the exit the operator's real settings: Windows redirects
>   the WinINET key to a throwaway, macOS and GNOME answer through injected
>   executors (`setMacExecForTests`, `setGnomeExecForTests`), and the TUN
>   controller's hand-off is answered by `setTunSystemProxyTakeoverForTests`.
> - Regression surface: `backend/tests/proxy/global-proxy-hardening.test.ts` (a
>   foreign proxy cleared on each platform, nothing written when nothing is
>   set, the snapshot kept on a failed clear),
>   `backend/tests/proxy/global-proxy-route.test.ts` (the plain exit isolated
>   from the real key).

> **Amendment — the mixed port is sealed.** The generated mihomo config carries
> an `authentication` entry derived from the persisted `controllerSecret`
> (`ocr:` plus a SHA-256 digest of the secret with a fixed domain separator), so
> the loopback mixed port refuses uncredentialed HTTP and CONNECT clients.
> Gateway dials compose the credentialed URL from the same helper — outbound
> egress, controller-independent node probes, and geo sync over the node route —
> while the redacted origin shown to the operator stays userinfo-free. The
> secret is still generated once and persisted in `proxy.mihomo.controllerSecret`;
> no new stored credential is introduced. After lazy secret creation the
> sidecar refreshes the runtime config snapshot so dials carry the credential
> before any request is routed. This closes the direct mixed-port entry the
> retired system-proxy target and PAC used to advertise: every external client
> enters through the ingress proxy, where the rule table decides interception
> and egress.

> **Amendment — geo data syncs on the operator's word, over an egress the operator
> chooses.** The install is explicit, so updates are too: nothing refetches the
> databases on its own (`geo-auto-update` stays off), and an installed pair older
> than `MIHOMO_GEO_STALE_DAYS` (30 days) reports `stale` from
> `GET /api/admin/proxy/mihomo/geo` and carries a "sync suggested" badge in the
> console — an advisory only, never a start-block; a core with old data still
> starts. Basic settings now carries a Geo card (file, size, updated time, stale
> badge, one sync button, a machine/node route switch), so the download is no longer
> reachable only as a side effect of the CN preset.
>
> `POST /api/admin/proxy/mihomo/geo` takes `route: 'machine' | 'node'` (default
> `machine`; any other value is a 400, never a silent fallback) and
> `refresh: boolean`. The machine route is the default because it is the route that
> can always answer: it dials the OS system proxy when one is enabled (the same
> `readOsProxyEndpoint` + `osProxyBypasses` pair as the connectivity machine route,
> judged per URL so a redirect to `objects.githubusercontent.com` is decided on
> its own host) and goes direct otherwise — it works with the core stopped. The
> node route dials the mixed port and therefore requires a LIVE core
> (`getMihomoStatus`, not merely a configured controller) whenever a fetch will
> actually happen; with it down the route answers `not-running` before any
> download request is attempted.
> One tradeoff is stated rather than hidden: a direct machine fetch on this
> runtime still honours `HTTP_PROXY` / `HTTPS_PROXY` from the environment, exactly
> like every other `fetch` in the process. The OS proxy is the definition of the
> route; the env is launch residue.
>
> Sync means REPLACE: `refresh: true` re-downloads both files even when copies
> exist, each written to a temporary file and renamed over the old one, and a
> failed refresh keeps the working copies — the operator's sync never trades a
> working database for a broken one. Without `refresh`, existing non-empty files
> are skipped; that is the mode the CN preset uses (install what is missing, never
> re-fetch what is already there).

> **Amendment — an interrupted asset transfer resumes, and the bytes are
> verified.** Both downloads are tens of MB from GitHub over links where a
> mid-transfer 503 or connection reset is routine, and both threw the whole
> transfer away on failure: the next click refetched from zero, and the console
> tab that started it kept downloading in the background because nothing
> observed the client leaving. The rules were also written per site — the
> binary had `.download` staging and no checksum at all, the geo databases had
> a cap and a rename.
>
> `proxy/asset-download.ts` (`assetPartPaths`, `downloadAssetToFile`,
> `cleanupAssetPart`, `withAssetLock`, `parseAssetDigest`, `AssetSidecar`) owns one
> asset transfer and states the rules once.
> Staging is `<target>.part` with a sidecar `<target>.part.json` recording
> `{ url, etag, lastModified, sha256?, size, savedAt }` — the part travels with
> the validators that make resuming safe, never one without the other. A resume
> sends `Range: bytes=<size>-` ONLY when the sidecar is inside
> the part TTL (24 h) and names the same URL with at least one entity
> validator that the response echoes back; `If-Range` is deliberately unused,
> the comparison is explicit in code. A 206 whose `Content-Range` total
> disagrees with the recorded size destroys the part and restarts from zero; a
> 416 with a consistent total is the host's "already complete" answer and
> re-verifies from disk. Byte progress is measured against `size + written`, so
> a resumed bar starts where the operator left it.
>
> Verification is publisher-anchored, never a self-consistency check of the
> same response body. The mihomo release API already answers the asset list to
> resolve the tag, and each asset carries a `digest`, so checking the binary
> costs no extra request; the meta-rules-dat release publishes
> `geoip.metadb.sha256sum` beside each database and the geo route fetches that
> sibling best-effort. A digest the host will not give degrades to the entity
> validators and never blocks the download; a digest that mismatches destroys
> the part and answers `checksum-failed` — retrying cannot help, so the console
> says which file failed instead of showing a bare "install failed".
>
> Failure KEEPS the part, because the next click continues. The exceptions —
> size cap, write failure, checksum mismatch, stale or mismatched sidecar, an
> explicit re-sync, and a cancel that flushed nothing — each delete it, so a bad
> part can never loop the caller. An asset that downloads and verifies but will
> not unpack is destroyed by the caller for the same reason. `installMihomoBinary`
> therefore writes the verified compressed bytes and unpacks UNDER
> `withAssetLock(<part>)`, which serialises both halves: two console tabs used to
> interleave writes to one destination and rename a torn file into place.
>
> Cancellation is threaded, and it is EXPLICIT. `signal` travels
> `api.installMihomo` / `api.downloadMihomoGeo` → the NDJSON routes →
> `installMihomoBinary` / `downloadMihomoGeoAssets` → `downloadAssetToFile`.
> What does NOT work is detecting the operator leaving: measured on Bun 1.3.14
> with Fastify 5, a client that abandons a hijacked NDJSON reply fires no
> `close` on the request, the response or the socket until the response ends,
> and a `write()` callback queued behind an accepted-but-unread body never
> runs. A tab that is only hidden (no `visibilitychange`, so no page-side abort
> either) therefore leaves a live download running to nobody, and the next
> click cannot take its place. The routes keep the in-flight controllers in a
> per-transfer registry (`liveTransfers`, keyed `core`, `geo:machine`, `geo:node`,
> registered when the transfer starts and released when the handler ends) and
> expose `POST /api/admin/proxy/mihomo/transfers/cancel { transferId }`, which aborts
> that transfer and answers `cancelled: false` for a transfer that is not
> running — a stale or wrong key is a no-op, never an error. ProxyClashPage calls
> it when the operator presses Cancel and on unmount, the unmount call with
> `keepalive: true`, because a frozen background tab can stall the stream
> reader the page is awaiting and its own promise is then not a leave signal
> either. Starting a second transfer on the same transfer waits for that cancel to be
> acknowledged before the new one is handed a signal — bounded, so an ack that
> hangs costs a short overlap on one asset lock instead of a frozen button — and
> an unmount fires it fire-and-forget, because the component is already gone.
> `raw.on('close')` stays as a safety net for runtimes that DO report
> a disconnect: it must skip a normal end (`writableEnded`, which also fires on
> a clean `raw.end()`) and abort WITH a reason.
>
> A cancel is an OUTCOME, never a failure, and it belongs to ONE transfer. Every
> `abort()` carries a reason: the route aborts with `client disconnected`, the
> page names its own (`<transferId> download cancelled by the operator`, `page closed
> during the <transferId> download`), and each transfer runs in its own module-scope
> registry entry (`lib/transferStore`), so starting a geo sync can no longer
> abort a running core install. A reasonless `abort()` is what reached the
> console as the engine string "signal is aborted without reason" behind a
> generic "operation failed" toast. Both abort paths answer
> `download-aborted`, which the console renders as an interrupted transfer the
> next click continues; the route's catch maps `signal.aborted` to the same
> code instead of `install-failed` / `geo-download-failed`, and a stream
> promise rejected with an abort renders nothing at all.
>
> Held bytes must SURVIVE the stop, or resume is a lie. The write queue is
> flushed (`end()`) when a transfer is cut short, never discarded: destroying a
> stream with buffered bytes was measured to leave a 0-byte `.part` behind, and
> a cancelled click would then refetch the whole asset. A part that flushed
> nothing keeps no sidecar — an orphan validator would make a restart from zero
> look like a resume.
> Codes ride the existing result shape: `download-incomplete`,
> `download-aborted`, `checksum-failed` (the same code for both routes — the bytes
> failed the same test), and the install result adds `resumedFrom` / `verified`.
>
> **The keep is conditional on a RETRY, so a part must not outlive the reason it
> exists.** `PART_TTL_MS` only decides whether a stored prefix may be spliced into
> a new attempt (past it the next click deletes the part and restarts from zero);
> nothing reclaimed a part whose asset is never fetched again, and such a part has
> no registry row to delete — the model list can drop a row only for a file it
> registered, and the engine uninstall only sweeps a version directory. So an
> abandoned transfer used to sit in `models/<owner>/<repo>/` or
> `engines/downloads/` forever, invisible until the volume filled.
> `backend/src/local/part-sweep.ts` closes that: `sweepAbandonedParts` walks the
> two staging roots at boot and once an hour and reclaims a `.part` — with its
> sidecar, through `cleanupAssetPart` — whose mtime is older than
> `ABANDONED_PART_AGE_MS` (7 days). Age, not a lock: `withAssetLock` keys differ
> per caller (the model store locks the final path, the engine installer a
> directory), so a lock probe would be wrong for one of them, while a part older
> than the window cannot be mid-transfer because the write stream touches mtime
> on every chunk. The window is deliberately LONGER than the resume TTL:
> reclaiming a prefix a retry would still have used is a silent re-download of
> tens of gigabytes, so the sweep only removes parts the resume path already
> refuses. Staged bytes are reported as `partialBytes` on the models and engines
> reads, and the models card renders them beside "Disk used", so staged bytes
> never read as installed ones.
>
> `.download` is retired as the TRANSFER staging name: nothing is fetched into it
> any more, and the geo route installs by renaming its verified `.part` directly, so
> the databases are no longer read back through memory. It survives with a
> different meaning in one place — the install path writes the UNPACKED executable
> there before the final rename, because those bytes are a different artifact from
> the archive the `.part` held. The geo amendment's older wording, "each written to
> a temporary file and renamed over the old one", is replaced by that sentence:
> `refresh: true` still never trades a working database for a broken one.

> **Amendment — console-closed model downloads are server-owned jobs.** Closing
> or reloading a console tab must not abort a multi-GB model download. The local
> model download routes (`backend/src/routes/local-models.ts`) keep their
> `liveTransfers` registry for explicit cancel, but `startEngineTransfer` now
> treats `raw.on('close')` as stream detach only: the server-side job keeps
> fetching, verifying and registering the model after the browser goes away. A
> second request for the same transfer id supersedes the old run (`abort` with
> `superseded by a new transfer`) so two attempts cannot write one `.part`; the
> next attempt resumes it (`Range`) by ADR-0022 rules. `frontend/src/lib/transferStore.ts`
> therefore no longer posts `cancelLocalTransfer` on `pagehide`; only the
> operator's Cancel button stops a transfer. `backend/src/local/model-store.ts`
> adds a retry watchdog: transient `download-failed` / `download-incomplete`
> results retry up to 8 times with 2s→20s exponential backoff, each attempt
> resuming the kept `.part`/sidecar; checksum/cap/write failures and explicit
> aborts never retry. Proxy/mihomo transfers keep their existing page-unmount
> cancel contract.

> **Amendment — refreshed consoles reattach to gateway-side downloads.** Since
> the browser stream is detachable, a page reload used to leave the job running
> with no progress strip on screen. `startEngineTransfer` now keeps the latest
> `stage`/`download-start`/`progress` values per transfer and caches finished
> outcomes for 10s; `GET /api/admin/local-models/engines/transfers` exposes
> `{ transfers, finished }`. `frontend/src/lib/transferStore.ts` polls that
> snapshot while any transfer subscriber is mounted and rebuilds entries for jobs
> the page owns no stream for (local streams win). Reattached entries show a
> Cancel button only (pause/resume needs the original request closure), and
> Cancel posts the gateway cancel endpoint directly. Showing the bar again never
> starts a second download.

> **Amendment — switching a mirror keeps a digest-pinned part.** Changing the
> Hugging Face endpoint changes the download URL, which used to fail the
> sidecar's URL check and delete the staged `.part`, restarting tens of GB from
> zero. `readableSidecar` now also accepts a different URL when BOTH the sidecar
> and the caller pin the same `sha256` (the bytes are content-addressed, so any
> mirror serving that digest has the identical tail); without a pinned digest a
> different URL still restarts from zero. When the source differs from the one
> that recorded the sidecar, `downloadAssetToFile` omits `If-Range` (the foreign
> validator would only provoke a 200 and a discarded prefix) and relies on the
> post-download sha256 audit to catch any splice. Same-URL retries are unchanged.

> **Follow-up — the recipe lookup scans every catalog engine.** The downloads
> strip is global, while the market's `catalog` state holds only the engine tab
> currently painted (on non-catalog tabs it defaults to the first catalog
> engine, e.g. strata). A reattached Qwen download whose recipe was not stored
> therefore matched nothing and kept showing Cancel only. The console now scans
> every catalog engine's table (bounded cache, short failure backoff) to adopt
> the model's recipe, so Pause/Resume appears regardless of which tab or engine
> is open.

> **Amendment — the proxy core panel folds into the Outbound Proxy page, below the mode selector.**
> `/proxy/clash` is retired as a standalone page: the former panel is now
> `frontend/src/pages/proxy/MihomoPanel.tsx` (`MihomoPanel`), an independent
> component with its own `proxy.mihomo` draft, dirty key and merge-on-write save
> (it still owns only the `mihomo` slice of the shared `proxy:` section, so it
> remains maintainable and testable on its own). `EgressPage` is ONE page-level
> card filling the page: a single toolbar line holds the master enable switch
> and the separate mode selector (`Manual proxy URL` / `Built-in Proxy Core`); both
> commit immediately via merge-on-write (the manual mode's Save button sits
> inside the URL form below, since only the typed URL is a draft); the mode
> picks the panel below — the URL form for
> `manual`, or `MihomoPanel` for `mihomo` embedded inside the same card and
> stretched to fill the remaining height, keeping its own internal layout.
> Visibility follows the selected mode, and the core lifecycle stays
> independent of the outbound mode, as above. The effective mode is passed
> down as a `mode` prop so status
> polling and the auto-start default follow the selector on screen rather than
> a stale config snapshot. There is no second tab level: one mode selector at
> the top, one panel below. `/proxy/clash`, `/proxy-clash`, `/proxy-mihomo`
> and `/proxy/mihomo` now redirect to `/proxy/egress/mihomo/dashboard`, and the
> retired `/proxy/egress/clash/<section>` spelling is canonicalised to
> `/proxy/egress/mihomo/<section>`; the Proxy nav group lists a single Outbound
> Proxy entry. This supersedes the earlier wording that placed the panel on its
> own page or a second tab.


> **Amendment — the controller dials loopback DIRECT; the not-ready verdict names a blocked probe (2026-12-18).**
> A production start loop made the blind spot in §2 explicit: with the machine
> env carrying `HTTP_PROXY=http://127.0.0.1:4555` — this gateway's own ingress
> port — every runtime `fetch` to the controller rode that ingress (Bun
> honours the env for loopback targets and does NOT exempt them; verified on
> Bun 1.3.14, where a dead machine proxy fails a fetch to `127.0.0.1` too).
> While the core was down, a TUN-captured machine flooded the ingress with
> doomed tunnels; the readiness probe then queued behind client CONNECTs and
> starved past its 1.5 s timeout for the full 15 s readiness window, the
> sidecar declared `not-ready`, and killed a perfectly healthy core — a
> self-starvation deadlock that only a gateway restart broke. The rule is now
> stated in code: **the gateway's own loopback management dials never ride a
> proxy.** `egress-proxy/loopback-http.ts` provides `loopbackFetch` — a
> minimal HTTP/1.0 client over a raw `node:net` socket, wrapped in a
> `Response` (same discovery as the machine-route transport above: BOTH
> high-level transports consult the env, the raw socket consults nothing;
> HTTP/1.0 forbids chunked framing, so the reader counts Content-Length bytes
> or reads to EOF) — and `loopbackPortListening` (a raw TCP connect). Both
> the sidecar readiness probe and the `MihomoClient` default transport use
> it; an injected `fetchImpl` still wins, so tests keep their fakes. The
> failure verdict gained a distinct case: `probe-blocked` — the spawned child
> never exited and still ACCEPTS TCP on its controller port while the HTTP
> probe never saw it, so the fault is the gateway's dial path, not the core;
> the error names the usual interceptors (machine `HTTP_PROXY`/`HTTPS_PROXY`
> without a `NO_PROXY` loopback exemption, or a saturated ingress proxy) and
> the console renders it translated (`proxy.errProbeBlocked`). Boot gains one
> advisory warn (`loopbackProxyEnvAdvisory` in `utils/proxy.ts`): a machine
> `HTTP(S)_PROXY` set without a `NO_PROXY` loopback exemption is named out
> loud, because every OTHER loopback fetch in the process still honours the
> env and the machine proxy pointing at this gateway's own ingress is a
> self-route worth seeing before it eats a health check. The env itself is
> still not scrubbed (an operator's launch environment is not ours to
> rewrite), consistent with the direct-verdict stance above.

> **Amendment — leak-safe DNS is the generated-config default (2026-12-19).**
> Both TUN and non-TUN configs now render a DNS block driven by
> `proxy.mihomo.dns` (`{ viaProxy, nameservers }`, sanitized to
> `viaProxy: true` plus the encrypted default resolvers
> `https://1.1.1.1/dns-query` and `https://8.8.8.8/dns-query`). Resolver
> entries must be IP literals (bare IP or udp/tcp/tls/https/quic URL with an
> IP host) or `system`; hostname resolvers and `#proxy` fragments are refused,
> because resolving a hostname resolver would need a plaintext lookup first.
> Entries are deduped and capped; an empty or all-invalid list restores the
> defaults, so a save can never remove leak protection. With `viaProxy` on the
> renderer appends the outbound fragment to every encrypted entry — the TUN
> upstream proxy when one exists, otherwise the generated group — replacing the
> old hardcoded `nameserver: ['system']`; with it off the resolvers are dialed
> directly (the operator's explicit choice). `proxy-server-nameserver` stays
> `system` for bootstrapping proxy-node hostnames only; the TUN manual-proxy
> hostname is also `nameserver-policy`-mapped to `system`, and LAN/localhost
> names (`+.lan`, `+.local`, `localhost`, `+.localhost`) remain on `system` as
> the fake-ip exemptions. TUN keeps fake-ip plus DNS hijack; non-TUN renders the
> same upstream/policy set without fake-ip and keeps `ipv6: false`. The proxy core
> General tab exposes a DNS card for both fields. Fresh-install templates ship
> this block, and schema v20 materialises it on upgrade when the `dns` key is
> absent (an existing or partial operator block is never overwritten); the
> runtime sanitizer remains the fallback for hand-edited files. Stated
> limitation: in Global
> Proxy system-proxy mode the OS resolves DNS before traffic reaches the core —
> only TUN capture can intercept those queries.

> **Amendment — DIRECT dials resolve on the OS resolver, in both modes
> (2026-12-27).** The block above left `nameserver` as the core's ONLY
> resolver. Its entries ride the outbound group by design, and the group is a
> `select`: when it sits on `DIRECT`, or the selected node is unreachable, the
> encrypted upstreams are dialed from the local network — where 1.1.1.1 and
> 8.8.8.8 are commonly blocked — so the core resolved NO name at all. That was
> invisible in system-proxy mode (the OS resolves before traffic reaches the
> core) and fatal under TUN, where the core is the machine's resolver: every
> connection's real resolution failed, the gateway's own sealed `ocr-direct`
> egress included, i.e. the whole machine offline; subscription pulls
> (`dial DIRECT mihomo → <subscription host>`) failed the same way. Both
> configs now render `direct-nameserver: [system]` beside `nameserver`. A
> name dialed DIRECT resolves on the OS resolver — exactly how the gateway's
> own direct dials resolve without TUN — in every mode and regardless of
> `viaProxy`; a direct connection is plaintext on the local network anyway, so
> this leaks nothing the connection itself does not. Leak protection is
> unchanged where it applies: a proxied name still never resolves locally (the
> node resolves it remotely), and `nameserver` is untouched. With this a dead
> encrypted upstream degrades under TUN exactly as it does without TUN — only
> the destinations that need the proxy fail — which is also why there is no
> "DNS must work" precondition gate on enabling TUN (ADR-0065, amendment of
> the same day). No TUN rule resolves an IP (ports, inbound type, `no-resolve`
> CIDRs), so `nameserver` under TUN serves only the fake-ip exemptions.
> Verified against the pinned core in isolation: with the dead upstream a
> throwaway core answered 502 after 5 s, and 200 in 35 ms once
> `direct-nameserver` was added (`proxy/mihomo-config.test.ts` pins both
> blocks).

> **Amendment — DNS lookup log source with a bounded debug lease (2026-12-19).**
> The proxy core panel gains a dedicated DNS section (`/proxy/egress/mihomo/dns`, nav
> `DNS Lookup`) that combines the DNS leak-protection settings card (moved out of
> General) with a lookup log card below it; the Logs section stays core-only.
> DNS lines only exist at debug level, so opening the DNS section raises the LIVE core
> through `PATCH /configs { "log-level": "debug" }` — runtime-only, never
> written into the generated config — and `POST
> /api/admin/proxy/mihomo/dns-logs/capture { active: true|false }` owns a
> 10-second lease (`mihomo-dns-capture.ts`). Each `GET
> /api/admin/proxy/mihomo/dns-logs?after=` poll renews the lease; leaving the
> DNS section, the console's cleanup `active: false`, lease expiry, or any sidecar
> start/stop/restart/exit resets the lease and restores `log-level: warning`
> (sidecar lifecycle resets locally without a controller call; a restarted core
> boots at the configured `warning`). Capture is only meaningful for a core this
> gateway spawned and pipes; an adopted core is shown the adopted-empty hint and
> is not activated.
>
> DNS lines are parsed from the piped logrus text (`time=... level=... msg=...`)
> into a dedicated 1000-line memory-only ring (`MIHOMO_DNS_LOG_RING_CAPACITY`,
> `{ id, ts, level, text }`) matching mihomo's `[DNS]`, `[DNS Server]` and
> `DNS [` messages. Debug lines that are not DNS are dropped entirely and DNS
> debug lines never enter the core ring, so raising debug cannot evict a
> process's last words; non-debug DNS lines land in both rings. `GET` answers
> `{ lines, reset, active, expiresAt }` with the same `after` cursor contract
> as the core ring, and `DELETE /api/admin/proxy/mihomo/dns-logs` clears only the
> DNS ring. Starting a capture session clears the ring, and ending the lease
> (explicit stop or expiry) or any sidecar lifecycle reset clears it again: the
> DNS log is bounded to the active capture session rather than kept as a
> persistent archive. `POST .../capture` answers 409 `not-running` without a live core and
> 502 through `controllerFailure` when the controller PATCH fails. The console
> caps its merged DNS copy at the mirrored capacity and follows the tail like
> the core log pane.

> **Revision — the spawn path verifies controller identity (2026-12-19).** The readiness probe dials a loopback port, so ANY listener answering `/version` with the controller secret satisfies it — a second OCR instance sharing the secret (copied configs between book-sets) or any core already on the port answered while OUR spawned child was still dying of its bind refusal, and the start reported success for a core that never bound. The ready branch now applies the same identity rule the boot path already had (`recorded pid must hold the port`): the listener pid on the controller port must be the child just spawned (`pidByPort` seam, best-effort — a null lookup is tolerated, a resolvable FOREIGN holder fails the start as `port-in-use`, names both pids, and reaps the mis-born child with its markers). The pre-spawn adopt path is unchanged: adopting whatever healthy core already answers is deliberate ADR-0022 semantics.

> **Amendment — DNS lookup test dialog and IP geolocation (2026-12-19).**
> The DNS section's lookup log card gains a Test lookup action on the right of
> its header row (disabled while the core is down, titled with the
> not-running hint). It opens a dialog whose domain field defaults to
> `www.google.com` (`DEFAULT_DNS_TEST_DOMAIN`); Resolve (or Enter) posts
> `POST /api/admin/proxy/mihomo/dns-query { name, type, lang }`. The route
> validates the domain (`DNS_QUERY_NAME_RE`, trailing dot stripped,
> lowercased) and accepts only `A` / `AAAA` (default `A`), 400 otherwise.
> Without a running core or controller client it answers 409 `not-running`
> before touching the controller; a controller failure maps through
> `controllerFailure` (502). The query calls the live core's
> `GET /dns/query?name=&type=` — the same resolver path and proxy routing the
> generated config uses — and returns `{ status: 'ok', name, type, rcode,
> answers[] }`, where each answer is `{ name, type, ttl, data, geo }` and
> `type` maps numeric RR types to A / AAAA / CNAME / … names.
> `rcode !== 0` (e.g. NXDOMAIN) is a successful answer carrying the DNS
> status, not an HTTP error, so the console can name the failure. A
> controller 500 reporting a resolver timeout (`context deadline exceeded` /
> `i/o timeout`) maps to 504 `dns-timeout`, and `DNS section is disabled`
> maps to 502 `dns-disabled`, both localized by the console; other controller
> failures keep `controllerFailure`.
>
> For every `A` / `AAAA` answer the route enriches it with best-effort
> geolocation via `egress-proxy/ip-geo.ts` (`lookupIpGeo`, keyless
> `https://ipwho.is/<ip>?lang=<lang>`; the console language maps to the
> endpoint's supported set with English fallback, and `lang` is forwarded in
> the request body). The lookup is bound to the core's node route
> (`geoFetchFor('node', …)`), so it works where the public endpoint is
> reachable only through the outbound proxy, has a 5 s timeout, and any
> failure returns `geo: null` — a location lookup problem never hides the
> resolved address. Non-IP answers carry `geo: null` and trigger no request.
> The dialog renders each record's type badge, value and TTL, plus country /
> region / city and org/ISP + ASN for IP records, or the localized
> "Location info unavailable" hint when `geo` is null. After the query
> settles the console refreshes the lookup log so the same lookup appears in
> the log card (when capture is active), and leaving the DNS section closes
> the dialog (the controller outlives tabs).

> **Amendment — the UI calls it the Proxy Core and the routes use `mihomo`
> (2026-12-19).** The operator-facing product name moves from "Clash" to
> **Proxy Core** (zh-CN 「代理内核」): nav item, page heading, mode option
> (`Built-in Proxy Core`), status card, error toasts, backend diagnostics, the
> generated `config.json` comments, the console routes and the component files.
> The reason is compliance: "Clash" is a third-party product name the gateway
> does not distribute; the bundled kernel is mihomo (formerly Clash.Meta), and
> `mihomo` is the internal vocabulary of the code, config key and binary.
> "Clash" survives only where it names a FILE FORMAT or a durable legacy
> identifier: Clash rules, Clash proxy mapping / YAML, `proxy.mihomo`,
> `mode: mihomo`, `/api/admin/proxy/mihomo/*`, the binary name, the retired
> system-proxy `owner: 'clash'` marker and its start-up restore. This supersedes
> the two amendments that said "the UI calls it Clash, everywhere" and "the page
> is the Clash Panel, the core is still Clash Core"; the three-level vocabulary
> stays, with **Proxy Core** (「代理内核」) as the whole managed surface and
> **Proxy Core Panel** (「代理内核面板」) as the page below the outbound mode
> selector. The canonical console address is `/proxy/egress/mihomo/<section>`
> (`frontend/src/pages/proxy/MihomoPanel.tsx`, sections under
> `frontend/src/pages/proxy/mihomo/`, controller `useMihomoPanelController`); the
> retired `/proxy/egress/clash/<section>` is parsed and redirected to the
> `mihomo` spelling, and `/proxy/clash`, `/proxy-clash`, `/proxy-mihomo`,
> `/proxy/mihomo` redirect to `/proxy/egress/mihomo/dashboard`. The i18n keys,
> the config keys and the admin routes did not move; sidecar log lines are now
> tagged `[Mihomo]` and error messages name the "proxy core".

> **Amendment — IP purity check through the selected node (2026-12-19).** The
> Proxy Core Panel's Nodes page (`/proxy/egress/mihomo/nodes`) carries an
> **IP Purity** button beside the batch-test button in the card header; it opens
> a dialog (component `IpPurityDialog`) testing the currently selected node,
> keeping it out of the rail as a separate tab and out of the Connectivity page.
> Its Run button posts `POST /api/admin/proxy/mihomo/ip-purity`, which requires the
> running core (409 `not-running` otherwise) and dials ippure.com's internal API
> through the core's mixed port (`mihomoMixedProxyEndpoint`, derived
> credential), so the answer describes the node actually selected — never the
> machine's egress. `egress-proxy/ip-purity.ts` opens one CONNECT tunnel → TLS
> (ALPN h2) → single HTTP/2 session: the API answers an unsigned request with
> `{"ok":false}` plus `x-k`/`x-t` challenge headers, and only accepts the
> HMAC-SHA256 signed retry (`GET-<fullUrl>--<timestamp>`, `x-t: <ts>-<sig>`)
> on the SAME h2 session. It probes `/api/info/ip-risk/8.8.8.8` for the egress
> `my_ip`, then reads risk score, basic ASN/geo/traits and best-effort ASN
> bot/human ratio for that IP. The route returns `{ status: "ok", result }`
> normalized to `{ ip, riskScore, riskLevel, asn, geo, traits, botRatio,
> checkedAt }`; timeout (504 `ip-purity-timeout`), proxy tunnel failure (502
> `ip-purity-proxy`) and upstream failure (502 `ip-purity-upstream`) get stable
> codes localized by the console, and no proxy credential or URL appears in
> errors. The dialog maps the score through the site's segments (0–15 very clean …
> 71–100 high risk), labels ASN type (`isp` residential / `hosting`+`business`
> datacenter / `enterprise` business broadband / education / government), IP
> source (`is_broadcast` → broadcast vs native) and the WARP tag, shows the
> preferred MaxMind geo (falling back to DB-IP then IP2Location), and renders
> human/bot traffic bars; it is read-only and writes no config. The Nodes-page
> button is disabled with the offline hint as its title while the core is down;
> the previous result is kept until a new run starts or the selected node
> changes (a result describes the node it was taken on), leaving the Nodes
> section closes the dialog, and the dialog links to ippure.com as the data
> source.

> **Amendment — endpoint probe moves into a nodes-page dialog (2026-12-19).**
> Connectivity is no longer a section of the proxy core panel's rail: the
> endpoint probe (component `EndpointTestDialog`) opens from a Connectivity
> button in the Nodes page header beside IP Purity, and from the general page's
> probe-URL row. It is a diagnostic about the current node / this machine, the
> same family as the node latency test and IP Purity, so it no longer consumes
> a rail entry. Probe behaviour and routes are unchanged: the two routes keep
> their own answers per endpoint, presets persist in this browser only, and a
> probe never writes config. Preset management opens as its own dialog layered
> over the endpoint dialog (the shared `Dialog` keeps a stack so Escape closes
> only the topmost layer, leaving the endpoint dialog beneath). Leaving the Nodes section closes the
> dialog. The retired `/proxy/egress/mihomo/test` (and `/clash/test`) address
> redirects to `/proxy/egress/mihomo/nodes` and opens the dialog.

> **Amendment — operator-authored proxy groups and group-targeted rules (2026-12-25).**
> The generated config now supports multiple proxy groups while preserving the
> existing main-group contract:
>
> - `proxy.mihomo.selectedGroup` remains the main group and the final `MATCH`
>   target; `proxy.mihomo.groupType` remains its selection mode. A rule target
>   `PROXY` still resolves to this group at render time, so existing rules and
>   configs keep their exact meaning.
> - `proxy.mihomo.groups` adds operator-authored groups, each
>   `{ name, type, proxies?, subscriptionNodes? }`. `name` is unique against
>   the main group, mihomo built-ins, the symbolic `PROXY` alias, subscription
>   ids and manual node names. `type` is `select`, `url-test` or `fallback`.
>   `proxies` references manual-node names plus `DIRECT` on a `select` group;
>   automatic groups drop `DIRECT`, because a 0 ms direct route would win every
>   test and bypass the tunnel. `subscriptionNodes` maps a subscription id to
>   the individual node names picked from that subscription: the renderer
>   emits the provider id in `use` plus a group-level `filter` regex made of
>   one anchored exact-name pattern (`^escaped$`) per picked node, joined with
>   backticks (mihomo splits `filter` on backticks). Regex metacharacters are
>   escaped and a backtick becomes `\x60`. The same escaping applies to an
>   operator-authored group `filter` / `excludeFilter`, so a raw backtick can
>   never split an operator regex into OR'd patterns. A disabled subscription
>   keeps its picks in the stored config but contributes no provider to the
>   generated group until re-enabled (never silently erased). One `filter` applies to
>   every provider in `use`, so when two picked subscriptions share a node name
>   the generated filter matches that name in both — a limitation of mihomo's
>   single group-level filter, not a per-provider mapping. Because those
>   references are names, renaming a manual node rewrites every group
>   membership, remembered pick (`selectedNodes`) and subscription download
>   route (`subscriptions[].proxy`) in the same write; deleting one drops its
>   memberships and clears every remembered pick and subscription download
>   route that named it. Subscription node picks are names too and are left
>   untouched by a manual-node rename. Groups do not nest *(superseded by the
>   2026-12-26 amendment below: custom groups may nest in an acyclic DAG)*. A
>   group with no surviving member is dropped rather than emitted as an empty
>   group mihomo would refuse to load.
> - Rule targets are `PROXY`, `DIRECT`, `REJECT` or a configured custom group
>   name. Custom entries are matched case-insensitively and rewritten to the
>   canonical group spelling; an unknown or stale target falls back to `PROXY`.
> - Subscription profiles' own `proxy-groups:` remain out of scope: a
>   subscription still contributes proxies only, and rule import still flattens
>   its own group targets to `PROXY`. This amendment adds OCR-local groups, not
>   a second imported group set.
> - The console maintains the main group and custom groups on a dedicated Groups
>   tab at `/proxy/egress/mihomo/groups`; the General tab keeps core lifecycle,
>   outbound mode, ports and geo data. A custom group's member picker is one
>   list: `DIRECT` (select groups only), manual nodes, and each subscription's
>   cached provider nodes, served by
>   `GET /api/admin/proxy/mihomo/subscription-nodes`. That route reads
>   `<workDir>/providers/<id>.yaml` and never fetches a subscription URL. A
>   stored pick whose node is absent from the cache still renders (labelled
>   unavailable), and a disabled subscription's nodes stay listed and labelled.
> - `selectedNodes` is restored for every `select` group on start (the main
>   group and each custom `select` group); selecting a node in a custom group
>   never rewrites `selectedGroup` (which names the main `MATCH` group only).
>   Automatic groups are never pinned.
> - TUN's generated helper proxy names (`OCR-INGRESS`, `OCR-SOCKS`,
>   `OCR-UPSTREAM`) are deduplicated against every custom group name, so an
>   operator group cannot shadow the loop-avoidance listeners.

> **Amendment — classic Clash routing parity: configurable `MATCH`, DNS split, blacklist/whitelist presets, and offline `RULE-SET` (2026-12-26).**
> Aligns OCR's managed mihomo core with classic Clash/Mihomo split routing
> while keeping OCR's offline-safe, explicit-download, auditable contract (no
> `schemaVersion` bump):
>
> - **Configurable `MATCH` fallback (`proxy.mihomo.matchTarget`).** Defaults to
>   `PROXY` (resolved to `selectedGroup`). Accepts `PROXY`, `DIRECT`, `REJECT`,
>   or any configured custom group name (canonicalized case-insensitively; stale
>   or unknown targets fall back to `PROXY`). `select` custom groups may now
>   include symbolic `PROXY` alongside `DIRECT` and concrete nodes so an
>   operator can create a classic `FINAL` selector group (`[PROXY, DIRECT]`)
>   and point `MATCH` at it; automatic groups (`url-test` / `fallback`) never
>   accept `PROXY` or `DIRECT`.
> - **`GEOIP,PRIVATE,no-resolve`.** Private geoip rows emit `,no-resolve` to
>   avoid unnecessary DNS lookups; country `GEOIP` rows (e.g. `CN`) stay
>   without `no-resolve` so hostnames resolve before country matching.
> - **Region-neutral DNS split (`proxy.mihomo.dns.splitMode`,
>   `directNameservers`, `directCountry`).** Three modes: `off` (default,
>   unchanged leak-safe remote-only resolvers), `rules` (`respect-rules: true`,
>   `direct-nameserver` defaulting to `['system']`, region-neutral until an
>   optional ISO 3166-1 alpha-2 `directCountry` is set), and `geo-fallback`
>   (`direct-nameserver` + primary `nameserver` with remote `fallback` and
>   `fallback-filter` scoped to `directCountry`). `CN` adds `geosite:cn`,
>   `geosite:gfw`, and `geosite:geolocation-!cn` under `nameserver-policy`
>   (avoiding mihomo's deprecated `fallback-filter.geosite`) only when selected
>   as the region; other regions never inherit CN assumptions. Retired `cn-direct` /
>   `cn-fallback` values remain read-only aliases mapped to `rules` /
>   `geo-fallback` with `directCountry: 'CN'`. Every non-`system` direct
>   resolver carries `#DIRECT` so TUN capture never loops direct DNS queries.
>   Geo databases are required only when `splitMode` is `geo-fallback` or when
>   `splitMode` is `rules` with `directCountry` set (`mihomoConfigNeedsGeo`); `geo-fallback` without a 2-letter ISO
>   `directCountry` is refused with `dns-country-required`. All pre-save checks
>   (`dns-country-required`, `geo-missing`, `ruleset-missing`) are enforced
>   uniformly across `PUT /rules`, `POST /api/admin/config`, and
>   `POST /api/admin/config/raw`.
> - **Global & regional presets.** `GET /api/admin/proxy/mihomo/rules/presets`
>   serves `defaults` (LAN baseline), optional `?country=XX` regional direct
>   rules (`buildRegionDirectRules`), plus the opt-in CN `blacklist` /
>   `whitelist` presets for Mainland China users. The console preset dialog
>   defaults to `LAN & private` globally (`Regional direct` + `CN` when the UI
>   locale is `zh-CN`), offers quick-fill DNS presets (`System`, `1.1.1.1 /
>   8.8.8.8`, `CN DoH`), optional `FINAL` group creation, rule-aware DNS split
>   activation, and a `machine` / `node` geo-download route selector.
> - **Offline-managed `RULE-SET` (`proxy.mihomo.ruleProviders`).** Rule-set
>   files are downloaded explicitly via `POST /api/admin/proxy/mihomo/rule-providers/sync`
>   (NDJSON, `machine` / `node` routes, resumable via `asset-download.ts`) into
>   `<workDir>/rulesets/<id>.<ext>` and always rendered to mihomo as
>   `type: file` — never live remote fetches at start. Downloads validate
>   content before replacing an existing file (rejecting HTML interstitials,
>   JSON/text error bodies, invalid YAML without a `payload` array, and binary
>   data in `text` sets with `ruleset-invalid-content`). Batch sync isolates
>   failures per provider (continuing past broken URLs and reporting
>   `updatedIds` plus `failures`). `mrs` + `classical` is rejected in the
>   sanitizer, routes, and UI. Changing a provider's format keeps the old-format
>   file on disk for lossless rollback until the new format syncs cleanly (or
>   the provider is deleted), returning `needsSync: true` (the console triggers
>   sync automatically). Whenever any referenced provider updates successfully
>   (even if another provider in the same batch failed), the running core gets a
>   `forceReload: true` hot reload even when `config.yaml` bytes are unchanged.
>   Only enabled providers actually referenced by a `RULE-SET` row are emitted
>   into `rule-providers`. Saves and sidecar start refuse
>   missing/disabled/undownloaded references with `ruleset-missing`; deleting or
>   disabling a referenced provider returns `409 ruleset-in-use` unless
>   `?force=true` strips its rules. Provider URLs are redacted in environment
>   archives like subscription URLs. Local rule-set files can be inspected
>   offline via `GET /api/admin/proxy/mihomo/rule-providers/:id/content`
>   (decoding Zstandard `MRS\x01` domain LOUDS Tries and IPv4/IPv6 IPCIDR ranges
>   as well as `.yaml` and `.list` files) with server-side search, pagination,
>   and a small mtime/size-keyed LRU cache with 5-minute idle TTL eviction.
>   Decoding runs on a worker thread (and the cache keeps repeated searches
>   instant) so a multi-second `.mrs` decode never blocks the gateway event
>   loop; a preview response above the 32 MB cap keeps its own
>   `ruleset-download-failed` message instead of the generic fetch failure.
> - **SWR live rule-set catalog.** `GET /api/admin/proxy/mihomo/rule-providers/catalog`
>   and `POST /api/admin/proxy/mihomo/rule-providers/catalog/refresh` maintain a
>   disk-cached catalog of MetaCubeX `.mrs` rule-sets fetched from the
>   non-recursive GitHub Git Trees (`meta:geo/geosite` and `meta:geo/geoip`)
>   with `ETag` / `If-None-Match` (`304 Not Modified`) renewal and explicit
>   rate-limit reporting. Reads return the cached list (or curated offline
>   built-ins) immediately and revalidate in the background when stale, while
>   preserving any existing disk cache on failure. Individual catalog entries
>   can be previewed on demand before adding via
>   `GET /api/admin/proxy/mihomo/rule-providers/catalog/:id/content`
>   (local-first with zero traffic when already downloaded, strictly allowlisted
>   to catalog IDs to avoid SSRF, and cached under a 5-minute idle-TTL LRU).

> **Amendment — production-grade Clash proxy groups: DAG nesting, whole-subscription regex filters, `load-balance`, and manual-node rule targets (2026-12-26).**
> Aligns OCR's proxy-group model with Clash/Mihomo production topologies
> while preserving loop prevention, offline safety, and config-to-core parity
> (`backend/src/egress-proxy/mihomo-groups.ts` is the single source of truth):
>
> - **Acyclic DAG nesting & `mainGroupGroups`.** Custom groups may nest other
>   custom groups in `proxies` and symbolic `PROXY` (on `select` groups), and
>   the main group may include custom groups via `proxy.mihomo.mainGroupGroups`.
>   Automatic groups (`url-test`, `fallback`, `load-balance`) may only nest
>   other automatic groups and never accept `DIRECT`, `REJECT`, `PROXY`, or
>   `select` sub-groups. A 3-color DFS detects cycles; save-time validation
>   rejects cycles with `400 group-cycle` while the fail-safe sanitizer/renderer
>   breaks back-edges and runs fixpoint empty-group pruning so a dead chain
>   (e.g. a group backed only by disabled subscriptions) never crashes mihomo.
> - **Whole-subscription `use` + regex filters.** Each custom group may pick
>   whole subscriptions (`use`) with optional Go/mihomo `filter` and
>   `excludeFilter` regexes (not JS-`RegExp` gated so flags like `(?i)` pass).
>   Mixing whole-subscription `use` with any `subscriptionNodes` picks (same or
>   another subscription) is refused on save (`400 group-mixed-subscription`):
>   the resolver drops picks whenever `use` is non-empty, so accepting the mix
>   would silently ignore them.
> - **`load-balance` group type.** Supported on both the main group
>   (`groupType: 'load-balance'`, `groupStrategy`) and custom groups
>   (`strategy: 'consistent-hashing' | 'round-robin'`). Like other automatic
>   groups, `load-balance` entries are never pinned in `selectedNodes`.
> - **Manual-node rule targets & strict save validation.** Custom rules and
>   `matchTarget` may now target configured manual node names (case-insensitively
>   canonicalized) alongside built-ins and custom groups; node rename/delete
>   cascades through `groups`, `mainGroupGroups`, `selectedNodes`, `rules`,
>   `matchTarget`, and `subscriptions[].proxy`. `POST /api/admin/config` refuses
>   invalid (`group-invalid`), empty (`group-empty`), mixed-subscription
>   (`group-mixed-subscription`), and cyclic (`group-cycle`) group definitions
>   and returns the authoritative sanitized `proxy` snapshot on success so the
>   console never drifts from disk.
> - **Live nested-group visibility.** `GET /api/admin/proxy/mihomo/proxies`
>   tags nested groups with `source.kind: 'group'`, includes their live `now`
>   target, and maps `LoadBalance` to `load-balance`. `POST .../test-url`
>   follows nested `now` links (with a visited guard) to report the leaf node.

## Revision (2026-12-27) — a third owner: `supervised` (ADR-0065)

The `owner` marker gains `supervised` beside `spawned` / `adopted`: a core the
PRIVILEGED proxy-core supervisor holds so that TUN capture works while this
gateway stays unprivileged. This process can neither wait on nor kill it —
`pidAlive` reports an elevated core as dead, because the probe opens the
process with terminate rights — so liveness, stop and exit bookkeeping go
through the supervisor's status file, and a heartbeat written here is what
keeps the core alive.

The "dies with the gateway" rule above is kept by other means: a stopped
heartbeat tears the core down after 30 s, unless a controlled restart
re-adopts the session inside that window (no second consent dialog). A stop
is a request the supervisor must confirm by leaving `running`; an
unconfirmed one is `kill-failed`, never "stopped". The exit hook never stops a
supervised core, and `restartMihomoSidecar` takes a live supervised core
through a controller reload instead of a stop. `mihomo.pid` / `owner` stay
gateway-written for every owner — on POSIX a root-owned marker is one the
unprivileged gateway could no longer replace. See ADR-0065.


## Amendment (2026-12-28) — URL-mode multi-endpoint + mode-aware model-split routes

**Mode rename.** The ambiguous mode name `manual` is renamed to `url`: the two
modes are now **`url`** and **`mihomo`**, labeled exactly "URL" and "Mihomo" in
the console. The legacy `'manual'` spelling is a read-side alias normalized to
`'url'` in every read path (config sanitizer, Outbound Proxy page load, mihomo
panel controller load, Model Egress Rules policy read) — no
`schemaVersion` bump, a pre-amendment file round-trips with the new spelling.

URL mode previously carried a single `proxy.url`. To support "maintain
multiple URLs, each with a name label, one marked primary, and associate each
model to a specific endpoint" — i.e. the URL counterpart of mihomo's
"proxy groups + a rule pointing at a group" — two gateway-owned config tables
are added, without a `schemaVersion` bump and **without polluting the mihomo
config domain**:

- **`proxy.endpoints: { id, name, url, primary? }[]`**. Each row is a plain
  HTTP/SOCKS dialer: `id` is a stable slug (`[A-Za-z0-9_-]{1,64}`, unique within
  the list), `name` is the label referenced by `proxy.routes[].endpoint` and
  rendered in the console, `url` follows the same scheme rules as `proxy.url`
  (including `user:pass@` userinfo; auth is sent by the existing dialer as
  `Proxy-Authorization` / SOCKS RFC 1929), and `primary` marks the row a bare
  `includes` hit resolves to (the sanitizer enforces **exactly one**: the first
  marked, else the first row). A non-empty list **supersedes** `proxy.url` as
  the effective endpoint for the gateway's own requests, raw ingress TCP/UDP
  and egress dials; an absent or fully-evaporated list falls back to
  `proxy.url`, so a pre-amendment file round-trips unchanged. `mode: 'mihomo'`
  ignores this list.
- **`proxy.routes: { pattern, endpoint }[]`**. Each row binds a model glob
  (same vocabulary as `proxy.includes`: `provider/model` composite, bare
  provider, bare model) to a target whose **meaning follows the mode**: in
  `url` mode an endpoint `name`; in `mihomo` mode a proxy-group name (the
  symbolic `PROXY` or the main group's actual name → the main group; otherwise
  a custom group, matched case-insensitively). A route hit **both** counts as
  an `includes` match (authorizing the proxy — `includes` need not repeat the
  pattern) **and** refines the target from the default to the named one; a
  dangling name falls back to the default (URL mode: the primary endpoint;
  mihomo mode: the base mixed-port credential) rather than refusing the dial
  (a route is a refinement, not a hard binding). `excludes` still wins.

**Config-domain independence (a hard constraint of this amendment).** In
`url` mode the `endpoints` / `routes` tables are landed by the gateway egress
layer via plain HTTP/SOCKS dials inside the egress resolver
(`globalProxyEndpoint()` / `namedProxyEndpoint()` / `resolveEgress()`,
`backend/src/utils/proxy.ts`) and are **never** written into mihomo's
`config.yaml` — `subscriptions` / `manualNodes` / `groups` / `rules` /
`ruleProviders` are untouched (`routeGroups` reaches the renderer only when
`mode === 'mihomo'`). URL endpoints are dial targets, not a reuse of the
core's group engine.

**Mihomo-mode group targeting: a derived `IN-USER` layer on the same mixed
port.** In `mihomo` mode a route names a proxy group, and the gateway steers
the model to that group **without extra listeners or ports**: the generated
core config gains one `authentication` entry and one
`IN-USER,<username>,<group>` rule per targeted group, and the gateway dials
the *same* loopback mixed port with that group's credential. Both sides
derive `(username, password)` deterministically from
`(controllerSecret, groupName)` through the shared helper
(`mihomo-auth.ts`: username `ocr-route-<sha256(group)>`, password
`sha256(secret + ":mihomo-route-auth:" + group)` truncated to 32 hex chars),
so renderer and resolver can never drift. The derived rules sit after the
TUN layer and **ahead** of operator rules + `MATCH`, so a routed model is
forced to its group regardless of host rules; `IN-USER` only matches its
specific route user — normal mixed-port traffic (the base `ocr` user) is
untouched. This derived layer lives in the gateway-generated core config,
which *is* the mihomo domain the operator opted into; the operator's own
`proxy.mihomo.rules` / `subscriptions` / `groups` / `ruleProviders` stay
untouched (additive layer). The live rule table marks these rows
`system: true` (`isGatewayRouteRule`, matching the `ocr-route-` username
prefix) so the console groups them apart from editable rules. Verified
against a real Mihomo Meta v1.19.34 core: a dial with a route user's
credential reports `{rule: "InUser", chains: […, <group>]}` while the base
user rides `Match`. An unusable mixed port (non-integer, out of range, or
equal to the controller port) refuses the dial (`no-endpoint`) instead of
silently going direct.

**Authentication.** Each endpoint's credentials live independently in that
row's URL userinfo — the primary and the route's named endpoint may use
different credentials — and are carried in two forms by `resolveEgress`:
`url` (userinfo included, for the dialer) and `origin` (`URL.origin`, userinfo
stripped, for display/logging). The env archive (`env-archive.ts`) applies the
same "redact only when userinfo carries a password" rule used for `proxy.url`
to `proxy.endpoints[].url` and the v1-disk `upstream.proxy.endpoints[].url`,
row by row; the TUN `upstreamServesProxy()` accepts any endpoint URL — not just
`proxy.url` — as a rendered OCR-UPSTREAM outbound. No schemaVersion bump, no
breaking fields (additive); `includes` remains a plain `string[]`.

**Console placement follows the existing page ownership split.** The named
`endpoints` table is an *endpoint control* and lives on the Outbound Proxy page
(`EgressPage`, URL panel), beside the legacy `url` field. The model-side
routing table lives on the Model Egress Rules page (`ModelEgressRulesPage`,
`/proxy/model-egress-rules`): the existing "Use proxy" section **is** that table —
no third section is added. Each row is a model glob plus a target picker
**populated by the current mode**: URL mode offers `proxy.endpoints[].name`
with a "(primary)" default; mihomo mode offers the core's proxy groups (main
group first, then custom groups) with a "(core rules)" default meaning "no
route refinement — let the core's own rules decide". Both keep a "(missing)"
marker for a dangling name. On save the page splits
the table back into the stored slices — the same split in both modes:
default-target rows persist as `includes` patterns, named-target rows as
`routes` entries (a route hit is itself an include-match, so nothing is
duplicated); on read the two slices merge into one table, a `routes` entry
naming the target of a duplicate pattern. Each page
patches only the slice it owns (`{ proxy: { endpoints } }` vs
`{ proxy: { excludes, includes, routes } }`); the server-side merge leaves the
other slice, the URL, the switch and the mihomo block untouched. The page's navigation entry lives in the
Proxy Management group, directly after Outbound Proxy: the table edits
`proxy.modelRules` and the `proxy.enabled`/endpoint status it reports is that
page's, so the entry sits beside the control it depends on.

**One namespace for endpoint names and group names.** A route target names an
endpoint in URL mode or a group in mihomo mode. New names on both sides allow
1–64 characters, including Unicode, spaces and punctuation, except commas and
control characters: commas delimit mihomo rules. Leading and trailing spaces are
trimmed. Names are matched case-insensitively and must be unique. A mode switch
preserves a route when the other mode contains the same name; an absent target
still falls back to the default. Existing endpoint names remain readable. The
per-group authentication username is an ASCII SHA-256 digest of the group name,
so special characters never enter proxy URL credentials or rule usernames.


**Amendment (2026-12-28) — stable primary model-route target.** A model route
may target `@ocr,primary`, displayed as Main proxy in either outbound mode.
URL mode resolves it to the current primary endpoint; Mihomo resolves it to
the current main group with a matching per-group authentication entry and
`IN-USER` rule. Custom targets remain mode-specific; missing targets remain
visible as missing and retain the existing fallback. The special target uses a
comma, which new endpoint and group names cannot use.

**TUN with multiple URL endpoints.** The generated core contains one outbound
per configured URL. The sealed mixed listener authenticates a distinct user
for each complete URL, and TCP connections use an `IN-USER` rule to select that
outbound. A newly configured URL cannot authenticate against a core that still
has the old configuration, so a reload window fails closed. Each remote proxy
host also receives the TUN bypass and DNS treatment required for its dial.
Mihomo does not preserve the authenticated user on UDP datagrams; the UDP
forwarding plane therefore uses the primary endpoint only. Its separate
credential is bound to the current primary URL, and a UDP request for any other
endpoint is refused. The listener's UDP rule selects that primary outbound.
The per-URL `IN-USER` rows are gateway-injected: the live rule table marks
them `system: true` (`isGatewayTunRule`, matching the `ocr-upstream-` user
prefix) so the console groups them apart from editable rules. An upstream URL
whose host contains a comma is refused at render (the `DOMAIN` sub-rule of the
TUN DIRECT exemption is comma-delimited).

**Amendment (2026-12-29) — one model egress rule table.** Schema version 28
replaces the separate model `excludes`, `routes` and `includes` arrays with
`proxy.modelRules`. Each row is `{ pattern, egress: direct | proxy, endpoint? }`.
The resolver checks all direct rows before proxy rows, regardless of their
position. It then checks proxy rows in their stored order. No match is direct;
a matching proxy rule with no usable proxy is refused. An omitted `endpoint`
uses the normal URL primary endpoint or the Mihomo core's own rules; an explicit
`@ocr,primary` targets the main proxy in either mode.

The v27-to-v28 migration emits direct rows from `excludes`, followed by named
proxy rows from `routes` in their original order, followed by default proxy
rows from `includes`. This preserves overlapping matches and Mihomo's default
rule-chain behavior across mode switches. The old arrays are removed from the
current disk shape. Host-based ingress rules remain separate.

**Amendment (2026-12-31) — a Mihomo destination is a proxy group, never a node.**
Every proxy rule names a destination explicitly: `@ocr,primary` (the main group,
shown as Main proxy) or a configured target — a custom group
(`proxy.mihomo.groups`) in mihomo mode, a named endpoint in URL mode. There is
no mode-default row: a stored row without an endpoint (the v27 `includes`
migration) or naming the main group (`PROXY` or the selected main group's own
name) displays and saves as `@ocr,primary`. In mihomo mode that makes such a row
an explicit main-group target (`IN-USER` rule) instead of letting the core's
own rules decide. A subscription node is not selectable: mihomo parses rules
against the proxies known at load time and rejects a rule that names a provider
node (`proxy [name] not found`), so per-node routing is expressed as a custom
group that selects the node. The Model Egress Rules page states this scope in
an InfoTip on the Destination column header and links to the proxy core's
Groups section (`/proxy/egress/mihomo/groups`), where that group is created.


## Amendment (2027-01-01) — provider-scoped quota egress on every transport

All quota HTTP requests use the shared provider-scoped transport in
`quota/transport.ts`: built-in and operator DSL entries, the MiniMax adapter
(including each fallback URL), and injected plugin adapters regardless of whether
`egressOrigins` is declared. These calls carry `{ provider }`, never a guessed
model. The same `proxy.modelRules` resolver used by inference decides the exit:
`provider/*` covers quota, a model-specific pattern does not, direct rules take
precedence, and no match selects direct. A proxy rule without a usable endpoint
is refused before dialing. Plugin-owned dialing retains its explicit plugin
setting through `host.fetch`; the default follows the same provider rules.
Direct verdicts retain the shared transport's TUN bypass and runtime environment
semantics; this change does not alter TLS trust or disable certificate validation.
Injected test transports remain explicit overrides. Request inputs preserve their
method, headers, body, cancellation and init overrides when passed to an adapter.

Regression: `resilience/quota-egress.test.ts` covers all built-in DSL providers,
operator entries, MiniMax fallback attempts, plugin adapters with and without
origin declarations, model-only non-matches, direct precedence, named proxy
destinations, unavailable-proxy refusal, and Request preservation.

## Amendment (2027-01-02) — endpoint probe is selectable per proxy group

Every proxy group has its own current node, so `EndpointTestDialog` now names
the group a tunnel probe rides instead of implicitly using whichever group the
Nodes page happens to show. Under the tunnel route the dialog carries a group
picker (`testProbeGroup`) listing the live groups (main + custom) — the same
source as the Nodes-page group selector, and selecting one moves that shared
viewed group so the current-node readout stays truthful — with the chosen
group passed as `group` to `POST /api/admin/proxy/mihomo/test-url`. Probe
answers are keyed by `(route, group, url)` on the tunnel route and
`(route, url)` on the machine route (which ignores the group), so switching
groups neither exposes nor overwrites another group's results, and the picker
is disabled while a batch runs so one batch cannot mix groups. No backend
change: `group` already resolved the group's selected node through mihomo's
delay endpoint and reported the leaf node.

## Amendment (2027-01-02) — every proxy group gets its own probe entry, one shared dialog

The endpoint-test dialog is ONE component mounted at the `MihomoPanel` root
(not inside a tab), and every entry point opens it already scoped to a group:
the nodes header probes the group on screen; each group card in the Groups tab
(main group and every custom group) carries its own `EndpointTest` button that
calls `openEndpointTest(groupName)`, which moves the viewed group to that group
and fetches its nodes so the current-node readout and the tunnel probe describe
that group. The in-dialog group picker is kept — it can still re-scope the
dialog without closing it — and remains disabled while a batch runs. The dialog
now closes only when leaving both the Nodes and Groups tabs. Results stay keyed
by `(route, group, url)` as before.

## Amendment (2027-01-02) — clearing distinguishes system proxy from TUN

Clearing the system proxy still clears whoever set it, including another
application. The confirmation says so. TUN is a different capture: the
confirmation says TUN capture will stop only when TUN is active, stale, or
restoring. A saved TUN choice that is not running is not described as TUN
capture, and a system proxy another application set is still described as a
system proxy.

## Amendment (2027-01-02) — custom test sites live beside the built-in presets

The site manager (`TestSiteManagerDialog`, opened from "Manage sites") is a
compact two-column checklist, not a card grid: the endpoint dialog's cards
carry a probe status and an action, while here the only control is a tick — a
card would spend a card's worth of space on one checkbox and push half of the
roster below the fold. The manager also owns an operator-defined roster: a
custom site has a name (optional on input, falling back to the host) and an
http(s) address (a bare host gets `https://`), is rejected when invalid or
already present in the built-in or custom roster (probe answers are keyed by
URL, so duplicates would share a result slot), can be edited inline, and can
be deleted. Both the custom roster and the ticked selection persist in this
browser only (`ocr_proxy_test_custom_sites` plus the existing
`ocr_proxy_test_presets` id list, which now also holds `custom:` ids), never
in gateway config; "Restore defaults" resets only the built-in ticks and keeps
custom sites. Custom cards use a neutral globe mark in the endpoint dialog
and take part in the batch probe like presets.

## Amendment (2027-01-02) — a group probe names the subscription and the node

A tunnel probe resolves the requested group's current leaf. If that leaf is a
subscription node, the delay test runs inside the subscription the group
actually uses. The same node name published by two subscriptions is refused
when the group does not narrow it to one, rather than measured on whichever
provider was indexed last. A node-list response that arrives after the
operator switched groups is discarded. A probe answer is stored with the node
that was selected when it ran, so changing the node does not keep showing the
previous answer. Saving the site manager also commits an inline edit that is
still open.

The single-node delay test (`POST .../proxies/test`) accepts the row's
`provider` and probes that provider's healthcheck for the name; with no
`provider` and more than one owner the route refuses with `code:
'ambiguous-node'` (localized by the console), and only a unique owner falls
back to the flat name lookup.

## Amendment (2027-01-02) — host rules steer an already-proxied call

`proxy.hostRules` is the host-scoped companion of `proxy.modelRules`. Each row
is `{ pattern, egress: direct | proxy, endpoint? }`, where `pattern` matches
the bare hostname (exact case-insensitive match without wildcards; `*` and `?`
use anchored glob matching). Direct rows win; proxy rows then match in stored
order.
The table never authorizes proxying by itself: a gateway model call still needs
a matching proxy model rule (or an explicit plugin `egress: proxy`), and an
ingress dial still needs the ingress rule table to choose the outbound proxy.
After that choice, a matching host row can force the destination direct or send
it to a named URL endpoint / Mihomo proxy group. No match keeps the destination
the model rule or the primary endpoint already selected. Mihomo mode injects
the same per-group `IN-USER` credentials for host-rule targets as for model
rules. UDP forwarding stays on the primary endpoint, because the mixed listener
does not preserve the authenticated user on datagrams. The console edits the
table at `/proxy/host-egress-rules`.
