import type { CanonicalRequest, ContentPart, InputItem, MessageItem } from '../ir/types.js';
import type { CompressionConfig } from '../config/types.js';
import type { ChatMessage, ChatMessageContentPart, ToolCall } from '../types/openai.js';
import { compressToolOutputs, formatCompressionLog, CompressionStats } from './tool-output.js';
import { compressWithHeadroom, formatHeadroomLog, HeadroomResult, type HeadroomCallMeta } from './headroom.js';
import { injectCaveman } from './caveman.js';
import { protectedTailStart } from './cross-protocol.js';
import { isCompressibleText } from './compressible.js';
import { planSystemPlacement } from '../ir/system-placement.js';
import { TOOL_RESULT_ERROR_MARKER, toolResultOmittedMarker } from '../ir/adapters/tool-error.js';
import { isCompactionBarrier, isCompactionTrigger } from '../session/resp-store.js';

function projectContentPart(part: ContentPart): ChatMessageContentPart {
  if (part.type === 'text') return { type: 'text', text: part.text };
  if (part.type === 'image' && part.source.kind !== 'file') {
    const url = part.source.kind === 'base64'
      ? `data:${part.source.mediaType};base64,${part.source.data}`
      : part.source.url;
    const detail = part.detail === 'original' ? 'high' : part.detail;
    return { type: 'image_url', image_url: { url, ...(detail ? { detail } : {}) } };
  }
  if (part.type === 'file' && part.source.kind === 'content') {
    const text = part.source.parts.map((child) =>
      child.type === 'text' ? child.text : toolResultOmittedMarker(child)).join('\n\n');
    return { type: 'text', text: part.context ? `${part.context}\n\n${text}` : text };
  }
  if (part.type === 'refusal') return { type: 'text', text: part.text };
  return { type: 'text', text: toolResultOmittedMarker(part) };
}

function collapseChatParts(parts: readonly ChatMessageContentPart[]): string | ChatMessageContentPart[] {
  if (parts.length === 0) return '';
  if (parts.every((part) => part.type === 'text')) {
    return parts.map((part) => part.type === 'text' ? part.text ?? '' : '').join('\n\n');
  }
  return [...parts];
}

function projectContentParts(parts: readonly ContentPart[]): string | ChatMessageContentPart[] {
  return collapseChatParts(parts.map(projectContentPart));
}

function compressibleText(item: Extract<InputItem, { type: 'message' | 'tool_result' }>): string | null {
  if (item.cache) return null;
  if (item.type === 'tool_result' && item.isError) return null;
  if (item.content.length === 0 || !item.content.every(isCompressibleText)) return null;
  const text = item.content.map((part) => part.type === 'text' ? part.text : '').join('\n\n');
  return text.trim().length > 0 ? text : null;
}

interface HeadroomProjectionEntry {
  message: ChatMessage;
  /** Original input index when this entry carries a safely compressible text item. */
  writableIndex?: number;
  writableText?: string;
}

interface AssistantRun {
  content: ChatMessageContentPart[];
  reasoning: string[];
  toolCalls: ToolCall[];
  refusal: string[];
  name?: string;
  messageCount: number;
  writableIndex?: number;
  writableText?: string;
}

/**
 * Project the candidate head into Chat messages for the optional headroom
 * sidecar. Only plain user/assistant/tool-result text with no cache, signature,
 * annotation, logprob, error or non-text content is marked writable; every
 * other item is included best-effort for context and is never written back.
 */
function buildHeadroomProjection(
  request: CanonicalRequest,
  head: readonly InputItem[],
): HeadroomProjectionEntry[] {
  const entries: HeadroomProjectionEntry[] = [];
  const plan = planSystemPlacement([...head]);
  const leading = new Set<MessageItem>(plan.leading);
  const expired = new Set<MessageItem>(plan.expired);
  const leadingChunks: string[] = [];
  if (request.instructions) leadingChunks.push(request.instructions);
  for (const item of plan.leading) {
    const text = item.content.map((part) =>
      part.type === 'text' ? part.text : toolResultOmittedMarker(part)).join('\n\n');
    if (text.length > 0) leadingChunks.push(text);
  }
  if (leadingChunks.length > 0) {
    entries.push({ message: { role: 'system', content: leadingChunks.join('\n\n') } });
  }

  let run: AssistantRun | null = null;
  const ensureRun = (): AssistantRun => {
    if (!run) {
      run = { content: [], reasoning: [], toolCalls: [], refusal: [], messageCount: 0 };
    }
    return run;
  };
  const flushRun = (): void => {
    if (!run) return;
    const current = run;
    run = null;
    if (
      current.content.length === 0 && current.reasoning.length === 0 &&
      current.toolCalls.length === 0 && current.refusal.length === 0 &&
      current.messageCount === 0
    ) {
      return;
    }
    const content = collapseChatParts(current.content);
    const message: ChatMessage = {
      role: 'assistant',
      content,
      ...(current.reasoning.length ? { reasoning_content: current.reasoning.join('\n') } : {}),
      ...(current.toolCalls.length ? { tool_calls: current.toolCalls } : {}),
      ...(current.refusal.length ? { refusal: current.refusal.join('\n') } : {}),
      ...(current.name ? { name: current.name } : {}),
    };
    const writable = current.messageCount === 1 && current.writableIndex !== undefined &&
      current.writableText !== undefined && typeof content === 'string' && content === current.writableText;
    entries.push({
      message,
      ...(writable ? { writableIndex: current.writableIndex, writableText: current.writableText } : {}),
    });
  };

  for (let index = 0; index < head.length; index++) {
    const item = head[index]!;
    if (item.type === 'reasoning') {
      const texts = [item.text, ...(item.summary ?? [])]
        .filter((value): value is string => typeof value === 'string' && value.length > 0);
      if (texts.length === 0) continue;
      ensureRun().reasoning.push(...texts);
      continue;
    }
    if (item.type === 'tool_call') {
      ensureRun().toolCalls.push({
        id: item.callId ?? item.id,
        type: 'function',
        function: { name: item.name, arguments: item.arguments },
      });
      continue;
    }
    if (item.type === 'message' && item.role === 'assistant') {
      const current = ensureRun();
      current.messageCount++;
      const writableText = compressibleText(item);
      if (current.messageCount === 1 && writableText !== null) {
        current.writableIndex = index;
        current.writableText = writableText;
        current.content.push({ type: 'text', text: writableText });
      } else {
        current.writableIndex = undefined;
        current.writableText = undefined;
        for (const part of item.content) {
          if (part.type === 'refusal') {
            current.refusal.push(part.text);
          } else {
            current.content.push(projectContentPart(part));
          }
        }
      }
      if (item.name && !current.name) current.name = item.name;
      continue;
    }
    flushRun();
    if (item.type === 'message') {
      if (item.role === 'system' || item.role === 'developer') {
        if (leading.has(item) || expired.has(item)) continue;
        entries.push({ message: { role: 'system', content: projectContentParts(item.content) } });
        continue;
      }
      const writableText = compressibleText(item);
      const content = writableText ?? projectContentParts(item.content);
      entries.push({
        message: {
          role: item.role,
          content,
          ...(item.name ? { name: item.name } : {}),
        },
        ...(writableText !== null ? { writableIndex: index, writableText } : {}),
      });
      continue;
    }
    if (item.type === 'tool_result') {
      const writableText = compressibleText(item);
      const content = writableText ?? (item.isError ? TOOL_RESULT_ERROR_MARKER : '') +
        item.content.map((part) =>
          part.type === 'text' ? part.text : toolResultOmittedMarker(part)).join('\n\n');
      entries.push({
        message: { role: 'tool', tool_call_id: item.callId, content },
        ...(writableText !== null ? { writableIndex: index, writableText } : {}),
      });
      continue;
    }
    // item_reference, extension and compaction items have no Chat projection;
    // they stay untouched in the original request.
  }
  flushRun();
  return entries;
}

function chatContentText(content: ChatMessage['content'] | null | undefined): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const texts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object' || part.type !== 'text' || typeof part.text !== 'string') {
      return null;
    }
    texts.push(part.text);
  }
  return texts.join('\n\n');
}

export interface ApplyCompressionOptions {
  protectRecentTail?: boolean;
}

export interface CompressionOutcome {
  rtk: CompressionStats | null;
  headroom: HeadroomResult | null;
  /** Diagnostic when the optional Chat sidecar cannot be projected or written back. */
  headroomSkippedReason?: string;
  cavemanInjected: boolean;
  /** Level appended when caveman actually injected its prompt. */
  cavemanLevel?: string;
}

/** Non-sensitive summary of the compression stages that ran for one request. */
export interface CompressionTrace {
  rtk?: { bytesBefore: number; bytesAfter: number; hits: number; kinds: string[] };
  headroom?: { tokensBefore: number; tokensAfter: number; tokensSaved: number; sessionReplayed: boolean };
  headroomSkippedReason?: string;
  caveman?: { level: string };
}

/** Project a compression outcome onto its trace shape; undefined when nothing happened. */
export function compressionTraceOf(outcome: CompressionOutcome): CompressionTrace | undefined {
  const trace: CompressionTrace = {};
  if (outcome.rtk && outcome.rtk.hits.length > 0) {
    trace.rtk = {
      bytesBefore: outcome.rtk.bytesBefore,
      bytesAfter: outcome.rtk.bytesAfter,
      hits: outcome.rtk.hits.length,
      kinds: Array.from(new Set(outcome.rtk.hits.map((hit) => hit.kind))),
    };
  }
  if (outcome.headroom) {
    trace.headroom = {
      tokensBefore: outcome.headroom.tokensBefore,
      tokensAfter: outcome.headroom.tokensAfter,
      tokensSaved: outcome.headroom.tokensSaved,
      sessionReplayed: outcome.headroom.sessionReplayed,
    };
  } else if (outcome.headroomSkippedReason) {
    trace.headroomSkippedReason = outcome.headroomSkippedReason;
  }
  if (outcome.cavemanInjected && outcome.cavemanLevel) {
    trace.caveman = { level: outcome.cavemanLevel };
  }
  return Object.keys(trace).length > 0 ? trace : undefined;
}

export async function applyCompression(
  request: CanonicalRequest,
  config: CompressionConfig | undefined,
  sessionId?: string,
  options: ApplyCompressionOptions = {},
): Promise<CompressionOutcome> {
  const outcome: CompressionOutcome = { rtk: null, headroom: null, cavemanInjected: false };
  if (!config) return outcome;
  outcome.rtk = compressToolOutputs(request, config.rtk?.enabled);
  const rtkLog = formatCompressionLog(outcome.rtk);
  if (rtkLog) console.log(rtkLog);

  if (config.headroom?.enabled && config.headroom.url) {
    const hasOpaqueContext = request.input.some((item) =>
      isCompactionBarrier(item) || isCompactionTrigger(item) ||
      (item.type === 'extension' && item.wireExact));
    if (hasOpaqueContext) {
      outcome.headroomSkippedReason = 'opaque context';
    } else {
      try {
        const cutoff = options.protectRecentTail ? protectedTailStart(request.input) : request.input.length;
      const tail = cutoff < request.input.length ? request.input.slice(cutoff) : [];
      const head = cutoff > 0 ? request.input.slice(0, cutoff) : [];
      if (head.length > 0) {
        const entries = buildHeadroomProjection(request, head);
        if (entries.length === 0) {
          outcome.headroomSkippedReason = 'no projectable messages';
        } else if (!entries.some((entry) => entry.writableIndex !== undefined)) {
          outcome.headroomSkippedReason = 'no compressible messages';
        } else {
          const projected = entries.map((entry) => entry.message);
          const meta: HeadroomCallMeta = {};
          const result = await compressWithHeadroom(projected, request.model, config.headroom, sessionId, meta);
          if (result) {
            if (result.messages.some((message, index) => message?.role !== projected[index]?.role)) {
              throw new Error('headroom changed message roles');
            }
            const replacements = new Map<number, string>();
            for (let index = 0; index < entries.length; index++) {
              const entry = entries[index]!;
              if (entry.writableIndex === undefined || entry.writableText === undefined) continue;
              const newText = chatContentText(result.messages[index]?.content);
              if (newText === null || newText.trim().length === 0) {
                throw new Error('headroom returned malformed writable message content');
              }
              if (newText !== entry.writableText) replacements.set(entry.writableIndex, newText);
            }
            if (replacements.size > 0) {
              const nextHead = head.map((item, index): InputItem => {
                const replacement = replacements.get(index);
                if (replacement === undefined) return item;
                return { ...item, content: [{ type: 'text', text: replacement }] } as InputItem;
              });
              request.input = [...nextHead, ...tail];
            }
            outcome.headroom = result;
            const log = formatHeadroomLog(result);
            if (log) console.log(log);
          } else {
            outcome.headroomSkippedReason = meta.failureReason ?? 'sidecar unavailable';
          }
        }
      }
      } catch (err) {
        // Any failure on this optional boundary fails open to the original input.
        outcome.headroomSkippedReason = err instanceof Error ? err.message : String(err);
        console.warn(`[compression:headroom] projection/write-back failed (${outcome.headroomSkippedReason}) — passthrough`);
      }
    }
  }
  if (config.caveman?.enabled) {
    const level = config.caveman.level ?? 'full';
    outcome.cavemanInjected = injectCaveman(request, level);
    if (outcome.cavemanInjected) {
      outcome.cavemanLevel = level;
      console.log(`[compression:caveman] injected level=${level}`);
    }
  }
  return outcome;
}

export type { CompressionStats } from './tool-output.js';
export type { HeadroomResult } from './headroom.js';
export { CAVEMAN_LEVELS } from './caveman-prompts.js';
export type { CavemanLevel } from './caveman-prompts.js';
