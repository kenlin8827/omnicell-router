import { describe, expect, test } from 'bun:test';
import { irToChatRequest } from '../../src/ir/adapters/openai-chat.js';
import { TOOL_RESULT_ERROR_MARKER } from '../../src/ir/adapters/tool-error.js';
import { IrUnsupportedError } from '../../src/ir/errors.js';
import { withDialContext } from '../../src/ir/validate.js';
import { toPluginChatRequest } from '../../src/providers/executors/plugin-adapter.js';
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
      tools: [{ type: 'custom', name: 'apply_patch', description: 'patch', format: { type: 'text' } }],
    });
    expect(() => irToChatRequest(toPluginChatRequest(ir), 'upstream')).toThrow(/custom tools/);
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

  test('error-marker traffic still escalates to the lossless field carrier', () => {
    const errIr = request({
      input: [
        { type: 'tool_call', id: 'fc_1', callId: 'call_1', name: 'ls', arguments: '{}' },
        { type: 'tool_result', callId: 'call_1', isError: true, content: [{ type: 'text', text: 'boom' }] },
      ],
    });
    // Field-first escalation beats declaration order when the request
    // replays a failed tool result...
    expect(pickDialWire(['openai-chat', 'anthropic-messages'], undefined, errIr)).toBe('anthropic-messages');
    // ...but a wire the client explicitly named still wins (inbound match).
    expect(pickDialWire(['openai-chat', 'anthropic-messages'], 'openai-chat', errIr)).toBe('openai-chat');
    // A request WITHOUT an error marker keeps pure declaration order.
    expect(pickDialWire(['openai-chat', 'anthropic-messages'], undefined, request())).toBe('openai-chat');
  });

  test('a field wire that cannot admit the request degrades to the inband wire, never refuses', () => {
    const ir = request({
      n: 2, // Chat carries multiple candidates; Anthropic does not.
      input: [
        { type: 'tool_call', id: 'fc_1', callId: 'call_1', name: 'ls', arguments: '{}' },
        { type: 'tool_result', callId: 'call_1', isError: true, content: [{ type: 'text', text: 'boom' }] },
      ],
    });
    // The field scan tries anthropic-messages first and fails admits
    // (candidates); the declaration-order pass then lands on the inband
    // chat wire instead of surfacing a tool_result_error refusal.
    expect(pickDialWire(['anthropic-messages', 'openai-chat'], undefined, ir)).toBe('openai-chat');
  });

});
