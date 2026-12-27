# ADR-0060 — Raw TCP / UDP Forwarding Through the Ingress Proxy (SOCKS5 Inlet + Forward Switches)

- Status: Accepted (implemented)
- Date: 2026-12-17
- Extends: ADR-0018 (ingress-proxy rule table), ADR-0022 (mihomo outbound core), ADR-0008 (loopback/no-auth ingress contract).

## Context

The ingress proxy was an HTTP proxy listener: it carried HTTP/1.x, HTTP/2 and CONNECT-tunnelled HTTPS. The two machine-wide capture modes — OS system proxy and TUN capture — could therefore only deliver HTTP(S) traffic into the rule table. Raw TCP (SSH, databases, IMAP) and UDP (QUIC, DNS-over-UDP, games/voice) had no path through the same policy: system-proxy mode never set the OS SOCKS proxy, and TUN mode routed every TCP flow into the HTTP listener (which cannot parse non-HTTP bytes) and simply REJECTed captured UDP.

Requirement: **both capture modes must forward TCP and UDP to the outbound proxy, gated by configurable switches**, while HTTP/HTTPS continues to follow the ordered rule table (MITM vs blind tunnel) as before.

## Decision

### 1. A loopback SOCKS5 inlet shares the rules and egress policy

`ingressProxy.socksPort` (default **4556**) starts a loopback-only, no-auth SOCKS5 listener (`ingress-proxy/socks.ts`) in the same process as the HTTP ingress (port changes apply through the listener lifecycle — revision 2026-12-19 below):

- **CONNECT** (RFC 1928) and **UDP ASSOCIATE** are supported. BIND is refused (`0x07`), unsupported address types are refused (`0x08`), and UDP FRAG datagrams are rejected rather than reassembled. A non-zero ASSOCIATE DST.PORT pins replies to the TCP peer and that port; port 0 pins the first datagram from the TCP peer.
- It calls the **same** admission gate (`isRuleRejected`) and egress resolvers (`resolveConnectEgress` / `resolveUdpEgress`) as the HTTP ingress, so there is one policy point, not two.
- Loopback-only binding follows the existing no-credential ingress contract: `host` must stay a literal loopback address; non-loopback binds are refused at start.

### 2. `ingressProxy.forward.{tcp,udp}` switches

New config section:

```yaml
ingressProxy:
  socksPort: 4556          # default; must differ from port
  forward:
    tcp: rules             # rules (default) | proxy | direct
    udp: reject            # reject (default) | proxy | direct
```

- `forward.tcp = rules` follows the ordered rule table per host (unmatched hosts stay direct). `proxy` forces the outbound proxy and **refuses** (`blocked`, SOCKS5 `0x03`) when no outbound endpoint is configured. `direct` forces a direct dial. Loopback targets are always direct, and `reject` rules always win over the switch.
- `forward.udp = reject` refuses UDP ASSOCIATE (`0x07`) so QUIC falls back to TCP. `direct` relays datagrams straight out. `proxy` relays through the UDP-capable outbound endpoint; when none exists it refuses, never silently dropping or leaking direct.
- **UDP requires a UDP-capable outbound proxy.** `proxy.mode=mihomo` (mixed port, credentials derived from the controller secret) or `proxy.mode=manual` with `proxy.enabled=true` and a `socks5://` URL only. HTTP/HTTPS proxies cannot carry datagrams. `saveConfig` / `saveRawConfig` reject `forward.udp=proxy` without such an endpoint with an explicit error; unknown switch values fall back to the defaults (`rules` / `reject`).
- `forward` is read from the live runtime config per request, so switching it hot-applies on save. A saved `socksPort` change rebinds through the listener lifecycle (revision 2026-12-19) instead of waiting for a gateway restart; until Apply now, a running listener stays on the port it already bound.

### 3. Outbound dialer supports SOCKS5 and HTTPS proxies

`egress.ts` (`parseProxy` / `openViaProxy`) now accepts `socks5://` / `socks5h://` in addition to `http://` and `https://`:

- SOCKS5 outbound: greeting, optional RFC 1929 username/password auth, CONNECT. `socks5UdpAssociate` opens the upstream UDP relay and wraps/unwraps RFC 1928 UDP headers.
- `https://` proxies: TLS to the proxy itself (`servername` omitted for IP literals) then HTTP CONNECT.
- `socks5-wire.ts` is shared by the outbound dialer and the inbound SOCKS5 listener so address encoding/decoding exists once.

### 4. System-proxy mode also points the OS SOCKS setting at the inlet

While owning the machine proxy, the OS snapshot/restore now covers SOCKS in addition to HTTP(S):

- Windows WinINET: `ProxyServer` = `http=<target>;https=<target>;socks=<socksServer>`.
- macOS `networksetup`: `-setsocksfirewallproxy <service> <host> <port>` (restored or switched off on disable).
- GNOME `gsettings`: `org.gnome.system.proxy socks.host/socks.port`.
- Snapshots predating the field restore only what they recorded. Re-enabling while already owning the same target re-asserts the pointer idempotently (keeping the pre-OCR payload) so a moved `socksPort` lands. The status payload exposes `socksServer` and the forward switches.

### 5. TUN capture: sealed mixed direct listener + TUN rules for TCP and UDP

The generated mihomo config for TUN capture gains:

- A **sealed loopback `mixed` listener** (`ocr-direct`, `udp: true`, credentials derived from the controller secret via `mihomoAuthParts`) with the first rule `IN-NAME,ocr-direct,DIRECT`. It is the gateway's own direct-egress bypass for **both** transports: HTTP CONNECT for TCP, SOCKS5 UDP ASSOCIATE for UDP. A raw direct TCP dial or raw `udp.send` from this process under TUN would otherwise be captured and routed back into the ingress proxy (a loop); the mixed listener exits DIRECT outside TUN.
- A **SOCKS5 outbound** `OCR-SOCKS` pointing at the SOCKS port the ingress listener is bound to (`udp: true`), included in the port-collision check with `mixedPort`, `controllerPort`, `ingressPort` and `directPort`. While that listener is running, a save of `ingressProxy.socksPort` does not move `OCR-SOCKS`; Apply now rebinds the listener and re-renders the sidecar onto the new port.
- Rules, in order (when the SOCKS5 outbound is present):
  1. `IN-NAME,ocr-direct,DIRECT`
  2. `AND,((NETWORK,UDP),(IN-TYPE,TUN)),OCR-SOCKS` when `forward.udp !== reject`, otherwise `...,REJECT`
  3. `AND,((NETWORK,TCP),(IN-TYPE,TUN),(DST-PORT,80)),OCR-INGRESS`
  4. `AND,((NETWORK,TCP),(IN-TYPE,TUN),(DST-PORT,443)),OCR-INGRESS`
  5. `AND,((NETWORK,TCP),(IN-TYPE,TUN)),OCR-SOCKS`

HTTP/HTTPS TCP still enters the decrypting HTTP ingress (rule table decides MITM vs blind tunnel). Other TCP ports are raw TCP and go to the SOCKS5 inlet under `forward.tcp`. Captured UDP goes to the SOCKS5 inlet under `forward.udp` (or is rejected). `IN-TYPE,TUN` keeps the OCR proxy's own mixed-port traffic out of these rules. Direct renders without `socksPort` (older callers/tests) keep the previous three-rule shape with UDP rejected.

## Consequences

- Raw TCP and UDP now traverse the same ordered admission/egress policy in both system-proxy and TUN modes, with explicit switches per transport.
- The SOCKS5 inlet carries no credential and listens on loopback only, consistent with the HTTP ingress. It must never be widened.
- `forward.udp=proxy` without a SOCKS5/mihomo outbound fails at config-save time rather than failing per packet.
- Under active TUN, direct UDP is relayed via the sealed mixed listener instead of a raw socket, avoiding a capture loop.
- Non-HTTP TCP addressed to ports 80/443 still enters the HTTP ingress (which peeks TLS/HTTP and blind-tunnels when appropriate).

## Revision (2026-12-19) — listener lifecycle: diagnosis, retry, apply-without-restart

The two listeners started exactly once, at boot, fire-and-forget: a failed start left Bun's raw `Failed to listen at 127.0.0.1` in the status and the only recovery was restarting the whole gateway — even when the cause was a port collision whose holder (a second OCR instance, another program) would eventually exit. A boot-frozen field edit (`enabled` / `port` / `socksPort` / `host` / `caDir`) waited for the same restart. Both ends of that contract moved into `ingress-proxy/lifecycle.ts`, the ONLY writer of the ingress runtime status:

- **Both listeners live and die together.** One start, one decision: a SOCKS bind failure closes the HTTP listener that DID bind, and the report says so (`errorDetail.closedListener`) — a status that blames only the SOCKS port would hide that the whole ingress went down.
- **Failures are classified before they are reported.** `startIngressProxy` bind-gates BOTH ports with temporary binds (`probeIngressPorts`) BEFORE any resource exists (no data-dir move, no access-log init, no CA work while a port is taken), and every failure carries a machine class — `port_in_use` (with the holder's pid and process name, best effort), `bind_refused` (an OS-refused errno), `start_failed` (everything else). The console localizes the known classes and falls back to the English line.
- **Bind-class failures retry for as long as the config says the proxy should run.** Backoff 1s/2s/5s/10s/30s, then steady every 60s, unbounded — the holder may exit at any time, and every beat costs two refused binds (probe-first, nothing is created while a port is taken). Config-class failures never retry on a timer: only a save changes their cause, and the save reconciles.
- **A save reconciles.** After every `saveConfig` / `saveRawConfig` (the only writers of the boot-frozen fields): enabled + not running starts NOW; disabled cancels a queued retry and clears the failure. A RUNNING listener is never stopped by a save — disable stays "stop pending", because killing it would cut live client tunnels.
- **Apply now without a gateway restart.** `POST /api/admin/proxy/ingress/restart` probes the NEW ports first and refuses (409) without touching the working listeners while they are not bindable; otherwise close-old → await → start-new (the h2 pool is process-global, so the order is fixed). With the switch off it stops the listeners. TUN semantics are unchanged: a start failure quarantines, a deliberate stop quarantines with its own reason, and nothing here auto-resumes capture.
- **Restart-safety prerequisites.** `initProxyAccessLogPersistence` is now one-init-per-directory (a repeated start used to re-append persisted history into a ring that already held it and stack a 24h sweeper per call), and a failed public listen clears the admission sweep with the inner listeners.
- `utils/port-holder.ts` is the ONE "who listens on this local port" lookup (async, bounded); the sidecars' copies are gone.

## Revision (2026-12-18) — sealed upstream bypass and fail-closed ownership

A loopback-address exclusion alone does not prevent a TUN loop. With `proxy.mode=manual`, the gateway's first hop to a **remote** HTTP/HTTPS/SOCKS5 proxy leaves through the physical default route, is captured by TUN again, and can be routed back to the same ingress and proxy indefinitely. A global `DST-PORT` exclusion is not a valid fix: it would also exempt unrelated customer traffic that happens to use the same remote port.

- **Two core-owned sealed listeners.** `ocr-direct` remains the DIRECT bypass. TUN state now also allocates `upstreamPort` for `ocr-upstream`, whose `IN-NAME,ocr-upstream,OCR-UPSTREAM` rule follows the DIRECT rule. For a non-loopback manual `proxy.url`, the core renders `OCR-UPSTREAM` as the actual remote HTTP/HTTPS/SOCKS5 outbound (`tls`/`sni` for HTTPS; `udp: true` for SOCKS5). The gateway connects only to the authenticated loopback listener; mihomo, protected by its own `auto-detect-interface`, dials the remote proxy and final destination. This covers TCP CONNECT and SOCKS5 UDP without hand-nesting a UDP relay in the gateway.
- **Rule order is safety-critical.** Sealed DIRECT and UPSTREAM rules come first. An exact `(IN-TYPE,TUN + proxy host/IP + proxy port) -> DIRECT` rule is only a last-resort stray-dial guard; UDP, TCP 80/443 and the remaining-TCP rules come after it. Generated TUN config also excludes `127.0.0.0/8` and `::1/128` and adds a manual proxy hostname to `dns.fake-ip-filter`, so an exempt direct dial cannot receive a fake IP. No private-network, LAN, interface-name or global listener-port exclusion is added.
- **All gateway egress uses the same decision.** Non-loopback DIRECT TCP/UDP uses `ocr-direct`; the currently configured remote manual proxy's first hop is rewritten to `ocr-upstream` (an unrelated explicit proxy is refused, never silently sent to the wrong outbound); literal loopback URLs stay direct. This applies to h1/h2, CONNECT, SOCKS5, UDP and Bun/Node `fetch`, including infrastructure/catalog/plugin requests. The rewrite is also enforced inside `openViaProxy`, not only by its callers.
- **The persisted marker, not a volatile runtime boolean, is the safety boundary.** Whenever `tun.json` exists, an orphan or reloading core may still own the OS routes. A missing listener, controller secret or endpoint therefore returns `tun-direct-unavailable` / `tun-upstream-unavailable`; it never falls back to a raw direct dial. Reconcile no longer clears the runtime-active flag before reload.
- **Ownership is cleared only after capture is confirmed off.** Disable, failed activation/resume, boot reconciliation and ingress-start failure may clear the marker only after the controller accepts `tun.enable=false`, or a previously spawned core is positively confirmed stopped (stale owned PID plus no live controller). A failed health probe alone is not proof of process exit. Otherwise they keep the marker and fail closed; an explicit disable reports `tun-stop-failed`. This also applies to an operator-owned core that cannot be disarmed.
- **Legacy markers upgrade explicitly.** `upstreamPort` is optional only for reading old state. Enable/resume allocates it and forces the active core through reload/restart instead of mistaking the upgraded marker for an already-listening runtime.

## Revision (2026-12-17) — gateway egress SOCKS5 + TUN completeness

- **Gateway's own outbound fetches accept SOCKS5 too.** `globalProxyEndpoint` now validates `socks5://` / `socks5h://` alongside `http(s)://`, so `proxy.mode=manual` with a SOCKS5 URL applies to `proxiedFetch` / `fetchViaProxy` as well as the ingress dialer. Bun's native fetch `proxy` option is HTTP-only here, so SOCKS5 endpoints route through `nodeProxiedFetch` on **both** Node and Bun: HTTP targets open a SOCKS5 CONNECT tunnel and send origin-form HTTP/1.1 (absolute-form only for HTTP proxies), HTTPS targets reuse `openViaProxy` + TLS. Display origins are derived as `scheme://host[:port]` because WHATWG `URL.origin` is `"null"` for SOCKS schemes; credentials stay only in the dialable `url`.
- **TUN IPv6 capture.** TUN-generated configs set top-level `ipv6: true`, DNS `ipv6: true` and `fake-ip-range6: fc00::/18`; the existing `IN-TYPE,TUN` rules are address-family agnostic, so IPv6 TCP/UDP now share the same ingress/SOCKS routing instead of leaking outside the tunnel. Non-TUN configs keep the historical `ipv6: false`.
- **TUN DNS hijack covers DNS-over-TCP.** `dns-hijack` is `['any:53', 'tcp://any:53']`.
- **Windows `wintun.dll`.** The binary installer keeps a `wintun.dll` entry from the release zip next to `mihomo.exe` (other entries still ignored; `InstallMihomoResult.extras` names what was installed). `checkTunAvailability` reports `driver-missing` after privilege passes when no acceptable `wintun.dll` is found. A copy counts only when its bytes match the pinned official DLL digest for this architecture, including copies in System32 or on PATH.
- **Console TUN runtime installer.** `POST /api/admin/proxy/tun/install` (NDJSON, transfer id `tun`) installs whatever `checkTunAvailability` reports missing so the operator never places files by hand: the core binary when `binary-missing` (honoring a configured `proxy.mihomo.binaryPath`), and on Windows the driver when `driver-missing` (MetaCubeX archives carry only `mihomo.exe`). The Wintun 0.14.1 archive is fetched from wintun.net with a pinned SHA-256, unpacked for the host architecture and written atomically beside the core. On Linux `/dev/net/tun` and elevation remain manual; the console offers the install action only where it can fix the refusal.
- **Always check the SOCKS outlet port under TUN.** The sidecar renderer always supplies `socksPort` and mihomo always emits `OCR-SOCKS` (raw non-80/443 TCP needs it even when `forward.udp=reject`), so `socksPort` now always joins the TUN port-collision check instead of only when UDP forwarding is on.
- **TUN enable re-checks UDP-capable egress.** `enableTunCapture` throws `udp-egress-missing` (HTTP 409, its own localized console message) when `forward.udp=proxy` has no mihomo mixed port / `socks5://` manual endpoint, covering hand-edited configs that skipped save-time validation.

## Revision (2026-12-21) — bound TUN SOCKS port, loopback probe, verified Wintun

- **Capture modes target the bound ports.** While the ingress listeners are running, Global Proxy status/enable, TUN enable/resume/render, the PAC script, and client ingress endpoints use `liveIngressListenPorts` (`getIngressProxyStatus().port` / `.socksPort`). A save that changes `port` / `socksPort` leaves those binds in place until Apply now. A successful `POST /api/admin/proxy/ingress/restart` then reconciles the sidecar onto the new bind and retargets a live TUN marker onto the new HTTP port.
- **Apply now refuses a non-loopback host before closing.** `probeIngressPorts` runs `assertIngressProxyBindSafety` before any temporary bind, so a saved host such as `0.0.0.0` is refused without stopping the working listeners. Apply answers `409 ingress-bind-refused`. Boot still records `start_failed` and does not retry a wide bind, because `bind_refused` is reserved for an OS bind the retry ladder can clear.
- **Overlapping Apply now calls are serialized.** `restartIngressProxy` queues concurrent console Apply calls so each probe, close, and start runs after the previous one finishes. Two overlapping probes that both treated the live ports as held used to close the listener the first start had just bound; HTTP and SOCKS then stayed down until the retry ladder.
- **A `wintun.dll` is accepted only when it matches the pinned official digest.** The zip SHA-256 authenticates the download; each architecture's DLL SHA-256 authenticates the file TUN will load, whether it sits beside the core, in System32, or on PATH. A self-written `.sha256` sidecar is not a trust root. An unverified beside-core file is replaced from the checked download.
- **Gateway capture redacts UTF-8 bodies.** Request and response sidecars run `redactUpstreamBody` with the request headers (`maxChars: 0`, `collapseWhitespace: false`) before the `.bin` is written. Binary bodies stay byte-identical.
- **SOCKS5 UDP ASSOCIATE honours a declared client port.** A non-zero DST.PORT pins the association to the TCP peer address and that port. Port 0 still pins the first datagram from the TCP peer. A later datagram from another local socket cannot steal the association.

## Revision (2026-12-27) — elevation is no longer manual (ADR-0065)

"On Linux `/dev/net/tun` and elevation remain manual" is revised: elevation
is requested on demand, for the proxy core alone. The `/dev/net/tun` check is
unchanged and still precedes the privilege answer. What was "privilege" is now
`elevation` — `granted` when the gateway itself is elevated, `prompt` when the
OS can be asked to start the privileged core supervisor — and
`privilege-required` stays only for a session that cannot show a consent
dialog (SSH, a Linux session without a display or a polkit agent).

"Ownership is cleared only after capture is confirmed off" is unchanged. For
a supervised core the positive proof of "stopped" is its supervisor's status
leaving `running`, because this process cannot see the elevated pid at all.
