import { describe, expect, test } from 'bun:test';
import {
  stripSignedOutputItemsForChat,
  stripSignedResponseForChat,
  degradePortableChatTools,
  droppedPortableChatTools,
} from '../../src/ir/portable-chat-compat.js';
import type { CanonicalRequest, CanonicalResponse, OutputItem, ToolDef } from '../../src/ir/types.js';

function request(overrides: Partial<CanonicalRequest> = {}): CanonicalRequest {
  return {
    model: 'm',
    stream: false,
    input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    ...overrides,
  };
}

const fnTool: ToolDef = {
  type: 'function',
  function: { name: 'exec_command', parameters: { type: 'object', properties: {} } },
};
const customTool: ToolDef = { type: 'custom', name: 'apply_patch', format: { type: 'text' } };
const builtinTool: ToolDef = { type: 'builtin', kind: 'web_search' };

describe('portable Chat tool-definition degradation', () => {
  test('keeps function tools and reports each dropped builtin/custom definition', () => {
    const ir = request({ tools: [fnTool, customTool, builtinTool] });
    const degraded = degradePortableChatTools(ir);

    expect(degraded.request.tools).toEqual([fnTool]);
    expect(degraded.dropped).toEqual([
      { type: 'custom', name: 'apply_patch' },
      { type: 'builtin', name: 'web_search' },
    ]);
    // The canonical request is never mutated.
    expect(ir.tools).toEqual([fnTool, customTool, builtinTool]);
  });

  test('reports no degradation when every tool is a function tool', () => {
    const ir = request({ tools: [fnTool] });
    const degraded = degradePortableChatTools(ir);
    expect(degraded.request).toBe(ir);
    expect(degraded.dropped).toEqual([]);
  });

  test('degrades a forced custom choice and drops a choice left without tools', () => {
    const forced = degradePortableChatTools(
      request({ tools: [fnTool, customTool], toolChoice: { type: 'custom', name: 'apply_patch' } }),
    );
    expect(forced.request.tools).toEqual([fnTool]);
    expect(forced.request.toolChoice).toBeUndefined();

    const noToolsLeft = degradePortableChatTools(
      request({ tools: [customTool, builtinTool], toolChoice: { type: 'required' } }),
    );
    expect(noToolsLeft.request.tools).toBeUndefined();
    expect(noToolsLeft.request.toolChoice).toBeUndefined();
  });

  test('filters dropped custom entries from allowed_tools', () => {
    const degraded = degradePortableChatTools(
      request({
        tools: [fnTool, customTool],
        toolChoice: {
          type: 'allowed',
          mode: 'auto',
          tools: [
            { type: 'function', name: 'exec_command' },
            { type: 'custom', name: 'apply_patch' },
          ],
        },
      }),
    );
    expect(degraded.request.toolChoice).toEqual({
      type: 'allowed',
      mode: 'auto',
      tools: [{ type: 'function', name: 'exec_command' }],
    });
  });

  test('reports the names and kinds the served wire cannot express', () => {
    const ir = request({ tools: [fnTool, customTool, builtinTool] });
    expect(droppedPortableChatTools(ir, 'openai-chat')).toEqual([
      { type: 'custom', name: 'apply_patch' },
      { type: 'builtin', name: 'web_search' },
    ]);
    expect(droppedPortableChatTools(ir, 'openai-responses')).toEqual([]);
    expect(droppedPortableChatTools(request({ tools: [fnTool] }), 'openai-chat')).toEqual([]);
  });
});

describe('chat output-direction signed-item stripping (ADR-0033 amendment)', () => {
  const message: OutputItem = { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }] };

  test('strips opaque fields, keeps every renderable part, counts each item', () => {
    const items: OutputItem[] = [
      { type: 'reasoning', text: 'because', signature: 'sig', summary: ['s1'] },
      { type: 'reasoning', encrypted: 'blob' },
      { type: 'tool_call', id: 'c1', name: 'exec', arguments: '{}', signature: 'sig' },
      message,
    ];
    const { items: out, stripped } = stripSignedOutputItemsForChat(items);

    expect(stripped).toBe(3);
    // Text/summary keep flowing; the signed tool call keeps name and arguments
    // on a COPY (the canonical item is never mutated).
    expect(out[0]).toEqual({ type: 'reasoning', text: 'because', summary: ['s1'] });
    expect(out[1]).toEqual({ type: 'tool_call', id: 'c1', name: 'exec', arguments: '{}' });
    expect((out[1] as { signature?: string }).signature).toBeUndefined();
    expect(out[2]).toBe(message);
    // Canonical items are never mutated.
    expect(items[0]).toMatchObject({ signature: 'sig' });
    expect(items[1]).toMatchObject({ encrypted: 'blob' });
    expect(items[2]).toMatchObject({ signature: 'sig' });
  });

  test('returns the SAME array reference when nothing was stripped', () => {
    const items: OutputItem[] = [message];
    const r = stripSignedOutputItemsForChat(items);
    expect(r.stripped).toBe(0);
    expect(r.items).toBe(items);
  });

  test('lifts onto a whole response across primary output AND candidates', () => {
    const response: CanonicalResponse = {
      id: 'r1', createdAt: 1, model: 'm', status: 'completed', reason: 'stop',
      output: [{ type: 'reasoning', text: 't', encrypted: 'blob' }, message],
      candidates: [
        { index: 0, status: 'completed', output: [{ type: 'tool_call', id: 'c1', name: 'a', arguments: '', signature: 'sig' }] },
        { index: 1, status: 'completed', output: [message] },
      ],
    };
    const stripped = stripSignedResponseForChat(response);

    expect(stripped.stripped).toBe(2);
    expect(stripped.response.output[0]).toEqual({ type: 'reasoning', text: 't' });
    expect((stripped.response.candidates![0]!.output[0] as { signature?: string }).signature).toBeUndefined();
    // Untouched candidates keep their object identity (shallow copies only).
    expect(stripped.response.candidates![1]).toBe(response.candidates![1]);
    expect(response.output[0]).toMatchObject({ encrypted: 'blob' });
  });

  test('a clean response is passed through by identity', () => {
    const response: CanonicalResponse = {
      id: 'r1', createdAt: 1, model: 'm', status: 'completed', reason: 'stop',
      output: [message],
    };
    const r = stripSignedResponseForChat(response);
    expect(r.stripped).toBe(0);
    expect(r.response).toBe(response);
  });
});
