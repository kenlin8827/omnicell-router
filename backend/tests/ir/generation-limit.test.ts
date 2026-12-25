import { describe, expect, it } from 'bun:test';
import type { ModelRegistration } from '../../src/config/types.js';
import type { CanonicalRequest } from '../../src/ir/types.js';
import { clampMaxOutputTokens, fitAnthropicMaxTokens } from '../../src/ir/generation-limit.js';
import { anthropicRequestToIR, canonicalToAnthropicPayload } from '../../src/ir/adapters/anthropic-messages.js';
import { chatRequestToIR } from '../../src/ir/adapters/openai-chat.js';
import { responsesRequestToIR } from '../../src/ir/adapters/openai-responses.js';
import { googleRequestToIR } from '../../src/ir/adapters/google-gemini-compat.js';

const baseModel: ModelRegistration = {
  id: 'chat/up',
  provider: 'chat',
  upstreamModel: 'up',
  tier: 'plus',
  wire: 'openai-chat',
};

function req(): CanonicalRequest {
  return {
    model: 'x',
    stream: false,
    input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    generation: { maxOutputTokens: 262144 },
  };
}

describe('clampMaxOutputTokens', () => {
  it('lowers an oversized ask and reports the clamp', () => {
    const { request, clamped } = clampMaxOutputTokens(req(), 131072);
    expect(request.generation?.maxOutputTokens).toBe(131072);
    expect(clamped).toEqual({ requested: 262144, applied: 131072 });
  });

  it('leaves an ask within the cap or an undeclared cap byte-identical', () => {
    const within = req();
    within.generation = { maxOutputTokens: 4096 };
    expect(clampMaxOutputTokens(within, 131072).request).toBe(within);
    expect(clampMaxOutputTokens(req(), undefined).request.generation?.maxOutputTokens).toBe(262144);
    expect(clampMaxOutputTokens(req(), 0).request.generation?.maxOutputTokens).toBe(262144);
  });
});

describe('Anthropic wire output cap', () => {
  it('keeps thinking headroom inside the model output cap', () => {
    const ir = req();
    ir.reasoning = { effort: 'high' };
    const payload = canonicalToAnthropicPayload(ir, { ...baseModel, wire: 'anthropic-messages', maxOutputTokens: 8192 });
    expect(payload.max_tokens).toBe(8192);
    expect(payload.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 - 1024 });
    expect(fitAnthropicMaxTokens(ir, 8192)).toEqual({
      maxOutputTokens: 8192,
      thinkingBudget: 8192 - 1024,
      adjustment: { requested: 16384, applied: 8192 - 1024, dropped: false },
    });
  });

  it('clamps thinking headroom to a small declared cap and drops thinking when it cannot fit the 1024 floor', () => {
    const ir: CanonicalRequest = { model: 'x', stream: false, input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }] };
    ir.reasoning = { effort: 'high' };
    const payload = canonicalToAnthropicPayload(ir, { ...baseModel, wire: 'anthropic-messages', maxOutputTokens: 1500 });
    expect(payload.max_tokens).toBe(1500);
    expect(payload.thinking).toBeUndefined();
    expect(fitAnthropicMaxTokens(ir, 1500)).toEqual({
      maxOutputTokens: 1500,
      adjustment: { requested: 16384, dropped: true },
    });
  });

  it('keeps the thinking budget unchanged when the cap is not exceeded', () => {
    const ir = req();
    ir.generation = { maxOutputTokens: 4096 };
    ir.reasoning = { effort: 'low' };
    expect(fitAnthropicMaxTokens(ir, 65_536)).toEqual({ maxOutputTokens: 4096, thinkingBudget: 1024 });
  });

  it('uses the declared model output cap when the client omits max_tokens', () => {
    const ir = chatRequestToIR({
      model: 'minimax-coding-plan/DeepSeek-Flash',
      messages: [{ role: 'user', content: 'delegate' }],
      tools: [{
        type: 'function',
        function: {
          name: 'Task',
          parameters: {
            type: 'object',
            properties: { prompt: { type: 'string' } },
            required: ['prompt'],
          },
        },
      }],
    });
    expect(ir.generation?.maxOutputTokens).toBeUndefined();
    const payload = canonicalToAnthropicPayload(ir, {
      ...baseModel,
      upstreamModel: 'DeepSeek-Flash',
      wire: 'anthropic-messages',
      maxOutputTokens: 393216,
    });
    expect(payload.max_tokens).toBe(393216);
  });

  it('falls back to 4096 only when neither the client nor the model declares an output limit', () => {
    const ir: CanonicalRequest = {
      model: 'x',
      stream: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    };
    expect(fitAnthropicMaxTokens(ir, undefined)).toEqual({ maxOutputTokens: 4096 });
    expect(fitAnthropicMaxTokens(ir, 0)).toEqual({ maxOutputTokens: 4096 });
    expect(fitAnthropicMaxTokens({ ...ir, generation: { maxOutputTokens: 0 } }, 8192)).toEqual({ maxOutputTokens: 8192 });
    expect(fitAnthropicMaxTokens({ ...ir, generation: { maxOutputTokens: -1 } }, 8192)).toEqual({ maxOutputTokens: 8192 });
    expect(fitAnthropicMaxTokens({ ...ir, generation: { maxOutputTokens: Number.NaN } }, 8192)).toEqual({ maxOutputTokens: 8192 });
    expect(fitAnthropicMaxTokens({ ...ir, generation: { maxOutputTokens: Number.POSITIVE_INFINITY } }, 8192)).toEqual({ maxOutputTokens: 8192 });
    expect(canonicalToAnthropicPayload(ir, { ...baseModel, wire: 'anthropic-messages' }).max_tokens).toBe(4096);
    expect(anthropicRequestToIR({
      model: 'x',
      max_tokens: 0,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }).generation?.maxOutputTokens).toBeUndefined();
  });

  it('does not invent an output limit on any inbound carrier', () => {
    const carriers: Array<[string, () => CanonicalRequest]> = [
      ['openai-chat', () => chatRequestToIR({ model: 'x', messages: [{ role: 'user', content: 'hi' }] })],
      ['openai-responses', () => responsesRequestToIR({
        model: 'x',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
      })],
      ['anthropic-messages', () => anthropicRequestToIR({
        model: 'x',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })],
      ['google-gemini', () => googleRequestToIR({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      })],
    ];
    for (const [, parse] of carriers) {
      expect(parse().generation?.maxOutputTokens).toBeUndefined();
    }
  });

  it('keeps an explicit Anthropic inbound max_tokens on the canonical request', () => {
    const ir = anthropicRequestToIR({
      model: 'x',
      max_tokens: 128,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    });
    expect(ir.generation?.maxOutputTokens).toBe(128);
  });
});
