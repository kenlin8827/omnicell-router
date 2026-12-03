import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { irToChatRequest } from '../../src/ir/adapters/openai-chat.js';
import { OpenAIChatProvider } from '../../src/providers/executors/openai-chat.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import type { ModelRegistration } from '../../src/config/types.js';

/**
 * ADR-0035 §3g — a per-model `compatibility.reasoningField` / `body` makes an
 * upstream that does NOT read OpenAI's `reasoning_effort` (DeepSeek
 * `enable_thinking`, DeepSeek `thinking.type`, Qwen, Kimi) controllable instead
 * of silently ignoring it or returning 400. Without a declaration the wire stays
 * byte-identical to the pre-existing behaviour, so nothing regresses.
 */

const provider = new OpenAIChatProvider({ name: 'p', type: 'openai-chat', baseUrl: 'https://x', apiKey: 'k' } as never);
const ir = (effort: string) => ({
  model: 'm',
  input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  reasoning: { effort },
} as never);
const model = (extra: Partial<ModelRegistration> = {}): ModelRegistration => ({
  id: 'm', provider: 'p', upstreamModel: 'up', wire: 'openai-chat',
  supportedReasoningEfforts: ['none', 'low', 'medium', 'high'],
  ...extra,
} as ModelRegistration);
const payload = (effort: string, m: ModelRegistration) => (provider as never as { payload: Function }).payload(ir(effort), m, false) as Record<string, unknown>;

describe('ADR-0035 §3g — per-model request-shape compatibility', () => {
  it('no declaration => reasoning_effort is sent verbatim (old behaviour, unchanged)', () => {
    const p = payload('high', model());
    assert.equal(p.reasoning_effort, 'high');
    assert.equal(p.enable_thinking, undefined);
    assert.equal(p.thinking, undefined);
  });

  it('reasoningField=enable_thinking maps the level to a boolean switch', () => {
    const m = model({ compatibility: { reasoningField: 'enable_thinking' } });
    assert.equal(payload('high', m).enable_thinking, true);
    assert.equal(payload('none', m).enable_thinking, false);
    // The OpenAI spelling is REPLACED, never sent beside the host's own field.
    assert.equal(payload('high', m).reasoning_effort, undefined);
  });

  it('a nested reasoningField writes a nested object (DeepSeek thinking.type)', () => {
    const m = model({ compatibility: { reasoningField: 'thinking.type' } });
    // `thinking.type` is an on/off STATE enum (`enabled` | `disabled`), not an
    // effort vocabulary — DeepSeek/Kimi 400 on `medium` (the raw level token).
    assert.deepEqual(payload('medium', m).thinking, { type: 'enabled' });
    assert.deepEqual(payload('none', m).thinking, { type: 'disabled' });
    assert.equal(payload('medium', m).reasoning_effort, undefined);
  });

  it('an effort-token path still gets the level verbatim', () => {
    const m = model({ compatibility: { reasoningField: 'reasoning.effort' } });
    assert.deepEqual(payload('medium', m).reasoning, { effort: 'medium' });
    assert.equal(payload('medium', m).reasoning_effort, undefined);
  });

  it('suppressReasoningEffort drops the field for a host that rejects it', () => {
    const m = model({ compatibility: { suppressReasoningEffort: true } });
    assert.equal(payload('high', m).reasoning_effort, undefined);
  });

  it('a def `body` merges LAST, so an operator can override the wire', () => {
    const m = model({ body: { top_k: 50, reasoning_effort: 'low' } });
    const p = payload('high', m);
    assert.equal(p.top_k, 50);
    assert.equal(p.reasoning_effort, 'low'); // body wins the last merge
  });

  it('the adapter accepts the compatibility option directly (no executor needed)', () => {
    const p = irToChatRequest(ir('low'), 'up', {
      carrierExtensions: false,
      compatibility: { reasoningField: 'enable_thinking' },
    }) as Record<string, unknown>;
    assert.equal(p.reasoning_effort, undefined);
  });

  it('the registry carries the hooks onto the registration (boot reads the model def)', () => {
    const reg = new ProviderRegistry({
      port: 0, host: '127.0.0.1', baselineModel: 'a',
      fallback: { enabled: false, maxRetries: 0, escalateTier: 'plus', injectErrorContext: false },
      models: [
        model({ id: 'a', compatibility: { reasoningField: 'enable_thinking' }, body: { top_k: 5 } }),
      ],
    } as never, true);
    const m = reg.getAllModels().find((x) => x.id === 'a')!;
    assert.deepEqual(m.compatibility, { reasoningField: 'enable_thinking' });
    assert.deepEqual(m.body, { top_k: 5 });
  });
});
