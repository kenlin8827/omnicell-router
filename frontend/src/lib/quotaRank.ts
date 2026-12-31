import type { ProviderCredentialQuotaRow, QuotaWindow } from './api';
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
  orgPool: 4,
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

type PctWindow = QuotaWindow & { remainingPct: number };

/** Lowest remaining percentage wins; equal percentages prefer the later reset
 *  (unknown reset = ∞), then declaration order. */
function pickTightest(list: readonly PctWindow[]): PctWindow | null {
  let best: PctWindow | null = null;
  for (const candidate of list) {
    if (!best) {
      best = candidate;
      continue;
    }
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
 * Compact summaries show the credential's binding cap, honoring what each window
 * MEANS rather than one global usability ranking:
 *
 * - **Period/usage caps are conjunctive** (session 5h / rolling, weekly,
 *   monthly; class ranks 0–2). Every cap must hold, so the tightest remaining
 *   percentage across them leads, and an exhausted cap (`remainingPct === 0`)
 *   blocks the credential even when another period is still full — a full 5h session
 *   beside a drained weekly 7d allowance means no quota, never 100%.
 * - **Credit pools are alternative** (base / bonus / add-on / reward / org /
 *   credits; class rank 4, excluding `balance`). An exhausted pool is skipped
 *   while another pool still holds quota, so workbuddy's 0% base + 0% bonus +
 *   8% reward reports 8%; when EVERY pool is exhausted the credential is blocked
 *   (0%), even beside a usable period cap.
 * - **Unknown or codeless windows** (class rank 3) default to the conjunctive
 *   cap group, so an unmapped period can never be hidden behind a usable
 *   sibling. The one exception is a credential whose known windows are all
 *   pools and none is a period (Qoder's raw-name personal pool beside
 *   `orgPool`): there the unknown window joins the pool group, because the
 *   credential has no rate cap to be conjunctive about.
 *
 * A credential is usable iff no group is blocked; its headline is the tightest
 * usable group head (lowest percentage, later reset, declaration order). When
 * blocked, the headline is the exhausted blocker (same tie-break). The cash
 * `balance` window carries no percentage and is never a headline; a credential
 * with only a balance is reported by `quotaAlert` as the balance alert.
 */
export function headlineWindow(windows: QuotaWindow[]): PctWindow | null {
  const candidates: PctWindow[] = [];
  for (const w of windows) {
    if (w.unlimited || w.remainingPct === null || w.nameCode === 'balance') continue;
    candidates.push({ ...w, remainingPct: w.remainingPct });
  }
  const classified = candidates.map((w) => {
    const rank = w.nameCode !== undefined ? WINDOW_CLASS_RANK[w.nameCode] : undefined;
    return { w, pool: rank === 4, period: rank !== undefined && rank <= 2 };
  });
  const unknownJoinsPools = classified.some((c) => c.pool) && !classified.some((c) => c.period);
  const periodCaps: PctWindow[] = [];
  const pools: PctWindow[] = [];
  for (const { w, pool, period } of classified) {
    if (pool || (!period && unknownJoinsPools)) pools.push(w);
    else periodCaps.push(w);
  }
  const periodHead = pickTightest(periodCaps);
  const usablePools = pools.filter((w) => w.remainingPct > 0);
  const poolHead = pickTightest(usablePools.length > 0 ? usablePools : pools);
  const periodBlocked = periodHead !== null && periodHead.remainingPct === 0;
  const poolBlocked = poolHead !== null && poolHead.remainingPct === 0;
  if (periodBlocked || poolBlocked) {
    return pickTightest([
      ...(periodBlocked && periodHead ? [periodHead] : []),
      ...(poolBlocked && poolHead ? [poolHead] : []),
    ]);
  }
  return pickTightest([
    ...(periodHead ? [periodHead] : []),
    ...(poolHead ? [poolHead] : []),
  ]);
}

/**
 * Urgency rank for the quota directory and the sidebar peek — lower sorts
 * first. The surfaces' job is surfacing credentials about to run dry, so the
 * scarcest percentage window leads (drained <10% above tight <25% above
 * healthy, each band ordered ascending), then cash balances (drained first),
 * then sync-failed rows whose last read may be wrong, then credentials with no
 * trustworthy read at all.
 */
export function quotaUrgencyRank(r: ProviderCredentialQuotaRow): number {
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

export function providerCredentialKey(r: Pick<ProviderCredentialQuotaRow, 'providerId' | 'keyHashPrefix'>): string {
  return `${r.providerId}#${r.keyHashPrefix}`;
}

/** Shared comparator: urgency first, ties broken on provider-credential key so the
 *  order stays deterministic across reloads. */
export function byQuotaUrgency(a: ProviderCredentialQuotaRow, b: ProviderCredentialQuotaRow): number {
  const d = quotaUrgencyRank(a) - quotaUrgencyRank(b);
  if (d !== 0) return d;
  const an = providerCredentialKey(a);
  const bn = providerCredentialKey(b);
  return an < bn ? -1 : an > bn ? 1 : 0;
}

/** Remaining cash on a balance window, or null when the window is not a
 *  capped cash balance. Mirrors the amount rendering on the quota page. */
export function balanceRemaining(w: QuotaWindow): number | null {
  if (w.nameCode !== 'balance' || w.total === null) return null;
  return Math.max(0, w.total - (w.used ?? 0));
}

/** The at-a-glance alert the footer chip reports.
 *  - `window`: a remaining-percentage window, with its credential and window
 *    for the tooltip. A usable (remainingPct > 0) window outranks every
 *    exhausted state; among usable windows the tightest one leads.
 *  - `balance`: a cash-balance window with `remaining` left. A funded balance
 *    (remaining > 0) is usable quota and outranks exhausted credentials; an empty one
 *    (remaining ≤ 0) is an exhausted state like a 0% window, and it wins that
 *    fallback tier because top-up — unlike a period reset — needs the operator. */
export type QuotaAlert =
  | { kind: 'window'; row: ProviderCredentialQuotaRow; window: QuotaWindow & { remainingPct: number } }
  | { kind: 'balance'; row: ProviderCredentialQuotaRow; window: QuotaWindow; remaining: number };

/** Order two percentage-window candidates: the smallest remaining percentage
 *  wins; ties prefer the later reset (unknown reset = ∞), then the smaller
 *  provider-credential key so the alert is deterministic across reloads. */
function windowBeats(
  pct: number,
  resetAt: number | null,
  row: ProviderCredentialQuotaRow,
  otherPct: number,
  otherResetAt: number | null,
  otherRow: ProviderCredentialQuotaRow
): boolean {
  // Both callers compare INSIDE one bucket (usable with usable, exhausted with
  // exhausted), so no cross-bucket branch belongs here.
  if (pct !== otherPct) return pct < otherPct;
  const reset = resetAt ?? Infinity;
  const otherReset = otherResetAt ?? Infinity;
  if (reset !== otherReset) return reset > otherReset;
  return providerCredentialKey(row) < providerCredentialKey(otherRow);
}

/**
 * Aggregate the sidebar chip over ALL covered, trustworthy credentials. Callers must
 * not pre-filter by a panel segment: the chip is a global availability signal,
 * so toggling the peek panel's status filter must never move its number.
 *
 * Users glance at the chip to learn whether quota is still usable, so exhausted
 * candidates rank LAST: the chip reports the tightest usable window while any
 * exists, and only falls back to an exhausted state (empty balance, then a 0%
 * window) when nothing is left. A credential is usable when its headline window is
 * above 0% or its cash balance still holds money.
 *
 * Sync-failed credentials are skipped — their numbers are the last good read and the
 * alert would pin on a snapshot that no longer reflects upstream. Coverage
 * without a snapshot contributes nothing.
 */
export function quotaAlert(rows: readonly ProviderCredentialQuotaRow[]): QuotaAlert | null {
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
        // then pick the global winner by credential identity so the order is a strict
        // weak order (independent of input permutation).
        const unit = w.nameArg ?? '';
        const prev = fundedByUnit.get(unit);
        if (
          !prev ||
          left < prev.remaining ||
          (left === prev.remaining && providerCredentialKey(row) < providerCredentialKey(prev.row))
        ) {
          fundedByUnit.set(unit, { kind: 'balance', row, window: w, remaining: left });
        }
      } else if (!emptyBalance || providerCredentialKey(row) < providerCredentialKey(emptyBalance.row)) {
        emptyBalance = { kind: 'balance', row, window: w, remaining: left };
      }
    }
  }
  let fundedBalance: Extract<QuotaAlert, { kind: 'balance' }> | null = null;
  for (const candidate of fundedByUnit.values()) {
    if (
      !fundedBalance ||
      providerCredentialKey(candidate.row) < providerCredentialKey(fundedBalance.row) ||
      (providerCredentialKey(candidate.row) === providerCredentialKey(fundedBalance.row) &&
        (candidate.window.nameArg ?? '') < (fundedBalance.window.nameArg ?? ''))
    ) {
      fundedBalance = candidate;
    }
  }
  return usableWindow ?? fundedBalance ?? emptyBalance ?? exhaustedWindow;
}
