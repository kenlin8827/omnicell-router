/**
 * Outbound client identity shaping (ADR-0052).
 *
 * The gateway READS the client's identity — client profile memory, routing,
 * request capture and the per-client catalog all depend on seeing exactly what
 * the harness sent. This module is deliberately on the OTHER side of that
 * line: it runs at the outbound seam, immediately before an upstream dial, and
 * shapes the HEADERS the upstream sees. Inbound is never touched.
 *
 * HEADERS ONLY, by design. An earlier draft also rewrote message CONTENT
 * (dropping leading `x-anthropic-*` lines from the body). That was wrong for a
 * gateway: the body is the operator's prompt, and a router that silently edits
 * it is one bug away from corrupting a turn in a way nobody can reproduce from
 * the capture. Content-level fingerprint removal stays where it belongs — in
 * the provider plugin that knows the upstream's rule (workbuddy-models strips
 * the Claude Code billing line itself).
 *
 * Two axes, both operator-owned:
 *   - `stripRequestHeaders` — header NAMES to drop (glob, case-insensitive).
 *   - `appendRequestHeaders` — `Name: Value` rows to add/override, applied
 *     AFTER the strip so an operator can pin the identity the upstream wants.
 *
 * There is NO runtime default fallback. An absent or empty list means exactly
 * what it says. The shipped defaults are materialised ON DISK by the v18→v19
 * migration, so "what the gateway does" is always visible in config.yaml
 * rather than hidden in a code path an empty box can silently re-enable.
 *
 * Everything here fails OPEN: a malformed pattern or an unparseable row leaves
 * the request exactly as it was. An identity rule must never be the reason a
 * turn fails.
 */
import { getRuntimeConfigRef } from '../config/runtime.js';

/** Operator-facing config (`config.yaml` → runtime `clientIdentity`). */
export interface ClientIdentityConfig {
  /**
   * Request-header NAME patterns to drop before the upstream dial. `*` is a
   * wildcard; matching is case-insensitive and whole-name.
   */
  stripRequestHeaders?: string[];
  /**
   * `Name: Value` rows to set on the outbound request, applied after the
   * strip. A malformed row is skipped, never thrown.
   */
  appendRequestHeaders?: string[];
}

/** The values the v18→v19 migration writes into a file that has no section. */
export const DEFAULT_STRIP_REQUEST_HEADERS = ['x-anthropic-*'] as const;
export const DEFAULT_APPEND_REQUEST_HEADERS: readonly string[] = [];

/**
 * Headers an operator row may never write. `Authorization` carries the
 * credential the gateway selected — letting a config row overwrite it would
 * authenticate the call as whatever the row says, which is a credential
 * injection, not an identity tweak.
 */
const PROTECTED_HEADERS = new Set(['authorization', 'proxy-authorization', 'host', 'content-length']);

function escapePattern(marker: string): string {
  return marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*');
}

/** One operator pattern → a whole-header-name matcher, or null when unusable. */
export function headerNamePattern(marker: string): RegExp | null {
  const trimmed = marker.trim();
  if (!trimmed) return null;
  try {
    return new RegExp(`^${escapePattern(trimmed)}$`, 'i');
  } catch {
    // Unreachable in practice — every regex metacharacter is escaped, so a
    // typo degrades to a literal rather than a throw. Kept as the contract:
    // an identity rule must never be the reason a turn fails.
    return null;
  }
}

/**
 * Compile the strip list. An absent/empty list compiles to NOTHING — no
 * fallback (see the module docstring): the on-disk value is the whole truth.
 */
export function compileStripPatterns(raw: unknown): RegExp[] {
  const source = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : [];
  const out: RegExp[] = [];
  for (const marker of source) {
    const re = headerNamePattern(marker);
    if (re) out.push(re);
  }
  return out;
}

/**
 * A header NAME is an RFC 7230 token — the exact set undici's `Headers.set`
 * accepts. Validating here (not just for whitespace) means a row that would
 * throw mid-dial is skipped at parse time instead.
 */
const HEADER_NAME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * One `Name: Value` row → a pair, or null when the row is unusable. The VALUE
 * is validated too: undici's `Headers.set` throws on `\r` / `\n` / control
 * characters (a multi-line paste like `X-Note: line one\nline two` is a
 * plausible operator row), and a throw here would escape into `proxiedFetch`
 * mid-dial and fail the turn — violating the fail-open contract.
 */
export function parseHeaderRow(row: unknown): { name: string; value: string } | null {
  if (typeof row !== 'string') return null;
  const trimmed = row.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const idx = trimmed.indexOf(':');
  if (idx <= 0) return null; // no colon, or a colon-led row with no name
  const name = trimmed.slice(0, idx).trim();
  const value = trimmed.slice(idx + 1).trim();
  if (!HEADER_NAME_TOKEN.test(name)) return null;
  if (PROTECTED_HEADERS.has(name.toLowerCase())) return null;
  // Reject exactly what undici rejects: CR / LF / control bytes. HTAB (0x09)
  // is a legal header-value byte (RFC 7230 field-content) and undici accepts
  // it, so it is deliberately allowed through.
  if (/[\r\n\u0000-\u0008\u000b-\u001f\u007f]/.test(value)) return null;
  return { name, value };
}

/** The live operator config, or an empty object when nothing is registered. */
export function resolveClientIdentityConfig(): ClientIdentityConfig {
  return (getRuntimeConfigRef()?.clientIdentity ?? {}) as ClientIdentityConfig;
}

interface CompiledIdentity {
  patterns: RegExp[];
  rows: { name: string; value: string }[];
}

/**
 * Compiled identity rules, cached per config object. The runtime config view
 * replaces `clientIdentity` with a fresh object on every save
 * (`syncRuntimeAuthView`) rather than mutating it in place, so object identity
 * is a sound cache key: a save invalidates, every dial between saves hits.
 * This keeps the per-dial cost of `applyOutboundIdentity` at one WeakMap
 * lookup — no regex recompilation, no row re-parsing on the hot path.
 */
const compiledCache = new WeakMap<object, CompiledIdentity>();

function compileIdentity(config: ClientIdentityConfig): CompiledIdentity {
  // At runtime `config` may be anything a caller passed; only a non-null
  // object can be a WeakMap key, so anything else compiles uncached.
  const compile = (): CompiledIdentity => ({
    patterns: compileStripPatterns(config?.stripRequestHeaders),
    rows: (Array.isArray(config?.appendRequestHeaders) ? config.appendRequestHeaders : [])
      .map(parseHeaderRow)
      .filter((r) => r !== null),
  });
  if (typeof config !== 'object' || config === null) return compile();
  let compiled = compiledCache.get(config);
  if (!compiled) {
    compiled = compile();
    compiledCache.set(config, compiled);
  }
  return compiled;
}

/**
 * The `HeadersInit` shapes fetch accepts. Spelled out because the backend's
 * tsconfig does not pull the DOM lib that declares the global name.
 */
export type OutboundHeaders = Headers | string[][] | Record<string, string | readonly string[]>;

/** Remove matching headers from any accepted header shape. */
export function stripHeaders(headers: OutboundHeaders | undefined, patterns: readonly RegExp[]): OutboundHeaders | undefined {
  if (!headers || patterns.length === 0) return headers;
  const drops = (name: string): boolean => patterns.some((p) => (p.lastIndex = 0, p.test(name)));
  let touched = false;

  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    // Scan first; skip the copy entirely when no name matches — the common
    // "pattern present but nothing to strip" case must not allocate.
    for (const name of [...headers.keys()]) {
      if (drops(name)) {
        touched = true;
        break;
      }
    }
    if (!touched) return headers;
    const next = new Headers(headers);
    for (const name of [...next.keys()]) if (drops(name)) next.delete(name);
    return next;
  }
  if (Array.isArray(headers)) {
    const next = headers.filter(([name]) => !drops(name));
    return next.length === headers.length ? headers : next;
  }
  const entries = Object.entries(headers as Record<string, string | readonly string[]>);
  const kept = entries.filter(([name]) => !drops(name));
  if (kept.length === entries.length) return headers;
  return Object.fromEntries(kept);
}

/** Apply `Name: Value` rows, overriding any same-named header already present. */
export function appendHeaders(headers: OutboundHeaders | undefined, rows: readonly { name: string; value: string }[]): OutboundHeaders | undefined {
  if (rows.length === 0) return headers;
  const next = new Headers(headers as ConstructorParameters<typeof Headers>[0]);
  for (const { name, value } of rows) next.set(name, value);
  return next;
}

/**
 * The outbound seam. Returns `init` untouched when nothing matched, so the
 * common case allocates nothing and the caller can pass the result straight to
 * fetch. The body is NEVER touched.
 *
 * Compiled rules are cached per config object, so the steady-state cost is one
 * WeakMap lookup plus (only when patterns exist) a key scan. The whole shaping
 * step is wrapped defensively: anything unexpected throws OUT of the seam as
 * the untouched `init`, never into `proxiedFetch` — an identity rule must
 * never be the reason a turn fails.
 */
export function applyOutboundIdentity(init: RequestInit = {}, config: ClientIdentityConfig = resolveClientIdentityConfig()): RequestInit {
  try {
    const { patterns, rows } = compileIdentity(config);
    if (patterns.length === 0 && rows.length === 0) return init;

    const stripped = stripHeaders(init.headers, patterns);
    // Append LAST: an operator pinning an identity field must win over a strip
    // pattern that happens to match the same name.
    const next = appendHeaders(stripped, rows);
    if (next === init.headers) return init;
    // `Headers` normalises casing and joins duplicates, so any change is handed
    // back in that one shape — a caller must never have to branch on which
    // `HeadersInit` variant it passed in.
    return { ...init, headers: next instanceof Headers ? next : new Headers(next as ConstructorParameters<typeof Headers>[0]) };
  } catch {
    // Fail OPEN. `parseHeaderRow` rejects values undici would reject, so this
    // is unreachable for operator rows in practice — it guards against future
    // code changes reintroducing a throw at the dial.
    return init;
  }
}
