/**
 * ADR-0053 — an ABSORBED cache marker must cost the wire nothing.
 *
 * The ruling in the capability table says Gemini (and a tool breakpoint on
 * Responses) drops a marker it cannot place, because the wire caches the stable
 * prefix on its own. That is only safe if the drop is invisible in the ONLY
 * currency the client pays: the rendered request. This file pins exactly that —
 * removing the marker from the canonical request must produce BYTE-IDENTICAL
 * output, and the plan must still count the marker so the drop is reported.
 *
 * A marking difference that changes nothing today but starts changing bytes
 * after some later edit is the failure mode this file exists for; it is not a
 * golden snapshot of the adapters (those live beside each adapter's own tests).
 */

import { describe, expect, it } from 'bun:test';
import { planCacheMarkers } from '../../src/ir/cache-markers.js';
import type { CanonicalRequest } from '../../src/ir/types.js';
import { canonicalToGooglePayload } from '../../src/ir/adapters/google-gemini.js';
import { canonicalToResponsesPayload } from '../../src/ir/adapters/openai-responses.js';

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

describe('ADR-0053 absorbed cache markers', () => {
  it('absorbs every breakpoint marker on Gemini and refuses the declared lifetime', () => {
    const plan = planCacheMarkers(marked, 'google-gemini');
    expect(plan.absorbed).toBeGreaterThan(0);
    // Breakpoint kinds are absorbed; the request-level `retention` is a LIFETIME, not a
    // boundary hint, so Gemini refuses it (ADR-0053: absorbing a declared 24h window
    // silently shortens how long the prefix stays cached — a cost in money, not bytes).
    expect(plan.verdicts.find((verdict) => verdict.code === 'cache_retention'))
      .toEqual({ at: 'request', code: 'cache_retention', tier: 'none' });
    expect(plan.verdicts.filter((verdict) => verdict.code !== 'cache_retention').every((verdict) => verdict.tier !== 'none')).toBe(true);

    // The refusal is a hard 400 (the fixture carries the lifetime), so the byte-identity
    // comparison below runs on a marker set Gemini can actually admit: breakpoints only.
    const withMarkers = canonicalToGooglePayload({ ...marked, cache: undefined }, MODEL);
    const stripped = canonicalToGooglePayload(withoutMarkers(marked), MODEL);
    expect(JSON.stringify(withMarkers)).toBe(JSON.stringify(stripped));
    // Absorbed means "not forwarded": the foreign marker never reaches the upstream
    // body (a strict server would 400 on it — the cost a refusal used to prevent).
    expect(JSON.stringify(withMarkers)).not.toContain('cache');
  });

  it('absorbs only the tool breakpoint on Responses and keeps the rest native', () => {
    const plan = planCacheMarkers(marked, 'openai-responses');
    expect(plan.verdicts.filter((verdict) => verdict.at === 'tool'))
      .toEqual([{ at: 'tool', code: 'cache_tool_breakpoint', tier: 'absorb' }]);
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

  it('reports nothing absorbed on a wire that places every marker natively', () => {
    // Anthropic has no request-level retention window, so that ONE field stays a refusal
    // there (it is a native axis, not an absorbed one) — the fixture without it places
    // every remaining marker natively.
    const plan = planCacheMarkers({ ...marked, cache: undefined }, 'anthropic-messages');
    expect(plan.absorbed).toBe(0);
    expect(plan.verdicts.every((verdict) => verdict.tier === 'native')).toBe(true);
  });

  it('still counts a wire with no caching at all as a refusal', () => {
    // The tier ladder has three rungs, not two: absorbing is a claim ABOUT caching, so a
    // wire that declares neither `cache` nor `cacheAbsorb` keeps the gate's refusal.
    const plan = planCacheMarkers({ model: 'm', input: [], cache: { key: 'shared' } }, 'google-gemini');
    expect(plan.verdicts).toEqual([{ at: 'request', code: 'cache_key', tier: 'none' }]);
    expect(plan.absorbed).toBe(0);
  });
});
