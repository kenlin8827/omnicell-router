import type { CompressionConfig, ModelRegistration } from '../config/types.js';
import { IrUnsupportedError } from '../ir/errors.js';
import type { CanonicalRequest, ContentPart, InputItem, TextPart } from '../ir/types.js';
import { compressWithHeadroom } from './headroom.js';
import { compressToolOutputs } from './tool-output.js';

const DEFAULT_COMPACTION_THRESHOLD = 16_384;
const MAX_DEFAULT_OUTPUT_RESERVE = 4_096;
const RECENT_USER_TURNS = 2;

export function crossProtocolContextBudget(request: CanonicalRequest, model: ModelRegistration): number | undefined {
  const window = model.contextWindow;
  const validWindow = typeof window === 'number' && Number.isSafeInteger(window) && window > 0 ? window : undefined;
  const thresholds = request.contextManagement?.flatMap(entry => entry.compact_threshold == null ? [] : [entry.compact_threshold]);
  const threshold = thresholds?.length ? Math.min(...thresholds) : undefined;
  if (!validWindow) return request.contextManagement ? threshold ?? DEFAULT_COMPACTION_THRESHOLD : undefined;
  const reserve = request.generation?.maxOutputTokens ?? Math.min(MAX_DEFAULT_OUTPUT_RESERVE, Math.floor(validWindow / 4));
  return Math.min(threshold ?? Math.floor(validWindow * 0.8), validWindow - reserve);
}

export function withoutNativeContextManagement(request: CanonicalRequest): CanonicalRequest {
  if (!request.contextManagement) return request;
  const { contextManagement: _native, store, ...rest } = request;
  return store === true ? { ...rest, store } : rest;
}

/** Estimate text and tool schema size without relying on the sidecar's tokenizer. */
function estimateInputTokens(request: CanonicalRequest): number {
  const prompt = JSON.stringify([request.instructions, request.tools, request.toolChoice, request.text, request.input]);
  return Math.ceil(Buffer.byteLength(prompt, 'utf8') / 2);
}

function protectedTailStart(input: readonly InputItem[]): number {
  let start = 0;
  let turns = 0;
  for (let index = input.length - 1; index >= 0; index--) {
    const item = input[index];
    if (item?.type !== 'message' || item.role !== 'user') continue;
    if (++turns === RECENT_USER_TURNS) {
      start = index;
      break;
    }
  }
  return start;
}

function isCompressibleText(part: ContentPart): part is TextPart {
  return part.type === 'text' && !part.cache && !part.signature && !part.annotations?.length && !part.logprobs?.length;
}

function canCompress(
  item: InputItem, completedToolCalls: ReadonlySet<string>,
): item is Extract<InputItem, { type: 'message' | 'tool_result' }> {
  if ('cache' in item && item.cache) return false;
  if (item.type === 'tool_result') return completedToolCalls.has(item.callId) && item.content.every(isCompressibleText);
  return item.type === 'message' && (item.role === 'user' || item.role === 'assistant');
}

/** Compact a candidate copy. The original transcript remains the replay source. */
export async function compactCrossProtocolContext(
  request: CanonicalRequest,
  budget: number,
  config: CompressionConfig | undefined,
  model: string,
  wire: string,
): Promise<CanonicalRequest> {
  if (estimateInputTokens(request) <= budget) return request;
  const cutoff = protectedTailStart(request.input);
  const older = request.input.slice(0, cutoff);
  const tail = request.input.slice(cutoff);
  // Leave tool results alone when their call/result pair crosses the protected boundary.
  const completed = new Set(older.flatMap(item => item.type === 'tool_call' ? [item.callId ?? item.id] : []));
  for (const item of tail) if (item.type === 'tool_result') completed.delete(item.callId);
  const eligible = older.filter(item => canCompress(item, completed));
  const toolResults = eligible.filter(item => item.type === 'tool_result');
  const local = { ...request, input: toolResults };
  compressToolOutputs(local, config?.rtk?.enabled);
  const localChanges = new Map<InputItem, InputItem>(toolResults.map((item, index) => [item, local.input[index]!]));
  const withLocalCompression = older.map(item => localChanges.get(item) ?? item);
  const compacted = { ...request, input: [...withLocalCompression, ...tail] };
  if (estimateInputTokens(compacted) <= budget) return compacted;

  const headroom = config?.headroom;
  const targets = new Set<InputItem>(eligible.map(item => localChanges.get(item) ?? item));
  const parts = withLocalCompression.flatMap(item => {
    if (!targets.has(item) || (item.type !== 'message' && item.type !== 'tool_result')) return [];
    return item.content.filter((part): part is TextPart => isCompressibleText(part) && part.text.trim().length > 0);
  });
  if (headroom?.enabled && headroom.url && parts.length) {
    const result = await compressWithHeadroom(
      parts.map((part, index) => ({ role: 'user', name: 'history_' + index, content: part.text })),
      model, { ...headroom, compressUserMessages: true, protectRecent: 0 },
    );
    if (result) {
      const replacements = new Map<TextPart, string>();
      result.messages.forEach((message, index) => {
        const part = parts[index];
        if (part && message?.role === 'user' && message.name === 'history_' + index && typeof message.content === 'string' &&
          message.content.trim() && Buffer.byteLength(message.content) < Buffer.byteLength(part.text)) {
          replacements.set(part, message.content);
        }
      });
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
