import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { responsesSurface, __resetResponsesSurfaceForTests } from '../../src/surfaces/responses.js';
import { stripForeignOpaqueState } from '../../src/ir/opaque-state.js';
import type { CanonicalResponse, InputItem, OutputItem, ReasoningItem } from '../../src/ir/types.js';
import type { ExecutionResult } from '../../src/types/router.js';

/**
 * Pins the claim behind the resp-store / native-chain split: a
 * `previous_response_id` chain stores the RAW upstream output (issuer-tagged
 * opaque state included), so replaying it to any target keeps exactly the
 * opaque state that target can verify and strips the rest per item — an
 * A → B → A route loses nothing that A could still use.
 */

function resultOf(output: OutputItem[]): ExecutionResult {
  const response: CanonicalResponse = {
    id: 'up', createdAt: 1, model: 'm', status: 'completed', reason: 'stop', output,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
  return {
    response, tierUsed: 'lite', modelUsed: 'm', fallbackOccurred: false,
    latencyMs: 1, sessionId: 'sess-xp', requestId: 'trace-xp',
  };
}

const message = (text: string): OutputItem => ({
  type: 'message', role: 'assistant', content: [{ type: 'text', text }],
});

/** One served turn through the surface: parse, then persist like the pipeline would. */
function serveTurn(body: Record<string, unknown>, output: OutputItem[]): { respId: string; input: InputItem[] } {
  const parsed = responsesSurface.parse(body);
  assert.equal(parsed.error, undefined);
  responsesSurface.afterResult!(resultOf(output), parsed.state);
  const state = parsed.state as { respId: string };
  return { respId: state.respId, input: parsed.request!.input };
}

function reasoningItems(input: InputItem[]): ReasoningItem[] {
  return input.filter((item): item is ReasoningItem => item.type === 'reasoning');
}

describe('resp-store keeps issuer-tagged opaque state across protocol switches', () => {
  beforeEach(() => __resetResponsesSurfaceForTests());

  const anthropicThinking: OutputItem = {
    type: 'reasoning', text: 'anthropic thought', signature: 'anth-sig', issuer: 'anthropic',
  };
  const openaiThinking: OutputItem = {
    type: 'reasoning', text: 'openai thought', encrypted: 'oai-blob', issuer: 'openai',
  };

  it('replays the raw opaque output through previous_response_id', () => {
    const first = serveTurn({ model: 'auto', input: 'one' }, [anthropicThinking, message('a1')]);
    const second = serveTurn(
      { model: 'auto', input: 'two', previous_response_id: first.respId },
      [message('a2')],
    );
    const carried = reasoningItems(second.input);
    assert.equal(carried.length, 1);
    assert.equal(carried[0]!.signature, 'anth-sig');
    assert.equal(carried[0]!.issuer, 'anthropic');
  });

  it('A -> B -> A: own-issuer state survives per item, foreign state is stripped per target', () => {
    const t1 = serveTurn({ model: 'auto', input: 'one' }, [anthropicThinking, message('a1')]);
    const t2 = serveTurn(
      { model: 'auto', input: 'two', previous_response_id: t1.respId },
      [openaiThinking, message('a2')],
    );
    const t3 = serveTurn(
      { model: 'auto', input: 'three', previous_response_id: t2.respId },
      [message('a3')],
    );
    assert.equal(reasoningItems(t3.input).length, 2);

    const toAnthropic = reasoningItems(stripForeignOpaqueState(t3.input, 'anthropic-messages'));
    const anthropicOwn = toAnthropic.find((item) => item.text === 'anthropic thought');
    assert.equal(anthropicOwn?.signature, 'anth-sig', 'anthropic signature from turn 1 is replayable to anthropic');
    const anthropicForeign = toAnthropic.find((item) => item.text === 'openai thought');
    assert.equal(anthropicForeign?.encrypted, undefined, 'openai blob never reaches anthropic');

    const toResponses = reasoningItems(stripForeignOpaqueState(t3.input, 'openai-responses'));
    assert.equal(toResponses.find((item) => item.text === 'openai thought')?.encrypted, 'oai-blob');
    assert.equal(toResponses.find((item) => item.text === 'anthropic thought')?.signature, undefined);

    for (const target of ['openai-chat', 'google-gemini'] as const) {
      const stripped = reasoningItems(stripForeignOpaqueState(t3.input, target));
      for (const item of stripped) {
        assert.equal(item.signature, undefined, `${target}: no foreign signature`);
        assert.equal(item.encrypted, undefined, `${target}: no foreign encrypted blob`);
      }
    }
  });

  it('does not mutate the stored chain when a target strips opaque state', () => {
    const t1 = serveTurn({ model: 'auto', input: 'one' }, [anthropicThinking, message('a1')]);
    const t2 = serveTurn({ model: 'auto', input: 'two', previous_response_id: t1.respId }, [message('a2')]);
    stripForeignOpaqueState(t2.input, 'openai-chat');
    const t3 = serveTurn({ model: 'auto', input: 'three', previous_response_id: t2.respId }, [message('a3')]);
    assert.equal(reasoningItems(t3.input)[0]?.signature, 'anth-sig');
  });
});
