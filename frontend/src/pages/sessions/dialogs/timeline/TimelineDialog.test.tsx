import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRecord, TraceRecord } from '../../../../lib/api';

/**
 * Regression pin for the dialog's three fold sections. The original
 * extraction accidentally wrote `onClick={() => onToggle}` (returns the
 * callback instead of calling it) and a bare `onToggle;` in the key handler,
 * which silently froze every fold header in the request-detail dialog.
 */

const getSessionTraces = vi.fn();

vi.mock('../../../../lib/api', () => ({
  api: {
    getSessionTraces: (...args: unknown[]) => getSessionTraces(...args),
  },
}));

import { I18nProvider } from '../../../../i18n/I18nContext';
import { ToastProvider } from '../../../../components/ToastProvider';
import { TimelineDialog } from './TimelineDialog';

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

const session = (over: Partial<SessionRecord> = {}): SessionRecord =>
  ({
    id: 'sess_demo',
    parentSessionId: null,
    clientRefs: [],
    apiKeys: [],
    clientFamilies: [],
    currentModel: null,
    currentProvider: null,
    maxTier: 'lite',
    entryMode: 'auto',
    firstUserMessage: null,
    traceCount: 0,
    turnCount: 0,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    genOutputTokens: 0,
    genMsSum: 0,
    unpricedTurns: 0,
    costUsd: 0,
    switchCount: 0,
    lastActiveAt: 0,
    ...over,
  }) as unknown as SessionRecord;

const trace = (): TraceRecord =>
  ({
    requestId: 'req_1',
    requestNumber: 1,
    timestamp: 1_700_000_000_000,
    turnIndex: 0,
    request: undefined,
    execution: {
      modelUsed: 'p/m',
      latencyMs: 120,
      ttftMs: undefined,
      genMs: undefined,
      stalledMs: null,
      fallbackOccurred: false,
      failoverOccurred: false,
    },
    routing: undefined,
    finops: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0 },
  }) as unknown as TraceRecord;

const renderDialog = (initialDetailOpen: boolean) =>
  render(
    <I18nProvider>
      <ToastProvider>
        <TimelineDialog
          session={session()}
          initialDetailOpen={initialDetailOpen}
          onClose={() => {}}
        />
      </ToastProvider>
    </I18nProvider>,
  );

const foldButtons = (): HTMLButtonElement[] =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'));

const detailFold = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('div[role="button"][aria-expanded]');

describe('TimelineDialog fold sections', () => {
  beforeEach(() => {
    getSessionTraces.mockReset();
    getSessionTraces.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });

  it('toggles the summary and switch-trail sections on click', async () => {
    renderDialog(false);
    await waitFor(() => expect(getSessionTraces).toHaveBeenCalledWith('sess_demo'));

    const [summary, trail] = foldButtons();
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    expect(trail.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(summary);
    expect(summary.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(summary);
    expect(summary.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(trail);
    expect(trail.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trail);
    expect(trail.getAttribute('aria-expanded')).toBe('true');
  });

  it('toggles the request-detail section by click, Enter and Space', async () => {
    getSessionTraces.mockResolvedValue([trace()]);
    renderDialog(true);
    await waitFor(() => expect(detailFold()).not.toBeNull());

    const detail = detailFold()!;
    expect(detail.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(detail);
    expect(detail.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(detail);
    expect(detail.getAttribute('aria-expanded')).toBe('true');

    fireEvent.keyDown(detail, { key: 'Enter' });
    expect(detail.getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(detail, { key: ' ' });
    expect(detail.getAttribute('aria-expanded')).toBe('true');
  });

  it('does not fold the detail section when a nested header button is activated', async () => {
    getSessionTraces.mockResolvedValue([trace()]);
    renderDialog(true);
    await waitFor(() => expect(detailFold()).not.toBeNull());

    const detail = detailFold()!;
    const nested = detail.querySelector('button')!;
    expect(nested).not.toBeNull();

    fireEvent.keyDown(nested, { key: 'Enter' });
    expect(detail.getAttribute('aria-expanded')).toBe('true');

    await act(async () => {
      fireEvent.click(nested);
    });
    expect(detail.getAttribute('aria-expanded')).toBe('true');
  });

  it('surfaces dropped tool definitions in the session summary and request row', async () => {
    const droppedSession = session({
      droppedToolTurns: 1,
      droppedToolDefs: 2,
      droppedTools: [
        { type: 'custom', name: 'apply_patch', count: 1 },
        { type: 'builtin', name: 'web_search', count: 1 },
      ],
    });
    const droppedTrace = {
      ...trace(),
      request: {
        droppedToolDefs: 2,
        droppedTools: [
          { type: 'custom', name: 'apply_patch' },
          { type: 'builtin', name: 'web_search' },
        ],
      },
    } as TraceRecord;
    getSessionTraces.mockResolvedValue([droppedTrace]);
    render(
      <I18nProvider>
        <ToastProvider>
          <TimelineDialog session={droppedSession} initialDetailOpen onClose={() => {}} />
        </ToastProvider>
      </I18nProvider>,
    );
    await waitFor(() => expect(detailFold()).not.toBeNull());

    expect(document.body.textContent).toContain('Dropped tools');
    expect(document.body.textContent).toContain('apply_patch (custom) · web_search (builtin)');

    fireEvent.click(document.querySelector('button[aria-label="Expand all turns"]')!);
    const marker = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[aria-label="Dropped tools"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(marker.title).toContain('apply_patch (custom) · web_search (builtin)');
    expect(marker.textContent).toContain('2');
  });
});
