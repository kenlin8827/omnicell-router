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
  it('shows an exhausted weekly cap ahead of a full session cap', () => {
    const session = windowWith('session5h', 100, 1000);
    const weekly = windowWith('weekly7d', 0, 2000);
    expect(headlineWindow([session, weekly])).toEqual(weekly);
  });

  it('shows the lowest remaining percentage across live periods', () => {
    const monthly = windowWith('monthly', 20, 3000);
    const session = windowWith('session5h', 75, 1000);
    expect(headlineWindow([monthly, session])).toEqual(monthly);
  });

  it('uses the latest exhausted reset regardless of period length or input order', () => {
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

  it('uses a credit pool headline when only credit data is available', () => {
    const balance = windowWith('balance', 100, null);
    const credits = windowWith('planBase', 0, null);
    const session = windowWith('session5h', 75, 1000);
    expect(headlineWindow([balance, credits])).toEqual(credits);
    expect(headlineWindow([credits, session])).toEqual(session);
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

  it('reports an empty cash balance ahead of percentage windows', () => {
    const alert = quotaAlert([
      pairRow('credited', [windowWith('weekly', 80, 1000)]),
      pairRow('cash', [balance(10, 10)]),
    ]);
    expect(alert?.kind).toBe('balance');
    if (alert?.kind === 'balance') expect(alert.row.providerId).toBe('cash');
  });

  it('reports a cash-only pair whose balance is gone even with no percent window', () => {
    const alert = quotaAlert([pairRow('cash', [balance(5, 6)])]);
    expect(alert?.kind).toBe('balance');
  });

  it('does not alert on a funded cash balance', () => {
    const alert = quotaAlert([
      pairRow('cash', [balance(10, 2)]),
      pairRow('credited', [windowWith('weekly', 50, 1000)]),
    ]);
    expect(alert?.kind).toBe('window');
    expect(balanceRemaining(balance(10, 2))).toBe(8);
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
