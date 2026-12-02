import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { RouterConfig } from '../../src/config/types.js';
import { ChatCompletionRequest } from '../../src/types/openai.js';
import type { ReasoningEffort } from '../../src/types/router.js';
import { injectWarnThrottle } from '../../src/observability/warn-throttle.js';
import { processIR } from '../helpers/ir.js';

// ---------------------------------------------------------------------------
// End-to-end: orchestrator really rewires the request when the pool can't
// serve the requested effort, and the response carries the truth.
// ---------------------------------------------------------------------------

function configWithEffortTiers(
  models: Array<{
    id: string;
    tier: 'lite' | 'plus' | 'pro' | 'ultra';
    supportedReasoningEfforts?: readonly ReasoningEffort[];
    supportsReasoningEffort?: boolean;
    reasoningDisableable?: boolean;
    effortMap?: Partial<Record<ReasoningEffort, ReasoningEffort>>;
  }>
): RouterConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    baselineModel: 'mock-lite',
    fallback: { enabled: false, maxRetries: 0, escalateTier: 'plus', injectErrorContext: false },
    models: models.map((m) => ({
      id: m.id,
      provider: 'mock',
      upstreamModel: m.id,
      tier: m.tier,
      pricing: { input: 1, output: 2, cacheRead: 0.5 },
      supportedReasoningEfforts: m.supportedReasoningEfforts,
      ...(m.supportsReasoningEffort !== undefined ? { supportsReasoningEffort: m.supportsReasoningEffort } : {}),
      ...(m.reasoningDisableable !== undefined ? { reasoningDisableable: m.reasoningDisableable } : {}),
      ...(m.effortMap !== undefined ? { effortMap: m.effortMap } : {}),
      wire: 'openai-chat',
    })),
  };
}

describe('End-to-End: orchestrator surfaces the resolved thinking effort', () => {
  it('client asked xhigh, served high → header fields + ExecutionResult reflect the downgrade', async () => {
    // pro tier only has [high] → no perfect xhigh match → downgrade to high
    const cfg = configWithEffortTiers([
      { id: 'pro-only-high', tier: 'pro', supportedReasoningEfforts: ['high'] },
    ]);
    const reg = new ProviderRegistry(cfg, true);
    const orch = new PipelineOrchestrator(cfg, reg, new FinOpsTracker());

    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'explain something hard' }],
      reasoning_effort: 'xhigh',
    };
    const result = await processIR(orch, req);
    assert.strictEqual(result.requestedEffort, 'xhigh');
    assert.strictEqual(result.actualEffort, 'high', 'must downgrade to the only supported level');
    assert.strictEqual(result.reasoningDegraded, true);
  });

  it('ExecutionResult.actualEffort mirrors what the upstream payload builder will see', async () => {
    // The contract that provider builders depend on: orchestrator writes the
    // resolved effort back into the request so the upstream sees the truth
    // (not the original client ask). Verify via the registry's mock-mode
    // round-trip: the served model and its supported effort are reported
    // back through `modelUsed` and `actualEffort`.
    const cfg = configWithEffortTiers([
      { id: 'plus-only-medium', tier: 'plus', supportedReasoningEfforts: ['medium'] },
    ]);
    const reg = new ProviderRegistry(cfg, true);
    const orch = new PipelineOrchestrator(cfg, reg, new FinOpsTracker());

    const result = await processIR(orch, {
      model: 'auto',
      messages: [{ role: 'user', content: 'plan a trip' }],
      reasoning_effort: 'high',
    } as ChatCompletionRequest);
    assert.strictEqual(result.actualEffort, 'medium');
    assert.strictEqual(result.reasoningDegraded, true);
    assert.strictEqual(result.modelUsed, 'plus-only-medium');
  });

  it('omitted reasoning_effort field → ExecutionResult leaves requestedEffort/actualEffort undefined', async () => {
    // `reasoning_effort` is omitted entirely. The gateway must not
    // synthesize `'none'` (which is the explicit "do not think" tier, NOT
    // a default for an absent field). Both observability fields stay
    // `undefined` to faithfully record "the client didn't ask".
    const cfg = configWithEffortTiers([
      { id: 'pro', tier: 'pro', supportedReasoningEfforts: ['high'] },
    ]);
    const reg = new ProviderRegistry(cfg, true);
    const orch = new PipelineOrchestrator(cfg, reg, new FinOpsTracker());
    const result = await processIR(orch, {
      model: 'auto',
      messages: [{ role: 'user', content: 'hi' }],
    } as ChatCompletionRequest);
    assert.strictEqual(result.requestedEffort, undefined);
    assert.strictEqual(result.actualEffort, undefined);
    assert.strictEqual(result.reasoningDegraded, false);
  });

  it('explicit reasoning_effort: "none" → ExecutionResult records the client choice', async () => {
    // `'none'` IS a real effort value meaning "do not think" — the client
    // picked it on purpose. The orchestrator must surface that explicitly
    // in `requestedEffort` and `actualEffort` (and not collapse to
    // `undefined` like an omitted field would).
    const cfg = configWithEffortTiers([
      { id: 'pro', tier: 'pro', supportedReasoningEfforts: ['high'] },
    ]);
    const reg = new ProviderRegistry(cfg, true);
    const orch = new PipelineOrchestrator(cfg, reg, new FinOpsTracker());
    const result = await processIR(orch, {
      model: 'auto',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'none',
    } as ChatCompletionRequest);
    assert.strictEqual(result.requestedEffort, 'none');
    assert.strictEqual(result.actualEffort, 'none');
    assert.strictEqual(result.reasoningDegraded, false);
  });

  it('the turn trace records requested/actual effort and the degraded flag', async () => {
    // The console's session detail reads the effort columns from the trace
    // record, not from ExecutionResult — this guards that plumbing (the
    // record() call must carry the same values the headers get).
    const cfg = configWithEffortTiers([
      { id: 'pro-only-high', tier: 'pro', supportedReasoningEfforts: ['high'] },
    ]);
    const reg = new ProviderRegistry(cfg, true);
    const orch = new PipelineOrchestrator(cfg, reg, new FinOpsTracker());

    const result = await processIR(orch, {
      model: 'auto',
      messages: [{ role: 'user', content: 'explain something hard' }],
      reasoning_effort: 'xhigh',
    } as ChatCompletionRequest);

    const traces = orch.getTraceTracker().getTracesBySession(result.sessionId!);
    assert.strictEqual(traces.length, 1);
    assert.strictEqual(traces[0].execution.requestedEffort, 'xhigh');
    assert.strictEqual(traces[0].execution.actualEffort, 'high');
    assert.strictEqual(traces[0].execution.reasoningDegraded, true);

    // An omitted reasoning_effort must stay absent on the trace too (never
    // synthesized as 'none' — the same distinction ExecutionResult keeps).
    const plain = await processIR(orch, {
      model: 'auto',
      messages: [{ role: 'user', content: 'hi there' }],
    } as ChatCompletionRequest);
    const plainTrace = orch.getTraceTracker().getTracesBySession(plain.sessionId!)[0];
    assert.strictEqual(plainTrace.execution.requestedEffort, undefined);
    assert.strictEqual(plainTrace.execution.actualEffort, undefined);
    assert.strictEqual(plainTrace.execution.reasoningDegraded, false);
  });

  it('explicit model choice bypasses the effort picker (preferredModel is honored)', async () => {
    // Client pinned `pro-only-high` and asked for xhigh. The orchestrator
    // must NOT re-route to a different model — explicit pin is the user's
    // contract. The actualEffort reflects the served model's capability
    // (downgrade to high), but the modelUsed is unchanged.
    const cfg = configWithEffortTiers([
      { id: 'pinned-high', tier: 'pro', supportedReasoningEfforts: ['high'] },
      { id: 'alternate-xhigh', tier: 'pro', supportedReasoningEfforts: ['xhigh'] },
    ]);
    const reg = new ProviderRegistry(cfg, true);
    const orch = new PipelineOrchestrator(cfg, reg, new FinOpsTracker());

    const result = await processIR(orch, {
      model: 'pinned-high',
      messages: [{ role: 'user', content: 'test' }],
      reasoning_effort: 'xhigh',
    } as ChatCompletionRequest);
    assert.strictEqual(result.modelUsed, 'pinned-high', 'explicit pin must win over re-routing');
    assert.strictEqual(result.actualEffort, 'high', 'but actual effort reflects what was served');
    assert.strictEqual(result.reasoningDegraded, true);
  });

  it("a directly-addressed combo applies EACH member's OWN effortMap (ADR-0003)", async () => {
    // Each member of a composition carries its own thinking-level table —
    // different members may map the same rung differently. When the request
    // names the combo directly there is no tier `combo:<id>` ref rule to
    // inherit a table from, so the served member's own table is the one
    // applied — BEFORE the capability clamp, and it never influences choice.
    const cfg = configWithEffortTiers([
      { id: 'combo-a', tier: 'plus', supportedReasoningEfforts: ['medium', 'high'] },
      { id: 'combo-b', tier: 'plus', supportedReasoningEfforts: ['medium', 'high'] },
    ]);
    cfg.combos = [
      {
        id: 'my-combo',
        selection: 'priority',
        models: [{ id: 'combo-a', effortMap: { none: 'high', max: 'medium' } }, 'combo-b'],
      },
    ];
    const reg = new ProviderRegistry(cfg, true);
    const orch = new PipelineOrchestrator(cfg, reg, new FinOpsTracker());

    // none → high: the served member's own table maps it above the ask, so NOT a degradation.
    const up = await processIR(orch, {
      model: 'my-combo',
      messages: [{ role: 'user', content: 'think hard' }],
      reasoning_effort: 'none',
    } as ChatCompletionRequest);
    assert.strictEqual(up.modelUsed, 'combo-a', 'the table never reorders the composition');
    assert.strictEqual(up.requestedEffort, 'none');
    assert.strictEqual(up.actualEffort, 'high');
    assert.strictEqual(up.reasoningDegraded, false);

    // max → medium: a real step down, reported truthfully.
    const down = await processIR(orch, {
      model: 'my-combo',
      messages: [{ role: 'user', content: 'think hard' }],
      reasoning_effort: 'max',
    } as ChatCompletionRequest);
    assert.strictEqual(down.modelUsed, 'combo-a');
    assert.strictEqual(down.requestedEffort, 'max');
    assert.strictEqual(down.actualEffort, 'medium');
    assert.strictEqual(down.reasoningDegraded, true);

    // A member WITHOUT its own table is pure passthrough (then capability-clamped).
    cfg.combos = [{ id: 'plain-combo', selection: 'priority', models: ['combo-a'] }];
    const plainReg = new ProviderRegistry(cfg, true);
    const plainOrch = new PipelineOrchestrator(cfg, plainReg, new FinOpsTracker());
    const plain = await processIR(plainOrch, {
      model: 'plain-combo',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'high',
    } as ChatCompletionRequest);
    assert.strictEqual(plain.actualEffort, 'high');
    assert.strictEqual(plain.reasoningDegraded, false);
  });
});

describe('End-to-End: an effort PIN is translated like a client field', () => {
  // Regression: the PIN branch used to capability-clamp against the PRE-PICK
  // model before matching. That bypassed the serving model's effortMap (a pin
  // at `high` could never reach a `high→xhigh` translation) and trusted an
  // arbitrary pool head's ladder. The pin is now the raw ask; the serving
  // pipeline maps and clamps it exactly like a client's explicit field.

  it("reaches a level only the serving model's effortMap can translate to", async () => {
    const cfg = configWithEffortTiers([
      {
        id: 'sparse-map',
        tier: 'plus',
        supportedReasoningEfforts: ['low', 'medium', 'xhigh'],
        effortMap: { high: 'xhigh' },
      },
    ]);
    const reg = new ProviderRegistry(cfg, true);
    const orch = new PipelineOrchestrator(cfg, reg, new FinOpsTracker());
    const result = await processIR(orch, {
      model: 'auto',
      messages: [{ role: 'user', content: '@ocr-effort-high think about quorum overlap' }],
    } as ChatCompletionRequest);
    assert.strictEqual(result.requestedEffort, 'high', 'the pin is the ask, verbatim');
    assert.strictEqual(result.actualEffort, 'xhigh', 'the serving model maps the ask before clamping');
    assert.strictEqual(result.effortSource, 'directive');
    assert.strictEqual(result.reasoningDegraded, false, 'a map-up serve is not a degradation');
  });

  it('translates through the map on the session-pinned path too', async () => {
    const cfg = configWithEffortTiers([
      {
        id: 'sparse-map',
        tier: 'plus',
        supportedReasoningEfforts: ['low', 'medium', 'xhigh'],
        effortMap: { high: 'xhigh' },
      },
    ]);
    const reg = new ProviderRegistry(cfg, true);
    const orch = new PipelineOrchestrator(cfg, reg, new FinOpsTracker());
    const first = await processIR(orch, {
      model: 'auto',
      messages: [{ role: 'user', content: 'plan the scheduler refactor' }],
    } as ChatCompletionRequest);
    assert.strictEqual(first.modelUsed, 'sparse-map');
    const result = await processIR(orch, {
      model: 'auto',
      messages: [
        { role: 'user', content: 'plan the scheduler refactor' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: '@ocr-effort-high go one level deeper' },
      ],
    } as ChatCompletionRequest);
    assert.strictEqual(result.modelUsed, 'sparse-map', 'the session pin is followed');
    assert.strictEqual(result.requestedEffort, 'high');
    assert.strictEqual(result.actualEffort, 'xhigh');
    assert.strictEqual(result.effortSource, 'directive');
  });
});

describe('End-to-End: always-think withholding survives an explicit none ask (ADR-0035)', () => {
  it('explicit none on an always-think model with a declared ladder clamps to the lowest rung, never none', async () => {
    // ADR-0035: the withholding is ABSOLUTE — "the router can never request
    // none" for a disableable:false model. A client explicitly asking for
    // thinking-off must still land on the lowest declared rung, not the
    // forbidden none that earns the vendor's 1210/400 refusal.
    const cfg = configWithEffortTiers([
      { id: 'always-think', tier: 'plus', supportedReasoningEfforts: ['low', 'high'], reasoningDisableable: false },
    ]);
    const reg = new ProviderRegistry(cfg, true);
    const orch = new PipelineOrchestrator(cfg, reg, new FinOpsTracker());
    const result = await processIR(orch, {
      model: 'always-think',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'none',
    } as ChatCompletionRequest);
    assert.strictEqual(result.modelUsed, 'always-think');
    assert.strictEqual(result.actualEffort, 'low', 'an always-think model must never serve the forbidden none');
    // The pair the Thinking-* wire block reports: ask recorded verbatim, an
    // up-floor is NOT a degradation — so the floor is visible, not silent.
    assert.strictEqual(result.requestedEffort, 'none');
    assert.strictEqual(result.reasoningDegraded, false);
  });

  it('a plain model that allows off still mirrors an explicit none ask', async () => {
    // The withholding is specific to disableable:false. A model whose ladder
    // includes none (or that allows off) honors the client's thinking-off.
    const cfg = configWithEffortTiers([
      { id: 'allows-off', tier: 'plus', supportedReasoningEfforts: ['none', 'low', 'high'] },
    ]);
    const reg = new ProviderRegistry(cfg, true);
    const orch = new PipelineOrchestrator(cfg, reg, new FinOpsTracker());
    const result = await processIR(orch, {
      model: 'allows-off',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'none',
    } as ChatCompletionRequest);
    assert.strictEqual(result.actualEffort, 'none');
  });
});

describe('End-to-End: thinking-effort warn is throttled', () => {
  it('100 identical downgrades produce ONE warn line, not 100', async () => {
    // QPS-style stress: with a pool that always downgrades, the hot path
    // would log once per request without throttling. The throttle
    // collapses identical (model, requested, actual) tuples.
    const cfg = configWithEffortTiers([
      { id: 'always-downgrade', tier: 'pro', supportedReasoningEfforts: ['high'] },
    ]);
    const reg = new ProviderRegistry(cfg, true);
    const orch = new PipelineOrchestrator(cfg, reg, new FinOpsTracker());

    // Inject a sink-bound throttle for this test only.
    const captured: string[] = [];
    const restore = injectWarnThrottle({
      windowMs: 60_000,
      maxPerWindow: 1000,
      sink: (line) => captured.push(line),
    });
    try {
      for (let i = 0; i < 100; i++) {
        await processIR(orch, {
          model: 'auto',
          messages: [{ role: 'user', content: `request ${i}` }],
          reasoning_effort: 'xhigh',
        } as ChatCompletionRequest);
      }
      const downgradeLines = captured.filter((l) => l.includes('thinking effort downgraded'));
      assert.strictEqual(
        downgradeLines.length,
        1,
        `expected exactly 1 throttled warn line for 100 identical downgrades, got ${downgradeLines.length}`
      );
    } finally {
      restore();
    }
  });
});