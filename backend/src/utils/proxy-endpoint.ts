/**
 * Leaf proxy-endpoint helpers shared by config validation and runtime dialing.
 *
 * Kept out of `utils/proxy.ts` on purpose: `config/index.ts` needs the pure
 * UDP-capable endpoint check, and importing `utils/proxy.ts` from config pulls
 * the proxy/global-tun/github/cli module graph into config loading (a cycle
 * that eagerly loads `cli/clients/base.ts`).
 */
import type { ProxyConfig } from '../config/types.js';
import { mihomoAuthParts } from '../egress-proxy/mihomo-auth.js';

function proxyOrigin(parsed: URL): string {
  return `${parsed.protocol}//${parsed.host}`;
}

/**
 * UDP-capable upstream for the ingress UDP path (SOCKS5 UDP ASSOCIATE).
 * HTTP/HTTPS proxies cannot carry datagrams — those yield `undefined` (the
 * caller answers a refusal instead of silently dropping traffic).
 * `mihomo` mode dials the loopback mixed port with SOCKS5 auth: the mixed
 * inbound is HTTP + SOCKS5 on the same port, and its UDP relay honours the
 * same derived credential.
 */
export function ingressUdpProxyEndpointFrom(cfg: ProxyConfig | undefined): { url: string; origin: string } | undefined {
  if (!cfg || cfg.enabled !== true) return undefined;
  if (cfg.mode === 'mihomo') {
    const port = cfg.mihomo?.mixedPort;
    const controller = cfg.mihomo?.controllerPort;
    if (!Number.isInteger(port) || port! < 1 || port! > 65535 || port === controller) return undefined;
    const origin = `socks5://127.0.0.1:${port}`;
    const secret = (cfg.mihomo?.controllerSecret || '').trim();
    if (!secret) return { url: origin, origin };
    const { username, password } = mihomoAuthParts(secret);
    return { url: `socks5://${encodeURIComponent(username)}:${encodeURIComponent(password)}@127.0.0.1:${port}`, origin };
  }
  // Ride the PRIMARY manual endpoint (the same one a plain include resolves
  // to) — the ingress UDP path is host-scoped and has no route match.
  const endpoints = cfg.endpoints;
  const raw = endpoints?.length
    ? (endpoints.find((e) => e.primary) ?? endpoints[0]).url
    : (cfg.url || '').trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'socks5:' && parsed.protocol !== 'socks5h:') return undefined;
    return { url: raw, origin: proxyOrigin(parsed) };
  } catch {
    return undefined;
  }
}
