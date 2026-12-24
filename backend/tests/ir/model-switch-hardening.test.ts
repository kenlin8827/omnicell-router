import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ModelRegistration } from '../../src/config/types.js';
import type { CanonicalRequest, InputItem } from '../../src/ir/types.js';
import { anthropicRequestToIR, AnthropicMessagesEventEncoder, canonicalToAnthropicPayload, canonicalToAnthropicResponse, foldUnsignedThinkingBlocks } from '../../src/ir/adapters/anthropic-messages.js';
import { chatRequestToIR, irToChatRequest, irToChatResponse } from '../../src/ir/adapters/openai-chat.js';
import { ChatEventEncoder } from '../../src/ir/adapters/openai-chat-stream.js';
import { canonicalToResponsesPayload, responsesRequestToIR } from '../../src/ir/adapters/openai-responses.js';
import { canonicalToGooglePayload } from '../../src/ir/adapters/google-gemini.js';
import { googleRequestToIR } from '../../src/ir/adapters/google-gemini-compat.js';
import { stripForeignOpaqueState } from '../../src/ir/opaque-state.js';

const regModel = {
  id: 'p/m',
  upstreamModel: 'm',
  provider: 'p',
} as unknown as ModelRegistration;

function baseReq(input: InputItem[], extra: Partial<CanonicalRequest> = {}): CanonicalRequest {
  return {
    model: 'p/m',
    stream: false,
    input,
    ...extra,
  };
}

describe('model-switching hardening gaps', () => {
  it('P0-1: the Anthropic dial folds unsigned historical thinking into text instead of emitting an invalid thinking block', () => {
    const req = baseReq([
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { type: 'reasoning', text: 'plain thought without signature' },
      { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'next' }] },
    ]);
    // The shared encoder stays permissive (native-chain loopback projection uses it
    // and must keep reasoning as a thinking block), so the unsigned thinking is
    // still rendered there…
    const payload = canonicalToAnthropicPayload(req, regModel);
    const blocks = (payload.messages as any[]).flatMap((m) => Array.isArray(m.content) ? m.content : []);
    const encoderThinking = blocks.find((b) => b.type === 'thinking');
    assert.equal(encoderThinking?.type, 'thinking');

    // …but the provider executor folds it to prose before dialing, so the wire
    // never carries a signature-less thinking block that would hard-400.
    const dial = foldUnsignedThinkingBlocks(payload);
    const dialBlocks = (dial.messages as any[]).flatMap((m) => Array.isArray(m.content) ? m.content : []);
    assert.equal(dialBlocks.some((b) => b.type === 'thinking' && typeof b.signature !== 'string'), false,
      'no unsigned thinking block may reach the dial');
    const foldedText = dialBlocks.find((b) => b.type === 'text' && b.text === 'plain thought without signature');
    assert.ok(foldedText, 'unsigned thinking text is preserved as prose');

    // Signed own-issuer thinking stays verbatim through the fold.
    const signedReq = baseReq([
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { type: 'reasoning', text: 'signed thought', signature: 'sig_abc', issuer: 'anthropic' },
      { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    ]);
    const signedPayload = canonicalToAnthropicPayload(signedReq, regModel);
    const signedDial = foldUnsignedThinkingBlocks(signedPayload);
    const signedBlocks = (signedDial.messages as any[]).flatMap((m) => Array.isArray(m.content) ? m.content : []);
    const signedThinking = signedBlocks.find((b) => b.type === 'thinking');
    assert.equal(signedThinking?.signature, 'sig_abc');
  });

  it('P0-2: tool_call_id is projected to carrier budget and charset on Chat (<=40), Anthropic (<=64, [A-Za-z0-9_-]), Responses (<=64)', () => {
    const longId = 'call_long:with/special_12345678901234567890123456789012345678901234567890';
    const req = baseReq([
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'q' }] },
      { type: 'tool_call', id: longId, callId: longId, name: 'search', arguments: '{"q":"a"}' },
      { type: 'tool_result', callId: longId, content: [{ type: 'text', text: 'result' }] },
    ]);

    const chatOut = irToChatRequest(req, 'm', { carrierExtensions: false });
    const chatCall = (chatOut.messages as any[]).find((m) => m.role === 'assistant' && m.tool_calls)?.tool_calls[0];
    const chatResult = (chatOut.messages as any[]).find((m) => m.role === 'tool');
    assert.ok(chatCall.id.length <= 40, `chat tool_call id must be <=40 chars, got ${chatCall.id.length}`);
    assert.match(chatCall.id, /^[A-Za-z0-9_-]+$/);
    assert.equal(chatResult.tool_call_id, chatCall.id, 'chat tool result must match projected call id');

    const anthOut = canonicalToAnthropicPayload(req, regModel);
    const anthBlocks = (anthOut.messages as any[]).flatMap((m) => Array.isArray(m.content) ? m.content : []);
    const anthCall = anthBlocks.find((b) => b.type === 'tool_use');
    const anthResult = anthBlocks.find((b) => b.type === 'tool_result');
    assert.ok(anthCall.id.length <= 64, `anthropic tool_use id must be <=64 chars, got ${anthCall.id.length}`);
    assert.match(anthCall.id, /^[A-Za-z0-9_-]+$/);
    assert.equal(anthResult.tool_use_id, anthCall.id, 'anthropic tool result must match projected call id');

    const respOut = canonicalToResponsesPayload(req, regModel, false);
    const respCall = (respOut.input as any[]).find((i) => i.type === 'function_call');
    const respResult = (respOut.input as any[]).find((i) => i.type === 'function_call_output');
    assert.ok(respCall.call_id.length <= 64);
    assert.match(respCall.call_id, /^[A-Za-z0-9_-]+$/);
    assert.equal(respResult.call_id, respCall.call_id);
  });

  it('P1-3: cross-deployment opaque state stripping removes signatures when deployment changes but keeps them when unchanged', () => {
    const input: InputItem[] = [
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { type: 'reasoning', text: 'thought', signature: 'sig_a', issuer: 'anthropic' },
      { type: 'reasoning', encrypted: 'enc_oai', issuer: 'openai' },
      { type: 'tool_call', id: 'c1', callId: 'c1', name: 'f', arguments: '{}', signature: 'sig_gem', issuer: 'google' },
      { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ans', signature: 'part_sig' }] },
    ];

    // Same protocol family, but deployment changed -> all opaque fields stripped
    const switched = stripForeignOpaqueState(input, 'anthropic-messages', { deploymentChanged: true });
    for (const item of switched) {
      if (item.type === 'reasoning') {
        assert.equal(item.signature, undefined, 'switched deployment must strip reasoning signature');
        assert.equal(item.encrypted, undefined, 'switched deployment must strip reasoning encrypted');
        assert.equal(item.issuer, undefined);
      }
      if (item.type === 'tool_call') {
        assert.equal(item.signature, undefined, 'switched deployment must strip tool call signature');
      }
      if (item.type === 'message') {
        for (const part of item.content) {
          if ('signature' in part) assert.equal(part.signature, undefined, 'switched deployment must strip content part signature');
        }
      }
    }

    // Same deployment -> own-issuer signature kept
    const same = stripForeignOpaqueState(input, 'anthropic-messages', { deploymentChanged: false });
    const sameReasoning = same.find((i) => i.type === 'reasoning' && i.text === 'thought') as any;
    assert.equal(sameReasoning.signature, 'sig_a');
  });

  it('P1-4: Responses outbound replays plain reasoning_text and keeps native encrypted blobs', () => {
    const req = baseReq([
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { type: 'reasoning', id: 'msg_123', text: 'foreign plain thought' },
      { type: 'reasoning', id: 'rs_native', encrypted: 'native_blob', issuer: 'openai' },
      { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
    ]);
    const out = canonicalToResponsesPayload(req, regModel, false);
    const reasoningItems = (out.input as any[]).filter((i) => i.type === 'reasoning');
    assert.equal(reasoningItems.length, 2, 'plain reasoning_text must survive Responses replay');
    assert.equal(reasoningItems[0].id, undefined, 'a foreign item id is omitted unless the native blob is present');
    assert.deepEqual(reasoningItems[0].content, [{ type: 'reasoning_text', text: 'foreign plain thought' }]);
    assert.equal(reasoningItems[0].encrypted_content, undefined);
    assert.equal(reasoningItems[1].id, 'rs_native');
    assert.equal(reasoningItems[1].encrypted_content, 'native_blob');

    const streamed = canonicalToResponsesPayload(req, regModel, true);
    assert.equal(streamed.stream, true);
    assert.deepEqual(
      (streamed.input as any[]).filter((i) => i.type === 'reasoning'),
      reasoningItems,
      'streaming Responses encode uses the same reasoning replay as the buffered path',
    );
  });

  it('DeepSeek tool continuation keeps chat reasoning_content as Responses reasoning_text', () => {
    const ir = chatRequestToIR({
      model: 'deepseek/deepseek-v4-pro',
      messages: [
        { role: 'user', content: 'inspect' },
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'I need to call the tool first.',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'run_command', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
      ],
    } as any);
    assert.equal(ir.input.some((item) => item.type === 'reasoning' && item.text === 'I need to call the tool first.'), true);
    const stripped = stripForeignOpaqueState(ir.input, 'openai-responses');
    const out = canonicalToResponsesPayload({ ...ir, input: stripped }, {
      ...regModel,
      id: 'deepseek/deepseek-v4-pro',
      provider: 'deepseek',
      upstreamModel: 'deepseek-v4-pro',
    }, false);
    const reasoning = (out.input as any[]).find((item) => item.type === 'reasoning');
    assert.ok(reasoning, 'DeepSeek thinking+tools requires the previous reasoning item');
    assert.deepEqual(reasoning.content, [{ type: 'reasoning_text', text: 'I need to call the tool first.' }]);
    assert.equal((out.input as any[]).some((item) => item.type === 'function_call_output'), true);
  });

  it('Anthropic and Gemini inbound plain reasoning still replay as Responses reasoning_text', () => {
    const anthropic = anthropicRequestToIR({
      model: 'deepseek/deepseek-v4-pro',
      max_tokens: 16,
      messages: [
        { role: 'user', content: 'inspect' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'anthropic thought' },
            { type: 'tool_use', id: 'call_1', name: 'run_command', input: {} },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] },
      ],
    });
    const anthropicOut = canonicalToResponsesPayload(anthropic, regModel, false);
    const anthropicReasoning = (anthropicOut.input as any[]).find((item) => item.type === 'reasoning');
    assert.deepEqual(anthropicReasoning?.content, [{ type: 'reasoning_text', text: 'anthropic thought' }]);

    const gemini = googleRequestToIR({
      contents: [
        { role: 'user', parts: [{ text: 'inspect' }] },
        {
          role: 'model',
          parts: [
            { text: 'gemini thought', thought: true },
            { functionCall: { name: 'run_command', args: {} } },
          ],
        },
        { role: 'user', parts: [{ functionResponse: { name: 'run_command', response: { result: 'ok' } } }] },
      ],
    });
    const geminiOut = canonicalToResponsesPayload(gemini, regModel, false);
    const geminiReasoning = (geminiOut.input as any[]).find((item) => item.type === 'reasoning');
    assert.deepEqual(geminiReasoning?.content, [{ type: 'reasoning_text', text: 'gemini thought' }]);
  });

  it('summary-only reasoning still emits a Responses reasoning item', () => {
    const req = baseReq([
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { type: 'reasoning', summary: ['plan the next step'] },
    ]);
    const out = canonicalToResponsesPayload(req, regModel, false);
    const reasoning = (out.input as any[]).find((item) => item.type === 'reasoning');
    assert.ok(reasoning, 'summary-only reasoning must survive Responses replay');
    assert.deepEqual(reasoning.summary, [{ type: 'summary_text', text: 'plan the next step' }]);
  });

  it('P2-5: Gemini schema sanitizer folds oneOf into anyOf instead of dropping it', () => {
    const req = baseReq(
      [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      {
        tools: [{
          type: 'function',
          function: {
            name: 'choose',
            parameters: {
              type: 'object',
              properties: {
                value: {
                  oneOf: [
                    { type: 'string' },
                    { type: 'number' },
                  ],
                },
              },
              required: ['value'],
            },
          },
        }],
      },
    );
    const out = canonicalToGooglePayload(req, regModel);
    const decl = (out.tools as any[])[0].functionDeclarations[0];
    const valueSchema = decl.parameters.properties.value;
    assert.ok(Array.isArray(valueSchema.anyOf) && valueSchema.anyOf.length === 2, `oneOf must fold into anyOf: ${JSON.stringify(valueSchema)}`);
    assert.equal(valueSchema.oneOf, undefined);
  });

  it('Review R2-1: Anthropic dial guard drops empty/empty-signature thinking, preserves cache_control, and merges adjacent user turns', () => {
    const folded = foldUnsignedThinkingBlocks({
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
        { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: '' }] },
        { role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'foreign note', signature: '', cache_control: { type: 'ephemeral' } },
            { type: 'text', text: 'reply' },
          ],
        },
      ],
    });
    // Empty unsigned assistant turn is dropped and the two adjacent user turns merge cleanly.
    assert.equal(folded.messages.length, 2);
    assert.equal(folded.messages[0].role, 'user');
    assert.deepEqual(folded.messages[0].content, [
      { type: 'text', text: 'turn 1' },
      { type: 'text', text: 'turn 2' },
    ]);
    // Empty-signature thinking is folded to text and keeps its cache_control.
    assert.deepEqual(folded.messages[1].content[0], {
      type: 'text',
      text: 'foreign note',
      cache_control: { type: 'ephemeral' },
    });
  });

  it('Review R2-2: Anthropic dial guard drops thinking on an active cross-model tool continuation without signed thinking, but keeps it on signed or new user turns', () => {
    // Un-signed tool continuation (e.g. switched from DeepSeek/Gemini/GPT mid-tool-loop):
    const unsignedContinuation = foldUnsignedThinkingBlocks({
      model: 'claude-sonnet-4-5',
      max_tokens: 4096,
      thinking: { type: 'enabled', budget_tokens: 2048 },
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'run' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'from deepseek' },
            { type: 'tool_use', id: 'call_1', name: 'bash', input: {} },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] },
      ],
    });
    assert.equal(unsignedContinuation.thinking, undefined, 'active unsigned tool continuation must omit thinking to avoid Anthropic 400');

    // Signed Anthropic tool continuation keeps thinking verbatim:
    const signedContinuation = foldUnsignedThinkingBlocks({
      model: 'claude-sonnet-4-5',
      max_tokens: 4096,
      thinking: { type: 'enabled', budget_tokens: 2048 },
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'run' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'from claude', signature: 'sig_real' },
            { type: 'tool_use', id: 'call_1', name: 'bash', input: {} },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] },
      ],
    });
    assert.deepEqual(signedContinuation.thinking, { type: 'enabled', budget_tokens: 2048 });

    // New user text turn after an old unsigned tool loop keeps thinking enabled:
    const newUserTurn = foldUnsignedThinkingBlocks({
      model: 'claude-sonnet-4-5',
      max_tokens: 4096,
      thinking: { type: 'enabled', budget_tokens: 2048 },
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'run' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'from deepseek' },
            { type: 'tool_use', id: 'call_1', name: 'bash', input: {} },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
        { role: 'user', content: [{ type: 'text', text: 'next question' }] },
      ],
    });
    assert.deepEqual(newUserTurn.thinking, { type: 'enabled', budget_tokens: 2048 });
  });

  it('Review R2-3: streaming and buffered Chat/Anthropic encoders project over-budget tool_call ids identically (Streaming Parity)', () => {
    const longId = 'call_long:with/special_12345678901234567890123456789012345678901234567890';
    const toolItem = { type: 'tool_call' as const, id: longId, callId: longId, name: 'search', arguments: '{}' };

    const chatBuffered = irToChatResponse({ status: 'completed', reason: 'tool_calls', output: [toolItem] }, 'cmpl_1', 'm');
    const chatBufferedId = chatBuffered.choices[0]!.message.tool_calls![0]!.id;
    const chatStream = new ChatEventEncoder();
    const chatChunk = chatStream.encode({ type: 'response.output_item.added', index: 0, item: toolItem }, 'm');
    const chatStreamId = (chatChunk!.choices[0]!.delta as any).tool_calls[0].id;
    assert.equal(chatStreamId, chatBufferedId);
    assert.ok(chatStreamId.length <= 40);
    assert.match(chatStreamId, /^[A-Za-z0-9_-]+$/);

    const anthBuffered = canonicalToAnthropicResponse({ status: 'completed', reason: 'tool_calls', output: [toolItem] }, 'm');
    const anthBufferedId = (anthBuffered.content as any[]).find((b) => b.type === 'tool_use').id;
    const anthStream = new AnthropicMessagesEventEncoder();
    const anthEvents = anthStream.encode({ type: 'response.output_item.added', index: 0, item: toolItem }, 'm');
    const anthStreamId = anthEvents.find((e) => e.type === 'content_block_start')!.content_block.id;
    assert.equal(anthStreamId, anthBufferedId);
    assert.ok(anthStreamId.length <= 64);
    assert.match(anthStreamId, /^[A-Za-z0-9_-]+$/);
  });

  it('Review R2-4: Gemini schema sanitizer handles nullable nested oneOf in a single pass', () => {
    const req = baseReq(
      [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      {
        tools: [{
          type: 'function',
          function: {
            name: 'nested',
            parameters: {
              type: 'object',
              properties: {
                v: {
                  oneOf: [
                    { type: 'null' },
                    { oneOf: [{ type: 'string' }, { type: 'integer' }] },
                  ],
                },
              },
            },
          },
        }],
      },
    );
    const out = canonicalToGooglePayload(req, regModel);
    const v = (out.tools as any[])[0].functionDeclarations[0].parameters.properties.v;
    assert.equal(v.nullable, true);
    assert.equal(v.oneOf, undefined);
    assert.ok(Array.isArray(v.anyOf) && v.anyOf.length === 2);
  });

  it('Review R3-1: switching Responses deployments strips both encrypted_content and foreign rs_ id while keeping reasoning_text', () => {
    const ir = responsesRequestToIR({
      model: 'openai/o3',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'inspect' }] },
        {
          type: 'reasoning',
          id: 'rs_prev_deploy_999',
          status: 'completed',
          summary: [{ type: 'summary_text', text: 'short plan' }],
          content: [{ type: 'reasoning_text', text: 'full thought' }],
          encrypted_content: 'enc_prev_deploy',
        },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
      ],
    });
    const stripped = stripForeignOpaqueState(ir.input, 'openai-responses', { deploymentChanged: true });
    for (const stream of [false, true]) {
      const out = canonicalToResponsesPayload({ ...ir, input: stripped }, regModel, stream);
      const reasoning = (out.input as any[]).find((item) => item.type === 'reasoning');
      assert.ok(reasoning, `reasoning_text must survive deployment switch (stream=${stream})`);
      assert.equal(reasoning.id, undefined, 'foreign deployment rs_ id must be stripped');
      assert.equal(reasoning.encrypted_content, undefined, 'foreign deployment encrypted_content must be stripped');
      assert.deepEqual(reasoning.content, [{ type: 'reasoning_text', text: 'full thought' }]);
      assert.deepEqual(reasoning.summary, [{ type: 'summary_text', text: 'short plan' }]);
    }
  });

  it('Review R3-2: Anthropic dial guard covers tool_result+reminder text, adaptive thinking, leading empty cache_control, and string merges', () => {
    // 1. Chat inbound tool continuation carrying inline `<system-reminder>` text alongside tool_result
    const chatIr = chatRequestToIR({
      model: 'claude-sonnet-4-6',
      messages: [
        { role: 'user', content: 'run' },
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'from deepseek',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
      ],
    } as any);
    const payload = canonicalToAnthropicPayload(
      { ...chatIr, reasoning: { effort: 'high' } },
      regModel,
    );
    // Append an inline reminder text block inside the same user tool_result turn
    (payload.messages[2].content as any[]).push({ type: 'text', text: '<system-reminder>keep going</system-reminder>' });
    const foldedReminder = foldUnsignedThinkingBlocks(payload);
    assert.equal(foldedReminder.thinking, undefined, 'tool_result + reminder text must still omit thinking');

    // 2. Adaptive thinking mode on unsigned tool continuation is also omitted
    const foldedAdaptive = foldUnsignedThinkingBlocks({
      ...payload,
      thinking: { type: 'adaptive' },
    });
    assert.equal(foldedAdaptive.thinking, undefined, 'adaptive thinking must also be omitted on unsigned tool continuation');

    // 3. Leading empty unsigned thinking preserves cache_control onto the next surviving block,
    //    and an emptied assistant turn merges adjacent string-content user messages.
    const foldedCache = foldUnsignedThinkingBlocks({
      model: 'claude-sonnet-4-6',
      max_tokens: 1024,
      messages: [
        { role: 'user', content: 'turn 1' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: '' }] },
        { role: 'user', content: 'turn 2' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '', cache_control: { type: 'ephemeral' } },
            { type: 'text', text: 'answer' },
          ],
        },
      ],
    });
    assert.equal(foldedCache.messages.length, 2);
    assert.deepEqual(foldedCache.messages[0], {
      role: 'user',
      content: [
        { type: 'text', text: 'turn 1' },
        { type: 'text', text: 'turn 2' },
      ],
    });
    assert.deepEqual(foldedCache.messages[1].content, [
      { type: 'text', text: 'answer', cache_control: { type: 'ephemeral' } },
    ]);
  });
});
