import { afterEach, describe, expect, it } from 'bun:test';
import { serve } from 'bun';
import type { RouterConfig, ProviderConfig } from '../../src/config/types.js';
import type { CanonicalRequest, InputItem } from '../../src/ir/types.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';

/**
 * A client speaks for its own model row: Antigravity asks 256K output tokens
 * for a gateway alias while the physical model this route lands on caps at
 * 131K, and the upstream rejects the entire turn with 400 rather than serving
 * a shorter answer. The candidate's declared `limit.output` (`maxOutputTokens`
 * on the registration) caps the ask; an undeclared limit leaves the request
 * byte-identical.
 */

const plainUser: InputItem = {
  type: 'message',
  role: 'user',
  content: [{ type: 'text', text: 'hello' }],
};

const provider: ProviderConfig = { name: 'chat', type: 'openai-chat', baseUrl: '', apiKey: 'sk-test' };

function makeConfig(base: string): RouterConfig {
  return {
    port: 3000,
    host: '127.0.0.1',
    baselineModel: 'clipped',
    fallback: { enabled: false, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
    circuitBreaker: { enabled: true, failureThreshold: 5 },
    retry: {
      enabled: true,
      inplace: { enabled: false, maxAttempts: 0, backoffMs: 1, jitterMs: 1 },
      failover: { enabled: true, maxAttempts: 3, tierCrossPolicy: 'allow_escalate' },
    },
    models: [
      { id: 'clipped', provider: 'chat', upstreamModel: 'up-clipped', tier: 'plus', priority: 1, isDefaultInTier: true, wire: 'openai-chat', maxOutputTokens: 131072 },
      { id: 'uncapped', provider: 'chat', upstreamModel: 'up-uncapped', tier: 'plus', priority: 2, wire: 'openai-chat' },
      { id: 'body-clipped', provider: 'chat', upstreamModel: 'up-body-clipped', tier: 'pro', priority: 1, wire: 'openai-chat', maxOutputTokens: 131072, body: { max_tokens: 262144 } },
    ],
    combos: [],
    ...({} as Partial<RouterConfig>),
  } as RouterConfig;
}

function request(model: string, maxOutputTokens: number): CanonicalRequest {
  return { model, stream: false, input: [plainUser], generation: { maxOutputTokens } };
}

function boot(base: string): PipelineOrchestrator {
  const config = makeConfig(base);
  const registry = new ProviderRegistry(config, false, [{ ...provider, baseUrl: base }]);
  return new PipelineOrchestrator(config, registry, new FinOpsTracker());
}

let server: ReturnType<typeof serve> | null = null;
afterEach(() => {
  server?.stop(true);
  server = null;
});

async function startUpstream(): Promise<{ base: string; bodies: () => Array<Record<string, any>> }> {
  const bodies: Array<Record<string, any>> = [];
  const started = serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      bodies.push(await req.json().catch(() => ({})) as Record<string, any>);
      return Response.json({
        id: 'chatcmpl-clamp',
        object: 'chat.completion',
        created: 1_700_000_000,
        model: 'up-clipped',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      });
    },
  });
  server = started;
  return { base: `http://127.0.0.1:${started.port}/v1`, bodies: () => bodies };
}

describe('max output tokens — clamped to the candidate model catalog limit', () => {
  it('clamps an oversized ask to the model maxOutputTokens and records it on the trace', async () => {
    const upstream = await startUpstream();
    const orchestrator = boot(upstream.base);
    await orchestrator.process(request('clipped', 262144));
    expect(upstream.bodies()[0]?.max_tokens).toBe(131072);
    const trace = orchestrator.getTraceTracker().getRecentTraces({ limit: 1 }).data[0];
    expect(trace?.request.maxOutputTokensClamped).toEqual({ requested: 262144, applied: 131072 });
  });

  it('does not record a clamp when the ask fits or the model declares no limit', async () => {
    const upstream = await startUpstream();
    const orchestrator = boot(upstream.base);
    await orchestrator.process(request('clipped', 4096));
    await orchestrator.process(request('uncapped', 262144));
    const traces = orchestrator.getTraceTracker().getRecentTraces({ limit: 2 }).data;
    expect(traces.every((t) => t.request.maxOutputTokensClamped === undefined)).toBe(true);
  });

  it('clamps an operator body override so extra body cannot reopen the limit', async () => {
    const upstream = await startUpstream();
    await boot(upstream.base).process(request('body-clipped', 1000));
    expect(upstream.bodies()[0]?.max_tokens).toBe(131072);
  });

  it('clamps direct registry executions that bypass the candidate loop (SystemOne)', async () => {
    const upstream = await startUpstream();
    const config = makeConfig(upstream.base);
    const registry = new ProviderRegistry(config, false, [{ ...provider, baseUrl: upstream.base }]);
    await registry.execute(
      request('clipped', 262144),
      config.models![0]!,
      undefined,
      undefined,
      undefined,
      undefined,
      'systemone',
    );
    expect(upstream.bodies()[0]?.max_tokens).toBe(131072);
  });

  it('reports the Anthropic thinking budget fit on the trace and keeps the wire inside the cap', async () => {
    const bodies: Array<Record<string, any>> = [];
    const started = serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        bodies.push(await req.json().catch(() => ({})) as Record<string, any>);
        return Response.json({
          id: 'msg_clamp',
          type: 'message',
          role: 'assistant',
          model: 'up-anth',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 5, output_tokens: 1 },
        });
      },
    });
    server = started;
    const base = `http://127.0.0.1:${started.port}`;
    const config = makeConfig(base);
    config.models!.push({
      id: 'anth', provider: 'anth', upstreamModel: 'up-anth', tier: 'plus',
      wire: 'anthropic-messages', maxOutputTokens: 8192,
      supportedReasoningEfforts: ['low', 'high', 'max'],
    });
    const registry = new ProviderRegistry(config, false, [
      { ...provider, baseUrl: `${base}/v1` },
      { name: 'anth', type: 'anthropic-messages', baseUrl: base, apiKey: 'sk-test' },
    ]);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const ask = request('anth', 262144);
    ask.reasoning = { effort: 'high' };
    await orchestrator.process(ask);
    expect(bodies[0]?.max_tokens).toBe(8192);
    expect(bodies[0]?.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 - 1024 });
    const trace = orchestrator.getTraceTracker().getRecentTraces({ limit: 1 }).data[0];
    expect(trace?.request.maxOutputTokensClamped).toEqual({ requested: 262144, applied: 8192 });
    expect(trace?.request.thinkingBudgetAdjusted).toEqual({
      requested: 16384, applied: 8192 - 1024, dropped: false,
    });
  });

  it('uses the model output cap on Anthropic when the client omits max_tokens', async () => {
    const bodies: Array<Record<string, any>> = [];
    const started = serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        bodies.push(await req.json().catch(() => ({})) as Record<string, any>);
        return Response.json({
          id: 'msg_omit',
          type: 'message',
          role: 'assistant',
          model: 'up-anth',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 5, output_tokens: 1 },
        });
      },
    });
    server = started;
    const base = `http://127.0.0.1:${started.port}`;
    const config = makeConfig(base);
    config.models!.push({
      id: 'anth-omit', provider: 'anth', upstreamModel: 'up-anth', tier: 'plus',
      wire: 'anthropic-messages', maxOutputTokens: 393216,
    });
    const registry = new ProviderRegistry(config, false, [
      { ...provider, baseUrl: `${base}/v1` },
      { name: 'anth', type: 'anthropic-messages', baseUrl: base, apiKey: 'sk-test' },
    ]);
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    await orchestrator.process({ model: 'anth-omit', stream: false, input: [plainUser] });
    expect(bodies[0]?.max_tokens).toBe(393216);
    const trace = orchestrator.getTraceTracker().getRecentTraces({ limit: 1 }).data[0];
    expect(trace?.request.maxOutputTokensClamped).toBeUndefined();
  });

  it('leaves an ask within the limit untouched', async () => {
    const upstream = await startUpstream();
    await boot(upstream.base).process(request('clipped', 4096));
    expect(upstream.bodies()[0]?.max_tokens).toBe(4096);
  });

  it('leaves a model with no declared limit untouched', async () => {
    const upstream = await startUpstream();
    await boot(upstream.base).process(request('uncapped', 262144));
    expect(upstream.bodies()[0]?.max_tokens).toBe(262144);
  });
});
