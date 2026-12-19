import { describe, expect, test } from 'bun:test';
import {
  degradePortableChatTools,
  droppedPortableChatTools,
} from '../../src/ir/portable-chat-compat.js';
import type { CanonicalRequest, ToolDef } from '../../src/ir/types.js';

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
