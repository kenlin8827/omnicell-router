import type { QuotaPairRow, QuotaWindow } from './api';

/**
 * Window-class order for detailed lists: short periods first, then longer
 * periods and credit pools. Classes ride the window's nameCode
 * (the machine-readable identity the declaration table and the console i18n
 * table share); unknown or codeless windows (forked entries, legacy
 * snapshots) sit in the middle band.
 */
const WINDOW_CLASS_RANK: Record<string, number> = {
  session5h: 0,
  sessionHours: 0,
  modelSession: 0,
  rolling: 0,
  weekly: 1,
  weekly7d: 1,
  modelWeekly: 1,
  monthly: 2,
  credits: 4,
  planBase: 4,
  planBonus: 4,
  addonCredits: 4,
  benefitCredits: 4,
  balance: 4,
};

export function windowClassRank(w: QuotaWindow): number {
  return (w.nameCode ? WINDOW_CLASS_RANK[w.nameCode] : undefined) ?? 3;
}

/** Stable class comparator for window lists (quota page meters, badge
 *  tooltip): class rank decides, declaration order breaks ties. */
export function byWindowClass(a: QuotaWindow, b: QuotaWindow): number {
  return windowClassRank(a) - windowClassRank(b);
}

/**
 * Compact summaries show the tightest cap across periods. If several caps
 * are exhausted, prefer the one with an unknown reset or the latest known
 * reset. Credit breakdowns supply the headline when no other cap is reported.
 */
export function headlineWindow(windows: QuotaWindow[]): (QuotaWindow & { remainingPct: number }) | null {
  let best: (QuotaWindow & { remainingPct: number }) | null = null;
  for (const w of windows) {
    if (w.unlimited || w.remainingPct === null || w.nameCode === 'balance') continue;
    if (best) {
      const creditPool = windowClassRank(w) === 4;
      const bestCreditPool = windowClassRank(best) === 4;
      if (creditPool && !bestCreditPool) continue;
      if (creditPool === bestCreditPool) {
        const resetsLater = (w.resetAt ?? Infinity) > (best.resetAt ?? Infinity);
        const exhaustedAndResetsLater = w.remainingPct === 0 && best.remainingPct === 0 && resetsLater;
        if (w.remainingPct >= best.remainingPct && !exhaustedAndResetsLater) continue;
      }
    }
    best = { ...w, remainingPct: w.remainingPct };
  }
  return best;
}

/**
 * Urgency rank for the quota directory and the sidebar peek — lower sorts
 * first. The surfaces' job is surfacing pairs about to run dry, so the
 * scarcest percentage window leads (drained <10% above tight <25% above
 * healthy, each band ordered ascending), then cash balances (drained first),
 * then sync-failed rows whose last read may be wrong, then pairs with no
 * trustworthy read at all.
 */
export function quotaUrgencyRank(r: QuotaPairRow): number {
  const windows = r.quota?.windows ?? [];
  const worst = headlineWindow(windows)?.remainingPct ?? null;
  if (worst !== null) return worst < 10 ? worst : worst < 25 ? 100 + worst : 200 + worst;
  let balance: number | null = null;
  for (const w of windows) {
    if (w.nameCode === 'balance' && w.total !== null) {
      const left = Math.max(0, (w.total ?? 0) - (w.used ?? 0));
      balance = balance === null ? left : Math.min(balance, left);
    }
  }
  if (balance !== null) return balance <= 0 ? 310 : 320;
  if (r.quota?.badge === 'stale') return 350;
  return r.quota ? 400 : 450;
}

/** Shared comparator: urgency first, ties broken on pair identity so the
 *  order stays deterministic across reloads. */
export function byQuotaUrgency(a: QuotaPairRow, b: QuotaPairRow): number {
  const d = quotaUrgencyRank(a) - quotaUrgencyRank(b);
  if (d !== 0) return d;
  const an = `${a.providerId}#${a.keyHashPrefix}`;
  const bn = `${b.providerId}#${b.keyHashPrefix}`;
  return an < bn ? -1 : an > bn ? 1 : 0;
}
