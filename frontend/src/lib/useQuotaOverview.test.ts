import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const getQuotaOverview = vi.fn(async () => ({ enabled: true, credentials: [] }));

vi.mock('./api', () => ({
  api: { getQuotaOverview: (...args: unknown[]) => getQuotaOverview(...(args as [])) },
}));

import { QUOTA_SNAPSHOT_POLL_MS, useQuotaOverview } from './useQuotaOverview';
import { invalidateSwr } from './swr-store';

// jsdom leaves `visibilityState`/`hidden` at 'hidden'/true with no
// visibilitychange to flip them, which would stall every poll in this suite.
const visibility = { state: 'visible' };
Object.defineProperty(document, 'visibilityState', {
  configurable: true,
  get: () => visibility.state,
});
Object.defineProperty(document, 'hidden', {
  configurable: true,
  get: () => visibility.state === 'hidden',
});

describe('useQuotaOverview', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.setItem('ocr.quota.autoRefresh', '1');
    invalidateSwr();
    getQuotaOverview.mockClear();
    visibility.state = 'visible';
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(() => {
    visibility.state = 'visible';
  });

  it('polls on the shared interval while auto-refresh is on', async () => {
    const { unmount } = renderHook(() => useQuotaOverview());
    expect(getQuotaOverview).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUOTA_SNAPSHOT_POLL_MS);
    });
    expect(getQuotaOverview).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('stops polling while auto-refresh is off and resumes when switched back on', async () => {
    const { result, unmount } = renderHook(() => useQuotaOverview());
    const peek = renderHook(() => useQuotaOverview());
    expect(getQuotaOverview).toHaveBeenCalledTimes(1);

    act(() => result.current.setAutoRefresh(false));
    expect(peek.result.current.autoRefresh).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUOTA_SNAPSHOT_POLL_MS * 3);
    });
    expect(getQuotaOverview).toHaveBeenCalledTimes(1);

    act(() => result.current.setAutoRefresh(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUOTA_SNAPSHOT_POLL_MS);
    });
    expect(getQuotaOverview).toHaveBeenCalledTimes(2);
    peek.unmount();
    unmount();
  });

  it('keeps polling while any subscriber still wants it', async () => {
    const page = renderHook(() => useQuotaOverview());
    const peek = renderHook(() => useQuotaOverview());
    expect(getQuotaOverview).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUOTA_SNAPSHOT_POLL_MS);
    });
    expect(getQuotaOverview).toHaveBeenCalledTimes(2);

    peek.unmount();
    page.rerender({});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUOTA_SNAPSHOT_POLL_MS);
    });
    expect(getQuotaOverview).toHaveBeenCalledTimes(3);

    page.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUOTA_SNAPSHOT_POLL_MS * 2);
    });
    expect(getQuotaOverview).toHaveBeenCalledTimes(3);
  });

  it('skips a tick while a dialog is open', async () => {
    const { unmount } = renderHook(() => useQuotaOverview());
    expect(getQuotaOverview).toHaveBeenCalledTimes(1);
    const dialog = document.createElement('div');
    dialog.setAttribute('data-ocr-dialog', '');
    document.body.appendChild(dialog);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUOTA_SNAPSHOT_POLL_MS * 2);
    });
    expect(getQuotaOverview).toHaveBeenCalledTimes(1);
    dialog.remove();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(QUOTA_SNAPSHOT_POLL_MS);
    });
    expect(getQuotaOverview).toHaveBeenCalledTimes(2);
    unmount();
  });
});
