import { describe, expect, it } from 'bun:test';
import { byQuotaUrgency, byWindowClass, headlineWindow, quotaUrgencyRank, windowClassRank } from '../../../frontend/src/lib/quotaRank';
import type { ProviderCredentialQuotaRow, QuotaWindow } from '../../../frontend/src/lib/api';

/**
 * Pure-logic check for the shared quota urgency ranking used by the quota
 * page and the sidebar peek (frontend/src/lib/quotaRank.ts). Lives in the
 * backend suite because that is the only runner wired up (isolated per-file
 * `bun test`); the module under test is DOM-free.
 */

function credentialRow(over: Partial<ProviderCredentialQuotaRow> & { providerId: string }): ProviderCredentialQuotaRow {
  return { keyHashPrefix: 'aa', covered: true, ...over } as ProviderCredentialQuotaRow;
}

function pctCredentialRow(providerId: string, pct: number | null): ProviderCredentialQuotaRow {
  return credentialRow({
    providerId,
    quota: {
      badge: 'probed',
      windows: [
        { name: 'w', used: 0, total: pct === null ? null : 100, remainingPct: pct, resetAt: null, unlimited: pct === null },
      ],
    },
  });
}

describe('quotaUrgencyRank', () => {
  it('orders drained before tight before healthy percentage windows', () => {
    const drained = pctCredentialRow('a', 5);
    const tight = pctCredentialRow('b', 20);
    const healthy = pctCredentialRow('c', 80);
    expect(quotaUrgencyRank(drained)).toBeLessThan(quotaUrgencyRank(tight));
    expect(quotaUrgencyRank(tight)).toBeLessThan(quotaUrgencyRank(healthy));
  });

  it('keeps percentage order ascending inside a band', () => {
    const [x, y] = [pctCredentialRow('x', 3), pctCredentialRow('y', 7)];
    expect(byQuotaUrgency(x, y)).toBeLessThan(0);
  });

  it('places balances between healthy windows and stale/unverified rows', () => {
    const healthy = pctCredentialRow('h', 90);
    const drainedBalance = credentialRow({
      providerId: 'b0',
      quota: { badge: 'probed', windows: [{ name: 'balance', nameCode: 'balance', used: 0, total: 0, remainingPct: null, resetAt: null, unlimited: false }] },
    });
    const balance = credentialRow({
      providerId: 'b1',
      quota: { badge: 'probed', windows: [{ name: 'balance', nameCode: 'balance', used: 0, total: 50, remainingPct: null, resetAt: null, unlimited: false }] },
    });
    const stale = credentialRow({ providerId: 's', quota: { badge: 'stale', windows: [] } });
    const unverified = credentialRow({ providerId: 'u', quota: { badge: 'unverified', windows: [] } });
    const none = credentialRow({ providerId: 'z' });
    const order = [healthy, drainedBalance, balance, stale, unverified, none].sort(byQuotaUrgency);
    expect(order.map((r) => r.providerId)).toEqual(['h', 'b0', 'b1', 's', 'u', 'z']);
  });

  it('breaks ties deterministically on credential identity', () => {
    const a = credentialRow({ providerId: 'aaa', keyHashPrefix: '1' });
    const b = credentialRow({ providerId: 'bbb', keyHashPrefix: '1' });
    expect(byQuotaUrgency(a, b)).toBeLessThan(0);
    expect(byQuotaUrgency(b, a)).toBeGreaterThan(0);
  });
});

// ─── Window class order + headline pick ─────────────────────────────────────

function win(over: Partial<QuotaWindow> & { name: string }): QuotaWindow {
  return { used: 0, total: 100, remainingPct: 50, resetAt: null, unlimited: false, ...over };
}

describe('windowClassRank / byWindowClass', () => {
  it('ranks session < weekly < monthly < unknown < pools', () => {
    expect(windowClassRank(win({ name: 's', nameCode: 'session5h' }))).toBe(0);
    expect(windowClassRank(win({ name: 's', nameCode: 'sessionHours' }))).toBe(0);
    expect(windowClassRank(win({ name: 's', nameCode: 'rolling' }))).toBe(0);
    expect(windowClassRank(win({ name: 'w', nameCode: 'weekly' }))).toBe(1);
    expect(windowClassRank(win({ name: 'm', nameCode: 'monthly' }))).toBe(2);
    expect(windowClassRank(win({ name: 'x', nameCode: 'whatever' }))).toBe(3);
    expect(windowClassRank(win({ name: 'y' }))).toBe(3);
    expect(windowClassRank(win({ name: 'b', nameCode: 'balance' }))).toBe(4);
    expect(windowClassRank(win({ name: 'c', nameCode: 'credits' }))).toBe(4);
    expect(windowClassRank(win({ name: 'o', nameCode: 'orgPool' }))).toBe(4);
  });

  it('sorts session first and keeps declaration order inside a class', () => {
    const weekly = win({ name: 'Weekly', nameCode: 'weekly', remainingPct: 10 });
    const session = win({ name: 'Session (5h)', nameCode: 'session5h', remainingPct: 90 });
    const balance = win({ name: 'Balance (CNY)', nameCode: 'balance', remainingPct: null, total: 12 });
    const sorted = [weekly, balance, session].sort(byWindowClass).map((w) => w.name);
    expect(sorted).toEqual(['Session (5h)', 'Weekly', 'Balance (CNY)']);
  });
});

describe('headlineWindow', () => {
  it('a TIGHTER weekly headlines over a full session window', () => {
    const windows = [
      win({ name: 'Weekly', nameCode: 'weekly', remainingPct: 5 }),
      win({ name: 'Session (5h)', nameCode: 'session5h', remainingPct: 90 }),
    ];
    expect(headlineWindow(windows)?.name).toBe('Weekly');
  });

  it('an exhausted weekly blocks a full session — period caps are conjunctive', () => {
    const windows = [
      win({ name: 'Session (5h)', nameCode: 'session5h', remainingPct: 100 }),
      win({ name: 'Weekly', nameCode: 'weekly7d', remainingPct: 0 }),
    ];
    expect(headlineWindow(windows)?.name).toBe('Weekly');
    expect(headlineWindow([...windows].reverse())?.name).toBe('Weekly');
  });

  it('keeps a usable credit pool over an exhausted pool, and lets an exhausted pool group block', () => {
    const base = win({ name: 'Plan base', nameCode: 'planBase', remainingPct: 0 });
    const reward = win({ name: 'Platform rewards', nameCode: 'benefitCredits', remainingPct: 8 });
    expect(headlineWindow([base, reward])?.name).toBe('Platform rewards');
    const session = win({ name: 'Session (5h)', nameCode: 'session5h', remainingPct: 75 });
    expect(headlineWindow([session, base])?.name).toBe('Plan base');
  });

  it('an unknown or raw-name window is a cap unless the known windows are all pools', () => {
    const weekly = win({ name: 'Weekly', nameCode: 'weekly', remainingPct: 80 });
    const codelessCap = win({ name: 'Quarterly', remainingPct: 0 });
    expect(headlineWindow([weekly, codelessCap])?.name).toBe('Quarterly');

    const personal = win({ name: 'Allegro', remainingPct: 0 });
    const org = win({ name: 'Org pool', nameCode: 'orgPool', remainingPct: 40 });
    expect(headlineWindow([personal, org])?.name).toBe('Org pool');
  });

  it('within one class the scarcest window wins', () => {
    const windows = [
      win({ name: 'A', nameCode: 'sessionHours', remainingPct: 60 }),
      win({ name: 'B', nameCode: 'sessionHours', remainingPct: 40 }),
    ];
    expect(headlineWindow(windows)?.name).toBe('B');
  });

  it('skips balances, unlimited and pct-less windows; falls back to weekly', () => {
    const windows = [
      win({ name: 'Balance (CNY)', nameCode: 'balance', remainingPct: null }),
      win({ name: 'Free', remainingPct: null, total: null, unlimited: true }),
      win({ name: 'Weekly', nameCode: 'weekly', remainingPct: 70 }),
    ];
    expect(headlineWindow(windows)?.name).toBe('Weekly');
    expect(headlineWindow(windows.slice(0, 2))).toBeNull();
    expect(headlineWindow([])).toBeNull();
  });
});
