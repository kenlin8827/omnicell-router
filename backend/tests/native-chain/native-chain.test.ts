import { describe, expect, it } from 'bun:test';
import {
  attachNativeChain,
  matchVisibleNode,
  materializeNode,
} from '../../src/native-chain/chain.js';
import {
  buildLinks,
  draftFromResponse,
  normalizeVisibleInput,
  opaqueItemCount,
  projectNativeChainToInbound,
  visibleChainsMatch,
  visibleItemEqual,
} from '../../src/native-chain/visible.js';
import { nativeChainEnabled, nativeChainScopeOf } from '../../src/native-chain/scope.js';
import type { NativeChainNode, NativeChainSnapshot } from '../../src/native-chain/types.js';
import type { InputItem, MessageItem, OutputItem, ReasoningItem, ToolCallItem } from '../../src/ir/types.js';
import type { ModelRegistration } from '../../src/config/types.js';
import { canonicalToResponsesPayload } from '../../src/ir/adapters/openai-responses.js';

const user = (text: string): MessageItem => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'text', text }],
});

const assistant = (text: string): MessageItem => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text }],
});

const system = (text: string): MessageItem => ({
  type: 'message',
  role: 'system',
  content: [{ type: 'text', text }],
});

const SIGNED_REASONING: ReasoningItem = {
  type: 'reasoning',
  text: 'private chain of thought',
  signature: 'anthropic-sig',
  issuer: 'anthropic',
};

const SIGNED_TOOL_CALL: ToolCallItem = {
  type: 'tool_call',
  id: 'call_1',
  callId: 'call_1',
  name: 'Read',
  arguments: '{"path":"a.ts"}',
  signature: 'tool-sig',
  issuer: 'anthropic',
};

const UNSIGNED_TOOL_CALL: ToolCallItem = {
  type: 'tool_call',
  id: 'call_1',
  callId: 'call_1',
  name: 'Read',
  arguments: '{"path":"a.ts"}',
};

const scope = nativeChainScopeOf({ protocol: 'anthropic-messages', model: 'p/anthropic' });

function snapshotOf(nodes: NativeChainNode[], trimmed = false): NativeChainSnapshot {
  return {
    v: 1,
    scope,
    principalHash: 'principal-hash',
    sessionHash: 'session-hash',
    nodes,
    trimmed,
    updatedAt: 2,
  };
}

function nodeOf(
  seq: number,
  native: InputItem[],
  visible: InputItem[],
  links = buildLinks(native, visible),
): NativeChainNode {
  return materializeNode({ native, visible, links }, seq, seq);
}

describe('native-chain scope and enablement', () => {
  it('enables snapshots only on cross-protocol core wires (4x4)', () => {
    expect(nativeChainEnabled('openai-chat', 'anthropic-messages')).toBe(true);
    expect(nativeChainEnabled('anthropic-messages', 'openai-chat')).toBe(true);
    expect(nativeChainEnabled('anthropic', 'openai-responses')).toBe(true);
    expect(nativeChainEnabled('openai-chat', 'google-gemini')).toBe(true);
    expect(nativeChainEnabled('anthropic-messages', 'google-gemini')).toBe(true);
    expect(nativeChainEnabled('openai-responses', 'google-gemini')).toBe(true);

    expect(nativeChainEnabled('google-gemini', 'openai-chat')).toBe(true);
    expect(nativeChainEnabled('google-gemini', 'anthropic-messages')).toBe(true);
    expect(nativeChainEnabled('google-gemini', 'openai-responses')).toBe(true);
    expect(nativeChainEnabled('google-gemini', 'google-gemini')).toBe(false);
    expect(nativeChainEnabled('openai-chat', 'openai-chat')).toBe(false);
    expect(nativeChainEnabled('anthropic', 'anthropic-messages')).toBe(false);
    expect(nativeChainEnabled('responses', 'openai-responses')).toBe(false);
    expect(nativeChainEnabled('openai-chat', 'systemone')).toBe(false);
    expect(nativeChainEnabled('openai-chat', 'vendor-plugin-wire')).toBe(false);
    expect(nativeChainEnabled(undefined, 'anthropic-messages')).toBe(false);
  });

  it('derives a stable deployment scope that changes with identity', () => {
    const base = nativeChainScopeOf({
      protocol: 'anthropic-messages',
      model: 'p/m',
      provider: 'p',
      upstreamModel: 'm',
      endpointFingerprint: 'endpoint-a',
      credentialFingerprint: 'cred-a',
      credentialPrefix: 'sk-prefix',
    });
    expect(base.scopeId).toMatch(/^[a-f0-9]{32}$/);
    expect(nativeChainScopeOf({
      protocol: 'anthropic-messages',
      model: 'p/m',
      provider: 'p',
      upstreamModel: 'm',
      endpointFingerprint: 'endpoint-a',
      credentialFingerprint: 'cred-a',
      credentialPrefix: 'sk-prefix',
    })).toEqual(base);

    expect(nativeChainScopeOf({ protocol: 'anthropic-messages', model: 'p/other', provider: 'p' }).scopeId)
      .not.toBe(base.scopeId);
    expect(nativeChainScopeOf({ protocol: 'anthropic-messages', model: 'p/m', provider: 'p', endpointFingerprint: 'endpoint-b' }).scopeId)
      .not.toBe(base.scopeId);
    expect(nativeChainScopeOf({ protocol: 'anthropic-messages', model: 'p/m', provider: 'p', credentialFingerprint: 'cred-b' }).scopeId)
      .not.toBe(base.scopeId);
  });
});

describe('native-chain visible projection and node drafts', () => {
  it('keeps opaque state in the native draft and strips it from the chat-visible projection', () => {
    const output: OutputItem[] = [
      SIGNED_REASONING,
      assistant('answer'),
      SIGNED_TOOL_CALL,
    ];
    const draft = draftFromResponse(output, 'openai-chat', 7)!;
    expect(draft).not.toBeNull();
    expect(draft.native).toEqual(output as unknown as InputItem[]);
    expect(draft.opaqueCount).toBe(2);
    expect(opaqueItemCount(draft.native)).toBe(2);
    const visibleJson = JSON.stringify(draft.visible);
    expect(visibleJson).not.toContain('anthropic-sig');
    expect(visibleJson).not.toContain('tool-sig');
    expect(JSON.stringify(draft.visible)).toContain('answer');
    expect(draft.links).toHaveLength(draft.visible.length);
    expect(JSON.stringify(draft.native)).toContain('anthropic-sig');

    const loopback = projectNativeChainToInbound(output as unknown as InputItem[], 'openai-chat');
    expect(loopback).not.toBeNull();
    expect(JSON.stringify(loopback)).not.toContain('anthropic-sig');
    expect(visibleChainsMatch(loopback!, draft.visible)).toBe(true);
  });

  it('keeps Gemini opaque state in the native draft and drops response-only metadata', () => {
    const output: OutputItem[] = [
      {
        type: 'reasoning',
        text: 'gemini thought',
        signature: 'gemini-reasoning-sig',
        issuer: 'google',
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'answer', signature: 'gemini-part-sig' }],
      },
      {
        type: 'extension',
        protocol: 'google-gemini',
        payload: { type: 'candidate_metadata', groundingMetadata: {} },
      },
    ];
    const draft = draftFromResponse(output, 'openai-chat', 3, 'google-gemini')!;
    expect(draft).not.toBeNull();
    expect(draft.native).toHaveLength(2);
    expect(draft.opaqueCount).toBe(2);
    expect(JSON.stringify(draft.native)).toContain('gemini-reasoning-sig');
    expect(JSON.stringify(draft.native)).toContain('gemini-part-sig');
    expect(JSON.stringify(draft.native)).not.toContain('candidate_metadata');
    const visibleJson = JSON.stringify(draft.visible);
    expect(visibleJson).toContain('answer');
    expect(visibleJson).not.toContain('gemini-reasoning-sig');
    expect(visibleJson).not.toContain('gemini-part-sig');
  });

  it('drops system and developer instructions while normalizing the client-visible chain', () => {
    const developer: MessageItem = { type: 'message', role: 'developer', content: [{ type: 'text', text: 'dev' }] };
    const normalized = normalizeVisibleInput([system('sys'), developer, user('hello')], 'openai-chat');
    expect(normalized).not.toBeNull();
    expect(normalized).toHaveLength(1);
    expect(normalized![0]).toMatchObject({ type: 'message', role: 'user' });
    expect(normalizeVisibleInput([user('hello')], 'google-gemini')).not.toBeNull();
    expect(normalizeVisibleInput([user('hello')], 'systemone')).toBeNull();
  });
  it('folds Responses reasoning summaries when projecting to wires without structured summaries', () => {
    const output: OutputItem[] = [
      {
        type: 'reasoning',
        id: 'rs_1',
        status: 'completed',
        summary: ['summary text'],
        encrypted: 'enc-summary',
        issuer: 'openai',
      },
      assistant('answer'),
    ];
    for (const inbound of ['openai-chat', 'anthropic-messages', 'google-gemini'] as const) {
      const draft = draftFromResponse(output, inbound, 1, 'openai-responses');
      expect(draft).not.toBeNull();
      const visibleReasoning = draft!.visible.find((item) => item.type === 'reasoning');
      expect(visibleReasoning?.type).toBe('reasoning');
      expect(visibleReasoning?.type === 'reasoning' ? visibleReasoning.text : undefined).toBe('summary text');
      expect(JSON.stringify(draft!.visible)).not.toContain('enc-summary');

      const hello = user('hello');
      const loopback = projectNativeChainToInbound(
        [hello as unknown as InputItem, ...output as unknown as InputItem[]],
        inbound,
      );
      expect(loopback).not.toBeNull();
      expect(visibleChainsMatch(loopback!, [hello, ...draft!.visible], { ignoreOpaque: true })).toBe(true);
    }
  });
});

describe('native-chain attach and alignment', () => {
  it('initializes a snapshot from the frozen client chain without altering the candidate', () => {
    const client = [system('sys'), user('hello')];
    const candidate = [system('sys'), user('hello')];
    const result = attachNativeChain({
      inboundWire: 'openai-chat',
      clientInput: client,
      candidateInput: candidate,
      snapshot: null,
      now: 5,
    });
    expect(result.outcome).toBe('initialized');
    expect(result.restoredItems).toBe(0);
    expect(result.committedCandidates).toBe(true);
    expect(result.input).toBe(candidate);
    expect(result.baseNodes).toHaveLength(1);
    expect(result.baseNodes[0]!.native).toEqual([user('hello') as unknown as InputItem]);
  });

  it('attaches native signed reasoning onto a compressed candidate while preserving the candidate content', () => {
    const responseDraft = draftFromResponse([SIGNED_REASONING, assistant('answer')], 'openai-chat', 2)!;
    const node1 = nodeOf(1, [user('hello') as unknown as InputItem], [user('hello') as unknown as InputItem]);
    const node2 = materializeNode(responseDraft, 2, 2);
    const snapshot = snapshotOf([node1, node2]);
    const client = [system('sys'), user('hello'), assistant('answer'), user('next')];
    const candidate = [system('sys'), user('hello'), assistant('compressed answer'), user('next')];

    const result = attachNativeChain({
      inboundWire: 'openai-chat',
      clientInput: client,
      candidateInput: candidate,
      snapshot,
      now: 3,
    });

    expect(result.outcome).toBe('attached');
    expect(result.committedCandidates).toBe(true);
    expect(result.restoredItems).toBeGreaterThanOrEqual(1);
    expect(result.droppedNativeItems).toBe(0);
    const reasoning = result.input.find((item) => item.type === 'reasoning');
    expect(reasoning).toBeDefined();
    expect(reasoning && reasoning.type === 'reasoning' ? reasoning.signature : undefined).toBe('anthropic-sig');
    const assistantOut = result.input.find((item) => item.type === 'message' && item.role === 'assistant');
    expect(assistantOut && assistantOut.type === 'message' && assistantOut.content[0]?.type === 'text'
      ? assistantOut.content[0].text
      : undefined).toBe('compressed answer');
    expect(JSON.stringify(result.baseNodes)).toContain('anthropic-sig');
  });

  it('restores a signed tool call matching the visible tool call structurally', () => {
    const node1 = nodeOf(1, [user('task') as unknown as InputItem], [user('task') as unknown as InputItem]);
    const node2 = nodeOf(
      2,
      [SIGNED_REASONING as unknown as InputItem, SIGNED_TOOL_CALL as unknown as InputItem],
      [UNSIGNED_TOOL_CALL as unknown as InputItem],
      [1],
    );
    const snapshot = snapshotOf([node1, node2]);
    const toolResult: InputItem = {
      type: 'tool_result',
      callId: 'call_1',
      content: [{ type: 'text', text: 'contents' }],
    };
    const client: InputItem[] = [
      user('task'),
      UNSIGNED_TOOL_CALL as unknown as InputItem,
      toolResult,
      user('continue'),
    ];
    const candidate = client.map((item) => structuredClone(item));

    const result = attachNativeChain({
      inboundWire: 'openai-chat',
      clientInput: client,
      candidateInput: candidate,
      snapshot,
      now: 4,
    });

    expect(result.outcome).toBe('attached');
    expect(result.restoredItems).toBeGreaterThanOrEqual(2);
    const toolCall = result.input.find((item) => item.type === 'tool_call');
    expect(toolCall?.type === 'tool_call' ? toolCall.signature : undefined).toBe('tool-sig');
    const reasoning = result.input.find((item) => item.type === 'reasoning');
    expect(reasoning?.type === 'reasoning' ? reasoning.signature : undefined).toBe('anthropic-sig');
  });

  it('restores Responses reasoning summary and encrypted state from folded chat-visible text', () => {
    const output: OutputItem[] = [
      {
        type: 'reasoning',
        id: 'rs_1',
        status: 'completed',
        summary: ['summary text'],
        encrypted: 'enc-summary',
        issuer: 'openai',
      },
      assistant('answer'),
    ];
    const responseDraft = draftFromResponse(output, 'openai-chat', 2, 'openai-responses')!;
    const snapshot = snapshotOf([
      nodeOf(1, [user('hello') as unknown as InputItem], [user('hello') as unknown as InputItem]),
      materializeNode(responseDraft, 2, 2),
    ]);
    const client: InputItem[] = [
      user('hello'),
      { type: 'reasoning', text: 'summary text' },
      assistant('answer'),
      user('next'),
    ];
    const candidate = structuredClone(client);

    const result = attachNativeChain({
      inboundWire: 'openai-chat',
      targetProtocol: 'openai-responses',
      clientInput: client,
      candidateInput: candidate,
      snapshot,
      now: 3,
    });

    expect(result.outcome).toBe('attached');
    expect(result.restoredItems).toBeGreaterThanOrEqual(1);
    const reasoning = result.input.find((item) => item.type === 'reasoning');
    expect(reasoning?.type === 'reasoning' ? reasoning.encrypted : undefined).toBe('enc-summary');
    expect(reasoning?.type === 'reasoning' ? reasoning.issuer : undefined).toBe('openai');
    expect(reasoning?.type === 'reasoning' ? reasoning.summary : undefined).toEqual(['summary text']);
    expect(reasoning?.type === 'reasoning' ? reasoning.text : undefined).toBeUndefined();
  });

  it('restores encrypted Responses reasoning when chat replay reminted tool call ids', () => {
    const output: OutputItem[] = [
      {
        type: 'reasoning',
        id: 'rs_1',
        status: 'completed',
        text: 'call the tool',
        encrypted: 'enc-deepseek',
        issuer: 'openai',
      },
      {
        type: 'tool_call',
        id: 'fc_1',
        callId: 'call_00_upstream',
        name: 'run_command',
        arguments: '{"cmd":"ls"}',
      },
    ];
    const responseDraft = draftFromResponse(output, 'openai-chat', 2, 'openai-responses')!;
    const snapshot = snapshotOf([
      nodeOf(1, [user('hello') as unknown as InputItem], [user('hello') as unknown as InputItem]),
      materializeNode(responseDraft, 2, 2),
    ]);
    const reminted = '5db4eb87-d00a-4926-a7f9-3d82e4660f97';
    const client: InputItem[] = [
      user('hello'),
      { type: 'reasoning', text: 'call the tool' },
      { type: 'tool_call', id: reminted, callId: reminted, name: 'run_command', arguments: '{"cmd":"ls"}' },
      { type: 'tool_result', callId: reminted, content: [{ type: 'text', text: 'ok' }] },
    ];
    const result = attachNativeChain({
      inboundWire: 'openai-chat',
      targetProtocol: 'openai-responses',
      clientInput: client,
      candidateInput: structuredClone(client),
      snapshot,
      now: 3,
    });
    expect(result.outcome).toBe('attached');
    const reasoning = result.input.find((item) => item.type === 'reasoning');
    expect(reasoning?.type === 'reasoning' ? reasoning.encrypted : undefined).toBe('enc-deepseek');
    const call = result.input.find((item) => item.type === 'tool_call');
    expect(call?.type === 'tool_call' ? call.callId : undefined).toBe(reminted);
    const toolResult = result.input.find((item) => item.type === 'tool_result');
    expect(toolResult?.type === 'tool_result' ? toolResult.callId : undefined).toBe(reminted);

    const payload = canonicalToResponsesPayload(
      { model: 'p/m', stream: false, input: result.input },
      { id: 'p/m', upstreamModel: 'm', provider: 'p' } as unknown as ModelRegistration,
      false,
    );
    const encoded = (payload.input as Array<Record<string, unknown>>).find((item) => item.type === 'reasoning');
    expect(encoded?.encrypted_content).toBe('enc-deepseek');
    expect(encoded?.content).toEqual([{ type: 'reasoning_text', text: 'call the tool' }]);
  });

  it('drops stale native reasoning signatures when the candidate reasoning was rewritten', () => {
    const unsignedReasoning: ReasoningItem = {
      type: 'reasoning',
      text: 'private chain of thought',
    };
    const snapshot = snapshotOf([
      nodeOf(1, [user('hello') as unknown as InputItem], [user('hello') as unknown as InputItem]),
      nodeOf(
        2,
        [SIGNED_REASONING as unknown as InputItem, assistant('answer') as unknown as InputItem],
        [unsignedReasoning as unknown as InputItem, assistant('answer') as unknown as InputItem],
        [0, 1],
      ),
    ]);
    const client: InputItem[] = [
      user('hello'),
      unsignedReasoning as unknown as InputItem,
      assistant('answer'),
      user('next'),
    ];
    const candidate: InputItem[] = [
      user('hello'),
      { ...unsignedReasoning, text: 'compressed reasoning' } as unknown as InputItem,
      assistant('answer'),
      user('next'),
    ];

    const result = attachNativeChain({
      inboundWire: 'openai-chat',
      clientInput: client,
      candidateInput: candidate,
      snapshot,
      now: 7,
    });

    expect(result.outcome).toBe('attached');
    expect(result.restoredItems).toBe(0);
    const reasoning = result.input.find((item) => item.type === 'reasoning');
    expect(reasoning?.type === 'reasoning' ? reasoning.text : undefined).toBe('compressed reasoning');
    expect(reasoning?.type === 'reasoning' ? reasoning.signature : undefined).toBeUndefined();
    expect(reasoning?.type === 'reasoning' ? reasoning.issuer : undefined).toBeUndefined();
  });

  it('does not restore a signed tool call when the candidate arguments were rewritten', () => {
    const snapshot = snapshotOf([
      nodeOf(1, [user('task') as unknown as InputItem], [user('task') as unknown as InputItem]),
      nodeOf(
        2,
        [SIGNED_TOOL_CALL as unknown as InputItem],
        [UNSIGNED_TOOL_CALL as unknown as InputItem],
        [0],
      ),
    ]);
    const toolResult: InputItem = {
      type: 'tool_result',
      callId: 'call_1',
      content: [{ type: 'text', text: 'contents' }],
    };
    const client: InputItem[] = [
      user('task'),
      UNSIGNED_TOOL_CALL as unknown as InputItem,
      toolResult,
      user('continue'),
    ];
    const candidate: InputItem[] = [
      user('task'),
      { ...UNSIGNED_TOOL_CALL, arguments: '{"path":"b.ts"}' } as unknown as InputItem,
      toolResult,
      user('continue'),
    ];

    const result = attachNativeChain({
      inboundWire: 'openai-chat',
      clientInput: client,
      candidateInput: candidate,
      snapshot,
      now: 8,
    });

    expect(result.outcome).toBe('attached');
    expect(result.restoredItems).toBe(0);
    const toolCall = result.input.find((item) => item.type === 'tool_call');
    expect(toolCall?.type === 'tool_call' ? toolCall.arguments : undefined).toBe('{"path":"b.ts"}');
    expect(toolCall?.type === 'tool_call' ? toolCall.signature : undefined).toBeUndefined();
    expect(toolCall?.type === 'tool_call' ? toolCall.issuer : undefined).toBeUndefined();
  });

  it('rebases on an edited prefix and drops stale native state', () => {
    const responseDraft = draftFromResponse([SIGNED_REASONING, assistant('answer')], 'openai-chat', 2)!;
    const snapshot = snapshotOf([
      nodeOf(1, [user('hello') as unknown as InputItem], [user('hello') as unknown as InputItem]),
      materializeNode(responseDraft, 2, 2),
    ]);
    const client: InputItem[] = [user('changed'), assistant('answer'), user('next')];
    const candidate = client.map((item) => structuredClone(item));

    const result = attachNativeChain({
      inboundWire: 'openai-chat',
      clientInput: client,
      candidateInput: candidate,
      snapshot,
      now: 5,
    });

    expect(result.outcome).toBe('rebased');
    expect(result.reason).toBe('prefix_mismatch');
    expect(result.restoredItems).toBe(0);
    expect(result.droppedNativeItems).toBeGreaterThan(0);
    expect(JSON.stringify(result.input)).not.toContain('anthropic-sig');
    expect(JSON.stringify(result.baseNodes)).not.toContain('anthropic-sig');
  });

  it('keeps the matching prefix and drops only the edited tail node', () => {
    const responseDraft = draftFromResponse([SIGNED_REASONING, assistant('answer')], 'openai-chat', 2)!;
    const responseNode = materializeNode(responseDraft, 2, 2);
    const snapshot = snapshotOf([
      nodeOf(1, [user('hello') as unknown as InputItem], [user('hello') as unknown as InputItem]),
      responseNode,
    ]);
    const client: InputItem[] = [user('hello'), assistant('edited'), user('next')];
    const candidate = client.map((item) => structuredClone(item));

    const result = attachNativeChain({
      inboundWire: 'openai-chat',
      clientInput: client,
      candidateInput: candidate,
      snapshot,
      now: 5,
    });

    expect(result.outcome).toBe('attached');
    expect(result.restoredItems).toBe(0);
    expect(result.droppedNativeItems).toBe(responseNode.native.length);
    expect(JSON.stringify(result.input)).not.toContain('anthropic-sig');
  });

  it('rebases a trimmed snapshot with the trimmed reason', () => {
    const snapshot = snapshotOf([
      nodeOf(1, [user('hello') as unknown as InputItem], [user('hello') as unknown as InputItem]),
    ], true);
    const client: InputItem[] = [user('hello'), user('next')];
    const result = attachNativeChain({
      inboundWire: 'openai-chat',
      clientInput: client,
      candidateInput: structuredClone(client),
      snapshot,
      now: 5,
    });
    expect(result.outcome).toBe('rebased');
    expect(result.reason).toBe('trimmed');
    expect(result.restoredItems).toBe(0);
  });

  it('fails closed with loopback_mismatch when the native projection does not match the client', () => {
    const nativeResponse = nodeOf(
      2,
      [SIGNED_REASONING as unknown as InputItem, assistant('different native text') as unknown as InputItem],
      [assistant('answer') as unknown as InputItem],
      [1],
    );
    const snapshot = snapshotOf([
      nodeOf(1, [user('hello') as unknown as InputItem], [user('hello') as unknown as InputItem]),
      nativeResponse,
    ]);
    const client: InputItem[] = [user('hello'), assistant('answer'), user('next')];

    const result = attachNativeChain({
      inboundWire: 'openai-chat',
      clientInput: client,
      candidateInput: structuredClone(client),
      snapshot,
      now: 5,
    });

    expect(result.outcome).toBe('rebased');
    expect(result.reason).toBe('loopback_mismatch');
    expect(result.restoredItems).toBe(0);
    expect(JSON.stringify(result.input)).not.toContain('anthropic-sig');
  });

  it('restores target-native content-part signatures onto matching visible messages', () => {
    const signedMessage: InputItem = {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'answer', signature: 'gemini-part-sig' }],
    };
    const snapshot = snapshotOf([
      nodeOf(1, [user('hello') as unknown as InputItem], [user('hello') as unknown as InputItem]),
      nodeOf(2, [signedMessage], [assistant('answer') as unknown as InputItem]),
    ]);
    const client: InputItem[] = [
      user('hello'),
      assistant('answer'),
      user('next'),
    ];

    const result = attachNativeChain({
      inboundWire: 'openai-chat',
      clientInput: client,
      candidateInput: client.map((item) => structuredClone(item)),
      snapshot,
      now: 6,
    });

    expect(result.outcome).toBe('attached');
    expect(result.restoredItems).toBeGreaterThan(0);
    const restored = result.input.find((item) =>
      item.type === 'message' && item.role === 'assistant'
      && item.content.some((part) => part.type === 'text' && part.text === 'answer'));
    expect(restored?.type === 'message'
      ? restored.content[0]?.type === 'text' ? restored.content[0].signature : undefined
      : undefined).toBe('gemini-part-sig');
  });

  it('restores collapsed multi-part text signatures and carries the client cache marker', () => {
    const signedMessage: InputItem = {
      type: 'message',
      role: 'assistant',
      content: [
        { type: 'text', text: 'part one', signature: 'gem-part-1' },
        { type: 'text', text: 'part two', signature: 'gem-part-2' },
      ],
    };
    const snapshot = snapshotOf([
      nodeOf(1, [user('hello') as unknown as InputItem], [user('hello') as unknown as InputItem]),
      nodeOf(2, [signedMessage], [assistant('part one\n\npart two') as unknown as InputItem]),
    ]);
    const client: InputItem[] = [
      user('hello'),
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'part one\n\npart two', cache: { type: 'ephemeral' } }],
      },
      user('next'),
    ];

    const result = attachNativeChain({
      inboundWire: 'openai-chat',
      targetProtocol: 'google-gemini',
      clientInput: client,
      candidateInput: client.map((item) => structuredClone(item)),
      snapshot,
      now: 7,
    });

    expect(result.outcome).toBe('attached');
    const restored = result.input.find((item) =>
      item.type === 'message' && item.role === 'assistant');
    expect(restored?.type === 'message' ? restored.content : []).toEqual([
      { type: 'text', text: 'part one', signature: 'gem-part-1' },
      { type: 'text', text: 'part two', signature: 'gem-part-2', cache: { type: 'ephemeral' } },
    ]);
  });

  it('fails with projection_failed for a non-core wire and marks candidates non-committable', () => {
    const result = attachNativeChain({
      inboundWire: 'systemone',
      clientInput: [user('hello')],
      candidateInput: [user('hello')],
      snapshot: null,
      now: 5,
    });
    expect(result.outcome).toBe('failed');
    expect(result.reason).toBe('projection_failed');
    expect(result.committedCandidates).toBe(false);
  });
});

describe('native-chain reasoning tolerance and structural links', () => {
  it('tolerates optional reasoning omitted on either side but fails on edited reasoning', () => {
    const nodeVisible: InputItem[] = [
      { type: 'reasoning', text: 'think' },
      assistant('answer') as unknown as InputItem,
    ];
    const omitted = matchVisibleNode(nodeVisible, [assistant('answer') as unknown as InputItem], 0);
    expect(omitted).not.toBeNull();
    expect(omitted!.clientMap).toEqual([-1, 0]);

    const extra = matchVisibleNode(
      [assistant('answer') as unknown as InputItem],
      [{ type: 'reasoning', text: 'client-added' }, assistant('answer') as unknown as InputItem],
      0,
    );
    expect(extra).not.toBeNull();
    expect(extra!.clientMap).toEqual([1]);

    const edited = matchVisibleNode(nodeVisible, [
      { type: 'reasoning', text: 'edited thought' },
      assistant('answer') as unknown as InputItem,
    ], 0);
    expect(edited).toBeNull();
  });

  it('ignores carrier-assigned ids, status and empty summary when matching visible items', () => {
    expect(visibleItemEqual(
      {
        type: 'message',
        id: 'msg_proj',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'text', text: 'answer' }],
      },
      assistant('answer'),
    )).toBe(true);
    expect(visibleItemEqual(
      { type: 'reasoning', id: 'rs_1', status: 'completed', text: 'think', summary: [] },
      { type: 'reasoning', text: 'think' },
    )).toBe(true);
    expect(visibleItemEqual(
      { type: 'reasoning', text: 'think', summary: ['different'] },
      { type: 'reasoning', text: 'think' },
    )).toBe(false);
    expect(visibleItemEqual(
      {
        type: 'tool_call',
        id: 'fc_abc',
        callId: 'call_1',
        status: 'completed',
        name: 'Read',
        arguments: '{"path":"a.ts"}',
      },
      {
        type: 'tool_call',
        id: 'call_1',
        callId: 'call_1',
        name: 'Read',
        arguments: '{"path":"a.ts"}',
      },
    )).toBe(true);
    expect(visibleItemEqual(
      {
        type: 'tool_call',
        id: 'call_00_upstream',
        callId: 'call_00_upstream',
        name: 'run_command',
        arguments: '{"cmd":"ls"}',
      },
      {
        type: 'tool_call',
        id: '5db4eb87-d00a-4926-a7f9-3d82e4660f97',
        callId: '5db4eb87-d00a-4926-a7f9-3d82e4660f97',
        name: 'run_command',
        arguments: '{"cmd":"ls"}',
      },
    )).toBe(true);
    expect(visibleItemEqual(
      {
        type: 'tool_result',
        callId: 'call_00_upstream',
        content: [{ type: 'text', text: 'ok' }],
      },
      {
        type: 'tool_result',
        callId: '5db4eb87-d00a-4926-a7f9-3d82e4660f97',
        content: [{ type: 'text', text: 'ok' }],
      },
    )).toBe(false);
    expect(visibleChainsMatch(
      [
        { type: 'tool_call', callId: 'call_a', name: 'Read', arguments: '{"path":"a.ts"}' },
        { type: 'tool_call', callId: 'call_b', name: 'Read', arguments: '{"path":"b.ts"}' },
        { type: 'tool_result', callId: 'call_a', content: [{ type: 'text', text: 'ok' }] },
        { type: 'tool_result', callId: 'call_b', content: [{ type: 'text', text: 'ok' }] },
      ],
      [
        { type: 'tool_call', callId: 'uuid-a', name: 'Read', arguments: '{"path":"a.ts"}' },
        { type: 'tool_call', callId: 'uuid-b', name: 'Read', arguments: '{"path":"b.ts"}' },
        { type: 'tool_result', callId: 'uuid-b', content: [{ type: 'text', text: 'ok' }] },
        { type: 'tool_result', callId: 'uuid-a', content: [{ type: 'text', text: 'ok' }] },
      ],
    )).toBe(false);
  });

  it('links tool calls by call id, name and canonical arguments', () => {
    expect(buildLinks(
      [SIGNED_REASONING as unknown as InputItem, SIGNED_TOOL_CALL as unknown as InputItem],
      [UNSIGNED_TOOL_CALL as unknown as InputItem],
    )).toEqual([1]);
    expect(buildLinks(
      [SIGNED_TOOL_CALL as unknown as InputItem],
      [{ ...UNSIGNED_TOOL_CALL, arguments: '{"path":"other.ts"}' } as unknown as InputItem],
    )).toEqual([-1]);
  });
});
