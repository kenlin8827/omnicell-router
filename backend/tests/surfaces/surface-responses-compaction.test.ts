import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { responsesSurface, responsesCompactSurface, __resetResponsesSurfaceForTests, flushResponsesRecoveryLog } from '../../src/surfaces/responses.js';
import { runChatSurface } from '../../src/surfaces/chat-pipeline.js';
import type { TransportContext } from '../../src/surfaces/types.js';
import type { CanonicalRequest, InputItem } from '../../src/ir/types.js';
import type { ExecutionResult } from '../../src/types/router.js';
import { responseIR } from '../helpers/ir.js';
import { assertCanonicalRequestSupported } from '../../src/ir/validate.js';
import { repairToolCallPairing } from '../../src/pipeline/tool-pairing.js';
import { RespStore } from '../../src/session/resp-store.js';
import { canonicalToResponsesPayload, responsesRequestToIR } from '../../src/ir/adapters/openai-responses.js';
import type { ModelRegistration } from '../../src/config/types.js';
import { OpenAIResponsesProvider } from '../../src/providers/executors/openai-responses.js';
import { detectSurface, INFERENCE_ROUTE_PATHS } from '../../src/surfaces/table.js';
import { IrUnsupportedError } from '../../src/ir/errors.js';

/**
 * ADR-0050 §3/§5/§7 regression pins for Responses context compaction:
 * first-class parse + verbatim payload, barrier truncation on rebuild,
 * directive drop on replay (kept in the live delta), barrier-aware tool
 * pairing, validation of `context_management`, and the cross-protocol gate.
 */

function makeFakeTransport() {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const record = (op: string, ...args: unknown[]) => calls.push({ op, args });
  const t: TransportContext = {
    method: 'POST',
    url: '/v1/responses',
    headers: { 'user-agent': 'surface-responses-compaction-test' },
    clientIp: '127.0.0.1',
    access: {
      kind: 'key', keyName: 'fake-key', policy: undefined,
      enforce: (model) => { record('enforce', model); return true; },
    },
    captureProcessContext: () => ({}),
    sendJson: (status, payload, headers) => record('sendJson', status, payload, headers),
    beginSse: (headers) => record('beginSse', headers),
    writeSseChunk: (chunk) => record('writeSseChunk', chunk),
    endSse: () => record('endSse'),
    isClientGone: () => false,
    logError: (err, message) => record('logError', err, message),
  };
  const sent = () =>
    calls.filter((c) => c.op === 'sendJson')
      .map((c) => ({ status: c.args[0] as number, payload: c.args[1] as Record<string, unknown> }));
  return { t, sent };
}

function stubResult(modelUsed: string, response: ExecutionResult['response'], sessionId = 'sess-c'): ExecutionResult {
  return {
    response, tierUsed: 'lite', modelUsed, fallbackOccurred: false,
    latencyMs: 1, sessionId, requestId: 'trace-c',
  };
}

const okResponse = responseIR('ok', { id: 'resp-c', createdAt: 1, model: 'mock-c' });

function makeStubOrchestrator(behavior: { result?: ExecutionResult; throw?: unknown } = {}) {
  const processed: Array<{ request: CanonicalRequest }> = [];
  const orchestrator = {
    process: async (request: CanonicalRequest) => {
      processed.push({ request });
      if (behavior.throw !== undefined) throw behavior.throw;
      return behavior.result ?? stubResult('mock-c', okResponse);
    },
  } as unknown as Parameters<typeof runChatSurface>[2];
  return { orchestrator, processed };
}

/** Wire shape: a user message with a Responses `input_text` part. */
const userMsg = (text: string) => ({
  type: 'message', role: 'user', content: [{ type: 'input_text', text }],
});

/** Wire shape: the compaction blob is FLAT on the request plane. */
const wireCompaction = (extra: Record<string, unknown> = {}) => ({
  type: 'compaction', id: 'c-1', encrypted_content: 'EC', ...extra,
});

/** IR shape after parse: typed fields + residual payload. */
const irCompaction = (payload: Record<string, unknown> = {}): InputItem => ({
  type: 'compaction', id: 'c-1', encrypted_content: 'EC', payload,
});

/**
 * Wire shape: unknown Responses input types fall into the extension catch-all,
 * which stores the WHOLE raw entry as the extension payload (openai-responses.ts
 * `responsesInputToIR`), so the directive is flat on the wire like the blob.
 */
const triggerDirective = () => ({ type: 'compaction_trigger', last: true });

describe('responses surface — context compaction', () => {
  it('rejects malformed context_management and accepts null as a no-op', async () => {
    const { t, sent } = makeFakeTransport();
    const { orchestrator, processed } = makeStubOrchestrator();
    await runChatSurface(t, responsesSurface, orchestrator, {
      model: 'auto', input: 'x', context_management: { mode: 'compact' },
    });
    assert.equal(sent()[0]!.status, 400);
    const payload = sent()[0]!.payload as { error?: { message?: string; code?: string } };
    assert.equal(payload.error?.code, 'unsupported_parameter');
    assert.ok(payload.error?.message?.includes('context_management'), String(payload.error?.message));
    assert.equal(processed.length, 0, 'rejected before the orchestrator');

    const { t: t2, sent: sent2 } = makeFakeTransport();
    const o2 = makeStubOrchestrator();
    await runChatSurface(t2, responsesSurface, o2.orchestrator, {
      model: 'auto', input: 'x', context_management: null,
    });
    assert.equal(sent2()[0]!.status, 200, 'null is the standard no-op value');
  });

  it('relays automatic compaction only to Responses, preserving the opaque state for the next turn', async () => {
    const rules = [{ type: 'compaction', compact_threshold: 2000 }];
    const initial = makeFakeTransport();
    const upstream = makeStubOrchestrator({ result: stubResult('mock-c', {
      ...okResponse, output: [irCompaction({ revision: 'native' }), ...okResponse.output],
    }) });
    await runChatSurface(initial.t, responsesSurface, upstream.orchestrator, {
      model: 'auto', input: [userMsg('long history')], context_management: rules,
    });
    assert.equal(initial.sent()[0]!.status, 200);
    const request = upstream.processed[0]!.request;
    const model = { id: 'mock-c', upstreamModel: 'mock-c' } as ModelRegistration;
    const payload = canonicalToResponsesPayload(request, model, true);
    assert.deepEqual(payload.context_management, rules);
    assert.equal(payload.store, false);
    for (const protocol of ['openai-chat', 'anthropic-messages', 'google-gemini']) {
      assert.throws(() => assertCanonicalRequestSupported(request, protocol), /context_management/);
    }
    const next = responsesSurface.parse({
      model: 'auto', previous_response_id: initial.sent()[0]!.payload.id, input: 'continue',
    });
    assert.ok('request' in next);
    assert.equal(next.request.input[0]!.type, 'compaction');
    assert.equal(next.request.input.length, 3);
  });

  it('compacts via the metered JSON route and replays the complete standalone window', async () => {
    const route = '/v1/responses/compact';
    assert.equal(detectSurface(route), responsesCompactSurface);
    assert.ok(INFERENCE_ROUTE_PATHS.has(route));
    const retained = { ...userMsg('retain me'), id: 'msg_retained', future_field: { a: 1 } };
    const window = [retained, wireCompaction({ id: 'cmp_native', opaque: true })];
    const reply = {
      object: 'response.compaction', id: 'compact_upstream', created_at: 1,
      output: window, usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
    };
    const visited: { url: string; body: unknown }[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        visited.push({ url: new URL(req.url).pathname, body: await req.json() });
        return Response.json(reply);
      },
    });
    try {
      const model = { id: 'mock-c', upstreamModel: 'upstream-m' } as ModelRegistration;
      const provider = new OpenAIResponsesProvider({
        name: 'test', type: 'openai-responses', baseUrl: 'http://127.0.0.1:' + server.port + '/v1',
      });
      const transport = makeFakeTransport();
      const origin = { model: model.id, provider: 'test', upstreamModel: model.upstreamModel, credentialPrefix: 'test-key' };
      const orchestrator = {
        process: async (request: CanonicalRequest) => ({
          ...stubResult(model.id, await provider.createCompletion(request, model)),
          responsesCompactionOrigin: origin,
        }),
      } as unknown as Parameters<typeof runChatSurface>[2];
      await runChatSurface(transport.t, responsesCompactSurface, orchestrator, { model: 'auto', input: [retained] });
      assert.equal(transport.sent()[0]!.status, 200);
      assert.deepEqual(transport.sent()[0]!.payload, reply);
      assert.deepEqual(visited, [{ url: route, body: { model: model.upstreamModel, input: [retained] } }]);
      const continued = responsesSurface.parse({
        model: 'auto', input: [...window, userMsg('continue')], context_management: [{ type: 'compaction' }],
      });
      assert.ok(continued.request);
      assert.deepEqual(continued.request.responsesCompactionOrigin, origin);
      assert.deepEqual(canonicalToResponsesPayload(continued.request, model).input, [...window, userMsg('continue')]);
      await responsesSurface.afterResult!(stubResult('mock-c', okResponse), continued.state);
      const parent = (continued.state as { respId: string }).respId;
      const compactAgain = responsesCompactSurface.parse({ model: 'auto', previous_response_id: parent });
      assert.ok(compactAgain.request);
      const replay = await provider.createCompletion(compactAgain.request, model);
      assert.deepEqual(replay.usage, { inputTokens: 10, outputTokens: 4, totalTokens: 14 });
      const priorBody = visited[1]!.body as { input: unknown[]; previous_response_id?: string };
      assert.deepEqual(priorBody.input.slice(0, 3), [...window, userMsg('continue')]);
      assert.equal(priorBody.previous_response_id, undefined);
    } finally {
      server.stop(true);
    }
  });

  it('parses a compaction input item first-class: typed fields + verbatim payload', () => {
    const parsed = responsesSurface.parse({
      model: 'auto',
      input: [{
        type: 'compaction',
        id: 'c-7',
        encrypted_content: 'SECRET',
        internal_chat_message_metadata_passthrough: { thread: 1 },
        future_field: 42,
      }],
    });
    assert.equal(parsed.error, undefined);
    assert.deepEqual(parsed.request?.input[0], {
      type: 'compaction',
      id: 'c-7',
      encrypted_content: 'SECRET',
      internal_chat_message_metadata_passthrough: { thread: 1 },
      payload: { future_field: 42 },
    });
  });

  it('round-trips explicit empty string fields in an opaque compaction item', () => {
    const item = wireCompaction({ id: '', encrypted_content: '' });
    const request = responsesRequestToIR({ model: 'auto', input: [item] });
    const model = { id: 'mock-c', upstreamModel: 'mock-c' } as ModelRegistration;
    assert.deepEqual(canonicalToResponsesPayload(request, model).input[0], item);
  });

  it('rebuild truncates AT the barrier: pre-compaction history never re-inflates', async () => {
    const { t: t1, sent: sent1 } = makeFakeTransport();
    const o1 = makeStubOrchestrator({ result: stubResult('mock-c', {
      ...okResponse, output: [irCompaction({ future_field: 42 }), ...okResponse.output],
    }) });
    await runChatSurface(t1, responsesSurface, o1.orchestrator, {
      model: 'auto',
      input: [userMsg('before')],
      context_management: [{ type: 'compaction' }],
    });
    const parentTurnId = String(sent1()[0]!.payload.id);

    const { t: t2, sent: sent2 } = makeFakeTransport();
    const o2 = makeStubOrchestrator();
    await runChatSurface(t2, responsesSurface, o2.orchestrator, {
      model: 'auto',
      previous_response_id: parentTurnId,
      input: [userMsg('after')],
    });
    assert.equal(sent2()[0]!.status, 200);

    const input = o2.processed[0]!.request.input;
    assert.deepEqual(input.map((item) => item.type), ['compaction', 'message', 'message'], 'barrier, assistant echo, delta');
    assert.deepEqual(input[0], {
      type: 'compaction', id: 'c-1', encrypted_content: 'EC', payload: { future_field: 42 },
    }, 'the barrier re-renders verbatim, "before" is gone');
  });

  it('rejects a broken chain at the surface and accepts a fresh compaction boundary', async () => {
    const parsed = responsesSurface.parse({ model: 'auto', input: [userMsg('retained tail')] });
    assert.ok('state' in parsed);
    const state = parsed.state as Record<string, unknown>;
    // Simulate a retained response whose earlier node has been evicted.
    await responsesSurface.afterResult!(stubResult('mock-c', okResponse), {
      ...state, parent: 'evicted-response-id',
    });

    const rejected = makeFakeTransport();
    const first = makeStubOrchestrator();
    await runChatSurface(rejected.t, responsesSurface, first.orchestrator, {
      model: 'auto', previous_response_id: state.respId, input: [userMsg('follow-up')],
    });
    assert.equal(rejected.sent()[0]!.status, 400);
    assert.match(JSON.stringify(rejected.sent()[0]!.payload), /required history is missing/);
    assert.equal(first.processed.length, 0);

    const recovered = makeFakeTransport();
    const second = makeStubOrchestrator();
    await runChatSurface(recovered.t, responsesSurface, second.orchestrator, {
      model: 'auto', previous_response_id: state.respId,
      input: [userMsg('obsolete'), wireCompaction(), userMsg('new')],
    });
    assert.equal(recovered.sent()[0]!.status, 200);
    assert.deepEqual(second.processed[0]!.request.input.map(item => item.type), ['compaction', 'message']);
  });

  it('message-level metadata passthrough survives parse, store and replay (ADR-0050 §2 layer 1)', async () => {
    const meta = { thread: { id: 't-1' }, seq: 7 };
    const { t: t1, sent: sent1 } = makeFakeTransport();
    const o1 = makeStubOrchestrator();
    await runChatSurface(t1, responsesSurface, o1.orchestrator, {
      model: 'auto',
      input: [{ ...userMsg('before'), internal_chat_message_metadata_passthrough: meta }],
    });
    assert.deepEqual(
      (o1.processed[0]!.request.input[0] as Extract<InputItem, { type: 'message' }>)
        .vendor?.['openai-responses']?.internal_chat_message_metadata_passthrough,
      meta, 'parse carries the field in the vendor bag',
    );
    const parentTurnId = String(sent1()[0]!.payload.id);

    const { t: t2, sent: sent2 } = makeFakeTransport();
    const o2 = makeStubOrchestrator();
    await runChatSurface(t2, responsesSurface, o2.orchestrator, {
      model: 'auto',
      previous_response_id: parentTurnId,
      input: [userMsg('after')],
    });
    assert.equal(sent2()[0]!.status, 200);
    const input = o2.processed[0]!.request.input;
    assert.deepEqual(input.map((item) => item.type), ['message', 'message', 'message'], 'stored user, assistant echo, delta');
    assert.deepEqual(
      (input[0] as Extract<InputItem, { type: 'message' }>)
        .vendor?.['openai-responses']?.internal_chat_message_metadata_passthrough,
      meta, 'the replayed message keeps its metadata identical',
    );
    assert.equal(
      (input[2] as Extract<InputItem, { type: 'message' }>).vendor, undefined,
      'a message without the field grows no vendor bag',
    );
  });

  it('compaction_trigger is dropped on REPLAY but kept in the live delta', async () => {
    const { t: t1, sent: sent1 } = makeFakeTransport();
    const o1 = makeStubOrchestrator();
    await runChatSurface(t1, responsesSurface, o1.orchestrator, {
      model: 'auto',
      input: [userMsg('before'), wireCompaction(), triggerDirective()],
    });
    const parentTurnId = String(sent1()[0]!.payload.id);

    const { t: t2, sent: sent2 } = makeFakeTransport();
    const o2 = makeStubOrchestrator();
    await runChatSurface(t2, responsesSurface, o2.orchestrator, {
      model: 'auto',
      previous_response_id: parentTurnId,
      input: [userMsg('after'), triggerDirective()],
    });
    assert.equal(sent2()[0]!.status, 200);

    const input = o2.processed[0]!.request.input;
    assert.deepEqual(input.map((item) => item.type), ['compaction', 'message', 'message', 'extension']);
    const stored = input.filter((item) => item.type === 'extension');
    assert.equal(stored.length, 1, 'exactly ONE trigger survives: the delta one, not the replayed one');
    assert.deepEqual(
      (stored[0] as Extract<InputItem, { type: 'extension' }>).payload,
      { type: 'compaction_trigger', last: true },
    );
  });

  it('rejects a misplaced trigger and cannot accept a text-only explicit-compaction reply', async () => {
    const bad = responsesSurface.parse({ model: 'auto', input: [triggerDirective(), userMsg('later')] });
    assert.equal(bad.errorCode, 'unsupported_parameter');
    const valid = responsesSurface.parse({ model: 'auto', input: [userMsg('history'), triggerDirective()] });
    assert.ok(valid.request);
    const model = { id: 'mock-c', upstreamModel: 'upstream-m' } as ModelRegistration;
    let sendCompaction = false;
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch() {
        const output = sendCompaction ? [wireCompaction()] : [userMsg('text only')];
        return Response.json({ object: 'response', status: 'completed', output });
      },
    });
    try {
      const provider = new OpenAIResponsesProvider({
        name: 'test', type: 'openai-responses', baseUrl: 'http://127.0.0.1:' + server.port,
      });
      await assert.rejects(provider.createCompletion(valid.request, model), /exactly one encrypted compaction/);
      sendCompaction = true;
      const reply = await provider.createCompletion(valid.request, model);
      assert.deepEqual(reply.output, [irCompaction()]);
    } finally {
      server.stop(true);
    }
  });

  it('pairing: a barrier ends open tool turns WITHOUT synthesized results', () => {
    const input: InputItem[] = [
      { type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'read', arguments: '{}' },
      irCompaction(),
      { type: 'tool_call', id: 'call_2', callId: 'call_2', name: 'read', arguments: '{}' },
      { type: 'tool_result', callId: 'call_2', content: [{ type: 'text', text: 'done' }] },
    ];
    const repaired = repairToolCallPairing(input);
    assert.equal(repaired.synthesized, 0, 'call_1 is discarded, NOT answered with an invented isError');
    assert.equal(repaired.orphans, 0, 'discarded pending calls are not orphans');
    assert.equal(repaired.duplicates, 0);
    assert.deepEqual(repaired.input, input, 'barrier and later turn pass through untouched');
  });

  it('validate: compaction passes on Responses, every cross-protocol dial refuses', () => {
    const req: CanonicalRequest = {
      model: 'm', stream: false, input: [{ type: 'compaction', id: 'c-1', payload: {} }],
    };
    assert.doesNotThrow(() => assertCanonicalRequestSupported(req, 'openai-responses'));
    for (const protocol of ['openai-chat', 'anthropic-messages', 'google-gemini', 'systemone']) {
      assert.throws(
        () => assertCanonicalRequestSupported(req, protocol),
        (err: unknown) => err instanceof IrUnsupportedError
          && /compaction/i.test(err.message)
          && String(err.message).includes('stay on Responses'),
        `${protocol} must refuse the opaque blob`,
      );
    }
  });

  it('legacy v2 log lines with an extension-slot compaction promote on read and truncate', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-resp-compaction-'));
    const file = path.join(dir, 'legacy.jsonl');
    const legacy = {
      v: 2, id: 'r-old', parent: null, sessionId: 'sess-c', model: 'm', createdAt: Date.now(),
      input: [
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'ancient' }] },
        { type: 'extension', protocol: 'openai-responses',
          payload: { type: 'compaction', id: 'c-9', encrypted_content: 'OLD', meta: 1 } },
      ],
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'a-ancient' }] }],
    };
    fs.writeFileSync(file, JSON.stringify(legacy) + '\n');

    const store = new RespStore();
    const stats = store.enablePersistence({ filePath: file });
    assert.equal(stats.loaded, 1);
    assert.equal(stats.malformed, 0);

    const rebuilt = store.buildInput('r-old');
    assert.ok(rebuilt);
    assert.deepEqual(rebuilt.input.map((item) => item.type), ['compaction', 'message']);
    const barrier = rebuilt.input[0];
    assert.deepEqual(barrier, {
      type: 'compaction', id: 'c-9', encrypted_content: 'OLD', payload: { meta: 1 },
    }, 'promoted first-class with verbatim residual payload; "ancient" truncated');
  });

  it('restores saved responses after restart and never retains a store:false turn', async () => {
    const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'responses-restart-')), 'responses-chain.jsonl');
    const model = { id: 'mock-c', upstreamModel: 'mock-c' } as ModelRegistration;
    try {
      __resetResponsesSurfaceForTests(log);
      const stored = responsesSurface.parse({ model: 'auto', input: 'kept for the next turn' });
      assert.ok(stored.request);
      responsesSurface.afterResult!(stubResult('mock-c', okResponse), stored.state);
      const ephemeral = responsesSurface.parse({ model: 'auto', input: 'ephemeral turn', store: false });
      assert.ok(ephemeral.request);
      assert.equal(canonicalToResponsesPayload(ephemeral.request, model).store, false);
      responsesSurface.afterResult!(stubResult('mock-c', okResponse), ephemeral.state);
      await flushResponsesRecoveryLog();
      assert.ok(!fs.readFileSync(log, 'utf8').includes('ephemeral turn'));

      __resetResponsesSurfaceForTests(log);
      const retained = responsesSurface.parse({
        model: 'auto', input: 'follow-up', previous_response_id: (stored.state as { respId: string }).respId,
      });
      assert.ok(retained.request);
      assert.equal(retained.request.input.length, 3);
      const missing = responsesSurface.parse({
        model: 'auto', input: 'follow-up', previous_response_id: (ephemeral.state as { respId: string }).respId,
      });
      assert.match(missing.error ?? '', /Unknown previous_response_id/);
    } finally {
      __resetResponsesSurfaceForTests();
    }
  });

  it('a first-class compaction node survives a persistence round-trip as-is', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-resp-compaction-'));
    const file = path.join(dir, 'chain.jsonl');
    const a = new RespStore();
    a.enablePersistence({ filePath: file });
    a.append({
      v: 3, id: 'r-new', parent: null, sessionId: 'sess-c', model: 'm', createdAt: Date.now(),
      input: [irCompaction({ x: 1 })],
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'a' }] }],
    });
    await a.flushPersistence();

    const b = new RespStore();
    assert.equal(b.enablePersistence({ filePath: file }).loaded, 1);
    const rebuilt = b.buildInput('r-new');
    assert.deepEqual(rebuilt?.input[0], {
      type: 'compaction', id: 'c-1', encrypted_content: 'EC', payload: { x: 1 },
    });
  });
});
