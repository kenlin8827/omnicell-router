import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionManager } from '../../src/session/session-manager.js';
import { classifyTurnBoundary, turnFamilyKey, NO_INSTRUCTIONS_FAMILY } from '../../src/capture/turn-boundary.js';
import { inputOf } from '../helpers/ir.js';
import type { InputItem } from '../../src/ir/types.js';

function user(text: string) {
  return { role: 'user' as const, content: text };
}

function manager() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-turn-'));
  const file = path.join(dir, 'sessions.json');
  const mgr = new SessionManager({ enabled: true, strategy: 'monotonic' }, file);
  return { mgr, dir };
}

describe('turn family cursor — one session id, several interleaved streams', () => {
  it('keys instructions by content and names the absent case', () => {
    assert.equal(turnFamilyKey(undefined), NO_INSTRUCTIONS_FAMILY);
    assert.equal(turnFamilyKey('   '), NO_INSTRUCTIONS_FAMILY);
    assert.equal(turnFamilyKey('You are Claude Code.'), turnFamilyKey('You are Claude Code.'));
    assert.notEqual(turnFamilyKey('You are Claude Code.'), turnFamilyKey('You name coding sessions.'));
  });

  it('a helper call between two agent requests does not reset the agent baseline', () => {
    const { mgr, dir } = manager();
    try {
      const agent = turnFamilyKey('You are Claude Code, an interactive CLI tool.');
      const helper = turnFamilyKey('You are a security monitor for autonomous AI coding agents.');

      const first = mgr.allocateTurnIndex('cc_family-a', inputOf([user('fix the bug')]), 0, undefined, agent);
      assert.equal(first.turnDecision, 'new_prompt');
      assert.equal(first.turnIndex, 1);

      const grown = [
        { type: 'message', role: 'user', text: 'fix the bug' },
        { type: 'message', role: 'assistant', text: 'Reading the file.' },
        { type: 'tool_result', toolCallId: 'call_1', content: 'ok' },
      ] as unknown as InputItem[];
      const second = mgr.allocateTurnIndex('cc_family-a', grown, 0, undefined, agent);
      assert.equal(second.turnDecision, 'continuation', 'history grew inside the same turn');
      assert.equal(second.turnIndex, 1);

      // The monitor re-sends a SHORT history with the SAME session id. It writes
      // its own cursor, so the agent's baseline is untouched.
      const monitor = mgr.allocateTurnIndex('cc_family-a', inputOf([user('judge this')]), 0, undefined, helper);
      assert.equal(monitor.turnDecision, 'new_prompt');

      // Without per-family cursors this request would read as a shrink
      // (`ambiguous_compaction`) and mint a phantom turn.
      const third = mgr.allocateTurnIndex('cc_family-a', grown, 0, undefined, agent);
      assert.equal(third.turnDecision, 'continuation');
      // The monitor minted a turn of its OWN stream, so the session high water is
      // 2; what matters is that the agent's grown history minted nothing. Without
      // per-family cursors this call read as a shrink, allocated a third turn and
      // the high water became 3.
      assert.equal(mgr.turnHighWaterOf('cc_family-a'), 2, 'no phantom turn from the helper call');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never writes a cursor for a request that carries no user message', () => {
    const { mgr, dir } = manager();
    try {
      const agent = turnFamilyKey('You are Claude Code.');
      mgr.allocateTurnIndex('cc_family-b', inputOf([user('one')]), 0, undefined, agent);
      const noUser = mgr.allocateTurnIndex(
        'cc_family-b',
        inputOf([{ role: 'assistant', content: 'nothing asked here' }]),
        0,
        undefined,
        agent,
      );
      assert.equal(noUser.turnDecision, 'no_prompt');
      assert.equal(noUser.turnIndex, null);
      const again = mgr.allocateTurnIndex('cc_family-b', inputOf([user('one')]), 0, undefined, agent);
      assert.equal(again.turnDecision, 'continuation', 'the prompt-less request left no baseline behind');
      assert.equal(again.turnIndex, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a renewed prompt with the same prefix is still a new turn', () => {
    const { mgr, dir } = manager();
    try {
      mgr.allocateTurnIndex('cc_family-c', inputOf([user('first')]), 0, undefined, 'fam');
      const second = mgr.allocateTurnIndex(
        'cc_family-c',
        inputOf([user('first'), { role: 'assistant', content: 'done' }, user('second')]),
        0,
        undefined,
        'fam',
      );
      assert.equal(second.turnDecision, 'new_prompt');
      assert.equal(second.turnIndex, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('survives a restart with one cursor per family', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-turn-'));
    const file = path.join(dir, 'sessions.json');
    try {
      const before = new SessionManager({ enabled: true, strategy: 'monotonic' }, file);
      before.allocateTurnIndex('cc_family-d', inputOf([user('a')]), 0, undefined, 'fam-a');
      before.allocateTurnIndex('cc_family-d', inputOf([user('b')]), 0, undefined, 'fam-b');
      before.flushPersist();

      const after = new SessionManager({ enabled: true, strategy: 'monotonic' }, file);
      const pair = inputOf([user('a'), { role: 'assistant', content: 'reply' }, user('c')]);
      const renewed = after.allocateTurnIndex('cc_family-d', pair, 0, undefined, 'fam-a');
      assert.equal(renewed.turnDecision, 'new_prompt', 'fam-a kept its own baseline across the restart');
      assert.equal(after.turnHighWaterOf('cc_family-d'), 3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the boundary verdict itself stays a pure function of the items', () => {    const items = inputOf([user('hi'), { role: 'assistant', content: 'ok' }, user('next')]);
    assert.equal(classifyTurnBoundary(items, undefined).turnDecision, 'new_prompt');
    assert.equal(classifyTurnBoundary(items, 3).turnDecision, 'continuation');
    assert.equal(classifyTurnBoundary(items, 5).turnDecision, 'ambiguous_compaction');
    const toolOnly = [{ type: 'tool_result', toolCallId: 'call_1', content: 'x' }] as unknown as InputItem[];
    assert.equal(classifyTurnBoundary(toolOnly, undefined).turnDecision, 'no_prompt');
  });
});

describe('turn allocation across a client compaction', () => {
  const PREAMBLE =
    'This session is being continued from a previous conversation that ran out of context.\n\n' +
    'The summary below covers the earlier portion of the conversation.';

  it('a resume after compaction joins the turn its history belonged to', () => {
    const { mgr, dir } = manager();
    try {
      const fam = turnFamilyKey('You are Claude Code.');
      const turn1 = mgr.allocateTurnIndex('cc_compact-a', inputOf([user('fix the bug')]), 0, undefined, fam);
      assert.equal(turn1.turnIndex, 1);

      // An agent tool loop keeps growing inside turn 1.
      const toolLoop = inputOf([
        user('fix the bug'),
        { role: 'assistant', content: 'Reading.' },
        { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
        { role: 'assistant', content: 'Editing.' },
        { role: 'tool', tool_call_id: 'call_2', content: 'ok' },
      ]);
      assert.equal(mgr.allocateTurnIndex('cc_compact-a', toolLoop, 0, undefined, fam).turnIndex, 1);

      // A real second prompt.
      const turn2 = mgr.allocateTurnIndex(
        'cc_compact-a',
        inputOf([...toolLoopText()]),
        0,
        undefined,
        fam,
      );
      assert.equal(turn2.turnDecision, 'new_prompt');
      assert.equal(turn2.turnIndex, 2);

      // The client compacts: the resume re-sends a REWRITTEN two-message body.
      // Read structurally that is a shrink, which used to mint a phantom turn.
      const resume = inputOf([
        { role: 'user', content: `${PREAMBLE}\n\n## Original request\nfix the bug` },
        { role: 'assistant', content: 'Reading.' },
      ]);
      const handover = mgr.allocateTurnIndex('cc_compact-a', resume, 0, undefined, fam);
      assert.equal(handover.turnDecision, 'compaction_handover');
      assert.equal(handover.turnIndex, 2, 'the resume continues turn 2 instead of minting turn 3');
      assert.equal(handover.isPromptStart, true, 'the structural verdict is unchanged — only the counter learns');

      // The user's next real prompt grows the new, shorter body and IS a turn.
      const afterCompaction = mgr.allocateTurnIndex(
        'cc_compact-a',
        inputOf([
          { role: 'user', content: PREAMBLE },
          { role: 'assistant', content: 'Continuing.' },
          user('also rotate the logs'),
        ]),
        0,
        undefined,
        fam,
      );
      assert.equal(afterCompaction.turnDecision, 'new_prompt');
      assert.equal(afterCompaction.turnIndex, 3);
      assert.equal(mgr.turnHighWaterOf('cc_compact-a'), 3, 'three real prompts, three turns');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an unrecognized shrink keeps the old behaviour — a missed match over-counts, never merges', () => {
    const { mgr, dir } = manager();
    try {
      const fam = turnFamilyKey('You are Claude Code.');
      mgr.allocateTurnIndex('cc_compact-b', inputOf([user('a'), { role: 'assistant', content: 'b' }, user('c')]), 0, undefined, fam);
      const shrink = mgr.allocateTurnIndex('cc_compact-b', inputOf([user('e')]), 0, undefined, fam);
      assert.equal(shrink.turnDecision, 'ambiguous_compaction');
      assert.equal(shrink.turnIndex, 2, 'no declared preamble, so the shrink still mints');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** The grown body of turn 1, ending with the second real prompt. */
function toolLoopText() {
  return [
    user('fix the bug'),
    { role: 'assistant' as const, content: 'Reading.' },
    { role: 'tool' as const, tool_call_id: 'call_1', content: 'ok' },
    { role: 'assistant' as const, content: 'Editing.' },
    { role: 'tool' as const, tool_call_id: 'call_2', content: 'ok' },
    user('also add a test'),
  ];
}
