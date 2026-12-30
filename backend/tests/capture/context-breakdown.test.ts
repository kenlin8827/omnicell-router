import { describe, it, expect } from 'bun:test';
import {
  CONTEXT_CATEGORY_ORDER,
  UNKNOWN_TOOL_NAME,
  contextBreakdownOf,
  sessionContextBreakdownOf,
  sessionContextCountsOf,
} from '../../src/snapshot/context-breakdown.js';
import type { SnapshotRequestView } from '../../src/snapshot/types.js';

function sampleRequest(): SnapshotRequestView {
  return {
    model: 'test/model',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'system', content: [{ type: 'text', text: 'rule' }] },
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { type: 'message', role: 'user', content: [{ type: 'text', text: '看' }] },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'text', text: 'img' },
          { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'ocr-snapshot-media:abc.png' } },
        ],
      },
      { type: 'message', role: 'developer', content: [{ type: 'text', text: 'dev' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { type: 'reasoning', text: 'think', summary: ['sum'], signature: 'sig' },
      { type: 'tool_call', id: 'c1', callId: 'c1', name: 'read', arguments: '{"p":1}' },
      { type: 'tool_call', id: 'c2', callId: 'c2', name: 'bash', arguments: '{}' },
      { type: 'tool_result', callId: 'c1', content: [{ type: 'text', text: 'ABCD' }] },
      { type: 'tool_result', callId: 'c2', content: [{ type: 'text', text: 'EFGHIJ' }] },
      { type: 'tool_result', callId: 'missing', content: [{ type: 'text', text: 'zz' }] },
      { type: 'compaction', encrypted_content: 'blob', payload: { a: 1 } },
    ],
    tools: [
      { type: 'function', function: { name: 'read', description: 'read a file' } },
      { type: 'custom', name: 'grammar_tool' },
      { type: 'builtin', kind: 'web_search' },
    ],
  };
}

describe('context breakdown', () => {
  it('classifies canonical items into structural sections and keeps zero rows', () => {
    const breakdown = contextBreakdownOf(sampleRequest());
    expect(breakdown.categories.map((c) => c.key)).toEqual([...CONTEXT_CATEGORY_ORDER]);

    const byKey = new Map(breakdown.categories.map((c) => [c.key, c]));
    // instructions (3) + system message (4)
    expect(byKey.get('system')).toMatchObject({ bytes: 7, items: 2 });
    // user 'hi' (2) + CJK '看' (3 UTF-8 bytes) + image message text 'img' (3) + developer 'dev' (3)
    expect(byKey.get('userMessages')).toMatchObject({ bytes: 2 + 3 + 3 + 3, items: 4 });
    expect(byKey.get('assistantMessages')).toMatchObject({ bytes: 2, items: 1 });
    // reasoning text + summary text; the opaque signature is not counted
    expect(byKey.get('thinking')).toMatchObject({ bytes: 5 + 3, items: 1 });
    expect(byKey.get('toolCalls')).toMatchObject({
      bytes: 'read'.length + '{"p":1}'.length + 'bash'.length + '{}'.length,
      items: 2,
    });

    const results = byKey.get('toolResults');
    expect(results).toMatchObject({ bytes: 4 + 6 + 2, items: 3 });
    expect(results?.children?.map((c) => [c.key, c.bytes, c.items])).toEqual([
      ['bash', 6, 1],
      ['read', 4, 1],
      [UNKNOWN_TOOL_NAME, 2, 1],
    ]);

    const tools = byKey.get('tools');
    expect(tools?.items).toBe(3);
    expect(tools?.children?.map((c) => c.key)).toEqual(['function', 'custom', 'builtin']);

    const other = byKey.get('other');
    expect(other?.items).toBe(1);
    expect(other?.bytes).toBe(Buffer.byteLength(JSON.stringify(sampleRequest().input[12]), 'utf8'));

    // The image part is counted, never byte-estimated.
    expect(breakdown.mediaParts).toBe(1);

    const totalBytes = breakdown.categories.reduce((sum, c) => sum + c.bytes, 0);
    expect(breakdown.estimatedTokens).toBe(Math.round(totalBytes / 3.6));
  });

  it('reports provider usage against the served model window', () => {
    const request = sampleRequest();
    const base = {
      requestId: 'req_1',
      turnIndex: 2,
      timestamp: 1000,
      model: 'test/model',
      request,
      usedTokens: 98000,
      windowTokens: 200000,
      compressed: false,
      compactionCount: 2,
      gatewayCompression: {
        compressedTurns: 3,
        rtkTurns: 3,
        headroomTurns: 2,
        cavemanTurns: 1,
        skippedTurns: 0,
      },
    };
    const full = sessionContextBreakdownOf(base);
    expect(full.usedPercent).toBe(49);
    expect(full.freeTokens).toBe(102000);
    expect(full.compressed).toBe(false);
    expect(full.compactionCount).toBe(2);
    expect(full.gatewayCompression.compressedTurns).toBe(3);

    const unknownWindow = sessionContextBreakdownOf({ ...base, windowTokens: null });
    expect(unknownWindow.windowTokens).toBeNull();
    expect(unknownWindow.usedPercent).toBeNull();
    expect(unknownWindow.freeTokens).toBeNull();

    const missingUsage = sessionContextBreakdownOf({ ...base, usedTokens: null });
    expect(missingUsage.usedTokens).toBeNull();
    expect(missingUsage.usedPercent).toBeNull();
    expect(missingUsage.freeTokens).toBeNull();
  });

  it('counts client context compactions and applied gateway compression stages', () => {
    const counts = sessionContextCountsOf([
      { turnDecision: 'new_prompt', request: {} },
      { turnDecision: 'compaction_handover', request: {} },
      { turnDecision: 'ambiguous_compaction', request: {} },
      // Skip-only: headroom failed open and no stage applied — not a compression.
      { turnDecision: 'continuation', request: { compression: { headroomSkippedReason: 'opaque context' } } },
      { turnDecision: 'continuation', request: { compression: { rtk: { bytesBefore: 10, bytesAfter: 4, hits: 1, kinds: ['x'] } } } },
      {
        turnDecision: 'new_prompt',
        request: {
          compression: {
            rtk: { bytesBefore: 10, bytesAfter: 4, hits: 1, kinds: ['x'] },
            headroom: { tokensBefore: 100, tokensAfter: 40, tokensSaved: 60, sessionReplayed: false },
            caveman: { level: 'full' },
          },
        },
      },
    ]);
    expect(counts.compactionCount).toBe(2);
    expect(counts.gatewayCompression).toEqual({
      compressedTurns: 2,
      rtkTurns: 2,
      headroomTurns: 1,
      cavemanTurns: 1,
      skippedTurns: 1,
    });
  });
});
