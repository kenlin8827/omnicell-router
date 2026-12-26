/**
 * Display-only localization of a quota window's upstream UNIT (`nameArg`,
 * e.g. `USD`, `CNY`, `credits`). The raw value stays untouched on the wire and
 * in `quotaRank` grouping — different units are never comparable — so this map
 * is applied at render time only. Unknown units pass through verbatim: the
 * console never invents a currency it was not told about.
 *
 * Keys are lowercase upstream tokens; a missing translation falls back to the
 * raw token, which is why the map is deliberately small.
 */
export type QuotaUnitTranslator = (key: string, params?: Record<string, string | number>) => string;

const QUOTA_UNIT_TOKENS: Record<string, (t: QuotaUnitTranslator) => string> = {
  credits: (t) => t('quotaPage.unitCredits'),
  usd: (t) => t('quotaPage.unitUsd'),
  cny: (t) => t('quotaPage.unitCny'),
};

export function quotaUnitLabel(unit: string | undefined, t: QuotaUnitTranslator): string {
  if (!unit) return '';
  const translate = QUOTA_UNIT_TOKENS[unit.trim().toLowerCase()];
  return translate ? translate(t) : unit;
}
