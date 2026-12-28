/**
 * Small shared display helpers for console pages.
 */

/**
 * Session IDs are client-supplied verbatim (explicit session header wins) and
 * some clients send a whole JSON blob (e.g. {"device_id":"...","account_uuid":
 * "","session_id":"<uuid>"}). For display, extract the inner session_id when
 * parseable; otherwise show the id in full (never middle-abbreviated — users
 * need to match ids across pages). Long ids wrap via the table's word-break.
 */
export const formatSessionId = (raw: string): string => {
  try {
    const parsed = JSON.parse(raw) as { session_id?: unknown };
    if (parsed && typeof parsed === 'object' && typeof parsed.session_id === 'string' && parsed.session_id) {
      return parsed.session_id;
    }
  } catch {
    /* plain string id */
  }
  return raw;
};

/**
 * Head-truncated id for dense lists (GitHub short-SHA style): first `n`
 * chars + ellipsis. Pair with a full-value tooltip; search accepts fragments.
 */
export const shortId = (id: string, n = 16): string =>
  id.length <= n ? id : `${id.slice(0, n)}…`;

/**
 * Output speed (industry "tokens per second", the inverse of TPOT): completion
 * tokens per second of the decode window — first forwarded chunk → stream
 * fully drained. TTFT, prefill and any failed attempts before the commit are
 * excluded, which is the boundary OTel's `time_per_output_token` and
 * Artificial Analysis' per-query speed use. Note OpenRouter's `Throughput` is
 * a WIDER window (request sent → last token — TTFT included), so its figure
 * reads lower for the same model and the two must never be compared directly;
 * the console states this in the column tooltip.
 * Null when the turn never streamed (genMs undefined) — callers render '—',
 * never a synthesized number.
 */
export const decodeRate = (outputTokens: number, genMs: number | undefined): number | null =>
  outputTokens > 0 && typeof genMs === 'number' && genMs > 0 ? (outputTokens / genMs) * 1000 : null;

/** Compact tok/s label: whole number at ≥ 10, one decimal below; null → '—'. */
export const formatRate = (rate: number | null): string =>
  rate === null ? '—' : rate >= 10 ? String(Math.round(rate)) : rate.toFixed(1);

/**
 * Output-speed label for a token-per-second figure. Kept separate from
 * `formatRate` because this one is a serving metric shown next to latencies:
 * a 4-digit value would overflow its column, so ≥1000 collapses to 1.2K.
 * The value is output tokens ÷ decode window (first streamed chunk → stream
 * end) — OTel's `time_per_output_token` inverted, and the same "per query,
 * after the first token" boundary Artificial Analysis uses for its
 * agentic/system load tests. OpenRouter's `Throughput` is a WIDER window
 * (request sent → last token) and therefore reads lower for the same model;
 * the tooltip states this so nobody compares the two directly.
 */
const SPEED_COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
export const formatSpeed = (rate: number | null): string =>
  rate === null ? '—' : rate >= 1000 ? SPEED_COMPACT.format(rate) : formatRate(rate);

/** GiB with one decimal — the unit every model / VRAM / RAM readout uses.
 *  One definition: the local pages used to carry private copies. The label is
 *  GiB, not GB: the divisor is 1024^3, and the disk guard reports the same
 *  unit. Calling it GB made a three-shard 119.9 GiB row read as "needs 130 GB"
 *  in the install error and look like a false alarm. */
export const fmtGiB = (bytes: number): string => `${(bytes / 1_073_741_824).toFixed(1)} GiB`;

/**
 * Recorded-cost display: 2–6 fraction digits with trailing zeros trimmed
 * ($0.000123 per-request precise, $2.50 aggregate-clean). en-US fixed so
 * the grouping stays stable across locales (labels are translated, numbers
 * are data).
 */
/**
 * Placeholder for a cost figure that does not EXIST (as opposed to one that is
 * zero). An unpriced model — the vendor bills in credits and published no
 * dollar price — must read as "unknown", never as "free".
 */
export const COST_UNKNOWN = '—';

export const formatCost = (usd: number | undefined): string =>
  usd === undefined
    ? COST_UNKNOWN
    : '$' + usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });

/**
 * Dense-table cost label. Same intent as `formatCost`, but capped at the width
 * a fixed column can actually hold: sub-dollar figures keep their 6 decimals
 * (that is where precision carries information — $0.000123 vs $0.000124), and
 * dollar-and-above figures stop at 2, because `$267.469544` (11 glyphs) is
 * wider than any sane cost column and the excess decimals never matter at that
 * scale. Pair with `formatCost` in the cell's tooltip for the exact value.
 */
export const formatCostCompact = (usd: number | undefined): string =>
  usd === undefined
    ? COST_UNKNOWN
    : '$' +
      usd.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: Math.abs(usd) >= 1 ? 2 : 6,
      });

/**
 * Locale-formatted wall-clock label for a timestamp a peer reported (ISO
 * string or epoch ms). Returns '' when there is no usable time: absent, not
 * parseable, or a non-positive instant.
 *
 * The non-positive rule is about protocol zero values, not epochs — Go's
 * `time.Time` marshals "never happened" as `0001-01-01T00:00:00Z`, which
 * parses fine and is a huge NEGATIVE epoch. Rendering it verbatim ("updated
 * 0001-01-01T00:00:00Z") is exactly the bug this helper exists to prevent, so
 * callers hide the whole label on ''. Pair with the raw value as a `title`
 * when the exact instant matters.
 */
export const formatTimestamp = (value: string | number | null | undefined): string => {
  if (value === null || value === undefined || value === '') return '';
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  return new Date(ms).toLocaleString();
};

/**
 * Last-active clock for dense session rows, split so the caller can stack the
 * two lines. Today returns the clock alone (`date: null`) — the session list is
 * ordered by last active, so the head of the list is almost all today, and a
 * bare `toLocaleTimeString()` on a three-day-old row reads as today's time.
 * Any other day prefixes the localized date (with the year once it differs) so
 * staleness is visible without opening the row. Non-positive / unparseable
 * instants (the trace-reconstruction `?? 0` fallback) return null — callers
 * render '—', never a 1970 boot time.
 */
export const lastActiveParts = (ms: number): { date: string | null; time: string } | null => {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  const now = new Date();
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return { date: null, time };
  const date = d.toLocaleDateString(
    undefined,
    d.getFullYear() === now.getFullYear()
      ? { month: '2-digit', day: '2-digit' }
      : { year: 'numeric', month: '2-digit', day: '2-digit' }
  );
  return { date, time };
};

/**
 * Smart-unit latency label for stats displays: sub-second stays in ms,
 * seconds keep one decimal (7020 → "7.0s", 13526 → "13.5s"), then m s / h m.
 * Callers keep the exact raw ms in a title tooltip since the label rounds.
 */
export const fmtLatency = (ms: number): string => {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  // Round to whole seconds/minutes first — per-field rounding would strand
  // carries like 59m 60s or 119.6s → 1m 60s.
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 3_600) return `${Math.floor(totalSec / 60)}m ${String(totalSec % 60).padStart(2, '0')}s`;
  const totalMin = Math.round(ms / 60_000);
  return `${Math.floor(totalMin / 60)}h ${String(totalMin % 60).padStart(2, '0')}m`;
};

export type DurationTranslator = (key: string, params?: Record<string, string | number>) => string;

/**
 * Compact duration ("45s" / "3m" / "2h" / "5d") — counts and reset countdowns
 * share this shape. The unit itself is MAPPED through the locale table
 * (`duration.seconds` / `minutes` / `hours` / `days`), never hardcoded: the
 * separator and unit spelling are per-locale facts ("4h" / "4 小时" / "4시간").
 */
export const fmtDur = (ms: number, t: DurationTranslator): string => {
  if (ms <= 0) return t('duration.seconds', { n: 0 });
  const s = ms / 1000;
  if (s < 60) return t('duration.seconds', { n: Math.max(1, Math.round(s)) });
  const m = s / 60;
  if (m < 60) return t('duration.minutes', { n: Math.round(m) });
  const h = m / 60;
  if (h < 48) return t('duration.hours', { n: Math.round(h) });
  return t('duration.days', { n: Math.round(h / 24) });
};

/**
 * Readable label for a machine key, used where the wire carries only an
 * identifier (plugin `configSchema[].key`, whose manifest may ship no `title`
 * or only a locale map for another language). camelCase, snake_case and
 * kebab-case all collapse to spaced words with a capitalized head
 * ('previewBytes' → 'Preview bytes', 'max_result_chars' → 'Max result chars').
 *
 * This is a FALLBACK, not a translation: it invents no vocabulary, and callers
 * keep rendering the exact key alongside it — the key is what backend warnings
 * quote and what `<ocrHome>/plugins/config/<id>.json` stores.
 */
export const humanizeKey = (key: string): string => {
  const words = key
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0);
  if (words.length === 0) return key;
  const spaced = words.join(' ').toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
};

/**
 * Compact token/count label for chart axes and summary headlines:
 *   0..999         -> "820"
 *   1,000..999,999 -> "11.4K" (or "230K" when >= 100K)
 *   1M..999M       -> "274.14M" (or "1.25B" at >= 1B)
 * Uses fixed en-US decimals so chart axes never shift width across locales.
 */
export const formatCompactTokens = (value: number): string => {
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (abs >= 1_000_000_000) {
    const v = abs / 1_000_000_000;
    return `${sign}${v >= 100 ? v.toFixed(0) : v.toFixed(2)}B`;
  }
  if (abs >= 1_000_000) {
    const v = abs / 1_000_000;
    return `${sign}${v >= 100 ? v.toFixed(1) : v.toFixed(2)}M`;
  }
  if (abs >= 1_000) {
    const v = abs / 1_000;
    return `${sign}${v >= 100 ? v.toFixed(0) : v.toFixed(1)}K`;
  }
  return `${sign}${Math.round(abs).toLocaleString('en-US')}`;
};

/**
 * Format a JS `Date.getTimezoneOffset()` value (UTC - local, in minutes) as a
 * standard label like `UTC+8`, `UTC-5`, `UTC+5:30`, or `UTC+0`.
 */
export const formatTzLabel = (tzOffsetMin: number): string => {
  const totalMin = -Math.trunc(tzOffsetMin);
  const sign = totalMin >= 0 ? '+' : '-';
  const abs = Math.abs(totalMin);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return m === 0 ? `UTC${sign}${h}` : `UTC${sign}${h}:${String(m).padStart(2, '0')}`;
};
