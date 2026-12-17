import { describe, expect, it } from 'bun:test';
import type { ModelRegistration } from '../../src/config/types.js';
import type { CanonicalRequest, InputItem } from '../../src/ir/types.js';
import {
  CLEAR_AT_NEXT_USER_MESSAGE,
  planSystemPlacement,
  systemPlacementFor,
} from '../../src/ir/system-placement.js';
import { capabilitiesFor } from '../../src/ir/capabilities.js';
import { irToChatRequest } from '../../src/ir/adapters/openai-chat.js';
import {
  canonicalToAnthropicPayload,
  MID_CONVERSATION_SYSTEM_BETA,
  MID_CONVERSATION_SYSTEM_CLEAR_AT_BETA,
  requiredBetaTokens,
} from '../../src/ir/adapters/anthropic-messages.js';
import { canonicalToGooglePayload } from '../../src/ir/adapters/google-gemini.js';
import { canonicalToResponsesPayload } from '../../src/ir/adapters/openai-responses.js';

const model: ModelRegistration = {
  id: 'p/m', provider: 'p', upstreamModel: 'upstream-m', tier: 'plus',
  pricing: { input: 1, output: 1, cacheRead: 0.1 },
};

const text = (value: string) => [{ type: 'text' as const, text: value }];
const message = (role: 'user' | 'assistant' | 'system' | 'developer', value: string, extra: Record<string, unknown> = {}): InputItem => ({
  type: 'message', role, content: text(value), ...extra,
} as InputItem);
const toolResult = (callId: string, value: string): InputItem => ({
  type: 'tool_result', callId, content: text(value),
});

/** Prompt-level instruction plus a conversation that carries per-turn instructions. */
function request(input: InputItem[], instructions = 'prompt rules'): CanonicalRequest {
  return { model: 'auto', stream: false, instructions, input };
}

describe('planSystemPlacement — buckets', () => {
  it('splits instructions sent before the first user turn from instructions sent after it', () => {
    const input = [
      message('system', 'early rule'),
      message('user', 'q1'),
      message('system', 'today is 2026-12-12'),
      message('assistant', 'a1'),
      message('user', 'q2'),
    ];
    const plan = planSystemPlacement(input);
    expect(plan.leading.map((item) => item.content[0])).toEqual(text('early rule'));
    expect(plan.midConversation).toEqual([input[2]]);
    expect(plan.expired).toEqual([]);
  });

  it('counts a tool result as the end of a turn, so a rule scoped to it expires', () => {
    const input = [
      message('user', 'q1'),
      message('system', 'scoped rule', { clearAt: CLEAR_AT_NEXT_USER_MESSAGE }),
      toolResult('call_1', 'output'),
    ];
    expect(planSystemPlacement(input).expired).toEqual([input[1]]);
    expect(planSystemPlacement(input).midConversation).toEqual([]);
  });

  it('keeps a live instruction that has not yet been followed by a user turn', () => {
    const input = [message('user', 'q1'), message('system', 'hand-over note')];
    const plan = planSystemPlacement(input);
    expect(plan.midConversation).toEqual([input[1]]);
    expect(plan.expired).toEqual([]);
  });

  it('never expires a prompt-level instruction and ignores an unknown clear_at value', () => {
    const input = [
      message('system', 'early rule', { clearAt: 'next_user_message' }),
      message('user', 'q1'),
      message('developer', 'rule', { clearAt: 'at_midnight' }),
      message('user', 'q2'),
    ];
    const plan = planSystemPlacement(input);
    expect(plan.leading).toEqual([input[0]]);
    expect(plan.expired).toEqual([]);
    expect(plan.midConversation).toEqual([input[2]]);
  });
});

describe('systemPlacementFor — one decision per wire', () => {
  it('follows the capability table', () => {
    expect(capabilitiesFor('openai-chat').midConversationSystem).toBe(true);
    expect(capabilitiesFor('anthropic-messages').midConversationSystem).toBe(true);
    expect(capabilitiesFor('openai-responses').midConversationSystem).toBe(true);
    expect(capabilitiesFor('google-gemini').midConversationSystem).toBe(false);
    expect(systemPlacementFor('openai-chat')).toBe('mid-conversation');
    expect(systemPlacementFor('anthropic-messages')).toBe('mid-conversation');
    expect(systemPlacementFor('openai-responses')).toBe('mid-conversation');
    expect(systemPlacementFor('google-gemini')).toBe('fold');
  });

  it('lets the declared compatibility opt out of a shape the wire can carry', () => {
    expect(systemPlacementFor('openai-chat', { foldMidConversationSystem: true })).toBe('fold');
    expect(systemPlacementFor('anthropic-messages', { foldMidConversationSystem: true })).toBe('fold');
    expect(systemPlacementFor('openai-chat', { foldMidConversationSystem: false })).toBe('mid-conversation');
  });
});

describe('openai-chat wire', () => {
  const live = request([
    message('user', 'q1'),
    message('system', 'today is 2026-12-12'),
    message('assistant', 'a1'),
    message('user', 'q2'),
  ]);

  it('keeps a mid-conversation instruction at its position', () => {
    const payload = irToChatRequest(live, 'upstream-m');
    expect(payload.messages.map((item) => item.role)).toEqual(['system', 'user', 'system', 'assistant', 'user']);
    expect(payload.messages[2].content).toBe('today is 2026-12-12');
  });

  it('maps a mid developer instruction onto the role this wire understands', () => {
    const payload = irToChatRequest(request([
      message('user', 'q1'),
      message('developer', 'use metric units'),
    ]), 'upstream-m');
    expect(payload.messages.map((item) => item.role)).toEqual(['system', 'user', 'system']);
    expect(payload.messages[2].content).toBe('use metric units');
  });

  it('never sends an instruction whose scope has already passed', () => {
    const payload = irToChatRequest(request([
      message('user', 'q1'),
      message('system', 'scoped rule', { clearAt: CLEAR_AT_NEXT_USER_MESSAGE }),
      message('assistant', 'a1'),
      message('user', 'q2'),
    ]), 'upstream-m');
    expect(JSON.stringify(payload.messages)).not.toContain('scoped rule');
  });

  it('folds on the declared opt-out and keeps one leading instruction message', () => {
    const payload = irToChatRequest(live, 'upstream-m', { compatibility: { foldMidConversationSystem: true } });
    expect(payload.messages.map((item) => item.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(payload.messages[0].content).toContain('prompt rules');
    expect(payload.messages[0].content).toContain('today is 2026-12-12');
  });
});

describe('anthropic-messages wire', () => {
  const scopedRequest = request([
    message('user', 'q1'),
    message('system', 'today is 2026-12-12', { clearAt: CLEAR_AT_NEXT_USER_MESSAGE }),
  ]);
  const expiredRequest = request([
    message('user', 'q1'),
    message('system', 'today is 2026-12-12', { clearAt: CLEAR_AT_NEXT_USER_MESSAGE }),
    message('user', 'q2'),
  ]);

  it('emits a standalone system turn and relays its clear_at scope', () => {
    const payload = canonicalToAnthropicPayload(request([
      message('user', 'q1'),
      message('system', 'hand-over note'),
    ]), model);
    expect((payload.messages as Array<Record<string, any>>).map((item) => item.role)).toEqual(['user', 'system']);
    expect(payload.messages[1]).toEqual({ role: 'system', content: [{ type: 'text', text: 'hand-over note' }] });
    expect(requiredBetaTokens(payload)).toEqual([MID_CONVERSATION_SYSTEM_BETA]);
  });

  it('declares the expiry beta only when a scope reaches the wire', () => {
    const payload = canonicalToAnthropicPayload(scopedRequest, model);
    const turn = (payload.messages as Array<Record<string, any>>)[1];
    expect(turn).toMatchObject({ role: 'system', clear_at: CLEAR_AT_NEXT_USER_MESSAGE });
    expect(requiredBetaTokens(payload)).toEqual([MID_CONVERSATION_SYSTEM_BETA, MID_CONVERSATION_SYSTEM_CLEAR_AT_BETA]);
  });

  it('sends no mid-conversation beta for a prompt-level-only request', () => {
    const payload = canonicalToAnthropicPayload(request([message('user', 'q1')]), model);
    expect(requiredBetaTokens(payload)).toEqual([]);
  });

  it('withholds an instruction whose scope has already passed', () => {
    const payload = canonicalToAnthropicPayload(expiredRequest, model);
    expect(JSON.stringify(payload)).not.toContain('today is 2026-12-12');
  });

  it('folds on the declared opt-out, which also drops the beta declaration', () => {
    const payload = canonicalToAnthropicPayload(request([
      message('user', 'q1'),
      message('system', 'hand-over note'),
    ]), model, { foldMidConversationSystem: true });
    expect((payload.messages as Array<Record<string, any>>).map((item) => item.role)).toEqual(['user']);
    expect((payload.system as Array<Record<string, any>>).map((block) => block.text).join('\n\n'))
      .toContain('hand-over note');
    expect(requiredBetaTokens(payload)).toEqual([]);
  });

  it('keeps a per-entry clear_at on a prompt-level instruction instead of joining it away', () => {
    const payload = canonicalToAnthropicPayload(request([
      message('system', 'valid this turn only', { clearAt: CLEAR_AT_NEXT_USER_MESSAGE }),
      message('user', 'q1'),
      message('user', 'q2'),
    ]), model, { foldMidConversationSystem: true });
    expect(payload.system).toEqual([
      { type: 'text', text: 'prompt rules' },
      { type: 'text', text: 'valid this turn only', clear_at: CLEAR_AT_NEXT_USER_MESSAGE },
    ]);
    expect(requiredBetaTokens(payload)).toEqual([MID_CONVERSATION_SYSTEM_BETA, MID_CONVERSATION_SYSTEM_CLEAR_AT_BETA]);
  });
});

describe('the wire with one prompt-level instruction slot (Gemini)', () => {
  const input = [
    message('user', 'q1'),
    message('system', 'hand-over note'),
    message('system', 'scoped rule', { clearAt: CLEAR_AT_NEXT_USER_MESSAGE }),
    message('user', 'q2'),
  ];

  it('folds the live instruction into systemInstruction and drops the expired one', () => {
    const payload = canonicalToGooglePayload(request(input), model);
    const instruction = JSON.stringify(payload.systemInstruction);
    expect(instruction).toContain('hand-over note');
    expect(instruction).not.toContain('scoped rule');
    expect(instruction).toContain('prompt rules');
  });
});

describe('Responses keeps a mid instruction at its own index (ADR-0051 §7 amendment)', () => {
  const input = [
    message('user', 'q1'),
    message('system', 'hand-over note'),
    message('system', 'scoped rule', { clearAt: CLEAR_AT_NEXT_USER_MESSAGE }),
    message('user', 'q2'),
  ];

  it('emits the instruction as its own input message and folds only the leading run', () => {
    const payload = canonicalToResponsesPayload(request(input), model) as {
      instructions?: string;
      input: Array<{ type?: string; role?: string; content?: unknown }>;
    };
    // The leading system prompt is still the prompt-level slot ...
    expect(String(payload.instructions)).toContain('prompt rules');
    expect(String(payload.instructions)).not.toContain('hand-over note');
    // ... and the mid instruction rides a message of its own, after the turn it qualifies.
    const at = payload.input.findIndex((item) => item.type === 'message'
      && (item.role === 'system' || item.role === 'developer'));
    expect(at).toBeGreaterThan(0);
    expect(JSON.stringify(payload.input[at])).toContain('hand-over note');
    // Never dropped, never duplicated: exactly one carrier for the live instruction text.
    const carriers = [String(payload.instructions), ...payload.input.map((item) => JSON.stringify(item))];
    expect(carriers.filter((entry) => entry.includes('hand-over note')).length).toBe(1);
    // An expired instruction is withheld on both paths.
    expect(JSON.stringify(payload)).not.toContain('scoped rule');
  });

  it('folds into instructions again when the operator declares the opt-out', () => {
    const payload = canonicalToResponsesPayload(request(input), model, false, {
      foldMidConversationSystem: true,
    }) as { instructions?: string; input: Array<{ role?: string }> };
    expect(String(payload.instructions)).toContain('hand-over note');
    expect(payload.input.some((item) => item.role === 'system' || item.role === 'developer')).toBe(false);
    expect(JSON.stringify(payload)).not.toContain('scoped rule');
  });
});
