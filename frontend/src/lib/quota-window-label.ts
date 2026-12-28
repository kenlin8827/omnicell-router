/**
 * One display label for a quota window, shared by every console surface (the
 * quota page meters, the sidebar peek rows and tooltip, the provider badge
 * tooltip). A machine-readable `nameCode` maps to a translated label; an
 * unknown code or a legacy snapshot falls back to the raw `name`.
 *
 * `nameArg` is the window's upstream argument and its meaning depends on the
 * code: for `balance` it is a UNIT token (`credits`, `USD`, `CNY`) and goes
 * through `quotaUnitLabel` so the label reads "Balance (credits)" like the amount
 * beside it; for `limit` / `sessionHours` it is a NUMBER and for
 * `modelSession` / `modelWeekly` a model name — those are upstream facts and
 * are passed through verbatim, never translated.
 *
 * Time PERIODS are mapped, not spelled into label text: a period-bearing code
 * resolves its length through the `duration.*` unit templates (`{n}h` /
 * `{n} 小时` / `{n}시간`) and passes the result as `{period}`. A locale
 * therefore states once how an hour/day is written and every fixed window
 * (session5h, weekly7d, modelSession, modelWeekly) follows it.
 */
import type { QuotaWindow } from './api';
import { quotaUnitLabel, type QuotaUnitTranslator } from './quota-unit';

/** Period-bearing window codes: `unit` selects the `duration.*` mapping and
 *  `fixed` is the adapter-known length (5h session, 7d weekly); when absent,
 *  `nameArg` carries the count (GLM's `sessionHours`). */
const PERIOD_CODES: Record<string, { unit: 'hours' | 'days'; fixed?: number }> = {
  sessionHours: { unit: 'hours' },
  session5h: { unit: 'hours', fixed: 5 },
  weekly7d: { unit: 'days', fixed: 7 },
  modelSession: { unit: 'hours', fixed: 5 },
  modelWeekly: { unit: 'days', fixed: 7 },
};

export function quotaWindowLabel(w: Pick<QuotaWindow, 'name' | 'nameCode' | 'nameArg'>, t: QuotaUnitTranslator): string {
  if (!w.nameCode) return w.name;
  const key = `quotaPage.wn.${w.nameCode}`;
  const period = PERIOD_CODES[w.nameCode];
  if (period) {
    const count = period.fixed ?? w.nameArg;
    if (count === undefined) return w.name;
    const params: Record<string, string | number> = { period: t(`duration.${period.unit}`, { n: count }) };
    if (w.nameArg !== undefined) params.n = w.nameArg;
    const translated = t(key, params);
    return translated === key ? w.name : translated;
  }
  const params =
    w.nameArg === undefined
      ? undefined
      : { n: w.nameCode === 'balance' ? quotaUnitLabel(w.nameArg, t) : w.nameArg };
  const translated = t(key, params);
  return translated === key ? w.name : translated;
}
