import { describe, expect, it } from 'bun:test';
import { compactCrossProtocolContext, crossProtocolContextBudget } from '../../src/compression/cross-protocol.js';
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

  it('does not count inline image bytes as text tokens', async () => {
    const request: CanonicalRequest = {
      model: 'm', stream: false,
      input: [{ type: 'message', role: 'user', content: [
        { type: 'image', detail: 'low', source: { kind: 'base64', mediaType: 'image/png', data: 'A'.repeat(50_000) } },
      ] }],
    };
    expect(await compactCrossProtocolContext(request, 1_000, undefined, 'up', 'openai-chat')).toBe(request);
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
