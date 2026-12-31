import { describe, expect, test } from 'bun:test';
import { irToChatRequest } from '../../src/ir/adapters/openai-chat.js';
import { TOOL_RESULT_ERROR_MARKER } from '../../src/ir/adapters/tool-error.js';
import { IrUnsupportedError } from '../../src/ir/errors.js';
import { withDialContext } from '../../src/ir/validate.js';
import { toPluginChatRequest, createPluginProvider } from '../../src/providers/executors/plugin-adapter.js';
import type { ModelServicePlugin } from '../../src/plugins/types.js';
import type { ModelRegistration } from '../../src/config/types.js';
import { pickDialWire } from '../../src/providers/dial-wire.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { googleRequestToIR } from '../../src/ir/adapters/google-gemini-compat.js';
import { anthropicRequestToIR } from '../../src/ir/adapters/anthropic-messages.js';
import { responsesRequestToIR } from '../../src/ir/adapters/openai-responses.js';
import type { CanonicalRequest } from '../../src/ir/types.js';
import type { RouterConfig } from '../../src/config/types.js';

function request(extra: Partial<CanonicalRequest> = {}): CanonicalRequest {
  return {
    model: 'auto',
    stream: false,
    input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    ...extra,
  };
}

function makePluginWireHarness(): { orchestrator: PipelineOrchestrator; sent: Record<string, unknown>[] } {
  const sent: Record<string, unknown>[] = [];
  const plugin = {
    createProvider: () => ({
      name: 'workbuddy-cn',
      async createCompletion(payload: Record<string, unknown>) {
        sent.push(payload);
        return {
          id: 'chatcmpl-1', object: 'chat.completion', created: 0, model: 'step-5',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        };
      },
    }),
  } as unknown as ModelServicePlugin;
  const config = {
    port: 0,
    host: '127.0.0.1',
    baselineModel: 'workbuddy-cn/step-5',
    fallback: { enabled: false, maxRetries: 0, escalateTier: 'plus', injectErrorContext: false },
    models: [{
      id: 'workbuddy-cn/step-5',
      provider: 'workbuddy-cn',
      upstreamModel: 'step-5',
      protocols: ['workbuddy'],
      wire: 'workbuddy',
      tier: 'plus',
      priority: 1,
      isDefaultInTier: true,
      pricing: { input: 0, output: 0, cacheRead: 0 },
    }],
  } as unknown as RouterConfig;
  const registry = new ProviderRegistry(config, false);
  registry.registerProvider(
    'workbuddy-cn',
    createPluginProvider(plugin, {
      name: 'workbuddy-cn', type: 'workbuddy', baseUrl: 'https://example.invalid', apiKey: 'sk-test',
    } as never),
    [{ keyHashPrefix: 'aa11bb22', label: 'k1', key: 'sk-k1' }],
  );
  return { orchestrator: new PipelineOrchestrator(config, registry, new FinOpsTracker()), sent };
}

describe('plugin Chat boundary degradation', () => {
  test('folds a reasoning item summary into reasoning_content without touching canonical state', () => {
    const ir = request({
      input: [
        { type: 'reasoning', id: 'rs_1', text: 'think', summary: ['short', 'detailed'] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] },
      ],
    });
    // The portable core gate still refuses the raw summary...
    expect(() => irToChatRequest(ir, 'upstream')).toThrow(/Structured reasoning summaries/);
    // ...the plugin boundary folds it, so the SAME standard gate then admits it.
    const chat = irToChatRequest(toPluginChatRequest(ir), 'upstream', { carrierExtensions: false });
    expect(chat.messages[0]).toMatchObject({ role: 'assistant', reasoning_content: 'think\nshort\ndetailed' });
    // Canonical state (capture / session chain) is never mutated.
    expect(ir.input[0]).toMatchObject({ summary: ['short', 'detailed'] });
  });

  test('drops only the output-shaping preferences the Chat contract cannot carry', () => {
    const ir = request({
      text: { format: { type: 'text' }, verbosity: 'high' },
      reasoning: { effort: 'low', summary: 'auto', include: true },
      include: ['message.output_text.logprobs'],
    });
    // Strict adapters still refuse all of these.
    expect(() => irToChatRequest(ir, 'upstream')).toThrow();

    const normalized = toPluginChatRequest(ir);
    expect(normalized.text).toEqual({ format: { type: 'text' } });
    expect(normalized.reasoning).toEqual({ effort: 'low' });
    expect(normalized.include).toBeUndefined();
    expect(() => irToChatRequest(normalized, 'upstream', { carrierExtensions: false })).not.toThrow();

    // The original canonical request keeps every field.
    expect(ir.text?.verbosity).toBe('high');
    expect(ir.reasoning?.summary).toBe('auto');
    expect(ir.include).toEqual(['message.output_text.logprobs']);
  });

  test('a prompt-bearing feature the Chat contract cannot carry still fails visibly', () => {
    const ir = request({
      input: [
        { type: 'reasoning', id: 'rs_1', text: 'think', signature: 'sig' },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] },
      ],
    });
    expect(() => irToChatRequest(toPluginChatRequest(ir), 'upstream')).toThrow(/signed or encrypted reasoning/i);
  });

  test('drops builtin and custom tool definitions the Chat contract cannot carry while keeping function tools', () => {
    const fnTool = {
      type: 'function' as const,
      function: { name: 'exec_command', parameters: { type: 'object', properties: {} } },
    };
    const customTool = { type: 'custom' as const, name: 'apply_patch', format: { type: 'text' as const } };
    const builtinTool = { type: 'builtin' as const, kind: 'web_search' };
    const ir = request({
      tools: [fnTool, customTool, builtinTool],
      toolChoice: { type: 'required' },
    });

    const normalized = toPluginChatRequest(ir);
    expect(normalized.tools).toEqual([fnTool]);
    expect(normalized.toolChoice).toEqual({ type: 'required' });
    expect(() => irToChatRequest(normalized, 'upstream', { carrierExtensions: false })).not.toThrow();
    // Canonical capture/history keeps every definition.
    expect(ir.tools).toEqual([fnTool, customTool, builtinTool]);
  });

  test('the reported qoder reasoning-summary request no longer fails', () => {
    // A Responses client resent history carrying a reasoning item summary.
    const ir = request({
      input: [
        { type: 'reasoning', id: 'rs_1', text: '', summary: ['summary one'] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] },
      ],
    });
    // Dialing a qoder-only model never pre-rejects the plugin wire.
    expect(pickDialWire(['qoder'], 'openai-responses', ir)).toBe('qoder');
    // The OLD bridge handed the raw IR to the strict gate; the registry wrapped
    // it with the dial context — the exact user-facing 400.
    let oldMessage = '';
    try {
      irToChatRequest(ir, 'upstream');
    } catch (err) {
      oldMessage = withDialContext(err as IrUnsupportedError, {
        modelId: 'qoder-cn/dfmodel',
        dialWire: 'qoder',
        protocols: ['qoder'],
      }).message;
    }
    expect(oldMessage).toContain("Request for model 'qoder-cn/dfmodel'");
    expect(oldMessage).toContain('declared protocols: qoder');
    expect(oldMessage).toContain("Unsupported on outbound protocol 'openai-chat': Structured reasoning summaries");
    // The NEW bridge degrades at the boundary first, so the SAME gate admits it.
    expect(() => irToChatRequest(toPluginChatRequest(ir), 'upstream', { carrierExtensions: false })).not.toThrow();
  });

  test('the reported Gemini includeThoughts request no longer fails on a plugin wire', async () => {
    // A Gemini-wire client asks for thought summaries on a Chat-shaped plugin
    // model (`workbuddy-cn/step-5`): includeThoughts is output-shaping, never
    // prompt content, so the portable boundary drops it before the strict gate.
    const ir = googleRequestToIR(
      {
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        generationConfig: { thinkingConfig: { includeThoughts: true } },
      },
      { model: 'workbuddy-cn/step-5', stream: false },
    );
    let oldMessage = '';
    try {
      irToChatRequest(ir, 'upstream');
    } catch (err) {
      oldMessage = withDialContext(err as IrUnsupportedError, {
        modelId: 'workbuddy-cn/step-5',
        dialWire: 'workbuddy',
        protocols: ['workbuddy'],
      }).message;
    }
    expect(oldMessage).toContain("Unsupported on outbound protocol 'openai-chat': Gemini includeThoughts");
    expect(pickDialWire(['workbuddy'], 'google-gemini', ir)).toBe('workbuddy');
    expect(toPluginChatRequest(ir).vendor).toBeUndefined();
    expect((ir.vendor?.['google-gemini'] as { includeThoughts?: boolean }).includeThoughts).toBe(true);
    expect(() => irToChatRequest(toPluginChatRequest(ir), 'upstream', { carrierExtensions: false })).not.toThrow();

    const sent: { messages?: unknown }[] = [];
    const plugin = {
      createProvider: () => ({
        name: 'probe',
        async createCompletion(payload: { messages?: unknown }) {
          sent.push(payload);
          return {
            id: 'chatcmpl-1', object: 'chat.completion', created: 0, model: 'upstream',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          };
        },
      }),
    } as unknown as ModelServicePlugin;
    const provider = createPluginProvider(plugin, { name: 'workbuddy' } as never);
    const model = { upstreamModel: 'step-5', wire: 'workbuddy', protocol: 'workbuddy' } as unknown as ModelRegistration;
    await provider.createCompletion(ir, model, undefined, undefined, undefined);
    expect(sent).toHaveLength(1);
  });

  test('the reported Gemini signed tool-call history reaches a plugin wire without the foreign signature', async () => {
    // A Gemini-wire client replays a functionCall carrying a Gemini
    // thoughtSignature (issuer google) against a Chat-shaped plugin model.
    // The plugin wire never snapshots natively, but the foreign opaque state
    // must still be stripped before the strict openai-chat gate runs.
    const { orchestrator, sent } = makePluginWireHarness();
    const ir = googleRequestToIR({
      contents: [
        { role: 'user', parts: [{ text: 'list files' }] },
        { role: 'model', parts: [{ functionCall: { name: 'ls', args: {} }, thoughtSignature: 'sig-1' }] },
        { role: 'user', parts: [{ functionResponse: { name: 'ls', response: { ok: true } } }, { text: 'continue' }] },
      ],
      generationConfig: { thinkingConfig: { includeThoughts: true } },
    }, { model: 'workbuddy-cn/step-5', stream: false });

    const res = await orchestrator.process(ir, {
      wire: 'google-gemini',
      headers: { 'x-session-id': 'sess-gemini-signed-tool' },
    });

    expect(res.response?.status).toBe('completed');
    expect(sent).toHaveLength(1);
    const chat = sent[0] as { messages: Array<{ role: string; tool_calls?: unknown[] }> };
    expect(chat.messages.find((m) => m.tool_calls?.length)?.tool_calls?.[0]).toMatchObject({
      type: 'function',
      function: { name: 'ls', arguments: '{}' },
    });
    expect(JSON.stringify(chat)).not.toContain('sig-1');
  });

  for (const carrier of ['anthropic-messages', 'openai-responses', 'google-gemini'] as const) {
    test(`${carrier} inbound opaque state is stripped before the plugin Chat wire`, async () => {
      // Every client carrier that can carry opaque state must strip it at the
      // wire-change boundary when the target is a Chat-shaped plugin wire:
      // Anthropic thinking/redacted thinking, Responses encrypted reasoning,
      // and Gemini thought/part signatures. Prompt-bearing text stays intact.
      const { orchestrator, sent } = makePluginWireHarness();
      const modelId = 'workbuddy-cn/step-5';
      const secrets: string[] = [];
      let ir: CanonicalRequest;
      if (carrier === 'anthropic-messages') {
        secrets.push('sig-ant-client', 'redacted-ant-client');
        ir = anthropicRequestToIR({
          model: modelId,
          max_tokens: 128,
          messages: [
            { role: 'user', content: 'hello' },
            {
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: 'visible thinking', signature: 'sig-ant-client' },
                { type: 'redacted_thinking', data: 'redacted-ant-client' },
                { type: 'text', text: 'answer' },
              ],
            },
            { role: 'user', content: 'follow up' },
          ],
        });
      } else if (carrier === 'openai-responses') {
        secrets.push('enc-resp-client');
        ir = responsesRequestToIR({
          model: modelId,
          input: [
            { role: 'user', content: 'hello' },
            {
              type: 'reasoning',
              id: 'rs_1',
              summary: [{ type: 'summary_text', text: 'visible summary' }],
              encrypted_content: 'enc-resp-client',
            },
            { role: 'assistant', content: 'answer' },
            { role: 'user', content: 'follow up' },
          ],
        });
      } else {
        secrets.push('sig-gem-thought', 'sig-gem-part');
        ir = googleRequestToIR({
          model: modelId,
          contents: [
            { role: 'user', parts: [{ text: 'hello' }] },
            {
              role: 'model',
              parts: [
                { text: 'visible thinking', thought: true, thoughtSignature: 'sig-gem-thought' },
                { text: 'answer', thoughtSignature: 'sig-gem-part' },
              ],
            },
            { role: 'user', parts: [{ text: 'follow up' }] },
          ],
        });
      }
      const res = await orchestrator.process(ir, {
        wire: carrier,
        headers: { 'x-session-id': `sess-${carrier}-opaque` },
      });
      expect(res.response?.status).toBe('completed');
      expect(sent).toHaveLength(1);
      const payload = JSON.stringify(sent[0]);
      for (const secret of secrets) expect(payload).not.toContain(secret);
      expect(payload).toContain('follow up');
    });
  }

  test('a failed tool result survives the qoder Chat bridge as an in-band marker', () => {
    // The reported 400: an agent loop replays a failed tool call against a
    // qoder-only model (declared protocols: qoder — Chat-shaped plugin wire).
    const ir = request({
      input: [
        { type: 'tool_call', id: 'fc_1', callId: 'call_1', name: 'ls', arguments: '{}' },
        { type: 'tool_result', callId: 'call_1', isError: true, content: [{ type: 'text', text: 'boom' }] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'retry' }] },
      ],
    });
    expect(pickDialWire(['qoder'], 'anthropic-messages', ir)).toBe('qoder');
    const chat = irToChatRequest(toPluginChatRequest(ir), 'upstream', { carrierExtensions: false });
    expect(chat.messages[1]).toMatchObject({
      role: 'tool',
      tool_call_id: 'call_1',
      content: `${TOOL_RESULT_ERROR_MARKER}boom`,
    });
  });

  test('error-marker traffic no longer re-orders the declared wires', () => {
    const errIr = request({
      input: [
        { type: 'tool_call', id: 'fc_1', callId: 'call_1', name: 'ls', arguments: '{}' },
        { type: 'tool_result', callId: 'call_1', isError: true, content: [{ type: 'text', text: 'boom' }] },
      ],
    });
    // An admitting wire is never swapped for one that carries the failure bit in a
    // FIELD instead of in band: the swap rewrites the rendered prompt, and the
    // marker appears and disappears with the conversation, so the prefix cache
    // went cold in both directions (ADR-0033 amendment).
    expect(pickDialWire(['openai-chat', 'anthropic-messages'], undefined, errIr)).toBe('openai-chat');
    // No wire refuses a failed tool result any more (ADR-0054 §1 retired
    // `tool_result_error`), so there is nothing left to rescue from: the first
    // declared wire keeps the dial even though Responses has no error flag and
    // Anthropic would carry it losslessly.
    expect(pickDialWire(['openai-responses', 'anthropic-messages'], undefined, errIr)).toBe(
      'openai-responses',
    );
    // A wire the client explicitly named still wins (inbound match).
    expect(pickDialWire(['openai-chat', 'anthropic-messages'], 'openai-chat', errIr)).toBe('openai-chat');
  });

  test('a field wire that cannot admit the request degrades to the inband wire, never refuses', () => {
    const ir = request({
      n: 2, // Chat carries multiple candidates; Anthropic does not.
      input: [
        { type: 'tool_call', id: 'fc_1', callId: 'call_1', name: 'ls', arguments: '{}' },
        { type: 'tool_result', callId: 'call_1', isError: true, content: [{ type: 'text', text: 'boom' }] },
      ],
    });
    // The declared order refuses anthropic-messages here (candidates) and the
    // skip lands on the chat wire. Note the failed tool result is NOT what moves
    // it: Responses and Chat both re-encode it in band (ADR-0054 §1).
    expect(pickDialWire(['anthropic-messages', 'openai-chat'], undefined, ir)).toBe('openai-chat');
  });

  test('createPluginProvider drops builtin/custom tool definitions before calling the plugin', async () => {
    const sent: { tools?: unknown; tool_choice?: unknown }[] = [];
    const plugin = {
      createProvider: () => ({
        name: 'probe',
        async createCompletion(payload: { tools?: unknown; tool_choice?: unknown }) {
          sent.push(payload);
          return {
            id: 'chatcmpl-1', object: 'chat.completion', created: 0, model: 'upstream',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          };
        },
      }),
    } as unknown as ModelServicePlugin;
    const fnTool = {
      type: 'function' as const,
      function: { name: 'exec_command', parameters: { type: 'object', properties: {} } },
    };
    const ir = request({
      tools: [
        fnTool,
        { type: 'custom', name: 'apply_patch', format: { type: 'text' } },
        { type: 'builtin', kind: 'web_search' },
      ],
      toolChoice: { type: 'required' },
    });
    const provider = createPluginProvider(plugin, { name: 'workbuddy' } as never);
    const model = { upstreamModel: 'upstream', wire: 'workbuddy', protocol: 'workbuddy' } as unknown as ModelRegistration;

    await provider.createCompletion(ir, model, undefined, undefined, undefined);

    expect(sent).toHaveLength(1);
    expect(sent[0].tools).toEqual([
      {
        type: 'function',
        function: { name: 'exec_command', parameters: { type: 'object', properties: {} } },
      },
    ]);
    expect(sent[0].tool_choice).toBe('required');
    expect(ir.tools).toHaveLength(3);
  });

  test('a plugin wire honours the operator fold knob, because it can be the only wire with one', async () => {
    // `plugin-wires.ts` gives EVERY plugin wire `PLUGIN_CHAT = OPENAI_CHAT`, whose
    // `midConversationSystem` promise a plugin host may not honour. The opt-out is
    // therefore most needed on exactly these wires — and this bridge used to call
    // `irToChatRequest` without `compatibility`, so the knob could never reach one.
    const sent: { messages: { role: string; content: unknown }[] }[] = [];
    const plugin = {
      createProvider: () => ({
        name: 'probe',
        async createCompletion(payload: { messages: { role: string; content: unknown }[] }) {
          sent.push(payload);
          return {
            id: 'chatcmpl-1', object: 'chat.completion', created: 0, model: 'upstream',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          };
        },
      }),
    } as unknown as ModelServicePlugin;
    const ir = request({
      input: [
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { type: 'message', role: 'system', content: [{ type: 'text', text: 'turn-scoped rule' }] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'next' }] },
      ],
    });
    const provider = createPluginProvider(plugin, { name: 'qoder' } as never);
    const model = (compat: ModelRegistration['compatibility']) => ({
      upstreamModel: 'upstream', wire: 'qoder', protocol: 'qoder', compatibility: compat,
    }) as unknown as ModelRegistration;

    // Default: the wire keeps the instruction at its own index.
    await provider.createCompletion(ir, model(undefined), undefined, undefined, undefined);
    expect(sent[0].messages.slice(1).some((entry) => entry.role === 'system')).toBe(true);

    // Knob on: the same request folds into the leading prompt instead.
    await provider.createCompletion(ir, model({ foldMidConversationSystem: true }), undefined, undefined, undefined);
    const folded = sent[1].messages;
    expect(folded.slice(1).some((entry) => entry.role === 'system')).toBe(false);
    expect(String(folded[0].content)).toContain('turn-scoped rule');
  });

});
