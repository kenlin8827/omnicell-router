import { describe, it, expect } from 'bun:test';
import {
  comparePriceThenId,
  samePriceBucket,
  priceOrInf,
  cmpNumeric,
} from '../../src/providers/price-order.js';
import type { ModelRegistration, ModelPricing } from '../../src/config/types.js';

/**
 * Cost-mode tier-interior ordering (ADR-0001 §2). The comparator is the ONE
 * price vocabulary the registry sorts a pool by under `routing.mode === 'cost'`;
 * a wrong axis order (or a locale-dependent id tiebreak) silently reorders which
 * model serves, so it is pinned here independently of the registry.
 */

const m = (id: string, pricing?: ModelPricing): ModelRegistration => ({
  id,
  provider: 'p',
  upstreamModel: id,
  ...(pricing ? { pricing } : {}),
});

const P = (input: number, output = input * 5, cacheRead = input / 10): ModelPricing => ({
  input,
  output,
  cacheRead,
});

describe('priceOrInf / cmpNumeric', () => {
  it('treats missing and non-finite prices as Infinity (unpriceable, never free)', () => {
    expect(priceOrInf(undefined)).toBe(Infinity);
    expect(priceOrInf(NaN)).toBe(Infinity);
    expect(priceOrInf(Infinity)).toBe(Infinity);
    expect(priceOrInf(-Infinity)).toBe(Infinity);
    expect(priceOrInf(0)).toBe(0);
    expect(priceOrInf(2.5)).toBe(2.5);
  });

  it('treats a NEGATIVE price as Infinity (never the cheapest)', () => {
    // A malformed negative rate must not sort ahead of every real price.
    expect(priceOrInf(-0.01)).toBe(Infinity);
    expect(priceOrInf(-5)).toBe(Infinity);
  });

  it('orders numerics ascending and returns 0 for equal (incl. NaN→Inf pair)', () => {
    expect(cmpNumeric(1, 2)).toBe(-1);
    expect(cmpNumeric(2, 1)).toBe(1);
    expect(cmpNumeric(2, 2)).toBe(0);
    expect(cmpNumeric(Infinity, Infinity)).toBe(0);
  });
});

describe('comparePriceThenId — lexicographic input → output → cacheRead → id', () => {
  it('input dominates output and cacheRead', () => {
    const cheapInput = m('a', P(1, 100, 10));
    const priceyInput = m('b', P(2, 1, 0.01));
    expect(comparePriceThenId(cheapInput, priceyInput)).toBeLessThan(0);
  });

  it('output breaks an input tie before cacheRead', () => {
    const cheapOut = m('a', P(3, 10, 999));
    const priceyOut = m('b', P(3, 20, 0.001));
    expect(comparePriceThenId(cheapOut, priceyOut)).toBeLessThan(0);
  });

  it('cacheRead breaks an input+output tie', () => {
    const cheapCache = m('a', P(3, 15, 0.1));
    const priceyCache = m('b', P(3, 15, 0.2));
    expect(comparePriceThenId(cheapCache, priceyCache)).toBeLessThan(0);
  });

  it('id breaks a full price tie by strict code unit, NOT locale collation', () => {
    const upper = m('B', P(1));
    const lower = m('a', P(1));
    // 'a' (0x61) > 'B' (0x42) in code units → the uppercase id sorts first.
    // localeCompare('a','B') would report a < B — the difference this pins.
    expect(comparePriceThenId(upper, lower)).toBeLessThan(0);
    expect(comparePriceThenId(lower, upper)).toBeGreaterThan(0);
    expect(comparePriceThenId(upper, upper)).toBe(0);
  });

  it('an unpriced model sorts AFTER every priced one', () => {
    const priced = m('z', P(9999, 99999, 9999));
    const unpriced = m('a');
    expect(comparePriceThenId(priced, unpriced)).toBeLessThan(0);
    expect(comparePriceThenId(unpriced, priced)).toBeGreaterThan(0);
  });

  it('two unpriced models fall back to the id tiebreak', () => {
    expect(comparePriceThenId(m('a'), m('b'))).toBeLessThan(0);
  });

  it('is a strict weak ordering (sortable, antisymmetric)', () => {
    const list = [m('c', P(3)), m('a', P(1)), m('b', P(2)), m('d')];
    const sorted = [...list].sort(comparePriceThenId).map((x) => x.id);
    expect(sorted).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('samePriceBucket — the rotation bucket predicate', () => {
  it('is true only when all three rates are equal', () => {
    expect(samePriceBucket(m('a', P(3, 15, 0.3)), m('b', P(3, 15, 0.3)))).toBe(true);
    expect(samePriceBucket(m('a', P(3, 15, 0.3)), m('b', P(3, 15, 0.4)))).toBe(false);
    expect(samePriceBucket(m('a', P(3, 15, 0.3)), m('b', P(3, 16, 0.3)))).toBe(false);
    expect(samePriceBucket(m('a', P(3, 15, 0.3)), m('b', P(4, 15, 0.3)))).toBe(false);
  });

  it('treats two unpriced models as one bucket', () => {
    expect(samePriceBucket(m('a'), m('b'))).toBe(true);
  });

  it('ignores id (ids must differ inside a bucket)', () => {
    expect(samePriceBucket(m('x', P(1)), m('y', P(1)))).toBe(true);
  });
});
