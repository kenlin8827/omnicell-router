/**
 * Credential for the mihomo mixed port (ADR-0022).
 *
 * The mixed port only binds loopback, but every local process can still reach a
 * loopback port, so it carries HTTP/SOCKS authentication: callers enter through
 * the ingress proxy (or the gateway's own egress dials), never by dialing the
 * core's port directly. The credential is DERIVED from the persisted controller
 * secret, so there is no second secret to store, rotate or redact.
 */
import crypto from 'node:crypto';

export const MIHOMO_MIXED_AUTH_USER = 'ocr';

/** Username/password pair for the loopback listeners and top-level
 *  `authentication:` list. Derived from the controller secret (never the secret
 *  itself) so the mixed port and the TUN direct-bypass listener share one sealed
 *  credential without persisting a second secret. */
export function mihomoAuthParts(secret: string): { username: string; password: string } {
  const digest = crypto.createHash('sha256').update(`${secret}:mihomo-mixed-auth`).digest('hex').slice(0, 32);
  return { username: MIHOMO_MIXED_AUTH_USER, password: digest };
}

/** `user:password` entry for mihomo's top-level `authentication:` list. */
export function mihomoMixedAuthEntry(secret: string): string {
  const { username, password } = mihomoAuthParts(secret);
  return `${username}:${password}`;
}

/** Prefix that keeps a per-group route user distinct from the base mixed user
 *  (`ocr`) and recognisable in the core's live rule table (ADR-0022 amendment
 *  2026-12-28). The derived ASCII identifier is safe in authentication and
 *  comma-delimited rules even when the group name contains Unicode or punctuation. */
export const MIHOMO_ROUTE_USER_PREFIX = 'ocr-route-';

/**
 * Inbound credential that steers a mixed-port connection to a named proxy group
 * via a derived `IN-USER` rule (ADR-0022 amendment 2026-12-28). The gateway dials
 * the SAME loopback mixed port as the base endpoint, only with this per-group
 * credential; the generated core config carries the matching `authentication`
 * entry and `IN-USER,<username>,<group>` rule. Derived from the controller secret
 * + group name on BOTH the renderer and the resolver, so there is no second
 * secret to store, rotate or redact, and no extra listener or port to coordinate.
 */
export function mihomoRouteAuthParts(secret: string, group: string): { username: string; password: string } {
  const username = `${MIHOMO_ROUTE_USER_PREFIX}${crypto.createHash('sha256').update(group).digest('hex')}`;
  const password = crypto.createHash('sha256').update(`${secret}:mihomo-route-auth:${group}`).digest('hex').slice(0, 32);
  return { username, password };
}

/** `user:password` entry for a per-group route user (top-level `authentication:`). */
export function mihomoRouteAuthEntry(secret: string, group: string): string {
  const { username, password } = mihomoRouteAuthParts(secret, group);
  return `${username}:${password}`;
}

/**
 * Mixed-port endpoint that authenticates as the per-group route user, so the
 * core's derived `IN-USER` rule sends this dial to `group`. Same loopback port as
 * {@link mihomoMixedProxyEndpoint} — only the credential differs. Without a
 * secret the endpoint is userinfo-free (mirrors the base endpoint).
 */
export function mihomoRouteProxyEndpoint(port: number, secret: string | undefined, group: string): { url: string; origin: string } {
  const origin = `http://127.0.0.1:${port}`;
  const trimmed = (secret || '').trim();
  if (!trimmed) return { url: origin, origin };
  return { url: `http://${mihomoRouteAuthEntry(trimmed, group)}@127.0.0.1:${port}`, origin };
}

/** Username prefix of a per-URL TUN upstream listener user. A stable marker
 *  for the core's live rule table: the gateway emits one
 *  `IN-USER,<user>,<outbound>` rule per configured upstream URL and the console
 *  groups those rows as gateway-injected. */
export const MIHOMO_TUN_UPSTREAM_USER_PREFIX = 'ocr-upstream-';

/** A listener user identifies the exact URL rendered into a TUN outbound.
 * Binding the identity to the entire URL also makes a pending config reload
 * fail authentication instead of selecting a stale or different outbound. */
export function mihomoTunUpstreamAuthParts(secret: string, proxyUrl: string, udp = false): { username: string; password: string } {
  const digest = (purpose: string) => crypto.createHmac('sha256', secret).update(`${udp ? 'udp' : 'tcp'}\0${purpose}\0${proxyUrl.trim()}`).digest('hex');
  return { username: `${MIHOMO_TUN_UPSTREAM_USER_PREFIX}${digest('user').slice(0, 32)}`, password: digest('password').slice(0, 32) };
}

/** HTTP or SOCKS spelling of the same URL-specific sealed listener. */
export function mihomoTunUpstreamEndpoint(port: number, secret: string, proxyUrl: string, udp = false): string {
  const { username, password } = mihomoTunUpstreamAuthParts(secret.trim(), proxyUrl, udp);
  return `${udp ? 'socks5' : 'http'}://${username}:${password}@127.0.0.1:${port}`;
}

function loopbackProxyEndpoint(port: number, secret: string | undefined): { url: string; origin: string } {
  const origin = `http://127.0.0.1:${port}`;
  const trimmed = (secret || '').trim();
  if (!trimmed) return { url: origin, origin };
  return { url: `http://${mihomoMixedAuthEntry(trimmed)}@127.0.0.1:${port}`, origin };
}

/**
 * The loopback proxy endpoint with the two spellings callers need: `url` is
 * dialable (userinfo included), `origin` is display-safe (`URL.origin` drops
 * userinfo). Without a secret the endpoint is userinfo-free.
 */
export function mihomoMixedProxyEndpoint(port: number, secret: string | undefined): { url: string; origin: string } {
  return loopbackProxyEndpoint(port, secret);
}

/** The sealed loopback HTTP listener used by the gateway's direct egress while
 *  TUN capture is active (its destination rule bypasses TUN via DIRECT). */
export function mihomoDirectProxyEndpoint(port: number, secret: string | undefined): { url: string; origin: string } {
  return loopbackProxyEndpoint(port, secret);
}

/**
 * SOCKS5 spelling of the same sealed listener: used for direct UDP relay while
 * TUN is active, because a raw `udp.send` would be captured by TUN and routed
 * straight back into the OCR SOCKS5 inlet (a loop). The mixed listener answers
 * UDP ASSOCIATE and its rule forwards DIRECT.
 */
export function mihomoDirectSocksEndpoint(port: number, secret: string | undefined): { url: string; origin: string } {
  const origin = `socks5://127.0.0.1:${port}`;
  const trimmed = (secret || '').trim();
  if (!trimmed) return { url: origin, origin };
  const { username, password } = mihomoAuthParts(trimmed);
  return {
    url: `socks5://${encodeURIComponent(username)}:${encodeURIComponent(password)}@127.0.0.1:${port}`,
    origin,
  };
}
