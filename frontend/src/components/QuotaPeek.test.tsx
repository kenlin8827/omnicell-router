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
import { I18nProvider } from '../i18n/I18nContext';
import type { CredentialQuotaView, QuotaOverview, QuotaPairRow, QuotaWindow } from '../lib/api';

function windowWith(nameCode: string, remainingPct: number | null, resetAt: number | null, extra: Partial<QuotaWindow> = {}): QuotaWindow {
  return { name: nameCode, nameCode, remainingPct, used: null, total: null, resetAt, unlimited: false, ...extra };
}

function pairRow(
  providerId: string,
  windows: QuotaWindow[],
  extra: { badge?: CredentialQuotaView['badge']; lastFailure?: CredentialQuotaView['lastFailure']; label?: string } = {}
): QuotaPairRow {
  return {
    providerId,
    keyHashPrefix: `${providerId}-abcd`,
    label: extra.label,
    covered: true,
    quota: { badge: extra.badge ?? 'probed', windows, lastFailure: extra.lastFailure },
  };
}

function renderPeek(pairs: QuotaPairRow[]) {
  const overview: QuotaOverview = {
    status: 'ok',
    enabled: true,
    coverage: [],
    rejected: [],
    pairs,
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
      pairRow('alpha', [windowWith('weekly', 12, Date.now() + 60_000)], { label: 'Primary key' }),
      pairRow('beta', [windowWith('weekly', 0, Date.now() + 300_000)], { label: 'Backup key' }),
    ]);
    const chip = screen.getByRole('button', { name: /Quota — alpha · Primary key/ });
    expect(chip).toHaveProperty('textContent', '12% left');
    expect(chip.getAttribute('title')).toContain('Weekly');
    expect(chip.getAttribute('title')).toContain('12% left');
    expect(chip.getAttribute('title')).toContain('resets in');
    expect(chip.getAttribute('aria-label')).toContain('12% left');
    expect(chip.getAttribute('aria-label')).not.toContain('beta');
  });

  it('does not let an exhausted pair pin the chip while another pair has quota', () => {
    renderPeek([
      pairRow('alpha', [windowWith('weekly', 0, null)], { label: 'Exhausted key' }),
      pairRow('beta', [windowWith('weekly', 40, null)], { label: 'Usable key' }),
    ]);
    const chip = screen.getByRole('button', { name: /Quota — beta · Usable key/ });
    expect(chip.textContent).toBe('40% left');
    expect(chip.getAttribute('aria-label')).not.toContain('alpha');
  });

  it('keeps the chip independent of the panel status filter', () => {
    const failure = { reason: 'auth' as const, at: 1 };
    renderPeek([
      pairRow('healthy', [windowWith('weekly', 40, null)]),
      pairRow('broken', [windowWith('weekly', 0, null)], { badge: 'unverified', lastFailure: failure }),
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
      pairRow('cash', [windowWith('balance', 100, null, { used: 10, total: 10 })]),
      pairRow('credited', [windowWith('weekly', 0, null)]),
    ]);
    const chip = screen.getByRole('button', { name: /Quota — cash/ });
    expect(chip.textContent).toBe('Balance empty');
    expect(chip.getAttribute('aria-label')).toContain('Balance empty');
  });

  it('reports a funded cash balance when no percentage window is usable', () => {
    renderPeek([
      pairRow('cash', [windowWith('balance', 100, null, { used: 2, total: 12, nameArg: 'USD' })]),
      pairRow('credited', [windowWith('weekly', 0, null)]),
    ]);
    const chip = screen.getByRole('button', { name: /Quota — cash/ });
    // Never a bare amount: the visible text says what the number is left of.
    expect(chip.textContent).toBe('10 USD left');
    expect(chip.getAttribute('aria-label')).toContain('10 USD left');
  });

  it('falls back to the panel name without any covered pairs', () => {
    renderPeek([]);
    const chip = screen.getByRole('button', { name: 'Quota' });
    expect(chip.textContent).toBe('Quota');
  });
});
