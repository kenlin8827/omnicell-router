import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionMessageTree, SessionTreeNode, SessionTreeCommit } from './api';
import type { WireAnswer, WireUsage } from './playground-protocols';
import { runSessionReplay, userPromptsFromTree, type SessionReplayHooks } from './session-replay';

const node = (id: string, kind: SessionTreeNode['kind'], seq: number, item: Record<string, unknown>): SessionTreeNode => ({
  id,
  parentId: null,
  kind,
  item,
  commitId: 'c1',
  ts: 1,
  seq,
});

const commit = (inputNodes: string[]): SessionTreeCommit => ({
  id: 'c1',
  turnIndex: 1,
  ts: 1,
  outcome: 'completed',
  inputCount: inputNodes.length,
  inputNodes,
  outputNodes: [],
  extendsPrevious: true,
  reverted: false,
  branchDepth: 0,
});

const tree = (nodes: SessionTreeNode[], commits: SessionTreeCommit[]): SessionMessageTree => ({
  object: 'session_message_tree',
  sessionId: 's1',
  incomplete: null,
  branched: false,
  roots: nodes.length ? [nodes[0]!.id] : [],
  commits,
  nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
  media: {},
});

describe('userPromptsFromTree', () => {
  it('keeps the sent order and a repeated prompt (ids are content hashes)', () => {
    const u = node('u', 'user', 0, { role: 'user', content: 'same question' });
    const a = node('a', 'assistant', 1, { role: 'assistant', content: 'answer' });
    // The same id twice: two identical prompts that the archive stored as one node.
    const tree_ = tree([u, a], [commit(['u', 'a', 'u'])]);
    expect(userPromptsFromTree(tree_)).toEqual(['same question', 'same question']);
  });

  it('skips harness injections, non-user kinds and empty text', () => {
    const tree_ = tree(
      [
        node('reminder', 'user', 0, { role: 'user', content: '<system-reminder>rules</system-reminder>' }),
        node('ask', 'user', 1, { role: 'user', content: 'the real prompt' }),
        node('call', 'tool_call', 2, { name: 'read' }),
        node('result', 'tool_result', 3, { content: 'file body' }),
        node('image', 'user', 4, { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:...' } }] }),
        node('reply', 'assistant', 5, { role: 'assistant', content: 'answer' }),
      ],
      [commit(['reminder', 'ask', 'call', 'result', 'image', 'reply'])],
    );
    expect(userPromptsFromTree(tree_)).toEqual(['the real prompt']);
  });

  it('unwraps a harness JSON envelope and keeps the human tail', () => {
    const tree_ = tree(
      [
        node('meta', 'user', 0, { role: 'user', content: '{"message_id":7,"agent":"coder"}\nProcessing continues...' }),
        node('pure', 'user', 1, { role: 'user', content: '{"content":"enveloped prompt"}' }),
      ],
      [commit(['meta', 'pure'])],
    );
    expect(userPromptsFromTree(tree_)).toEqual(['Processing continues...', 'enveloped prompt']);
  });

  it('does not replay earlier prompts after a reset whose input is empty', () => {
    const first = node('a', 'user', 1, { role: 'user', content: 'A' });
    const second = node('b', 'user', 2, { role: 'user', content: 'B' });
    const reset = { ...commit([]), id: 'c2', turnIndex: 2 };
    expect(userPromptsFromTree(tree([first, second], [commit(['a']), reset]))).toEqual([]);
  });

  it('falls back to seq order when no commit recorded its input', () => {
    const tree_ = tree(
      [
        node('b', 'user', 2, { role: 'user', content: 'second' }),
        node('a', 'user', 1, { role: 'user', content: 'first' }),
      ],
      [],
    );
    expect(userPromptsFromTree(tree_)).toEqual(['first', 'second']);
  });

  it('flattens content-part arrays into their text', () => {
    const tree_ = tree(
      [node('parts', 'user', 0, { role: 'user', content: [{ type: 'text', text: 'part A' }, { type: 'text', text: 'part B' }] })],
      [commit(['parts'])],
    );
    expect(userPromptsFromTree(tree_)).toEqual(['part A\npart B']);
  });
});

type FetchInit = { headers: Record<string, string>; body: string };

/** One chat-wire SSE body: the text frame, an optional trailing usage frame
 *  (what `stream_options.include_usage` produces) and the terminator. */
const streamAnswer = (text: string, usage?: Record<string, unknown>) => {
  const frames: unknown[] = [{ choices: [{ delta: { content: text } }] }];
  if (usage) frames.push({ choices: [{ delta: {}, finish_reason: 'stop' }], usage });
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

const plan = (prompts: string[]) => ({
  prompts,
  key: 'sk-test',
  model: 'auto',
  protocol: 'openai-chat' as const,
  sessionId: 'pg_replay_1',
});

/** Records every hook call; deltas/dones keep their structured payloads. */
function recorder() {
  const events: string[] = [];
  const deltas: { rowId: number; content: string; usage?: WireUsage }[] = [];
  const dones: { rowId: number; answer: WireAnswer }[] = [];
  let nextTurn = 100;
  const hooks: SessionReplayHooks = {
    onUser: (prompt) => events.push(`user:${prompt}`),
    onAssistantStart: () => {
      const id = nextTurn++;
      events.push(`start:${id}`);
      return id;
    },
    onAssistantDelta: (rowId, answer) => {
      deltas.push({ rowId, content: answer.content, usage: answer.usage });
    },
    onAssistantDone: (rowId, answer) => {
      dones.push({ rowId, answer });
      events.push(`done:${rowId}:${answer.content}`);
    },
    onAssistantError: (rowId, error) => events.push(`error:${rowId}:${error}`),
    onAssistantCancel: (rowId) => events.push(`cancel:${rowId}`),
    onProgress: (done, total) => events.push(`progress:${done}/${total}`),
  };
  return { events, deltas, dones, hooks };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runSessionReplay', () => {
  it('streams each answer, then sends the next prompt off the closed stream', async () => {
    const calls: FetchInit[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: FetchInit) => {
        calls.push(init);
        return calls.length === 1
          ? streamAnswer('fresh answer 1', {
              prompt_tokens: 10,
              completion_tokens: 5,
              total_tokens: 15,
              prompt_tokens_details: { cached_tokens: 4 },
            })
          : streamAnswer('fresh answer 2');
      }),
    );
    const { events, deltas, dones, hooks } = recorder();

    const result = await runSessionReplay(plan(['prompt one', 'prompt two']), hooks, new AbortController().signal);

    expect(result).toEqual({ outcome: 'completed', done: 2, total: 2 });
    expect(events).toEqual([
      'user:prompt one',
      'start:100',
      'done:100:fresh answer 1',
      'progress:1/2',
      'user:prompt two',
      'start:101',
      'done:101:fresh answer 2',
      'progress:2/2',
    ]);

    // The text frame AND the trailing usage frame each update the live turn;
    // the done hook carries the fully folded answer (usage included).
    expect(deltas[0]).toEqual({ rowId: 100, content: 'fresh answer 1', usage: undefined });
    expect(deltas[1]!.usage).toMatchObject({ prompt_tokens: 10, cached_tokens: 4 });
    expect(dones[0]!.answer).toEqual({
      content: 'fresh answer 1',
      reasoning: undefined,
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cached_tokens: 4 },
    });
    expect(dones[1]!.answer.content).toBe('fresh answer 2');

    expect(calls).toHaveLength(2);
    const first = JSON.parse(calls[0]!.body) as { model: string; stream?: boolean; messages: unknown[] };
    expect(first.model).toBe('auto');
    expect(first.stream).toBe(true);
    expect(first.messages).toEqual([{ role: 'user', content: 'prompt one' }]);
    const second = JSON.parse(calls[1]!.body) as { messages: unknown[] };
    expect(second.messages).toEqual([
      { role: 'user', content: 'prompt one' },
      { role: 'assistant', content: 'fresh answer 1' },
      { role: 'user', content: 'prompt two' },
    ]);

    expect(calls[0]!.headers.Authorization).toBe('Bearer sk-test');
    expect(calls[0]!.headers['x-session-id']).toBe('pg_replay_1');
  });

  it('replays on the Gemini path-addressed endpoint and folds its SSE frames', async () => {
    const calls: { url: string; init: FetchInit }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: FetchInit) => {
        calls.push({ url, init });
        const frames = [
          { candidates: [{ content: { role: 'model', parts: [{ text: 'hel' }] } }] },
          {
            candidates: [{ content: { role: 'model', parts: [{ text: 'lo' }, { thought: true, text: 'why' }] } }],
            usageMetadata: {
              promptTokenCount: 3,
              candidatesTokenCount: 1,
              totalTokenCount: 4,
              cachedContentTokenCount: 2,
            },
          },
        ];
        const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('');
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }),
    );
    const { dones, hooks } = recorder();

    const result = await runSessionReplay(
      { ...plan(['hi']), protocol: 'google-gemini', model: 'gemini-2.5-pro', sessionId: 'pg_replay_gemini' },
      hooks,
      new AbortController().signal,
    );

    expect(result).toEqual({ outcome: 'completed', done: 1, total: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
    expect(calls[0]!.init.headers['x-session-id']).toBe('pg_replay_gemini');
    const body = JSON.parse(calls[0]!.init.body) as { contents: unknown[]; systemInstruction?: unknown };
    expect(body.systemInstruction).toBeUndefined();
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'hi' }] }]);
    expect(dones[0]!.answer).toEqual({
      content: 'hello',
      reasoning: 'why',
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, cached_tokens: 2 },
    });
  });

  it('stops on the first failed turn and keeps the later prompts unsent', async () => {
    const fetchMock = vi.fn(async () => new Response('upstream exploded', { status: 502 }));
    vi.stubGlobal('fetch', fetchMock);
    const { events, hooks } = recorder();

    const result = await runSessionReplay(plan(['a', 'b']), hooks, new AbortController().signal);

    expect(result.outcome).toBe('failed');
    expect(result.done).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['user:a', 'start:100', 'error:100:HTTP 502\nupstream exploded']);
  });

  it('drops the pending assistant turn when aborted while waiting', async () => {
    const controller = new AbortController();
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1;
        if (calls === 1) return streamAnswer('first answer');
        controller.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      }),
    );
    const { events, hooks } = recorder();

    const result = await runSessionReplay(plan(['a', 'b']), hooks, controller.signal);

    expect(result).toEqual({ outcome: 'stopped', done: 1, total: 2 });
    expect(events).toEqual([
      'user:a',
      'start:100',
      'done:100:first answer',
      'progress:1/2',
      'user:b',
      'start:101',
      'cancel:101',
    ]);
  });
});
