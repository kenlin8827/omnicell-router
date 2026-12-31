import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const mocks = vi.hoisted(() => ({
  overview: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock('../lib/useQuotaOverview', () => ({
  useQuotaOverview: () => mocks.overview(),
}));

vi.mock('../lib/useQuotaRefresh', () => ({
  useQuotaRefresh: () => ({ refresh: mocks.refresh, isRefreshing: () => false, busy: false }),
}));

import { QuotaPeek } from './QuotaPeek';
import { I18nProvider } from '../i18n/testing';
import type { CredentialQuotaView, QuotaOverview, ProviderCredentialQuotaRow, QuotaWindow } from '../lib/api';

function windowWith(nameCode: string, remainingPct: number | null, resetAt: number | null, extra: Partial<QuotaWindow> = {}): QuotaWindow {
  return { name: nameCode, nameCode, remainingPct, used: null, total: null, resetAt, unlimited: false, ...extra };
}

function credentialRow(
  providerId: string,
  windows: QuotaWindow[],
  extra: { badge?: CredentialQuotaView['badge']; lastFailure?: CredentialQuotaView['lastFailure']; label?: string } = {}
): ProviderCredentialQuotaRow {
  return {
    providerId,
    keyHashPrefix: `${providerId}-abcd`,
    label: extra.label,
    covered: true,
    quota: { badge: extra.badge ?? 'probed', windows, lastFailure: extra.lastFailure },
  };
}

function renderPeek(credentials: ProviderCredentialQuotaRow[]) {
  const overview: QuotaOverview = {
    status: 'ok',
    enabled: true,
    coverage: [],
    rejected: [],
    credentials,
    events: [],
  };
  mocks.overview.mockReturnValue({ data: overview, error: null, refresh: mocks.refresh });
  return render(
    <MemoryRouter>
      <I18nProvider>
        <QuotaPeek />
      </I18nProvider>
    </MemoryRouter>
  );
}

describe('QuotaPeek — sidebar footer chip', () => {
  beforeEach(() => {
    localStorage.setItem('ocr_lang', 'en');
    mocks.overview.mockReset();
    mocks.refresh.mockReset();
  });

  it('labels the chip as remaining quota and names owner, window and reset', () => {
    renderPeek([
      credentialRow('alpha', [windowWith('weekly', 12, Date.now() + 60_000)], { label: 'Primary key' }),
      credentialRow('beta', [windowWith('weekly', 0, Date.now() + 300_000)], { label: 'Backup key' }),
    ]);
    const chip = screen.getByRole('button', { name: /Quota — alpha · Primary key/ });
    expect(chip).toHaveProperty('textContent', '12% left');
    expect(chip.getAttribute('title')).toContain('Weekly');
    expect(chip.getAttribute('title')).toContain('12% left');
    expect(chip.getAttribute('title')).toContain('resets in');
    expect(chip.getAttribute('aria-label')).toContain('12% left');
    expect(chip.getAttribute('aria-label')).not.toContain('beta');
  });

  it('does not let an exhausted credential pin the chip while another has quota', () => {
    renderPeek([
      credentialRow('alpha', [windowWith('weekly', 0, null)], { label: 'Exhausted key' }),
      credentialRow('beta', [windowWith('weekly', 40, null)], { label: 'Usable key' }),
    ]);
    const chip = screen.getByRole('button', { name: /Quota — beta · Usable key/ });
    expect(chip.textContent).toBe('40% left');
    expect(chip.getAttribute('aria-label')).not.toContain('alpha');
  });

  it('keeps the chip independent of the panel status filter', () => {
    const failure = { reason: 'auth' as const, at: 1 };
    renderPeek([
      credentialRow('healthy', [windowWith('weekly', 40, null)]),
      credentialRow('broken', [windowWith('weekly', 0, null)], { badge: 'unverified', lastFailure: failure }),
    ]);
    const chip = screen.getByRole('button', { name: /Quota — healthy/ });
    expect(chip.textContent).toBe('40% left');

    fireEvent.mouseEnter(chip.parentElement as HTMLElement);
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(chip.textContent).toBe('40% left');
    expect(chip.getAttribute('aria-label')).toContain('healthy');

    fireEvent.click(screen.getByRole('button', { name: 'Sync failed' }));
    expect(chip.textContent).toBe('40% left');
    expect(chip.getAttribute('aria-label')).not.toContain('broken');
  });

  it('names an empty cash balance when no usable quota remains', () => {
    renderPeek([
      credentialRow('cash', [windowWith('balance', 100, null, { used: 10, total: 10 })]),
      credentialRow('credited', [windowWith('weekly', 0, null)]),
    ]);
    const chip = screen.getByRole('button', { name: /Quota — cash/ });
    expect(chip.textContent).toBe('Balance empty');
    expect(chip.getAttribute('aria-label')).toContain('Balance empty');
  });

  it('reports a funded cash balance when no percentage window is usable', () => {
    renderPeek([
      credentialRow('cash', [windowWith('balance', 100, null, { used: 2, total: 12, nameArg: 'USD' })]),
      credentialRow('credited', [windowWith('weekly', 0, null)]),
    ]);
    const chip = screen.getByRole('button', { name: /Quota — cash/ });
    // The chip is wallet icon + amount + unit (no leading "Balance" word);
    // the amount sits in its own shrinkable span so a tight footer never cuts
    // the unit, and the title/aria-label still state the word.
    expect(chip.textContent).toBe('10 USD');
    expect(chip.getAttribute('title')).toContain('Balance left: 10 USD');
    expect(chip.getAttribute('aria-label')).toContain('Balance left: 10 USD');
  });

  it('localizes the credits unit in zh-CN and keeps the balance word in the title only', () => {
    localStorage.setItem('ocr_lang', 'zh');
    renderPeek([credentialRow('cash', [windowWith('balance', 100, null, { used: 0, total: 505.05, nameArg: 'credits' })])]);
    const chip = screen.getByRole('button', { name: /额度/ });
    expect(chip.textContent).toBe('505.05 积分');
    expect(chip.getAttribute('title')).toContain('余额：505.05 积分');
    expect(chip.getAttribute('aria-label')).toContain('余额：505.05 积分');
  });

  it('passes an unknown upstream unit through verbatim', () => {
    renderPeek([credentialRow('cash', [windowWith('balance', 100, null, { used: 0, total: 42, nameArg: 'GLM' })])]);
    const chip = screen.getByRole('button', { name: /Quota — cash/ });
    expect(chip.textContent).toBe('42 GLM');
  });

  it('falls back to the panel name without any covered credentials', () => {
    renderPeek([]);
    const chip = screen.getByRole('button', { name: 'Quota' });
    expect(chip.textContent).toBe('Quota');
  });

  it('labels the panel row counts as used beside the remaining-percent headline', () => {
    renderPeek([credentialRow('alpha', [windowWith('weekly', 9, null, { used: 91, total: 100 })])]);
    const chip = screen.getByRole('button', { name: /Quota — alpha/ });
    fireEvent.mouseEnter(chip.parentElement as HTMLElement);
    expect(screen.getAllByText('9% left')).toHaveLength(2); // chip + row headline
    expect(screen.getByText('Weekly · used 91 / 100')).toBeTruthy();
  });

  it('keeps the covered-credentials pill on coverage across status segments', () => {
    const failure = { reason: 'auth' as const, at: 1 };
    renderPeek([
      credentialRow('healthy', [windowWith('weekly', 40, null)]),
      credentialRow('broken', [windowWith('weekly', 0, null)], { badge: 'unverified', lastFailure: failure }),
    ]);
    const chip = screen.getByRole('button', { name: /Quota — healthy/ });
    fireEvent.mouseEnter(chip.parentElement as HTMLElement);
    expect(screen.getByText('2 covered credentials')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sync failed' }));
    expect(screen.getByText('2 covered credentials')).toBeTruthy();
  });

  it('lets an exhausted weekly cap block a full session window on chip and row', () => {
    renderPeek([
      credentialRow('minimax-cn-coding-plan', [
        windowWith('modelSession', 100, null, { name: 'M-series (5h)', nameArg: 'M-series', used: 0, total: 100 }),
        windowWith('modelWeekly', 0, null, { name: 'M-series (7d)', nameArg: 'M-series', used: 100, total: 100 }),
      ]),
    ]);
    const chip = screen.getByRole('button', { name: /Quota — minimax-cn-coding-plan/ });
    expect(chip.textContent).toBe('0% left');
    expect(chip.getAttribute('title')).toContain('M-series (7d)');
    expect(chip.getAttribute('title')).toContain('0% left');
    fireEvent.mouseEnter(chip.parentElement as HTMLElement);
    expect(screen.getAllByText('0% left')).toHaveLength(2); // chip + row headline
    expect(screen.getByText('M-series (7d) · used 100 / 100')).toBeTruthy();
  });

  it('reports the tightest usable pool, not an exhausted base pool, when credit pools are mixed', () => {
    renderPeek([
      credentialRow('workbuddy-cn', [
        windowWith('planBase', 0, null, { used: 4000, total: 4000 }),
        windowWith('planBonus', 0, null, { used: 5000, total: 5000 }),
        windowWith('benefitCredits', 8, null, { used: 5462.95, total: 5968 }),
      ]),
    ]);
    const chip = screen.getByRole('button', { name: /Quota — workbuddy-cn/ });
    expect(chip.textContent).toBe('8% left');
    expect(chip.getAttribute('title')).toContain('Platform rewards');
    expect(chip.getAttribute('title')).toContain('8% left');
  });
});
