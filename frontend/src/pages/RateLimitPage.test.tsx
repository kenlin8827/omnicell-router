import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

const getRateLimitEvents = vi.fn();
const getRateLimitWindows = vi.fn();

vi.mock('../lib/api', () => ({
  api: {
    getRateLimitEvents: (...args: unknown[]) => getRateLimitEvents(...args),
    getRateLimitWindows: (...args: unknown[]) => getRateLimitWindows(...args),
    clearRateLimitEvents: vi.fn(),
    resetRateLimitWindows: vi.fn(),
  },
}));

import { RateLimitPage } from './RateLimitPage';
import { I18nProvider } from '../i18n/I18nContext';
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
});
