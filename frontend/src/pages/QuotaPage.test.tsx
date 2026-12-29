import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  overview: vi.fn(),
}));

vi.mock('../lib/useQuotaOverview', () => ({
  useQuotaOverview: () => mocks.overview(),
}));

vi.mock('../lib/api', () => ({
  api: { refreshQuota: vi.fn(), getLastProbe: vi.fn() },
  opencodeApi: { listProviders: vi.fn().mockResolvedValue({ providers: [] }) },
}));

import { QuotaPage } from './QuotaPage';
import { I18nProvider } from '../i18n/testing';
import { ToastProvider } from '../components/ToastProvider';
import type { QuotaOverview, QuotaWindow } from '../lib/api';

function windowWith(nameCode: string, remainingPct: number | null, extra: Partial<QuotaWindow> = {}): QuotaWindow {
  return { name: nameCode, nameCode, remainingPct, used: null, total: null, resetAt: null, unlimited: false, ...extra };
}

function renderPage(windows: QuotaWindow[]) {
  const overview: QuotaOverview = {
    status: 'ok',
    enabled: true,
    coverage: [{ providerId: 'workbuddy', kind: 'dsl', entryId: 'workbuddy' }],
    rejected: [],
    credentials: [
      {
        providerId: 'workbuddy',
        keyHashPrefix: 'abcd12345678',
        label: 'main',
        covered: true,
        quota: { badge: 'probed', windows },
      },
    ],
    events: [],
  };
  mocks.overview.mockReturnValue({
    data: overview,
    error: null,
    autoRefresh: false,
    setAutoRefresh: vi.fn(),
    refresh: vi.fn(),
  });
  return render(
    <I18nProvider>
      <ToastProvider>
        <QuotaPage />
      </ToastProvider>
    </I18nProvider>
  );
}

describe('QuotaPage window meters', () => {
  beforeEach(() => {
    localStorage.setItem('ocr_lang', 'en');
    mocks.overview.mockReset();
  });

  // The incident surface: every meter shape must name the plane it shows —
  // the bar and percent are REMAINING, the used/total pair says "used", and a
  // window with no percentage labels its remaining/total counts instead of
  // printing a bare ratio that reads as used/total.
  it('labels the remaining plane on every meter shape', () => {
    renderPage([
      windowWith('planBase', 9, { used: 91, total: 100 }),
      windowWith('weekly', 9, { used: null, total: null }),
      windowWith('custom', null, { name: 'Custom pool', used: 91, total: 100 }),
      windowWith('shared', null, { name: 'Shared pool', unlimited: true }),
      windowWith('balance', 100, { used: 30, total: 100, nameArg: 'credits' }),
    ]);

    expect(screen.getByText('used 91 / 100 · 9% left')).toBeTruthy();
    expect(screen.getByText('9% left')).toBeTruthy();
    expect(screen.getByText('9 left of 100')).toBeTruthy();
    expect(screen.getByText('no cap')).toBeTruthy();
    expect(screen.getByText('70 credits')).toBeTruthy();
  });
});
