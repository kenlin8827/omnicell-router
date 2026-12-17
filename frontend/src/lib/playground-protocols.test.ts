import { describe, expect, it } from 'vitest';
import {
  hasUnansweredToolCalls,
  PLAYGROUND_DEFAULT_TOOL_ROUNDS,
  PLAYGROUND_MAX_TOOL_ROUNDS,
  toolRoundLimit,
  unansweredToolTurnIndex,
  wireHistoryFromTurns,
  type WireHistoryTurn,
  type WireToolCall,
  type WireToolResult,
} from './playground-protocols';

const call = (id = 'call_1'): WireToolCall => ({
  id,
  name: 'read',
  arguments: '{"path":"README.md"}',
});

const result = (id = 'call_1'): WireToolResult => ({
  id,
  name: 'read',
  content: '1\tSandbox README.md',
});

const assistant = (patch: Partial<WireHistoryTurn> = {}): WireHistoryTurn => ({
  role: 'assistant',
  content: '',
  ...patch,
});

describe('unansweredToolTurnIndex / hasUnansweredToolCalls', () => {
  it('is idle when there is no completed assistant turn', () => {
    expect(unansweredToolTurnIndex([])).toBe(-1);
    expect(unansweredToolTurnIndex([{ role: 'user', content: 'hi' }])).toBe(-1);
    expect(hasUnansweredToolCalls([{ role: 'user', content: 'hi' }])).toBe(false);
  });

  it('finds the latest assistant turn whose calls carry no results', () => {
    const turns = [
      { role: 'user' as const, content: 'read the readme' },
      assistant({ toolCalls: [call()] }),
    ];
    expect(unansweredToolTurnIndex(turns)).toBe(1);
    expect(hasUnansweredToolCalls(turns)).toBe(true);
  });

  it('treats a turn with results as answered', () => {
    const turns = [
      { role: 'user' as const, content: 'read the readme' },
      assistant({ toolCalls: [call()], toolResults: [result()] }),
    ];
    expect(unansweredToolTurnIndex(turns)).toBe(-1);
    expect(hasUnansweredToolCalls(turns)).toBe(false);
    expect(unansweredToolTurnIndex([...turns, assistant({ content: 'done' })])).toBe(-1);
  });

  it('ignores error and still-pending turns (same rule as the send guard)', () => {
    const turns = [
      assistant({ toolCalls: [call()] }),
      assistant({ content: 'failed', error: 'HTTP 500' }),
      assistant({ content: '', pending: true }),
    ];
    expect(unansweredToolTurnIndex(turns)).toBe(0);
    expect(hasUnansweredToolCalls(turns)).toBe(true);
  });

  it('only considers the latest completed assistant turn', () => {
    const answered = assistant({ toolCalls: [call()], toolResults: [result()] });
    const latestText = assistant({ content: 'no tools needed' });
    expect(unansweredToolTurnIndex([answered, { role: 'user', content: 'next' }, latestText])).toBe(-1);
  });
});

describe('toolRoundLimit', () => {
  it('uses the default for blanks, non-numbers and NaN', () => {
    expect(toolRoundLimit(undefined)).toBe(PLAYGROUND_DEFAULT_TOOL_ROUNDS);
    expect(toolRoundLimit(null)).toBe(PLAYGROUND_DEFAULT_TOOL_ROUNDS);
    expect(toolRoundLimit('')).toBe(PLAYGROUND_DEFAULT_TOOL_ROUNDS);
    expect(toolRoundLimit('   ')).toBe(PLAYGROUND_DEFAULT_TOOL_ROUNDS);
    expect(toolRoundLimit('abc')).toBe(PLAYGROUND_DEFAULT_TOOL_ROUNDS);
    expect(toolRoundLimit(Number.NaN)).toBe(PLAYGROUND_DEFAULT_TOOL_ROUNDS);
    expect(toolRoundLimit(Number.POSITIVE_INFINITY)).toBe(PLAYGROUND_DEFAULT_TOOL_ROUNDS);
  });

  it('parses numeric strings and floors fractions', () => {
    expect(toolRoundLimit('1')).toBe(1);
    expect(toolRoundLimit('7')).toBe(7);
    expect(toolRoundLimit('7.9')).toBe(7);
    expect(toolRoundLimit(12)).toBe(12);
  });

  it('clamps to 1..PLAYGROUND_MAX_TOOL_ROUNDS', () => {
    expect(toolRoundLimit(0)).toBe(1);
    expect(toolRoundLimit(-5)).toBe(1);
    expect(toolRoundLimit(999)).toBe(PLAYGROUND_MAX_TOOL_ROUNDS);
    expect(toolRoundLimit(String(PLAYGROUND_MAX_TOOL_ROUNDS + 1))).toBe(PLAYGROUND_MAX_TOOL_ROUNDS);
  });
});

describe('history after attaching pending-tool results (continue action)', () => {
  it('keeps the answered calls and pairs them with their results', () => {
    const turns: WireHistoryTurn[] = [
      { role: 'user', content: 'read the readme' },
      assistant({ toolCalls: [call()], toolResults: [result()] }),
    ];
    const history = wireHistoryFromTurns(turns);
    expect(history).toEqual([
      { role: 'user', content: 'read the readme' },
      { role: 'assistant', content: '', toolCalls: [call()] },
      { role: 'user', content: '', toolResults: [result()] },
    ]);
  });

  it('clearing the calls leaves a plain assistant turn (or drops an empty one)', () => {
    const withText = wireHistoryFromTurns([
      { role: 'user', content: 'question' },
      assistant({ content: 'here is what I would call', toolCalls: [call()] }),
    ]);
    expect(withText).toEqual([
      { role: 'user', content: 'question' },
      { role: 'assistant', content: 'here is what I would call' },
    ]);
    const clearedEmpty = wireHistoryFromTurns([
      { role: 'user', content: 'question' },
      assistant({ content: '', toolCalls: [call()] }),
    ]);
    expect(clearedEmpty).toEqual([{ role: 'user', content: 'question' }]);
  });
});
