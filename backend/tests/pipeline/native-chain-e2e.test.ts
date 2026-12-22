import { afterEach, describe, expect, it } from 'bun:test';
import { loadConfig } from '../../src/config/index.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { UNANSWERED_TOOL_CONTENT } from '../../src/pipeline/tool-pairing.js';
import { responseIR } from '../helpers/ir.js';
import { chatRequestToIR } from '../../src/ir/adapters/openai-chat.js';
import { anthropicRequestToIR } from '../../src/ir/adapters/anthropic-messages.js';
import { responsesRequestToIR } from '../../src/ir/adapters/openai-responses.js';
import { canonicalToGooglePayload } from '../../src/ir/adapters/google-gemini.js';
import { canonicalToGoogleResponseObject, googleRequestToIR } from '../../src/ir/adapters/google-gemini-compat.js';
import { foldReasoningSummaryResponse } from '../../src/ir/portable-chat-compat.js';
import { stripForeignSignatureResponse } from '../../src/ir/signature-issuer.js';
import { CAVEMAN_PROMPTS } from '../../src/compression/caveman-prompts.js';
import { SessionManager } from '../../src/session/session-manager.js';
import { nativeChainScopeOf, nativeChainCanonicalJson, sha256Hex } from '../../src/native-chain/scope.js';
import type { LLMProvider } from '../../src/providers/base.js';
import type { CanonicalRequest, CanonicalResponse, InputItem, OutputItem } from '../../src/ir/types.js';
import type { ModelRegistration, RouterConfig } from '../../src/config/types.js';
import type { ExecutionResult } from '../../src/types/router.js';
import type { TransportContext } from '../../src/surfaces/types.js';
import { runChatSurface } from '../../src/surfaces/chat-pipeline.js';
import { responsesSurface } from '../../src/surfaces/responses.js';

const ANTHROPIC_MODEL: ModelRegistration = {
  id: 'p/anthropic',
  provider: 'p',
  upstreamModel: 'claude-upstream',
  tier: 'plus',
  isDefaultInTier: true,
  wire: 'anthropic-messages',
  pricing: { input: 1, output: 2, cacheRead: 0.1 },
};

const RESPONSES_MODEL: ModelRegistration = {
  id: 'p/responses',
  provider: 'p',
  upstreamModel: 'responses-upstream',
  tier: 'plus',
  isDefaultInTier: false,
  wire: 'openai-responses',
  pricing: { input: 1, output: 2, cacheRead: 0.1 },
};

const CHAT_MODEL: ModelRegistration = {
  id: 'p/chat',
  provider: 'p',
  upstreamModel: 'chat-upstream',
  tier: 'plus',
  isDefaultInTier: false,
  wire: 'openai-chat',
  pricing: { input: 1, output: 2, cacheRead: 0.1 },
};

const GEMINI_MODEL: ModelRegistration = {
  id: 'p/gemini',
  provider: 'p',
  upstreamModel: 'gemini-upstream',
  tier: 'plus',
  isDefaultInTier: false,
  wire: 'google-gemini',
  pricing: { input: 1, output: 2, cacheRead: 0.1 },
};

const user = (text: string): InputItem => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'text', text }],
});

const assistantInput = (text: string): InputItem => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text }],
});

type Responder = (request: CanonicalRequest, call: number) => CanonicalResponse | Promise<CanonicalResponse>;

function makeHarness(
  models: ModelRegistration[],
  responder: Responder,
  overrides: Partial<RouterConfig> = {},
) {
  const base = loadConfig();
  const config = {
    ...base,
    models: [],
    combos: [],
    session: { enabled: true, strategy: 'monotonic', ttlSeconds: 3600, maxSessions: 100 },
    retry: {
      ...(base.retry ?? {}),
      enabled: false,
      inplace: { ...(base.retry?.inplace ?? {}), enabled: false, maxAttempts: 0, backoffMs: 1, jitterMs: 1 },
      failover: { ...(base.retry?.failover ?? {}), enabled: false, maxAttempts: 1 },
    },
    circuitBreaker: { ...(base.circuitBreaker ?? {}), enabled: false },
    ...overrides,
  } as unknown as RouterConfig;
  const registry = new ProviderRegistry(config, false);
  registry.setAutoRefreshMembers(false);
  const seen: CanonicalRequest[] = [];
  const provider: LLMProvider = {
    name: 'p',
    async createCompletion(request) {
      seen.push(structuredClone(request));
      return responder(request, seen.length);
    },
  };
  registry.registerProvider('p', provider, []);
  for (const model of models) registry.registerModel(model, model.isDefaultInTier === true);
  const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());
  return { orchestrator, seen, registry };
}

function scopeIdFor(harness: ReturnType<typeof makeHarness>, model: ModelRegistration): string {
  return nativeChainScopeOf({
    protocol: model.wire!,
    model: model.id,
    provider: model.provider,
    upstreamModel: model.upstreamModel,
    endpointFingerprint: harness.registry.compactionEndpointFingerprint(model),
    credentialFingerprint: harness.registry.compactionCredentialFingerprint(model.provider, undefined),
  }).scopeId;
}

const PRINCIPAL_HASH = sha256Hex('principal:anonymous');

function chatTurn(messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>, model: string) {
  return chatRequestToIR({
    model,
    stream: false,
    messages,
  });
}

async function processChat(
  harness: ReturnType<typeof makeHarness>,
  input: CanonicalRequest,
  sessionId: string,
  extraContext: Record<string, unknown> = {},
) {
  return harness.orchestrator.process(input, {
    wire: 'openai-chat',
    headers: { 'x-session-id': sessionId },
    ...extraContext,
  });
}

type CoreWire = 'openai-chat' | 'anthropic-messages' | 'openai-responses' | 'google-gemini';
type TargetWire = CoreWire;

const CORE_MODELS: Record<CoreWire, ModelRegistration> = {
  'openai-chat': CHAT_MODEL,
  'anthropic-messages': ANTHROPIC_MODEL,
  'openai-responses': RESPONSES_MODEL,
  'google-gemini': GEMINI_MODEL,
};

const TARGET_MODELS: Record<TargetWire, ModelRegistration> = { ...CORE_MODELS };

const CORE_WIRES: CoreWire[] = [
  'openai-chat',
  'anthropic-messages',
  'openai-responses',
  'google-gemini',
];

function targetWireOf(modelId: string): TargetWire {
  if (modelId === ANTHROPIC_MODEL.id) return 'anthropic-messages';
  if (modelId === RESPONSES_MODEL.id) return 'openai-responses';
  if (modelId === GEMINI_MODEL.id) return 'google-gemini';
  return 'openai-chat';
}

/** The model parts the Gemini surface would render for a canonical response. */
function geminiResponseParts(reply: CanonicalResponse, model: string): unknown[] {
  const folded = foldReasoningSummaryResponse(reply).response;
  const stripped = stripForeignSignatureResponse(
    folded, 'google-gemini', { dropOpaqueReasoning: true },
  ).response;
  const wire = canonicalToGoogleResponseObject(stripped, model) as {
    candidates?: Array<{ content?: { parts?: unknown[] } }>;
  };
  return wire.candidates?.[0]?.content?.parts ?? [];
}

function wireTurn(
  wire: CoreWire,
  model: string,
  turns: Array<{ role: 'user' | 'assistant'; text: string }>,
  priorReply?: CanonicalResponse,
): CanonicalRequest {
  if (wire === 'openai-chat') {
    return chatRequestToIR({
      model,
      stream: false,
      messages: turns.map((turn) => ({ role: turn.role, content: turn.text })),
    });
  }
  if (wire === 'anthropic-messages') {
    return anthropicRequestToIR({
      model,
      max_tokens: 128,
      messages: turns.map((turn) => ({ role: turn.role, content: turn.text })),
    });
  }
  if (wire === 'openai-responses') {
    return responsesRequestToIR({
      model,
      input: turns.map((turn) => ({ role: turn.role, content: turn.text })),
    });
  }
  const priorParts = priorReply ? geminiResponseParts(priorReply, model) : undefined;
  let usedPrior = false;
  return googleRequestToIR({
    model,
    contents: turns.map((turn) => {
      if (turn.role === 'assistant' && priorParts && !usedPrior) {
        usedPrior = true;
        return { role: 'model', parts: priorParts };
      }
      return {
        role: turn.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: turn.text }],
      };
    }),
  });
}

function wireToolTurn(
  wire: CoreWire,
  model: string,
  priorReply?: CanonicalResponse,
  toolContent = 'file body',
): CanonicalRequest {
  if (wire === 'openai-chat') {
    return chatRequestToIR({
      model,
      stream: false,
      messages: [
        { role: 'user', content: 'read the file' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'Read', arguments: '{"path":"a.ts"}' },
          }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: toolContent },
      ],
    });
  }
  if (wire === 'anthropic-messages') {
    return anthropicRequestToIR({
      model,
      max_tokens: 128,
      messages: [
        { role: 'user', content: 'read the file' },
        {
          role: 'assistant',
          content: [{
            type: 'tool_use',
            id: 'call_1',
            name: 'Read',
            input: { path: 'a.ts' },
          }],
        },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'call_1',
            content: toolContent,
          }],
        },
      ],
    });
  }
  if (wire === 'openai-responses') {
    return responsesRequestToIR({
      model,
      input: [
        { role: 'user', content: 'read the file' },
        {
          type: 'function_call',
          call_id: 'call_1',
          name: 'Read',
          arguments: '{"path":"a.ts"}',
        },
        {
          type: 'function_call_output',
          call_id: 'call_1',
          output: toolContent,
        },
      ],
    });
  }
  const modelParts = priorReply
    ? geminiResponseParts(priorReply, model)
    : [{ functionCall: { name: 'Read', args: { path: 'a.ts' } } }];
  return googleRequestToIR({
    model,
    contents: [
      { role: 'user', parts: [{ text: 'read the file' }] },
      { role: 'model', parts: modelParts },
      { role: 'user', parts: [{ functionResponse: { name: 'Read', response: { result: toolContent } } }] },
    ],
  });
}

function wireSystemTurn(
  wire: CoreWire,
  model: string,
  instruction: string,
  turns: Array<{ role: 'user' | 'assistant'; text: string }>,
  priorReply?: CanonicalResponse,
): CanonicalRequest {
  if (wire === 'openai-chat') {
    return chatRequestToIR({
      model,
      stream: false,
      messages: [
        { role: 'system', content: instruction },
        ...turns.map((turn) => ({ role: turn.role, content: turn.text })),
      ],
    });
  }
  if (wire === 'anthropic-messages') {
    return anthropicRequestToIR({
      model,
      max_tokens: 128,
      system: instruction,
      messages: turns.map((turn) => ({ role: turn.role, content: turn.text })),
    });
  }
  if (wire === 'openai-responses') {
    return responsesRequestToIR({
      model,
      instructions: instruction,
      input: turns.map((turn) => ({ role: turn.role, content: turn.text })),
    });
  }
  const priorParts = priorReply ? geminiResponseParts(priorReply, model) : undefined;
  let usedPrior = false;
  return googleRequestToIR({
    model,
    systemInstruction: { parts: [{ text: instruction }] },
    contents: turns.map((turn) => {
      if (turn.role === 'assistant' && priorParts && !usedPrior) {
        usedPrior = true;
        return { role: 'model', parts: priorParts };
      }
      return {
        role: turn.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: turn.text }],
      };
    }),
  });
}

const TOOL_SCHEMA = {
  type: 'object',
  properties: { path: { type: 'string' } },
  required: ['path'],
};

function wireToolsTurn(
  wire: CoreWire,
  model: string,
  turns: Array<{ role: 'user' | 'assistant'; text: string }>,
  priorReply?: CanonicalResponse,
): CanonicalRequest {
  if (wire === 'openai-chat') {
    return chatRequestToIR({
      model,
      stream: false,
      messages: [
        { role: 'system', content: 'use tools when needed' },
        ...turns.map((turn) => ({ role: turn.role, content: turn.text })),
      ],
      tools: [{
        type: 'function',
        function: { name: 'Read', description: 'Read a file', parameters: TOOL_SCHEMA },
      }],
      tool_choice: 'required',
    });
  }
  if (wire === 'anthropic-messages') {
    return anthropicRequestToIR({
      model,
      max_tokens: 128,
      system: 'use tools when needed',
      messages: turns.map((turn) => ({ role: turn.role, content: turn.text })),
      tools: [{ name: 'Read', description: 'Read a file', input_schema: TOOL_SCHEMA }],
      tool_choice: { type: 'any' },
    } as Parameters<typeof anthropicRequestToIR>[0]);
  }
  if (wire === 'openai-responses') {
    return responsesRequestToIR({
      model,
      instructions: 'use tools when needed',
      input: turns.map((turn) => ({ role: turn.role, content: turn.text })),
      tools: [{ type: 'function', name: 'Read', description: 'Read a file', parameters: TOOL_SCHEMA }],
      tool_choice: 'required',
    } as Parameters<typeof responsesRequestToIR>[0]);
  }
  const priorParts = priorReply ? geminiResponseParts(priorReply, model) : undefined;
  let usedPrior = false;
  return googleRequestToIR({
    model,
    systemInstruction: { parts: [{ text: 'use tools when needed' }] },
    contents: turns.map((turn) => {
      if (turn.role === 'assistant' && priorParts && !usedPrior) {
        usedPrior = true;
        return { role: 'model', parts: priorParts };
      }
      return {
        role: turn.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: turn.text }],
      };
    }),
    tools: [{
      functionDeclarations: [{ name: 'Read', description: 'Read a file', parameters: TOOL_SCHEMA }],
    }],
    toolConfig: { functionCallingConfig: { mode: 'ANY' } },
  });
}

function upstreamSystemText(request: CanonicalRequest): string {
  const parts: string[] = [];
  if (request.instructions) parts.push(request.instructions);
  for (const item of request.input) {
    if (item.type === 'message' && (item.role === 'system' || item.role === 'developer')) {
      parts.push(...item.content.map((part) => part.type === 'text' ? part.text : ''));
    }
  }
  return parts.join('\n\n');
}

function wireToolReply(wire: TargetWire, call: number): CanonicalResponse {
  const toolCall: OutputItem = {
    type: 'tool_call',
    id: 'call_1',
    callId: 'call_1',
    name: 'Read',
    arguments: '{"path":"a.ts"}',
  };
  if (wire === 'google-gemini') {
    return responseIR('', {
      id: `resp_tool_${call}`,
      model: 'gemini-upstream',
      reason: 'tool_calls',
      output: [
        {
          type: 'reasoning',
          text: `gemini tool thinking ${call}`,
          signature: `sig-tool-gem-${call}`,
          issuer: 'google',
        },
        { ...toolCall, signature: `tool-sig-gem-${call}`, issuer: 'google' },
      ],
    });
  }
  const output: OutputItem[] = wire === 'anthropic-messages'
    ? [
      {
        type: 'reasoning',
        text: `anthropic tool thinking ${call}`,
        signature: `sig-tool-${call}`,
        issuer: 'anthropic',
      },
      toolCall,
    ]
    : wire === 'openai-responses'
      ? [
        {
          type: 'reasoning',
          text: `responses tool thinking ${call}`,
          encrypted: `enc-tool-${call}`,
          issuer: 'openai',
        },
        toolCall,
      ]
      : [toolCall];
  return responseIR('', {
    id: `resp_tool_${call}`,
    model: wire === 'anthropic-messages'
      ? 'claude-upstream'
      : wire === 'openai-responses'
        ? 'responses-upstream'
        : 'chat-upstream',
    reason: 'tool_calls',
    output,
  });
}

function wireReply(wire: TargetWire, call: number): CanonicalResponse {
  const answer = `answer ${call}`;
  if (wire === 'google-gemini') {
    return responseIR(answer, {
      id: `resp_gem_${call}`,
      model: 'gemini-upstream',
      output: [
        {
          type: 'reasoning',
          text: `gemini thinking ${call}`,
          signature: `sig-gem-${call}`,
          issuer: 'google',
        },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: answer, signature: `msg-sig-gem-${call}` }],
        },
      ],
    });
  }
  if (wire === 'anthropic-messages') {
    return responseIR(answer, {
      id: `resp_ant_${call}`,
      model: 'claude-upstream',
      output: [
        {
          type: 'reasoning',
          text: `anthropic thinking ${call}`,
          signature: `sig-ant-${call}`,
          issuer: 'anthropic',
        },
        { type: 'message', role: 'assistant', content: [{ type: 'text', text: answer }] },
      ],
    });
  }
  if (wire === 'openai-responses') {
    return responseIR(answer, {
      id: `resp_rs_${call}`,
      model: 'responses-upstream',
      output: [
        {
          type: 'reasoning',
          text: `responses thinking ${call}`,
          encrypted: `enc-resp-${call}`,
          issuer: 'openai',
        },
        { type: 'message', role: 'assistant', content: [{ type: 'text', text: answer }] },
      ],
    });
  }
  return responseIR(answer, {
    id: `resp_chat_${call}`,
    model: 'chat-upstream',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: answer }] }],
  });
}

function signedReply(call: number): CanonicalResponse {
  const output: OutputItem[] = [
    {
      type: 'reasoning',
      text: `private thinking ${call}`,
      signature: `sig-ant-${call}`,
      issuer: 'anthropic',
    },
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: `answer ${call}` }],
    },
  ];
  return responseIR(`answer ${call}`, { id: `resp_${call}`, model: 'claude-upstream', output });
}

afterEach(() => {
  // Each harness owns its own orchestrator; no global servers are started.
});

describe('native-chain pipeline end-to-end', () => {
  it('restores Anthropic signed reasoning on the next chat turn, commits the snapshot and aggregates observability', async () => {
    const harness = makeHarness([ANTHROPIC_MODEL], (_request, call) => signedReply(call));
    const sid = 'nc_session_restore';
    const scopeId = scopeIdFor(harness, ANTHROPIC_MODEL);

    const first = await processChat(harness, chatTurn([{ role: 'user', content: 'hello' }], 'p/anthropic'), sid);
    expect(first.nativeChain).toMatchObject({
      outcome: 'initialized',
      protocol: 'anthropic-messages',
      committed: true,
    });
    expect(first.nativeChain?.restoredItems).toBeUndefined();

    const firstSnapshot = harness.orchestrator.getNativeChainStore().read({
      principalHash: PRINCIPAL_HASH,
      sessionId: sid,
      scopeId,
    });
    expect(firstSnapshot.snapshot?.nodes.length).toBe(2);
    expect(JSON.stringify(firstSnapshot.snapshot)).toContain('sig-ant-1');

    const second = await processChat(
      harness,
      chatTurn([
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'answer 1' },
        { role: 'user', content: 'follow up' },
      ], 'p/anthropic'),
      sid,
    );
    expect(second.nativeChain).toMatchObject({
      outcome: 'attached',
      protocol: 'anthropic-messages',
      committed: true,
    });
    expect(second.nativeChain?.restoredItems).toBeGreaterThanOrEqual(1);

    const upstreamInput = harness.seen[1]!.input;
    const restored = upstreamInput.find((item) => item.type === 'reasoning');
    expect(restored).toBeDefined();
    expect(restored?.type === 'reasoning' ? restored.signature : undefined).toBe('sig-ant-1');
    expect(restored?.type === 'reasoning' ? restored.text : undefined).toBe('private thinking 1');
    const assistantIndex = upstreamInput.findIndex((item) => item.type === 'message' && item.role === 'assistant');
    const reasoningIndex = upstreamInput.findIndex((item) => item.type === 'reasoning');
    expect(reasoningIndex).toBeGreaterThanOrEqual(0);
    expect(reasoningIndex).toBeLessThan(assistantIndex);

    const secondSnapshot = harness.orchestrator.getNativeChainStore().read({
      principalHash: PRINCIPAL_HASH,
      sessionId: sid,
      scopeId,
    });
    expect(secondSnapshot.snapshot?.nodes.length).toBe(4);
    const snapshotJson = JSON.stringify(secondSnapshot.snapshot);
    expect(snapshotJson).toContain('sig-ant-1');
    expect(snapshotJson).toContain('sig-ant-2');

    const traces = harness.orchestrator.getTraceTracker().getRecentTraces({ sessionId: sid, limit: 10 }).data;
    expect(traces).toHaveLength(2);
    expect(traces[0]!.execution.nativeChain).toMatchObject({ outcome: 'attached', committed: true });
    expect(traces[1]!.execution.nativeChain).toMatchObject({ outcome: 'initialized', committed: true });
    expect(JSON.stringify(traces)).not.toContain('sig-ant-1');
    expect(JSON.stringify(traces)).not.toContain('private thinking');

    const aggregate = harness.orchestrator.getTraceTracker().getSessionAggregates(sid);
    expect(aggregate.nativeChain).toMatchObject({
      requests: 2,
      initialized: 1,
      attached: 1,
      committed: 2,
      restoredItems: second.nativeChain!.restoredItems,
    });
    expect(aggregate.nativeChain.reasons).toEqual([]);
  });

  it('does not open a snapshot for same-protocol traffic', async () => {
    const harness = makeHarness([CHAT_MODEL], (_request, call) => responseIR(`chat ${call}`));
    const sid = 'nc_same_protocol';
    const result = await processChat(
      harness,
      chatTurn([{ role: 'user', content: 'hello' }], 'p/chat'),
      sid,
    );
    expect(result.nativeChain).toBeUndefined();
    expect(harness.orchestrator.getNativeChainStore().read({
      principalHash: PRINCIPAL_HASH,
      sessionId: sid,
      scopeId: scopeIdFor(harness, CHAT_MODEL),
    }).snapshot).toBeNull();
    const trace = harness.orchestrator.getTraceTracker().getRecentTraces({ sessionId: sid, limit: 1 }).data[0];
    expect(trace?.execution.nativeChain).toBeUndefined();
  });

  it('cleans previously active different-protocol scopes after a protocol switch commit', async () => {
    const harness = makeHarness([ANTHROPIC_MODEL, RESPONSES_MODEL], (request, call) => {
      if (request.model === 'p/responses') {
        const output: OutputItem[] = [
          {
            type: 'reasoning',
            text: 'responses thinking',
            encrypted: `enc-${call}`,
            issuer: 'openai',
          },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: `responses answer ${call}` }],
          },
        ];
        return responseIR(`responses answer ${call}`, { id: `resp_${call}`, model: 'responses-upstream', output });
      }
      return signedReply(call);
    });
    const sid = 'nc_protocol_switch';
    const anthropicScope = scopeIdFor(harness, ANTHROPIC_MODEL);
    const responsesScope = scopeIdFor(harness, RESPONSES_MODEL);

    const first = await processChat(harness, chatTurn([{ role: 'user', content: 'hello' }], 'p/anthropic'), sid);
    expect(first.nativeChain).toMatchObject({ outcome: 'initialized', committed: true });
    expect(harness.orchestrator.getNativeChainStore().read({
      principalHash: PRINCIPAL_HASH,
      sessionId: sid,
      scopeId: anthropicScope,
    }).snapshot).not.toBeNull();

    const second = await processChat(
      harness,
      chatTurn([
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'answer 1' },
        { role: 'user', content: 'switch protocol' },
      ], 'p/responses'),
      sid,
    );
    expect(second.nativeChain).toMatchObject({
      outcome: 'initialized',
      protocol: 'openai-responses',
      committed: true,
      cleanupScopes: 1,
    });
    expect(harness.orchestrator.getNativeChainStore().read({
      principalHash: PRINCIPAL_HASH,
      sessionId: sid,
      scopeId: anthropicScope,
    }).snapshot).toBeNull();
    expect(harness.orchestrator.getNativeChainStore().read({
      principalHash: PRINCIPAL_HASH,
      sessionId: sid,
      scopeId: responsesScope,
    }).snapshot).not.toBeNull();
  });

  it('does not commit a snapshot when the upstream turn fails', async () => {
    const harness = makeHarness([ANTHROPIC_MODEL], () => {
      throw new Error('upstream exploded');
    });
    const sid = 'nc_failed_turn';
    await expect(
      processChat(harness, chatTurn([{ role: 'user', content: 'hello' }], 'p/anthropic'), sid),
    ).rejects.toThrow();
    expect(harness.orchestrator.getNativeChainStore().read({
      principalHash: PRINCIPAL_HASH,
      sessionId: sid,
      scopeId: scopeIdFor(harness, ANTHROPIC_MODEL),
    }).snapshot).toBeNull();
  });
});

describe('native-chain core protocol matrix', () => {
  const wires: CoreWire[] = CORE_WIRES;
  const targets: TargetWire[] = CORE_WIRES;

  for (const inbound of wires) {
    for (const target of targets) {
      it(`${inbound} -> ${target}`, async () => {
        const harness = makeHarness(CORE_WIRES.map((wire) => TARGET_MODELS[wire]), (request, call) =>
          wireReply(targetWireOf(request.model), call));
        const model = TARGET_MODELS[target];
        const sid = `nc_matrix_${inbound}_${target}`.replace(/\W+/g, '_');
        const first = await harness.orchestrator.process(
          wireTurn(inbound, model.id, [{ role: 'user', text: 'hello' }]),
          { wire: inbound, headers: { 'x-session-id': sid } },
        );

        if (inbound === target) {
          expect(first.nativeChain).toBeUndefined();
          expect(harness.orchestrator.getNativeChainStore().read({
            principalHash: PRINCIPAL_HASH,
            sessionId: sid,
            scopeId: scopeIdFor(harness, model),
          }).snapshot).toBeNull();
          return;
        }

        expect(first.nativeChain).toMatchObject({
          outcome: 'initialized',
          protocol: target,
          committed: true,
        });
        const firstSnapshot = harness.orchestrator.getNativeChainStore().read({
          principalHash: PRINCIPAL_HASH,
          sessionId: sid,
          scopeId: scopeIdFor(harness, model),
        }).snapshot;
        expect(firstSnapshot?.nodes.length).toBe(2);
        const firstSnapshotJson = JSON.stringify(firstSnapshot);
        if (target === 'anthropic-messages') {
          expect(firstSnapshotJson).toContain('sig-ant-1');
          expect(firstSnapshotJson).not.toContain('enc-resp-1');
        } else if (target === 'openai-responses') {
          expect(firstSnapshotJson).toContain('enc-resp-1');
          expect(firstSnapshotJson).not.toContain('sig-ant-1');
        } else if (target === 'google-gemini') {
          expect(firstSnapshotJson).toContain('sig-gem-1');
          expect(firstSnapshotJson).toContain('msg-sig-gem-1');
          expect(firstSnapshotJson).not.toContain('sig-ant-1');
          expect(firstSnapshotJson).not.toContain('enc-resp-1');
        }

        const second = await harness.orchestrator.process(
          wireTurn(inbound, model.id, [
            { role: 'user', text: 'hello' },
            { role: 'assistant', text: 'answer 1' },
            { role: 'user', text: 'follow up' },
          ], wireReply(target, 1)),
          { wire: inbound, headers: { 'x-session-id': sid } },
        );
        expect(second.nativeChain).toMatchObject({
          outcome: 'attached',
          protocol: target,
          committed: true,
        });
        const upstream = harness.seen[1]!.input;
        if (target === 'anthropic-messages') {
          expect(second.nativeChain?.restoredItems).toBeGreaterThan(0);
          const restored = upstream.find((item) => item.type === 'reasoning');
          expect(restored?.type === 'reasoning' ? restored.signature : undefined).toBe('sig-ant-1');
          expect(restored?.type === 'reasoning' ? restored.issuer : undefined).toBe('anthropic');
        } else if (target === 'openai-responses') {
          expect(second.nativeChain?.restoredItems).toBeGreaterThan(0);
          const restored = upstream.find((item) => item.type === 'reasoning');
          expect(restored?.type === 'reasoning' ? restored.encrypted : undefined).toBe('enc-resp-1');
          expect(restored?.type === 'reasoning' ? restored.issuer : undefined).toBe('openai');
        } else if (target === 'google-gemini') {
          expect(second.nativeChain?.restoredItems).toBeGreaterThan(0);
          const restored = upstream.find((item) => item.type === 'reasoning');
          expect(restored?.type === 'reasoning' ? restored.signature : undefined).toBe('sig-gem-1');
          expect(restored?.type === 'reasoning' ? restored.issuer : undefined).toBe('google');
          const assistant = upstream.find((item) => item.type === 'message' && item.role === 'assistant');
          expect(assistant?.type === 'message'
            ? assistant.content[0]?.type === 'text' ? assistant.content[0].signature : undefined
            : undefined).toBe('msg-sig-gem-1');
          const payload = canonicalToGooglePayload(harness.seen[1]!, model);
          const payloadJson = JSON.stringify(payload);
          expect(payloadJson).toContain('sig-gem-1');
          expect(payloadJson).toContain('msg-sig-gem-1');
        } else {
          expect(upstream.some((item) =>
            item.type === 'message' && item.role === 'assistant'
            && item.content.some((part) => part.type === 'text' && part.text === 'answer 1'))).toBe(true);
        }
        const secondSnapshot = harness.orchestrator.getNativeChainStore().read({
          principalHash: PRINCIPAL_HASH,
          sessionId: sid,
          scopeId: scopeIdFor(harness, model),
        }).snapshot;
        expect(secondSnapshot?.nodes.length).toBe(4);
        const secondSnapshotJson = JSON.stringify(secondSnapshot);
        if (target === 'anthropic-messages') expect(secondSnapshotJson).toContain('sig-ant-2');
        if (target === 'openai-responses') expect(secondSnapshotJson).toContain('enc-resp-2');
        if (target === 'google-gemini') {
          expect(secondSnapshotJson).toContain('sig-gem-2');
          expect(secondSnapshotJson).toContain('msg-sig-gem-2');
        }
      });
    }
  }
});

describe('native-chain Responses reasoning summary projection', () => {
  function summaryReply(): CanonicalResponse {
    return responseIR('answer 1', {
      id: 'resp_summary_1',
      model: 'responses-upstream',
      output: [
        {
          type: 'reasoning',
          id: 'rs_summary',
          status: 'completed',
          summary: ['responses summary'],
          encrypted: 'enc-summary',
          issuer: 'openai',
        },
        { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'answer 1' }] },
      ],
    });
  }

  for (const inbound of ['openai-chat', 'anthropic-messages', 'google-gemini'] as const) {
    it(`projects and restores summary reasoning for ${inbound} inbound`, async () => {
      const harness = makeHarness([RESPONSES_MODEL], () => summaryReply());
      const sid = `nc_summary_${inbound.replace(/-/g, '_')}`;
      const first = await harness.orchestrator.process(
        wireTurn(inbound, RESPONSES_MODEL.id, [{ role: 'user', text: 'hello' }]),
        { wire: inbound, headers: { 'x-session-id': sid } },
      );
      expect(first.nativeChain).toMatchObject({
        outcome: 'initialized',
        protocol: 'openai-responses',
        committed: true,
      });

      const second = await harness.orchestrator.process(
        wireTurn(inbound, RESPONSES_MODEL.id, [
          { role: 'user', text: 'hello' },
          { role: 'assistant', text: 'answer 1' },
          { role: 'user', text: 'follow up' },
        ], summaryReply()),
        { wire: inbound, headers: { 'x-session-id': sid } },
      );
      expect(second.nativeChain).toMatchObject({
        outcome: 'attached',
        protocol: 'openai-responses',
        committed: true,
      });
      expect(second.nativeChain?.restoredItems).toBeGreaterThan(0);
      const restored = harness.seen[1]!.input.find((item) => item.type === 'reasoning');
      expect(restored?.type === 'reasoning' ? restored.encrypted : undefined).toBe('enc-summary');
      expect(restored?.type === 'reasoning' ? restored.issuer : undefined).toBe('openai');
      expect(restored?.type === 'reasoning' ? restored.summary : undefined).toEqual(['responses summary']);
      expect(restored?.type === 'reasoning' ? restored.text : undefined).toBeUndefined();
    });
  }
});

describe('native-chain Gemini signature boundaries', () => {
  function geminiSignedTurn(model: string) {
    return googleRequestToIR({
      model,
      contents: [
        { role: 'user', parts: [{ text: 'hello' }] },
        {
          role: 'model',
          parts: [
            { text: 'thinking in', thought: true, thoughtSignature: 'client-gem-sig-1' },
            { text: 'answer in', thoughtSignature: 'client-gem-sig-2' },
          ],
        },
        { role: 'user', parts: [{ text: 'middle' }] },
      ],
    });
  }

  it('keeps Gemini thought and part signatures on same-protocol traffic', async () => {
    const harness = makeHarness([GEMINI_MODEL], (_request, call) => wireReply('google-gemini', call));
    const sid = 'nc_gemini_same_sig';
    const result = await harness.orchestrator.process(
      geminiSignedTurn(GEMINI_MODEL.id),
      { wire: 'google-gemini', headers: { 'x-session-id': sid } },
    );
    expect(result.nativeChain).toBeUndefined();
    expect(harness.orchestrator.getNativeChainStore().read({
      principalHash: PRINCIPAL_HASH,
      sessionId: sid,
      scopeId: scopeIdFor(harness, GEMINI_MODEL),
    }).snapshot).toBeNull();
    const payloadJson = JSON.stringify(canonicalToGooglePayload(harness.seen[0]!, GEMINI_MODEL));
    expect(payloadJson).toContain('client-gem-sig-1');
    expect(payloadJson).toContain('client-gem-sig-2');
  });

  for (const target of ['openai-chat', 'anthropic-messages', 'openai-responses'] as TargetWire[]) {
    it(`strips inbound Gemini signatures before ${target} while storing target-native state`, async () => {
      const targetModel = TARGET_MODELS[target];
      const harness = makeHarness([targetModel], (_request, call) => wireReply(target, call));
      const sid = `nc_gemini_foreign_${target}`.replace(/\W+/g, '_');
      const result = await harness.orchestrator.process(
        geminiSignedTurn(targetModel.id),
        { wire: 'google-gemini', headers: { 'x-session-id': sid } },
      );
      expect(result.nativeChain).toMatchObject({ outcome: 'initialized', protocol: target, committed: true });
      const upstreamJson = JSON.stringify(harness.seen[0]);
      expect(upstreamJson).not.toContain('client-gem-sig-1');
      expect(upstreamJson).not.toContain('client-gem-sig-2');
      const snapshot = harness.orchestrator.getNativeChainStore().read({
        principalHash: PRINCIPAL_HASH,
        sessionId: sid,
        scopeId: scopeIdFor(harness, targetModel),
      }).snapshot;
      const snapshotJson = JSON.stringify(snapshot);
      const nativeJson = JSON.stringify(snapshot?.nodes.flatMap((node) => node.native) ?? []);
      expect(nativeJson).not.toContain('client-gem-sig-1');
      expect(nativeJson).not.toContain('client-gem-sig-2');
      expect(snapshotJson).toContain('client-gem-sig-1');
      if (target === 'anthropic-messages') expect(nativeJson).toContain('sig-ant-1');
      if (target === 'openai-responses') expect(nativeJson).toContain('enc-resp-1');
      if (target === 'openai-chat') expect(nativeJson).toContain('answer 1');

      const second = await harness.orchestrator.process(
        googleRequestToIR({
          model: targetModel.id,
          contents: [
            { role: 'user', parts: [{ text: 'hello' }] },
            {
              role: 'model',
              parts: [
                { text: 'thinking in', thought: true, thoughtSignature: 'client-gem-sig-1' },
                { text: 'answer in', thoughtSignature: 'client-gem-sig-2' },
              ],
            },
            { role: 'user', parts: [{ text: 'middle' }] },
            { role: 'model', parts: geminiResponseParts(wireReply(target, 1), targetModel.id) },
            { role: 'user', parts: [{ text: 'follow up' }] },
          ],
        }),
        { wire: 'google-gemini', headers: { 'x-session-id': sid } },
      );
      expect(second.nativeChain).toMatchObject({ outcome: 'attached', protocol: target, committed: true });
      const secondUpstreamJson = JSON.stringify(harness.seen[1]);
      expect(secondUpstreamJson).not.toContain('client-gem-sig-1');
      expect(secondUpstreamJson).not.toContain('client-gem-sig-2');
      if (target === 'anthropic-messages') expect(secondUpstreamJson).toContain('sig-ant-1');
      if (target === 'openai-responses') expect(secondUpstreamJson).toContain('enc-resp-1');
      if (target === 'openai-chat') expect(secondUpstreamJson).toContain('follow up');
    });
  }
});

describe('native-chain tool-call protocol matrix', () => {
  const wires: CoreWire[] = CORE_WIRES;
  const targets: TargetWire[] = CORE_WIRES;

  for (const inbound of wires) {
    for (const target of targets) {
      it(`${inbound} -> ${target} preserves tool history`, async () => {
        const harness = makeHarness(CORE_WIRES.map((wire) => TARGET_MODELS[wire]), (request, call) =>
          wireToolReply(targetWireOf(request.model), call));
        const model = TARGET_MODELS[target];
        const sid = `nc_tool_matrix_${inbound}_${target}`.replace(/\W+/g, '_');
        const first = await harness.orchestrator.process(
          wireTurn(inbound, model.id, [{ role: 'user', text: 'read the file' }]),
          { wire: inbound, headers: { 'x-session-id': sid } },
        );

        if (inbound === target) {
          expect(first.nativeChain).toBeUndefined();
          return;
        }
        expect(first.nativeChain).toMatchObject({
          outcome: 'initialized',
          protocol: target,
          committed: true,
        });

        const second = await harness.orchestrator.process(
          wireToolTurn(inbound, model.id, wireToolReply(target, 1)),
          { wire: inbound, headers: { 'x-session-id': sid } },
        );
        expect(second.nativeChain).toMatchObject({
          outcome: 'attached',
          protocol: target,
          committed: true,
        });
        const upstream = harness.seen[1]!.input;
        const upstreamCall = upstream.find((item) => item.type === 'tool_call');
        const upstreamResult = upstream.find((item) => item.type === 'tool_result');
        expect(upstreamCall).toBeDefined();
        expect(upstreamResult).toBeDefined();
        const callId = upstreamCall?.type === 'tool_call' ? upstreamCall.callId : undefined;
        expect(callId).toBeTruthy();
        expect(upstreamResult?.type === 'tool_result' ? upstreamResult.callId : undefined).toBe(callId);
        if (inbound !== 'google-gemini') expect(callId).toBe('call_1');
        if (target === 'anthropic-messages') {
          expect(second.nativeChain?.restoredItems).toBeGreaterThan(0);
          const reasoning = upstream.find((item) => item.type === 'reasoning');
          expect(reasoning?.type === 'reasoning' ? reasoning.signature : undefined).toBe('sig-tool-1');
        } else if (target === 'openai-responses') {
          expect(second.nativeChain?.restoredItems).toBeGreaterThan(0);
          const reasoning = upstream.find((item) => item.type === 'reasoning');
          expect(reasoning?.type === 'reasoning' ? reasoning.encrypted : undefined).toBe('enc-tool-1');
        } else if (target === 'google-gemini') {
          expect(second.nativeChain?.restoredItems).toBeGreaterThan(0);
          const reasoning = upstream.find((item) => item.type === 'reasoning');
          expect(reasoning?.type === 'reasoning' ? reasoning.signature : undefined).toBe('sig-tool-gem-1');
          expect(reasoning?.type === 'reasoning' ? reasoning.issuer : undefined).toBe('google');
          const toolCall = upstream.find((item) => item.type === 'tool_call' && item.callId === 'call_1');
          expect(toolCall?.type === 'tool_call' ? toolCall.signature : undefined).toBe('tool-sig-gem-1');
          expect(toolCall?.type === 'tool_call' ? toolCall.issuer : undefined).toBe('google');
          const payloadJson = JSON.stringify(canonicalToGooglePayload(harness.seen[1]!, model));
          expect(payloadJson).toContain('sig-tool-gem-1');
          expect(payloadJson).toContain('tool-sig-gem-1');
        }
        const snapshot = harness.orchestrator.getNativeChainStore().read({
          principalHash: PRINCIPAL_HASH,
          sessionId: sid,
          scopeId: scopeIdFor(harness, model),
        }).snapshot;
        expect(snapshot?.nodes.length).toBe(4);
        if (target === 'google-gemini') {
          const snapshotJson = JSON.stringify(snapshot);
          expect(snapshotJson).toContain('sig-tool-gem-2');
          expect(snapshotJson).toContain('tool-sig-gem-2');
        }
      });
    }
  }
});

describe('native-chain instruction compatibility matrix', () => {
  for (const inbound of CORE_WIRES) {
    for (const target of CORE_WIRES) {
      it(`${inbound} -> ${target} keeps fresh instructions outside the snapshot`, async () => {
        const harness = makeHarness(CORE_WIRES.map((wire) => TARGET_MODELS[wire]), (request, call) =>
          wireReply(targetWireOf(request.model), call));
        const model = TARGET_MODELS[target];
        const sid = `nc_instr_${inbound}_${target}`.replace(/\W+/g, '_');
        const first = await harness.orchestrator.process(
          wireSystemTurn(inbound, model.id, 'system rule v1', [{ role: 'user', text: 'hello' }]),
          { wire: inbound, headers: { 'x-session-id': sid } },
        );
        expect(upstreamSystemText(harness.seen[0]!)).toContain('system rule v1');
        if (inbound === target) {
          expect(first.nativeChain).toBeUndefined();
        } else {
          expect(first.nativeChain).toMatchObject({ outcome: 'initialized', protocol: target, committed: true });
        }
        const snapshotBefore = harness.orchestrator.getNativeChainStore().read({
          principalHash: PRINCIPAL_HASH,
          sessionId: sid,
          scopeId: scopeIdFor(harness, model),
        }).snapshot;
        expect(JSON.stringify(snapshotBefore ?? null)).not.toContain('system rule');

        const second = await harness.orchestrator.process(
          wireSystemTurn(inbound, model.id, 'system rule v2', [
            { role: 'user', text: 'hello' },
            { role: 'assistant', text: 'answer 1' },
            { role: 'user', text: 'follow up' },
          ], wireReply(target, 1)),
          { wire: inbound, headers: { 'x-session-id': sid } },
        );
        if (inbound === target) {
          expect(second.nativeChain).toBeUndefined();
        } else {
          expect(second.nativeChain).toMatchObject({ outcome: 'attached', protocol: target, committed: true });
        }
        const secondSystem = upstreamSystemText(harness.seen[1]!);
        expect(secondSystem).toContain('system rule v2');
        expect(secondSystem).not.toContain('system rule v1');
        const snapshotAfter = harness.orchestrator.getNativeChainStore().read({
          principalHash: PRINCIPAL_HASH,
          sessionId: sid,
          scopeId: scopeIdFor(harness, model),
        }).snapshot;
        expect(JSON.stringify(snapshotAfter ?? null)).not.toContain('system rule');
      });
    }
  }
});

describe('native-chain tool definition compatibility matrix', () => {
  for (const inbound of CORE_WIRES) {
    for (const target of CORE_WIRES) {
      it(`${inbound} -> ${target} preserves tool definitions and choice`, async () => {
        const harness = makeHarness(CORE_WIRES.map((wire) => TARGET_MODELS[wire]), (request, call) =>
          wireReply(targetWireOf(request.model), call));
        const model = TARGET_MODELS[target];
        const sid = `nc_tool_def_${inbound}_${target}`.replace(/\W+/g, '_');
        const first = await harness.orchestrator.process(
          wireToolsTurn(inbound, model.id, [{ role: 'user', text: 'use tool' }]),
          { wire: inbound, headers: { 'x-session-id': sid } },
        );
        if (inbound === target) {
          expect(first.nativeChain).toBeUndefined();
        } else {
          expect(first.nativeChain).toMatchObject({ outcome: 'initialized', protocol: target, committed: true });
        }
        const firstUpstream = harness.seen[0]!;
        expect(firstUpstream.tools).toHaveLength(1);
        expect(firstUpstream.tools?.[0]).toMatchObject({
          type: 'function',
          function: {
            name: 'Read',
            description: 'Read a file',
            parameters: TOOL_SCHEMA,
          },
        });
        expect(firstUpstream.toolChoice).toEqual({ type: 'required' });

        const second = await harness.orchestrator.process(
          wireToolsTurn(inbound, model.id, [
            { role: 'user', text: 'use tool' },
            { role: 'assistant', text: 'answer 1' },
            { role: 'user', text: 'use it again' },
          ], wireReply(target, 1)),
          { wire: inbound, headers: { 'x-session-id': sid } },
        );
        if (inbound === target) {
          expect(second.nativeChain).toBeUndefined();
        } else {
          expect(second.nativeChain).toMatchObject({ outcome: 'attached', protocol: target, committed: true });
        }
        const secondUpstream = harness.seen[1]!;
        expect(secondUpstream.tools).toHaveLength(1);
        expect(secondUpstream.tools?.[0]).toMatchObject({
          type: 'function',
          function: {
            name: 'Read',
            description: 'Read a file',
            parameters: TOOL_SCHEMA,
          },
        });
        expect(secondUpstream.toolChoice).toEqual({ type: 'required' });
        expect(upstreamSystemText(secondUpstream)).toContain('use tools when needed');
      });
    }
  }
});

const LONG_TOOL_OUTPUT = Array.from({ length: 160 }, (_, index) =>
  `src/mod${index % 4}.ts:${index + 1}:const value${index} = ${index};`).join('\n');

describe('native-chain compression compatibility matrix', () => {
  const CAVEMAN_FIRST_LINE = CAVEMAN_PROMPTS.full.split('\n')[0]!;

  for (const inbound of CORE_WIRES) {
    for (const target of CORE_WIRES) {
      it(`${inbound} -> ${target} keeps rtk and caveman out of the frozen snapshot`, async () => {
        const harness = makeHarness(
          CORE_WIRES.map((wire) => TARGET_MODELS[wire]),
          (request, call) => wireToolReply(targetWireOf(request.model), call),
          { compression: { rtk: { enabled: true }, caveman: { enabled: true, level: 'full' } } },
        );
        const model = TARGET_MODELS[target];
        const sid = `nc_compress_${inbound}_${target}`.replace(/\W+/g, '_');
        const first = await harness.orchestrator.process(
          wireTurn(inbound, model.id, [{ role: 'user', text: 'read the file' }]),
          { wire: inbound, headers: { 'x-session-id': sid } },
        );
        if (inbound === target) {
          expect(first.nativeChain).toBeUndefined();
        } else {
          expect(first.nativeChain).toMatchObject({ outcome: 'initialized', protocol: target, committed: true });
        }

        const second = await harness.orchestrator.process(
          wireToolTurn(inbound, model.id, wireToolReply(target, 1), LONG_TOOL_OUTPUT),
          { wire: inbound, headers: { 'x-session-id': sid } },
        );
        if (inbound === target) {
          expect(second.nativeChain).toBeUndefined();
          const snapshot = harness.orchestrator.getNativeChainStore().read({
            principalHash: PRINCIPAL_HASH,
            sessionId: sid,
            scopeId: scopeIdFor(harness, model),
          }).snapshot;
          expect(snapshot).toBeNull();
          return;
        }
        expect(second.nativeChain).toMatchObject({ outcome: 'attached', protocol: target, committed: true });
        const upstream = harness.seen[1]!;
        const toolResult = upstream.input.find((item) => item.type === 'tool_result');
        expect(toolResult?.type === 'tool_result' ? toolResult.content[0]?.type : undefined).toBe('text');
        const compressedText = toolResult?.type === 'tool_result' && toolResult.content[0]?.type === 'text'
          ? toolResult.content[0].text
          : '';
        expect(compressedText).toContain('[token-saver: grep-hits');
        expect(upstreamSystemText(upstream)).toContain(CAVEMAN_FIRST_LINE);

        if (target === 'anthropic-messages') {
          const reasoning = upstream.input.find((item) => item.type === 'reasoning');
          expect(reasoning?.type === 'reasoning' ? reasoning.signature : undefined).toBe('sig-tool-1');
        } else if (target === 'openai-responses') {
          const reasoning = upstream.input.find((item) => item.type === 'reasoning');
          expect(reasoning?.type === 'reasoning' ? reasoning.encrypted : undefined).toBe('enc-tool-1');
        } else if (target === 'google-gemini') {
          const reasoning = upstream.input.find((item) => item.type === 'reasoning');
          expect(reasoning?.type === 'reasoning' ? reasoning.signature : undefined).toBe('sig-tool-gem-1');
          const toolCall = upstream.input.find((item) => item.type === 'tool_call');
          expect(toolCall?.type === 'tool_call' ? toolCall.signature : undefined).toBe('tool-sig-gem-1');
        }

        const snapshot = harness.orchestrator.getNativeChainStore().read({
          principalHash: PRINCIPAL_HASH,
          sessionId: sid,
          scopeId: scopeIdFor(harness, model),
        }).snapshot;
        const snapshotJson = JSON.stringify(snapshot ?? null);
        expect(snapshotJson).toContain('src/mod0.ts:1:const value0 = 0;');
        expect(snapshotJson).not.toContain('[token-saver:');
        expect(snapshotJson).not.toContain(CAVEMAN_FIRST_LINE);
      });
    }
  }
});

describe('native-chain headroom session identity', () => {
  it('keeps the headroom session stable across turns and rotates when the conversation root changes', async () => {
    const sessionKeys: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (req.method !== 'POST' || !url.pathname.endsWith('/v1/compress')) {
          return new Response('not found', { status: 404 });
        }
        const body = await req.json() as { messages?: Array<Record<string, unknown>>; config?: { session_id?: string } };
        sessionKeys.push(body.config?.session_id ?? '');
        return Response.json({ messages: body.messages ?? [] });
      },
    });
    try {
      const compression = {
        headroom: { enabled: true, url: `http://127.0.0.1:${server.port}`, timeoutMs: 1000 },
      };
      const target = 'anthropic-messages' as const;
      const model = TARGET_MODELS[target];
      const harness = makeHarness(
        CORE_WIRES.map((wire) => TARGET_MODELS[wire]),
        (request, call) => wireReply(targetWireOf(request.model), call),
        { compression },
      );
      const sid = 'nc_headroom_epoch_stable';
      const turn = (turns: Array<{ role: 'user' | 'assistant'; text: string }>) =>
        harness.orchestrator.process(wireTurn('openai-chat', model.id, turns), {
          wire: 'openai-chat',
          headers: { 'x-session-id': sid },
        });
      const baseTurns = [
        { role: 'user' as const, text: 'root user turn' },
        { role: 'assistant' as const, text: 'first reply' },
        { role: 'user' as const, text: 'second user turn' },
        { role: 'assistant' as const, text: 'second reply' },
        { role: 'user' as const, text: 'third user turn' },
      ];
      await turn(baseTurns);
      await turn([
        ...baseTurns,
        { role: 'assistant', text: 'third reply' },
        { role: 'user', text: 'fourth user turn' },
      ]);
      await turn([
        { role: 'user', text: 'compacted summary root' },
        { role: 'assistant', text: 'first reply' },
        { role: 'user', text: 'second user turn' },
        { role: 'assistant', text: 'second reply' },
        { role: 'user', text: 'third user turn' },
      ]);
      expect(sessionKeys).toHaveLength(3);
      expect(sessionKeys[0]).toMatch(/^[0-9a-f]{64}$/);
      expect(sessionKeys[1]).toBe(sessionKeys[0]);
      expect(sessionKeys[2]).not.toBe(sessionKeys[0]);
    } finally {
      server.stop(true);
    }
  });

  it('hashes session, scope, config and epoch and leaves the frozen client chain intact', async () => {
    const pairs: Array<[CoreWire, TargetWire]> = [
      ['openai-chat', 'anthropic-messages'],
      ['google-gemini', 'openai-responses'],
    ];
    for (const [inbound, target] of pairs) {
      const requests: Array<Record<string, any>> = [];
      const server = Bun.serve({
        port: 0,
        fetch: async (req) => {
          const url = new URL(req.url);
          if (req.method !== 'POST' || !url.pathname.endsWith('/v1/compress')) {
            return new Response('not found', { status: 404 });
          }
          const body = await req.json() as { messages?: Array<Record<string, unknown>> };
          requests.push(body as Record<string, any>);
          const messages = (body.messages ?? []).map((message, index) => {
            if (index !== 0 || typeof message.content !== 'string') return message;
            return { ...message, content: `[HR] ${message.content}` };
          });
          return Response.json({
            messages,
            tokens_before: 10,
            tokens_after: 8,
            tokens_saved: 2,
            compression_ratio: 0.8,
          });
        },
      });
      try {
        const compression = {
          headroom: { enabled: true, url: `http://127.0.0.1:${server.port}`, timeoutMs: 1000 },
        };
        const model = TARGET_MODELS[target];
        const harness = makeHarness(
          CORE_WIRES.map((wire) => TARGET_MODELS[wire]),
          (request, call) => wireReply(targetWireOf(request.model), call),
          { compression },
        );
        const sid = `nc_headroom_${inbound}_${target}`.replace(/\W+/g, '_');
        const request = wireTurn(inbound, model.id, [
          { role: 'user', text: 'first user turn' },
          { role: 'assistant', text: 'first assistant turn' },
          { role: 'user', text: 'second user turn' },
          { role: 'assistant', text: 'second assistant turn' },
          { role: 'user', text: 'third user turn' },
        ]);
        const result = await harness.orchestrator.process(request, {
          wire: inbound,
          headers: { 'x-session-id': sid },
        });
        expect(result.nativeChain).toMatchObject({ outcome: 'initialized', protocol: target, committed: true });
        expect(requests).toHaveLength(1);
        const sentSessionKey = requests[0]?.config?.session_id;
        expect(typeof sentSessionKey).toBe('string');
        expect(sentSessionKey).toMatch(/^[0-9a-f]{64}$/);
        expect(JSON.stringify(requests[0])).not.toContain(sid);
        const configFingerprint = sha256Hex(nativeChainCanonicalJson(compression));
        const epoch = SessionManager.epochIdentityDigest(SessionManager.serializeEpochInput(request.input)) ?? '';
        const expectedKey = sha256Hex(nativeChainCanonicalJson({
          principalHash: PRINCIPAL_HASH,
          sessionId: sid,
          scopeId: scopeIdFor(harness, model),
          compressionConfigFingerprint: configFingerprint,
          epoch,
        }));
        expect(sentSessionKey).toBe(expectedKey);

        const upstreamFirstUser = harness.seen[0]!.input.find((item) =>
          item.type === 'message' && item.role === 'user');
        const upstreamText = upstreamFirstUser?.type === 'message' && upstreamFirstUser.content[0]?.type === 'text'
          ? upstreamFirstUser.content[0].text
          : '';
        expect(upstreamText).toContain('[HR] first user turn');
        const snapshot = harness.orchestrator.getNativeChainStore().read({
          principalHash: PRINCIPAL_HASH,
          sessionId: sid,
          scopeId: scopeIdFor(harness, model),
        }).snapshot;
        const snapshotJson = JSON.stringify(snapshot ?? null);
        expect(snapshotJson).toContain('first user turn');
        expect(snapshotJson).not.toContain('[HR]');
      } finally {
        server.stop(true);
      }
    }
  });
});

describe('native-chain retention, Responses controls and candidate pipeline', () => {
  it('disables native-chain work for retention, previous response, context management, compaction, store false and helpers', async () => {
    const cases: Array<{
      name: string;
      input: CanonicalRequest;
      context?: Record<string, unknown>;
      wire?: 'openai-chat' | 'openai-responses';
      model?: ModelRegistration;
      expectedReason: string;
    }> = [
      {
        name: 'retention false',
        input: { model: 'p/anthropic', stream: false, input: [user('hello')] },
        context: { nativeChain: { retention: false } },
        expectedReason: 'store_false',
      },
      {
        name: 'context previousResponseId',
        input: { model: 'p/anthropic', stream: false, input: [user('hello')] },
        context: { nativeChain: { previousResponseId: true } },
        expectedReason: 'previous_response_id',
      },
      {
        name: 'canonical next response id',
        input: { model: 'p/anthropic', stream: false, input: [user('hello')], previousResponseId: 'resp_prev' },
        wire: 'openai-responses',
        expectedReason: 'previous_response_id',
      },
      {
        name: 'store false',
        input: { model: 'p/anthropic', stream: false, input: [user('hello')], store: false },
        wire: 'openai-responses',
        expectedReason: 'store_false',
      },
      {
        name: 'context management',
        input: {
          model: 'p/anthropic',
          stream: false,
          input: [user('hello')],
          contextManagement: [{ type: 'compaction' }],
        },
        wire: 'openai-responses',
        expectedReason: 'context_management',
      },
      {
        name: 'compaction request',
        input: {
          model: 'p/responses',
          stream: false,
          input: [
            user('hello'),
            {
              type: 'extension',
              protocol: 'openai-responses',
              payload: { type: 'compaction_trigger', last: true },
            } as CanonicalRequest['input'][number],
          ],
        },
        wire: 'openai-chat',
        model: RESPONSES_MODEL,
        expectedReason: 'compaction_request',
      },
      {
        name: 'helper request',
        input: { model: 'p/anthropic', stream: false, input: [user('hello')] },
        context: { headers: { 'x-ocr-purpose': 'title', 'x-ocr-client': 'OmniCellRouter-Playground/0.9.0' } },
        expectedReason: 'helper_request',
      },
    ];

    for (const entry of cases) {
      const model = entry.model ?? ANTHROPIC_MODEL;
      const harness = makeHarness([model], (_request, call) => signedReply(call));
      const sid = `nc_disabled_${entry.name.replace(/\W+/g, '_')}`;
      const headers = { 'x-session-id': sid, ...(entry.context?.headers as Record<string, string> | undefined) };
      const result = await harness.orchestrator.process(entry.input, {
        wire: entry.wire ?? 'openai-chat',
        headers,
        ...(entry.context?.nativeChain ? { nativeChain: entry.context.nativeChain } : {}),
      });
      expect(result.nativeChain).toMatchObject({
        outcome: 'disabled',
        reason: entry.expectedReason,
      });
      expect(result.nativeChain?.committed).toBeUndefined();
      expect(harness.orchestrator.getNativeChainStore().read({
        principalHash: PRINCIPAL_HASH,
        sessionId: sid,
        scopeId: scopeIdFor(harness, model),
      }).snapshot).toBeNull();
    }
  });

  it('adds reasoning.encrypted_content include for a Responses target with an allowed native plan', async () => {
    const harness = makeHarness([RESPONSES_MODEL], (_request, call) => {
      const output: OutputItem[] = [
        { type: 'reasoning', text: 'encrypted think', encrypted: `enc-${call}`, issuer: 'openai' },
        { type: 'message', role: 'assistant', content: [{ type: 'text', text: `answer ${call}` }] },
      ];
      return responseIR(`answer ${call}`, { id: `resp_${call}`, model: 'responses-upstream', output });
    });
    const sid = 'nc_responses_include';
    const result = await processChat(
      harness,
      chatTurn([{ role: 'user', content: 'hello' }], 'p/responses'),
      sid,
    );
    expect(result.nativeChain).toMatchObject({ outcome: 'initialized', protocol: 'openai-responses', committed: true });
    const sent = harness.seen[0]!;
    expect(sent.include).toContain('reasoning.encrypted_content');
  });

  it('does not add the Responses include when the native plan is disabled', async () => {
    const harness = makeHarness([RESPONSES_MODEL], (_request, call) => signedReply(call));
    const sid = 'nc_responses_include_disabled';
    const result = await processChat(
      harness,
      chatTurn([{ role: 'user', content: 'hello' }], 'p/responses'),
      sid,
      { nativeChain: { retention: false } },
    );
    expect(result.nativeChain).toMatchObject({ outcome: 'disabled', reason: 'store_false' });
    expect(harness.seen[0]?.include).toBeUndefined();
  });

  it('strips Responses-only controls before a non-Responses candidate and never sends include', async () => {
    const harness = makeHarness([ANTHROPIC_MODEL], (_request, call) => signedReply(call));
    const sid = 'nc_responses_to_anthropic';
    const result = await harness.orchestrator.process(
      {
        model: 'p/anthropic',
        stream: false,
        input: [user('hello')],
        store: true,
        include: ['reasoning.encrypted_content'],
      },
      { wire: 'openai-responses', headers: { 'x-session-id': sid } },
    );
    expect(result.nativeChain).toMatchObject({ outcome: 'initialized', protocol: 'anthropic-messages', committed: true });
    const sent = harness.seen[0]!;
    expect(sent.include).toBeUndefined();
    expect(sent.store).toBeUndefined();
  });

  it('keeps synthesized tool-pairing repairs out of the frozen snapshot', async () => {
    const harness = makeHarness([ANTHROPIC_MODEL], (_request, call) => signedReply(call));
    const sid = 'nc_pairing';
    const input: CanonicalRequest = {
      model: 'p/anthropic',
      stream: false,
      input: [
        user('read the file'),
        {
          type: 'tool_call',
          id: 'call_1',
          callId: 'call_1',
          name: 'Read',
          arguments: '{"path":"a.ts"}',
        },
      ],
    };
    await harness.orchestrator.process(input, {
      wire: 'openai-chat',
      headers: { 'x-session-id': sid },
    });
    const upstream = harness.seen[0]!;
    expect(upstream.input.some((item) => item.type === 'tool_result' && item.callId === 'call_1')).toBe(true);
    const snapshot = harness.orchestrator.getNativeChainStore().read({
      principalHash: PRINCIPAL_HASH,
      sessionId: sid,
      scopeId: scopeIdFor(harness, ANTHROPIC_MODEL),
    }).snapshot;
    expect(snapshot).not.toBeNull();
    expect(JSON.stringify(snapshot)).not.toContain('tool_result');
    expect(JSON.stringify(snapshot)).not.toContain(UNANSWERED_TOOL_CONTENT);
  });
});

describe('native-chain terminal ordering at the surface', () => {
  it('suppresses relayed terminal events and emits one terminal frame in streamEnd after afterResult', async () => {
    const ops: Array<{ op: string; arg?: unknown }> = [];
    const order: string[] = [];
    const fakeReq = { __fakeFastifyRequest: true } as unknown as import('fastify').FastifyRequest;
    const transport: TransportContext = {
      method: 'POST',
      url: '/v1/responses',
      headers: { 'user-agent': 'native-chain-test' },
      clientIp: '127.0.0.1',
      access: { kind: 'key', keyName: 'k', policy: undefined, enforce: () => true },
      captureProcessContext: () => ({ fastifyRequest: fakeReq }),
      sendJson: (status) => ops.push({ op: 'sendJson', arg: status }),
      beginSse: (headers) => ops.push({ op: 'beginSse', arg: headers }),
      writeSseChunk: (chunk) => {
        ops.push({ op: 'write', arg: chunk });
        if (String(chunk).includes('response.completed')) order.push('terminal-frame');
      },
      endSse: () => ops.push({ op: 'end' }),
      isClientGone: () => false,
      logError: () => ops.push({ op: 'logError' }),
    };

    const result: ExecutionResult = {
      response: responseIR('hello', {
        id: 'resp_stream',
        model: 'p/responses',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hello' }] }],
      }),
      tierUsed: 'plus',
      modelUsed: 'p/responses',
      decisionSource: 'default',
      fallbackOccurred: false,
      failoverOccurred: false,
      failoverAttempts: 1,
      failoverPath: ['p/responses'],
      inplaceRetries: 0,
      latencyMs: 10,
      sessionId: 'nc_stream',
      requestId: 'trace_nc_stream',
      nativeChain: { outcome: 'attached', protocol: 'anthropic-messages', restoredItems: 1, committed: true },
    };

    const wrappedSurface = {
      ...responsesSurface,
      afterResult: (r: ExecutionResult, state: unknown) => {
        order.push('afterResult');
        return responsesSurface.afterResult?.(r, state);
      },
      streamEnd: (r: ExecutionResult, state: unknown, ctx: Parameters<NonNullable<typeof responsesSurface.streamEnd>>[2]) => {
        order.push('streamEnd');
        return responsesSurface.streamEnd!(r, state, ctx);
      },
    };

    const orchestrator = {
      process: async (_req: CanonicalRequest, _ctx: unknown, relay?: any) => {
        relay.stageRouting({ modelUsed: 'p/responses', tierUsed: 'plus', decisionSource: 'default', requestId: 'trace_nc_stream', sessionId: 'nc_stream' });
        relay.onChunk({ type: 'response.created', id: 'resp_stream', model: 'p/responses', createdAt: 1 });
        relay.onChunk({ type: 'response.output_item.added', index: 0, item: { type: 'message', role: 'assistant', content: [] } });
        relay.onChunk({ type: 'response.content_part.added', index: 0, partIndex: 0, part: { type: 'text', text: '' } });
        relay.onChunk({ type: 'response.output_text.delta', index: 0, partIndex: 0, text: 'hello' });
        relay.onChunk({ type: 'response.output_text.done', index: 0, partIndex: 0, text: 'hello' });
        // The terminal event arrives from upstream but must be held back until streamEnd.
        relay.onChunk({ type: 'response.completed' });
        return result;
      },
    } as unknown as Parameters<typeof runChatSurface>[2];

    await runChatSurface(
      transport,
      wrappedSurface as any,
      orchestrator,
      { model: 'p/responses', input: 'hi', stream: true },
    );

    expect(order).toEqual(['afterResult', 'streamEnd', 'terminal-frame']);
    const frames = ops.filter((op) => op.op === 'write').map((op) => String(op.arg));
    expect(frames.filter((frame) => frame.includes('response.completed'))).toHaveLength(1);
    expect(ops[ops.length - 1]?.op).toBe('end');
  });
});
