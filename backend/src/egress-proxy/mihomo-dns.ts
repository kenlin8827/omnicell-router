import net from 'node:net';
import { DEFAULT_MIHOMO_DNS_NAMESERVERS, MIHOMO_DNS_NAMESERVERS_MAX } from '../config/defaults.js';

const DNS_SCHEMES = new Set(['udp:', 'tcp:', 'tls:', 'https:', 'quic:']);

/**
 * Validate one upstream resolver entry: `system`, a bare IP literal, or an
 * IP-literal DNS URL (udp/tcp/tls/https/quic). Hostnames are refused — resolving
 * them would need a resolver before the resolver exists, and the fallback is a
 * plaintext local lookup (the leak this setting closes). `#` fragments are
 * refused too: the renderer appends the outbound proxy itself.
 */
export function normalizeMihomoDnsNameserver(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > 256 || /\s/.test(value) || value.includes('#')) return null;
  if (value.toLowerCase() === 'system') return 'system';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    const bare = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
    return net.isIP(bare) ? value : null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!DNS_SCHEMES.has(url.protocol)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return net.isIP(host) ? value : null;
}

/** Deduped, capped, validated resolver list; empty/absent falls back to the
 *  shipped encrypted defaults so a save can never erase leak protection. */
export function sanitizeMihomoDnsNameservers(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...DEFAULT_MIHOMO_DNS_NAMESERVERS];
  const out: string[] = [];
  for (const item of raw) {
    const value = normalizeMihomoDnsNameserver(item);
    if (!value || out.includes(value)) continue;
    out.push(value);
    if (out.length >= MIHOMO_DNS_NAMESERVERS_MAX) break;
  }
  return out.length ? out : [...DEFAULT_MIHOMO_DNS_NAMESERVERS];
}
