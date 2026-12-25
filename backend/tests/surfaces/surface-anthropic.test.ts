import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { anthropicSurface } from '../../src/surfaces/anthropic.js';
import { runChatSurface } from '../../src/surfaces/chat-pipeline.js';
import { SURFACES } from '../../src/surfaces/table.js';
import type { TransportContext } from '../../src/surfaces/types.js';
import type { CanonicalRequest, StreamEvent } from '../../src/ir/types.js';
import type { ExecutionResult } from '../../src/types/router.js';
import { responseIR } from '../helpers/ir.js';
import { IrUnsupportedError } from '../../src/ir/errors.js';

/**
 * Surface-level unit tests for the anthropic wire (contract step 3a):
 * parse-400 message texts pinned, SSE framing (message_start…message_stop,
 * NO [DONE]), modelUsed encoding, and the Anthropic error envelope on both
 * error paths. HTTP byte identity vs the old handler stays server.test.ts +
 * the scratch capture diff's job; this file pins the protocol surface itself.
 */

interface RecordedCall {
  op: string;
  args: unknown[];
}

function makeFakeTransport(opts: { enforce?: (model: string) => boolean } = {}) {
  const calls: RecordedCall[] = [];
  const record = (op: string, ...args: unknown[]) => calls.push({ op, args });
  const t: TransportContext = {
    method: 'POST',
    url: '/v1/messages',
    headers: { 'user-agent': 'surface-anthropic-test' },
    clientIp: '127.0.0.1',
    access: {
      kind: 'key',
      keyName: 'fake-key',
      policy: undefined,
      enforce: (model) => {
        record('enforce', model);
        return opts.enforce ? opts.enforce(model) : true;
      },
    },
    captureProcessContext: () => ({}),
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

const okResponse = responseIR('ok', { id: 'msg-1', createdAt: 1, model: 'mock-1' });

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

const anthropicBody = (extra: Record<string, unknown> = {}) => ({
  model: 'auto',
  max_tokens: 64,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  ...extra,
});

describe('anthropic surface — metadata', () => {
  it('matches the contract §1 entry', () => {
    assert.equal(anthropicSurface.wire, 'anthropic-messages');
    assert.equal(anthropicSurface.exec, 'chat-pipeline');
    assert.equal(anthropicSurface.capture, true);
    assert.equal(anthropicSurface.routePath, '/v1/messages');
    assert.equal(anthropicSurface.detectSuffix, '/v1/messages');
    assert.ok(SURFACES.includes(anthropicSurface));
  });
});

describe('anthropic surface — parse + 400 envelope', () => {
  it('missing messages → converter text in the Anthropic envelope, gate never runs', async () => {
    const { t, calls, ops } = makeFakeTransport();
    const { orchestrator, processed } = makeStubOrchestrator();
    await runChatSurface(t, anthropicSurface, orchestrator, { model: 'auto', max_tokens: 64 });

    assert.deepEqual(ops(), ['sendJson']);
    const [status, body] = calls[0]!.args;
    assert.equal(status, 400);
    assert.deepEqual(body, {
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'Invalid request: "messages" array is required.',
        code: 'unsupported_parameter',
      },
    });
    assert.equal(processed.length, 0);
  });

  it('null body keeps the same text; the "Invalid request." fallback is unreachable via the converter', () => {
    assert.equal(anthropicSurface.parse(null).error, 'Invalid request: "messages" array is required.');
    assert.equal(anthropicSurface.parse({ messages: [] }).error, 'Invalid request: "messages" array is required.');
  });

  it('system + model normalization ride the converter verbatim without inventing max_tokens', async () => {
    const { t, calls } = makeFakeTransport();
    const { orchestrator, processed } = makeStubOrchestrator();
    await runChatSurface(
      t,
      anthropicSurface,
      orchestrator,
      anthropicBody({ model: '  mock-lite  ', system: 'be nice', max_tokens: undefined })
    );
    assert.equal(calls.find((c) => c.op === 'enforce')?.args[0], 'mock-lite');
    const req = processed[0]!.request;
    assert.equal(req.model, 'mock-lite');
    assert.equal(req.generation?.maxOutputTokens, undefined);
    assert.equal(req.instructions, 'be nice');
  });
});

describe('anthropic surface — SSE framing', () => {
  it('stream=true: beginSse → message_start…message_stop → endSse, no [DONE], no sendJson', async () => {
    const { t, calls, ops } = makeFakeTransport();
    const { orchestrator } = makeStubOrchestrator();
    await runChatSurface(t, anthropicSurface, orchestrator, anthropicBody({ stream: true }));

    const sseOps = ops().filter((op) => op !== 'enforce');
    assert.equal(sseOps[0], 'beginSse', 'exactly one terminal discipline, SSE-first');
    assert.equal(sseOps[sseOps.length - 1], 'endSse');
    assert.equal(ops().filter((o) => o === 'sendJson').length, 0);

    const chunks = calls.filter((c) => c.op === 'writeSseChunk').map((c) => c.args[0] as string);
    assert.ok(chunks.length >= 4, 'start + delta(s) + stop + message framing events');
    assert.ok(chunks[0]!.startsWith('event: message_start\n'), 'sequence opens with message_start');
    const body = chunks.join('');
    const stopAt = body.indexOf('event: message_stop\n');
    const summaryAt = body.indexOf(': ocr-summary ');
    assert.ok(stopAt >= 0, 'message_stop is the protocol terminator');
    assert.ok(summaryAt > stopAt, 'ocr-summary trails message_stop on the buffered path too');
    assert.ok(!chunks.some((c) => c.includes('[DONE]')), 'anthropic wire has no [DONE] sentinel');
    assert.ok(chunks.some((c) => c.startsWith('event: content_block_delta\n') && c.includes('"text_delta"')));
    assert.ok(chunks.some((c) => c.startsWith('event: message_delta\n')));
  });

  it('streamEnd trails the protocol terminator with the completion-fact comment', () => {
    const frames = anthropicSurface.streamEnd!({ ...stubResult('mock-1', okResponse), ttftMs: 12, genMs: 40 }, undefined);
    assert.equal(frames.length, 1);
    assert.ok(frames[0]!.startsWith(': ocr-summary '), 'the comment is not an event, so message_stop stays the terminator');
    const facts = JSON.parse(frames[0]!.slice(': ocr-summary '.length).trim()) as Record<string, string>;
    assert.equal(facts['X-OCR-Gen-MS'], '40');
    assert.equal(facts['X-OCR-TTFT-MS'], '12');
  });

  it('a relayed turn writes message_stop and then the completion-fact comment', async () => {
    const events: StreamEvent[] = [
      { type: 'response.usage', usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } },
      { type: 'response.completed' },
    ];
    const orchestrator = {
      process: async (_request: CanonicalRequest, _ctx: unknown, relay?: { onChunk(event: StreamEvent): void }) => {
        for (const event of events) await relay?.onChunk(event);
        return { ...stubResult('mock-1', okResponse), ttftMs: 12, genMs: 40 };
      },
    } as unknown as Parameters<typeof runChatSurface>[2];
    const { t, calls } = makeFakeTransport();
    await runChatSurface(t, anthropicSurface, orchestrator, anthropicBody({ stream: true }));

    const chunks = calls.filter((c) => c.op === 'writeSseChunk').map((c) => c.args[0] as string);
    const body = chunks.join('');
    const stopAt = body.indexOf('event: message_stop\n');
    const summaryAt = body.indexOf(': ocr-summary ');
    assert.ok(stopAt >= 0, 'message_stop is still the protocol terminator');
    assert.ok(summaryAt > stopAt, 'the comment follows message_stop');
    assert.ok(!body.includes('[DONE]'));
    const summary = JSON.parse(body.slice(summaryAt + ': ocr-summary '.length).trim()) as Record<string, string>;
    assert.equal(summary['X-OCR-Gen-MS'], '40');
    assert.equal(summary['X-OCR-TTFT-MS'], '12');
  });

  it('non-boolean truthy stream takes the JSON path (approved C-3 convergence)', async () => {
    const { t, ops } = makeFakeTransport();
    const { orchestrator } = makeStubOrchestrator();
    await runChatSurface(t, anthropicSurface, orchestrator, anthropicBody({ stream: 'true' }));
    assert.ok(ops().includes('sendJson'));
    assert.ok(!ops().includes('beginSse'));
  });

  it('encoders label the payload with result.modelUsed (today handler)', async () => {
    const result = stubResult('mock-7', { ...okResponse, model: 'ignored-by-converter' });
    const { t, calls } = makeFakeTransport();
    const { orchestrator } = makeStubOrchestrator({ result });
    await runChatSurface(t, anthropicSurface, orchestrator, anthropicBody());
    const send = calls.find((c) => c.op === 'sendJson')!;
    assert.equal((send.args[1] as { model: string }).model, 'mock-7');

    const { t: t2, calls: calls2 } = makeFakeTransport();
    const o2 = makeStubOrchestrator({ result });
    await runChatSurface(t2, anthropicSurface, o2.orchestrator, anthropicBody({ stream: true }));
    const startChunk = calls2.find((c) => c.op === 'writeSseChunk')!.args[0] as string;
    const start = JSON.parse(startChunk.split('\n')[1]!.replace('data: ', ''));
    assert.equal(start.message.model, 'mock-7');
  });
});

describe('anthropic surface — execution errors', () => {
  it('statusCode mapping + Anthropic envelope, exactly one send', async () => {
    const cases: Array<[unknown, number, string, string]> = [
      [Object.assign(new Error('provider down'), { statusCode: 503 }), 503, 'provider down', 'api_error'],
      [Object.assign(new Error('not found'), { statusCode: 404 }), 404, 'not found', 'invalid_request_error'],
      [Object.assign(new Error('crazy'), { statusCode: 700 }), 500, 'crazy', 'api_error'],
      [new Error('plain'), 500, 'plain', 'api_error'],
      [Object.assign(new Error(''), { statusCode: 500 }), 500, 'Internal Router Error', 'api_error'],
    ];
    for (const [err, expectedStatus, expectedMessage, expectedType] of cases) {
      const { t, calls, ops } = makeFakeTransport();
      const { orchestrator } = makeStubOrchestrator({ throw: err });
      await runChatSurface(t, anthropicSurface, orchestrator, anthropicBody());

      const sends = calls.filter((c) => c.op === 'sendJson');
      assert.equal(sends.length, 1);
      const [status, body] = sends[0]!.args;
      assert.equal(status, expectedStatus);
      assert.deepEqual(body, { type: 'error', error: { type: expectedType, message: expectedMessage } });
      assert.ok(!ops().includes('beginSse'));
    }
  });

  it('IrUnsupportedError is 400 unsupported_parameter, including the explicit-model wrapper', async () => {
    const cases = [
      new IrUnsupportedError('input_file', 'no file', 'anthropic-messages'),
      Object.assign(new Error('Explicit model did not serve. Last error: no file'), {
        statusCode: 400, name: 'IrUnsupportedError', code: 'unsupported_parameter',
      }),
    ];
    for (const err of cases) {
      const { t, calls } = makeFakeTransport();
      const { orchestrator } = makeStubOrchestrator({ throw: err });
      await runChatSurface(t, anthropicSurface, orchestrator, anthropicBody());
      const send = calls.filter((c) => c.op === 'sendJson')[0]!;
      assert.equal(send.args[0], 400);
      assert.equal((send.args[1] as { error: { code?: string } }).error.code, 'unsupported_parameter');
    }
  });
});

/**
 * Output-direction portable projection (ADR-0033 amendment): anthropic has no
 * summary slot, so a reasoning summary folds into the thinking text — never a
 * refusal on a surface an upstream Responses model answered.
 */
describe('anthropic surface — reasoning summary folding on the output direction', () => {
  const withSummary = () => responseIR(undefined, {
    output: [{ type: 'reasoning', text: 'plan', summary: ['headline', 'detail'] }],
  });

  it('buffered encodeJson folds the summary into the thinking block and leaves the canonical response intact', () => {
    const response = withSummary();
    const json = anthropicSurface.encodeJson!(stubResult('mock-1', response)) as {
      content: Array<{ type: string; thinking?: string }>;
    };
    expectNoError: {
      const thinking = json.content.find((b) => b.type === 'thinking');
      assert.equal(thinking?.thinking, 'plan\nheadline\ndetail');
      assert.deepEqual((response.output[0] as { summary?: string[] }).summary, ['headline', 'detail']);
    }
  });

  it('streamed summary events become thinking deltas with no in-band error', async () => {
    const { t, calls, ops } = makeFakeTransport();
    const response = withSummary();
    const orchestrator: Parameters<typeof runChatSurface>[2] = {
      async process(_request, _ctx, relay) {
        assert.ok(relay);
        await relay.onChunk({ type: 'response.output_item.added', index: 0, item: { type: 'reasoning', summary: [] } });
        await relay.onChunk({ type: 'response.reasoning_summary_part.added', index: 0, summaryIndex: 0 });
        await relay.onChunk({ type: 'response.reasoning_summary.delta', index: 0, summaryIndex: 0, text: 'headline' });
        await relay.onChunk({ type: 'response.reasoning_summary.done', index: 0, summaryIndex: 0, text: 'headline' });
        await relay.onChunk({ type: 'response.output_item.done', index: 0, item: { type: 'reasoning', text: '', summary: ['headline'] } });
        return stubResult('mock-1', response);
      },
    };
    const result = await runChatSurface(t, anthropicSurface, orchestrator, anthropicBody({ stream: true }));
    assert.equal(result, undefined);
    assert.equal(ops().at(-1), 'endSse');
    const chunks = calls.filter((c) => c.op === 'writeSseChunk').map((c) => c.args[0] as string).join('');
    assert.ok(chunks.includes('headline'));
    assert.ok(!chunks.includes('unsupported_parameter'));
    assert.ok(!calls.some((c) => c.op === 'logError'));
    assert.ok(chunks.includes('message_stop'));
  });
});

describe('anthropic surface — foreign opaque signatures on output', () => {
  it('buffered encodeJson strips foreign bytes instead of failing the turn', () => {
    const response = responseIR(undefined, {
      output: [
        { type: 'reasoning', text: 'plan', signature: 'sig-goog', issuer: 'google' },
        { type: 'reasoning', encrypted: 'blob-oai', issuer: 'openai' },
        { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      ],
    });
    const json = anthropicSurface.encodeJson!(stubResult('mock-1', response)) as {
      content: Array<{ type: string; thinking?: string; signature?: string }>;
    };
    const thinking = json.content.find((block) => block.type === 'thinking');
    assert.equal(thinking?.thinking, 'plan');
    assert.equal(thinking?.signature, undefined);
    assert.equal(json.content.some((block) => block.type === 'redacted_thinking'), false);
    const original = response.output[0];
    assert.ok(original && original.type === 'reasoning' && 'signature' in original);
    assert.equal(original.signature, 'sig-goog');
  });
});
