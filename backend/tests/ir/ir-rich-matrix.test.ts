import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ModelRegistration } from '../../src/config/types.js';
import type { CanonicalRequest, CanonicalResponse, StreamEvent } from '../../src/ir/types.js';
import type { ExecutionResult } from '../../src/types/router.js';
import type { ChatSurface, TransportContext } from '../../src/surfaces/types.js';
import { chatResponseToIR, irToChatRequest } from '../../src/ir/adapters/openai-chat.js';
import { canonicalToResponsesPayload, responsesResponseToIR } from '../../src/ir/adapters/openai-responses.js';
import { anthropicResponseToIR, canonicalToAnthropicPayload } from '../../src/ir/adapters/anthropic-messages.js';
import { canonicalToGooglePayload, googleResponseToIR } from '../../src/ir/adapters/google-gemini.js';
import { runSystemoneDecision } from '../../src/protocols/systemone/decide.js';
import { UpstreamError } from '../../src/resilience/error-classifier.js';
import { ChatStreamDecoder } from '../../src/ir/adapters/openai-chat-stream.js';
import { OpenAIResponsesStreamDecoder } from '../../src/ir/adapters/openai-responses-stream.js';
import { AnthropicMessagesStreamDecoder } from '../../src/ir/adapters/anthropic-messages-stream.js';
import { GoogleGeminiStreamDecoder } from '../../src/ir/adapters/google-gemini-stream.js';
import { createEventAccumulator } from '../../src/ir/stream.js';
import { IrUnsupportedError } from '../../src/ir/errors.js';
import { chatSurface } from '../../src/surfaces/chat.js';
import { responsesSurface, __resetResponsesSurfaceForTests } from '../../src/surfaces/responses.js';
import { anthropicSurface } from '../../src/surfaces/anthropic.js';
import { geminiSurface } from '../../src/surfaces/gemini.js';
import { runChatSurface } from '../../src/surfaces/chat-pipeline.js';

type Northbound = 'chat' | 'responses' | 'anthropic' | 'gemini';
type Southbound = 'chat' | 'responses' | 'anthropic' | 'google';

const SURFACES: Record<Northbound, ChatSurface> = {
  chat: chatSurface,
  responses: responsesSurface,
  anthropic: anthropicSurface,
  gemini: geminiSurface,
};

const PARSE_INPUTS: Record<Northbound, (stream: boolean) => { body: unknown; path?: string }> = {
  chat: (stream) => ({
    body: {
      model: 'provider/model',
      stream,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'test' }],
    },
  }),
  responses: (stream) => ({
    body: {
      model: 'provider/model',
      stream,
      store: false,
      input: 'test',
    },
  }),
  anthropic: (stream) => ({
    body: {
      model: 'provider/model',
      stream,
      max_tokens: 256,
      messages: [{ role: 'user', content: 'test' }],
    },
  }),
  gemini: (stream) => ({
    body: {
      contents: [{ role: 'user', parts: [{ text: 'test' }] }],
    },
    path: stream
      ? '/v1beta/models/provider%2Fmodel:streamGenerateContent?alt=sse'
      : '/v1beta/models/provider%2Fmodel:generateContent',
  }),
};

const RICH_BUFFERED: Record<Southbound, () => unknown> = {
  chat: () => ({
    id: 'chatcmpl_rich',
    object: 'chat.completion',
    created: 1,
    model: 'upstream-model',
    choices: [{
      index: 0,
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        reasoning_content: 'think-body',
        content: 'hello',
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: { name: 'read', arguments: '{"path":"a.ts"}' },
        }],
      },
    }],
    usage: {
      prompt_tokens: 20,
      completion_tokens: 10,
      total_tokens: 30,
      prompt_tokens_details: { cached_tokens: 8 },
      completion_tokens_details: { reasoning_tokens: 4 },
    },
  }),
  responses: () => ({
    id: 'resp_rich',
    object: 'response',
    created_at: 1,
    model: 'upstream-model',
    status: 'completed',
    output: [
      {
        type: 'reasoning',
        id: 'rs_rich_1',
        status: 'completed',
        content: [{ type: 'reasoning_text', text: 'think-body' }],
        summary: [{ type: 'summary_text', text: 'sum-1' }],
        encrypted_content: 'openai-enc-blob',
      },
      {
        type: 'message',
        id: 'msg_rich_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'hello', annotations: [], logprobs: [] }],
      },
      {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_1',
        name: 'read',
        arguments: '{"path":"a.ts"}',
        status: 'completed',
      },
    ],
    usage: {
      input_tokens: 20,
      output_tokens: 10,
      total_tokens: 30,
      input_tokens_details: { cached_tokens: 8 },
      output_tokens_details: { reasoning_tokens: 4 },
    },
  }),
  anthropic: () => ({
    id: 'msg_rich',
    type: 'message',
    role: 'assistant',
    model: 'upstream-model',
    stop_reason: 'tool_use',
    content: [
      { type: 'thinking', thinking: 'think-body', signature: 'anthropic-sig-blob' },
      { type: 'redacted_thinking', data: 'anthropic-redacted-blob' },
      { type: 'text', text: 'hello' },
      { type: 'tool_use', id: 'call_1', name: 'read', input: { path: 'a.ts' } },
    ],
    usage: { input_tokens: 12, output_tokens: 10, cache_read_input_tokens: 8 },
  }),
  google: () => ({
    responseId: 'google_rich',
    modelVersion: 'upstream-model',
    candidates: [{
      index: 0,
      finishReason: 'STOP',
      content: {
        role: 'model',
        parts: [
          { text: 'think-body', thought: true, thoughtSignature: 'google-thought-sig' },
          { text: 'hello', thoughtSignature: 'google-text-sig' },
          { functionCall: { id: 'call_1', name: 'read', args: { path: 'a.ts' } }, thoughtSignature: 'google-tool-sig' },
        ],
      },
    }],
    usageMetadata: {
      promptTokenCount: 20,
      candidatesTokenCount: 10,
      totalTokenCount: 30,
      cachedContentTokenCount: 8,
      thoughtsTokenCount: 4,
    },
  }),
};

const RICH_STREAM_FRAMES: Record<Southbound, () => unknown[]> = {
  chat: () => [
    { id: 'chatcmpl_rich', object: 'chat.completion.chunk', created: 1, model: 'upstream-model', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'think-' }, finish_reason: null }] },
    { id: 'chatcmpl_rich', object: 'chat.completion.chunk', created: 1, model: 'upstream-model', choices: [{ index: 0, delta: { reasoning_content: 'body' }, finish_reason: null }] },
    { id: 'chatcmpl_rich', object: 'chat.completion.chunk', created: 1, model: 'upstream-model', choices: [{ index: 0, delta: { content: 'hel' }, finish_reason: null }] },
    { id: 'chatcmpl_rich', object: 'chat.completion.chunk', created: 1, model: 'upstream-model', choices: [{ index: 0, delta: { content: 'lo' }, finish_reason: null }] },
    { id: 'chatcmpl_rich', object: 'chat.completion.chunk', created: 1, model: 'upstream-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"a.ts"}' } }] }, finish_reason: 'tool_calls' }] },
    { id: 'chatcmpl_rich', object: 'chat.completion.chunk', created: 1, model: 'upstream-model', choices: [], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, prompt_tokens_details: { cached_tokens: 8 }, completion_tokens_details: { reasoning_tokens: 4 } } },
  ],
  responses: () => [
    // Exact DeepSeek/OpenAI Responses reasoning SSE sequence including
    // content_part.added/done with type "reasoning_text" + encrypted_content + summary.
    { type: 'response.created', response: { id: 'resp_rich', model: 'upstream-model', created_at: 1 } },
    { type: 'response.in_progress', response: { id: 'resp_rich', model: 'upstream-model', created_at: 1 } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_rich_1', status: 'in_progress', content: [], summary: [], encrypted_content: 'openai-enc-blob' } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'reasoning_text', text: '' } },
    { type: 'response.reasoning_text.delta', output_index: 0, content_index: 0, delta: 'think-' },
    { type: 'response.reasoning_text.delta', output_index: 0, content_index: 0, delta: 'body' },
    { type: 'response.reasoning_text.done', output_index: 0, content_index: 0, text: 'think-body' },
    { type: 'response.content_part.done', output_index: 0, content_index: 0, part: { type: 'reasoning_text', text: 'think-body' } },
    { type: 'response.reasoning_summary_part.added', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: '' } },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'sum-1' },
    { type: 'response.reasoning_summary_text.done', output_index: 0, summary_index: 0, text: 'sum-1' },
    { type: 'response.reasoning_summary_part.done', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: 'sum-1' } },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_rich_1', status: 'completed', content: [{ type: 'reasoning_text', text: 'think-body' }], summary: [{ type: 'summary_text', text: 'sum-1' }], encrypted_content: 'openai-enc-blob' } },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_rich_1', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', output_index: 1, content_index: 0, part: { type: 'output_text', text: '', annotations: [], logprobs: [] } },
    { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'hel' },
    { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'lo' },
    { type: 'response.output_text.done', output_index: 1, content_index: 0, text: 'hello' },
    { type: 'response.content_part.done', output_index: 1, content_index: 0, part: { type: 'output_text', text: 'hello', annotations: [], logprobs: [] } },
    { type: 'response.output_item.done', output_index: 1, item: { type: 'message', id: 'msg_rich_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hello', annotations: [], logprobs: [] }] } },
    { type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"path":"a.ts"}' },
    { type: 'response.function_call_arguments.done', output_index: 2, arguments: '{"path":"a.ts"}' },
    { type: 'response.output_item.done', output_index: 2, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '{"path":"a.ts"}', status: 'completed' } },
    { type: 'response.completed', response: { id: 'resp_rich', model: 'upstream-model', created_at: 1, status: 'completed', usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30, input_tokens_details: { cached_tokens: 8 }, output_tokens_details: { reasoning_tokens: 4 } } } },
  ],
  anthropic: () => [
    { type: 'message_start', message: { id: 'msg_rich', model: 'upstream-model', usage: { input_tokens: 12, output_tokens: 0, cache_read_input_tokens: 8 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'think-' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'body' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'anthropic-sig-blob' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'anthropic-redacted-blob' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'hel' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'lo' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 'call_1', name: 'read', input: {} } },
    { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' } },
    { type: 'content_block_stop', index: 3 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } },
    { type: 'message_stop' },
  ],
  google: () => [
    { responseId: 'google_rich', modelVersion: 'upstream-model', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'think-', thought: true }] } }] },
    { responseId: 'google_rich', modelVersion: 'upstream-model', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'body', thought: true, thoughtSignature: 'google-thought-sig' }] } }] },
    { responseId: 'google_rich', modelVersion: 'upstream-model', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hel' }] } }] },
    { responseId: 'google_rich', modelVersion: 'upstream-model', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'lo', thoughtSignature: 'google-text-sig' }, { functionCall: { id: 'call_1', name: 'read', args: { path: 'a.ts' } }, thoughtSignature: 'google-tool-sig' }] } }] },
    { responseId: 'google_rich', modelVersion: 'upstream-model', candidates: [{ index: 0, content: { role: 'model', parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, totalTokenCount: 30, cachedContentTokenCount: 8, thoughtsTokenCount: 4 } },
  ],
};

function decodeRichStream(upstream: Southbound): StreamEvent[] {
  const decoder = upstream === 'chat' ? new ChatStreamDecoder()
    : upstream === 'responses' ? new OpenAIResponsesStreamDecoder()
      : upstream === 'anthropic' ? new AnthropicMessagesStreamDecoder()
        : new GoogleGeminiStreamDecoder();
  const events: StreamEvent[] = [];
  for (const frame of RICH_STREAM_FRAMES[upstream]()) events.push(...decoder.push(frame as any));
  events.push(...decoder.finish());
  return events;
}

function parseBuffered(upstream: Southbound): CanonicalResponse {
  const body = RICH_BUFFERED[upstream]();
  return upstream === 'chat' ? chatResponseToIR(body as any)
    : upstream === 'responses' ? responsesResponseToIR(body)
      : upstream === 'anthropic' ? anthropicResponseToIR(body)
        : googleResponseToIR(body);
}

function makeExecutionResult(response: CanonicalResponse): ExecutionResult {
  return {
    response,
    modelUsed: 'provider/model',
    tier: 'plus',
    latencyMs: 5,
    routingSource: 'default',
    failoverAttempts: 1,
    failoverPath: ['provider/model'],
    inPlaceRetries: 0,
    breakerState: 'CLOSED',
    protocol: 'openai-responses',
    stream: true,
    upstreamStream: 'sse',
    sessionId: 'sess_rich',
  };
}

function sseDataPayloads(frames: string[]): any[] {
  return frames.join('').split(/\r?\n/)
    .filter((line) => line.startsWith('data:') && line.slice(5).trim() !== '[DONE]')
    .map((line) => JSON.parse(line.slice(5).trim()));
}

interface RichSemantic {
  reasoning: string;
  text: string;
  toolName: string;
  toolArgs: string;
  cached: number;
  rawText: string;
}

function extractJsonSemantic(client: Northbound, raw: any): RichSemantic {
  const rawText = JSON.stringify(raw);
  if (client === 'chat') {
    const msg = raw.choices[0].message;
    return {
      reasoning: msg.reasoning_content ?? '',
      text: msg.content ?? '',
      toolName: msg.tool_calls?.[0]?.function?.name ?? '',
      toolArgs: msg.tool_calls?.[0]?.function?.arguments ?? '',
      cached: raw.usage?.prompt_tokens_details?.cached_tokens ?? 0,
      rawText,
    };
  }
  if (client === 'responses') {
    const reasoningItems = (raw.output ?? []).filter((i: any) => i.type === 'reasoning');
    const reasoning = reasoningItems.flatMap((i: any) => [
      ...(i.content ?? []).map((p: any) => p.text ?? ''),
      ...(i.summary ?? []).map((p: any) => p.text ?? ''),
    ]).join('');
    const msg = (raw.output ?? []).find((i: any) => i.type === 'message');
    const call = (raw.output ?? []).find((i: any) => i.type === 'function_call');
    return {
      reasoning,
      text: (msg?.content ?? []).map((p: any) => p.text ?? '').join(''),
      toolName: call?.name ?? '',
      toolArgs: call?.arguments ?? '',
      cached: raw.usage?.input_tokens_details?.cached_tokens ?? 0,
      rawText,
    };
  }
  if (client === 'anthropic') {
    const reasoning = (raw.content ?? [])
      .filter((b: any) => b.type === 'thinking')
      .map((b: any) => b.thinking ?? '')
      .join('');
    const text = (raw.content ?? [])
      .filter((b: any) => b.type === 'text')
      .map((b: any) => b.text ?? '')
      .join('');
    const call = (raw.content ?? []).find((b: any) => b.type === 'tool_use');
    return {
      reasoning,
      text,
      toolName: call?.name ?? '',
      toolArgs: call ? JSON.stringify(call.input ?? {}) : '',
      cached: raw.usage?.cache_read_input_tokens ?? 0,
      rawText,
    };
  }
  const parts = raw.candidates?.[0]?.content?.parts ?? [];
  const call = parts.find((p: any) => p.functionCall)?.functionCall;
  return {
    reasoning: parts.filter((p: any) => p.thought && typeof p.text === 'string').map((p: any) => p.text).join(''),
    text: parts.filter((p: any) => !p.thought && typeof p.text === 'string').map((p: any) => p.text).join(''),
    toolName: call?.name ?? '',
    toolArgs: call ? JSON.stringify(call.args ?? {}) : '',
    cached: raw.usageMetadata?.cachedContentTokenCount ?? 0,
    rawText,
  };
}

function extractSseSemantic(client: Northbound, frames: string[]): RichSemantic {
  const rawText = frames.join('');
  const payloads = sseDataPayloads(frames);
  if (client === 'chat') {
    const chunks = payloads.filter((p) => p.object === 'chat.completion.chunk');
    const deltas = chunks.flatMap((c) => c.choices ?? []);
    const usage = [...chunks].reverse().find((c) => c.usage)?.usage;
    assert.equal(rawText.includes('data: [DONE]'), true, 'chat stream must close with [DONE]');
    return {
      reasoning: deltas.map((c: any) => c.delta?.reasoning_content ?? '').join(''),
      text: deltas.map((c: any) => c.delta?.content ?? '').join(''),
      toolName: deltas.map((c: any) => c.delta?.tool_calls?.[0]?.function?.name ?? '').join(''),
      toolArgs: deltas.map((c: any) => c.delta?.tool_calls?.[0]?.function?.arguments ?? '').join(''),
      cached: usage?.prompt_tokens_details?.cached_tokens ?? 0,
      rawText,
    };
  }
  if (client === 'responses') {
    const completed = payloads.find((p) => p.type === 'response.completed');
    assert.ok(completed, 'responses stream must emit response.completed');
    const call = (completed.response.output ?? []).find((i: any) => i.type === 'function_call');
    const reasoning = [
      ...payloads.filter((p) => p.type === 'response.reasoning_text.delta').map((p) => p.delta),
      ...payloads.filter((p) => p.type === 'response.reasoning_summary_text.delta').map((p) => p.delta),
    ].join('');
    return {
      reasoning,
      text: payloads.filter((p) => p.type === 'response.output_text.delta').map((p) => p.delta).join(''),
      toolName: call?.name ?? '',
      toolArgs: call?.arguments ?? '',
      cached: completed.response.usage?.input_tokens_details?.cached_tokens ?? 0,
      rawText,
    };
  }
  if (client === 'anthropic') {
    assert.equal(payloads.filter((p) => p.type === 'message_stop').length, 1, 'anthropic stream must emit message_stop');
    const start = payloads.find((p) => p.type === 'message_start');
    const delta = [...payloads].reverse().find((p) => p.type === 'message_delta');
    const call = payloads.find((p) => p.type === 'content_block_start' && p.content_block?.type === 'tool_use');
    const args = payloads.filter((p) => p.type === 'content_block_delta' && p.delta?.type === 'input_json_delta')
      .map((p) => p.delta.partial_json).join('');
    return {
      reasoning: payloads.filter((p) => p.type === 'content_block_delta' && p.delta?.type === 'thinking_delta')
        .map((p) => p.delta.thinking).join(''),
      text: payloads.filter((p) => p.type === 'content_block_delta' && p.delta?.type === 'text_delta')
        .map((p) => p.delta.text).join(''),
      toolName: call?.content_block?.name ?? '',
      toolArgs: args,
      cached: start?.message?.usage?.cache_read_input_tokens ?? delta?.usage?.cache_read_input_tokens ?? 0,
      rawText,
    };
  }
  const candidates = payloads.flatMap((p) => p.candidates ?? []);
  const parts = candidates.flatMap((c: any) => c.content?.parts ?? []);
  const call = parts.find((p: any) => p.functionCall)?.functionCall;
  const usage = [...payloads].reverse().find((p) => p.usageMetadata)?.usageMetadata;
  assert.ok(candidates.some((c: any) => c.finishReason), 'gemini stream must emit finishReason');
  return {
    reasoning: parts.filter((p: any) => p.thought && typeof p.text === 'string').map((p: any) => p.text).join(''),
    text: parts.filter((p: any) => !p.thought && typeof p.text === 'string').map((p: any) => p.text).join(''),
    toolName: call?.name ?? '',
    toolArgs: call ? JSON.stringify(call.args ?? {}) : '',
    cached: usage?.cachedContentTokenCount ?? 0,
    rawText,
  };
}

function makeFakeTransport(url: string) {
  const ops: string[] = [];
  const sseChunks: string[] = [];
  let jsonReply: { status: number; body: unknown } | undefined;
  const loggedErrors: unknown[] = [];
  const t: TransportContext = {
    url,
    clientIp: '127.0.0.1',
    headers: {},
    access: { policy: undefined, enforce: () => true },
    isClientGone: () => false,
    captureProcessContext: () => ({}),
    beginSse: () => { ops.push('beginSse'); },
    writeSseChunk: (chunk) => { ops.push('writeSseChunk'); sseChunks.push(chunk); },
    endSse: () => { ops.push('endSse'); },
    sendJson: (status, body) => { ops.push('sendJson'); jsonReply = { status, body }; },
    logError: (err) => { ops.push('logError'); loggedErrors.push(err); },
  };
  return { t, ops, sseChunks, getJson: () => jsonReply, loggedErrors };
}

describe('Rich-feature 4x4x2x2 cross-protocol conversion matrix', () => {
  const clients: Northbound[] = ['chat', 'responses', 'anthropic', 'gemini'];
  const upstreams: Southbound[] = ['chat', 'responses', 'anthropic', 'google'];

  for (const client of clients) {
    for (const upstream of upstreams) {
      for (const upstreamShape of ['buffered', 'native'] as const) {
        for (const clientShape of ['json', 'sse'] as const) {
          it(`${client}(${clientShape}) <- ${upstream}(${upstreamShape}) preserves reasoning, text, tools, cache and strips foreign signatures`, async () => {
            __resetResponsesSurfaceForTests();
            const surface = SURFACES[client];
            const input = PARSE_INPUTS[client](clientShape === 'sse');
            const url = input.path ?? surface.routePath;
            const { t, ops, sseChunks, getJson, loggedErrors } = makeFakeTransport(url);

            const orchestrator: Parameters<typeof runChatSurface>[2] = {
              async process(_req, _ctx, relay) {
                if (upstreamShape === 'buffered') {
                  return makeExecutionResult(parseBuffered(upstream));
                }
                const events = decodeRichStream(upstream);
                const acc = createEventAccumulator();
                for (const event of events) {
                  acc.push(event);
                  if (relay) await relay.onChunk(event);
                }
                return makeExecutionResult(acc.finish());
              },
            };

            await runChatSurface(t, surface, orchestrator, input.body);

            assert.equal(loggedErrors.length, 0, `unexpected logError: ${String(loggedErrors[0])}`);
            const sem = clientShape === 'json'
              ? (() => {
                const reply = getJson();
                assert.ok(reply, 'expected JSON reply');
                assert.equal(reply.status, 200);
                return extractJsonSemantic(client, reply.body);
              })()
              : (() => {
                assert.equal(ops.filter((o) => o === 'beginSse').length, 1);
                assert.equal(ops.at(-1), 'endSse');
                return extractSseSemantic(client, sseChunks);
              })();

            assert.ok(sem.reasoning.includes('think-body'), `missing reasoning text: ${JSON.stringify(sem)}`);
            if (upstream === 'responses') {
              assert.ok(sem.reasoning.includes('sum-1'), `missing responses reasoning summary: ${JSON.stringify(sem)}`);
            }
            assert.equal(sem.text, 'hello');
            assert.equal(sem.toolName, 'read');
            assert.deepEqual(JSON.parse(sem.toolArgs), { path: 'a.ts' });
            assert.equal(sem.cached, 8);

            // Foreign opaque signatures / encrypted blobs must NEVER leak across carriers,
            // while same-carrier blobs must survive intact.
            const sameCarrier = (client === 'responses' && upstream === 'responses')
              || (client === 'anthropic' && upstream === 'anthropic')
              || (client === 'gemini' && upstream === 'google');

            if (upstream === 'responses') {
              assert.equal(sem.rawText.includes('openai-enc-blob'), sameCarrier);
            }
            if (upstream === 'anthropic') {
              assert.equal(sem.rawText.includes('anthropic-sig-blob'), sameCarrier);
              assert.equal(sem.rawText.includes('anthropic-redacted-blob'), sameCarrier);
            }
            if (upstream === 'google') {
              assert.equal(sem.rawText.includes('google-thought-sig'), sameCarrier);
              assert.equal(sem.rawText.includes('google-text-sig'), sameCarrier);
              assert.equal(sem.rawText.includes('google-tool-sig'), sameCarrier);
            }
          });
        }
      }
    }
  }
});

describe('Production DeepSeek Responses reasoning_text SSE replay and opaque-only reasoning', () => {
  it('replays production pg_11f1bd28ad0443d0 DeepSeek Responses SSE frames cleanly across all 4 client surfaces', async () => {
    const deepseekFrames = [
      { type: 'response.created', response: { id: '7b92390f', model: 'deepseek-flash', created_at: 1798081057, status: 'in_progress', output: [] } },
      { type: 'response.in_progress', response: { id: '7b92390f', model: 'deepseek-flash', created_at: 1798081057, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'cb7d7c16', status: 'in_progress', content: [], summary: [], encrypted_content: '7b92390f-0' } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'reasoning_text', text: '' } },
      { type: 'response.reasoning_text.delta', output_index: 0, content_index: 0, delta: 'The user asks what I can do.' },
      { type: 'response.reasoning_text.done', output_index: 0, content_index: 0, text: 'The user asks what I can do.' },
      { type: 'response.content_part.done', output_index: 0, content_index: 0, part: { type: 'reasoning_text', text: 'The user asks what I can do.' } },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'cb7d7c16', status: 'completed', content: [{ type: 'reasoning_text', text: 'The user asks what I can do.' }], summary: [], encrypted_content: '7b92390f-0' } },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_1', status: 'in_progress', content: [], phase: 'final_answer', role: 'assistant' } },
      { type: 'response.content_part.added', output_index: 1, content_index: 0, part: { type: 'output_text', annotations: [], logprobs: [], text: '' } },
      { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: '我可以帮你读写代码。' },
      { type: 'response.output_text.done', output_index: 1, content_index: 0, text: '我可以帮你读写代码。' },
      { type: 'response.content_part.done', output_index: 1, content_index: 0, part: { type: 'output_text', annotations: [], logprobs: [], text: '我可以帮你读写代码。' } },
      { type: 'response.output_item.done', output_index: 1, item: { type: 'message', id: 'msg_1', status: 'completed', content: [{ type: 'output_text', annotations: [], logprobs: [], text: '我可以帮你读写代码。' }], phase: 'final_answer', role: 'assistant' } },
      { type: 'response.completed', response: { id: '7b92390f', model: 'deepseek-flash', created_at: 1798081057, status: 'completed', usage: { input_tokens: 535, input_tokens_details: { cached_tokens: 384 }, output_tokens: 40, output_tokens_details: { reasoning_tokens: 15 }, total_tokens: 575 } } },
    ];

    for (const client of ['chat', 'responses', 'anthropic', 'gemini'] as const) {
      __resetResponsesSurfaceForTests();
      const surface = SURFACES[client];
      const input = PARSE_INPUTS[client](true);
      const { t, sseChunks, loggedErrors } = makeFakeTransport(input.path ?? surface.routePath);

      const orchestrator: Parameters<typeof runChatSurface>[2] = {
        async process(_req, _ctx, relay) {
          const decoder = new OpenAIResponsesStreamDecoder();
          const acc = createEventAccumulator();
          for (const frame of deepseekFrames) {
            for (const event of decoder.push(frame)) {
              acc.push(event);
              if (relay) await relay.onChunk(event);
            }
          }
          for (const event of decoder.finish()) {
            acc.push(event);
            if (relay) await relay.onChunk(event);
          }
          return makeExecutionResult(acc.finish());
        },
      };

      await runChatSurface(t, surface, orchestrator, input.body);
      assert.equal(loggedErrors.length, 0, `${client}: unexpected error ${String(loggedErrors[0])}`);
      const raw = sseChunks.join('');
      assert.ok(raw.includes('The user asks what I can do.'), `${client}: missing reasoning text`);
      assert.ok(raw.includes('我可以帮你读写代码。'), `${client}: missing answer text`);
      assert.equal(raw.includes('7b92390f-0'), client === 'responses', `${client}: foreign encrypted_content leak`);
    }
  });

  it('opaque-only Responses reasoning (no visible text or summary) emits no empty thinking block on Anthropic and succeeds on all clients', async () => {
    const opaqueFrames = [
      { type: 'response.created', response: { id: 'resp_opaque', model: 'o3', created_at: 1 } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_0', status: 'in_progress', content: [], summary: [], encrypted_content: 'secret-blob' } },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_0', status: 'completed', content: [], summary: [], encrypted_content: 'secret-blob' } },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', output_index: 1, content_index: 0, part: { type: 'output_text', text: '' } },
      { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'answer' },
      { type: 'response.output_text.done', output_index: 1, content_index: 0, text: 'answer' },
      { type: 'response.content_part.done', output_index: 1, content_index: 0, part: { type: 'output_text', text: 'answer' } },
      { type: 'response.output_item.done', output_index: 1, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'answer' }] } },
      { type: 'response.completed', response: { id: 'resp_opaque', model: 'o3', created_at: 1, status: 'completed', usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
    ];

    for (const client of ['chat', 'responses', 'anthropic', 'gemini'] as const) {
      __resetResponsesSurfaceForTests();
      const surface = SURFACES[client];
      const input = PARSE_INPUTS[client](true);
      const { t, sseChunks, loggedErrors } = makeFakeTransport(input.path ?? surface.routePath);

      const orchestrator: Parameters<typeof runChatSurface>[2] = {
        async process(_req, _ctx, relay) {
          const decoder = new OpenAIResponsesStreamDecoder();
          const acc = createEventAccumulator();
          for (const frame of opaqueFrames) {
            for (const event of decoder.push(frame)) {
              acc.push(event);
              if (relay) await relay.onChunk(event);
            }
          }
          return makeExecutionResult(acc.finish());
        },
      };

      await runChatSurface(t, surface, orchestrator, input.body);
      assert.equal(loggedErrors.length, 0, `${client}: unexpected error`);
      const raw = sseChunks.join('');
      assert.ok(raw.includes('answer'), `${client}: missing answer`);
      if (client === 'anthropic') {
        assert.equal(raw.includes('"type":"thinking"'), false, 'opaque-only reasoning must not emit an empty thinking block');
      }
      assert.equal(raw.includes('secret-blob'), client === 'responses');
    }
  });
});

describe('Stream commit boundary and in-band streamError symmetry across surfaces', () => {
  it('chat pipeline returns HTTP 400 JSON (not empty HTTP 200 SSE) when rejection happens after zero-byte response.created', async () => {
    const { t, ops, getJson } = makeFakeTransport('/v1/chat/completions');
    const orchestrator: Parameters<typeof runChatSurface>[2] = {
      async process(_req, _ctx, relay) {
        assert.ok(relay);
        await relay.onChunk({ type: 'response.created', id: 'r1', model: 'm1', createdAt: 1 });
        assert.equal(relay.committed, false, 'response.created produces no chat bytes so headers must not be committed');
        await relay.onChunk({
          type: 'response.content_part.added',
          index: 0,
          partIndex: 0,
          part: { type: 'extension', protocol: 'openai-responses', payload: { type: 'unknown_part' } },
        });
        assert.fail('expected encoder rejection');
      },
    };

    await runChatSurface(t, chatSurface, orchestrator, PARSE_INPUTS.chat(true).body);
    assert.equal(ops.includes('beginSse'), false, 'must not commit HTTP 200 SSE before first wire byte');
    const reply = getJson();
    assert.ok(reply);
    assert.equal(reply.status, 400);
    assert.equal((reply.body as any).error.code, 'unsupported_parameter');
  });

  it('anthropic and responses surfaces emit native in-band SSE error frames after stream commit', async () => {
    const anthropicFrame = anthropicSurface.streamError!(
      new IrUnsupportedError('extension_part', 'unsupported part', 'anthropic-messages'),
    );
    assert.ok(anthropicFrame);
    assert.ok(anthropicFrame.startsWith('event: error\ndata: '));
    const anthropicPayload = JSON.parse(anthropicFrame.split('data: ')[1]!.trim());
    assert.equal(anthropicPayload.type, 'error');
    assert.equal(anthropicPayload.error.code, 'unsupported_parameter');

    const responsesFrame = responsesSurface.streamError!(
      new IrUnsupportedError('extension_part', 'unsupported part', 'openai-responses'),
    );
    assert.ok(responsesFrame);
    assert.ok(responsesFrame.startsWith('event: error\ndata: '));
    const responsesPayload = JSON.parse(responsesFrame.split('data: ')[1]!.trim());
    assert.equal(responsesPayload.type, 'error');
    assert.equal(responsesPayload.code, 'unsupported_parameter');
    assert.equal(responsesPayload.message, 'unsupported part');
  });

  it('pre-commit failover after zero-byte response.created never leaks failed candidate metadata into the serving candidate', async () => {
    const { t, sseChunks, loggedErrors } = makeFakeTransport('/v1/chat/completions');
    const orchestrator: Parameters<typeof runChatSurface>[2] = {
      async process(_req, _ctx, relay) {
        assert.ok(relay);
        // Candidate A opens with zero-byte response.created, then fails before any visible frame.
        relay.stageRouting({ modelUsed: 'cand/a' });
        await relay.onChunk({
          type: 'response.created',
          id: 'resp_cand_a',
          model: 'cand-a-upstream',
          createdAt: 111,
          systemFingerprint: 'fp_cand_a',
        });
        assert.equal(relay.committed, false);

        // Failover to Candidate B without systemFingerprint.
        relay.stageRouting({ modelUsed: 'cand/b' });
        await relay.onChunk({
          type: 'response.created',
          id: 'resp_cand_b',
          model: 'cand-b-upstream',
          createdAt: 222,
        });
        await relay.onChunk({
          type: 'response.output_item.added',
          index: 0,
          item: { type: 'message', role: 'assistant', content: [] },
        });
        assert.equal(relay.committed, true);
        await relay.onChunk({ type: 'response.output_text.delta', index: 0, partIndex: 0, text: 'from-b' });
        await relay.onChunk({
          type: 'response.output_item.done',
          index: 0,
          item: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'from-b' }] },
        });
        return makeExecutionResult({
          id: 'resp_cand_b',
          model: 'cand-b-upstream',
          createdAt: 222,
          status: 'completed',
          reason: 'stop',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'from-b' }] }],
        });
      },
    };

    await runChatSurface(t, chatSurface, orchestrator, PARSE_INPUTS.chat(true).body);
    assert.equal(loggedErrors.length, 0);
    const raw = sseChunks.join('');
    assert.equal(raw.includes('resp_cand_a'), false, 'candidate A id must not leak');
    assert.equal(raw.includes('fp_cand_a'), false, 'candidate A systemFingerprint must not leak');
    assert.ok(raw.includes('resp_cand_b'));
    assert.ok(raw.includes('from-b'));
  });
});

describe('System One southbound conversion across all 4 chat-family protocols', () => {
  const sysReq = {
    state: { ticket: 'T-42', content: 'Double charged on invoice' },
    questions: {
      team: {
        type: 'choice' as const,
        instructions: 'Route to team',
        criteria: { billing: 'payments', infra: 'servers' },
      },
      urgent: { type: 'noul' as const, instructions: 'Urgent?' },
      severity: { type: 'score' as const, instructions: 'Severity', criteria: ['low', 'mid', 'high'] },
    },
  };
  const answerJson = JSON.stringify({
    answers: {
      team: { choice: 'billing', confidence: 0.95, probabilities: { billing: 0.95, infra: 0.05 } },
      urgent: { noul: 0.9 },
      severity: { score: 2, confidence: 0.85, probabilities: { '0': 0.05, '1': 0.1, '2': 0.85 } },
    },
  });

  const targets: Array<{
    wire: 'openai-chat' | 'openai-responses' | 'anthropic-messages' | 'google-gemini';
    render: (req: CanonicalRequest, m: ModelRegistration) => Record<string, any>;
    upstreamReply: () => CanonicalResponse;
    assertPayload: (payload: Record<string, any>) => void;
  }> = [
    {
      wire: 'openai-chat',
      render: (req, m) => irToChatRequest(req, m.upstreamModel!) as Record<string, any>,
      upstreamReply: () => chatResponseToIR({
        id: 'chat_sys1', object: 'chat.completion', created: 1, model: 'm',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', reasoning_content: 'checking...', content: answerJson } }],
        usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
      }),
      assertPayload: (p) => {
        assert.deepEqual(p.response_format, { type: 'json_object' });
        assert.equal(p.reasoning_effort, 'low');
      },
    },
    {
      wire: 'openai-responses',
      render: (req, m) => canonicalToResponsesPayload(req, m),
      upstreamReply: () => responsesResponseToIR({
        id: 'resp_sys1', object: 'response', created_at: 1, model: 'm', status: 'completed',
        output: [
          { type: 'reasoning', id: 'rs_1', status: 'completed', content: [{ type: 'reasoning_text', text: 'checking...' }], summary: [], encrypted_content: 'enc' },
          { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answerJson, annotations: [], logprobs: [] }] },
        ],
        usage: { input_tokens: 30, output_tokens: 20, total_tokens: 50 },
      }),
      assertPayload: (p) => {
        assert.deepEqual(p.text?.format, { type: 'json_object' });
        assert.equal(p.reasoning?.effort, 'low');
      },
    },
    {
      wire: 'anthropic-messages',
      render: (req, m) => canonicalToAnthropicPayload(req, m),
      upstreamReply: () => anthropicResponseToIR({
        id: 'msg_sys1', type: 'message', role: 'assistant', model: 'm', stop_reason: 'end_turn',
        content: [
          { type: 'thinking', thinking: 'checking...', signature: 'sig' },
          { type: 'text', text: answerJson },
        ],
        usage: { input_tokens: 30, output_tokens: 20 },
      }),
      assertPayload: (p) => {
        assert.equal(p.output_config, undefined, 'Anthropic has no json_object format so System One omits it up front');
        assert.ok(Array.isArray(p.system) && p.system.length > 0);
      },
    },
    {
      wire: 'google-gemini',
      render: (req, m) => canonicalToGooglePayload(req, m),
      upstreamReply: () => googleResponseToIR({
        responseId: 'g_sys1', modelVersion: 'm',
        candidates: [{
          index: 0, finishReason: 'STOP',
          content: { role: 'model', parts: [{ text: 'checking...', thought: true, thoughtSignature: 'gsig' }, { text: answerJson }] },
        }],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 20, totalTokenCount: 50 },
      }),
      assertPayload: (p) => {
        assert.equal(p.generationConfig?.responseMimeType, 'application/json');
        assert.ok(p.generationConfig?.thinkingConfig?.thinkingBudget > 0);
      },
    },
  ];

  for (const target of targets) {
    it(`systemone -> ${target.wire} renders valid wire payload and synthesizes typed answers`, async () => {
      const m: ModelRegistration = {
        id: `test/sys1-${target.wire}`,
        provider: 'test',
        upstreamModel: 'm',
        protocols: [target.wire],
        supportsReasoningEffort: true,
      };
      let capturedPayload: Record<string, any> | undefined;
      const registry = {
        async execute(req: CanonicalRequest, model: ModelRegistration): Promise<CanonicalResponse> {
          capturedPayload = target.render(req, model);
          return target.upstreamReply();
        },
      } as any;

      const decision = await runSystemoneDecision(registry, sysReq, m);
      assert.equal(decision.upstreamKind, 'converted');
      assert.ok(capturedPayload);
      target.assertPayload(capturedPayload);
      assert.equal((decision.response.answers.team as any).choice, 'billing');
      assert.equal((decision.response.answers.urgent as any).noul, 0.9);
      assert.equal((decision.response.answers.severity as any).score, 2);
      assert.deepEqual(decision.response.usage, { input_tokens: 30, output_tokens: 20 });
    });
  }

  it('systemone degrades wire-specific rejection fields across Responses and Gemini (reasoning.effort, max_output_tokens, responseMimeType)', async () => {
    const m: ModelRegistration = {
      id: 'test/sys1-degrade-multiwire',
      provider: 'test',
      upstreamModel: 'm',
      protocols: ['openai-responses'],
      supportsReasoningEffort: true,
    };
    const seen: CanonicalRequest[] = [];
    const registry = {
      async execute(req: CanonicalRequest): Promise<CanonicalResponse> {
        seen.push(req);
        if (seen.length === 1) {
          throw new UpstreamError({
            provider: 'test',
            status: 400,
            message: 'Bad Request',
            errorBody: "Invalid 'reasoning.effort': not supported on this model",
          });
        }
        if (seen.length === 2) {
          throw new UpstreamError({
            provider: 'test',
            status: 400,
            message: 'Bad Request',
            errorBody: "Invalid 'max_output_tokens': exceeds limit 8192",
          });
        }
        if (seen.length === 3) {
          throw new UpstreamError({
            provider: 'test',
            status: 400,
            message: 'Bad Request',
            errorBody: "Unsupported 'responseMimeType': application/json",
          });
        }
        return responsesResponseToIR({
          id: 'resp_ok', object: 'response', created_at: 1, model: 'm', status: 'completed',
          output: [{ type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answerJson }] }],
        });
      },
    } as any;

    const decision = await runSystemoneDecision(registry, sysReq, m);
    assert.equal(seen.length, 4);
    assert.equal(seen[1]!.reasoning, undefined, 'reasoning.effort rejection should omit reasoning');
    assert.equal(seen[2]!.generation?.maxOutputTokens, undefined, 'max_output_tokens rejection should omit maxOutputTokens');
    assert.equal(seen[3]!.text, undefined, 'responseMimeType rejection should omit text.format');
    assert.equal((decision.response.answers.team as any).choice, 'billing');
  });
});
