import { describe, expect, test } from 'bun:test';
import type { ModelRegistration } from '../../src/config/types.js';
import {
  anthropicRequestToIR,
  anthropicResponseToIR,
  canonicalToAnthropicPayload,
} from '../../src/ir/adapters/anthropic-messages.js';
import { AnthropicMessagesStreamDecoder } from '../../src/ir/adapters/anthropic-messages-stream.js';
import { canonicalToGooglePayload, googleResponseToIR } from '../../src/ir/adapters/google-gemini.js';
import { canonicalToResponsesPayload, responsesRequestToIR, responsesResponseToIR } from '../../src/ir/adapters/openai-responses.js';
import { IrUnsupportedError } from '../../src/ir/errors.js';
import { stripSignedOutputItemsForChat } from '../../src/ir/portable-chat-compat.js';
import { stripForeignSignatureEvent, stripForeignSignatureResponse } from '../../src/ir/signature-issuer.js';
import { buildHandoffTranscript } from '../../src/snapshot/handoff/transcript.js';
import type { SnapshotTurn } from '../../src/snapshot/types.js';
import { assertCanonicalRequestSupported } from '../../src/ir/validate.js';
import type { CanonicalRequest, CanonicalResponse, OutputItem, ReasoningItem, StreamEvent, ToolCallItem } from '../../src/ir/types.js';

const model = { id: 'm', upstreamModel: 'upstream' } as ModelRegistration;

function request(input: CanonicalRequest['input']): CanonicalRequest {
  return { model: 'auto', stream: false, input };
}

function reasoning(extra: Partial<ReasoningItem> = {}): ReasoningItem {
  return { type: 'reasoning', text: 'think', ...extra };
}

function toolCall(extra: Partial<ToolCallItem> = {}): ToolCallItem {
  return { type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'view', arguments: '{}', ...extra };
}

describe('opaque signatures carry their issuer on the way in', () => {
  test('Anthropic thinking signature and redacted data are stamped anthropic', () => {
    const ir = anthropicRequestToIR({
      model: 'claude', max_tokens: 100,
      messages: [{
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'think', signature: 'sig-ant' },
          { type: 'redacted_thinking', data: 'blob-ant' },
          { type: 'thinking', thinking: 'unsigned' },
        ],
      }],
    });
    const items = ir.input.filter((item): item is ReasoningItem => item.type === 'reasoning');
    expect(items[0]?.issuer).toBe('anthropic');
    expect(items[1]?.issuer).toBe('anthropic');
    // An unsigned thinking block states nothing, so it claims no issuer.
    expect(items[2]?.issuer).toBeUndefined();
  });

  test('an Anthropic response and its streamed signature_delta are stamped anthropic', () => {
    const response = anthropicResponseToIR({
      id: 'msg', type: 'message', role: 'assistant', model: 'claude', stop_reason: 'end_turn',
      content: [{ type: 'thinking', thinking: 'think', signature: 'sig-ant' }],
    });
    expect((response.output[0] as ReasoningItem).issuer).toBe('anthropic');

    const decoder = new AnthropicMessagesStreamDecoder();
    const events = [
      ...decoder.push({
        type: 'message_start',
        message: { id: 'msg', type: 'message', role: 'assistant', model: 'claude', content: [], usage: { input_tokens: 1, output_tokens: 0 } },
      }),
      ...decoder.push({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
      ...decoder.push({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'think' } }),
      ...decoder.push({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-ant' } }),
      ...decoder.push({ type: 'content_block_stop', index: 0 }),
      ...decoder.finish(),
    ];
    const item = events.flatMap((event) => event.type === 'response.output_item.done' ? [event.item] : [])[0];
    expect(item?.type).toBe('reasoning');
    expect((item as ReasoningItem).issuer).toBe('anthropic');
  });

  test('Gemini thoughtSignature on a call and on a thought part is stamped google', () => {
    const response = googleResponseToIR({
      candidates: [{
        content: {
          parts: [
            { text: 'think', thought: true, thoughtSignature: 'sig-goog' },
            { functionCall: { name: 'view', args: {} }, thoughtSignature: 'sig-goog-call' },
          ],
        },
        finishReason: 'STOP',
      }],
    });
    const thought = response.output.find((item): item is ReasoningItem => item.type === 'reasoning');
    const call = response.output.find((item): item is ToolCallItem => item.type === 'tool_call');
    expect(thought?.issuer).toBe('google');
    expect(call?.issuer).toBe('google');
  });

  test('Responses encrypted_content is stamped openai on both planes', () => {
    const fromRequest = responsesRequestToIR({
      model: 'auto',
      input: [{ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'blob-oai' }],
    });
    const requested = fromRequest.input.find((item): item is ReasoningItem => item.type === 'reasoning');
    expect(requested?.issuer).toBe('openai');

    const fromResponse = responsesResponseToIR({
      id: 'resp', status: 'completed', output: [{ type: 'reasoning', id: 'rs_2', summary: [], encrypted_content: 'blob-oai' }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
    const responded = fromResponse.output.find((item): item is ReasoningItem => item.type === 'reasoning');
    expect(responded?.issuer).toBe('openai');
  });
});

describe('a signature is only replayable back to the issuer that minted it', () => {
  test('the gate refuses every stated mismatch, on the request plane', () => {
    const cases: Array<{ item: ReasoningItem | ToolCallItem; protocol: string; code: string }> = [
      // Anthropic thinking signature had been echoed into a Gemini `thoughtSignature`.
      { item: reasoning({ signature: 'sig-ant', issuer: 'anthropic' }), protocol: 'google-gemini', code: 'reasoning_signature' },
      // Anthropic redacted data would have been sent as an OpenAI `encrypted_content` blob.
      { item: reasoning({ encrypted: 'blob-ant', issuer: 'anthropic' }), protocol: 'openai-responses', code: 'reasoning_signature' },
      // OpenAI's blob used to render as an Anthropic `redacted_thinking` block.
      { item: reasoning({ encrypted: 'blob-oai', issuer: 'openai' }), protocol: 'anthropic-messages', code: 'reasoning_signature' },
      { item: toolCall({ signature: 'sig-goog', issuer: 'google' }), protocol: 'anthropic-messages', code: 'tool_call_signature' },
      { item: toolCall({ signature: 'sig-ant', issuer: 'anthropic' }), protocol: 'google-gemini', code: 'tool_call_signature' },
    ];
    for (const { item, protocol, code } of cases) {
      const ir = request([item]);
      expect(() => assertCanonicalRequestSupported(ir, protocol)).toThrow(IrUnsupportedError);
      try {
        assertCanonicalRequestSupported(ir, protocol);
      } catch (error) {
        expect((error as IrUnsupportedError).code).toBe(code);
      }
    }
  });

  test('the encoder refuses a mismatch even when the gate was skipped', () => {
    const anthropicBlob = request([reasoning({ encrypted: 'blob-ant', issuer: 'anthropic' })]);
    expect(() => canonicalToResponsesPayload(anthropicBlob, model)).toThrow(/not replayable/);
    expect(() => canonicalToGooglePayload(anthropicBlob, model)).toThrow(/not replayable/);
    const openaiBlob = request([reasoning({ encrypted: 'blob-oai', issuer: 'openai' })]);
    expect(() => canonicalToAnthropicPayload(openaiBlob, model)).toThrow(/not replayable/);
  });

  test('a matching issuer still replays, and an unknown issuer keeps the old rules', () => {
    assertCanonicalRequestSupported(request([reasoning({ signature: 'sig-ant', issuer: 'anthropic' })]), 'anthropic-messages');
    assertCanonicalRequestSupported(request([reasoning({ encrypted: 'blob-ant', issuer: 'anthropic' })]), 'anthropic-messages');
    assertCanonicalRequestSupported(request([reasoning({ signature: 'sig-goog', issuer: 'google' })]), 'google-gemini');
    assertCanonicalRequestSupported(request([toolCall({ signature: 'sig-goog', issuer: 'google' })]), 'google-gemini');
    assertCanonicalRequestSupported(request([reasoning({ encrypted: 'blob-oai', issuer: 'openai' })]), 'openai-responses');
    // No stated issuer = unknown provenance: the pre-issuer field rules decide alone.
    assertCanonicalRequestSupported(request([reasoning({ signature: 'sig-unknown' })]), 'google-gemini');
  });
});

describe('northbound paths drop the issuer with the bytes it belongs to', () => {
  test('the chat strip removes issuer along with signature and encrypted', () => {
    const items: OutputItem[] = [
      reasoning({ signature: 'sig-ant', issuer: 'anthropic', text: 'kept' }),
      toolCall({ signature: 'sig-goog', issuer: 'google' }),
    ];
    const { items: stripped } = stripSignedOutputItemsForChat(items);
    expect(stripped[0]).toEqual({ type: 'reasoning', text: 'kept' });
    expect(stripped[1]).toEqual({ type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'view', arguments: '{}' });
  });

  test('the Anthropic-shaped handoff transcript carries only an Anthropic signature', () => {
    const transcriptOf = (item: ReasoningItem) => buildHandoffTranscript([{
      sessionId: 's', turnIndex: 0, requestId: 'r', ts: 1, servedModel: 'claude', outcome: 'completed',
      request: { model: 'auto', input: [] },
      response: { output: [item] },
    } as unknown as SnapshotTurn], () => null);
    const foreign = transcriptOf(reasoning({ signature: 'sig-goog', issuer: 'google' }));
    const own = transcriptOf(reasoning({ signature: 'sig-ant', issuer: 'anthropic' }));
    const blockOf = (transcript: ReturnType<typeof buildHandoffTranscript>) => {
      const message = transcript.messages.find((m) => m.role === 'assistant');
      return Array.isArray(message?.content) ? message.content[0] as { type: string; thinkingSignature?: string } : undefined;
    };
    expect(blockOf(foreign)?.thinkingSignature).toBeUndefined();
    expect(blockOf(own)?.thinkingSignature).toBe('sig-ant');
  });

  test('Anthropic and Responses output planes strip foreign bytes, keep own/unknown byte rules', () => {
    const opaqueAnthropic: ReasoningItem = { type: 'reasoning', encrypted: 'blob-ant', issuer: 'anthropic' };
    const opaqueOpenai: ReasoningItem = { type: 'reasoning', encrypted: 'blob-oai', issuer: 'openai' };
    const output: OutputItem[] = [
      reasoning({ text: 'kept', signature: 'sig-ant', issuer: 'anthropic' }),
      reasoning({ text: 'hidden?', signature: 'sig-goog', issuer: 'google' }),
      opaqueAnthropic,
      opaqueOpenai,
      toolCall({ signature: 'sig-goog', issuer: 'google' }),
    ];
    const original: CanonicalResponse = { status: 'completed', output };
    const snapshot = JSON.stringify(original);

    const anthropic = stripForeignSignatureResponse(original, 'anthropic-messages', { dropOpaqueReasoning: true });
    expect(anthropic.stripped).toBe(3);
    expect(anthropic.response.output).toEqual([
      reasoning({ text: 'kept', signature: 'sig-ant', issuer: 'anthropic' }),
      reasoning({ text: 'hidden?' }),
      opaqueAnthropic,
      { type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'view', arguments: '{}' },
    ]);
    expect(JSON.stringify(original)).toBe(snapshot);

    const responses = stripForeignSignatureResponse(original, 'openai-responses');
    expect(responses.stripped).toBe(4);
    expect(responses.response.output).toEqual([
      reasoning({ text: 'kept' }),
      reasoning({ text: 'hidden?' }),
      { type: 'reasoning' },
      opaqueOpenai,
      { type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'view', arguments: '{}' },
    ]);
  });

  test('northbound stripping removes content-part signatures for non-Gemini carriers only', () => {
    const output: OutputItem[] = [{
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'answer', signature: 'sig-part' }],
    }];
    const original: CanonicalResponse = { status: 'completed', output };

    const anthropic = stripForeignSignatureResponse(original, 'anthropic-messages');
    expect(anthropic.stripped).toBe(1);
    expect(anthropic.response.output).toEqual([{
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'answer' }],
    }]);

    const gemini = stripForeignSignatureResponse(original, 'google-gemini');
    expect(gemini.stripped).toBe(0);
    expect(gemini.response).toBe(original);
  });

  test('a foreign opaque reasoning item that is dropped produces no stream event', () => {
    const forAnthropic = {
      type: 'response.output_item.added', index: 0,
      item: { type: 'reasoning', encrypted: 'blob-oai', issuer: 'openai' },
    } as StreamEvent;
    expect(stripForeignSignatureEvent(forAnthropic, 'anthropic-messages', { dropOpaqueReasoning: true })).toBeNull();
    const forResponses = {
      type: 'response.output_item.added', index: 0,
      item: { type: 'reasoning', encrypted: 'blob-ant', issuer: 'anthropic' },
    } as StreamEvent;
    const kept = stripForeignSignatureEvent(forResponses, 'openai-responses') as Extract<StreamEvent, {
      type: 'response.output_item.added';
    }>;
    expect(kept.item).toEqual({ type: 'reasoning' });
  });
});
