# ADR-0018: The Forward-Proxy Rule Table

Date: 2026-12
Status: Accepted (revised nine times — see the Revision sections)
Governs: `backend/src/ingress-proxy/rules.ts` (the resolver),
`backend/src/ingress-proxy/egress.ts` (`ruleDecision` / `isRuleRejected` /
`ruleTunnels` / `isProxyRouted` / `resolveDialEgress`),
`backend/src/ingress-proxy/server.ts` and `h2-forward.ts` (every transit connection),
`backend/src/config/index.ts` (`resolveIngressProxyConfig`),
`backend/src/routes/console.ts` (lint + dry-run + tighten endpoints),
`backend/src/plugins/gateways.ts` (`listGatewayHosts` — the claim set, ADR-0017),
`frontend/src/pages/ProxyIngressPage.tsx` (the rule card).

## Context

Ingress-proxy policy had grown into four partial mechanisms describing two
questions in overlapping vocabularies.

**Question A — where do this host's bytes go?**
1. `ingressProxy.viaOutboundProxy` — one global boolean for every non-bypassed
   host.
2. `ingressProxy.bypassHosts[].viaProxy` — a per-entry flag, but reachable only
   for hosts that were ALSO excluded from interception. An intercepted (MITM'd)
   host could not be given its own egress at all: `transitProxyFor(host, port,
   force)` received `force === undefined` on every MITM transport and followed the
   global flag. (That helper is gone; today's equivalent is `resolveDialEgress`.)
3. `proxy.includes` / `proxy.excludes` — provider/model-scoped lists that the
   ingress proxy reached into with `{ model: host }`, i.e. a hostname smuggled
   through a provider-model matcher. Any `includes` evaluation therefore
   silently forced transit traffic to DIRECT — until Revision 4 replaced the
   whole mechanism with host-scoped rows.

**Question B — is this connection intercepted at all?**
4. `bypassHosts` (deny) and `mitmHosts` (allow) — two lists on the SAME axis,
   with an empty-list sentinel ("empty = intercept everything not bypassed") and
   a fixed `deny > allow > default` precedence.

There was no way to refuse a host. There was no way to say "everything through
the proxy except these" without flipping a flag that governed tunnels and
forwards alike. And "direct for `*.internal.com`" and "don't intercept
`*.internal.com`" were expressed in two unrelated places, so nobody could see a
host's full outcome without cross-reading three sections.

An intermediate revision split this into two ordered tables (`egressRules` +
`decryptRules`). That removed the redundancy but kept the operator's real
complaint: one host's outcome lived in two lists, and the word "decrypt" became a
first-class config concept. Interception is the product's default posture, not a
mode — so it belongs in a DEFAULT, not in a table of its own.

## Revision 12 — Leftover Wintun adapters can be uninstalled from the console

Revision 11 made the console list the machine's TUN adapters and said that
leftover, disconnected ones are harmless. They are, but a machine accumulates
them (five on the measured host, all `Wintun Userspace Tunnel`, from earlier
client versions that created a fresh adapter per run), and the operator asked
for a way to get rid of them. A Wintun adapter is a PnP device, and removing one
needs the administrator.

- **The action.** `POST /api/admin/proxy/global/tun-adapters/remove-leftovers`
  uninstalls the adapters the console TICKED, in ONE consent. An unprivileged
  gateway (ADR-0065 keeps it so) runs one elevated Windows PowerShell —
  `Start-Process -Verb RunAs … -Wait` — that calls `pnputil /remove-device`
  per device; a gateway that already holds the administrator runs the same
  script directly. The console offers it as one button on the listing whenever
  a removable adapter is listed; the button opens a dialog where the operator
  ticks what goes.
- **What may be removed** (`isRemovableWinTunAdapter`): a Wintun adapter that
  is neither connected nor carrying traffic and has a well-formed device
  instance id. Never a TAP-Windows adapter — "disconnected" is an installed
  VPN client's normal idle state there, and those clients usually do not
  recreate a deleted adapter (OpenVPN needs a repair install) — and never
  anything in use. Today's Wintun clients (mihomo, sing-box, Tailscale,
  WireGuard) create or re-open their adapter on start, so the disconnected ones
  are what EARLIER versions left behind.
- **Nothing is ticked by default, and the tick lives in the dialog.** The
  operator asked that removal be deliberate — one button that took every
  leftover was refused as too easy to fire by mistake — and then that the
  tick not sit in the listing: the listing is a diagnostic, and a checkbox
  column appearing in it was refused as abrupt. The button opens a dialog
  listing only the removable adapters (an adapter in use or a TAP adapter is
  not even offered), every box empty; a header box ticks every row at once,
  and the action is disabled until something is ticked and names the count.
  The dialog owns the tick: closing it discards the selection, so nothing is
  carried over from an earlier view of the machine.
- **A tick only narrows.** The body is `{ devices: [names] }` — interface
  names from the console's own listing, never a device address. Inside the
  call the candidates come from a FRESH listing at the moment of the call and
  the tick is intersected with them: an adapter that came up between the
  console's listing and the click is no candidate any more, is never
  attempted, and is reported under `skipped`; with nothing ticked being a
  candidate the route answers 409 `nothing-to-remove` before the administrator
  is asked, and a body that is not a selection (empty, not names, more names
  than any listing could hold) is 400 `invalid-devices`. The console's listing
  (`GET …/tun-adapters`) carries `removable` per adapter so only those rows
  can be ticked; the device instance id never reaches the console
  (`listTunAdapters` strips it, `listAddressableTunAdapters` keeps it for the
  removal).
- **Only the id crosses the consent**, spelled strictly (`ROOT\WINTUN\000n`
  from the older driver, `SWD\Wintun\{GUID}` from the current one — measured),
  and the script is one line of single quotes only; the launcher hands it over
  as ONE CRT-quoted `Start-Process -ArgumentList` element (the ADR-0065 quoting
  rule — round-tripped through a real PowerShell with both id shapes).
- **The result is read back.** The adapters are listed again afterwards and
  each candidate is reported by whether it is gone: `{ removed: [names],
  failed: [names], skipped: [names] }`, never from `pnputil`'s exit code. A
  dismissed consent is 409 `elevation-declined` (the console keeps the dialog
  with its tick, so trying again is one click), a session that cannot ask 409
  `elevation-unavailable`, nothing ticked being a candidate 409
  `nothing-to-remove` (the console then lists again: the listing on screen
  described a moment that is over), a body that is not a selection 400
  `invalid-devices`,
  any other platform 400 `unsupported-platform` (a `utun` or a tun device
  exists only while a process holds it — mihomo's Linux TUN is opened with
  `TUNSETIFF` alone and never made persistent, so no core of ours leaves one
  behind), a run that failed 500 `removal-failed`.
- Regression surface: `backend/tests/proxy/tun-adapter-removal.test.ts` (script
  spelling, launcher shape, the tick only narrows, read-back, the three
  answers, elevated gateway, platform), `backend/tests/proxy/tun-adapters.test.ts`
  (what is removable, the id spelling, the console never sees an address),
  `backend/tests/proxy/global-proxy-route.test.ts` (the selection narrows, a
  malformed selection, the status codes),
  `frontend/src/pages/proxy/GlobalProxyPage.test.tsx` (the listing carries no
  box, nothing is ticked when the dialog opens, only removable adapters are
  listed, the header box, a dismissed consent keeps the dialog and its tick,
  a skipped adapter is reported).

## Revision 11 — TUN takes the machine over from whoever holds it, and never fights another TUN

The Decision below says the mode is "mutually exclusive with the OS
system-proxy mode (enabling TUN first clears a gateway-owned OS pointer)".
Both halves are revised (2026-12-27, together with ADR-0022's exit amendment):

- **The hand-off is not gated on ownership.** The OS proxy pointer is one
  machine-wide resource, and other applications set it too (Clash Verge, a
  corporate agent). An enable used to clear only a pointer OCR had written, so
  another application's proxy stayed set beside TUN capture — every
  proxy-aware application kept the other route while TUN took the rest. A TUN
  enable now clears whatever system proxy is present, owned or not.
- **The hand-off runs only once capture is CONFIRMED on.** The clear used to
  precede the start (a "TUN precondition"), so a declined consent dialog or a
  failed start had already removed the operator's working proxy and left the
  machine with no capture at all. Now everything above the clear — the
  availability check, the foreign-TUN refusal, the consent, the core start and
  the controller's confirmation that TUN is enabled — leaves the previous
  capture exactly as it was. Only then is the pointer cleared; a pointer that
  cannot be cleared rolls TUN back (marker cleared, core reconciled to its
  saved run policy) and answers `system-proxy-clear-failed`, because two
  capture modes on one machine is the one outcome worse than neither. An
  enable while this gateway already captures (the idempotent re-enable) clears
  the pointer again: another application can assert one while TUN is up, and
  the operator pressing TUN again means the machine is TUN's.
- **Another application's TUN is refused by name.** A TUN device belongs to the
  process that opened it; it cannot be taken over, and two auto-routing TUNs
  fight over the default route and the DNS hijack with no predictable winner.
  So before anything starts, `foreignTunCapture()` (ingress-proxy/global-tun.ts)
  asks the OS which interface it routes Internet traffic through —
  `Find-NetRoute` on Windows, `route -n get <address>` on macOS,
  `ip -o route get <address>` on Linux, one address per family — and an enable
  is refused with 409 `tun-conflict`, its `detail` naming the device. The OS's
  own lookup is asked instead of a prefix list being guessed: mihomo on Windows
  installs no literal default route at all but a chain of nested prefixes
  (`0.0.0.0/2`, `64.0.0.0/3`, … `128.0.0.0/1` at metric 0 — measured), other
  clients write `0.0.0.0/0` or a `/1` pair, and all answer the same lookup.
  The adapter's KIND is read the same way — from the interface type and driver
  on Windows (`IF_TYPE_TUNNEL`, the `Wintun` / `tap*` component ids), never
  from `InterfaceDescription`: mihomo names its adapter "Meta Tunnel" and only
  the Wintun leftovers read "Wintun Userspace Tunnel", so a description filter
  listed six dead adapters and missed the one carrying every packet (measured
  with this gateway's own capture running). An adapter merely EXISTING is no
  signal — a machine accumulates disconnected Wintun adapters from every TUN
  client ever installed (measured on a host with six, none routed) — so
  presence alone never refuses and a machine with several TUN adapters is
  never nagged. A probe that cannot run answers "none seen": it
  protects against a conflict, and its own failure must not refuse the feature.
- **The console lists the TUN adapters when its TUN card is opened.**
  `GET /api/admin/proxy/global/tun-adapters` answers
  `{ supported, adapters: [{ device, description?, status?, defaultRoute, own?, removable? }] }`
  from the SAME listing (`listTunAdapters`), so the diagnostic and the refusal
  can never disagree. One platform command (about a second on Windows): it
  runs when the card is opened — a page load that lands on it, every switch
  to it — once more right after TUN was enabled, on the "Detect TUN adapters"
  button (a refresh), and at enable; never in the 5 s status poll. The page
  lists the adapters and says which one is capturing; a routed adapter is `own`
  while this gateway's capture is running and exactly one TUN adapter is
  routed (with two, nothing tells them apart and neither is claimed). Unlike
  the refusal, a listing that fails is reported (500 `probe-failed`) — an
  explicit diagnostic that answered "none seen" would be a lie — but in place
  of the listing, never a toast: an opening nobody clicked must not pop one.
  The button and the next opening retry it.
- Regression surface: `backend/tests/proxy/tun-adapters.test.ts` (the listing
  on every platform from fixtures, the `/1` route answer, own marking, fail
  open vs. fail loud), `backend/tests/proxy/global-tun.test.ts` (hand-off after
  confirmation, never after a failed start, rollback, `tun-conflict`),
  `backend/tests/proxy/global-proxy-route.test.ts` (`tun-conflict` carries its
  `detail`; the listing endpoint; the status payload carries no adapter list).

## Revision 10 — TUN privilege can be requested on demand (ADR-0065)

The precondition list in the Decision below ("privileges (administrator /
root …)" → `privilege-required`) is revised. An unprivileged gateway is no
longer refused when the session can show a consent dialog:
`checkTunAvailability` answers `{ available: true, elevation: 'prompt' }`,
enabling TUN then starts the core through the privileged proxy-core
supervisor — one consent dialog, asked BEFORE the running core is stopped,
so a declined dialog changes nothing — and `privilege-required` remains only
where nothing can ask (SSH, a Linux session without a display or a polkit
agent), with the manual elevated start still the only path there. Two codes
join the 409 family: `elevation-declined` (the operator dismissed the
dialog; nothing changed) and `elevation-unavailable` (this session cannot
show one). "Requires a core spawned by the gateway" now means a core the
gateway OWNS — its own child, or one the supervisor holds for it under its
heartbeat; an operator core is still never reloaded with TUN. At
ingress-ready on the `prompt` path the marker is cleared first (capture
confirmed off) and activation runs as a fresh enable, so the fail-closed
egress boundary never sits over an unanswered dialog.

## Revision 9 — `egress: auto`: proxy when available, otherwise direct

The egress axis had two explicit values and one implicit behaviour. `proxy` is a
hard requirement on a machine with no outbound proxy (the dial is refused, 502 —
Revision 5's loud failure), and `direct` never uses the proxy. But the common
operator intent — "route through the outbound proxy when I have one configured,
otherwise just connect directly" — was spelled by leaving the row on `proxy` and
receiving refusals the day the proxy is turned off. The fresh-install catch-all
carried exactly that intent and failed exactly that way.

`egress` gains a third explicit value, **`auto`**:

- `direct` — straight out, never the outbound proxy;
- `proxy` — through the outbound proxy; **no endpoint is a refusal**, unchanged;
- `auto` — through the outbound proxy when one is AVAILABLE, directly otherwise.
  Availability is the same fact `resolveDialEgressFrom` already reads:
  `ingressProxyEndpoint()` — `proxy.enabled` is on and resolves to a valid
  endpoint (`manual` URL or the mihomo derived endpoint). There is no separate
  live reachability probe; a configured endpoint that is later unreachable fails
  as any proxied dial does.

The split stays where the code already put it: `resolveHost` reports the
declared intent (`RuleDecision.action: 'auto'`), and `resolveDialEgressFrom` is
the only place that resolves intent against availability — `auto` branches
before `isProxyRoutedFrom` (which keeps returning false for `auto`, since it
names required routing, not conditional intent). Under active TUN the existing
sealed-listener rules still apply through `proxyEgress` / `directEgress`:
`auto` is not an escape from a missing TUN upstream/direct listener.

What changed in the contract:

- `RuleEgress = 'direct' | 'proxy' | 'auto'`; `RuleDecision.action` and the
  console `RuleExit` widen by `'auto'`. The plugin/claim egress vocabulary
  (`inherit | proxy | direct` and the claim ladder's `proxy | direct`) is
  **unchanged** — a claim still names a definite side, never a conditional one.
- `reject` rows must still be `egress: direct`; `reject + auto` is invalid
  (`invalid-rule`, detail `reject with egress auto`), exactly like `reject +
  proxy`.
- `lintRules` never reports `proxy-rule-without-proxy` for an `auto` row: an
  `auto` row without a proxy is its intended behaviour, not a warning. The
  `claim-owns-egress` finding is unchanged (a row over a claimed host is inert
  regardless of value).
- `osBypassHosts` keeps only literal `direct` rows: `auto` rows may need the
  ingress, so the OS bypass list still excludes them.
- The fresh-install seed becomes `{ match: '*', ingress: passthrough, egress: auto }`.
  Existing saved tables are **not** migrated — an operator's explicit `proxy`
  row keeps its refusal semantics; only new installs and newly added rows
  default to `auto`.
- The console's egress cell is a three-option picker (`direct` / `proxy` /
  `auto`) instead of a two-state switch, greyed out on `reject` rows; the rule
  probe dialog and the resolver preview render `auto` as its own exit label.

Pinned by `backend/tests/proxy/ingress-proxy-rules.test.ts` (vocabulary,
normalize, reject+auto, lint and bypass exclusions),
`backend/tests/proxy/ingress-proxy-claims.test.ts` (auto dials direct with the
proxy off or invalid, proxies with a valid endpoint, and never escapes
loopback), `backend/tests/proxy/ingress-proxy-rule-table-load.test.ts` (seed)
and `frontend/src/pages/proxy/IngressPage.test.tsx` (picker save).

## Revision 8 — the claims dialog carries the per-plugin egress picker

Revision 5 put the operator's overrule in the plugin's own settings drawer and
made the claims dialog read-only. The reasoning holds — one switch belongs to
the plugin, not to a host and never to a rule row — but the entry point did
not: the dialog is already grouped per plugin, and leaving it to open each
plugin's drawer just to flip one plugin-level field is the long way around the
very list the operator is reading.

The band header of each plugin group now carries the same three-state choice
(`inherit` / `direct` / `proxy`, the drawer's own wording) as a compact
borderless value picker: the header shows only the current value, and the
three options open on demand. A standing segmented
control on every expanded band repeated the same three buttons down the whole
dialog and painted the default (`inherit`) as the loudest accent on screen;
the picker keeps the control always visible and keyboard-reachable without
that wall. It writes the SAME plugin config field through the SAME route
(`PUT /api/admin/plugins/:id/config`, with a fresh `GET` first because the
PUT carries the full values object) and therefore keeps the same hot-apply,
the same `proxy.enabled` refusal on a `proxy` save, and the same operator >
code > manifest precedence. `inherit` is still "no opinion", never a fourth
egress.

What changed in the contract:

- the preview's `claimSources[]` entries carry `operatorEgress`
  (`inherit | direct | proxy`), read from the merged plugin config, only when
  the package's schema contains the core-injected switch. Absence is the signal
  that there is nothing to edit, so the dialog draws no control for a package
  that has none;
- the control lives only in the band header, never in a host row: the stored
  field is per plugin and covers every claimed host, so a per-host control
  would misstate its reach;
- `inherit` leaves the row's exit source to the plugin's code / manifest (the
  row cell's tooltip already names the tier); an explicit pick shows up as the
  `operator` tier on the next resolver call because the save hot-applies before
  the preview is re-run — no rule-table save is involved;
- the rule table stays untouched: the dialog still writes no rule rows, so the
  "no second truth, no residue after uninstall" half of Revision 5 holds.

Pinned by the `claimSources` assertions in
`backend/tests/proxy/ingress-proxy-resolve-claims-route.test.ts` and the dialog
tests in `frontend/src/pages/proxy/IngressPage.test.tsx`.

## Revision 7 — a claim answers the INGRESS axis too (permission is not need)

Revision 4 made a claim a decrypt decision: a host a live gateway claims is
intercepted under the `claims` posture. That reads "MAY read" as "MUST read",
and it put a cost on the operator that nobody asked for. Several gateways can
end up with nothing to do on a host they claim — an intercept switch turned
off, no model mapping, no monitoring target — yet the core still minted a
certificate, decrypted the stream and called `handle()` for every request only
to relay it byte-verbatim. The gateway is the only party that knows whether it
has work for a host; the core must not learn to guess from plugin config keys.

The mirror of `egressFor` on the decrypt axis:
`ClientGatewayPlugin.ingressFor({ host })` returns `'intercept' |
'passthrough' | undefined`, read per request through `claimIngressFor(host)`.

1. **A wildcard claim never originates a decision** (`'*'` is a read permission
   over every host, not a promise about any one of them), exactly as on the
   egress axis: a host claimed only by `'*'` keeps the table / posture answer.
   But once a host IS exactly claimed, a wildcard package is a fellow reader of
   every host and counts: an exact claimant's `passthrough` must not blind it.
   It is asked per host like any other claimant — only its explicit per-host
   `passthrough` clears the way; a missing hook, `'intercept'` or a throw is
   silence, i.e. it needs the bytes.
2. **Only unanimous explicit `'passthrough'` tunnels.** A claimant that answers
   `'intercept'`, returns `undefined`, has no hook at all, or throws keeps the
   host decrypted. Silence is the claim's historical default (decrypt), never a
   blind tunnel: one package needing the bytes must not be blinded by another
   package's switch, and a plugin bug is silence, never a transport change.
3. **The ingress axis only.** `'passthrough'` turns `tunnel` on while the claim
   keeps owning the egress — the blind tunnel still leaves through the operator
   / code / manifest tier. `resolveHost` reports the result as
   `{ tunnel: true, reason: 'claim' }`, which is distinct from a claim blinded
   by a rule (`tunnel: true, reason: 'rule'`) so the console can say which one
   happened.
4. **Precedence does not move.** Loopback and `reject` first; a SPECIFIC row
   still owns the ingress axis in both directions over the hook; a row-less
   claimed host decrypts unless `claimIngress` answers `'passthrough'`; the
   `intercept: 'all'` audit posture does NOT override an explicit
   `'passthrough'` (an explicit statement about this host beats a blanket
   default, the same way a `passthrough` row already does).

The console's claimed-host dialog prints the two passthrough cases differently:
a rule-blinded host in the alert colour ("blinded by a passthrough row"), a
plugin-declared passthrough in the neutral colour with the plugin's own answer
on hover. The same fact is surfaced where the operator writes it: a SPECIFIC
`passthrough` row covering a claimed host raises `claim-ingress-blinded` in
`lintRules`, naming the host(s), so a broad glob row cannot silently blind an
installed gateway without a warning beside the rule. No configuration is
involved: a package written before this revision implements no hook, so it
keeps decrypting exactly as it did.

Shipped in the dev-tree packages: `opencode-gateway` answers `'passthrough'`
when `intercept` is off (the claim exists only to relay verbatim, not to
dispatch), reading its config per request so the console's toggle flips the
answer on the next connection without a reload; `antigravity-gateway` answers
`'passthrough'` unless at least one `modelMappings` row exists or a non-empty
`monitoringModel` is set on its v1internal hosts. Core injects a per-gateway
`captureTraffic` switch (`default: false`) for concrete-host gateways: when
enabled, `claimIngressFor` overrides `'passthrough'` to `'intercept'` and the
proxy interceptor records raw request/response bytes into
`<ocrHome>/plugins/traffic/<pluginId>/` outside the plugin, keeping every
gateway's `ingressFor()` purely about business need and `dissect()` a pure
read-time decoder. The gateways
whose catalog/stub surface always answers something locally (`qoder-gateway`,
`cursor-gateway`, `jetbrains-gateway`) keep the default (decrypt).

Pinned by `resolveHost` hook tests and `claimIngressFor` registry tests in
`backend/tests/proxy/ingress-proxy-claims.test.ts`, the route's per-claim
`outcomes` in `ingress-proxy-resolve-claims-route.test.ts`, and the gateway's
own `ingressFor` suite.

## Revision 6 — the admission cap heals itself

The cap is the transport's only backpressure valve, so it cannot depend on the
runtime delivering any single socket event. It was: `admit()` released a slot
from `socket.once('close' | 'end' | 'error')` and nothing else. The count
therefore drifted upward silently: a live install held 512 slots against ~32
real connections and refused 69% of proxy traffic while the machine was idle,
and each dead entry also held a second descriptor (the MITM hop's loopback peer)
because `splice()` only tore the pair down on `close` and a loopback keepalive
probe never fails. Note what is and is NOT established: the drift is measured,
the exact missing signal is not — the clean-close, abrupt-close and RST shapes
reproduce fine on loopback (`end` fires, `destroy()` sets `destroyed`), so the
design assumes that SOME shape delivers nothing and refuses to depend on any of
them. Three rules, in this order:

1. **Every terminal signal releases** — `close`, `end` and `error` are all
   registered, and a duplicate release is a no-op. `end` is not redundant: Bun
   emits it where it does not emit `close`.
2. **A sweep reconciles the ledger against socket state**, dropping entries the
   runtime already reports as dead — `destroyed`, or `readyState === 'closed'`
   (`INGRESS_PROXY_ADMISSION_SWEEP_MS`, default 10 s). The ledger is a `Map` of
   `{ socket, admittedAt, lastActivityAt }` rather than a `Set`, because
   reconciliation needs its own timestamps.
3. **The cap cannot wedge.** An admission that finds the table full prunes dead
   entries, then retires the longest-silent ones until there is room, oldest
   first (`INGRESS_PROXY_STALE_TUNNEL_MS`, default 120 s), with silence measured
   from the `lastActivityAt` the relay stamps on every chunk. This runs ONLY at
   the cap: an idle tunnel is legitimate (IMAP IDLE keeps quiet ~29 minutes), so
   it is never timed out by policy, only displaced when the alternative is
   refusing a live client. A refusal that survives both passes answers with a
   destroyed socket and one deduplicated log line, so it stays observable rather
   than becoming a mystery hang.

Two consequences are accepted on purpose, both bounded by the cap being full:

- An entry's `lastActivityAt` is stamped by ADMISSION for a plain-HTTP proxied
  request and by every relayed chunk for a tunnel. A plain-HTTP response that
  streams for longer than `INGRESS_PROXY_STALE_TUNNEL_MS` with no further request
  on that socket therefore looks silent and can be the one displaced. The
  alternative — refusing every new exchange, including the client that is
  actually live — is strictly worse, and a CONNECT tunnel (what every HTTPS
  client uses) always stamps per chunk.
- A burst that fills the table with entries admitted in the last
  `INGRESS_PROXY_STALE_TUNNEL_MS` and then dies event-lessly has nothing stale to
  retire yet, so refusals can persist for up to that window. It is bounded by a
  constant, self-clears on the next admission, and logs every reclaim.

The admission slot was only the FIRST leak. A proxied exchange owns a chain of
descriptors — outer CONNECT socket → MITM hop → terminator → inner request →
origin call — and every hop needs its own owner-side bound, because the death of
the hop above it is not always observable:

- **A half-close that never completes is a dead pair.** Bun delivers `end` (not
  `close`) on a CONNECT socket whose client vanished, and `splice` only destroyed
  the peer from a `close` handler, so the hop stayed ESTABLISHED. `splice` now
  schedules a reap when either side half-closes (`INGRESS_PROXY_STALE_TUNNEL_MS`) and
  also tears the pair down on the first chunk written into a socket the runtime
  already reports closed.
- **An in-flight response exchange gets a wall-clock ceiling**
  (`INGRESS_PROXY_MAX_EXCHANGE_MS`, 60 min). On the MITM inner transport a killed
  client delivers NOTHING — no `req` 'aborted', no `res` 'close', no socket
  event, no write error, and `res.socket` still reads `destroyed: false,
  readyState: 'open'` minutes later while the origin keeps producing — so no
  event hook and no state check can find it. It is a ceiling on one exchange,
  not an idle policy (ADR-0020 §2 keeps the idle question with the kernel probe).
  `openOriginCallCount()` exposes the live count, which is what made the leak
  invisible to the operator in the first place.
- **The console can ask.** `getIngressProxyStatus()` (behind `/api/admin/status`)
  now carries `connections` / `originCalls` / `maxConnections`, read LIVE from the
  running handle on every call (`setIngressProxyLiveCounters`) rather than
  snapshotted at boot — the operator compares them against `netstat` while a leak
  is suspected, which is exactly the comparison this revision's investigation had
  to do by hand.

Measured after the three bounds: a client killed mid-stream leaves 0 bytes' worth
of descriptors behind (before: one ESTABLISHED loopback pair per exchange, still
there 12 s later and after the proxy handle was closed).

- **A plain exchange's unit is the EXCHANGE, not the connection.** An
  absolute-form request arrives on a socket the HTTP server owns, and on Bun
  1.3.14 that socket is a keep-alive wrapper with **no probeable handle at all**
  (`_handle === null`, `destroyed` stays `false`, and not one of
  close/end/error/timeout fires when the client process is killed), so a slot
  released on socket-close leaked one per abandoned keep-alive connection —
  measured on a live install: **279 slots held against 13 real sockets** on the
  proxy port, growing ~70/min. The slot now goes back when the exchange ends
  (`res` 'finish'/'close'), and an exchange the client abandons mid-flight —
  where none of `res` 'finish'/'close' or `req` 'close'/'aborted' is delivered —
  is bounded by the same wall clock as its response exchange
  (`INGRESS_PROXY_MAX_EXCHANGE_MS`). A CONNECT tunnel still holds its slot for
  the life of the connection, because there the connection IS the exchange.

A tunnel holding one slot owns a SECOND descriptor (the MITM hop's loopback peer
or the origin dial), so the pair needs an owner-side bound too: `splice()` closes
both halves of a tunnel that has relayed **zero bytes** in either direction for
`INGRESS_PROXY_ABANDONED_TUNNEL_MS` (default 30 s). A working tunnel is never
mistaken for one — a TLS ClientHello or an HTTP request arrives with the first
flight — and a tunnel that HAS spoken keeps the pre-existing bound only (the
kernel keepalive probe, `INGRESS_PROXY_KEEPALIVE_MS`).

Pinned by `backend/tests/proxy/ingress-proxy-admission-cap.test.ts`: a silent
tunnel is closed on both sides; a full table refuses without consuming a slot
and reclaims a stale entry instead of refusing a live client; a tunnel that has
spoken is never reaped while the cap has headroom.

## Revision 5 — a claim owns the EXIT under its hosts

Revision 4 derived the decrypt axis from the claim because *"this host is worth
reading"* is vendor knowledge. The exit under the same host is that same kind of
fact one level down: **this vendor's endpoint is not reachable direct from most
places.** Leaving it to the catch-all made a gateway relay through the outbound
proxy only by coincidence — an operator who set the catch-all to `direct` for
unrelated reasons silently moved every installed gateway off the proxy.

So the same inversion applies to the other axis: **once a package claims a host,
the outbound path under that host is the package's business.** The operator keeps
the last word over the code they installed, but that word is spoken ONCE per
plugin — one switch covering every host it claims — not once per host.

The exit over a CONCRETELY claimed host comes from the claim's ladder, in order:

1. the operator's switch in the plugin's own settings drawer. Core injects an
   `egress: inherit | proxy | direct` enum into the gateway's `configSchema`
   (`inherit` is the untouched default and is never a choice, so an untouched
   switch cannot silence the plugin's own answer), and the value is consumed by
   core rather than handed to the package as a new capability;
2. the gateway's own code — `egressFor({ host })`, evaluated per request, so it
   may answer host by host and change its mind;
3. the manifest's declared default (`PluginPart.egress`, in `parts[]` or the
   flat single-part shorthand);
4. nothing said ⇒ the rule table decides exactly as before: a matching specific
   row, else the catch-all, else `direct`.

Deliberately OUTSIDE the ladder:

- **`reject` is an admission verdict, not an egress.** Permission to read a host is
  never permission to reach it, so no claim opinion un-blocks a reject row.
- **loopback** stays `direct` + blind tunnel (cycle safety).
- **`proxy.enabled` is the operator's last gate, and the ladder cannot open it.**
  A ladder answer of `proxy` names a side, not an exit: it resolves through the
  SAME outbound endpoint as a table row (`egressEndpointUrl()`), so a machine with
  no outbound proxy configured has nowhere to send it. That case is a REFUSAL,
  never a fallback (amended 2026-11-30):

  - `resolveDialEgress(host)` is the ONE place that compares "the route says proxy"
    against "an endpoint exists", and it answers `blocked` when they disagree.
    Every dialing path (h1 direct/proxied, h2 sessions, blind tunnels, the
    client-gateway relay) refuses with `EGRESS_UNAVAILABLE_MESSAGE` — 502,
    naming the fix. Before this, each path asked the two questions separately and
    silently answered DIRECT, which sent a host the operator had declared
    must-be-proxied out over the machine's own address with no log, no ledger
    row and no console warning.
  - `claim-proxy-without-proxy` reports the condition at the source
    (rules lint → console banner + boot warning), because a claim is not a table
    row and the row-level `proxy-rule-without-proxy` can never see it.
  - SETTING the plugin's switch to `proxy` while no outbound proxy is
    configured is REJECTED at the console route, before anything is written. The
    switch is the operator's own declaration, so the contradictory save is the
    moment to tell them — not the first broken request. Only a TRANSITION is
    refused: a config already on disk (a hand edit, an older install, a proxy
    that was on when it was saved) stays editable, and still refuses at dial
    time, because refusing to start would cost the whole gateway for one bad
    field.
- **`ingress` never follows the ladder.** A specific row's `ingress` is still
  read verbatim — the claim owns the connection, never the operator's right to blind a
  host — and the console prints the per-host `tunnel` so a `passthrough` row
  that blinds a claiming gateway is visible instead of implied.

What keeps the ladder from becoming a second configuration plane:

- **It names an EGRESS, never an address.** `proxy` resolves through
  `egressEndpointUrl()` exactly like any `proxy` row (§4) — the operator's
  `proxy.enabled` + `proxy.url` / mihomo endpoint. A package cannot point the
  machine's traffic anywhere it chose.
- **Its reach is exactly the claim set.** The lookup is an exact lowercase host
  match, never a glob. A **wildcard claim (`'*'`, ADR-0026) may not carry a
  declaration at all** — the manifest validator refuses the combination,
  because `'*'` is not a host and such a declaration would pin the egress of
  every host the machine reaches. A wildcard gateway never votes, and two
  gateways answering one host *oppositely* yield silence, not a load-order
  winner: which package happened to load first is not an operator decision.
- **The table keeps the ingress axis and every unclaimed host.** Over a claimed
  host a row's `egress` is inert, so `lintRules` reports `claim-owns-egress` on
  every explicit-`egress` row whose value the claim overrides (`reject` rows and
  the catch-all are exempt — there is no path to shadow, and `*` still routes
  every host nothing claims).
- **The same switch reaches model-service packages (amended 2026-12).** A
  package that owns no host still owns the side its own wire dials, and a plugin
  that spawns a vendor daemon cannot be steered by `proxy.includes` at all — the
  child holds the socket. Core therefore injects the identical
  `egress: inherit | proxy | direct` row into every package with an ownable
  claim (a concrete host, or a model-service with at least one wire), and the
  package hands the value back through the one egress seam
  (`host.fetch` / `host.egressProxyFor`'s optional `egress`; ADR-0022 owns the
  resolver ladder). The ladder's precedence is unchanged and so is its meaning:
  `inherit` is "no opinion", `proxy` names the operator's endpoint, `direct`
  needs none, and loopback stays direct in every state.

Two consequences are load-bearing for the one-truth property of the resolver:

- `resolveHost` stays pure: the caller injects `ResolveOptions.claimEgress`, a
  CALLBACK rather than a snapshot, because the tier that answers may be the
  plugin's code running for THIS request. The console's dry-run preview injects
  the same callback (`/api/admin/proxy/ingress/rules/resolve`), and
  `RuleDecision.egressClaim: 'operator' | 'code' | 'manifest'` records which
  tier decided — including when the row happens to name the same side, because
  "the claim owns this exit" is the truth either way.
- `isProxyRouted` keeps "an empty table means the historical `direct`" ONLY
  where the table is what decided. A claim's egress is not a table row, so an empty
  table must not swallow it — otherwise the relay goes direct while every
  preview of the same host reads `proxy`, the same preview/reality split from
  the other side.

The console's claims dialog is therefore READ-ONLY for hosts: each claimed
host's exit comes from the same resolver call (`claimSources[].outcomes`), and
the operator's overrule is the plugin-level switch — in the plugin's settings
drawer, and since Revision 8 also on the dialog's own plugin band header
(writing the same config field). There is deliberately no control that writes
rule rows: a row meaning "the claim owns it" would be a second truth, and an
uninstalled plugin would leave residue behind it.

`docs/adr/0017-client-gateway-plugins.md` §1 owns the claim contract itself; the
side is the one transport fact that contract now carries. Everything else about
transport remains core's (ADR-0017: `relayUpstream` is the only dial path).

## Revision 4 — interception is DECIDED (the claims posture)

Revisions 1–3 all kept one unexamined premise: **interception is the default**,
and the table's job is to spell out exceptions. A machine-level traffic census
(25 proxied hosts, 5 of which the gateway actually needs to read) made the cost
of that premise visible: ~92% of decrypted bytes were decrypted for no reason,
and the collateral damage is not theoretical —

- IDEA keeps its OWN per-host trust store (`<config>/ssl/cacerts`) next to the
  JBR cacerts we can patch, so `analytics.services.jetbrains.com.cn` popped
  "untrusted server certificate: OmniCellRouter Forward Proxy CA";
- `github.com` was MITM'd, answered 502, and the IDE's Junie ACP 215 MB binary
  download looped forever;
- every interceptor bug became a machine-wide TLS incident, papered over by
  `connect (mitm setup failed, blind tunnel fallback)`.

The premise is now inverted. **A host is decrypted when something DECLARES it,
not because nothing forbade it.** `IngressProxyConfig.intercept` names the two
postures:

```yaml
ingressProxy:
  intercept: claims   # default
  rules:
    - { match: "*", ingress: passthrough, egress: proxy }
```

`resolveHost` resolves in this order (it stays a pure function — the caller
passes the claim set in, so the module never imports the plugin registry):

1. **loopback** → `direct` + blind tunnel (unchanged invariant);
2. **a SPECIFIC matching row** (`match !== '*'`) → that row's `ingress`
   verbatim, and a `reject` verdict always applies; its `egress` is the row's
   only when no claim spoke for this host (Revision 5);
3. **the host is CLAIMED** by a live client-gateway plugin (`listGatewayHosts()`,
   ADR-0017) → decrypted, `reason: 'claim'`, on the claim's own ladder
   (Revision 5) or — with no opinion from it — the catch-all's;
4. **`intercept: 'all'`** → the catch-all's `egress`, decrypted (audit mode);
5. **otherwise** → the catch-all's `egress`, blind tunnel.

Consequences of that order, stated plainly because each one is a decision:

- **The catch-all row's `ingress` is a DEFAULT POSTURE, not a blanket order.**
  Under `claims`, `{ match: '*', ingress: intercept }` decrypts nothing a plugin
  does not claim — the row reads stronger than it acts, so `lintRules` reports
  `catch-all-intercepts` (only when the posture is `claims`). The fresh-install
  seed is `{ match: '*', ingress: passthrough, egress: auto }` (Revision 9).
- **`reject` is unchanged.** A catch-all `reject` is still an admission gate for
  every host it covers, and no claim un-blocks it — a claim is permission to
  read, never permission to reach. Write a specific row above it for the
  exception.
- **`egress` is untouched by the POSTURE.** The posture touches exactly one
  axis; a `proxy` row is still `proxy`, and every transit connection keeps calling the
  same resolver. (Revision 5 moves a CLAIMED host's exit from the row to the
  claim's ladder; the table still decides every host nothing claims.)
- **`reason` gains `claim`.** The ledger and the console probe can now say "this
  was decrypted because a plugin declared it", instead of implying the operator
  wrote a row.

### Why the claim set is not a second table

The rejected design is `ingressProxy.decryptRules: [...]` — an operator list of
"decrypt these". It is the wrong shape for three reasons:

- **The entries are derived, not chosen.** `listGatewayHosts()` is a projection
  of what is installed and enabled. A hand-maintained copy would be a second
  truth that drifts on every plugin install (this repo's own manifest drift — a
  host in `AUTHORITIES` but not in `plugin.json` — is the same failure one level
  down);
- **the decision already exists at the moment it is needed.** A host is claimed
  precisely because a plugin must READ it; "decrypt exactly what something is
  reading" is a derivation, and any operator list restating it can only be too
  narrow (a silent no-op) or too wide (the very exposure this revision removes);
- **a second table doubles the reading for one host** — the same objection §1
  and the Non-goals raise against `decryptRules`. Revising the DEFAULT satisfies
  the capability without a second surface: the operator still has the row table
  for exceptions in BOTH directions (a specific `intercept` row adds a host, a
  specific `passthrough`/`reject` row takes one away).

Operators are not left without the audit posture: `intercept: 'all'` restores
machine-wide decryption, and it is deliberately a VISIBLE switch — a boot WARN,
a warn-toned banner in the rule card while it is on, and a red note in the
tightening flow. A standing machine-wide TLS interception must never live only
in a YAML value.

### Old installs are not migrated silently

An install that predates this revision carries `{ match: '*', ingress:
intercept, egress: proxy }`. Under the new posture that row decrypts nothing
extra, so the safe direction is already in force — but the file now says
something it does not do. The console reports `catch-all-intercepts` and offers
`POST /api/admin/proxy/ingress/tighten`, which rewrites the catch-all to
`ingress: passthrough` (keeping its `egress`), sets `intercept: claims` and goes
through the normal config save (hot-applied, no restart). Nothing rewrites the
operator's file on boot; the button IS the consent.

The rewrite is narrow by contract: it touches the catch-all's `ingress` and the
posture, and nothing else — specific `intercept` rows keep decrypting (they are
the operator's own exceptions), every other row is written back verbatim, and a
second click is a no-op rather than a re-write. The button is a one-shot
migration affordance rather than a standing control: it renders inside the
`catch-all-intercepts` finding and disappears with it — a table that is already
tight has nothing to tighten, and a permanently greyed button would be noise.

## Revision 2 — the two-field `{ ingress, egress }` row

The single-word enum below was itself an intermediate: it packed the two axes
back into one token, and an operator moving between the console and the config
file had to keep a mental mapping (`intercept + proxy ✓` ↔ `proxy-passthrough`).
The row shape is now two SINGLE-AXIS fields — the console's per-row controls and
the YAML rows are word-for-word the same vocabulary:

```yaml
ingressProxy:
  rules:
    - { match: "ads.example.com",  ingress: reject,      egress: direct }
    - { match: "*.pinned.example", ingress: passthrough, egress: proxy }
    - { match: "*.internal.com",   ingress: passthrough, egress: direct }
    - { match: "*",                ingress: intercept,   egress: proxy }
```

- `ingress: intercept | passthrough | reject` — what happens at ingress:
  intercepted and decrypted (the default posture), blind-tunneled, or 403 on
  admission;
- `egress: direct | proxy` — where the admitted bytes exit: straight out of this
  machine, or through the outbound proxy on the Proxy page.

A `reject` row must carry `egress: direct`; `reject` + `egress: proxy` is the
ONE invalid combination — linted (`invalid-rule`, position-preserving), never
silently remapped. `ForwardProxyRule` carries both fields; the runtime
`RuleDecision` is UNCHANGED (`{ action: 'direct'|'proxy'|'reject', tunnel,
… }`, derived from `ingress`/`egress`), so every transit connection is untouched.
This revision was itself shipped WITH a translation of the two earlier
spellings; **Revision 3 removes it** — see below. Wherever the prose in this ADR
names a `-passthrough` word, read `ingress: passthrough` + the matching `egress`.

## Revision 3 — one spelling, no translation

The translations of Revision 1's `{ action }` matrix and the original
`{ action, tunnel }` pair are GONE, together with the folding of the pre-ADR-0018
section keys (`viaOutboundProxy` / `bypassHosts` / `mitmHosts`). Keeping a second
reader alive is the worst of both worlds: it preserves a vocabulary the console
cannot render, it makes every future row-shape change a three-way merge, and it
hides the fact that the file needs rewriting.

What happens instead, in ONE place each:

- a row without `ingress` + `egress` is an **invalid row** — position-preserving,
  reported by `lintRules` (`invalid-rule`), never reinterpreted;
- a section key the schema does not declare is **dropped** in
  `resolveIngressProxyConfig` (never folded, never re-persisted on the next
  console save). An upgrading install therefore starts from the shipped default
  table and writes the rows it wants, in the one spelling that exists.

`normalizeRuleTable` is the whole contract: an explicit `rules` array (even an
empty one) wins, otherwise the shipped default applies.

## Revision 1 — the single-word action enum

The original decision spelled a row as `{ action, tunnel? }` — two fields where
`tunnel` named the MECHANISM (blind tunneling) instead of the EFFECT (no
interception), and sat on a different axis than the three `action` values. The
five possible outcomes are a closed set, so the vocabulary now IS the matrix:

```yaml
ingressProxy:
  rules:
    - { match: "ads.example.com", action: reject }
    - { match: "*.pinned.example", action: proxy-passthrough }
    - { match: "*.internal.com",  action: direct-passthrough }
    - { match: "*",               action: proxy }
```

| action | exit | intercepted? |
|---|---|---|
| `direct` | direct | yes (the default posture) |
| `direct-passthrough` | direct | no — blind tunnel |
| `proxy` | outbound proxy | yes (the default posture) |
| `proxy-passthrough` | outbound proxy | no — blind tunnel |
| `reject` | none — 403 on admission | — |

The base word is the EXIT, the `-passthrough` suffix is the interception
opt-out, and the plain forms stay the default posture — so an existing row
without the suffix keeps its exact original meaning. `ForwardProxyRule` loses
the `tunnel` field; the runtime `RuleDecision` keeps the derived
`{ action: 'direct'|'proxy'|'reject', tunnel: boolean }` shape (exit +
intercepted) so every transit connection is unchanged. (The `{ action, tunnel }`
translation this revision shipped was itself removed by Revision 3 — a row in
that spelling is now an invalid row, reported and never reinterpreted.)
Wherever the prose below says `tunnel: true`, read the `-passthrough`
spelling.

## Decision (original two-field spelling, superseded by the Revisions above)

### 1. ONE ordered table, one row per host outcome

The examples in this section keep their historical spelling so the two Revisions
read as history; today's rows are the `{ ingress, egress }` pair shown there.

```yaml
ingressProxy:
  rules:
    - { match: "ads.example.com", action: reject }
    - { match: "*.pinned.example", action: proxy-passthrough }
    - { match: "*.internal.com",  action: direct-passthrough }
    - { match: "*",               action: proxy }
```

`match` is a glob over the **bare hostname** (`*` crosses dots, so
`*.internal.com` does NOT cover `internal.com` itself — list both). Ports are not
matched: a CONNECT target is stripped to its host before resolution.
`action` is one of five values — the five possible outcomes ARE the vocabulary:

| action | exit | intercepted? |
|---|---|---|
| `direct` | direct | yes (the default posture) |
| `direct-passthrough` | direct | no — blind tunnel |
| `proxy` | outbound proxy — `proxy.enabled` + the effective endpoint (ADR-0022) | yes (the default posture) |
| `proxy-passthrough` | outbound proxy — `proxy.enabled` + the effective endpoint (ADR-0022) | no — blind tunnel |
| `reject` | none — 403, answered on admission | — |

The base word is the EXIT; the `-passthrough` suffix opts out of interception:
the bytes are still sent to that exit, but nothing is decrypted. (Historical
note: this ADR originally spelled the opt-out as an optional `tunnel: true`
flag, then as a `-passthrough` suffix; both are gone. Only
`{ ingress, egress }` parses — see Revision 3.)

**Order IS the semantics.** There is no specificity ranking (`*.foo.com` vs
`foo.*` has no defensible ordering) and no category precedence (`direct` over
`proxy` would be an arbitrary convention nobody can read off the table). The
first matching rule wins, and the console reports WHICH rule won.

**Why one table and not two.** The two questions are genuinely independent
("intercept this but send it direct", "tunnel this but send it through the
proxy"), but only one of them has a real default: interception. So the EXIT is
mandatory (every host needs an exit, or a refusal) and the no-intercept
exception is simply absent on the overwhelming majority of rows (`ingress`
carries it). Splitting
them into `egressRules` + `decryptRules` made the operator read two ordered lists
to answer one question about one host, and put a mechanism word ("decrypt") on
the config surface. This ADR therefore also retires the intermediate two-table
spelling: `egressRules` / `decryptRules` are dropped on load.

### 2. Invariants no rule can override

- **Loopback is always `direct` + blind-tunneled.** `isLoopbackHost` is consulted
  before the table: proxying or intercepting a loopback target risks a cycle
  (ingress-proxy → outbound proxy → forward-proxy) and breaks local dev. A
  loopback `reject` is unspellable — deliberate. Loopback always resolves to
  `ingress: passthrough` + `egress: direct`, no matter what the table says.
- **An unmatched host is `direct` + intercepted.** A `reject` fallback would turn
  one missing rule into a total outage on the machine's traffic valve.
  *(Superseded by Revision 4: an unmatched host keeps the fallback's `egress`
  but is blind-tunneled unless it is claimed or `intercept: 'all'` is on. The
  `reject` half of this invariant still holds.)*

### 3. `reject` is an ADMISSION gate, checked before interception

A rejected host is answered 403 **before** any tunnel is opened and before a
certificate is minted, on all three transports: CONNECT (raw socket 403, no `200
Connection Established`), plain-HTTP absolute-URI, and the MITM inner server (the
inner `Host` can differ from the CONNECT target). The decision lands in the
access-log ledger (`connect (rejected by rule)` / `rejected by rule`), so a
refusal is observable, not a mystery hang.

#### 3a. The CONNECT authority is the interception identity and the port default

Admission and interception both read the CONNECT authority, never a guess:

- **Identity.** A ClientHello WITHOUT SNI is still intercepted, with the
  certificate minted for the CONNECT authority. Falling back to a blind tunnel
  there made interception optional for the client — omitting one extension was
  enough to opt out — and an IP-literal target can never send SNI at all
  (RFC 6066). Only a non-TLS stream (SSH, IMAPS, a bespoke protocol) or a hello
  that never completes takes the blind-tunnel path, and the ledger note says
  which (`connect (not tls, blind tunnel)` / `connect (hello incomplete, blind
  tunnel)`).
- **Port.** The intercepted request's upstream port is, in order: an explicit
  `Host`/`:authority` port > the CONNECT authority's port > 443. The CONNECT
  port rides from admission into the inner request as per-connection state
  (`MitmTarget`), because HTTPS clients routinely omit the port from the request
  head; re-deriving it with a hardcoded 443 default silently forwarded
  `CONNECT host:8443` + `Host: host` to 443.

#### 3b. The connection cap is self-healing, never event-only

`maxConnections` is enforced at admission and its ledger releases on every
terminal signal, reconciles against socket state on a sweep, and reclaims dead
or silent entries instead of wedging shut. *(Added by Revision 6 — the rules and
their evidence live there.)*

### 4. `action: proxy` is host-scoped and final

The `action` resolves the proxy URL through `egressEndpointUrl()` —
`proxy.enabled` plus the effective outbound endpoint (ADR-0022): `proxy.url`
in `manual` mode, the credentialed loopback mixed-port URL when
`proxy.mode` is `mihomo` (ADR-0022 sealing amendment). It deliberately does
**not** consult
`proxy.includes` / `proxy.excludes`: those lists answer "which provider/model",
and letting a provider-scoped list downgrade a host-scoped decision to direct is
exactly the silent lie this table exists to remove.

`proxy` while `proxy.enabled !== true` is a REFUSAL, not a fallback (amended
2026-11-30): `resolveDialEgress` answers `blocked` and every dialing path answers
502 with `EGRESS_UNAVAILABLE_MESSAGE`. Because the table would otherwise display
a lie, that combination is surfaced twice: a boot warning and a console banner.

### 5. Scope: traffic this gateway handles for a client

Every transit connection consults the table: `forwardTo` (plain-proxy + intercepted h1),
`tunnel` (blind tunnels), the `Upgrade:` relay, `forwardH2` (intercepted h2
upstream), and the client-gateway relay (`relayUpstream`, ADR-0017 §3 — the
same admission gate and egress, because a gateway that dialed an origin itself
would silently bypass both). The gateway's own upstream
calls keep their provider/model-scoped `proxy:` policy (`providers/*`,
`systemone/native`, catalog sync via `proxiedFetch`) — a `reject` rule can never
silence inference, and the two vocabularies never collide.

**Both axes now ENFORCE a demanded proxy the same way (amended 2026-12).** The
host axle has always answered `blocked` → 502/refuse when a row asked for the
proxy and no usable endpoint exists. The provider axle used to collapse the same
case (`no-endpoint`) into a plain direct `fetch` — a silent leak of the
operator's real address on traffic they explicitly included. `proxiedFetch` now
throws `OUTBOUND_REFUSED_MESSAGE` (502) for `no-endpoint`, including when
`proxy.enabled` is off while an include still names the caller; `disabled` with
no matching include stays an honest direct dial. A `forwardPlainViaProxy` whose
endpoint cannot be parsed also answers 502 instead of dialing direct. The rule
is one sentence on both axes: **a demand for the proxy never degrades to
direct** — the failure is loud, the operator's address is never exposed.

A refusal is a GATEWAY-CONFIG verdict, not an upstream fact, and the whole
observation chain has to say so or the operator debugs the wrong thing
(amended 2026-12):

- **It never cools a healthy model.** `OutboundEgressRefusedError` carries
  `status: 502`, so without its own branch `ErrorClassifier` would classify it as
  a counted gateway failure and a mistyped `proxy.url` would trip the breaker on
  a provider that was fine. It is recognized by CLASS (`code ===
  'outbound_egress_refused'`, never by message wording), answers
  `shouldTripBreaker: false` / `isInPlaceRetriable: false` (the verdict comes from
  config, so a retry cannot change it) and keeps `isRetriable: true` — an include
  is provider/model-scoped, so failover to a sibling is legitimate.
- **The probe reports the REFUSAL, not a dead host.** `ProbeResult.egress` is the
  side that was dialed, and a refusal dialed nothing: `no-endpoint` resolves to
  `direct` in the verdict, so reading `egress` alone would claim a direct dial
  that never happened. `egressRefused: true` rides beside it and the hint code is
  `egressRefused` — a configuration sentence ("outbound proxy not configured")
  instead of `unreachable`, which would send the operator to check DNS and
  firewall while the fix is on the proxy page.

Consequence of the placement: the table lives under `ingressProxy.` and therefore
governs forward-proxy/relay traffic. Host-based egress for the gateway's own
infrastructure calls is explicitly out of scope; covering those would require
promoting the table to a top-level `egress:` section and retiring
`proxy.includes/excludes` in the same move.

### 6. No migration surface — retired keys are dropped, not folded

Superseded by Revision 3. The pre-ADR-0018 keys (`viaOutboundProxy`,
`bypassHosts`, `mitmHosts`, plus the intermediate `egressRules` /
`decryptRules`) are not part of the schema and are dropped by
`resolveIngressProxyConfig`; nothing is folded and nothing is warned about per
key, because a tombstone that keeps reading a dead surface is not a migration,
it is a second implementation.

An install that still carries them therefore lands on the shipped default table
(`* → intercept + proxy`) and rewrites its rows:

| old surface | row that reproduces it |
|---|---|
| `bypassHosts: [<host>]` | `{ match: <host>, ingress: passthrough, egress: direct }` |
| `bypassHosts: [{ host: <host>, viaProxy: true }]` | `{ match: <host>, ingress: passthrough, egress: proxy }` |
| `viaOutboundProxy: true` | the catch-all row's `egress: proxy` |

No schema bump: the disk schema never declared these keys on the v1 side either,
so dropping them is a shrink, not a version change. The fresh-install template
seeds `enabled: false` + `rules: [{ match: '*', ingress: passthrough, egress:
proxy }]` (Revision 4 — the seed used to intercept everything) — one catch-all:
blind-tunnel everything, exit through the outbound proxy, and decrypt only what a
gateway plugin claims. The listener is the master gate, so the seed routes
nothing until the operator turns the proxy on. `reject` is never seeded.

One retired key is the deliberate EXCEPTION to "never warned about" (ADR-0008
§3, amended 2026-12): `ingressProxy.requireCredential`, whose removal is a v9→v10
config step that strips it and emits a one-shot warning. Its absence is not a
shrink of an unused surface — it turned a credential-gated listener into one that
authenticates nobody — so the operator must learn it rather than discover it. The
v10 layout adds no disk path (the key is removed, not replaced).

### 7. The console is part of the contract

An ordered table is only readable if you can ask it a question, so
`POST /api/admin/proxy/ingress/rules/resolve` returns, for the UNSAVED table:

- `warnings` — lint codes (`invalid-rule`, `unreachable-rule`, `no-catch-all`,
  `catch-all-intercepts`, `proxy-rule-without-proxy`) carrying the index of the
  row the operator typed; the console renders the wording through i18n, the
  backend owns the rule;
- `decision` — `{ action, tunnel, reason, ruleIndex, match }` for a probe host
  (`action` is the EXIT — direct / proxy / reject — and `tunnel` says whether it
  is blind), produced by the SAME `resolveHost` the proxy routes call. Since
  Revision 4 the response also carries `intercept` (the live posture or the
  UNSAVED one from the request body), `claimed` (the live claim set) and
  `claimSources` (the same set grouped per plugin — the console's "who decrypts
  this host" answer, each entry carrying the sides its claims ask for (Revision 5)
  plus the per-host `outcomes` the dialog prints, each with the `egressClaim`
  tier that decided), because those now decide `tunnel` for
  every host no specific row names — a preview that omitted them would answer a
  different question than the proxy does.

The console speaks the row's OWN two fields and nothing else: one dropdown for
`ingress` (Intercept / Passthrough / Reject), one toggle for `egress`
(direct / proxy), and the probe renders its answer with the same two labels —
so "UI vocabulary" is not a separate vocabulary, it is the schema. The mirror is
parity-checked by `ingress-proxy-console-vocabulary-parity.test.ts` against the
backend's runtime value lists (`RULE_INGRESSES`, `RULE_EGRESSES`,
`RULE_WARNING_CODES`), and a lint code the console has no sentence for is a
typecheck failure, not a fall-through to the wrong sentence.

New rows are inserted BEFORE the catch-all and inherit its `egress`
— appended after it they would never match, which reads as "the feature is
broken" rather than "you put it in the wrong place". Reordering is ↑↓ buttons,
not drag: the list lives in a scrolling container and must stay
keyboard-reachable.

The OS proxy integration (`global-proxy.ts`) derives its bypass list from the
table: literal (non-glob) `egress: direct` rows are exactly the hosts that
should not be sent to the proxy at all. `proxy` rows must reach the proxy,
`reject` rows must reach it to be refused — so `reject` is excluded from the
bypass list even though its `egress` is `direct`. This also
fixes an old inconsistency — `bypassHosts` used to be written into the OS
bypass list even when its egress was "via proxy".

> **Amendment — Global Proxy has ONE OCR target: the inbound ingress proxy.**
> The earlier System Proxy / two-target model is retired and replaced by a
> dedicated Global Proxy surface (`global-proxy.ts`, `/proxy/global`, the first
> item in the Proxy group). It captures the machine-wide OS proxy through the
> system-proxy mode and points it only at the inbound ingress proxy, the single
> machine-wide entry: any application on the machine that honours the OS proxy
> traverses the ingress rule table and follows each row's `egress` decision, so
> those applications ride the outbound proxy through the same policy instead of
> reaching the outbound core's mixed port directly. The console, the setup
> wizard and the PAC document all advertise the ingress proxy; the outbound
> core's mixed port is never offered as a system-proxy, PAC or OS target, and
> its generated config carries an authentication credential derived from the
> controller secret so uncredentialed direct access is refused (ADR-0022). The
> bypass list is therefore one list: loopback plus the literal `egress: direct`
> rows.
> The dedicated Global Proxy page (`/proxy/global`) opens with an explicit
> capture-mode chooser — System proxy or TUN — and both modes feed the same
> ingress rule table. TUN capture is implemented as a capture layer owned by
> the outbound core (ADR-0022): the generated core config enables the TUN
> device with automatic routing and DNS hijack into fake-ip space, sends
> captured TCP traffic to the ingress proxy, rejects UDP/443 so QUIC clients
> fall back to TCP, and sniffs HTTP/TLS for host resolution. The ingress proxy
> is an HTTP proxy (CONNECT for TLS), so non-HTTP UDP and protocols that
> require UDP are out of scope. Because TUN captures machine traffic, direct
> egress from the ingress itself would loop back into TUN: while TUN is active
> the core exposes a sealed loopback-only HTTP listener with a credential
> derived from its controller secret, the first generated rule sends that
> listener straight to DIRECT, and the ingress proxy's `direct` dial path uses
> that listener as a pass-through instead of dialing the destination bare.
> TUN activation is a machine-wide ownership: it requires a core spawned by
> the gateway (an adopted operator core is refused, never reloaded with TUN,
> so gateway exit cannot leave the machine captured), the mode is mutually
> exclusive with the OS system-proxy mode (enabling TUN clears the OS proxy —
> whoever wrote it — once capture is confirmed on, Revision 11; enabling
> system proxy or clearing exits TUN),
> and the marker `<ocrHome>/ingress-proxy/tun.json` (platform, ingress port,
> direct bypass port and listener name) drives crash/boot/ingress-ready
> recovery. Activation is confirmed from the core controller reporting TUN
> enabled, not from health alone; a failed activation rolls the core back to
> its normal config and clears the marker. Availability is probed from the
> platform, the core binary, privileges (administrator / root; Linux also
> needs `/dev/net/tun`): `GET /api/admin/proxy/global` reports
> `tun: { available, reason?, elevation, active, configured, selected, restoring, ingressPort?, directPort? }`
> and includes `'tun'` in `availableModes` only when available. `selected` is
> the operator's chosen capture mode: it is persisted in
> `<ocrHome>/ingress-proxy/global-proxy-mode.json` independently of the
> `tun.json` marker, so a boot that cannot restore TUN (declined consent,
> unavailable TUN, failed start) clears the fail-closed marker while
> `selected` stays true. The console then shows a warning strip on every page
> except Global Proxy pointing back to the page, whose TUN card opens selected
> with the enable action; an explicit Global Proxy exit or a switch to the
> system proxy clears or replaces the record. `restoring` is true while an
> automatic boot resume or watchdog heal is in flight — typically waiting on
> the OS consent dialog (during which `enableTunCapture` defers writing
> `tun.json` via `onBeforeTunActivate` until consent is granted, right before
> the core starts) — so `selected && !active` is not read as a finished
> failure: the console shows the restore as in progress instead of "not
> started" qualifiers, and suppresses the enable action until the attempt
> resolves. The same three booleans (`selected`, `active`, `restoring`) also
> ride on `GET /api/admin/status` (`globalProxy.tun`) from pure in-memory /
> cached reads so the console-wide strip never polls `/api/admin/proxy/global`
> or spawns OS proxy subprocesses. `POST
> /api/admin/proxy/global/enable` with `{ mode: 'tun' }` answers precondition
> refusals as 409 (`ingress-not-running`, `platform-unsupported`,
> `binary-missing`, `privilege-required`, `driver-missing`,
> `system-proxy-clear-failed`, `port-alloc-failed`, and `tun-conflict` with a
> `detail` naming the device, Revision 11) and activation failures as 500
> (`tun-start-failed`, `core-start-failed`); an unknown mode is 400
> `invalid-mode`. The console renders the concrete reason and never implies
> TUN is active unless the backend reports it active.
> The dedicated Global Proxy page (`/proxy/global`) is the only surface that
> enables or clears the OS pointer; every other surface keeps status, copy
> and clear and links to that page. The snapshot slot stays SINGLE and always
> holds the PRE-OCR state: the first enable records it and re-enabling only
> refreshes, without re-reading the OS (whose values at that moment are ours);
> repointing after an ingress port change rewrites the pointer while keeping
> the pre-OCR payload. Clearing exits Global Proxy by wiping the OS proxy
> settings rather than replaying the snapshot (2026-12 amendment, ADR-0022).
> Snapshots left by the retired System Proxy module
> (`system-proxy.json`) are read as migration input; one whose OS pointer still
> targets the retired Clash mixed port is restored at sidecar start-up instead
> of being retargeted, because that port is now sealed. Enabling is gated on
> the ingress proxy being enabled and running — pointing the OS at a dead port
> is one click from a dead network. TUN capture follows the same gate and the
> ownership, activation-verification and rollback rules above.

> **Amendment (2026-12) — TUN capture must survive, and must not leak into the
> other mode.** Activation reuses the persisted capture ports whenever they
> still bind, so the marker never points at a listener the core does not own;
> enabling against a healthy owned core hot-reloads it (`PUT /configs`) instead
> of killing and restarting the core, and only a missing or dead core is
> spawned. Deactivation is confirmed by reading the controller's TUN state
> back (a `204` on the patch is not proof), retries the read-back, and when the
> controller is wedged or ignores the patch, force-stops the gateway-owned core
> (never an operator-owned one) before accepting that TUN is off. A runtime
> watchdog probes the marker and controller state every five seconds and never
> rejects (an unhandled rejection could take the gateway down): a healthy owned
> core that lost TUN is healed by hot reload, falling back to a controlled
> restart, with exponential backoff and at most three consecutive attempts
> before the marker is rolled back and cleared. If the ingress proxy stops
> while capture may still be live (or failed with no retry scheduled), the
> watchdog disarms capture immediately instead of leaving the machine routed
> into a dead port; resume and each heal re-validate persisted ports and
> allocate fresh ones when another process now holds an old loopback port.
> A lost marker with a residual TUN config is cleaned by the same tick. The
> watchdog is serialized with, and paused during, an explicit core stop/exit so
> a queued heal can never re-arm TUN after the operator's stop.
> Mutual exclusion clears the other mode's residue in both directions: before
> enabling TUN the gateway-owned OS proxy snapshot and pointer are cleared
> (refusing with `system-proxy-clear-failed` if the pointer still targets the
> ingress after the clear), and exiting TUN clears runtime TUN and scrubs the
> generated core config even when no marker remains, because a generated
> config that still carries TUN would resurrect capture on the next reconcile.
> Stopping the core (`POST /api/admin/proxy/mihomo/stop`) clears the marker and
> scrubs TUN from the generated config as part of the stop, and an
> operator-owned core is refused and left untouched.

## Consequences

- Two concepts replace four mechanisms: per host, "where do the bytes go" and "is
  this connection intercepted", answered by one row in one ordered list.
- The MITM-side egress hole is closed: an intercepted host can be direct, proxied,
  or rejected independently of every other host.
- Refusal becomes expressible, and observable in the ledger.
- `h2-forward` and the h1 forwarder can no longer disagree about egress (both
  call `resolveDialEgress`).
- The page's three-part egress UI (global switch + per-row checkbox + a
  provider-scoped list reached through a hostname) and its separate MITM
  allow-list collapse into one rule card.
- `mitmHosts` users lose the opt-in allow-list mode; since Revision 4 the
  allow-list posture IS the default (a `passthrough` catch-all plus the plugin
  claim set), and `intercept: 'all'` is the explicit way back to full capture.
- Decryption follows capability: installing a client-gateway plugin is the act
  that grants it interception, and uninstalling it revokes that grant on the next
  request (the claim set is read live, never cached).
- A config that sets `proxy.includes` and expects it to gate transit traffic now
  sees the rule table win. That is the intended correction, and it is why `proxy`
  resolves through `egressEndpointUrl()`.

## Non-goals

- **A second table for the interception axis.** Rejected in §1 — it doubles the
  reading for one host and promotes a default into a mechanism.
- **Reordering `proxy.includes` / `proxy.excludes` into a third table.** Those
  lists match `provider/modelId` (with three interpretations of one string: bare
  provider, bare model id, substring), not hosts; a shared `match` field name
  would invite confusion. They also have no third representation fighting them,
  which is what forced this ADR. If that surface ever needs the same treatment it
  gets its own ADR — including the wart that the include list is a MODEL
  allowlist, so an unlisted caller (catalog sync, logo fetch, probes) is always
  direct and an empty list proxies nothing (ADR-0022 amendment).
- **CIDR / IP-range matching.** `globMatch` is a string glob; `10.0.0.0/8` does
  not mean anything. IPv4/IPv6 literals match as plain strings.
- **Port-scoped rules.** Rules match the bare hostname.
- **Overriding loopback.** No rule can proxy, reject, or intercept a loopback
  target.
- **Per-rule metadata** (labels, notes, hit counters). This is a routing table,
  not an inventory.

## Amendment (2027-01-02) — a proxied host may be steered by `proxy.hostRules`

The ingress table still decides only whether a host uses the outbound proxy.
Once that choice is proxy (including `auto` when an endpoint exists, and a
forced TCP `forward.tcp=proxy` dial), `proxy.hostRules` may send that hostname
direct or to a named endpoint / proxy group (ADR-0022). UDP forwarding is
unchanged and stays on the primary endpoint.
