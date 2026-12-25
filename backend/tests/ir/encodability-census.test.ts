import { describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IrUnsupportedError } from '../../src/ir/errors.js';
import { assertCanonicalRequestSupported } from '../../src/ir/validate.js';
import { irToChatRequest } from '../../src/ir/adapters/openai-chat.js';
import { canonicalToResponsesPayload } from '../../src/ir/adapters/openai-responses.js';
import { canonicalToAnthropicPayload } from '../../src/ir/adapters/anthropic-messages.js';
import { canonicalToGooglePayload } from '../../src/ir/adapters/google-gemini.js';
import { CanonicalRequest, ModelRegistration } from '../../src/config/types.js';

/**
 * ENCODABILITY CENSUS (ADR-0054).
 *
 * `capabilities.ts` calls itself the executable feature matrix, but nothing
 * checked that a declared tier matches what the codecs actually do — which is
 * how `midConversationSystem: false` on Responses and `toolResultError: 'none'`
 * on Responses (against `'inband'` on Gemini and Chat) survived unreviewed.
 * This test is that check: for every shape below, each CORE wire must answer
 * with the exact verdict the ledger records.
 *
 * The ledger is deliberately a RECORD OF TODAY, not an aspiration: a refused
 * shape stays refused until the commit that implements it also flips its row
 * (and, if the row was `permanent`, rewrites the reason). That is why the
 * assertions compare against the file instead of demanding zero refusals — a
 * test that demanded a clean census would freeze today's gaps into the spec.
 *
 * Every refused code must own a row in `refusals` (status + reason + ADR), and
 * every row must be observed by a case. A new refusal code with no row is red,
 * which is the point: "why do we refuse X on Y?" always has an owner.
 *
 * Regenerate after an intentional change:
 *   OCR_CENSUS_UPDATE=1 bun --no-env-file scripts/test-isolated.ts ir/encodability-census
 * then REVIEW the diff — the file is the decision, not a snapshot artifact.
 */

const WIRES = ['openai-chat', 'openai-responses', 'anthropic-messages', 'google-gemini'] as const;
type Wire = (typeof WIRES)[number];

const MODEL = { id: 'm', upstreamModel: 'upstream-m', protocol: 'openai-chat' } as unknown as ModelRegistration;

/**
 * The carrier-extension policy the REAL chat executors dial with.
 *
 * `providers/executors/openai-chat.ts` and the plugin chat bridge both pass
 * `carrierExtensions: false`, which `irToChatRequest` turns into the gate's
 * `stripCarrierExtensions`. A census that measured the strict path instead would
 * report refusals no client can actually hit.
 */
const CARRIER_EXTENSIONS_FOR_CENSUS = false;

const LEDGER_PATH = join(import.meta.dir, '..', 'fixtures', 'ir', 'prod-encodability-census.json');

interface LedgerCase {
  id: string;
  /** Why this shape exists in the census (the production fact behind it). */
  why: string;
  expected: Record<Wire, string | null>;
}

interface LedgerRefusal {
  code: string;
  wires: Wire[];
  status: 'temporary' | 'permanent';
  reason: string;
  adr: string;
}

interface LedgerDivergence {
  /** Case id + wire whose admission verdict and encoder disagree. */
  case: string;
  wire: Wire;
  /** The code the ENCODER raised even though admission said the shape was fine. */
  code: string;
  /** Why the divergence exists and what closes it. */
  reason: string;
}

interface Ledger {
  kind: string;
  version: number;
  note: string;
  cases: LedgerCase[];
  refusals: LedgerRefusal[];
  divergences: LedgerDivergence[];
}

const text = (value: string) => ({ type: 'text' as const, text: value });
const user = (value: string) => ({ type: 'message' as const, role: 'user' as const, content: [text(value)] });
const system = (value: string) => ({ type: 'message' as const, role: 'system' as const, content: [text(value)] });
const toolResult = (callId: string, content: string, isError?: boolean) => ({
  type: 'tool_result' as const,
  callId,
  content: [text(content)],
  ...(isError === undefined ? {} : { isError }),
});
const toolCall = (callId: string, name: string, args: string) => ({
  type: 'tool_call' as const,
  // Both, always: every inbound carrier mints `id` (the wire's tool-use id) and
  // `callId` (the round-trip key). The Responses encoder reads `id`
  // (`openai-responses.ts:463` `responsesToolItemId(item.id, custom)`), so a
  // case that omitted it would measure a shape no inbound decoder produces.
  id: callId,
  callId,
  name,
  arguments: args,
});
const fnTool = (name: string, extra: Record<string, unknown> = {}) => ({
  type: 'function' as const,
  function: { name, description: `${name} tool`, parameters: { type: 'object', properties: {} }, ...extra },
});

function request(over: Partial<CanonicalRequest>): CanonicalRequest {
  return {
    model: 'auto',
    stream: true,
    input: [user('hello')],
    ...over,
  } as CanonicalRequest;
}

/**
 * One builder per ledger case id. A case is a WIRE-LEVEL shape: it must be
 * expressible as a canonical request without naming a target wire, otherwise
 * the census would measure the test's own adaptation rather than the gateway's.
 */
const CASES: Record<string, () => CanonicalRequest> = {
  'plain-turn': () => request({
    input: [user('hello')],
    tools: [fnTool('read_file')],
  }),

  'mid-conversation-system': () => request({
    input: [
      user('hello'),
      toolCall('call_1', 'read_file', '{"path":"a"}'),
      toolResult('call_1', 'contents'),
      system("Today's date is 2026-12-13."),
      user('and now?'),
    ],
  }),

  'expired-mid-system': () => request({
    input: [
      user('hello'),
      { ...system('stale note'), clearAt: 'next_user_message' as const },
      user('next question'),
    ],
  }),

  'tool-result-error': () => request({
    input: [
      user('hello'),
      toolCall('call_1', 'read_file', '{}'),
      toolResult('call_1', 'ENOENT', true),
    ],
  }),

  // The 2026-12-15 production 400s arrived on the ANTHROPIC protocol (`/v1/messages`
  // tool_result carrying an image, routed to a text-only outbound wire): the gate
  // admitted the image part wire-level (`parts.image === true`) while the
  // chat/gemini encoders refused ("Chat tool messages carry text only") — a live §4
  // divergence with no case observing it. Both text-only tool slots now degrade every
  // non-text part in band (`[<kind> omitted]`, e.g. `[image omitted]`, and count
  // them on `degradedToolResultParts`), so every core wire carries the shape:
  // Anthropic/Responses pass the part through natively.
  'tool-result-media': () => request({
    input: [
      user('hello'),
      toolCall('call_1', 'take_screenshot', '{}'),
      {
        type: 'tool_result' as const,
        callId: 'call_1',
        content: [
          text('capture failed to attach'),
          { type: 'image' as const, source: { kind: 'url' as const, url: 'https://example.test/shot.png' } },
        ],
      },
    ],
  }),

  // An Anthropic-protocol `document` block inside `tool_result` (a PDF read by a
  // Claude-protocol client) becomes an IR `file` part; the wire-level chat parts
  // table has no file kind, so this used to refuse `file_part` before any encoder
  // ran. On a text-only tool-result slot the gate now admits every non-text part
  // and the encoder replaces it with `[file omitted]`; Anthropic/Responses carry
  // the document/file natively.
  'tool-result-document': () => request({
    input: [
      user('hello'),
      toolCall('call_1', 'read_pdf', '{}'),
      {
        type: 'tool_result' as const,
        callId: 'call_1',
        content: [
          text('report attached'),
          { type: 'file' as const, source: { kind: 'base64' as const, mediaType: 'application/pdf', data: 'JVBERi0=' } },
        ],
      },
    ],
  }),

  'generation-stop': () => request({
    input: [user('hello')],
    generation: { stop: ['\n\n'] },
  }),

  'top-k': () => request({
    input: [user('hello')],
    generation: { topK: 40 },
  }),

  'anthropic-cache-control': () => request({
    input: [
      { type: 'message', role: 'system', content: [text('sys')], cache: { type: 'ephemeral' } },
      { type: 'message', role: 'user', content: [text('hello')], cache: { type: 'ephemeral' } },
    ],
    tools: [{ ...fnTool('read_file'), function: { ...fnTool('read_file').function, cache: { type: 'ephemeral' } } }],
  }),

  // The retention window is kept beside the key so the census still exercises the
  // lifetime refusal on wires that drop the key (ADR-0054's historical example
  // `responses-prompt-cache-key × openai-chat = cache_retention` relied on this shape).
  'responses-prompt-cache-key': () => request({
    input: [user('hello')],
    cache: { key: 'session-abc', retention: '24h' },
  }),

  'responses-prompt-cache-options': () => request({
    input: [user('hello')],
    cache: { options: { mode: 'explicit' } },
  }),

  // ADR-0053: one request carrying a marker at EVERY site — part, item, tool
  // definition, request-level retention. OpenAI Chat/Responses admit it; Anthropic
  // and Gemini drop the breakpoints but still refuse the request-level lifetime
  // (a lifetime is not a hint). Byte-identity of every dropped marker is pinned in
  // tests/ir/cache-dropped; this case pins the remaining refusal and its code.
  'every-cache-marker-at-once': () => request({
    input: [
      { type: 'message', role: 'system', content: [text('sys')], cache: { type: 'ephemeral' } },
      {
        type: 'message',
        role: 'user',
        content: [{ ...text('hello'), cache: { type: 'ephemeral' } }, text('world')],
        cache: { type: 'ephemeral' },
      },
      { ...toolCall('call_1', 'read_file', '{}'), cache: { type: 'ephemeral' } },
      toolResult('call_1', 'contents'),
    ],
    tools: [{ ...fnTool('read_file'), function: { ...fnTool('read_file').function, cache: { type: 'ephemeral' } } }],
    cache: { retention: '24h' },
  }),

  'responses-item-breakpoint': () => request({
    input: [
      { type: 'message', role: 'user', content: [text('hello')], cache: { type: 'ephemeral' } },
    ],
  }),

  'tool-strict': () => request({
    input: [user('hello')],
    tools: [fnTool('read_file', { strict: true })],
  }),

  'image-url': () => request({
    input: [
      {
        type: 'message',
        role: 'user',
        content: [text('what is this'), { type: 'image', source: { kind: 'url', url: 'https://example.test/a.png' } }],
      },
    ],
  }),

  'audio-part': () => request({
    input: [
      {
        type: 'message',
        role: 'user',
        content: [
          text('transcribe'),
          { type: 'audio', source: { kind: 'base64', mediaType: 'audio/wav', data: 'AAAA' } },
        ],
      },
    ],
  }),

  'anthropic-extension-part': () => request({
    input: [
      user('hello'),
      {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'extension',
            protocol: 'anthropic-messages',
            payload: { type: 'tool_reference', tool_name: 'read_file' },
          },
        ],
      },
    ],
  }),

  'custom-tool-kind': () => request({
    input: [user('hello')],
    tools: [{ type: 'custom', name: 'grammar', format: { type: 'grammar', syntax: 'lark', definition: 'start: x' } }],
  }),

  'custom-tool-call-history': () => request({
    input: [
      user('patch the file'),
      {
        ...toolCall('call_patch_1', 'apply_patch', '*** Begin Patch\n*** Update File: a.ts\n*** End Patch'),
        vendor: { 'openai-responses': { itemType: 'custom_tool_call' } },
      },
      {
        ...toolResult('call_patch_1', 'Success'),
        vendor: { 'openai-responses': { itemType: 'custom_tool_call_output' } },
      },
      user('continue'),
    ],
  }),

  'non-object-tool-call-arguments': () => request({
    input: [
      user('run the tool'),
      toolCall('call_bad_1', 'write_file', '{"path":"a.ts","content":"unterminated'),
      toolResult('call_bad_1', 'Error: Invalid JSON arguments', true),
      user('try again'),
    ],
  }),

  'reasoning-effort': () => request({
    input: [user('hello')],
    reasoning: { effort: 'high' },
  }),

  'structured-output': () => request({
    input: [user('hello')],
    text: { format: { type: 'json_schema', name: 'answer', schema: { type: 'object' } } },
  }),
};

function verdict(ir: CanonicalRequest, wire: Wire): string | null {
  try {
    assertCanonicalRequestSupported(ir, wire, { stripCarrierExtensions: wire === 'openai-chat' });
    return null;
  } catch (error) {
    if (error instanceof IrUnsupportedError) return error.code;
    throw error;
  }
}

function encode(ir: CanonicalRequest, wire: Wire): unknown {
  switch (wire) {
    case 'openai-chat':
      return irToChatRequest(ir, MODEL, { carrierExtensions: CARRIER_EXTENSIONS_FOR_CENSUS });
    case 'openai-responses':
      return canonicalToResponsesPayload(ir, MODEL);
    case 'anthropic-messages':
      return canonicalToAnthropicPayload(ir, MODEL);
    case 'google-gemini':
      return canonicalToGooglePayload(ir, MODEL);
  }
}

function census(): Record<string, Record<Wire, string | null>> {
  const rows: Record<string, Record<Wire, string | null>> = {};
  for (const [id, build] of Object.entries(CASES)) {
    const ir = build();
    const row = {} as Record<Wire, string | null>;
    for (const wire of WIRES) row[wire] = verdict(ir, wire);
    rows[id] = row;
  }
  return rows;
}

const ledger = JSON.parse(readFileSync(LEDGER_PATH, 'utf8')) as Ledger;

describe('encodability census (ADR-0054)', () => {
  test('every case answers each core wire with the recorded verdict', () => {
    const actual = census();
    for (const kase of ledger.cases) {
      expect(CASES[kase.id]).toBeDefined();
      for (const wire of WIRES) {
        expect({ id: kase.id, wire, code: actual[kase.id][wire] })
          .toEqual({ id: kase.id, wire, code: kase.expected[wire] });
      }
    }
  });

  test('the ledger and the case list describe the same set of shapes', () => {
    expect(ledger.cases.map((k) => k.id).sort()).toEqual(Object.keys(CASES).sort());
  });

  test('an admitted pair either encodes or is a RECORDED gate/encoder divergence', () => {
    // Admission saying "fine" while the codec then throws is the worst verdict
    // the gate can produce: the complaint arrives as an exception from inside
    // the executor instead of a 400 carrying a code the client can act on. The
    // census pins today's known divergences so a NEW one is red, and the ledger
    // row is the only place one may live.
    const actual = census();
    for (const [id, row] of Object.entries(actual)) {
      for (const wire of WIRES) {
        if (row[wire] !== null) continue;
        let thrown: string | null = null;
        try {
          encode(CASES[id](), wire);
        } catch (error) {
          thrown = error instanceof IrUnsupportedError ? error.code : String(error);
        }
        const recorded = ledger.divergences.find((d) => d.case === id && d.wire === wire);
        expect({ id, wire, encoder: thrown, ledger: recorded?.code ?? null })
          .toEqual({ id, wire, encoder: recorded?.code ?? null, ledger: recorded?.code ?? null });
      }
    }
  });

  test('every recorded divergence is still a divergence, and states why', () => {
    const actual = census();
    for (const row of ledger.divergences) {
      expect(actual[row.case][row.wire]).toBeNull();
      expect(row.reason.length).toBeGreaterThan(40);
      // A row that no longer diverges must be DELETED, not left to rot: a stale
      // exemption silently re-authorises the next real one.
      let threw = false;
      try {
        encode(CASES[row.case](), row.wire);
      } catch {
        threw = true;
      }
      expect({ case: row.case, wire: row.wire, threw }).toEqual({ case: row.case, wire: row.wire, threw: true });
    }
  });

  test('the census encodes through the carrier-extension policy the executors use', () => {
    // The first draft of this census passed `stripCarrierExtensions`, an option
    // `irToChatRequest` does not read, and thereby measured a chat wire STRICTER
    // than any executor runs (`providers/executors/openai-chat.ts:42` and the
    // plugin chat bridge both dial with `carrierExtensions: false`). That dead
    // option is what produced the ledger's one recorded "divergence".
    expect(CARRIER_EXTENSIONS_FOR_CENSUS).toBe(false);
  });

  test('every refusal code owns a ledger row, and every row is observed', () => {
    const actual = census();
    const observed = new Map<string, Set<Wire>>();
    for (const row of Object.values(actual)) {
      for (const wire of WIRES) {
        const code = row[wire];
        if (code === null) continue;
        const wires = observed.get(code) ?? new Set<Wire>();
        wires.add(wire);
        observed.set(code, wires);
      }
    }
    const declared = new Map(ledger.refusals.map((r) => [r.code, [...r.wires].sort()]));
    expect([...observed.keys()].sort()).toEqual([...declared.keys()].sort());
    for (const [code, wires] of observed) {
      expect({ code, wires: [...wires].sort() }).toEqual({ code, wires: declared.get(code) });
    }
  });

  test('every refusal row states a status, a reason and an ADR', () => {
    for (const row of ledger.refusals) {
      expect(['temporary', 'permanent']).toContain(row.status);
      expect(row.reason.length).toBeGreaterThan(40);
      expect(row.adr).toMatch(/^ADR-\d{4}$/);
    }
  });
});

if (process.env.OCR_CENSUS_UPDATE === '1') {
  const actual = census();
  const observed = new Map<string, Wire[]>();
  for (const [id, row] of Object.entries(actual)) {
    const kase = ledger.cases.find((k) => k.id === id) ?? { id, why: '', expected: {} as Record<Wire, string | null> };
    kase.expected = row;
    if (!ledger.cases.some((k) => k.id === id)) ledger.cases.push(kase);
    for (const wire of WIRES) {
      const code = row[wire];
      if (code === null) {
        try {
          encode(CASES[id](), wire);
        } catch (error) {
          const raised = error instanceof IrUnsupportedError ? error.code : String(error);
          const known = ledger.divergences.find((d) => d.case === id && d.wire === wire);
          if (known) known.code = raised;
          else ledger.divergences.push({ case: id, wire, code: raised, reason: 'TODO: why admission admits this shape and the codec still throws.' });
        }
        continue;
      }
      const wires = observed.get(code) ?? [];
      if (!wires.includes(wire)) wires.push(wire);
      observed.set(code, wires);
    }
  }
  for (const [code, wires] of observed) {
    const existing = ledger.refusals.find((r) => r.code === code);
    if (existing) existing.wires = wires.sort();
    else ledger.refusals.push({ code, wires: wires.sort(), status: 'temporary', reason: 'TODO: state why this wire cannot carry the shape.', adr: 'ADR-0054' });
  }
  writeFileSync(LEDGER_PATH, `${JSON.stringify(ledger, null, 2)}\n`);
}
