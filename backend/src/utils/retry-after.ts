const MONTHS: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

// RFC 9110 §5.6.7 HTTP-date grammars (all three are always GMT/UTC).
const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?: (\d)|(\d{2})) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

function buildUtcEpochMs(
  year: number,
  monthName: string,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | undefined {
  const month = MONTHS[monthName];
  if (month === undefined) return undefined;
  if (hour > 23 || minute > 59 || second > 60) return undefined;
  // RFC 9110 §5.6.7 permits leap second 60; Date.UTC rolls 60 to the next minute,
  // so validate calendar date fields against second === 60 ? 59 : second.
  const checkSecond = second === 60 ? 59 : second;
  const check = new Date(Date.UTC(year, month, day, hour, minute, checkSecond));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month ||
    check.getUTCDate() !== day
  ) {
    return undefined;
  }
  return Date.UTC(year, month, day, hour, minute, second);
}

/**
 * Parse an RFC 9110 §5.6.7 HTTP-date strictly in UTC/GMT.
 * Avoids `Date.parse()` because it interprets `asctime-date` in local OS time
 * and accepts arbitrary non-HTTP-date junk (e.g. "foo 2099", "12-31").
 */
function parseHttpDateMs(raw: string, nowMs: number): number | undefined {
  let match = IMF_FIXDATE_RE.exec(raw);
  if (match) {
    return buildUtcEpochMs(
      Number(match[3]),
      match[2],
      Number(match[1]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6]),
    );
  }

  match = RFC850_DATE_RE.exec(raw);
  if (match) {
    const yy = Number(match[3]);
    // RFC 9110 §5.6.7 50-year sliding window: a two-digit year appearing to be
    // more than 50 years in the future represents the most recent year in the past
    // that had the same last two digits.
    const currentYear = new Date(nowMs).getUTCFullYear();
    const centuryBase = Math.floor(currentYear / 100) * 100;
    let year = centuryBase + yy;
    if (year - currentYear > 50) year -= 100;
    else if (currentYear - year > 50) year += 100;
    return buildUtcEpochMs(
      year,
      match[2],
      Number(match[1]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6]),
    );
  }

  match = ASCTIME_DATE_RE.exec(raw);
  if (match) {
    const dayStr = match[2] ?? match[3];
    return buildUtcEpochMs(
      Number(match[7]),
      match[1],
      Number(dayStr),
      Number(match[4]),
      Number(match[5]),
      Number(match[6]),
    );
  }

  return undefined;
}

/**
 * `Retry-After` — ONE parser for every reader (RFC 9110 §10.2.3).
 *
 * The field has two grammars and a vendor reality that is wider than both:
 *
 *   Retry-After: 30            delay-seconds (the RFC's `1*DIGIT`)
 *   Retry-After: Wed, 21 Oct 2015 07:28:00 GMT   HTTP-date
 *   Retry-After: 0.5           fractional seconds — not legal per the RFC, but
 *                              gateways and load balancers do send it, and
 *                              reading it as `0` (what `parseInt` does) turns a
 *                              stated half-second wait into "no wait stated",
 *                              which is the one answer that costs a full
 *                              statistical cooldown.
 *
 * So: parse losslessly (`Number`, never `parseInt`), accept all three RFC 9110
 * §5.6.7 HTTP-date formats strictly in UTC, and never silently discard a value
 * the upstream actually stated. A date already in the past means "retry now"
 * and yields `0`, NOT `undefined` — the distinction is load-bearing, because
 * `undefined` means "the upstream named no wait" and selects a different (much
 * longer) cooldown everywhere downstream. Callers therefore test
 * `!== undefined`, never truthiness.
 *
 * Returns seconds, possibly fractional. `undefined` = absent or unparseable.
 */
export function parseRetryAfterSeconds(
  value: string | number | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    return value > 0 ? value : 0;
  }
  if (typeof value !== 'string') return undefined;
  const raw = value.trim();
  if (!raw) return undefined;

  // delay-seconds, with the fractional extension described above.
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isFinite(seconds) ? seconds : undefined;
  }

  // Strictly parse the three RFC 9110 §5.6.7 HTTP-date formats in UTC.
  const at = parseHttpDateMs(raw, nowMs);
  if (at === undefined) return undefined;
  return Math.max(0, (at - nowMs) / 1000);
}

/** Read a `Retry-After` header value case-insensitively from Fetch `Headers` or a plain object. */
export function extractRetryAfterHeader(headers: unknown): string | number | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const h = headers as { get?: (name: string) => string | null } & Record<string, unknown>;
  if (typeof h.get === 'function') {
    const val = h.get('retry-after');
    return typeof val === 'string' ? val : undefined;
  }
  for (const [key, val] of Object.entries(h)) {
    if (key.toLowerCase() !== 'retry-after') continue;
    if (typeof val === 'string') return val;
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (Array.isArray(val)) {
      const first = val[0];
      if (typeof first === 'string') return first;
      if (typeof first === 'number' && Number.isFinite(first)) return first;
    }
  }
  return undefined;
}

/**
 * Extract a parsed `Retry-After` wait (in seconds) from an error object.
 * Checks `err.retryAfterSeconds` first (must be a finite non-negative number
 * when defined — non-numeric carriers are rejected, not coerced), then falls
 * back to reading `Retry-After` from `err.headers` when `retryAfterSeconds` is
 * absent.
 */
export function retryAfterFromError(err: unknown, nowMs: number = Date.now()): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { retryAfterSeconds?: unknown; headers?: unknown };
  if (e.retryAfterSeconds !== undefined) {
    return typeof e.retryAfterSeconds === 'number' &&
      Number.isFinite(e.retryAfterSeconds) &&
      e.retryAfterSeconds >= 0
      ? e.retryAfterSeconds
      : undefined;
  }
  const header = extractRetryAfterHeader(e.headers);
  return header !== undefined ? parseRetryAfterSeconds(header, nowMs) : undefined;
}
