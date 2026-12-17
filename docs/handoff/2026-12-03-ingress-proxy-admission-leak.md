# Handoff — ingress-proxy admission slots / descriptor leaks (2026-12-03)

Everything below is measured on this machine unless marked as a design choice.
Read this file first, then open the ADR sections it points at.

## 1. The question this work answered

Original user question (zh): "为什么 qoder 经过 OCR 入站代理这么慢？卡在哪了？" — the
slow path turned out to be two independent layers:

| Layer | Symptom | Status |
|---|---|---|
| **Admission cap leaking** | `[IngressProxy] connection cap reached (512) — refusing new exchanges`, ~70 refusals/min, ~50 % of Qoder CONNECTs rejected in the last minutes | **FIXED + deployed** (this handoff) |
| Client/model layer | Qoder re-sends 0.4–1.9 MB per turn, `route ocr` adds a routing-judge round-trip (p50 702 ms / p90 977 ms, 56× `402`), tier pinned to a depleted account (`qoder-cli-cn/dfmodel`, 2310/2310 credits, 403, resets 2026-12-16) | **NOT touched** — config/quota, not gateway code |

The leak mattered because a refusal is not just "slower": the client retries the
whole request body (measured: same 372 944-byte body re-sent 4× at 15:23:19 /
:28 / :37 / 15:24:13), and the gateway refuses in 2–10 ms, so the user sees a
multi-second stall per turn with zero useful log line unless you read
`ingress-proxy/access-log` or the new `slots` counter.

## 2. Root cause (measured, not inferred)

Four separate defects lived in the same `admit()` / teardown area. Each one was
proven with a throwaway probe before it was fixed (probes were deleted after
use — recreate from the notes below if you need them again).

1. **The ledger was a `Set<net.Socket>` released only by `close`/`end`/`error`.**
   Bun 1.3.14 does **not** deliver `close` on a socket handed to `http.Server`'s
   `'connect'` handler; it delivers `end` only. Anything that died without a
   readable FIN stayed in the set forever.
2. **`destroyed` is not a liveness signal on Bun.** It flips to `true` only when
   *we* call `destroy()`. A socket whose client process was killed reads
   `destroyed: false, readyState: 'open'` minutes later.
3. **A MITM inner transport delivers nothing when the client dies** — no `req`
   `'aborted'`, no `res` `'close'`, no socket `'close'`, no write error. Only in
   `pipeUpResponse` was this observable: `OPEN_ORIGIN_CALLS` stayed populated and
   the origin kept streaming into a socket nobody read. (Probe result:
   `req:aborted, sock:close, req:error:ECONNRESET, req:close` are visible *at the
   server* while `res.on('close')` never fires.)
4. **The plain (absolute-form) side is the big one.** Its socket is a Bun HTTP
   keep-alive wrapper with **no probeable handle at all**: `_handle === null`,
   `destroyed` stays `false`, and NOTHING fires when the client process dies
   (verified with a child process + `taskkill /F`). Live install measured **279
   slots held against 13 real sockets** on the proxy port, growing ~70/min. This
   is what kept the cap saturated after the first two rounds of fixes.

Also relevant: loopback TCP keepalive never fails, so `setKeepAlive` is useless
as a reclaim mechanism between two local processes.

## 3. What the code does now

Constants — `backend/src/config/defaults.ts`:

- `INGRESS_PROXY_ADMISSION_SWEEP_MS = 10_000` (:461)
- `INGRESS_PROXY_STALE_TUNNEL_MS = 120_000` (:466) — stale-eviction window + half-close reap window
- `INGRESS_PROXY_ABANDONED_TUNNEL_MS = 30_000` (:473) — a tunnel that moves zero bytes
- `INGRESS_PROXY_MAX_EXCHANGE_MS = 3_600_000` (:487) — wall-clock ceiling of ONE response side

`backend/src/ingress-proxy/server.ts`:

- `OPEN_ORIGIN_CALLS` (:386) + `export function openOriginCallCount()` (:389) — observable origin calls.
- `pipeUpResponse(up, res, req, tap?, maxExchangeMs = INGRESS_PROXY_MAX_EXCHANGE_MS)` (:568) — aborts the
  **upstream side only** on `req` `'aborted'` / `res` `'close'` / a non-h2 `res.socket` that went dead /
  the wall-clock cap. Never touches the client socket; h2 client sessions are skipped in the socket probe
  (`const h2Client = Boolean((res as any).stream)`).
- Admission ledger: `interface AdmittedSocket { socket; admittedAt; lastActivityAt }` (:2049),
  `const liveSockets = new Map<...>` (:2055), `currentCap()` (:2059), `pruneDead()` (:2068),
  `evictSilent(cap)` (:2084), `touchAdmitted()` (:2104), `admissionSweep = setInterval(pruneDead, …)` (:2109),
  `admit()` (:2128) which prunes → evicts → refuses (deduped log) → inserts (:2153).
  Liveness = `socket.destroyed || socket.readyState === 'closed'` — the sweep only reclaims what the runtime
  admits is dead; the real safety net is the pressure path plus the wall clock.
- **The plain exchange releases its slot per EXCHANGE** (:2205–2219): `releaseAfterExchange` on `res`
  `'finish'`/`'close'`, plus `slotCap = setTimeout(releaseAfterExchange, deps.maxExchangeMs ?? 60 min)`
  so an abandoned exchange cannot hold a slot forever. CONNECT tunnels still hold a slot for the life of
  the connection, because there the connection *is* the exchange.
- `handle.activeConnections()` (:2280) and `close()` clears `clearInterval(admissionSweep)`.

`backend/src/ingress-proxy/relay.ts` — `splice(a, b, opts: SpliceOptions)`:

- `abandonedTunnelMs` watchdog destroys **both** halves if no byte moved within the window (the "client lost
  its fd, no 200 ever answered" shape).
- `halfCloseReap` — after either side ends, the pair is destroyed after `halfCloseReapMs`
  (default `INGRESS_PROXY_STALE_TUNNEL_MS`) unless the other side closes first.
- `peerGone()` checked before every write, plus `onActivity?.()` on the first byte in each direction
  (feeds `touchAdmitted`).

Observability — `backend/src/ingress-proxy/status.ts` (`setIngressProxyLiveCounters`, read live on every
`GET /api/admin/status` → `ingressProxy.connections / originCalls / maxConnections`), wired in
`backend/src/ingress-proxy/index.ts:132`. **This is the number to compare against `netstat -ano | findstr :4555`.**
There is no dedicated status route on purpose (one concept, one spelling).

Docs — `docs/adr/0018-forward-proxy-rule-table.md` **Revision 6** (three rules + the two trade-offs + the
plain-exchange rule + the measured numbers), and `docs/adr/0020-transport-fidelity-and-tunnel-observation.md`
(why a wall clock is not an idle timeout, hence not in the rejected-in-scope list).

## 4. Tests that pin it

- `backend/tests/proxy/ingress-proxy-admission-cap.test.ts` (5 cases) — release on client close, refuse at
  cap without consuming a slot, zero-byte tunnel reaped on both halves, spoken tunnel never reaped,
  silent entry evicted under pressure instead of refusing a live client.
- `backend/tests/proxy/ingress-proxy-teardown.test.ts` (4 cases) — origin call reclaimed after an abandoned
  stream, clean teardown after half-close, the status counters, and **the plain-exchange case** (in-flight
  holds a slot → abandoned mid-exchange gives it back → a completed keep-alive exchange releases the slot
  while the connection stays open).

Run them with the isolated runner only:

```
bun --no-env-file scripts/test-isolated.ts proxy/ingress-proxy-teardown ingress-proxy-admission-cap
bun --no-env-file scripts/test-isolated.ts proxy/          # 375 pass / 0 fail at handoff time
```

## 5. Production state at handoff

- Deployed binary: `%LOCALAPPDATA%\OmniCellRouter\ocr-backend.exe` (previous kept as `.bak`), started with
  `OCR_HOME=C:\Users\kings\AppData\Local\omnicell-router PORT=4000 HOST=127.0.0.1`,
  cwd `C:\Users\kings\AppData\Local\OmniCellRouter`, **pid 19928** (started 2026-12-03 00:47).
- Verification sample (every 75 s, `slots` from `/api/admin/status` vs real ESTABLISHED on 4555):
  `6/6, 60/59, 71/72, 8/8, 8/7, 65/67` — the ledger tracks reality 1:1 and returns to a low baseline.
  Before the fix: 279 vs 13, monotonically up.
- Zero `cap reached` refusals in the 15 minutes after deploy.

## 6. How to rebuild and redeploy (this machine)

```
cd desktop && bun run sidecar        # -> desktop/src-tauri/bin/ocr-backend-x86_64-pc-windows-msvc.exe
# back up %LOCALAPPDATA%\OmniCellRouter\ocr-backend.exe, copy the new one over it, then start it with the
# env above (PowerShell Start-Process -WindowStyle Hidden). The desktop shell does NOT restart the sidecar.
```

Verify after deploy: `curl -s http://127.0.0.1:4000/api/admin/status` → `ingressProxy.connections`
should be ≤ the number of `netstat` ESTABLISHED sockets on the proxy port.

## 7. Open items / next steps for the new session

1. **Committed as `15e9ceb2`** (was: nothing committed). Staged by path only, so the operator's in-flight
   work (`access-log.ts`, `ca-trust.ts`, `ca-inventory.ts`, `traffic-delete*.ts`, `snapshot/*`,
   `docs/adr/0038*`) is untouched and still uncommitted in the tree. The commit is
   `config/defaults.ts`, `ingress-proxy/{server,relay,index,status}.ts`, the two new test files,
   `docs/adr/0018`, `docs/adr/0020` **and their zh-CN mirrors** (Revision 6 + the wall-clock-cap
   non-goal; the mirror trees were exactly one revision behind before this).
   Verified green in the same session: `bun run typecheck` (backend + frontend + 8 plugins), strict
   `tsc -p backend --noEmit --noUnusedLocals --noUnusedParameters` (0 hits), and the whole proxy
   suite via the isolated runner — 375 pass / 0 fail across 39 files, including
   `ingress-proxy-admission-cap` (5) and `ingress-proxy-teardown` (4).
   Follow-up (same day): the deferred work named above landed on `dev` as the
   `ae3998c5..1f8ff12a` sweep (eight feature commits, no version bumps).
2. **The `ca-cleanup-20261203-002852\` directory anomaly is unexplained.** `%LOCALAPPDATA%\omnicell-router\ingress-proxy\`
   disappeared and that folder appeared at 00:28:52 with `legacy-ca*.pem` + `7ADABCC…cer`. No code references
   `ca-cleanup`; ask the operator whether they reset the CA by hand. Side effect: the access log
   (`ingress-proxy/access-log/`) is currently not being written, so log-based counting is unavailable.
3. **Watch the plain-exchange ceiling in practice.** An abandoned plain exchange occupies a slot up to
   `INGRESS_PROXY_MAX_EXCHANGE_MS` (60 min). If `slots` ever sits above `netstat` by more than a handful,
   the sweep/pressure path is not firing — check the `admission ledger:` log lines first. Those lines are
   `admission ledger: pruned N closed socket(s) (cap C, X held)` and
   `admission ledger: X/C slots held — reclaiming before the cap refuses traffic`; the refusal itself
   logs one line per dedupe window. The live numbers are on `/api/admin/status`
   (`connections` / `originCalls` / `maxConnections`), so the `netstat` comparison needs no code change.
4. **Qoder latency itself is untouched.** Real knobs: turn off the routing judge (`routing.judge.enabled: false`, ~700 ms/turn,
   and its 402s), move tiers off the depleted `qoder-cli-cn/dfmodel` account, and consider whether
   `interceptChat` is worth the 0.4–1.9 MB re-send. Measure per-turn wall clock afterwards, not the proxy.

## 8. Gotchas that cost time (do not rediscover)

- `npx tsc` is unusable here; always `./node_modules/.bin/tsc -p backend --noEmit`.
- `bun run typecheck` does not run `--noUnusedLocals`; run the strict variant separately before claiming cleanup.
- Never `bun test backend/tests` (shared-config contamination → ~26 phantom failures). Use
  `bun --no-env-file scripts/test-isolated.ts <pattern>`.
- Bun's `http.Server` only emits `'connect'` when the CONNECT request carries a `Host:` header; without it
  the server answers `400 Bad Request` before the handler runs. Two early probes produced garbage because
  of this.
- A socket that a *server* owns cannot be probed for liveness on this runtime — design to the exchange
  boundary or to a wall clock, never to a socket event.
- Parallel test runs (8 workers) shift timer-sensitive assertions; assert with `waitFor`, never with an
  immediate `assert.equal` after an async teardown.
