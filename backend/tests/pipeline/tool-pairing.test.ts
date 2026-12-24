import { describe, expect, it } from 'bun:test';
import { loadConfig } from '../../src/config/index.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { UNANSWERED_TOOL_CONTENT, repairToolCallPairing, uniquifyToolCallIds } from '../../src/pipeline/tool-pairing.js';
import { canonicalToResponsesPayload, responsesRequestToIR } from '../../src/ir/adapters/openai-responses.js';
import type { LLMProvider } from '../../src/providers/base.js';
import type { CanonicalRequest, InputItem } from '../../src/ir/types.js';
import type { ModelRegistration, RouterConfig } from '../../src/config/types.js';
import { responseIR } from '../helpers/ir.js';

/**
 * Tool-call pairing normalization (ADR-0008 §9). Every canonical tool_call
 * must have exactly one tool_result before the next non-tool input item.
 * Clients break the contract on their own — cancelled tool run, aborted turn,
 * client-side compaction, a reply appended twice — so the pipeline normalizes
 * the canonical chain instead of forwarding an invalid history.
 */

const user = (content: string): InputItem => ({
  type: 'message', role: 'user', content: [{ type: 'text', text: content }],
});
const reply = (content: string, callId: string): InputItem => ({
  type: 'tool_result', callId, content: [{ type: 'text', text: content }],
});
const assistantCalls = (ids: string[]): InputItem[] => ids.map((id) => ({
  type: 'tool_call', id, callId: id, name: 'read', arguments: '{}',
}));
const shape = (input: InputItem[]) => input.map((item) => [
  item.type === 'message' ? item.role : item.type,
  item.type === 'tool_result' ? item.callId : null,
]);
const textOf = (item: InputItem | undefined): string | undefined =>
  item?.type === 'tool_result' && item.content[0]?.type === 'text' ? item.content[0].text : undefined;

describe('tool-pairing: repairToolCallPairing', () => {
  it('closes a cancelled call before the user message that follows it', () => {
    const repaired = repairToolCallPairing([user('open the file'), ...assistantCalls(['call_1']), user('never mind')]);
    expect(shape(repaired.input)).toEqual([
      ['user', null],
      ['tool_call', null],
      ['tool_result', 'call_1'],
      ['user', null],
    ]);
    expect(textOf(repaired.input[2])).toBe(UNANSWERED_TOOL_CONTENT);
    // The placeholder sits on the SAME error tier as a client-sent cancellation.
    expect(repaired.input[2]).toMatchObject({ isError: true });
    expect(repaired).toMatchObject({ synthesized: 1, duplicates: 0, orphans: 0 });
  });

  it('closes an unanswered call of a parallel batch without touching the answered one', () => {
    const repaired = repairToolCallPairing([user('go'), ...assistantCalls(['call_1', 'call_2']), reply('B', 'call_2')]);
    expect(shape(repaired.input).slice(3)).toEqual([
      ['tool_result', 'call_2'],
      ['tool_result', 'call_1'],
    ]);
    expect(repaired.synthesized).toBe(1);
  });

  it('closes calls at the end of the chain (nothing may follow the last unanswered turn)', () => {
    const repaired = repairToolCallPairing([user('go'), ...assistantCalls(['call_1'])]);
    expect(shape(repaired.input).slice(2)).toEqual([['tool_result', 'call_1']]);
  });

  it('drops a second reply for the same call id (upstream rejects duplicates)', () => {
    const repaired = repairToolCallPairing([
      user('go'),
      ...assistantCalls(['call_1']),
      reply('first', 'call_1'),
      reply('second', 'call_1'),
    ]);
    expect(shape(repaired.input).slice(2)).toEqual([['tool_result', 'call_1']]);
    expect(textOf(repaired.input[2])).toBe('first');
    expect(repaired).toMatchObject({ synthesized: 0, duplicates: 1, orphans: 0 });
  });

  it('drops a reply whose call id no assistant message declared', () => {
    const repaired = repairToolCallPairing([reply('ghost', 'call_x'), user('go')]);
    expect(shape(repaired.input)).toEqual([['user', null]]);
    expect(repaired).toMatchObject({ synthesized: 0, duplicates: 0, orphans: 1 });
  });

  it('leaves a conforming conversation untouched (same array instance)', () => {
    const clean = [user('go'), ...assistantCalls(['call_1']), reply('A', 'call_1'), user('thanks')];
    const repaired = repairToolCallPairing(clean);
    expect(repaired.input).toBe(clean);
    expect(repaired).toMatchObject({ synthesized: 0, duplicates: 0, orphans: 0 });
  });

  it('preserves multi-turn parallel tool_calls with reasoning without splitting the second turn', () => {
    const clean: InputItem[] = [
      user('inspect files'),
      { type: 'reasoning', text: 'turn 1 thinking' },
      ...assistantCalls(['call_1', 'call_2']),
      reply('R1', 'call_1'),
      reply('R2', 'call_2'),
      { type: 'reasoning', text: 'turn 2 thinking' },
      ...assistantCalls(['call_3', 'call_4']),
      reply('R3', 'call_3'),
      reply('R4', 'call_4'),
    ];
    const repaired = repairToolCallPairing(clean);
    expect(repaired.input).toBe(clean);
    expect(repaired).toMatchObject({ synthesized: 0, duplicates: 0, orphans: 0 });
  });

  it('still flushes an abandoned parallel call from a partially answered turn when a new turn starts', () => {
    const repaired = repairToolCallPairing([
      user('go'),
      ...assistantCalls(['call_1', 'call_2']),
      reply('R1', 'call_1'),
      ...assistantCalls(['call_3', 'call_4']),
      reply('R3', 'call_3'),
      reply('R4', 'call_4'),
    ]);
    expect(shape(repaired.input)).toEqual([
      ['user', null],
      ['tool_call', null],
      ['tool_call', null],
      ['tool_result', 'call_1'],
      ['tool_result', 'call_2'],
      ['tool_call', null],
      ['tool_call', null],
      ['tool_result', 'call_3'],
      ['tool_result', 'call_4'],
    ]);
    expect(repaired).toMatchObject({ synthesized: 1, duplicates: 0, orphans: 0 });
  });
});

describe('tool-pairing: uniquifyToolCallIds', () => {
  const focus = (args: string): InputItem => ({
    type: 'tool_call', id: 'call_0_update_focus', callId: 'call_0_update_focus',
    name: 'update_focus', arguments: args,
  });

  it('keeps both real calls when a later turn reused an answered id', () => {
    const history: InputItem[] = [
      user('go'),
      focus('{"n":1}'),
      reply('first', 'call_0_update_focus'),
      focus('{"n":2}'),
      reply('second', 'call_0_update_focus'),
    ];
    // Pairing alone still sees a legal chain: each call is answered in place.
    expect(repairToolCallPairing(history).input).toBe(history);

    const uniqued = uniquifyToolCallIds(history);
    expect(uniqued.reminted).toBe(1);
    const calls = uniqued.input.filter((item) => item.type === 'tool_call');
    const results = uniqued.input.filter((item) => item.type === 'tool_result');
    expect(calls).toHaveLength(2);
    expect(results).toHaveLength(2);
    expect(calls[0]).toMatchObject({ callId: 'call_0_update_focus', arguments: '{"n":1}' });
    expect(results[0]).toMatchObject({ callId: 'call_0_update_focus' });
    expect(calls[1]?.type === 'tool_call' ? calls[1].callId : '').not.toBe('call_0_update_focus');
    expect(results[1]).toMatchObject({ callId: calls[1]?.type === 'tool_call' ? calls[1].callId : '' });
    expect(calls[1]).toMatchObject({ arguments: '{"n":2}' });
    expect(textOf(results[1])).toBe('second');

    const again = uniquifyToolCallIds(history);
    expect(again.input).toEqual(uniqued.input);
    expect(uniquifyToolCallIds(uniqued.input).input).toBe(uniqued.input);

    const payload = canonicalToResponsesPayload(
      { model: 'deepseek-v4-pro', input: uniqued.input },
      {
        id: 'deepseek/deepseek-v4-pro', provider: 'deepseek', upstreamModel: 'deepseek-v4-pro',
        tier: 'ultra', isDefaultInTier: true, pricing: { input: 1, output: 2, cacheRead: 0.1 },
      },
    );
    const wireIds = (payload.input as { type?: string; call_id?: string }[])
      .filter((item) => item.type === 'function_call')
      .map((item) => item.call_id)
      .filter((id): id is string => typeof id === 'string');
    expect(new Set(wireIds).size).toBe(wireIds.length);
  });

  it('renames the later parallel call and the result that pairs with it', () => {
    const uniqued = uniquifyToolCallIds([
      user('go'),
      ...assistantCalls(['call_0_update_focus', 'call_0_update_focus']),
      reply('A', 'call_0_update_focus'),
      reply('B', 'call_0_update_focus'),
    ]);
    const calls = uniqued.input.filter((item) => item.type === 'tool_call');
    const results = uniqued.input.filter((item) => item.type === 'tool_result');
    expect(uniqued.reminted).toBe(1);
    expect(results[0]).toMatchObject({ callId: calls[0]?.type === 'tool_call' ? calls[0].callId : '' });
    expect(results[1]).toMatchObject({ callId: calls[1]?.type === 'tool_call' ? calls[1].callId : '' });
    expect(textOf(results[0])).toBe('A');
    expect(textOf(results[1])).toBe('B');
  });

  it('leaves an already-unique history as the same array', () => {
    const clean = [user('go'), ...assistantCalls(['call_1']), reply('A', 'call_1')];
    const uniqued = uniquifyToolCallIds(clean);
    expect(uniqued.input).toBe(clean);
    expect(uniqued.reminted).toBe(0);
  });

  it('closes pending calls at a compaction barrier so a reused id after the barrier pairs with its own call', () => {
    const history: InputItem[] = [
      user('before'),
      focus('{"n":1}'),
      { type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque' },
      focus('{"n":2}'),
      reply('after', 'call_0_update_focus'),
    ];
    const uniqued = uniquifyToolCallIds(history);
    expect(uniqued.reminted).toBe(1);
    const calls = uniqued.input.filter((item) => item.type === 'tool_call');
    const results = uniqued.input.filter((item) => item.type === 'tool_result');
    expect(calls).toHaveLength(2);
    expect(results).toHaveLength(1);
    expect(calls[0]?.type === 'tool_call' ? calls[0].callId : '').toBe('call_0_update_focus');
    const secondCallId = calls[1]?.type === 'tool_call' ? calls[1].callId : '';
    expect(secondCallId).not.toBe('call_0_update_focus');
    expect(results[0]?.type === 'tool_result' ? results[0].callId : '').toBe(secondCallId);
  });

  it('remints duplicate Responses function_call item ids alongside duplicate call_ids', () => {
    const ir = responsesRequestToIR({
      model: 'deepseek-v4-pro',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
        { type: 'function_call', id: 'fc_0', call_id: 'call_0', name: 'update_focus', arguments: '{"n":1}' },
        { type: 'function_call_output', call_id: 'call_0', output: 'first' },
        { type: 'function_call', id: 'fc_0', call_id: 'call_0', name: 'update_focus', arguments: '{"n":2}' },
        { type: 'function_call_output', call_id: 'call_0', output: 'second' },
      ],
    });
    const uniqued = uniquifyToolCallIds(ir.input);
    expect(uniqued.reminted).toBe(1);
    const payload = canonicalToResponsesPayload(
      { ...ir, input: uniqued.input },
      {
        id: 'deepseek/deepseek-v4-pro', provider: 'deepseek', upstreamModel: 'deepseek-v4-pro',
        tier: 'ultra', isDefaultInTier: true, pricing: { input: 1, output: 2, cacheRead: 0.1 },
      },
    );
    const wireCalls = (payload.input as { type?: string; id?: string; call_id?: string }[])
      .filter((item) => item.type === 'function_call');
    const wireOutputs = (payload.input as { type?: string; call_id?: string }[])
      .filter((item) => item.type === 'function_call_output');
    expect(new Set(wireCalls.map((c) => c.id)).size).toBe(2);
    expect(new Set(wireCalls.map((c) => c.call_id)).size).toBe(2);
    expect(wireOutputs.map((o) => o.call_id)).toEqual(wireCalls.map((c) => c.call_id));
  });
});

describe('tool-pairing: the orchestrator repairs the forwarded payload', () => {
  const model: ModelRegistration = {
    id: 'p1/alpha',
    provider: 'p1',
    upstreamModel: 'alpha',
    tier: 'plus',
    isDefaultInTier: true,
    pricing: { input: 1, output: 2, cacheRead: 0.1 },
  };

  function fixture(): { orchestrator: PipelineOrchestrator; seen: CanonicalRequest[] } {
    const base = loadConfig();
    const config = {
      ...base,
      models: [],
      tiers: base.tiers ?? {},
      session: { enabled: true, strategy: 'monotonic', ttlSeconds: 3600, maxSessions: 100 },
    } as unknown as RouterConfig;
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    const seen: CanonicalRequest[] = [];
    const stub: LLMProvider = {
      name: 'p1',
      async createCompletion(req: CanonicalRequest) {
        seen.push(structuredClone(req));
        return responseIR('ok', { id: 'ok', model: 'alpha' });
      },
    };
    registry.registerProvider('p1', stub, []);
    registry.registerModel(model, true);
    return { orchestrator: new PipelineOrchestrator(config, registry, new FinOpsTracker()), seen };
  }

  it('inserts the missing tool reply before forwarding to the upstream', async () => {
    const { orchestrator, seen } = fixture();
    const target: CanonicalRequest = {
      model: 'p1/alpha',
      input: [user('read the file'), ...assistantCalls(['call_1']), user('never mind')],
    };

    await orchestrator.process(target);

    expect(seen).toHaveLength(1);
    expect(shape(seen[0]!.input)).toEqual([
      ['user', null],
      ['tool_call', null],
      ['tool_result', 'call_1'],
      ['user', null],
    ]);
    // The caller's own array is never mutated: capture and the session chain
    // index the items the client actually sent.
    expect(target.input).toHaveLength(3);
  });

  it('forwards a later turn that reused an answered call id under a fresh id', async () => {
    const { orchestrator, seen } = fixture();
    await orchestrator.process({
      model: 'p1/alpha',
      input: [
        user('go'),
        { type: 'tool_call', id: 'call_0_update_focus', callId: 'call_0_update_focus', name: 'update_focus', arguments: '{"n":1}' },
        reply('first', 'call_0_update_focus'),
        { type: 'tool_call', id: 'call_0_update_focus', callId: 'call_0_update_focus', name: 'update_focus', arguments: '{"n":2}' },
        reply('second', 'call_0_update_focus'),
      ],
    });

    expect(seen).toHaveLength(1);
    const calls = seen[0]!.input.filter((item) => item.type === 'tool_call');
    const results = seen[0]!.input.filter((item) => item.type === 'tool_result');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ callId: 'call_0_update_focus' });
    expect(calls[1]?.type === 'tool_call' ? calls[1].callId : '').not.toBe('call_0_update_focus');
    expect(results.map((item) => item.type === 'tool_result' ? item.callId : '')).toEqual([
      calls[0]?.type === 'tool_call' ? calls[0].callId : '',
      calls[1]?.type === 'tool_call' ? calls[1].callId : '',
    ]);
  });

  it('forwards an already-valid chain byte-for-byte', async () => {
    const { orchestrator, seen } = fixture();
    await orchestrator.process({
      model: 'p1/alpha',
      input: [user('go'), ...assistantCalls(['call_1']), reply('A', 'call_1'), user('thanks')],
    });

    expect(seen).toHaveLength(1);
    expect(shape(seen[0]!.input)).toEqual([
      ['user', null],
      ['tool_call', null],
      ['tool_result', 'call_1'],
      ['user', null],
    ]);
  });
});
