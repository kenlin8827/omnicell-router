import { describe, expect, it } from 'bun:test';
import type { ModelRegistration } from '../../src/config/types.js';
import type { CanonicalRequest } from '../../src/ir/types.js';
import { clampMaxOutputTokens, fitAnthropicMaxTokens } from '../../src/ir/generation-limit.js';
import { canonicalToAnthropicPayload } from '../../src/ir/adapters/anthropic-messages.js';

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

  it('clamps the default max_tokens and drops thinking when the cap cannot fit the 1024 floor', () => {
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
});
