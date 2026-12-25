import { describe, expect, test } from 'bun:test';
import type { ModelRegistration } from '../../src/config/types.js';
import type { CanonicalRequest, CanonicalResponse, InputItem } from '../../src/ir/types.js';
import { IrUnsupportedError } from '../../src/ir/errors.js';
import {
  chatRequestToIR,
  chatResponseToIR,
  irToChatRequest,
  irToChatResponse,
} from '../../src/ir/adapters/openai-chat.js';
import { ChatEventEncoder, ChatStreamDecoder } from '../../src/ir/adapters/openai-chat-stream.js';
import {
  canonicalToResponsesPayload,
  responsesRequestToIR,
} from '../../src/ir/adapters/openai-responses.js';
import {
  OpenAIResponsesEventEncoder,
  canonicalToResponsesObject,
  defaultResponsesEcho,
  newResponseStreamSequence,
} from '../../src/ir/adapters/openai-responses-output.js';
import { OpenAIResponsesStreamDecoder } from '../../src/ir/adapters/openai-responses-stream.js';
import {
  AnthropicMessagesEventEncoder,
  anthropicRequestToIR,
  canonicalToAnthropicPayload,
  canonicalToAnthropicResponse,
} from '../../src/ir/adapters/anthropic-messages.js';
import {
  canonicalToGooglePayload,
  googleResponseToIR,
} from '../../src/ir/adapters/google-gemini.js';
import {
  GoogleGeminiEventEncoder,
  canonicalToGoogleResponseObject,
  googleRequestToIR,
} from '../../src/ir/adapters/google-gemini-compat.js';
import { GoogleGeminiStreamDecoder } from '../../src/ir/adapters/google-gemini-stream.js';
import { degradedToolResultParts } from '../../src/ir/adapters/tool-error.js';
import { canonicalResponseToEvents, createEventAccumulator } from '../../src/ir/stream.js';
import { stripForeignOpaqueState } from '../../src/ir/opaque-state.js';
import {
  assertCanonicalRequestSupported,
  assertCanonicalStreamEventSupported,
} from '../../src/ir/validate.js';
import { applyCompression } from '../../src/compression/index.js';
import { compactCrossProtocolContext } from '../../src/compression/cross-protocol.js';
import { attachNativeChain, materializeNode } from '../../src/native-chain/chain.js';
import { draftFromClientItems, draftFromResponse, normalizeVisibleInput } from '../../src/native-chain/visible.js';
import { buildDecisionRequest } from '../../src/protocols/systemone/convert.js';
import { virtualModelsDevBlock } from '../../src/providers/virtual-meta.js';
import { resolveEffectiveCapabilities } from '../../src/ir/capabilities.js';

const model = {
  id: 'test/model',
  provider: 'test',
  upstreamModel: 'upstream-model',
  tier: 'plus',
  pricing: { input: 1, output: 1, cacheRead: 0.1 },
} as ModelRegistration;

describe('multimodal & attachment fidelity across all 5 protocols', () => {
  test('parses multiline RFC 2045 base64 data URLs and parameterised MIME cleanly across carriers', () => {
    const multilinePng = 'data:image/png;charset=utf-8;base64,iVBOR\r\nw0KGgo=\n';
    const chatIr = chatRequestToIR({
      model: 'auto',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'inspect' },
          { type: 'image_url', image_url: { url: multilinePng, detail: 'high' } },
        ],
      }],
    });
    const chatMsg = chatIr.input[0]!;
    expect(chatMsg.type === 'message' && chatMsg.content[1]).toEqual({
      type: 'image',
      source: { kind: 'base64', mediaType: 'image/png;charset=utf-8', data: 'iVBORw0KGgo=' },
      detail: 'high',
    });

    // Anthropic and Gemini receive strict bare MIME without `;charset=utf-8` or embedded newlines.
    const anthropicPayload = canonicalToAnthropicPayload(chatIr, model);
    expect(anthropicPayload.messages[0].content[1]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
    });
    const geminiPayload = canonicalToGooglePayload(chatIr, model);
    expect(geminiPayload.contents[0].parts[1]).toEqual({
      inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    });
    // Responses keeps the declared parameterised data URL intact (no embedded newlines).
    const responsesPayload = canonicalToResponsesPayload(chatIr, model);
    expect(responsesPayload.input[0].content[1]).toEqual({
      type: 'input_image',
      image_url: 'data:image/png;charset=utf-8;base64,iVBORw0KGgo=',
      detail: 'high',
    });

    // Responses input_file accepts both multiline data URLs and strict bare base64.
    const respIr = responsesRequestToIR({
      model: 'auto',
      input: [{
        role: 'user',
        content: [
          { type: 'input_file', filename: 'notes.txt', file_data: 'data:text/plain;charset=utf-8;base64,aGVs\nbG8=' },
          { type: 'input_file', filename: 'doc.pdf', file_data: 'JVBERi0x' },
        ],
      }],
    });
    const anthropicFromResp = canonicalToAnthropicPayload(respIr, model);
    expect(anthropicFromResp.messages[0].content).toEqual([
      {
        type: 'document',
        title: 'notes.txt',
        source: { type: 'text', media_type: 'text/plain', data: 'hello' },
      },
      {
        type: 'document',
        title: 'doc.pdf',
        source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0x' },
      },
    ]);
  });

  test('Chat inbound parses modern file and input_audio parts for capable wires while keeping portable Chat strict', () => {
    const ir = chatRequestToIR({
      model: 'auto',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'summarize' },
          { type: 'file', file: { filename: 'report.pdf', file_data: 'data:application/pdf;base64,JVBERi0=' } },
        ],
      }],
    });
    expect(canonicalToAnthropicPayload(ir, model).messages[0].content[1]).toEqual({
      type: 'document',
      title: 'report.pdf',
      source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
    });
    expect(canonicalToResponsesPayload(ir, model).input[0].content[1]).toEqual({
      type: 'input_file',
      filename: 'report.pdf',
      file_data: 'data:application/pdf;base64,JVBERi0=',
    });
    expect(canonicalToGooglePayload(ir, model).contents[0].parts[1]).toEqual({
      inlineData: { mimeType: 'application/pdf', data: 'JVBERi0=' },
    });
    // Portable openai-chat still refuses file_part on egress so dial-wire structural skip routes to capable wires.
    expect(() => assertCanonicalRequestSupported(ir, 'openai-chat')).toThrow(IrUnsupportedError);

    const audioIr = chatRequestToIR({
      model: 'auto',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'transcribe' },
          { type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } },
        ],
      }],
    });
    expect(canonicalToGooglePayload(audioIr, model).contents[0].parts[1]).toEqual({
      inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' },
    });
    expect(() => assertCanonicalRequestSupported(audioIr, 'openai-chat')).toThrow(IrUnsupportedError);
    expect(() => assertCanonicalRequestSupported(audioIr, 'openai-responses')).toThrow(IrUnsupportedError);
    expect(() => assertCanonicalRequestSupported(audioIr, 'anthropic-messages')).toThrow(IrUnsupportedError);
  });

  test('Responses preserves prompt_cache_breakpoint on input_image/input_file and detail="original"', () => {
    // Anthropic cache_control on image and document translates onto Responses part breakpoints (ADR-0052).
    const fromAnthropic = anthropicRequestToIR({
      model: 'auto',
      max_tokens: 64,
      messages: [{
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'url', url: 'https://example.test/a.png' },
            cache_control: { type: 'ephemeral' },
          },
          {
            type: 'document',
            title: 'spec.pdf',
            source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
            cache_control: { type: 'ephemeral' },
          },
        ],
      }],
    });
    const toResponses = canonicalToResponsesPayload(fromAnthropic, model);
    expect(toResponses.input[0].content).toEqual([
      {
        type: 'input_image',
        image_url: 'https://example.test/a.png',
        prompt_cache_breakpoint: { mode: 'explicit' },
      },
      {
        type: 'input_file',
        file_data: 'data:application/pdf;base64,JVBERi0=',
        filename: 'spec.pdf',
        prompt_cache_breakpoint: { mode: 'explicit' },
      },
    ]);

    // Responses round-trip keeps both part breakpoints and detail='original'.
    const nativeResponses = responsesRequestToIR({
      model: 'auto',
      input: [{
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_image',
            image_url: 'https://example.test/raw.png',
            detail: 'original',
            prompt_cache_breakpoint: { mode: 'explicit' },
          },
          {
            type: 'input_file',
            file_id: 'file_123',
            filename: 'a.pdf',
            prompt_cache_breakpoint: { mode: 'explicit' },
          },
        ],
      }],
    });
    const roundTripped = canonicalToResponsesPayload(nativeResponses, model);
    expect(roundTripped.input[0].content).toEqual([
      {
        type: 'input_image',
        image_url: 'https://example.test/raw.png',
        detail: 'original',
        prompt_cache_breakpoint: { mode: 'explicit' },
      },
      {
        type: 'input_file',
        file_id: 'file_123',
        filename: 'a.pdf',
        prompt_cache_breakpoint: { mode: 'explicit' },
      },
    ]);

    // detail='original' maps cleanly to 'high' on portable openai-chat (never emits illegal 'original').
    const imageOnlyResponses = responsesRequestToIR({
      model: 'auto',
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', image_url: 'https://example.test/raw.png', detail: 'original' }],
      }],
    });
    const toChat = irToChatRequest(imageOnlyResponses, 'upstream', { carrierExtensions: false });
    expect(toChat.messages[0]!.content).toEqual([
      { type: 'image_url', image_url: { url: 'https://example.test/raw.png', detail: 'high' } },
    ]);
  });

  test('Anthropic document round-trips text source, context, citations and tool_result text cache_control', () => {
    const ir = anthropicRequestToIR({
      model: 'auto',
      max_tokens: 128,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'document',
              title: 'handbook.txt',
              context: 'Internal policy v2, authoritative.',
              citations: { enabled: true },
              cache_control: { type: 'ephemeral' },
              source: { type: 'text', media_type: 'text/plain', data: 'Rule 1: verify everything.' },
            },
            { type: 'text', text: 'Summarize rule 1' },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} }],
        },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [{ type: 'text', text: 'cached tool body', cache_control: { type: 'ephemeral' } }],
          }],
        },
      ],
    });

    // Anthropic -> Anthropic: source.type stays "text" (not illegal base64+text/plain), context/citations/cache survive.
    const toAnthropic = canonicalToAnthropicPayload(ir, model);
    expect(toAnthropic.messages[0].content[0]).toEqual({
      type: 'document',
      title: 'handbook.txt',
      context: 'Internal policy v2, authoritative.',
      citations: { enabled: true },
      cache_control: { type: 'ephemeral' },
      source: { type: 'text', media_type: 'text/plain', data: 'Rule 1: verify everything.' },
    });
    // Tool result text block with cache_control must stay array-shaped so cache_control is not flattened away.
    expect(toAnthropic.messages[2].content[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 'toolu_1',
      content: [{ type: 'text', text: 'cached tool body', cache_control: { type: 'ephemeral' } }],
    });

    // Cross-protocol: document.context reaches Responses and Gemini as deterministic prompt-bearing text.
    const portableIr = structuredClone(ir);
    const document = portableIr.input[0];
    if (document?.type !== 'message' || document.content[0]?.type !== 'file') throw new Error('Expected document');
    delete document.content[0].vendor;
    const toResponses = canonicalToResponsesPayload(portableIr, model);
    expect(toResponses.input[0].content).toEqual([
      { type: 'input_text', text: '[Document context (handbook.txt)]: Internal policy v2, authoritative.' },
      {
        type: 'input_file',
        filename: 'handbook.txt',
        file_data: `data:text/plain;base64,${Buffer.from('Rule 1: verify everything.', 'utf8').toString('base64')}`,
        prompt_cache_breakpoint: { mode: 'explicit' },
      },
      { type: 'input_text', text: 'Summarize rule 1' },
    ]);

    const toGemini = canonicalToGooglePayload(portableIr, model);
    expect(toGemini.contents[0].parts).toEqual([
      { text: '[Document context (handbook.txt)]: Internal policy v2, authoritative.' },
      { inlineData: { mimeType: 'text/plain', data: Buffer.from('Rule 1: verify everything.', 'utf8').toString('base64') } },
      { text: 'Summarize rule 1' },
    ]);
  });

  test('Anthropic document citation settings survive on their carrier and refuse every foreign wire', () => {
    const sources = [
      { type: 'text', media_type: 'text/plain', data: 'text' },
      { type: 'base64', media_type: 'application/pdf', data: 'cGRm' },
      { type: 'url', url: 'https://example.test/document.pdf' },
      { type: 'file', file_id: 'file_123' },
      { type: 'content', content: [{ type: 'text', text: 'text' }] },
    ];
    for (const source of sources) {
      for (const toolResult of [false, true]) {
        const document = { type: 'document', source, citations: { enabled: true } };
        const content = toolResult ? [{ type: 'tool_result', tool_use_id: 'call_1', content: [document] }] : [document];
        const messages = toolResult
          ? [{ role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'read', input: {} }] }, { role: 'user', content }]
          : [{ role: 'user', content }];
        const ir = anthropicRequestToIR({ model: 'auto', max_tokens: 128, messages });
        expect(JSON.stringify(canonicalToAnthropicPayload(ir, model))).toContain('"citations":{"enabled":true}');
        for (const protocol of ['openai-chat', 'openai-responses', 'google-gemini'] as const) {
          expect(() => assertCanonicalRequestSupported(ir, protocol)).toThrow(/citation configuration/i);
        }
      }
    }
  });

  test('Gemini native tool results refuse text after media instead of reordering it', () => {
    const geminiModel = { ...model, compatibility: { multimodalToolResult: true } };
    const request = (content: unknown[]) => anthropicRequestToIR({
      model: 'auto', max_tokens: 128,
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'read', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content }] },
      ],
    });
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } };
    const text = { type: 'text', text: 'description' };
    expect(() => canonicalToGooglePayload(request([text, image]), geminiModel)).not.toThrow();
    expect(() => canonicalToGooglePayload(request([text, image, text]), geminiModel)).toThrow(/Text following media/i);
    const nested = { type: 'document', source: { type: 'content', content: [image, text] } };
    expect(() => canonicalToGooglePayload(request([nested]), geminiModel)).toThrow(/Text following media/i);
  });

  test('Gemini preserves fileData.mimeType on round-trip and reads multimodal functionResponse.parts', () => {
    const ir = googleRequestToIR({
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'Check this file' },
            { fileData: { fileUri: 'gs://bucket/report.pdf', mimeType: 'application/pdf' } },
          ],
        },
        {
          role: 'model',
          parts: [{ functionCall: { id: 'call_shot', name: 'capture', args: {} } }],
        },
        {
          role: 'user',
          parts: [{
            functionResponse: {
              id: 'call_shot',
              name: 'capture',
              response: { status: 'ok' },
              parts: [
                { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
                { displayName: 'page.pdf', fileData: { fileUri: 'https://example.test/page.pdf', mimeType: 'application/pdf' } },
              ],
            },
          }],
        },
      ],
    });

    // Gemini -> Gemini preserves fileData.mimeType on the message attachment; tool_result media degrades per ADR-0054.
    const toGemini = canonicalToGooglePayload(ir, model);
    expect(toGemini.contents[0].parts[1]).toEqual({
      fileData: { fileUri: 'gs://bucket/report.pdf', mimeType: 'application/pdf' },
    });
    expect(degradedToolResultParts(ir, 'google-gemini')).toBe(2);

    // Gemini -> Anthropic preserves functionResponse.parts natively inside tool_result!
    const toAnthropic = canonicalToAnthropicPayload(ir, model);
    expect(toAnthropic.messages[2].content[0]).toMatchObject({
      type: 'tool_result',
      content: [
        { type: 'text', text: '{"status":"ok"}' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
        { type: 'document', title: 'page.pdf', source: { type: 'url', url: 'https://example.test/page.pdf' } },
      ],
    });

    // Gemini -> Responses preserves functionResponse.parts natively inside function_call_output!
    const toResponses = canonicalToResponsesPayload(ir, model);
    const toolOut = toResponses.input.find((i: Record<string, unknown>) => i.type === 'function_call_output');
    expect(toolOut.output).toEqual([
      { type: 'input_text', text: '{"status":"ok"}' },
      { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' },
      { type: 'input_file', file_url: 'https://example.test/page.pdf', filename: 'page.pdf' },
    ]);
  });

  test('Gemini multimodal output (image/audio/file) round-trips buffered & streamed and survives native-chain, while non-Gemini outputs keep strict refusal', () => {
    const upstreamBuffered = {
      candidates: [{
        index: 0,
        content: {
          role: 'model',
          parts: [
            { text: 'Here is the generated image:' },
            { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' }, thoughtSignature: 'sig-img-1' },
            { inline_data: { mime_type: 'audio/wav', data: 'UklGRg==' } },
            { fileData: { fileUri: 'gs://bucket/out.pdf', mimeType: 'application/pdf' } },
          ],
        },
        finishReason: 'STOP',
      }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
    };

    const irResp = googleResponseToIR(upstreamBuffered);
    // Buffered Gemini -> Gemini round-trip keeps every media part and thoughtSignature.
    const encodedBuffered = canonicalToGoogleResponseObject(irResp, 'gemini-image');
    expect(encodedBuffered.candidates[0].content.parts).toEqual([
      { text: 'Here is the generated image:' },
      { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' }, thoughtSignature: 'sig-img-1' },
      { inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } },
      { fileData: { fileUri: 'gs://bucket/out.pdf', mimeType: 'application/pdf' } },
    ]);

    // Streaming parity: decoder -> accumulator + encoder emit each media part exactly once.
    const decoder = new GoogleGeminiStreamDecoder();
    const acc = createEventAccumulator();
    const encoder = new GoogleGeminiEventEncoder();
    const streamedParts: unknown[] = [];
    for (const event of [...decoder.push(upstreamBuffered), ...decoder.finish()]) {
      acc.push(event);
      for (const chunk of encoder.encode(event, 'gemini-image')) {
        const parts = chunk.candidates?.[0]?.content?.parts ?? [];
        streamedParts.push(...parts);
      }
    }
    const accumulated = acc.finish();
    expect(accumulated.output).toHaveLength(4);
    expect(streamedParts).toEqual([
      { text: 'Here is the generated image:' },
      { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' }, thoughtSignature: 'sig-img-1' },
      { inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } },
      { fileData: { fileUri: 'gs://bucket/out.pdf', mimeType: 'application/pdf' } },
    ]);

    // Native-chain: Gemini multimodal output + thoughtSignature projects cleanly into ONE
    // merged assistant message (no duplicate message injection) and keeps sig-img-1 intact.
    const turn1User: InputItem[] = [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'draw a cat' }] }];
    const norm1 = normalizeVisibleInput(turn1User, 'google-gemini')!;
    const userNodes = draftFromClientItems(turn1User, norm1).map((d, idx) => materializeNode(d, idx + 1, 1));
    const respDraft = draftFromResponse(irResp.output, 'google-gemini', 2, 'google-gemini');
    expect(respDraft).not.toBeNull();
    expect(respDraft!.native).toHaveLength(1);
    const respNode = materializeNode(respDraft!, userNodes.length + 1, 2);

    const turn2Client: InputItem[] = [
      ...turn1User,
      {
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Here is the generated image:' },
          { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'iVBORw0KGgo=' }, signature: 'sig-img-1' },
          { type: 'audio', source: { kind: 'base64', mediaType: 'audio/wav', data: 'UklGRg==' } },
          { type: 'file', source: { kind: 'url', url: 'gs://bucket/out.pdf', mediaType: 'application/pdf' } },
        ],
      },
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'make it blue' }] },
    ];
    const attached = attachNativeChain({
      inboundWire: 'google-gemini',
      targetProtocol: 'google-gemini',
      clientInput: turn2Client,
      candidateInput: turn2Client,
      snapshot: {
        v: 1,
        scopeKey: 'k',
        sessionId: 's',
        targetKey: 't',
        inboundWire: 'google-gemini',
        updatedAt: 2,
        nodes: [...userNodes, respNode],
      },
    });
    expect(attached.outcome).toBe('attached');
    expect(attached.droppedNativeItems).toBe(0);
    const assistantMessages = attached.input.filter(
      (i): i is Extract<InputItem, { type: 'message' }> => i.type === 'message' && i.role === 'assistant',
    );
    expect(assistantMessages).toHaveLength(1);
    const restoredImg = assistantMessages[0]!.content.find((p) => p.type === 'image');
    expect(restoredImg && 'signature' in restoredImg ? restoredImg.signature : undefined).toBe('sig-img-1');

    // Cross-protocol native-chain: multi-part Gemini text response with thoughtSignature on a
    // trailing part restores cleanly when an Anthropic client replays without signatures.
    const multiPartGeminiText = googleResponseToIR({
      candidates: [{
        index: 0,
        content: {
          role: 'model',
          parts: [
            { text: 'part one' },
            { text: 'part two', thoughtSignature: 'sig-text-2' },
          ],
        },
        finishReason: 'STOP',
      }],
    });
    const anthUser: InputItem[] = [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }];
    const anthUserNodes = draftFromClientItems(anthUser, normalizeVisibleInput(anthUser, 'anthropic-messages')!)
      .map((d, idx) => materializeNode(d, idx + 1, 1));
    const crossDraft = draftFromResponse(multiPartGeminiText.output, 'anthropic-messages', 2, 'google-gemini')!;
    const crossRespNode = materializeNode(crossDraft, anthUserNodes.length + 1, 2);
    const anthTurn2: InputItem[] = [
      ...anthUser,
      { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'part one' }, { type: 'text', text: 'part two' }] },
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'next' }] },
    ];
    const crossAttached = attachNativeChain({
      inboundWire: 'anthropic-messages',
      targetProtocol: 'google-gemini',
      clientInput: anthTurn2,
      candidateInput: anthTurn2,
      snapshot: {
        v: 1,
        scopeKey: 'k2',
        sessionId: 's2',
        targetKey: 't2',
        inboundWire: 'anthropic-messages',
        updatedAt: 2,
        nodes: [...anthUserNodes, crossRespNode],
      },
    });
    expect(crossAttached.outcome).toBe('attached');
    expect(crossAttached.droppedNativeItems).toBe(0);
    const crossAssistant = crossAttached.input.filter(
      (i): i is Extract<InputItem, { type: 'message' }> => i.type === 'message' && i.role === 'assistant',
    );
    expect(crossAssistant).toHaveLength(1);
    expect(crossAssistant[0]!.content[1]).toEqual({ type: 'text', text: 'part two', signature: 'sig-text-2' });

    // Non-Gemini/non-Responses surfaces still strictly reject image output on both buffered and streaming paths.
    const imageOnlyResp: CanonicalResponse = {
      status: 'completed',
      output: [{
        type: 'message',
        role: 'assistant',
        content: [{ type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'iVBORw0KGgo=' } }],
      }],
    };
    expect(() => irToChatResponse(imageOnlyResp, 'c', 'm')).toThrow(IrUnsupportedError);
    expect(() => canonicalToAnthropicResponse(imageOnlyResp, 'm')).toThrow(IrUnsupportedError);

    // Cross-protocol image generation output: Gemini image -> Responses image_generation_call (buffered + streamed).
    const respBuffered = canonicalToResponsesObject(imageOnlyResp, { respId: 'resp_img' }, 'm') as { output: Record<string, unknown>[] };
    expect(respBuffered.output).toHaveLength(1);
    expect(respBuffered.output[0]).toMatchObject({ type: 'image_generation_call', status: 'completed', result: 'iVBORw0KGgo=' });
    const respEnc = new OpenAIResponsesEventEncoder('resp_img', 'msg_1', newResponseStreamSequence(), false, defaultResponsesEcho());
    const respStreamed = canonicalResponseToEvents(imageOnlyResp).flatMap((e) => respEnc.encode(e, 'm', imageOnlyResp));
    expect(respStreamed.some((ev) => ev.type === 'response.output_item.done' && (ev.item as Record<string, unknown>).type === 'image_generation_call')).toBe(true);

    // Reverse cross-protocol image generation: Responses image_generation_call -> Gemini inlineData (buffered + streamed).
    const igResp: CanonicalResponse = {
      status: 'completed',
      output: [{
        type: 'extension',
        protocol: 'openai-responses',
        payload: { type: 'image_generation_call', id: 'ig_1', status: 'completed', result: 'R0lGODlh' },
      }],
    };
    const gemFromIg = canonicalToGoogleResponseObject(igResp, 'gemini-image');
    expect(gemFromIg.candidates[0].content.parts).toEqual([{ inlineData: { mimeType: 'image/png', data: 'R0lGODlh' } }]);
    const gemStreamEnc = new GoogleGeminiEventEncoder();
    const gemStreamParts = canonicalResponseToEvents(igResp)
      .flatMap((e) => gemStreamEnc.encode(e, 'gemini-image', igResp))
      .flatMap((chunk) => chunk.candidates?.[0]?.content?.parts ?? []);
    expect(gemStreamParts).toEqual([{ inlineData: { mimeType: 'image/png', data: 'R0lGODlh' } }]);

    const streamEvents = canonicalResponseToEvents(imageOnlyResp);
    expect(() => {
      const chatEnc = new ChatEventEncoder();
      for (const e of streamEvents) chatEnc.encode(e, 'm');
    }).toThrow(IrUnsupportedError);
    expect(() => {
      const anthEnc = new AnthropicMessagesEventEncoder();
      for (const e of streamEvents) anthEnc.encode(e, 'm');
    }).toThrow(IrUnsupportedError);
  });

  test('ADR-0063 model-gated Chat file/audio input+output, Responses input_audio, Gemini 3+ multimodal tool results, and file_id issuer guard', () => {
    const gptAudioModel = {
      ...model,
      upstreamModel: 'gpt-4o-audio-preview',
      modalities: { input: ['text', 'image', 'pdf', 'audio'], output: ['text', 'audio'] },
    } as ModelRegistration;
    const chatAudioReq = chatRequestToIR({
      model: 'gpt-4o-audio-preview',
      modalities: ['text', 'audio'],
      audio: { voice: 'alloy', format: 'wav' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Analyze this PDF and audio' },
            { type: 'file', file: { filename: 'a.pdf', file_data: 'data:application/pdf;base64,JVBERi0=' } },
            { type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } },
          ],
        },
        { role: 'assistant', content: null, audio: { id: 'audio_prev_1' } },
        { role: 'user', content: 'Continue' },
      ],
    });
    const chatWire = irToChatRequest(chatAudioReq, 'gpt-4o-audio-preview', {
      carrierExtensions: false,
      model: gptAudioModel,
    });
    expect(chatWire.modalities).toEqual(['text', 'audio']);
    expect(chatWire.audio).toEqual({ voice: 'alloy', format: 'wav' });
    expect(chatWire.messages[0]!.content).toEqual([
      { type: 'text', text: 'Analyze this PDF and audio' },
      { type: 'file', file: { file_data: 'data:application/pdf;base64,JVBERi0=', filename: 'a.pdf' } },
      { type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } },
    ]);
    expect(chatWire.messages[1]!.audio).toEqual({ id: 'audio_prev_1' });

    // Buffered + streamed Chat audio output parity.
    const chatAudioResp = chatResponseToIR({
      id: 'chatcmpl-audio',
      object: 'chat.completion',
      created: 1,
      model: 'gpt-4o-audio-preview',
      choices: [{
        index: 0,
        finish_reason: 'stop',
        message: {
          role: 'assistant',
          content: null,
          audio: { id: 'audio_out_1', data: 'QUJDRA==', transcript: 'Hello there', expires_at: 123456 },
        },
      }],
    });
    const reEncodedAudio = irToChatResponse(chatAudioResp, 'chatcmpl-audio', 'gpt-4o-audio-preview');
    expect(reEncodedAudio.choices[0]!.message.audio).toEqual({
      id: 'audio_out_1',
      data: 'QUJDRA==',
      transcript: 'Hello there',
      expires_at: 123456,
    });

    const chatDecoder = new ChatStreamDecoder();
    const chatEnc = new ChatEventEncoder();
    const audioAcc = createEventAccumulator();
    const streamedAudioChunks = [
      ...chatDecoder.push({
        id: 'chatcmpl-s',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'gpt-4o-audio-preview',
        choices: [{ index: 0, delta: { role: 'assistant', audio: { id: 'audio_s1', transcript: 'Hi ' } }, finish_reason: null }],
      }),
      ...chatDecoder.push({
        id: 'chatcmpl-s',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'gpt-4o-audio-preview',
        choices: [{ index: 0, delta: { audio: { data: 'QUJD', transcript: 'there' } }, finish_reason: 'stop' }],
      }),
      ...chatDecoder.finish(),
    ].flatMap((ev) => {
      audioAcc.push(ev);
      const frame = chatEnc.encode(ev, 'gpt-4o-audio-preview');
      return frame ? [frame] : [];
    });
    const accAudio = audioAcc.finish();
    const accAudioPart = accAudio.output[0]?.type === 'message' ? accAudio.output[0].content[0] : undefined;
    expect(accAudioPart).toMatchObject({
      type: 'audio',
      id: 'audio_s1',
      transcript: 'Hi there',
      source: { kind: 'base64', mediaType: 'audio/wav', data: 'QUJD' },
    });
    expect(streamedAudioChunks.some((c) => c.choices[0]?.delta.audio?.data === 'QUJD')).toBe(true);

    // Chat <-> Gemini output modality & speechConfig bridging.
    const geminiAudioModel = {
      ...model,
      upstreamModel: 'gemini-2.5-flash',
      modalities: { input: ['text', 'image', 'pdf', 'audio'], output: ['text', 'audio'] },
    } as ModelRegistration;
    // OpenAI assistant.audio.id has no dereferenceable target on Gemini.
    expect(() => canonicalToGooglePayload(chatAudioReq, geminiAudioModel)).toThrow(IrUnsupportedError);
    try {
      canonicalToGooglePayload(chatAudioReq, geminiAudioModel);
    } catch (err) {
      expect(err).toBeInstanceOf(IrUnsupportedError);
      expect((err as IrUnsupportedError).code).toBe('audio_source');
    }
    const portableChatAudioReq = chatRequestToIR({
      model: 'gpt-4o-audio-preview',
      modalities: ['text', 'audio'],
      audio: { voice: 'alloy', format: 'wav' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Transcribe this audio' },
            { type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } },
          ],
        },
      ],
    });
    const gemAudioPayload = canonicalToGooglePayload(portableChatAudioReq, geminiAudioModel);
    expect(gemAudioPayload.generationConfig.responseModalities).toEqual(['TEXT', 'AUDIO']);
    expect(gemAudioPayload.generationConfig.speechConfig).toEqual({
      voiceConfig: { prebuiltVoiceConfig: { voiceName: 'alloy' } },
    });
    expect(gemAudioPayload.contents[0].parts).toEqual([
      { text: 'Transcribe this audio' },
      { inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } },
    ]);

    // Responses input_audio gated by model.modalities.input containing 'audio'.
    const respAudioReq = responsesRequestToIR({
      model: 'gpt-4o',
      input: [{
        role: 'user',
        content: [{ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }],
      }],
    });
    expect(() => canonicalToResponsesPayload(respAudioReq, model)).toThrow(IrUnsupportedError);
    const respAudioPayload = canonicalToResponsesPayload(respAudioReq, {
      ...model,
      modalities: { input: ['text', 'audio'] },
    } as ModelRegistration);
    expect(respAudioPayload.input[0].content[0]).toEqual({
      type: 'input_audio',
      input_audio: { data: 'UklGRg==', format: 'wav' },
    });

    // Gemini 3+ native functionResponse.parts vs legacy Gemini [image omitted] degradation.
    const toolMediaIr = anthropicRequestToIR({
      model: 'auto',
      max_tokens: 64,
      messages: [
        { role: 'user', content: 'take screenshot' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_s', name: 'shot', input: {} }] },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_s',
            content: [
              { type: 'text', text: 'captured' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
            ],
          }],
        },
      ],
    });
    const gemini3Model = { ...model, upstreamModel: 'gemini-3-flash', compatibility: { multimodalToolResult: true } } as ModelRegistration;
    expect(degradedToolResultParts(toolMediaIr, 'google-gemini', gemini3Model)).toBe(0);
    expect(degradedToolResultParts(toolMediaIr, 'google-gemini', model)).toBe(1);
    const gemini3Payload = canonicalToGooglePayload(toolMediaIr, gemini3Model);
    const fnResp = gemini3Payload.contents[2].parts[0].functionResponse;
    expect(fnResp.parts).toEqual([{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }]);

    // Cross-vendor file_id issuer guard: OpenAI file_id works Chat <-> Responses, fails fast on Anthropic/Gemini.
    const openaiFileIr = responsesRequestToIR({
      model: 'gpt-5',
      input: [{ role: 'user', content: [{ type: 'input_file', file_id: 'file_openai_1', filename: 'x.pdf' }] }],
    });
    expect(() => assertCanonicalRequestSupported(openaiFileIr, 'openai-chat', { model: gptAudioModel })).not.toThrow();
    expect(() => assertCanonicalRequestSupported(openaiFileIr, 'anthropic-messages')).toThrow(/openai file_id/i);
    expect(() => assertCanonicalRequestSupported(openaiFileIr, 'google-gemini')).toThrow(/openai file_id/i);
    expect(resolveEffectiveCapabilities('google-gemini', gemini3Model).toolResultContent).toBe('native');
  });

  test('ADR-0063 Anthropic source.type="content" and text/markdown expand losslessly; Gemini videoMetadata round-trips; stream accumulator caps base64 media; virtual-meta intersects all modalities', () => {
    const contentDocIr = anthropicRequestToIR({
      model: 'auto',
      max_tokens: 64,
      messages: [{
        role: 'user',
        content: [
          {
            type: 'document',
            title: 'mixed-doc',
            context: 'Quarterly deck',
            citations: { enabled: true },
            source: {
              type: 'content',
              content: [
                { type: 'text', text: 'Slide 1 summary' },
                { type: 'image', source: { type: 'url', url: 'https://example.test/slide1.png' } },
              ],
            },
          },
          {
            type: 'document',
            title: 'readme.md',
            source: { type: 'base64', media_type: 'text/markdown', data: Buffer.from('# Title', 'utf8').toString('base64') },
          },
        ],
      }],
    });
    // Anthropic round-trips source.type="content" verbatim and converts text/markdown to source.type="text".
    const toAnth = canonicalToAnthropicPayload(contentDocIr, model);
    expect(toAnth.messages[0].content[0]).toMatchObject({
      type: 'document',
      title: 'mixed-doc',
      context: 'Quarterly deck',
      citations: { enabled: true },
      source: { type: 'content' },
    });
    expect(toAnth.messages[0].content[1]).toEqual({
      type: 'document',
      title: 'readme.md',
      source: { type: 'text', media_type: 'text/plain', data: '# Title' },
    });
    // Portable Chat expands source.type="content" deterministically without throwing 400.
    const singleContentDoc = anthropicRequestToIR({
      model: 'auto',
      max_tokens: 64,
      messages: [{
        role: 'user',
        content: [{
          type: 'document',
          title: 'mixed-doc',
          context: 'Quarterly deck',
          source: {
            type: 'content',
            content: [
              { type: 'text', text: 'Slide 1 summary' },
              { type: 'image', source: { type: 'url', url: 'https://example.test/slide1.png' } },
            ],
          },
        }],
      }],
    });
    const toChat = irToChatRequest(singleContentDoc, 'upstream', { carrierExtensions: false });
    expect(toChat.messages[0]!.content).toEqual([
      { type: 'text', text: '[Document context (mixed-doc)]: Quarterly deck' },
      { type: 'text', text: 'Slide 1 summary' },
      { type: 'image_url', image_url: { url: 'https://example.test/slide1.png' } },
    ]);

    // Bare string image_url fault tolerance.
    const bareImg = chatRequestToIR({
      model: 'auto',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: 'https://example.test/bare.png' as any }] }],
    });
    expect(bareImg.input[0]?.type === 'message' && bareImg.input[0].content[0]).toEqual({
      type: 'image',
      source: { kind: 'url', url: 'https://example.test/bare.png' },
    });

    // Gemini videoMetadata + responseModalities + speechConfig round-trip.
    const gemVideoIr = googleRequestToIR({
      contents: [{
        role: 'user',
        parts: [{
          fileData: { fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/vid123', mimeType: 'video/mp4' },
          videoMetadata: { startOffset: '10s', endOffset: '30s', fps: 2 },
        }],
      }],
      generationConfig: {
        responseModalities: ['TEXT', 'AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } },
      },
    });
    const gemVideoOut = canonicalToGooglePayload(gemVideoIr, model);
    expect(gemVideoOut.contents[0].parts[0]).toEqual({
      fileData: { fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/vid123', mimeType: 'video/mp4' },
      videoMetadata: { startOffset: '10s', endOffset: '30s', fps: 2 },
    });
    expect(gemVideoOut.generationConfig.responseModalities).toEqual(['TEXT', 'AUDIO']);
    expect(gemVideoOut.generationConfig.speechConfig).toEqual({
      voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } },
    });

    // Stream accumulator enforces maxChars on base64 image payloads (ADR-0055).
    const smallAcc = createEventAccumulator({ maxChars: 16 });
    expect(() => {
      smallAcc.push({ type: 'response.output_item.added', index: 0, item: { type: 'message', role: 'assistant', content: [] } });
      smallAcc.push({
        type: 'response.content_part.added',
        index: 0,
        partIndex: 0,
        part: { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'A'.repeat(32) } },
      });
    }).toThrow(/accumulation cap/);

    // Virtual model block emits full intersected input/output modalities.
    const block = virtualModelsDevBlock({
      memberCount: 2,
      imageInput: true,
      inputModalities: ['text', 'image', 'pdf'],
      outputModalities: ['text', 'audio'],
    });
    expect(block.modalities).toEqual({ input: ['text', 'image', 'pdf'], output: ['text', 'audio'] });
  });

  test('System One decision conversion preserves structured state verbatim without silent truncation', () => {
    const req = buildDecisionRequest({
      state: { text: 'check image', attachment: { mime: 'image/png', uri: 'https://example.test/a.png' } },
      questions: { ok: { type: 'noul' } },
    }, 'auto');
    const userMsg = req.input.find((i) => i.type === 'message' && i.role === 'user');
    const serialized = userMsg && userMsg.type === 'message' && userMsg.content[0]?.type === 'text'
      ? userMsg.content[0].text
      : '';
    expect(serialized).toContain('https://example.test/a.png');
    expect(serialized).toContain('image/png');
  });

  test('intermediate passes (opaque-state strip, RTK compression, context budget) keep attachment metadata intact', async () => {
    const ir: CanonicalRequest = {
      model: 'auto',
      stream: false,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'image',
              source: { kind: 'url', url: 'https://example.test/a.png', mediaType: 'image/png' },
              detail: 'original',
              signature: 'sig-google',
            },
            {
              type: 'file',
              source: { kind: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' },
              filename: 'spec.pdf',
              context: 'Must not be dropped',
              vendor: { 'anthropic-messages': { citations: { enabled: true } } },
            },
          ],
        },
      ],
    };

    const stripped = stripForeignOpaqueState(ir.input, 'anthropic-messages');
    const msg = stripped[0]!;
    expect(msg.type === 'message' && msg.content[0]).toEqual({
      type: 'image',
      source: { kind: 'url', url: 'https://example.test/a.png', mediaType: 'image/png' },
      detail: 'original',
    });
    expect(msg.type === 'message' && msg.content[1]).toEqual({
      type: 'file',
      source: { kind: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' },
      filename: 'spec.pdf',
      context: 'Must not be dropped',
      vendor: { 'anthropic-messages': { citations: { enabled: true } } },
    });

    const copy: CanonicalRequest = JSON.parse(JSON.stringify(ir));
    await applyCompression(copy, { rtk: { enabled: true } });
    expect(copy.input).toEqual(ir.input);

    const budgeted = await compactCrossProtocolContext(copy, 100_000, { rtk: { enabled: true } }, 'm', 'anthropic-messages');
    expect(budgeted.input).toEqual(ir.input);
  });

  test('ADR-0063 cross-protocol streaming audio parity, in-progress image_generation_call, native-chain projection, and chatAudioOutput: false', () => {
    // 1. Chat streaming audio -> Gemini streaming: never emit empty inlineData shell; emit single complete inlineData.
    const chatAudioDecoder = new ChatStreamDecoder();
    const gemAudioEnc = new GoogleGeminiEventEncoder();
    const chatToGemChunks = [
      ...chatAudioDecoder.push({
        id: 'chatcmpl-a2g',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'gpt-4o-audio-preview',
        choices: [{ index: 0, delta: { role: 'assistant', audio: { id: 'aud_1', transcript: 'Hi ' } }, finish_reason: null }],
      }),
      ...chatAudioDecoder.push({
        id: 'chatcmpl-a2g',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'gpt-4o-audio-preview',
        choices: [{ index: 0, delta: { audio: { data: 'QUJD', transcript: 'there' } }, finish_reason: 'stop' }],
      }),
      ...chatAudioDecoder.finish(),
    ].flatMap((ev) => gemAudioEnc.encode(ev, 'gemini-2.5-flash'));
    const gemAudioParts = chatToGemChunks.flatMap((chunk) =>
      ((chunk.candidates as Array<{ content?: { parts?: unknown[] } }> | undefined) ?? [])
        .flatMap((c) => c.content?.parts ?? []),
    );
    expect(gemAudioParts).toEqual([
      { inlineData: { mimeType: 'audio/wav', data: 'QUJD' } },
    ]);

    // 2. Gemini streaming audio -> Chat streaming: emits delta.audio.data once.
    const gemAudioDecoder = new GoogleGeminiStreamDecoder();
    const chatEncFromGem = new ChatEventEncoder();
    const gemToChatChunks = [
      ...gemAudioDecoder.push({
        candidates: [{
          index: 0,
          content: { role: 'model', parts: [{ inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } }] },
          finishReason: 'STOP',
        }],
      }),
      ...gemAudioDecoder.finish(),
    ].flatMap((ev) => {
      const frame = chatEncFromGem.encode(ev, 'gpt-4o-audio-preview');
      return frame ? [frame] : [];
    });
    const gemToChatAudioDeltas = gemToChatChunks
      .map((c) => c.choices[0]?.delta.audio)
      .filter((a) => Boolean(a));
    expect(gemToChatAudioDeltas).toEqual([{ data: 'UklGRg==' }]);

    // Chat -> Chat must NOT double-emit audio on content_part.done after response.audio.delta.
    const chatToChatDecoder = new ChatStreamDecoder();
    const chatToChatEnc = new ChatEventEncoder();
    const chatToChatAudioDeltas = [
      ...chatToChatDecoder.push({
        id: 'chatcmpl-c2c',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'gpt-4o-audio-preview',
        choices: [{ index: 0, delta: { role: 'assistant', audio: { id: 'aud_c', data: 'QUJD' } }, finish_reason: 'stop' }],
      }),
      ...chatToChatDecoder.finish(),
    ]
      .map((ev) => chatToChatEnc.encode(ev, 'gpt-4o-audio-preview'))
      .filter((f): f is NonNullable<typeof f> => Boolean(f))
      .map((c) => c.choices[0]?.delta.audio)
      .filter((a) => Boolean(a));
    expect(chatToChatAudioDeltas).toEqual([{ id: 'aud_c', data: 'QUJD' }]);

    // 3. Stream event validation rejects response.audio.delta on non-audio output wires.
    const audioDeltaEvent = {
      type: 'response.audio.delta' as const,
      index: 0,
      partIndex: 0,
      data: 'QUJD',
    };
    for (const nonAudioWire of ['anthropic-messages', 'openai-responses'] as const) {
      let caught: unknown;
      try {
        assertCanonicalStreamEventSupported(audioDeltaEvent, nonAudioWire);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(IrUnsupportedError);
      expect((caught as IrUnsupportedError).code).toBe('output_part');
    }

    // 4. Responses streaming image_generation_call (in_progress with result: null -> done with base64) -> Gemini.
    const respImgDecoder = new OpenAIResponsesStreamDecoder();
    const gemImgEnc = new GoogleGeminiEventEncoder();
    const respToGemImgChunks = [
      ...respImgDecoder.push({
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'image_generation_call', id: 'ig_1', status: 'in_progress', result: null },
      }),
      ...respImgDecoder.push({
        type: 'response.output_item.done',
        output_index: 0,
        item: { type: 'image_generation_call', id: 'ig_1', status: 'completed', result: 'iVBORw==' },
      }),
      ...respImgDecoder.push({ type: 'response.completed', response: { id: 'resp_ig', status: 'completed', output: [] } }),
    ].flatMap((ev) => gemImgEnc.encode(ev, 'gemini-2.5-flash'));
    const gemImgParts = respToGemImgChunks.flatMap((chunk) =>
      ((chunk.candidates as Array<{ content?: { parts?: unknown[] } }> | undefined) ?? [])
        .flatMap((c) => c.content?.parts ?? []),
    );
    expect(gemImgParts).toEqual([
      { inlineData: { mimeType: 'image/png', data: 'iVBORw==' } },
    ]);

    // 5. native-chain visible projection keeps unlocked multimodal inputs intact (no null fallback).
    const chatMultimodalItems: InputItem[] = [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect both' },
          { type: 'file', filename: 'a.pdf', source: { kind: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' } },
          { type: 'audio', source: { kind: 'base64', mediaType: 'audio/wav', data: 'UklGRg==' } },
        ],
      },
    ];
    expect(normalizeVisibleInput(chatMultimodalItems, 'openai-chat')).not.toBeNull();

    const responsesAudioItems: InputItem[] = [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'audio', source: { kind: 'base64', mediaType: 'audio/wav', data: 'UklGRg==' } }],
      },
    ];
    expect(normalizeVisibleInput(responsesAudioItems, 'openai-responses')).not.toBeNull();

    const geminiToolMediaItems: InputItem[] = [
      { type: 'tool_call', id: 'call_g1', callId: 'call_g1', name: 'shot', arguments: '{}' },
      {
        type: 'tool_result',
        callId: 'call_g1',
        content: [
          { type: 'text', text: 'captured' },
          { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'iVBORw==' } },
        ],
      },
    ];
    const projectedGemini = normalizeVisibleInput(geminiToolMediaItems, 'google-gemini');
    expect(projectedGemini).not.toBeNull();
    const projectedToolRes = projectedGemini?.find((item) => item.type === 'tool_result');
    expect(projectedToolRes?.type === 'tool_result' && projectedToolRes.content.some((p) => p.type === 'image')).toBe(true);

    // 6. Explicit compatibility.chatAudioOutput: false disables Chat audio output even without modalities.output.
    const noAudioCaps = resolveEffectiveCapabilities('openai-chat', {
      compatibility: { chatAudioOutput: false },
    });
    expect(noAudioCaps.outputModalities.audio).toBeUndefined();
    const audioOutReq: CanonicalRequest = {
      model: 'gpt-4o-audio-preview',
      stream: false,
      outputModalities: ['text', 'audio'],
      audioOutput: { voice: 'alloy', format: 'wav' },
      input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'Speak' }] }],
    };
    for (const req of [
      audioOutReq,
      { ...audioOutReq, outputModalities: undefined },
    ]) {
      let caught: unknown;
      try {
        assertCanonicalRequestSupported(req, 'openai-chat', {
          model: { compatibility: { chatAudioOutput: false } },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(IrUnsupportedError);
    }
  });
});
