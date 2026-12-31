/**
 * `Retry-After` parsing — ONE parser, every reader (RFC 9110 §10.2.3).
 *
 * The contract these tests pin:
 *   - delay-seconds are read LOSSLESSLY. `0.5` is a stated half-second wait, not
 *     "no wait stated": `parseInt` reads it as 0, and 0-vs-absent selects a
 *     different (much longer) cooldown everywhere downstream.
 *   - An HTTP-date is honoured, not discarded. The RFC allows it and real
 *     gateways send it.
 *   - A date already in the past yields `0` ("retry now"), NEVER `undefined`.
 *     `undefined` is reserved for "the upstream named no wait at all".
 *   - Junk yields `undefined` — it never becomes a fabricated wait.
 *   - Numeric carriers (plugin executors hand the classifier a number) pass
 *     through with the same 0-vs-absent distinction.
 */
import { describe, expect, it } from 'bun:test';
import { parseRetryAfterSeconds, retryAfterFromError } from '../../src/utils/retry-after.js';

describe('parseRetryAfterSeconds — delay-seconds', () => {
  it('reads whole seconds', () => {
    expect(parseRetryAfterSeconds('30')).toBe(30);
    expect(parseRetryAfterSeconds('0')).toBe(0);
    expect(parseRetryAfterSeconds('  12  ')).toBe(12);
  });

  it('keeps a fractional wait instead of truncating it to 0', () => {
    // The regression this pins: parseInt('0.5') === 0, which downstream reads
    // as "no wait named" and answers with a full statistical cooldown.
    expect(parseRetryAfterSeconds('0.5')).toBe(0.5);
    expect(parseRetryAfterSeconds('1.25')).toBe(1.25);
  });

  it('treats a stated 0 as a fact, distinct from an absent header', () => {
    expect(parseRetryAfterSeconds('0')).toBe(0);
    expect(parseRetryAfterSeconds(undefined)).toBeUndefined();
  });
});

describe('parseRetryAfterSeconds — HTTP-date', () => {
  const now = Date.parse('Wed, 21 Oct 2015 07:28:00 GMT');

  it('converts a future date to the seconds until it', () => {
    expect(parseRetryAfterSeconds('Wed, 21 Oct 2015 07:28:30 GMT', now)).toBe(30);
  });

  it('clamps an expired date to 0 (retry now), not undefined', () => {
    expect(parseRetryAfterSeconds('Wed, 21 Oct 2015 07:27:00 GMT', now)).toBe(0);
    expect(parseRetryAfterSeconds('Wed, 21 Oct 2015 07:28:00 GMT', now)).toBe(0);
  });

  it('accepts the other two RFC 9110 date formats', () => {
    expect(parseRetryAfterSeconds('Wednesday, 21-Oct-15 07:28:30 GMT', now)).toBe(30);
    expect(parseRetryAfterSeconds('Wed Oct 21 07:28:30 2015', now)).toBe(30);
  });
});

describe('parseRetryAfterSeconds — absent and unparseable', () => {
  it('returns undefined for nothing stated', () => {
    expect(parseRetryAfterSeconds(null)).toBeUndefined();
    expect(parseRetryAfterSeconds(undefined)).toBeUndefined();
    expect(parseRetryAfterSeconds('')).toBeUndefined();
    expect(parseRetryAfterSeconds('   ')).toBeUndefined();
  });

  it('returns undefined for junk rather than inventing a wait', () => {
    expect(parseRetryAfterSeconds('soon')).toBeUndefined();
    expect(parseRetryAfterSeconds('-5')).toBeUndefined();
    // Date.parse('-5') is lenient enough to yield a calendar date; a signed
    // numeric string must never become a fabricated wait.
    expect(parseRetryAfterSeconds('+5')).toBeUndefined();
    expect(parseRetryAfterSeconds('30s')).toBeUndefined();
    expect(parseRetryAfterSeconds('NaN')).toBeUndefined();
  });
});

describe('parseRetryAfterSeconds — numeric carriers', () => {
  it('passes a finite number through unchanged', () => {
    expect(parseRetryAfterSeconds(30)).toBe(30);
    expect(parseRetryAfterSeconds(0.5)).toBe(0.5);
  });

  it('normalises a non-positive number to 0 and rejects non-finite ones', () => {
    expect(parseRetryAfterSeconds(0)).toBe(0);
    expect(parseRetryAfterSeconds(-3)).toBe(0);
    expect(parseRetryAfterSeconds(Number.NaN)).toBeUndefined();
    expect(parseRetryAfterSeconds(Number.POSITIVE_INFINITY)).toBeUndefined();
  });
});

describe('parseRetryAfterSeconds — strict RFC 9110 §5.6.7 UTC HTTP-date', () => {
  const now = Date.UTC(2015, 9, 21, 7, 28, 0);

  it('interprets asctime-date in UTC matching IMF-fixdate', () => {
    const imf = parseRetryAfterSeconds('Wed, 21 Oct 2015 07:28:30 GMT', now);
    const asctime = parseRetryAfterSeconds('Wed Oct 21 07:28:30 2015', now);
    expect(imf).toBe(30);
    expect(asctime).toBe(30);
    expect(parseRetryAfterSeconds('Wed Oct  1 07:28:30 2015', Date.UTC(2015, 9, 1, 7, 28, 0))).toBe(30);
  });

  it('rejects invalid calendar dates and Date.parse-lenient junk', () => {
    expect(parseRetryAfterSeconds('Sun, 31 Feb 2015 07:28:30 GMT', now)).toBeUndefined();
    expect(parseRetryAfterSeconds('foo 2099', now)).toBeUndefined();
    expect(parseRetryAfterSeconds('12-31', now)).toBeUndefined();
    expect(parseRetryAfterSeconds('1, 2', now)).toBeUndefined();
    expect(parseRetryAfterSeconds('30, 60', now)).toBeUndefined();
  });

  it('retryAfterFromError requires finite numeric retryAfterSeconds or falls back to headers', () => {
    expect(retryAfterFromError({ retryAfterSeconds: 12 })).toBe(12);
    expect(retryAfterFromError({ retryAfterSeconds: '30' })).toBeUndefined();
    expect(retryAfterFromError({ retryAfterSeconds: Number.NaN })).toBeUndefined();
    expect(retryAfterFromError({ headers: { 'Retry-After': '45' } })).toBe(45);
    expect(retryAfterFromError({ headers: new Headers({ 'retry-after': '18' }) })).toBe(18);
  });
});
