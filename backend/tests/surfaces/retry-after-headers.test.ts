/**
 * Terminal `Retry-After` — the wait the gateway hands BACK when it cannot wait.
 *
 * The contract these tests pin:
 *   - Only 429 and 503 carry the field (RFC 9110 §10.2.3). A 400/401/402/500 gets
 *     none: waiting fixes nothing there, and advertising a wait invites a retry
 *     that fails identically.
 *   - The upstream's stated seconds survive, rounded UP to whole seconds — the
 *     header grammar has no fractions, and rounding down would tell the client
 *     to come back before the vendor is ready.
 *   - A sub-second stated wait still means "not this instant" → at least 1.
 *   - No stated wait → no header. The gateway never fabricates a backoff.
 *   - `RateLimit-Limit` / `-Remaining` / `-Reset` are NOT emitted here: they
 *     describe OUR admission window, which this path does not own.
 */
import { describe, expect, it } from 'bun:test';
import { retryAfterHeaders } from '../../src/surfaces/retry-after-headers.js';

describe('retryAfterHeaders — status gate', () => {
  it('emits the wait on 429 and 503', () => {
    expect(retryAfterHeaders({ retryAfterSeconds: 30 }, 429)).toEqual({ 'retry-after': '30' });
    expect(retryAfterHeaders({ retryAfterSeconds: 30 }, 503)).toEqual({ 'retry-after': '30' });
  });

  it('emits nothing on statuses where waiting cannot help', () => {
    for (const status of [400, 401, 402, 403, 404, 500, 502, 504]) {
      expect(retryAfterHeaders({ retryAfterSeconds: 30 }, status)).toBeUndefined();
    }
  });
});

describe('retryAfterHeaders — the stated value', () => {
  it('rounds a fractional wait UP to whole seconds', () => {
    expect(retryAfterHeaders({ retryAfterSeconds: 0.5 }, 429)).toEqual({ 'retry-after': '1' });
    expect(retryAfterHeaders({ retryAfterSeconds: 29.1 }, 429)).toEqual({ 'retry-after': '30' });
  });

  it('never tells the client to retry this instant', () => {
    expect(retryAfterHeaders({ retryAfterSeconds: 0 }, 429)).toEqual({ 'retry-after': '1' });
  });

  it('carries a long vendor queue intact', () => {
    expect(retryAfterHeaders({ retryAfterSeconds: 300 }, 429)).toEqual({ 'retry-after': '300' });
  });
});

describe('retryAfterHeaders — no fabricated wait', () => {
  it('emits nothing when the upstream named no wait', () => {
    expect(retryAfterHeaders(new Error('boom'), 429)).toBeUndefined();
    expect(retryAfterHeaders({}, 429)).toBeUndefined();
    expect(retryAfterHeaders(null, 429)).toBeUndefined();
    expect(retryAfterHeaders(undefined, 429)).toBeUndefined();
    expect(retryAfterHeaders('429', 429)).toBeUndefined();
  });

  it('rejects a non-numeric or non-finite carrier', () => {
    expect(retryAfterHeaders({ retryAfterSeconds: '30' }, 429)).toBeUndefined();
    expect(retryAfterHeaders({ retryAfterSeconds: Number.NaN }, 429)).toBeUndefined();
    expect(retryAfterHeaders({ retryAfterSeconds: Number.POSITIVE_INFINITY }, 429)).toBeUndefined();
  });

  it('never reports our own admission window on an upstream wait', () => {
    const headers = retryAfterHeaders({ retryAfterSeconds: 30 }, 429)!;
    expect(Object.keys(headers)).toEqual(['retry-after']);
  });
});