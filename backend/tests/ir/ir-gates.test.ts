import { describe, expect, test } from 'bun:test';
import type { ModelRegistration } from '../../src/config/types.js';
import {
  anthropicRequestToIR,
  anthropicResponseToIR,
  canonicalToAnthropicPayload,
  canonicalToAnthropicResponse,
} from '../../src/ir/adapters/anthropic-messages.js';
import { AnthropicMessagesStreamDecoder } from '../../src/ir/adapters/anthropic-messages-stream.js';
import { irToChatRequest, irToChatResponse } from '../../src/ir/adapters/openai-chat.js';
import { degradedToolResultParts, TOOL_RESULT_ERROR_MARKER } from '../../src/ir/adapters/tool-error.js';
import { canonicalToGooglePayload, googleResponseToIR } from '../../src/ir/adapters/google-gemini.js';
import { GoogleGeminiStreamDecoder } from '../../src/ir/adapters/google-gemini-stream.js';
import {
  canonicalToResponsesPayload,
  responsesIncompleteReason,
  responsesResponseToIR,
} from '../../src/ir/adapters/openai-responses.js';
import { canonicalToResponsesObject } from '../../src/ir/adapters/openai-responses-output.js';
import { IrUnsupportedError } from '../../src/ir/errors.js';
import { canonicalResponseToEvents } from '../../src/ir/stream.js';
import { ChatEventEncoder } from '../../src/ir/adapters/openai-chat-stream.js';
import { assertCanonicalRequestSupported, assertCanonicalResponseSupported, assertCanonicalStreamEventSupported, withDialContext } from '../../src/ir/validate.js';
import type { CanonicalRequest, CanonicalResponse } from '../../src/ir/types.js';

const model = { id: 'm', upstreamModel: 'upstream' } as ModelRegistration;
const input: CanonicalRequest['input'] = [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }];

function request(extra: Partial<CanonicalRequest> = {}): CanonicalRequest {
  return { model: 'auto', stream: false, input, ...extra };
}

function response(output: CanonicalResponse['output']): CanonicalResponse {
  return { status: 'completed', output, usage: { inputTokens: 1, outputTokens: 1 } };
}

describe('IR fail-visible request gates', () => {
  test('chat-family rejects custom and builtin tools with Responses-upstream guidance', () => {
    const custom = request({
      tools: [{ type: 'custom', name: 'apply_patch', description: 'patch', format: { type: 'text' } }],
    });
    expect(() => assertCanonicalRequestSupported(custom, 'openai-chat')).toThrow(
      /Unsupported on outbound protocol 'openai-chat': custom tools/,
    );
    expect(() => assertCanonicalRequestSupported(custom, 'openai-chat')).toThrow(/openai-responses/);
    expect(() => assertCanonicalRequestSupported(custom, 'openai-chat')).toThrow(/Portable openai-chat/);
    expect(() => irToChatRequest(custom, 'upstream')).toThrow(/openai-responses/);

    const builtin = request({
      tools: [{ type: 'builtin', kind: 'web_search_preview', config: {} }],
    });
    expect(() => assertCanonicalRequestSupported(builtin, 'openai-chat')).toThrow(/builtin\/hosted/);
    expect(() => assertCanonicalRequestSupported(builtin, 'openai-chat')).toThrow(/openai-responses/);

    // Non-chat protocols name the feature + the same Responses / protocols[] hint.
    expect(() => assertCanonicalRequestSupported(custom, 'google-gemini')).toThrow(
      /Unsupported on outbound protocol 'google-gemini': custom tools/,
    );
    expect(() => assertCanonicalRequestSupported(custom, 'google-gemini')).toThrow(/openai-responses/);

    // Dial wrap (registry.execute) layers model id + declared protocols[] onto the gate.
    try {
      assertCanonicalRequestSupported(custom, 'anthropic-messages');
      expect.unreachable('expected IrUnsupportedError');
    } catch (err) {
      expect(err).toBeInstanceOf(IrUnsupportedError);
      const wrapped = withDialContext(err as IrUnsupportedError, {
        modelId: 'minimax/m2',
        dialWire: 'anthropic-messages',
        protocols: ['anthropic-messages'],
      });
      expect(wrapped.message).toMatch(/Request for model 'minimax\/m2'/);
      expect(wrapped.message).toMatch(/declared protocols: anthropic-messages/);
      expect(wrapped.message).toMatch(/custom tools/);
      expect(wrapped.message).toMatch(/openai-responses/);
      expect(wrapped.code).toBe('tool_type');
      expect(wrapped.protocol).toBe('anthropic-messages');
    }
  });

  test('portable protocols refuse a reasoning item summary; Responses replays it', () => {
    const withSummary = request({
      input: [
        { type: 'reasoning', id: 'rs_1', text: 'think', summary: ['short', 'detailed'] },
        ...input,
      ],
    });
    // The PORTABLE chat wire and the signed-thinking carriers have no request
    // field for a summary replay; only Responses owns one.
    for (const wire of ['openai-chat', 'anthropic-messages', 'google-gemini'] as const) {
      expect(() => assertCanonicalRequestSupported(withSummary, wire))
        .toThrow(/Structured reasoning summaries/);
    }
    expect(() => assertCanonicalRequestSupported(withSummary, 'openai-responses')).not.toThrow();
    // The summary CONTROL, its event stream and every outbound summary stay
    // refused on the chat carrier.
    expect(() => assertCanonicalRequestSupported(request({ reasoning: { summary: 'auto' } }), 'openai-chat'))
      .toThrow(/Reasoning summaries/);
    expect(() => assertCanonicalStreamEventSupported(
      { type: 'response.reasoning_summary.delta', index: 0, summaryIndex: 0, text: 's' }, 'openai-chat',
    )).toThrow(/Streaming structured reasoning summaries/);
    expect(() => assertCanonicalResponseSupported(
      response([{ type: 'reasoning', id: 'rs_1', text: 't', summary: ['s'] }]), 'openai-chat',
    )).toThrow(/Structured reasoning summaries/);
  });

  test('emits Responses logprobs controls and rejects fields with no faithful target', () => {
    const payload = canonicalToResponsesPayload(request({ logprobs: true, topLogprobs: 4 }), model);
    expect(payload.top_logprobs).toBe(4);
    expect(payload.include).toContain('message.output_text.logprobs');
    expect(() => canonicalToResponsesPayload(request({ logitBias: { 1: -1 } }), model)).toThrow(IrUnsupportedError);
    expect(() => canonicalToGooglePayload(request({ include: ['message.output_text.logprobs'] }), model)).toThrow(/include/);
    expect(() => irToChatRequest(request({ include: [] }), 'upstream')).toThrow(/include/);
  });

  test('tool-result errors: Anthropic field, chat/gemini in-band, Responses refused', () => {
    const toolCall: CanonicalRequest['input'] = [
      { type: 'tool_call', id: 'fc_1', callId: 'call_1', name: 'ls', arguments: '{}' },
    ];
    const toolInput: CanonicalRequest['input'] = [
      ...toolCall,
      { type: 'tool_result', callId: 'call_1', isError: true, content: [{ type: 'text', text: 'failed' }] },
    ];
    const anthropic = canonicalToAnthropicPayload(request({ input: toolInput }), model);
    expect(anthropic.messages.at(-1)!.content[0]).toMatchObject({ is_error: true });

    // 'inband' tier: the chat wire re-encodes the status into the rendered
    // tool text with the single-sourced marker (tool-error.ts).
    const chat = irToChatRequest(request({ input: toolInput }), 'upstream');
    expect(chat.messages.at(-1)).toMatchObject({
      role: 'tool',
      tool_call_id: 'call_1',
      content: `${TOOL_RESULT_ERROR_MARKER}failed`,
    });
    // A successful result renders byte-identical to the pre-tier wire.
    const okChat = irToChatRequest(request({
      input: [...toolCall, { type: 'tool_result', callId: 'call_1', content: [{ type: 'text', text: 'failed' }] }],
    }), 'upstream');
    expect(okChat.messages.at(-1)).toMatchObject({ role: 'tool', content: 'failed' });

    // Multi-part content joins under one marker; the cache breakpoint rides
    // the MESSAGE (cache_control), so the prefix never displaces it.
    const multipart = irToChatRequest(request({
      input: [
        ...toolCall,
        {
          type: 'tool_result', callId: 'call_1', isError: true,
          content: [
            { type: 'text', text: 'part one', cache: { type: 'ephemeral' } },
            { type: 'text', text: 'part two' },
          ],
        },
      ],
    }), 'upstream');
    expect(multipart.messages.at(-1)).toMatchObject({
      role: 'tool',
      content: `${TOOL_RESULT_ERROR_MARKER}part one\n\npart two`,
      cache_control: { type: 'ephemeral' },
    });

    // Gemini renders an error-shaped functionResponse, never the {result:'ok'} fallback.
    const gemini = canonicalToGooglePayload(request({ input: toolInput }), model);
    const parts = gemini.contents.at(-1)!.parts as Array<{ functionResponse?: { name: string; response: Record<string, unknown> } }>;
    expect(parts[0]!.functionResponse).toMatchObject({ name: 'ls', response: { error: 'failed' } });

    // Responses has neither a lossless field nor a vendor convention, so it re-encodes
    // in band like the chat wires (ADR-0054 §1 retired `tool_result_error`).
    const responses = canonicalToResponsesPayload(request({ input: toolInput }), model) as unknown as {
      input: Array<Record<string, unknown>>;
    };
    const toolOutput = responses.input.find((item) => item.type === 'function_call_output');
    expect(toolOutput?.output).toBe(`${TOOL_RESULT_ERROR_MARKER}failed`);

    const cached: CanonicalRequest['input'] = [{
      type: 'message', role: 'user', content: [{ type: 'text', text: 'x', cache: { raw: { mode: 'explicit' } } }],
    }];
    expect(() => canonicalToAnthropicPayload(request({ input: cached }), model)).toThrow(/Foreign raw cache breakpoints/);
  });

  test('tool-result media degrades per part kind on text-only slots and passes natively elsewhere (ADR-0054 §4)', () => {
    const chatInput: CanonicalRequest['input'] = [
      { type: 'tool_call', id: 'fc_1', callId: 'call_1', name: 'shot', arguments: '{}' },
      {
        type: 'tool_result', callId: 'call_1',
        content: [
          { type: 'text', text: 'see attached' },
          { type: 'image', source: { kind: 'url', url: 'https://x.test/s.png' } },
        ],
      },
    ];
    const chat = irToChatRequest(request({ input: chatInput }), 'upstream');
    expect(chat.messages.at(-1)).toMatchObject({
      role: 'tool',
      tool_call_id: 'call_1',
      content: 'see attached\n\n[image omitted]',
    });

    // Gemini admits image AND file parts on the wire; its functionResponse slot is
    // text/JSON only, so each non-text part degrades to a kind-named placeholder.
    const geminiInput: CanonicalRequest['input'] = [
      { type: 'tool_call', id: 'fc_1', callId: 'call_1', name: 'shot', arguments: '{}' },
      {
        type: 'tool_result', callId: 'call_1',
        content: [
          { type: 'text', text: 'see attached' },
          { type: 'image', source: { kind: 'url', url: 'https://x.test/s.png' } },
          { type: 'file', source: { kind: 'base64', mediaType: 'application/pdf', data: 'AA==' } },
        ],
      },
    ];
    const gemini = canonicalToGooglePayload(request({ input: geminiInput }), model);
    const parts = gemini.contents.at(-1)!.parts as Array<{ functionResponse?: { name: string; response: Record<string, unknown> } }>;
    expect(parts[0]!.functionResponse).toEqual({
      name: 'shot',
      response: { result: 'see attached\n[image omitted]\n[file omitted]' },
    });
    const geminiFailed = canonicalToGooglePayload(request({
      input: [
        geminiInput[0]!,
        {
          type: 'tool_result', callId: 'call_1', isError: true,
          content: [
            { type: 'text', text: 'see attached' },
            { type: 'image', source: { kind: 'url', url: 'https://x.test/s.png' } },
          ],
        },
      ],
    }), model);
    const failedParts = geminiFailed.contents.at(-1)!.parts as Array<{ functionResponse?: { response: Record<string, unknown> } }>;
    expect(failedParts[0]!.functionResponse!.response).toEqual({ error: 'see attached\n[image omitted]' });

    // Native slots carry the non-text parts unchanged.
    const nativeInput: CanonicalRequest['input'] = [
      { type: 'tool_call', id: 'fc_1', callId: 'call_1', name: 'shot', arguments: '{}' },
      {
        type: 'tool_result', callId: 'call_1',
        content: [
          { type: 'text', text: 'see attached' },
          { type: 'image', source: { kind: 'url', url: 'https://x.test/s.png' } },
          { type: 'file', source: { kind: 'base64', mediaType: 'application/pdf', data: 'AA==' } },
        ],
      },
    ];
    const anthropic = canonicalToAnthropicPayload(request({ input: nativeInput }), model);
    const anthropicContent = JSON.stringify(anthropic.messages.at(-1)!.content);
    expect(anthropicContent).toContain('"type":"image"');
    expect(anthropicContent).toContain('"type":"document"');
    const responses = canonicalToResponsesPayload(request({ input: nativeInput }), model) as unknown as {
      input: Array<{ type?: string; output?: unknown }>;
    };
    const output = JSON.stringify(responses.input.find((item) => item.type === 'function_call_output')?.output);
    expect(output).toContain('input_image');
    expect(output).toContain('input_file');

    // The trace counter mirrors the encoder: text-only slots count, native slots stay zero.
    expect(degradedToolResultParts(request({ input: chatInput }), 'openai-chat')).toBe(1);
    expect(degradedToolResultParts(request({ input: geminiInput }), 'google-gemini')).toBe(2);
    expect(degradedToolResultParts(request({ input: nativeInput }), 'anthropic-messages')).toBe(0);
    expect(degradedToolResultParts(request({ input: nativeInput }), 'openai-responses')).toBe(0);
  });

  test('Anthropic-protocol tool_result media degrades on text-only egress and passes natively on native egress (ADR-0054 §4)', () => {
    // The 2026-12-15 production 400s arrived on the ANTHROPIC protocol: a `/v1/messages`
    // tool_result carrying an image (and, for a PDF read, a document block) routed to a
    // text-only outbound wire. The inbound adapter turns those into IR image/file parts.
    const ir = anthropicRequestToIR({
      model: 'auto', max_tokens: 64,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'inspect the attachment' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'read_files', input: {} }] },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [
              { type: 'text', text: 'see attached' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
              { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } },
            ],
          }],
        },
      ],
    });
    const result = ir.input.find((item) => item.type === 'tool_result');
    expect(result?.type === 'tool_result' && result.content.map((p) => p.type)).toEqual(['text', 'image', 'file']);

    // Slot-scoped gate: a text-only tool-result slot admits EVERY non-text part, even a kind
    // the wire's `parts` table lacks (`file` on chat) — the encoder replaces it wholesale.
    expect(() => assertCanonicalRequestSupported(ir, 'openai-chat')).not.toThrow();
    expect(() => assertCanonicalRequestSupported(ir, 'google-gemini')).not.toThrow();
    const chat = irToChatRequest(ir, 'upstream');
    expect(chat.messages.at(-1)).toMatchObject({
      role: 'tool',
      tool_call_id: 'toolu_1',
      content: 'see attached\n\n[image omitted]\n\n[file omitted]',
    });
    const gemini = canonicalToGooglePayload(ir, model);
    const geminiParts = gemini.contents.at(-1)!.parts as Array<{ functionResponse?: { name: string; response: Record<string, unknown> } }>;
    expect(geminiParts[0]!.functionResponse).toEqual({
      name: 'read_files',
      response: { result: 'see attached\n[image omitted]\n[file omitted]' },
    });

    // The NATIVE tier is about the outbound tool-result slot (Anthropic/Responses), not
    // an exemption for Anthropic-protocol clients: those wires carry image/document blocks.
    const anthropic = canonicalToAnthropicPayload(ir, model);
    const anthropicContent = JSON.stringify(anthropic.messages.at(-1)!.content);
    expect(anthropicContent).toContain('"type":"image"');
    expect(anthropicContent).toContain('"type":"document"');
    const responses = canonicalToResponsesPayload(ir, model) as unknown as {
      input: Array<{ type?: string; output?: unknown }>;
    };
    const output = JSON.stringify(responses.input.find((item) => item.type === 'function_call_output')?.output);
    expect(output).toContain('input_image');
    expect(output).toContain('input_file');

    expect(degradedToolResultParts(ir, 'openai-chat')).toBe(2);
    expect(degradedToolResultParts(ir, 'google-gemini')).toBe(2);
    expect(degradedToolResultParts(ir, 'anthropic-messages')).toBe(0);
    expect(degradedToolResultParts(ir, 'openai-responses')).toBe(0);

    // The carve-out is scoped to the tool_result slot: a plain message carrying a file part
    // on a chat wire still refuses `file_part` — the wire-level `parts` table is unchanged.
    const plainFile = request({
      input: [{
        type: 'message', role: 'user',
        content: [{ type: 'file', source: { kind: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' } }],
      }],
    });
    expect(() => assertCanonicalRequestSupported(plainFile, 'openai-chat')).toThrow(IrUnsupportedError);
    expect(() => assertCanonicalRequestSupported(plainFile, 'openai-chat')).toThrow(/file/);
  });

  test('Responses request gate rejects foreign signatures but still accepts encrypted reasoning', () => {
    const signed = request({
      input: [
        ...input,
        { type: 'reasoning', text: 'think', signature: 'sig-from-gemini' },
      ],
    });
    expect(() => assertCanonicalRequestSupported(signed, 'openai-responses')).toThrow(IrUnsupportedError);
    expect(() => canonicalToResponsesPayload(signed, model)).toThrow(/Foreign reasoning signatures/);

    const toolSigned = request({
      input: [
        ...input,
        { type: 'tool_call', id: 'fc_1', callId: 'call_1', name: 'ls', arguments: '{}', signature: 'sig' },
      ],
    });
    expect(() => assertCanonicalRequestSupported(toolSigned, 'openai-responses')).toThrow(/Foreign tool-call signatures/);

    const encrypted = request({
      input: [
        ...input,
        { type: 'reasoning', text: 'think', encrypted: 'opaque' },
      ],
    });
    expect(() => assertCanonicalRequestSupported(encrypted, 'openai-responses')).not.toThrow();
    const payload = canonicalToResponsesPayload(encrypted, model);
    const reasoning = payload.input.find((item: { type?: string }) => item.type === 'reasoning');
    expect(reasoning?.encrypted_content).toBe('opaque');
  });
});

describe('IR fail-visible response and stream gates', () => {
  test('rejects lossy annotations, logprobs and extra candidates', () => {
    const annotated = response([{
      type: 'message', role: 'assistant', content: [{
        type: 'text', text: 'source', annotations: [{ type: 'url_citation', url: 'https://example.test' }],
      }],
    }]);
    expect(() => irToChatResponse(annotated, 'c', 'm')).toThrow(IrUnsupportedError);
    expect(() => canonicalToAnthropicResponse(annotated, 'm')).toThrow(IrUnsupportedError);

    const withLogprobs = response([{
      type: 'message', role: 'assistant', content: [{
        type: 'text', text: 'token', logprobs: [{ token: 'token', logprob: -0.1 }],
      }],
    }]);
    expect(() => irToChatResponse(withLogprobs, 'c', 'm')).toThrow(/log probabilities/);
    expect(() => {
      const encoder = new ChatEventEncoder();
      for (const event of canonicalResponseToEvents(withLogprobs)) encoder.encode(event, 'm');
    }).toThrow(/log probabilities/);

    const multiple = response([]);
    multiple.candidates = [
      { index: 0, status: 'completed', output: [] },
      { index: 1, status: 'completed', output: [] },
    ];
    expect(() => canonicalToResponsesObject(multiple, { respId: 'r' }, 'm')).toThrow(/Multiple candidates/);
    expect(() => canonicalToAnthropicResponse(multiple, 'm')).toThrow(/Multiple candidates/);
    expect(irToChatResponse(multiple, 'c', 'm').choices).toHaveLength(2);
  });

  test('replays signed Responses reasoning instead of dropping its signature', () => {
    const wire = canonicalToResponsesObject(response([{
      type: 'reasoning', id: 'rs_1', text: 'think', signature: 'signed', encrypted: 'opaque',
    }]), { respId: 'resp_1' }, 'm') as any;
    expect(wire.output[0].signature).toBe('signed');
    expect(wire.output[0].encrypted_content).toBe('opaque');
  });
});

describe('conversion-gate mappings', () => {
  test('Anthropic keeps response-format metadata and maps context-window stops to length', () => {
    const parsed = anthropicRequestToIR({
      model: 'claude', max_tokens: 32,
      messages: [{ role: 'user', content: 'hi' }],
      output_config: {
        format: {
          type: 'json_schema', name: 'answer', description: 'shape',
          schema: { type: 'object', properties: {} }, strict: true,
        },
      },
    });
    const payload = canonicalToAnthropicPayload(parsed, model);
    expect(payload.output_config).toEqual({
      format: {
        type: 'json_schema', name: 'answer', description: 'shape',
        schema: { type: 'object', properties: {} }, strict: true,
      },
    });

    const buffered = anthropicResponseToIR({
      id: 'msg', type: 'message', role: 'assistant', model: 'claude',
      stop_reason: 'model_context_window_exceeded',
      content: [{ type: 'text', text: 'partial' }],
    });
    expect(buffered.status).toBe('incomplete');
    expect(buffered.reason).toBe('length');

    const decoder = new AnthropicMessagesStreamDecoder();
    decoder.push({
      type: 'message_start',
      message: { id: 'msg', type: 'message', role: 'assistant', model: 'claude', content: [], usage: { input_tokens: 1, output_tokens: 0 } },
    });
    decoder.push({ type: 'message_delta', delta: { stop_reason: 'model_context_window_exceeded' }, usage: { output_tokens: 1 } });
    expect(decoder.push({ type: 'message_stop' }).at(-1)).toEqual({ type: 'response.incomplete', reason: 'length' });
  });

  test('Gemini safety stop reasons map to content_filter on both paths', () => {
    const buffered = googleResponseToIR({
      candidates: [{
        content: { parts: [{ text: 'partial' }] },
        finishReason: 'BLOCKLIST',
      }],
    });
    expect(buffered.status).toBe('incomplete');
    expect(buffered.reason).toBe('content_filter');

    const decoder = new GoogleGeminiStreamDecoder();
    decoder.push({
      candidates: [{ index: 0, content: { parts: [{ text: 'partial' }] }, finishReason: 'BLOCKLIST' }],
    });
    expect(decoder.finish()).toContainEqual({ type: 'response.incomplete', reason: 'content_filter' });
  });

  test('Responses preserves a specific incomplete reason instead of collapsing it to length', () => {
    expect(responsesIncompleteReason('max_output_tokens')).toBe('length');
    expect(responsesIncompleteReason('content_filter')).toBe('content_filter');
    expect(responsesIncompleteReason('model_context_window_exceeded')).toBe('model_context_window_exceeded');
    const buffered = responsesResponseToIR({
      status: 'incomplete', incomplete_details: { reason: 'model_context_window_exceeded' }, output: [],
    });
    expect(buffered.status).toBe('incomplete');
    expect(buffered.reason).toBe('model_context_window_exceeded');
    const output = canonicalToResponsesObject(buffered, { respId: 'resp_1' }, 'm') as {
      incomplete_details?: { reason?: string };
    };
    expect(output.incomplete_details?.reason).toBe('model_context_window_exceeded');
  });

  test('strict json_schema is admitted only where the carrier has a strict slot', () => {
    const ir = request({
      text: {
        format: { type: 'json_schema', name: 'answer', schema: { type: 'object' }, strict: true },
      },
    });
    for (const protocol of ['openai-chat', 'openai-responses', 'anthropic-messages'] as const) {
      expect(() => assertCanonicalRequestSupported(ir, protocol)).not.toThrow();
    }
    expect(() => assertCanonicalRequestSupported(ir, 'google-gemini')).toThrow(IrUnsupportedError);
    try {
      assertCanonicalRequestSupported(ir, 'google-gemini');
    } catch (error) {
      expect((error as IrUnsupportedError).code).toBe('response_format_strict');
    }
  });
});

describe('Anthropic system cache snapshots', () => {
  test('replays every original block and its own cache breakpoint', () => {
    const ir = anthropicRequestToIR({
      model: 'auto', max_tokens: 32,
      system: [
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second', cache_control: { type: 'ephemeral', ttl: '1h' } },
        { type: 'text', text: 'third' },
      ],
      messages: [{ role: 'user', content: 'hi' }],
    });
    const payload = canonicalToAnthropicPayload(ir, model);
    expect(payload.system).toHaveLength(3);
    expect(payload.system[1].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(payload.system.map((block: any) => block.text)).toEqual(['first', 'second', 'third']);
  });

  test('falls back to a deterministic merged block after instructions change', () => {
    const ir = anthropicRequestToIR({
      model: 'auto', max_tokens: 32,
      system: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second', cache_control: { type: 'ephemeral', ttl: '1h' } }],
      messages: [{ role: 'user', content: 'hi' }],
    });
    ir.instructions = `rewritten\n\n${ir.instructions}`;
    const payload = canonicalToAnthropicPayload(ir, model);
    expect(payload.system).toHaveLength(1);
    expect(payload.system[0].text).toBe('rewritten\n\nfirst\n\nsecond');
    expect(payload.system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  });
});
