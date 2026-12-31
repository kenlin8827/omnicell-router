import { retryAfterFromError } from '../utils/retry-after.js';

/**
 * Terminal-error `Retry-After` — the ONE place a gateway-authored failure turns
 * an upstream's stated wait into a response header.
 *
 * Why it exists: when the in-place budget cannot cover the wait the vendor named
 * and no other candidate is left, the gateway must not simply discard that
 * number. An agent client that receives `Retry-After` sleeps exactly that long
 * and retries on its own; without it the same client either gives up or
 * hot-loops. Handing the wait back is what makes a long queue survivable without
 * the gateway holding a socket open for it (ADR-0023).
 *
 * Scope rules, both deliberate:
 *   - RFC 9110 §10.2.3 names 503 and 429 (and 3xx) as the statuses that carry the
 *     field. A 400/401/402/500 gets no `Retry-After`: nothing about waiting fixes
 *     those, and advertising a wait invites a retry that fails identically.
 *   - Only `Retry-After` is emitted, NOT `RateLimit-Limit` / `-Remaining` /
 *     `-Reset`. Those describe OUR admission window (the inbound denial path in
 *     `server.ts` / `gateway-chat.ts` owns them, where a limit is actually
 *     known). This wait is the upstream's, and we have no local quota to report.
 *
 * `Math.max(1, ceil(...))` matches the inbound path's formula: the header grammar
 * is whole seconds, and a stated sub-second wait still means "not this instant".
 */
export function retryAfterHeaders(err: unknown, status: number): Record<string, string> | undefined {
  if (status !== 429 && status !== 503) return undefined;
  const seconds = retryAfterFromError(err);
  if (seconds === undefined) return undefined;
  return { 'retry-after': String(Math.max(1, Math.ceil(seconds))) };
}
