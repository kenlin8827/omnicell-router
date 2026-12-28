import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

/**
 * Narrow-viewport chronology rail contract: below the phone breakpoint the rail
 * is a LEFT DRAWER (scrim + fixed panel) opened by the same toolbar toggle it
 * uses inline on wide screens — never silently absent — and it dismisses again
 * on locate, Escape and scrim press. The rail's data fetch follows the open
 * state, so a closed drawer costs no summaries request.
 */

const getSessions = vi.fn();
const getSessionSummaries = vi.fn();

vi.mock('../lib/api', () => ({
  api: {
    getSessions: (...args: unknown[]) => getSessions(...args),
    getSessionSummaries: (...args: unknown[]) => getSessionSummaries(...args),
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
