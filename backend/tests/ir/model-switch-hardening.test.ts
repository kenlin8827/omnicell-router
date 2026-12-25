import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ModelRegistration } from '../../src/config/types.js';
import type { CanonicalRequest, InputItem } from '../../src/ir/types.js';
import { anthropicRequestToIR, anthropicResponseToIR, AnthropicMessagesEventEncoder, canonicalToAnthropicPayload, canonicalToAnthropicResponse, foldUnsignedThinkingBlocks } from '../../src/ir/adapters/anthropic-messages.js';
import { AnthropicMessagesStreamDecoder } from '../../src/ir/adapters/anthropic-messages-stream.js';
import { chatRequestToIR, chatResponseToIR, irToChatRequest, irToChatResponse } from '../../src/ir/adapters/openai-chat.js';
import { ChatEventEncoder } from '../../src/ir/adapters/openai-chat-stream.js';
import { canonicalToResponsesPayload, responsesRequestToIR } from '../../src/ir/adapters/openai-responses.js';
import { canonicalToGooglePayload } from '../../src/ir/adapters/google-gemini.js';
import { canonicalToGoogleResponseObject, googleRequestToIR } from '../../src/ir/adapters/google-gemini-compat.js';
import { degradePortableChatRequest } from '../../src/ir/portable-chat-compat.js';
import { IrUnsupportedError } from '../../src/ir/errors.js';
import { stripForeignOpaqueState } from '../../src/ir/opaque-state.js';
import { normalizeVisibleInput } from '../../src/native-chain/visible.js';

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

  it('non-object historical tool_call arguments (Responses custom_tool_call, malformed/double-encoded Chat/Anthropic history) encode deterministically to Anthropic and Gemini while keeping response validation strict', () => {
    // 1. Responses inbound custom_tool_call (e.g. Codex apply_patch freeform diff)
    //    routed to Anthropic and Gemini after portable projection.
    const patchText = '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-old\n+new\n*** End Patch';
    const respIr = responsesRequestToIR({
      model: 'minimax-coding-plan/DeepSeek-Flash',
      tools: [
        { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: {} } },
        { type: 'custom', name: 'apply_patch', format: { type: 'text' } },
      ],
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'patch it' }] },
        { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_patch_1', name: 'apply_patch', input: patchText },
        { type: 'custom_tool_call_output', call_id: 'call_patch_1', output: 'Success. Updated 1 file.' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'now check status' }] },
      ],
    });
    const projected = degradePortableChatRequest(respIr).request;

    const anthCustom1 = canonicalToAnthropicPayload(projected, regModel);
    const anthCustom2 = canonicalToAnthropicPayload(projected, regModel);
    assert.equal(JSON.stringify(anthCustom1), JSON.stringify(anthCustom2), 'wrapped custom_tool_call must be byte-deterministic for prefix cache');
    const anthToolUse = (anthCustom1.messages as any[])
      .flatMap((m) => Array.isArray(m.content) ? m.content : [])
      .find((b) => b.type === 'tool_use');
    assert.deepEqual(anthToolUse?.input, { input: patchText });

    const gemCustom = canonicalToGooglePayload(projected, regModel);
    const gemFnCall = (gemCustom.contents as any[])
      .flatMap((c) => c.parts ?? [])
      .find((p) => p.functionCall)?.functionCall;
    assert.deepEqual(gemFnCall?.args, { input: patchText });

    // Responses outbound still keeps custom_tool_call verbatim with raw string `input`.
    const respReplay = canonicalToResponsesPayload(respIr, regModel, false);
    const respCall = (respReplay.input as any[]).find((item) => item.type === 'custom_tool_call');
    assert.equal(respCall?.input, patchText);

    // Canonical IR is never mutated.
    const irCall = respIr.input.find((item) => item.type === 'tool_call');
    assert.equal(irCall?.type === 'tool_call' ? irCall.arguments : '', patchText);

    // 2. Chat inbound history carrying truncated JSON, array JSON, double-encoded JSON,
    //    null/whitespace, and a non-standard object arguments field.
    const chatIr = chatRequestToIR({
      model: 'minimax-coding-plan/DeepSeek-Flash',
      messages: [
        { role: 'user', content: 'run tools' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'call_trunc', type: 'function', function: { name: 'write_file', arguments: '{"path":"a.ts","content":"unterminated' } },
            { id: 'call_arr', type: 'function', function: { name: 'batch', arguments: '["a","b"]' } },
            { id: 'call_dbl', type: 'function', function: { name: 'read_file', arguments: JSON.stringify(JSON.stringify({ path: 'b.ts' })) } },
            { id: 'call_null', type: 'function', function: { name: 'ping', arguments: 'null' } },
            { id: 'call_obj', type: 'function', function: { name: 'stat', arguments: { path: 'c.ts' } as any } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_trunc', content: 'Error: Invalid JSON arguments' },
        { role: 'tool', tool_call_id: 'call_arr', content: 'Error: Expected object' },
        { role: 'tool', tool_call_id: 'call_dbl', content: 'ok' },
        { role: 'tool', tool_call_id: 'call_null', content: 'pong' },
        { role: 'tool', tool_call_id: 'call_obj', content: 'exists' },
      ],
    } as any);
    const anthFromChat = canonicalToAnthropicPayload(chatIr, regModel);
    const anthInputs = new Map<string, unknown>(
      (anthFromChat.messages as any[])
        .flatMap((m) => Array.isArray(m.content) ? m.content : [])
        .filter((b) => b.type === 'tool_use')
        .map((b) => [b.id, b.input]),
    );
    assert.deepEqual(anthInputs.get('call_trunc'), { raw: '{"path":"a.ts","content":"unterminated' });
    assert.deepEqual(anthInputs.get('call_arr'), { raw: '["a","b"]' });
    assert.deepEqual(anthInputs.get('call_dbl'), { path: 'b.ts' });
    assert.deepEqual(anthInputs.get('call_null'), {});
    assert.deepEqual(anthInputs.get('call_obj'), { path: 'c.ts' });

    const gemFromChat = canonicalToGooglePayload(chatIr, regModel);
    const gemArgsByName = new Map<string, unknown>(
      (gemFromChat.contents as any[])
        .flatMap((c) => c.parts ?? [])
        .filter((p) => p.functionCall)
        .map((p) => [p.functionCall.name, p.functionCall.args]),
    );
    assert.deepEqual(gemArgsByName.get('write_file'), { raw: '{"path":"a.ts","content":"unterminated' });
    assert.deepEqual(gemArgsByName.get('batch'), { raw: '["a","b"]' });
    assert.deepEqual(gemArgsByName.get('read_file'), { path: 'b.ts' });
    assert.deepEqual(gemArgsByName.get('ping'), {});
    assert.deepEqual(gemArgsByName.get('stat'), { path: 'c.ts' });

    // 3. Anthropic inbound non-standard string tool_use.input must not be double-encoded.
    const anthInIr = anthropicRequestToIR({
      model: 'minimax-coding-plan/DeepSeek-Flash',
      max_tokens: 64,
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu_empty', name: 'ping', input: '' },
            { type: 'tool_use', id: 'tu_str_json', name: 'read', input: '{"path":"x.ts"}' },
            { type: 'tool_use', id: 'tu_raw', name: 'patch', input: 'not json' },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_empty', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'tu_str_json', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'tu_raw', content: 'err' },
          ],
        },
      ],
    });
    const anthRoundtrip = canonicalToAnthropicPayload(anthInIr, regModel);
    const rtInputs = new Map<string, unknown>(
      (anthRoundtrip.messages as any[])
        .flatMap((m) => Array.isArray(m.content) ? m.content : [])
        .filter((b) => b.type === 'tool_use')
        .map((b) => [b.id, b.input]),
    );
    assert.deepEqual(rtInputs.get('tu_empty'), {});
    assert.deepEqual(rtInputs.get('tu_str_json'), { path: 'x.ts' });
    assert.deepEqual(rtInputs.get('tu_raw'), { raw: 'not json' });

    // Upstream responses with string/object arguments normalize cleanly without double-encoding.
    const anthRespIr = anthropicResponseToIR({
      id: 'msg_1',
      model: 'm',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: '{"path":"r.ts"}' }],
    });
    assert.equal(anthRespIr.output[0]?.type === 'tool_call' ? anthRespIr.output[0].arguments : '', '{"path":"r.ts"}');

    const chatRespIr = chatResponseToIR({
      id: 'chatcmpl_1',
      object: 'chat.completion',
      created: 1,
      model: 'm',
      choices: [{
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: { path: 'r.ts' } as any } }],
        },
      }],
    });
    assert.equal(chatRespIr.output[0]?.type === 'tool_call' ? chatRespIr.output[0].arguments : '', '{"path":"r.ts"}');

    // 4. Native-chain visible normalization survives non-object history on Anthropic/Gemini wires.
    assert.ok(normalizeVisibleInput(projected.input, 'anthropic-messages') !== null);
    assert.ok(normalizeVisibleInput(chatIr.input, 'anthropic-messages') !== null);
    assert.ok(normalizeVisibleInput(chatIr.input, 'google-gemini') !== null);

    // 5. Response direction stays strict: malformed fresh tool_call output still fails with tool_arguments,
    //    while whitespace / null / double-encoded objects decode cleanly.
    const anthCleanResp = canonicalToAnthropicResponse({
      status: 'completed',
      reason: 'tool_calls',
      output: [
        { type: 'tool_call', id: 'c_ws', callId: 'c_ws', name: 'ping', arguments: '   ' },
        { type: 'tool_call', id: 'c_dbl', callId: 'c_dbl', name: 'read', arguments: JSON.stringify(JSON.stringify({ path: 'a.ts' })) },
      ],
    }, 'm');
    assert.deepEqual((anthCleanResp.content as any[])[0].input, {});
    assert.deepEqual((anthCleanResp.content as any[])[1].input, { path: 'a.ts' });

    assert.throws(
      () => canonicalToAnthropicResponse({
        status: 'completed',
        reason: 'tool_calls',
        output: [{ type: 'tool_call', id: 'c_bad', callId: 'c_bad', name: 'write', arguments: '{"broken' }],
      }, 'm'),
      (err: unknown) => err instanceof IrUnsupportedError && err.code === 'tool_arguments',
    );
    assert.throws(
      () => canonicalToGoogleResponseObject({
        status: 'completed',
        reason: 'tool_calls',
        output: [{ type: 'tool_call', id: 'c_bad', callId: 'c_bad', name: 'write', arguments: '{"broken' }],
      }, 'm'),
      (err: unknown) => err instanceof IrUnsupportedError && err.code === 'tool_arguments',
    );

    // 6. Self-audit edge cases:
    //    (a) Responses custom_tool_call whose freeform text happens to be "null" or JSON-like
    //        keeps `{ input: raw }` unconditionally without losing bytes or changing shape.
    const customEdgeIr = responsesRequestToIR({
      model: 'm',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
        { type: 'custom_tool_call', id: 'ctc_null', call_id: 'call_c_null', name: 'raw_tool', input: 'null' },
        { type: 'custom_tool_call_output', call_id: 'call_c_null', output: 'ok' },
        { type: 'custom_tool_call', id: 'ctc_json', call_id: 'call_c_json', name: 'raw_tool', input: '{"a":1}' },
        { type: 'custom_tool_call_output', call_id: 'call_c_json', output: 'ok' },
      ],
    });
    const anthCustomEdge = canonicalToAnthropicPayload(customEdgeIr, regModel);
    const customEdgeInputs = (anthCustomEdge.messages as any[])
      .flatMap((m) => Array.isArray(m.content) ? m.content : [])
      .filter((b) => b.type === 'tool_use')
      .map((b) => b.input);
    assert.deepEqual(customEdgeInputs, [{ input: 'null' }, { input: '{"a":1}' }]);

    const gemCustomEdge = canonicalToGooglePayload(customEdgeIr, regModel);
    const gemCustomEdgeArgs = (gemCustomEdge.contents as any[])
      .flatMap((c) => c.parts ?? [])
      .filter((p) => p.functionCall)
      .map((p) => p.functionCall.args);
    assert.deepEqual(gemCustomEdgeArgs, [{ input: 'null' }, { input: '{"a":1}' }]);

    //    (b) Double-encoded literal '"null"' is NOT collapsed to {} (request wraps as { raw }, response refuses).
    const doubleNullIr = baseReq([
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'q' }] },
      { type: 'tool_call', id: 'c_dn', callId: 'c_dn', name: 'fn', arguments: '"null"' },
      { type: 'tool_result', callId: 'c_dn', content: [{ type: 'text', text: 'err' }] },
    ]);
    const anthDoubleNull = canonicalToAnthropicPayload(doubleNullIr, regModel);
    assert.deepEqual(anthDoubleNull.messages[1].content[0].input, { raw: '"null"' });
    assert.throws(
      () => canonicalToAnthropicResponse({
        status: 'completed',
        reason: 'tool_calls',
        output: [{ type: 'tool_call', id: 'c_dn', callId: 'c_dn', name: 'fn', arguments: '"null"' }],
      }, 'm'),
      (err: unknown) => err instanceof IrUnsupportedError && err.code === 'tool_arguments',
    );

    //    (c) Gemini inbound normalizes non-standard string/array functionCall.args without silently blanking to {}.
    const gemInIr = googleRequestToIR({
      contents: [
        { role: 'user', parts: [{ text: 'go' }] },
        {
          role: 'model',
          parts: [
            { functionCall: { id: 'g1', name: 'read', args: '{"path":"g.ts"}' } },
            { functionCall: { id: 'g2', name: 'batch', args: ['x'] } },
          ],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { id: 'g1', name: 'read', response: { result: 'ok' } } },
            { functionResponse: { id: 'g2', name: 'batch', response: { result: 'err' } } },
          ],
        },
      ],
    }, { model: 'm', stream: false });
    const anthFromGem = canonicalToAnthropicPayload(gemInIr, regModel);
    const gemToAnthInputs = (anthFromGem.messages as any[])
      .flatMap((m) => Array.isArray(m.content) ? m.content : [])
      .filter((b) => b.type === 'tool_use')
      .map((b) => b.input);
    assert.deepEqual(gemToAnthInputs, [{ path: 'g.ts' }, { raw: '["x"]' }]);

    //    (d) Anthropic streaming decoder matches buffered reader when content_block_start carries a string input.
    const anthDec = new AnthropicMessagesStreamDecoder();
    const decEvents = [
      ...anthDec.push({ type: 'message_start', message: { id: 'msg_s', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } }),
      ...anthDec.push({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_s', name: 'read', input: '{"path":"s.ts"}' } }),
      ...anthDec.push({ type: 'content_block_stop', index: 0 }),
      ...anthDec.push({ type: 'message_stop' }),
    ];
    const doneTool = decEvents.find((e) => e.type === 'response.output_item.done' && e.item.type === 'tool_call');
    assert.equal(doneTool?.type === 'response.output_item.done' && doneTool.item.type === 'tool_call' ? doneTool.item.arguments : '', '{"path":"s.ts"}');

    //    (e) Full 4x4 normal-path matrix: valid JSON object arguments remain byte/object-exact across every pair.
    const normalArgs = { path: 'src/index.ts', line: 42 };
    const normalJson = JSON.stringify(normalArgs);
    const inboundNormal: CanonicalRequest[] = [
      chatRequestToIR({
        model: 'm',
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: '', tool_calls: [{ id: 'call_n', type: 'function', function: { name: 'read', arguments: normalJson } }] },
          { role: 'tool', tool_call_id: 'call_n', content: 'ok' },
        ],
      } as any),
      responsesRequestToIR({
        model: 'm',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
          { type: 'function_call', id: 'fc_n', call_id: 'call_n', name: 'read', arguments: normalJson },
          { type: 'function_call_output', call_id: 'call_n', output: 'ok' },
        ],
      }),
      anthropicRequestToIR({
        model: 'm',
        max_tokens: 64,
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'call_n', name: 'read', input: normalArgs }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_n', content: 'ok' }] },
        ],
      }),
      googleRequestToIR({
        contents: [
          { role: 'user', parts: [{ text: 'hi' }] },
          { role: 'model', parts: [{ functionCall: { id: 'call_n', name: 'read', args: normalArgs } }] },
          { role: 'user', parts: [{ functionResponse: { id: 'call_n', name: 'read', response: { result: 'ok' } } }] },
        ],
      }, { model: 'm', stream: false }),
    ];
    for (const ir of inboundNormal) {
      const chatWire = irToChatRequest(ir, 'm', { carrierExtensions: false });
      const chatCall = (chatWire.messages as any[]).find((m) => m.role === 'assistant')?.tool_calls?.[0];
      assert.deepEqual(JSON.parse(chatCall.function.arguments), normalArgs);

      const respWire = canonicalToResponsesPayload(ir, regModel, false);
      const respCallItem = (respWire.input as any[]).find((i) => i.type === 'function_call');
      assert.deepEqual(JSON.parse(respCallItem.arguments), normalArgs);

      const anthWire = canonicalToAnthropicPayload(ir, regModel);
      const anthCallBlock = (anthWire.messages as any[]).flatMap((m) => Array.isArray(m.content) ? m.content : []).find((b) => b.type === 'tool_use');
      assert.deepEqual(anthCallBlock.input, normalArgs);

      const gemWire = canonicalToGooglePayload(ir, regModel);
      const gemCallPart = (gemWire.contents as any[]).flatMap((c) => c.parts ?? []).find((p) => p.functionCall);
      assert.deepEqual(gemCallPart.functionCall.args, normalArgs);
    }
  });
});
