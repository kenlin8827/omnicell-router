import '../helpers/sandbox-home.js';
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import {
  getConfigPath,
  getRuntimeConfigRef,
  loadConfig,
  registerRuntimeConfigRef,
  saveConfig,
  saveRawConfig,
} from '../../src/config/index.js';
import type { ModelRegistration, RouterConfig, TierMemberRule } from '../../src/config/types.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { keyHashPrefix } from '../../src/opencode/credentials/index.js';
import type { CallCredential, LLMProvider } from '../../src/providers/base.js';
import type { CanonicalRequest } from '../../src/ir/types.js';
import type { TierLevel } from '../../src/types/router.js';
import { checkModelAccess } from '../../src/auth/model-access.js';
import { buildKeyModelsView } from '../../src/auth/key-models.js';
import { createApiKey, deleteApiKey } from '../../src/auth/api-keys.js';
import { decideAutoTier } from '../../src/router/auto-policy.js';
import { routingModeForceTier } from '../../src/router/index.js';
import { getRouteEntryStore, promptHashOf } from '../../src/router/route-entries.js';
import { runSystemoneDecision } from '../../src/protocols/systemone/decide.js';
import { credentialSubject, getRateLimiter, RateLimiter, setRateLimiterForTests } from '../../src/ratelimit/rate-limiter.js';
import { UpstreamError } from '../../src/resilience/error-classifier.js';
import { processIR, responseIR } from '../helpers/ir.js';

const cred = (key: string, label: string): CallCredential => ({
  key,
  keyHashPrefix: keyHashPrefix(key),
  label,
});

const mkModel = (id: string, provider: string, extra: Partial<ModelRegistration> = {}): ModelRegistration => ({
  id,
  provider,
  upstreamModel: id.split('/')[1] ?? id,
  autoTier: true,
  wire: 'openai-chat',
  protocols: ['openai-chat'],
  pricing: { input: 1, output: 2, cacheRead: 0.1 },
  ...extra,
});

const commit = (registry: ProviderRegistry, members: Partial<Record<TierLevel, TierMemberRule[]>>) =>
  registry.reclassifyTiers({ lite: [], plus: [], pro: [], ultra: [], ...members } as Record<TierLevel, TierMemberRule[]>);

function makeConfig(extras: Partial<RouterConfig> = {}): RouterConfig {
  const base = loadConfig();
  return {
    ...base,
    port: 0,
    host: '127.0.0.1',
    models: [],
    tiers: {},
    combos: [],
    session: { enabled: true, strategy: 'monotonic', ttlSeconds: 3600, maxSessions: 100 },
    fallback: { enabled: true, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
    retry: {
      enabled: true,
      inplace: { enabled: false, maxAttempts: 0, backoffMs: 1, jitterMs: 0 },
      failover: { enabled: true, tierCrossPolicy: 'allow_escalate' },
    },
    circuitBreaker: {
      enabled: true,
      failureThreshold: 100,
      initialCooldownMs: 600_000,
      credentialAffinity: { cacheTtlMs: 300_000 },
    },
    routing: {
      mode: 'smart',
      costEscalation: 'to_fallback_tier',
      capabilityPinSwitch: 'auto',
      capabilityMediaFallback: 'refuse',
      auto: {},
      ...(extras.routing ?? {}),
    },
    ...extras,
  } as RouterConfig;
}

function makeStub(
  name: string,
  handler?: (req: CanonicalRequest, model: ModelRegistration, cred?: CallCredential) => Promise<ReturnType<typeof responseIR>>,
) {
  const seen: { req: CanonicalRequest; model: ModelRegistration; cred?: CallCredential }[] = [];
  const provider: LLMProvider = {
    name,
    async createCompletion(req, model, _ctx, credential) {
      seen.push({ req, model, cred: credential });
      if (handler) return handler(req, model, credential);
      return responseIR(`served:${model.id}`, {
        id: `resp-${name}-${seen.length}`,
        model: model.upstreamModel,
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      });
    },
  };
  return { provider, seen };
}

describe('Routing audit self-proved fixes', () => {
  it('1. expires credential affinity after idle > cacheTtlMs despite applyRatchet touching lastActiveAt', async () => {
    const chain = [cred('sk-aff-ttl-1', 'k1'), cred('sk-aff-ttl-2', 'k2')];
    const config = makeConfig({
      circuitBreaker: {
        enabled: true,
        failureThreshold: 100,
        credentialAffinity: { cacheTtlMs: 500 },
      },
    });
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    const stub = makeStub('p1');
    registry.registerProvider('p1', stub.provider, chain);
    const model = mkModel('p1/m1', 'p1', { tier: 'plus', isDefaultInTier: true });
    registry.registerModel(model, true);
    commit(registry, { plus: [{ pattern: 'p1/m1' }] });
    const orch = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const sid = 'sess-aff-ttl-expire';

    const r1 = await processIR(orch, { model: 'p1/m1', messages: [{ role: 'user', content: 't1' }] }, { headers: { 'x-session-id': sid } });
    const firstPrefix = r1.servedCredentialPrefix!;
    const otherPrefix = chain.find((c) => c.keyHashPrefix !== firstPrefix)!.keyHashPrefix;
    const session = orch.getSessionManager().getSession(sid)!;

    // Within TTL window: binding stays pinned.
    session.lastActiveAt = Date.now() - 100;
    const r2 = await processIR(orch, { model: 'p1/m1', messages: [{ role: 'user', content: 't2' }] }, { headers: { 'x-session-id': sid } });
    expect(r2.servedCredentialPrefix).toBe(firstPrefix);

    // Rate-limit the originally bound credential so a fresh spread past TTL deterministically moves off it.
    const rl = new RateLimiter();
    setRateLimiterForTests(rl);
    try {
      rl.penalize(credentialSubject('p1', firstPrefix), 60_000);
      session.lastActiveAt = Date.now() - 1_000;
      const r3 = await processIR(orch, { model: 'p1/m1', messages: [{ role: 'user', content: 't3' }] }, { headers: { 'x-session-id': sid } });
      expect(r3.servedCredentialPrefix).toBe(otherPrefix);
      expect(orch.getSessionManager().getSession(sid)?.boundKeyHashPrefix).toBe(otherPrefix);
    } finally {
      setRateLimiterForTests(new RateLimiter());
    }
  });

  it('2. lazily expires idle sessions below maxSessions while preserving anchors/turn numbering, and supports applyConfig', async () => {
    const config = makeConfig({
      session: { enabled: true, strategy: 'monotonic', ttlSeconds: 10, maxSessions: 100 },
    });
    const registry = new ProviderRegistry(config, true);
    const orch = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const sid = 'sess-ttl-lazy';

    const r1 = await processIR(orch, { model: 'auto', messages: [{ role: 'user', content: 'turn 1' }] }, { headers: { 'x-session-id': sid } });
    expect(r1.sessionId).toBe(sid);
    const mgr = orch.getSessionManager();
    const s = mgr.getSession(sid)!;
    s.maxTier = 'ultra';
    s.pinnedModel = 'mock-ultra';
    s.requiredCapabilities = ['input:image'];
    s.lastActiveAt = Date.now() - 20_000;

    // Below maxSessions (1 < 100): lazy expiry drops stale routing state.
    expect(mgr.getSession(sid)).toBeUndefined();
    expect(mgr.turnHighWaterOf(sid)).toBe(1);

    const r2 = await processIR(
      orch,
      {
        model: 'auto',
        messages: [
          { role: 'user', content: 'turn 1' },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: 'turn 2 after ttl' },
        ],
      },
      { headers: { 'x-session-id': sid } },
    );
    expect(r2.sessionId).toBe(sid);
    expect(r2.tierUsed).toBe('plus');
    expect(mgr.getSession(sid)?.requiredCapabilities).toBeUndefined();
    expect(mgr.turnHighWaterOf(sid)).toBe(2);

    // Hot apply tighter TTL via applyConfig.
    const live = mgr.getSession(sid)!;
    live.lastActiveAt = Date.now() - 2_000;
    mgr.applyConfig({ ttlSeconds: 1 });
    expect(mgr.getSession(sid)).toBeUndefined();
  });

  it('3. syncRuntimeAuthView refreshes retry, circuitBreaker, fallback, compression, and session on saveConfig/saveRawConfig', () => {
    const configPath = getConfigPath();
    const diskBefore = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null;
    const liveBefore = getRuntimeConfigRef();
    const live = { ...loadConfig() };
    registerRuntimeConfigRef(live);
    try {
      const saved = saveConfig({
        fallback: { enabled: false, maxRetries: 3, escalateTier: 'pro', injectErrorContext: true },
        session: { enabled: true, strategy: 'sticky', ttlSeconds: 42, maxSessions: 55 },
        retry: { enabled: true, inplace: { enabled: true, maxAttempts: 4, backoffMs: 25, jitterMs: 5 }, failover: { enabled: false, tierCrossPolicy: 'same_tier_only' } },
      });
      expect(saved.success).toBe(true);
      expect(live.fallback?.escalateTier).toBe('pro');
      expect(live.fallback?.enabled).toBe(false);
      expect(live.session?.ttlSeconds).toBe(42);
      expect(live.session?.strategy).toBe('sticky');
      expect(live.retry?.failover?.tierCrossPolicy).toBe('same_tier_only');

      const raw = fs.readFileSync(configPath, 'utf8').replace('ttlSeconds: 42', 'ttlSeconds: 99');
      const rawSaved = saveRawConfig(raw);
      expect(rawSaved.success).toBe(true);
      expect(live.session?.ttlSeconds).toBe(99);
    } finally {
      registerRuntimeConfigRef(liveBefore);
      if (diskBefore === null) fs.rmSync(configPath, { force: true });
      else fs.writeFileSync(configPath, diskBefore, 'utf8');
    }
  });

  it('4. enforces multi-tier modelAccess, bare upstream-name policy/health selection, and pickModelForEffort bounds', async () => {
    const config = makeConfig({
      routing: { mode: 'smart', costEscalation: 'to_fallback_tier', capabilityPinSwitch: 'auto', capabilityMediaFallback: 'refuse', auto: { allowedTiers: ['plus'] } },
    });
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    const pMulti = makeStub('pMulti');
    const pAlt = makeStub('pAlt');
    registry.registerProvider('pMulti', pMulti.provider);
    registry.registerProvider('pAlt', pAlt.provider);

    const overlap = mkModel('pMulti/shared', 'pMulti', {
      upstreamModel: 'shared',
      pricing: { input: 0.5, output: 1, cacheRead: 0.1 },
      supportedReasoningEfforts: ['low', 'high'],
    });
    const ultraOnly = mkModel('pAlt/shared', 'pAlt', {
      upstreamModel: 'shared',
      pricing: { input: 2, output: 4, cacheRead: 0.2 },
      supportedReasoningEfforts: ['low', 'high'],
    });
    const plusOk = mkModel('pAlt/plus-ok', 'pAlt', {
      pricing: { input: 1, output: 2, cacheRead: 0.1 },
    });
    registry.registerModel(overlap, true);
    registry.registerModel(ultraOnly);
    registry.registerModel(plusOk);
    commit(registry, {
      lite: [{ pattern: 'pMulti/shared' }],
      plus: [{ pattern: 'pMulti/shared' }, { pattern: 'pAlt/plus-ok' }],
      pro: [{ pattern: 'pMulti/shared' }],
      ultra: [{ pattern: 'pMulti/shared' }, { pattern: 'pAlt/shared' }],
    });
    registry.applyCombos([{ id: 'overlap-combo', models: ['pMulti/shared'] }]);

    // Deny 'ultra' must block pMulti/shared even when executing via 'plus' or combo (home tier 'lite').
    const denyUltraKey = {
      id: 'k-deny-ultra', name: 'deny-ultra', key: 'sk-du', enabled: true, createdAt: '',
      modelAccess: { mode: 'deny' as const, models: ['ultra'] },
    };
    expect(checkModelAccess(registry, denyUltraKey, 'pMulti/shared').ok).toBe(false);
    expect(checkModelAccess(registry, denyUltraKey, 'overlap-combo').ok).toBe(false);

    // Allow 'ultra' must ADMIT overlapping pMulti/shared (not false 403 on home tier 'lite').
    const allowUltraKey = {
      id: 'k-allow-ultra', name: 'allow-ultra', key: 'sk-au', enabled: true, createdAt: '',
      modelAccess: { mode: 'allow' as const, models: ['auto', 'ultra'] },
    };
    expect(checkModelAccess(registry, allowUltraKey, 'pMulti/shared').ok).toBe(true);
    expect(checkModelAccess(registry, allowUltraKey, 'overlap-combo').ok).toBe(true);

    // Bare upstream name allowed when any matching provider's model is allowed.
    const allowAltKey = {
      id: 'k-allow-alt', name: 'allow-alt', key: 'sk-aa', enabled: true, createdAt: '',
      modelAccess: { mode: 'allow' as const, models: ['pAlt/shared'] },
    };
    expect(checkModelAccess(registry, allowAltKey, 'shared').ok).toBe(true);

    // key-models view mirrors multi-tier combo gate.
    const created = createApiKey({ name: 'multi-tier-key', modelAccess: { mode: 'deny', models: ['ultra'] } });
    try {
      const view = buildKeyModelsView(created.data!.id, registry);
      expect(view.status).toBe('ok');
      if (view.status === 'ok') {
        expect(view.models.find((m) => m.id === 'overlap-combo')?.allowed).toBe(false);
      }
    } finally {
      deleteApiKey(created.data!.id);
    }

    // Bare upstream-name lookup prefers healthy over tripped cheaper model.
    registry.getCircuitBreakerManager().trip('pMulti/shared', { reason: 'down', cooldownMs: 60_000 }, 'pMulti');
    expect(registry.getModelsByUpstreamName('shared')[0]?.id).toBe('pAlt/shared');
    registry.getCircuitBreakerManager().reset('pMulti/shared');

    // Orchestrator pool & bare-name resolution respect multi-tier policy.
    const orch = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const served = await processIR(
      orch,
      { model: 'plus', messages: [{ role: 'user', content: 'hi' }] },
      { modelAccess: { mode: 'deny', models: ['ultra'] } },
    );
    expect(served.modelUsed).toBe('pAlt/plus-ok');

    // Bare name skips denied cheaper pMulti/shared and picks allowed pAlt/shared.
    const bareServed = await processIR(
      orch,
      { model: 'shared', messages: [{ role: 'user', content: 'hi' }] },
      { modelAccess: { mode: 'allow', models: ['pAlt/shared'] } },
    );
    expect(bareServed.modelUsed).toBe('pAlt/shared');

    // pickModelForEffort honors allowedTiers & modelAccess.
    expect(
      registry.pickModelForEffort('plus', 'high', true, false, undefined, false, undefined, {
        allowedTiers: ['plus'],
        modelAccess: { mode: 'deny', models: ['ultra'] },
      }),
    ).toBeNull();
  });

  it('5. unresolved model names and trimmed auto honor routing.mode and modelAccess widening', async () => {
    expect(routingModeForceTier(' auto ', undefined, 'cost')).toBe('lite');
    expect(routingModeForceTier('gpt-5', undefined, 'cost')).toBeUndefined();

    const config = makeConfig({
      routing: { mode: 'cost', costEscalation: 'never', capabilityPinSwitch: 'auto', capabilityMediaFallback: 'refuse', auto: {} },
    });
    const registry = new ProviderRegistry(config, true);
    const orch = new PipelineOrchestrator(config, registry, new FinOpsTracker());

    const r = await processIR(
      orch,
      { model: 'totally-unknown-client-alias', messages: [{ role: 'user', content: 'hi' }] },
    );
    expect(r.tierUsed).toBe('lite');

    // Widening works for unresolved model too under allow mode.
    const widened = await processIR(
      orch,
      { model: 'totally-unknown-client-alias', messages: [{ role: 'user', content: 'hi' }] },
      { modelAccess: { mode: 'allow', models: ['auto', 'mock-plus'] } },
    );
    expect(widened.modelUsed).toBe('mock-plus');
  });

  it('6. schema cascade skips lite for pro/ultra, records 5A spend, avoids double-dialing plus, and respects injectErrorContext', async () => {
    const config = makeConfig({
      fallback: { enabled: true, maxRetries: 1, escalateTier: 'plus', injectErrorContext: true },
    });
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    let liteCalls = 0;
    let plusCalls = 0;
    let proCalls = 0;
    const seenPlusReq: CanonicalRequest[] = [];
    const pLite = makeStub('pLite', async (_req, model) => {
      liteCalls++;
      return responseIR('not-json', {
        id: 'l1', model: model.upstreamModel,
        usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
      });
    });
    const pPlus = makeStub('pPlus', async (req, model) => {
      plusCalls++;
      seenPlusReq.push(req);
      return responseIR('{"ok":true}', {
        id: 'p1', model: model.upstreamModel,
        usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 },
      });
    });
    const pPro = makeStub('pPro', async (_req, model) => {
      proCalls++;
      return responseIR('{"ok":"pro"}', {
        id: 'pr1', model: model.upstreamModel,
        usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
      });
    });
    registry.registerProvider('pLite', pLite.provider);
    registry.registerProvider('pPlus', pPlus.provider);
    registry.registerProvider('pPro', pPro.provider);
    registry.registerModel(mkModel('pLite/m', 'pLite'), true);
    registry.registerModel(mkModel('pPlus/m', 'pPlus'));
    registry.registerModel(mkModel('pPro/m', 'pPro'));
    commit(registry, {
      lite: [{ pattern: 'pLite/m' }],
      plus: [{ pattern: 'pPlus/m' }],
      pro: [{ pattern: 'pPro/m' }],
    });

    const tracker = new FinOpsTracker();
    const orch = new PipelineOrchestrator(config, registry, tracker);

    // 5A fails assertion -> 5A tokens accounted, 5B preserves request.model & omits forced temperature: 0.1.
    const r = await processIR(orch, {
      model: 'auto',
      messages: [{ role: 'user', content: 'return json' }],
      response_format: { type: 'json_object' },
      temperature: 0.7,
    });
    expect(r.modelUsed).toBe('pPlus/m');
    expect(liteCalls).toBe(1);
    expect(plusCalls).toBe(1);
    expect(seenPlusReq[0]?.model).toBe('auto');
    expect(seenPlusReq[0]?.generation?.temperature).toBe(0.7);
    expect(tracker.getStats().totalRequests).toBe(1);
    expect(tracker.getStats().tokens.totalInputTokens).toBe(300);
    expect(tracker.getStats().tokens.totalOutputTokens).toBe(55);

    // Pro route via RouteEntry must NOT take the lite lead.
    getRouteEntryStore().upsert({
      promptHash: promptHashOf('pro json contract prompt'),
      tier: 'pro',
      source: 'human',
      confidence: 1.0,
    });
    liteCalls = 0;
    plusCalls = 0;
    proCalls = 0;
    const rPro = await processIR(orch, {
      model: 'auto',
      messages: [{ role: 'user', content: 'pro json contract prompt' }],
      response_format: { type: 'json_object' },
    });
    expect(rPro.tierUsed).toBe('pro');
    expect(liteCalls).toBe(0);
    expect(plusCalls).toBe(0);
    expect(proCalls).toBe(1);

    // When 5A fails with no output (liteRes === null), 5B must NOT inject empty assistant message or error context.
    liteCalls = 0;
    plusCalls = 0;
    seenPlusReq.length = 0;
    pLite.provider.createCompletion = async () => {
      liteCalls++;
      throw new UpstreamError({ message: 'lite down', status: 503, provider: 'pLite', modelId: 'pLite/m' });
    };
    const rNoLite = await processIR(orch, {
      model: 'auto',
      messages: [{ role: 'user', content: 'json when lite down' }],
      response_format: { type: 'json_object' },
    });
    expect(rNoLite.modelUsed).toBe('pPlus/m');
    expect(plusCalls).toBe(1);
    expect(JSON.stringify(seenPlusReq[0]?.input)).not.toContain('System Assertion Error');
  });

  it('7. commits birth pin to actually served model and rolls back unserved birth / failed escalation', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    let failFirst = true;
    const p1 = makeStub('p1', async (_req, model) => {
      if (failFirst) {
        failFirst = false;
        throw new UpstreamError({ message: 'blip', status: 503, provider: 'p1', modelId: model.id });
      }
      return responseIR('ok1', { id: 'p1', model: model.upstreamModel });
    });
    const p2 = makeStub('p2');
    const pPro = makeStub('pPro', async (_req, model) => {
      throw new UpstreamError({ message: 'pro down', status: 503, provider: 'pPro', modelId: model.id });
    });
    registry.registerProvider('p1', p1.provider);
    registry.registerProvider('p2', p2.provider);
    registry.registerProvider('pPro', pPro.provider);
    registry.registerModel(mkModel('p1/plus-a', 'p1'), true);
    registry.registerModel(mkModel('p2/plus-b', 'p2'));
    registry.registerModel(mkModel('pPro/pro-a', 'pPro'));
    commit(registry, { plus: [{ pattern: 'p1/plus-a' }, { pattern: 'p2/plus-b' }], pro: [{ pattern: 'pPro/pro-a' }] });

    const orch = new PipelineOrchestrator(config, registry, new FinOpsTracker());

    // Turn-1 failover from p1/plus-a to p2/plus-b must birth-pin p2/plus-b.
    const sid = 'sess-deferred-birth';
    const r1 = await processIR(orch, { model: 'auto', messages: [{ role: 'user', content: 'start' }] }, { headers: { 'x-session-id': sid } });
    expect(r1.modelUsed).toBe('p2/plus-b');
    expect(orch.getSessionManager().getSession(sid)?.pinnedModel).toBe('p2/plus-b');

    // Failed Turn-2 escalation to pro must leave maxTier='plus' and pinnedModel='p2/plus-b'.
    getRouteEntryStore().upsert({
      promptHash: promptHashOf('escalate and fail'),
      tier: 'pro',
      source: 'human',
      confidence: 1.0,
    });
    await expect(
      processIR(orch, {
        model: 'auto',
        messages: [
          { role: 'user', content: 'start' },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: 'escalate and fail' },
        ],
      }, { headers: { 'x-session-id': sid } }),
    ).rejects.toThrow();
    expect(orch.getSessionManager().getSession(sid)?.maxTier).toBe('plus');
    expect(orch.getSessionManager().getSession(sid)?.pinnedModel).toBe('p2/plus-b');
  });

  it('8a. treats an explicit empty allowedTiers as no judge adoption and never clamps below the baseline', () => {
    const blocked = decideAutoTier({
      routing: { mode: 'smart', costEscalation: 'to_fallback_tier', auto: { allowedTiers: [] } },
      judge: { tier: 'ultra', confidence: 0.99 },
      judgeAdoptThreshold: 0.65,
    });
    expect(blocked.policy).toBe('default');
    expect(blocked.judge?.adopted).toBe(false);
    expect(blocked.targetTier).toBe('plus');

    // Omitting the key still means all four tiers.
    const omitted = decideAutoTier({
      routing: { mode: 'smart', costEscalation: 'to_fallback_tier' },
      judge: { tier: 'ultra', confidence: 0.99 },
      judgeAdoptThreshold: 0.65,
    });
    expect(omitted.policy).toBe('judge_prior');
    expect(omitted.targetTier).toBe('ultra');

    // plus excluded -> baseline is the lowest permitted tier above plus.
    const baseline = decideAutoTier({
      routing: { mode: 'smart', costEscalation: 'to_fallback_tier', auto: { allowedTiers: ['lite', 'pro'] } },
      judge: { tier: 'lite', confidence: 0.99 },
      judgeAdoptThreshold: 0.65,
    });
    expect(baseline.policy).toBe('default');
    expect(baseline.targetTier).toBe('pro');
  });

  it('8. clamps judge tier inside allowedTiers, spreads judge credentials, and keeps RouteEntry clean', async () => {
    const clamped = decideAutoTier({
      routing: { mode: 'smart', costEscalation: 'to_fallback_tier', auto: { allowedTiers: ['plus', 'pro'] } },
      judge: { tier: 'ultra', confidence: 0.92 },
      judgeAdoptThreshold: 0.65,
    });
    expect(clamped.policy).toBe('judge_prior');
    expect(clamped.targetTier).toBe('pro');
    expect(clamped.judge?.adopted).toBe(true);

    // Judge credential spread across a multi-credential chain.
    const chain = [cred('sk-j-1', 'j1'), cred('sk-j-2', 'j2'), cred('sk-j-3', 'j3')];
    const usedPrefixes = new Set<string>();
    const cfg = makeConfig();
    const reg = new ProviderRegistry(cfg, false);
    reg.setAutoRefreshMembers(false);
    const judgeStub = makeStub('pj', async (_req, model, c) => {
      if (c) usedPrefixes.add(c.keyHashPrefix);
      return responseIR(
        JSON.stringify({ answers: { tier: { type: 'choice', choice: 'plus', confidence: 0.9 } } }),
        { id: 'j', model: model.upstreamModel },
      );
    });
    reg.registerProvider('pj', judgeStub.provider, chain);
    const jModel = mkModel('pj/decider', 'pj');
    reg.registerModel(jModel, true);
    for (let i = 0; i < 20; i++) {
      await runSystemoneDecision(reg, {
        model: 'pj/decider',
        state: `s-${i}`,
        questions: { tier: { type: 'choice', instructions: 'pick', criteria: { lite: 'l', plus: 'p', pro: 'r', ultra: 'u' } } },
      }, jModel);
    }
    expect(usedPrefixes.size).toBeGreaterThan(1);

    // Client-sent reasoning_effort must NOT be written into RouteEntry on a confident judge turn.
    const orch = new PipelineOrchestrator(cfg, new ProviderRegistry(cfg, true), new FinOpsTracker());
    (orch as unknown as { routeAutoDecision: () => Promise<unknown> }).routeAutoDecision = async () => ({
      targetTier: 'plus',
      confidence: 0.95,
      reason: 'stub',
      reasonCode: 'judge.system_one',
      decisionSource: 'judge_prior',
      needsSchemaValidation: false,
    });
    const prompt = 'client effort should not enter route entry';
    await processIR(orch, {
      model: 'auto',
      messages: [{ role: 'user', content: prompt }],
      reasoning_effort: 'high',
    });
    expect(getRouteEntryStore().peek(promptHashOf(prompt))?.effort).toBeUndefined();
  });

  it('9. isolates capabilitySearchIds so breaker-OPEN plus force-tries plus and wire-skip pro fails over across pro candidates', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    let plusCalls = 0;
    let proBadCalls = 0;
    let proGoodCalls = 0;
    const pPlus = makeStub('pPlus', async (_req, model) => {
      plusCalls++;
      return responseIR('plus-forced', { id: 'pf', model: model.upstreamModel });
    });
    const pProBad = makeStub('pProBad', async (_req, model) => {
      proBadCalls++;
      throw new UpstreamError({ message: 'pro-bad down', status: 503, provider: 'pProBad', modelId: model.id });
    });
    const pProGood = makeStub('pProGood', async (_req, model) => {
      proGoodCalls++;
      return responseIR('pro-good-ok', { id: 'pg', model: model.upstreamModel });
    });
    registry.registerProvider('pPlus', pPlus.provider);
    registry.registerProvider('pProBad', pProBad.provider);
    registry.registerProvider('pProGood', pProGood.provider);
    registry.registerModel(mkModel('pPlus/text', 'pPlus', { modalities: { input: ['text'], output: ['text'] }, toolCall: true }), true);
    registry.registerModel(mkModel('pProBad/vision', 'pProBad', { modalities: { input: ['text', 'image'], output: ['text'] }, toolCall: true }));
    registry.registerModel(mkModel('pProGood/vision', 'pProGood', { modalities: { input: ['text', 'image'], output: ['text'] }, toolCall: true }));
    commit(registry, {
      plus: [{ pattern: 'pPlus/text' }],
      pro: [{ pattern: 'pProBad/vision' }, { pattern: 'pProGood/vision' }],
    });

    const orch = new PipelineOrchestrator(config, registry, new FinOpsTracker());

    // Case A: breaker-OPEN plus with tools MUST force-try plus instead of leaking into pro.
    registry.getCircuitBreakerManager().trip('pPlus/text', { reason: 'open', cooldownMs: 60_000 }, 'pPlus');
    const rA = await processIR(orch, {
      model: 'auto',
      messages: [{ role: 'user', content: 'use tool' }],
      tools: [{ type: 'function', function: { name: 'fn', parameters: { type: 'object' } } }],
    });
    expect(rA.modelUsed).toBe('pPlus/text');
    expect(plusCalls).toBe(1);
    expect(proBadCalls).toBe(0);
    expect(proGoodCalls).toBe(0);

    // Case B: image request skips text-only plus, tries pro-bad (503), and fails over to pro-good.
    registry.getCircuitBreakerManager().reset('pPlus/text');
    const rB = await processIR(orch, {
      model: 'auto',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'inspect image' },
          { type: 'image_url', image_url: { url: 'https://example.test/a.png' } },
        ],
      }],
    });
    expect(rB.modelUsed).toBe('pProGood/vision');
    expect(proBadCalls).toBe(1);
    expect(proGoodCalls).toBe(1);

    // Case C: unknown-modality plus model fails wire admission inside executeCandidatePool,
    // is recorded in structuralSkips, and capabilitySearchIds fails over across pro candidates.
    const cfgC = makeConfig();
    const regC = new ProviderRegistry(cfgC, false);
    regC.setAutoRefreshMembers(false);
    let unknownCalls = 0;
    let cProBadCalls = 0;
    let cProGoodCalls = 0;
    const pUnknown = makeStub('pUnknown', async (_req, model) => {
      unknownCalls++;
      return responseIR('unknown-served', { id: 'u1', model: model.upstreamModel });
    });
    const cProBad = makeStub('cProBad', async (_req, model) => {
      cProBadCalls++;
      throw new UpstreamError({ message: 'c-pro-bad down', status: 503, provider: 'cProBad', modelId: model.id });
    });
    const cProGood = makeStub('cProGood', async (_req, model) => {
      cProGoodCalls++;
      return responseIR('c-pro-good-ok', { id: 'cpg', model: model.upstreamModel });
    });
    regC.registerProvider('pUnknown', pUnknown.provider);
    regC.registerProvider('cProBad', cProBad.provider);
    regC.registerProvider('cProGood', cProGood.provider);
    regC.registerModel(mkModel('pUnknown/model', 'pUnknown', { wire: 'google-gemini', protocols: ['google-gemini'] }), true);
    regC.registerModel(mkModel('cProBad/vision', 'cProBad', { wire: 'anthropic-messages', protocols: ['anthropic-messages'], modalities: { input: ['text', 'image'], output: ['text'] } }));
    regC.registerModel(mkModel('cProGood/vision', 'cProGood', { wire: 'anthropic-messages', protocols: ['anthropic-messages'], modalities: { input: ['text', 'image'], output: ['text'] } }));
    commit(regC, {
      plus: [{ pattern: 'pUnknown/*' }],
      pro: [{ pattern: 'cProBad/*' }, { pattern: 'cProGood/*' }],
    });
    const orchC = new PipelineOrchestrator(cfgC, regC, new FinOpsTracker());
    const rC = await orchC.process({
      model: 'auto',
      stream: false,
      input: [{
        type: 'message',
        role: 'user',
        content: [
          { type: 'text', text: 'describe', cache: { type: 'ephemeral', ttl: '1h' } },
          { type: 'image', source: { kind: 'url', url: 'https://example.test/cat.png' } },
        ],
      }],
    }, { headers: { 'x-session-id': 'sess-cap-search-multi' }, wire: 'anthropic-messages' });
    expect(rC.modelUsed).toBe('cProGood/vision');
    expect(rC.structuralSkips?.some((skip) => skip.model === 'pUnknown/model')).toBe(true);
    expect(unknownCalls).toBe(0);
    expect(cProBadCalls).toBe(1);
    expect(cProGoodCalls).toBe(1);
  });

  it('10. gates bare-auto modelAccess widening, excludes systemone/tiers.exclude, avoids cursor burn, and widens 5B cascade', async () => {
    const config = makeConfig({
      session: { enabled: true, strategy: 'stateless', ttlSeconds: 3600, maxSessions: 100 },
      tiers: {
        plus: { selection: 'round_robin', membershipMode: 'manual', members: [{ pattern: 'pPlusA/*' }, { pattern: 'pPlusB/*' }] },
        pro: { selection: 'priority', membershipMode: 'manual', members: [{ pattern: 'pPro/*' }] },
        ultra: { selection: 'priority', membershipMode: 'manual', members: [{ pattern: 'pUltra/*' }] },
        exclude: ['pExcl/*'],
      },
    });
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    for (const name of ['pPlusA', 'pPlusB', 'pPro', 'pUltra', 'pExcl', 'pSys']) {
      registry.registerProvider(name, makeStub(name).provider);
    }
    registry.registerModel(mkModel('pPlusA/m', 'pPlusA', { tier: 'plus' }), true);
    registry.registerModel(mkModel('pPlusB/m', 'pPlusB', { tier: 'plus' }));
    registry.registerModel(mkModel('pPro/m', 'pPro', { tier: 'pro' }));
    registry.registerModel(mkModel('pUltra/m', 'pUltra', { tier: 'ultra' }));
    registry.registerModel(mkModel('pExcl/m', 'pExcl', { tier: 'plus' }));
    registry.registerModel(mkModel('pSys/judge', 'pSys', { tier: 'plus', wire: 'systemone', protocols: ['systemone'] }));
    commit(registry, {
      plus: [{ pattern: 'pPlusA/*' }, { pattern: 'pPlusB/*' }, { pattern: 'pExcl/*' }, { pattern: 'pSys/*' }],
      pro: [{ pattern: 'pPro/*' }],
      ultra: [{ pattern: 'pUltra/*' }],
    });

    const orch = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    // When plus already has allowed models, deny of an unrelated id must NOT widen or double-draw round_robin.
    const r1 = await processIR(
      orch,
      { model: 'auto', messages: [{ role: 'user', content: 't1' }] },
      { modelAccess: { mode: 'deny', models: ['unused/none'] } },
    );
    const r2 = await processIR(
      orch,
      { model: 'auto', messages: [{ role: 'user', content: 't2' }] },
      { modelAccess: { mode: 'deny', models: ['unused/none'] } },
    );
    expect(new Set([r1.modelUsed, r2.modelUsed])).toEqual(new Set(['pPlusA/m', 'pPlusB/m']));

    // Allow mode admitting only excluded/systemone/pro models must skip excluded & systemone and serve pPro/m on 5B JSON cascade too.
    const rJson = await processIR(
      orch,
      {
        model: 'auto',
        messages: [{ role: 'user', content: 'json please' }],
        response_format: { type: 'json_object' },
      },
      { modelAccess: { mode: 'allow', models: ['auto', 'pExcl/m', 'pSys/judge', 'pPro/m'] } },
    );
    expect(rJson.modelUsed).toBe('pPro/m');
  });

  it('11. follows forced-tier/modeTier pins by live tierPool (and cheapest bucket under costOrder), never home tier m.tier', async () => {
    const config = makeConfig({
      tiers: {
        lite: { membershipMode: 'auto' },
        plus: { membershipMode: 'auto' },
        pro: { membershipMode: 'auto' },
        ultra: { membershipMode: 'auto' },
      },
    });
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    registry.registerProvider('pCheap', makeStub('pCheap').provider);
    registry.registerProvider('pFlag', makeStub('pFlag').provider);
    registry.registerModel(
      mkModel('pCheap/lite', 'pCheap', {
        contextWindow: 128_000,
        pricing: { input: 0.1, output: 0.2, cacheRead: 0.01 },
      }),
      true,
    );
    registry.registerModel(
      mkModel('pFlag/pro', 'pFlag', {
        contextWindow: 400_000,
        // standard price label: admitted by plus and pro, so its home tier
        // (first claim, lite→plus→…) is plus while it still serves pro.
        pricing: { input: 2, output: 10, cacheRead: 1 },
        supportedReasoningEfforts: ['high'],
      }),
    );
    registry.applyTierConfigNow();
    expect(registry.getModel('pFlag/pro')?.tier).toBe('plus');
    expect(registry.tiersOf(registry.getModel('pFlag/pro')!)).toContain('pro');

    const orch = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const sid = 'sess-multitier-pin-follow';
    // Turn 1 (smart): pins pFlag/pro (head of plus by larger contextWindow).
    const r1 = await processIR(orch, { model: 'auto', messages: [{ role: 'user', content: 'start' }] }, { headers: { 'x-session-id': sid } });
    expect(r1.modelUsed).toBe('pFlag/pro');
    expect(orch.getSessionManager().getSession(sid)?.pinnedModel).toBe('pFlag/pro');

    // Turn 2 (cost mode -> modeTier 'lite', costOrder true): must NOT reuse expensive pFlag/pro just because m.tier === 'plus'.
    config.routing!.mode = 'cost';
    const r2 = await processIR(
      orch,
      {
        model: 'auto',
        messages: [
          { role: 'user', content: 'start' },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: 'cheap turn' },
        ],
      },
      { headers: { 'x-session-id': sid } },
    );
    expect(r2.modelUsed).toBe('pCheap/lite');
    expect(orch.getSessionManager().getSession(sid)?.pinnedModel).toBe('pFlag/pro');

    // Turn 3 (quality mode -> modeTier 'pro'): must follow pFlag/pro (live member of pro pool) despite m.tier === 'plus'.
    config.routing!.mode = 'quality';
    const r3 = await processIR(
      orch,
      {
        model: 'auto',
        messages: [
          { role: 'user', content: 'start' },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: 'cheap turn' },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: 'quality turn' },
        ],
      },
      { headers: { 'x-session-id': sid } },
    );
    expect(r3.modelUsed).toBe('pFlag/pro');
  });

  it('12. defers Step 4B repin, preserves 4B repin on 5A-passed deferredEscalation, and rolls back failed Turn 2+ counters', async () => {
    const config = makeConfig({
      fallback: { enabled: true, maxRetries: 1, escalateTier: 'pro', injectErrorContext: false },
    });
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    let failP1 = false;
    let failP2 = false;
    let failPro = false;
    const pLite = makeStub('pLite', async (_req, model) =>
      responseIR('{"ok":true}', { id: 'l-ok', model: model.upstreamModel }),
    );
    const p1 = makeStub('p1', async (_req, model) => {
      if (failP1) throw new UpstreamError({ message: 'p1 down', status: 503, provider: 'p1', modelId: model.id });
      return responseIR('p1-ok', { id: 'p1', model: model.upstreamModel });
    });
    const p2 = makeStub('p2', async (_req, model) => {
      if (failP2) throw new UpstreamError({ message: 'p2 down', status: 503, provider: 'p2', modelId: model.id });
      return responseIR('p2-ok', { id: 'p2', model: model.upstreamModel });
    });
    const pPro = makeStub('pPro', async (_req, model) => {
      if (failPro) throw new UpstreamError({ message: 'pro down', status: 503, provider: 'pPro', modelId: model.id });
      return responseIR('pro-ok', { id: 'pr', model: model.upstreamModel });
    });
    registry.registerProvider('pLite', pLite.provider);
    registry.registerProvider('p1', p1.provider);
    registry.registerProvider('p2', p2.provider);
    registry.registerProvider('pPro', pPro.provider);
    registry.registerModel(mkModel('pLite/m', 'pLite'));
    registry.registerModel(mkModel('p1/plus-a', 'p1'), true);
    registry.registerModel(mkModel('p2/plus-b', 'p2'));
    registry.registerModel(mkModel('pPro/m', 'pPro'));
    commit(registry, {
      lite: [{ pattern: 'pLite/m' }],
      plus: [{ pattern: 'p1/plus-a' }, { pattern: 'p2/plus-b' }],
      pro: [{ pattern: 'pPro/m' }],
    });

    const orch = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const sid = 'sess-defer-repin-rollback';
    const r1 = await processIR(orch, { model: 'auto', messages: [{ role: 'user', content: 'turn 1' }] }, { headers: { 'x-session-id': sid } });
    expect(r1.modelUsed).toBe('p1/plus-a');
    const sess1 = orch.getSessionManager().getSession(sid)!;
    expect(sess1.requestCount).toBe(1);
    expect(sess1.historyTiers).toEqual(['plus']);

    // Trip p1/plus-a (4B repin -> p2/plus-b), then fail both models: repin, requestCount, and historyTiers must stay unchanged.
    registry.getCircuitBreakerManager().trip('p1/plus-a', { reason: 'down', cooldownMs: 60_000 }, 'p1');
    failP1 = true;
    failP2 = true;
    await expect(
      processIR(orch, {
        model: 'auto',
        messages: [
          { role: 'user', content: 'turn 1' },
          { role: 'assistant', content: 'p1-ok' },
          { role: 'user', content: 'turn 2 fail' },
        ],
      }, { headers: { 'x-session-id': sid } }),
    ).rejects.toThrow();
    const afterFail = orch.getSessionManager().getSession(sid)!;
    expect(afterFail.pinnedModel).toBe('p1/plus-a');
    expect(afterFail.requestCount).toBe(1);
    expect(afterFail.historyTiers).toEqual(['plus']);

    // Recover p2/plus-b -> Turn 2 succeeds and commits deferred repin + historyTiers + requestCount.
    failP2 = false;
    const r2 = await processIR(orch, {
      model: 'auto',
      messages: [
        { role: 'user', content: 'turn 1' },
        { role: 'assistant', content: 'p1-ok' },
        { role: 'user', content: 'turn 2 recover' },
      ],
    }, { headers: { 'x-session-id': sid } });
    expect(r2.modelUsed).toBe('p2/plus-b');
    const afterRecover = orch.getSessionManager().getSession(sid)!;
    expect(afterRecover.pinnedModel).toBe('p2/plus-b');
    expect(afterRecover.requestCount).toBe(2);
    expect(afterRecover.historyTiers).toEqual(['plus', 'plus']);

    // 5A-passed deferredEscalation with 4B repin: trip pPro/m? Instead register a second healthy pro model pPro2/m
    // and ensure Step 6 keeps the 4B-repaired pin rather than the stale deferredEscalation.modelId.
    const pPro2 = makeStub('pPro2');
    registry.registerProvider('pPro2', pPro2.provider);
    registry.registerModel(mkModel('pPro2/m', 'pPro2'));
    commit(registry, {
      lite: [{ pattern: 'pLite/m' }],
      plus: [{ pattern: 'p1/plus-a' }, { pattern: 'p2/plus-b' }],
      pro: [{ pattern: 'pPro/m' }, { pattern: 'pPro2/m' }],
    });
    registry.getCircuitBreakerManager().trip('pPro/m', { reason: 'down', cooldownMs: 60_000 }, 'pPro');
    failPro = true;
    getRouteEntryStore().upsert({
      promptHash: promptHashOf('turn 3 escalate json'),
      tier: 'pro',
      source: 'human',
      confidence: 1.0,
    });
    const r3 = await processIR(orch, {
      model: 'auto',
      messages: [
        { role: 'user', content: 'turn 1' },
        { role: 'assistant', content: 'p1-ok' },
        { role: 'user', content: 'turn 2 recover' },
        { role: 'assistant', content: 'p2-ok' },
        { role: 'user', content: 'turn 3 escalate json' },
      ],
      response_format: { type: 'json_object' },
    }, { headers: { 'x-session-id': sid } });
    expect(r3.modelUsed).toBe('pLite/m');
    expect(orch.getSessionManager().getSession(sid)?.maxTier).toBe('pro');
    expect(orch.getSessionManager().getSession(sid)?.pinnedModel).toBe('pPro2/m');
  });
});
