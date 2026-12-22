import { describe, expect, it } from 'vitest';
import type { QuotaWindow } from './api';
import { headlineWindow } from './quotaRank';

function windowWith(nameCode: string, remainingPct: number, resetAt: number | null): QuotaWindow {
  return { name: nameCode, nameCode, remainingPct, used: null, total: null, resetAt, unlimited: false };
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
