# Ingress/egress proxy and routing health

## Ingress-proxy policy and raw TCP/UDP forwarding

Before touching ingress-proxy policy — `ingressProxy.rules`, the `ingress` (`intercept` / `passthrough` / `reject`) and `egress` (`direct` / `proxy` / `auto`) vocabulary, the admission-gate ordering, the retired `viaOutboundProxy` / `bypassHosts` / `mitmHosts` keys, or the OS proxy bypass list — query ADR-0018 (ONE ordered first-match table, TWO single-axis fields per row: `ingress` = intercepted (the default) / blind tunnel / 403 on admission, `egress` = direct / through the outbound proxy / `auto` (proxy when `proxy.enabled` resolves a valid endpoint, direct otherwise; explicit `proxy` with no endpoint is still refused; the fresh-install catch-all seed is `auto`; plugin claim egress stays `inherit|proxy|direct`); loopback always direct + passthrough; unmatched fails open to the pre-ADR defaults; `reject` rows answer 403 before any tunnel or certificate and must carry `egress: direct`; the table has exactly ONE spelling — a row without `ingress`/`egress` is invalid and reported, never translated, and undeclared section keys are dropped on load, never folded). Before touching raw TCP/UDP forwarding — `ingressProxy.socksPort`, `ingressProxy.forward.{tcp,udp}`, the loopback SOCKS5 inlet (`ingress-proxy/socks.ts`, `socks5-wire.ts`), the outbound `socks5://`/`https://` dialer, the OS SOCKS proxy settings, or the TUN raw-TCP/UDP rules and sealed direct mixed listener — query ADR-0060: the SOCKS5 inlet shares the ONE rule table and egress resolvers with the HTTP ingress; `forward.udp=proxy` requires a UDP-capable outbound (mihomo mixed port or `socks5://` URL) and is refused at save otherwise; direct UDP under active TUN goes through the sealed mixed listener's UDP ASSOCIATE, never a raw socket. 

## Ingress listener lifetime

The listener LIFETIME (boot start, bind-failure classification with the holder pid/name, probe-first starts, the unbounded bind-class retry ladder, the post-save reconcile, and `POST /api/admin/proxy/ingress/restart` applying boot-frozen fields without a gateway restart) is owned by `ingress-proxy/lifecycle.ts` — the only writer of the ingress runtime status (ADR-0060 revision 2026-12-19). 

## Routing health vocabulary

Health vocabulary is layer-disciplined: `CLOSED/HALF_OPEN/OPEN` belong to the CircuitBreaker; model-level aggregation reads `available/recovering/unavailable` (ADR-0004; eviction fires only on `unavailable`, ADR-0002). 
