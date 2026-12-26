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
 * Compact summaries show the tightest USABLE cap across periods — one still
 * spending down — before they fall back to an exhausted one. Usability is the
 * ONLY class axis here: a usable cap outranks an exhausted cap regardless of
 * which pool it is, so a pair whose base/bonus allowance is used up (0%) while
 * a purchased or reward pool still holds 8% shows 8%, never 0%. Among
 * candidates of the same usability the lowest remaining percentage wins; equal
 * percentages prefer the later reset (unknown reset = ∞), then declaration
 * order. The cash-balance window carries no percentage and is never a
 * headline; a pair with only a balance is reported by `quotaAlert` as the
 * balance alert.
 */
export function headlineWindow(windows: QuotaWindow[]): (QuotaWindow & { remainingPct: number }) | null {
  let best: (QuotaWindow & { remainingPct: number }) | null = null;
  for (const w of windows) {
    if (w.unlimited || w.remainingPct === null || w.nameCode === 'balance') continue;
    const candidate = { ...w, remainingPct: w.remainingPct };
    if (!best) {
      best = candidate;
      continue;
    }
    // A usable window always outranks an exhausted one.
    const candidateUsable = candidate.remainingPct > 0;
    const bestUsable = best.remainingPct > 0;
    if (candidateUsable && !bestUsable) {
      best = candidate;
      continue;
    }
    if (!candidateUsable && bestUsable) continue;
    // Both are in the same usability class: the tighter percentage leads.
    if (candidate.remainingPct < best.remainingPct) {
      best = candidate;
      continue;
    }
    if (candidate.remainingPct === best.remainingPct) {
      const resetsLater = (candidate.resetAt ?? Infinity) > (best.resetAt ?? Infinity);
      if (resetsLater) best = candidate;
    }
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
 *  - `window`: a remaining-percentage window, with its pair and window for the
 *    tooltip. A usable (remainingPct > 0) window outranks every exhausted state;
 *    among usable windows the tightest one leads.
 *  - `balance`: a cash-balance window with `remaining` left. A funded balance
 *    (remaining > 0) is usable quota and outranks exhausted pairs; an empty one
 *    (remaining ≤ 0) is an exhausted state like a 0% window, and it wins that
 *    fallback tier because top-up — unlike a period reset — needs the operator. */
export type QuotaAlert =
  | { kind: 'window'; row: QuotaPairRow; window: QuotaWindow & { remainingPct: number } }
  | { kind: 'balance'; row: QuotaPairRow; window: QuotaWindow; remaining: number };

/** Order two percentage-window candidates: the smallest remaining percentage
 *  wins, an exhausted (0%) window loses to any usable one; ties prefer the
 *  later reset (unknown reset = ∞), then the smaller pair identity so the alert
 *  is deterministic across reloads. */
function windowBeats(
  pct: number,
  resetAt: number | null,
  row: QuotaPairRow,
  otherPct: number,
  otherResetAt: number | null,
  otherRow: QuotaPairRow
): boolean {
  // Both callers compare INSIDE one bucket (usable with usable, exhausted with
  // exhausted), so no cross-bucket branch belongs here.
  if (pct !== otherPct) return pct < otherPct;
  const reset = resetAt ?? Infinity;
  const otherReset = otherResetAt ?? Infinity;
  if (reset !== otherReset) return reset > otherReset;
  return pairIdentity(row) < pairIdentity(otherRow);
}

/**
 * Aggregate the sidebar chip over ALL covered, trustworthy pairs. Callers must
 * not pre-filter by a panel segment: the chip is a global availability signal,
 * so toggling the peek panel's status filter must never move its number.
 *
 * Users glance at the chip to learn whether quota is still usable, so exhausted
 * candidates rank LAST: the chip reports the tightest usable window while any
 * exists, and only falls back to an exhausted state (empty balance, then a 0%
 * window) when nothing is left. A pair is usable when its headline window is
 * above 0% or its cash balance still holds money.
 *
 * Sync-failed pairs are skipped — their numbers are the last good read and the
 * alert would pin on a snapshot that no longer reflects upstream. Coverage
 * without a snapshot contributes nothing.
 */
export function quotaAlert(rows: readonly QuotaPairRow[]): QuotaAlert | null {
  let usableWindow: Extract<QuotaAlert, { kind: 'window' }> | null = null;
  let exhaustedWindow: Extract<QuotaAlert, { kind: 'window' }> | null = null;
  let emptyBalance: Extract<QuotaAlert, { kind: 'balance' }> | null = null;
  const fundedByUnit = new Map<string, Extract<QuotaAlert, { kind: 'balance' }>>();
  for (const row of rows) {
    if (!row.covered || quotaSyncFailed(row.quota)) continue;
    const windows = row.quota?.windows ?? [];
    const headline = headlineWindow(windows);
    if (headline) {
      const candidate = { kind: 'window' as const, row, window: headline };
      if (headline.remainingPct > 0) {
        if (
          !usableWindow ||
          windowBeats(
            headline.remainingPct,
            headline.resetAt,
            row,
            usableWindow.window.remainingPct,
            usableWindow.window.resetAt,
            usableWindow.row
          )
        ) {
          usableWindow = candidate;
        }
      } else if (
        !exhaustedWindow ||
        windowBeats(
          headline.remainingPct,
          headline.resetAt,
          row,
          exhaustedWindow.window.remainingPct,
          exhaustedWindow.window.resetAt,
          exhaustedWindow.row
        )
      ) {
        exhaustedWindow = candidate;
      }
    }
    for (const w of windows) {
      const left = balanceRemaining(w);
      if (left === null) continue;
      if (left > 0) {
        // Amounts are only comparable inside ONE unit: 10 USD and 10 CNY are not
        // the same scarcity. Pick the tightest funded balance per unit first,
        // then pick the global winner by pair identity so the order is a strict
        // weak order (independent of input permutation).
        const unit = w.nameArg ?? '';
        const prev = fundedByUnit.get(unit);
        if (
          !prev ||
          left < prev.remaining ||
          (left === prev.remaining && pairIdentity(row) < pairIdentity(prev.row))
        ) {
          fundedByUnit.set(unit, { kind: 'balance', row, window: w, remaining: left });
        }
      } else if (!emptyBalance || pairIdentity(row) < pairIdentity(emptyBalance.row)) {
        emptyBalance = { kind: 'balance', row, window: w, remaining: left };
      }
    }
  }
  let fundedBalance: Extract<QuotaAlert, { kind: 'balance' }> | null = null;
  for (const candidate of fundedByUnit.values()) {
    if (
      !fundedBalance ||
      pairIdentity(candidate.row) < pairIdentity(fundedBalance.row) ||
      (pairIdentity(candidate.row) === pairIdentity(fundedBalance.row) &&
        (candidate.window.nameArg ?? '') < (fundedBalance.window.nameArg ?? ''))
    ) {
      fundedBalance = candidate;
    }
  }
  return usableWindow ?? fundedBalance ?? emptyBalance ?? exhaustedWindow;
}
