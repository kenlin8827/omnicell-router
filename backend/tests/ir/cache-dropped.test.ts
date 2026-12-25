/**
 * ADR-0053 — a dropped cache marker must cost the wire nothing.
 *
 * The ruling in the capability table says a wire drops the request-level cache
 * controls it cannot place: breakpoints on an auto-caching wire (Gemini, and a
 * tool breakpoint on Responses), and a request-level cache key on a wire with no
 * key-addressed cache (Anthropic, Gemini). That is only safe if the drop is
 * invisible in the ONLY currency the client pays: the rendered request. This
 * file pins exactly that — removing the marker from the canonical request must
 * produce BYTE-IDENTICAL output, and the plan must still count the marker so
 * the drop is reported.
 *
 * A marking difference that changes nothing today but starts changing bytes
 * after some later edit is the failure mode this file exists for; it is not a
 * golden snapshot of the adapters (those live beside each adapter's own tests).
 */

import { describe, expect, it } from 'bun:test';
import { planCacheMarkers } from '../../src/ir/cache-markers.js';
import type { CanonicalRequest } from '../../src/ir/types.js';
import { canonicalToAnthropicPayload } from '../../src/ir/adapters/anthropic-messages.js';
import { canonicalToGooglePayload } from '../../src/ir/adapters/google-gemini.js';
import { chatRequestToIR, irToChatRequest } from '../../src/ir/adapters/openai-chat.js';
import { canonicalToResponsesPayload, responsesRequestToIR } from '../../src/ir/adapters/openai-responses.js';

const MODEL = { id: 'test', protocols: ['google-gemini'] } as never;

function withoutMarkers(request: CanonicalRequest): CanonicalRequest {
  return {
    ...request,
    cache: undefined,
    tools: request.tools?.map((tool) => {
      if (tool.type === 'function') return { ...tool, function: { ...tool.function, cache: undefined } };
      if (tool.type === 'custom') return { ...tool, cache: undefined };
      return tool;
    }),
    input: request.input.map((item) => ({
      ...item,
      ...('cache' in item ? { cache: undefined } : {}),
      ...('content' in item && Array.isArray(item.content)
        ? { content: item.content.map((part) => ('cache' in part ? { ...part, cache: undefined } : part)) }
        : {}),
    })) as CanonicalRequest['input'],
    vendor: request.vendor
      ? { ...request.vendor, anthropic: { ...request.vendor.anthropic, systemCache: undefined } }
      : undefined,
  };
}

/** Every marker site the canonical model can carry, in one request. */
const marked: CanonicalRequest = {
  model: 'auto',
  stream: false,
  instructions: 'Be brief.',
  cache: { retention: '24h' },
  input: [
    { type: 'message', role: 'system', content: [{ type: 'text', text: 'Rule A' }] },
    {
      type: 'message',
      role: 'user',
      content: [
        { type: 'text', text: 'hello', cache: { type: 'ephemeral' } },
        { type: 'text', text: 'world' },
      ],
    },
    {
      type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'Read', arguments: '{}',
      cache: { type: 'ephemeral' },
    },
  ],
  tools: [
    { type: 'function', function: { name: 'Read', parameters: { type: 'object' }, cache: { type: 'ephemeral' } } },
  ],
};

describe('ADR-0053 dropped cache markers', () => {
  it('drops every breakpoint marker on Gemini and refuses the declared lifetime', () => {
    const plan = planCacheMarkers(marked, 'google-gemini');
    expect(plan.dropped).toBeGreaterThan(0);
    // Breakpoint kinds are dropped; the request-level `retention` is a LIFETIME, not a
    // boundary hint, so Gemini refuses it (ADR-0053: dropping a declared 24h window
    // silently shortens how long the prefix stays cached — a cost in money, not bytes).
    expect(plan.verdicts.find((verdict) => verdict.code === 'cache_retention'))
      .toEqual({ at: 'request', code: 'cache_retention', tier: 'none' });
    expect(plan.verdicts.filter((verdict) => verdict.code !== 'cache_retention').every((verdict) => verdict.tier !== 'none')).toBe(true);

    // The refusal is a hard 400 (the fixture carries the lifetime), so the byte-identity
    // comparison below runs on a marker set Gemini can actually admit: breakpoints only.
    const withMarkers = canonicalToGooglePayload({ ...marked, cache: undefined }, MODEL);
    const stripped = canonicalToGooglePayload(withoutMarkers(marked), MODEL);
    expect(JSON.stringify(withMarkers)).toBe(JSON.stringify(stripped));
    // Dropped means "not forwarded": the foreign marker never reaches the upstream
    // body (a strict server would 400 on it — the cost a refusal used to prevent).
    expect(JSON.stringify(withMarkers)).not.toContain('cache');
  });

  it('drops only the tool breakpoint on Responses and keeps the rest native', () => {
    const plan = planCacheMarkers(marked, 'openai-responses');
    expect(plan.verdicts.filter((verdict) => verdict.at === 'tool'))
      .toEqual([{ at: 'tool', code: 'cache_tool_breakpoint', tier: 'dropped' }]);
    expect(plan.verdicts.filter((verdict) => verdict.at === 'part').every((v) => v.tier === 'native')).toBe(true);

    // Only the TOOL definition may differ: the item and part markers still render, so a
    // comparison must strip exactly one site and nothing else.
    const toolStripped: CanonicalRequest = {
      ...marked,
      tools: [{ type: 'function', function: { name: 'Read', parameters: { type: 'object' } } }],
    };
    const withMarkers = canonicalToResponsesPayload(marked, MODEL);
    const stripped = canonicalToResponsesPayload(toolStripped, MODEL);
    expect(JSON.stringify(withMarkers.input)).toBe(JSON.stringify(stripped.input));
    expect(JSON.stringify(withMarkers.tools)).not.toContain('prompt_cache_breakpoint');
  });

  it('reports nothing dropped on a wire that places every marker natively', () => {
    // Anthropic has no request-level retention window, so that ONE field stays a refusal
    // there (it is a native axis, not a dropped one) — the fixture without it places
    // every remaining marker natively.
    const plan = planCacheMarkers({ ...marked, cache: undefined }, 'anthropic-messages');
    expect(plan.dropped).toBe(0);
    expect(plan.verdicts.every((verdict) => verdict.tier === 'native')).toBe(true);
  });

  it('drops a request-level cache key on wires with no key-addressed cache, byte-identically', () => {
    const keyed: CanonicalRequest = {
      model: 'auto',
      stream: false,
      cache: { key: 'session-abc' },
      input: [
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'hello' }] },
      ],
    };
    for (const wire of ['anthropic-messages', 'google-gemini'] as const) {
      const plan = planCacheMarkers(keyed, wire);
      expect(plan.dropped).toBe(1);
      expect(plan.verdicts).toEqual([{ at: 'request', code: 'cache_key', tier: 'dropped' }]);
      const render = wire === 'anthropic-messages'
        ? (request: CanonicalRequest) => canonicalToAnthropicPayload(request, MODEL)
        : (request: CanonicalRequest) => canonicalToGooglePayload(request, MODEL);
      const withKey = JSON.stringify(render(keyed));
      const withoutKey = JSON.stringify(render({ ...keyed, cache: undefined }));
      expect(withKey).toBe(withoutKey);
      expect(withKey).not.toContain('session-abc');
      expect(withKey).not.toContain('prompt_cache_key');
    }
  });

  it('keeps the cache key native on wires that address a cache entry by it', () => {
    const keyed: CanonicalRequest = {
      model: 'auto',
      stream: false,
      cache: { key: 'session-abc' },
      input: [
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'hello' }] },
      ],
    };
    for (const wire of ['openai-chat', 'openai-responses'] as const) {
      const plan = planCacheMarkers(keyed, wire);
      expect(plan.dropped).toBe(0);
      expect(plan.verdicts).toEqual([{ at: 'request', code: 'cache_key', tier: 'native' }]);
    }
    expect(irToChatRequest(keyed, 'test').prompt_cache_key).toBe('session-abc');
    // A generic OpenAI-compatible upstream strips carrier extensions, never the key.
    expect(irToChatRequest(keyed, 'test', { carrierExtensions: false }).prompt_cache_key).toBe('session-abc');
    expect(canonicalToResponsesPayload(keyed, MODEL).prompt_cache_key).toBe('session-abc');
  });

  it('counts nested breakpoints inside file.source.parts when dropped on Gemini', () => {
    const nested: CanonicalRequest = {
      model: 'auto',
      stream: false,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'file',
              source: {
                kind: 'content',
                parts: [{ type: 'text', text: 'doc chunk', cache: { type: 'ephemeral' } }],
              },
            },
          ],
        },
      ],
    };
    const plan = planCacheMarkers(nested, 'google-gemini');
    expect(plan.dropped).toBe(1);
    expect(plan.verdicts).toEqual([{ at: 'part', code: 'cache_part_breakpoint', tier: 'dropped' }]);
  });

  it('ignores empty-string prompt_cache_key on Responses inbound and cache planning', () => {
    const fromResponses = responsesRequestToIR({
      model: 'auto',
      prompt_cache_key: '',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    });
    expect(fromResponses.cache?.key).toBeUndefined();
    expect(planCacheMarkers({ ...fromResponses, cache: { key: '' } }, 'anthropic-messages').dropped).toBe(0);
  });

  it('reads prompt_cache_key from both OpenAI inbound wires and gives it the same drop tier', () => {
    const fromResponses = responsesRequestToIR({
      model: 'auto',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
      prompt_cache_key: 'session-abc',
    });
    const fromChat = chatRequestToIR({
      model: 'auto',
      messages: [{ role: 'user', content: 'hello' }],
      prompt_cache_key: 'session-abc',
    });
    for (const ir of [fromResponses, fromChat]) {
      expect(ir.cache?.key).toBe('session-abc');
      for (const wire of ['anthropic-messages', 'google-gemini'] as const) {
        const plan = planCacheMarkers(ir, wire);
        expect(plan.dropped).toBe(1);
        expect(plan.verdicts).toEqual([{ at: 'request', code: 'cache_key', tier: 'dropped' }]);
      }
      for (const wire of ['openai-chat', 'openai-responses'] as const) {
        const plan = planCacheMarkers(ir, wire);
        expect(plan.dropped).toBe(0);
        expect(plan.verdicts).toEqual([{ at: 'request', code: 'cache_key', tier: 'native' }]);
      }
    }
    // The incident wire: a Chat/Responses client's key routed to an Anthropic-only
    // model cannot leak into the encoded body (a strict server 400s on the field).
    for (const ir of [fromResponses, fromChat]) {
      const rendered = JSON.stringify(canonicalToAnthropicPayload(ir, MODEL));
      expect(rendered).not.toContain('session-abc');
      expect(rendered).not.toContain('prompt_cache_key');
    }
  });

  it('still refuses a request-level control the wire has no slot for and no drop claim', () => {
    // The tier ladder has three rungs, not two: dropping is a claim that the hint
    // cannot steer anything on this wire, so an undeclared kind keeps the refusal.
    const plan = planCacheMarkers({ model: 'm', input: [], cache: { options: { mode: 'explicit' } } }, 'google-gemini');
    expect(plan.verdicts).toEqual([{ at: 'request', code: 'cache_options', tier: 'none' }]);
    expect(plan.dropped).toBe(0);
  });
});
