import { afterEach, describe, expect, it } from 'bun:test';
import { serve } from 'bun';
import type { RouterConfig, ProviderConfig } from '../../src/config/types.js';
import { anthropicRequestToIR } from '../../src/ir/adapters/anthropic-messages.js';
import { chatRequestToIR } from '../../src/ir/adapters/openai-chat.js';
import { responsesRequestToIR } from '../../src/ir/adapters/openai-responses.js';
import type { CanonicalRequest, InputItem } from '../../src/ir/types.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { CAVEMAN_PROMPTS } from '../../src/compression/caveman-prompts.js';

/**
 * A structural refusal is a verdict about the PAIR (candidate's dialed wire ×
 * this request shape), not a failed attempt — retrying it on the same candidate
 * cannot change the answer (ADR-0033 amendment).
 *
 * The pool must therefore:
 *  - stand a doomed candidate down WITHOUT spending a failover slot on it
 *    (a 3-member combo must not shrink to 2 attempts because a member's wire
 *    cannot carry the request), and
 *  - still answer with the real gate error when EVERY member refuses, naming the
 *    model and its declared protocols[] instead of a generic "no models".
 *
 * The skip is reported on `structuralSkips`, apart from `failoverPath`: nothing
 * was dialed on that member, so calling it a failover would be a lie the console
 * then repeats.
 */

const plainUser: InputItem = {
  type: 'message',
  role: 'user',
  content: [{ type: 'text', text: 'read the file' }],
};

const chatProvider: ProviderConfig = { name: 'chat', type: 'openai-chat', baseUrl: '', apiKey: 'sk-test' };

function makeConfig(chatBase: string): RouterConfig {
  return {
    port: 3000,
    host: '127.0.0.1',
    baselineModel: 'combo-mixed',
    fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
    circuitBreaker: { enabled: true, failureThreshold: 5 },
    retry: {
      enabled: true,
      inplace: { enabled: false, maxAttempts: 0, backoffMs: 1, jitterMs: 1 },
      failover: { enabled: true, maxAttempts: 3, tierCrossPolicy: 'allow_escalate' },
    },
    // `gem` declares ONLY the Gemini wire. Its capability table has no
    // request-level marker field (`cache: {}`), but ADR-0053 drops a breakpoint it
    // cannot place, so the structural-skip tests below separate on `strictTool`
    // (Gemini has no strict tool schemas) instead of on a cache marker.
    models: [
      { id: 'gem', provider: 'gem', upstreamModel: 'gem', tier: 'plus', priority: 1, isDefaultInTier: true, wire: 'google-gemini', pricing: { input: 1, cacheRead: 0.1, output: 2 } },
      { id: 'chat', provider: 'chat', upstreamModel: 'up-chat', tier: 'plus', priority: 2, wire: 'openai-chat', contextWindow: 4096, pricing: { input: 1, cacheRead: 0.1, output: 2 } },
    ],
    combos: [
      { id: 'combo-mixed', selection: 'priority', models: ['gem', 'chat'] },
      { id: 'combo-gem-only', selection: 'priority', models: ['gem'] },
    ],
    ...({} as Partial<RouterConfig>),
  } as RouterConfig;
}

/**
 * A tool DEFINITION that declares `strict: true`. Gemini's capability table says
 * `toolStrict: false` (no such field on its wire) while Chat carries it, so the
 * pair separates cleanly and durably.
 *
 * It used to be a cache breakpoint on a tool call. ADR-0053 changed that answer:
 * a wire that caches the stable prefix implicitly DROPS a marker it cannot
 * place, so the marker is no longer a refusal on Gemini — pinning the old shape
 * here would pin the defect. The drop ruling is asserted separately below.
 */
const strictTool = {
  type: 'function' as const,
  function: { name: 'read_file', parameters: { type: 'object', properties: {} }, strict: true },
};

/** A tool call carrying an Anthropic cache breakpoint (the Claude Code replay shape). */
const cachedToolCall: InputItem = {
  type: 'tool_call',
  id: 'call_1',
  name: 'Read',
  arguments: '{"path":"a.ts"}',
  cache: { type: 'ephemeral' },
} as InputItem;

function request(
  model: string,
  input: InputItem[] = [plainUser],
  extra: Partial<CanonicalRequest> = {},
): CanonicalRequest {
  return { model, stream: false, input, ...extra };
}

function boot(chatBase: string, chatFirst = false, compression?: RouterConfig['compression']) {
  const config = { ...makeConfig(chatBase), compression };
  if (chatFirst) config.combos![0]!.models.reverse();
  const providers: ProviderConfig[] = [
    { ...chatProvider, baseUrl: chatBase },
    // The Gemini provider is never dialed in these tests; it exists only so the
    // registry has an addressable provider for the declaring model.
    { name: 'gem', type: 'google-gemini', baseUrl: chatBase, apiKey: 'sk-test' },
  ];
  const registry = new ProviderRegistry(config, false, providers);
  return new PipelineOrchestrator(config, registry, new FinOpsTracker());
}

let server: ReturnType<typeof serve> | null = null;

afterEach(() => {
  server?.stop(true);
  server = null;
});

async function startChatUpstream(): Promise<{
  base: string;
  hits: () => number;
  bodies: () => Array<Record<string, any>>;
}> {
  let hits = 0;
  const bodies: Array<Record<string, any>> = [];
  const started = serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      hits++;
      bodies.push(await req.json().catch(() => ({})) as Record<string, any>);
      return Response.json({
        id: 'chatcmpl-skip',
        object: 'chat.completion',
        created: 1_700_000_000,
        model: 'up-chat',
        choices: [{ index: 0, message: { role: 'assistant', content: 'served' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      });
    },
  });
  server = started;
  return { base: `http://127.0.0.1:${started.port}/v1`, hits: () => hits, bodies: () => bodies };
}

async function startGemUpstream(): Promise<{ base: string; hits: () => number }> {
  let hits = 0;
  const started = serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      hits++;
      return Response.json({
        candidates: [{ content: { role: 'model', parts: [{ text: 'served' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 },
      });
    },
  });
  server = started;
  return { base: `http://127.0.0.1:${started.port}/v1beta`, hits: () => hits };
}

describe('structural skip — an unencodable candidate spends no attempt', () => {
  it('stands the Gemini member down and serves from the Chat member with ONE attempt', async () => {
    const upstream = await startChatUpstream();
    const orchestrator = boot(upstream.base);

    const result = await orchestrator.process(request('combo-mixed', [plainUser], { tools: [strictTool] }));

    expect(result.modelUsed).toBe('chat');
    // The skip spent no slot: the served candidate is attempt #1.
    expect(result.failoverAttempts).toBe(1);
    expect(result.failoverPath).toEqual(['chat']);
    // ...and it is reported, apart from failover, with the gate's own code.
    expect(result.structuralSkips?.map((s) => s.model)).toEqual(['gem']);
    expect(result.structuralSkips?.[0]?.code).toBe('tool_strict');
    expect(upstream.hits()).toBe(1);
    // The console reads the TRACE plane, not the HTTP result, so the skip has to
    // reach it or the operator can never learn why a chain member never served.
    const trace = orchestrator.getTraceTracker().getRecentTraces({ limit: 1 }).data[0];
    expect(trace.execution.structuralSkips?.map((s) => s.model)).toEqual(['gem']);
    // ...and it stays OUT of the failover story: nothing was dialed on that member.
    expect(trace.execution.failoverPath).toEqual(['chat']);
  });

  it('reports the real gate error — naming the model and its protocols — when every member refuses', async () => {
    const upstream = await startChatUpstream();
    const orchestrator = boot(upstream.base);

    const failure = await orchestrator.process(
      request('combo-gem-only', [plainUser], { tools: [strictTool] }),
    ).catch((err: Error) => err);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/strict function schemas/i);
    // The refusal names WHAT could not be encoded and on WHICH wire.
    expect((failure as Error).message).toMatch(/google-gemini/);
    // Nothing was dialed, so a refused-everywhere pool must not claim an attempt.
    expect(upstream.hits()).toBe(0);
  });

  it('serves the FIRST member when its wire only has to DROP a cache marker', async () => {
    // ADR-0053, end to end: the same cache-marked request that used to stand Gemini
    // down now reaches it. A stand-down here would cost the operator a chain member to
    // protect a breakpoint the wire satisfies implicitly — and, because the pool picks
    // by declaration order, it would silently move the session to another carrier.
    const upstream = await startGemUpstream();
    const orchestrator = boot(upstream.base);

    const result = await orchestrator.process(request('combo-mixed', [plainUser, cachedToolCall]));

    expect(result.structuralSkips).toBeUndefined();
    expect(result.modelUsed).toBe('gem');
    expect(upstream.hits()).toBe(1);
    const trace = orchestrator.getTraceTracker().getRecentTraces({ limit: 1 }).data[0];
    expect(trace.request.droppedCacheMarkers).toBe(1);
  });

  it('counts degraded tool-result media on the trace when a text-only tool slot serves the request', async () => {
    // ADR-0054 §4, end to end: the screenshot tool result is admitted by the gate
    // and the Gemini encoder replaces the image part with [image omitted] in band.
    // The count mirrors the encoder so the loss is measurable on the trace plane.
    const upstream = await startGemUpstream();
    const orchestrator = boot(upstream.base);
    const mediaResult: InputItem[] = [
      plainUser,
      { type: 'tool_call', id: 'call_1', name: 'take_screenshot', arguments: '{}' },
      {
        type: 'tool_result',
        callId: 'call_1',
        content: [
          { type: 'text', text: 'see attached' },
          { type: 'image', source: { kind: 'url', url: 'https://example.test/shot.png' } },
        ],
      },
    ];

    const result = await orchestrator.process(request('combo-mixed', mediaResult));

    expect(result.structuralSkips).toBeUndefined();
    expect(result.modelUsed).toBe('gem');
    expect(upstream.hits()).toBe(1);
    const trace = orchestrator.getTraceTracker().getRecentTraces({ limit: 1 }).data[0];
    expect(trace.request.degradedToolResultParts).toBe(1);
  });

  it('degrades Anthropic-protocol tool_result media on a Chat egress and counts it on the trace (ADR-0054 §4)', async () => {
    // The 2026-12-15 production path: a Claude-protocol client posts /v1/messages
    // with a tool_result carrying an image and a PDF; routing lands on a text-only
    // outbound wire (the chat member). Before the fix the chat encoder threw
    // `tool_result_content` (image) and the gate refused `file_part` (document),
    // surfacing as an Anthropic-shaped 400. Now the slot degrades in band and serves.
    const upstream = await startChatUpstream();
    const orchestrator = boot(upstream.base);
    const ir = anthropicRequestToIR({
      model: 'auto', max_tokens: 64,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'inspect the attachment' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'read_files', input: {} }] },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [
              { type: 'text', text: 'see attached' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
              { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } },
            ],
          }],
        },
      ],
    });

    const result = await orchestrator.process({ ...ir, model: 'chat' }, { wire: 'anthropic-messages' });

    expect(result.structuralSkips).toBeUndefined();
    expect(result.modelUsed).toBe('chat');
    expect(upstream.hits()).toBe(1);
    const toolMessage = upstream.bodies()[0]!.messages.find((m: { role: string }) => m.role === 'tool');
    expect(toolMessage).toMatchObject({
      tool_call_id: 'toolu_1',
      content: 'see attached\n\n[image omitted]\n\n[file omitted]',
    });
    const trace = orchestrator.getTraceTracker().getRecentTraces({ limit: 1 }).data[0];
    expect(trace.request.degradedToolResultParts).toBe(2);
  });

  it('serves a portable-Chat model after dropping builtin/custom tool definitions and records them', async () => {
    const upstream = await startChatUpstream();
    const orchestrator = boot(upstream.base);
    const requestBody = request('chat', [plainUser], {
      tools: [
        { type: 'function', function: { name: 'exec_command', parameters: { type: 'object', properties: {} } } },
        { type: 'custom', name: 'apply_patch', format: { type: 'text' } },
        { type: 'builtin', kind: 'web_search' },
      ],
      toolChoice: { type: 'required' },
    });

    const result = await orchestrator.process(requestBody);

    expect(result.structuralSkips).toBeUndefined();
    expect(result.modelUsed).toBe('chat');
    expect(upstream.hits()).toBe(1);
    expect(upstream.bodies()[0]!.tools).toEqual([
      { type: 'function', function: { name: 'exec_command', parameters: { type: 'object', properties: {} } } },
    ]);
    const trace = orchestrator.getTraceTracker().getRecentTraces({ limit: 1 }).data[0];
    expect(trace.request.droppedToolDefs).toBe(2);
    expect(trace.request.droppedTools).toEqual([
      { type: 'custom', name: 'apply_patch' },
      { type: 'builtin', name: 'web_search' },
    ]);
    const aggregate = orchestrator.getTraceTracker().getSessionAggregates(trace.sessionId);
    expect(aggregate.droppedToolDefs).toBe(2);
    expect(aggregate.droppedToolTurns).toBe(1);
    expect(aggregate.droppedTools).toEqual([
      { type: 'custom', name: 'apply_patch', count: 1 },
      { type: 'builtin', name: 'web_search', count: 1 },
    ]);
  });

  it('reports NO structural skip when the request is encodable on the dialed wire', async () => {
    const upstream = await startChatUpstream();
    const orchestrator = boot(upstream.base);

    const result = await orchestrator.process(request('combo-mixed', [plainUser]));

    // Nothing stood down: the field stays absent rather than an empty array, so
    // "no skips" and "never evaluated" cannot be confused on the trace.
    expect(result.structuralSkips).toBeUndefined();
    expect(result.modelUsed).toBe('gem');
    // The candidate really was dialed (the stub counted a request): the gate let
    // it through instead of silently standing it down.
    expect(upstream.hits()).toBe(1);
  });

  it('serves an OpenAI-shaped prompt_cache_key on an Anthropic-only model without leaking it upstream', async () => {
    // The 2026-12-25 production 400: `minimax-coding-plan/DeepSeek-Flash`
    // (declared protocols: anthropic-messages) refused `cache.key` for an
    // OpenAI-shaped client's `prompt_cache_key`. The key still names the gateway
    // session (OMP's only stable conversation id) but has no key-addressed cache
    // slot on Anthropic, so it must be dropped, counted, and absent from the
    // upstream body on both buffered and streaming paths.
    const bodies: Array<Record<string, unknown>> = [];
    server = serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const body = await req.json() as Record<string, unknown>;
        bodies.push(body);
        if (body.stream === true) {
          const frames: Array<[string, Record<string, unknown>]> = [
            ['message_start', { type: 'message_start', message: { id: 'msg_stream', model: 'anthropic-up', usage: { input_tokens: 3, output_tokens: 0 } } }],
            ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
            ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }],
            ['content_block_stop', { type: 'content_block_stop', index: 0 }],
            ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }],
            ['message_stop', { type: 'message_stop' }],
          ];
          const sse = frames.map(([event, payload]) =>
            `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`).join('');
          return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
        }
        return Response.json({
          id: 'msg_ok', type: 'message', role: 'assistant', model: 'anthropic-up',
          content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
          usage: { input_tokens: 3, output_tokens: 1 },
        });
      },
    });
    const base = 'http://127.0.0.1:' + server.port;
    const config = makeConfig(base);
    const model = {
      id: 'anth-only', provider: 'anth', upstreamModel: 'anthropic-up',
      wire: 'anthropic-messages' as const, tier: 'plus' as const, contextWindow: 4096,
    };
    config.models = [model];
    config.combos = [];
    const registry = new ProviderRegistry(config, false, [
      { name: 'anth', type: 'anthropic-messages', baseUrl: base, apiKey: 'test' },
    ]);
    const gateway = new PipelineOrchestrator(config, registry, new FinOpsTracker());

    const fromResponses = (stream: boolean) => responsesRequestToIR({
      model: 'auto',
      stream,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
      prompt_cache_key: 'omp_session_cache_1',
    });
    const fromChat = (stream: boolean) => chatRequestToIR({
      model: 'auto',
      stream,
      messages: [{ role: 'user', content: 'hello' }],
      prompt_cache_key: 'omp_session_cache_1',
    });

    for (const inbound of ['openai-responses', 'openai-chat'] as const) {
      for (const stream of [false, true]) {
        const ir = inbound === 'openai-responses' ? fromResponses(stream) : fromChat(stream);
        expect(ir.cache?.key).toBe('omp_session_cache_1');
        const result = await gateway.process({ ...ir, model: 'anth-only' }, { wire: inbound });
        expect(result.modelUsed).toBe('anth-only');
        expect(result.structuralSkips).toBeUndefined();
        const servedBody = bodies[bodies.length - 1]!;
        expect(servedBody).not.toHaveProperty('prompt_cache_key');
        expect(JSON.stringify(servedBody)).not.toContain('omp_session_cache_1');
        const trace = gateway.getTraceTracker().getRecentTraces({ limit: 1 }).data[0]!;
        expect(trace.sessionId).toBe('omp_session_cache_1');
        expect(trace.request.droppedCacheMarkers).toBe(1);
      }
    }
    expect(bodies).toHaveLength(4);
    const aggregate = gateway.getTraceTracker().getSessionAggregates('omp_session_cache_1');
    expect(aggregate.droppedCacheMarkers).toBe(4);
    expect(aggregate.droppedCacheTurns).toBe(4);
  });
});

it('keeps the upstream failure when only the remaining candidate refuses', async () => {
  let hits = 0;
  server = serve({
    hostname: '127.0.0.1', port: 0,
    fetch() {
      hits++;
      return Response.json({ error: { message: 'unavailable' } }, { status: 503 });
    },
  });
  const gateway = boot('http://127.0.0.1:' + server.port, true);
  const error = await gateway.process(request('combo-mixed', [plainUser], { tools: [strictTool] })).catch(e => e);
  expect(hits).toBe(1);
  expect(error.statusCode).toBe(503);
});

it('never calls the consuming breaker gate for an unencodable model', async () => {
  const upstream = await startChatUpstream();
  const gateway = boot(upstream.base);
  const manager = gateway.getCircuitBreakerManager();
  const original = manager.canExecuteScoped.bind(manager);
  const checked: string[] = [];
  manager.canExecuteScoped = (model, key) => {
    checked.push(model);
    return original(model, key);
  };
  await gateway.process(request('combo-mixed', [plainUser], { tools: [strictTool] }));
  expect(checked).toEqual(['chat']);
});

it('uses gateway compaction when Responses is routed to Chat', async () => {
  const oldText = 'ancient conversation detail '.repeat(350);
  const bodies: { messages: { role: string; content: string }[]; context_management?: unknown }[] = [];
  let sidecarCalls = 0;
  let sidecarMode: 'compress' | 'echo' | 'reorder' | 'fail' = 'compress';
  server = serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      const body = await req.json() as typeof bodies[number] & { config?: Record<string, unknown> };
      if (new URL(req.url).pathname.endsWith('/compress')) {
        sidecarCalls++;
        expect(Object.keys(body.config ?? {})).toEqual(['session_id']);
        expect(String(body.config?.session_id)).toMatch(/^[a-f0-9]{64}$/);
        expect(body.messages.some(message => message.content === oldText)).toBe(true);
        expect(body.messages.some(message => message.content === 'old tool output')).toBe(true);
        if (sidecarMode === 'fail') return new Response(null, { status: 503 });
        if (sidecarMode === 'echo') return Response.json({ messages: body.messages });
        const messages = body.messages.map(message => message.content === oldText
          ? { ...message, content: 'old facts retained' } : message);
        return Response.json({ messages: sidecarMode === 'reorder' ? messages.reverse() : messages });
      }
      bodies.push(body);
      return Response.json({
        id: 'chat_ok', model: 'up-chat', object: 'chat.completion', created: 1,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 1 },
      });
    },
  });
  const base = 'http://127.0.0.1:' + server.port;
  const gateway = boot(base, false, { headroom: { enabled: true, url: base } });
  const user = (text: string): InputItem => ({ type: 'message', role: 'user', content: [{ type: 'text', text }] });
  const input: InputItem[] = [
    user(oldText),
    { type: 'tool_call', id: 'call_old', name: 'read_file', arguments: '{"path":"a"}' },
    { type: 'tool_result', callId: 'call_old', content: [{ type: 'text', text: 'old tool output' }] },
    user('preserve recent'),
    { type: 'tool_call', id: 'call_recent', name: 'read_file', arguments: '{"path":"b"}' },
    { type: 'tool_result', callId: 'call_recent', content: [{ type: 'text', text: 'preserve tool output' }] },
    user('preserve latest'),
  ];
  const req = request('chat', input, {
    instructions: 'preserve policy',
    store: false,
    contextManagement: [{ type: 'compaction', compact_threshold: 1000 }],
  });
  await gateway.process(req, { wire: 'openai-responses' });
  expect(sidecarCalls).toBe(1);
  expect(bodies).toHaveLength(1);
  expect(bodies[0]!.context_management).toBeUndefined();
  expect(bodies[0]!.messages.filter(item => item.role !== 'assistant').map(item => item.content)).toEqual([
    'preserve policy', 'old facts retained', 'old tool output', 'preserve recent', 'preserve tool output', 'preserve latest',
  ]);
  expect(bodies[0]!.messages.filter(item => item.role === 'tool').map(item =>
    (item as { tool_call_id?: string }).tool_call_id)).toEqual(['call_old', 'call_recent']);
  expect(req.input).toEqual(input);

  for (const mode of ['echo', 'reorder', 'fail'] as const) {
    sidecarMode = mode;
    const fresh = boot(base, false, { headroom: { enabled: true, url: base + '?profile=' + mode } });
    await expect(fresh.process(req, { wire: 'openai-responses' })).rejects.toMatchObject({
      statusCode: 400, code: 'context_length_exceeded',
    });
  }
  const noSidecar = boot(base);
  await expect(noSidecar.process(req, { wire: 'openai-responses' })).rejects.toMatchObject({
    statusCode: 400, code: 'context_length_exceeded',
  });
  const opaque = { ...req, input: [{ type: 'compaction' as const, encrypted_content: 'opaque', payload: {} }, ...input] };
  await expect(gateway.process(opaque, { wire: 'openai-responses' })).rejects.toThrow(/compaction/i);
  expect(sidecarCalls).toBe(4);
  expect(bodies).toHaveLength(1);
  const short = { ...req, input: [user('already small')] };
  await noSidecar.process(short, { wire: 'openai-responses' });
  expect(bodies).toHaveLength(2);
  expect(sidecarCalls).toBe(4);
  sidecarMode = 'compress';
  await gateway.process(request('chat', input), { wire: 'openai-responses' });
  expect(bodies).toHaveLength(3);
  expect(sidecarCalls).toBe(5);
  for (const wire of ['openai-chat', 'anthropic-messages'] as const) {
    await gateway.process(request('chat', input), { wire });
  }
  expect(bodies).toHaveLength(5);
  expect(sidecarCalls).toBeGreaterThanOrEqual(5);
  const pinned = { ...short, responsesCompactionOrigin: { model: 'other', provider: 'other', upstreamModel: 'other' } };
  await expect(gateway.process(pinned, { wire: 'openai-responses' })).rejects.toThrow(/original Responses deployment/);
  expect(bodies).toHaveLength(5);
});

it('strips a Responses store:false before rendering onto a chat upstream', async () => {
  const bodies: Record<string, unknown>[] = [];
  server = serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      bodies.push(await req.json() as Record<string, unknown>);
      return Response.json({
        id: 'chat_ok', object: 'chat.completion', created: 1, model: 'up-chat',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 1 },
      });
    },
  });
  const gateway = boot('http://127.0.0.1:' + server.port);
  // No contextManagement here: nothing else would drop the field, so this pins
  // the orchestrator's own store handling for the Responses → chat hop.
  await gateway.process(request('chat', [plainUser], { store: false }), { wire: 'openai-responses' });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).not.toHaveProperty('store');
});

it('keeps the caveman suffix on instructions-only requests', async () => {
  const upstream = await startChatUpstream();
  const gateway = boot(upstream.base, false, { caveman: { enabled: true, level: 'full' } });
  await gateway.process(request('chat', [plainUser], { instructions: 'keep policy' }));
  expect(upstream.bodies()).toHaveLength(1);
  const leading = upstream.bodies()[0]!.messages[0];
  expect(typeof leading.content).toBe('string');
  expect(leading.content).toContain('keep policy');
  expect(leading.content).toContain(CAVEMAN_PROMPTS.full);
});

it('guards readable tool history across the supported chat ingress and egress matrix', async () => {
  const old = 'old transcript detail '.repeat(600);
  const sent: Array<{ wire: string; body: Record<string, unknown> }> = [];
  server = serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = await req.json() as { messages?: { name: string; role: string; content: string }[] };
      if (path.endsWith('/compress')) {
        return Response.json({
          messages: body.messages?.map(message => ({ ...message, content: 'compressed old context' })),
        });
      }
      if (path.endsWith('/chat/completions')) {
        sent.push({ wire: 'openai-chat', body });
        return Response.json({
          id: 'chat_ok', object: 'chat.completion', created: 1, model: 'up-chat',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 30, completion_tokens: 2 },
        });
      }
      if (path.endsWith('/responses')) {
        sent.push({ wire: 'openai-responses', body });
        return Response.json({
          id: 'resp_mock', object: 'response', status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
          usage: { input_tokens: 30, output_tokens: 2 },
        });
      }
      if (path.endsWith('/messages')) {
        sent.push({ wire: 'anthropic-messages', body });
        return Response.json({
          id: 'msg_ok', type: 'message', role: 'assistant', model: 'anthropic-up',
          content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
          usage: { input_tokens: 30, output_tokens: 2 },
        });
      }
      if (path.endsWith(':generateContent') || path.endsWith(':streamGenerateContent')) {
        sent.push({ wire: 'google-gemini', body });
        return Response.json({
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 2 },
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  const base = 'http://127.0.0.1:' + server.port;
  const provider = { name: 'anth', type: 'anthropic-messages' as const, baseUrl: base, apiKey: 'test' };
  const config = makeConfig(base);
  config.models.push(
    { id: 'anth', provider: 'anth', upstreamModel: 'anthropic-up', wire: 'anthropic-messages' },
    { id: 'resp', provider: 'resp', upstreamModel: 'responses-up', wire: 'openai-responses' },
  );
  for (const model of config.models) model.contextWindow = 4096;
  config.compression = { headroom: { enabled: true, url: base } };
  const registry = new ProviderRegistry(config, false, [
    provider, { ...chatProvider, baseUrl: base },
    { name: 'gem', type: 'google-gemini', baseUrl: base + '/v1beta', apiKey: 'test' },
    { name: 'resp', type: 'openai-responses', baseUrl: base, apiKey: 'test' },
  ]);
  const gateway = new PipelineOrchestrator(config, registry, new FinOpsTracker());
  const user = (text: string): InputItem => ({ type: 'message', role: 'user', content: [{ type: 'text', text }] });
  const toolCall: InputItem = { type: 'tool_call', id: 'call_retained', name: 'read_file', arguments: '{"path":"test.txt"}' };
  const history: InputItem[] = [
    user(old), user('recent request'), toolCall,
    { type: 'tool_result', callId: 'call_retained', content: [{ type: 'text', text: 'tool result stays exact' }] },
    user('follow up'),
  ];
  const targets = ['openai-chat', 'anthropic-messages', 'google-gemini', 'openai-responses'];
  for (const inbound of ['openai-chat', 'anthropic-messages', 'openai-responses'] as const) {
    for (const model of ['chat', 'anth', 'gem', 'resp']) {
      const result = await gateway.process(request(model, history, { instructions: 'original instructions' }), { wire: inbound });
      expect(result.modelUsed).toBe(model);
      expect(result.response?.usage?.inputTokens).toBe(30);
    }
  }
  expect(sent.map(entry => entry.wire)).toEqual([...targets, ...targets, ...targets]);
  for (const entry of sent) {
    const payload = JSON.stringify(entry.body);
    expect(payload).toContain('original instructions');
    expect(payload).toContain('compressed old context');
    expect(payload).toContain('tool result stays exact');
    expect(payload).not.toContain('context_management');
    expect(payload).not.toContain(old);
    const slots: Record<string, [string, string]> = {
      'openai-chat': ['tool_calls', '"role":"tool"'],
      'openai-responses': ['"type":"function_call"', '"type":"function_call_output"'],
      'anthropic-messages': ['tool_use', 'tool_result'],
      'google-gemini': ['functionCall', 'functionResponse'],
    };
    const [call, reply] = slots[entry.wire]!;
    const callAt = payload.indexOf(call);
    const resultAt = payload.indexOf(reply);
    expect(callAt).toBeGreaterThan(0);
    expect(resultAt).toBeGreaterThan(callAt);
  }
});

it('pins encrypted Responses replay to its issuing deployment and credential', async () => {
  const authorizations: (string | null)[] = [];
  server = serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      authorizations.push(req.headers.get('authorization'));
      return Response.json({
        id: 'resp_mock', object: 'response', status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: { input_tokens: 10, output_tokens: 1 },
      });
    },
  });
  const base = 'http://127.0.0.1:' + server.port;
  const config = makeConfig(base);
  const model = { id: 'responses-only', provider: 'resp', upstreamModel: 'deployment', wire: 'openai-responses' as const, tier: 'plus' as const };
  config.models = [model];
  config.combos = [];
  const registry = new ProviderRegistry(config, false, [
    { name: 'resp', type: 'openai-responses', baseUrl: base, apiKey: 'test-original' },
  ]);
  const gateway = new PipelineOrchestrator(config, registry, new FinOpsTracker());
  const origin = {
    model: model.id, provider: model.provider, upstreamModel: model.upstreamModel,
    endpointFingerprint: registry.compactionEndpointFingerprint(model),
    credentialFingerprint: registry.compactionCredentialFingerprint(model.provider),
  };
  const input: InputItem[] = [{ type: 'compaction', encrypted_content: 'synthetic-opaque', payload: {} }, plainUser];
  const run = (patch: Partial<typeof origin>) =>
    gateway.process(request('auto', input, { responsesCompactionOrigin: { ...origin, ...patch } }), { wire: 'openai-responses' });
  const result = await run({});
  expect(result.modelUsed).toBe(model.id);
  expect(result.responsesCompactionOrigin).toEqual(origin);
  expect(authorizations).toEqual(['Bearer test-original']);
  await expect(run({ endpointFingerprint: 'changed-deployment' })).rejects.toThrow(/original Responses deployment/);
  await expect(run({ credentialFingerprint: 'rotated-credential' })).rejects.toThrow(/original credential/);
  expect(authorizations).toHaveLength(1);
});
