import '../helpers/sandbox-home.js';
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CanonicalResponse, InputItem, OutputItem } from '../../src/ir/types.js';
import { SessionSnapshotStore } from '../../src/snapshot/store.js';
import { snapshotRequestViewOf } from '../../src/snapshot/view.js';
import { buildMessageTree, type TreeNode } from '../../src/snapshot/tree.js';
import { buildHandoffTranscript } from '../../src/snapshot/handoff/transcript.js';

/**
 * Interrupted / reverted turns (ADR-0040).
 *
 * The behaviours pinned here are the ones that are SILENT when wrong:
 *  - an aborted turn is RECORDED (not dropped) with its outcome and reason;
 *  - an aborted turn's fragment is never the resume anchor nor a migration
 *    anchor — a half-answer must not become another client's "history";
 *  - the tree does NOT report every post-abort turn as a branch: the comparison
 *    base is the last COMPLETED turn, so a discarded fragment is not a fork;
 *  - a RETREAT (input is a shorter prefix of the previous history) is flagged
 *    `reverted`, distinct from a fork.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-abort-test-'));
afterAll(() => {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(sandbox, { recursive: true, force: true });
      return;
    } catch {
      /* Windows may hold handles */
    }
  }
});

let n = 0;
const newStore = (): SessionSnapshotStore =>
  new SessionSnapshotStore({ enabled: true, dir: path.join(sandbox, `s${n++}`) });

const resp = (text: string): CanonicalResponse => ({
  status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text }] }],
  usage: { inputTokens: 1, outputTokens: 1 },
});

const tm = (text: string) => ({ type: 'message' as const, role: 'user' as const, content: [{ type: 'text' as const, text }] });
const am = (text: string) => ({ type: 'message' as const, role: 'assistant' as const, content: [{ type: 'text' as const, text }] });

describe('aborted turns are recorded, never dropped', () => {
  it('keeps an aborted turn with its outcome and reason', async () => {
    const store = newStore();
    store.recordTurn({
      sessionId: 's1',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('q')] }),
      response: resp('ok'),
    });
    store.recordTurn({
      sessionId: 's1',
      turnIndex: 2,
      requestId: 'r2',
      ts: 2000,
      servedModel: '',
      outcome: 'aborted',
      abortReason: 'client-abort',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('q'), am('partial')] }),
      response: { status: 'incomplete', reason: 'client-abort', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
    });
    await store.flush();

    const snap = store.read('s1')!;
    expect(snap.turns.length).toBe(2);
    expect(snap.turns[0]!.outcome).toBe('completed');
    expect(snap.turns[1]!.outcome).toBe('aborted');
    expect(snap.turns[1]!.abortReason).toBe('client-abort');
  });

  it('resume anchors on the last COMPLETED turn, never an aborted fragment', async () => {
    const store = newStore();
    store.recordTurn({
      sessionId: 's2',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('q1')] }),
      response: resp('answer1'),
    });
    // A later ABORTED turn must not become the resume base.
    store.recordTurn({
      sessionId: 's2',
      turnIndex: 2,
      requestId: 'r2',
      ts: 2000,
      servedModel: '',
      outcome: 'aborted',
      abortReason: 'client-abort',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('q1'), am('answer1'), tm('q2')] }),
      response: { status: 'incomplete', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
    });
    await store.flush();

    const resume = store.resumeView('s2')!;
    expect(resume).not.toBeNull();
    // The resume ends at the COMPLETED answer, not at the half-streamed q2.
    const last = resume.input[resume.input.length - 1] as { content: Array<{ text?: string }> };
    expect(last.content[0]!.text).toBe('answer1');
    expect(resume.turns).toBe(1);
  });

  it('a session with ONLY aborted turns has nothing to resume', async () => {
    const store = newStore();
    store.recordTurn({
      sessionId: 's3',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1,
      servedModel: '',
      outcome: 'aborted',
      abortReason: 'client-abort',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('q')] }),
      response: { status: 'incomplete', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
    });
    await store.flush();
    expect(store.resumeView('s3')).toBeNull();
  });
});

describe('migration excludes interrupted fragments', () => {
  it('anchors the handoff transcript on the last completed turn', async () => {
    const store = newStore();
    store.recordTurn({
      sessionId: 's4',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('hello')] }),
      response: resp('world'),
    });
    store.recordTurn({
      sessionId: 's4',
      turnIndex: 2,
      requestId: 'r2',
      ts: 2000,
      servedModel: '',
      outcome: 'aborted',
      abortReason: 'client-abort',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('hello'), am('world'), tm('unfinished')] }),
      response: { status: 'incomplete', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
    });
    await store.flush();

    const t = buildHandoffTranscript(store.read('s4')!.turns, () => null);
    const texts = t.messages.flatMap((m) => m.content.filter((p) => p.type === 'text').map((p) => p.text));
    expect(texts).toContain('world');
    // The half-finished prompt never leaves the gateway.
    expect(texts).not.toContain('unfinished');
  });

  it('returns an empty transcript when every turn is interrupted', async () => {
    const store = newStore();
    store.recordTurn({
      sessionId: 's5',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1,
      servedModel: '',
      outcome: 'aborted',
      abortReason: 'client-abort',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('q')] }),
      response: { status: 'incomplete', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
    });
    await store.flush();
    const t = buildHandoffTranscript(store.read('s5')!.turns, () => null);
    expect(t.messages.length).toBe(0);
  });
});

describe('tree: message order is real write order, not a hash tie-break', () => {
  it('assigns monotonic seq across a multi-item turn and its output', async () => {
    const store = newStore();
    // ONE turn carrying four input items (system, user, tool_call, tool_result)
    // plus two output items. Every item shares the turn's single `ts`, so a
    // `ts` sort cannot order them — `seq` must.
    store.recordTurn({
      sessionId: 'seq1',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({
        model: 'auto',
        stream: false,
        input: [
          tm('system-ish user 1'),
          tm('user 2'),
          { type: 'tool_call', id: 'c1', callId: 'c1', name: 'read', arguments: '{}' },
          { type: 'tool_result', callId: 'c1', content: [{ type: 'text', text: 'ok' }] },
        ],
      }),
      response: {
        status: 'completed',
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
          { type: 'tool_call', id: 'c2', callId: 'c2', name: 'write', arguments: '{}' },
        ],
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    });
    await store.flush();

    const tree = buildMessageTree('seq1', store.read('seq1')!.turns);
    const ordered = Object.values(tree.nodes).sort((a, b) => a.seq - b.seq);
    expect(ordered.length).toBe(6);
    // Every node's seq is unique and contiguous from 0.
    expect(ordered.map((n) => n.seq)).toEqual([0, 1, 2, 3, 4, 5]);

    // The list reading must reproduce the ITEM ORDER the turn carried: the two
    // user messages, then the tool call, then its result, then the output.
    const bodies = ordered.map((n) => {
      const it = n.item as { type: string; role?: string; content?: Array<{ text?: string }> };
      return it.type === 'message' ? `${it.role}:${it.content?.[0]?.text ?? ''}` : `${it.type}`;
    });
    expect(bodies).toEqual([
      'user:system-ish user 1',
      'user:user 2',
      'tool_call',
      'tool_result',
      'assistant:answer',
      'tool_call',
    ]);

    // And `ts` is useless here — all six share it, which is exactly the bug.
    expect(new Set(ordered.map((n) => n.ts)).size).toBe(1);
  });

  it('keeps seq monotonic across turns, so the list is chronological', async () => {
    const store = newStore();
    store.recordTurn({
      sessionId: 'seq2',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('q1')] }),
      response: resp('a1'),
    });
    store.recordTurn({
      sessionId: 'seq2',
      turnIndex: 2,
      requestId: 'r2',
      ts: 2000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('q1'), am('a1'), tm('q2')] }),
      response: resp('a2'),
    });
    await store.flush();

    const tree = buildMessageTree('seq2', store.read('seq2')!.turns);
    const ordered = Object.values(tree.nodes).sort((a, b) => a.seq - b.seq);
    const texts = ordered.map((n) => {
      const it = n.item as { content?: Array<{ text?: string }> };
      return it.content?.[0]?.text ?? '';
    });
    expect(texts).toEqual(['q1', 'a1', 'q2', 'a2']);
  });
});

describe('tree: aborted prefix is not a branch, retreat is a revert', () => {
  it('a post-abort turn is NOT reported as a branch', async () => {
    const store = newStore();
    // completed: [q1] -> a1
    store.recordTurn({
      sessionId: 's6',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('q1')] }),
      response: resp('a1'),
    });
    // aborted: history [q1, a1, q2], no output
    store.recordTurn({
      sessionId: 's6',
      turnIndex: 2,
      requestId: 'r2',
      ts: 2000,
      servedModel: '',
      outcome: 'aborted',
      abortReason: 'client-abort',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('q1'), am('a1'), tm('q2')] }),
      response: { status: 'incomplete', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
    });
    // retry of q2 WITHOUT the fragment: [q1, a1, q2] again — extends the last
    // COMPLETED history ([q1, a1])? No: it ADDS q2, so it extends. Not a branch.
    store.recordTurn({
      sessionId: 's6',
      turnIndex: 3,
      requestId: 'r3',
      ts: 3000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('q1'), am('a1'), tm('q2')] }),
      response: resp('a2'),
    });
    await store.flush();

    const tree = buildMessageTree('s6', store.read('s6')!.turns);
    expect(tree.commits[1]!.outcome).toBe('aborted');
    // The retry extends the last completed base — it must NOT read as a fork.
    expect(tree.commits[2]!.extendsPrevious).toBe(true);
    expect(tree.branched).toBe(false);
  });

  it('a shorter prefix of the previous history is flagged reverted, not branched', async () => {
    const store = newStore();
    store.recordTurn({
      sessionId: 's7',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('q1'), am('a1'), tm('q2')] }),
      response: resp('a2'),
    });
    // REVERT: the client went back to the first exchange (a strict prefix).
    store.recordTurn({
      sessionId: 's7',
      turnIndex: 2,
      requestId: 'r2',
      ts: 2000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('q1')] }),
      response: resp('a1b'),
    });
    await store.flush();

    const tree = buildMessageTree('s7', store.read('s7')!.turns);
    expect(tree.commits[1]!.reverted).toBe(true);
    expect(tree.commits[1]!.extendsPrevious).toBe(false);
    expect(tree.branched).toBe(false); // a revert is not a fork
  });

  it('a genuine divergence at a NEW item is a branch', async () => {
    const store = newStore();
    store.recordTurn({
      sessionId: 's8',
      turnIndex: 1,
      requestId: 'r1',
      ts: 1000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('q1'), am('a1')] }),
      response: resp('a2'),
    });
    store.recordTurn({
      sessionId: 's8',
      turnIndex: 2,
      requestId: 'r2',
      ts: 2000,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('other')] }),
      response: resp('x'),
    });
    await store.flush();

    const tree = buildMessageTree('s8', store.read('s8')!.turns);
    expect(tree.commits[1]!.reverted).toBe(false);
    expect(tree.commits[1]!.extendsPrevious).toBe(false);
    expect(tree.branched).toBe(true);
  });
});

describe('tree: a client that drops or reorders items is not a branch', () => {
  // Narrow literal types (no `InputItem` / `OutputItem` annotation): the items
  // are used on both sides, and the wide unions are not assignable to each other.
  const rs = (text: string) => ({ type: 'reasoning' as const, text });
  const tc = (id: string) => ({ type: 'tool_call' as const, id, callId: id, name: 'ls', arguments: '{}' });
  const tr = (id: string) => ({ type: 'tool_result' as const, callId: id, content: [{ type: 'text' as const, text: 'ok' }] });
  const empty = () => ({ type: 'message' as const, role: 'assistant' as const, content: [] });

  let ordinal = 0;
  const record = (store: SessionSnapshotStore, input: InputItem[], output: OutputItem[]): void => {
    ordinal++;
    store.recordTurn({
      sessionId: 'tree',
      turnIndex: ordinal,
      requestId: `r${ordinal}`,
      ts: 1000 + ordinal,
      servedModel: 'p/m',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input }),
      response: { status: 'completed', output, usage: { inputTokens: 1, outputTokens: 1 } },
    });
  };
  const textOf = (node: TreeNode): string => {
    const it = node.item as { type: string; role?: string; content?: Array<{ text?: string }> };
    return it.content?.[0]?.text ?? '';
  };
  const listReading = (tree: ReturnType<typeof buildMessageTree>): string[] =>
    Object.values(tree.nodes)
      .sort((a, b) => a.seq - b.seq)
      .map(textOf);
  /** Number of nodes with more than one child. */
  const forks = (tree: ReturnType<typeof buildMessageTree>): number => {
    const children = new Map<string, number>();
    for (const node of Object.values(tree.nodes)) {
      const key = node.parentId ?? '';
      children.set(key, (children.get(key) ?? 0) + 1);
    }
    return [...children.values()].filter((count) => count > 1).length;
  };

  it('keeps one node per position when the same text repeats', async () => {
    const store = newStore();
    record(store, [tm('hi')], [am('hello')]);
    record(store, [tm('hi'), am('hello'), tm('ok')], [am('sure')]);
    record(store, [tm('hi'), am('hello'), tm('ok'), am('sure'), tm('ok')], [am('done')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    // A content-only node id collapsed the two "ok" into one node: five rows
    // and a fork where the conversation was linear.
    expect(listReading(tree)).toEqual(['hi', 'hello', 'ok', 'sure', 'ok', 'done']);
    expect(forks(tree)).toBe(0);
    expect(tree.branched).toBe(false);
  });

  it('a tool loop that drops reasoning and empty assistant messages stays linear', async () => {
    const store = newStore();
    record(store, [tm('list files')], [am('sure'), rs('think'), tc('c1')]);
    record(store, [tm('list files'), am('sure'), tc('c1'), tr('c1')], [empty(), rs('think'), tc('c2')]);
    record(store, [tm('list files'), am('sure'), tc('c1'), tr('c1'), tc('c2'), tr('c2')], [empty(), rs('think'), tc('c3')]);
    record(store, [tm('list files'), am('sure'), tc('c1'), tr('c1'), tc('c2'), tr('c2'), tc('c3'), tr('c3')], [am('done')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    // Every resend legitimately drops the previous turn's reasoning and empty
    // assistant message; a strict prefix test read each drop as a fork.
    expect(tree.commits.every((c) => c.extendsPrevious)).toBe(true);
    expect(forks(tree)).toBe(0);
    expect(tree.branched).toBe(false);
    expect(Object.keys(tree.nodes).length).toBe(14);
  });

  it('an identical answer to a resent history is a second node', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1')]);
    record(store, [tm('u1'), am('a1')], [am('a1')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(Object.keys(tree.nodes).length).toBe(3);
    expect(tree.commits[1]!.extendsPrevious).toBe(true);
    expect(tree.commits[1]!.reverted).toBe(false);
  });

  it('reasoning resent before the answer is not a fork', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1'), rs('t1')]);
    record(store, [tm('u1'), rs('t1'), am('a1'), tm('u2')], [am('a2'), rs('t2')]);
    record(store, [tm('u1'), rs('t1'), am('a1'), tm('u2'), am('a2'), rs('t2'), tm('u3')], [am('a3')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    // Some upstreams record [message, reasoning] while the client resends
    // [reasoning, message]: the same items in the client's own order.
    expect(forks(tree)).toBe(0);
    expect(tree.branched).toBe(false);
    expect(Object.keys(tree.nodes).length).toBe(8);
  });

  it('checking out an abandoned branch reuses its nodes', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1')]);
    record(store, [tm('u1'), am('a1'), tm('u2')], [am('a2')]);
    record(store, [tm('u1'), am('a1'), tm('u3')], [am('a3')]);
    record(store, [tm('u1'), am('a1'), tm('u2'), am('a2'), tm('u4')], [am('a4')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(Object.keys(tree.nodes).length).toBe(8);
    expect(forks(tree)).toBe(1);
    expect(tree.branched).toBe(true);
    const u4 = Object.values(tree.nodes).find((n) => textOf(n) === 'u4')!;
    expect(textOf(tree.nodes[u4.parentId!]!)).toBe('a2');
  });

  it('checking out a branch that resends reasoning before its answer reuses that branch', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1'), rs('r1')]);
    record(store, [tm('u1'), rs('r1'), am('a1'), tm('u2')], [am('a2')]);
    record(store, [tm('u1')], [am('ax')]);
    record(store, [tm('u1'), rs('r1'), am('a1'), tm('u2'), am('a2'), tm('u3')], [am('a3')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(Object.keys(tree.nodes).length).toBe(8);
    expect(forks(tree)).toBe(1);
    const u3 = Object.values(tree.nodes).find((n) => textOf(n) === 'u3')!;
    expect(textOf(tree.nodes[u3.parentId!]!)).toBe('a2');
  });

  it('a completed answer does not hang off reasoning from an aborted turn', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1')]);
    ordinal++;
    store.recordTurn({
      sessionId: 'tree',
      turnIndex: ordinal,
      requestId: `r${ordinal}`,
      ts: 1000 + ordinal,
      servedModel: '',
      outcome: 'aborted',
      abortReason: 'client-abort',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('u2')] }),
      response: { status: 'incomplete', output: [rs('abort-r')], usage: { inputTokens: 0, outputTokens: 0 } },
    });
    record(store, [tm('u2')], [am('a2')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    const a2 = Object.values(tree.nodes).find((n) => textOf(n) === 'a2')!;
    expect(textOf(tree.nodes[a2.parentId!]!)).toBe('u2');
  });

  it('reordered reasoning does not skip an unconsumed empty assistant message', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1'), empty(), rs('r1'), am('a2')]);
    record(store, [tm('u1'), rs('r1'), am('a1'), empty(), am('a2'), tm('u2')], [am('a3')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(tree.commits[1]!.extendsPrevious).toBe(true);
    expect(tree.branched).toBe(false);
  });

  it('an aborted turn with reordered reasoning does not corrupt the base for the retry', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1'), rs('t1')]);
    ordinal++;
    store.recordTurn({
      sessionId: 'tree',
      turnIndex: ordinal,
      requestId: `r${ordinal}`,
      ts: 1000 + ordinal,
      servedModel: '',
      outcome: 'aborted',
      abortReason: 'client-abort',
      request: snapshotRequestViewOf({ model: 'auto', stream: false, input: [tm('u1'), rs('t1'), am('a1'), tm('u2')] }),
      response: { status: 'incomplete', output: [], usage: { inputTokens: 0, outputTokens: 0 } },
    });
    record(store, [tm('u1'), rs('t1'), am('a1'), tm('u2')], [am('a2')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(tree.commits[2]!.extendsPrevious).toBe(true);
    expect(forks(tree)).toBe(0);
    expect(tree.branched).toBe(false);
    expect(Object.keys(tree.nodes).length).toBe(5);
  });

  it('truncating replayable history with a new non-replayable item is a divergence, not an extension', async () => {
    const store = newStore();
    record(store, [tm('u1'), am('a1'), tm('u2')], [am('a2')]);
    record(store, [tm('u1'), rs('new-thought')], [am('a1b')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(tree.commits[1]!.extendsPrevious).toBe(false);
    expect(tree.commits[1]!.reverted).toBe(false);
    expect(tree.branched).toBe(true);
  });

  it('checking out an abandoned branch after a dropped reasoning item still reuses its nodes', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1'), rs('t1')]);
    record(store, [tm('u1'), am('a1'), tm('u2')], [am('a2')]);
    record(store, [tm('u1'), am('a1'), tm('u3')], [am('a3')]);
    record(store, [tm('u1'), am('a1'), tm('u2'), am('a2'), tm('u4')], [am('a4')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(Object.keys(tree.nodes).length).toBe(9);
    expect(Object.values(tree.nodes).filter((n) => textOf(n) === 'u2')).toHaveLength(1);
    expect(forks(tree)).toBe(1);
    expect(tree.branched).toBe(true);
    const u4 = Object.values(tree.nodes).find((n) => textOf(n) === 'u4')!;
    expect(textOf(tree.nodes[u4.parentId!]!)).toBe('a2');
  });

  it('inserting a new reasoning item mid-history diverges cleanly instead of leaving a dead-end fork', async () => {
    const store = newStore();
    record(store, [tm('u1'), am('a1'), tm('u2')], [am('a2')]);
    record(store, [tm('u1'), rs('new-t'), am('a1'), tm('u2'), am('a2'), tm('u3')], [am('a3')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(tree.commits[1]!.extendsPrevious).toBe(false);
    expect(tree.branched).toBe(true);
    expect(forks(tree)).toBe(1);
    // The new reasoning node must carry the divergent branch beneath it, not sit as an orphan leaf.
    const newT = Object.values(tree.nodes).find((n) => n.kind === 'reasoning')!;
    const childrenOfNewT = Object.values(tree.nodes).filter((n) => n.parentId === newT.id);
    expect(childrenOfNewT).toHaveLength(1);
    expect(textOf(childrenOfNewT[0]!)).toBe('a1');
  });

  it('a branch starting with a new reasoning item hangs off the last kept node, not the other branch reasoning', async () => {
    const store = newStore();
    record(store, [tm('u1')], [rs('t1'), am('a1')]);
    record(store, [tm('u1'), rs('new-t'), tm('u2')], [am('a2')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(tree.commits[1]!.extendsPrevious).toBe(false);
    expect(tree.branched).toBe(true);
    const newT = Object.values(tree.nodes).find((n) => n.kind === 'reasoning' && (n.item as { text?: string }).text === 'new-t')!;
    expect(textOf(tree.nodes[newT.parentId!]!)).toBe('u1');
  });

  it('resending history after dropping a trailing reasoning item with no new input stays linear', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1'), rs('t1')]);
    record(store, [tm('u1'), am('a1')], [am('a2')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(tree.commits[1]!.extendsPrevious).toBe(true);
    expect(tree.branched).toBe(false);
    expect(forks(tree)).toBe(0);
    expect(Object.keys(tree.nodes).length).toBe(4);
  });

  it('appending multiple new input items after a dropped trailing reasoning item chains them sequentially', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1'), rs('t1')]);
    record(store, [tm('u1'), am('a1'), tm('u2'), tm('u3')], [am('a2')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(tree.commits[1]!.extendsPrevious).toBe(true);
    expect(tree.branched).toBe(false);
    expect(forks(tree)).toBe(0);
    const u3 = Object.values(tree.nodes).find((n) => textOf(n) === 'u3')!;
    expect(textOf(tree.nodes[u3.parentId!]!)).toBe('u2');
  });

  it('empty input after a non-empty replayable base is a divergence, not a revert', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1')]);
    record(store, [], [am('a2')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(tree.commits[1]!.reverted).toBe(false);
    expect(tree.commits[1]!.extendsPrevious).toBe(false);
    expect(tree.commits[1]!.branchDepth).toBe(1);
    expect(tree.branched).toBe(true);
    expect(tree.roots.length).toBe(2);
  });

  it('empty input after a non-replayable-only base stays linear', async () => {
    const store = newStore();
    record(store, [], [rs('t1')]);
    record(store, [], [am('a2')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(tree.commits[1]!.extendsPrevious).toBe(true);
    expect(tree.commits[1]!.reverted).toBe(false);
    expect(tree.branched).toBe(false);
    expect(tree.roots.length).toBe(1);
  });

  it('reasoning reordered within REORDER_WINDOW (offset 3) stays linear', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1'), am('a2'), am('a3'), rs('t1')]);
    record(store, [tm('u1'), rs('t1'), am('a1'), am('a2'), am('a3'), tm('u2')], [am('a4')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(tree.commits[1]!.extendsPrevious).toBe(true);
    expect(tree.branched).toBe(false);
    expect(forks(tree)).toBe(0);
    expect(Object.keys(tree.nodes).length).toBe(7);
  });

  it('reasoning reordered at or beyond REORDER_WINDOW (offset 4) diverges', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1'), am('a2'), am('a3'), am('a4'), rs('t1')]);
    record(store, [tm('u1'), rs('t1'), am('a1'), am('a2'), am('a3'), am('a4'), tm('u2')], [am('a5')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(tree.commits[1]!.extendsPrevious).toBe(false);
    expect(tree.commits[1]!.reverted).toBe(false);
    expect(tree.branched).toBe(true);
  });

  const isReplayableItem = (item: InputItem | OutputItem): boolean => {
    if (item.type === 'reasoning') return false;
    if (item.type === 'message' && item.role === 'assistant') {
      return !item.content.every((part) => (part.type === 'text' || part.type === 'refusal') && !part.text);
    }
    return true;
  };
  const ancestorsOf = (tree: ReturnType<typeof buildMessageTree>, id: string): TreeNode[] => {
    const out: TreeNode[] = [];
    let cur = tree.nodes[id]!.parentId;
    while (cur !== null) {
      const node = tree.nodes[cur]!;
      out.push(node);
      cur = node.parentId;
    }
    return out;
  };

  it('dropping a replayable item while keeping its trailing reasoning diverges without grafting onto the dropped item', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1'), rs('t1')]);
    record(store, [tm('u1'), rs('t1')], [am('a2')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(tree.commits[1]!.extendsPrevious).toBe(false);
    expect(tree.commits[1]!.reverted).toBe(false);
    expect(tree.branched).toBe(true);
    const a2Id = tree.commits[1]!.outputNodes[0]!;
    expect(ancestorsOf(tree, a2Id).map(textOf)).not.toContain('a1');
  });

  it('keeping only trailing reasoning after dropping every replayable item opens a new root instead of reverting', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1'), rs('t1')]);
    record(store, [rs('t1')], [am('a2')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(tree.commits[1]!.extendsPrevious).toBe(false);
    expect(tree.commits[1]!.reverted).toBe(false);
    expect(tree.branched).toBe(true);
    expect(tree.roots.length).toBe(2);
    const a2Id = tree.commits[1]!.outputNodes[0]!;
    const ancTexts = ancestorsOf(tree, a2Id).map(textOf);
    expect(ancTexts).not.toContain('u1');
    expect(ancTexts).not.toContain('a1');
  });

  it('nested lookahead that would diverge before matching skipped replayable items does not graft onto unkept ancestors', async () => {
    const store = newStore();
    record(store, [rs('think'), empty()], [am('a2'), rs('t2')]);
    record(store, [rs('think'), am('a2'), rs('t2')], [am('ok'), rs('t1')]);
    record(store, [rs('t2'), rs('t1'), am('a2')], [am('a1')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    const c2 = tree.commits[2]!;
    expect(c2.extendsPrevious).toBe(false);
    expect(c2.reverted).toBe(false);
    const inputSet = new Set(c2.inputNodes);
    const a1Id = c2.outputNodes[0]!;
    for (const anc of ancestorsOf(tree, a1Id)) {
      if (isReplayableItem(anc.item)) {
        expect(inputSet.has(anc.id)).toBe(true);
      }
    }
  });

  it('reordering reasoning does not invert base order for later drops or order flips', async () => {
    const dropStore = newStore();
    record(dropStore, [tm('u1'), rs('t2'), am('ok')], []);
    record(dropStore, [rs('t2'), tm('u1'), am('ok'), tm('u2')], [am('a2')]);
    record(dropStore, [rs('t2')], [am('a3')]);
    await dropStore.flush();

    const dropTree = buildMessageTree('tree', dropStore.read('tree')!.turns);
    expect(dropTree.commits[2]!.reverted).toBe(false);
    expect(dropTree.commits[2]!.extendsPrevious).toBe(false);
    expect(dropTree.branched).toBe(true);
    expect(dropTree.roots.length).toBe(2);
    expect(ancestorsOf(dropTree, dropTree.commits[2]!.outputNodes[0]!).map(textOf)).not.toContain('u1');

    const flipStore = newStore();
    record(flipStore, [tm('u1')], [am('a1'), rs('t1')]);
    record(flipStore, [tm('u1'), rs('t1'), am('a1'), tm('u2')], [am('a2')]);
    record(flipStore, [tm('u1'), am('a1'), rs('t1'), tm('u2'), am('a2'), tm('u3')], [am('a3')]);
    await flipStore.flush();

    const flipTree = buildMessageTree('tree', flipStore.read('tree')!.turns);
    expect(flipTree.commits.every((c) => c.extendsPrevious)).toBe(true);
    expect(flipTree.branched).toBe(false);
    expect(forks(flipTree)).toBe(0);
  });

  it('resending a previously dropped reasoning item stays linear', async () => {
    const store = newStore();
    record(store, [tm('u1')], [am('a1'), rs('t1')]);
    record(store, [tm('u1'), am('a1'), tm('u2')], [am('a2')]);
    record(store, [tm('u1'), am('a1'), rs('t1'), tm('u2'), am('a2'), tm('u3')], [am('a3')]);
    await store.flush();

    const tree = buildMessageTree('tree', store.read('tree')!.turns);
    expect(tree.commits.every((c) => c.extendsPrevious)).toBe(true);
    expect(tree.branched).toBe(false);
    expect(forks(tree)).toBe(0);
  });

  it('branching or reverting after reordered reasoning hangs off the kept reasoning tail', async () => {
    const branchStore = newStore();
    record(branchStore, [tm('u1'), am('a1'), rs('t1'), tm('u2')], [am('a2')]);
    record(branchStore, [tm('u1'), rs('t1'), am('a1'), tm('u3')], [am('a3')]);
    await branchStore.flush();

    const branchTree = buildMessageTree('tree', branchStore.read('tree')!.turns);
    expect(branchTree.commits[1]!.extendsPrevious).toBe(false);
    expect(branchTree.branched).toBe(true);
    const u3 = Object.values(branchTree.nodes).find((node) => textOf(node) === 'u3')!;
    expect(branchTree.nodes[u3.parentId!]!.kind).toBe('reasoning');

    const revertStore = newStore();
    record(revertStore, [tm('u1'), am('a1'), rs('t1'), tm('u2')], [am('a2')]);
    record(revertStore, [tm('u1'), rs('t1'), am('a1')], [am('a1b')]);
    await revertStore.flush();

    const revertTree = buildMessageTree('tree', revertStore.read('tree')!.turns);
    expect(revertTree.commits[1]!.reverted).toBe(true);
    expect(revertTree.branched).toBe(false);
    const a1b = Object.values(revertTree.nodes).find((node) => textOf(node) === 'a1b')!;
    expect(revertTree.nodes[a1b.parentId!]!.kind).toBe('reasoning');
  });

  it('checking out an abandoned branch with a trailing non-replayable leaf continues beneath it without a dead-end fork', async () => {
    const storeA = newStore();
    record(storeA, [tm('u1')], [am('a1'), rs('t1')]);
    record(storeA, [tm('u1'), am('a1'), tm('u2')], [am('a2'), empty(), rs('t2')]);
    record(storeA, [tm('u1'), am('a1'), tm('u3')], [am('a3')]);
    record(storeA, [tm('u1'), am('a1'), tm('u2'), am('a2'), tm('u4')], [am('a4')]);
    await storeA.flush();

    const treeA = buildMessageTree('tree', storeA.read('tree')!.turns);
    expect(forks(treeA)).toBe(1);
    expect(treeA.branched).toBe(true);
    const u4 = Object.values(treeA.nodes).find((node) => textOf(node) === 'u4')!;
    expect(treeA.nodes[u4.parentId!]!.kind).toBe('reasoning');

    // A second checkout branching off `a2` now that `t2` is no longer a leaf
    // forks at `a2`, matching linear-then-branch behavior.
    record(storeA, [tm('u1'), am('a1'), tm('u2'), am('a2'), tm('u5')], [am('a5')]);
    await storeA.flush();

    const treeA2 = buildMessageTree('tree', storeA.read('tree')!.turns);
    expect(forks(treeA2)).toBe(2);
    const u5 = Object.values(treeA2.nodes).find((node) => textOf(node) === 'u5')!;
    expect(textOf(treeA2.nodes[u5.parentId!]!)).toBe('a2');

    // Direct output continuation with no new input item also extends beneath `t2`.
    const storeB = newStore();
    record(storeB, [tm('u1')], [am('a1'), rs('t1')]);
    record(storeB, [tm('u1'), am('a1'), tm('u2')], [am('a2'), rs('t2')]);
    record(storeB, [tm('u1'), am('a1'), tm('u3')], [am('a3')]);
    record(storeB, [tm('u1'), am('a1'), tm('u2'), am('a2')], [am('a4')]);
    await storeB.flush();

    const treeB = buildMessageTree('tree', storeB.read('tree')!.turns);
    expect(forks(treeB)).toBe(1);
    const a4 = Object.values(treeB.nodes).find((node) => textOf(node) === 'a4')!;
    expect(treeB.nodes[a4.parentId!]!.kind).toBe('reasoning');
  });

  it('property: structural and bidirectional ancestry invariants hold across 500 randomized sessions', () => {
    let seed = 42;
    const rand = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;
    const pool: Array<InputItem | OutputItem> = [
      tm('u1'), tm('u2'), tm('u3'), tm('ok'),
      am('a1'), am('a2'), am('a3'), am('ok'),
      rs('t1'), rs('t2'), rs('think'), empty(),
    ];
    const outPool: OutputItem[] = [am('a1'), am('a2'), am('a3'), am('ok'), rs('t1'), rs('t2'), rs('think'), empty()];

    for (let s = 0; s < 500; s++) {
      const numTurns = 2 + Math.floor(rand() * 7);
      const turns = [];
      let hist: Array<InputItem | OutputItem> = [];
      for (let t = 0; t < numTurns; t++) {
        const mode = rand();
        let inp: InputItem[];
        if (t === 0 || mode < 0.08) {
          inp = Array.from({ length: Math.floor(rand() * 4) }, () => pick(pool) as InputItem);
        } else if (mode < 0.45) {
          inp = hist.filter((it) => isReplayableItem(it) || rand() < 0.5) as InputItem[];
          if (rand() < 0.35 && inp.length >= 2) {
            const rIdx = inp.findIndex((it) => it.type === 'reasoning');
            if (rIdx > 0) {
              const shift = 1 + Math.floor(rand() * Math.min(4, rIdx));
              const [el] = inp.splice(rIdx, 1);
              inp.splice(rIdx - shift, 0, el!);
            }
          }
          const extra = Math.floor(rand() * 3);
          for (let k = 0; k < extra; k++) inp.push(pick(pool) as InputItem);
        } else if (mode < 0.65) {
          const cut = Math.floor(rand() * (hist.length + 1));
          inp = hist.slice(0, cut).filter((it) => isReplayableItem(it) || rand() < 0.5) as InputItem[];
        } else if (mode < 0.85) {
          const cut = Math.floor(rand() * (hist.length + 1));
          inp = [...hist.slice(0, cut), pick(pool)] as InputItem[];
        } else {
          inp = hist.filter(() => rand() < 0.7) as InputItem[];
        }
        const out = Array.from({ length: Math.floor(rand() * 4) }, () => pick(outPool));
        const outcome = rand() < 0.15 ? 'aborted' : 'completed';
        turns.push({
          sessionId: `prop-${s}`,
          turnIndex: t + 1,
          requestId: `r${t + 1}`,
          ts: 1000 + t,
          servedModel: 'p/m',
          outcome: outcome as 'completed' | 'aborted',
          request: snapshotRequestViewOf({ model: 'auto', stream: false, input: inp }),
          response: {
            status: outcome === 'completed' ? 'completed' as const : 'incomplete' as const,
            output: out,
            usage: { inputTokens: 1, outputTokens: 1 },
          },
        });
        if (outcome === 'completed') hist = [...inp, ...out];
      }

      const tree = buildMessageTree(`prop-${s}`, turns);
      const allNodes = Object.values(tree.nodes);
      expect(allNodes.map((node) => node.seq).sort((a, b) => a - b)).toEqual(allNodes.map((_, i) => i));
      for (const node of allNodes) {
        if (node.parentId !== null) {
          const parent = tree.nodes[node.parentId];
          expect(parent).toBeDefined();
          expect(parent!.seq).toBeLessThan(node.seq);
        }
      }
      expect(tree.roots.length).toBe(allNodes.filter((node) => node.parentId === null).length);
      expect(tree.branched).toBe(tree.commits.some((c, i) => i > 0 && !c.extendsPrevious && !c.reverted));

      for (const c of tree.commits) {
        expect(c.extendsPrevious && c.reverted).toBe(false);
        if (c.extendsPrevious || c.reverted) expect(c.branchDepth).toBe(0);
        else expect(c.branchDepth).toBeGreaterThanOrEqual(1);
        if (c.reverted) expect(c.inputNodes.length).toBeGreaterThan(0);

        const inputSet = new Set(c.inputNodes);
        const checkIds = c.outputNodes.length > 0 ? [...c.inputNodes, c.outputNodes[0]!] : c.inputNodes;
        for (const id of checkIds) {
          for (const anc of ancestorsOf(tree, id)) {
            if (isReplayableItem(anc.item)) {
              expect(inputSet.has(anc.id)).toBe(true);
            }
          }
        }
        if (c.outputNodes.length > 0) {
          const outAncIds = new Set(ancestorsOf(tree, c.outputNodes[0]!).map((anc) => anc.id));
          for (const id of c.inputNodes) {
            expect(outAncIds.has(id)).toBe(true);
          }
        }
      }
    }
  });
});
