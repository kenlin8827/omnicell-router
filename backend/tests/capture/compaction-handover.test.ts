import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPACTION_HANDOVER_PREAMBLES,
  MAX_PREAMBLE_PROBE_CHARS,
  isCompactionHandover,
} from '../../src/capture/compaction-handover.js';
import { inputOf } from '../helpers/ir.js';
import type { InputItem } from '../../src/ir/types.js';

const PREAMBLE = 'This session is being continued from a previous conversation that ran out of context.';
const CONTINUATION = 'The summary below covers the earlier portion of the conversation.';

function message(role: 'user' | 'assistant', text: string): InputItem {
  return { type: 'message', role, content: [{ type: 'text', text }] };
}

describe('compaction hand-over recognizer', () => {
  it('recognizes the preamble a client sends on the request that resumes after compaction', () => {
    assert.equal(isCompactionHandover(inputOf([{ role: 'user', content: PREAMBLE }])), true);
    assert.ok(COMPACTION_HANDOVER_PREAMBLES.length > 0, 'the table is never empty');
  });

  it('is confined to the FIRST user message', () => {
    // A later user turn that happens to quote the sentence — a logged
    // transcript, a pasted summary — is a prompt, not a hand-over.
    assert.equal(
      isCompactionHandover(inputOf([
        { role: 'user', content: 'summarize this log' },
        { role: 'assistant', content: PREAMBLE },
        { role: 'user', content: 'and this' },
      ])),
      false,
    );
  });

  it('reads through a leading system item and ignores assistant items before the first user turn', () => {
    assert.equal(
      isCompactionHandover(inputOf([
        { role: 'system', content: "Today's date is 2026-12-12." },
        { role: 'user', content: PREAMBLE },
      ])),
      true,
    );
  });

  it('requires the preamble to START the message, not to appear inside it', () => {
    assert.equal(
      isCompactionHandover(inputOf([{ role: 'user', content: `> ${PREAMBLE}\n\nWhat changed?` }])),
      false,
    );
    // Leading whitespace is not a difference: clients indent blocks.
    assert.equal(
      isCompactionHandover(inputOf([{ role: 'user', content: `\n\n  ${PREAMBLE}` }])),
      true,
    );
  });

  it('inspects only the head of the message, so a long quotation cannot match', () => {
    const padded = { type: 'message' as const, role: 'user' as const, content: [{ type: 'text' as const, text: `${'x'.repeat(MAX_PREAMBLE_PROBE_CHARS)}${PREAMBLE}` }] };
    assert.equal(isCompactionHandover([padded]), false);
  });

  it('tolerates the shapes an absent or empty request produces', () => {
    assert.equal(isCompactionHandover(undefined), false);
    assert.equal(isCompactionHandover([]), false);
    assert.equal(isCompactionHandover(inputOf([{ role: 'system', content: PREAMBLE }])), false);
    assert.equal(isCompactionHandover(inputOf([{ role: 'user', content: '   ' }])), false);
  });

  it('an unknown client wording is a miss, never an error', () => {
    assert.equal(isCompactionHandover(inputOf([{ role: 'user', content: CONTINUATION }])), false);
  });
});
