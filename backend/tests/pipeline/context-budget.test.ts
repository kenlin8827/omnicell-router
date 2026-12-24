import { describe, expect, it } from 'bun:test';
import { compactCrossProtocolContext, crossProtocolContextBudget, protectedTailStart } from '../../src/compression/cross-protocol.js';
import { PROMPT_BYTES_PER_TOKEN } from '../../src/config/defaults.js';
import { clampMaxOutputTokens } from '../../src/ir/generation-limit.js';
import type { CanonicalRequest, InputItem } from '../../src/ir/types.js';

const user = (text: string): InputItem => ({ type: 'message', role: 'user', content: [{ type: 'text', text }] });

describe('gateway context budget', () => {
  it('uses a default budget for unknown models and reserves declared output on known models', () => {
    const request: CanonicalRequest = { model: 'm', stream: false, input: [user('test')] };
    const model = { id: 'm', provider: 'p', upstreamModel: 'up' };
    expect(crossProtocolContextBudget(request, model)).toBe(16_384);
    expect(crossProtocolContextBudget({ ...request, generation: { maxOutputTokens: 3_000 } }, {
      ...model, contextWindow: 8_000,
    })).toBe(5_000);
  });

  it('caps the output reserve at half the window instead of collapsing the input budget to zero', () => {
    const request: CanonicalRequest = { model: 'm', stream: false, input: [user('test')] };
    const model = { id: 'm', provider: 'p', upstreamModel: 'up', contextWindow: 16_384 };
    // max_tokens mirroring the window (16384) used to resolve the budget to 0
    expect(crossProtocolContextBudget({ ...request, generation: { maxOutputTokens: 16_384 } }, model)).toBe(8_192);
    expect(crossProtocolContextBudget({ ...request, generation: { maxOutputTokens: 999_999 } }, model)).toBe(8_192);
    expect(crossProtocolContextBudget({ ...request, generation: { maxOutputTokens: 7_000 } }, {
      ...model, contextWindow: 8_000,
    })).toBe(4_000);
    // an absurdly small window still yields a positive budget
    expect(crossProtocolContextBudget(request, { ...model, contextWindow: 1 })).toBe(1);
  });

  it('prices the output reserve against the clamped ask when the cap is lower', () => {
    const model = { id: 'm', provider: 'p', upstreamModel: 'up', contextWindow: 1_000_000 };
    const raw: CanonicalRequest = { model: 'm', stream: false, input: [user('test')], generation: { maxOutputTokens: 262_144 } };
    const clamped = clampMaxOutputTokens(raw, 131_072).request;
    expect(crossProtocolContextBudget(raw, model)).toBe(737_856);
    expect(crossProtocolContextBudget(clamped, model)).toBe(800_000);
  });

  it('estimates prompt tokens at the shared bytes-per-token ratio', async () => {
    const request: CanonicalRequest = {
      model: 'm', stream: false,
      input: [user('token estimate '.repeat(800)), user('recent'), user('latest')],
    };
    const bytes = Buffer.byteLength(JSON.stringify([
      request.instructions, request.tools, request.toolChoice, request.text, request.input,
    ]), 'utf8');
    const shared = Math.ceil(bytes / PROMPT_BYTES_PER_TOKEN);
    const doubled = Math.ceil(bytes / 2);
    expect(shared).toBeLessThan(doubled);
    // A budget between the two estimates is admitted only by the shared ratio.
    // The old divisor of 2 refused this prompt even though it still fits.
    expect(await compactCrossProtocolContext(request, shared, undefined, 'up', 'openai-chat')).toBe(request);
    await expect(compactCrossProtocolContext(
      request, shared - 1, undefined, 'up', 'openai-chat', undefined, { skipInternalCompression: true },
    )).rejects.toThrow(/exceeds/);
  });

  it('does not count inline image bytes as text tokens', async () => {
    const request: CanonicalRequest = {
      model: 'm', stream: false,
      input: [{ type: 'message', role: 'user', content: [
        { type: 'image', detail: 'low', source: { kind: 'base64', mediaType: 'image/png', data: 'A'.repeat(50_000) } },
      ] }],
    };
    expect(await compactCrossProtocolContext(request, 1_000, undefined, 'up', 'openai-chat')).toBe(request);
  });

  it('does not count inline file or audio bytes as text tokens', async () => {
    const request: CanonicalRequest = {
      model: 'm', stream: false,
      input: [{ type: 'message', role: 'user', content: [
        { type: 'file', filename: 'report.pdf', source: { kind: 'base64', mediaType: 'application/pdf', data: 'A'.repeat(50_000) } },
        { type: 'audio', source: { kind: 'base64', mediaType: 'audio/wav', data: 'B'.repeat(50_000) } },
      ] }],
    };
    expect(await compactCrossProtocolContext(request, 5_000, undefined, 'up', 'openai-chat')).toBe(request);
  });

  it('keeps recent user turns and complete tool-call groups in the protected tail', () => {
    const toolCall = (id: string): InputItem => ({
      type: 'tool_call', id, callId: id, name: 'read', arguments: '{}',
    });
    const toolResult = (id: string): InputItem => ({
      type: 'tool_result', callId: id, content: [{ type: 'text', text: id }],
    });
    const plainTurns: InputItem[] = [
      user('one'),
      { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'two' }] },
      user('three'),
      { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'four' }] },
      user('five'),
    ];
    expect(protectedTailStart(plainTurns)).toBe(2);

    const singleUserLoop: InputItem[] = [
      user('task'),
      toolCall('c1'), toolResult('c1'),
      toolCall('c2'), toolResult('c2'),
      toolCall('c3'), toolResult('c3'),
    ];
    expect(protectedTailStart(singleUserLoop)).toBe(3);

    const parallelResults: InputItem[] = [
      user('task'),
      toolCall('c1'), toolCall('c2'), toolResult('c1'), toolResult('c2'),
      toolCall('c3'), toolResult('c3'),
    ];
    expect(protectedTailStart(parallelResults)).toBe(1);
  });

  it('does not send multimodal messages or error tool results to fallback headroom', async () => {
    const seen: unknown[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        const body = await req.json();
        seen.push(body);
        const { messages } = body as { messages: { role: string; content: string; name?: string }[] };
        return Response.json({ messages: messages.map(message => ({ ...message, content: 'short' })) });
      },
    });
    try {
      const config = { headroom: { enabled: true, url: 'http://127.0.0.1:' + server.port } };
      const multimodal: CanonicalRequest = {
        model: 'm', stream: false,
        input: [
          { type: 'message', role: 'user', content: [
            { type: 'text', text: 'text inside multimodal message' },
            { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'A'.repeat(50_000) } },
          ] },
          user('recent'),
          user('latest'),
        ],
      };
      await expect(compactCrossProtocolContext(multimodal, 1_000, config, 'm', 'openai-chat'))
        .rejects.toThrow(/exceeds/);
      expect(seen).toHaveLength(0);

      const errored: CanonicalRequest = {
        model: 'm', stream: false,
        input: [
          user('task'),
          { type: 'tool_call', id: 'c1', callId: 'c1', name: 'run', arguments: '{}' },
          { type: 'tool_result', callId: 'c1', isError: true, content: [{ type: 'text', text: 'error output '.repeat(5_000) }] },
          user('recent'),
          user('latest'),
        ],
      };
      await expect(compactCrossProtocolContext(errored, 1_000, config, 'm', 'openai-chat'))
        .rejects.toThrow(/exceeds/);
      expect(JSON.stringify(seen)).not.toContain('error output');
    } finally {
      server.stop(true);
    }
  });

  it('reuses shortened text in a session without crossing session scopes', async () => {
    const old = 'historical state '.repeat(500);
    let calls = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        calls++;
        const { messages } = await req.json() as { messages: { role: string; content: string; name: string }[] };
        return Response.json({ messages: messages.map(message => ({ ...message, content: 'summary ' + calls })) });
      },
    });
    try {
      const config = { headroom: { enabled: true, url: 'http://127.0.0.1:' + server.port } };
      const request: CanonicalRequest = { model: 'm', stream: false, input: [user(old), user('recent'), user('latest')] };
      const first = await compactCrossProtocolContext(request, 1_000, config, 'm', 'openai-chat', 'session-a');
      const replay = await compactCrossProtocolContext(request, 1_000, config, 'm', 'openai-chat', 'session-a');
      const other = await compactCrossProtocolContext(request, 1_000, config, 'm', 'openai-chat', 'session-b');
      expect(first.input).toEqual([user('summary 1'), user('recent'), user('latest')]);
      expect(replay.input).toEqual(first.input);
      expect(other.input[0]).toEqual(user('summary 2'));
      expect(calls).toBe(2);
    } finally {
      server.stop(true);
    }
  });
});
