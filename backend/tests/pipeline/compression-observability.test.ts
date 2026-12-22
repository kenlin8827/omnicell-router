import { describe, expect, it } from 'bun:test';
import { loadConfig } from '../../src/config/index.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { chatRequestToIR } from '../../src/ir/adapters/openai-chat.js';
import { responseIR } from '../helpers/ir.js';
import type { CompressionConfig, ModelRegistration, RouterConfig } from '../../src/config/types.js';
import type { LLMProvider } from '../../src/providers/base.js';
import type { CanonicalRequest, InputItem } from '../../src/ir/types.js';

const CHAT_MODEL: ModelRegistration = {
  id: 'p/chat',
  provider: 'p',
  upstreamModel: 'chat-upstream',
  tier: 'plus',
  isDefaultInTier: true,
  wire: 'openai-chat',
  contextWindow: 1_000_000,
  pricing: { input: 1, output: 2, cacheRead: 0.1 },
};

const LONG_GIT_STATUS = 'On branch main\nChanges not staged for commit:\n  modified:   a.ts\n'.repeat(40);

function makeHarness(compression: CompressionConfig) {
  const base = loadConfig();
  const config = {
    ...base,
    models: [],
    combos: [],
    compression,
    session: { enabled: true, strategy: 'monotonic', ttlSeconds: 3600, maxSessions: 100 },
    retry: {
      ...(base.retry ?? {}),
      enabled: false,
      inplace: { ...(base.retry?.inplace ?? {}), enabled: false, maxAttempts: 0, backoffMs: 1, jitterMs: 1 },
      failover: { ...(base.retry?.failover ?? {}), enabled: false, maxAttempts: 1 },
    },
    circuitBreaker: { ...(base.circuitBreaker ?? {}), enabled: false },
  } as unknown as RouterConfig;
  const registry = new ProviderRegistry(config, false);
  registry.setAutoRefreshMembers(false);
  const provider: LLMProvider = {
    name: 'p',
    async createCompletion() {
      return responseIR('ok', { model: 'chat-upstream' });
    },
  };
  registry.registerProvider('p', provider, []);
  registry.registerModel(CHAT_MODEL, true);
  const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
  return { orchestrator };
}

function toolLoopRequest(): CanonicalRequest {
  const input: InputItem[] = [
    { type: 'message', role: 'user', content: [{ type: 'text', text: 'check status' }] },
    { type: 'tool_call', id: 'c1', callId: 'c1', name: 'shell', arguments: '{"cmd":"git status"}' },
    { type: 'tool_result', callId: 'c1', content: [{ type: 'text', text: LONG_GIT_STATUS }] },
    { type: 'message', role: 'user', content: [{ type: 'text', text: 'next' }] },
  ];
  return { model: CHAT_MODEL.id, stream: false, input };
}

function lastTrace(orchestrator: PipelineOrchestrator) {
  return orchestrator.getTraceTracker().getRecentTraces({ limit: 1 }).data[0]!;
}

describe('compression observability', () => {
  it('stamps rtk and caveman outcomes on the trace and session aggregate', async () => {
    const { orchestrator } = makeHarness({
      rtk: { enabled: true },
      caveman: { enabled: true, level: 'full' },
    });
    await orchestrator.process(toolLoopRequest(), {
      wire: 'openai-chat',
      headers: { 'x-session-id': 'sess_compression_trace_rtk' },
    });
    const trace = lastTrace(orchestrator);
    const compression = trace.request.compression;
    expect(compression?.rtk).toMatchObject({ hits: 1, kinds: ['git-status'] });
    expect(compression?.rtk!.bytesBefore).toBeGreaterThan(compression?.rtk!.bytesAfter ?? 0);
    expect(compression?.rtk!.bytesAfter).toBeGreaterThan(0);
    expect(compression?.caveman).toEqual({ level: 'full' });

    const aggregate = orchestrator.getTraceTracker().getSessionAggregates(trace.sessionId);
    expect(aggregate.compression).toMatchObject({
      turns: 1,
      rtkTurns: 1,
      rtkSavedBytes: compression!.rtk!.bytesBefore - compression!.rtk!.bytesAfter,
      headroomTurns: 0,
      headroomSavedTokens: 0,
      headroomReplayedTurns: 0,
      skippedTurns: 0,
      skippedReasons: [],
      cavemanTurns: 1,
    });
  });

  it('stamps headroom savings and session replay on the trace and session aggregate', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const body = await req.json() as { messages: Array<{ role: string; content: string }> };
        return Response.json({
          messages: body.messages.map((message, index) =>
            index === 0 && typeof message.content === 'string'
              ? { ...message, content: '[HR] old history' }
              : message),
          tokens_before: 20,
          tokens_after: 12,
          tokens_saved: 8,
          compression_ratio: 0.6,
          session: { cached_prefix_replayed: true },
        });
      },
    });
    try {
      const { orchestrator } = makeHarness({
        headroom: { enabled: true, url: `http://127.0.0.1:${server.port}`, timeoutMs: 1000 },
      });
      const request = chatRequestToIR({
        model: CHAT_MODEL.id,
        stream: false,
        messages: [
          { role: 'user', content: 'old user turn' },
          { role: 'assistant', content: 'old assistant turn' },
          { role: 'user', content: 'recent user turn' },
          { role: 'user', content: 'latest user turn' },
        ],
      });
      await orchestrator.process(request, {
        wire: 'openai-chat',
        headers: { 'x-session-id': 'sess_compression_trace_headroom' },
      });
      const trace = lastTrace(orchestrator);
      expect(trace.request.compression?.headroom).toEqual({
        tokensBefore: 20,
        tokensAfter: 12,
        tokensSaved: 8,
        sessionReplayed: true,
      });
      const aggregate = orchestrator.getTraceTracker().getSessionAggregates(trace.sessionId);
      expect(aggregate.compression).toMatchObject({
        turns: 1,
        headroomTurns: 1,
        headroomSavedTokens: 8,
        headroomReplayedTurns: 1,
        skippedTurns: 0,
      });
    } finally {
      server.stop(true);
    }
  });

  it('records a fail-open headroom skip reason and groups legacy and legacy-like traces', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('down', { status: 503 }),
    });
    try {
      const { orchestrator } = makeHarness({
        headroom: { enabled: true, url: `http://127.0.0.1:${server.port}`, timeoutMs: 1000 },
      });
      const request = chatRequestToIR({
        model: CHAT_MODEL.id,
        stream: false,
        messages: [
          { role: 'user', content: 'old user turn' },
          { role: 'assistant', content: 'old assistant turn' },
          { role: 'user', content: 'recent user turn' },
          { role: 'user', content: 'latest user turn' },
        ],
      });
      await orchestrator.process(request, {
        wire: 'openai-chat',
        headers: { 'x-session-id': 'sess_compression_trace_skip' },
      });
      const trace = lastTrace(orchestrator);
      expect(trace.request.compression?.headroom).toBeUndefined();
      expect(trace.request.compression?.headroomSkippedReason).toBe('http 503');

      const tracker = orchestrator.getTraceTracker();
      const sessionId = 'sess_compression_trace_aggregate';
      const legacy = structuredClone(trace);
      delete legacy.request.compression;
      tracker.record({ ...trace, id: 'compression_legacy', requestId: 'compression_legacy', sessionId, request: legacy.request } as never);
      tracker.record({
        ...trace,
        id: 'compression_skip_1',
        requestId: 'compression_skip_1',
        sessionId,
        request: {
          ...trace.request,
          compression: { headroomSkippedReason: trace.request.compression!.headroomSkippedReason },
        },
      } as never);
      tracker.record({
        ...trace,
        id: 'compression_skip_2',
        requestId: 'compression_skip_2',
        sessionId,
        request: {
          ...trace.request,
          compression: { rtk: { bytesBefore: 100, bytesAfter: 40, hits: 1, kinds: ['git-status'] } },
        },
      } as never);
      const aggregate = tracker.getSessionAggregates(sessionId);
      expect(aggregate.compression).toEqual({
        turns: 2,
        rtkTurns: 1,
        rtkSavedBytes: 60,
        headroomTurns: 0,
        headroomSavedTokens: 0,
        headroomReplayedTurns: 0,
        skippedTurns: 1,
        skippedReasons: [{ reason: trace.request.compression!.headroomSkippedReason!, count: 1 }],
        cavemanTurns: 0,
      });
    } finally {
      server.stop(true);
    }
  });
});
