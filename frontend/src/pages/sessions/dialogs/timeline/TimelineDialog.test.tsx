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
    decisionMode: null,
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

  it('surfaces native-chain aggregates in the session summary and request row', async () => {
    const nativeSession = session({
      nativeChain: {
        requests: 2,
        initialized: 0,
        attached: 1,
        rebased: 1,
        failed: 0,
        disabled: 0,
        restoredItems: 3,
        droppedNativeItems: 1,
        committed: 1,
        cleanupScopes: 1,
        reasons: [
          { reason: 'prefix_mismatch', count: 2 },
          { reason: 'trimmed', count: 1 },
        ],
      },
    });
    const nativeTrace = {
      ...trace(),
      execution: {
        ...trace().execution,
        nativeChain: {
          outcome: 'attached',
          protocol: 'anthropic-messages',
          reason: 'prefix_mismatch',
          restoredItems: 3,
          droppedNativeItems: 1,
          committed: true,
          cleanupScopes: 1,
        },
      },
    } as TraceRecord;
    getSessionTraces.mockResolvedValue([nativeTrace]);
    render(
      <I18nProvider>
        <ToastProvider>
          <TimelineDialog session={nativeSession} initialDetailOpen onClose={() => {}} />
        </ToastProvider>
      </I18nProvider>,
    );
    await waitFor(() => expect(detailFold()).not.toBeNull());

    expect(document.body.textContent).toContain('Native chain');
    expect(document.body.textContent).toContain('prefix_mismatch ×2 · trimmed');

    fireEvent.click(document.querySelector('button[aria-label="Expand all turns"]')!);
    const marker = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[aria-label="Native chain"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(marker.title).toContain('Native chain: attached (prefix_mismatch) · restored 3 · dropped 1');
    expect(marker.title).toContain('Snapshot committed for this response.');
    expect(marker.title).toContain('Old protocol scopes cleaned: 1');
    expect(marker.textContent).toContain('3');
  });

  it('surfaces compression outcomes in the session summary and request row', async () => {
    const compressionSession = session({
      compression: {
        turns: 2,
        rtkTurns: 1,
        rtkSavedBytes: 60,
        headroomTurns: 1,
        headroomSavedTokens: 8,
        headroomReplayedTurns: 1,
        skippedTurns: 1,
        skippedReasons: [{ reason: 'sidecar unavailable', count: 1 }],
        cavemanTurns: 1,
      },
    });
    const compressionTrace = {
      ...trace(),
      request: {
        compression: {
          rtk: { bytesBefore: 100, bytesAfter: 40, hits: 1, kinds: ['git-status'] },
          headroomSkippedReason: 'sidecar unavailable',
        },
      },
    } as TraceRecord;
    getSessionTraces.mockResolvedValue([compressionTrace]);
    render(
      <I18nProvider>
        <ToastProvider>
          <TimelineDialog session={compressionSession} initialDetailOpen onClose={() => {}} />
        </ToastProvider>
      </I18nProvider>,
    );
    await waitFor(() => expect(detailFold()).not.toBeNull());

    expect(document.body.textContent).toContain('Compression');
    expect(document.body.textContent).toContain('sidecar unavailable');

    fireEvent.click(document.querySelector('button[aria-label="Expand all turns"]')!);
    const marker = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[aria-label="Compression"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(marker.title).toContain('RTK saved 60 B (git-status)');
    expect(marker.title).toContain('Headroom skipped: sidecar unavailable');
    expect(marker.textContent).toContain('2');
  });
});
