# ADR-0065 — On-Demand Elevation of the Proxy Core: TUN Without an Elevated Gateway

- Status: Accepted (implemented)
- Date: 2026-12-27
- Supersedes: nothing. Extends ADR-0022 (core ownership: a third owner,
  `supervised`), and revises the TUN privilege precondition of ADR-0018 and
  the "elevation stays manual" statement of ADR-0060.

## Context

TUN capture is the one feature in the whole product that needs a privilege
the operator's account does not have by default: creating the TUN device and
owning the machine's routes (Windows Wintun, macOS utun, Linux
`/dev/net/tun` + `CAP_NET_ADMIN`). Everything else — the CA trust probe, the
OS proxy toggle, every port, the CLI shims, the installer — already has a
per-user path.

Until now the privilege was requested for the WHOLE gateway: the console's
TUN guide told the operator to quit and relaunch elevated ("Run as
administrator", `sudo ocr start`), and the backend's privilege probe is
memoized per gateway process, so nothing short of an elevated gateway could
ever pass it. That is what made a "desktop option to always launch as
administrator" look attractive. It is the wrong shape: it puts the webview,
the console, every plugin the backend executes, every local inference engine
it spawns and every browser link it opens behind an elevated token, and on
Windows it breaks the Run-key autostart (Windows 8+ silently skips
elevation-requiring entries at logon) and the installer's ability to stop a
running instance.

Three facts bound the design:

- The mihomo controller has no shutdown endpoint (only `POST /restart` and
  `PUT /configs`), and a non-privileged process cannot wait on, signal or
  reap a process it elevated. Whoever holds the TUN-capable core must be the
  process that can also stop it.
- Enabling TUN on a healthy core is a controller reload; disabling it is
  `PATCH /configs {tun.enable:false}`. The privilege is needed to START the
  core, not to switch TUN on and off.
- `pidAlive` is `process.kill(pid, 0)`, and libuv opens the process with
  terminate rights: an unprivileged gateway sees a live elevated core as
  dead. Liveness of such a core cannot be a pid probe.

## Decision

### 1. Only the core is elevated — and a global exit never restarts it

The gateway, the desktop shell and the webview never elevate. When TUN is
requested and this gateway holds no privilege of its own, the core is started
by a **privileged proxy-core supervisor** instead of as the gateway's child.
Switching TUN off does NOT retire that core (amended later the same day, see
below): a Global Proxy exit touches the system layer only — TUN off, marker
cleared, the core hot-reloaded — because applications that reach the ingress
endpoint directly depend on the ingress → egress chain through the core, and
a restart would drop every in-flight stream through it. The elevated core
steps down to the gateway's own unprivileged child at the next core restart
or at gateway exit. A gateway that already runs elevated
(`sudo ocr start`, an operator's "Run as administrator") keeps today's
child path unchanged.

### 2. The supervisor is the same binary under `--proxy-core-supervisor <spec>`

`egress-proxy/core-supervisor.ts`, dispatched from `index.ts` next to the
`--cli` entry; no gateway service is initialized. Elevation does not carry an
environment across the boundary, so the role learns everything from the spec
file (`core-supervisor-spec.ts`, the one place the file names, cadences and
bounds are declared):

    core-supervisor.spec.json      gateway → supervisor   what to run (absolute paths)
    core-supervisor.heartbeat      gateway → supervisor   "I am alive, keep the core"
    core-supervisor.stop           gateway → supervisor   "tear the core down and exit"
    core-supervisor.status.json    supervisor → gateway   state + core pid
    core-supervisor.log            core stdout/stderr

All five live in the core work dir beside `mihomo.pid` / `owner` /
`config.yaml`, and every one is bound to a random per-session `token`: a
heartbeat or stop flag left by a previous session can neither keep a new
supervisor alive nor kill one.

The role, in order: refuse anything the spec does not name (strict shape; the
core binary must still match the digest the gateway resolved; on Windows the
`wintun.dll` the loader would pick must be the pinned official build — an
elevated process executing a swapped user-writable binary is the whole attack
this role makes possible); wait (`waiting`) for the gateway's first
heartbeat — consent is not hand-over, until then nothing on the machine has
changed; spawn the core as its child and report the pid (`running`); tear it
down on the stop flag, on a stale heartbeat, or when the core exits. On POSIX
the work dir is handed back to the operator's account first (`chown`), so a
provider cache the root core refreshed never becomes a file the unprivileged
gateway cannot replace.

The supervisor writes only the status file and the log. `mihomo.pid` and
`owner` stay gateway-written for every owner alike.

### 3. Asking is one platform command, answered by the OS's own consent UI

`egress-proxy/core-elevation.ts`: Windows `Start-Process -Verb RunAs` (the
elevated program is OUR binary, never a cmd wrapper, so the UAC dialog names
what is elevated); macOS `osascript … with administrator privileges`, the
supervisor backgrounded inside the privileged shell; Linux `pkexec` in the
foreground. The outcome is three-valued — `granted`, `declined`,
`unavailable` — and the two refusals are told apart by code, never by
localized message text (the `ERROR_CANCELLED` HRESULT, AppleScript `-128`,
pkexec's exit status plus its no-agent wording). `canRequestElevation()`
decides up front whether the session can show a dialog at all (SSH never;
Linux also needs a display and a resolvable `pkexec`).

### 4. Consent comes BEFORE the stop

`restartMihomoSidecar` asks for a PAUSED supervisor before it stops the
running unprivileged core. A declined dialog therefore changes nothing: the
core keeps serving, the TUN marker's rollback runs against a healthy core,
and the console reports `elevation-declined`. Only after consent does the
gateway stop its child and write the heartbeat that hands over.

### 5. Ownership gains a third value: `supervised`

`owner` under the work dir is now `spawned` | `supervised` | `adopted`.
Every former `=== 'spawned'` decision point was revisited: the TUN refusal
for a non-owned core, the orphan takeover, `stopUnlocked`, `managed` in the
status, `confirmSpawnedMihomoCoreStopped`, `mihomoCoreIsSpawnedOwned`, the
`reap` of a deaf recorded core, and the exit teardown.

- Liveness of a supervised core is the supervisor's status file (fresh and
  `running`, naming the pid), never `pidAlive`.
- A stop is a request: the stop flag names the token, and "stopped" is
  confirmed only by the supervisor's own terminal verdict — `stopped` or
  `exited`, under that token — never by its status merely going quiet (see
  the second amendment). A supervisor that no longer runs leaves an elevated
  orphan this process cannot touch — reported as `kill-failed`, never claimed
  as stopped.
- The gateway's exit hook never stops a supervised core. Its heartbeat simply
  stops; the supervisor tears the core down once it goes stale (30 s) —
  unless a controlled restart re-adopts the session inside that window, which
  is the point: `ocr restart`, the console restart and an environment switch
  do not show a second consent dialog.
- The spawned child's `exit` bookkeeping (capture no longer ours to vouch
  for, markers that name this core leave, DNS capture lease reset) is driven
  by the session tick from the status file, and the same tick tails the
  supervisor's log into the console's core log ring.

### 6. The TUN precondition changes meaning

`checkTunAvailability` no longer refuses an unprivileged gateway. It answers
`{ available: true, elevation: 'prompt' }` when the session can show a
consent dialog, `{ available: true, elevation: 'granted' }` when the gateway
already holds the privilege, and keeps `privilege-required` only where nothing
can ask (SSH, a display-less or agent-less Linux box) — there the manual
elevated start remains the only path and the console keeps its guide. Two
`TunCaptureError` codes join the 409 family: `elevation-declined` and
`elevation-unavailable`. `gp.tun.elevation` rides the Global Proxy status so
the console can say what enabling TUN will do before it does it.

### 7. Boot and resume

`reconcileGlobalTunAtBoot` keeps a valid marker as before and records TUN as
the chosen capture mode. At ingress-ready, a fresh supervised session is
re-adopted and resumed by reload (no dialog). Otherwise, on the `prompt` path,
the marker is cleared FIRST — capture confirmed off — and activation then runs
as a fresh enable: the fail-closed egress boundary must not sit over a consent
dialog the operator may leave unanswered for minutes, and a declined dialog
simply leaves capture off. On the `granted` path the pre-existing resume is
unchanged. Whenever a boot, resume or heal clears the marker without the
operator leaving Global Proxy, the chosen-mode record survives
(`gp.tun.selected` stays true while capture is off): the console shows a strip
on every page except Global Proxy pointing to the page's "Enable TUN mode"
action, whose TUN card opens selected with the enable action. An explicit
Global Proxy exit or a switch to the system proxy clears or replaces the
record. While the attempt is still running — typically sitting on the consent
dialog, during which `enableTunCapture` defers persisting `tun.json` via
`onBeforeTunActivate` until consent is granted (right before the core starts) —
`gp.tun.restoring` (and the zero-subprocess `globalProxy.tun` summary on
`GET /api/admin/status` that drives the console-wide strip) is true: the
console shows the restore as in progress (a neutral strip, a "Restoring…"
badge, no second enable) rather than a finished failure.

## Amendment (2026-12-27, later the same day) — a global exit is system-layer only

Section 1 first read "only while TUN is on: when TUN is switched off, that
core is retired and the core comes back as the gateway's own unprivileged
child", and `disableTunCapture` stopped the supervised core and respawned it.
That was wrong, found the first time the chain ran for real:

- **It broke the ingress → egress chain.** Applications reach the ingress
  endpoint directly (`HTTP_PROXY=127.0.0.1:<port>`) and their egress runs
  through the core. A Global Proxy exit — TUN switched off, a switch back to
  the system proxy, the console's reset — must change the SYSTEM layer only:
  the TUN device, the routes, the DNS hijack, the OS proxy settings. A core
  restart dropped every in-flight stream through it and refused new
  connections for as long as the replacement took to listen. A global exit
  therefore never restarts the core: TUN is switched off through the
  controller, the marker is cleared, and the core is hot-reloaded to the
  saved run policy — the path an elevated gateway always took. The elevated
  core stays elevated and steps down at the next core restart (a settings
  change that needs one) or at gateway exit (heartbeat stale, ≤ 30 s).
  Rejected: retiring the core "when idle" (an empty `GET /connections`) — it
  re-creates the refusal window, only smaller, and the invariant admits none.
- **Accepted consequence:** the privilege outlives TUN — until the next core
  restart or gateway exit. What is kept is the property that matters: the
  gateway, the shell and the webview never elevate, and nothing is
  installed. In exchange, TUN switched off and on again inside one gateway
  session is two reloads and no second consent dialog.
- **The same run exposed a second defect, in the generated DNS config**: the
  core resolved every public name through DoH via the outbound group, the
  group sat on `DIRECT`, and 1.1.1.1 / 8.8.8.8 are unreachable from that
  network — so the core resolved NO name, and under TUN that is the whole
  machine offline, the gateway's own sealed direct egress included. It is
  fixed in the generated config (`direct-nameserver: [system]` in both
  modes — ADR-0022, amendment of the same day), deliberately NOT by a
  precondition gate: with it a dead upstream degrades under TUN exactly as
  it does without TUN — only the destinations that need the proxy fail —
  and the two modes stay consistent.

## Amendment (2026-12-27, review of the first implementation) — four defects the unit suite could not see

A review of the first implementation found four defects. Each was reproduced
before it was fixed — a `Start-Process -Verb Open` run for the first,
throwaway tests outside the suite for the next two, a root-injected run of the
role for the last — and the suite now pins each.

- **The Windows launch split any path with a space.** With `-Verb`,
  `Start-Process` joins the `-ArgumentList` elements with spaces and hands the
  string to ShellExecute; the child parses it by the CRT rules, where only
  double quotes group. The elements were single-quoted (PowerShell's own
  string syntax), so a spec path under a profile with a space in its name was
  split and the supervisor exited on an unreadable spec — after the dialog had
  been answered, so the healthy unprivileged core was already stopped. Each
  element is now the argument in CRT quoting, itself spelled as a PowerShell
  literal; the test parses the result with the CRT's own rules.
- **The spec the role reads is bound to what the gateway wrote.**
  `binary.sha256` sat in the same user-writable spec as `binary.path`, writable
  for as long as the consent dialog was up: both could be rewritten together
  and the digest check would still pass. The command line is now
  `--proxy-core-supervisor <spec> <sha256>`: the gateway digests the exact
  bytes it writes, and the role refuses a spec whose digest differs
  (`spec-mismatch` in the status) before it runs anything.
- **A stop is confirmed by a verdict, not by silence.** "The supervisor left
  `running`" was read as "stopped", which a stale status file — a supervisor
  that died while its elevated core kept answering — satisfies as well. The
  request is now written only to a live supervisor and confirmed only by
  `stopped` / `exited` under the token it named. The role, in turn, writes
  `stop-failed` when its core survived the teardown instead of `stopped`; both
  read as `kill-failed` here.
- **A failed start no longer strands the fail-closed marker.** The rollback
  asked the runtime for proof of disarm, but a start that failed after reaping
  its child — or after the supervisor confirmed the teardown — had left no
  controller to PATCH and no owner marker to confirm. The TUN marker stayed as
  a fail-closed boundary over a machine with no core, and `disableTunCapture`,
  needing the same proof, could not clear it either. A failed start now states
  `coreStopped` when the sidecar itself established that no core of ours is
  left running (and no earlier one is alive), and the controller takes that
  statement as the proof. The suite's fake core used to keep answering its
  controller after being "killed", which is what hid this on both start paths.
- Three smaller ones from the same review: `canRequestElevation()` refuses SSH
  sessions on every platform (Windows ones were let through, and the
  launcher's "cancelled" there read as the operator's refusal);
  `restoreOwnership` never follows a symlink and hands back only what still
  RESOLVES inside the work dir (root chowned the target of any link planted in
  the user-writable work dir, and a subdirectory swapped for one after
  `readdir` had listed it would have been walked into); and a launcher that
  throws synchronously resolves `unavailable` instead of rejecting.

## Amendment (2026-12-27, same day, deep proxy cleanup) — the one-shot elevated maintenance pattern

Deep cleanup (the Global Proxy page's "Reset proxy settings", `POST
/api/admin/proxy/global/exit` with `deep: true`) was Windows-only and could not
ask for elevation at all: the gateway runs as an ordinary user, so the
Machine-scope environment variables and the WinHTTP proxy came back `skipped`
with no way to finish the job from the console.

It now applies the pattern already established here — one consent, a fixed
script, a read-back verdict — on all three platforms:

- **The privilege is scoped per platform, and asked only when needed.**
  Windows clears the User-scope variables and WinINET with none; the
  Machine-scope variables and WinHTTP need the administrator, so ONE consent
  covers both — and the probe decides first: nothing privileged present, no
  dialog. macOS clears the launchd user environment with none, and needs the
  administrator for `networksetup` writes only when the operator is not in the
  `admin` group. Linux (GNOME settings + the systemd user environment) needs
  no privilege ever and never asks.
- **A gateway that already holds the privilege does not ask.**
  `gatewayHasTunPrivilege()` is the same memoized probe the TUN path and the
  Wintun adapter removal use; an elevated gateway runs the privileged command
  directly.
- **Every script that crosses the consent is a fixed constant, one line of
  single quotes** (`winEnvCleanupPs`, `WIN_PRIVILEGED_CLEANUP_PS`,
  `darwinPrivilegedClearScript`): no operator-supplied value reaches the
  elevated command line, and the Windows one survives as a single
  `Start-Process -ArgumentList` element under the CRT quoting rule above.
  The macOS script ends with `exit 0` so that a `networksetup` failure cannot
  be read as a canceled dialog by `elevationOutcomeFor`.
- **The verdict is read back from the machine, never from the exit code:**
  the env probe is re-run, `netsh winhttp show proxy` re-read, the macOS
  services re-listed — only what actually changed is reported `cleared`, and
  what survived is `failed`.
- **A refusal is reported, never hidden.** `MachineProxyCleanupResult` gains
  `elevation: 'none' | 'granted' | 'declined' | 'unavailable'`, so the console
  says which refusal happened (the operator's "no" vs a session that cannot
  ask) instead of a vague "administrator rights may be required", plus
  `manual`: the commands that finish what is left over on THIS platform (built
  by the same module that knows the settings, so the console never restates
  platform knowledge) — empty on a clean machine, rendered with a copy button
  under the reset action when something remains.

Consequences for the API and console: the `unsupported-platform` 400 on the
deep exit now applies only to a platform outside win32/darwin/linux; the reset
button shows on every supported host; and two new copy keys
(`gpCleanupDeclined`, `gpCleanupUnavailable`) report the two refusals.

Regression surface: `backend/tests/proxy/global-proxy-deep-cleanup.test.ts`
(every script shape, the env probe, the macOS admin word check and quoting,
and the per-platform flows with injected probes/launcher: no prompt when
nothing privileged is present, one prompt when it is, declined/unavailable,
an already-elevated gateway, Linux never consulting the privilege), plus the
updated `proxy/global-proxy-route.test.ts` (deep exit accepted on a supported
platform, 400 on one with no cleanup).

## Consequences

- One consent dialog per supervised start: when TUN is enabled, and at each
  gateway boot or login with TUN enabled. Controlled restarts re-adopt the
  session and do not prompt; neither does switching TUN off and on again
  inside one gateway session (the elevated core is still there). Declining
  is always safe.
- Privilege is held by the core from the consent until the core next restarts
  or the gateway exits — never released by a Global Proxy exit, which is a
  hot reload (see the amendment above).
- The desktop shell, the tray, the installer and autostart are untouched and
  stay unprivileged; the Run-key autostart keeps working because nothing that
  autostarts needs elevation.
- `MihomoStatus` gains `supervised` (implied by `managed`);
  `GlobalProxyTunInfo` gains `elevation`.
- Console copy: `gpModeTunElevationNote` explains the prompt before it
  appears; `gpModeTunErrElevationDeclined` / `gpModeTunErrElevationUnavailable`
  say which of the two refusals happened; `gpModeTunReq` and
  `gpModeTunReasonPrivilege` now describe the manual path as the fallback it
  is.
- Known limitations, accepted for this revision:
  - Where the session cannot ask, the manual elevated start remains the path
    and `canRequestElevation()` says so up front: SSH everywhere; Linux
    without a display or a resolvable `pkexec`; and a Linux **AppImage**,
    whose FUSE mount only the mounting user may read, so root could never
    exec the backend inside it (`APPIMAGE` in the environment). The `.deb`
    installs to a root-owned `/usr/bin` and has no such limit. A gateway that
    runs outside a logind session (a systemd user service, cron) cannot be
    detected up front: `pkexec` answers 126 + "Not authorized" there, exactly
    as for a dismissed dialog, and the helper's own `AUTHENTICATION FAILED`
    line is the only thing that tells the operator's "no" from "nobody could
    ask" — the former is `elevation-declined`, everything else
    `elevation-unavailable`, both with the manual path as the remedy.
  - Verified on Windows, at unit level and once end to end by the operator
    (consent → `waiting` → heartbeat → core with TUN up → controller TUN
    off → stop confirmed): that run is what found the two defects in the
    amendment above. The exit as it now stands — a reload that leaves the
    elevated core in place — and the fixed DNS block have been verified
    against the pinned core only in isolation (a throwaway `mihomo` with the
    dead upstream reproduced the outage and answered 200 once
    `direct-nameserver` was added), not yet on a live TUN machine. Nothing
    has been run on macOS or Linux; the first manual run on each is what
    turns "designed for three platforms" into "works on three platforms".
  - A supervisor that is hard-killed leaves its elevated core running until
    logout or reboot, or until an elevated `taskkill` / `kill` — Bun cannot
    set a Job Object or `PDEATHSIG`. The next boot treats such an orphan as an
    operator core (usable, never TUN-reloaded, never claimed stopped).
  - A standard user who consents with another administrator's credentials
    runs the core as that account (Windows file ACLs, POSIX file ownership).
  - The elevated program is unsigned on Windows, so UAC shows "unknown
    publisher" — pre-existing for every elevated start.
- Rejected alternatives:
  - A resident privileged service (Clash Verge's service mode, an
    `SMAppService` daemon, a systemd unit): it removes the per-boot prompt and
    is the right follow-up, but it is a per-OS install/uninstall project with
    its own upgrade hazards; this design needs nothing installed and is the
    same code on all three platforms.
  - A one-time "highest privileges" scheduled task on Windows to launch
    without prompts: viable as a later Windows optimization on top of this
    supervisor; not needed for correctness.
  - Elevating mihomo directly with no supervisor: nothing could ever stop it
    (no controller shutdown) and a crashed gateway would leave the machine
    captured.
  - Elevating the whole gateway (the previous "always run as administrator"
    idea): see Context.
- Regression surface: `backend/tests/egress-proxy/core-supervisor.test.ts`
  (spec strictness, token binding, digest refusal — of the core binary and of
  the spec itself — the waiting / hand-over / stop / stale-heartbeat /
  core-exit paths, `stop-failed`, an ownership restore that skips symlinks),
  `backend/tests/egress-proxy/core-elevation.test.ts`
  (the three command spellings, the CRT round-trip of the Windows arguments,
  outcome classification, deadline, a synchronous launcher failure),
  `backend/tests/proxy/mihomo-sidecar-supervised.test.ts` (paused-supervisor
  hand-over, consent-before-stop, reload and re-adoption without a second
  dialog, status-file liveness against a false `pidAlive`, exit teardown,
  session-tick bookkeeping, unconfirmed stop, a stop against a stale status, a
  failed start that leaves no marker, a Global Proxy exit as a
  reload that neither stops the elevated core nor asks again),
  `backend/tests/proxy/mihomo-config.test.ts` (the DIRECT resolver in both
  modes), and the updated `proxy/global-tun.test.ts` (the failed-start marker
  against a core that falls silent when killed) /
  `proxy/mihomo-sidecar.test.ts`.

## Amendment (2027-01-02) — watchdog heal asks for consent the same way resume does

The watchdog restores TUN only while a TUN ownership marker exists. It does
not inspect or clear the OS system proxy. On the `prompt` path, heal disarms
and clears the marker before the consent dialog, then activates as a fresh
enable — the same order as boot resume — so gateway egress is not held
fail-closed while the dialog is unanswered.
