import type { QuotaPairRow, QuotaWindow } from './api';
import { quotaSyncFailed } from './quotaFailure';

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

function pairIdentity(r: QuotaPairRow): string {
  return `${r.providerId}#${r.keyHashPrefix}`;
}

/** Shared comparator: urgency first, ties broken on pair identity so the
 *  order stays deterministic across reloads. */
export function byQuotaUrgency(a: QuotaPairRow, b: QuotaPairRow): number {
  const d = quotaUrgencyRank(a) - quotaUrgencyRank(b);
  if (d !== 0) return d;
  const an = pairIdentity(a);
  const bn = pairIdentity(b);
  return an < bn ? -1 : an > bn ? 1 : 0;
}

/** Remaining cash on a balance window, or null when the window is not a
 *  capped cash balance. Mirrors the amount rendering on the quota page. */
export function balanceRemaining(w: QuotaWindow): number | null {
  if (w.nameCode !== 'balance' || w.total === null) return null;
  return Math.max(0, w.total - (w.used ?? 0));
}

/** The at-a-glance alert the footer chip reports.
 *  - `window`: the tightest remaining-percentage window across trustworthy pairs
 *    (equivalently the highest burn), with its pair and window for the tooltip.
 *  - `balance`: a cash-balance pair is empty (remaining ≤ 0). It outranks a
 *    percentage window because top-up — unlike a period reset — needs the
 *    operator; an empty balance is already the floor of severity. */
export type QuotaAlert =
  | { kind: 'window'; row: QuotaPairRow; window: QuotaWindow & { remainingPct: number } }
  | { kind: 'balance'; row: QuotaPairRow; window: QuotaWindow };

/**
 * Aggregate the sidebar chip over ALL covered, trustworthy pairs. Callers must
 * not pre-filter by a panel segment: the chip is a global scarcity signal, so
 * toggling the peek panel's status filter must never move its number.
 *
 * Sync-failed pairs are skipped — their numbers are the last good read and the
 * alert would pin on a snapshot that no longer reflects upstream. Coverage
 * without a snapshot contributes nothing. Ties break on pair identity so the
 * alert is deterministic across reloads.
 */
export function quotaAlert(rows: readonly QuotaPairRow[]): QuotaAlert | null {
  let worst: Extract<QuotaAlert, { kind: 'window' }> | null = null;
  let emptyBalance: Extract<QuotaAlert, { kind: 'balance' }> | null = null;
  for (const row of rows) {
    if (!row.covered || quotaSyncFailed(row.quota)) continue;
    const windows = row.quota?.windows ?? [];
    const headline = headlineWindow(windows);
    if (headline) {
      const beats =
        !worst ||
        headline.remainingPct < worst.window.remainingPct ||
        (headline.remainingPct === worst.window.remainingPct &&
          ((headline.resetAt ?? Infinity) > (worst.window.resetAt ?? Infinity) ||
            ((headline.resetAt ?? Infinity) === (worst.window.resetAt ?? Infinity) &&
              pairIdentity(row) < pairIdentity(worst.row))));
      if (beats) worst = { kind: 'window', row, window: headline };
    }
    const bal = windows.find((w) => {
      const left = balanceRemaining(w);
      return left !== null && left <= 0;
    });
    if (bal && (!emptyBalance || pairIdentity(row) < pairIdentity(emptyBalance.row))) {
      emptyBalance = { kind: 'balance', row, window: bal };
    }
  }
  return emptyBalance ?? worst;
}
