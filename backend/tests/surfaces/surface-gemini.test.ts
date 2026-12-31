import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { geminiSurface } from '../../src/surfaces/gemini.js';
import { runChatSurface } from '../../src/surfaces/chat-pipeline.js';
import { SURFACES } from '../../src/surfaces/table.js';
import type { TransportContext } from '../../src/surfaces/types.js';
import type { CanonicalRequest, CanonicalResponse, StreamEvent } from '../../src/ir/types.js';
import type { ExecutionResult } from '../../src/types/router.js';
import { IrUnsupportedError } from '../../src/ir/errors.js';
import { canonicalToGooglePayload, googleResponseToIR } from '../../src/ir/adapters/google-gemini.js';
import { GoogleGeminiStreamDecoder } from '../../src/ir/adapters/google-gemini-stream.js';
import { assertCanonicalRequestSupported } from '../../src/ir/validate.js';
import { canonicalToAnthropicPayload } from '../../src/ir/adapters/anthropic-messages.js';
import { canonicalToResponsesPayload } from '../../src/ir/adapters/openai-responses.js';
import { irToChatRequest } from '../../src/ir/adapters/openai-chat.js';
import { toPluginChatRequest } from '../../src/providers/executors/plugin-adapter.js';
import { degradePortableChatRequest } from '../../src/ir/portable-chat-compat.js';
import {
  GoogleGeminiEventEncoder,
  canonicalToGoogleResponseObject,
  googleRequestToIR,
} from '../../src/ir/adapters/google-gemini-compat.js';
import { responseIR } from '../helpers/ir.js';

/**
 * Surface-level unit tests for the google-gemini wire: generateContent /
 * streamGenerateContent path parsing, canonical request lowering, buffered and
 * streamed response encoding, deterministic tool-call correlation, signatures,
 * SSE framing (no [DONE]) and the Google RPC error envelope on both error paths.
 */

interface RecordedCall {
  op: string;
  args: unknown[];
}

function makeFakeTransport(url = '/v1beta/models/gemini-2.5-pro:generateContent?key=abc') {
  const calls: RecordedCall[] = [];
  const record = (op: string, ...args: unknown[]) => calls.push({ op, args });
  const t: TransportContext = {
    method: 'POST',
    url,
    headers: { 'user-agent': 'surface-gemini-test' },
    clientIp: '127.0.0.1',
    access: {
      kind: 'key',
      keyName: 'fake-key',
      policy: undefined,
      enforce: (model) => {
        record('enforce', model);
        return true;
      },
    },
    captureProcessContext: () => {
      record('captureProcessContext');
      return {};
    },
    sendJson: (status, payload, headers) => record('sendJson', status, payload, headers),
    beginSse: (headers) => record('beginSse', headers),
    writeSseChunk: (chunk) => record('writeSseChunk', chunk),
    endSse: () => record('endSse'),
    isClientGone: () => false,
    logError: (err, message) => record('logError', err, message),
  };
  return { t, calls, ops: () => calls.map((c) => c.op) };
}

function stubResult(modelUsed: string, response: ExecutionResult['response']): ExecutionResult {
  return {
    response,
    tierUsed: 'lite',
    modelUsed,
    fallbackOccurred: false,
    latencyMs: 1,
    sessionId: 'sess-1',
    requestId: 'trace-1',
  };
}

const okResponse = responseIR('ok', {
  id: 'resp-1',
  createdAt: 1,
  model: 'ignored-model',
  usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
});

function makeStubOrchestrator(behavior: { result?: ExecutionResult; throw?: unknown } = {}) {
  const processed: Array<{ request: CanonicalRequest }> = [];
  const orchestrator = {
    process: async (request: CanonicalRequest) => {
      processed.push({ request });
      if (behavior.throw !== undefined) throw behavior.throw;
      return behavior.result ?? stubResult('mock-1', okResponse);
    },
  } as unknown as Parameters<typeof runChatSurface>[2];
  return { orchestrator, processed };
}

const geminiBody = (extra: Record<string, unknown> = {}) => ({
  contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  ...extra,
});

function geminiCallId(key: string, ordinal = 0): string {
  const digest = crypto.createHash('sha256').update(`${key}\u0000${ordinal}`).digest('hex').slice(0, 24);
  return `call_${digest}`;
}

function expectIrError(fn: () => unknown, code: string, message?: RegExp): void {
  let thrown: unknown;
  try {
    fn();
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof IrUnsupportedError, `expected IrUnsupportedError(${code}), got ${String(thrown)}`);
  assert.equal(thrown.code, code);
  if (message) assert.match(thrown.message, message);
}

function framePayload(frame: string): Record<string, any> {
  assert.ok(frame.startsWith('data: '), `expected a data frame, got ${JSON.stringify(frame.slice(0, 60))}`);
  assert.ok(frame.endsWith('\n\n'), 'frame must terminate with a blank line');
  return JSON.parse(frame.slice('data: '.length)) as Record<string, any>;
}

describe('gemini surface — metadata', () => {
  it('matches its table row, path matcher and metered route', () => {
    assert.equal(geminiSurface.wire, 'google-gemini');
    assert.equal(geminiSurface.exec, 'chat-pipeline');
    assert.equal(geminiSurface.capture, true);
    assert.equal(geminiSurface.routePath, '/v1beta/models/*');
    assert.equal(geminiSurface.detectSuffix, ':modelaction');
    assert.ok(SURFACES.includes(geminiSurface));
    assert.equal(geminiSurface.matchesPath!('/v1beta/models/gemini-2.5-pro:generateContent'), true);
    assert.equal(geminiSurface.matchesPath!('/v1beta/models/gemini-2.5-pro:streamGenerateContent'), true);
    assert.equal(geminiSurface.matchesPath!('/v1beta/models/Gemini-Pro:GenerateContent'), true);
    assert.equal(geminiSurface.matchesPath!('/v1beta/models/workbuddy-cn/step-5:generateContent'), true);
    assert.equal(geminiSurface.matchesPath!('/v1beta/models/workbuddy-cn%2Fstep-5:generateContent'), true);
    assert.equal(geminiSurface.matchesPath!('/v1beta/models/gemini-2.5-pro:countTokens'), false);
    assert.equal(geminiSurface.matchesPath!('/v1beta/models/gemini-2.5-pro/:generateContent'), false);
    assert.equal(geminiSurface.matchesPath!('/v1beta/models/workbuddy-cn//step-5:generateContent'), false);
    assert.equal(geminiSurface.matchesPath!('/v1beta/models/'), false);
  });
});

describe('gemini surface — parse and path context', () => {
  const path = '/v1beta/models/gemini-2.5-pro:generateContent';

  it('derives model and stream mode from the path, query and body', () => {
    const generated = geminiSurface.parse(geminiBody(), { path, query: 'key=abc' });
    assert.equal(generated.error, undefined);
    assert.equal(generated.request!.model, 'gemini-2.5-pro');
    assert.equal(generated.request!.stream, false);

    const pathStream = geminiSurface.parse(geminiBody(), {
      path: '/v1beta/models/gemini-2.5-pro:streamGenerateContent',
      query: '',
    });
    assert.equal(pathStream.request!.stream, true);

    const queryStream = geminiSurface.parse(geminiBody(), { path, query: 'alt=sse&key=abc' });
    assert.equal(queryStream.request!.stream, true);

    const bodyStream = geminiSurface.parse(geminiBody({ stream: true }), { path, query: '' });
    assert.equal(bodyStream.request!.stream, true);

    const multiSegment = geminiSurface.parse(geminiBody(), {
      path: '/v1beta/models/workbuddy-cn/step-5:streamGenerateContent',
      query: 'alt=sse',
    });
    assert.equal(multiSegment.error, undefined);
    assert.equal(multiSegment.request!.model, 'workbuddy-cn/step-5');
    assert.equal(multiSegment.request!.stream, true);

    const pathWins = geminiSurface.parse(geminiBody({ model: 'body-model' }), { path, query: '' });
    assert.equal(pathWins.request!.model, 'gemini-2.5-pro');

    const encoded = geminiSurface.parse(geminiBody(), {
      path: '/v1beta/models/provider%2Fmodel%3Avariant:generateContent',
      query: '',
    });
    assert.equal(encoded.error, undefined);
    assert.equal(encoded.request!.model, 'provider/model:variant');

    const malformed = geminiSurface.parse(geminiBody(), {
      path: '/v1beta/models/provider%ZZmodel:generateContent',
      query: '',
    });
    assert.equal(malformed.error, 'Invalid percent-encoding in Gemini model path.');
    assert.equal(malformed.request, undefined);

    const bodyModel = geminiSurface.parse(geminiBody({ model: 'body-model' }), { path: '', query: '' });
    assert.equal(bodyModel.request!.model, 'body-model');

    const fallback = geminiSurface.parse(geminiBody());
    assert.equal(fallback.request!.model, 'auto');
    assert.equal(fallback.request!.stream, false);
  });

  it('rejects a missing contents array and an unsupported action through the 400 channel', () => {
    const missing = geminiSurface.parse({}, { path, query: '' });
    assert.equal(missing.error, 'Invalid request: "contents" array is required.');
    assert.equal(missing.errorCode, 'unsupported_parameter');
    assert.equal(geminiSurface.parse(null).error, 'Invalid request: "contents" array is required.');

    const badAction = geminiSurface.parse(geminiBody(), {
      path: '/v1beta/models/gemini-2.5-pro:countTokens',
      query: '',
    });
    assert.equal(badAction.error, "Unsupported Gemini action 'countTokens'.");
    assert.equal(badAction.errorCode, 'unsupported_parameter');

    const wrapped = geminiSurface.parse(geminiBody(), {
      path: '/v1beta/models/gemini-2.5-pro:streamGenerateContent',
      query: '',
    });
    assert.equal((wrapped.state as { encoder?: unknown }).encoder instanceof GoogleGeminiEventEncoder, true);

    const trailingSlash = geminiSurface.parse(geminiBody(), { path: '/v1beta/models/', query: '' });
    assert.equal(trailingSlash.error, 'Invalid Gemini model path.');
    assert.equal(trailingSlash.errorCode, 'unsupported_parameter');
    const emptySegment = geminiSurface.parse(geminiBody(), {
      path: '/v1beta/models/workbuddy-cn//step-5:generateContent',
      query: '',
    });
    assert.equal(emptySegment.error, 'Invalid Gemini model path.');
    assert.equal(emptySegment.errorCode, 'unsupported_parameter');
  });

  it('handles a capitalized action without rejecting it', () => {
    const parsed = geminiSurface.parse(geminiBody(), {
      path: '/v1beta/models/gemini-2.5-pro:GenerateContent',
      query: '',
    });
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.request!.stream, false);
  });
});

describe('googleRequestToIR — system, thinking, signatures and media', () => {
  it('joins systemInstruction parts with a stable separator and accepts string instructions', () => {
    const parts = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      systemInstruction: { parts: [{ text: 'rule one' }, { text: '' }, { text: 'rule two' }] },
    });
    assert.equal(parts.instructions, 'rule one\n\nrule two');

    const plain = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      system_instruction: 'plain system',
    });
    assert.equal(plain.instructions, 'plain system');

    expectIrError(
      () => googleRequestToIR({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        systemInstruction: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AA' } }] },
      }),
      'system_part',
      /Gemini system instructions carry text only/,
    );
  });

  it('lowers thought units, signature-only thoughts and signed text parts', () => {
    const request = googleRequestToIR({
      contents: [{
        role: 'model',
        parts: [
          { thought: true, thoughtSignature: 'thought-only-sig' },
          { thought: true },
          { thought: true, text: 'thinking', thoughtSignature: 'plan-sig' },
          { text: 'answer', thoughtSignature: 'answer-sig' },
        ],
      }],
      model: '  gemini-2.5-pro  ',
    });
    assert.equal(request.model, 'gemini-2.5-pro');
    assert.equal(request.input.length, 3);
    assert.deepEqual(request.input[0], {
      type: 'reasoning',
      text: '',
      signature: 'thought-only-sig',
      issuer: 'google',
    });
    assert.deepEqual(request.input[1], {
      type: 'reasoning',
      text: 'thinking',
      signature: 'plan-sig',
      issuer: 'google',
    });
    assert.deepEqual(request.input[2], {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'answer', signature: 'answer-sig' }],
    });
  });

  it('maps inlineData, fileData and unknown parts into the canonical input', () => {
    const unknown = { customThing: { weight: 1 } };
    const request = googleRequestToIR({
      contents: [{
        role: 'user',
        parts: [
          { text: 'caption', thoughtSignature: 'sig-text' },
          { inlineData: { mimeType: 'image/png', data: 'AAA' } },
          { inline_data: { mime_type: 'audio/wav', data: 'BBB' } },
          { inlineData: { mimeType: 'application/pdf', data: 'CCC' } },
          { fileData: { fileUri: 'https://example.test/a.png', mimeType: 'image/png' } },
          { file_data: { file_uri: 'https://example.test/b.mp3', mime_type: 'audio/mpeg' } },
          { fileData: { fileUri: 'https://example.test/c.pdf' } },
          unknown,
        ],
      }],
    });
    const message = request.input[0]!;
    assert.equal(message.type, 'message');
    assert.equal(message.role, 'user');
    const content = message.content;
    assert.equal(content.length, 8);
    assert.deepEqual(content[0], { type: 'text', text: 'caption', signature: 'sig-text' });
    assert.deepEqual(content[1], {
      type: 'image',
      source: { kind: 'base64', mediaType: 'image/png', data: 'AAA' },
    });
    assert.deepEqual(content[2], {
      type: 'audio',
      source: { kind: 'base64', mediaType: 'audio/wav', data: 'BBB' },
    });
    assert.deepEqual(content[3], {
      type: 'file',
      source: { kind: 'base64', mediaType: 'application/pdf', data: 'CCC' },
    });
    assert.deepEqual(content[4], {
      type: 'image',
      source: { kind: 'url', url: 'https://example.test/a.png', mediaType: 'image/png' },
    });
    assert.deepEqual(content[5], {
      type: 'audio',
      source: { kind: 'url', url: 'https://example.test/b.mp3', mediaType: 'audio/mpeg' },
    });
    assert.deepEqual(content[6], {
      type: 'file',
      source: { kind: 'url', url: 'https://example.test/c.pdf' },
    });
    assert.deepEqual(content[7], { type: 'extension', protocol: 'google-gemini', payload: unknown });
  });

  it('rejects missing contents, unsupported roles and malformed parts', () => {
    expectIrError(() => googleRequestToIR({}), 'contents', /"contents" array is required/);
    expectIrError(() => googleRequestToIR({ contents: [] }), 'contents', /"contents" array is required/);
    expectIrError(
      () => googleRequestToIR({ contents: [{ role: 'wat', parts: [{ text: 'hi' }] }] }),
      'role',
      /Unsupported Gemini content role 'wat'/,
    );
    expectIrError(
      () => googleRequestToIR({ contents: [{ role: 'user', parts: 'bad' }] }),
      'parts',
      /"parts" must be an array/,
    );
  });
});

describe('googleRequestToIR — deterministic tool call correlation', () => {
  it('mints stable call ids from name, canonical arguments and ordinal', () => {
    const expected = geminiCallId('Read\u0000{"path":"a.ts"}');
    const request = googleRequestToIR({
      contents: [
        { role: 'user', parts: [{ text: 'read it' }] },
        { role: 'model', parts: [{ functionCall: { name: 'Read', args: { path: 'a.ts' }, id: 'wire-1' } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'Read', response: { result: 'body' }, id: 'wire-1' } }] },
      ],
    });
    assert.equal(request.input.length, 3);
    assert.deepEqual(request.input[1], {
      type: 'tool_call',
      id: expected,
      callId: expected,
      name: 'Read',
      arguments: '{"path":"a.ts"}',
    });
    assert.deepEqual(request.input[2], {
      type: 'tool_result',
      callId: expected,
      content: [{ type: 'text', text: 'body' }],
    });
  });

  it('uses ordinal disambiguation for identical repeated calls', () => {
    const first = geminiCallId('Read\u0000{"path":"same"}', 0);
    const second = geminiCallId('Read\u0000{"path":"same"}', 1);
    const request = googleRequestToIR({
      contents: [
        { role: 'model', parts: [{ functionCall: { name: 'Read', args: { path: 'same' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'Read', response: 'one' } }] },
        { role: 'model', parts: [{ functionCall: { name: 'Read', args: { path: 'same' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'Read', response: 'two' } }] },
      ],
    });
    const calls = request.input.filter((item) => item.type === 'tool_call');
    const results = request.input.filter((item) => item.type === 'tool_result');
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.id, first);
    assert.equal(calls[1]!.id, second);
    assert.notEqual(first, second);
    assert.equal(results[0]!.callId, first);
    assert.equal(results[1]!.callId, second);
  });

  it('prefers explicit wire ids over FIFO name pairing', () => {
    const callA = geminiCallId('Read\u0000{"path":"a"}');
    const callB = geminiCallId('Read\u0000{"path":"b"}');
    const request = googleRequestToIR({
      contents: [
        {
          role: 'model',
          parts: [
            { functionCall: { id: 'c1', name: 'Read', args: { path: 'a' } } },
            { functionCall: { id: 'c2', name: 'Read', args: { path: 'b' } } },
          ],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { id: 'c2', name: 'Read', response: { result: 'B' } } },
            { functionResponse: { id: 'c1', name: 'Read', response: { result: 'A' } } },
          ],
        },
      ],
    });
    const calls = request.input.filter((item) => item.type === 'tool_call');
    const results = request.input.filter((item) => item.type === 'tool_result');
    assert.equal(calls[0]!.id, callA);
    assert.equal(calls[1]!.id, callB);
    assert.equal(results[0]!.callId, callB);
    assert.equal(results[1]!.callId, callA);
    assert.deepEqual(results[0]!.content, [{ type: 'text', text: 'B' }]);
    assert.deepEqual(results[1]!.content, [{ type: 'text', text: 'A' }]);
  });

  it('falls back to FIFO name pairing without wire ids and mints orphan ids deterministically', () => {
    const callA = geminiCallId('Read\u0000{"path":"a"}');
    const callB = geminiCallId('Read\u0000{"path":"b"}');
    const request = googleRequestToIR({
      contents: [
        {
          role: 'model',
          parts: [
            { functionCall: { name: 'Read', args: { path: 'a' } } },
            { functionCall: { name: 'Read', args: { path: 'b' } } },
          ],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { name: 'Read', response: 'first' } },
            { functionResponse: { name: 'Read', response: 'second' } },
          ],
        },
      ],
    });
    const results = request.input.filter((item) => item.type === 'tool_result');
    assert.equal(results[0]!.callId, callA);
    assert.equal(results[1]!.callId, callB);

    const orphan = geminiCallId('orphan:Missing', 0);
    const orphanSecond = geminiCallId('orphan:Missing', 1);
    const orphans = googleRequestToIR({
      contents: [
        { role: 'user', parts: [{ functionResponse: { name: 'Missing', response: 'one' } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'Missing', response: 'two' } }] },
      ],
    });
    const orphanResults = orphans.input.filter((item) => item.type === 'tool_result');
    assert.equal(orphanResults[0]!.callId, orphan);
    assert.equal(orphanResults[1]!.callId, orphanSecond);
  });

  it('passes thought signatures on tool calls and maps error/result response envelopes', () => {
    const request = googleRequestToIR({
      contents: [
        {
          role: 'model',
          parts: [
            { functionCall: { name: 'A', args: {} }, thoughtSignature: 'sig-call' },
            { functionCall: { name: 'B', args: {} } },
            { functionCall: { name: 'C', args: {} } },
            { functionCall: { name: 'D', args: {} } },
          ],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { name: 'A', response: { error: 'boom' } } },
            { functionResponse: { name: 'B', response: { result: 'fine' } } },
            { functionResponse: { name: 'C', response: { value: 1 } } },
            { functionResponse: { name: 'D', response: 'plain text' } },
          ],
        },
      ],
    });
    const calls = request.input.filter((item) => item.type === 'tool_call');
    assert.equal(calls[0]!.signature, 'sig-call');
    assert.equal(calls[0]!.issuer, 'google');
    const results = request.input.filter((item) => item.type === 'tool_result');
    assert.deepEqual(results[0], {
      type: 'tool_result',
      callId: calls[0]!.id,
      content: [{ type: 'text', text: 'boom' }],
      isError: true,
    });
    assert.deepEqual(results[1], {
      type: 'tool_result',
      callId: calls[1]!.id,
      content: [{ type: 'text', text: 'fine' }],
    });
    assert.deepEqual(results[2]!.content, [{ type: 'text', text: '{"value":1}' }]);
    assert.deepEqual(results[3]!.content, [{ type: 'text', text: 'plain text' }]);
  });

  it('rejects nameless calls and responses', () => {
    expectIrError(
      () => googleRequestToIR({
        contents: [{ role: 'model', parts: [{ functionCall: { args: {} } }] }],
      }),
      'function_call',
      /functionCall requires a name/,
    );
    expectIrError(
      () => googleRequestToIR({
        contents: [{ role: 'user', parts: [{ functionResponse: { response: 'x' } }] }],
      }),
      'function_response',
      /functionResponse requires a name/,
    );
  });
});

describe('googleRequestToIR — tools, tool config and generation parameters', () => {
  it('lowers function declarations, hosted tool blocks and default schemas', () => {
    const request = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      tools: [
        {
          functionDeclarations: [
            {
              name: ' Read ',
              description: 'Read a file',
              parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
            },
            { name: 'NoParams' },
          ],
          googleSearch: { searchTypes: ['web'] },
          codeExecution: {},
        },
        {
          function_declarations: [{ name: 'Alias', parametersJsonSchema: { type: 'object' } }],
        },
      ],
    });
    assert.deepEqual(request.tools, [
      {
        type: 'function',
        function: {
          name: 'Read',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      },
      {
        type: 'function',
        function: { name: 'NoParams', parameters: { type: 'object', properties: {} } },
      },
      { type: 'builtin', kind: 'googleSearch', config: { searchTypes: ['web'] } },
      { type: 'builtin', kind: 'codeExecution', config: {} },
      {
        type: 'function',
        function: { name: 'Alias', parameters: { type: 'object' } },
      },
    ]);

    expectIrError(
      () => googleRequestToIR({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }], tools: {} }),
      'tools',
      /"tools" must be an array/,
    );
    expectIrError(
      () => googleRequestToIR({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        tools: [{ functionDeclarations: [{ description: 'missing name' }] }],
      }),
      'tools',
      /functionDeclaration requires a name/,
    );
    expectIrError(
      () => googleRequestToIR({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        tools: [{ functionDeclarations: {} }],
      }),
      'tools',
      /functionDeclarations must be an array/,
    );
  });

  it('canonicalizes Gemini uppercase schema types, stringified numeric constraints and nullable to JSON Schema', () => {
    const parameters = {
      type: 'OBJECT',
      properties: {
        path: { type: 'STRING', minLength: '1' },
        lines: { type: 'ARRAY', items: { type: 'INTEGER' }, maxItems: '12', minimum: '1' },
        note: { type: 'STRING', nullable: true },
        extra: { nullable: true, anyOf: [{ type: 'STRING', minLength: '2' }, { type: 'INTEGER', minimum: '0' }] },
        meta: {
          type: 'OBJECT',
          properties: {
            kind: { type: 'STRING', enum: ['FILE', 'DIR'] },
            type: { type: 'STRING', default: 'OBJECT' },
          },
          additionalProperties: { type: 'BOOLEAN' },
        },
      },
      required: ['path'],
    };
    const expectedParameters = {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1 },
        lines: { type: 'array', items: { type: 'integer' }, maxItems: 12, minimum: 1 },
        note: { type: ['string', 'null'] },
        extra: { anyOf: [{ type: 'string', minLength: 2 }, { type: 'integer', minimum: 0 }, { type: 'null' }] },
        meta: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['FILE', 'DIR'] },
            type: { type: 'string', default: 'OBJECT' },
          },
          additionalProperties: { type: 'boolean' },
        },
      },
      required: ['path'],
    };
    const request = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'read a file' }] }],
      tools: [{ functionDeclarations: [{ name: 'read_file', parameters }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } },
      },
    });
    assert.deepEqual(request.tools, [
      { type: 'function', function: { name: 'read_file', parameters: expectedParameters } },
    ]);
    assert.deepEqual(request.text, {
      format: { type: 'json_schema', schema: { type: 'object', properties: { ok: { type: 'boolean' } } } },
    });
    const model = { id: 'm', provider: 'p', upstreamModel: 'm' };
    const payload = canonicalToAnthropicPayload(request, model) as { tools?: Array<{ input_schema: unknown }> };
    assert.deepEqual(payload.tools?.[0]?.input_schema, expectedParameters);
  });

  it('maps every functionCallingConfig mode into canonical toolChoice', () => {
    const withChoice = (functionCallingConfig: Record<string, unknown>) => googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      toolConfig: { functionCallingConfig },
    }).toolChoice;

    assert.deepEqual(withChoice({ mode: 'AUTO' }), { type: 'auto' });
    assert.deepEqual(withChoice({ mode: 'auto' }), { type: 'auto' });
    assert.deepEqual(withChoice({ mode: 'NONE' }), { type: 'none' });
    assert.deepEqual(withChoice({ mode: 'ANY' }), { type: 'required' });
    assert.deepEqual(withChoice({ mode: 'ANY', allowedFunctionNames: ['Read'] }), { type: 'function', name: 'Read' });
    assert.deepEqual(withChoice({ mode: 'ANY', allowed_function_names: ['Read', 'Write'] }), {
      type: 'allowed',
      mode: 'required',
      tools: [{ type: 'function', name: 'Read' }, { type: 'function', name: 'Write' }],
    });
    assert.deepEqual(withChoice({ mode: 'VALIDATED', allowedFunctionNames: ['Read'] }), { type: 'function', name: 'Read' });

    const underscored = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      tool_config: { function_calling_config: { mode: 'ANY' } },
    });
    assert.deepEqual(underscored.toolChoice, { type: 'required' });

    expectIrError(
      () => googleRequestToIR({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        toolConfig: { functionCallingConfig: { mode: 'MAYBE' } },
      }),
      'tool_choice',
      /Unsupported Gemini function calling mode 'MAYBE'/,
    );
  });

  it('maps generationConfig including stop sequences, structured output, reasoning and n', () => {
    const request = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: {
        temperature: 0.4,
        topP: 0.9,
        topK: 40,
        maxOutputTokens: 512,
        seed: 7,
        presencePenalty: -0.5,
        frequencyPenalty: 0.25,
        stopSequences: ['END', 'HALT'],
        responseMimeType: 'application/json',
        thinkingConfig: { thinkingBudget: 2048 },
        candidateCount: 2,
      },
    });
    assert.deepEqual(request.generation, {
      temperature: 0.4,
      topP: 0.9,
      topK: 40,
      maxOutputTokens: 512,
      seed: 7,
      presencePenalty: -0.5,
      frequencyPenalty: 0.25,
      stop: ['END', 'HALT'],
    });
    assert.deepEqual(request.text, { format: { type: 'json_object' } });
    assert.deepEqual(request.reasoning, { budgetTokens: 2048 });
    assert.equal(request.n, 2);

    const underscored = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generation_config: {
        temperature: 0.2,
        top_p: 0.8,
        top_k: 20,
        max_output_tokens: 128,
        stop_sequences: 'STOP',
        response_schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
        thinking_config: { thinking_budget: 0, thinking_level: 'high' },
        candidate_count: 1,
      },
    });
    assert.deepEqual(underscored.generation, {
      temperature: 0.2,
      topP: 0.8,
      topK: 20,
      maxOutputTokens: 128,
      stop: ['STOP'],
    });
    assert.deepEqual(underscored.text, {
      format: { type: 'json_schema', schema: { type: 'object', properties: { ok: { type: 'boolean' } } } },
    });
    assert.deepEqual(underscored.reasoning, { budgetTokens: 0, effort: 'high' });
    assert.equal(underscored.n, 1);

    const textPlain = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { responseMimeType: 'text/plain', stopSequences: [] },
    });
    assert.equal(textPlain.text, undefined);
    assert.equal(textPlain.generation?.stop, undefined);

    const unspecified = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { thinkingConfig: { thinkingLevel: 'thinking_level_unspecified' } },
    });
    assert.equal(unspecified.reasoning, undefined);

    expectIrError(
      () => googleRequestToIR({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        generationConfig: { responseMimeType: 'text/html' },
      }),
      'response_mime_type',
      /Unsupported Gemini responseMimeType 'text\/html'/,
    );
    expectIrError(
      () => googleRequestToIR({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        generationConfig: { thinkingConfig: { thinkingLevel: 'extreme' } },
      }),
      'thinking_level',
      /Unsupported Gemini thinkingLevel 'extreme'/,
    );
  });

  it('replays explicit Gemini safety and reasoning output controls or refuses an incompatible wire', () => {
    const model = { id: 'm', provider: 'p', upstreamModel: 'm' };
    const settings = [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_LOW_AND_ABOVE' }];
    for (const action of ['generateContent', 'streamGenerateContent']) {
      const context = { path: '/v1beta/models/m:' + action, query: '' };
      for (const key of ['safetySettings', 'safety_settings']) {
        const { request } = geminiSurface.parse(geminiBody({ [key]: settings }), context);
        assert.ok(request);
        assert.deepEqual(canonicalToGooglePayload(request, model).safetySettings, settings);
        assertForeignRefusal(request, 'safety_settings');
      }
      for (const includeThoughts of [true, false]) {
        for (const key of ['includeThoughts', 'include_thoughts']) {
          for (const budget of [{}, { thinkingBudget: 1024 }]) {
            const generationConfig = { thinkingConfig: { ...budget, [key]: includeThoughts } };
            const { request } = geminiSurface.parse(geminiBody({ generationConfig }), context);
            assert.ok(request);
            assert.deepEqual(canonicalToGooglePayload(request, model).generationConfig.thinkingConfig,
              { ...budget, includeThoughts });
            // The thought-visibility preference is output-shaping, never prompt
            // content: strict adapters still refuse an unprojected write, while
            // every executor projects it away before the gate; Gemini replays it.
            expectIrError(() => irToChatRequest(request, model.id), 'include_thoughts');
            expectIrError(() => canonicalToResponsesPayload(request, model), 'include_thoughts');
            expectIrError(() => canonicalToAnthropicPayload(request, model), 'include_thoughts');
            const chat = degradePortableChatRequest(request, 'openai-chat');
            assert.deepEqual(chat.droppedControls, ['gemini.include_thoughts']);
            assert.equal(chat.request.vendor?.['google-gemini'], undefined);
            assert.ok(irToChatRequest(chat.request, model.id, { carrierExtensions: false }));
            assert.ok(irToChatRequest(toPluginChatRequest(request), model.id, { carrierExtensions: false }));
            assert.ok(canonicalToResponsesPayload(degradePortableChatRequest(request, 'openai-responses').request, model));
            assert.ok(canonicalToAnthropicPayload(degradePortableChatRequest(request, 'anthropic-messages').request, model));
            assert.equal(degradePortableChatRequest(request, 'google-gemini').request, request);
          }
        }
      }
    }

    function assertForeignRefusal(request: CanonicalRequest, code: string): void {
      expectIrError(() => irToChatRequest(request, model.id), code);
      expectIrError(() => canonicalToResponsesPayload(request, model), code);
      expectIrError(() => canonicalToAnthropicPayload(request, model), code);
      expectIrError(() => irToChatRequest(toPluginChatRequest(request), model.id, { carrierExtensions: false }), code);
    }
  });

  it('rejects malformed Gemini safety and reasoning output controls at ingress', () => {
    const invalid = [
      { safetySettings: {} },
      { generationConfig: { thinkingConfig: { includeThoughts: 'false' } } },
    ];
    for (const fields of invalid) {
      assert.equal(geminiSurface.parse(geminiBody(fields)).errorCode, 'unsupported_parameter');
    }
  });

  it('rejects cachedContent because context caching has no canonical equivalent', () => {
    expectIrError(
      () => googleRequestToIR({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        cachedContent: 'cachedContents/abc',
      }),
      'cached_content',
      /cachedContent context caching has no canonical equivalent/,
    );
    expectIrError(
      () => googleRequestToIR({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        cached_content: 'cachedContents/abc',
      }),
      'cached_content',
    );
  });
});

describe('canonicalToGoogleResponseObject — buffered response encoding', () => {
  it('renders reasoning, signed content, tool calls, metadata and usage', () => {
    const response: CanonicalResponse = {
      id: 'resp-9',
      model: 'ignored',
      status: 'completed',
      reason: 'stop',
      output: [
        { type: 'reasoning', text: 'plan', signature: 'sig-plan', issuer: 'google' },
        {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'text', text: 'answer', signature: 'sig-text' },
          ],
        },
        {
          type: 'tool_call',
          id: 'call_1',
          callId: 'call_1',
          name: 'Read',
          arguments: '{"path":"a"}',
          signature: 'sig-call',
          issuer: 'google',
        },
        {
          type: 'extension',
          protocol: 'google-gemini',
          payload: {
            type: 'candidate_metadata',
            groundingMetadata: { chunks: 1 },
            logprobsResult: { chosen: [] },
          },
        },
      ],
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        cachedInputTokens: 3,
        reasoningTokens: 2,
        audioInputTokens: 1,
        audioOutputTokens: 4,
      },
    };
    const body = canonicalToGoogleResponseObject(response, 'gemini-2.5-pro');
    assert.equal(body.modelVersion, 'gemini-2.5-pro');
    assert.equal(body.responseId, 'resp-9');
    assert.deepEqual(body.usageMetadata, {
      promptTokenCount: 10,
      candidatesTokenCount: 5,
      totalTokenCount: 15,
      cachedContentTokenCount: 3,
      thoughtsTokenCount: 2,
      promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 1 }],
      candidatesTokensDetails: [{ modality: 'AUDIO', tokenCount: 4 }],
    });
    assert.equal(body.candidates.length, 1);
    const candidate = body.candidates[0];
    assert.equal(candidate.index, 0);
    assert.equal(candidate.finishReason, 'STOP');
    assert.deepEqual(candidate.groundingMetadata, { chunks: 1 });
    assert.deepEqual(candidate.logprobsResult, { chosen: [] });
    assert.equal(candidate.content.role, 'model');
    assert.deepEqual(candidate.content.parts, [
      { text: 'plan', thought: true, thoughtSignature: 'sig-plan' },
      { text: 'answer', thoughtSignature: 'sig-text' },
      { functionCall: { name: 'Read', args: { path: 'a' } }, thoughtSignature: 'sig-call' },
    ]);
  });

  it('maps finish reasons and preserves multiple candidates', () => {
    const reasonOf = (response: CanonicalResponse) =>
      canonicalToGoogleResponseObject(response).candidates[0].finishReason as string;

    assert.equal(reasonOf(responseIR('', { status: 'incomplete', reason: 'length', output: [] })), 'MAX_TOKENS');
    assert.equal(reasonOf(responseIR('', { status: 'incomplete', reason: 'content_filter', output: [] })), 'SAFETY');
    assert.equal(reasonOf(responseIR('', { status: 'failed', reason: 'error', output: [] })), 'OTHER');
    assert.equal(reasonOf(responseIR('', { reason: 'tool_calls', output: [] })), 'STOP');
    assert.equal(reasonOf(responseIR('', { reason: undefined })), 'STOP');
    assert.equal(reasonOf(responseIR('', {
      reason: undefined,
      output: [{ type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'Read', arguments: '{"path":"a"}' }],
    })), 'STOP');

    const multi = canonicalToGoogleResponseObject({
      status: 'completed',
      output: [],
      candidates: [
        {
          index: 0,
          status: 'incomplete',
          reason: 'length',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'first' }] }],
        },
        {
          index: 2,
          status: 'failed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'second' }] }],
        },
      ],
    });
    assert.equal(multi.candidates.length, 2);
    assert.equal(multi.candidates[0].index, 0);
    assert.equal(multi.candidates[0].finishReason, 'MAX_TOKENS');
    assert.deepEqual(multi.candidates[0].content.parts, [{ text: 'first' }]);
    assert.equal(multi.candidates[1].index, 2);
    assert.equal(multi.candidates[1].finishReason, 'OTHER');
    assert.deepEqual(multi.candidates[1].content.parts, [{ text: 'second' }]);
  });

  it('renders empty reasoning text, omits unsigned empty reasoning and renders blockReason as promptFeedback', () => {
    const body = canonicalToGoogleResponseObject(responseIR('', {
      reason: 'stop',
      output: [{ type: 'reasoning', text: '', signature: 'sig-only', issuer: 'google' }],
      usage: { inputTokens: 7, outputTokens: 3 },
    }));
    assert.equal(body.usageMetadata.totalTokenCount, 10);
    assert.deepEqual(body.candidates[0].content.parts, [
      { text: '', thought: true, thoughtSignature: 'sig-only' },
    ]);

    const emptyReasoning = canonicalToGoogleResponseObject(responseIR('', {
      output: [{ type: 'reasoning', text: '' }],
    }));
    assert.deepEqual(emptyReasoning.candidates[0].content.parts, [{ text: '', thought: true }]);

    const noTextReasoning = canonicalToGoogleResponseObject(responseIR('', {
      output: [{ type: 'reasoning' }],
    }));
    assert.deepEqual(noTextReasoning.candidates[0].content.parts, []);

    const blocked = canonicalToGoogleResponseObject(responseIR('', {
      status: 'incomplete',
      reason: 'content_filter',
      output: [],
      usage: { inputTokens: 2, outputTokens: 0, totalTokens: 2 },
      vendor: { google: { blockReason: 'SAFETY' } },
    }));
    assert.deepEqual(blocked.promptFeedback, { blockReason: 'SAFETY' });
    assert.equal('candidates' in blocked, false);
    assert.equal(blocked.usageMetadata.totalTokenCount, 2);

    const nonEmpty = canonicalToGoogleResponseObject(responseIR('visible', {
      vendor: { google: { blockReason: 'SAFETY' } },
    }));
    assert.equal('promptFeedback' in nonEmpty, false);
    assert.equal(nonEmpty.candidates.length, 1);
  });

  it('refuses foreign or encrypted reasoning, foreign tool signatures, bad args and unrenderable items', () => {
    expectIrError(
      () => canonicalToGoogleResponseObject(responseIR('', {
        output: [{ type: 'reasoning', text: 'plan', signature: 'sig-a', issuer: 'anthropic' }],
      })),
      'reasoning_signature',
      /anthropic signature is not replayable to google-gemini/,
    );
    expectIrError(
      () => canonicalToGoogleResponseObject(responseIR('', {
        output: [{ type: 'reasoning', encrypted: 'blob-oai' }],
      })),
      'reasoning_signature',
      /Encrypted OpenAI\/Anthropic thought blobs/,
    );
    expectIrError(
      () => canonicalToGoogleResponseObject(responseIR('', {
        output: [{
          type: 'tool_call',
          id: 'call_1',
          callId: 'call_1',
          name: 'Read',
          arguments: '{}',
          signature: 'sig-a',
          issuer: 'anthropic',
        }],
      })),
      'tool_call_signature',
      /anthropic signature is not replayable to google-gemini/,
    );
    expectIrError(
      () => canonicalToGoogleResponseObject(responseIR('', {
        output: [{ type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'Read', arguments: 'not json' }],
      })),
      'tool_arguments',
      /Gemini functionCall args require a JSON object string/,
    );
    expectIrError(
      () => canonicalToGoogleResponseObject(responseIR('', {
        output: [{ type: 'compaction', payload: {} }],
      })),
      'input_item',
      /context compaction items/i,
    );
    expectIrError(
      () => canonicalToGoogleResponseObject(responseIR('', {
        output: [{
          type: 'extension',
          protocol: 'anthropic-messages',
          payload: {},
        }],
      })),
      'extension_item',
      /anthropic-messages extension items/,
    );
    expectIrError(
      () => canonicalToGoogleResponseObject(responseIR('', {
        output: [{
          type: 'extension',
          protocol: 'google-gemini',
          payload: { type: 'other' },
        }],
      })),
      'output_item',
      /cannot place this extension item/,
    );
    expectIrError(
      () => canonicalToGoogleResponseObject(responseIR('', {
        output: [{
          type: 'message',
          role: 'assistant',
          content: [{ type: 'refusal', text: 'no' }],
        }],
      })),
      'refusal_part',
      /refusal content parts/,
    );
    // Gemini candidates[].content.parts natively carries image/audio/file output parts.
    const imageOut = canonicalToGoogleResponseObject(responseIR('', {
      output: [{
        type: 'message',
        role: 'assistant',
        content: [{ type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'AAA' } }],
      }],
    }));
    assert.deepEqual(imageOut.candidates[0].content.parts, [
      { inlineData: { mimeType: 'image/png', data: 'AAA' } },
    ]);
    expectIrError(
      () => canonicalToGoogleResponseObject(responseIR('', {
        output: [{ type: 'reasoning', text: 's', summary: ['headline'] }],
      })),
      'reasoning_summary',
      /Structured reasoning summaries/,
    );
  });
});

describe('GoogleGeminiEventEncoder — streamed chunks', () => {
  it('emits text, thought and extension part chunks and tracks model from response.created', () => {
    const encoder = new GoogleGeminiEventEncoder();
    const created = encoder.encode({ type: 'response.created', model: 'gemini-upstream' }, 'fallback-model');
    assert.deepEqual(created, []);
    const text = encoder.encode({ type: 'response.output_text.delta', index: 0, partIndex: 0, text: 'hi' }, '');
    assert.deepEqual(text, [{
      modelVersion: 'gemini-upstream',
      candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hi' }] } }],
    }]);

    const empty = encoder.encode({ type: 'response.output_text.delta', index: 0, partIndex: 0, text: '' }, '');
    assert.deepEqual(empty, []);

    const thought = encoder.encode({ type: 'response.reasoning.delta', index: 0, text: 'thinking' }, '');
    assert.deepEqual(thought, [{
      modelVersion: 'gemini-upstream',
      candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'thinking', thought: true }] } }],
    }]);

    assert.deepEqual(encoder.encode({ type: 'response.usage', usage: { inputTokens: 1, outputTokens: 1 } }, ''), []);
    assert.deepEqual(encoder.encode({ type: 'response.output_item.added', index: 0, item: { type: 'message', role: 'assistant', content: [] } }, ''), []);
    assert.deepEqual(encoder.encode({
      type: 'response.content_part.added',
      index: 0,
      partIndex: 0,
      part: { type: 'text', text: '' },
    }, ''), []);
    assert.deepEqual(encoder.encode({
      type: 'response.function_call.arguments.delta',
      index: 0,
      argumentsDelta: '{"path":',
    }, ''), []);
    assert.deepEqual(encoder.encode({
      type: 'response.function_call.arguments.done',
      index: 0,
      arguments: '{"path":"a"}',
    }, ''), []);

    const extension = encoder.encode({
      type: 'response.content_part.added',
      index: 1,
      partIndex: 0,
      part: { type: 'extension', protocol: 'google-gemini', payload: { customPart: 'added' } },
    }, '');
    assert.deepEqual(extension, [{
      modelVersion: 'gemini-upstream',
      candidates: [{
        index: 0,
        content: { role: 'model', parts: [{ customPart: 'added' }] },
      }],
    }]);
    const duplicatePart = encoder.encode({
      type: 'response.output_item.done',
      index: 1,
      item: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'extension', protocol: 'google-gemini', payload: { customPart: 'added' } }],
      },
    }, '');
    assert.deepEqual(duplicatePart, []);
  });

  it('emits signature-only chunks once from content_part.done and output_item.done', () => {
    const encoder = new GoogleGeminiEventEncoder();
    encoder.encode({ type: 'response.created', model: 'gemini-upstream' }, '');
    const signedText = encoder.encode({
      type: 'response.content_part.done',
      index: 0,
      partIndex: 0,
      part: { type: 'text', text: 'done', signature: 'sig-text' },
    }, '');
    assert.deepEqual(signedText, [{
      modelVersion: 'gemini-upstream',
      candidates: [{
        index: 0,
        content: { role: 'model', parts: [{ text: '', thoughtSignature: 'sig-text' }] },
      }],
    }]);
    assert.deepEqual(encoder.encode({
      type: 'response.content_part.done',
      index: 0,
      partIndex: 0,
      part: { type: 'text', text: 'done', signature: 'sig-text' },
    }, ''), []);
    assert.deepEqual(encoder.encode({
      type: 'response.output_item.done',
      index: 0,
      item: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'done', signature: 'sig-text' }],
      },
    }, ''), []);

    const itemDoneSignature = encoder.encode({
      type: 'response.output_item.done',
      index: 2,
      item: {
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'text', text: 'answer', signature: 'sig-item' },
          { type: 'extension', protocol: 'google-gemini', payload: { customPart: 'item' } },
        ],
      },
    }, '');
    assert.deepEqual(itemDoneSignature, [{
      modelVersion: 'gemini-upstream',
      candidates: [{
        index: 0,
        content: {
          role: 'model',
          parts: [
            { text: '', thoughtSignature: 'sig-item' },
            { customPart: 'item' },
          ],
        },
      }],
    }]);
    assert.deepEqual(encoder.encode({
      type: 'response.output_item.done',
      index: 2,
      item: {
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'text', text: 'answer', signature: 'sig-item' },
          { type: 'extension', protocol: 'google-gemini', payload: { customPart: 'item' } },
        ],
      },
    }, ''), []);

    const unsignedContentDone = encoder.encode({
      type: 'response.content_part.done',
      index: 3,
      partIndex: 0,
      part: { type: 'text', text: 'plain' },
    }, '');
    assert.deepEqual(unsignedContentDone, []);
  });

  it('emits reasoning and tool_call output item frames, including signatures', () => {
    const encoder = new GoogleGeminiEventEncoder();
    encoder.encode({ type: 'response.created', model: 'gemini-upstream' }, '');

    const reasoning = encoder.encode({
      type: 'response.output_item.done',
      index: 0,
      item: { type: 'reasoning', text: 'thinking', signature: 'sig-reason', issuer: 'google' },
    }, '');
    assert.deepEqual(reasoning, [{
      modelVersion: 'gemini-upstream',
      candidates: [{
        index: 0,
        content: { role: 'model', parts: [{ text: '', thought: true, thoughtSignature: 'sig-reason' }] },
      }],
    }]);
    assert.deepEqual(encoder.encode({
      type: 'response.output_item.done',
      index: 0,
      item: { type: 'reasoning', text: 'thinking', signature: 'sig-reason', issuer: 'google' },
    }, ''), []);

    const unsignedReasoning = encoder.encode({
      type: 'response.output_item.done',
      index: 1,
      item: { type: 'reasoning', text: 'no signature' },
    }, '');
    assert.deepEqual(unsignedReasoning, []);

    const tool = encoder.encode({
      type: 'response.output_item.done',
      index: 2,
      item: {
        type: 'tool_call',
        id: 'call_1',
        callId: 'call_1',
        name: 'Read',
        arguments: '{"path":"a.ts"}',
        signature: 'sig-tool',
        issuer: 'google',
      },
    }, '');
    assert.deepEqual(tool, [{
      modelVersion: 'gemini-upstream',
      candidates: [{
        index: 0,
        content: {
          role: 'model',
          parts: [{
            functionCall: { name: 'Read', args: { path: 'a.ts' } },
            thoughtSignature: 'sig-tool',
          }],
        },
      }],
    }]);
    assert.deepEqual(encoder.encode({
      type: 'response.output_item.done',
      index: 2,
      item: {
        type: 'tool_call',
        id: 'call_1',
        callId: 'call_1',
        name: 'Read',
        arguments: '{"path":"a.ts"}',
        signature: 'sig-tool',
        issuer: 'google',
      },
    }, ''), []);

    const metadata = encoder.encode({
      type: 'response.output_item.done',
      index: 3,
      item: {
        type: 'extension',
        protocol: 'google-gemini',
        payload: { type: 'candidate_metadata', groundingMetadata: { webSearchQueries: ['q'] } },
      },
    }, '');
    assert.deepEqual(metadata, [{
      modelVersion: 'gemini-upstream',
      candidates: [{
        index: 0,
        content: { role: 'model', parts: [] },
        groundingMetadata: { webSearchQueries: ['q'] },
      }],
    }]);
  });

  it('rejects foreign signatures and unrenderable output items', () => {
    const encoder = new GoogleGeminiEventEncoder();
    expectIrError(
      () => encoder.encode({
        type: 'response.output_item.done',
        index: 0,
        item: { type: 'reasoning', text: 'plan', signature: 'sig-a', issuer: 'anthropic' },
      }, 'gemini-upstream'),
      'reasoning_signature',
      /anthropic signature is not replayable to google-gemini/,
    );
    expectIrError(
      () => encoder.encode({
        type: 'response.output_item.done',
        index: 1,
        item: {
          type: 'tool_call',
          id: 'call_1',
          callId: 'call_1',
          name: 'Read',
          arguments: '{}',
          signature: 'sig-a',
          issuer: 'anthropic',
        },
      }, 'gemini-upstream'),
      'tool_call_signature',
      /anthropic signature is not replayable to google-gemini/,
    );
    expectIrError(
      () => encoder.encode({
        type: 'response.output_item.done',
        index: 2,
        item: { type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'Read', arguments: 'not json' },
      }, 'gemini-upstream'),
      'tool_arguments',
    );
    expectIrError(
      () => encoder.encode({
        type: 'response.output_item.done',
        index: 3,
        item: { type: 'extension', protocol: 'google-gemini', payload: { type: 'other' } },
      }, 'gemini-upstream'),
      'output_item',
      /cannot place this extension item/,
    );
    expectIrError(
      () => encoder.encode({
        type: 'response.output_item.done',
        index: 4,
        item: { type: 'extension', protocol: 'anthropic-messages', payload: {} },
      }, 'gemini-upstream'),
      'extension_item',
      /anthropic-messages extension items/,
    );
    expectIrError(
      () => encoder.encode({
        type: 'response.output_item.done',
        index: 5,
        item: { type: 'compaction', payload: {} },
      }, 'gemini-upstream'),
      'input_item',
    );
    expectIrError(
      () => encoder.encode({
        type: 'response.output_text.annotation.added',
        index: 0,
        partIndex: 0,
        annotationIndex: 0,
        annotation: { type: 'extension', protocol: 'google-gemini', payload: {} },
      }, 'gemini-upstream'),
      'annotations',
      /Text annotations/,
    );
  });

  it('emits one terminal chunk with finishReason, usage and modelVersion, then suppresses repeats', () => {
    const encoder = new GoogleGeminiEventEncoder();
    encoder.encode({ type: 'response.output_text.delta', index: 0, partIndex: 0, text: 'hi' }, 'gemini-2.5-pro');
    const terminal = encoder.encodeTerminal({
      id: 'resp-1',
      status: 'completed',
      reason: 'tool_calls',
      output: [{ type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'Read', arguments: '{}' }],
      usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8, cachedInputTokens: 1 },
    }, 'ignored-model');
    assert.deepEqual(terminal, [{
      modelVersion: 'gemini-2.5-pro',
      responseId: 'resp-1',
      candidates: [{
        index: 0,
        content: { role: 'model', parts: [] },
        finishReason: 'STOP',
      }],
      usageMetadata: {
        promptTokenCount: 5,
        candidatesTokenCount: 3,
        totalTokenCount: 8,
        cachedContentTokenCount: 1,
      },
    }]);
    assert.deepEqual(encoder.encodeTerminal({
      status: 'completed',
      output: [],
    }, 'ignored-model'), []);

    const second = new GoogleGeminiEventEncoder();
    const viaEvent = second.encode({
      type: 'response.completed',
    }, 'gemini-2.5-flash', {
      status: 'incomplete',
      reason: 'length',
      output: [],
    });
    assert.equal(viaEvent.length, 1);
    assert.equal((viaEvent[0]!.candidates as any)[0].finishReason, 'MAX_TOKENS');
    assert.equal(viaEvent[0]!.modelVersion, 'gemini-2.5-flash');
    assert.deepEqual(second.encode({ type: 'response.completed' }, 'gemini-2.5-flash', {
      status: 'completed',
      output: [],
    }), []);
    assert.deepEqual(second.encode({ type: 'error', message: 'too late' }, 'gemini-2.5-flash'), []);

    const noFinal = new GoogleGeminiEventEncoder();
    assert.deepEqual(noFinal.encode({ type: 'response.completed' }, 'gemini-2.5-flash'), []);
    assert.deepEqual(noFinal.encodeTerminal({ status: 'completed', output: [] }, 'gemini-2.5-flash'), []);

    const blocked = new GoogleGeminiEventEncoder();
    const blockedTerminal = blocked.encodeTerminal({
      status: 'incomplete',
      reason: 'content_filter',
      output: [],
      usage: { inputTokens: 3, outputTokens: 0, totalTokens: 3 },
      vendor: { google: { blockReason: 'SAFETY' } },
    }, 'gemini-2.5-pro');
    assert.deepEqual(blockedTerminal, [{
      modelVersion: 'gemini-2.5-pro',
      promptFeedback: { blockReason: 'SAFETY' },
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 0, totalTokenCount: 3 },
    }]);
  });

  it('encodes an in-band error event and suppresses everything after it', () => {
    const encoder = new GoogleGeminiEventEncoder();
    const error = encoder.encode({ type: 'error', code: 'boom', message: 'stream failed' }, 'gemini-2.5-pro');
    assert.deepEqual(error, [{ error: { code: 500, message: 'stream failed', status: 'INTERNAL' } }]);
    assert.deepEqual(encoder.encode({ type: 'response.output_text.delta', index: 0, partIndex: 0, text: 'late' }, 'gemini-2.5-pro'), []);
    assert.deepEqual(encoder.encodeTerminal({ status: 'completed', output: [] }, 'gemini-2.5-pro'), []);
  });
});

describe('gemini surface — buffered encoding, streaming and error envelope', () => {
  it('encodeJson labels the payload with result.modelUsed and folds reasoning summaries', () => {
    const response = responseIR(undefined, {
      id: 'resp-1',
      output: [
        { type: 'reasoning', text: 'plan', summary: ['headline', 'detail'] },
        { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      ],
    });
    const result = stubResult('mock-7', response);
    const body = geminiSurface.encodeJson!(result, undefined) as Record<string, any>;
    assert.equal(body.modelVersion, 'mock-7');
    assert.equal(body.responseId, 'resp-1');
    assert.deepEqual(body.candidates[0].content.parts, [
      { text: 'plan\nheadline\ndetail', thought: true },
      { text: 'answer' },
    ]);
    assert.equal(body.candidates[0].finishReason, 'STOP');
    assert.deepEqual((response.output[0] as { summary?: string[] }).summary, ['headline', 'detail']);
  });

  it('encodeJson strips foreign opaque signatures without mutating the canonical response', () => {
    const response = responseIR(undefined, {
      output: [
        { type: 'reasoning', text: 'foreign plan', signature: 'sig-anthropic', issuer: 'anthropic' },
        { type: 'reasoning', signature: 'sig-openai', issuer: 'openai' },
        { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      ],
    });
    const body = geminiSurface.encodeJson!(stubResult('mock-1', response), undefined) as Record<string, any>;
    assert.deepEqual(body.candidates[0].content.parts, [
      { text: 'foreign plan', thought: true },
      { text: 'answer' },
    ]);
    assert.equal((response.output[0] as { signature?: string }).signature, 'sig-anthropic');
  });

  it('encodeStream emits Google SSE frames with no [DONE] and a trailing summary comment', () => {
    const frames = geminiSurface.encodeStream!(stubResult('mock-1', okResponse), undefined);
    assert.ok(frames.length >= 2);
    for (const frame of frames.slice(0, -1)) framePayload(frame);
    assert.ok(frames[frames.length - 1]!.startsWith(': ocr-summary '));
    assert.ok(!frames.some((frame) => frame.includes('[DONE]')));

    const payloads = frames.slice(0, -1).map(framePayload);
    const textFrame = payloads.find((payload) => payload.candidates?.[0]?.content?.parts?.some((part: any) => part.text === 'ok'));
    assert.ok(textFrame, 'stream must carry the message text');
    assert.equal(textFrame.modelVersion, 'mock-1');
    const terminal = payloads.find((payload) => payload.candidates?.[0]?.finishReason === 'STOP');
    assert.ok(terminal, 'stream must end with a finishReason candidate');
    assert.equal(terminal.responseId, 'resp-1');
    assert.equal(terminal.usageMetadata.promptTokenCount, 4);
  });

  it('encodeStream carries thought and signature parts from a signed response', () => {
    const response = responseIR(undefined, {
      id: 'resp-signed',
      output: [
        { type: 'reasoning', text: 'plan text', summary: ['outline'], signature: 'sig-plan', issuer: 'google' },
        {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'text', text: 'answer', signature: 'sig-answer' },
          ],
        },
        {
          type: 'tool_call',
          id: 'call_1',
          callId: 'call_1',
          name: 'Read',
          arguments: '{"path":"a.ts"}',
          signature: 'sig-tool',
          issuer: 'google',
        },
      ],
    });
    const frames = geminiSurface.encodeStream!(stubResult('mock-1', response), undefined);
    const payloads = frames.slice(0, -1).map(framePayload);
    const parts = payloads.flatMap((payload) =>
      (payload.candidates ?? []).flatMap((candidate: any) => candidate.content?.parts ?? []));
    assert.ok(parts.some((part: any) => part.thought === true && part.text === 'plan text\noutline'));
    assert.ok(parts.some((part: any) => part.thoughtSignature === 'sig-plan'));
    assert.ok(parts.some((part: any) => part.thoughtSignature === 'sig-answer'));
    assert.ok(parts.some((part: any) => part.functionCall?.name === 'Read' && part.thoughtSignature === 'sig-tool'));
  });

  it('encodeChunk uses the parsed state encoder and returns null when unavailable or empty', () => {
    const parsed = geminiSurface.parse(geminiBody(), {
      path: '/v1beta/models/gemini-2.5-pro:generateContent',
      query: '',
    });
    const ctx = { model: 'mock-3', includeUsage: false, state: parsed.state };
    assert.equal(geminiSurface.encodeChunk!({
      type: 'response.output_text.delta',
      index: 0,
      partIndex: 0,
      text: 'hi',
    }, { model: 'mock-3', includeUsage: false, state: undefined }), null);

    const frame = geminiSurface.encodeChunk!({
      type: 'response.output_text.delta',
      index: 0,
      partIndex: 0,
      text: 'hi',
    }, ctx);
    assert.ok(frame);
    const payload = framePayload(frame!);
    assert.equal(payload.modelVersion, 'mock-3');
    assert.deepEqual(payload.candidates[0].content.parts, [{ text: 'hi' }]);

    const folded = geminiSurface.encodeChunk!({
      type: 'response.reasoning_summary.delta',
      index: 0,
      summaryIndex: 0,
      text: 'headline',
    }, ctx);
    assert.ok(folded);
    const foldedPayload = framePayload(folded!);
    assert.deepEqual(foldedPayload.candidates[0].content.parts, [{ text: 'headline', thought: true }]);

    assert.equal(geminiSurface.encodeChunk!({
      type: 'response.usage',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }, ctx), null);
    assert.equal(geminiSurface.encodeChunk!({
      type: 'response.output_item.added',
      index: 0,
      item: { type: 'message', role: 'assistant', content: [] },
    }, ctx), null);
  });

  it('streamEnd emits the terminal chunk then the completion summary comment', () => {
    const parsed = geminiSurface.parse(geminiBody(), {
      path: '/v1beta/models/gemini-2.5-pro:generateContent',
      query: '',
    });
    const result: ExecutionResult = { ...stubResult('mock-1', okResponse), ttftMs: 12, genMs: 40 };
    const frames = geminiSurface.streamEnd!(result, parsed.state);
    assert.equal(frames.length, 2);
    const terminal = framePayload(frames[0]!);
    assert.equal(terminal.candidates[0].finishReason, 'STOP');
    assert.equal(terminal.modelVersion, 'mock-1');
    assert.ok(frames[1]!.startsWith(': ocr-summary '));
    const facts = JSON.parse(frames[1]!.slice(': ocr-summary '.length).trim()) as Record<string, string>;
    assert.equal(facts['X-OCR-Gen-MS'], '40');
    assert.equal(facts['X-OCR-TTFT-MS'], '12');
    assert.ok(!frames.join('').includes('[DONE]'));

    const withoutState = geminiSurface.streamEnd!(result, undefined);
    assert.equal(withoutState.length, 1);
    assert.ok(withoutState[0]!.startsWith(': ocr-summary '));
  });

  it('errorBody maps HTTP statuses to the Google RPC envelope', () => {
    const cases: Array<[number, string]> = [
      [400, 'INVALID_ARGUMENT'],
      [401, 'UNAUTHENTICATED'],
      [403, 'PERMISSION_DENIED'],
      [404, 'NOT_FOUND'],
      [408, 'DEADLINE_EXCEEDED'],
      [409, 'ABORTED'],
      [413, 'INVALID_ARGUMENT'],
      [429, 'RESOURCE_EXHAUSTED'],
      [499, 'CANCELLED'],
      [500, 'INTERNAL'],
      [501, 'UNIMPLEMENTED'],
      [503, 'UNAVAILABLE'],
      [504, 'DEADLINE_EXCEEDED'],
      [418, 'INVALID_ARGUMENT'],
      [599, 'INTERNAL'],
    ];
    for (const [status, rpc] of cases) {
      const body = geminiSurface.errorBody(status, `msg-${status}`, 'unsupported_parameter') as Record<string, any>;
      assert.equal(body.error.code, status);
      assert.equal(body.error.message, `msg-${status}`);
      assert.equal(body.error.status, rpc);
      assert.deepEqual(body.error.details, [{
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: 'unsupported_parameter',
      }]);
    }
    const noCode = geminiSurface.errorBody(500, 'plain') as Record<string, any>;
    assert.equal(noCode.error.details, undefined);
  });

  it('executionError and streamError classify errors and sanitize out-of-range statuses', () => {
    const error = geminiSurface.executionError(new Error('boom')) as { status: number; body: any };
    assert.equal(error.status, 500);
    assert.deepEqual(error.body, {
      error: { code: 500, message: 'boom', status: 'INTERNAL' },
    });
    const empty = geminiSurface.executionError(new Error('')) as { status: number; body: any };
    assert.equal(empty.body.error.message, 'Internal Router Error');

    const unsupported = geminiSurface.executionError(new IrUnsupportedError('x', 'cannot do it', 'google-gemini')) as {
      status: number;
      body: any;
    };
    assert.equal(unsupported.status, 400);
    assert.equal(unsupported.body.error.code, 400);
    assert.equal(unsupported.body.error.status, 'INVALID_ARGUMENT');
    assert.deepEqual(unsupported.body.error.details, [{
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'unsupported_parameter',
    }]);

    const tooBig = geminiSurface.executionError({ statusCode: 700, message: 'crazy' }) as { status: number; body: any };
    assert.equal(tooBig.status, 500);
    assert.equal(tooBig.body.error.status, 'INTERNAL');
    const fractional = geminiSurface.executionError({ statusCode: 429.5, message: 'nope' }) as { status: number };
    assert.equal(fractional.status, 500);
    const throttled = geminiSurface.executionError({ statusCode: 429, message: 'slow down' }) as {
      status: number;
      body: any;
    };
    assert.equal(throttled.status, 429);
    assert.equal(throttled.body.error.status, 'RESOURCE_EXHAUSTED');

    const streamErr = geminiSurface.streamError!({ statusCode: 503, message: 'provider down' });
    assert.ok(streamErr);
    const streamBody = framePayload(streamErr!);
    assert.deepEqual(streamBody, {
      error: { code: 503, message: 'provider down', status: 'UNAVAILABLE' },
    });
    const streamDefault = geminiSurface.streamError!(new Error('plain'));
    assert.equal(framePayload(streamDefault!).error.code, 500);
  });
});

describe('gemini surface — pipeline execution', () => {
  it('sends the Google JSON body with result.modelUsed and scored headers on the buffered path', async () => {
    const { t, calls, ops } = makeFakeTransport();
    const { orchestrator, processed } = makeStubOrchestrator();
    await runChatSurface(t, geminiSurface, orchestrator, geminiBody());

    assert.equal(calls.find((c) => c.op === 'enforce')?.args[0], 'gemini-2.5-pro');
    assert.equal(processed.length, 1);
    assert.equal(processed[0]!.request.model, 'gemini-2.5-pro');
    assert.equal(processed[0]!.request.stream, false);
    assert.equal(ops().filter((op) => op === 'sendJson').length, 1);
    assert.ok(!ops().includes('beginSse'));
    const send = calls.find((c) => c.op === 'sendJson')!;
    assert.equal(send.args[0], 200);
    const body = send.args[1] as Record<string, any>;
    assert.equal(body.modelVersion, 'mock-1');
    assert.equal(body.responseId, 'resp-1');
    assert.deepEqual(body.candidates[0].content.parts, [{ text: 'ok' }]);
    assert.equal(body.candidates[0].finishReason, 'STOP');
    assert.equal(body.usageMetadata.totalTokenCount, 6);
    const headers = send.args[2] as Record<string, string>;
    assert.equal(headers['X-OCR-Protocol'], '');
  });

  it('parse failures answer 400 with the Google envelope and never reach the gate', async () => {
    const missingTransport = makeFakeTransport('/v1beta/models/gemini-2.5-pro:generateContent');
    const missing = makeStubOrchestrator();
    await runChatSurface(missingTransport.t, geminiSurface, missing.orchestrator, {});
    assert.deepEqual(missingTransport.ops(), ['sendJson']);
    assert.equal(missingTransport.calls[0]!.args[0], 400);
    assert.deepEqual(missingTransport.calls[0]!.args[1], {
      error: {
        code: 400,
        message: 'Invalid request: "contents" array is required.',
        status: 'INVALID_ARGUMENT',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'unsupported_parameter' }],
      },
    });
    assert.equal(missing.processed.length, 0);

    const actionTransport = makeFakeTransport('/v1beta/models/gemini-2.5-pro:countTokens');
    const action = makeStubOrchestrator();
    await runChatSurface(actionTransport.t, geminiSurface, action.orchestrator, geminiBody());
    assert.deepEqual(actionTransport.ops(), ['sendJson']);
    assert.equal((actionTransport.calls[0]!.args[1] as any).error.message, "Unsupported Gemini action 'countTokens'.");
    assert.equal(action.processed.length, 0);
  });

  it('buffered SSE stream via ?alt=sse opens once, ends on a terminal frame and writes no [DONE]', async () => {
    const { t, calls, ops } = makeFakeTransport(
      '/v1beta/models/gemini-2.5-pro:generateContent?alt=sse&key=abc',
    );
    const { orchestrator, processed } = makeStubOrchestrator();
    await runChatSurface(t, geminiSurface, orchestrator, geminiBody());

    assert.equal(processed[0]!.request.stream, true);
    assert.equal(ops().filter((op) => op === 'beginSse').length, 1);
    assert.equal(ops().filter((op) => op === 'endSse').length, 1);
    assert.equal(ops().at(-1), 'endSse');
    assert.ok(!ops().includes('sendJson'));

    const frames = calls.filter((c) => c.op === 'writeSseChunk').map((c) => c.args[0] as string);
    const dataFrames = frames.filter((frame) => frame.startsWith('data: '));
    const payloads = dataFrames.map(framePayload);
    assert.ok(payloads.some((payload) => payload.candidates?.[0]?.content?.parts?.some((part: any) => part.text === 'ok')));
    const terminal = payloads.find((payload) => payload.candidates?.[0]?.finishReason === 'STOP');
    assert.ok(terminal);
    assert.ok(frames[frames.length - 1]!.startsWith(': ocr-summary '));
    assert.ok(!frames.some((frame) => frame.includes('[DONE]')));
  });

  it('relayed streaming writes delta frames, holds the terminal event for streamEnd and closes once', async () => {
    const { t, calls, ops } = makeFakeTransport('/v1beta/models/gemini-2.5-pro:generateContent');
    const response = responseIR('hi', { id: 'resp-relay' });
    const orchestrator: Parameters<typeof runChatSurface>[2] = {
      async process(_request, _ctx, relay) {
        assert.ok(relay);
        relay.stageRouting({ modelUsed: 'mock-relay' });
        await relay.onChunk({ type: 'response.created', id: 'resp-relay', model: 'gemini-upstream', createdAt: 1 });
        await relay.onChunk({
          type: 'response.output_item.added',
          index: 0,
          item: { type: 'message', role: 'assistant', content: [] },
        });
        await relay.onChunk({
          type: 'response.output_text.delta',
          index: 0,
          partIndex: 0,
          text: 'hi',
        });
        await relay.onChunk({ type: 'response.completed' });
        return stubResult('mock-relay', response);
      },
    };
    await runChatSurface(t, geminiSurface, orchestrator, geminiBody({ stream: true }));

    assert.equal(ops().filter((op) => op === 'beginSse').length, 1);
    assert.equal(ops().filter((op) => op === 'endSse').length, 1);
    assert.equal(ops().at(-1), 'endSse');
    assert.ok(!ops().includes('sendJson'));

    const frames = calls.filter((c) => c.op === 'writeSseChunk').map((c) => c.args[0] as string);
    const payloads = frames.filter((frame) => frame.startsWith('data: ')).map(framePayload);
    const delta = payloads.find((payload) => payload.candidates?.[0]?.content?.parts?.some((part: any) => part.text === 'hi'));
    assert.ok(delta);
    assert.equal(delta.modelVersion, 'mock-relay');
    const terminal = payloads.find((payload) => payload.candidates?.[0]?.finishReason === 'STOP');
    assert.ok(terminal);
    assert.equal(terminal.modelVersion, 'mock-relay');
    assert.ok(frames[frames.length - 1]!.startsWith(': ocr-summary '));
    assert.ok(!frames.some((frame) => frame.includes('[DONE]')));
  });

  it('a failure after the first relayed byte writes one Google error frame and closes without JSON', async () => {
    const { t, calls, ops } = makeFakeTransport('/v1beta/models/gemini-2.5-pro:generateContent');
    const orchestrator: Parameters<typeof runChatSurface>[2] = {
      async process(_request, _ctx, relay) {
        assert.ok(relay);
        await relay.onChunk({
          type: 'response.output_item.added',
          index: 0,
          item: { type: 'message', role: 'assistant', content: [] },
        });
        await relay.onChunk({
          type: 'response.output_text.delta',
          index: 0,
          partIndex: 0,
          text: 'partial',
        });
        throw Object.assign(new Error('upstream broke'), { statusCode: 503 });
      },
    };
    await runChatSurface(t, geminiSurface, orchestrator, geminiBody({ stream: true }));

    assert.equal(ops().filter((op) => op === 'beginSse').length, 1);
    assert.equal(ops().filter((op) => op === 'endSse').length, 1);
    assert.equal(ops().at(-1), 'endSse');
    assert.ok(!ops().includes('sendJson'));
    assert.ok(ops().includes('logError'));
    const frames = calls.filter((c) => c.op === 'writeSseChunk').map((c) => c.args[0] as string);
    const errorFrame = frames.find((frame) => frame.startsWith('data: {"error"'));
    assert.ok(errorFrame);
    assert.deepEqual(framePayload(errorFrame!), {
      error: { code: 503, message: 'upstream broke', status: 'UNAVAILABLE' },
    });
    assert.ok(!frames.some((frame) => frame.includes('[DONE]')));
  });

  it('execution failures answer once with the Google envelope', async () => {
    const failing = makeStubOrchestrator({ throw: { statusCode: 503, message: 'provider down' } });
    const { t, calls, ops } = makeFakeTransport('/v1beta/models/gemini-2.5-pro:generateContent');
    await runChatSurface(t, geminiSurface, failing.orchestrator, geminiBody());
    assert.equal(ops().filter((op) => op === 'sendJson').length, 1);
    assert.ok(!ops().includes('beginSse'));
    assert.ok(ops().includes('logError'));
    const send = calls.find((c) => c.op === 'sendJson')!;
    assert.equal(send.args[0], 503);
    assert.deepEqual(send.args[1], {
      error: { code: 503, message: 'provider down', status: 'UNAVAILABLE' },
    });

    const unsupported = makeStubOrchestrator({
      throw: new IrUnsupportedError('tool_arguments', 'bad tool args', 'google-gemini'),
    });
    const second = makeFakeTransport('/v1beta/models/gemini-2.5-pro:generateContent');
    await runChatSurface(second.t, geminiSurface, unsupported.orchestrator, geminiBody());
    const mapped = second.calls.find((c) => c.op === 'sendJson')!;
    assert.equal(mapped.args[0], 400);
    assert.deepEqual(mapped.args[1], {
      error: {
        code: 400,
        message: 'bad tool args',
        status: 'INVALID_ARGUMENT',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'unsupported_parameter' }],
      },
    });
  });

  it('path-driven stream action skips JSON even when the body omits stream', async () => {
    const { t, calls, ops } = makeFakeTransport(
      '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    );
    const { orchestrator, processed } = makeStubOrchestrator();
    await runChatSurface(t, geminiSurface, orchestrator, geminiBody());
    assert.equal(processed[0]!.request.model, 'gemini-2.5-pro');
    assert.equal(processed[0]!.request.stream, true);
    assert.ok(ops().includes('beginSse'));
    assert.ok(ops().includes('endSse'));
    assert.ok(!ops().includes('sendJson'));
    const frames = calls.filter((c) => c.op === 'writeSseChunk').map((c) => c.args[0] as string);
    assert.ok(frames.some((frame) => {
      if (!frame.startsWith('data: ')) return false;
      const payload = framePayload(frame);
      return payload.candidates?.[0]?.finishReason === 'STOP';
    }));
  });
});

describe('complete-contract Gemini validation and streaming parity', () => {
  it('refuses imageConfig and non-trivial speechConfig on foreign wires while keeping simple voice bridging', () => {
    const imgReq = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'draw a cat' }] }],
      generationConfig: {
        responseModalities: ['TEXT', 'IMAGE'],
        imageConfig: { aspectRatio: '16:9' },
      },
    });
    expectIrError(() => assertCanonicalRequestSupported(imgReq, 'openai-responses'), 'image_config');
    expectIrError(() => assertCanonicalRequestSupported(imgReq, 'openai-chat'), 'image_config');
    expectIrError(() => assertCanonicalRequestSupported(imgReq, 'anthropic-messages'), 'image_config');
    const googleImg = canonicalToGooglePayload(imgReq, {
      id: 'g', provider: 'google', upstreamModel: 'gemini-2.5-flash', wire: 'google-gemini',
      modalities: { output: ['text', 'image'] },
    } as any);
    assert.deepEqual(googleImg.generationConfig.imageConfig, { aspectRatio: '16:9' });

    const multiSpeakerReq = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'read aloud' }] }],
      generationConfig: {
        responseModalities: ['TEXT', 'AUDIO'],
        speechConfig: {
          multiSpeakerVoiceConfig: {
            speakerVoiceConfigs: [{ speaker: 'A', voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } }],
          },
        },
      },
    });
    expectIrError(
      () => assertCanonicalRequestSupported(multiSpeakerReq, 'openai-chat', { model: { modalities: { output: ['text', 'audio'] } } }),
      'speech_config',
    );

    const langSpeechReq = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'read aloud' }] }],
      generationConfig: {
        responseModalities: ['TEXT', 'AUDIO'],
        speechConfig: {
          languageCode: 'en-US',
          voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
        },
      },
    });
    expectIrError(
      () => assertCanonicalRequestSupported(langSpeechReq, 'openai-chat', { model: { modalities: { output: ['text', 'audio'] } } }),
      'speech_config',
    );

    // Pure voiceConfig.prebuiltVoiceConfig.voiceName still bridges cleanly to audio-capable Chat.
    const simpleVoiceReq = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'say hi' }] }],
      generationConfig: {
        responseModalities: ['TEXT', 'AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'alloy' } } },
      },
    });
    assert.doesNotThrow(() =>
      assertCanonicalRequestSupported(simpleVoiceReq, 'openai-chat', { model: { modalities: { output: ['text', 'audio'] } } }),
    );
  });

  it('rejects unknown responseModalities and preserves responseLogprobs/logprobs', () => {
    expectIrError(
      () => googleRequestToIR({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        generationConfig: { responseModalities: ['TEXT', 'VIDEO'] },
      }),
      'output_modality',
    );

    const logprobReq = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { responseLogprobs: true, logprobs: 5 },
    });
    assert.equal(logprobReq.logprobs, true);
    assert.equal(logprobReq.topLogprobs, 5);
    assert.doesNotThrow(() => assertCanonicalRequestSupported(logprobReq, 'openai-chat'));
    assert.doesNotThrow(() => assertCanonicalRequestSupported(logprobReq, 'openai-responses'));
    expectIrError(() => assertCanonicalRequestSupported(logprobReq, 'anthropic-messages'), 'logprobs');
    expectIrError(() => assertCanonicalRequestSupported(logprobReq, 'google-gemini'), 'logprobs');
  });

  it('keeps buffered and streaming parity for blockReason, encrypted reasoning and truncated tool calls', () => {
    // 1) blockReason with non-empty candidate output keeps candidates and responseId on both paths.
    const blockedWithContent: CanonicalResponse = {
      id: 'resp-blk-1',
      status: 'incomplete',
      reason: 'content_filter',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'partial' }] }],
      vendor: { google: { blockReason: 'SAFETY' } },
    };
    const bufBlocked = canonicalToGoogleResponseObject(blockedWithContent, 'gemini-2.5-flash');
    const enc = new GoogleGeminiEventEncoder();
    const streamBlocked = enc.encodeTerminal(blockedWithContent, 'gemini-2.5-flash')[0]!;
    assert.equal(streamBlocked.responseId, bufBlocked.responseId);
    assert.ok(Array.isArray(bufBlocked.candidates));
    assert.ok(Array.isArray(streamBlocked.candidates));
    assert.equal(streamBlocked.promptFeedback, undefined);

    // Empty blocked response carries responseId and promptFeedback on both paths.
    const blockedEmpty: CanonicalResponse = {
      id: 'resp-blk-2',
      status: 'incomplete',
      reason: 'content_filter',
      output: [],
      vendor: { google: { blockReason: 'SAFETY' } },
    };
    const bufEmpty = canonicalToGoogleResponseObject(blockedEmpty, 'gemini-2.5-flash');
    const streamEmpty = new GoogleGeminiEventEncoder().encodeTerminal(blockedEmpty, 'gemini-2.5-flash')[0]!;
    assert.equal(streamEmpty.responseId, bufEmpty.responseId);
    assert.deepEqual(streamEmpty.promptFeedback, bufEmpty.promptFeedback);
    assert.equal(streamEmpty.candidates, undefined);

    // 2) Encrypted reasoning throws on streaming encoder just like buffered encoder.
    const enc2 = new GoogleGeminiEventEncoder();
    expectIrError(
      () => enc2.encode({
        type: 'response.output_item.done',
        index: 0,
        item: { type: 'reasoning', encrypted: 'enc_blob' },
      }, 'gemini-2.5-flash'),
      'reasoning_signature',
    );

    // 3) MAX_TOKENS with a functionCall reports incomplete/length on both buffered and streamed readers.
    const truncatedChunk = {
      candidates: [{
        index: 0,
        content: { role: 'model', parts: [{ functionCall: { name: 'Read', args: { path: 'a' } } }] },
        finishReason: 'MAX_TOKENS',
      }],
    };
    const bufTrunc = googleResponseToIR(truncatedChunk);
    assert.equal(bufTrunc.status, 'incomplete');
    assert.equal(bufTrunc.reason, 'length');

    const decoder = new GoogleGeminiStreamDecoder();
    const events = [...decoder.push(truncatedChunk), ...decoder.finish()];
    const terminal = events.find((e) => e.type === 'response.incomplete' || e.type === 'response.completed');
    assert.deepEqual(terminal, { type: 'response.incomplete', reason: 'length' });

    // Normal STOP with a functionCall still reports tool_calls.
    const normalChunk = {
      candidates: [{
        index: 0,
        content: { role: 'model', parts: [{ functionCall: { name: 'Read', args: { path: 'a' } } }] },
        finishReason: 'STOP',
      }],
    };
    const bufNormal = googleResponseToIR(normalChunk);
    assert.equal(bufNormal.status, 'completed');
    assert.equal(bufNormal.reason, 'tool_calls');
  });

  it('tolerates Protobuf zero-value defaults without false 400s', () => {
    const disabledLogprobs = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { responseLogprobs: false, logprobs: 0 },
    });
    assert.equal(disabledLogprobs.logprobs, undefined);
    assert.equal(disabledLogprobs.topLogprobs, undefined);
    assert.doesNotThrow(() => assertCanonicalRequestSupported(disabledLogprobs, 'google-gemini'));
    assert.doesNotThrow(() => assertCanonicalRequestSupported(disabledLogprobs, 'anthropic-messages'));

    const bareZeroLogprobs = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { logprobs: 0 },
    });
    assert.equal(bareZeroLogprobs.logprobs, undefined);
    assert.equal(bareZeroLogprobs.topLogprobs, undefined);

    const unspecifiedMod = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { responseModalities: ['TEXT', 'MODALITY_UNSPECIFIED'] },
    });
    assert.deepEqual(unspecifiedMod.outputModalities, ['text']);

    const emptyConfigs = googleRequestToIR({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { speechConfig: {}, imageConfig: {} },
    });
    assert.equal(emptyConfigs.vendor, undefined);
    assert.doesNotThrow(() => assertCanonicalRequestSupported(emptyConfigs, 'openai-chat'));
    assert.doesNotThrow(() => assertCanonicalRequestSupported(emptyConfigs, 'openai-responses'));
  });
});
