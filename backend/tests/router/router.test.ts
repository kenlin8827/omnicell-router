import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RouterEngine } from '../../src/router/index.js';
import { ChatCompletionRequest } from '../../src/types/openai.js';
import { effortFromThinkingBudget } from '../../src/types/router.js';
import { toIR } from '../helpers/ir.js';

const route = (request: ChatCompletionRequest) => RouterEngine.routeAsync(toIR(request));

describe('Zero-Hardcoding Model-Driven Semantic Router', () => {
  it('should respect client force_tier override', async () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Anything' }],
      router_options: { force_tier: 'pro' },
    };
    const decision = await route(req);
    assert.strictEqual(decision.targetTier, 'pro');
    assert.strictEqual(decision.confidence, 1.0);
    assert.strictEqual(decision.decisionSource, 'forced');
  });

  it('should flag structured-output requests for the schema-assertion cascade', async () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Extract contact info and return as JSON.' }],
      response_format: { type: 'json_object' },
    };

    const decision = await route(req);
    assert.strictEqual(decision.needsSchemaValidation, true);
  });

  it('does not trigger the schema cascade from tools alone (no JSON contract to assert)', async () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Read a file and answer.' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'read_file',
            description: 'Read a file',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
        },
      ],
    };

    const decision = await route(req);
    assert.strictEqual(decision.needsSchemaValidation, false);
  });

  it('should default safely to plus quality when no judge answer resolves, never degrading to lite tier', async () => {
    // Ultra-short query (P=NP?) with no routing judge configured
    const req1: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'P=NP?' }],
    };
    const dec1 = await route(req1);
    assert.strictEqual(dec1.targetTier, 'plus', 'Must serve the default Plus tier, never degraded to Lite!');

    // Another short query
    const req2: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Compose a sonnet' }],
    };
    const dec2 = await route(req2);
    assert.strictEqual(dec2.targetTier, 'plus', 'Must serve the default Plus tier!');
  });
});

describe('global routing mode pin', () => {
  const routeWithMode = (
    request: ChatCompletionRequest,
    modeTier: 'lite' | 'plus' | 'pro' | 'ultra',
  ) =>
    RouterEngine.routeAsync(
      toIR(request),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      modeTier,
    );

  it('pins to the mode tier and tags the decision as mode policy', async () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'hello' }],
    };
    const decision = await routeWithMode(req, 'lite');
    assert.strictEqual(decision.targetTier, 'lite');
    assert.strictEqual(decision.reasonCode, 'mode');
    assert.deepStrictEqual(decision.reasonParams, { mode: 'cost', tier: 'lite' });
    assert.strictEqual(decision.decisionSource, 'mode');
    assert.strictEqual(decision.confidence, 1);
  });

  it('maps a pro mode pin to the quality label', async () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'hello' }],
    };
    const decision = await routeWithMode(req, 'pro');
    assert.strictEqual(decision.targetTier, 'pro');
    assert.deepStrictEqual(decision.reasonParams, { mode: 'quality', tier: 'pro' });
  });

  it('lets a client force_tier outrank the mode pin', async () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'hello' }],
      router_options: { force_tier: 'plus' },
    };
    const decision = await routeWithMode(req, 'lite');
    assert.strictEqual(decision.targetTier, 'plus');
    assert.strictEqual(decision.reasonCode, 'forced');
  });
});

describe('turn-scoped policy', () => {
  it('reuses the session pin for a continuation instead of re-classifying', async () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'continue' }],
    };
    const decision = await RouterEngine.routeAsync(
      toIR(req),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { isPrimary: false, turnIndex: 2, sessionTier: 'pro', turnId: 's:2' },
    );
    assert.equal(decision.targetTier, 'pro');
    assert.equal(decision.reasonCode, 'session.continuation');
    assert.equal(decision.decisionSource, 'session_pinned');
    assert.equal(decision.isPrimary, false);
  });

  it('keeps an explicit forceTier on a continuation request', async () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      router_options: { force_tier: 'plus' },
      messages: [{ role: 'user', content: 'continue' }],
    };
    const decision = await RouterEngine.routeAsync(
      toIR(req),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { isPrimary: false, turnIndex: 2, sessionTier: 'pro', turnId: 's:2' },
    );
    assert.equal(decision.targetTier, 'plus');
    assert.equal(decision.reasonCode, 'forced');
    assert.equal(decision.reasonParams?.tier, 'plus');
  });

  it('keeps the session pin on a continuation even after a mode switch', async () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'continue' }],
    };
    const decision = await RouterEngine.routeAsync(
      toIR(req),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'lite',
      undefined,
      { isPrimary: false, turnIndex: 2, sessionTier: 'pro', turnId: 's:2' },
    );
    assert.equal(decision.targetTier, 'pro');
    assert.equal(decision.reasonCode, 'session.continuation');
    assert.equal(decision.decisionSource, 'session_pinned');
  });

  it('names the mode pin as the decision source', async () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'hello' }],
    };
    const decision = await RouterEngine.routeAsync(
      toIR(req),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'lite',
    );
    assert.equal(decision.decisionSource, 'mode');
  });
});

describe('thinking budget → effort translation', () => {
  it('maps budget thresholds onto the ladder', () => {
    assert.strictEqual(effortFromThinkingBudget(0), 'none');
    assert.strictEqual(effortFromThinkingBudget(1024), 'low');
    assert.strictEqual(effortFromThinkingBudget(1025), 'medium');
    assert.strictEqual(effortFromThinkingBudget(4096), 'medium');
    assert.strictEqual(effortFromThinkingBudget(4097), 'high');
    assert.strictEqual(effortFromThinkingBudget(16384), 'high');
    assert.strictEqual(effortFromThinkingBudget(16385), 'xhigh');
  });
});
