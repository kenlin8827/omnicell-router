import { describe, expect, it } from 'vitest';
import type { CredentialQuotaView, QuotaPairRow, QuotaWindow } from './api';
import { balanceRemaining, headlineWindow, quotaAlert } from './quotaRank';

function windowWith(
  nameCode: string,
  remainingPct: number | null,
  resetAt: number | null,
  extra: Partial<QuotaWindow> = {}
): QuotaWindow {
  return { name: nameCode, nameCode, remainingPct, used: null, total: null, resetAt, unlimited: false, ...extra };
}

function pairRow(
  providerId: string,
  windows: QuotaWindow[],
  extra: { covered?: boolean; badge?: CredentialQuotaView['badge']; lastFailure?: CredentialQuotaView['lastFailure'] } = {}
): QuotaPairRow {
  return {
    providerId,
    keyHashPrefix: `${providerId}-abcd`,
    covered: extra.covered ?? true,
    quota: { badge: extra.badge ?? 'probed', windows, lastFailure: extra.lastFailure },
  };
}

function balance(total: number, used: number): QuotaWindow {
  return windowWith('balance', 100, null, { used, total });
}

describe('headlineWindow', () => {
  it('lets an exhausted weekly cap block a full session cap — period caps are conjunctive', () => {
    const session = windowWith('session5h', 100, 1000);
    const weekly = windowWith('weekly7d', 0, 2000);
    expect(headlineWindow([session, weekly])).toEqual(weekly);
    expect(headlineWindow([weekly, session])).toEqual(weekly);
  });

  it('lets an exhausted model weekly cap block a full model session cap', () => {
    const session = windowWith('modelSession', 100, 1000);
    const weekly = windowWith('modelWeekly', 0, 2000);
    expect(headlineWindow([session, weekly])).toEqual(weekly);
  });

  it('treats an unknown or codeless window as a conjunctive cap', () => {
    const weekly = windowWith('weekly', 80, 2000);
    const unknown = windowWith('whatever', 0, 1000);
    expect(headlineWindow([weekly, unknown])).toEqual(unknown);
    const codeless = windowWith('', 0, 1000, { name: 'Quarterly' });
    expect(headlineWindow([weekly, codeless])).toEqual(codeless);
  });

  it('lets an exhausted period cap block a funded credit pool', () => {
    const weekly = windowWith('weekly7d', 0, 2000);
    const reward = windowWith('benefitCredits', 8, null);
    expect(headlineWindow([weekly, reward])).toEqual(weekly);
  });

  it('shows the lowest remaining percentage across usable periods', () => {
    const monthly = windowWith('monthly', 20, 3000);
    const session = windowWith('session5h', 75, 1000);
    expect(headlineWindow([monthly, session])).toEqual(monthly);
  });

  it('uses the latest exhausted reset regardless of period length or input order when nothing is usable', () => {
    const session = windowWith('session5h', 0, 2000);
    const weekly = windowWith('weekly7d', 0, 1000);
    expect(headlineWindow([session, weekly])).toEqual(session);
    expect(headlineWindow([weekly, session])).toEqual(session);
  });

  it('surfaces an exhausted cap with no known reset before a timed reset', () => {
    const session = windowWith('session5h', 0, 1000);
    const weekly = windowWith('weekly7d', 0, null);
    expect(headlineWindow([session, weekly])).toEqual(weekly);
  });

  it('uses a credit pool headline when no other capped window is reported', () => {
    const balance = windowWith('balance', 100, null);
    const credits = windowWith('planBase', 0, null);
    expect(headlineWindow([balance, credits])).toEqual(credits);
  });

  it('compares usable period and credit-pool caps by the tightest percentage', () => {
    const credits = windowWith('credits', 50, null);
    const session = windowWith('session5h', 75, 1000);
    expect(headlineWindow([credits, session])).toEqual(credits);
    const monthly = windowWith('monthly', 20, 3000);
    const reward = windowWith('benefitCredits', 40, null);
    expect(headlineWindow([monthly, reward])).toEqual(monthly);
  });

  it('treats an exhausted credit-pool group as a block beside a usable period cap', () => {
    const session = windowWith('session5h', 75, 1000);
    const base = windowWith('planBase', 0, null);
    expect(headlineWindow([session, base])).toEqual(base);
    expect(headlineWindow([base, session])).toEqual(base);
  });

  it('keeps a raw-name personal pool usable while its org pool is funded', () => {
    const personal = windowWith('', 0, null, { name: 'Allegro' });
    const org = windowWith('orgPool', 40, null);
    expect(headlineWindow([personal, org])).toEqual(org);
    expect(headlineWindow([org, personal])).toEqual(org);
    const orgExhausted = windowWith('orgPool', 0, null);
    const personalFunded = windowWith('', 30, null, { name: 'Allegro' });
    expect(headlineWindow([personalFunded, orgExhausted])).toEqual(personalFunded);
  });

  it('prefers a usable credit pool over an exhausted base/bonus pool', () => {
    // The workbuddy-cn card: base and bonus allowances are used up (0%) while a
    // reward pool still holds 8%; the headline must read 8%, not 0%.
    const base = windowWith('planBase', 0, null);
    const bonus = windowWith('planBonus', 0, null);
    const reward = windowWith('benefitCredits', 8, null);
    expect(headlineWindow([base, bonus, reward])).toEqual(reward);
    expect(headlineWindow([reward, bonus, base])).toEqual(reward);
  });

  it('keeps the tightest usable pool when exhausted pools precede it', () => {
    const base = windowWith('planBase', 0, null);
    const purchased = windowWith('addonCredits', 30, null);
    const reward = windowWith('benefitCredits', 8, null);
    expect(headlineWindow([base, purchased, reward])).toEqual(reward);
    expect(headlineWindow([base, reward, purchased])).toEqual(reward);
  });
});

describe('quotaAlert', () => {
  it('reports the tightest remaining window across healthy covered pairs', () => {
    const rows = [
      pairRow('alpha', [windowWith('weekly', 60, 1000)]),
      pairRow('beta', [windowWith('weekly', 5, 2000)]),
      pairRow('gamma', [windowWith('session5h', 40, 3000)]),
    ];
    const alert = quotaAlert(rows);
    expect(alert?.kind).toBe('window');
    if (alert?.kind === 'window') {
      expect(alert.row.providerId).toBe('beta');
      expect(alert.window.remainingPct).toBe(5);
    }
  });

  it('ignores uncovered and sync-failed pairs', () => {
    const failure = { reason: 'network' as const, at: 1 };
    const rows = [
      pairRow('uncovered', [windowWith('weekly', 0, 1000)], { covered: false }),
      pairRow('stale', [windowWith('weekly', 0, 1000)], { badge: 'stale', lastFailure: failure }),
      pairRow('failed', [windowWith('weekly', 0, 1000)], { badge: 'unverified', lastFailure: failure }),
      pairRow('healthy', [windowWith('weekly', 40, 1000)]),
    ];
    const alert = quotaAlert(rows);
    expect(alert?.kind).toBe('window');
    if (alert?.kind === 'window') expect(alert.row.providerId).toBe('healthy');
  });

  it('returns null when only failed or uncovered pairs exist', () => {
    const failure = { reason: 'auth' as const, at: 1 };
    expect(
      quotaAlert([
        pairRow('uncovered', [windowWith('weekly', 0, 1000)], { covered: false }),
        pairRow('failed', [], { badge: 'unverified', lastFailure: failure }),
        pairRow('empty', []),
      ])
    ).toBeNull();
  });

  it('ranks exhausted pairs last: a usable window outranks an empty cash balance', () => {
    const alert = quotaAlert([
      pairRow('credited', [windowWith('weekly', 80, 1000)]),
      pairRow('cash', [balance(10, 10)]),
    ]);
    expect(alert?.kind).toBe('window');
    if (alert?.kind === 'window') {
      expect(alert.row.providerId).toBe('credited');
      expect(alert.window.remainingPct).toBe(80);
    }
  });

  it('does not let an exhausted pair pin the chip while another pair has quota', () => {
    const alert = quotaAlert([
      pairRow('alpha', [windowWith('weekly', 0, 1000)]),
      pairRow('beta', [windowWith('weekly', 40, 2000)]),
    ]);
    expect(alert?.kind).toBe('window');
    if (alert?.kind === 'window') {
      expect(alert.row.providerId).toBe('beta');
      expect(alert.window.remainingPct).toBe(40);
    }
  });

  it('reports a cash-only pair whose balance is gone even with no percent window', () => {
    const alert = quotaAlert([pairRow('cash', [balance(5, 6)])]);
    expect(alert?.kind).toBe('balance');
    if (alert?.kind === 'balance') expect(alert.remaining).toBe(0);
  });

  it('falls back to the exhausted tier only when nothing usable remains', () => {
    const emptyWins = quotaAlert([
      pairRow('credited', [windowWith('weekly', 0, 2000)]),
      pairRow('cash', [balance(10, 10)]),
    ]);
    expect(emptyWins?.kind).toBe('balance');
    if (emptyWins?.kind === 'balance') expect(emptyWins.row.providerId).toBe('cash');

    const windowOnly = quotaAlert([
      pairRow('alpha', [windowWith('weekly', 0, 1000)]),
      pairRow('beta', [windowWith('weekly', 0, 2000)]),
    ]);
    expect(windowOnly?.kind).toBe('window');
    if (windowOnly?.kind === 'window') expect(windowOnly.row.providerId).toBe('beta');
  });

  it('treats a pair with an exhausted period cap as exhausted even when a full session accompanies it', () => {
    const alert = quotaAlert([
      pairRow('minimax', [windowWith('modelSession', 100, 1000), windowWith('modelWeekly', 0, 2000)]),
      pairRow('cash', [balance(10, 10)]),
    ]);
    // The drained weekly cap lands in the exhausted tier — the empty balance
    // leads that tier (top-up needs the operator), never the 100% session.
    expect(alert?.kind).toBe('balance');
    if (alert?.kind === 'balance') expect(alert.row.providerId).toBe('cash');
  });

  it('reports a funded cash balance when every percentage window is exhausted', () => {
    const alert = quotaAlert([
      pairRow('credited', [windowWith('weekly', 0, 1000)]),
      pairRow('cash', [balance(10, 2)]),
    ]);
    expect(alert?.kind).toBe('balance');
    if (alert?.kind === 'balance') {
      expect(alert.row.providerId).toBe('cash');
      expect(alert.remaining).toBe(8);
    }
  });

  it('does not alert on a funded cash balance', () => {
    const alert = quotaAlert([
      pairRow('cash', [balance(10, 2)]),
      pairRow('credited', [windowWith('weekly', 50, 1000)]),
    ]);
    expect(alert?.kind).toBe('window');
    expect(balanceRemaining(balance(10, 2))).toBe(8);
  });

  it('picks a deterministic funded balance independent of input order across currencies', () => {
    const usdLarge = pairRow('alpha', [windowWith('balance', 100, null, { used: 0, total: 100, nameArg: 'USD' })]);
    const cnyMid = pairRow('beta', [windowWith('balance', 100, null, { used: 0, total: 50, nameArg: 'CNY' })]);
    const usdSmall = pairRow('gamma', [windowWith('balance', 100, null, { used: 0, total: 10, nameArg: 'USD' })]);

    const r1 = quotaAlert([usdLarge, cnyMid, usdSmall]);
    const r2 = quotaAlert([usdLarge, usdSmall, cnyMid]);
    const r3 = quotaAlert([usdSmall, cnyMid, usdLarge]);

    expect(r1?.kind).toBe('balance');
    expect(r2?.kind).toBe('balance');
    expect(r3?.kind).toBe('balance');
    if (r1?.kind === 'balance' && r2?.kind === 'balance' && r3?.kind === 'balance') {
      expect(r1.row.providerId).toBe(r2.row.providerId);
      expect(r2.row.providerId).toBe(r3.row.providerId);
      expect(r1.remaining).toBe(r2.remaining);
      expect(r2.remaining).toBe(r3.remaining);
    }
  });

  it('prefers the later reset on equal percentages, then pair identity', () => {
    const later = quotaAlert([
      pairRow('alpha', [windowWith('weekly', 0, 1000)]),
      pairRow('beta', [windowWith('weekly', 0, 2000)]),
    ]);
    expect(later?.kind === 'window' ? later.row.providerId : null).toBe('beta');

    const first = quotaAlert([
      pairRow('zeta', [windowWith('weekly', 10, 1000)]),
      pairRow('alpha', [windowWith('weekly', 10, 1000)]),
    ]);
    const reversed = quotaAlert([
      pairRow('alpha', [windowWith('weekly', 10, 1000)]),
      pairRow('zeta', [windowWith('weekly', 10, 1000)]),
    ]);
    expect(first?.kind === 'window' ? first.row.providerId : null).toBe('alpha');
    expect(reversed?.kind === 'window' ? reversed.row.providerId : null).toBe('alpha');
  });
});
