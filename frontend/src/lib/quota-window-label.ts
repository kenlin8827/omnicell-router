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
 */
import type { QuotaWindow } from './api';
import { quotaUnitLabel, type QuotaUnitTranslator } from './quota-unit';

export function quotaWindowLabel(w: Pick<QuotaWindow, 'name' | 'nameCode' | 'nameArg'>, t: QuotaUnitTranslator): string {
  if (!w.nameCode) return w.name;
  const key = `quotaPage.wn.${w.nameCode}`;
  const params =
    w.nameArg === undefined
      ? undefined
      : { n: w.nameCode === 'balance' ? quotaUnitLabel(w.nameArg, t) : w.nameArg };
  const translated = t(key, params);
  return translated === key ? w.name : translated;
}
