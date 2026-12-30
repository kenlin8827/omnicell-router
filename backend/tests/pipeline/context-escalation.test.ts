import { afterEach, describe, expect, it } from 'bun:test';
import { serve } from 'bun';
import type { ProviderConfig, RouterConfig } from '../../src/config/types.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { processIR } from '../helpers/ir.js';
import type { ChatCompletionRequest } from '../../src/types/openai.js';

let stopUpstream: (() => void) | null = null;

afterEach(() => {
  stopUpstream?.();
  stopUpstream = null;
});

type LiteBehavior = 'ok' | 'context_error';

async function startUpstream(liteBehavior: LiteBehavior): Promise<{
  base: string;
  liteCalls: () => number;
  plusCalls: () => number;
}> {
  let liteCalls = 0;
  let plusCalls = 0;
  const started = serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const body = await req.json().catch(() => ({})) as { model?: string };
      if (body.model === 'up-lite') {
        liteCalls++;
        if (liteBehavior === 'context_error') {
          return Response.json({
            error: {
              message: "This model's maximum context length is 128000 tokens. context_length_exceeded",
              type: 'invalid_request_error',
              code: 'context_length_exceeded',
            },
          }, { status: 400 });
        }
      } else {
        plusCalls++;
      }
      return Response.json({
        id: 'chatcmpl-context',
        object: 'chat.completion',
        created: 1_700_000_000,
        model: body.model ?? 'up-plus',
        choices: [{ index: 0, message: { role: 'assistant', content: 'served' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      });
    },
  });
  stopUpstream = () => started.stop(true);
  return {
    base: `http://127.0.0.1:${started.port}/v1`,
    liteCalls: () => liteCalls,
    plusCalls: () => plusCalls,
  };
}

function makeOrchestrator(
  base: string,
  opts: {
    mode?: 'smart' | 'cost';
    costEscalation?: 'to_fallback_tier' | 'never';
    liteWindow?: number;
  } = {},
): PipelineOrchestrator {
  const config: RouterConfig = {
    port: 3000,
    host: '127.0.0.1',
    baselineModel: 'auto',
    ...(opts.mode || opts.costEscalation
      ? {
          routing: {
            ...(opts.mode ? { mode: opts.mode } : {}),
            ...(opts.costEscalation ? { costEscalation: opts.costEscalation } : {}),
          },
        }
      : {}),
    fallback: { enabled: true, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
    circuitBreaker: { enabled: true, failureThreshold: 5 },
    retry: {
      enabled: true,
      inplace: { enabled: false, maxAttempts: 0, backoffMs: 1, jitterMs: 1 },
      failover: { enabled: true, tierCrossPolicy: 'allow_escalate' },
    },
    models: [
      {
        id: 'p/lite',
        provider: 'p',
        upstreamModel: 'up-lite',
        tier: 'lite',
        priority: 1,
        isDefaultInTier: true,
        wire: 'openai-chat',
        contextWindow: opts.liteWindow ?? 128_000,
        pricing: { input: 0.2, cacheRead: 0.02, output: 0.4 },
      },
      {
        id: 'p/plus',
        provider: 'p',
        upstreamModel: 'up-plus',
        tier: 'plus',
        priority: 1,
        isDefaultInTier: true,
        wire: 'openai-chat',
        contextWindow: 200_000,
        pricing: { input: 3, cacheRead: 0.3, output: 15 },
      },
    ],
    tiers: {
      lite: { selection: 'priority', members: [{ pattern: 'p/lite', exact: true }] },
      plus: { selection: 'priority', members: [{ pattern: 'p/plus', exact: true }] },
    },
  };
  const providers: ProviderConfig[] = [
    { name: 'p', type: 'openai-chat', baseUrl: base, apiKey: 'sk-test' },
  ];
  const registry = new ProviderRegistry(config, false, providers);
  registry.setAutoRefreshMembers(false);
  return new PipelineOrchestrator(config, registry, new FinOpsTracker());
}

function runAuto(orchestrator: PipelineOrchestrator, extra: Record<string, unknown> = {}) {
  const request: ChatCompletionRequest & Record<string, unknown> = {
    model: 'auto',
    messages: [{ role: 'user', content: 'hello' }],
    ...extra,
  };
  return processIR(orchestrator, request);
}

describe('auto 200K lite overflow escalation (ADR-0041 / ADR-0001)', () => {
  it('keeps cost-mode auto on lite for a request that fits', async () => {
    const upstream = await startUpstream('ok');
    const orchestrator = makeOrchestrator(upstream.base, { mode: 'cost' });
    const result = await runAuto(orchestrator);
    expect(result.tierUsed).toBe('lite');
    expect(result.modelUsed).toBe('p/lite');
    expect(upstream.liteCalls()).toBe(1);
    expect(upstream.plusCalls()).toBe(0);
  });

  it('skips a lite model whose gateway context budget cannot fit and serves plus', async () => {
    const upstream = await startUpstream('ok');
    const orchestrator = makeOrchestrator(upstream.base, { mode: 'cost', liteWindow: 1_000 });
    const result = await runAuto(orchestrator, {
      messages: [{ role: 'user', content: 'word '.repeat(1_000) }],
    });
    expect(result.tierUsed).toBe('plus');
    expect(result.modelUsed).toBe('p/plus');
    expect(upstream.liteCalls()).toBe(0);
    expect(upstream.plusCalls()).toBe(1);
    const skip = result.structuralSkips?.find((entry) => entry.model === 'p/lite');
    expect(skip?.code).toBe('context_length_exceeded');
  });

  it('escalates an upstream context-length 400 from lite to plus', async () => {
    const upstream = await startUpstream('context_error');
    const orchestrator = makeOrchestrator(upstream.base, { mode: 'cost' });
    const result = await runAuto(orchestrator);
    expect(result.tierUsed).toBe('plus');
    expect(result.modelUsed).toBe('p/plus');
    expect(upstream.liteCalls()).toBe(1);
    expect(upstream.plusCalls()).toBe(1);
    const skip = result.structuralSkips?.find((entry) => entry.model === 'p/lite');
    expect(skip?.code).toBe('context_length_exceeded');
  });

  it('respects costEscalation: never as a hard lite pin', async () => {
    const upstream = await startUpstream('context_error');
    const orchestrator = makeOrchestrator(upstream.base, {
      mode: 'cost',
      costEscalation: 'never',
    });
    await expect(runAuto(orchestrator)).rejects.toThrow();
    expect(upstream.liteCalls()).toBe(1);
    expect(upstream.plusCalls()).toBe(0);
  });

  it('never substitutes an explicit concrete model', async () => {
    const upstream = await startUpstream('context_error');
    const orchestrator = makeOrchestrator(upstream.base, { mode: 'cost' });
    const explicitRequest: ChatCompletionRequest & Record<string, unknown> = {
      model: 'p/lite',
      messages: [{ role: 'user', content: 'hello' }],
    };
    await expect(processIR(orchestrator, explicitRequest)).rejects.toThrow();
    expect(upstream.liteCalls()).toBe(1);
    expect(upstream.plusCalls()).toBe(0);
  });

  it('never substitutes a client forceTier pin', async () => {
    const upstream = await startUpstream('context_error');
    const orchestrator = makeOrchestrator(upstream.base, { mode: 'cost' });
    await expect(runAuto(orchestrator, {
      router_options: { force_tier: 'lite' },
    })).rejects.toThrow();
    expect(upstream.liteCalls()).toBe(1);
    expect(upstream.plusCalls()).toBe(0);
  });
});
