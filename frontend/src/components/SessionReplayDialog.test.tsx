import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ApiKeyItem, SessionMessageTree, SessionRecord } from '../lib/api';
import { I18nProvider } from '../i18n/I18nContext';

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    getSessions: vi.fn(),
    getApiKeys: vi.fn(),
    listGatewayModels: vi.fn(),
    getSessionMessageTree: vi.fn(),
    revealApiKey: vi.fn(),
  },
}));

vi.mock('../lib/api', () => ({ api: apiMock }));

import { SessionReplayDialog, type SessionReplayStart } from './SessionReplayDialog';

// jsdom has no layout: the Combobox panel's active-row scroll is a no-op.
Element.prototype.scrollIntoView = vi.fn();

const SESSION = {
  id: 'sess-1',
  internal: false,
  firstUserMessage: 'hello there',
  turnCount: 2,
  currentModel: 'auto',
} as unknown as SessionRecord;

const KEY = { id: 'k1', name: 'Console key', key: 'ocr_***', enabled: true, createdAt: '' } as unknown as ApiKeyItem;

const node = (id: string, kind: 'user' | 'assistant', seq: number, content: string) => ({
  id,
  parentId: null,
  kind,
  item: { role: kind, content },
  commitId: 'c1',
  ts: 1,
  seq,
});

const TREE = {
  object: 'session_message_tree',
  sessionId: 'sess-1',
  incomplete: null,
  branched: false,
  roots: ['u1'],
  commits: [
    {
      id: 'c1',
      turnIndex: 2,
      ts: 1,
      outcome: 'completed',
      inputCount: 4,
      inputNodes: ['u1', 'a1', 'u2', 'a2'],
      outputNodes: [],
      extendsPrevious: true,
      reverted: false,
      branchDepth: 0,
    },
  ],
  nodes: {
    u1: node('u1', 'user', 0, 'prompt one'),
    a1: node('a1', 'assistant', 1, 'old answer one'),
    u2: node('u2', 'user', 2, 'prompt two'),
    a2: node('a2', 'assistant', 3, 'old answer two'),
  },
  media: {},
} as unknown as SessionMessageTree;

/** Open the session picker and choose the fixture session through the
 *  Combobox's real interaction path (trigger → option row). */
async function pickSession() {
  const placeholder = await screen.findAllByText('Pick a session to replay its user prompts.');
  const trigger = placeholder.find((el) => el.closest('button'))!.closest('button')!;
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByText('hello there'));
}

function renderDialog(onStart: (start: SessionReplayStart) => void, runActive = false) {
  return render(
    <I18nProvider>
      <SessionReplayDialog onClose={() => {}} runActive={runActive} onStart={onStart} />
    </I18nProvider>,
  );
}

beforeEach(() => {
  localStorage.setItem('ocr_lang', 'en');
  apiMock.getSessions.mockResolvedValue({ sessions: [SESSION], total: 1 });
  apiMock.getApiKeys.mockResolvedValue({ status: 'ok', keys: [KEY] });
  apiMock.listGatewayModels.mockResolvedValue([{ id: 'auto', owned_by: 'ocr', wire: 'openai-chat' }]);
  apiMock.getSessionMessageTree.mockResolvedValue(TREE);
  apiMock.revealApiKey.mockResolvedValue({ status: 'ok', id: 'k1', key: 'sk-test' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('SessionReplayDialog', () => {
  it('previews the extracted prompts and emits the run plan instead of sending anything', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const onStart = vi.fn();

    renderDialog(onStart);
    await pickSession();

    // The preview is the actual extracted prompts (old answers skipped).
    expect(await screen.findByText('prompt one')).toBeTruthy();
    expect(screen.getByText('prompt two')).toBeTruthy();
    expect(screen.getByText('2 user prompts')).toBeTruthy();
    expect(screen.queryByText('old answer one')).toBeNull();

    const start = screen.getByRole('button', { name: 'Start replay' }) as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);

    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0]![0]).toEqual({
      prompts: ['prompt one', 'prompt two'],
      key: 'sk-test',
      keyId: 'k1',
      model: 'auto',
      protocol: 'openai-chat',
      title: 'Replay · sess-1',
    });
    // The dialog itself never talks to the inference wires.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps Start disabled while another replay run is active', async () => {
    const onStart = vi.fn();
    renderDialog(onStart, true);
    await pickSession();

    const start = screen.getByRole('button', { name: 'Start replay' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.click(start);
    expect(onStart).not.toHaveBeenCalled();
  });
});