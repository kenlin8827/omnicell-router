/**
 * Production replay: mid-conversation system instructions (ADR-0051).
 *
 * The fixture is a sanitized extract of the live Claude Code session
 * `06999470-fa86-4383-bf26-545cead9210b` (capture 2026-12-12: 372 inference
 * requests, 307 of them carrying a `system` message AFTER the first user turn).
 * Every item also carries the `before` digest of the body this gateway ACTUALLY
 * sent upstream at the time — exactly one `system` message at index 0, i.e. the
 * mid-conversation instruction hoisted above the history it qualified.
 *
 * This is a pure transform replay: decode → plan → encode. Nothing here builds a
 * provider, a fetch, or an HTTP client, so it cannot reach an upstream host.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { CanonicalRequest, MessageItem, ModelRegistration } from '../../src/ir/types.js';
import {
  anthropicRequestToIR,
  canonicalToAnthropicPayload,
  MID_CONVERSATION_SYSTEM_BETA,
  MID_CONVERSATION_SYSTEM_CLEAR_AT_BETA,
  requiredBetaTokens,
} from '../../src/ir/adapters/anthropic-messages.js';
import { irToChatRequest } from '../../src/ir/adapters/openai-chat.js';
import { canonicalToResponsesPayload } from '../../src/ir/adapters/openai-responses.js';
import { canonicalToGooglePayload } from '../../src/ir/adapters/google-gemini.js';
import { planCacheMarkers } from '../../src/ir/cache-markers.js';
import {
  CLEAR_AT_NEXT_USER_MESSAGE,
  isSystemItem,
  isUserTurn,
  planSystemPlacement,
  systemItemText,
  systemPlacementFor,
} from '../../src/ir/system-placement.js';
import { PromptOptimizer } from '../../src/pipeline/prompt-optimizer.js';
import { restoreSystemItems } from '../../src/compression/index.js';

const FIXTURE_FILE = path.join(import.meta.dir, '..', 'fixtures', 'ir', 'prod-mid-system-replay.json');
const fixtureSource = readFileSync(FIXTURE_FILE, 'utf8');

/** One captured Anthropic request, as sanitized into the fixture. */
interface ReplayRequest {
  requestId: string;
  turnIndex: number | null;
  model: string;
  stream: boolean;
  maxTokens: number;
  topSystemChars: number;
  topSystem: Array<{ type: string; text?: string; cache_control?: Record<string, unknown> }>;
  droppedReasoningParts: number;
  messages: Array<Record<string, any>>;
  tools: Array<{ name: string; description: string; input_schema: unknown; cache_control?: Record<string, unknown> }>;
  toolCount: number;
  betas: string[];
  before: {
    requestLine: string;
    model: string;
    roles: string[];
    systemIndices: number[];
    systemChars: number[];
    midSystemIndices: number[];
    totalChars: number;
  };
}

/** The production route these requests were served by (deepseek / openai-chat). */
const productionModel = { id: 'deepseek/deepseek-v4-pro', provider: 'deepseek', upstreamModel: 'deepseek-v4-pro' } as ModelRegistration;

const fixture = JSON.parse(fixtureSource) as { stats: Record<string, unknown>; items: ReplayRequest[] };
const requests = fixture.items;

/** The wire body the client sent, rebuilt from the fixture. */
function wireBody(item: ReplayRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: item.model,
    stream: item.stream,
    max_tokens: item.maxTokens,
    messages: item.messages,
  };
  const system = (item.topSystem ?? []).filter((block) => block && typeof block.text === 'string' && block.text.length > 0);
  if (system.length) body.system = system;
  if (item.tools.length) {
    body.tools = item.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.input_schema,
      ...(tool.cache_control ? { cache_control: tool.cache_control } : {}),
    }));
  }
  return body;
}

/** Facts the client established, read back off the canonical request. */
interface ClientFacts {
  ir: CanonicalRequest;
  /** System texts the client placed after the first user turn, in client order. */
  midTexts: string[];
  /** Index in `ir.input` of each of those items. */
  midIndexes: number[];
}

function decode(item: ReplayRequest): ClientFacts {
  const ir = anthropicRequestToIR(wireBody(item));
  const midTexts: string[] = [];
  const midIndexes: number[] = [];
  let seenTurn = false;
  for (const [index, entry] of ir.input.entries()) {
    if (isSystemItem(entry) && seenTurn) {
      midTexts.push(systemItemText(entry, () => ''));
      midIndexes.push(index);
    }
    if (isUserTurn(entry)) seenTurn = true;
  }
  return { ir, midTexts, midIndexes };
}

type WireMessage = { role: string; content?: unknown };
const chatMessages = (payload: unknown): WireMessage[] => (payload as { messages: WireMessage[] }).messages;
const roleAt = (message: WireMessage): string => message.role;
const textOf = (message: WireMessage): string => (typeof message.content === 'string' ? message.content : '');

/**
 * The same canonical request with the Anthropic carrier extensions removed: cache
 * breakpoints (any spelling) and tool-result error markers. A generic wire has no
 * slot for either and REFUSES them rather than leaking the field (prompt-integrity
 * gate), so the documented-fold shape is measured on a body such a route can send.
 */
function withoutCarrierCache(ir: CanonicalRequest): CanonicalRequest {
  const clone = JSON.parse(JSON.stringify(ir)) as unknown;
  const strip = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    for (const entry of Array.isArray(value) ? value : [value]) {
      for (const key of ['cache', 'systemCache', 'isError']) delete (entry as Record<string, unknown>)[key];
      for (const nested of Object.values(entry as Record<string, unknown>)) strip(nested);
    }
  };
  strip(clone);
  return clone as CanonicalRequest;
}
const isSystemRole = (message: WireMessage): boolean => message.role === 'system' || message.role === 'developer';
const systemIndices = (messages: WireMessage[]): number[] =>
  messages.map((message, index) => (isSystemRole(message) ? index : -1)).filter((index) => index >= 0);

// ── Guards on the fixture itself ────────────────────────────────────────────

describe('replay fixture', () => {
  it('carries no credential material', () => {
    // `sk-` needs 8 follow-up characters so prose fragments like "task-id" or
    // "risk-notice" are not mistaken for a key.
    expect(fixtureSource).not.toMatch(/authorization|api[-_]?key|\b(?:sk|pk)-[A-Za-z0-9]{8,}\b|bearer\s+[A-Za-z0-9]{8,}/i);
  });

  it('covers the request shapes the decision depends on', () => {
    const withMid = requests.filter((item) => decode(item).midTexts.length > 0);
    expect(withMid.length).toBeGreaterThanOrEqual(5);
    expect(requests.some((item) => item.toolCount === 0)).toBe(true);           // the side-call shape
    expect(requests.some((item) => item.turnIndex === null)).toBe(true);        // side call, no turn
    expect(requests.some((item) => decode(item).midTexts.length === 0)).toBe(true); // baseline
    expect(requests.some((item) => decode(item).midTexts.length >= 3)).toBe(true);   // several in one turn
    expect(requests.some((item) => (item.before.roles ?? []).includes('tool'))).toBe(true); // tool-result turns
  });
});

// ── What the gateway sent before ADR-0051 ───────────────────────────────────

describe('the captured upstream bodies (defect record)', () => {
  it('hoisted every mid-conversation instruction into one leading system message', () => {
    const hoisted = requests.filter((item) => decode(item).midTexts.length > 0);
    expect(hoisted.length).toBeGreaterThan(0);
    for (const item of hoisted) {
      expect(item.before.requestLine).toContain('api.deepseek.com/chat/completions');
      expect(item.before.systemIndices).toEqual([0]);
      expect(item.before.midSystemIndices).toEqual([]);
      // The hoisted block carries the relocated instruction on top of the
      // session-wide system text: that is the size inflation ADR-0051 §1 records.
      expect(item.before.systemChars[0]!).toBeGreaterThan(item.topSystemChars);
    }
  });
});

// ── Decision sites, replayed ────────────────────────────────────────────────

describe('normalizeMessages (pipeline/prompt-optimizer)', () => {
  it('leaves a production input order untouched', () => {
    for (const item of requests) {
      const { ir } = decode(item);
      const shape = (input: readonly unknown[]) => input.map((entry) => (entry as MessageItem).type).join(',');
      expect(shape(PromptOptimizer.normalizeMessages(ir))).toBe(shape(ir.input));
    }
  });
});

describe('planSystemPlacement (the one boundary computation)', () => {
  it('keeps every captured instruction in midConversation, none in leading', () => {
    for (const item of requests) {
      const { ir, midTexts } = decode(item);
      const plan = planSystemPlacement(ir.input);
      // All session-wide text rides in the top-level `system` field, so the
      // canonical request has no leading system item to front-load.
      expect(plan.leading).toEqual([]);
      expect(plan.expired).toEqual([]); // no captured request carries `clear_at`
      expect(plan.midConversation.map((entry) => systemItemText(entry, () => ''))).toEqual(midTexts);
    }
  });
});

describe('openai-chat wire (the production target)', () => {
  it('places each instruction after the turn it qualifies', () => {
    for (const item of requests) {
      const { ir, midTexts, midIndexes } = decode(item);
      const payload = irToChatRequest(ir, item.before.model, { carrierExtensions: false });
      const messages = chatMessages(payload);
      if (!midTexts.length) {
        // Zero-mid baseline: the shape is unchanged from what was sent before.
        expect(systemIndices(messages)).toEqual(item.before.systemIndices);
        continue;
      }
      const firstUser = messages.findIndex((message) => roleAt(message) === 'user');
      expect(firstUser).toBeGreaterThanOrEqual(0);
      expect(systemIndices(messages).filter((index) => index > firstUser)).toHaveLength(midTexts.length);
      for (const index of midIndexes) {
        const text = systemItemText(ir.input[index] as MessageItem, () => '');
        const at = messages.findIndex((message) => isSystemRole(message) && textOf(message) === text);
        expect(at).toBeGreaterThan(-1);
        expect(at).toBeGreaterThan(firstUser);
      }
    }
  });

  it('loses no prompt text and keeps tool definitions (prompt-integrity gate)', () => {
    for (const item of requests) {
      const { ir } = decode(item);
      const payload = irToChatRequest(ir, item.before.model, { carrierExtensions: false });
      const messages = chatMessages(payload);
      const emitted = messages.map(textOf).filter((text) => text.length > 0);
      for (const [index, entry] of ir.input.entries()) {
        if (!isSystemItem(entry)) continue;
        const text = systemItemText(entry, () => '');
        if (!text) continue;
        expect(emitted.filter((candidate) => candidate === text).length).toBeGreaterThanOrEqual(1);
        void index;
      }
      // Every client tool definition survives with its schema.
      const tools = (payload as { tools?: Array<{ function?: { name: string; parameters?: unknown } }> }).tools ?? [];
      expect(tools).toHaveLength(item.toolCount);
      expect(tools.every((tool) => tool.function?.name && tool.function.parameters)).toBe(true);
    }
  });

  it('folds instead when the operator opts a route out (compatibility knob)', () => {
    for (const item of requests) {
      const { ir, midTexts } = decode(item);
      if (!midTexts.length) continue;
      const payload = irToChatRequest(ir, item.before.model, {
        carrierExtensions: false,
        compatibility: { foldMidConversationSystem: true },
      });
      const messages = chatMessages(payload);
      expect(systemIndices(messages)).toEqual([0]); // one leading system block, as before ADR-0051
      const merged = textOf(messages[0]!);
      for (const text of midTexts) expect(merged).toContain(text);
    }
  });
});

describe('anthropic-messages wire (same carrier)', () => {
  it('emits a standalone system block per mid instruction and reports the beta', () => {
    for (const item of requests) {
      const { ir, midTexts } = decode(item);
      const payload = canonicalToAnthropicPayload(ir, productionModel) as {
        system?: Array<{ text?: string }>;
        messages: Array<{ role: string; content?: Array<{ type: string; text?: string }> }>;
      };
      const leadingBlocks = (payload.system ?? []).map((block) => block.text ?? '').join('\n\n');
      const midBlocks = payload.messages.filter((message) => message.role === 'system');
      if (!midTexts.length) {
        expect(midBlocks).toEqual([]);
        continue;
      }
      expect(midBlocks).toHaveLength(midTexts.length);
      for (const [index, message] of midBlocks.entries()) {
        const text = (message.content ?? []).map((part) => part.text ?? '').join('');
        expect(text).toBe(midTexts[index]);
        // A hoist would put this text in the top-level system field instead.
        expect(leadingBlocks).not.toContain(text);
      }
      expect(requiredBetaTokens(payload as Record<string, any>)).toContain(MID_CONVERSATION_SYSTEM_BETA);
    }
  });

  it('folds into one system block when the knob is on', () => {
    for (const item of requests) {
      const { ir, midTexts } = decode(item);
      if (!midTexts.length) continue;
      const payload = canonicalToAnthropicPayload(ir, productionModel, { foldMidConversationSystem: true }) as {
        system?: Array<{ text?: string }>;
        messages: Array<{ role: string }>;
      };
      expect(payload.messages.some((message) => message.role === 'system')).toBe(false);
      const blocks = (payload.system ?? []).map((block) => block.text ?? '').join('\n\n');
      for (const text of midTexts) expect(blocks).toContain(text);
    }
  });
});

/** Wire message text, ignoring part boundaries. */
function wireText(wire: Record<string, any>): string {
  return (Array.isArray(wire.content) ? wire.content : [])
    .map((part: Record<string, any>) => (typeof part?.text === 'string' ? part.text : ''))
    .join('\n');
}

/** Fixture notes are multi-paragraph, so compare on collapsed whitespace. */
function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

describe('position-preserving wires', () => {
  it('keeps the instruction at its own index on Responses and drops it from `instructions`', () => {
    for (const item of requests) {
      const { ir, midIndexes } = decode(item);
      if (!midIndexes.length) continue;
      expect(systemPlacementFor('openai-responses')).toBe('mid-conversation');
      // `clear_at` is part of the contract, so the expectation is the PLAN, not "every mid text":
      // an instruction whose scope already passed is withheld instead of replayed.
      const live = planSystemPlacement(ir.input).midConversation;
      if (!live.length) continue;

      const payload = canonicalToResponsesPayload(withoutCarrierCache(ir), productionModel) as {
        instructions?: string;
        input: Array<Record<string, any>>;
      };
      for (const entry of live) {
        const text = systemItemText(entry) ?? '';
        if (!text) continue;
        // Never hoisted into the prompt-level slot ...
        expect(payload.instructions ?? '').not.toContain(text);
        // ... and never dropped: it rides its own message item, at its own index.
        // Compared on collapsed whitespace, because the fixture's notes are multi-paragraph.
        const at = payload.input.findIndex((wire) => wire.type === 'message'
          && (wire.role === 'system' || wire.role === 'developer')
          && collapse(wireText(wire)).includes(collapse(text).slice(0, 40)));
        expect(at).toBeGreaterThan(0);
      }
      // Nothing else was promoted into the system role either.
      expect(payload.input.filter((wire) => wire.role === 'system' || wire.role === 'developer').length)
        .toBe(live.length);
    }
  });

  it('folds only when the operator declared the opt-out', () => {
    const item = requests.find((entry) => planSystemPlacement(withoutCarrierCache(decode(entry).ir).input)
      .midConversation.length > 0)!;
    const { ir } = decode(item);
    const live = planSystemPlacement(ir.input).midConversation;
    const payload = canonicalToResponsesPayload(withoutCarrierCache(ir), productionModel, false, {
      foldMidConversationSystem: true,
    }) as { instructions?: string; input: Array<Record<string, any>> };
    // The text still reaches the model — it loses its position, which is the whole point of the
    // escape hatch for a host that refuses a mid-list system item.
    for (const entry of live) {
      const text = systemItemText(entry) ?? '';
      if (text) expect(payload.instructions ?? '').toContain(text);
    }
    expect(payload.input.some((wire) => wire.role === 'system' || wire.role === 'developer')).toBe(false);
  });
});

describe('single-slot wires (documented fold)', () => {
  it('keeps the instruction text in the one available slot', () => {
    for (const item of requests) {
      const { ir, midTexts } = decode(item);
      expect(systemPlacementFor('google-gemini')).toBe('fold');

      const folded = withoutCarrierCache(ir);
      const geminiPayload = canonicalToGooglePayload(folded, productionModel) as { systemInstruction?: { parts?: Array<{ text?: string }> }; contents: unknown[] };
      for (const text of midTexts) {
        expect((geminiPayload.systemInstruction?.parts ?? []).map((part) => part.text ?? '').join('\n\n')).toContain(text);
      }
      // The fold must not also leave the item in the body it was quoted from.
      expect(JSON.stringify(geminiPayload.contents)).not.toContain('"role":"system"');
    }
  });

  it('translates a declared breakpoint where the wire can place it and refuses where it cannot', () => {
    // Production items carry `cache_control` on a mid-conversation instruction (the
    // compaction note). ADR-0052: a wire that can place a marker translates it instead of
    // answering a refusal that would have cost the operator the whole candidate. On this
    // capture the marker rides a system item, which Responses folds WITH the text it marks
    // (instructions has no breakpoint slot), so the load-bearing assertion is that the text
    // survives the fold. Gemini has no marker field but caches the stable prefix implicitly,
    // so ADR-0053 absorbs the marker there: still nothing forwarded to a strict upstream and
    // still nothing dropped SILENTLY — the drop is counted on the plan the trace reports. The
    // item/part slot translation itself is pinned in tests/ir/responses-cache.
    const cached = requests.find((item) => {
      const { ir, midIndexes } = decode(item);
      return midIndexes.some((index) => {
        const entry = ir.input[index] as Record<string, any>;
        return Boolean(entry.cache) || (Array.isArray(entry.content) ? entry.content : []).some((part: Record<string, any>) => part?.cache);
      });
    });
    expect(cached).toBeDefined();
    const { ir, midTexts } = decode(cached!);
    const payload = canonicalToResponsesPayload(ir, productionModel) as { instructions?: string; input: Array<Record<string, any>> };
    // A marked system item is emitted as an input item (the fold leaves anything carrying a
    // breakpoint in place so the marker keeps its position), so the text lives in one of the
    // two slots — never in neither.
    const carried = [
      payload.instructions ?? '',
      ...payload.input.flatMap((entry) => (Array.isArray(entry.content)
        ? entry.content.map((part: Record<string, any>) => part?.text ?? '')
        : [typeof entry.content === 'string' ? entry.content : ''])),
    ].join('\n\n');
    for (const text of midTexts) expect(carried).toContain(text);

    const plan = planCacheMarkers(ir, 'google-gemini');
    expect(plan.absorbed).toBeGreaterThan(0);
    expect(plan.verdicts.some((verdict) => verdict.tier === 'none')).toBe(false);
    const google = canonicalToGooglePayload(ir, productionModel);
    // Absorbed, not forwarded: the marker has no field on this wire and must not leak into one.
    expect(JSON.stringify(google)).not.toContain('cache_control');
  });
});

describe('capability table', () => {
  it('declares position only where the wire carries it', () => {
    expect(systemPlacementFor('openai-chat')).toBe('mid-conversation');
    expect(systemPlacementFor('anthropic-messages')).toBe('mid-conversation');
    expect(systemPlacementFor('openai-responses')).toBe('mid-conversation');
    expect(systemPlacementFor('google-gemini')).toBe('fold');
    // The knob overrides the table, never the other way round.
    expect(systemPlacementFor('openai-responses', { foldMidConversationSystem: true })).toBe('fold');
    expect(systemPlacementFor('openai-chat', { foldMidConversationSystem: true })).toBe('fold');
    expect(systemPlacementFor('google-gemini', { foldMidConversationSystem: false })).toBe('fold');
  });
});

describe('headroom restore (compression/index)', () => {
  it('re-inserts an echoed instruction in place and appends a dropped one', () => {
    for (const item of requests) {
      const { ir, midTexts, midIndexes } = decode(item);
      if (!midTexts.length) continue;
      const original = ir.input;
      const firstTurn = original.findIndex(isUserTurn);

      // Echo arm: the sidecar kept the instruction, possibly reworded — the
      // ORIGINAL item must come back, after the turn it qualifies.
      const echo = original.map((entry, index) =>
        midIndexes.includes(index)
          ? ({ type: 'message', role: 'system', content: [{ type: 'text', text: `${midTexts[midIndexes.indexOf(index)]} [rewritten]` }] } as MessageItem)
          : entry,
      );
      const restored = restoreSystemItems(original, echo);
      for (const [position, index] of midIndexes.entries()) {
        void index;
        const at = restored.findIndex((entry) => isSystemItem(entry) && systemItemText(entry, () => '') === midTexts[position]);
        expect(at).toBeGreaterThan(firstTurn);
      }

      // Dropped arm: the sidecar removed it. It is appended at the END, never
      // hoisted above the history it qualified.
      const dropped = original.filter((entry, index) => !midIndexes.includes(index));
      const appended = restoreSystemItems(original, dropped);
      const kept = appended.filter((entry) => isSystemItem(entry) && midTexts.includes(systemItemText(entry, () => '')));
      expect(kept).toHaveLength(midTexts.length);
      expect(appended.slice(0, firstTurn).every((entry) => !isSystemItem(entry))).toBe(true);

      // There is no folded-projection arm to test, because a folded projection
      // cannot occur: the headroom projection is built with no `compatibility`, so
      // the Chat encoder gives every mid instruction its own message. Pinning that
      // here is what keeps `restoreSystemItems` from ever needing a hoisting
      // write-back — the pre-ADR one front-loaded the very items ADR-0051 protects.
      const projection = irToChatRequest({ ...ir, input: original }, ir.model);
      expect(projection.messages.slice(1).some((m) => m.role === 'system' || m.role === 'developer')).toBe(true);
    }
  });
});

describe('clear_at expiry (synthetic — the capture carries none)', () => {
  const rule = 'Only offer a coffee break when the user mentions being tired.';

  function withClearAt(clearAt: string | null): CanonicalRequest {
    return anthropicRequestToIR({
      model: 'pro',
      max_tokens: 8192,
      system: [{ type: 'text', text: 'You are a careful assistant.' }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Hi.' }] },
        // Message level, as Claude Code writes it; the block-level spelling is a
        // separate case below.
        { role: 'system', content: [{ type: 'text', text: rule }], ...(clearAt ? { clear_at: clearAt } : {}) },
        { role: 'assistant', content: [{ type: 'text', text: 'Hello.' }] },
        { role: 'user', content: [{ type: 'text', text: 'And now?' }] },
      ],
    });
  }

  it('expires an instruction once its turn has passed', () => {
    const plan = planSystemPlacement(withClearAt(CLEAR_AT_NEXT_USER_MESSAGE).input);
    expect(plan.midConversation).toEqual([]);
    expect(plan.expired.map((entry) => systemItemText(entry, () => ''))).toEqual([rule]);
  });

  it('withholds the expired instruction on every wire', () => {
    const ir = withClearAt(CLEAR_AT_NEXT_USER_MESSAGE);
    expect(chatMessages(irToChatRequest(ir, 'deepseek-v4-pro', { carrierExtensions: false })).some((message) => textOf(message).includes(rule))).toBe(false);
    expect(JSON.stringify(canonicalToAnthropicPayload(ir, productionModel))).not.toContain(rule);
    expect(JSON.stringify(canonicalToResponsesPayload(ir, productionModel))).not.toContain(rule);
    expect(JSON.stringify(canonicalToGooglePayload(ir, productionModel))).not.toContain(rule);
  });

  it('keeps an instruction with no clear_at in place', () => {
    const ir = withClearAt(null);
    expect(planSystemPlacement(ir.input).midConversation).toHaveLength(1);
    const payload = canonicalToAnthropicPayload(ir, productionModel) as Record<string, any>;
    expect((payload.messages as WireMessage[]).some((message) => message.role === 'system')).toBe(true);
    expect(requiredBetaTokens(payload)).toContain(MID_CONVERSATION_SYSTEM_BETA);
  });

  it('stamps the clear_at beta only when the field is carried outward', () => {
    const ir = anthropicRequestToIR({
      model: 'pro',
      max_tokens: 8192,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Hi.' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Hello.' }] },
        { role: 'user', content: [{ type: 'text', text: 'And now?' }] },
        // Trailing: the instruction arrives WITH the turn now being answered, so its
        // next user message has not been seen yet and the field is still live. An
        // instruction quoted from earlier history is the expired case below.
        { role: 'system', content: [{ type: 'text', text: rule }], clear_at: CLEAR_AT_NEXT_USER_MESSAGE },
      ],
    });
    // Live instruction: the field rides outward, so the beta that unlocks it must too.
    const live = canonicalToAnthropicPayload(ir, productionModel) as Record<string, any>;
    expect(JSON.stringify(live)).toContain(rule);
    expect(requiredBetaTokens(live)).toContain(MID_CONVERSATION_SYSTEM_CLEAR_AT_BETA);

    // Once its turn has passed the item is expired, nothing carries outward, and
    // a beta for an absent field would advertise a payload the body does not have.
    const payload = canonicalToAnthropicPayload(withClearAt(CLEAR_AT_NEXT_USER_MESSAGE), productionModel) as Record<string, any>;
    expect(JSON.stringify(payload)).not.toContain(rule);
    expect(requiredBetaTokens(payload)).not.toContain(MID_CONVERSATION_SYSTEM_CLEAR_AT_BETA);
  });

  it('accepts the content-block spelling of clear_at', () => {
    // The vendor's own 400 grammar reports the field under `messages.N.content.M`,
    // so a block-level declaration must not be dropped.
    const ir = anthropicRequestToIR({
      model: 'pro',
      max_tokens: 8192,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Hi.' }] },
        { role: 'system', content: [{ type: 'text', text: rule, clear_at: CLEAR_AT_NEXT_USER_MESSAGE }] },
        { role: 'user', content: [{ type: 'text', text: 'And now?' }] },
      ],
    });
    expect(planSystemPlacement(ir.input).expired).toHaveLength(1);
    // The scope must survive onto the item, not merely bucket it.
    expect((ir.input[1] as MessageItem).clearAt).toBe(CLEAR_AT_NEXT_USER_MESSAGE);
  });

  it('treats an unknown clear_at value as absent', () => {
    const plan = planSystemPlacement(withClearAt('next_turn').input);
    expect(plan.expired).toEqual([]);
    expect(plan.midConversation.map((entry) => systemItemText(entry, () => ''))).toContain(rule);
  });

  it('never expires a leading instruction', () => {
    const ir = anthropicRequestToIR({
      model: 'pro',
      max_tokens: 8192,
      system: [{ type: 'text', text: 'Session-wide rule.' }],
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'First-turn rule.', clear_at: CLEAR_AT_NEXT_USER_MESSAGE }] },
        { role: 'user', content: [{ type: 'text', text: 'Hi.' }] },
        { role: 'user', content: [{ type: 'text', text: 'Again?' }] },
      ],
    });
    const plan = planSystemPlacement(ir.input);
    expect(plan.leading.map((entry) => systemItemText(entry, () => ''))).toContain('First-turn rule.');
    expect(plan.expired).toEqual([]);
  });
});
