import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyRequest } from 'fastify';
import { anthropicSurface } from '../../src/surfaces/anthropic.js';
import { chatSurface } from '../../src/surfaces/chat.js';
import { geminiSurface } from '../../src/surfaces/gemini.js';
import { responsesCompactSurface, responsesSurface } from '../../src/surfaces/responses.js';
import { systemoneSurface } from '../../src/surfaces/systemone.js';
import { runChatSurface } from '../../src/surfaces/chat-pipeline.js';
import { SURFACES, detectSurface } from '../../src/surfaces/table.js';
import type { TransportContext } from '../../src/surfaces/types.js';
import type { ModelAccessConfig } from '../../src/config/types.js';
import type { ChatCompletionRequest } from '../../src/types/openai.js';
import type { CanonicalRequest } from '../../src/ir/types.js';
import type { ExecutionResult } from '../../src/types/router.js';
import { applyStreamingPosture, resetStreamingPostureForTests } from '../../src/pipeline/streaming-posture.js';
import { responseIR } from '../helpers/ir.js';
import { IrUnsupportedError } from '../../src/ir/errors.js';

/**
 * Frozen-order unit tests for the chat surface pipeline (contract step 2):
 * the FAKE TransportContext records every call so we can assert the §1.3
 * sequence (parse-400 before gate, gate before process, exactly one terminal
 * send) without Fastify in the loop. Wire-level byte identity stays the
 * server.test.ts / capture suites' job.
 */

interface RecordedCall {
  op: string;
  args: unknown[];
}

const fakeReq = { __fakeFastifyRequest: true };

function makeFakeTransport(opts: {
  enforce?: (model: string) => boolean;
  policy?: ModelAccessConfig;
} = {}) {
  const calls: RecordedCall[] = [];
  const record = (op: string, ...args: unknown[]) => calls.push({ op, args });
  const t: TransportContext = {
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'user-agent': 'surface-chat-test' },
    clientIp: '127.0.0.1',
    access: {
      kind: 'key',
      keyName: 'fake-key',
      policy: opts.policy,
      enforce: (model) => {
        record('enforce', model);
        return opts.enforce ? opts.enforce(model) : true;
      },
    },
    captureProcessContext: () => {
      record('captureProcessContext');
      return { fastifyRequest: fakeReq as unknown as FastifyRequest };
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

const okResponse = responseIR('ok', { id: 'resp-1', createdAt: 1, model: 'mock-1' });

function makeStubOrchestrator(behavior: { result?: ExecutionResult; throw?: unknown } = {}) {
  const processed: Array<{ request: CanonicalRequest; ctx: Record<string, unknown> }> = [];
  const orchestrator = {
    process: async (request: CanonicalRequest, ctx: Record<string, unknown>) => {
      processed.push({ request, ctx: ctx ?? {} });
      if (behavior.throw !== undefined) throw behavior.throw;
      return behavior.result ?? stubResult('mock-1', okResponse);
    },
  } as unknown as Parameters<typeof runChatSurface>[2];
  return { orchestrator, processed };
}

const chatBody = (extra: Partial<ChatCompletionRequest> = {}): ChatCompletionRequest => ({
  model: 'auto',
  messages: [{ role: 'user', content: 'hi' }],
  ...extra,
});

describe('chat surface — committed SSE failures', () => {  for (const failure of ['unrelated error', 'disconnected client', 'error frame write failure'] as const) {
    it(`closes once without a success terminal: ${failure}`, async () => {
      const { t, calls, ops } = makeFakeTransport();
      const attemptedErrors: string[] = [];
      const write = t.writeSseChunk;
      t.isClientGone = () => failure === 'disconnected client';
      t.writeSseChunk = (frame) => {
        if (frame.startsWith('data: {"error":')) {
          attemptedErrors.push(frame);
          if (failure === 'error frame write failure') return Promise.reject(new Error('socket closed'));
        }
        return write(frame);
      };
      let attempts = 0;
      const orchestrator: Parameters<typeof runChatSurface>[2] = {
        async process(_request, _ctx, relay) {
          attempts++;
          assert.ok(relay);
          await relay.onChunk({ type: 'response.output_item.added', index: 0, item: { type: 'message', role: 'assistant', content: [] } });
          assert.equal(relay.committed, true);
          if (failure === 'unrelated error') throw new Error('upstream socket closed');
          await relay.onChunk({
            type: 'response.output_item.added',
            index: 1,
            item: { type: 'extension', protocol: 'anthropic-messages', data: {} },
          });
          throw new Error('expected stream encoder to reject the foreign extension item');
        },
      };
      await runChatSurface(t, chatSurface, orchestrator, chatBody({ stream: true }));

      assert.equal(attempts, 1);
      assert.equal(ops().filter((op) => op === 'beginSse').length, 1);
      assert.equal(ops().filter((op) => op === 'endSse').length, 1);
      assert.equal(ops().at(-1), 'endSse');
      assert.ok(!ops().includes('sendJson'));
      const frames = calls.filter(({ op }) => op === 'writeSseChunk').map(({ args }) => args[0] as string);
      assert.match(frames[0]!, /"finish_reason":null/);
      assert.equal(frames.length, 1);
      assert.equal(attemptedErrors.length, failure === 'error frame write failure' ? 1 : 0);
      if (attemptedErrors.length) {
        assert.deepEqual(JSON.parse(attemptedErrors[0]!.slice('data: '.length)), {
          error: {
            message:
              "Unsupported on outbound protocol 'openai-chat': anthropic-messages extension items. Keep same-carrier extensions only.",
            type: 'invalid_request_error',
            code: 'unsupported_parameter',
          },
        });
      }
      assert.equal((calls.find(({ op }) => op === 'logError')?.args[0] as Error).name,
        failure === 'unrelated error' ? 'Error' : 'IrUnsupportedError');
    });
  }

  /**
   * The matrix above drives the pipeline with a HAND-THROWN error, so it proves
   * what the pipeline does with an IrUnsupportedError but not that the real
   * chat encoder produces one. These cases feed the genuine `ChatEventEncoder`
   * (mounted by `chatSurface.parse`) a canonical event it cannot represent and
   * assert the in-band frame reaches the wire. Every chat-side rejection is
   * covered because the guard is `protocol === 'openai-chat'`, not a code
   * allowlist.
   */
  const encoderRejections = [
    {
      name: 'a foreign extension item (output_item)',
      event: {
        type: 'response.output_item.added',
        index: 1,
        item: { type: 'extension', protocol: 'anthropic-messages', data: {} },
      } as const,
      message:
        "Unsupported on outbound protocol 'openai-chat': anthropic-messages extension items. Keep same-carrier extensions only.",
    },
  ];
  for (const { name, event, message } of encoderRejections) {
    it(`reports a real encoder rejection in-band: ${name}`, async () => {
      const { t, calls, ops } = makeFakeTransport();
      const orchestrator: Parameters<typeof runChatSurface>[2] = {
        async process(_request, _ctx, relay) {
          assert.ok(relay);
          await relay.onChunk({ type: 'response.output_item.added', index: 0, item: { type: 'message', role: 'assistant', content: [] } });
          assert.equal(relay.committed, true);
          // The REAL encoder inside the surface throws here.
          await relay.onChunk(event);
          assert.fail('the chat encoder should have rejected this event');
        },
      };
      await runChatSurface(t, chatSurface, orchestrator, chatBody({ stream: true }));

      assert.equal(ops().filter((op) => op === 'endSse').length, 1);
      assert.equal(ops().at(-1), 'endSse');
      assert.ok(!ops().includes('sendJson'));
      const frames = calls.filter(({ op }) => op === 'writeSseChunk').map(({ args }) => args[0] as string);
      assert.equal(frames.length, 2, 'the role delta plus exactly one error frame');
      assert.deepEqual(JSON.parse(frames[1]!.slice('data: '.length)), {
        error: { message, type: 'invalid_request_error', code: 'unsupported_parameter' },
      });
      assert.equal((calls.find(({ op }) => op === 'logError')?.args[0] as Error).name, 'IrUnsupportedError');
    });
  }

  it('leaves a non-chat surface rejection silent (the guard is protocol-scoped)', () => {
    assert.equal(chatSurface.streamError!(new IrUnsupportedError('x', 'm', 'anthropic-messages')), null);
    assert.equal(chatSurface.streamError!(new Error('boom')), null);
    assert.equal(
      chatSurface.streamError!(new IrUnsupportedError('reasoning_signature', 'm', 'openai-chat')),
      'data: {"error":{"message":"m","type":"invalid_request_error","code":"unsupported_parameter"}}\n\n'
    );
  });
});

/**
 * Output-direction portable projection (ADR-0033 amendment): chat has no summary
 * slot, so a reasoning summary is folded into the reasoning text (the only slot
 * chat renders as `reasoning_content`) — never dropped, never a 400/500.
 */
describe('chat surface — reasoning summary folding on the output direction', () => {
  it('buffered encodeJson folds the summary into reasoning_content', () => {
    const response = responseIR(undefined, {
      output: [{ type: 'reasoning', text: 'plan', summary: ['headline', 'detail'] }],
    });
    const json = chatSurface.encodeJson!(stubResult('mock-1', response)) as Record<string, unknown>;
    const choice = (json.choices as Array<Record<string, unknown>>)[0]!;
    assert.equal((choice.message as Record<string, unknown>).reasoning_content, 'plan\nheadline\ndetail');
    // Canonical plane untouched: capture/history keep the summary array.
    assert.deepEqual((response.output[0] as { summary?: string[] }).summary, ['headline', 'detail']);
  });

  it('streamed summary deltas become reasoning_content with no error frame', async () => {
    const { t, calls, ops } = makeFakeTransport();
    const foldedResponse = () => responseIR(undefined, {
      output: [{ type: 'reasoning', summary: ['headline'] }],
    });
    const orchestrator: Parameters<typeof runChatSurface>[2] = {
      async process(_request, _ctx, relay) {
        assert.ok(relay);
        await relay.onChunk({ type: 'response.output_item.added', index: 0, item: { type: 'reasoning', summary: [] } });
        assert.equal(relay.committed, false, 'zero-byte reasoning opening must not commit HTTP 200 early');
        await relay.onChunk({ type: 'response.reasoning_summary_part.added', index: 0, summaryIndex: 0 });
        await relay.onChunk({ type: 'response.reasoning_summary.delta', index: 0, summaryIndex: 0, text: 'headline' });
        assert.equal(relay.committed, true, 'first visible delta commits the relayed stream');
        await relay.onChunk({ type: 'response.reasoning_summary.done', index: 0, summaryIndex: 0, text: 'headline' });
        await relay.onChunk({
          type: 'response.output_item.done',
          index: 0,
          item: { type: 'reasoning', text: '', summary: ['headline'] },
        });
        return stubResult('mock-1', foldedResponse());
      },
    };
    const result = await runChatSurface(t, chatSurface, orchestrator, chatBody({ stream: true }));
    assert.equal(result, undefined);
    assert.equal(ops().at(-1), 'endSse');
    const frames = calls.filter(({ op }) => op === 'writeSseChunk').map(({ args }) => args[0] as string);
    assert.ok(frames.some((f) => f.includes('[DONE]')));
    assert.ok(!frames.some((f) => f.includes('"error"')), 'a summary fold never becomes an in-band error');
    assert.ok(!calls.some(({ op }) => op === 'logError'));
    const body = frames
      .filter((f) => f.startsWith('data: ') && !f.startsWith('data: [DONE]'))
      .flatMap((f) => {
        try { return [JSON.parse(f.slice('data: '.length))]; } catch { return []; }
      });
    assert.ok(body.some((frame) => (frame as { choices?: Array<{ delta?: { reasoning_content?: string } }> })
      .choices?.some((c) => c.delta?.reasoning_content === 'headline')));
  });
});

/**
 * Output-direction signed-item stripping (ADR-0033 amendment): a chat client
 * can never replay a signature, so the boundary strips it and the turn keeps
 * flowing. The canonical response stays intact for capture/history and the
 * count rides X-OCR-Stripped-Signatures — never a silent loss.
 */
describe('chat surface — signed-item stripping on the output direction', () => {
  const signedResponse = () => responseIR(undefined, {
    output: [
      { type: 'reasoning', text: 'because', encrypted: 'blob' },
      { type: 'tool_call', id: 'c1', callId: 'call-1', name: 'exec', arguments: '{}', signature: 'opaque' },
      { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    ],
  });

  it('buffered encodeJson keeps the answer, renders reasoning text, strips opaque fields', () => {
    const response = signedResponse();
    const json = chatSurface.encodeJson!(stubResult('mock-1', response)) as Record<string, unknown>;
    const choice = (json.choices as Array<Record<string, unknown>>)[0]!;
    const raw = JSON.stringify(json);
    assert.ok(!raw.includes('blob') && !raw.includes('opaque'), 'opaque payloads never reach the chat wire');
    assert.equal((choice.message as Record<string, unknown>).content, 'done');
    assert.equal((choice.message as Record<string, unknown>).reasoning_content, 'because');
    assert.deepEqual((choice.message as Record<string, unknown>).tool_calls, [
      { id: 'call-1', type: 'function', function: { name: 'exec', arguments: '{}' } },
    ]);
    // Canonical plane untouched: capture/history/same-provider replay keep the signatures.
    assert.deepEqual(response.output[0], { type: 'reasoning', text: 'because', encrypted: 'blob' });
    assert.equal((response.output[1] as { signature?: string }).signature, 'opaque');
  });

  it('streamed signed items are stripped: no in-band error, the turn reaches [DONE]', async () => {
    const { t, calls, ops } = makeFakeTransport();
    const orchestrator: Parameters<typeof runChatSurface>[2] = {
      async process(_request, _ctx, relay) {
        assert.ok(relay);
        await relay.onChunk({ type: 'response.output_item.added', index: 0, item: { type: 'reasoning', text: '', signature: 'opaque' } });
        assert.equal(relay.committed, false, 'zero-byte reasoning opening must not commit HTTP 200 early');
        await relay.onChunk({ type: 'response.reasoning.delta', index: 0, text: 'deep' });
        assert.equal(relay.committed, true, 'first visible delta commits the relayed stream');
        await relay.onChunk({ type: 'response.output_item.done', index: 0, item: { type: 'reasoning', text: 'deep', signature: 'opaque' } });
        return stubResult('mock-1', signedResponse());
      },
    };
    const result = await runChatSurface(t, chatSurface, orchestrator, chatBody({ stream: true }));
    assert.equal(result, undefined);
    assert.equal(ops().at(-1), 'endSse');
    const frames = calls.filter(({ op }) => op === 'writeSseChunk').map(({ args }) => args[0] as string);
    assert.ok(frames.some((f) => f.includes('[DONE]')));
    assert.ok(!frames.some((f) => f.includes('"error"')), 'stripping never becomes an in-band error');
    assert.ok(!calls.some(({ op }) => op === 'logError'));
    assert.ok(frames.some((f) => f.includes('deep')));
  });

  it('the stripped count rides X-OCR-Stripped-Signatures on the buffered reply', async () => {
    const { t, calls } = makeFakeTransport();
    const { orchestrator } = makeStubOrchestrator({
      result: { ...stubResult('mock-1', signedResponse()), strippedSignatures: 2 },
    });
    await runChatSurface(t, chatSurface, orchestrator, chatBody());
    const [, , headers] = calls.find(({ op }) => op === 'sendJson')!.args as [number, unknown, Record<string, string>];
    assert.equal(headers['X-OCR-Stripped-Signatures'], '2');
  });

  it('an opaque-only reasoning item drops cleanly (nothing renderable remains)', () => {
    const response = responseIR(undefined, {
      output: [
        { type: 'reasoning', encrypted: 'blob' },
        { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
      ],
    });
    const json = chatSurface.encodeJson!(stubResult('mock-1', response)) as Record<string, unknown>;
    assert.ok(!JSON.stringify(json).includes('blob'));
    assert.equal((json.choices as Array<Record<string, unknown>>)[0]!.message.content, 'hi');
  });
});

describe('chat surface — frozen §1.3 order', () => {
  it('parse failure sends 400 BEFORE the gate runs and never reaches process', async () => {
    const { t, calls, ops } = makeFakeTransport();
    const { orchestrator, processed } = makeStubOrchestrator();
    await runChatSurface(t, chatSurface, orchestrator, { model: 'auto', messages: 'not-an-array' });

    assert.deepEqual(ops(), ['sendJson']);
    const [status, body] = calls[0]!.args;
    assert.equal(status, 400);
    // EXACT today-handler text + OpenAI envelope (no code field).
    assert.deepEqual(body, {
      error: { message: 'Invalid request: "messages" array is required.', type: 'invalid_request_error' },
    });
    assert.equal(processed.length, 0, 'process must never run for a rejected parse');
  });

  it('gate denial returns immediately — 403 is the gate send, nothing after', async () => {
    const { t, ops } = makeFakeTransport({ enforce: () => false });
    const { orchestrator, processed } = makeStubOrchestrator();
    await runChatSurface(t, chatSurface, orchestrator, chatBody());

    assert.deepEqual(ops(), ['enforce'], 'no process / captureProcessContext / terminal send after denial');
    assert.equal(processed.length, 0);
  });

  it('gate model is trim() || auto; request.model stays verbatim into process', async () => {
    const { t, calls } = makeFakeTransport();
    const { orchestrator, processed } = makeStubOrchestrator();
    await runChatSurface(t, chatSurface, orchestrator, chatBody({ model: '  my-model  ' }));
    assert.equal(calls.find((c) => c.op === 'enforce')?.args[0], 'my-model');

    const { t: t2, calls: calls2 } = makeFakeTransport();
    const o2 = makeStubOrchestrator();
    await runChatSurface(t2, chatSurface, o2.orchestrator, chatBody({ model: undefined as unknown as string }));
    assert.equal(calls2.find((c) => c.op === 'enforce')?.args[0], 'auto');
    assert.equal(processed[0]!.request.model, '  my-model  ', 'client-sent name untouched');
  });

  it('process receives wire/chat + gate policy + captureProcessContext spread', async () => {
    const policy: ModelAccessConfig = { mode: 'allow', models: ['mock-1'] };
    const { t } = makeFakeTransport({ policy });
    const { orchestrator, processed } = makeStubOrchestrator();
    await runChatSurface(t, chatSurface, orchestrator, chatBody());

    const ctx = processed[0]!.ctx;
    assert.equal(ctx.wire, 'openai-chat');
    assert.equal(ctx.modelAccess, policy, 'modelAccess comes from the gate, not a re-read');
    assert.equal(ctx.clientIp, '127.0.0.1');
    assert.deepEqual(ctx.headers, { 'user-agent': 'surface-chat-test' });
    assert.equal(ctx.fastifyRequest, fakeReq, 'capture fields arrive via captureProcessContext()');
  });

  it('stream=true sends beginSse → chunks → [DONE] last → endSse (no sendJson)', async () => {
    const { t, calls, ops } = makeFakeTransport();
    const { orchestrator } = makeStubOrchestrator();
    await runChatSurface(t, chatSurface, orchestrator, chatBody({ stream: true }));

    const sseOps = ops().filter((op) => op !== 'enforce' && op !== 'captureProcessContext');
    assert.equal(sseOps[0], 'beginSse');
    assert.equal(sseOps[sseOps.length - 1], 'endSse');
    const chunks = calls.filter((c) => c.op === 'writeSseChunk').map((c) => c.args[0] as string);
    assert.ok(chunks.length >= 2, 'role chunk + content + finish + DONE');
    assert.equal(chunks[chunks.length - 1], 'data: [DONE]\n\n');
    assert.ok(ops().includes('writeSseChunk'));
    assert.equal(ops().filter((o) => o === 'sendJson').length, 0, 'exactly one terminal discipline');
    // Chunk model field = result.modelUsed verbatim (today's handler), no header-style fallback.
    assert.equal(JSON.parse(chunks[0]!.replace('data: ', '').trim()).model, 'mock-1');
  });

  it('non-boolean truthy stream takes the JSON path (approved C-3 convergence)', async () => {
    const { t, ops } = makeFakeTransport();
    const { orchestrator } = makeStubOrchestrator();
    await runChatSurface(t, chatSurface, orchestrator, chatBody({ stream: 'true' as unknown as boolean }));
    assert.ok(ops().includes('sendJson'));
    assert.ok(!ops().includes('beginSse'));
  });

  it('non-stream sends sendJson(200, encoded Chat response, full X-OCR header set)', async () => {
    const { t, calls } = makeFakeTransport();
    const result = { ...stubResult('mock-1', okResponse), requestedEffort: 'high' as const };
    const { orchestrator } = makeStubOrchestrator({ result });
    await runChatSurface(t, chatSurface, orchestrator, chatBody({ model: 'auto' }));

    const send = calls.find((c) => c.op === 'sendJson')!;
    assert.equal(send.args[0], 200);
    assert.deepEqual((send.args[1] as any).choices[0].message, { role: 'assistant', content: 'ok' });
    assert.equal((send.args[1] as any).model, 'mock-1');
    const headers = send.args[2] as Record<string, string>;
    for (const key of [
      'X-OCR-Tier', 'X-OCR-Routing-Source', 'X-OCR-Model', 'X-OCR-Failover', 'X-OCR-Failover-Attempts',
      'X-OCR-Failover-Path', 'X-OCR-InPlace-Retries', 'X-OCR-Breaker-State', 'X-OCR-Session-ID',
      'X-OCR-Session-Ratchet', 'X-OCR-Session-Lookup', 'X-OCR-Request-ID',
      'X-OCR-Latency-MS',
    ]) {
      assert.ok(key in headers, `base header ${key} must be staged`);
    }
    assert.equal(headers['X-OCR-Model'], 'mock-1');
    assert.equal(headers['X-OCR-Thinking-Requested'], 'high', 'conditionals ride the same set');
  });

  it('afterResult hook fires before the first terminal call', async () => {
    const { t, ops } = makeFakeTransport();
    const { orchestrator } = makeStubOrchestrator();
    const orderAtHook: string[] = [];
    const surfaceWithHook = {
      ...chatSurface,
      afterResult: () => orderAtHook.push(...ops()),
    };
    await runChatSurface(t, surfaceWithHook, orchestrator, chatBody({ stream: true }));
    assert.ok(orderAtHook.includes('enforce'));
    assert.ok(!orderAtHook.includes('beginSse'), 'hook runs strictly before beginSse (pre-first-byte)');
  });

  it('execution errors map through executionError + logError + one sendJson', async () => {
    const cases: Array<[unknown, number, string, string]> = [
      [Object.assign(new Error('provider down'), { statusCode: 503 }), 503, 'provider down', 'api_error'],
      [Object.assign(new Error('not found'), { statusCode: 404 }), 404, 'not found', 'invalid_request_error'],
      [Object.assign(new Error('crazy'), { statusCode: 700 }), 500, 'crazy', 'api_error'],
      [new Error('plain'), 500, 'plain', 'api_error'],
    ];
    for (const [err, expectedStatus, expectedMessage, expectedType] of cases) {
      const { t, calls, ops } = makeFakeTransport();
      const { orchestrator } = makeStubOrchestrator({ throw: err });
      await runChatSurface(t, chatSurface, orchestrator, chatBody());

      const log = calls.find((c) => c.op === 'logError')!;
      assert.equal(log.args[1], 'Chat completion execution failed');
      const sends = calls.filter((c) => c.op === 'sendJson');
      assert.equal(sends.length, 1, 'exactly one terminal send on the error path');
      const [status, body] = sends[0]!.args;
      assert.equal(status, expectedStatus);
      assert.deepEqual(body, { error: { message: expectedMessage, type: expectedType } });
      assert.ok(!ops().includes('beginSse'));
    }
  });

  it('execution error with no message falls back to Internal Router Error', async () => {
    const { t, calls } = makeFakeTransport();
    const { orchestrator } = makeStubOrchestrator({ throw: Object.assign(new Error(''), { statusCode: 500 }) });
    await runChatSurface(t, chatSurface, orchestrator, chatBody());
    const send = calls.filter((c) => c.op === 'sendJson')[0]!;
    assert.equal(send.args[0], 500);
    assert.deepEqual(send.args[1], { error: { message: 'Internal Router Error', type: 'api_error' } });
  });

  it('IrUnsupportedError is 400 unsupported_parameter, including the explicit-model wrapper', async () => {
    const cases = [
      new IrUnsupportedError('input_file', 'no file here', 'openai-chat'),
      Object.assign(new Error('Explicit model did not serve. Last error: no file here'), {
        statusCode: 400,
        name: 'IrUnsupportedError',
        code: 'unsupported_parameter',
      }),
    ];
    for (const err of cases) {
      const { t, calls } = makeFakeTransport();
      const { orchestrator } = makeStubOrchestrator({ throw: err });
      await runChatSurface(t, chatSurface, orchestrator, chatBody());
      const send = calls.filter((c) => c.op === 'sendJson')[0]!;
      assert.equal(send.args[0], 400);
      assert.equal((send.args[1] as { error: { code?: string } }).error.code, 'unsupported_parameter');
    }
  });
});

describe('surface table (step 4 contents)', () => {
  it('SURFACES routes chat, Anthropic, both Responses operations, Gemini and SystemOne', () => {
    assert.equal(SURFACES.length, 6);
    assert.equal(SURFACES[0], chatSurface);
    assert.equal(SURFACES[1], anthropicSurface);
    assert.equal(SURFACES[2], responsesSurface);
    assert.equal(SURFACES[3], responsesCompactSurface);
    assert.equal(SURFACES[4], geminiSurface);
    assert.equal(SURFACES[5], systemoneSurface);
    assert.equal(detectSurface('/v1/chat/completions'), chatSurface);
    assert.equal(detectSurface('/v1/chat/completions?x=1'), chatSurface);
    assert.equal(detectSurface('/V1/Chat/Completions'), chatSurface);
    assert.equal(detectSurface('/v1/messages'), anthropicSurface, 'anthropic joined in step 3a');
    assert.equal(detectSurface('/v1/responses'), responsesSurface, 'responses joined in step 3b');
    assert.equal(detectSurface('/v1beta/models/gemini-2.5-pro:generateContent'), geminiSurface, 'Gemini path-addressed surface');
    assert.equal(detectSurface('/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse'), geminiSurface);
    assert.equal(detectSurface('/v1beta/models/workbuddy-cn/step-5:generateContent'), geminiSurface, 'multi-segment provider/model id');
    assert.equal(detectSurface('/v1/systemone'), systemoneSurface, 'decision surface joined in step 4');
    assert.equal(detectSurface('/systemone'), systemoneSurface, 'the wide suffix claims native upstream paths');
  });

  it('chat surface metadata matches the contract', () => {
    assert.equal(chatSurface.wire, 'openai-chat');
    assert.equal(chatSurface.exec, 'chat-pipeline');
    assert.equal(chatSurface.capture, true);
    assert.equal(chatSurface.routePath, '/v1/chat/completions');
    assert.equal(chatSurface.detectSuffix, '/v1/chat/completions');
  });
});

describe('client stream mode (streaming.client.mode — ADR-0008 §1)', () => {
  it('deny: a stream:true ask is a pre-process 400 with zero capture events', async () => {
    const { t, calls, ops } = makeFakeTransport();
    const { orchestrator, processed } = makeStubOrchestrator();
    applyStreamingPosture({ client: { mode: 'deny' } });
    try {
      await runChatSurface(t, chatSurface, orchestrator, chatBody({ stream: true }));
    } finally {
      resetStreamingPostureForTests();
    }
    assert.equal(ops().includes('captureProcessContext'), false, 'the 400 lands before any capture context');
    assert.equal(processed.length, 0, 'process must never run for a denied stream');
    const sent = calls.filter((c) => c.op === 'sendJson');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.args[0], 400);
    assert.match(JSON.stringify(sent[0]!.args[1]), /streaming\.client\.mode: deny/);
  });

  it('deny: a JSON ask still runs normally and is tagged as not streamed', async () => {
    const { t, calls } = makeFakeTransport();
    const { orchestrator, processed } = makeStubOrchestrator();
    applyStreamingPosture({ client: { mode: 'deny' } });
    try {
      await runChatSurface(t, chatSurface, orchestrator, chatBody({ stream: false }));
    } finally {
      resetStreamingPostureForTests();
    }
    assert.equal(processed.length, 1);
    assert.equal(processed[0]!.ctx.clientStream, false);
    assert.equal(calls.filter((c) => c.op === 'sendJson').length, 1);
  });

  it('always: a JSON ask is answered in SSE and the trace tag says so', async () => {
    const { t, calls, ops } = makeFakeTransport();
    const { orchestrator, processed } = makeStubOrchestrator();
    applyStreamingPosture({ client: { mode: 'always' } });
    try {
      await runChatSurface(t, chatSurface, orchestrator, chatBody({ stream: false }));
    } finally {
      resetStreamingPostureForTests();
    }
    assert.equal(processed[0]!.ctx.clientStream, true, 'the shape written, not the ask');
    assert.equal(ops().includes('sendJson'), false, 'no JSON body under always');
    assert.equal(ops()[ops().indexOf('beginSse')], 'beginSse');
    assert.equal(ops()[ops().length - 1], 'endSse');
    const chunks = calls.filter((c) => c.op === 'writeSseChunk').map((c) => c.args[0] as string);
    assert.equal(chunks[chunks.length - 1], 'data: [DONE]\n\n');
  });

  it('allow (default): the client ask decides and is echoed into the context', async () => {
    const { t } = makeFakeTransport();
    const { orchestrator, processed } = makeStubOrchestrator();
    resetStreamingPostureForTests();
    await runChatSurface(t, chatSurface, orchestrator, chatBody({ stream: false }));
    assert.equal(processed[0]!.ctx.clientStream, false);
  });
});
