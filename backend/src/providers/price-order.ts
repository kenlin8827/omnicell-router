/**
 * Price ordering for the tier interior (ADR-0001 §2, cost mode only).
 *
 * `routing.mode: cost` promises "the cheapest tier that WORKS"; this module
 * makes that promise true BELOW the tier axis as well. It is a pure ordering
 * projection, never registry state: smart mode's weights ARE the operator's
 * quality statement and quality mode deliberately buys the pro tier, so only
 * the server-side cost pin passes `costOrder` down to the pool reads.
 *
 * The comparator is LEXICOGRAPHIC (input, then output, then cacheRead, then
 * id) rather than a blended token-mix estimate: a per-request mixture would
 * need an unowned ratio constant and would destabilize weighted rotation and
 * alias pricing, while a lexicographic order is exact, predictable, and
 * requires no new configuration. Accepted limitation: a model that is
 * marginally cheaper on input but vastly more expensive on output could win —
 * in practice input rate dominates the bill (89-91%) and output captures the
 * reasoning-model trap (4-5x within one input price band).
 */
import type { ModelRegistration } from '../config/types.js';

/**
 * Finite, non-negative price or `Infinity` — an unknown or malformed price can
 * never claim to be cheapest. A negative rate is not a discount (no vendor
 * bills one); accepting it would sort the model AHEAD of every real price, so
 * it is treated exactly like a missing price.
 */
export function priceOrInf(n: number | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : Infinity;
}

/** Total order over numbers; NaN never reaches here (see `priceOrInf`). */
export function cmpNumeric(a: number, b: number): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * Strict code-unit id comparison. Deliberately NOT `localeCompare`: locale
 * collation varies by ICU build and would make pool order environment-
 * dependent (the same reason `getModelsByUpstreamName` tiebreaks this way).
 */
function cmpId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Price-BUCKET comparator for tier-pool members: input rate, then output rate,
 * then cache-read rate. Returns 0 for two members inside the same bucket, so
 * the pool sort can fall through to the operator's declared order (weight desc,
 * rule-list position asc) INSIDE a bucket — the documented cost-mode contract.
 * Unpriced members bucket at `Infinity`, i.e. behind every priced member.
 */
export function comparePriceBucket(a: ModelRegistration, b: ModelRegistration): number {
  return (
    cmpNumeric(priceOrInf(a.pricing?.input), priceOrInf(b.pricing?.input)) ||
    cmpNumeric(priceOrInf(a.pricing?.output), priceOrInf(b.pricing?.output)) ||
    cmpNumeric(priceOrInf(a.pricing?.cacheRead), priceOrInf(b.pricing?.cacheRead))
  );
}

/**
 * TOTAL price-first order: the bucket comparison, then the id. Used where a
 * deterministic winner is required regardless of declared order — the bare-name
 * disambiguation in `getModelsByUpstreamName`. A pool sort must NOT use this:
 * inside a price bucket it would replace the operator's declared order with
 * alphabetical order.
 */
export function comparePriceThenId(a: ModelRegistration, b: ModelRegistration): number {
  return comparePriceBucket(a, b) || cmpId(a.id, b.id);
}

/**
 * True when two members sit in the same price bucket (all three billing
 * rates equal). Cost-mode rotation draws only inside `models[0]`'s bucket, so
 * equal-priced members keep sharing turns evenly while a pricier member is
 * never drawn ahead of a cheaper one.
 */
export function samePriceBucket(a: ModelRegistration, b: ModelRegistration): boolean {
  return (
    priceOrInf(a.pricing?.input) === priceOrInf(b.pricing?.input) &&
    priceOrInf(a.pricing?.output) === priceOrInf(b.pricing?.output) &&
    priceOrInf(a.pricing?.cacheRead) === priceOrInf(b.pricing?.cacheRead)
  );
}
