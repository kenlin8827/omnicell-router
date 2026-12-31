import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { SessionRecord } from '../lib/api';

/**
 * Narrow-viewport chronology rail contract: below the phone breakpoint the rail
 * is a LEFT DRAWER (scrim + fixed panel) opened by the same toolbar toggle it
 * uses inline on wide screens — never silently absent — and it dismisses again
 * on locate, Escape and scrim press. The rail's data fetch follows the open
 * state, so a closed drawer costs no summaries request.
 */

const getSessions = vi.fn();
const getSessionSummaries = vi.fn();
const sessionDeletionPlan = vi.fn();
const deleteSession = vi.fn();

vi.mock('../lib/api', () => ({
  api: {
    getSessions: (...args: unknown[]) => getSessions(...args),
    getSessionSummaries: (...args: unknown[]) => getSessionSummaries(...args),
    sessionDeletionPlan: (...args: unknown[]) => sessionDeletionPlan(...args),
    deleteSession: (...args: unknown[]) => deleteSession(...args),
    getCaptureStatus: vi.fn(async () => ({ enabled: false })),
    getApiKeys: vi.fn(async () => ({ keys: [] })),
  },
  WORK_PROFILES: ['auto', 'coding', 'general'],
}));

import { SessionsPage } from './SessionsPage';
import { ConfirmProvider } from '../components/ConfirmProvider';
import { ToastProvider } from '../components/ToastProvider';
import { I18nProvider } from '../i18n/testing';

if (!('ResizeObserver' in globalThis)) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
}

const summary = (id: string, text: string) => ({
  id,
  createdAt: Date.now(),
  lastActiveAt: Date.now(),
  maxTier: 'plus',
  internal: false,
  agentRole: null,
  parentSessionId: null,
  firstUserMessage: text,
});

/** Install a viewport stub whose match result the test controls. */
const setViewport = (narrow: boolean) => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: narrow,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
};

const record = (id: string, text: string): SessionRecord =>
  ({
    id,
    internal: false,
    maxTier: 'plus',
    entryMode: 'auto',
    decisionMode: 'auto',
    idSource: 'gateway',
    rootSessionId: id,
    agentRole: 'main',
    currentModel: null,
    currentProvider: null,
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    turnCount: 1,
    historyTiers: [],
    traceCount: 1,
    switchCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
    unpricedTurns: 0,
    totalLatencyMs: 0,
    genOutputTokens: 0,
    genMsSum: 0,
    ttftSamples: 0,
    fixedPrefixBytes: 0,
    fixedPrefixTurns: 0,
    fixedPrefixInputTokens: 0,
    droppedCacheMarkers: 0,
    droppedCacheTurns: 0,
    degradedToolResultParts: 0,
    degradedToolResultTurns: 0,
    droppedToolDefs: 0,
    droppedToolTurns: 0,
    droppedTools: [],
    strippedSignatures: 0,
    strippedSignatureTurns: 0,
    nativeChain: null,
    compression: null,
    firstUserMessage: text,
    clientFamilies: [],
  }) as unknown as SessionRecord;

const renderPage = () =>
  render(
    <MemoryRouter>
      <I18nProvider>
        <ToastProvider>
          <ConfirmProvider>
            <SessionsPage />
          </ConfirmProvider>
        </ToastProvider>
      </I18nProvider>
    </MemoryRouter>,
  );

describe('SessionsPage chronology rail on a narrow viewport', () => {
  beforeEach(() => {
    localStorage.clear();
    getSessions.mockResolvedValue({
      // Empty table: the rail is the subject here, and an empty list keeps the
      // page free of row-level fixtures. `total` stays 1 so pagination math runs.
      sessions: [],
      total: 1,
    });
    getSessionSummaries.mockResolvedValue({
      summaries: [summary('sess_a', 'Look at this')],
      total: 1,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('offers clients returned for the full session set even when the current page is empty', async () => {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    setViewport(false);
    getSessions.mockResolvedValue({ sessions: [], total: 1, clientFamilies: [
      { id: 'pi', label: 'pi' },
      { id: 'claude-code', label: 'Claude Code' },
    ] });
    const page = renderPage();
    const selector = await waitFor(() => page.getByText('All clients'));
    fireEvent.click(selector);
    await waitFor(() => expect(page.getByText('Claude Code')).toBeTruthy());
    expect(page.getByText('pi')).toBeTruthy();
  });

  it('selects timeline rows with Ctrl and Shift and confirms their deletion', async () => {
    setViewport(false);
    getSessionSummaries.mockResolvedValue({ summaries: [summary('a', 'First'), summary('b', 'Second'), summary('c', 'Third')], total: 3 });
    sessionDeletionPlan.mockImplementation(async (id: string) => ({ ids: [id], revision: id, conflict: false }));
    deleteSession.mockResolvedValue({ status: 'ok' });
    const page = renderPage();
    fireEvent.click(await page.findByRole('button', { name: 'Expand timeline' }));
    const first = await page.findByRole('button', { name: /First/ });
    expect(page.getByText('Ctrl or ⌘-click to select; Shift-click selects a range.')).toBeTruthy();
    expect(page.queryByRole('button', { name: 'Delete selected' })).toBeNull();
    fireEvent.click(first);
    fireEvent.click(page.getByRole('button', { name: /Third/ }), { shiftKey: true });
    expect(page.getByText('3 selected')).toBeTruthy();
    expect(page.getByRole('button', { name: /Second/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(page.getByRole('button', { name: /Second/ }), { ctrlKey: true });
    expect(page.getByText('2 selected')).toBeTruthy();
    fireEvent.click(page.getByRole('button', { name: /Second/ }), { metaKey: true });
    fireEvent.click(page.getByRole('button', { name: 'Delete selected' }));
    await page.findByText(/Delete 3 selected sessions and 0 additional/);
    const buttons = page.getAllByRole('button', { name: 'Delete selected' });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(deleteSession).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(page.queryByText('3 selected')).toBeNull());
  });

  it('keeps the toolbar toggle and opens the rail as a drawer', async () => {
    setViewport(true);
    const { container } = renderPage();
    const toggle = await waitFor(() => {
      const el = container.querySelector('.sessions-rail-toggle') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    // Inline rail is NOT in the layout; no summaries fetch while closed.
    expect(container.querySelector('.sessions-rail')).toBeNull();
    expect(getSessionSummaries).not.toHaveBeenCalled();

    fireEvent.click(toggle);

    const drawer = await waitFor(() => {
      const el = document.querySelector('.rail-drawer') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(drawer.getAttribute('role')).toBe('dialog');
    expect(drawer.querySelector('.sessions-rail')).not.toBeNull();
    expect(document.querySelector('.rail-drawer-scrim')).not.toBeNull();
    // The inline slot stays empty: the drawer is portaled.
    expect(container.querySelector('.sessions-rail')).toBeNull();
    await waitFor(() => expect(getSessionSummaries).toHaveBeenCalled());
    // The timeline total rides the toolbar toggle (the rail has no header inline).
    await waitFor(() => expect(toggle.textContent).toContain('1'));
  });

  it('dismisses on locate and on scrim press', async () => {
    setViewport(true);
    const { container } = renderPage();
    const toggle = await waitFor(() => container.querySelector('.sessions-rail-toggle')!);

    fireEvent.click(toggle);
    await waitFor(() => expect(document.querySelector('[data-session-node="sess_a"]')).not.toBeNull());
    fireEvent.click(document.querySelector('[data-session-node="sess_a"]')!);
    await waitFor(() => expect(document.querySelector('.rail-drawer')).toBeNull());

    fireEvent.click(toggle);
    await waitFor(() => expect(document.querySelector('.rail-drawer')).not.toBeNull());
    fireEvent.click(document.querySelector('.rail-drawer-scrim')!);
    await waitFor(() => expect(document.querySelector('.rail-drawer')).toBeNull());
  });

  it('dismisses on Escape', async () => {
    setViewport(true);
    const { container } = renderPage();
    const toggle = await waitFor(() => container.querySelector('.sessions-rail-toggle')!);

    fireEvent.click(toggle);
    await waitFor(() => expect(document.querySelector('.rail-drawer')).not.toBeNull());
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(document.querySelector('.rail-drawer')).toBeNull());
    // Only the drawer closes: the page itself stays mounted.
    expect(container.querySelector('.sessions-rail')).toBeNull();
  });

  it('defaults to closed and remembers the wide viewport preference', async () => {
    setViewport(false);
    const page = renderPage();
    expect(page.container.querySelector('.sessions-rail')).toBeNull();
    expect(getSessionSummaries).not.toHaveBeenCalled();

    fireEvent.click(page.container.querySelector('.sessions-rail-toggle')!);
    await waitFor(() => expect(page.container.querySelector('.sessions-rail')).not.toBeNull());
    page.unmount();

    const reopened = renderPage();
    await waitFor(() => expect(reopened.container.querySelector('.sessions-rail')).not.toBeNull());
    expect(document.querySelector('.rail-drawer')).toBeNull();
    fireEvent.click(reopened.container.querySelector('.sessions-rail-toggle')!);
    expect(reopened.container.querySelector('.sessions-rail')).toBeNull();
    reopened.unmount();

    const closed = renderPage();
    expect(closed.container.querySelector('.sessions-rail')).toBeNull();
  });
  it('resizes and remembers the wide timeline width', async () => {
    setViewport(false);
    const page = renderPage();
    fireEvent.click(page.container.querySelector('.sessions-rail-toggle')!);
    const splitter = page.container.querySelector('[role="separator"]') as HTMLElement;
    const rail = page.container.querySelector('.sessions-rail') as HTMLElement;
    expect(rail.style.width).toBe('264px');
    fireEvent.mouseDown(splitter, { clientX: 264 });
    fireEvent.mouseMove(window, { clientX: 324 });
    fireEvent.mouseUp(window);
    expect(rail.style.width).toBe('324px');
    fireEvent.keyDown(splitter, { key: 'ArrowRight' });
    expect(rail.style.width).toBe('334px');
    page.unmount();

    const reopened = renderPage();
    expect((reopened.container.querySelector('.sessions-rail') as HTMLElement).style.width).toBe('334px');
    fireEvent.doubleClick(reopened.container.querySelector('[role="separator"]')!);
    expect((reopened.container.querySelector('.sessions-rail') as HTMLElement).style.width).toBe('264px');
  });

});

describe('SessionsPage selection linkage', () => {
  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    getSessions.mockResolvedValue({
      sessions: [record('sess_a', 'Alpha'), record('sess_b', 'Beta')],
      total: 2,
    });
    getSessionSummaries.mockResolvedValue({
      summaries: [summary('sess_a', 'Alpha'), summary('sess_b', 'Beta')],
      total: 2,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('links a rail selection to the matching row and a row click back to the rail', async () => {
    setViewport(false);
    const page = renderPage();
    fireEvent.click(page.container.querySelector('.sessions-rail-toggle')!);
    await waitFor(() => expect(page.container.querySelector('[data-session-node="sess_b"]')).not.toBeNull());
    await waitFor(() => expect(page.container.querySelectorAll('tr[data-session-id]')).toHaveLength(2));

    // Left → right: selecting a rail node selects the matching table row.
    fireEvent.click(page.container.querySelector('[data-session-node="sess_b"]')!);
    await waitFor(() => {
      expect(page.container.querySelector('tr[data-session-id="sess_b"]')?.getAttribute('data-selected')).toBe('true');
    });
    expect(page.container.querySelector('[data-session-node="sess_b"]')?.getAttribute('aria-current')).toBe('true');

    // Right → left: clicking another row moves the rail selection.
    fireEvent.click(page.container.querySelector('tr[data-session-id="sess_a"]')!);
    await waitFor(() => {
      expect(page.container.querySelector('[data-session-node="sess_a"]')?.getAttribute('aria-current')).toBe('true');
      expect(page.container.querySelector('tr[data-session-id="sess_a"]')?.getAttribute('data-selected')).toBe('true');
    });
    expect(page.container.querySelector('tr[data-session-id="sess_b"]')?.getAttribute('data-selected')).toBeNull();
  });

  it('tints the rail node on right-click without selecting it and keeps the menu open', async () => {
    setViewport(false);
    const page = renderPage();
    fireEvent.click(page.container.querySelector('.sessions-rail-toggle')!);
    await waitFor(() => expect(page.container.querySelector('[data-session-node="sess_b"]')).not.toBeNull());
    await waitFor(() => expect(page.container.querySelectorAll('tr[data-session-id]')).toHaveLength(2));

    fireEvent.contextMenu(page.container.querySelector('[data-session-node="sess_b"]')!, { clientX: 40, clientY: 40 });
    const node = page.container.querySelector('[data-session-node="sess_b"]')!;
    expect(node.getAttribute('data-rail-menu-target')).toBe('true');
    expect(node.getAttribute('aria-current')).toBeNull();
    expect(page.container.querySelector('tr[data-session-id="sess_b"]')?.getAttribute('data-selected')).toBeNull();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
  });

  it('selects a card and its rail node from the card view', async () => {
    localStorage.setItem('ocr.sessions.viewMode', 'cards');
    setViewport(false);
    const page = renderPage();
    fireEvent.click(page.container.querySelector('.sessions-rail-toggle')!);
    await waitFor(() => expect(page.container.querySelector('[data-session-node="sess_b"]')).not.toBeNull());
    const card = await waitFor(() => {
      const el = page.container.querySelector('.session-card[data-session-id="sess_b"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.click(card);
    await waitFor(() => {
      expect(card.getAttribute('data-selected')).toBe('true');
      expect(page.container.querySelector('[data-session-node="sess_b"]')?.getAttribute('aria-current')).toBe('true');
    });
  });
});
