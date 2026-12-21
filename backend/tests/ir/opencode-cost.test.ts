import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { usageToIR } from '../../src/ir/adapters/openai-chat.js';
import { ChatStreamDecoder } from '../../src/ir/adapters/openai-chat-stream.js';
import { responsesUsageFromWire } from '../../src/ir/adapters/openai-responses.js';
import { OpenAIResponsesStreamDecoder } from '../../src/ir/adapters/openai-responses-stream.js';
import { anthropicUsageFromWire } from '../../src/ir/adapters/anthropic-messages.js';
import { AnthropicMessagesStreamDecoder } from '../../src/ir/adapters/anthropic-messages-stream.js';

const debit = { cost: 0.00412, opencode: { billing_source: 'balance', list_cost: 0.005 } };
const chat = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, ...debit };
const other = { input_tokens: 10, output_tokens: 2, ...debit };

describe('OpenCode balance charge observation', () => {
  it('reads the balance debit, not the list price, across buffered wires', () => {
    assert.equal(usageToIR(chat)?.openCodeBalanceCostUsd, debit.cost);
    assert.equal(responsesUsageFromWire(other)?.openCodeBalanceCostUsd, debit.cost);
    assert.equal(anthropicUsageFromWire(other)?.openCodeBalanceCostUsd, debit.cost);
  });

  it('preserves final usage on Chat, Responses and Messages streams', () => {
    const chatEvents = new ChatStreamDecoder().push({ choices: [], usage: chat });
    const responseEvents = new OpenAIResponsesStreamDecoder().push({ type: 'response.completed', response: { status: 'completed', output: [], usage: other } });
    const messages = new AnthropicMessagesStreamDecoder();
    messages.push({ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } });
    const messageEvents = messages.push({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2, ...debit } });
    for (const events of [chatEvents, responseEvents, messageEvents]) {
      const usage = events.find((e) => e.type === 'response.usage');
      assert.equal(usage?.usage.openCodeBalanceCostUsd, debit.cost);
      assert.equal(usage?.usage.inputTokens, 10);
    }
  });

  it('ignores Go allowance, BYOK, free traffic and malformed amounts', () => {
    for (const opencode of [{ billing_source: 'go' }, { billing_source: 'byok' }, { billing_source: 'free' }, { billing_source: 'balance', estimated: true }, undefined]) {
      assert.equal(responsesUsageFromWire({ ...other, opencode })?.openCodeBalanceCostUsd, undefined);
    }
    for (const cost of [-1, Infinity, '0.005', undefined]) {
      assert.equal(responsesUsageFromWire({ ...other, cost })?.openCodeBalanceCostUsd, undefined);
    }
  });
});
