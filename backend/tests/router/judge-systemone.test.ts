import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { serve } from 'bun';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config/index.js';
import { bootServer, makeConfig as seamMakeConfig } from '../helpers/systemone-seam.js';
// This suite drives the routing judge explicitly, so pin it off in the shared
// config and enable it per case (never lean on shipped defaults).
const makeConfig = (providers: any[], models: any[], systemone?: any): RouterConfig =>
  seamMakeConfig(providers, models, { systemone, disableJudge: true });
import { JudgeConfig, ModelRegistration, RouterConfig } from '../../src/config/types.js';
import { RoutingJudge } from '../../src/router/judge.js';
import { RouterEngine } from '../../src/router/index.js';
import { CaptureRecorder } from '../../src/capture/recorder.js';
import { resetDecisionCaptureConfig } from '../../src/capture/decision-capture.js';
import { getRouteEntryStore, normalizePrompt, promptHashOf } from '../../src/router/route-entries.js';
import { currentYaml } from '../helpers/current-config.js';
import { getEnvPaths } from '../../src/config/env.js';
import { flushRoutingLedgerForTests } from '../../src/router/routing-ledger.js';
import { DEFAULT_JUDGE_EFFORT_FLOOR } from '../../src/config/defaults.js';
import { credentialSubject, getRateLimiter } from '../../src/ratelimit/rate-limiter.js';
import { ChatCompletionRequest, ChatCompletionResponse } from '../../src/types/openai.js';
import { evaluateIR, toIR } from '../helpers/ir.js';

// ---------------------------------------------------------------------------
// routing judge rides the gateway's own System One protocol — no vendor
// SDK. These tests pin the contract: the routing judge speaks a well-formed System One
// request to a registered model, reads the tier out of the typed answer, and
// degrades to null (→ caller falls back to the plus default tier) on every failure mode.
// Plus: decision-call CAPTURE (the single requestCapture.enabled master
// → upstream-direction event pair with purpose 'judge' on the OUTER
// request's trace/session) and the dataset sink's single-key gate
// (judge.collectEnabled).
// ---------------------------------------------------------------------------
const originalCwd = process.cwd();
const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-judge-'));
const sandbox = path.join(sandboxRoot, 'plain');
fs.mkdirSync(sandbox);
// Config + state resolve from OCR_HOME (never the cwd) — isolate a throwaway
// home whose bootstrap `default` env holds the placeholder config.
process.env.OCR_HOME = path.join(sandboxRoot, 'home');
// Owns its home → declares its book-set name (the runner's tripwire name
// `itest` exists only in the runner's own sandbox home).
process.env.OCR_ENV = 'default';
const ENV_DIR = path.join(process.env.OCR_HOME, 'envs', 'default');
fs.mkdirSync(ENV_DIR, { recursive: true });
fs.writeFileSync(path.join(ENV_DIR, 'config.yaml'), currentYaml('schemaVersion: 3\nclient:\n  port: 3000\n  host: 127.0.0.1\n  apiKeys: []\n'));
fs.writeFileSync(path.join(ENV_DIR, 'env.json'), JSON.stringify({ name: 'default', type: 'regular', schemaVersion: 1 }));
process.chdir(sandbox);

afterAll(() => {
  process.chdir(originalCwd);
  try {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function fakeChat(content: string): ChatCompletionResponse {
  return {
    id: 'chatcmpl-test',
    object: 'chat.completion',
    created: 1700000000,
    model: 'upstream',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  } as ChatCompletionResponse;
}

/** Chat completion wrapping a decision-answers body (converted routing judge path). */
function chatAnswers(answers: any): ChatCompletionResponse {
  return fakeChat(JSON.stringify({ answers }));
}

const PROOF = "Prove Fermat's Last Theorem.";

beforeEach(() => {
  RoutingJudge.clearDecisionCache();
  resetDecisionCaptureConfig();
  // Capture tests assert file presence/absence — start each from clean disk.
  try {
    fs.rmSync(path.join(ENV_DIR, 'data'), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

describe('routing judge decision capture (dataset sink — single-key gate judge.collectEnabled)', () => {
  const capturePath = () => path.join(ENV_DIR, 'data', 'judge-decisions.jsonl');

  test('enabled: a decision-model decision lands as one parseable row', async () => {
    fs.writeFileSync(path.join(ENV_DIR, 'config.yaml'),
      currentYaml('schemaVersion: 14\nclient:\n  port: 3000\n  host: 127.0.0.1\n  apiKeys: []\nrouting:\n  judge:\n    collectEnabled: true\n'));
    const upstream = serve({
      port: 0,
      async fetch() {
        return Response.json(chatAnswers({ tier: { type: 'choice', choice: 'plus', confidence: 0.77 } }));
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-cap', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }],
        [{ id: 'judge-cap/jev', provider: 'judge-cap', upstreamModel: 'jev', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }]
      );
      const { registry } = bootServer(config);
      const request: ChatCompletionRequest = { model: 'auto', messages: [{ role: 'user', content: PROOF }] };

      const result = await evaluateIR(request, { enabled: true, model: 'judge-cap/jev', timeoutMs: 5000 }, registry);
      expect(result).not.toBeNull();
      await new Promise((r) => setTimeout(r, 100));

      const lines = fs.readFileSync(capturePath(), 'utf8').trim().split('\n');
      expect(lines.length).toBe(1);
      const row = JSON.parse(lines[0]);
      expect(row.source).toBe('judge_decision');
      expect(row.model).toBe('judge-cap/jev');
      expect(row.upstreamKind).toBe('converted');
      expect(row.tier).toBe('plus');
      expect(row.confidence).toBeCloseTo(0.77, 10);
      expect(row.state).toBe(`user: ${PROOF}`);
      expect(typeof row.latencyMs).toBe('number');
    } finally {
      upstream.stop(true);
    }
  });

  test('default off: zero writes', async () => {
    fs.writeFileSync(path.join(ENV_DIR, 'config.yaml'), currentYaml('schemaVersion: 3\nclient:\n  port: 3000\n  host: 127.0.0.1\n  apiKeys: []\n'));
    const upstream = serve({
      port: 0,
      async fetch() {
        return Response.json(chatAnswers({ tier: { type: 'choice', choice: 'lite', confidence: 0.9 } }));
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-cap2', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }],
        [{ id: 'judge-cap2/jev', provider: 'judge-cap2', upstreamModel: 'jev', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }]
      );
      const { registry } = bootServer(config);
      await evaluateIR(
        { model: 'auto', messages: [{ role: 'user', content: PROOF }] },
        { enabled: true, model: 'judge-cap2/jev', timeoutMs: 5000 },
        registry
      );
      await new Promise((r) => setTimeout(r, 100));
      expect(fs.existsSync(capturePath())).toBe(false);
    } finally {
      upstream.stop(true);
    }
  });

  test('an abandoned late result never lands in the dataset', async () => {
    fs.writeFileSync(path.join(ENV_DIR, 'config.yaml'),
      currentYaml('schemaVersion: 14\nclient:\n  port: 3000\n  host: 127.0.0.1\n  apiKeys: []\nrouting:\n  judge:\n    collectEnabled: true\n'));
    const upstream = serve({
      port: 0,
      async fetch() {
        // Valid answer, but slower than the routing judge deadline.
        await new Promise((r) => setTimeout(r, 400));
        return Response.json(chatAnswers({ tier: { type: 'choice', choice: 'ultra', confidence: 0.99 } }));
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-cap3', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test', timeoutMs: 60_000 }],
        [{ id: 'judge-cap3/jev', provider: 'judge-cap3', upstreamModel: 'jev', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }]
      );
      const { registry } = bootServer(config);
      const result = await evaluateIR(
        { model: 'auto', messages: [{ role: 'user', content: PROOF }] },
        { enabled: true, model: 'judge-cap3/jev', timeoutMs: 150 },
        registry
      );
      expect(result).toBeNull();
      await new Promise((r) => setTimeout(r, 800));
      expect(fs.existsSync(capturePath())).toBe(false);
    } finally {
      upstream.stop(true);
    }
  });
});

describe('routing judge speaks the System One protocol', () => {
  test('System One routing judge upstream: typed answers become the routing tier', async () => {
    let received: any = null;
    const upstream = serve({
      port: 0,
      async fetch(req) {
        received = await req.json();
        return Response.json(chatAnswers({ tier: { type: 'choice', choice: 'pro', probabilities: { lite: 0, plus: 0.05, pro: 0.93, ultra: 0.02 }, confidence: 0.91 } }));
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-native', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }],
        [
          {
            id: 'judge-native/jev',
            provider: 'judge-native',
            upstreamModel: 'jev-latest',
            tier: 'plus',
            pricing: { input: 0, output: 0, cacheRead: 0 },
          },
        ]
      );
      const { registry } = bootServer(config);
      const request: ChatCompletionRequest = { model: 'auto', messages: [{ role: 'user', content: PROOF }] };

      const result = await evaluateIR(
        request,
        { enabled: true, model: 'judge-native/jev', timeoutMs: 5000 },
        registry
      );

      expect(result).not.toBeNull();
      expect(result!.targetTier).toBe('pro');
      expect(result!.confidence).toBeCloseTo(0.91, 10);
      expect(result!.model).toBe('judge-native/jev');
      expect(result!.reasonCode).toBe('judge.system_one_uncalibrated');
      expect(result!.reasonParams).toEqual({ model: 'judge-native/jev', tier: 'pro' });
      expect(result!.reason).toContain('not yet calibrated');

      // The upstream saw the JSON-constrained chat call: the STATE/QUESTIONS
      // payload rides inside the user message, model = upstream id.
      expect(received.model).toBe('jev-latest');
      expect(received.messages[0].role).toBe('system');
      const wirePayload = JSON.parse(received.messages[1].content.split('\n').slice(1).join('\n'));
      expect(wirePayload.state).toBe(`user: ${PROOF}`);
      expect(wirePayload.questions.tier.type).toBe('choice');
      expect(Object.keys(wirePayload.questions.tier.criteria).sort()).toEqual(['lite', 'plus', 'pro', 'ultra']);
      // The ladder is capability/failure-cost shaped: length, formatting and
      // pasted volume must never decide the tier (ADR-0001 §4a).
      expect(String(wirePayload.questions.tier.instructions)).toContain('never the prompt length');
    } finally {
      upstream.stop(true);
    }
  });

  test('records the last wire-attempt outcome (fail → ok; cache hits never overwrite)', async () => {
    let fail = true;
    const upstream = serve({
      port: 0,
      async fetch() {
        if (fail) return new Response('{"error":{"message":"quota exhausted"}}', { status: 429 });
        return Response.json(chatAnswers({ tier: { type: 'choice', choice: 'plus', confidence: 0.9 } }));
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-native', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }],
        [
          {
            id: 'judge-native/jev',
            provider: 'judge-native',
            upstreamModel: 'jev-latest',
            tier: 'plus',
            pricing: { input: 0, output: 0, cacheRead: 0 },
          },
        ]
      );
      const { registry } = bootServer(config);
      const request: ChatCompletionRequest = { model: 'auto', messages: [{ role: 'user', content: PROOF }] };
      const decisionConfig = { enabled: true, model: 'judge-native/jev', timeoutMs: 5000 } as const;

      // Wire attempt fails → the console surface gets a failure record.
      expect(await evaluateIR(request, decisionConfig, registry)).toBeNull();
      const failed = RoutingJudge.getLastOutcome();
      expect(failed).not.toBeNull();
      expect(failed!.ok).toBe(false);
      expect(failed!.modelId).toBe('judge-native/jev');
      expect(String(failed!.error)).toContain('429');

      // Next attempt succeeds → the failure record is replaced.
      fail = false;
      expect(await evaluateIR(request, decisionConfig, registry)).not.toBeNull();
      const okOutcome = RoutingJudge.getLastOutcome();
      expect(okOutcome!.ok).toBe(true);
      expect(okOutcome!.latencyMs).toBeGreaterThanOrEqual(0);

      // A cache hit is NOT a wire attempt: the record must stay untouched.
      const before = RoutingJudge.getLastOutcome()!.ts;
      expect(await evaluateIR(request, decisionConfig, registry)).not.toBeNull();
      expect(RoutingJudge.getLastOutcome()!.ts).toBe(before);
    } finally {
      upstream.stop(true);
    }
  });

  test('any registered chat model serves the routing judge by conversion, flagged uncalibrated', async () => {
    const seen: any[] = [];
    const upstream = serve({
      port: 0,
      async fetch(req) {
        seen.push(await req.json());
        return Response.json(
          fakeChat(
            JSON.stringify({
              answers: {
                tier: { choice: 'ultra', confidence: 0.62, probabilities: { lite: 0, plus: 0, pro: 0.1, ultra: 0.9 } },
              },
            })
          )
        );
      },
    });
    try {
      const config = makeConfig(
        [
          {
            name: 'judge-chat',
            type: 'openai-chat',
            baseUrl: `http://localhost:${upstream.port}`,
            apiKey: 'sk-test',
            timeoutMs: 5000,
          },
        ],
        [
          {
            id: 'judge-chat/model',
            provider: 'judge-chat',
            upstreamModel: 'upstream-chat',
            tier: 'plus',
            pricing: { input: 1, output: 1, cacheRead: 0 },
          },
        ]
      );
      const { registry } = bootServer(config);
      const request: ChatCompletionRequest = { model: 'auto', messages: [{ role: 'user', content: PROOF }] };

      const result = await evaluateIR(request, { enabled: true, timeoutMs: 5000 }, registry, 'judge-chat/model');

      expect(result).not.toBeNull();
      expect(result!.targetTier).toBe('ultra');
      expect(result!.confidence).toBeCloseTo(0.62, 10);
      // Fidelity is visible in the code/params: a converted answer is a self-report.
      expect(result!.reasonCode).toBe('judge.system_one_uncalibrated');
      expect(result!.reasonParams).toEqual({ model: 'judge-chat/model', tier: 'ultra' });
      expect(result!.reason).toContain('not yet calibrated');
      expect(seen.length).toBe(1);
      expect(seen[0].response_format).toEqual({ type: 'json_object' });
      expect(String(seen[0].messages[0].content)).toContain('System One');
    } finally {
      upstream.stop(true);
    }
  });

  test('an identical context hits the decision cache instead of the model', async () => {
    let calls = 0;
    const upstream = serve({
      port: 0,
      async fetch() {
        calls++;
        return Response.json(chatAnswers({ tier: { type: 'choice', choice: 'plus', confidence: 0.8 } }));
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-cache', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }],
        [
          {
            id: 'judge-cache/jev',
            provider: 'judge-cache',
            upstreamModel: 'jev',
            tier: 'plus',
            pricing: { input: 0, output: 0, cacheRead: 0 },
          },
        ]
      );
      const { registry } = bootServer(config);
      const request: ChatCompletionRequest = { model: 'auto', messages: [{ role: 'user', content: PROOF }] };
      const config2 = { enabled: true, model: 'judge-cache/jev', timeoutMs: 5000 };

      const first = await evaluateIR(request, config2, registry);
      const second = await evaluateIR(request, config2, registry);

      expect(first!.targetTier).toBe('plus');
      expect(second!.targetTier).toBe('plus');
      expect(second!.reason).toContain('[Decision Cache]');
      // A hit propagates the cached code/params and only flags `cached` —
      // no cache-specific code, and the stored entry stays unflagged.
      expect(second!.reasonCode).toBe(first!.reasonCode);
      expect(second!.reasonParams?.cached).toBe(true);
      expect(first!.reasonParams?.cached).toBeUndefined();
      expect(calls).toBe(1);
    } finally {
      upstream.stop(true);
    }
  });

  test('every failure mode degrades to null instead of throwing', async () => {
    const upstream = serve({
      port: 0,
      fetch() {
        return new Response('upstream exploded', { status: 500 });
      },
    });
    try {
      const config = makeConfig(
        [
          {
            name: 'judge-fail',
            type: 'openai-chat',
            baseUrl: `http://localhost:${upstream.port}`,
            apiKey: 'sk-test',
            timeoutMs: 5000,
          },
        ],
        [
          {
            id: 'judge-fail/model',
            provider: 'judge-fail',
            upstreamModel: 'upstream-chat',
            tier: 'plus',
            pricing: { input: 1, output: 1, cacheRead: 0 },
          },
        ]
      );
      const { registry } = bootServer(config);
      const request: ChatCompletionRequest = { model: 'auto', messages: [{ role: 'user', content: PROOF }] };

      // Decision off.
      expect(await evaluateIR(request, { enabled: false, model: 'judge-fail/model' }, registry)).toBeNull();
      // No model configured anywhere.
      expect(await evaluateIR(request, { enabled: true }, registry)).toBeNull();
      // Model not registered.
      expect(await evaluateIR(request, { enabled: true, model: 'nope/absent' }, registry)).toBeNull();
      // Upstream 500 → upstream_error is swallowed, routing falls back.
      expect(await evaluateIR(request, { enabled: true, model: 'judge-fail/model', timeoutMs: 5000 }, registry)).toBeNull();
    } finally {
      upstream.stop(true);
    }
  });

  test('the routing judge deadline returns null so the cascade keeps moving', async () => {
    const upstream = serve({
      port: 0,
      // Never answers — only the routing judge's own deadline can end this call.
      fetch() {
        return new Promise<Response>(() => {});
      },
    });
    try {
      const config = makeConfig(
        [
          {
            name: 'judge-slow',
            type: 'openai-chat',
            baseUrl: `http://localhost:${upstream.port}`,
            apiKey: 'sk-test',
            timeoutMs: 60_000,
          },
        ],
        [
          {
            id: 'judge-slow/model',
            provider: 'judge-slow',
            upstreamModel: 'upstream-chat',
            tier: 'plus',
            pricing: { input: 1, output: 1, cacheRead: 0 },
          },
        ]
      );
      const { registry } = bootServer(config);
      const request: ChatCompletionRequest = { model: 'user', messages: [{ role: 'user', content: PROOF }] };

      const started = Date.now();
      const result = await evaluateIR(request, { enabled: true, model: 'judge-slow/model', timeoutMs: 300 }, registry);
      expect(result).toBeNull();
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      upstream.stop(true);
    }
  });
  test('a late result after the deadline must not poison the decision cache', async () => {
    // The routing judge gives up at 150ms; the upstream answers a VALID tier at 400ms.
    // The abandoned `.then` still runs — but only the race winner may write
    // the cache, so a second identical-context routing judge call must go upstream
    // again (2 calls total). Had the loser written the cache, this would be 1.
    const seen: number[] = [];
    const started = Date.now();
    const upstream = serve({
      port: 0,
      async fetch() {
        seen.push(Date.now() - started);
        await new Promise((r) => setTimeout(r, 400));
        return Response.json(chatAnswers({ tier: { type: 'choice', choice: 'pro', confidence: 0.9 } }));
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-late', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test', timeoutMs: 60_000 }],
        [
          {
            id: 'judge-late/jev',
            provider: 'judge-late',
            upstreamModel: 'jev',
            tier: 'plus',
            pricing: { input: 0, output: 0, cacheRead: 0 },
          },
        ]
      );
      const { registry } = bootServer(config);
      const request: ChatCompletionRequest = { model: 'auto', messages: [{ role: 'user', content: PROOF }] };
      const decisionCfg = { enabled: true, model: 'judge-late/jev', timeoutMs: 150 };

      expect(await evaluateIR(request, decisionCfg, registry)).toBeNull();
      // Immediate re-decision of the identical context: the abandoned call must
      // NOT have cached its answer.
      expect(await evaluateIR(request, decisionCfg, registry)).toBeNull();

      // Let both abandoned upstream calls finish landing.
      await new Promise((r) => setTimeout(r, 1200));
      expect(seen.length).toBe(2);
    } finally {
      upstream.stop(true);
    }
  });

  test('the deadline never fires a repair call after the routing judge gave up', async () => {
    // Regression guard: an unusable first reply used to trigger the conversion
    // repair retry EVEN AFTER the routing judge stopped waiting — a second full chat
    // call spent for an answer nobody reads. The routing judge's signal must suppress it.
    const seen: number[] = [];
    const started = Date.now();
    const upstream = serve({
      port: 0,
      async fetch() {
        seen.push(Date.now() - started);
        // Slow AND unusable → would force the repair retry if one still fired.
        await new Promise((r) => setTimeout(r, 250));
        return Response.json(fakeChat('I cannot do that.'));
      },
    });
    try {
      const config = makeConfig(
        [
          {
            name: 'judge-repair',
            type: 'openai-chat',
            baseUrl: `http://localhost:${upstream.port}`,
            apiKey: 'sk-test',
            timeoutMs: 60_000,
          },
        ],
        [
          {
            id: 'judge-repair/model',
            provider: 'judge-repair',
            upstreamModel: 'upstream-chat',
            tier: 'plus',
            pricing: { input: 1, output: 1, cacheRead: 0 },
          },
        ]
      );
      const { registry } = bootServer(config);
      const request: ChatCompletionRequest = { model: 'auto', messages: [{ role: 'user', content: PROOF }] };

      const result = await evaluateIR(request, { enabled: true, model: 'judge-repair/model', timeoutMs: 150 }, registry);
      expect(result).toBeNull();

      // Wait past the first call's own duration: no repair may have been sent.
      await new Promise((r) => setTimeout(r, 900));
      expect(seen.length).toBe(1);
    } finally {
      upstream.stop(true);
    }
  });

});

describe('retired routing judge vendor keys are stripped at load time', () => {
  test('provider / baseUrl / apiKey never survive a config round-trip', () => {
    const legacyPath = path.join(sandboxRoot, 'legacy-judge.yaml');
    fs.writeFileSync(
      legacyPath,
      currentYaml([
        'schemaVersion: 14',
        'client:',
        '  port: 3000',
        '  host: 127.0.0.1',
        '  apiKeys: []',
        'routing:',
        '  judge:',
        '      enabled: true',
        '      provider: "typesafe"',
        '      baseUrl: "https://api.typesafe.ai/v1"',
        '      apiKey: "sk-legacy"',
        '      timeoutMs: 900',
        '',
      ].join('\n'))
    );
    const judge = loadConfig(legacyPath).judge as Record<string, unknown>;
    expect(judge.enabled).toBe(true);
    expect(judge.timeoutMs).toBe(900);
    expect(judge.provider).toBeUndefined();
    expect(judge.baseUrl).toBeUndefined();
    expect(judge.apiKey).toBeUndefined();
  });
});

describe('routeAsync wires the routing judge', () => {
  test('an enabled routing judge answers through routeAsync with decisionSource=judge_prior', async () => {
    const upstream = serve({
      port: 0,
      async fetch() {
        return Response.json(chatAnswers({ tier: { type: 'choice', choice: 'pro', probabilities: { pro: 1 }, confidence: 0.95 } }));
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-route', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }],
        [
          {
            id: 'judge-route/jev',
            provider: 'judge-route',
            upstreamModel: 'jev',
            tier: 'plus',
            pricing: { input: 0, output: 0, cacheRead: 0 },
          },
          {
            id: 'judge-route/pro',
            provider: 'judge-route',
            upstreamModel: 'jev',
            tier: 'pro',
            pricing: { input: 0, output: 0, cacheRead: 0 },
          },
        ]
      );
      const { registry } = bootServer(config);
      const request: ChatCompletionRequest = { model: 'auto', messages: [{ role: 'user', content: PROOF }] };

      const decision = await RouterEngine.routeAsync(
        toIR(request),
        { enabled: true, model: 'auto', timeoutMs: 5000 },
        registry,
        'judge-route/jev' // systemone.defaultModel, reached via model: 'auto'
      );

      expect(decision.decisionSource).toBe('judge_prior');
      expect(decision.targetTier).toBe('pro');
    } finally {
      upstream.stop(true);
    }
  });

  test('no registry → the default plus tier stands (judge-less callers keep working)', async () => {
    const request: ChatCompletionRequest = { model: 'auto', messages: [{ role: 'user', content: 'hi' }] };
    const decision = await RouterEngine.routeAsync(toIR(request), { enabled: true });
    expect(decision.decisionSource).toBe('default');
    expect(decision.targetTier).toBe('plus');
  });

  test('an enabled but unconfigured routing judge never silently picks a model — the default tier answers', async () => {
    const upstream = serve({
      port: 0,
      async fetch() {
        return Response.json(chatAnswers({ tier: { type: 'choice', choice: 'ultra', probabilities: { ultra: 1 }, confidence: 0.99 } }));
      },
    });
    try {
      // Models exist, but NEITHER judge.model NOR
      // systemone.defaultModel names one. The routing judge must stay inert rather
      // than cascade into the tier pool — System One serves the model named.
      const config = makeConfig(
        [
          {
            name: 'judge-unset',
            type: 'openai-chat',
            baseUrl: `http://localhost:${upstream.port}`,
            apiKey: 'sk-test',
            timeoutMs: 5000,
          },
        ],
        [
          {
            id: 'judge-unset/lite',
            provider: 'judge-unset',
            upstreamModel: 'upstream-chat',
            tier: 'lite',
            pricing: { input: 1, output: 1, cacheRead: 0 },
          },
        ]
      );
      const { registry } = bootServer(config);
      const request: ChatCompletionRequest = {
        model: 'auto',
        messages: [{ role: 'user', content: PROOF }],
      };

      const decision = await RouterEngine.routeAsync(toIR(request), { enabled: true }, registry);

      expect(decision.decisionSource).toBe('default');
      expect(decision.targetTier).not.toBe('ultra');
    } finally {
      upstream.stop(true);
    }
  });
});
// ---------------------------------------------------------------------------
// judge-DECISION-CALL CAPTURE: when a routed chat turn cascades into the
// routing judge, the decision-model HTTP exchange is recorded as an upstream-
// direction http-exchange PAIR attached to the OUTER request's trace/session,
// labeled purpose 'judge'. Gate: the single requestCapture.enabled
// master, checked inside the routing judge — when off, EVERYTHING stays
// silent (the exact pre-feature call shape): the decision pair, the turn's own
// client and candidate-execution events alike. Both upstream classes
// are covered: the CONVERTED path (registry.execute plumbing) and the NATIVE
// Conversion path (registry.execute, fetch wrapped directly).
// ---------------------------------------------------------------------------
describe('decision-call capture (requestCapture.enabled master)', () => {
  interface Evt {
    eventType: string;
    direction: 'client' | 'upstream';
    phase: 'request' | 'response';
    exchangeId: string;
    requestId: string;
    sessionId: string;
    purpose?: string;
    wire: {
      requestLine: string;
      requestHeaders: Record<string, string>;
      requestBody: string;
      status: number;
    };
  }

  function readEvents(dir: string): Evt[] {
    const day = path.join(dir, CaptureRecorder.localDateDir(new Date()));
    if (!fs.existsSync(day)) return [];
    const out: Evt[] = [];
    for (const f of fs.readdirSync(day)) {
      for (const line of fs.readFileSync(path.join(day, f), 'utf8').split('\n').filter(Boolean)) {
        out.push(JSON.parse(line));
      }
    }
    return out;
  }

  async function waitUntil(pred: () => boolean, timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > timeoutMs) throw new Error('capture events did not settle within timeout');
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /** Route one real /v1/chat/completions turn whose routing judge dials the
   *  given provider kind; returns every http-exchange event written. */
  async function routedTurn(opts: { captureEnabled: boolean }): Promise<{ events: Evt[]; marker: string }> {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-judge-cap-'));
    const marker = `DECCAP-${Date.now()}`;
    // Decision upstream: answers the System One question as a JSON-constrained
    // chat completion (converted path — the only path).
    const decisionSrv = serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch() {
        return Response.json(
          fakeChat(JSON.stringify({ answers: { tier: { choice: 'plus', confidence: 0.8, probabilities: { lite: 0, plus: 0.8, pro: 0.2, ultra: 0 } } } }))
        );
      },
    });
    // Execution upstream: serves the outer turn after the routing judge picks plus.
    const execUpstream = serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch() {
        return Response.json(fakeChat('executed after routing judge'));
      },
    });
    try {
      const decisionProvider = { name: 'jc-conv', type: 'openai-chat', baseUrl: `http://127.0.0.1:${decisionSrv.port}`, apiKey: 'sk-jc-secret-1', timeoutMs: 5000 };
      const decisionModel = {
        id: `${decisionProvider.name}/decider`,
        provider: decisionProvider.name,
        upstreamModel: 'l2dec-upstream',
        // ULTRA tier keeps the routing judge model OUT of the plus pool the routing judge
        // itself selects — the outer execution then demonstrably runs a
        // different (purpose-less) call.
        tier: 'ultra',
        pricing: { input: 1, output: 1, cacheRead: 0 },
      };
      const config = makeConfig(
        [decisionProvider, { name: 'jc-exec', type: 'openai-chat', baseUrl: `http://127.0.0.1:${execUpstream.port}`, apiKey: 'sk-exec-secret', timeoutMs: 5000 }],
        [
          decisionModel,
          { id: 'jc-exec/chat', provider: 'jc-exec', upstreamModel: 'exec-upstream', tier: 'plus', pricing: { input: 1, output: 1, cacheRead: 0 } },
        ]
      );
      config.requestCapture = {
        ...config.requestCapture,
        enabled: opts.captureEnabled,
        dir: tmp,
        retentionDays: 7,
        maxTotalMB: 64,
        maxBodyBytes: 65536,
      };
      config.judge = {
        ...config.judge,
        enabled: true, model: decisionModel.id, timeoutMs: 5000,
      };
      const { app } = bootServer(config);
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/chat/completions',
          headers: { 'content-type': 'application/json' },
          payload: { model: 'auto', messages: [{ role: 'user', content: `${PROOF} ${marker}` }] },
        });
        expect(res.statusCode).toBe(200);
        if (opts.captureEnabled) {
          // Settle: outer client pair + execution pair + the routing judge
          // pair (3 response events — the count is part of what the OFF/ON
          // pair pins).
          await waitUntil(() => readEvents(tmp).filter((e) => e.phase === 'response').length >= 3);
        } else {
          // Master-OFF settle: a leaked capture event would land within the
          // inject await already; 250ms mirrors the guard suites' window.
          await new Promise((r) => setTimeout(r, 250));
        }
        return { events: readEvents(tmp), marker };
      } finally {
        await app.close();
      }
    } finally {
      decisionSrv.stop(true);
      execUpstream.stop(true);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  function assertDecisionPair(events: Evt[], marker: string): void {
    const decisionEvents = events.filter((e) => e.purpose === 'judge');
    expect(decisionEvents.length).toBe(2);
    const req = decisionEvents.find((e) => e.phase === 'request')!;
    const resp = decisionEvents.find((e) => e.phase === 'response')!;
    expect(req.direction).toBe('upstream');
    expect(resp.direction).toBe('upstream');
    expect(resp.exchangeId).toBe(req.exchangeId); // one exchange, two events
    // ATTACHED TO THE OUTER REQUEST'S IDENTITY: same trace/session as the
    // outer client-request event.
    const outer = events.find((e) => e.direction === 'client' && e.phase === 'request')!;
    expect(req.requestId).toBe(outer.requestId);
    expect(req.sessionId).toBe(outer.sessionId);
    // The routing judge's decision wire carried the conversation state (marker) and
    // the credential header reached disk ONLY redacted.
    expect(req.wire.requestBody).toContain(marker);
    expect(req.wire.requestHeaders.authorization).toBe('[REDACTED]');
    expect(resp.wire.status).toBe(200);
    // The candidate-execution exchange exists as a SEPARATE purpose-less pair —
    // the purpose marker is what tells them apart.
    const exec = events.filter((e) => e.direction === 'upstream' && e.phase === 'request' && e.purpose === undefined);
    expect(exec.length).toBeGreaterThanOrEqual(1);
  }

  test('capture master ON: outer turn archives a purpose judge upstream pair on the outer trace', async () => {
    const { events, marker } = await routedTurn({ captureEnabled: true });
    assertDecisionPair(events, marker);
  });

  test('capture master OFF: zero events at all — the decision ctx never passes, turn still served', async () => {
    const { events } = await routedTurn({ captureEnabled: false });
    expect(events.length).toBe(0);
  });

});

// ---------------------------------------------------------------------------
// ADR-0012: judge-emitted thinking effort. With judge.
// effortDecision ON and a client-omitted reasoning_effort, the routing judge's ONE
// System One call asks tier AND effort (7-level ladder). Pinned here:
// the question shape on the wire, client-explicit suppression, tolerant
// parse (a garbled effort never sinks a good tier), the cache-namespace
// split on the gate, and the full chain (injection → serving payload →
// trace effortSource → experience-table learning).
// ---------------------------------------------------------------------------
describe('judge-emitted thinking effort (ADR-0012)', () => {
  const PRICING = { input: 1, output: 1, cacheRead: 0 };

  /** System One routing judge upstream answering the given answers body (converted). */
  function decisionUpstream(answers: any, onBody?: (body: any) => void) {
    return serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const body = await req.json();
        onBody?.(body);
        return Response.json(chatAnswers(answers));
      },
    });
  }

  function decisionOnlyConfig(port: number, name = 'je') {
    return makeConfig(
      [{ name, type: 'openai-chat', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'sk-je', timeoutMs: 5000 }],
      [{ id: `${name}/jev`, provider: name, upstreamModel: 'jev', tier: 'ultra', pricing: PRICING }]
    );
  }

  test('gate ON + client omitted: the effort question rides the same call and parses into the result', async () => {
    let body: any = null;
    const upstream = decisionUpstream(
      {
        tier: { type: 'choice', choice: 'pro', confidence: 0.95 },
        effort: { type: 'choice', choice: 'high', confidence: 0.88 },
      },
      (b) => (body = b)
    );
    try {
      const { registry } = bootServer(decisionOnlyConfig(upstream.port));
      const result = await evaluateIR(
        { model: 'auto', messages: [{ role: 'user', content: PROOF }] },
        { enabled: true, model: 'je/jev', timeoutMs: 5000, effortDecision: true },
        registry
      );
      expect(result).not.toBeNull();
      expect(result!.targetTier).toBe('pro');
      expect(result!.effort).toBe('high');
      expect(result!.effortConfidence).toBeCloseTo(0.88, 10);
      expect(result!.reasonParams?.effort).toBe('high');
      // The wire carried BOTH questions; the effort answer space is the
      // full 7-level ladder, 'none' included.
      const wirePayload = JSON.parse(body.messages[1].content.split('\n').slice(1).join('\n'));
      expect(Object.keys(wirePayload.questions).sort()).toEqual(['effort', 'tier']);
      expect(Object.keys(wirePayload.questions.effort.criteria)).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
      expect(wirePayload.questions.effort.type).toBe('choice');
    } finally {
      upstream.stop(true);
    }
  });

  test('client-explicit reasoning_effort suppresses the effort question entirely', async () => {
    let body: any = null;
    const upstream = decisionUpstream(
      { tier: { type: 'choice', choice: 'plus', confidence: 0.9 } },
      (b) => (body = b)
    );
    try {
      const { registry } = bootServer(decisionOnlyConfig(upstream.port, 'je2'));
      const result = await evaluateIR(
        { model: 'auto', messages: [{ role: 'user', content: PROOF }], reasoning_effort: 'low' },
        { enabled: true, model: 'je2/jev', timeoutMs: 5000, effortDecision: true },
        registry
      );
      // Never second-guess the client: the question was not even asked.
      const wirePayload = JSON.parse(body.messages[1].content.split('\n').slice(1).join('\n'));
      expect(Object.keys(wirePayload.questions)).toEqual(['tier']);
      expect(result!.effort).toBeUndefined();
    } finally {
      upstream.stop(true);
    }
  });

  test('gate OFF (default): no effort question, no effort in the result — even when the upstream volunteers one', async () => {
    let body: any = null;
    const upstream = decisionUpstream(
      {
        tier: { type: 'choice', choice: 'plus', confidence: 0.9 },
        effort: { type: 'choice', choice: 'max', confidence: 0.99 }, // ignored
      },
      (b) => (body = b)
    );
    try {
      const { registry } = bootServer(decisionOnlyConfig(upstream.port, 'je3'));
      const result = await evaluateIR(
        { model: 'auto', messages: [{ role: 'user', content: PROOF }] },
        { enabled: true, model: 'je3/jev', timeoutMs: 5000 },
        registry
      );
      const wirePayload = JSON.parse(body.messages[1].content.split('\n').slice(1).join('\n'));
      expect(Object.keys(wirePayload.questions)).toEqual(['tier']);
      expect(result!.effort).toBeUndefined();
    } finally {
      upstream.stop(true);
    }
  });

  test('a garbled effort answer never sinks a good tier decision', async () => {
    // Converted-path semantics: a choice outside the criteria keys cannot
    // survive synthesis — the answer is REPAIRED to the argmax probability
    // ('high' here) and the tier decision stands.
    const upstream = decisionUpstream({
      tier: { type: 'choice', choice: 'pro', probabilities: { lite: 0, plus: 0.05, pro: 0.93, ultra: 0.02 }, confidence: 0.93 },
      effort: { type: 'choice', choice: 'banana', probabilities: { none: 0, low: 0, medium: 0, high: 1, xhigh: 0, max: 0 }, confidence: 0.7 },
    });
    try {
      const { registry } = bootServer(decisionOnlyConfig(upstream.port, 'je4'));
      const result = await evaluateIR(
        { model: 'auto', messages: [{ role: 'user', content: PROOF }] },
        { enabled: true, model: 'je4/jev', timeoutMs: 5000, effortDecision: true },
        registry
      );
      expect(result).not.toBeNull();
      expect(result!.targetTier).toBe('pro');
      expect(result!.effort).toBe('high');
    } finally {
      upstream.stop(true);
    }
  });

  test('the decision cache namespaces on the gate: effort answers never leak across modes', async () => {
    let calls = 0;
    const upstream = decisionUpstream(
      {
        tier: { type: 'choice', choice: 'pro', confidence: 0.9 },
        effort: { type: 'choice', choice: 'low', confidence: 0.9 },
      },
      () => calls++
    );
    try {
      const { registry } = bootServer(decisionOnlyConfig(upstream.port, 'je5'));
      const req: ChatCompletionRequest = { model: 'auto', messages: [{ role: 'user', content: PROOF }] };
      const on = { enabled: true, model: 'je5/jev', timeoutMs: 5000, effortDecision: true };

      const first = await evaluateIR(req, on, registry);
      expect(first!.effort).toBe('low');
      const second = await evaluateIR(req, on, registry);
      expect(second!.reason).toContain('[Decision Cache]');
      expect(second!.effort).toBe('low'); // the effort answer survives the cache round-trip
      expect(calls).toBe(1); // the second judgment was served from cache

      // Gate OFF: same state, different namespace → a fresh routing judge call, no effort.
      const off = await evaluateIR(req, { enabled: true, model: 'je5/jev', timeoutMs: 5000 }, registry);
      expect(off!.effort).toBeUndefined();
      expect(off!.reason).not.toContain('[Decision Cache]');
      expect(calls).toBe(2);
    } finally {
      upstream.stop(true);
    }
  });

  test('full chain: judge-decided effort reaches the serving payload, the X-OCR headers, the trace, and the experience table', async () => {
    const execSeen: any[] = [];
    const decisionSrv = decisionUpstream({
      tier: { type: 'choice', choice: 'pro', confidence: 0.95 },
      effort: { type: 'choice', choice: 'high', confidence: 0.88 },
    });
    const exec = serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        execSeen.push(await req.json());
        return Response.json(fakeChat('served with judge decision effort'));
      },
    });
    try {
      const config = makeConfig(
        [
          { name: 'fc-decision', type: 'openai-chat', baseUrl: `http://127.0.0.1:${decisionSrv.port}`, apiKey: 'sk-j', timeoutMs: 5000 },
          { name: 'fc-exec', type: 'openai-chat', baseUrl: `http://127.0.0.1:${exec.port}`, apiKey: 'sk-e', timeoutMs: 5000 },
        ],
        [
          // ULTRA keeps the routing judge model out of the pro pool it selects.
          { id: 'fc-decision/jev', provider: 'fc-decision', upstreamModel: 'jev', tier: 'ultra', pricing: PRICING },
          {
            id: 'fc-exec/pro-chat',
            provider: 'fc-exec',
            upstreamModel: 'pro-chat',
            tier: 'pro',
            pricing: PRICING,
            supportedReasoningEfforts: ['low', 'medium', 'high'],
          },
        ]
      );
      config.judge = {
        ...config.judge,
        enabled: true, model: 'fc-decision/jev', timeoutMs: 5000, effortDecision: true,
      };
      const { app, orchestrator } = bootServer(config);
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/chat/completions',
          headers: { 'content-type': 'application/json' },
          payload: { model: 'auto', messages: [{ role: 'user', content: PROOF }] },
        });
        expect(res.statusCode).toBe(200);

        // 1. The serving upstream received the judge-decided level.
        expect(execSeen.length).toBe(1);
        expect(execSeen[0].reasoning_effort).toBe('high');

        // 2. The client sees the effective ask AND its author.
        expect(res.headers['x-ocr-tier']).toBe('pro');
        expect(res.headers['x-ocr-thinking-requested']).toBe('high');
        expect(res.headers['x-ocr-thinking-actual']).toBe('high');
        expect(res.headers['x-ocr-thinking-degraded']).toBe('false');
        expect(res.headers['x-ocr-thinking-source']).toBe('judge');

        // 3. The trace attributes the ask to the routing judge (ADR-0012 §2).
        const sessionId = String(res.headers['x-ocr-session-id']);
        const traces = orchestrator.getTraceTracker().getTracesBySession(sessionId);
        expect(traces.length).toBe(1);
        expect(traces[0].execution.requestedEffort).toBe('high');
        expect(traces[0].execution.actualEffort).toBe('high');
        expect(traces[0].execution.reasoningDegraded).toBe(false);
        expect(traces[0].execution.effortSource).toBe('judge');

        // 4. The experience table learned the level with the tier
        //    (judge_confident write-back — confidence 0.95 ≥ 0.85).
        const entry = getRouteEntryStore().peek(promptHashOf(normalizePrompt(PROOF)));
        expect(entry).toBeDefined();
        expect(entry!.tier).toBe('pro');
        expect(entry!.effort).toBe('high');
        expect(entry!.source).toBe('judge_confident');
      } finally {
        await app.close();
      }
    } finally {
      decisionSrv.stop(true);
      exec.stop(true);
    }
  });

  test('effortFloor: an judge decision BELOW the floor serves AT the floor and ledgers the clamp', async () => {
    const execSeen: any[] = [];
    // NOT `PROOF`: an earlier test in this file writes a PROOF experience row
    // (with its own effort) into the process-wide route-entry store, and
    // `beforeEach` cannot evict it — an entry hit would pre-empt the judge
    // injection this case is about.
    const FLOOR_PROMPT = 'Explain why the floor exists.';
    // The routing judge picks 'none' — below the default floor ('low').
    // ADR-0011 §6: automatic machinery never strips thinking below the floor;
    // the only lever lower is the user's @ocr-effort-down.
    const decisionSrv = decisionUpstream({
      tier: { type: 'choice', choice: 'pro', confidence: 0.95 },
      effort: { type: 'choice', choice: 'none', confidence: 0.9 },
    });
    const exec = serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        execSeen.push(await req.json());
        return Response.json(fakeChat('served at the floor'));
      },
    });
    try {
      const config = makeConfig(
        [
          { name: 'fl-decision', type: 'openai-chat', baseUrl: `http://127.0.0.1:${decisionSrv.port}`, apiKey: 'sk-j', timeoutMs: 5000 },
          { name: 'fl-exec', type: 'openai-chat', baseUrl: `http://127.0.0.1:${exec.port}`, apiKey: 'sk-e', timeoutMs: 5000 },
        ],
        [
          { id: 'fl-decision/jev', provider: 'fl-decision', upstreamModel: 'jev', tier: 'ultra', pricing: PRICING },
          {
            id: 'fl-exec/pro-chat',
            provider: 'fl-exec',
            upstreamModel: 'pro-chat',
            tier: 'pro',
            pricing: PRICING,
            supportedReasoningEfforts: ['low', 'medium', 'high'],
          },
        ]
      );
      config.judge = {
        ...config.judge,
        enabled: true, model: 'fl-decision/jev', timeoutMs: 5000, effortDecision: true,
      };
      const { app, orchestrator } = bootServer(config);
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/chat/completions',
          headers: { 'content-type': 'application/json' },
          payload: { model: 'auto', messages: [{ role: 'user', content: FLOOR_PROMPT }] },
        });
        expect(res.statusCode).toBe(200);

        // The wire carries the FLOOR, not the sub-floor decision.
        expect(execSeen[0].reasoning_effort).toBe(DEFAULT_JUDGE_EFFORT_FLOOR);
        expect(res.headers['x-ocr-thinking-requested']).toBe(DEFAULT_JUDGE_EFFORT_FLOOR);
        expect(res.headers['x-ocr-thinking-source']).toBe('judge');

        // The clamp is ledgered so the operator sees whose judgement landed.
        await flushRoutingLedgerForTests();
        const ledgerFile = path.join(getEnvPaths().dataDir, 'routing-ledger.jsonl');
        const rows = fs
          .readFileSync(ledgerFile, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l));
        const clamp = rows.find((r) => r.kind === 'effort_change');
        expect(clamp).toBeDefined();
        expect(clamp.detail).toMatchObject({
          source: 'judge',
          baseline: 'floor',
          from: 'none',
          to: DEFAULT_JUDGE_EFFORT_FLOOR,
        });
      } finally {
        await app.close();
      }
    } finally {
      decisionSrv.stop(true);
      exec.stop(true);
    }
  });
});

describe('routing judge input window (ADR-0001 §4)', () => {
  test('keeps the current prompt, tool roster, system digest, and only the last 3 prior turns', async () => {
    let seenState = '';
    const upstream = serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as any;
        const payload = JSON.parse(body.messages[1].content.split('\n').slice(1).join('\n'));
        seenState = payload.state;
        return Response.json(chatAnswers({ tier: { type: 'choice', choice: 'plus', confidence: 0.9 } }));
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-window', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }],
        [{ id: 'judge-window/jev', provider: 'judge-window', upstreamModel: 'jev', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }]
      );
      const { registry } = bootServer(config);
      const messages: any[] = [
        { role: 'system', content: 'SYSTEM RULES FOR A CODING GATEWAY' },
        { role: 'user', content: 'TURN 1' },
        { role: 'assistant', content: 'ANSWER 1' },
        { role: 'user', content: 'TURN 2' },
        { role: 'assistant', content: 'ANSWER 2' },
        { role: 'user', content: 'TURN 3' },
        { role: 'assistant', content: 'ANSWER 3' },
        { role: 'user', content: 'TURN 4' },
        { role: 'assistant', content: 'ANSWER 4' },
        { role: 'user', content: 'TURN 5' },
        { role: 'assistant', content: 'ANSWER 5' },
        { role: 'user', content: `CURRENT_START ${'x'.repeat(7000)} CURRENT_TAIL` },
      ];
      const result = await evaluateIR(
        {
          model: 'auto',
          messages,
          tools: [{
            type: 'function',
            function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } },
          }],
        },
        { enabled: true, model: 'judge-window/jev', timeoutMs: 5000 },
        registry
      );
      expect(result).not.toBeNull();
      expect(seenState).toContain('tools(1): read_file');
      expect(seenState).toContain('system: SYSTEM RULES');
      expect(seenState).toContain('CURRENT_START');
      expect(seenState).toContain('CURRENT_TAIL');
      expect(seenState).toContain('user: TURN 5');
      expect(seenState).not.toContain('user: TURN 2');
      expect(seenState.length).toBeLessThan(13000);
    } finally {
      upstream.stop(true);
    }
  });

  test('collapses tool results to name + size instead of replaying their content', async () => {
    let seenState = '';
    const upstream = serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as any;
        const payload = JSON.parse(body.messages[1].content.split('\n').slice(1).join('\n'));
        seenState = payload.state;
        return Response.json(chatAnswers({ tier: { type: 'choice', choice: 'pro', confidence: 0.8 } }));
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-tools', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }],
        [{ id: 'judge-tools/jev', provider: 'judge-tools', upstreamModel: 'jev', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }]
      );
      const { registry } = bootServer(config);
      await evaluateIR(
        {
          model: 'auto',
          messages: [
            { role: 'user', content: 'inspect the file' },
            {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"x"}' } }],
            } as any,
            { role: 'tool', tool_call_id: 'call_1', content: 'R'.repeat(5000) } as any,
            { role: 'assistant', content: 'done' },
            { role: 'user', content: 'now fix it' },
          ],
        },
        { enabled: true, model: 'judge-tools/jev', timeoutMs: 5000 },
        registry
      );
      expect(seenState).toContain('tool: [tool_result read_file, 5000 chars]');
      expect(seenState).not.toContain('R'.repeat(100));
    } finally {
      upstream.stop(true);
    }
  });

  test('cache identity includes the raw current prompt, not just the truncated digest', async () => {
    let calls = 0;
    const upstream = serve({
      port: 0,
      async fetch(req) {
        calls++;
        const body = (await req.json()) as any;
        const payload = JSON.parse(body.messages[1].content.split('\n').slice(1).join('\n'));
        const state = payload.state;
        const choice = state.includes('Question A') ? 'lite' : state.includes('Question B') ? 'ultra' : 'plus';
        return Response.json(chatAnswers({ tier: { type: 'choice', choice, confidence: 0.9 } }));
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-cache', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }],
        [{ id: 'judge-cache/jev', provider: 'judge-cache', upstreamModel: 'jev', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }]
      );
      const { registry } = bootServer(config);
      const common = [
        { role: 'user', content: 'earlier turn' },
        { role: 'assistant', content: 'H'.repeat(5000) },
      ] as any[];
      const judgeConfig = { enabled: true, model: 'judge-cache/jev', timeoutMs: 5000 } as const;

      const first = await evaluateIR({ model: 'auto', messages: [...common, { role: 'user', content: 'Question A' }] }, judgeConfig, registry);
      const second = await evaluateIR({ model: 'auto', messages: [...common, { role: 'user', content: 'Question B' }] }, judgeConfig, registry);

      expect(calls).toBe(2);
      expect(first?.targetTier).toBe('lite');
      expect(second?.targetTier).toBe('ultra');
    } finally {
      upstream.stop(true);
    }
  });
});

describe('routing judge criteria profiles (ADR-0001 §4a)', () => {
  test('a non-balanced profile changes the wire criteria AND splits the decision cache', async () => {
    const seen: any[] = [];
    let calls = 0;
    const upstream = serve({
      port: 0,
      async fetch(req) {
        calls++;
        const body = (await req.json()) as any;
        seen.push(JSON.parse(body.messages[1].content.split('\n').slice(1).join('\n')));
        return Response.json(chatAnswers({ tier: { type: 'choice', choice: 'pro', confidence: 0.9 } }));
      },
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-profile', type: 'openai-chat', baseUrl: `http://localhost:${upstream.port}`, apiKey: 'sk-test' }],
        [{ id: 'judge-profile/jev', provider: 'judge-profile', upstreamModel: 'jev', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }]
      );
      const { registry } = bootServer(config);
      const request: ChatCompletionRequest = { model: 'auto', messages: [{ role: 'user', content: PROOF }] };
      const judgeConfig = { enabled: true, model: 'judge-profile/jev', timeoutMs: 5000 } as const;

      const balanced = await evaluateIR(request, judgeConfig, registry, undefined, undefined, undefined, 'balanced');
      const coding = await evaluateIR(request, judgeConfig, registry, undefined, undefined, undefined, 'coding');
      const general = await evaluateIR(request, judgeConfig, registry, undefined, undefined, undefined, 'general');

      // Same state, same model: the namespace split means THREE wire calls —
      // an answer produced under one ladder is never served to another.
      expect(calls).toBe(3);
      expect(balanced!.criteriaProfile).toBe('balanced');
      expect(coding!.criteriaProfile).toBe('coding');
      expect(general!.criteriaProfile).toBe('general');
      // Provenance rides reasonParams only when it is NOT the neutral default,
      // so the balanced decision shape stays byte-identical to the pre-ADR one.
      expect(balanced!.reasonParams).toEqual({ model: 'judge-profile/jev', tier: 'pro' });
      expect(coding!.reasonParams).toEqual({ model: 'judge-profile/jev', tier: 'pro', criteriaProfile: 'coding' });
      expect(general!.reasonParams).toEqual({ model: 'judge-profile/jev', tier: 'pro', criteriaProfile: 'general' });

      // Three ladders, the SAME four rungs, different anchors.
      const criteriaOf = (i: number) => seen[i].questions.tier.criteria as Record<string, string>;
      expect(Object.keys(criteriaOf(0)).sort()).toEqual(['lite', 'plus', 'pro', 'ultra']);
      expect(criteriaOf(1).plus).not.toBe(criteriaOf(0).plus);
      expect(criteriaOf(2).plus).not.toBe(criteriaOf(0).plus);
      expect(criteriaOf(1).plus).not.toBe(criteriaOf(2).plus);
      // The question text is shared by every variant.
      expect(seen[1].questions.tier.instructions).toBe(seen[0].questions.tier.instructions);

      // A repeat under the SAME profile is a cache hit (one key space each).
      const again = await evaluateIR(request, judgeConfig, registry, undefined, undefined, undefined, 'coding');
      expect(calls).toBe(3);
      expect(again!.reasonParams?.cached).toBe(true);
      expect(again!.criteriaProfile).toBe('coding');
    } finally {
      upstream.stop(true);
    }
  });

  test('RouterEngine.routeAsync forwards judge reasonParams when adopted and withholds rejected judge fields', async () => {
    const upstream = serve({
      port: 0,
      fetch: async () => Response.json(chatAnswers({ tier: { type: 'choice', choice: 'pro', confidence: 0.9 } })),
    });
    try {
      const config = makeConfig(
        [{ name: 'judge-forward', type: 'openai-chat', baseUrl: `http://127.0.0.1:${upstream.port}`, apiKey: 'sk-test' }],
        [{ id: 'judge-forward/jev', provider: 'judge-forward', upstreamModel: 'jev', tier: 'plus', pricing: { input: 0, output: 0, cacheRead: 0 } }],
      );
      const { registry } = bootServer(config);
      const judgeConfig = {
        enabled: true,
        model: 'judge-forward/jev',
        timeoutMs: 5000,
      };
      const request = toIR({
        model: 'auto',
        messages: [{ role: 'user', content: 'Refactor this TypeScript module cleanly' }],
      });
      const routing = {
        mode: 'smart' as const,
        costEscalation: 'to_fallback_tier' as const,
        defaultTier: 'lite' as const,
        escalation: { enabled: false, maxTier: 'ultra' as const },
      };

      const adopted = await RouterEngine.routeAsync(
        request,
        judgeConfig,
        registry,
        undefined,
        undefined,
        undefined,
        undefined,
        routing,
        { isPrimary: true, turnIndex: null, criteriaProfile: 'coding', judgeAdoptThreshold: 0.6 },
      );
      expect(adopted.decisionSource).toBe('judge_prior');
      expect(adopted.reasonParams).toEqual({
        model: 'judge-forward/jev',
        tier: 'pro',
        criteriaProfile: 'coding',
      });

      const cached = await RouterEngine.routeAsync(
        request,
        judgeConfig,
        registry,
        undefined,
        undefined,
        undefined,
        undefined,
        routing,
        { isPrimary: true, turnIndex: null, criteriaProfile: 'coding', judgeAdoptThreshold: 0.6 },
      );
      expect(cached.decisionSource).toBe('judge_prior');
      expect(cached.reasonParams).toEqual({
        model: 'judge-forward/jev',
        tier: 'pro',
        criteriaProfile: 'coding',
        cached: true,
      });

      const rejected = await RouterEngine.routeAsync(
        request,
        judgeConfig,
        registry,
        undefined,
        undefined,
        undefined,
        undefined,
        routing,
        { isPrimary: true, turnIndex: null, criteriaProfile: 'coding', judgeAdoptThreshold: 0.99 },
      );
      expect(rejected.decisionSource).toBe('default');
      expect(rejected.reasonParams).toEqual({ criteriaProfile: 'coding' });
    } finally {
      upstream.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// The judge's decider is a CHAIN (ADR-0001 §4): one dead decision model is a
// failed candidate, not the whole judge's verdict. These call RoutingJudge
// .evaluate with a faked registry because the contract under test is the walk
// itself — which candidates, in what order, inside what budget — and a live
// registry would make that an accident of the boot config.
// ---------------------------------------------------------------------------
describe('routing judge candidate chain', () => {
  const judgeModel = (id: string): ModelRegistration =>
    ({ id, provider: id.split('/')[0], upstreamModel: id, wire: 'openai-chat' }) as ModelRegistration;

  /** A registered physical model answering the tier question with `choice`. */
  const chainRegistry = (
    models: ModelRegistration[],
    answer: (modelId: string, callIndex: number) => unknown,
    credentialPrefix?: string
  ) => {
    const calls: string[] = [];
    const byId = new Map(models.map((m) => [m.id, m]));
    const registry = {
      getModel: (id: string) => byId.get(id),
      isCombo: (id: string) => id === 'combo:decide',
      isComboDisabled: () => false,
      resolveCombo: () => models,
      pickComboLeader: () => {
        throw new Error('a decider resolution must never consume a combo rotation slot');
      },
      getCandidateModelsForTier: () => models,
      modelAvailable: (m: ModelRegistration) => ({ available: !m.id.endsWith('-down') }),
      getCredentialChain: () => (credentialPrefix ? [{ keyHashPrefix: credentialPrefix }] : undefined),
      // Mirrors ProviderRegistry.admitExecution's contract: one credential
      // selection plus the consuming breaker gate, surfaced to the decision
      // plane (which meters that credential).
      admitExecution: () => ({
        credential: credentialPrefix ? { keyHashPrefix: credentialPrefix, key: 'sk-test' } : undefined,
        keyHashPrefix: credentialPrefix,
      }),
      getCircuitBreakerManager: () => ({
        recordSuccessScoped: () => {},
        recordFailureScoped: () => {},
      }),
      execute: async (_request: unknown, model: ModelRegistration) => {
        const callIndex = calls.length;
        calls.push(model.id);
        const outcome = answer(model.id, callIndex);
        if (outcome instanceof Error) throw outcome;
        return {
          id: `resp_${calls.length}`,
          model: model.upstreamModel,
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: JSON.stringify(outcome) }] }],
          usage: { inputTokens: 120, outputTokens: 30 },
        } as any;
      },
    } as any;
    return { registry, calls };
  };

  const tierAnswer = (tier: string) => ({ answers: { tier: { choice: tier, confidence: 0.9 } } });
  const judgeConfig = (over: Partial<JudgeConfig> = {}): JudgeConfig =>
    ({ enabled: true, timeoutMs: 5000, decisionCache: { enabled: false }, ...over }) as JudgeConfig;
  const ask = (prompt: string) => ({ model: 'auto', stream: false, messages: [{ role: 'user', content: prompt }] });

  test('a failing head candidate is followed by the next one, and the trace counts the attempts', async () => {
    RoutingJudge.clearDecisionCache();
    const { registry, calls } = chainRegistry(
      [judgeModel('head/one'), judgeModel('tail/two')],
      (id) => (id === 'head/one' ? new Error('upstream 503') : tierAnswer('pro'))
    );
    const result = await evaluateIR(ask('does the chain walk?'), judgeConfig({ model: 'combo:decide' }), registry);
    expect(calls).toEqual(['head/one', 'tail/two']);
    expect(result?.targetTier).toBe('pro');
    expect(result?.model).toBe('tail/two');
    expect(result?.reasonParams).toEqual({ model: 'tail/two', tier: 'pro', judgeAttempts: 2 });
    // The fallback answer is a real serve: the last-attempt record clears the failure.
    expect(RoutingJudge.getLastOutcome()?.ok).toBe(true);
  });

  test('a single candidate keeps the pre-chain decision shape byte-identical', async () => {
    RoutingJudge.clearDecisionCache();
    const { registry, calls } = chainRegistry([judgeModel('solo/one')], () => tierAnswer('lite'));
    const result = await evaluateIR(ask('one model, no fallback'), judgeConfig({ model: 'solo/one' }), registry);
    expect(calls).toEqual(['solo/one']);
    expect(result?.reasonParams).toEqual({ model: 'solo/one', tier: 'lite' });
    expect('judgeAttempts' in (result?.reasonParams ?? {})).toBe(false);
  });

  test('a budget too short to answer never starts the next candidate', async () => {
    RoutingJudge.clearDecisionCache();
    const { registry, calls } = chainRegistry(
      [judgeModel('head/one'), judgeModel('tail/two')],
      () => new Error('instant failure')
    );
    // 500 ms of budget is below JUDGE_MIN_ATTEMPT_MS: the head fails inside it, and
    // spending the rest on a candidate that cannot finish would only delay the
    // caller's default tier. The chain stops on budget, not on a blown deadline.
    const result = await evaluateIR(ask('short budget'), judgeConfig({ model: 'combo:decide', timeoutMs: 500 }), registry);
    expect(calls).toEqual(['head/one']);
    expect(result).toBeNull();
  });

  test('the whole chain shares one deadline', async () => {
    RoutingJudge.clearDecisionCache();
    const { registry, calls } = chainRegistry(
      [judgeModel('head/one'), judgeModel('tail/two')],
      (id) => (id === 'head/one' ? new Error('nope') : tierAnswer('ultra'))
    );
    // Both candidates answer instantly, so 5 s of shared budget is plenty.
    const ok = await evaluateIR(ask('shared budget, plenty'), judgeConfig({ model: 'combo:decide', timeoutMs: 5000 }), registry);
    expect(ok?.targetTier).toBe('ultra');
    expect(calls.length).toBe(2);
  });

  test('judge dial usage lands on the credential plane, never on the caller key', async () => {
    RoutingJudge.clearDecisionCache();
    const { registry } = chainRegistry([judgeModel('solo/one')], () => tierAnswer('plus'), 'abcd1234');
    const limiter = getRateLimiter();
    const original = limiter.recordUsage;
    const seen: { subject: string; usage: { tokens?: number; costUsd?: number | undefined } }[] = [];
    (limiter as any).recordUsage = (subject: string, usage: any) => {
      seen.push({ subject, usage });
      return undefined as any;
    };
    try {
      const result = await evaluateIR(ask('who pays for the decision'), judgeConfig({ model: 'solo/one' }), registry);
      expect(result?.targetTier).toBe('plus');
    } finally {
      (limiter as any).recordUsage = original;
    }
    // Exactly one record, on the credential the admission gate admitted and the
    // decision plane surfaced (the dialed credential).
    expect(seen.length).toBe(1);
    expect(seen[0].subject).toBe(credentialSubject('solo', 'abcd1234'));
    expect(seen[0].usage.tokens).toBe(150);
    // The caller's api-key subject (`key:<id>`) must never carry decision spend:
    // a routing decision is gateway overhead, and charging it to the caller would
    // let gateway machinery trip that caller's own limit.
    expect(seen[0].subject.startsWith('credential:')).toBe(true);
  });

  test('a multi-credential chain bills the admitted credential, never the chain head', async () => {
    RoutingJudge.clearDecisionCache();
    const { registry } = chainRegistry([judgeModel('solo/one')], () => tierAnswer('plus'), 'head');
    // Multi-credential provider: admission spreads to the second credential, so
    // the chain head ('head') is NOT the credential that served the call.
    Object.assign(registry, {
      getCredentialChain: () => [
        { keyHashPrefix: 'head', key: 'sk-head' },
        { keyHashPrefix: 'tail', key: 'sk-tail' },
      ],
      admitExecution: () => ({
        credential: { keyHashPrefix: 'tail', key: 'sk-tail' },
        keyHashPrefix: 'tail',
      }),
    });
    const limiter = getRateLimiter();
    const original = limiter.recordUsage;
    const seen: string[] = [];
    Object.assign(limiter, {
      recordUsage: (subject: string) => {
        seen.push(subject);
      },
    });
    try {
      const result = await evaluateIR(ask('who pays for the spread decision'), judgeConfig({ model: 'solo/one' }), registry);
      expect(result?.targetTier).toBe('plus');
    } finally {
      Object.assign(limiter, { recordUsage: original });
    }
    expect(seen).toEqual([credentialSubject('solo', 'tail')]);
  });
});
