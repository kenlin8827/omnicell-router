import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { chatRequestToIR, irToChatRequest } from '../../src/ir/adapters/openai-chat.js';
import { prefixBytesOf } from '../../src/router/request-traits.js';
import type { CanonicalRequest, MessageItem } from '../../src/ir/types.js';
import type { ModelRegistration } from '../../src/config/types.js';

/**
 * The fixed-prefix MEASUREMENT (`prefixBytesOf`) reports what a conversation
 * re-sends unchanged on every request — its instruction text and its tool
 * definitions — so the console can show an operator where a prompt's bytes go.
 *
 * What these pin, in order:
 *  - the arithmetic: the byte-stable HEAD — declared `instructions` plus the LEADING
 *    system run, joined the way the encoders join them — plus the serialized tool JSON.
 *    A mid-conversation instruction is turn-scoped (ADR-0051): it is neither stable nor
 *    re-sent as part of the head, so it is measured by NOTHING, on purpose — folding it
 *    in made the advisory grow with conversation length;
 *  - the two exclusions ADR-0051 invented: a `clear_at`-expired instruction is
 *    not sent, so it is not measured either, and `cache_control` metadata adds
 *    no bytes;
 *  - UTF-8 bytes, not characters;
 *  - PURITY: measuring must not move the prompt. The gateway reports this
 *    number instead of acting on it (a pruned tool definition or a rewritten
 *    schema would breach prompt integrity, and a prefix that changes between
 *    requests breaches the cache gate), so a future "let's trim it" edit has to
 *    fail here first.
 */

const MODEL: ModelRegistration = {
  id: 'probe-model',
  provider: 'probe',
  protocol: 'openai-chat',
  upstreamModel: 'probe-model',
} as ModelRegistration;

const systemItem = (text: string, extra: Partial<MessageItem> = {}): MessageItem => ({
  type: 'message',
  role: 'system',
  content: [{ type: 'text', text }],
  ...extra,
});

const userMessage = (text: string): MessageItem => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'text', text }],
});

/** `chatRequestToIR` keeps a non-leading `system` message in place (ADR-0051),
 *  which is what makes a mid-conversation item measurable at all. */
function request(overrides: Partial<CanonicalRequest> = {}): CanonicalRequest {
  return {
    ...chatRequestToIR({
      model: 'probe-model',
      messages: [
        { role: 'system', content: 'LEADING' },
        { role: 'user', content: 'first prompt' },
        { role: 'system', content: 'MID' },
        { role: 'user', content: 'second prompt' },
      ],
    } as Parameters<typeof chatRequestToIR>[0]),
    ...overrides,
  };
}

const TOOLS = [{
  type: 'function' as const,
  function: {
    name: 'Read',
    description: 'read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
  },
}];

describe('prefixBytesOf — instruction text and tool JSON as ONE measured prefix', () => {
  it('measures only the LEADING run — a mid-conversation instruction is turn-scoped', () => {
    // 'LEADING' alone = 7. 'MID' sits after the first user turn: the encoders keep it
    // at its own index (ADR-0051), so it is not part of the byte-stable head and
    // measuring it would make the advisory grow with conversation length.
    assert.deepEqual(prefixBytesOf(request()), { systemBytes: 7, toolsBytes: 0 });
  });

  it('counts a declared `instructions` string ahead of the item blocks', () => {
    // 'HEAD' + sep + 'LEADING' = 4 + 2 + 7
    assert.equal(prefixBytesOf(request({ instructions: 'HEAD' })).systemBytes, 13);
  });

  it('measures the tool definitions as serialized JSON', () => {
    const withTools = request({ tools: TOOLS });
    const expected = new TextEncoder().encode(JSON.stringify(TOOLS)).length;
    assert.ok(expected > 0);
    assert.equal(prefixBytesOf(withTools).toolsBytes, expected);
  });

  it('counts UTF-8 bytes, not characters', () => {
    const ir = request({ input: [systemItem('指令'), userMessage('hi')] });
    assert.equal(prefixBytesOf(ir).systemBytes, 6);
  });

  it('adds no bytes for cache metadata on an instruction block', () => {
    const plain = prefixBytesOf(request({ input: [systemItem('CACHED'), userMessage('hi')] }));
    const cached = prefixBytesOf(request({
      input: [systemItem('CACHED', { cache: { type: 'ephemeral' } }), userMessage('hi')],
    }));
    assert.deepEqual(cached, plain);
  });

  it('omits an instruction whose clear_at scope already passed — it is never sent', () => {
    // Same history as `request()`, but the mid instruction died with the turn
    // that carried it (ADR-0051 plans it as `expired`).
    const ir = request({
      input: [
        systemItem('LEADING'),
        userMessage('first prompt'),
        systemItem('MID', { clearAt: 'next_user_message' }),
        userMessage('second prompt'),
      ],
    });
    assert.equal(prefixBytesOf(ir).systemBytes, 7);
  });

  it('reports zero for a request that declares neither', () => {
    const ir = request({ input: [userMessage('just a prompt')] });
    assert.deepEqual(prefixBytesOf(ir), { systemBytes: 0, toolsBytes: 0 });
  });

  it('does not move the prompt: the outbound chat body is byte-identical', () => {
    const ir = request({ tools: TOOLS });
    const before = JSON.stringify(irToChatRequest(ir, MODEL));
    const snapshot = JSON.stringify(ir);
    prefixBytesOf(ir);
    assert.equal(JSON.stringify(ir), snapshot, 'measurement mutated the canonical request');
    assert.equal(JSON.stringify(irToChatRequest(ir, MODEL)), before, 'measurement changed the outbound body');
  });
});
