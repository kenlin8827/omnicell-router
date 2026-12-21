import { describe, expect, test } from 'bun:test';
import { irToChatRequest } from '../../src/ir/adapters/openai-chat.js';
import { TOOL_RESULT_ERROR_MARKER } from '../../src/ir/adapters/tool-error.js';
import { IrUnsupportedError } from '../../src/ir/errors.js';
import { withDialContext } from '../../src/ir/validate.js';
import { toPluginChatRequest, createPluginProvider } from '../../src/providers/executors/plugin-adapter.js';
import type { ModelServicePlugin } from '../../src/plugins/types.js';
import type { ModelRegistration } from '../../src/config/types.js';
import { pickDialWire } from '../../src/providers/dial-wire.js';
import type { CanonicalRequest } from '../../src/ir/types.js';

function request(extra: Partial<CanonicalRequest> = {}): CanonicalRequest {
  return {
    model: 'auto',
    stream: false,
    input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    ...extra,
  };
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
