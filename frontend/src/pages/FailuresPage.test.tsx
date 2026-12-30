import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/**
 * The Failures page has two behaviours the ledger alone cannot express, and
 * both are load-bearing for reading a row:
 *   1. the coalesced `×N` count must render INSIDE the time column (it used to
 *      spill over the Role badge on dated rows),
 *   2. the row opens a read-only detail drawer showing the FULL error message —
 *      exactly what the two-line table cell has to truncate — and the row's own
 *      action buttons must not double as the opener.
 */
const getFailureEvents = vi.fn();
const deleteFailureEvent = vi.fn();

vi.mock('../lib/api', () => ({
  api: {
    getFailureEvents: (...args: unknown[]) => getFailureEvents(...args),
    deleteFailureEvent: (...args: unknown[]) => deleteFailureEvent(...args),
    clearFailureEvents: vi.fn(),
  },
}));

import { FailuresPage } from './FailuresPage';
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

// Longer than the cell's two clamped lines: the drawer is the only place the
// whole text is readable, so the assertions below must not be satisfiable by a
// truncated cell.
const LONG_MESSAGE =
  'upstream 429: {"error":{"type":"rate_limit_error","message":"You have exceeded the requests-per-minute quota for this key; retry after the window resets."}}';

const EVENT = {
  id: 'ev-1',
  ts: Date.UTC(2026, 0, 2, 3, 4, 5),
  lastTs: Date.UTC(2026, 0, 2, 3, 4, 9),
  count: 8,
  model: 'openai/gpt-5',
  provider: 'openai',
  keyHashPrefix: 'abc123def456',
  errorClass: 'RATE_LIMITED' as const,
  status: 429,
  message: LONG_MESSAGE,
  role: 'serving' as const,
  sessionId: 'sess-abc',
};

function openEvents() {
  fireEvent.click(screen.getByRole('tab', { name: 'Failure Events' }));
}

async function modelCell(): Promise<HTMLElement> {
  return within(screen.getByRole('tabpanel', { name: 'Failure Events' })).findByText(EVENT.model);
}

function renderPage() {
  return render(
    <I18nProvider>
      <ToastProvider>
        <ConfirmProvider>
          <FailuresPage />
        </ConfirmProvider>
      </ToastProvider>
    </I18nProvider>
  );
}

describe('Failures page — row reading', () => {
  beforeEach(() => {
    localStorage.setItem('ocr_lang', 'en');
    getFailureEvents.mockReset();
    deleteFailureEvent.mockReset();
    getFailureEvents.mockResolvedValue({ events: [EVENT] });
    deleteFailureEvent.mockResolvedValue({ removed: 1 });
  });

  it('styles Clear as a danger action', () => {
    renderPage();
    expect(screen.getByRole('button', { name: 'Clear' }).className).toContain('btn-danger');
  });

  it('keeps a newer manual refresh when an older poll finishes later', async () => {
    let finishOld!: (value: { events: typeof EVENT[] }) => void;
    getFailureEvents.mockResolvedValueOnce({ events: [] });
    getFailureEvents.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    getFailureEvents.mockResolvedValueOnce({ events: [{ ...EVENT, message: 'newer result' }] });
    renderPage();
    await waitFor(() => expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled).toBe(false));
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    openEvents();
    expect(await screen.findByText('newer result')).toBeTruthy();
    await act(async () => finishOld({ events: [EVENT] }));
    expect(screen.getByText('newer result')).toBeTruthy();
    expect(screen.queryByText(LONG_MESSAGE)).toBeNull();
  });

  it('opens the overview by default and drills into an exact model × credential target without resetting shared filters', async () => {
    getFailureEvents.mockResolvedValue({ events: [
      EVENT,
      { ...EVENT, id: 'ev-2', sessionId: 'sess-other', message: 'second message' },
      { ...EVENT, id: 'ev-3', keyHashPrefix: 'abc123def4567', message: 'different credential' },
      { ...EVENT, id: 'ev-4', provider: 'other-provider', message: 'different provider' },
    ] });
    renderPage();
    const overviewTab = screen.getByRole('tab', { name: 'Failure Overview', selected: true });
    const overview = screen.getByRole('tabpanel', { name: 'Failure Overview' });
    expect(screen.queryByRole('table')).toBeNull();
    await within(overview).findByText('16 failed calls');

    const search = screen.getByRole<HTMLInputElement>('textbox');
    fireEvent.change(search, { target: { value: 'sess-abc' } });
    // The two openai/gpt-5 cards both read "unnamed" now; the tooltip on the
    // credential chip is what still separates the two credentials by prefix.
    const exactTarget = Array.from(overview.querySelectorAll<HTMLElement>('.failure-target-cred'))
      .find((el) => el.getAttribute('title') === '#abc123def456')!
      .closest('button') as HTMLButtonElement;
    fireEvent.click(exactTarget);
    expect(screen.getByRole('tab', { name: 'Failure Events', selected: true })).toBe(document.activeElement);
    const ledger = screen.getByRole('tabpanel', { name: 'Failure Events' });
    expect(search.value).toBe('sess-abc');
    expect(within(ledger).getByText(LONG_MESSAGE)).toBeTruthy();
    expect(within(ledger).queryByText('second message')).toBeNull();
    expect(within(ledger).queryByText('different credential')).toBeNull();
    expect(within(ledger).queryByText('different provider')).toBeNull();

    fireEvent.click(overviewTab);
    expect(within(overview).getAllByRole('button', { name: /failed calls/ })).toHaveLength(3);
    openEvents();
    const reopenedLedger = screen.getByRole('tabpanel', { name: 'Failure Events' });
    fireEvent.click(within(reopenedLedger).getByRole('button', { name: /Clear filter/ }));
    expect(within(reopenedLedger).getByText('different credential')).toBeTruthy();
    expect(within(reopenedLedger).getByText('different provider')).toBeTruthy();
    expect(within(reopenedLedger).queryByText('second message')).toBeNull();
    expect(search.value).toBe('sess-abc');
  });

  it('switches tabs with the keyboard', () => {
    renderPage();
    const overview = screen.getByRole('tab', { name: 'Failure Overview', selected: true });
    fireEvent.keyDown(overview, { key: 'ArrowRight' });
    const events = screen.getByRole('tab', { name: 'Failure Events', selected: true });
    expect(document.activeElement).toBe(events);
    fireEvent.keyDown(events, { key: 'Home' });
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Failure Overview', selected: true }));
  });

  it('renders the coalesced ×N inside the time column, next to the stamp', async () => {
    renderPage();
    openEvents();
    const count = await screen.findByText('×8');
    // Same cell as the time stamp, and both inside one flex line: the count is
    // a sibling of the stamp, never painted over the neighbouring badge.
    const line = count.parentElement as HTMLElement;
    expect(line.textContent).toContain(count.textContent!);
    expect(line.querySelectorAll('span').length).toBe(2);
    // The Role badge owns its own cell — nothing from the time cell bled into it.
    const badge = screen.getAllByText('Serving').find((el) => el.closest('td'))!;
    const roleCell = badge.closest('td') as HTMLElement;
    expect(roleCell.textContent).toBe('Serving');
  });

  it('shows the operator credential label instead of the hash, keeping key and hash in the tooltip', async () => {
    getFailureEvents.mockResolvedValue({
      events: [{ ...EVENT, credentialLabel: 'Work account', credentialMaskedKey: 'sk-l••••-key' }],
    });
    renderPage();

    const overview = screen.getByRole('tabpanel', { name: 'Failure Overview' });
    const card = await within(overview).findByRole('button', { name: /Work account/ });
    const chip = card.querySelector('.failure-target-cred') as HTMLElement;
    expect(chip.textContent).toContain('Work account');
    expect(chip.textContent).not.toContain('#abc123def456');
    expect(chip.textContent).not.toContain('sk-l••••-key');
    expect(chip.getAttribute('title')).toBe('Work account · sk-l••••-key · #abc123def456');

    openEvents();
    const ledger = screen.getByRole('tabpanel', { name: 'Failure Events' });
    const model = await within(ledger).findByText(EVENT.model);
    const row = model.closest('tr') as HTMLElement;
    const credCell = within(row).getByText('Work account');
    expect(row.textContent).not.toContain('#abc123def456');
    expect(row.textContent).not.toContain('sk-l••••-key');
    expect(credCell.closest('td')?.getAttribute('title')).toBe('Work account · sk-l••••-key · #abc123def456');

    fireEvent.click(model);
    const drawer = await waitFor(() => {
      const el = document.querySelector('[data-ocr-drawer]');
      if (!el) throw new Error('drawer not open');
      return el as HTMLElement;
    });
    expect(drawer.textContent).toContain('openai/gpt-5 Work account');
    expect(drawer.textContent).toContain('Work account');
    expect(drawer.textContent).not.toContain('#abc123def456');
  });

  it('shows the unnamed placeholder in the cell and keeps the masked key in the hover tooltip', async () => {
    getFailureEvents.mockResolvedValue({
      events: [{ ...EVENT, credentialMaskedKey: 'eyJh••••_pQA' }],
    });
    renderPage();
    openEvents();
    const ledger = screen.getByRole('tabpanel', { name: 'Failure Events' });
    const model = await within(ledger).findByText(EVENT.model);
    const row = model.closest('tr') as HTMLElement;
    const cell = within(row).getByText('unnamed');
    expect(row.textContent).not.toContain('#abc123def456');
    expect(row.textContent).not.toContain('eyJh••••_pQA');
    expect(cell.closest('td')?.getAttribute('title')).toBe('eyJh••••_pQA · #abc123def456');
  });

  it('opens the detail drawer with the full message and every ledger field', async () => {
    renderPage();
    openEvents();
    fireEvent.click(await modelCell());

    const drawer = await waitFor(() => {
      const el = document.querySelector('[data-ocr-drawer]');
      if (!el) throw new Error('drawer not open');
      return el as HTMLElement;
    });
    // Full text, untruncated (the table cell clamps to two lines).
    expect(drawer.textContent).toContain(LONG_MESSAGE);
    // The heading names the record (its handle); the subtitle names the target
    // as '<provider>/<model> <credential>' — no dot separators. The unnamed
    // credential's hash stays in the tooltip, never the subtitle text.
    expect(drawer.querySelector('h3')?.textContent).toBe('Event details - ev-1');
    expect(drawer.textContent).toContain('openai/gpt-5 unnamed');
    // Model-credential identity + the fields the table has no column for.
    expect(drawer.textContent).toContain('×8');
    expect(drawer.textContent).toContain('sess-abc');
    expect(drawer.textContent).toContain('429');
    // Main info is a descriptions TABLE: one label cell per field, and the
    // message is a row of that same table rather than a detached box.
    const descTable = drawer.querySelector('table.desc-table') as HTMLTableElement;
    expect(descTable).not.toBeNull();
    const labels = Array.from(descTable.querySelectorAll('td.desc-label')).map((td) =>
      td.textContent?.trim().toLowerCase(),
    );
    expect(labels).toEqual(expect.arrayContaining(['role', 'cause', 'status', 'provider', 'session']));
    expect(descTable.textContent).toContain(LONG_MESSAGE);
  });

  it('the pinned action cell opens the drawer without firing delete', async () => {
    renderPage();
    openEvents();
    const row = (await modelCell()).closest('tr') as HTMLElement;
    const buttons = row.querySelectorAll('button');
    // view / copy / delete, in that order, inside the one pinned cell.
    expect(buttons.length).toBe(3);
    fireEvent.click(buttons[0]!);
    await waitFor(() => expect(document.querySelector('[data-ocr-drawer]')).not.toBeNull());
    expect(deleteFailureEvent).not.toHaveBeenCalled();

    // The delete button is last and must not double as the drawer opener.
    fireEvent.click(buttons[2]!);
    await waitFor(() => expect(deleteFailureEvent).toHaveBeenCalledWith('ev-1'));
  });
});

describe('Failures page — auto-refresh preference', () => {
  let hidden = false;

  beforeEach(() => {
    localStorage.setItem('ocr_lang', 'en');
    localStorage.removeItem('ocr.failures.autoRefresh');
    hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    getFailureEvents.mockReset();
    deleteFailureEvent.mockReset();
    getFailureEvents.mockResolvedValue({ events: [] });
  });

  afterEach(() => {
    delete (document as unknown as { hidden?: boolean }).hidden;
    localStorage.removeItem('ocr.failures.autoRefresh');
    vi.useRealTimers();
  });

  it('is on by default, persists the preference, and exposes a labelled switch', () => {
    renderPage();
    const toggle = screen.getByRole('switch', { name: 'Auto-refresh' }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(localStorage.getItem('ocr.failures.autoRefresh')).toBe('0');
  });

  it('restores a paused preference from storage', () => {
    localStorage.setItem('ocr.failures.autoRefresh', '0');
    renderPage();
    expect((screen.getByRole('switch', { name: 'Auto-refresh' }) as HTMLInputElement).checked).toBe(false);
  });

  it('polls silently while enabled, pauses while hidden, and stops when disabled', async () => {
    vi.useFakeTimers();
    renderPage();
    expect(getFailureEvents).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(getFailureEvents).toHaveBeenCalledTimes(2);
    // A background poll never puts the manual refresh button into its busy state.
    expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled).toBe(false);

    hidden = true;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(getFailureEvents).toHaveBeenCalledTimes(2);

    // Coming back to the tab catches up immediately.
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(getFailureEvents).toHaveBeenCalledTimes(3);

    // Paused by the reader: no more polls.
    fireEvent.click(screen.getByRole('switch', { name: 'Auto-refresh' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(getFailureEvents).toHaveBeenCalledTimes(3);
  });
});
