import type { CanonicalResponse, InputItem, OutputItem } from '../ir/types.js';
import type { ModelRegistration } from '../config/types.js';
import { chatRequestToIR, irToChatRequest, irToChatResponse } from '../ir/adapters/openai-chat.js';
import {
  anthropicRequestToIR,
  canonicalToAnthropicPayload,
  canonicalToAnthropicResponse,
} from '../ir/adapters/anthropic-messages.js';
import {
  canonicalToResponsesPayload,
  responsesInputToIR,
  responsesRequestToIR,
} from '../ir/adapters/openai-responses.js';
import { canonicalToResponsesObject } from '../ir/adapters/openai-responses-output.js';
import { canonicalToGooglePayload } from '../ir/adapters/google-gemini.js';
import { canonicalToGoogleResponseObject, googleRequestToIR } from '../ir/adapters/google-gemini-compat.js';
import { foldReasoningSummaryResponse, stripSignedResponseForChat } from '../ir/portable-chat-compat.js';
import { stripContentPartSignatures, stripForeignSignatureResponse } from '../ir/signature-issuer.js';
import { canonicalToolArgs } from '../ir/tool-identity.js';
import { isNativeChainWire, nativeChainCanonicalJson, sha256Hex, type NativeChainWire } from './scope.js';
import type { NativeChainNodeDraft } from './types.js';

const PROJECTION_MODEL = {
  id: 'native-chain-projection',
  provider: 'native-chain',
  wire: 'openai-chat',
  upstreamModel: 'native-chain-projection',
  modalities: {
    input: ['text', 'image', 'audio', 'video', 'pdf'],
    output: ['text', 'image', 'audio'],
  },
  compatibility: {
    multimodalToolResult: true,
    chatFileInput: true,
    chatAudioInput: true,
    chatAudioOutput: true,
  },
} as unknown as ModelRegistration;

function isSystemItem(item: InputItem): boolean {
  return item.type === 'message' && (item.role === 'system' || item.role === 'developer');
}

/** System/developer instructions are re-sent by the client every time and never
 *  carry conversation-native opaque state; excluding them keeps a system prompt
 *  edit from invalidating upstream reasoning state. */
export function withoutSystemItems(input: readonly InputItem[]): InputItem[] {
  return input.filter((item) => !isSystemItem(item));
}

function stripCacheDeep<T>(value: T): T {
  if (Array.isArray(value)) return value.map((entry) => stripCacheDeep(entry)) as T;
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (key === 'cache' || key === 'prompt_cache_breakpoint') continue;
    out[key] = stripCacheDeep(entry);
  }
  return out as T;
}

function normalizeThroughSurface(input: InputItem[], wire: NativeChainWire): InputItem[] | null {
  const clean = stripCacheDeep(withoutSystemItems(input));
  if (clean.length === 0) return [];
  try {
    if (wire === 'openai-chat') {
      const wireReq = irToChatRequest(
        { model: 'proj', stream: false, input: clean },
        'proj',
        { carrierExtensions: false, model: PROJECTION_MODEL },
      );
      return withoutSystemItems(chatRequestToIR(wireReq).input);
    }
    if (wire === 'anthropic-messages') {
      const payload = canonicalToAnthropicPayload(
        { model: 'proj', stream: false, input: clean },
        PROJECTION_MODEL,
      ) as Record<string, unknown>;
      return withoutSystemItems(anthropicRequestToIR({
        model: 'proj',
        max_tokens: 1,
        messages: payload.messages,
      }).input);
    }
    if (wire === 'openai-responses') {
      const payload = canonicalToResponsesPayload(
        { model: 'proj', stream: false, input: clean },
        PROJECTION_MODEL,
      ) as Record<string, unknown>;
      return withoutSystemItems(responsesRequestToIR({
        model: 'proj',
        input: payload.input,
      }).input);
    }
    const payload = canonicalToGooglePayload(
      { model: 'proj', stream: false, input: clean },
      PROJECTION_MODEL,
    ) as Record<string, unknown>;
    return withoutSystemItems(googleRequestToIR(payload, { model: 'proj', stream: false }).input);
  } catch {
    return null;
  }
}

export function normalizeVisibleInput(input: InputItem[], wire: string): InputItem[] | null {
  if (!isNativeChainWire(wire)) return null;
  return normalizeThroughSurface(input, wire);
}

function projectResponseOutput(
  output: OutputItem[],
  inboundWire: string,
): InputItem[] | null {
  if (!isNativeChainWire(inboundWire)) return null;
  try {
    const base: CanonicalResponse = { status: 'completed', reason: 'stop', output };
    if (inboundWire === 'openai-chat') {
      const folded = foldReasoningSummaryResponse(base).response;
      const stripped = stripSignedResponseForChat(folded).response;
      const chat = irToChatResponse(stripped, 'chatcmpl-proj', 'proj');
      const message = chat.choices[0]?.message;
      if (!message) return [];
      const normalizedMessage = {
        ...message,
        content: message.content ?? '',
      } as Parameters<typeof chatRequestToIR>[0]['messages'][number];
      return normalizeThroughSurface(chatRequestToIR({
        model: 'proj',
        stream: false,
        messages: [normalizedMessage],
      }).input, 'openai-chat');
    }
    if (inboundWire === 'anthropic-messages') {
      const folded = foldReasoningSummaryResponse(base).response;
      const stripped = stripForeignSignatureResponse(
        folded, 'anthropic-messages', { dropOpaqueReasoning: true },
      ).response;
      const wire = canonicalToAnthropicResponse(stripped, 'proj') as Record<string, unknown>;
      return withoutSystemItems(anthropicRequestToIR({
        model: 'proj',
        max_tokens: 1,
        messages: [{ role: 'assistant', content: wire.content }],
      }).input);
    }
    if (inboundWire === 'openai-responses') {
      const stripped = stripForeignSignatureResponse(base, 'openai-responses').response;
      const wire = canonicalToResponsesObject(
        stripped,
        { respId: 'resp_proj', messageId: 'msg_proj' },
        'proj',
        false,
      ) as Record<string, unknown>;
      return withoutSystemItems(responsesInputToIR(wire.output));
    }
    const folded = foldReasoningSummaryResponse(base).response;
    const stripped = stripForeignSignatureResponse(
      folded, 'google-gemini', { dropOpaqueReasoning: true },
    ).response;
    const wire = canonicalToGoogleResponseObject(stripped, 'proj') as Record<string, unknown>;
    const candidates = Array.isArray(wire.candidates) ? wire.candidates : [];
    const parts = candidates.flatMap((candidate) => {
      const c = candidate as Record<string, unknown>;
      const content = c.content as Record<string, unknown> | undefined;
      return Array.isArray(content?.parts) ? content.parts as unknown[] : [];
    });
    if (parts.length === 0) return [];
    return normalizeThroughSurface(googleRequestToIR({
      contents: [{ role: 'model', parts }],
    }, { model: 'proj', stream: false }).input, 'google-gemini');
  } catch {
    return null;
  }
}

/** Output items → client-visible input history exactly as the inbound surface renders them. */
function visibleInputFromOutput(output: OutputItem[], inboundWire: string): InputItem[] | null {
  return projectResponseOutput(output, inboundWire);
}

/** Output items → canonical input items preserving every opaque field for the target wire. */
function nativeInputFromOutput(output: OutputItem[], targetWire?: string): InputItem[] {
  const mergeAdjacentAssistantMessages = targetWire !== 'openai-responses';
  const out: InputItem[] = [];
  for (const item of output) {
    if (item.type === 'message') {
      const prev = out[out.length - 1];
      if (
        mergeAdjacentAssistantMessages &&
        prev?.type === 'message' &&
        prev.role === 'assistant' &&
        !prev.vendor &&
        !item.vendor
      ) {
        prev.content = [...prev.content, ...item.content];
        continue;
      }
      out.push({
        type: 'message',
        role: 'assistant',
        ...(item.id ? { id: item.id } : {}),
        ...(item.status ? { status: item.status } : {}),
        content: [...item.content],
        ...(item.vendor ? { vendor: item.vendor } : {}),
      });
    } else if (item.type === 'reasoning') {
      out.push(item);
    } else if (item.type === 'tool_call') {
      out.push(item);
    } else if (item.type === 'extension') {
      out.push(item);
    } else if (item.type === 'compaction') {
      out.push(item);
    }
  }
  return out;
}

function hasOpaqueFields(item: InputItem): boolean {
  if (item.type === 'reasoning') {
    return Boolean(item.signature || item.encrypted || item.issuer);
  }
  if (item.type === 'tool_call') {
    return Boolean(item.signature || item.issuer);
  }
  if (item.type === 'message' || item.type === 'tool_result') {
    if (item.vendor) return true;
    return item.content.some((part) => 'signature' in part && Boolean(part.signature));
  }
  if (item.type === 'extension') return true;
  if (item.type === 'compaction') return Boolean(item.encrypted_content || item.payload);
  return false;
}

export function opaqueItemCount(items: readonly InputItem[]): number {
  return items.reduce((count, item) => count + (hasOpaqueFields(item) ? 1 : 0), 0);
}

const REASONING_KINDS = new Set(['reasoning']);

export function isOptionalReasoning(item: InputItem): boolean {
  return REASONING_KINDS.has(item.type);
}

function comparableVisibleItem(item: InputItem): InputItem {
  let value = item;
  if (value.type === 'message' || value.type === 'reasoning') {
    const { id: _id, status: _status, ...rest } = value;
    value = rest as InputItem;
  } else if (value.type === 'tool_call') {
    // Call ids are carrier metadata. Chat projection, plugin replay and
    // uniquifyToolCallIds can remint them without changing the invocation.
    // Result pairing still keys on callId, so a reminted call keeps its
    // result's own id and a swapped result still fails closed.
    const { id: _id, callId: _callId, status: _status, ...rest } = value;
    value = rest as InputItem;
  }
  if (value.type === 'reasoning' && Array.isArray(value.summary) && value.summary.length === 0) {
    const { summary: _summary, ...rest } = value;
    value = rest as InputItem;
  }
  return stripCacheDeep(value);
}

/** Structural equality for visible units after volatile carrier metadata and
 *  cache stripping. Content is compared verbatim: a visible edit is an edit
 *  (fail-closed alignment). */
export function visibleItemEqual(a: InputItem, b: InputItem): boolean {
  return nativeChainCanonicalJson(comparableVisibleItem(a)) === nativeChainCanonicalJson(comparableVisibleItem(b));
}

function structuralMatch(a: InputItem, b: InputItem): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'tool_result' && b.type === 'tool_result') {
    if (a.callId === b.callId) return true;
    return nativeChainCanonicalJson({ content: a.content, isError: a.isError ?? false })
      === nativeChainCanonicalJson({ content: b.content, isError: b.isError ?? false });
  }
  if (a.type === 'tool_call' && b.type === 'tool_call') {
    // Call ids are carrier metadata (Gemini omits them on the wire); the
    // invocation identity is the name plus canonical arguments.
    return a.name === b.name && canonicalToolArgs(a.arguments) === canonicalToolArgs(b.arguments);
  }
  if (a.type === 'message' && b.type === 'message') return a.role === b.role;
  if (a.type === 'reasoning' && b.type === 'reasoning') return true;
  if (a.type === 'extension' && b.type === 'extension') return a.protocol === b.protocol;
  if (a.type === 'compaction' && b.type === 'compaction') return a.id === b.id;
  return a.type === b.type;
}

export function buildLinks(native: InputItem[], visible: InputItem[]): number[] {
  if (native.length === visible.length) {
    let identity = true;
    for (let i = 0; i < native.length; i++) {
      if (!structuralMatch(native[i]!, visible[i]!)) {
        identity = false;
        break;
      }
    }
    if (identity) return visible.map((_, index) => index);
  }
  const links = new Array<number>(visible.length).fill(-1);
  let cursor = 0;
  for (let vi = 0; vi < visible.length; vi++) {
    const visibleItem = visible[vi]!;
    for (let ni = cursor; ni < native.length; ni++) {
      if (structuralMatch(native[ni]!, visibleItem)) {
        links[vi] = ni;
        cursor = ni + 1;
        break;
      }
    }
  }
  return links;
}

/** Gemini mints deterministic call ids at ingress; align target-native call ids
 *  to that namespace before the loopback projection pairs calls with results. */
function alignGeminiCallIds(items: InputItem[]): InputItem[] {
  const ordinals = new Map<string, number>();
  const rewrite = new Map<string, string>();
  const toolCallIds = new Map<InputItem, string>();
  for (const item of items) {
    if (item.type !== 'tool_call') continue;
    const key = `${item.name}\u0000${canonicalToolArgs(item.arguments)}`;
    const ordinal = ordinals.get(key) ?? 0;
    ordinals.set(key, ordinal + 1);
    const id = `call_${sha256Hex(`${key}\u0000${ordinal}`).slice(0, 24)}`;
    toolCallIds.set(item, id);
    const oldId = item.callId ?? item.id;
    if (oldId) rewrite.set(oldId, id);
  }
  return items.map((item) => {
    if (item.type === 'tool_call') {
      const id = toolCallIds.get(item)!;
      return { ...item, id, callId: id };
    }
    if (item.type === 'tool_result') {
      const id = rewrite.get(item.callId);
      return id ? { ...item, callId: id } : item;
    }
    return item;
  });
}

/**
 * Render a target-native chain through the inbound surface's exact output
 * projection. Used as the loopback proof before native state is attached:
 * anything whose projection differs from the client-visible chain is dropped.
 */
export function projectNativeChainToInbound(
  native: InputItem[],
  inboundWire: string,
): InputItem[] | null {
  if (!isNativeChainWire(inboundWire)) return null;
  // Strip/fold through the output filter on a copy, then normalize as a request.
  const filtered: InputItem[] = [];
  for (const item of native) {
    if (isSystemItem(item)) continue;
    if (item.type === 'reasoning') {
      let response: CanonicalResponse = { status: 'completed', reason: 'stop', output: [item] };
      try {
        // chat/anthropic/gemini render reasoning text, not structured summaries:
        // fold before stripping so the loopback proof sees the same text the
        // inbound surface delivered to the client.
        if (inboundWire !== 'openai-responses') {
          response = foldReasoningSummaryResponse(response).response;
        }
        if (inboundWire === 'openai-chat') {
          response = stripSignedResponseForChat(response).response;
          if (!response.output.length) continue;
          const r = response.output[0]!;
          if (r.type === 'reasoning') filtered.push(r);
          continue;
        }
        if (inboundWire === 'anthropic-messages') {
          response = stripForeignSignatureResponse(response, 'anthropic-messages', { dropOpaqueReasoning: true }).response;
          if (!response.output.length) continue;
          const r = response.output[0]!;
          if (r.type === 'reasoning') filtered.push(r);
          continue;
        }
        if (inboundWire === 'google-gemini') {
          response = stripForeignSignatureResponse(response, 'google-gemini', { dropOpaqueReasoning: true }).response;
          if (!response.output.length) continue;
          const r = response.output[0]!;
          if (r.type === 'reasoning') filtered.push(r);
          continue;
        }
        response = stripForeignSignatureResponse(response, 'openai-responses').response;
        if (!response.output.length) continue;
        const r = response.output[0]!;
        if (r.type === 'reasoning') filtered.push(r);
        continue;
      } catch {
        return null;
      }
    }
    if (item.type === 'tool_call') {
      let response: CanonicalResponse = { status: 'completed', reason: 'tool_calls', output: [item] };
      try {
        if (inboundWire === 'openai-chat') response = stripSignedResponseForChat(response).response;
        else if (inboundWire === 'anthropic-messages') {
          response = stripForeignSignatureResponse(response, 'anthropic-messages', { dropOpaqueReasoning: true }).response;
        } else if (inboundWire === 'google-gemini') {
          response = stripForeignSignatureResponse(response, 'google-gemini', { dropOpaqueReasoning: true }).response;
        } else response = stripForeignSignatureResponse(response, 'openai-responses').response;
      } catch {
        return null;
      }
      const projected = response.output[0];
      if (projected?.type === 'tool_call') filtered.push(projected);
      continue;
    }
    if (item.type === 'extension') {
      if (inboundWire === 'google-gemini') continue;
      if (item.protocol !== inboundWire) continue;
      filtered.push(item);
      continue;
    }
    if (item.type === 'compaction') {
      if (inboundWire !== 'openai-responses') continue;
      filtered.push(item);
      continue;
    }
    if (item.type === 'message' || item.type === 'tool_result') {
      // Content-part signatures are Gemini's own opaque carrier state; every
      // other inbound surface never renders them.
      if (inboundWire === 'google-gemini') {
        filtered.push(item);
        continue;
      }
      const parts = stripContentPartSignatures(item.content);
      filtered.push(parts.stripped > 0 ? { ...item, content: parts.content } : item);
      continue;
    }
    // item_reference is a carrier-internal pointer; it has no portable projection.
    if (inboundWire === 'openai-responses') {
      filtered.push(item);
    }
  }
  const aligned = inboundWire === 'google-gemini' ? alignGeminiCallIds(filtered) : filtered;
  return normalizeThroughSurface(aligned, inboundWire);
}

/**
 * Compare a native chain projection with the frozen client-visible chain.
 * Optional reasoning may be omitted on either side (clients drop or re-add it);
 * if both carry a reasoning unit with different content that is an edit.
 */
function withoutOpaqueFields(item: InputItem): InputItem {
  if (item.type === 'reasoning') {
    const { signature: _signature, encrypted: _encrypted, issuer: _issuer, ...rest } = item;
    return rest as InputItem;
  }
  if (item.type === 'tool_call') {
    const { signature: _signature, issuer: _issuer, ...rest } = item;
    return rest as InputItem;
  }
  if (item.type === 'message' || item.type === 'tool_result') {
    const parts = stripContentPartSignatures(item.content);
    return parts.stripped > 0 ? { ...item, content: parts.content } : item;
  }
  return item;
}

export interface VisibleChainsMatchOptions {
  /** Loopback proof compares the client-visible transcript, not opaque state
   *  the target protocol cannot mint or verify. */
  ignoreOpaque?: boolean;
}

export function visibleChainsMatch(
  expected: InputItem[],
  actual: InputItem[],
  options: VisibleChainsMatchOptions = {},
): boolean {
  const expectedItems = options.ignoreOpaque ? expected.map(withoutOpaqueFields) : expected;
  const actualItems = options.ignoreOpaque ? actual.map(withoutOpaqueFields) : actual;
  let i = 0;
  let j = 0;
  while (i < expectedItems.length || j < actualItems.length) {
    if (i < expectedItems.length && j < actualItems.length) {
      const a = expectedItems[i]!;
      const b = actualItems[j]!;
      if (visibleItemEqual(a, b)) {
        i++;
        j++;
        continue;
      }
      if (isOptionalReasoning(a) && !isOptionalReasoning(b)) {
        i++;
        continue;
      }
      if (isOptionalReasoning(b) && !isOptionalReasoning(a)) {
        j++;
        continue;
      }
      return false;
    }
    if (i < expectedItems.length) {
      if (!isOptionalReasoning(expectedItems[i]!)) return false;
      i++;
      continue;
    }
    if (!isOptionalReasoning(actualItems[j]!)) return false;
    j++;
  }
  return true;
}

export function draftFromClientItems(
  original: InputItem[],
  normalized: InputItem[],
): NativeChainNodeDraft[] {
  if (original.length === normalized.length && original.every((item) => !isSystemItem(item))) {
    return original.map((item, index) => ({
      native: [item],
      visible: [normalized[index]!],
      links: [0],
      opaqueCount: opaqueItemCount([item]),
    }));
  }
  return [{
    native: original,
    visible: normalized,
    links: buildLinks(original, normalized),
    opaqueCount: opaqueItemCount(original),
  }];
}

export function draftFromResponse(
  output: OutputItem[],
  inboundWire: string,
  createdAt: number,
  targetWire?: string,
): NativeChainNodeDraft | null {
  // Gemini candidate metadata is response-only and cannot be replayed on a
  // request; keeping it in the native draft would trip the request encoder.
  const replayable = targetWire === 'google-gemini'
    ? output.filter((item) => item.type !== 'extension')
    : output;
  const native = nativeInputFromOutput(replayable, targetWire);
  const visible = visibleInputFromOutput(replayable, inboundWire);
  if (visible === null) return null;
  return {
    createdAt,
    native,
    visible,
    links: buildLinks(native, visible),
    opaqueCount: opaqueItemCount(native),
  };
}

export function copyInputItems(items: InputItem[]): InputItem[] {
  return JSON.parse(JSON.stringify(items)) as InputItem[];
}
