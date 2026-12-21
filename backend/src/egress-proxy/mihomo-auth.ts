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
