import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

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
      updateApiKey: vi.fn(),
      setCredentialLimits: vi.fn(),
    },
  };
});

import { RateLimitPage } from './RateLimitPage';
import { api, COOLDOWN_ONLY_RULE } from '../lib/api';
import { I18nProvider } from '../i18n/testing';
import { ToastProvider } from '../components/ToastProvider';
import { ConfirmProvider } from '../components/ConfirmProvider';

// jsdom ships no ResizeObserver; ScrollTable re-measures column widths on body
// resize, which the page's table now relies on.
if (!('ResizeObserver' in globalThis)) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
}

const selectTab = (name: string) => {
  fireEvent.click(screen.getByRole('tab', { name }));
};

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
    vi.mocked(api.updateApiKey).mockReset();
    vi.mocked(api.setCredentialLimits).mockReset();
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
    selectTab('Triggered Rate Limits');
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
    // Unlabeled credentials read as provider/unnamed; the masked key and
    // `#prefix` stay in the hover identity.
    const subjectPart = await screen.findByText('unnamed');
    const subjectCell = subjectPart.closest('td')!;
    expect(subjectCell.getAttribute('title')).toBe('p · #ab12 · p/m1');
    expect(screen.queryByText(/at cap/i)).toBeNull();
    const row = subjectCell.closest('tr')!;
    const cells = row.querySelectorAll('td');
    expect(cells[3].textContent).toBe('—');
    expect(cells[4].textContent).toBe('—');
    expect(cells[5].textContent).toBe('15s');
    // A runtime cooldown row has no saved rule, so it exposes no delete action.
    expect(row.querySelector('button[title="Delete rule"]')).toBeNull();

    fireEvent.click(row.querySelector('button[title="Reset"]')!);
    const resetButtons = await screen.findAllByRole('button', { name: 'Reset' });
    fireEvent.click(resetButtons[resetButtons.length - 1]);
    await waitFor(() =>
      expect(resetSpy).toHaveBeenCalledWith('credential:p:ab12#p/m1', COOLDOWN_ONLY_RULE),
    );
  });

  it('names credential rows by their live label and keeps the fingerprint in the tooltip', async () => {
    const now = Date.now();
    getRateLimitEvents.mockResolvedValueOnce({
      status: 'ok',
      events: [
        {
          id: 'ev-labeled', ts: now, lastTs: now, count: 1,
          direction: 'outbound', kind: 'skipped',
          subject: 'credential:p:ab12', rule: '1m/requests',
          limitedBy: 'requests', retryAfterMs: 5000,
          provider: 'p', keyHashPrefix: 'ab12', model: 'p/m1',
          credentialLabel: 'Work account', credentialMaskedKey: 'sk-••••1234',
        },
        {
          id: 'ev-machine', ts: now, lastTs: now, count: 1,
          direction: 'outbound', kind: 'shaped',
          subject: 'credential:q:beef', rule: '1m/requests',
          limitedBy: 'requests', retryAfterMs: 0,
          provider: 'q', keyHashPrefix: 'beef',
          credentialMachineLogin: true, credentialLabel: 'stale label',
        },
      ],
    });
    getRateLimitWindows.mockResolvedValueOnce({
      status: 'ok',
      windows: [
        {
          subject: 'credential:p:ab12#p/m1', rule: '1m/requests', countable: 'requests',
          used: 1, limit: 5, retryAfterMs: 0,
          credentialLabel: 'Work account', credentialMaskedKey: 'sk-••••1234',
        },
      ],
    });
    renderPage();
    selectTab('Triggered Rate Limits');
    const eventCell = (await screen.findByText('Work account')).closest('td')!;
    expect(eventCell.getAttribute('title')).toBe('p · Work account · sk-••••1234 · #ab12');
    // Machine login keeps its fixed localized name and ignores any stale label.
    const machineCell = (await screen.findByText("This machine's login (no credential)")).closest('td')!;
    expect(machineCell.getAttribute('title')).toBe("q · This machine's login (no credential) · #beef");
    expect(screen.queryByText(/ab12|beef|stale label/)).toBeNull();
    selectTab('Live Windows');
    // The subject × model renders as a two-segment capsule; its hover identity
    // lives on the cell.
    const winPart = await screen.findByText('p/m1');
    const winCell = winPart.closest('td')!;
    expect(winCell.getAttribute('title')).toBe('p · Work account · sk-••••1234 · #ab12 · p/m1');
  });

  it('names unlabeled credentials as provider + unnamed (masked key in tooltip) and inbound keys by their client name', async () => {
    const now = Date.now();
    getRateLimitEvents.mockResolvedValueOnce({
      status: 'ok',
      events: [
        {
          id: 'ev-masked', ts: now, lastTs: now, count: 1,
          direction: 'outbound', kind: 'skipped',
          subject: 'credential:r:cafe', rule: '1m/requests',
          limitedBy: 'requests', retryAfterMs: 5000,
          provider: 'r', keyHashPrefix: 'cafe',
          credentialMaskedKey: 'sk-••••5678',
        },
      ],
    });
    getRateLimitWindows.mockResolvedValueOnce({
      status: 'ok',
      windows: [
        {
          subject: 'apikey:k1', apiKeyName: 'Laptop Client', rule: '1m/requests', countable: 'requests',
          used: 1, limit: 5, retryAfterMs: 0,
        },
      ],
    });
    renderPage();
    selectTab('Triggered Rate Limits');
    const maskedCell = (await screen.findByText('unnamed')).closest('td')!;
    expect(maskedCell.getAttribute('title')).toBe('r · sk-••••5678 · #cafe');
    selectTab('Live Windows');
    const inboundCell = (await screen.findByText('Laptop Client')).closest('td')!;
    expect(inboundCell.getAttribute('title')).toBe('Laptop Client · k1');
  });

  it('localizes the rule dimension word and countdown units in the active locale', async () => {
    localStorage.setItem('ocr_lang', 'zh');
    getRateLimitWindows.mockResolvedValueOnce({
      status: 'ok',
      windows: [
        { subject: 'apikey:k1', rule: '1m/requests', countable: 'requests', used: 3, limit: 10, retryAfterMs: 0 },
        { subject: 'apikey:k2', rule: '500ms/requests', countable: 'requests', used: 1, limit: 10, retryAfterMs: 0 },
        { subject: 'credential:p:ab12', rule: COOLDOWN_ONLY_RULE, countable: 'requests', used: 0, limit: 0, retryAfterMs: 0, cooldownMs: 15_000 },
      ],
    });
    renderPage();
    // Rule cells are two-segment capsules: window and dimension are separate
    // text nodes, so each half is asserted on its own.
    expect((await screen.findAllByText('1 分钟')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('0.5 秒')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('请求数').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/15 秒/).length).toBeGreaterThan(0);
  });

  it('shows the trigger threshold (used/limit) per event, dashes rows without one and throttle-only rules', async () => {
    const now = Date.now();
    getRateLimitEvents.mockResolvedValueOnce({
      status: 'ok',
      events: [
        {
          id: 'ev-requests', ts: now, lastTs: now, count: 1,
          direction: 'inbound', kind: 'denied',
          subject: 'apikey:k1', apiKeyName: 'Busy Client', rule: '5m/requests',
          limitedBy: 'requests', limit: 100, used: 137, retryAfterMs: 5000,
        },
        {
          id: 'ev-cost', ts: now, lastTs: now, count: 1,
          direction: 'outbound', kind: 'skipped',
          subject: 'credential:p:c0c0', rule: '1d/costUsd',
          limitedBy: 'costUsd', limit: 5, used: 4.2, retryAfterMs: 5000,
          provider: 'p', keyHashPrefix: 'c0c0',
        },
        {
          id: 'ev-throttle', ts: now, lastTs: now, count: 1,
          direction: 'outbound', kind: 'skipped',
          subject: 'credential:t:7400', rule: 'upstream-throttle',
          limitedBy: 'requests', limit: 0, used: 0, retryAfterMs: 5000,
          provider: 't', keyHashPrefix: '7400',
        },
        {
          id: 'ev-unrecorded', ts: now, lastTs: now, count: 1,
          direction: 'outbound', kind: 'shaped',
          subject: 'credential:q:beef', rule: '1m/requests',
          limitedBy: 'requests', retryAfterMs: 0,
          provider: 'q', keyHashPrefix: 'beef',
        },
      ],
    });
    renderPage();
    selectTab('Triggered Rate Limits');
    const busyRow = (await screen.findByText('Busy Client')).closest('tr')!;
    expect(busyRow.querySelectorAll('td')[5].textContent).toBe('137/100');
    // Unlabeled credentials all read as provider/unnamed; pick each row by the
    // `#prefix` that stays in its hover identity.
    const unnamedRows = (await screen.findAllByText('unnamed')).map((el) => el.closest('tr')!);
    const thresholdCell = (identity: string) => {
      const row = unnamedRows.find((r) =>
        Array.from(r.querySelectorAll('td')).some((td) => td.getAttribute('title')?.includes(identity)),
      )!;
      return row.querySelectorAll('td')[5].textContent;
    };
    expect(thresholdCell('#c0c0')).toBe('$4.2000/$5.00');
    expect(thresholdCell('#7400')).toBe('—');
    expect(thresholdCell('#beef')).toBe('—');
  });

  it('opens on Live Windows and bulk-resets only the rows left by the current filter', async () => {
    const resetSpy = vi.mocked(api.resetRateLimitWindows);
    resetSpy.mockReset();
    resetSpy.mockResolvedValue({ status: 'ok', reset: 1 } as never);
    getRateLimitWindows.mockResolvedValueOnce({
      status: 'ok',
      windows: [
        { subject: 'apikey:k1', apiKeyName: 'Busy Client', rule: '1m/requests', countable: 'requests', used: 10, limit: 10, retryAfterMs: 0 },
        { subject: 'apikey:k2', apiKeyName: 'Idle Client', rule: '1m/requests', countable: 'requests', used: 0, limit: 10, retryAfterMs: 0 },
      ],
    });
    renderPage();
    expect(screen.getByRole('tab', { name: 'Live Windows' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Live Windows', 'Triggered Rate Limits']);

    fireEvent.change(screen.getByLabelText('Filter by key / provider / model / rule...'), { target: { value: 'Busy' } });
    const trigger = await screen.findByRole('button', { name: 'Reset (1)' });
    fireEvent.click(trigger);
    const confirmButtons = await screen.findAllByRole('button', { name: 'Reset' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    await waitFor(() => expect(resetSpy).toHaveBeenCalledTimes(1));
    expect(resetSpy).toHaveBeenCalledWith('apikey:k1', '1m/requests');
  });

  it('deletes one constraint from an API key rule and keeps the remaining dimension', async () => {
    const updateSpy = vi.mocked(api.updateApiKey);
    updateSpy.mockResolvedValue({ success: true } as never);
    getRateLimitWindows.mockResolvedValueOnce({
      status: 'ok',
      windows: [
        { subject: 'apikey:k1', apiKeyName: 'Busy Client', rule: '1m/requests', countable: 'requests', used: 3, limit: 10, retryAfterMs: 0 },
        { subject: 'apikey:k1', apiKeyName: 'Busy Client', rule: '1m/tokens', countable: 'tokens', used: 50, limit: 500, retryAfterMs: 0 },
      ],
    });
    renderPage();
    const rows = (await screen.findAllByText('Busy Client')).map((el) => el.closest('tr')!);
    expect(rows).toHaveLength(2);
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Delete rule' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith('k1', { limits: [{ window: '1m', tokens: 500 }] }),
    );
  });

  it('clears an API key limits list when its last constraint is deleted', async () => {
    const updateSpy = vi.mocked(api.updateApiKey);
    updateSpy.mockResolvedValue({ success: true } as never);
    getRateLimitWindows.mockResolvedValueOnce({
      status: 'ok',
      windows: [
        { subject: 'apikey:k9', apiKeyName: 'Solo Client', rule: '30s/requests', countable: 'requests', used: 1, limit: 5, retryAfterMs: 0 },
      ],
    });
    renderPage();
    const row = (await screen.findByText('Solo Client')).closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Delete rule' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith('k9', { limits: null }));
  });

  it('clears a credential overlay entry when its last outbound constraint is deleted', async () => {
    const updateSpy = vi.mocked(api.updateApiKey);
    const credSpy = vi.mocked(api.setCredentialLimits);
    credSpy.mockResolvedValue({ status: 'ok', success: true } as never);
    getRateLimitWindows.mockResolvedValueOnce({
      status: 'ok',
      windows: [
        { subject: 'credential:openai:ab12', credentialLabel: 'Work account', rule: '1h/tokens', countable: 'tokens', used: 100, limit: 5000, retryAfterMs: 0 },
      ],
    });
    renderPage();
    const row = (await screen.findByText('Work account')).closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Delete rule' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() =>
      expect(credSpy).toHaveBeenCalledWith({ provider: 'openai', keyHashPrefix: 'ab12', limits: null }),
    );
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('shows a page-level loading state until the first fetch settles', async () => {
    let finish!: (value: { status: string; windows: unknown[] }) => void;
    getRateLimitWindows.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderPage();
    expect(screen.getByRole('status').textContent).toContain('Loading...');
    expect(screen.queryByRole('tabpanel', { name: 'Live Windows' })).toBeNull();
    await act(async () => {
      finish({ status: 'ok', windows: [{ subject: 'apikey:k1', apiKeyName: 'Laptop Client', rule: '1m/requests', countable: 'requests', used: 1, limit: 5, retryAfterMs: 0 }] });
    });
    expect(await screen.findByText('Laptop Client')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
