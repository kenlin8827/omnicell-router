import { createHash } from 'node:crypto';
import { PROMPT_BYTES_PER_TOKEN } from '../config/defaults.js';
import type { CompressionConfig, ModelRegistration } from '../config/types.js';
import { IrUnsupportedError } from '../ir/errors.js';
import type { CanonicalRequest, InputItem, TextPart } from '../ir/types.js';
import { compressWithHeadroom } from './headroom.js';
import { compressToolOutputs } from './tool-output.js';
import { isCompressibleText } from './compressible.js';
import { isCompactionBarrier, isCompactionTrigger, mostRecentBarrierIndex } from '../session/resp-store.js';
import { isUserTurn } from '../ir/system-placement.js';

/** Apply the gateway budget only to conversations whose contents it can read. */
export function usesGatewayContextBudget(request: CanonicalRequest, wire: string): boolean {
  if (!['openai-chat', 'openai-responses', 'anthropic-messages', 'google-gemini'].includes(wire)) return false;
  if (request.input.some(isCompactionBarrier)) return false;
  if (wire === 'openai-responses' && (request.contextManagement || request.responsesCompact ||
    request.input.some(item => isCompactionTrigger(item) ||
      (item.type === 'extension' && item.wireExact)))) return false;
  return true;
}

const DEFAULT_COMPACTION_THRESHOLD = 16_384;
const MAX_DEFAULT_OUTPUT_RESERVE = 4_096;
/**
 * Cap on the output reserve as a share of the window. Clients routinely
 * mirror the context limit into `max_tokens` (e.g. 16384 on a 16384-token
 * window); without the cap `window - reserve` resolved to 0 and refused every
 * request with a "0-token input budget" error. The reserve never claims more
 * than half the window, so input keeps the other half.
 */
const MAX_OUTPUT_RESERVE_DENOMINATOR = 2;
/** The input budget is never zero/negative — a non-positive budget would
 *  reject even an empty prompt with a nonsensical "0-token" refusal. */
const MIN_CONTEXT_BUDGET = 1;
const RECENT_USER_TURNS = 2;
// Sized for 100–256+ concurrent sessions: evicting an active session's older
// compressed segments forces re-compression on the next turn, drifting the
// prefix bytes and busting the upstream prompt cache (Gate 1 / Gate 2).
const MAX_MEMO_BYTES = 64 * 1024 * 1024;
const MAX_MEMO_ENTRIES = 65_536;
const memo = new Map<string, { text: string; bytes: number }>();
let memoBytes = 0;

function lookupMemo(key: string): { text: string; bytes: number } | undefined {
  const cached = memo.get(key);
  if (!cached) return undefined;
  // Refresh insertion order so active concurrent sessions evict LRU, not FIFO.
  memo.delete(key);
  memo.set(key, cached);
  return cached;
}

function rememberText(key: string, text: string): void {
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_MEMO_BYTES || memo.has(key)) return;
  memo.set(key, { text, bytes });
  memoBytes += bytes;
  while (memoBytes > MAX_MEMO_BYTES || memo.size > MAX_MEMO_ENTRIES) {
    const oldest = memo.keys().next().value;
    if (oldest === undefined) break;
    memoBytes -= memo.get(oldest)!.bytes;
    memo.delete(oldest);
  }
}

export function crossProtocolContextBudget(request: CanonicalRequest, model: ModelRegistration): number {
  const window = model.contextWindow;
  const validWindow = typeof window === 'number' && Number.isSafeInteger(window) && window > 0 ? window : undefined;
  const thresholds = request.contextManagement?.flatMap(entry => entry.compact_threshold == null ? [] : [entry.compact_threshold]);
  const threshold = thresholds?.length ? Math.min(...thresholds) : undefined;
  if (!validWindow) return threshold ?? DEFAULT_COMPACTION_THRESHOLD;
  const requestedReserve = request.generation?.maxOutputTokens ?? Math.min(MAX_DEFAULT_OUTPUT_RESERVE, Math.floor(validWindow / 4));
  // A declared max_tokens is honored only up to half the window (see
  // MAX_OUTPUT_RESERVE_DENOMINATOR); the floor keeps `window - reserve` from
  // collapsing the budget to 0/negative on a tiny or fully-reserved window.
  const reserve = Math.min(requestedReserve, Math.floor(validWindow / MAX_OUTPUT_RESERVE_DENOMINATOR));
  return Math.max(MIN_CONTEXT_BUDGET, Math.min(threshold ?? Math.floor(validWindow * 0.8), validWindow - reserve));
}

export function withoutNativeContextManagement(request: CanonicalRequest): CanonicalRequest {
  if (!request.contextManagement) return request;
  const { contextManagement: _native, store, ...rest } = request;
  return store === true ? { ...rest, store } : rest;
}

/** Estimate text and tool schema size without relying on the sidecar's tokenizer. */
export function estimateInputTokens(request: CanonicalRequest): number {
  let mediaReserve = 0;
  const sanitizePart = (part: import('../ir/types.js').ContentPart): unknown => {
    if (part.type === 'file' && part.source.kind === 'content') {
      return { ...part, source: { kind: 'content', parts: part.source.parts.map(sanitizePart) } };
    }
    if (part.type !== 'image' && part.type !== 'file' && part.type !== 'audio' && part.type !== 'video') return part;
    // Base64 size is transport overhead, not token usage. Reserve bounded
    // capacity without fetching a remote payload or decoding bytes.
    if (part.type === 'image') {
      mediaReserve += part.detail === 'low' ? 256 : 2_048;
    } else if (part.type === 'video') {
      mediaReserve += 4_096;
    } else if (part.source.kind === 'base64') {
      // Cap the per-part reserve, scaled from the encoded payload so a tiny
      // inline attachment cannot consume a small window's whole budget.
      mediaReserve += Math.min(2_048, Math.ceil(part.source.data.length / 2));
    } else {
      return part;
    }
    const { source: _mediaSource, ...media } = part;
    return media;
  };
  const input = request.input.map(item => {
    if (item.type !== 'message' && item.type !== 'tool_result') return item;
    return { ...item, content: item.content.map(sanitizePart) };
  });
  const prompt = JSON.stringify([request.instructions, request.tools, request.toolChoice, request.text, input]);
  return Math.ceil(Buffer.byteLength(prompt, 'utf8') / PROMPT_BYTES_PER_TOKEN) + mediaReserve;
}

export function protectedTailStart(input: readonly InputItem[]): number {
  let start = -1;
  let turns = 0;
  for (let index = input.length - 1; index >= 0; index--) {
    if (!isUserTurn(input[index]!)) continue;
    if (++turns === RECENT_USER_TURNS) {
      start = index;
      break;
    }
  }
  if (start <= 0) return 0;
  const includeAssistantContext = (): void => {
    while (start > 0) {
      const prev = input[start - 1]!;
      if (
        prev.type === 'tool_call' || prev.type === 'reasoning' ||
        (prev.type === 'message' && prev.role === 'assistant')
      ) {
        start--;
      } else {
        break;
      }
    }
  };
  if (input[start]?.type === 'tool_result') includeAssistantContext();
  // A protected tool result must keep its tool call on the same side of the boundary.
  for (;;) {
    const tailCallIds = new Set<string>();
    for (let index = start; index < input.length; index++) {
      const item = input[index];
      if (item?.type === 'tool_result') tailCallIds.add(item.callId);
    }
    if (tailCallIds.size === 0) break;
    let earliest = start;
    for (let index = 0; index < start; index++) {
      const item = input[index];
      if (item?.type === 'tool_call' && tailCallIds.has(item.callId ?? item.id)) {
        earliest = Math.min(earliest, index);
      }
    }
    if (earliest >= start) break;
    start = earliest;
    includeAssistantContext();
    if (start === 0) break;
  }
  return start;
}

function canCompress(
  item: InputItem, completedToolCalls: ReadonlySet<string>,
): item is Extract<InputItem, { type: 'message' | 'tool_result' }> {
  if ('cache' in item && item.cache) return false;
  if (item.type === 'tool_result') {
    return !item.isError && completedToolCalls.has(item.callId) && item.content.every(isCompressibleText);
  }
  return item.type === 'message' && (item.role === 'user' || item.role === 'assistant') &&
    item.content.length > 0 && item.content.every(isCompressibleText);
}

/** Compact a candidate copy. The original transcript remains the replay source. */
export interface CompactCrossProtocolOptions {
  /** The caller already ran the gateway compression pass (`applyCompression`),
   *  so the budget helper must not repeat rtk/headroom. */
  skipInternalCompression?: boolean;
}

export async function compactCrossProtocolContext(
  request: CanonicalRequest,
  budget: number,
  config: CompressionConfig | undefined,
  model: string,
  wire: string,
  sessionScope?: string,
  options: CompactCrossProtocolOptions = {},
): Promise<CanonicalRequest> {
  if (estimateInputTokens(request) <= budget) return request;
  const skipInternal = options.skipInternalCompression === true;
  const cutoff = protectedTailStart(request.input);
  const older = request.input.slice(0, cutoff);
  const tail = request.input.slice(cutoff);
  // Leave tool results alone when their call/result pair crosses the protected boundary.
  const completed = new Set(older.flatMap(item => item.type === 'tool_call' ? [item.callId ?? item.id] : []));
  for (const item of tail) if (item.type === 'tool_result') completed.delete(item.callId);
  const barrierIndex = mostRecentBarrierIndex(request.input);
  const eligible = older.filter((item, index) => index > barrierIndex && canCompress(item, completed));
  const toolResults = eligible.filter(item => item.type === 'tool_result');
  const local = { ...request, input: toolResults };
  if (!skipInternal) compressToolOutputs(local, config?.rtk?.enabled);
  const localChanges = skipInternal
    ? new Map<InputItem, InputItem>()
    : new Map<InputItem, InputItem>(toolResults.map((item, index) => [item, local.input[index]!]));
  const withLocalCompression = skipInternal ? older : older.map(item => localChanges.get(item) ?? item);
  const compacted = { ...request, input: [...withLocalCompression, ...tail] };
  if (estimateInputTokens(compacted) <= budget) return compacted;
  if (skipInternal) {
    throw new IrUnsupportedError('context_length_exceeded',
      `The request still exceeds the estimated ${budget}-token input budget after gateway compression. Enable gateway compression, resend a shorter readable history, or use a model with a larger context window.`, wire);
  }

  const headroom = config?.headroom;
  const targets = new Set<InputItem>(eligible.map(item => localChanges.get(item) ?? item));
  const parts = withLocalCompression.flatMap(item => {
    if (!targets.has(item) || (item.type !== 'message' && item.type !== 'tool_result')) return [];
    return item.content.filter((part): part is TextPart => isCompressibleText(part) && part.text.trim().length > 0);
  });
  if (headroom?.enabled && headroom.url && parts.length) {
    const replacements = new Map<TextPart, string>();
    const pending = parts.flatMap((part, index) => {
      const key = sessionScope ? createHash('sha256').update(JSON.stringify(
        [sessionScope, model, wire, headroom.url, index, part.text],
      )).digest('hex') : undefined;
      const cached = key ? lookupMemo(key) : undefined;
      if (cached) {
        replacements.set(part, cached.text);
        return [];
      }
      return [{ part, key }];
    });
    const result = pending.length ? await compressWithHeadroom(
      pending.map(({ part }, index) => ({ role: 'user', name: 'history_' + index, content: part.text })),
      model, { ...headroom, compressUserMessages: true, protectRecent: 0 },
    ) : null;
    result?.messages.forEach((message, index) => {
      const entry = pending[index];
      if (entry && message?.role === 'user' && message.name === 'history_' + index && typeof message.content === 'string' &&
        message.content.trim() && Buffer.byteLength(message.content) < Buffer.byteLength(entry.part.text)) {
        replacements.set(entry.part, message.content);
        if (entry.key) rememberText(entry.key, message.content);
      }
    });
    if (replacements.size) {
      compacted.input = [...withLocalCompression.map((item): InputItem => {
        if (!targets.has(item) || (item.type !== 'message' && item.type !== 'tool_result')) return item;
        return {
          ...item,
          content: item.content.map(part => part.type === 'text' && replacements.has(part)
            ? { ...part, text: replacements.get(part)! } : part),
        };
      }), ...tail];
      if (estimateInputTokens(compacted) <= budget) return compacted;
    }
  }
  throw new IrUnsupportedError('context_length_exceeded',
    `The request still exceeds the estimated ${budget}-token input budget after gateway compression. Enable gateway compression, resend a shorter readable history, or use a model with a larger context window.`, wire);
}
