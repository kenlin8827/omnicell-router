import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import type { ModelRegistration, ProviderConfig } from '../../src/config/types.js';
import type { CanonicalRequest, CanonicalResponse, StreamEvent } from '../../src/ir/types.js';
import type { ExecutionResult } from '../../src/types/router.js';
import type { ChatSurface, TransportContext } from '../../src/surfaces/types.js';
import { chatRequestToIR, chatResponseToIR, irToChatRequest } from '../../src/ir/adapters/openai-chat.js';
import { canonicalToResponsesPayload, responsesRequestToIR, responsesResponseToIR } from '../../src/ir/adapters/openai-responses.js';
import { anthropicRequestToIR, anthropicResponseToIR, canonicalToAnthropicPayload } from '../../src/ir/adapters/anthropic-messages.js';
import { canonicalToGooglePayload, googleResponseToIR } from '../../src/ir/adapters/google-gemini.js';
import { googleRequestToIR } from '../../src/ir/adapters/google-gemini-compat.js';
import { degradePortableChatRequest } from '../../src/ir/portable-chat-compat.js';
import { createPluginProvider } from '../../src/providers/executors/plugin-adapter.js';
import { runSystemoneDecision } from '../../src/protocols/systemone/decide.js';
import { ClientAbortedError, UpstreamError } from '../../src/resilience/error-classifier.js';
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
import { stripResponsesControlsForNonResponses } from '../../src/ir/responses-controls.js';
import { OpenAIChatProvider } from '../../src/providers/executors/openai-chat.js';
import { OpenAIResponsesProvider } from '../../src/providers/executors/openai-responses.js';
import { AnthropicMessagesProvider } from '../../src/providers/executors/anthropic-messages.js';
import { GoogleGeminiProvider } from '../../src/providers/executors/google-gemini.js';
import { postProviderStream } from '../../src/providers/executors/http-stream.js';
import { postProviderJson } from '../../src/providers/executors/http-json.js';
import { UpstreamEventContext } from '../../src/observability/upstream-events.js';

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
        admitExecution: () => ({ credential: undefined, keyHashPrefix: undefined }),
        getCircuitBreakerManager: () => ({ recordSuccessScoped: () => {}, recordFailureScoped: () => {} }),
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
      admitExecution: () => ({ credential: undefined, keyHashPrefix: undefined }),
      getCircuitBreakerManager: () => ({ recordSuccessScoped: () => {}, recordFailureScoped: () => {} }),
    } as any;

    const decision = await runSystemoneDecision(registry, sysReq, m);
    assert.equal(seen.length, 4);
    assert.equal(seen[1]!.reasoning, undefined, 'reasoning.effort rejection should omit reasoning');
    assert.equal(seen[2]!.generation?.maxOutputTokens, undefined, 'max_output_tokens rejection should omit maxOutputTokens');
    assert.equal(seen[3]!.text, undefined, 'responseMimeType rejection should omit text.format');
    assert.equal((decision.response.answers.team as any).choice, 'billing');
  });
});

describe('Round 1 adversarial red-team regression suite', () => {
  it('Gemini pre-commit failover resets encoder dedup sets so Candidate B tool_call and thoughtSignature are never swallowed', async () => {
    const input = PARSE_INPUTS.gemini(true);
    const { t, sseChunks, loggedErrors } = makeFakeTransport(input.path!);
    const orchestrator: Parameters<typeof runChatSurface>[2] = {
      async process(_req, _ctx, relay) {
        assert.ok(relay);
        // Candidate A emits zero-byte lifecycle events that populate emittedItemKeys / emittedSignatureKeys, then fails.
        relay.stageRouting({ modelUsed: 'cand/a' });
        await relay.onChunk({ type: 'response.created', id: 'g_a', model: 'cand-a', createdAt: 1 });
        await relay.onChunk({ type: 'response.output_item.added', index: 0, item: { type: 'reasoning', text: '' } });
        await relay.onChunk({ type: 'response.output_item.done', index: 0, item: { type: 'reasoning', text: '' } });
        await relay.onChunk({ type: 'response.content_part.done', index: 0, partIndex: 0, part: { type: 'text', text: '' } });
        assert.equal(relay.committed, false);

        // Failover to Candidate B which emits a tool_call at index 0 and a signed text part at 0:0:0.
        relay.stageRouting({ modelUsed: 'cand/b' });
        await relay.onChunk({ type: 'response.created', id: 'g_b', model: 'cand-b', createdAt: 2 });
        await relay.onChunk({ type: 'response.output_item.added', index: 0, item: { type: 'tool_call', id: 'c1', callId: 'c1', name: 'read', arguments: '' } });
        await relay.onChunk({ type: 'response.output_item.done', index: 0, item: { type: 'tool_call', id: 'c1', callId: 'c1', name: 'read', arguments: '{"path":"x.ts"}', signature: 'sig-b', issuer: 'google' } });
        assert.equal(relay.committed, true);
        return makeExecutionResult({
          id: 'g_b',
          model: 'cand-b',
          status: 'completed',
          reason: 'tool_calls',
          output: [{ type: 'tool_call', id: 'c1', callId: 'c1', name: 'read', arguments: '{"path":"x.ts"}', signature: 'sig-b', issuer: 'google' }],
        });
      },
    };

    await runChatSurface(t, geminiSurface, orchestrator, input.body);
    assert.equal(loggedErrors.length, 0);
    const raw = sseChunks.join('');
    assert.ok(raw.includes('"functionCall":{"name":"read"'), 'Candidate B tool_call must not be swallowed by Candidate A emittedItemKeys');
    assert.ok(raw.includes('sig-b'), 'Candidate B thoughtSignature must survive');
  });

  it('Anthropic ignores empty reasoning delta on stripped opaque reasoning without emitting an empty thinking block', async () => {
    const input = PARSE_INPUTS.anthropic(true);
    const { t, sseChunks, loggedErrors } = makeFakeTransport(anthropicSurface.routePath);
    const orchestrator: Parameters<typeof runChatSurface>[2] = {
      async process(_req, _ctx, relay) {
        assert.ok(relay);
        await relay.onChunk({ type: 'response.created', id: 'r1', model: 'm1', createdAt: 1 });
        await relay.onChunk({ type: 'response.output_item.added', index: 0, item: { type: 'reasoning', encrypted: 'enc', issuer: 'openai' } });
        await relay.onChunk({ type: 'response.reasoning.delta', index: 0, text: '' });
        await relay.onChunk({ type: 'response.output_item.done', index: 0, item: { type: 'reasoning', encrypted: 'enc', issuer: 'openai' } });
        await relay.onChunk({ type: 'response.output_item.added', index: 1, item: { type: 'message', role: 'assistant', content: [] } });
        await relay.onChunk({ type: 'response.content_part.added', index: 1, partIndex: 0, part: { type: 'text', text: '' } });
        await relay.onChunk({ type: 'response.output_text.delta', index: 1, partIndex: 0, text: 'ok' });
        await relay.onChunk({ type: 'response.content_part.done', index: 1, partIndex: 0, part: { type: 'text', text: 'ok' } });
        await relay.onChunk({ type: 'response.output_item.done', index: 1, item: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
        return makeExecutionResult({
          id: 'r1',
          model: 'm1',
          status: 'completed',
          reason: 'stop',
          output: [
            { type: 'reasoning', encrypted: 'enc', issuer: 'openai' },
            { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          ],
        });
      },
    };

    await runChatSurface(t, anthropicSurface, orchestrator, input.body);
    assert.equal(loggedErrors.length, 0);
    const raw = sseChunks.join('');
    assert.equal(raw.includes('"type":"thinking"'), false, 'empty delta on stripped opaque reasoning must not open an empty thinking block');
    assert.ok(raw.includes('"text":"ok"'));
  });

  it('Responses post-commit streamError emits monotonically sequenced error event and ClientAbortedError emits no error frame', async () => {
    __resetResponsesSurfaceForTests();
    const input = PARSE_INPUTS.responses(true);
    const { t, sseChunks, ops } = makeFakeTransport(responsesSurface.routePath);
    const orchestrator: Parameters<typeof runChatSurface>[2] = {
      async process(_req, _ctx, relay) {
        assert.ok(relay);
        await relay.onChunk({ type: 'response.created', id: 'r1', model: 'm1', createdAt: 1 });
        assert.equal(relay.committed, true);
        throw new UpstreamError({ provider: 'p', status: 502, message: 'upstream dropped mid-stream' });
      },
    };

    await runChatSurface(t, responsesSurface, orchestrator, input.body);
    assert.equal(ops.at(-1), 'endSse');
    const payloads = sseDataPayloads(sseChunks);
    const errPayload = payloads.find((p) => p.type === 'error');
    assert.ok(errPayload, 'Responses post-commit failure must emit an error event');
    assert.equal(errPayload.sequence_number, 2, 'error event must continue sequence_number after created(0) and in_progress(1)');
    assert.equal(errPayload.message, 'upstream dropped mid-stream');

    // ClientAbortedError must NOT write an error frame even if isClientGone() has not flipped yet.
    __resetResponsesSurfaceForTests();
    const { t: t2, sseChunks: chunks2, ops: ops2, loggedErrors: errs2 } = makeFakeTransport(responsesSurface.routePath);
    const abortOrch: Parameters<typeof runChatSurface>[2] = {
      async process(_req, _ctx, relay) {
        assert.ok(relay);
        await relay.onChunk({ type: 'response.created', id: 'r2', model: 'm1', createdAt: 1 });
        throw new ClientAbortedError();
      },
    };
    await runChatSurface(t2, responsesSurface, abortOrch, input.body);
    assert.equal(errs2.length, 0);
    assert.equal(ops2.at(-1), 'endSse');
    assert.equal(sseDataPayloads(chunks2).some((p) => p.type === 'error'), false, 'client abort must not emit an SSE error frame');
  });

  it('multi-part reasoning_text + multi-part summary maintains exact byte parity across native SSE, buffered SSE and JSON on all 4 surfaces', async () => {
    const frames = [
      { type: 'response.created', response: { id: 'resp_p9', model: 'ds', created_at: 1 } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_0', status: 'in_progress', content: [], summary: [] } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'reasoning_text', text: '' } },
      { type: 'response.reasoning_text.delta', output_index: 0, content_index: 0, delta: 'R1' },
      { type: 'response.reasoning_text.done', output_index: 0, content_index: 0, text: 'R1' },
      { type: 'response.content_part.done', output_index: 0, content_index: 0, part: { type: 'reasoning_text', text: 'R1' } },
      { type: 'response.content_part.added', output_index: 0, content_index: 1, part: { type: 'reasoning_text', text: '' } },
      { type: 'response.reasoning_text.delta', output_index: 0, content_index: 1, delta: 'R2' },
      { type: 'response.reasoning_text.done', output_index: 0, content_index: 1, text: 'R2' },
      { type: 'response.content_part.done', output_index: 0, content_index: 1, part: { type: 'reasoning_text', text: 'R2' } },
      { type: 'response.reasoning_summary_part.added', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: '' } },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'S1' },
      { type: 'response.reasoning_summary_text.done', output_index: 0, summary_index: 0, text: 'S1' },
      { type: 'response.reasoning_summary_part.done', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: 'S1' } },
      { type: 'response.reasoning_summary_part.added', output_index: 0, summary_index: 1, part: { type: 'summary_text', text: '' } },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 1, delta: 'S2' },
      { type: 'response.reasoning_summary_text.done', output_index: 0, summary_index: 1, text: 'S2' },
      { type: 'response.reasoning_summary_part.done', output_index: 0, summary_index: 1, part: { type: 'summary_text', text: 'S2' } },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_0', status: 'completed', content: [{ type: 'reasoning_text', text: 'R1' }, { type: 'reasoning_text', text: 'R2' }], summary: [{ type: 'summary_text', text: 'S1' }, { type: 'summary_text', text: 'S2' }] } },
      { type: 'response.completed', response: { id: 'resp_p9', status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
    ];
    const dec = new OpenAIResponsesStreamDecoder();
    const events = [...frames.flatMap((f) => dec.push(f)), ...dec.finish()];
    const acc = createEventAccumulator();
    for (const ev of events) acc.push(ev);
    const finalResp = acc.finish();

    for (const client of ['chat', 'responses', 'anthropic', 'gemini'] as const) {
      __resetResponsesSurfaceForTests();
      const surface = SURFACES[client];
      const sseInput = PARSE_INPUTS[client](true);
      const nat = makeFakeTransport(sseInput.path ?? surface.routePath);
      await runChatSurface(nat.t, surface, {
        async process(_r, _c, relay) {
          relay?.stageRouting({ modelUsed: 'provider/model' });
          for (const ev of events) if (relay) await relay.onChunk(ev);
          return makeExecutionResult(finalResp);
        },
      }, sseInput.body);

      __resetResponsesSurfaceForTests();
      const buf = makeFakeTransport(sseInput.path ?? surface.routePath);
      await runChatSurface(buf.t, surface, {
        async process() {
          return makeExecutionResult(finalResp);
        },
      }, sseInput.body);

      __resetResponsesSurfaceForTests();
      const jsonInput = PARSE_INPUTS[client](false);
      const j = makeFakeTransport(jsonInput.path ?? surface.routePath);
      await runChatSurface(j.t, surface, {
        async process() {
          return makeExecutionResult(finalResp);
        },
      }, jsonInput.body);

      const natReasoning = extractSseSemantic(client, nat.sseChunks).reasoning;
      const bufReasoning = extractSseSemantic(client, buf.sseChunks).reasoning;
      const jsonReasoning = extractJsonSemantic(client, j.getJson()!.body).reasoning;
      assert.equal(natReasoning, bufReasoning, `${client}: native SSE vs buffered SSE reasoning mismatch`);
      assert.equal(natReasoning, jsonReasoning, `${client}: native SSE vs JSON reasoning mismatch`);
      if (client !== 'responses') {
        assert.equal(natReasoning, 'R1\nR2\nS1\nS2', `${client}: folded reasoning separator mismatch`);
      }
    }
  });

  it('Responses content_part.added carrying initial non-empty reasoning_text is not lost on native SSE', async () => {
    const frames = [
      { type: 'response.created', response: { id: 'resp_init_think', model: 'ds', created_at: 1 } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_0', status: 'in_progress', content: [], summary: [] } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'reasoning_text', text: 'InitThink' } },
      { type: 'response.content_part.done', output_index: 0, content_index: 0, part: { type: 'reasoning_text', text: 'InitThink' } },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_0', status: 'completed', content: [{ type: 'reasoning_text', text: 'InitThink' }], summary: [] } },
      { type: 'response.completed', response: { id: 'resp_init_think', status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
    ];
    const dec = new OpenAIResponsesStreamDecoder();
    const events = [...frames.flatMap((f) => dec.push(f)), ...dec.finish()];
    const acc = createEventAccumulator();
    for (const ev of events) acc.push(ev);
    const finalResp = acc.finish();

    for (const client of ['chat', 'responses', 'anthropic', 'gemini'] as const) {
      __resetResponsesSurfaceForTests();
      const surface = SURFACES[client];
      const input = PARSE_INPUTS[client](true);
      const { t, sseChunks, loggedErrors } = makeFakeTransport(input.path ?? surface.routePath);
      await runChatSurface(t, surface, {
        async process(_r, _c, relay) {
          relay?.stageRouting({ modelUsed: 'provider/model' });
          for (const ev of events) if (relay) await relay.onChunk(ev);
          return makeExecutionResult(finalResp);
        },
      }, input.body);
      assert.equal(loggedErrors.length, 0);
      assert.equal(extractSseSemantic(client, sseChunks).reasoning, 'InitThink', `${client}: lost initial reasoning_text`);
    }
  });

  it('Responses content_part.added carrying initial non-empty output_text is preserved on native SSE without double-appending', async () => {
    const dec = new OpenAIResponsesStreamDecoder();
    const frames = [
      { type: 'response.created', response: { id: 'resp_pre_out', model: 'm', created_at: 1 } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: 'PreText' } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '-More' },
      { type: 'response.content_part.done', output_index: 0, content_index: 0, part: { type: 'output_text', text: 'PreText-More' } },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'PreText-More' }] } },
      { type: 'response.completed', response: { id: 'resp_pre_out', status: 'completed', usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } },
    ];
    const events = [...frames.flatMap((f) => dec.push(f)), ...dec.finish()];
    const acc = createEventAccumulator();
    for (const ev of events) acc.push(ev);
    const finalResp = acc.finish();

    for (const client of ['chat', 'responses', 'anthropic', 'gemini'] as const) {
      __resetResponsesSurfaceForTests();
      const surface = SURFACES[client];
      const input = PARSE_INPUTS[client](true);
      const { t, sseChunks, loggedErrors } = makeFakeTransport(input.path ?? surface.routePath);
      await runChatSurface(t, surface, {
        async process(_r, _c, relay) {
          relay?.stageRouting({ modelUsed: 'provider/model' });
          for (const ev of events) if (relay) await relay.onChunk(ev);
          return makeExecutionResult(finalResp);
        },
      }, input.body);
      assert.equal(loggedErrors.length, 0);
      assert.equal(extractSseSemantic(client, sseChunks).text, 'PreText-More', `${client}: pre-populated output_text mismatch`);
    }
  });

  it('Gemini stream accepts trailing empty-candidate usageMetadata chunk after finishReason while still rejecting real post-finish content', () => {
    const dec = new GoogleGeminiStreamDecoder();
    const events = [
      ...dec.push({ responseId: 'g1', modelVersion: 'gemini', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hello' }] }, finishReason: 'STOP' }] }),
      ...dec.push({ responseId: 'g1', modelVersion: 'gemini', candidates: [{ index: 0, content: { role: 'model', parts: [] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13, cachedContentTokenCount: 4 } }),
      ...dec.finish(),
    ];
    assert.ok(events.some((e) => e.type === 'response.usage' && e.usage.cachedInputTokens === 4));

    const dec2 = new GoogleGeminiStreamDecoder();
    dec2.push({ responseId: 'g2', modelVersion: 'gemini', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hello' }] }, finishReason: 'STOP' }] });
    assert.throws(
      () => dec2.push({ responseId: 'g2', modelVersion: 'gemini', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'illegal-more' }] } }] }),
      /continued after finishReason/,
    );
  });

  it('Rich request feature matrix (4 inbound x 5 outbound incl. plugin-chat) preserves prompt/cache/tool/reasoning/expiry invariants', async () => {
    const regModel: ModelRegistration = { id: 'p/m', provider: 'p', upstreamModel: 'm', tier: 'plus', maxOutputTokens: 8192 };
    const inbound: Record<string, CanonicalRequest> = {
      chat: chatRequestToIR({
        model: 'p/m', stream: true, temperature: 0.2, max_tokens: 1024, reasoning_effort: 'medium',
        messages: [
          { role: 'system', content: 'Lead' },
          { role: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }] },
          { role: 'system', content: 'Mid rule' },
          { role: 'assistant', reasoning_content: 'Thought', content: '', tool_calls: [{ id: 'call_long:with/special_12345678901234567890123456789012345678901234567890', type: 'function', function: { name: 'search', arguments: '{"q":"a"}' } }] },
          { role: 'tool', tool_call_id: 'call_long:with/special_12345678901234567890123456789012345678901234567890', content: 'ok' },
        ],
        tools: [{ type: 'function', function: { name: 'search', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } } }],
      } as any),
      responses: responsesRequestToIR({
        model: 'p/m', stream: true, instructions: 'Lead', max_output_tokens: 1024,
        reasoning: { effort: 'medium', summary: 'auto' }, include: ['reasoning.encrypted_content'], text: { verbosity: 'low' },
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Look' }] },
          { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Sum' }] },
          { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search', arguments: '{"q":"a"}' },
          { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
        ],
        tools: [
          { type: 'function', name: 'search', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } },
          { type: 'web_search_preview' },
          { type: 'custom', name: 'apply_patch' },
        ],
      }),
      anthropic: anthropicRequestToIR({
        model: 'p/m', stream: true, max_tokens: 4096, temperature: 0.2, thinking: { type: 'enabled', budget_tokens: 1500 },
        system: [{ type: 'text', text: 'Lead', cache_control: { type: 'ephemeral' } }],
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Hi', cache_control: { type: 'ephemeral' } }] },
          { role: 'system', clear_at: 'next_user_message', content: [{ type: 'text', text: 'ExpiredRule' }] },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'search', input: { q: 'a' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: [{ type: 'text', text: 'err' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }] }] },
          { role: 'system', clear_at: 'next_user_message', content: [{ type: 'text', text: 'ActiveMidRule' }] },
        ],
        tools: [{ name: 'search', input_schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }, cache_control: { type: 'ephemeral' } }],
      }),
      gemini: googleRequestToIR({
        systemInstruction: { parts: [{ text: 'Lead' }] },
        generationConfig: { temperature: 0.2, maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 1500 } },
        contents: [
          { role: 'user', parts: [{ text: 'Hi' }] },
          { role: 'model', parts: [{ text: 'Plan', thought: true }, { functionCall: { id: 'gc_1', name: 'search', args: { q: 'a' } } }] },
          { role: 'user', parts: [{ functionResponse: { id: 'gc_1', name: 'search', response: { error: 'err' } } }] },
        ],
        tools: [{ functionDeclarations: [{ name: 'search', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } }] }],
      }, { model: 'p/m', stream: true }),
    };

    const pluginProvider = createPluginProvider({
      id: 'fake-models',
      wires: ['fake'],
      createProvider: () => ({
        name: 'fake',
        async createCompletion() {
          return { id: 'c1', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] };
        },
      }),
    } as any, { name: 'fake', type: 'fake', baseUrl: 'http://127.0.0.1' } as any);

    for (const [inName, ir] of Object.entries(inbound)) {
      const chatOut = irToChatRequest(degradePortableChatRequest(ir).request, 'm', { carrierExtensions: false });
      const respOut = canonicalToResponsesPayload(ir, regModel, true);
      const anthOut = canonicalToAnthropicPayload(degradePortableChatRequest(ir).request, regModel);
      const gemOut = canonicalToGooglePayload(degradePortableChatRequest(ir).request, regModel);
      const pluginRes = await pluginProvider.createCompletion(ir, regModel);
      assert.equal(pluginRes.status, 'completed');

      for (const [outName, out] of [['chat', chatOut], ['responses', respOut], ['anthropic', anthOut], ['gemini', gemOut]] as const) {
        const s = JSON.stringify(out);
        if (inName === 'anthropic') {
          assert.equal(s.includes('ExpiredRule'), false, `${inName}->${outName}: expired rule leaked`);
          assert.ok(s.includes('ActiveMidRule'), `${inName}->${outName}: active mid rule lost`);
        }
        if (outName === 'chat') {
          assert.equal(s.includes('cache_control'), false, `${inName}->chat: foreign cache_control leaked`);
        }
        if (outName === 'anthropic' && (out as any).thinking) {
          assert.equal((out as any).temperature, undefined, `${inName}->anthropic: temperature must be omitted when thinking enabled`);
          assert.ok((out as any).max_tokens > (out as any).thinking.budget_tokens, `${inName}->anthropic: max_tokens must exceed thinking budget`);
        }
      }
    }
  });
});

describe('real-HTTP transport 4x4 matrix & stream hardening', () => {
  it('survives 7-byte UTF-8 splitting, gzip, JSON fallback, truncation, EOF tail flush, signal cleanup, and redaction', async () => {
    const expectedText = '你好世界🚀测试跨协议流式UTF8分片！';
    const expectedReasoning = '思考过程🧠第一步：检查参数';
    const expectedTool = 'lookup_weather';
    const expectedArgs = '{"city":"北京"}';

    const chatSse = [
      { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1700000000, model: 'm-chat', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: expectedReasoning }, finish_reason: null }] },
      { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1700000000, model: 'm-chat', choices: [{ index: 0, delta: { content: '你好世界🚀' }, finish_reason: null }] },
      { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1700000000, model: 'm-chat', choices: [{ index: 0, delta: { content: '测试跨协议流式UTF8分片！' }, finish_reason: null }] },
      { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1700000000, model: 'm-chat', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: expectedTool, arguments: expectedArgs } }] }, finish_reason: 'tool_calls' }] },
      { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1700000000, model: 'm-chat', choices: [], usage: { prompt_tokens: 15, completion_tokens: 25, total_tokens: 40, prompt_tokens_details: { cached_tokens: 5 } } },
    ].map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n';

    const chatJson = {
      id: 'chatcmpl-json', object: 'chat.completion', created: 1700000000, model: 'm-chat',
      choices: [{ index: 0, message: { role: 'assistant', reasoning_content: expectedReasoning, content: expectedText, tool_calls: [{ id: 'call_1', type: 'function', function: { name: expectedTool, arguments: expectedArgs } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 15, completion_tokens: 25, total_tokens: 40, prompt_tokens_details: { cached_tokens: 5 } },
    };

    const responsesSse = [
      { type: 'response.created', response: { id: 'resp_1', model: 'm-resp', status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] } },
      { type: 'response.content_part.added', item_id: 'rs_1', output_index: 0, content_index: 0, part: { type: 'reasoning_text', text: '' } },
      { type: 'response.reasoning_text.delta', item_id: 'rs_1', output_index: 0, content_index: 0, delta: expectedReasoning },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'rs_1', type: 'reasoning', content: [{ type: 'reasoning_text', text: expectedReasoning }], summary: [] } },
      { type: 'response.output_item.added', output_index: 1, item: { id: 'msg_1', type: 'message', role: 'assistant', content: [] } },
      { type: 'response.content_part.added', item_id: 'msg_1', output_index: 1, content_index: 0, part: { type: 'output_text', text: '' } },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 1, content_index: 0, delta: expectedText },
      { type: 'response.output_item.done', output_index: 1, item: { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: expectedText }] } },
      { type: 'response.output_item.added', output_index: 2, item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: expectedTool, arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 2, delta: expectedArgs },
      { type: 'response.output_item.done', output_index: 2, item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: expectedTool, arguments: expectedArgs } },
      { type: 'response.completed', response: { id: 'resp_1', model: 'm-resp', status: 'completed', usage: { input_tokens: 15, output_tokens: 25, total_tokens: 40, input_tokens_details: { cached_tokens: 5 } } } },
    ].map((f) => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join('');

    const responsesJson = {
      id: 'resp_json', object: 'response', status: 'completed', model: 'm-resp',
      output: [
        { id: 'rs_1', type: 'reasoning', content: [{ type: 'reasoning_text', text: expectedReasoning }], summary: [] },
        { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: expectedText }] },
        { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: expectedTool, arguments: expectedArgs },
      ],
      usage: { input_tokens: 15, output_tokens: 25, total_tokens: 40, input_tokens_details: { cached_tokens: 5 } },
    };

    const anthropicSse = [
      { type: 'message_start', message: { id: 'msg_a1', type: 'message', role: 'assistant', model: 'm-anth', content: [], usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: expectedReasoning } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_anth_123' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: expectedText } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'call_1', name: expectedTool, input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: expectedArgs } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 25 } },
      { type: 'message_stop' },
    ].map((f) => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join('');

    const anthropicJson = {
      id: 'msg_ajson', type: 'message', role: 'assistant', model: 'm-anth',
      content: [
        { type: 'thinking', thinking: expectedReasoning, signature: 'sig_anth_123' },
        { type: 'text', text: expectedText },
        { type: 'tool_use', id: 'call_1', name: expectedTool, input: JSON.parse(expectedArgs) },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 25 },
    };

    const geminiSse = [
      { responseId: 'gem_1', modelVersion: 'm-gem', candidates: [{ index: 0, content: { role: 'model', parts: [{ thought: true, text: expectedReasoning, thoughtSignature: 'sig_gem_abc' }] } }] },
      { responseId: 'gem_1', modelVersion: 'm-gem', candidates: [{ index: 0, content: { role: 'model', parts: [{ text: expectedText }] } }] },
      { responseId: 'gem_1', modelVersion: 'm-gem', candidates: [{ index: 0, content: { role: 'model', parts: [{ functionCall: { id: 'call_1', name: expectedTool, args: JSON.parse(expectedArgs) } }] }, finishReason: 'STOP' }] },
      { responseId: 'gem_1', modelVersion: 'm-gem', candidates: [{ index: 0, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 25, totalTokenCount: 40, cachedContentTokenCount: 5 } },
    ].map((f) => `data: ${JSON.stringify(f)}\n\n`).join('');

    const geminiJson = {
      responseId: 'gem_json', modelVersion: 'm-gem',
      candidates: [{ index: 0, content: { role: 'model', parts: [{ thought: true, text: expectedReasoning, thoughtSignature: 'sig_gem_abc' }, { text: expectedText }, { functionCall: { id: 'call_1', name: expectedTool, args: JSON.parse(expectedArgs) } }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 25, totalTokenCount: 40, cachedContentTokenCount: 5 },
    };

    let mode: 'split7' | 'gzip' | 'json-fallback' | 'truncated' = 'split7';

    const writeChunked = (res: http.ServerResponse, buf: Buffer, step: number): void => {
      for (let i = 0; i < buf.length; i += step) {
        res.write(buf.subarray(i, Math.min(i + step, buf.length)));
      }
      res.end();
    };

    const server = http.createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0];
      req.resume();
      req.on('end', () => {
        if (path === '/eof-incomplete-utf8') {
          const head = Buffer.from(
            'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n: tail ',
            'utf8',
          );
          const buf = Buffer.concat([head, Buffer.from([0xe4])]);
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          writeChunked(res, buf, 11);
          return;
        }
        if (path === '/json-ok') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (path === '/json-401') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }

        let sse = '';
        let jsonBody: unknown = null;
        if (path.includes('/chat/completions')) {
          sse = chatSse;
          jsonBody = chatJson;
        } else if (path.includes('/responses')) {
          sse = responsesSse;
          jsonBody = responsesJson;
        } else if (path.includes('/messages')) {
          sse = anthropicSse;
          jsonBody = anthropicJson;
        } else if (path.includes(':streamGenerateContent') || path.includes(':generateContent')) {
          sse = geminiSse;
          jsonBody = geminiJson;
        } else {
          res.writeHead(404);
          res.end('not found');
          return;
        }

        if (mode === 'json-fallback') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(jsonBody));
          return;
        }
        if (mode === 'gzip') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
          res.end(gzipSync(Buffer.from(sse, 'utf8')));
          return;
        }
        if (mode === 'truncated') {
          const cut = sse.slice(0, Math.floor(sse.length * 0.45));
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          writeChunked(res, Buffer.from(cut, 'utf8'), 11);
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        writeChunked(res, Buffer.from(sse, 'utf8'), 7);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const mkCfg = (name: string): ProviderConfig => ({
        name,
        baseUrl,
        apiKey: 'sk-test-secret-key',
        timeoutMs: 10000,
        streamTimeoutMs: 10000,
        streamIdleTimeoutMs: 5000,
      } as unknown as ProviderConfig);

      const mkModel = (id: string, provider: string, wire: string): ModelRegistration => ({
        id,
        upstreamModel: id,
        provider,
        protocols: [wire],
        wire,
      } as unknown as ModelRegistration);

      const providers = {
        chat: { inst: new OpenAIChatProvider(mkCfg('openai')), model: mkModel('m-chat', 'openai', 'openai-chat') },
        responses: { inst: new OpenAIResponsesProvider(mkCfg('openai')), model: mkModel('m-resp', 'openai', 'openai-responses') },
        anthropic: { inst: new AnthropicMessagesProvider(mkCfg('anthropic')), model: mkModel('m-anth', 'anthropic', 'anthropic-messages') },
        gemini: { inst: new GoogleGeminiProvider(mkCfg('google')), model: mkModel('m-gem', 'google', 'google-gemini') },
      } as const;

      const surfaceInputs = {
        chat: {
          surface: chatSurface,
          body: {
            model: 'auto', stream: true, stream_options: { include_usage: true },
            messages: [{ role: 'system', content: 'Be helpful.' }, { role: 'user', content: 'Weather?' }],
            tools: [{ type: 'function', function: { name: expectedTool, description: 'Lookup', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
          },
        },
        responses: {
          surface: responsesSurface,
          body: {
            model: 'auto', stream: true, store: false, instructions: 'Be helpful.',
            input: [{ role: 'user', content: 'Weather?' }],
            tools: [{ type: 'function', name: expectedTool, description: 'Lookup', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
          },
        },
        anthropic: {
          surface: anthropicSurface,
          body: {
            model: 'auto', max_tokens: 1024, stream: true, system: 'Be helpful.',
            messages: [{ role: 'user', content: 'Weather?' }],
            tools: [{ name: expectedTool, description: 'Lookup', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
          },
        },
        gemini: {
          surface: geminiSurface,
          body: {
            systemInstruction: { parts: [{ text: 'Be helpful.' }] },
            contents: [{ role: 'user', parts: [{ text: 'Weather?' }] }],
            tools: [{ functionDeclarations: [{ name: expectedTool, description: 'Lookup', parameters: { type: 'object', properties: { city: { type: 'string' } } } }] }],
          },
          pathCtx: { path: '/v1beta/models/auto:streamGenerateContent', query: 'alt=sse' },
        },
      } as const;

      for (const m of ['split7', 'gzip', 'json-fallback', 'truncated'] as const) {
        mode = m;
        for (const [inName, inCfg] of Object.entries(surfaceInputs)) {
          for (const [upName, upCfg] of Object.entries(providers)) {
            const parsed = inCfg.surface.parse(inCfg.body, (inCfg as any).pathCtx);
            assert.ok(parsed.request, `[${m}] ${inName}->${upName}: parse failed: ${parsed.error}`);
            const effectiveReq = upName === 'responses'
              ? parsed.request
              : stripResponsesControlsForNonResponses(parsed.request);

            if (m === 'truncated') {
              await assert.rejects(async () => {
                const stream = await upCfg.inst.createStream(effectiveReq, upCfg.model);
                for await (const _ of stream) { /* consume */ }
              }, /ended before completion|malformed JSON/, `[truncated] ${inName}->${upName} must reject abrupt EOF`);
              continue;
            }

            const stream = await upCfg.inst.createStream(effectiveReq, upCfg.model);
            const ctx = { model: upCfg.model.id, includeUsage: true, state: parsed.state };
            const acc = createEventAccumulator();
            let wireOut = '';
            let committed = false;
            for await (const ev of stream) {
              acc.push(ev);
              const chunk = inCfg.surface.encodeChunk?.(ev, ctx);
              if (chunk) {
                if (!committed) {
                  committed = true;
                  for (const startFrame of inCfg.surface.streamStart?.(parsed.state, ctx) ?? []) {
                    wireOut += startFrame;
                  }
                }
                wireOut += chunk;
              }
            }
            const finalResp = acc.finish();
            const execResult = { response: finalResp, model: upCfg.model, provider: upCfg.inst.name } as unknown as ExecutionResult;
            if (!committed) {
              for (const startFrame of inCfg.surface.streamStart?.(parsed.state, ctx) ?? []) {
                wireOut += startFrame;
              }
            }
            for (const endFrame of inCfg.surface.streamEnd?.(execResult, parsed.state, ctx) ?? []) {
              wireOut += endFrame;
            }
            assert.ok(wireOut.includes('你好世界🚀'), `[${m}] ${inName}->${upName}: missing UTF-8 text/emoji`);
            assert.ok(wireOut.includes(expectedTool) && wireOut.includes('北京'), `[${m}] ${inName}->${upName}: missing tool call`);
            assert.ok(wireOut.includes('思考过程') && wireOut.includes('🧠'), `[${m}] ${inName}->${upName}: missing reasoning`);
          }
        }
      }

      // Incomplete UTF-8 lead byte at EOF must flush U+FFFD into raw capture cleanly
      const capturedBodies: string[] = [];
      const uCtx = new UpstreamEventContext({
        sessionId: 'sess-eof-tail',
        requestId: 'req-eof-tail',
        model: 'm-chat',
        recorder: {
          isEnabled: () => true,
          recordEvent(e: any) {
            const b = e?.wire?.responseBody;
            if (typeof b === 'string' && b.length > 0) capturedBodies.push(b);
          },
        } as any,
      });
      const tailStream = await postProviderStream({
        url: `${baseUrl}/eof-incomplete-utf8`,
        headers: { 'content-type': 'application/json' },
        payload: {},
        model: providers.chat.model,
        provider: 'openai',
        label: 'eof-incomplete-utf8',
        timeoutMs: 5000,
        idleTimeoutMs: 5000,
        upstreamEventContext: uCtx,
        createDecoder: () => {
          let terminated = false;
          return {
            get terminated() { return terminated; },
            push(p: any): StreamEvent[] {
              terminated = true;
              return [{ type: 'response.output_text.delta', itemId: 'm1', outputIndex: 0, contentIndex: 0, delta: p?.choices?.[0]?.delta?.content ?? '' }];
            },
            finish(): StreamEvent[] {
              return [{ type: 'response.completed', response: { id: 'c1', model: 'm', status: 'completed', output: [] } }];
            },
          };
        },
        parseBuffered: () => { throw new Error('unexpected buffered'); },
      });
      for await (const _ of tailStream) { /* drain */ }
      assert.ok(capturedBodies.some((b) => b.includes('\uFFFD')), 'raw capture must include bytes.decode() EOF tail');

      // AbortSignal listener cleanup across repeated JSON & stream calls (success + 401 failure)
      const ac = new AbortController();
      let activeAbortListeners = 0;
      const origAdd = ac.signal.addEventListener.bind(ac.signal);
      const origRem = ac.signal.removeEventListener.bind(ac.signal);
      ac.signal.addEventListener = ((type: any, fn: any, opts: any) => {
        if (type === 'abort') activeAbortListeners++;
        return origAdd(type, fn, opts);
      }) as any;
      ac.signal.removeEventListener = ((type: any, fn: any, opts: any) => {
        if (type === 'abort') activeAbortListeners--;
        return origRem(type, fn, opts);
      }) as any;

      for (let i = 0; i < 3; i++) {
        await postProviderJson({ url: `${baseUrl}/json-ok`, headers: {}, payload: {}, model: providers.chat.model, provider: 'openai', label: 'ok', timeoutMs: 5000, signal: ac.signal });
        await postProviderJson({ url: `${baseUrl}/json-401`, headers: {}, payload: {}, model: providers.chat.model, provider: 'openai', label: 'err', timeoutMs: 5000, signal: ac.signal }).catch(() => {});
        mode = 'split7';
        const s = await providers.chat.inst.createStream({ model: 'm-chat', input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] }] }, providers.chat.model, undefined, undefined, undefined, ac.signal);
        for await (const _ of s) { /* drain */ }
        await postProviderStream({
          url: `${baseUrl}/json-401`, headers: {}, payload: {}, model: providers.chat.model, provider: 'openai', label: 'err-s', timeoutMs: 5000, idleTimeoutMs: 5000, signal: ac.signal,
          createDecoder: () => ({ terminated: true, push: () => [], finish: () => [] }),
          parseBuffered: () => ({ id: 'x', model: 'm', status: 'completed', output: [] }),
        }).catch(() => {});
      }
      assert.equal(activeAbortListeners, 0, 'abort listeners must be removed after every JSON/stream call');

      // Secret redaction on non-SSE fallback error events
      const secret = 'sk-super-secret-token-xyz987';
      const redactedStream = await postProviderStream({
        url: `${baseUrl}/json-ok`,
        headers: { authorization: `Bearer ${secret}` },
        payload: {},
        model: providers.chat.model,
        provider: 'openai',
        label: 'fallback-redact',
        timeoutMs: 5000,
        idleTimeoutMs: 5000,
        createDecoder: () => ({ terminated: true, push: () => [], finish: () => [] }),
        parseBuffered: () => ({ id: 'fail-1', model: 'm', status: 'failed', error: { message: `Upstream rejected ${secret}` }, output: [] }),
      });
      let sawFailed = false;
      for await (const ev of redactedStream) {
        if (ev.type === 'response.failed') {
          sawFailed = true;
          assert.equal((ev.error?.message ?? '').includes(secret), false, 'secret must be redacted from fallback response.failed');
        }
      }
      assert.ok(sawFailed, 'expected response.failed event on fallback path');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
