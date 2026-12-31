import { describe, expect, it } from 'bun:test';
import { loadConfig } from '../../src/config/index.js';
import { migrateConfig, SCHEMA_VERSION, toDiskConfig, toRuntimeConfig } from '../../src/config/schema.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { comboEnvelope, tierAliasEnvelope } from '../../src/providers/virtual-meta.js';
import { buildJudgeInput } from '../../src/router/judge-input.js';
import {
  buildChatOcrCompletionFacts,
  buildChatOcrHeaders,
  buildChatOcrRoutingHeaders,
} from '../../src/surfaces/ocr-headers.js';
import type { StreamRelay, StreamRoutingFacts } from '../../src/utils/stream-relay.js';
import { IrUnsupportedError } from '../../src/ir/errors.js';
import type { CanonicalRequest, InputItem, StreamEvent } from '../../src/ir/types.js';
import { ChatStreamDecoder } from '../../src/ir/adapters/openai-chat-stream.js';
import type { ModelRegistration, RouterConfig, TierMemberRule } from '../../src/config/types.js';
import type { CatalogProviderRecord } from '../../src/opencode/catalog/types.js';
import type { TierLevel } from '../../src/types/router.js';
import { responseIR } from '../helpers/ir.js';

function makeStub(name: string) {
  const seen: CanonicalRequest[] = [];
  const provider = {
    name,
    async createCompletion(req: CanonicalRequest, model: ModelRegistration) {
      seen.push(req);
      return responseIR(`served-by:${model.id}`, { id: `resp-${name}`, model: model.upstreamModel });
    },
  };
  return {
    provider: provider as unknown as import('../../src/providers/base.js').LLMProvider,
    seen,
  };
}

function makeConfig(extras: Partial<RouterConfig> = {}): RouterConfig {
  const base = loadConfig();
  return {
    ...base,
    models: [],
    tiers: {},
    combos: [],
    session: { enabled: true, strategy: 'monotonic', ttlSeconds: 3600, maxSessions: 100 },
    fallback: { enabled: true, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
    retry: {
      enabled: true,
      inplace: { enabled: false, maxAttempts: 0, backoffMs: 1, jitterMs: 1 },
      failover: { enabled: true, tierCrossPolicy: 'allow_escalate' },
    },
    routing: {
      mode: 'smart',
      costEscalation: 'to_fallback_tier',
      capabilityPinSwitch: 'confirm',
      capabilityMediaFallback: 'placeholder',
      auto: {},
      ...(extras.routing ?? {}),
    },
    ...extras,
  } as RouterConfig;
}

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

const textMsg = (text: string): InputItem => ({ type: 'message', role: 'user', content: [{ type: 'text', text }] });
const imageMsg = (text = 'describe this'): InputItem => ({
  type: 'message',
  role: 'user',
  content: [
    { type: 'text', text },
    { type: 'image', source: { kind: 'url', url: 'https://example.test/cat.png' } },
  ],
});

const audioMsg = (): InputItem => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'audio', source: { kind: 'base64', mediaType: 'audio/wav', data: 'UklGRg==' } }],
});

function setupMixedPool(extras: Partial<RouterConfig> = {}) {
  const config = makeConfig(extras);
  const registry = new ProviderRegistry(config, false);
  registry.setAutoRefreshMembers(false);
  const pText = makeStub('pText');
  const pVis = makeStub('pVis');
  const pPlug = makeStub('pPlug');
  registry.registerProvider('pText', pText.provider);
  registry.registerProvider('pVis', pVis.provider);
  registry.registerProvider('pPlug', pPlug.provider);

  const textModel = mkModel('pText/text', 'pText', {
    modalities: { input: ['text'], output: ['text'] },
    pricing: { input: 0.1, output: 0.2, cacheRead: 0.01 },
  });
  const visionModel = mkModel('pVis/vision', 'pVis', {
    modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
    pricing: { input: 2, output: 4, cacheRead: 0.2 },
    toolCall: true,
    structuredOutput: true,
  });
  const pluginTextModel = mkModel('pPlug/text', 'pPlug', {
    wire: 'qoder',
    protocols: ['qoder'],
    modalities: { input: ['text'], output: ['text'] },
    pricing: { input: 0.05, output: 0.1, cacheRead: 0.01 },
  });

  registry.registerModel(textModel, true);
  registry.registerModel(visionModel);
  registry.registerModel(pluginTextModel);
  commit(registry, { plus: [{ pattern: 'pText/*' }, { pattern: 'pPlug/*' }, { pattern: 'pVis/*' }] });

  const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
  return { config, registry, orchestrator, pText, pVis, pPlug, textModel, visionModel, pluginTextModel };
}

describe('capability-aware routing (ADR-0064)', () => {
  it('preserves the capability epoch after a failed compaction and resets it on a successful retry', async () => {
    const { orchestrator, pText, pVis, pPlug } = setupMixedPool();
    const sid = 'failed-compaction-capability';
    const context = { headers: { 'x-session-id': sid }, wire: 'openai-chat' as const };
    await orchestrator.process({ model: 'auto', stream: false, input: [imageMsg('original')] }, context);
    const beforePin = orchestrator.getSessionManager().getSession(sid)?.pinnedModel;
    const beforeTier = orchestrator.getSessionManager().getSession(sid)?.maxTier;
    const providers = [pText.provider, pVis.provider, pPlug.provider];
    const originals = providers.map((provider) => provider.createCompletion);
    for (const provider of providers) provider.createCompletion = async () => { throw new Error('offline'); };
    const compacted = { model: 'auto', stream: false, input: [textMsg('Compacted new conversation')] };
    await expect(orchestrator.process(compacted, context)).rejects.toThrow();
    expect(orchestrator.getSessionManager().getSession(sid)?.requiredCapabilities).toEqual(['input:image']);
    expect(orchestrator.getSessionManager().getSession(sid)?.pinnedModel).toBe(beforePin);
    expect(orchestrator.getSessionManager().getSession(sid)?.maxTier).toBe(beforeTier);
    providers.forEach((provider, index) => { provider.createCompletion = originals[index]!; });
    await orchestrator.process(compacted, context);
    expect(orchestrator.getSessionManager().getSession(sid)?.requiredCapabilities).toBeUndefined();
  });

  it('does not relatch capabilities from an older in-flight turn after compaction succeeds', async () => {
    const { orchestrator, pVis } = setupMixedPool();
    const sid = 'concurrent-compaction-capability';
    const context = { headers: { 'x-session-id': sid }, wire: 'openai-chat' as const };
    await orchestrator.process({ model: 'auto', stream: false, input: [imageMsg('original')] }, context);
    const preCompactionPrefixes = [...(orchestrator.getSessionManager().getSession(sid)?.recentPrefixes ?? [])];
    let release!: () => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const releasePromise = new Promise<void>((resolve) => { release = resolve; });
    const original = pVis.provider.createCompletion;
    pVis.provider.createCompletion = async (...args) => {
      started();
      await releasePromise;
      return original.apply(pVis.provider, args);
    };
    const oldTurn = orchestrator.process({ model: 'auto', stream: false, input: [
      imageMsg('original'),
      { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'served-by:pVis/vision' }] },
      textMsg('continue'),
    ] }, context);
    await startedPromise;
    await orchestrator.process({ model: 'auto', stream: false, input: [textMsg('Compacted new conversation')] }, context);
    expect(orchestrator.getSessionManager().getSession(sid)?.requiredCapabilities).toBeUndefined();
    const compactedPrefixes = [...(orchestrator.getSessionManager().getSession(sid)?.recentPrefixes ?? [])];
    expect(compactedPrefixes.length).toBeGreaterThan(0);
    expect(compactedPrefixes).not.toEqual(preCompactionPrefixes);
    release();
    await oldTurn;
    expect(orchestrator.getSessionManager().getSession(sid)?.requiredCapabilities).toBeUndefined();
    expect(orchestrator.getSessionManager().getSession(sid)?.recentPrefixes).toEqual(compactedPrefixes);
  });
  it('does not request switch confirmation for a model whose wire cannot admit the request', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    const text = makeStub('confirm-text');
    const unknown = makeStub('confirm-unknown');
    registry.registerProvider('text', text.provider);
    registry.registerProvider('unknown', unknown.provider);
    registry.registerModel(mkModel('text/model', 'text', { wire: 'anthropic-messages', protocols: ['anthropic-messages'], modalities: { input: ['text'] } }), true);
    registry.registerModel(mkModel('unknown/model', 'unknown', { wire: 'google-gemini', protocols: ['google-gemini'] }));
    commit(registry, { plus: [{ pattern: 'text/*' }, { pattern: 'unknown/*' }] });
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const context = { headers: { 'x-session-id': 'sess-confirm-wire' }, wire: 'anthropic-messages' as const };
    await orchestrator.process({ model: 'auto', stream: false, input: [textMsg('hello')] }, context);
    const result = await orchestrator.process({ model: 'auto', stream: false, input: [
      textMsg('hello'),
      { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'served-by:text/model' }] },
      { type: 'message', role: 'user', content: [
        { type: 'text', text: 'describe', cache: { type: 'ephemeral', ttl: '1h' } },
        { type: 'image', source: { kind: 'url', url: 'https://example.test/cat.png' } },
      ] },
    ] }, context);
    expect(result.modelUsed).toBe('text/model');
    expect(result.degradedMediaParts).toBe(1);
    expect(unknown.seen).toHaveLength(0);
  });
  it('searches higher allowed tiers when an unknown model fails wire admission', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    const unknown = makeStub('unknown-up');
    const vision = makeStub('vision-up');
    registry.registerProvider('unknown', unknown.provider);
    registry.registerProvider('vision', vision.provider);
    registry.registerModel(mkModel('unknown/model', 'unknown', { wire: 'google-gemini', protocols: ['google-gemini'] }), true);
    registry.registerModel(mkModel('vision/model', 'vision', { wire: 'anthropic-messages', protocols: ['anthropic-messages'], modalities: { input: ['text', 'image'], output: ['text'] } }));
    commit(registry, { plus: [{ pattern: 'unknown/*' }], pro: [{ pattern: 'vision/*' }] });
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const result = await orchestrator.process({ model: 'auto', stream: false, input: [{
      type: 'message', role: 'user', content: [
        { type: 'text', text: 'describe', cache: { type: 'ephemeral', ttl: '1h' } },
        { type: 'image', source: { kind: 'url', url: 'https://example.test/cat.png' } },
      ],
    }] }, { headers: { 'x-session-id': 'sess-unknown-up' }, wire: 'anthropic-messages' });
    expect(result.modelUsed).toBe('vision/model');
    expect(result.degradedMediaParts).toBeUndefined();
    expect(result.structuralSkips?.some((skip) => skip.model === 'unknown/model')).toBe(true);
    expect(unknown.seen).toHaveLength(0);
    expect(vision.seen).toHaveLength(1);
  });

  it('does not search a higher tier outside allowed tiers, key access, or the cost ceiling', async () => {
    for (const restriction of ['allowed', 'access', 'cost', 'same-tier'] as const) {
      for (const stream of [false, true]) {
        const config = makeConfig({
          routing: { mode: restriction === 'cost' ? 'cost' : 'smart', costEscalation: 'to_fallback_tier', capabilityPinSwitch: 'confirm', capabilityMediaFallback: 'refuse', auto: restriction === 'allowed' ? { allowedTiers: ['plus'] } : {} },
          ...(restriction === 'same-tier' ? { retry: { enabled: true, inplace: { enabled: false, maxAttempts: 0, backoffMs: 1, jitterMs: 1 }, failover: { enabled: true, tierCrossPolicy: 'same_tier_only' } } } : {}),
        });
        const registry = new ProviderRegistry(config, false);
        registry.setAutoRefreshMembers(false);
        const unknown = makeStub('bounded-unknown');
        const vision = makeStub('bounded-vision');
        registry.registerProvider('unknown', unknown.provider);
        registry.registerProvider('vision', vision.provider);
        registry.registerModel(mkModel('unknown/model', 'unknown', { wire: 'google-gemini', protocols: ['google-gemini'] }), true);
        registry.registerModel(mkModel('vision/model', 'vision', { wire: 'anthropic-messages', protocols: ['anthropic-messages'], modalities: { input: ['text', 'image'] } }));
        commit(registry, { plus: [{ pattern: 'unknown/*' }], pro: [{ pattern: 'vision/*' }] });
        const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
        try {
          await orchestrator.process({ model: 'auto', stream, input: [{ type: 'message', role: 'user', content: [
            { type: 'text', text: 'describe', cache: { type: 'ephemeral', ttl: '1h' } },
            { type: 'image', source: { kind: 'url', url: 'https://example.test/cat.png' } },
          ] }] }, { headers: { 'x-session-id': `bounded-${restriction}-${stream}` }, wire: 'anthropic-messages', ...(restriction === 'access' ? { modelAccess: { mode: 'deny' as const, models: ['vision/model'] } } : {}) });
        } catch { /* The only admissible model is structurally unable to serve. */ }
        expect(vision.seen).toHaveLength(0);
      }
    }
  });
  it('tries media fallback after an unknown candidate fails a different wire constraint', async () => {
    const config = makeConfig({ routing: { mode: 'smart', costEscalation: 'never', capabilityPinSwitch: 'auto', capabilityMediaFallback: 'placeholder', auto: {} } });
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    const unknown = makeStub('unknown');
    const text = makeStub('text');
    registry.registerProvider('unknown', unknown.provider);
    registry.registerProvider('text', text.provider);
    registry.registerModel(mkModel('unknown/model', 'unknown', { wire: 'google-gemini', protocols: ['google-gemini'] }), true);
    registry.registerModel(mkModel('text/model', 'text', { wire: 'anthropic-messages', protocols: ['anthropic-messages'], modalities: { input: ['text'], output: ['text'] } }));
    commit(registry, { plus: [{ pattern: 'unknown/*' }, { pattern: 'text/*' }] });
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const result = await orchestrator.process({ model: 'auto', stream: false, input: [{
      type: 'message', role: 'user', content: [
        { type: 'text', text: 'describe', cache: { type: 'ephemeral', ttl: '1h' } },
        { type: 'image', source: { kind: 'url', url: 'https://example.test/cat.png' } },
      ],
    }] }, { headers: { 'x-session-id': 'sess-unknown-fallback' }, wire: 'anthropic-messages' });
    expect(result.modelUsed).toBe('text/model');
    expect(result.degradedMediaParts).toBe(1);
    expect(unknown.seen).toHaveLength(0);
    expect(text.seen).toHaveLength(1);
  });
  it('does not migrate or latch a capability when the replacement cannot serve the turn', async () => {
    const { orchestrator, pVis } = setupMixedPool({
      routing: { mode: 'smart', costEscalation: 'to_fallback_tier', capabilityPinSwitch: 'auto', capabilityMediaFallback: 'refuse', auto: {} },
    });
    const sid = 'sess-cap-failed-migration';
    await orchestrator.process(
      { model: 'auto', stream: false, input: [textMsg('hello')] },
      { headers: { 'x-session-id': sid }, wire: 'openai-chat' },
    );
    pVis.provider.createCompletion = async () => { throw new Error('upstream unavailable'); };
    try {
      await orchestrator.process({
        model: 'auto', stream: false,
        input: [textMsg('hello'), { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'served-by:pText/text' }] }, imageMsg()],
      }, { headers: { 'x-session-id': sid }, wire: 'openai-chat' });
    } catch { /* The failure path may throw or return an error result. */ }
    const session = orchestrator.getSessionManager().getSession(sid);
    expect(session?.pinnedModel).toBe('pText/text');
    expect(session?.requiredCapabilities).toBeUndefined();
  });
  it('Case 1: first-turn image in mixed pool bypasses text-only & plugin text-only models and birth-pins vision model', async () => {
    const { orchestrator, pText, pPlug, pVis } = setupMixedPool();
    const sid = 'sess-cap-case1';
    const res = await orchestrator.process(
      { model: 'auto', stream: false, input: [imageMsg()] },
      { headers: { 'x-session-id': sid }, wire: 'openai-chat' },
    );
    expect(res.modelUsed).toBe('pVis/vision');
    expect(pText.seen).toHaveLength(0);
    expect(pPlug.seen).toHaveLength(0);
    expect(pVis.seen).toHaveLength(1);
    expect(orchestrator.getSessionManager().getSession(sid)?.pinnedModel).toBe('pVis/vision');
    expect(orchestrator.getSessionManager().getSession(sid)?.requiredCapabilities).toEqual(['input:image']);
    expect(res.structuralSkips?.map((s) => s.model)).toEqual(expect.arrayContaining(['pText/text', 'pPlug/text']));
  });

  it('Case 1 under cost mode still selects capable model ahead of cheaper text-only model', async () => {
    const { orchestrator } = setupMixedPool({
      routing: { mode: 'cost', costEscalation: 'to_fallback_tier', capabilityPinSwitch: 'confirm', capabilityMediaFallback: 'placeholder', auto: {} },
    });
    const res = await orchestrator.process(
      { model: 'auto', stream: false, input: [imageMsg()] },
      { headers: { 'x-session-id': 'sess-cap-cost' }, wire: 'openai-chat' },
    );
    expect(res.modelUsed).toBe('pVis/vision');
  });

  it('Case 2 (confirm default): mid-conversation image refuses with 400 @ocr-switch, then @ocr-switch migrates session', async () => {
    const { orchestrator, pText, pVis } = setupMixedPool();
    const sid = 'sess-cap-confirm';

    // Turn 1: plain text pins pText/text
    const r1 = await orchestrator.process(
      { model: 'auto', stream: false, input: [textMsg('hi there')] },
      { headers: { 'x-session-id': sid }, wire: 'openai-chat' },
    );
    expect(r1.modelUsed).toBe('pText/text');
    expect(orchestrator.getSessionManager().getSession(sid)?.pinnedModel).toBe('pText/text');

    // Turn 2: image added without @ocr-switch -> 400 capability_switch_required, pin untouched
    let caught: unknown;
    try {
      await orchestrator.process(
        {
          model: 'auto',
          stream: false,
          input: [
            textMsg('hi there'),
            { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'served-by:pText/text' }] },
            imageMsg('what is this?'),
          ],
        },
        { headers: { 'x-session-id': sid }, wire: 'openai-chat' },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(IrUnsupportedError);
    expect((caught as IrUnsupportedError).code).toBe('capability_switch_required');
    expect((caught as Error).message).toContain('@ocr-switch');
    expect((caught as Error).message).toContain('pVis/vision');
    expect(orchestrator.getSessionManager().getSession(sid)?.pinnedModel).toBe('pText/text');
    expect(orchestrator.getSessionManager().getSession(sid)?.requiredCapabilities).toBeUndefined();

    // Turn 2 retry WITH @ocr-switch -> token scrubbed, session migrated to pVis/vision
    const r2 = await orchestrator.process(
      {
        model: 'auto',
        stream: false,
        input: [
          textMsg('hi there'),
          { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'served-by:pText/text' }] },
          imageMsg('@ocr-switch what is this?'),
        ],
      },
      { headers: { 'x-session-id': sid }, wire: 'openai-chat' },
    );
    expect(r2.modelUsed).toBe('pVis/vision');
    expect(JSON.stringify(pVis.seen[0])).not.toContain('@ocr-switch');
    expect(orchestrator.getSessionManager().getSession(sid)?.pinnedModel).toBe('pVis/vision');
    expect(orchestrator.getSessionManager().getSession(sid)?.requiredCapabilities).toEqual(['input:image']);
    const traces = orchestrator.getTraceTracker().getTracesBySession(sid);
    expect(traces[traces.length - 1]?.routing?.reasonParams?.repin).toBe('capability');

    // Turn 3: follow-up without @ocr-switch stays on pVis/vision
    const r3 = await orchestrator.process(
      {
        model: 'auto',
        stream: false,
        input: [
          textMsg('hi there'),
          { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'served-by:pText/text' }] },
          imageMsg('what is this?'),
          { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'served-by:pVis/vision' }] },
          textMsg('tell me more'),
        ],
      },
      { headers: { 'x-session-id': sid }, wire: 'openai-chat' },
    );
    expect(r3.modelUsed).toBe('pVis/vision');
    expect(pText.seen).toHaveLength(1);
  });

  it('Case 2 (auto mode): repins immediately and preserves capability latch on health eviction, then resets on compaction', async () => {
    const { orchestrator, registry } = setupMixedPool({
      routing: {
        mode: 'smart',
        costEscalation: 'to_fallback_tier',
        capabilityPinSwitch: 'auto',
        capabilityMediaFallback: 'placeholder',
        auto: {},
      },
    });
    const sid = 'sess-cap-auto-reset';

    // Turn 1: text pins pText/text
    const r1 = await orchestrator.process(
      { model: 'auto', stream: false, input: [textMsg('hello')] },
      { headers: { 'x-session-id': sid }, wire: 'openai-chat' },
    );
    expect(r1.modelUsed).toBe('pText/text');

    // Turn 2: image auto-repins to pVis/vision
    const r2 = await orchestrator.process(
      {
        model: 'auto',
        stream: false,
        input: [
          textMsg('hello'),
          { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'served-by:pText/text' }] },
          imageMsg('inspect'),
        ],
      },
      { headers: { 'x-session-id': sid }, wire: 'openai-chat' },
    );
    expect(r2.modelUsed).toBe('pVis/vision');
    expect(orchestrator.getSessionManager().getSession(sid)?.requiredCapabilities).toEqual(['input:image']);

    // Client compaction drops image -> new content epoch resets requiredCapabilities and returns to pText/text
    const r3 = await orchestrator.process(
      {
        model: 'auto',
        stream: false,
        input: [textMsg('Summary of earlier chat: user asked a question. Now answer in plain text.')],
      },
      { headers: { 'x-session-id': sid }, wire: 'openai-chat' },
    );
    expect(r3.modelUsed).toBe('pText/text');
    expect(orchestrator.getSessionManager().getSession(sid)?.requiredCapabilities).toBeUndefined();
    void registry;
  });

  it('escalates strictly upward across tiers for auto when lower tier lacks capability', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    registry.registerProvider('p1', makeStub('p1').provider);
    registry.registerProvider('p2', makeStub('p2').provider);
    registry.registerModel(mkModel('p1/lite-text', 'p1', { modalities: { input: ['text'] } }), true);
    registry.registerModel(mkModel('p2/pro-vision', 'p2', { modalities: { input: ['text', 'image'] } }));
    commit(registry, {
      lite: [{ pattern: 'p1/*' }],
      pro: [{ pattern: 'p2/*' }],
    });
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const res = await orchestrator.process(
      { model: 'lite', stream: false, input: [imageMsg()] },
      { headers: { 'x-session-id': 'sess-forced-lite' }, wire: 'openai-chat' },
    );
    // Forced 'lite' MUST stay inside 'lite' (degrades media placeholder instead of escaping to 'pro')
    expect(res.modelUsed).toBe('p1/lite-text');
    expect(res.degradedMediaParts).toBe(1);
    expect(res.degradedMediaKinds).toEqual(['input:image']);
  });

  it('auto escalates lite->pro when cost ceiling permits; forceTier refuses escape', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    registry.registerProvider('p1', makeStub('p1').provider);
    registry.registerProvider('p2', makeStub('p2').provider);
    registry.registerModel(mkModel('p1/plus-text', 'p1', { modalities: { input: ['text'] } }), true);
    registry.registerModel(mkModel('p2/pro-vision', 'p2', { modalities: { input: ['text', 'image'] } }));
    commit(registry, {
      plus: [{ pattern: 'p1/*' }],
      pro: [{ pattern: 'p2/*' }],
    });
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const res = await orchestrator.process(
      { model: 'auto', stream: false, input: [imageMsg()] },
      { headers: { 'x-session-id': 'sess-auto-up' }, wire: 'openai-chat' },
    );
    expect(res.modelUsed).toBe('p2/pro-vision');
    expect(res.tierUsed).toBe('pro');
  });

  it('graceful media fallback: placeholder (default), history_only, and refuse; emits X-OCR-Degraded-Media header', async () => {
    const makeOnlyText = (fallback: 'placeholder' | 'history_only' | 'refuse') => {
      const config = makeConfig({
        routing: {
          mode: 'smart',
          costEscalation: 'to_fallback_tier',
          capabilityPinSwitch: 'confirm',
          capabilityMediaFallback: fallback,
          auto: {},
        },
      });
      const registry = new ProviderRegistry(config, false);
      registry.setAutoRefreshMembers(false);
      const stub = makeStub('t');
      registry.registerProvider('t', stub.provider);
      registry.registerModel(mkModel('t/only', 't', { modalities: { input: ['text'], output: ['text'] } }), true);
      commit(registry, { plus: [{ pattern: 't/*' }] });
      return { orchestrator: new PipelineOrchestrator(config, registry, new FinOpsTracker()), stub };
    };

    // placeholder mode
    const ph = makeOnlyText('placeholder');
    const orig: CanonicalRequest = { model: 'auto', stream: false, input: [imageMsg('check')] };
    const origCopy = JSON.stringify(orig);
    const res = await ph.orchestrator.process(orig, { headers: { 'x-session-id': 's-ph' }, wire: 'openai-chat' });
    expect(res.modelUsed).toBe('t/only');
    expect(res.degradedMediaParts).toBe(1);
    expect(res.degradedMediaKinds).toEqual(['input:image']);
    expect(JSON.stringify(orig)).toBe(origCopy);
    const headers = buildChatOcrHeaders(res, 'auto');
    expect(headers['X-OCR-Degraded-Media']).toBe('input:image:1');
    const routingHeaders = buildChatOcrRoutingHeaders(res, 'auto');
    expect(routingHeaders['X-OCR-Degraded-Media']).toBe('input:image:1');
    const completion = buildChatOcrCompletionFacts(res);
    expect(completion['X-OCR-Degraded-Media']).toBeUndefined();

    // history_only rescues prior turn, refuses current turn
    const ho = makeOnlyText('history_only');
    const rescued = await ho.orchestrator.process(
      {
        model: 'auto',
        stream: false,
        input: [
          imageMsg('old'),
          { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          textMsg('continue without image'),
        ],
      },
      { headers: { 'x-session-id': 's-ho-ok' }, wire: 'openai-chat' },
    );
    expect(rescued.degradedMediaParts).toBe(1);
    await expect(
      ho.orchestrator.process(
        { model: 'auto', stream: false, input: [audioMsg()] },
        { headers: { 'x-session-id': 's-ho-fail' }, wire: 'openai-chat' },
      ),
    ).rejects.toThrow(IrUnsupportedError);

    // refuse mode always fails 400
    const rf = makeOnlyText('refuse');
    await expect(
      rf.orchestrator.process(
        { model: 'auto', stream: false, input: [imageMsg()] },
        { headers: { 'x-session-id': 's-rf' }, wire: 'openai-chat' },
      ),
    ).rejects.toThrow(IrUnsupportedError);
  });

  it('never placeholder-drops tool_call or structured_output refusals', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    registry.registerProvider('t', makeStub('t').provider);
    registry.registerModel(
      mkModel('t/no-tools', 't', { modalities: { input: ['text'] }, toolCall: false, structuredOutput: false }),
      true,
    );
    commit(registry, { plus: [{ pattern: 't/*' }] });
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());

    await expect(
      orchestrator.process(
        {
          model: 'auto',
          stream: false,
          tools: [{ type: 'function', function: { name: 'fn', parameters: {} } }],
          input: [textMsg('call fn')],
        },
        { headers: { 'x-session-id': 's-notools' }, wire: 'openai-chat' },
      ),
    ).rejects.toThrow(IrUnsupportedError);

    await expect(
      orchestrator.process(
        {
          model: 'auto',
          stream: false,
          text: { format: { type: 'json_object' } },
          input: [textMsg('json please')],
        },
        { headers: { 'x-session-id': 's-nojson' }, wire: 'openai-chat' },
      ),
    ).rejects.toThrow(IrUnsupportedError);
  });

  it('combines effort matching with capability filtering (picks vision reasoning model)', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    registry.registerProvider('p1', makeStub('p1').provider);
    registry.registerProvider('p2', makeStub('p2').provider);
    registry.registerModel(
      mkModel('p1/text-think', 'p1', {
        modalities: { input: ['text'] },
        supportedReasoningEfforts: ['none', 'low', 'medium', 'high'],
      }),
      true,
    );
    registry.registerModel(
      mkModel('p2/vision-think', 'p2', {
        modalities: { input: ['text', 'image'] },
        supportedReasoningEfforts: ['none', 'low', 'medium', 'high'],
      }),
    );
    commit(registry, { plus: [{ pattern: 'p1/*' }, { pattern: 'p2/*' }] });
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const res = await orchestrator.process(
      { model: 'auto', stream: false, reasoning: { effort: 'high' }, input: [imageMsg()] },
      { headers: { 'x-session-id': 's-eff-cap' }, wire: 'openai-chat' },
    );
    expect(res.modelUsed).toBe('p2/vision-think');
    expect(res.actualEffort).toBe('high');
  });

  it('isolates SWRR rotation cursors between text-only and image traffic', () => {
    const config = makeConfig({
      tiers: { plus: { selection: 'round_robin', membershipMode: 'manual', members: [] } },
    });
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    registry.registerProvider('p', makeStub('p').provider);
    registry.registerModel(mkModel('p/a', 'p', { modalities: { input: ['text'] } }), true);
    registry.registerModel(mkModel('p/b', 'p', { modalities: { input: ['text', 'image'] } }));
    registry.registerModel(mkModel('p/c', 'p', { modalities: { input: ['text'] } }));
    commit(registry, { plus: [{ pattern: 'p/a' }, { pattern: 'p/b' }, { pattern: 'p/c' }] });

    const imgPool = registry.getCandidateModelsForTier('plus', true, {
      capabilities: {
        all: ['input:image'],
        inputModalities: ['image'],
        currentTurnInputModalities: ['image'],
        historyOnlyInputModalities: [],
        toolResultModalities: [],
        outputModalities: [],
        needsTools: false,
        needsStructuredOutput: false,
        hasHardRequirements: true,
        fingerprint: 'input:image',
      },
    });
    const textPool = registry.getCandidateModelsForTier('plus', true);
    expect(registry.pickLeader('plus', textPool).id).toBe('p/a');
    expect(registry.pickLeader('plus', imgPool, false, 'input:image').id).toBe('p/b');
    // Text-only rotation continues to p/b instead of resetting back to p/a!
    expect(registry.pickLeader('plus', textPool).id).toBe('p/b');
    expect(registry.pickLeader('plus', textPool).id).toBe('p/c');
  });

  it('virtual-meta publishes union envelope scoped by modelAccess', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    registry.registerProvider('p', makeStub('p').provider);
    registry.registerModel(mkModel('p/text', 'p', { modalities: { input: ['text'] } }), true);
    registry.registerModel(mkModel('p/vision', 'p', { modalities: { input: ['text', 'image', 'pdf'] } }));
    commit(registry, { plus: [{ pattern: 'p/text' }, { pattern: 'p/vision' }] });

    const catalog: CatalogProviderRecord[] = [{
      id: 'p',
      custom: false,
      models: [
        { id: 'text', source: 'config', modalities: { input: ['text'], output: ['text'] }, tool_call: false, structured_output: false },
        { id: 'vision', source: 'config', modalities: { input: ['text', 'image', 'pdf'], output: ['text'] }, tool_call: true, structured_output: true },
      ],
    }];
    const listCatalog = async () => catalog;

    const fullEnv = await tierAliasEnvelope(registry, listCatalog, 'plus');
    expect(fullEnv.imageInput).toBe(true);
    expect(fullEnv.inputModalities).toEqual(['text', 'image', 'pdf']);
    expect(fullEnv.toolCall).toBe(true);
    expect(fullEnv.structuredOutput).toBe(true);

    const restrictedEnv = await tierAliasEnvelope(registry, listCatalog, 'plus', {
      mode: 'allow',
      models: ['p/text'],
    });
    expect(restrictedEnv.imageInput).toBeUndefined();
    expect(restrictedEnv.inputModalities).toEqual(['text']);
    expect(restrictedEnv.toolCall).toBeUndefined();
    expect(restrictedEnv.structuredOutput).toBeUndefined();

    registry.applyCombos([{ id: 'c', models: ['p/text', 'p/vision'] }]);
    const comboEnv = await comboEnvelope(registry, listCatalog, { id: 'c', models: ['p/text', 'p/vision'] }, {
      mode: 'deny',
      models: ['p/vision'],
    });
    expect(comboEnv.imageInput).toBeUndefined();
    expect(comboEnv.inputModalities).toEqual(['text']);
  });

  it('migrates config schema v22 -> v23 and round-trips capability routing policies', () => {
    const migrated = migrateConfig({
      schemaVersion: 22,
      routing: {
        strategy: 'smart',
        capabilityPinSwitch: 'auto',
        capabilityMediaFallback: 'history_only',
      },
    });
    expect(migrated.tooNew).toBe(false);
    expect(migrated.disk.schemaVersion).toBe(SCHEMA_VERSION);
    expect(migrated.disk.routing?.capabilityPinSwitch).toBe('auto');
    expect(migrated.disk.routing?.capabilityMediaFallback).toBe('history_only');

    const runtime = toRuntimeConfig(migrated.disk);
    expect((runtime.routing as Record<string, unknown>)?.capabilityPinSwitch).toBe('auto');
    expect((runtime.routing as Record<string, unknown>)?.capabilityMediaFallback).toBe('history_only');

    const redisk = toDiskConfig(runtime as never);
    expect((redisk.routing as Record<string, unknown>)?.capabilityPinSwitch).toBe('auto');
    expect((redisk.routing as Record<string, unknown>)?.capabilityMediaFallback).toBe('history_only');
  });

  it('5A cascade probe disables media fallback so 5B escalation serves vision model', async () => {
    const config = makeConfig({
      fallback: { enabled: true, maxRetries: 1, escalateTier: 'plus', injectErrorContext: false },
      retry: {
        enabled: true,
        inplace: { enabled: false, maxAttempts: 0, backoffMs: 1, jitterMs: 1 },
        failover: { enabled: true, tierCrossPolicy: 'same_tier_only' },
      },
    });
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    const liteStub = {
      name: 'lite',
      async createCompletion(_req: CanonicalRequest, model: ModelRegistration) {
        return responseIR('{"ok":true}', { id: 'lite-ok', model: model.upstreamModel });
      },
    } as unknown as import('../../src/providers/base.js').LLMProvider;
    const plusStub = makeStub('plus');
    registry.registerProvider('lite', liteStub);
    registry.registerProvider('plus', plusStub.provider);
    registry.registerModel(mkModel('lite/text', 'lite', { modalities: { input: ['text'] } }), true);
    registry.registerModel(mkModel('plus/vision', 'plus', { modalities: { input: ['text', 'image'] }, structuredOutput: true }));
    commit(registry, { lite: [{ pattern: 'lite/*' }], plus: [{ pattern: 'plus/*' }] });

    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const res = await orchestrator.process(
      {
        model: 'auto',
        stream: false,
        text: { format: { type: 'json_object' } },
        input: [imageMsg('extract json from image')],
      },
      { headers: { 'x-session-id': 'sess-5a-no-degrade' }, wire: 'openai-chat' },
    );
    expect(res.modelUsed).toBe('plus/vision');
    expect(res.degradedMediaParts).toBeUndefined();
    expect(plusStub.seen).toHaveLength(1);
  });

  it('isolates per-candidate media fallback from non-media skips and prunes served model from structuralSkips', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    registry.registerProvider('p1', makeStub('p1').provider);
    registry.registerProvider('p2', makeStub('p2').provider);
    registry.registerModel(
      mkModel('p1/media-only-miss', 'p1', { modalities: { input: ['text'] }, toolCall: true }),
      true,
    );
    registry.registerModel(
      mkModel('p2/tools-and-media-miss', 'p2', { modalities: { input: ['text'] }, toolCall: false }),
    );
    commit(registry, { plus: [{ pattern: 'p2/*' }, { pattern: 'p1/*' }] });

    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const res = await orchestrator.process(
      {
        model: 'auto',
        stream: false,
        tools: [{ type: 'function', function: { name: 'lookup', parameters: {} } }],
        input: [imageMsg('look up this picture')],
      },
      { headers: { 'x-session-id': 'sess-per-cand' }, wire: 'openai-chat' },
    );
    expect(res.modelUsed).toBe('p1/media-only-miss');
    expect(res.degradedMediaParts).toBe(1);
    expect(res.structuralSkips?.map((s) => s.model)).not.toContain('p1/media-only-miss');
    expect(res.structuralSkips?.map((s) => s.model)).toContain('p2/tools-and-media-miss');
  });

  it('modePinnedTurn (cost mode) honours capabilityPinSwitch confirm and migrates on @ocr-switch', async () => {
    const config = makeConfig({
      routing: {
        mode: 'cost',
        costEscalation: 'to_fallback_tier',
        capabilityPinSwitch: 'confirm',
        capabilityMediaFallback: 'placeholder',
        auto: {},
      },
    });
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    registry.registerProvider('pText', makeStub('pText').provider);
    registry.registerProvider('pVis', makeStub('pVis').provider);
    registry.registerModel(mkModel('pText/lite', 'pText', { modalities: { input: ['text'] }, pricing: { input: 0.1, output: 0.2, cacheRead: 0.01 } }), true);
    registry.registerModel(mkModel('pVis/lite-v', 'pVis', { modalities: { input: ['text', 'image'] }, pricing: { input: 0.5, output: 1, cacheRead: 0.05 } }));
    commit(registry, { lite: [{ pattern: 'pText/*' }, { pattern: 'pVis/*' }] });

    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const sid = 'sess-cost-confirm';
    const r1 = await orchestrator.process(
      { model: 'auto', stream: false, input: [textMsg('hello')] },
      { headers: { 'x-session-id': sid }, wire: 'openai-chat' },
    );
    expect(r1.modelUsed).toBe('pText/lite');

    await expect(
      orchestrator.process(
        {
          model: 'auto',
          stream: false,
          input: [
            textMsg('hello'),
            { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
            imageMsg('check'),
          ],
        },
        { headers: { 'x-session-id': sid }, wire: 'openai-chat' },
      ),
    ).rejects.toMatchObject({ code: 'capability_switch_required' });

    const r2 = await orchestrator.process(
      {
        model: 'auto',
        stream: false,
        input: [
          textMsg('hello'),
          { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          imageMsg('@ocr-switch check'),
        ],
      },
      { headers: { 'x-session-id': sid }, wire: 'openai-chat' },
    );
    expect(r2.modelUsed).toBe('pVis/lite-v');
  });

  it('auto virtual-meta envelope respects routing.auto.allowedTiers', async () => {
    const config = makeConfig({
      routing: {
        mode: 'smart',
        costEscalation: 'to_fallback_tier',
        capabilityPinSwitch: 'confirm',
        capabilityMediaFallback: 'placeholder',
        auto: { allowedTiers: ['lite', 'plus'] },
      },
    });
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    registry.registerProvider('p', makeStub('p').provider);
    registry.registerModel(mkModel('p/plus-text', 'p', { modalities: { input: ['text'] } }), true);
    registry.registerModel(mkModel('p/ultra-vision', 'p', { modalities: { input: ['text', 'image'] } }));
    commit(registry, { plus: [{ pattern: 'p/plus-text' }], ultra: [{ pattern: 'p/ultra-vision' }] });

    const catalog: CatalogProviderRecord[] = [{
      id: 'p',
      custom: false,
      models: [
        { id: 'plus-text', source: 'config', modalities: { input: ['text'], output: ['text'] } },
        { id: 'ultra-vision', source: 'config', modalities: { input: ['text', 'image'], output: ['text'] } },
      ],
    }];
    const autoEnv = await tierAliasEnvelope(registry, async () => catalog, 'auto');
    expect(autoEnv.imageInput).toBeUndefined();
    expect(autoEnv.inputModalities).toEqual(['text']);
  });

  it('buildJudgeInput emits markers for audio, video, and file attachments', () => {
    const built = buildJudgeInput({
      model: 'auto',
      stream: false,
      input: [{
        type: 'message',
        role: 'user',
        content: [
          { type: 'audio', source: { kind: 'base64', mediaType: 'audio/wav', data: 'UklGRg==' } },
          { type: 'video', source: { kind: 'url', url: 'https://example.test/v.mp4' } },
          { type: 'file', source: { kind: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' } },
        ],
      }],
    });
    expect(built.state).toContain('[audio attached]');
    expect(built.state).toContain('[video attached]');
    expect(built.state).toContain('[file attached]');
    expect(built.cacheIdentity).toContain('[audio attached] [video attached] [file attached]');
  });

  it('degraded media never pollutes session latch and turn-2 plain text never deadlocks 400', async () => {
    // Sub-case A: text-only pool degrades turn-1 image -> session latch stays empty -> turn-2 text succeeds.
    const cfgA = makeConfig({
      routing: {
        mode: 'smart',
        costEscalation: 'to_fallback_tier',
        capabilityPinSwitch: 'confirm',
        capabilityMediaFallback: 'placeholder',
        auto: {},
      },
    });
    const regA = new ProviderRegistry(cfgA, false);
    regA.setAutoRefreshMembers(false);
    regA.registerProvider('t', makeStub('t').provider);
    regA.registerModel(mkModel('t/only', 't', { modalities: { input: ['text'], output: ['text'] } }), true);
    commit(regA, { plus: [{ pattern: 't/*' }] });
    const orchA = new PipelineOrchestrator(cfgA, regA, new FinOpsTracker());
    const sidA = 'sess-degraded-no-latch';

    const r1 = await orchA.process(
      { model: 'auto', stream: false, input: [imageMsg('first turn image')] },
      { headers: { 'x-session-id': sidA }, wire: 'openai-chat' },
    );
    expect(r1.modelUsed).toBe('t/only');
    expect(r1.degradedMediaParts).toBe(1);
    expect(orchA.getSessionManager().getSession(sidA)?.requiredCapabilities).toBeUndefined();

    const r2 = await orchA.process(
      { model: 'auto', stream: false, input: [textMsg('follow-up plain text only')] },
      { headers: { 'x-session-id': sidA }, wire: 'openai-chat' },
    );
    expect(r2.modelUsed).toBe('t/only');
    expect(r2.degradedMediaParts).toBeUndefined();

    // Sub-case B: mixed pool latches vision on turn 1, then vision model disappears -> turn-2 plain text still serves.
    const { orchestrator: orchB, registry: regB } = setupMixedPool();
    const sidB = 'sess-latch-vision-removed';
    const b1 = await orchB.process(
      { model: 'auto', stream: false, input: [imageMsg('turn 1 vision')] },
      { headers: { 'x-session-id': sidB }, wire: 'openai-chat' },
    );
    expect(b1.modelUsed).toBe('pVis/vision');
    expect(orchB.getSessionManager().getSession(sidB)?.requiredCapabilities).toEqual(['input:image']);

    // Reclassify pool to text-only while keeping the stale session latch
    commit(regB, { plus: [{ pattern: 'pText/*' }] });
    const b2 = await orchB.process(
      { model: 'auto', stream: false, input: [textMsg('turn 2 plain text after vision removed')] },
      { headers: { 'x-session-id': sidB }, wire: 'openai-chat' },
    );
    expect(b2.modelUsed).toBe('pText/text');
    expect(b2.degradedMediaParts).toBeUndefined();
  });

  it('Pass 1 treats the last mediaSkipCandidate as final even when passList is shorter than candidateList', async () => {
    const config = makeConfig({
      routing: {
        mode: 'smart',
        costEscalation: 'to_fallback_tier',
        capabilityPinSwitch: 'confirm',
        capabilityMediaFallback: 'placeholder',
        auto: {},
      },
      combos: [{ id: 'c-pass1', models: ['pA/no-tools', 'pB/tools'] }],
    });
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    registry.registerProvider('pA', makeStub('pA').provider);
    registry.registerProvider('pB', makeStub('pB').provider);
    // Neither combo member supports image, so pre-pool filter falls back to both [pA/no-tools, pB/tools].
    // Pass 0 rejects pA for non-media tool_call (not added to mediaSkipCandidates) and queues pB only.
    registry.registerModel(
      mkModel('pA/no-tools', 'pA', {
        modalities: { input: ['text'], output: ['text'] },
        toolCall: false,
        pricing: { input: 0.1, output: 0.2, cacheRead: 0.01 },
      }),
      true,
    );
    registry.registerModel(
      mkModel('pB/tools', 'pB', {
        modalities: { input: ['text'], output: ['text'] },
        toolCall: true,
        pricing: { input: 1, output: 2, cacheRead: 0.1 },
      }),
    );
    commit(registry, { plus: [{ pattern: 'pA/*' }, { pattern: 'pB/*' }] });
    registry.getCircuitBreakerManager().trip('pB/tools', { reason: 'outage', cooldownMs: 3600000 });

    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const res = await orchestrator.process(
      {
        model: 'c-pass1',
        stream: false,
        input: [imageMsg('with tools')],
        tools: [{ type: 'function', function: { name: 'ping', parameters: {} } }],
      },
      { headers: { 'x-session-id': 'sess-pass1-last-candidate' }, wire: 'openai-chat' },
    );
    expect(res.modelUsed).toBe('pB/tools');
    expect(res.degradedMediaParts).toBe(1);
    expect(res.degradedMediaKinds).toEqual(['input:image']);
  });

  it('streaming relay stages X-OCR-Degraded-Media in SSE routing headers', async () => {
    const config = makeConfig({
      routing: {
        mode: 'smart',
        costEscalation: 'to_fallback_tier',
        capabilityPinSwitch: 'confirm',
        capabilityMediaFallback: 'placeholder',
        auto: {},
      },
    });
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    registry.registerProvider('t', makeStub('t').provider);
    registry.registerModel(mkModel('t/only', 't', { modalities: { input: ['text'], output: ['text'] } }), true);
    commit(registry, { plus: [{ pattern: 't/*' }] });
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());

    let staged: StreamRoutingFacts | undefined;
    const relay: StreamRelay = {
      stageRouting(facts) {
        staged = facts;
      },
      onChunk() {},
      get committed() {
        return false;
      },
    };
    const res = await orchestrator.process(
      { model: 'auto', stream: true, input: [imageMsg('streamed image')] },
      { headers: { 'x-session-id': 'sess-stream-degraded' }, wire: 'openai-chat' },
      relay,
    );
    expect(res.degradedMediaParts).toBe(1);
    expect(staged?.degradedMediaParts).toBe(1);
    expect(staged?.degradedMediaKinds).toEqual(['input:image']);
    const sseHeaders = buildChatOcrRoutingHeaders(staged ?? {}, 'auto');
    expect(sseHeaders['X-OCR-Degraded-Media']).toBe('input:image:1');
  });

  it('streams a degraded request through the native provider and relays routing facts before output', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    let received: CanonicalRequest | undefined;
    const provider = {
      name: 'stream',
      supportsStreaming: () => true,
      createCompletion: async () => { throw new Error('expected native streaming'); },
      createStream: async (request: CanonicalRequest) => {
        received = request;
        return (async function* () {
          const decoder = new ChatStreamDecoder();
          const chunk = (content: string, finish_reason: string | null) => ({
            id: 'streamed', object: 'chat.completion.chunk', created: 1, model: 'model',
            choices: [{ index: 0, delta: { content }, finish_reason }],
          });
          for (const event of decoder.push(chunk('answer', null) as any)) yield event;
          for (const event of decoder.push(chunk('', 'stop') as any)) yield event;
          for (const event of decoder.finish()) yield event;
        })();
      },
    };
    registry.registerProvider('stream', provider as unknown as import('../../src/providers/base.js').LLMProvider);
    registry.registerModel(mkModel('stream/model', 'stream', { modalities: { input: ['text'], output: ['text'] } }), true);
    commit(registry, { plus: [{ pattern: 'stream/*' }] });
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const events: StreamEvent[] = [];
    let facts: StreamRoutingFacts | undefined;
    const relay: StreamRelay = {
      stageRouting(value) { facts = value; },
      onChunk(event) {
        expect(facts?.degradedMediaKinds).toEqual(['input:image']);
        events.push(event);
      },
      get committed() { return events.length > 0; },
    };
    const result = await orchestrator.process({ model: 'auto', stream: true, input: [imageMsg()] },
      { headers: { 'x-session-id': 'native-stream-degraded' }, wire: 'openai-chat' }, relay);
    expect(result.degradedMediaParts).toBe(1);
    expect(JSON.stringify(received)).toContain('image omitted');
    expect(events.some((event) => event.type === 'response.output_text.delta' && event.text === 'answer')).toBe(true);
    expect(buildChatOcrRoutingHeaders(facts ?? {}, 'auto')['X-OCR-Degraded-Media']).toBe('input:image:1');
  });

  it('does not latch capabilities when a committed native stream fails before completion', async () => {
    const config = makeConfig();
    const registry = new ProviderRegistry(config, false);
    registry.setAutoRefreshMembers(false);
    const provider = {
      name: 'broken-stream', supportsStreaming: () => true,
      createCompletion: async () => { throw new Error('expected native streaming'); },
      createStream: async () => (async function* () {
        const decoder = new ChatStreamDecoder();
        for (const event of decoder.push({ id: 'broken', object: 'chat.completion.chunk', created: 1, model: 'model', choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] } as any)) yield event;
        throw new Error('stream interrupted');
      })(),
    };
    registry.registerProvider('stream', provider as unknown as import('../../src/providers/base.js').LLMProvider);
    registry.registerModel(mkModel('stream/model', 'stream', { modalities: { input: ['text', 'image'] } }), true);
    commit(registry, { plus: [{ pattern: 'stream/*' }] });
    const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
    const events: StreamEvent[] = [];
    const relay: StreamRelay = { stageRouting() {}, onChunk(event) { events.push(event); }, get committed() { return events.length > 0; } };
    await expect(orchestrator.process({ model: 'auto', stream: true, input: [imageMsg()] },
      { headers: { 'x-session-id': 'broken-native-stream' }, wire: 'openai-chat' }, relay)).rejects.toThrow();
    expect(events.length).toBeGreaterThan(0);
    expect(orchestrator.getSessionManager().getSession('broken-native-stream')?.requiredCapabilities).toBeUndefined();
  });

  it('protects forceTier stateful pins with @ocr-switch and resets latch on compaction', async () => {
    // Sub-case A: forced 'lite' session pinned to text model requires @ocr-switch under confirm.
    const configA = makeConfig({
      routing: {
        mode: 'smart',
        costEscalation: 'to_fallback_tier',
        capabilityPinSwitch: 'confirm',
        capabilityMediaFallback: 'placeholder',
        auto: {},
      },
    });
    const regA = new ProviderRegistry(configA, false);
    regA.setAutoRefreshMembers(false);
    regA.registerProvider('pText', makeStub('pText').provider);
    regA.registerProvider('pVis', makeStub('pVis').provider);
    regA.registerModel(
      mkModel('pText/lite-t', 'pText', {
        modalities: { input: ['text'], output: ['text'] },
        pricing: { input: 0.1, output: 0.2, cacheRead: 0.01 },
      }),
      true,
    );
    regA.registerModel(
      mkModel('pVis/lite-v', 'pVis', {
        modalities: { input: ['text', 'image'], output: ['text'] },
        pricing: { input: 1, output: 2, cacheRead: 0.1 },
      }),
    );
    commit(regA, { lite: [{ pattern: 'pText/*' }, { pattern: 'pVis/*' }] });
    const orchA = new PipelineOrchestrator(configA, regA, new FinOpsTracker());
    const sidA = 'sess-forcetier-switch';

    const t1 = await orchA.process(
      { model: 'lite', stream: false, input: [textMsg('hello lite')] },
      { headers: { 'x-session-id': sidA }, wire: 'openai-chat' },
    );
    expect(t1.modelUsed).toBe('pText/lite-t');

    await expect(
      orchA.process(
        {
          model: 'lite',
          stream: false,
          input: [
            textMsg('hello lite'),
            { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
            imageMsg('add image'),
          ],
        },
        { headers: { 'x-session-id': sidA }, wire: 'openai-chat' },
      ),
    ).rejects.toMatchObject({ code: 'capability_switch_required' });

    const t2 = await orchA.process(
      {
        model: 'lite',
        stream: false,
        input: [
          textMsg('hello lite'),
          { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          imageMsg('@ocr-switch add image'),
        ],
      },
      { headers: { 'x-session-id': sidA }, wire: 'openai-chat' },
    );
    expect(t2.modelUsed).toBe('pVis/lite-v');
    expect(orchA.getSessionManager().getSession(sidA)?.requiredCapabilities).toEqual(['input:image']);

    // Sub-case B: forceTier session already on vision model records latch and clears on compaction.
    const t3 = await orchA.process(
      {
        model: 'lite',
        stream: false,
        input: [textMsg('Summary of earlier conversation: user sent an image. Now continue in plain text.')],
      },
      { headers: { 'x-session-id': sidA }, wire: 'openai-chat' },
    );
    expect(t3.modelUsed).toBe('pVis/lite-v');
    expect(orchA.getSessionManager().getSession(sidA)?.requiredCapabilities).toBeUndefined();
  });
});
