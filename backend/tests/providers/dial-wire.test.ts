import { describe, expect, it } from 'bun:test';
import { pickDialWire, pickDialWireDecision } from '../../src/providers/dial-wire.js';
import type { CanonicalRequest, InputItem } from '../../src/ir/types.js';

/**
 * `pickDialWireDecision` is the structural gate's only input: the orchestrator
 * skips a candidate WITHOUT spending a failover slot when it reports
 * `admitted: false`. Two properties therefore have to hold forever:
 *
 *  1. an UNKNOWN verdict (`admitted: undefined`) never authorises a skip, and
 *  2. a reported refusal is the refusal the dialing executor would itself
 *     produce — otherwise the gate withholds a candidate that would have served.
 *
 * Property (2) is why the scan carries the Chat wire's carrier-extension strip
 * policy: the generic chat executor dials with `carrierExtensions: false`, so a
 * foreign cache marker is stripped there rather than refused.
 */

function req(input: InputItem[], extra: Partial<CanonicalRequest> = {}): CanonicalRequest {
  return { model: 'm', input, ...extra } as CanonicalRequest;
}

const userText: InputItem = { type: 'message', role: 'user', content: [{ type: 'text', text: 'hi' }] };

/** A tool_call carrying an Anthropic cache_control marker (the CC replay shape). */
const cachedToolCall: InputItem = {
  type: 'tool_call',
  id: 'call_1',
  name: 'Read',
  arguments: '{}',
  cache: { type: 'ephemeral' },
} as InputItem;

/** The portable chat wire carries function tools only (protocol-matrix §8). */
const customTool = { type: 'custom', name: 'freeform', format: { type: 'text' } } as const;

/** A tool_result marked as an error (no outbound field on some wires). */
const errorToolResult: InputItem = {
  type: 'tool_result',
  toolCallId: 'call_1',
  content: [{ type: 'text', text: 'ENOENT' }],
  isError: true,
} as InputItem;

const pluginTool: InputItem = {
  type: 'extension',
  protocol: 'anthropic-messages',
  kind: 'content',
  data: {},
} as unknown as InputItem;

describe('pickDialWireDecision — inbound match is UNKNOWN, never a skip', () => {
  it('returns the inbound wire without a scan verdict', () => {
    const decision = pickDialWireDecision(['openai-chat', 'anthropic-messages'], 'anthropic-messages', req([userText]));
    expect(decision.wire).toBe('anthropic-messages');
    // Answering `true` would promise something nothing verified; `false` would
    // invent a refusal. Unknown is the only honest state.
    expect(decision.admitted).toBeUndefined();
    expect(decision.refusal).toBeUndefined();
  });
});

describe('pickDialWireDecision — structural refusals', () => {
  it('drops an item-level cache breakpoint on a wire that caches the prefix implicitly', () => {
    // ADR-0053: Gemini has no marker FIELD (`cache: {}`), but it caches the longest stable
    // prefix implicitly and forwards the hits as `cachedContentTokenCount`. The marker is
    // therefore dropped without changing a byte and COUNTED, not refused — refusing it cost
    // the operator the whole candidate to protect a hint the wire satisfies anyway.
    const decision = pickDialWireDecision(['google-gemini'], 'anthropic-messages', req([userText, cachedToolCall]));
    expect(decision.admitted).toBe(true);
    expect(decision.wire).toBe('google-gemini');
    expect(decision.refusal).toBeUndefined();
    expect(decision.droppedCacheMarkers).toBe(1);
  });

  it('reports no dropped count for a wire that places every marker natively', () => {
    const decision = pickDialWireDecision(['anthropic-messages'], 'anthropic-messages', req([userText, cachedToolCall]));
    expect(decision.droppedCacheMarkers).toBeUndefined();
  });

  it('reports no dropped count on the inbound-match short circuit', () => {
    // No scan ran, so the pick knows nothing: an absent count must never read as "zero dropped".
    const decision = pickDialWireDecision(['google-gemini'], 'google-gemini', req([userText, cachedToolCall]));
    expect(decision.admitted).toBeUndefined();
    expect(decision.droppedCacheMarkers).toBeUndefined();
  });

  it('admits the same marker on a wire that can place it', () => {
    // ADR-0052: Responses carries an item slot, so an item-level marker is NOT a refusal
    // there — the gate must not stand a candidate down that would have served.
    const decision = pickDialWireDecision(['openai-responses'], 'anthropic-messages', req([userText, cachedToolCall]));
    expect(decision.admitted).toBe(true);
    expect(decision.refusal).toBeUndefined();
  });

  it('admits the reported anthropic-only minimax case: a cache key is dropped, not refused', () => {
    // Production 400 `cache.key` on minimax-coding-plan/DeepSeek-Flash (declared
    // protocols: anthropic-messages): an OpenAI-shaped client's `prompt_cache_key`
    // has no key-addressed cache slot on Anthropic or Gemini, so the structural gate
    // must admit the candidate and count the drop (ADR-0053 amendment).
    const request = req([userText], { cache: { key: 'session-abc' } });
    for (const wire of ['anthropic-messages', 'google-gemini'] as const) {
      const decision = pickDialWireDecision([wire], 'openai-responses', request);
      expect(decision.wire).toBe(wire);
      expect(decision.admitted).toBe(true);
      expect(decision.refusal).toBeUndefined();
      expect(decision.droppedCacheMarkers).toBe(1);
    }
    for (const wire of ['openai-chat', 'openai-responses'] as const) {
      const decision = pickDialWireDecision([wire], 'anthropic-messages', request);
      expect(decision.wire).toBe(wire);
      expect(decision.admitted).toBe(true);
      expect(decision.refusal).toBeUndefined();
      expect(decision.droppedCacheMarkers).toBeUndefined();
    }
  });

  it('admits a tool-result error marker where the wire re-encodes it in band', () => {
    // ADR-0054 §1: `tool_result_error` is a fact about a wire with NO representation
    // (`caps.toolResultError === 'none'`). Responses re-encodes the status into the
    // rendered output like the chat wires, so a failed tool result is ordinary agent
    // traffic again and the gate must not stand the candidate down.
    const decision = pickDialWireDecision(['openai-responses'], 'anthropic-messages', req([userText, errorToolResult]));
    expect(decision.admitted).toBe(true);
    expect(decision.refusal).toBeUndefined();
  });

  it('refuses another carrier\u2019s extension item', () => {
    const decision = pickDialWireDecision(['openai-chat'], 'anthropic-messages', req([userText, pluginTool]));
    expect(decision.admitted).toBe(false);
    expect(decision.refusal?.code).toBe('extension_item');
  });

  it('escalates to a wire that CAN carry the request instead of refusing', () => {
    // A custom (freeform) tool has no expression on the portable chat wire, so the scan
    // moves on to the wire that can carry it (ADR-0033 / protocol-matrix §8).
    const decision = pickDialWireDecision(
      ['openai-chat', 'openai-responses'],
      'anthropic-messages',
      req([userText], { tools: [customTool] }),
    );
    expect(decision.admitted).toBe(true);
    expect(decision.wire).toBe('openai-responses');
  });

  it('admits portable Chat after dropping builtin/custom tool definitions', () => {
    const builtinTool = { type: 'builtin', kind: 'web_search', config: {} } as const;
    const decision = pickDialWireDecision(
      ['openai-chat'],
      'anthropic-messages',
      req([userText], { tools: [customTool, builtinTool] }),
    );
    expect(decision.wire).toBe('openai-chat');
    expect(decision.admitted).toBe(true);
    expect(decision.refusal).toBeUndefined();
  });

  it('still refuses when the portable projection cannot cure the request', () => {
    // The projection removes the tool refusal (and folds portable-only controls),
    // not an unrelated one: a foreign extension item is still refused.
    const decision = pickDialWireDecision(
      ['openai-chat'],
      'anthropic-messages',
      req([userText, pluginTool], { tools: [customTool] }),
    );
    expect(decision.wire).toBe('openai-chat');
    expect(decision.admitted).toBe(false);
    expect(decision.refusal?.code).toBe('extension_item');
  });

  it('admits the reported deepseek-flash case: portable Chat folds a reasoning summary and drops custom tools', () => {
    // The reported 400 (`Unsupported on outbound protocol 'openai-chat':
    // Structured reasoning summaries`): a Responses-history request replayed with
    // hosted/custom tools and a non-empty reasoning item `summary[]` must be
    // admitted by portable Chat's own projection, never pre-judged here.
    const decision = pickDialWireDecision(
      ['openai-chat'],
      'anthropic-messages',
      req([
        { type: 'reasoning', summary: ['plan', 'check'] },
        userText,
      ], { tools: [customTool], reasoning: { summary: 'auto' } }),
    );
    expect(decision.wire).toBe('openai-chat');
    expect(decision.admitted).toBe(true);
    expect(decision.refusal).toBeUndefined();
  });

  it('admits Gemini includeThoughts on foreign wires through the portable projection', () => {
    const geminiThoughts: CanonicalRequest = req([userText], {
      vendor: { 'google-gemini': { includeThoughts: true } },
    });
    for (const wire of ['openai-chat', 'anthropic-messages', 'openai-responses']) {
      const decision = pickDialWireDecision([wire], 'google-gemini', geminiThoughts);
      expect(decision.wire).toBe(wire);
      expect(decision.admitted).toBe(true);
      expect(decision.refusal).toBeUndefined();
    }
  });

  it('keeps declaration order when the first wire drops what the later one places', () => {
    // ADR-0053 conformance with the ADR-0033 rule above it: a DROPPED marker is an
    // ADMISSION, so it must not be traded for a wire that places it natively — swapping
    // carriers re-renders the whole prompt and cold-starts the prefix cache.
    const decision = pickDialWireDecision(
      ['google-gemini', 'openai-chat'],
      'anthropic-messages',
      req([userText, cachedToolCall]),
    );
    expect(decision.wire).toBe('google-gemini');
    expect(decision.droppedCacheMarkers).toBe(1);
  });

  it('scans the Chat wire with its own strip policy, so a strip is not a refusal', () => {
    // Same request, Chat alone: the executor dials with `carrierExtensions: false`
    // and the marker is stripped on the way out — it must NOT be pre-judged here.
    const decision = pickDialWireDecision(['openai-chat'], 'anthropic-messages', req([userText, cachedToolCall]));
    expect(decision.admitted).toBe(true);
    expect(decision.refusal).toBeUndefined();
  });

  it('keeps the declared order when a wire ADMITS an error-marked tool result', () => {
    // Cache integrity, not fidelity, decides a tie: an error-marked tool result
    // used to re-order the dial set onto the `field` carrier, so one failed tool
    // call flipped the wire — and therefore every prompt byte — for that turn and
    // flipped it back on the next, cold-starting the prefix cache both ways.
    // Chat carries the marker in band, so it serves, and the declaration order
    // stands.
    const decision = pickDialWireDecision(
      ['openai-chat', 'anthropic-messages'],
      'google-gemini',
      req([userText, errorToolResult]),
    );
    expect(decision.wire).toBe('openai-chat');
    expect(decision.admitted).toBe(true);
    expect(decision.refusal).toBeUndefined();
  });

  it('no longer rescues onto the `field` carrier, because no wire refuses the shape', () => {
    // ADR-0054 §1 retired `tool_result_error`: Responses re-encodes the status in
    // band, so a failed tool result is not a reason to move the dial at all. The
    // scan used to skip Responses and land on Anthropic's `is_error` field; now the
    // first declared wire serves, which is also what keeps the prompt bytes stable.
    for (const protocols of [
      ['openai-responses', 'anthropic-messages'],
      ['google-gemini', 'anthropic-messages'],
    ] as const) {
      const decision = pickDialWireDecision([...protocols], 'openai-chat', req([userText, errorToolResult]));
      expect(decision.wire).toBe(protocols[0]);
      expect(decision.admitted).toBe(true);
      expect(decision.refusal).toBeUndefined();
    }
  });
});

describe('pickDialWireDecision — unknown wires stay eligible', () => {
  it('answers UNKNOWN for a plugin wire the capability matrix does not describe', () => {
    const decision = pickDialWireDecision(['qoder'], 'anthropic-messages', req([userText]));
    expect(decision.wire).toBe('qoder');
    expect(decision.admitted).toBeUndefined();
  });

  it('falls back to the declaration order and reports the gate\u2019s own refusal', () => {
    const decision = pickDialWireDecision(undefined, undefined, req([userText, errorToolResult]));
    // No protocols: `primaryProtocol(undefined)` fallback, scanned like any other.
    expect(decision.wire).toBe('openai-chat');
    expect(typeof decision.admitted).toBe('boolean');
  });
});

describe('pickDialWire — wire-only view stays in step', () => {
  it('agrees with the decision', () => {
    const request = req([userText, cachedToolCall]);
    const protocols = ['openai-responses', 'openai-chat'];
    expect(pickDialWire(protocols, 'anthropic-messages', request)).toBe(
      pickDialWireDecision(protocols, 'anthropic-messages', request).wire,
    );
  });
});

it('does not assign a known refusal to an unclassified plugin', () => {
  for (const protocols of [['qoder', 'openai-chat'], ['openai-chat', 'qoder']]) {
    const decision = pickDialWireDecision(protocols, undefined, req([{ type: 'compaction', payload: {} }]));
    expect(decision.wire).toBe('qoder');
    expect(decision.admitted).toBeUndefined();
    expect(decision.refusal).toBeUndefined();
  }
});

describe('pickDialWireDecision — model-gated modalities & lossless tool-result media (ADR-0063)', () => {
  const imageTurn: InputItem = {
    type: 'message',
    role: 'user',
    content: [
      { type: 'text', text: 'describe' },
      { type: 'image', source: { kind: 'url', url: 'https://example.test/a.png' } },
    ],
  };

  it('skips a text-only model on image input even when the wire supports images', () => {
    const decision = pickDialWireDecision(
      ['openai-chat'],
      'openai-chat',
      req([imageTurn]),
      { modalities: { input: ['text'], output: ['text'] } },
    );
    expect(decision.admitted).toBe(false);
    expect(decision.refusal?.code).toBe('image_part');
  });

  it('admits a multimodal model declaring image/pdf/audio on Chat and Responses', () => {
    const pdfReq = req([{
      type: 'message',
      role: 'user',
      content: [{ type: 'file', source: { kind: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' } }],
    }]);
    expect(pickDialWireDecision(['openai-chat'], undefined, pdfReq).admitted).toBe(false);
    expect(pickDialWireDecision(['openai-chat'], undefined, pdfReq, { modalities: { input: ['text', 'pdf'] } }).admitted).toBe(true);

    const audioReq = req([{
      type: 'message',
      role: 'user',
      content: [{ type: 'audio', source: { kind: 'base64', mediaType: 'audio/wav', data: 'UklGRg==' } }],
    }]);
    expect(pickDialWireDecision(['openai-responses'], undefined, audioReq).admitted).toBe(false);
    expect(pickDialWireDecision(['openai-responses'], undefined, audioReq, { modalities: { input: ['text', 'audio'] } }).admitted).toBe(true);
  });

  it('prefers a lossless native tool_result wire over a text-only wire on the same model when tool_result carries media', () => {
    const toolMediaReq = req([
      userText,
      { type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'shot', arguments: '{}' },
      {
        type: 'tool_result',
        callId: 'call_1',
        content: [
          { type: 'text', text: 'screenshot attached' },
          { type: 'image', source: { kind: 'url', url: 'https://example.test/shot.png' } },
        ],
      },
    ]);
    // Plain turn preserves declaration order (openai-chat).
    expect(pickDialWireDecision(['openai-chat', 'openai-responses'], 'openai-chat', req([userText])).wire).toBe('openai-chat');
    // Turn carrying tool_result media upgrades to openai-responses instead of degrading to [image omitted].
    expect(pickDialWireDecision(['openai-chat', 'openai-responses'], 'openai-chat', toolMediaReq).wire).toBe('openai-responses');
  });

  it('prefers a lossless native tool_result wire via portable projection when reasoning summary is present', () => {
    const reqWithSummaryAndMedia = req([
      userText,
      { type: 'reasoning', summary: ['thought summary'] },
      { type: 'tool_call', id: 'call_1', callId: 'call_1', name: 'shot', arguments: '{}' },
      {
        type: 'tool_result',
        callId: 'call_1',
        content: [
          { type: 'text', text: 'screenshot attached' },
          { type: 'image', source: { kind: 'url', url: 'https://example.test/shot.png' } },
        ],
      },
    ]);
    const decision = pickDialWireDecision(
      ['openai-chat', 'anthropic-messages'],
      'openai-chat',
      reqWithSummaryAndMedia,
      { modalities: { input: ['text', 'image'] } },
    );
    expect(decision.wire).toBe('anthropic-messages');
    expect(decision.admitted).toBe(true);
  });
});
