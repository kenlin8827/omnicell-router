import { describe, expect, test } from 'bun:test';
import {
  stripSignedOutputItemsForChat,
  stripSignedResponseForChat,
  degradePortableChatTools,
  droppedPortableChatTools,
  degradePortableChatRequest,
  foldedReasoningSummaries,
  foldReasoningSummaryResponse,
  foldReasoningSummaryEvent,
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

  test('strips target-native content-part signatures without mutating the item', () => {
    const signed: OutputItem = {
      ...message,
      content: [{ type: 'text', text: 'answer', signature: 'gemini-part-sig' }],
    };
    const { items: out, stripped } = stripSignedOutputItemsForChat([signed]);

    expect(stripped).toBe(1);
    expect(out[0]).toEqual({
      ...message,
      content: [{ type: 'text', text: 'answer' }],
    });
    expect(signed.type === 'message' ? signed.content[0] : undefined)
      .toMatchObject({ signature: 'gemini-part-sig' });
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

describe('portable Chat request projection (ADR-0033 amendment)', () => {
  test('folds reasoning summary[] into the item text, drops Responses-only controls and unportable tools', () => {
    const ir = request({
      input: [
        { type: 'reasoning', text: 'plan', summary: ['headline', 'detail'] },
        { type: 'reasoning', summary: ['only-summary'] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] },
      ],
      include: ['reasoning.encrypted_content'],
      text: { format: { type: 'text' }, verbosity: 'high' },
      reasoning: { effort: 'high', summary: 'auto', include: ['reasoning.encrypted_content'] },
      tools: [fnTool, customTool],
    });
    const projection = degradePortableChatRequest(ir);

    expect(projection.foldedReasoningSummaries).toBe(2);
    expect(projection.droppedControls).toEqual([
      'include',
      'text.verbosity',
      'reasoning.summary',
      'reasoning.include',
    ]);
    expect(projection.dropped).toEqual([{ type: 'custom', name: 'apply_patch' }]);
    expect(projection.request.input[0]).toEqual({ type: 'reasoning', text: 'plan\nheadline\ndetail' });
    expect(projection.request.input[1]).toEqual({ type: 'reasoning', text: 'only-summary' });
    expect(projection.request.include).toBeUndefined();
    expect(projection.request.text).toEqual({ format: { type: 'text' } });
    expect(projection.request.reasoning).toEqual({ effort: 'high' });
    expect(projection.request.tools).toEqual([fnTool]);
    // Canonical request is never mutated.
    expect((ir.input[0] as { summary?: string[] }).summary).toEqual(['headline', 'detail']);
    expect(ir.include).toEqual(['reasoning.encrypted_content']);
    expect(ir.reasoning?.summary).toBe('auto');
  });

  test('returns the request by identity when nothing needed folding or dropping', () => {
    const ir = request({ reasoning: { effort: 'high' } });
    const projection = degradePortableChatRequest(ir);
    expect(projection.request).toBe(ir);
    expect(projection.foldedReasoningSummaries).toBe(0);
    expect(projection.droppedControls).toEqual([]);
  });

  test('a wire with reasoningSummary counts nothing to fold', () => {
    const ir = request({ input: [{ type: 'reasoning', summary: ['s'] }] });
    expect(foldedReasoningSummaries(ir, 'openai-responses')).toBe(0);
    expect(foldedReasoningSummaries(ir, 'openai-chat')).toBe(1);
  });

  test('drops Gemini includeThoughts on foreign wires but keeps other Gemini controls for the strict gate', () => {
    const settings = [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_LOW_AND_ABOVE' }];
    const ir = request({
      vendor: { 'google-gemini': { includeThoughts: true, safetySettings: settings } },
    });
    for (const protocol of ['openai-chat', 'anthropic-messages', 'openai-responses']) {
      const projection = degradePortableChatRequest(ir, protocol);
      expect(projection.droppedControls).toEqual(['gemini.include_thoughts']);
      expect(projection.request.vendor).toEqual({ 'google-gemini': { safetySettings: settings } });
    }
    const onlyThoughts = request({ vendor: { 'google-gemini': { includeThoughts: false } } });
    expect(degradePortableChatRequest(onlyThoughts, 'openai-chat').request.vendor).toBeUndefined();
    expect((ir.vendor!['google-gemini'] as { includeThoughts?: boolean }).includeThoughts).toBe(true);
    const native = degradePortableChatRequest(ir, 'google-gemini');
    expect(native.request).toBe(ir);
    expect(native.droppedControls).toEqual([]);
  });

  test('keeps Responses-native controls and tool kinds when projecting onto openai-responses', () => {
    const ir = request({
      include: ['reasoning.encrypted_content'],
      text: { format: { type: 'text' }, verbosity: 'high' },
      reasoning: { effort: 'high', summary: 'auto', include: ['reasoning.encrypted_content'] },
      tools: [fnTool, customTool, builtinTool],
      vendor: { 'google-gemini': { includeThoughts: true } },
    });
    const projection = degradePortableChatRequest(ir, 'openai-responses');
    expect(projection.droppedControls).toEqual(['gemini.include_thoughts']);
    expect(projection.dropped).toEqual([]);
    expect(projection.foldedReasoningSummaries).toBe(0);
    expect(projection.request.include).toEqual(['reasoning.encrypted_content']);
    expect(projection.request.text).toEqual({ format: { type: 'text' }, verbosity: 'high' });
    expect(projection.request.reasoning).toEqual({
      effort: 'high', summary: 'auto', include: ['reasoning.encrypted_content'],
    });
    expect(projection.request.tools).toEqual([fnTool, customTool, builtinTool]);
  });
});

describe('reasoning summary folding on the output direction', () => {
  const answer: OutputItem = { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] };
  const response = (): CanonicalResponse => ({
    id: 'r1', createdAt: 1, model: 'm', status: 'completed', reason: 'stop',
    output: [
      { type: 'reasoning', text: 't', summary: ['head', 'body'], signature: 'sig' },
      answer,
    ],
  });

  test('folds output items (primary + candidates), keeping signatures for the later strip', () => {
    const r = response();
    r.candidates = [{ index: 0, status: 'completed', output: [{ type: 'reasoning', summary: ['cand'] }] }];
    const folded = foldReasoningSummaryResponse(r);
    expect(folded.response.output[0]).toEqual({ type: 'reasoning', text: 't\nhead\nbody', signature: 'sig' });
    expect(folded.response.candidates![0]!.output[0]).toEqual({ type: 'reasoning', text: 'cand' });
    expect(folded.response.output[1]).toBe(answer);
    expect(folded.response).not.toBe(r);
    expect((r.output[0] as { summary?: string[] }).summary).toEqual(['head', 'body']);
  });

  test('a response with no summary is passed through by identity', () => {
    const clean: CanonicalResponse = {
      id: 'r1', createdAt: 1, model: 'm', status: 'completed', reason: 'stop',
      output: [answer],
    };
    expect(foldReasoningSummaryResponse(clean).response).toBe(clean);
  });

  test('summary stream events fold into reasoning deltas and part markers disappear', () => {
    expect(foldReasoningSummaryEvent({ type: 'response.reasoning_summary.delta', index: 0, summaryIndex: 0, text: 'h' }))
      .toEqual({ type: 'response.reasoning.delta', index: 0, text: 'h' });
    expect(foldReasoningSummaryEvent({ type: 'response.reasoning_summary_part.added', index: 0, summaryIndex: 0 }))
      .toBeNull();
    expect(foldReasoningSummaryEvent({ type: 'response.reasoning_summary_part.added', index: 2, summaryIndex: 1 }))
      .toEqual({ type: 'response.reasoning.delta', index: 2, text: '\n' });
    expect(foldReasoningSummaryEvent({ type: 'response.reasoning_summary.done', index: 0, summaryIndex: 0, text: 'h' }))
      .toBeNull();
    expect(foldReasoningSummaryEvent({
      type: 'response.output_item.done',
      index: 0,
      item: { type: 'reasoning', text: '', summary: ['h'] },
    })).toEqual({ type: 'response.output_item.done', index: 0, item: { type: 'reasoning', text: 'h' } });
    const clean = { type: 'response.output_text.delta', index: 0, text: 'x' } as const;
    expect(foldReasoningSummaryEvent(clean)).toBe(clean);
  });
});
