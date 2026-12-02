import '../helpers/sandbox-home.js';
import { describe, it, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CanonicalResponse } from '../../src/ir/types.js';
import { SessionSnapshotStore } from '../../src/snapshot/store.js';
import { snapshotRequestViewOf } from '../../src/snapshot/view.js';
import { buildMessageTree } from '../../src/snapshot/tree.js';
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
