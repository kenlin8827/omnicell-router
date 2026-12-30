import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const getRateLimitEvents = vi.fn();
const getRateLimitWindows = vi.fn();

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return {
    ...actual,
    api: {
      getRateLimitEvents: (...args: unknown[]) => getRateLimitEvents(...args),
      getRateLimitWindows: (...args: unknown[]) => getRateLimitWindows(...args),
      clearRateLimitEvents: vi.fn(),
      resetRateLimitWindows: vi.fn(),
    },
  };
});

import { RateLimitPage } from './RateLimitPage';
import { api, COOLDOWN_ONLY_RULE } from '../lib/api';
import { I18nProvider } from '../i18n/testing';
import { ToastProvider } from '../components/ToastProvider';
import { ConfirmProvider } from '../components/ConfirmProvider';

function renderPage() {
  return render(
    <I18nProvider>
      <ToastProvider>
        <ConfirmProvider>
          <RateLimitPage />
        </ConfirmProvider>
      </ToastProvider>
    </I18nProvider>
  );
}

describe('Rate-limit page — toolbar and auto-refresh preference', () => {
  let hidden = false;

  beforeEach(() => {
    localStorage.setItem('ocr_lang', 'en');
    localStorage.removeItem('ocr.ratelimit.autoRefresh');
    hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    getRateLimitEvents.mockReset();
    getRateLimitWindows.mockReset();
    getRateLimitEvents.mockResolvedValue({ status: 'ok', events: [] });
    getRateLimitWindows.mockResolvedValue({ status: 'ok', windows: [] });
  });

  afterEach(() => {
    delete (document as unknown as { hidden?: boolean }).hidden;
    localStorage.removeItem('ocr.ratelimit.autoRefresh');
    vi.useRealTimers();
  });

  it('styles Clear as a danger action', () => {
    renderPage();
    expect(screen.getByRole('button', { name: 'Clear' }).className).toContain('btn-danger');
  });

  it('ignores an older response after a newer manual refresh', async () => {
    let finishOld!: (value: { events: unknown[] }) => void;
    getRateLimitEvents.mockResolvedValueOnce({ events: [] });
    getRateLimitEvents.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    getRateLimitEvents.mockResolvedValueOnce({ events: [{
      id: 'new', subject: 'apikey:new-result', rule: 'rpm', kind: 'denied',
      direction: 'inbound', lastTs: Date.now(), count: 1,
    }] });
    renderPage();
    await waitFor(() => expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled).toBe(false));
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('new-result')).toBeTruthy();
    await act(async () => finishOld({ events: [] }));
    expect(screen.getByText('new-result')).toBeTruthy();
  });

  it('is on by default, persists the preference, and exposes a labelled switch', () => {
    renderPage();
    const toggle = screen.getByRole('switch', { name: 'Auto-refresh' }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(localStorage.getItem('ocr.ratelimit.autoRefresh')).toBe('0');
  });

  it('restores a paused preference from storage', () => {
    localStorage.setItem('ocr.ratelimit.autoRefresh', '0');
    renderPage();
    expect((screen.getByRole('switch', { name: 'Auto-refresh' }) as HTMLInputElement).checked).toBe(false);
  });

  it('polls silently while enabled, pauses while hidden, and stops when disabled', async () => {
    vi.useFakeTimers();
    renderPage();
    expect(getRateLimitEvents).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(getRateLimitEvents).toHaveBeenCalledTimes(2);
    // A background poll never puts the manual refresh button into its busy state.
    expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled).toBe(false);

    hidden = true;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(getRateLimitEvents).toHaveBeenCalledTimes(2);

    // Coming back to the tab catches up immediately.
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(getRateLimitEvents).toHaveBeenCalledTimes(3);

    // Paused by the reader: no more polls.
    fireEvent.click(screen.getByRole('switch', { name: 'Auto-refresh' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(getRateLimitEvents).toHaveBeenCalledTimes(3);
  });

  it('renders COOLDOWN_ONLY_RULE rows with dashes, amber cooldown, excludes from at-cap count, and resets them', async () => {
    const resetSpy = vi.mocked(api.resetRateLimitWindows);
    resetSpy.mockReset();
    resetSpy.mockResolvedValue({ status: 'ok', reset: 1 } as never);
    getRateLimitWindows.mockResolvedValueOnce({
      status: 'ok',
      windows: [
        {
          subject: 'credential:p:ab12#p/m1',
          rule: COOLDOWN_ONLY_RULE,
          countable: 'requests',
          used: 0,
          limit: 0,
          retryAfterMs: 0,
          cooldownMs: 15_000,
        },
      ],
    });
    renderPage();
    expect(await screen.findByText('p:ab12#p/m1')).toBeTruthy();
    expect(screen.queryByText(/at cap/i)).toBeNull();
    const row = screen.getByText('p:ab12#p/m1').closest('tr')!;
    const cells = row.querySelectorAll('td');
    expect(cells[3].textContent).toBe('—');
    expect(cells[4].textContent).toBe('—');
    expect(cells[5].textContent).toBe('15s');

    fireEvent.click(row.querySelector('button[title="Reset"]')!);
    const resetButtons = await screen.findAllByRole('button', { name: 'Reset' });
    fireEvent.click(resetButtons[resetButtons.length - 1]);
    await waitFor(() =>
      expect(resetSpy).toHaveBeenCalledWith('credential:p:ab12#p/m1', COOLDOWN_ONLY_RULE),
    );
  });

  it('localizes the rule dimension word and countdown units in the active locale', async () => {
    localStorage.setItem('ocr_lang', 'zh');
    getRateLimitWindows.mockResolvedValueOnce({
      status: 'ok',
      windows: [
        { subject: 'apikey:k1', rule: '1m/requests', countable: 'requests', used: 3, limit: 10, retryAfterMs: 0 },
        { subject: 'credential:p:ab12', rule: COOLDOWN_ONLY_RULE, countable: 'requests', used: 0, limit: 0, retryAfterMs: 0, cooldownMs: 15_000 },
      ],
    });
    renderPage();
    expect(await screen.findByText('1 分钟 / 请求数')).toBeTruthy();
    expect(screen.getAllByText(/15 秒/).length).toBeGreaterThan(0);
  });
});
