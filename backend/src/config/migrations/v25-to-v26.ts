/**
 * Migration v25 → v26 — window-based failover, exact retry count.
 *
 * v26 RETIRES `resilience.retry.failover.maxAttempts`: the failover walk is no
 * longer bounded by an attempt count — it walks the healthy candidate chain
 * until one succeeds or `resilience.retry.failover.windowMs` (ms, default
 * 180000) expires. `retry.inplace.maxAttempts` now means the exact extra-retry
 * count for EVERY candidate (default 2 — a transient 503 is retried twice with
 * exponential backoff) instead of a cheap-retry cap with a last-hope floor.
 *
 * The layout table is unchanged: `resilience.retry` is one whole-node row
 * (added at v1), so the new `failover.windowMs` rides it and an absent key is
 * never materialised — `loadConfig` resolves the default. The step only
 * strips the retired key so it can never re-persist. Business clamping stays
 * in `loadConfig` (ADR-0016).
 *
 * FROZEN after release: later schema versions MUST NOT edit this file — the
 * chain only appends. `schema.ts` binds `SECTION_MOVES_V26` as the CURRENT
 * layout (see LATEST_LAYOUT there) — bump that pointer when v27 ships.
 */
import { SECTION_MOVES_V25, type DiskConfigV25 } from './v24-to-v25.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

/** THE v26 layout: unchanged from v25 — `windowMs` rides the `resilience.retry` node. */
export const SECTION_MOVES_V26: ReadonlyArray<SectionMove> = SECTION_MOVES_V25;

/** Disk format of schemaVersion 26: v25 without the retired
 *  `resilience.retry.failover.maxAttempts` key (`DiskRetryConfigV1` derives from
 *  the runtime `RetryConfig`, which already carries `windowMs`). */
export type DiskConfigV26 = DiskConfigV25;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export const migrationV25ToV26: Migration = {
  from: 25,
  to: 26,
  warn: [
    'schemaVersion 26 retires retry.failover.maxAttempts: failover now walks the healthy candidate chain within retry.failover.windowMs (ms, default 180000) instead of stopping at an attempt count, and retry.inplace.maxAttempts (default 2) is the exact in-place retry count for every candidate, including a transient 503. No other value changes on upgrade',
  ],
  // Pure shape transform: strip the retired key, copy the path so the input
  // object is never mutated; leave the rest of the tree untouched.
  migrate: (raw) => {
    const resilience = asRecord(raw.resilience);
    const retry = resilience ? asRecord(resilience.retry) : null;
    const failover = retry ? asRecord(retry.failover) : null;
    if (!resilience || !retry || !failover || !('maxAttempts' in failover)) return { ...raw };
    const nextFailover = { ...failover };
    delete nextFailover.maxAttempts;
    const nextRetry: Record<string, unknown> = { ...retry };
    if (Object.keys(nextFailover).length > 0) nextRetry.failover = nextFailover;
    else delete nextRetry.failover;
    return { ...raw, resilience: { ...resilience, retry: nextRetry } };
  },
};
